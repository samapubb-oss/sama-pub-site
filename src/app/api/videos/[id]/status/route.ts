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
  downloadFromVeniceDownloadUrl,
  persistVeniceVideoToStorage,
  retrieveVeniceVideo,
  revokeVeniceDownloadUrl,
  sanitizeVeniceDiagnostic,
} from "@/lib/venice";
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

        // 2. Enregistrer l'URL permanente dans Supabase avant de nettoyer chez Venice
        const { data: completedRow, error: completeUpdateErr } = await supabaseAdmin
          .from("video_generations")
          .update({
            status: "completed",
            video_url: stored.publicUrl,
            storage_path: stored.storagePath,
            download_url: null, // lien privé purgé après téléchargement
            expires_at: null, // hébergé durablement dans notre stockage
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
          expires_at: null,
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

          // Erreur terminale (422 modération / échec, 404/410 expiré, ou échec avec credits_refunded)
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
            .select("*")
            .single();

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
