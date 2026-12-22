import { NextRequest, NextResponse } from "next/server";
import { getServerSupabaseClient, isAdminAuthorized } from "@/lib/admin-auth";
import {
  HiggsfieldClientError,
  fetchHiggsfieldJobStatus,
  sanitizeDiagnosticText,
} from "@/lib/higgsfield";
import {
  VeniceClientError,
  completeVeniceVideo,
  computeVeniceExpiresAtIso,
  downloadFromVeniceDownloadUrl,
  persistVeniceVideoToStorage,
  retrieveVeniceVideo,
  revokeVeniceDownloadUrl,
  sanitizeVeniceDiagnostic,
} from "@/lib/venice";
import { VIDEO_STORAGE_BUCKET } from "@/lib/venice-models";
import { TERMINAL_VIDEO_STATUSES } from "@/lib/video-pricing";

export const dynamic = "force-dynamic";
export const runtime = "nodejs";
export const maxDuration = 60;

/**
 * GET /api/videos/[id]/status
 * Interroge de façon non-bloquante le statut chez Higgsfield (Kling 4.0) ou Venice (Muse Video 2).
 * Pour Venice :
 * - Gère les réponses JSON (`PROCESSING` / `COMPLETED`) et le flux binaire direct (`video/mp4`).
 * - Copie la vidéo terminée dans Supabase Storage (`videos-studio`), vérifie le fichier,
 *   met à jour la base de données, puis appelle `POST /video/complete` (+ `DELETE download_url` si présent).
 */
export async function GET(
  req: NextRequest,
  context: { params: { id: string } }
) {
  try {
    if (!isAdminAuthorized(req)) {
      return NextResponse.json(
        {
          success: false,
          error: "Accès non autorisé. Veuillez vous connecter au dashboard.",
        },
        { status: 401 }
      );
    }

    const id = (context.params?.id || "").trim();
    if (!id || id.length < 8) {
      return NextResponse.json(
        {
          success: false,
          error: "Identifiant de vidéo invalide.",
        },
        { status: 400 }
      );
    }

    const supabaseAdmin = getServerSupabaseClient();
    const { data: row, error: fetchError } = await supabaseAdmin
      .from("video_generations")
      .select("*")
      .eq("id", id)
      .maybeSingle();

    if (fetchError) {
      console.error(
        "Erreur lecture statut video :",
        sanitizeDiagnosticText(fetchError.message)
      );
      return NextResponse.json(
        {
          success: false,
          error: "Erreur lors de la lecture du suivi vidéo.",
        },
        { status: 500 }
      );
    }

    if (!row) {
      return NextResponse.json(
        {
          success: false,
          error: "Vidéo introuvable.",
        },
        { status: 404 }
      );
    }

    // Si la vidéo a déjà été sauvegardée dans notre stockage persistant, ne jamais rappeler l'API externe
    if (row.storage_path && row.video_url) {
      let healedRow = row;
      if (row.status !== "completed" || row.error_message) {
        const { data: fixed } = await supabaseAdmin
          .from("video_generations")
          .update({
            status: "completed",
            error_message: null,
            updated_at: new Date().toISOString(),
          })
          .eq("id", id)
          .select("*")
          .single();
        if (fixed) healedRow = fixed;
      }
      return NextResponse.json(
        {
          success: true,
          data: {
            ...healedRow,
            estimated_cost_usd: Number(healedRow.estimated_cost_usd || 0),
          },
        },
        {
          headers: {
            "Cache-Control": "no-store, no-cache, must-revalidate",
          },
        }
      );
    }

    // Déjà dans un état terminal : aucune requête externe inutile
    if (TERMINAL_VIDEO_STATUSES.has(row.status) || !row.request_id) {
      return NextResponse.json(
        {
          success: true,
          data: {
            ...row,
            estimated_cost_usd: Number(row.estimated_cost_usd || 0),
          },
        },
        {
          headers: {
            "Cache-Control": "no-store, no-cache, must-revalidate",
          },
        }
      );
    }

    // === BRANCHE VENICE (MUSE VIDEO 2) ===
    const isVenice =
      row.provider === "venice" ||
      String(row.model_id || "").startsWith("muse-video-2");

    if (isVenice) {
      try {
        const outcome = await retrieveVeniceVideo({
          model: row.model_id,
          queueId: row.request_id,
        });

        if (outcome.state === "processing") {
          const nextStatus = "in_progress";
          const needsUpdate =
            row.status !== nextStatus ||
            row.execution_duration_ms !== outcome.executionDurationMs ||
            row.average_execution_time_ms !== outcome.averageExecutionTimeMs;

          if (!needsUpdate) {
            return NextResponse.json(
              {
                success: true,
                data: {
                  ...row,
                  estimated_cost_usd: Number(row.estimated_cost_usd || 0),
                },
              },
              {
                headers: { "Cache-Control": "no-store, no-cache, must-revalidate" },
              }
            );
          }

          const { data: updated } = await supabaseAdmin
            .from("video_generations")
            .update({
              status: nextStatus,
              execution_duration_ms: outcome.executionDurationMs,
              average_execution_time_ms: outcome.averageExecutionTimeMs,
              updated_at: new Date().toISOString(),
            })
            .eq("id", id)
            .select("*")
            .single();

          const finalRecord = updated || {
            ...row,
            status: nextStatus,
            execution_duration_ms: outcome.executionDurationMs,
            average_execution_time_ms: outcome.averageExecutionTimeMs,
          };

          return NextResponse.json(
            {
              success: true,
              data: {
                ...finalRecord,
                estimated_cost_usd: Number(finalRecord.estimated_cost_usd || 0),
              },
            },
            {
              headers: { "Cache-Control": "no-store, no-cache, must-revalidate" },
            }
          );
        }

        // Vidéo prête ! Récupération du buffer MP4 (directement depuis /retrieve OU via download_url)
        let videoBuffer: Buffer;
        let usedDownloadUrl: string | null = null;

        if (outcome.state === "binary_ready") {
          videoBuffer = outcome.buffer;
        } else {
          // status === "COMPLETED" sans binaire inline -> utiliser le download_url sauvegardé lors du /video/queue
          if (!row.download_url) {
            const failMsg =
              "La vidéo est terminée chez Venice mais le lien de téléchargement unique (download_url) est introuvable.";
            const { data: failedRow } = await supabaseAdmin
              .from("video_generations")
              .update({
                status: "failed",
                error_message: failMsg,
                updated_at: new Date().toISOString(),
              })
              .eq("id", id)
              .select("*")
              .single();

            return NextResponse.json({
              success: true,
              data: {
                ...(failedRow || { ...row, status: "failed", error_message: failMsg }),
                estimated_cost_usd: Number(row.estimated_cost_usd || 0),
              },
            });
          }
          usedDownloadUrl = row.download_url;
          const downloaded = await downloadFromVeniceDownloadUrl(row.download_url);
          videoBuffer = downloaded.buffer;
        }

        // 1. Copier + vérifier le MP4 dans notre propre stockage persistant (Supabase Storage)
        const stored = await persistVeniceVideoToStorage(supabaseAdmin, {
          recordId: row.id,
          buffer: videoBuffer,
          contentType: "video/mp4",
        });

        // 2. Enregistrer l'URL avec expiration courte (6h par défaut pour préserver le forfait gratuit Supabase)
        const expiresAtIso = computeVeniceExpiresAtIso();
        const { data: completedRow, error: completeUpdateErr } = await supabaseAdmin
          .from("video_generations")
          .update({
            status: "completed",
            video_url: stored.publicUrl,
            storage_path: stored.storagePath,
            download_url: null, // lien privé purgé après téléchargement
            expires_at: expiresAtIso,
            error_message: null,
            updated_at: new Date().toISOString(),
          })
          .eq("id", id)
          .select("*")
          .single();

        if (completeUpdateErr) {
          console.error(
            "Erreur mise à jour completed Venice :",
            sanitizeVeniceDiagnostic(completeUpdateErr.message)
          );
        }

        // 3. Une fois le fichier copié ET vérifié dans notre stockage : nettoyage côté Venice
        if (usedDownloadUrl) {
          await revokeVeniceDownloadUrl(usedDownloadUrl);
        }
        await completeVeniceVideo({
          model: row.model_id,
          queueId: row.request_id,
        });

        const finalRecord = completedRow || {
          ...row,
          status: "completed",
          video_url: stored.publicUrl,
          storage_path: stored.storagePath,
          download_url: null,
          expires_at: expiresAtIso,
        };

        return NextResponse.json(
          {
            success: true,
            data: {
              ...finalRecord,
              estimated_cost_usd: Number(finalRecord.estimated_cost_usd || 0),
            },
          },
          {
            headers: { "Cache-Control": "no-store, no-cache, must-revalidate" },
          }
        );
      } catch (veniceErr: unknown) {
        if (veniceErr instanceof VeniceClientError) {
          // Erreur transitoire (ex: 429 ou 503 temporaire sans échec enregistré) : ne pas échouer définitivement
          if (veniceErr.isTransient) {
            return NextResponse.json(
              {
                success: true,
                transientWarning: veniceErr.message,
                data: {
                  ...row,
                  estimated_cost_usd: Number(row.estimated_cost_usd || 0),
                },
              },
              {
                headers: { "Cache-Control": "no-store" },
              }
            );
          }

          // PROTECTION ANTI-RACE-CONDITION (poll concurrent pendant l'upload 30 Mo vers Supabase Storage) :
          // Avant d'écrire un échec, vérifier si une autre requête vient de terminer la copie dans notre stockage !
          const { data: latestRow } = await supabaseAdmin
            .from("video_generations")
            .select("*")
            .eq("id", id)
            .maybeSingle();

          if (
            latestRow &&
            (latestRow.status === "completed" ||
              (latestRow.video_url && latestRow.storage_path))
          ) {
            let safeCompleted = latestRow;
            if (latestRow.status !== "completed" || latestRow.error_message) {
              const { data: fixed } = await supabaseAdmin
                .from("video_generations")
                .update({
                  status: "completed",
                  error_message: null,
                  updated_at: new Date().toISOString(),
                })
                .eq("id", id)
                .select("*")
                .single();
              if (fixed) safeCompleted = fixed;
            }
            return NextResponse.json(
              {
                success: true,
                data: {
                  ...safeCompleted,
                  estimated_cost_usd: Number(safeCompleted.estimated_cost_usd || 0),
                },
              },
              {
                headers: { "Cache-Control": "no-store, no-cache, must-revalidate" },
              }
            );
          }

          // Si Venice renvoie 404/410 (car un autre appel vient de faire /video/complete),
          // vérifier si le fichier MP4 est déjà présent et valide dans Supabase Storage
          if (veniceErr.statusCode === 404 || veniceErr.statusCode === 410) {
            const candidatePath = `generated/venice/${id}.mp4`;
            const { data: pubData } = supabaseAdmin.storage
              .from(VIDEO_STORAGE_BUCKET)
              .getPublicUrl(candidatePath);
            if (pubData?.publicUrl) {
              const headCheck = await fetch(pubData.publicUrl, {
                method: "HEAD",
                cache: "no-store",
                signal: AbortSignal.timeout(8_000),
              }).catch(() => null);
              if (
                headCheck?.ok &&
                Number(headCheck.headers.get("content-length") || 0) > 1024
              ) {
                const recoveredExpiresAt = computeVeniceExpiresAtIso();
                const { data: recoveredRow } = await supabaseAdmin
                  .from("video_generations")
                  .update({
                    status: "completed",
                    video_url: pubData.publicUrl,
                    storage_path: candidatePath,
                    download_url: null,
                    expires_at: recoveredExpiresAt,
                    error_message: null,
                    updated_at: new Date().toISOString(),
                  })
                  .eq("id", id)
                  .select("*")
                  .single();
                return NextResponse.json(
                  {
                    success: true,
                    data: {
                      ...(recoveredRow || {
                        ...row,
                        status: "completed",
                        video_url: pubData.publicUrl,
                        storage_path: candidatePath,
                        error_message: null,
                      }),
                      estimated_cost_usd: Number(row.estimated_cost_usd || 0),
                    },
                  },
                  {
                    headers: { "Cache-Control": "no-store, no-cache, must-revalidate" },
                  }
                );
              }
            }
          }

          // Erreur terminale réelle (422 modération / échec, ou échec avec credits_refunded)
          // Protection atomique Postgres : ne JAMAIS écraser une ligne déjà completed / avec video_url
          const terminalStatus =
            veniceErr.code === "venice_content_policy" ? "nsfw" : "failed";

          const { data: failedRow } = await supabaseAdmin
            .from("video_generations")
            .update({
              status: terminalStatus,
              error_message: veniceErr.message,
              credits_refunded:
                typeof veniceErr.creditsRefunded === "boolean"
                  ? veniceErr.creditsRefunded
                  : row.credits_refunded,
              correlation_id: veniceErr.requestId || row.correlation_id,
              updated_at: new Date().toISOString(),
            })
            .eq("id", id)
            .neq("status", "completed")
            .is("video_url", null)
            .select("*")
            .maybeSingle();

          if (!failedRow) {
            const { data: refreshed } = await supabaseAdmin
              .from("video_generations")
              .select("*")
              .eq("id", id)
              .maybeSingle();
            if (refreshed) {
              return NextResponse.json(
                {
                  success: true,
                  data: {
                    ...refreshed,
                    estimated_cost_usd: Number(refreshed.estimated_cost_usd || 0),
                  },
                },
                { headers: { "Cache-Control": "no-store" } }
              );
            }
          }

          return NextResponse.json(
            {
              success: true,
              data: {
                ...(failedRow || {
                  ...row,
                  status: terminalStatus,
                  error_message: veniceErr.message,
                  credits_refunded: veniceErr.creditsRefunded ?? null,
                }),
                estimated_cost_usd: Number(row.estimated_cost_usd || 0),
              },
            },
            {
              headers: { "Cache-Control": "no-store" },
            }
          );
        }
        throw veniceErr;
      }
    }

    // === BRANCHE HIGGSFIELD (KLING 4.0 — EXISTANT INCHANGÉ) ===
    const upstream = await fetchHiggsfieldJobStatus({
      requestId: row.request_id,
      statusUrl: row.status_url,
    });

    const hasChanged =
      upstream.status !== row.status ||
      upstream.videoUrl !== row.video_url ||
      upstream.expiresAt !== row.expires_at ||
      upstream.errorMessage !== row.error_message;

    if (!hasChanged) {
      return NextResponse.json(
        {
          success: true,
          data: {
            ...row,
            estimated_cost_usd: Number(row.estimated_cost_usd || 0),
          },
        },
        {
          headers: {
            "Cache-Control": "no-store, no-cache, must-revalidate",
          },
        }
      );
    }

    const { data: updated, error: updateError } = await supabaseAdmin
      .from("video_generations")
      .update({
        status: upstream.status,
        video_url: upstream.videoUrl ?? row.video_url,
        expires_at: upstream.expiresAt ?? row.expires_at,
        error_message: upstream.errorMessage ?? row.error_message,
        correlation_id: upstream.correlationId || row.correlation_id,
        updated_at: new Date().toISOString(),
      })
      .eq("id", id)
      .select("*")
      .single();

    const finalRecord = updated || {
      ...row,
      status: upstream.status,
      video_url: upstream.videoUrl ?? row.video_url,
      expires_at: upstream.expiresAt ?? row.expires_at,
      error_message: upstream.errorMessage ?? row.error_message,
    };

    if (updateError) {
      console.error(
        "Erreur mise à jour statut video :",
        sanitizeDiagnosticText(updateError.message)
      );
    }

    return NextResponse.json(
      {
        success: true,
        data: {
          ...finalRecord,
          estimated_cost_usd: Number(finalRecord.estimated_cost_usd || 0),
        },
      },
      {
        headers: {
          "Cache-Control": "no-store, no-cache, must-revalidate",
        },
      }
    );
  } catch (err: unknown) {
    if (err instanceof HiggsfieldClientError) {
      return NextResponse.json(
        {
          success: false,
          code: err.code,
          error: err.message,
        },
        { status: err.statusCode }
      );
    }

    console.error(
      "Exception GET /api/videos/[id]/status :",
      sanitizeDiagnosticText(err)
    );
    return NextResponse.json(
      {
        success: false,
        error: "Erreur serveur lors de la vérification du statut vidéo.",
      },
      { status: 500 }
    );
  }
}
