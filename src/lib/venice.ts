import crypto from "crypto";
import type { SupabaseClient } from "@supabase/supabase-js";
import type { Database } from "@/types/database.types";
import type {
  CreateVideoPayload,
  MuseV2AspectRatio,
  MuseV2Mode,
  MuseV2ModelId,
} from "@/types/video";
import {
  MUSE_V2_MAX_ADDITIONAL_REFERENCE_VIDEOS,
  MUSE_V2_MAX_DURATION,
  MUSE_V2_MAX_REFERENCE_AUDIOS,
  MUSE_V2_MAX_REFERENCE_IMAGES,
  MUSE_V2_MIN_DURATION,
  MUSE_V2_MODES,
  MUSE_V2_RESOLUTION,
  VENICE_DEFAULT_INPUT_RETENTION_HOURS,
  VENICE_DEFAULT_VIDEO_RETENTION_HOURS,
  VIDEO_STORAGE_BUCKET,
  estimateMuseFallbackCostUsd,
  isMuseV2Mode,
} from "@/lib/venice-models";
import { getVideoGuardrailsConfig } from "@/lib/higgsfield";

if (typeof window !== "undefined") {
  throw new Error(
    "Module serveur uniquement : la clé VENICE_API_KEY ne doit jamais être importée côté navigateur."
  );
}

export const VENICE_API_BASE_URL = "https://api.venice.ai/api/v1";
const VENICE_HTTP_TIMEOUT_MS = 35_000;
const VENICE_DOWNLOAD_TIMEOUT_MS = 90_000;

export class VeniceClientError extends Error {
  public readonly statusCode: number;
  public readonly code: string;
  public readonly retryable?: boolean;
  public readonly creditsRefunded?: boolean;
  public readonly requestId?: string;
  public readonly isTransient?: boolean;
  public readonly suggestedPrompt?: string;

  constructor(params: {
    message: string;
    statusCode: number;
    code: string;
    retryable?: boolean;
    creditsRefunded?: boolean;
    requestId?: string;
    isTransient?: boolean;
    suggestedPrompt?: string;
  }) {
    super(params.message);
    this.name = "VeniceClientError";
    this.statusCode = params.statusCode;
    this.code = params.code;
    this.retryable = params.retryable;
    this.creditsRefunded = params.creditsRefunded;
    this.requestId = params.requestId;
    this.isTransient = params.isTransient;
    this.suggestedPrompt = params.suggestedPrompt;
  }
}

/**
 * Supprime tout secret éventuel (clé Venice, URLs pré-signées privées, soldes) des journaux serveur.
 */
export function sanitizeVeniceDiagnostic(raw: unknown): string {
  const str =
    typeof raw === "string"
      ? raw
      : raw instanceof Error
      ? raw.message
      : JSON.stringify(raw || "");
  return str
    .replace(/VENICE_[A-Z0-9_]*_[A-Za-z0-9_-]{8,}/gi, "[VENICE_KEY_REDACTED]")
    .replace(/Bearer\s+[A-Za-z0-9._:-]+/gi, "Bearer [REDACTED]")
    .replace(/https?:\/\/private-share\.venice\.ai\/[^\s"']+/gi, "[PRIVATE_DOWNLOAD_URL]")
    .replace(/data:(image|video|audio)\/[a-z0-9.+-]+;base64,[A-Za-z0-9+/=]{32,}/gi, "[DATA_URL_REDACTED]")
    .slice(0, 600);
}

/**
 * Lit la clé API Venice exclusivement depuis les variables d'environnement serveur.
 * Ne jamais coder de clé en dur dans le code source.
 */
function resolveVeniceApiKey(): string {
  const key = (process.env.VENICE_API_KEY || "").trim().replace(/^["']|["']$/g, "");
  if (!key) {
    throw new VeniceClientError({
      message:
        "Clé API Venice non configurée côté serveur. Ajoutez la variable VENICE_API_KEY dans votre environnement serveur (.env.local ou Vercel).",
      statusCode: 503,
      code: "venice_missing_api_key",
    });
  }
  return key;
}

function isAllowedMediaInputUrl(value: string): boolean {
  const trimmed = value.trim();
  if (!trimmed) return false;
  if (trimmed.startsWith("data:")) {
    return /^data:(image|video|audio)\/[a-z0-9.+-]+;base64,[A-Za-z0-9+/=\s]+$/i.test(
      trimmed
    );
  }
  try {
    const u = new URL(trimmed);
    return u.protocol === "https:" || u.protocol === "http:";
  } catch {
    return false;
  }
}

function extractVeniceErrorDetail(body: unknown): {
  rawMessage: string;
  fieldDetails: string;
  retryable?: boolean;
  creditsRefunded?: boolean;
  isProviderContentPolicy: boolean;
  requestId?: string;
  suggestedPrompt?: string;
} {
  if (!body || typeof body !== "object") {
    return {
      rawMessage: "",
      fieldDetails: "",
      isProviderContentPolicy: false,
    };
  }

  const obj = body as Record<string, unknown>;
  const requestId =
    typeof obj.venice_request_id === "string"
      ? obj.venice_request_id
      : typeof obj.inference_request_id === "string"
      ? obj.inference_request_id
      : undefined;

  let rawMessage = "";
  let isProviderContentPolicy = false;
  let creditsRefunded =
    typeof obj.credits_refunded === "boolean" ? obj.credits_refunded : undefined;

  if (typeof obj.error === "string") {
    rawMessage = obj.error;
  } else if (obj.error && typeof obj.error === "object") {
    const nested = obj.error as Record<string, unknown>;
    if (typeof nested.message === "string") rawMessage = nested.message;
    if (nested.type === "provider_content_policy") {
      isProviderContentPolicy = true;
    }
    if (typeof nested.credits_refunded === "boolean") {
      creditsRefunded = nested.credits_refunded;
    }
  } else if (typeof obj.message === "string") {
    rawMessage = obj.message;
  }

  let fieldDetails = "";
  if (Array.isArray(obj.issues) && obj.issues.length > 0) {
    const parts: string[] = [];
    for (const issue of obj.issues.slice(0, 3)) {
      if (issue && typeof issue === "object") {
        const i = issue as Record<string, unknown>;
        const path = Array.isArray(i.path) ? i.path.join(".") : "";
        const msg = typeof i.message === "string" ? i.message : "";
        if (msg) {
          parts.push(path ? `${path} : ${msg}` : msg);
        }
      }
    }
    fieldDetails = parts.join(" · ");
  }

  const retryable =
    typeof obj.retryable === "boolean" ? obj.retryable : undefined;
  const suggestedPrompt =
    typeof obj.suggested_prompt === "string" ? obj.suggested_prompt : undefined;

  return {
    rawMessage,
    fieldDetails,
    retryable,
    creditsRefunded,
    isProviderContentPolicy,
    requestId,
    suggestedPrompt,
  };
}

/**
 * Traduit chaque code d'erreur HTTP Venice en message clair en français,
 * sans jamais exposer le solde ni de clé API.
 */
function mapVeniceHttpErrorToFrench(
  status: number,
  body: unknown,
  context: "quote" | "queue" | "retrieve" | "complete" | "download"
): VeniceClientError {
  const info = extractVeniceErrorDetail(body);

  if (status === 400) {
    const detail = info.fieldDetails || info.rawMessage;
    const msg =
      context === "retrieve" && !info.creditsRefunded
        ? "Identifiant de génération introuvable ou paramètre de suivi invalide chez Venice."
        : detail
        ? `Paramètre invalide : ${sanitizeVeniceDiagnostic(detail)}`
        : "Un paramètre de la demande vidéo est invalide. Vérifiez la durée, le format et les fichiers fournis.";
    return new VeniceClientError({
      message: msg,
      statusCode: 400,
      code: "venice_invalid_parameter",
      creditsRefunded: info.creditsRefunded,
      requestId: info.requestId,
    });
  }

  if (status === 401) {
    return new VeniceClientError({
      message:
        "Clé API Venice refusée ou invalide (401). Vérifiez la variable serveur VENICE_API_KEY.",
      statusCode: 401,
      code: "venice_invalid_api_key",
      requestId: info.requestId,
    });
  }

  if (status === 402) {
    // Alerte interne dans les logs serveur sans exposer aucun chiffre de solde au client
    console.error(
      `[ALERTE SOLDE VENICE] Solde Venice insuffisant lors de /video/${context} (requestId=${info.requestId || "n/a"}). Rechargez le compte Venice.`
    );
    return new VeniceClientError({
      message:
        "Solde API Venice insuffisant pour lancer cette génération. Veuillez recharger le compte Venice avant de réessayer.",
      statusCode: 402,
      code: "venice_insufficient_balance",
      requestId: info.requestId,
    });
  }

  if (status === 403) {
    return new VeniceClientError({
      message:
        "Accès refusé par Venice (restriction régionale ou IP non autorisée pour cette clé API).",
      statusCode: 403,
      code: "venice_forbidden",
      requestId: info.requestId,
    });
  }

  if (status === 404 || status === 410) {
    return new VeniceClientError({
      message:
        context === "queue"
          ? "Le modèle Muse Video 2 demandé est introuvable chez Venice."
          : "Le média généré n'est plus disponible chez Venice (expiré ou déjà supprimé).",
      statusCode: status,
      code: "venice_media_unavailable",
      requestId: info.requestId,
    });
  }

  if (status === 413) {
    return new VeniceClientError({
      message:
        "Fichiers trop lourds pour l'API Venice (413). Compressez vos images, vidéos ou pistes audio puis réessayez.",
      statusCode: 413,
      code: "venice_payload_too_large",
      creditsRefunded: info.creditsRefunded,
      requestId: info.requestId,
    });
  }

  if (status === 422) {
    const refundNote =
      info.creditsRefunded === true
        ? " Vos crédits ont été automatiquement remboursés par Venice."
        : info.creditsRefunded === false
        ? " Les crédits de cette tentative n'ont pas été remboursés."
        : "";

    let baseMessage: string;
    if (info.isProviderContentPolicy || info.retryable === false) {
      baseMessage =
        "Contenu refusé par la modération Venice / Muse Video 2 (blocage strict : relancer le même prompt échouera — reformulez votre demande).";
    } else if (info.retryable === true) {
      baseMessage =
        "Le rendu vidéo a échoué chez Venice (erreur potentiellement temporaire : vous pouvez ajuster et relancer manuellement).";
    } else {
      baseMessage =
        "Contenu refusé par la modération ou échec du rendu vidéo chez Venice.";
    }

    return new VeniceClientError({
      message: `${baseMessage}${refundNote}`,
      statusCode: 422,
      code:
        info.isProviderContentPolicy || info.retryable === false
          ? "venice_content_policy"
          : "venice_generation_failed",
      retryable: info.retryable,
      creditsRefunded: info.creditsRefunded,
      requestId: info.requestId,
      suggestedPrompt: info.suggestedPrompt,
    });
  }

  if (status === 429) {
    return new VeniceClientError({
      message:
        "Trop de requêtes envoyées à Venice (429). Veuillez patienter quelques instants puis réessayer.",
      statusCode: 429,
      code: "venice_rate_limited",
      isTransient: true,
      requestId: info.requestId,
    });
  }

  if (status === 503) {
    const hasSavedFailure = typeof info.creditsRefunded === "boolean";
    const refundNote =
      info.creditsRefunded === true
        ? " Les crédits ont été remboursés par Venice."
        : "";
    return new VeniceClientError({
      message: hasSavedFailure
        ? `Le modèle Muse Video 2 était saturé lors du traitement (503).${refundNote} Veuillez réessayer dans quelques minutes.`
        : "Le modèle Muse Video 2 est temporairement saturé ou indisponible (503). Veuillez patienter puis réessayer.",
      statusCode: 503,
      code: "venice_service_unavailable",
      creditsRefunded: info.creditsRefunded,
      isTransient: !hasSavedFailure,
      requestId: info.requestId,
    });
  }

  const refundNote =
    info.creditsRefunded === true
      ? " Les crédits ont été remboursés par Venice."
      : "";
  return new VeniceClientError({
    message: `Erreur du serveur Venice (${status}).${refundNote} Veuillez réessayer ultérieurement.`,
    statusCode: status >= 500 ? 502 : status,
    code: "venice_upstream_error",
    creditsRefunded: info.creditsRefunded,
    isTransient: status >= 500 && typeof info.creditsRefunded !== "boolean",
    requestId: info.requestId,
  });
}

export interface ValidatedVeniceRequest {
  mode: MuseV2Mode;
  modelId: MuseV2ModelId;
  prompt: string;
  negativePrompt?: string;
  duration: number;
  resolution: "720p";
  aspectRatio: MuseV2AspectRatio;
  imageUrl?: string;
  videoUrl?: string;
  referenceImageUrls: string[];
  referenceVideoUrls: string[];
  referenceAudioUrls: string[];
  thumbnailUrl?: string;
  idempotencyKey: string;
  /** Payload strictement filtré : uniquement les champs acceptés par ce modèle sur POST /video/queue */
  queueBody: Record<string, unknown>;
}

/**
 * Valide l'entrée utilisateur et construit un payload strictement conforme
 * au modèle Muse Video 2 ciblé (aucun champ inconnu ou non supporté).
 */
export function validateAndBuildVeniceRequest(
  raw: Partial<CreateVideoPayload>
): ValidatedVeniceRequest {
  const guardrails = getVideoGuardrailsConfig();
  const modeStr = String(raw.mode || "").trim();

  if (!isMuseV2Mode(modeStr)) {
    throw new VeniceClientError({
      message:
        "Mode Muse Video 2 invalide. Choisissez Texte, Image, Références, Modifier ou Prolonger.",
      statusCode: 400,
      code: "invalid_mode",
    });
  }

  const def = MUSE_V2_MODES[modeStr];

  const prompt = typeof raw.prompt === "string" ? raw.prompt.trim() : "";
  if (!prompt) {
    throw new VeniceClientError({
      message: "Le prompt est obligatoire pour générer une vidéo avec Muse Video 2.",
      statusCode: 400,
      code: "missing_prompt",
    });
  }
  if (prompt.length > def.maxPromptLength) {
    throw new VeniceClientError({
      message: `Le prompt dépasse la limite maximale de ${def.maxPromptLength} caractères pour ${def.label}.`,
      statusCode: 400,
      code: "prompt_too_long",
    });
  }

  const negativePrompt =
    typeof raw.negative_prompt === "string" ? raw.negative_prompt.trim() : "";
  if (negativePrompt.length > def.maxPromptLength) {
    throw new VeniceClientError({
      message: `Le prompt négatif dépasse ${def.maxPromptLength} caractères.`,
      statusCode: 400,
      code: "negative_prompt_too_long",
    });
  }

  const duration = Number(raw.duration);
  if (
    !Number.isInteger(duration) ||
    duration < MUSE_V2_MIN_DURATION ||
    duration > MUSE_V2_MAX_DURATION
  ) {
    throw new VeniceClientError({
      message: `La durée Muse Video 2 doit être un entier compris entre ${MUSE_V2_MIN_DURATION} et ${MUSE_V2_MAX_DURATION} secondes.`,
      statusCode: 400,
      code: "invalid_duration",
    });
  }
  if (duration > guardrails.maxDurationSeconds) {
    throw new VeniceClientError({
      message: `La durée demandée (${duration} s) dépasse la limite maximale configurée (${guardrails.maxDurationSeconds} s).`,
      statusCode: 400,
      code: "duration_limit_exceeded",
    });
  }

  const rawAspectRatio = String(
    raw.aspect_ratio || def.defaultAspectRatio
  ).trim() as MuseV2AspectRatio;
  if (!def.allowedAspectRatios.includes(rawAspectRatio)) {
    throw new VeniceClientError({
      message: `Format "${rawAspectRatio}" non accepté pour Muse Video 2 (${def.label}). Formats autorisés : ${def.allowedAspectRatios.join(", ")}.`,
      statusCode: 400,
      code: "invalid_aspect_ratio",
    });
  }

  const imageUrl =
    typeof raw.image_url === "string" && raw.image_url.trim()
      ? raw.image_url.trim()
      : undefined;
  const videoUrl =
    typeof raw.video_url === "string" && raw.video_url.trim()
      ? raw.video_url.trim()
      : undefined;

  const referenceImageUrls = Array.isArray(raw.reference_image_urls)
    ? raw.reference_image_urls
        .filter((u): u is string => typeof u === "string" && u.trim().length > 0)
        .map((u) => u.trim())
    : [];

  const referenceVideoUrls = Array.isArray(raw.reference_video_urls)
    ? raw.reference_video_urls
        .filter((u): u is string => typeof u === "string" && u.trim().length > 0)
        .map((u) => u.trim())
    : [];

  const referenceAudioUrls = Array.isArray(raw.reference_audio_urls)
    ? raw.reference_audio_urls
        .filter((u): u is string => typeof u === "string" && u.trim().length > 0)
        .map((u) => u.trim())
    : [];

  // Validation des champs requis selon le mode exact
  if (def.requiresImage) {
    if (!imageUrl || !isAllowedMediaInputUrl(imageUrl)) {
      throw new VeniceClientError({
        message: "Une image de départ valide est obligatoire en mode Image.",
        statusCode: 400,
        code: "missing_image_url",
      });
    }
  }

  if (def.requiresVideo) {
    if (!videoUrl || !isAllowedMediaInputUrl(videoUrl)) {
      throw new VeniceClientError({
        message: `Une vidéo source valide est obligatoire pour le mode ${def.label}.`,
        statusCode: 400,
        code: "missing_video_url",
      });
    }
  }

  if (def.supportsRefImages) {
    if (referenceImageUrls.length > MUSE_V2_MAX_REFERENCE_IMAGES) {
      throw new VeniceClientError({
        message: `Maximum ${MUSE_V2_MAX_REFERENCE_IMAGES} images de référence autorisées pour Muse Video 2.`,
        statusCode: 400,
        code: "too_many_reference_images",
      });
    }
    for (const url of referenceImageUrls) {
      if (!isAllowedMediaInputUrl(url)) {
        throw new VeniceClientError({
          message: "Une des images de référence fournies possède une URL invalide.",
          statusCode: 400,
          code: "invalid_reference_image",
        });
      }
    }
  }

  if (def.supportsRefAudios) {
    if (referenceAudioUrls.length > MUSE_V2_MAX_REFERENCE_AUDIOS) {
      throw new VeniceClientError({
        message: `Maximum ${MUSE_V2_MAX_REFERENCE_AUDIOS} pistes audio de référence autorisées pour Muse Video 2.`,
        statusCode: 400,
        code: "too_many_reference_audios",
      });
    }
    for (const url of referenceAudioUrls) {
      if (!isAllowedMediaInputUrl(url)) {
        throw new VeniceClientError({
          message: "Une des pistes audio de référence possède une URL invalide.",
          statusCode: 400,
          code: "invalid_reference_audio",
        });
      }
    }
  }

  if (def.supportsRefVideos) {
    if (referenceVideoUrls.length > MUSE_V2_MAX_ADDITIONAL_REFERENCE_VIDEOS) {
      throw new VeniceClientError({
        message: `Maximum ${MUSE_V2_MAX_ADDITIONAL_REFERENCE_VIDEOS} vidéos additionnelles (5 vidéos au total avec la vidéo source) autorisées en mode Modifier.`,
        statusCode: 400,
        code: "too_many_reference_videos",
      });
    }
    for (const url of referenceVideoUrls) {
      if (!isAllowedMediaInputUrl(url)) {
        throw new VeniceClientError({
          message: "Une des vidéos de référence fournies possède une URL invalide.",
          statusCode: 400,
          code: "invalid_reference_video",
        });
      }
    }
  }

  if (def.requiresAtLeastOneRef) {
    if (referenceImageUrls.length === 0 && !imageUrl) {
      throw new VeniceClientError({
        message:
          "Ajoutez au moins une image de référence en mode Références (l'audio seul sans image est refusé par Venice).",
        statusCode: 400,
        code: "missing_references",
      });
    }
  }

  // Construction stricte du payload /video/queue : uniquement les clés acceptées par ce modèle !
  const queueBody: Record<string, unknown> = {
    model: def.modelId,
    prompt,
    duration: `${duration}s`,
    resolution: MUSE_V2_RESOLUTION,
    aspect_ratio: rawAspectRatio,
  };

  if (negativePrompt) {
    queueBody.negative_prompt = negativePrompt;
  }

  if (modeStr === "image-to-video" && imageUrl) {
    queueBody.image_url = imageUrl;
  }

  if (modeStr === "reference-to-video") {
    if (imageUrl && isAllowedMediaInputUrl(imageUrl)) {
      queueBody.image_url = imageUrl;
    }
    if (referenceImageUrls.length > 0) {
      queueBody.reference_image_urls = referenceImageUrls;
    }
    if (referenceAudioUrls.length > 0) {
      queueBody.reference_audio_urls = referenceAudioUrls;
    }
  }

  if (modeStr === "video-to-video" && videoUrl) {
    queueBody.video_url = videoUrl;
    if (referenceImageUrls.length > 0) {
      queueBody.reference_image_urls = referenceImageUrls;
    }
    if (referenceVideoUrls.length > 0) {
      queueBody.reference_video_urls = referenceVideoUrls;
    }
    if (referenceAudioUrls.length > 0) {
      queueBody.reference_audio_urls = referenceAudioUrls;
    }
  }

  if (modeStr === "extend-video" && videoUrl) {
    queueBody.video_url = videoUrl;
    if (referenceImageUrls.length > 0) {
      queueBody.reference_image_urls = referenceImageUrls;
    }
    if (referenceAudioUrls.length > 0) {
      queueBody.reference_audio_urls = referenceAudioUrls;
    }
  }

  const rawIdempotency =
    typeof raw.idempotency_key === "string" ? raw.idempotency_key.trim() : "";
  const idempotencyKey =
    rawIdempotency && /^[a-zA-Z0-9_-]{8,128}$/.test(rawIdempotency)
      ? rawIdempotency
      : crypto.randomUUID();

  const thumbnailUrl =
    typeof raw.thumbnail_url === "string" &&
    raw.thumbnail_url.trim().startsWith("https://")
      ? raw.thumbnail_url.trim()
      : imageUrl && imageUrl.startsWith("https://")
      ? imageUrl
      : referenceImageUrls[0] && referenceImageUrls[0].startsWith("https://")
      ? referenceImageUrls[0]
      : undefined;

  return {
    mode: modeStr,
    modelId: def.modelId,
    prompt,
    negativePrompt: negativePrompt || undefined,
    duration,
    resolution: MUSE_V2_RESOLUTION,
    aspectRatio: rawAspectRatio,
    imageUrl,
    videoUrl,
    referenceImageUrls,
    referenceVideoUrls,
    referenceAudioUrls,
    thumbnailUrl,
    idempotencyKey,
    queueBody,
  };
}

/**
 * Appelle POST https://api.venice.ai/api/v1/video/quote pour obtenir le prix réel en USD.
 * Gratuit et sans réservation de crédits.
 */
export async function quoteVeniceVideo(params: {
  mode: MuseV2Mode;
  duration: number;
  aspectRatio?: string;
  imageUrl?: string;
  videoUrl?: string;
}): Promise<{ quoteUsd: number; isExactQuote: boolean; note?: string }> {
  const def = MUSE_V2_MODES[params.mode];
  const safeDuration = Math.max(
    MUSE_V2_MIN_DURATION,
    Math.min(MUSE_V2_MAX_DURATION, Math.round(Number(params.duration) || 5))
  );

  // Pour Modifier / Prolonger, Venice exige `video_url` pour calculer le devis exact
  if (def.quoteRequiresVideoUrl && (!params.videoUrl || !isAllowedMediaInputUrl(params.videoUrl))) {
    return {
      quoteUsd: estimateMuseFallbackCostUsd(safeDuration),
      isExactQuote: false,
      note: "Ajoutez votre vidéo source pour calculer le prix exact via Venice.",
    };
  }

  const apiKey = resolveVeniceApiKey();
  const aspectRatio =
    params.aspectRatio &&
    (def.allowedAspectRatios as readonly string[]).includes(params.aspectRatio)
      ? params.aspectRatio
      : def.defaultAspectRatio;

  const body: Record<string, unknown> = {
    model: def.modelId,
    duration: `${safeDuration}s`,
    resolution: MUSE_V2_RESOLUTION,
    aspect_ratio: aspectRatio,
  };

  if (def.quoteRequiresVideoUrl && params.videoUrl) {
    body.video_url = params.videoUrl;
  } else if (
    params.mode === "image-to-video" &&
    aspectRatio === "auto" &&
    params.imageUrl &&
    isAllowedMediaInputUrl(params.imageUrl)
  ) {
    body.image_url = params.imageUrl;
  }

  const res = await fetch(`${VENICE_API_BASE_URL}/video/quote`, {
    method: "POST",
    headers: {
      Authorization: `Bearer ${apiKey}`,
      "Content-Type": "application/json",
    },
    body: JSON.stringify(body),
    cache: "no-store",
    signal: AbortSignal.timeout(VENICE_HTTP_TIMEOUT_MS),
  });

  const json = await res.json().catch(() => null);
  if (!res.ok) {
    throw mapVeniceHttpErrorToFrench(res.status, json, "quote");
  }

  const quote = Number((json as Record<string, unknown>)?.quote);
  if (!Number.isFinite(quote) || quote < 0) {
    return {
      quoteUsd: estimateMuseFallbackCostUsd(safeDuration),
      isExactQuote: false,
    };
  }

  return {
    quoteUsd: Math.round(quote * 10000) / 10000,
    isExactQuote: true,
  };
}

export interface VeniceQueueReceipt {
  model: string;
  queueId: string;
  downloadUrl: string | null;
  requestId?: string;
}

/**
 * Soumet une génération asynchrone sur POST /video/queue.
 * IMPORTANT : ne fait JAMAIS de retry automatique (opération payante).
 * Retourne immédiatement queue_id + download_url (s'il est présent, donné UNE seule fois).
 */
export async function queueVeniceVideo(
  queueBody: Record<string, unknown>
): Promise<VeniceQueueReceipt> {
  const apiKey = resolveVeniceApiKey();

  const res = await fetch(`${VENICE_API_BASE_URL}/video/queue`, {
    method: "POST",
    headers: {
      Authorization: `Bearer ${apiKey}`,
      "Content-Type": "application/json",
    },
    body: JSON.stringify(queueBody),
    cache: "no-store",
    signal: AbortSignal.timeout(VENICE_HTTP_TIMEOUT_MS),
  });

  const json = await res.json().catch(() => null);
  if (!res.ok) {
    throw mapVeniceHttpErrorToFrench(res.status, json, "queue");
  }

  const obj = (json || {}) as Record<string, unknown>;
  const queueId = typeof obj.queue_id === "string" ? obj.queue_id.trim() : "";
  const model =
    typeof obj.model === "string" && obj.model.trim()
      ? obj.model.trim()
      : String(queueBody.model || "");
  const downloadUrl =
    typeof obj.download_url === "string" && obj.download_url.trim()
      ? obj.download_url.trim()
      : null;

  if (!queueId) {
    throw new VeniceClientError({
      message: "Réponse inattendue de Venice lors du lancement (queue_id manquant).",
      statusCode: 502,
      code: "venice_missing_queue_id",
    });
  }

  return {
    model,
    queueId,
    downloadUrl,
    requestId: res.headers.get("x-request-id") || undefined,
  };
}

export type VeniceRetrieveOutcome =
  | {
      state: "processing";
      executionDurationMs: number | null;
      averageExecutionTimeMs: number | null;
    }
  | {
      state: "completed_download_url";
      executionDurationMs: number | null;
      averageExecutionTimeMs: number | null;
    }
  | {
      state: "binary_ready";
      buffer: Buffer;
      contentType: string;
    };

/**
 * Interroge POST /video/retrieve pour suivre un job en cours.
 * Gère les deux formats officiels :
 * - Content-Type: video/mp4 (flux binaire direct)
 * - Content-Type: application/json (PROCESSING ou COMPLETED si download_url a été fourni)
 */
export async function retrieveVeniceVideo(params: {
  model: string;
  queueId: string;
}): Promise<VeniceRetrieveOutcome> {
  const apiKey = resolveVeniceApiKey();

  const res = await fetch(`${VENICE_API_BASE_URL}/video/retrieve`, {
    method: "POST",
    headers: {
      Authorization: `Bearer ${apiKey}`,
      "Content-Type": "application/json",
    },
    body: JSON.stringify({
      model: params.model,
      queue_id: params.queueId,
      delete_media_on_completion: false,
    }),
    cache: "no-store",
    signal: AbortSignal.timeout(VENICE_DOWNLOAD_TIMEOUT_MS),
  });

  const contentType = (res.headers.get("content-type") || "").toLowerCase();

  if (!res.ok) {
    const errJson = contentType.includes("application/json")
      ? await res.json().catch(() => null)
      : { error: await res.text().catch(() => "") };
    throw mapVeniceHttpErrorToFrench(res.status, errJson, "retrieve");
  }

  if (contentType.includes("video/mp4") || contentType.includes("application/octet-stream")) {
    const arrayBuf = await res.arrayBuffer();
    const buffer = Buffer.from(arrayBuf);
    if (buffer.byteLength < 1024) {
      throw new VeniceClientError({
        message: "Le fichier vidéo reçu de Venice est vide ou corrompu.",
        statusCode: 502,
        code: "venice_corrupt_mp4",
        isTransient: true,
      });
    }
    return {
      state: "binary_ready",
      buffer,
      contentType: "video/mp4",
    };
  }

  const json = (await res.json().catch(() => null)) as Record<string, unknown> | null;
  const status = String(json?.status || "").toUpperCase();
  const executionDurationMs = Number.isFinite(Number(json?.execution_duration))
    ? Math.max(0, Math.round(Number(json?.execution_duration)))
    : null;
  const averageExecutionTimeMs = Number.isFinite(Number(json?.average_execution_time))
    ? Math.max(0, Math.round(Number(json?.average_execution_time)))
    : null;

  if (status === "COMPLETED") {
    return {
      state: "completed_download_url",
      executionDurationMs,
      averageExecutionTimeMs,
    };
  }

  return {
    state: "processing",
    executionDurationMs,
    averageExecutionTimeMs,
  };
}

/**
 * Télécharge le fichier MP4 depuis la `download_url` pré-signée retournée par /video/queue.
 * Sans en-tête Authorization. Jusqu'à 2 retries légers en cas de coupure réseau (lecture seule).
 */
export async function downloadFromVeniceDownloadUrl(
  downloadUrl: string
): Promise<{ buffer: Buffer; contentType: string }> {
  const parsed = new URL(downloadUrl);
  if (parsed.protocol !== "https:") {
    throw new VeniceClientError({
      message: "URL de téléchargement Venice non sécurisée.",
      statusCode: 400,
      code: "invalid_download_url",
    });
  }

  let lastErr: unknown = null;
  for (let attempt = 0; attempt < 3; attempt++) {
    try {
      const res = await fetch(parsed.toString(), {
        method: "GET",
        cache: "no-store",
        signal: AbortSignal.timeout(VENICE_DOWNLOAD_TIMEOUT_MS),
      });

      if (!res.ok) {
        if (res.status === 410 || res.status === 404) {
          throw mapVeniceHttpErrorToFrench(res.status, null, "download");
        }
        if (res.status === 429) {
          throw mapVeniceHttpErrorToFrench(429, null, "download");
        }
        throw new Error(`HTTP ${res.status}`);
      }

      const buffer = Buffer.from(await res.arrayBuffer());
      if (buffer.byteLength < 1024) {
        throw new Error("Fichier MP4 tronqué");
      }

      return {
        buffer,
        contentType: res.headers.get("content-type") || "video/mp4",
      };
    } catch (err) {
      if (err instanceof VeniceClientError) {
        throw err;
      }
      lastErr = err;
      if (attempt < 2) {
        await new Promise((r) => setTimeout(r, 1200 * (attempt + 1)));
      }
    }
  }

  throw new VeniceClientError({
    message: `Impossible de télécharger la vidéo depuis le lien temporaire Venice : ${sanitizeVeniceDiagnostic(lastErr)}`,
    statusCode: 502,
    code: "venice_download_failed",
    isTransient: true,
  });
}

/**
 * Vérifie que le buffer est bien un fichier MP4 exploitable (signature ftyp ISO BMFF).
 */
export function verifyMp4BufferIntegrity(buffer: Buffer): boolean {
  if (!buffer || buffer.byteLength < 1024) return false;
  const headerProbe = buffer.subarray(0, Math.min(64, buffer.byteLength));
  // Les fichiers MP4 commencent par un atome `ftyp` dans les premiers octets
  return headerProbe.includes(Buffer.from("ftyp"));
}

/**
 * Copie le MP4 dans notre bucket Supabase Storage (`videos-studio`),
 * vérifie sa taille, son en-tête MP4 et sa disponibilité publique avant de retourner l'URL permanente.
 */
export async function persistVeniceVideoToStorage(
  supabaseAdmin: SupabaseClient<Database>,
  params: {
    recordId: string;
    buffer: Buffer;
    contentType?: string;
  }
): Promise<{ publicUrl: string; storagePath: string }> {
  if (!verifyMp4BufferIntegrity(params.buffer)) {
    throw new VeniceClientError({
      message: "Le fichier MP4 récupéré n'a pas passé la vérification d'intégrité.",
      statusCode: 502,
      code: "invalid_mp4_integrity",
      isTransient: true,
    });
  }

  const storagePath = `generated/venice/${params.recordId}.mp4`;
  const { error: uploadError } = await supabaseAdmin.storage
    .from(VIDEO_STORAGE_BUCKET)
    .upload(storagePath, params.buffer, {
      contentType: "video/mp4",
      cacheControl: "3600",
      upsert: true,
    });

  if (uploadError) {
    throw new VeniceClientError({
      message: `Échec de la sauvegarde de la vidéo dans votre stockage Supabase : ${sanitizeVeniceDiagnostic(uploadError.message)}`,
      statusCode: 500,
      code: "storage_upload_failed",
      isTransient: true,
    });
  }

  const { data: pubData } = supabaseAdmin.storage
    .from(VIDEO_STORAGE_BUCKET)
    .getPublicUrl(storagePath);

  const publicUrl = pubData?.publicUrl;
  if (!publicUrl || !publicUrl.startsWith("https://")) {
    throw new VeniceClientError({
      message: "URL publique Supabase introuvable après sauvegarde de la vidéo.",
      statusCode: 500,
      code: "storage_public_url_missing",
      isTransient: true,
    });
  }

  // Vérification active du fichier dans notre stockage avant tout appel /video/complete
  const verifyRes = await fetch(publicUrl, {
    method: "HEAD",
    cache: "no-store",
    signal: AbortSignal.timeout(15_000),
  }).catch(() => null);

  if (!verifyRes || !verifyRes.ok) {
    throw new VeniceClientError({
      message: "La vérification du fichier sauvegardé dans Supabase Storage a échoué.",
      statusCode: 500,
      code: "storage_verify_failed",
      isTransient: true,
    });
  }

  const storedLength = Number(verifyRes.headers.get("content-length") || 0);
  if (storedLength > 0 && storedLength !== params.buffer.byteLength) {
    throw new VeniceClientError({
      message: "Taille du fichier vidéo incohérente après copie dans Supabase Storage.",
      statusCode: 500,
      code: "storage_size_mismatch",
      isTransient: true,
    });
  }

  return { publicUrl, storagePath };
}

/**
 * Supprime la vidéo des serveurs Venice (POST /video/complete) une fois copiée & vérifiée.
 * Best-effort non bloquant si déjà supprimée.
 */
export async function completeVeniceVideo(params: {
  model: string;
  queueId: string;
}): Promise<boolean> {
  try {
    const apiKey = resolveVeniceApiKey();
    const res = await fetch(`${VENICE_API_BASE_URL}/video/complete`, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${apiKey}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({
        model: params.model,
        queue_id: params.queueId,
      }),
      cache: "no-store",
      signal: AbortSignal.timeout(15_000),
    });
    return res.ok;
  } catch (err) {
    console.warn(
      "Avertissement POST /video/complete Venice :",
      sanitizeVeniceDiagnostic(err)
    );
    return false;
  }
}

/**
 * Révoque le lien pré-signé download_url par DELETE (recommandé par Venice pour la confidentialité).
 */
export async function revokeVeniceDownloadUrl(downloadUrl: string): Promise<void> {
  try {
    const parsed = new URL(downloadUrl);
    if (parsed.protocol !== "https:") return;
    await fetch(parsed.toString(), {
      method: "DELETE",
      cache: "no-store",
      signal: AbortSignal.timeout(10_000),
    });
  } catch {
    // Optionnel / best-effort
  }
}

/**
 * Durée de conservation courte (en heures) des MP4 Muse Video 2 sur Supabase Storage.
 * Défaut : 6 heures (forfait gratuit Supabase préservé). Configurable via VIDEO_STORAGE_RETENTION_HOURS.
 */
export function getVeniceVideoRetentionHours(): number {
  const raw = Number(
    process.env.VIDEO_STORAGE_RETENTION_HOURS ||
      VENICE_DEFAULT_VIDEO_RETENTION_HOURS
  );
  if (!Number.isFinite(raw) || raw < 1) {
    return VENICE_DEFAULT_VIDEO_RETENTION_HOURS;
  }
  return Math.min(72, Math.round(raw));
}

export function computeVeniceExpiresAtIso(fromMs = Date.now()): string {
  const hours = getVeniceVideoRetentionHours();
  return new Date(fromMs + hours * 60 * 60 * 1000).toISOString();
}

let lastAutoCleanupAtMs = 0;
const AUTO_CLEANUP_THROTTLE_MS = 5 * 60 * 1000; // max 1 passe auto toutes les 5 min

export interface StorageCleanupSummary {
  deletedVideoFiles: number;
  deletedInputFiles: number;
  freedBytes: number;
}

/**
 * Purge automatiquement sur Supabase Storage (`videos-studio`) :
 * 1. Les MP4 générés Muse Video 2 dont `expires_at` est dépassé (conservation courte 6h).
 * 2. Les fichiers temporaires d'entrée (`inputs/venice/...`) de plus de 2 heures.
 * Conserve l'historique texte/prompt en base de données mais libère 100 % de l'espace Storage.
 */
export async function cleanupExpiredVeniceStorage(
  supabaseAdmin: SupabaseClient<Database>,
  options?: {
    force?: boolean;
    purgeRecentInputsMinutes?: number;
    purgeAllGeneratedVideos?: boolean;
  }
): Promise<StorageCleanupSummary> {
  const now = Date.now();
  if (
    !options?.force &&
    now - lastAutoCleanupAtMs < AUTO_CLEANUP_THROTTLE_MS
  ) {
    return { deletedVideoFiles: 0, deletedInputFiles: 0, freedBytes: 0 };
  }
  lastAutoCleanupAtMs = now;

  let deletedVideoFiles = 0;
  let deletedInputFiles = 0;
  let freedBytes = 0;

  try {
    // 1. Purger les MP4 générés expirés (ou tous si demandé explicitement)
    const nowIso = new Date(now).toISOString();
    let query = supabaseAdmin
      .from("video_generations")
      .select("id, storage_path, expires_at")
      .eq("provider", "venice")
      .not("storage_path", "is", null);

    if (!options?.purgeAllGeneratedVideos) {
      query = query.lt("expires_at", nowIso);
    }

    const { data: expiredRows } = await query;

    if (expiredRows && expiredRows.length > 0) {
      const pathsToRemove = expiredRows
        .map((r) => r.storage_path)
        .filter((p): p is string => typeof p === "string" && p.length > 0);

      if (pathsToRemove.length > 0) {
        // Mesurer la taille libérée avant suppression
        const { data: listedGen } = await supabaseAdmin.storage
          .from(VIDEO_STORAGE_BUCKET)
          .list("generated/venice", { limit: 200 });
        const sizeMap = new Map<string, number>();
        for (const f of listedGen || []) {
          sizeMap.set(
            `generated/venice/${f.name}`,
            Number((f.metadata as Record<string, unknown>)?.size || 0)
          );
        }
        for (const p of pathsToRemove) {
          freedBytes += sizeMap.get(p) || 0;
        }

        const { error: rmErr } = await supabaseAdmin.storage
          .from(VIDEO_STORAGE_BUCKET)
          .remove(pathsToRemove);

        if (!rmErr) {
          deletedVideoFiles = pathsToRemove.length;
          const expiredIds = expiredRows.map((r) => r.id);
          await supabaseAdmin
            .from("video_generations")
            .update({
              storage_path: null,
              video_url: null,
              expires_at: nowIso,
              updated_at: nowIso,
            })
            .in("id", expiredIds);
        }
      }
    }

    // 2. Purger les médias temporaires d'entrée (`inputs/venice/...`)
    const inputCutoffMs =
      now -
      (typeof options?.purgeRecentInputsMinutes === "number"
        ? options.purgeRecentInputsMinutes * 60 * 1000
        : VENICE_DEFAULT_INPUT_RETENTION_HOURS * 60 * 60 * 1000);

    const inputFolders = [
      "inputs/venice/images",
      "inputs/venice/videos",
      "inputs/venice/audios",
    ];
    const oldInputPaths: string[] = [];

    for (const folder of inputFolders) {
      const { data: files } = await supabaseAdmin.storage
        .from(VIDEO_STORAGE_BUCKET)
        .list(folder, { limit: 200 });
      for (const f of files || []) {
        const createdAt = f.created_at ? new Date(f.created_at).getTime() : 0;
        if (createdAt > 0 && createdAt < inputCutoffMs) {
          oldInputPaths.push(`${folder}/${f.name}`);
          freedBytes += Number((f.metadata as Record<string, unknown>)?.size || 0);
        }
      }
    }

    if (oldInputPaths.length > 0) {
      const { error: rmInputsErr } = await supabaseAdmin.storage
        .from(VIDEO_STORAGE_BUCKET)
        .remove(oldInputPaths);
      if (!rmInputsErr) {
        deletedInputFiles = oldInputPaths.length;
      }
    }
  } catch (err) {
    console.warn(
      "Avertissement nettoyage auto videos-studio :",
      sanitizeVeniceDiagnostic(err)
    );
  }

  return { deletedVideoFiles, deletedInputFiles, freedBytes };
}

/**
 * Calcule l'espace actuellement utilisé (en Mo) dans le bucket `videos-studio`.
 */
export async function getVeniceStorageUsageMb(
  supabaseAdmin: SupabaseClient<Database>
): Promise<number> {
  try {
    const folders = [
      "generated/venice",
      "inputs/venice/images",
      "inputs/venice/videos",
      "inputs/venice/audios",
    ];
    let totalBytes = 0;
    for (const folder of folders) {
      const { data: files } = await supabaseAdmin.storage
        .from(VIDEO_STORAGE_BUCKET)
        .list(folder, { limit: 200 });
      for (const f of files || []) {
        totalBytes += Number((f.metadata as Record<string, unknown>)?.size || 0);
      }
    }
    return Math.round((totalBytes / (1024 * 1024)) * 100) / 100;
  } catch {
    return 0;
  }
}
