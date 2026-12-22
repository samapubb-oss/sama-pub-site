import type {
  MuseV2AspectRatio,
  MuseV2Mode,
  MuseV2ModelId,
} from "@/types/video";

/**
 * Spécifications vérifiées en direct via GET https://api.venice.ai/api/v1/models?type=video
 * et la validation de schéma officielle de POST /api/v1/video/queue.
 *
 * Points clés confirmés :
 * - Tous les modèles Muse Video 2 génèrent en 720p, durée entière de 4s à 30s.
 * - L'audio (dialogues, musique, effets sonores) est TOUJOURS généré nativement :
 *   le paramètre `audio` est refusé (400) s'il est envoyé.
 * - `aspect_ratio` est OBLIGATOIRE sur les 5 modèles.
 * - `end_image_url` n'est accepté sur aucun modèle Muse Video 2.
 */
export const MUSE_V2_MIN_DURATION = 4;
export const MUSE_V2_MAX_DURATION = 30;
export const MUSE_V2_DEFAULT_DURATION = 5;
export const MUSE_V2_DEFAULT_ASPECT_RATIO: MuseV2AspectRatio = "9:16";
export const MUSE_V2_RESOLUTION = "720p" as const;

export const MUSE_V2_BASE_RATE_PER_SECOND_USD = 0.05;

export const MUSE_V2_MAX_REFERENCE_IMAGES = 20;
export const MUSE_V2_MAX_REFERENCE_AUDIOS = 5;
export const MUSE_V2_MAX_AUDIO_DURATION_SEC = 30;
// En mode video-to-video : 1 vidéo principale (`video_url`) + jusqu'à 4 `reference_video_urls` = 5 vidéos max totalisant 30s.
export const MUSE_V2_MAX_ADDITIONAL_REFERENCE_VIDEOS = 4;
export const MUSE_V2_MAX_TOTAL_VIDEOS_IN_EDIT = 5;
export const MUSE_V2_MAX_TOTAL_EDIT_VIDEO_DURATION_SEC = 30;

export const ALLOWED_VENICE_IMAGE_MIME_TYPES = [
  "image/jpeg",
  "image/jpg",
  "image/png",
  "image/webp",
  "image/gif",
] as const;

export const ALLOWED_VENICE_VIDEO_MIME_TYPES = [
  "video/mp4",
  "video/quicktime",
  "video/webm",
] as const;

export const ALLOWED_VENICE_AUDIO_MIME_TYPES = [
  "audio/mpeg",
  "audio/mp3",
  "audio/wav",
  "audio/x-wav",
  "audio/mp4",
  "audio/ogg",
] as const;

export const MAX_VENICE_IMAGE_BYTES = 15 * 1024 * 1024; // 15 Mo
export const MAX_VENICE_VIDEO_BYTES = 50 * 1024 * 1024; // 50 Mo
export const MAX_VENICE_AUDIO_BYTES = 15 * 1024 * 1024; // 15 Mo

export const VIDEO_STORAGE_BUCKET = "videos-studio";

/**
 * Rétention courte par défaut sur Supabase Storage (forfait gratuit préservé) :
 * - Vidéos générées Muse Video 2 : 6 heures (configurable via VIDEO_STORAGE_RETENTION_HOURS)
 * - Fichiers de référence temporaires (images/vidéos/audios uploadés) : 2 heures
 */
export const VENICE_DEFAULT_VIDEO_RETENTION_HOURS = 6;
export const VENICE_DEFAULT_INPUT_RETENTION_HOURS = 2;

export interface MuseV2ModeDefinition {
  mode: MuseV2Mode;
  modelId: MuseV2ModelId;
  label: string;
  shortLabel: string;
  description: string;
  allowedAspectRatios: readonly MuseV2AspectRatio[];
  defaultAspectRatio: MuseV2AspectRatio;
  maxPromptLength: number;
  requiresImage: boolean;
  requiresVideo: boolean;
  supportsRefImages: boolean;
  supportsRefVideos: boolean;
  supportsRefAudios: boolean;
  requiresAtLeastOneRef: boolean;
  quoteRequiresVideoUrl: boolean;
}

export const MUSE_V2_MODES: Record<MuseV2Mode, MuseV2ModeDefinition> = {
  "text-to-video": {
    mode: "text-to-video",
    modelId: "muse-video-2-text-to-video",
    label: "Texte",
    shortLabel: "Texte",
    description:
      "Transforme votre description en vidéo 720p (4–30 s) avec dialogues, musique et effets sonores natifs.",
    allowedAspectRatios: ["9:16", "16:9", "1:1", "4:3", "3:4", "21:9"],
    defaultAspectRatio: "9:16",
    maxPromptLength: 10000,
    requiresImage: false,
    requiresVideo: false,
    supportsRefImages: false,
    supportsRefVideos: false,
    supportsRefAudios: false,
    requiresAtLeastOneRef: false,
    quoteRequiresVideoUrl: false,
  },
  "image-to-video": {
    mode: "image-to-video",
    modelId: "muse-video-2-image-to-video",
    label: "Image",
    shortLabel: "Image",
    description:
      "Anime une image de départ (1er plan) avec mouvements de caméra, dialogues et sons synchronisés.",
    allowedAspectRatios: ["9:16", "16:9", "1:1", "4:3", "3:4", "21:9", "auto"],
    defaultAspectRatio: "9:16",
    maxPromptLength: 9964,
    requiresImage: true,
    requiresVideo: false,
    supportsRefImages: false,
    supportsRefVideos: false,
    supportsRefAudios: false,
    requiresAtLeastOneRef: false,
    quoteRequiresVideoUrl: false,
  },
  "reference-to-video": {
    mode: "reference-to-video",
    modelId: "muse-video-2-reference-to-video",
    label: "Références",
    shortLabel: "Références",
    description:
      "Guidez la scène avec jusqu'à 20 images (@Image1…) et 5 extraits audio/voix (@Audio1…, 30 s max par piste).",
    allowedAspectRatios: ["9:16", "16:9", "1:1", "4:3", "3:4", "21:9"],
    defaultAspectRatio: "9:16",
    maxPromptLength: 10000,
    requiresImage: false,
    requiresVideo: false,
    supportsRefImages: true,
    supportsRefVideos: false,
    supportsRefAudios: true,
    requiresAtLeastOneRef: true,
    quoteRequiresVideoUrl: false,
  },
  "video-to-video": {
    mode: "video-to-video",
    modelId: "muse-video-2-video-to-video",
    label: "Modifier",
    shortLabel: "Modifier",
    description:
      "Transformez une vidéo existante (style, sujets, mouvement, son) avec jusqu'à 5 vidéos (30 s au total), 20 images et 5 audios.",
    allowedAspectRatios: ["9:16", "16:9", "auto"],
    defaultAspectRatio: "9:16",
    maxPromptLength: 10000,
    requiresImage: false,
    requiresVideo: true,
    supportsRefImages: true,
    supportsRefVideos: true,
    supportsRefAudios: true,
    requiresAtLeastOneRef: false,
    quoteRequiresVideoUrl: true,
  },
  "extend-video": {
    mode: "extend-video",
    modelId: "muse-video-2-extend-video",
    label: "Prolonger",
    shortLabel: "Prolonger",
    description:
      "Prolongez une vidéo en continuant depuis sa dernière image (seule la nouvelle séquence de 4–30 s est générée).",
    allowedAspectRatios: ["9:16", "16:9", "auto"],
    defaultAspectRatio: "9:16",
    maxPromptLength: 10000,
    requiresImage: false,
    requiresVideo: true,
    supportsRefImages: true,
    supportsRefVideos: false,
    supportsRefAudios: true,
    requiresAtLeastOneRef: false,
    quoteRequiresVideoUrl: true,
  },
};

export const MUSE_V2_MODE_ORDER: readonly MuseV2Mode[] = [
  "text-to-video",
  "image-to-video",
  "reference-to-video",
  "video-to-video",
  "extend-video",
] as const;

export function isMuseV2Mode(mode: string): mode is MuseV2Mode {
  return mode in MUSE_V2_MODES;
}

export function getMuseModelLabel(modelId: string): string {
  switch (modelId) {
    case "muse-video-2-text-to-video":
      return "Muse Video 2 · Texte";
    case "muse-video-2-image-to-video":
      return "Muse Video 2 · Image";
    case "muse-video-2-reference-to-video":
      return "Muse Video 2 · Références";
    case "muse-video-2-video-to-video":
      return "Muse Video 2 · Modifier";
    case "muse-video-2-extend-video":
      return "Muse Video 2 · Prolonger";
    default:
      return modelId.startsWith("muse-video-2")
        ? "Muse Video 2"
        : "Kling 4.0";
  }
}

export function estimateMuseFallbackCostUsd(durationSeconds: number): number {
  const safe = Number.isFinite(durationSeconds)
    ? Math.max(MUSE_V2_MIN_DURATION, Math.min(MUSE_V2_MAX_DURATION, Math.round(durationSeconds)))
    : MUSE_V2_DEFAULT_DURATION;
  return Math.round(safe * MUSE_V2_BASE_RATE_PER_SECOND_USD * 10000) / 10000;
}
