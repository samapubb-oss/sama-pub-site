import { NextRequest, NextResponse } from "next/server";
import { getServerSupabaseClient, isAdminAuthorized } from "@/lib/admin-auth";
import { VIDEO_STORAGE_BUCKET } from "@/lib/venice-models";
import {
  cleanupExpiredVeniceStorage,
  getVeniceStorageUsageMb,
  sanitizeVeniceDiagnostic,
} from "@/lib/venice";

export const dynamic = "force-dynamic";
export const runtime = "nodejs";

/**
 * POST /api/videos/cleanup
 * Permet de libérer immédiatement l'espace Supabase Storage (`videos-studio`) pour préserver le forfait gratuit :
 * - scope: "expired" (défaut) -> purge les MP4 expirés (> 6h) + tous les fichiers d'entrée temporaires > 5 min
 * - scope: "single" + videoId -> supprime uniquement le MP4 d'une vidéo déjà téléchargée (conserve le prompt/historique)
 * - scope: "all_files" -> vide tous les fichiers temporaires & MP4 du bucket `videos-studio` (conserve l'historique texte)
 */
export async function POST(req: NextRequest) {
  try {
    if (!isAdminAuthorized(req)) {
      return NextResponse.json(
        { success: false, error: "Accès non autorisé." },
        { status: 401 }
      );
    }

    const body = await req.json().catch(() => ({}));
    const scope = String(body?.scope || "expired");
    const supabaseAdmin = getServerSupabaseClient();

    if (scope === "single") {
      const videoId = String(body?.videoId || "").trim();
      if (!videoId || videoId.length < 8) {
        return NextResponse.json(
          { success: false, error: "Identifiant de vidéo invalide." },
          { status: 400 }
        );
      }

      const { data: row } = await supabaseAdmin
        .from("video_generations")
        .select("id, storage_path")
        .eq("id", videoId)
        .maybeSingle();

      if (row?.storage_path) {
        await supabaseAdmin.storage
          .from(VIDEO_STORAGE_BUCKET)
          .remove([row.storage_path]);
      }

      const nowIso = new Date().toISOString();
      await supabaseAdmin
        .from("video_generations")
        .update({
          storage_path: null,
          video_url: null,
          expires_at: nowIso,
          updated_at: nowIso,
        })
        .eq("id", videoId);

      const storageUsageMb = await getVeniceStorageUsageMb(supabaseAdmin);
      return NextResponse.json({
        success: true,
        storageUsageMb,
        message: "Fichier supprimé du cloud Supabase (espace libéré).",
      });
    }

    const summary = await cleanupExpiredVeniceStorage(supabaseAdmin, {
      force: true,
      purgeRecentInputsMinutes: scope === "all_files" ? 0 : 5,
      purgeAllGeneratedVideos: scope === "all_files",
    });

    const storageUsageMb = await getVeniceStorageUsageMb(supabaseAdmin);
    const freedMb = Math.round((summary.freedBytes / (1024 * 1024)) * 100) / 100;

    return NextResponse.json({
      success: true,
      ...summary,
      freedMb,
      storageUsageMb,
      message:
        summary.deletedVideoFiles + summary.deletedInputFiles > 0
          ? `Espace libéré : ${freedMb.toFixed(1)} Mo (${summary.deletedVideoFiles} vidéo(s), ${summary.deletedInputFiles} fichier(s) temporaire(s)).`
          : "Aucun fichier expiré à nettoyer pour le moment.",
    });
  } catch (err: unknown) {
    console.error(
      "Exception POST /api/videos/cleanup :",
      sanitizeVeniceDiagnostic(err)
    );
    return NextResponse.json(
      {
        success: false,
        error: "Erreur lors du nettoyage du stockage Supabase.",
      },
      { status: 500 }
    );
  }
}
