export type VideoProvider = "higgsfield" | "venice";

export type KlingV4Mode =
  | "text-to-video"
  | "image-to-video"
  | "reference-to-video"
  | "video-edit";

export type MuseV2Mode =
  | "text-to-video"
  | "image-to-video"
  | "reference-to-video"
  | "video-to-video"
  | "extend-video";

export type MuseV2ModelId =
  | "muse-video-2-text-to-video"
  | "muse-video-2-image-to-video"
  | "muse-video-2-reference-to-video"
  | "muse-video-2-video-to-video"
  | "muse-video-2-extend-video";

export type VideoGenerationMode = KlingV4Mode | MuseV2Mode;

export type KlingV4Resolution = "720p" | "1080p";

export type KlingV4TextAspectRatio = "16:9" | "9:16" | "1:1" | "21:9";

export type KlingV4ExtendedAspectRatio = KlingV4TextAspectRatio | "adaptive";

export type MuseV2AspectRatio =
  | "auto"
  | "16:9"
  | "9:16"
  | "1:1"
  | "4:3"
  | "3:4"
  | "21:9";

export type VideoGenerationStatus =
  | "queued"
  | "in_progress"
  | "completed"
  | "failed"
  | "nsfw"
  | "canceled";

export interface VideoGenerationRecord {
  id: string;
  provider?: VideoProvider;
  request_id: string | null;
  idempotency_key: string;
  mode: VideoGenerationMode;
  model_id: string;
  prompt: string | null;
  duration: number;
  resolution: KlingV4Resolution;
  aspect_ratio: string | null;
  input_image_url: string | null;
  end_image_url: string | null;
  status: VideoGenerationStatus;
  status_url: string | null;
  cancel_url: string | null;
  download_url?: string | null;
  storage_path?: string | null;
  thumbnail_url?: string | null;
  execution_duration_ms?: number | null;
  average_execution_time_ms?: number | null;
  credits_refunded?: boolean | null;
  video_url: string | null;
  expires_at: string | null;
  estimated_cost_usd: number;
  error_message: string | null;
  correlation_id: string | null;
  created_by: string;
  created_at: string;
  updated_at: string;
}

export interface VideoQuotaSummary {
  maxDurationSeconds: number;
  maxDailyGenerations: number;
  usedToday: number;
  maxMonthlyBudgetUsd: number;
  usedThisMonthUsd: number;
}

export interface CreateVideoPayload {
  provider?: VideoProvider;
  mode: VideoGenerationMode;
  prompt?: string;
  negative_prompt?: string;
  duration: number;
  resolution: KlingV4Resolution;
  aspect_ratio?: string;
  image_url?: string;
  end_image_url?: string;
  image_urls?: string[];
  video_url?: string;
  video_urls?: string[];
  reference_image_urls?: string[];
  reference_video_urls?: string[];
  reference_audio_urls?: string[];
  thumbnail_url?: string;
  total_input_video_duration_sec?: number;
  idempotency_key?: string;
}
