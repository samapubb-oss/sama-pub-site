import crypto from "crypto";
import { NextRequest, NextResponse } from "next/server";
import { getServerSupabaseClient, isAdminAuthorized } from "@/lib/admin-auth";
import {
  ALLOWED_VENICE_AUDIO_MIME_TYPES,
  ALLOWED_VENICE_IMAGE_MIME_TYPES,
  ALLOWED_VENICE_VIDEO_MIME_TYPES,
  MAX_VENICE_AUDIO_BYTES,
  MAX_VENICE_IMAGE_BYTES,
  MAX_VENICE_VIDEO_BYTES,
  VIDEO_STORAGE_BUCKET,
} from "@/lib/venice-models";
import { sanitizeVeniceDiagnostic } from "@/lib/venice";

export const dynamic = "force-dynamic";
export const runtime = "nodejs";

function inferExtension(contentType: string): string {
  switch (contentType) {
    case "image/jpeg":
    case "image/jpg":
      return "jpg";
    case "image/png":
      return "png";
    case "image/webp":
      return "webp";
    case "image/gif":
      return "gif";
    case "video/mp4":
      return "mp4";
    case "video/quicktime":
      return "mov";
    case "video/webm":
      return "webm";
    case "audio/mpeg":
    case "audio/mp3":
      return "mp3";
    case "audio/wav":
    case "audio/x-wav":
      return "wav";
    case "audio/mp4":
      return "m4a";
    case "audio/ogg":
      return "ogg";
    default:
      return "bin";
  }
}

/**
 * POST /api/videos/storage-upload
 * Prépare un upload direct navigateur -> Supabase Storage (`videos-studio`) pour les médias
 * de référence Muse Video 2 (images, vidéos, audios) afin de ne jamais dépasser la limite
 * de 4,5 Mo des routes API serverless Vercel.
 */
export async function POST(req: NextRequest) {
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

    const body = await req.json().catch(() => null);
    if (!body || typeof body !== "object") {
      return NextResponse.json(
        {
          success: false,
          error: "Paramètres d'upload invalides.",
        },
        { status: 400 }
      );
    }

    const rawMime = String(body.contentType || "").trim().toLowerCase();
    const normalizedMime = rawMime === "image/jpg" ? "image/jpeg" : rawMime;
    const sizeBytes = Number(body.sizeBytes || 0);

    const isImage = (
      ALLOWED_VENICE_IMAGE_MIME_TYPES as readonly string[]
    ).includes(normalizedMime);
    const isVideo = (
      ALLOWED_VENICE_VIDEO_MIME_TYPES as readonly string[]
    ).includes(normalizedMime);
    const isAudio = (
      ALLOWED_VENICE_AUDIO_MIME_TYPES as readonly string[]
    ).includes(normalizedMime);

    if (!isImage && !isVideo && !isAudio) {
      return NextResponse.json(
        {
          success: false,
          error:
            "Format non supporté. Utilisez des images (JPG, PNG, WebP, GIF), des vidéos (MP4, MOV, WebM) ou des pistes audio (MP3, WAV).",
        },
        { status: 415 }
      );
    }

    const maxBytes = isVideo
      ? MAX_VENICE_VIDEO_BYTES
      : isAudio
      ? MAX_VENICE_AUDIO_BYTES
      : MAX_VENICE_IMAGE_BYTES;

    if (!Number.isFinite(sizeBytes) || sizeBytes <= 0 || sizeBytes > maxBytes) {
      const maxMb = Math.round(maxBytes / (1024 * 1024));
      return NextResponse.json(
        {
          success: false,
          error: `Fichier trop lourd (max ${maxMb} Mo). Compressez-le puis réessayez.`,
        },
        { status: 413 }
      );
    }

    const folder = isVideo ? "videos" : isAudio ? "audios" : "images";
    const ext = inferExtension(normalizedMime);
    const filePath = `inputs/venice/${folder}/${Date.now()}-${crypto.randomUUID().slice(0, 12)}.${ext}`;

    const supabaseAdmin = getServerSupabaseClient();
    const { data: signed, error: signError } = await supabaseAdmin.storage
      .from(VIDEO_STORAGE_BUCKET)
      .createSignedUploadUrl(filePath);

    if (signError || !signed?.signedUrl) {
      console.error(
        "Erreur createSignedUploadUrl Supabase :",
        sanitizeVeniceDiagnostic(signError?.message || "unknown")
      );
      return NextResponse.json(
        {
          success: false,
          error:
            "Impossible de préparer l'espace de stockage Supabase pour ce média.",
        },
        { status: 500 }
      );
    }

    const { data: pubData } = supabaseAdmin.storage
      .from(VIDEO_STORAGE_BUCKET)
      .getPublicUrl(filePath);

    return NextResponse.json({
      success: true,
      signedUrl: signed.signedUrl,
      token: signed.token,
      path: filePath,
      publicUrl: pubData.publicUrl,
      contentType: normalizedMime,
    });
  } catch (err: unknown) {
    console.error(
      "Exception POST /api/videos/storage-upload :",
      sanitizeVeniceDiagnostic(err)
    );
    return NextResponse.json(
      {
        success: false,
        error: "Erreur serveur lors de la préparation de l'upload média.",
      },
      { status: 500 }
    );
  }
}
