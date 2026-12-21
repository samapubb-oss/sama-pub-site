import { NextRequest, NextResponse } from "next/server";
import { isAdminAuthorized } from "@/lib/admin-auth";
import { isMuseV2Mode } from "@/lib/venice-models";
import {
  VeniceClientError,
  quoteVeniceVideo,
  sanitizeVeniceDiagnostic,
} from "@/lib/venice";
import { estimateVideoCostUsd } from "@/lib/video-pricing";
import type { KlingV4Mode, KlingV4Resolution } from "@/types/video";

export const dynamic = "force-dynamic";
export const runtime = "nodejs";

/**
 * POST /api/videos/quote
 * Calcule le prix réel en USD via POST /api/v1/video/quote de Venice pour Muse Video 2
 * (ou retourne l'estimation calibrée pour Kling 4.0).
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
          error: "Corps de requête invalide pour le devis vidéo.",
        },
        { status: 400 }
      );
    }

    const provider = body.provider === "venice" ? "venice" : "higgsfield";

    if (provider === "venice") {
      const modeStr = String(body.mode || "text-to-video").trim();
      if (!isMuseV2Mode(modeStr)) {
        return NextResponse.json(
          {
            success: false,
            error: "Mode Muse Video 2 invalide.",
          },
          { status: 400 }
        );
      }

      const result = await quoteVeniceVideo({
        mode: modeStr,
        duration: Number(body.duration || 5),
        aspectRatio:
          typeof body.aspect_ratio === "string" ? body.aspect_ratio : undefined,
        imageUrl:
          typeof body.image_url === "string" ? body.image_url : undefined,
        videoUrl:
          typeof body.video_url === "string" ? body.video_url : undefined,
      });

      return NextResponse.json(
        {
          success: true,
          quoteUsd: result.quoteUsd,
          isExactQuote: result.isExactQuote,
          note: result.note,
        },
        {
          headers: {
            "Cache-Control": "no-store",
          },
        }
      );
    }

    // Fallback estimation locale pour Kling 4.0
    const mode = String(body.mode || "text-to-video") as KlingV4Mode;
    const resolution = (
      body.resolution === "1080p" ? "1080p" : "720p"
    ) as KlingV4Resolution;
    const duration = Number(body.duration || 5);
    const quoteUsd = estimateVideoCostUsd({
      mode,
      duration,
      resolution,
      inputVideosCount: Number(body.inputVideosCount || 0),
      totalInputVideoDurationSec: Number(body.totalInputVideoDurationSec || 0),
    });

    return NextResponse.json({
      success: true,
      quoteUsd,
      isExactQuote: false,
    });
  } catch (err: unknown) {
    if (err instanceof VeniceClientError) {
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
      "Exception POST /api/videos/quote :",
      sanitizeVeniceDiagnostic(err)
    );
    return NextResponse.json(
      {
        success: false,
        error: "Impossible d'obtenir le devis tarifaire vidéo pour le moment.",
      },
      { status: 500 }
    );
  }
}
