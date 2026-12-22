"use client";

import React, { useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  AlertCircle,
  ArrowLeft,
  ArrowRight,
  ChevronDown,
  ChevronUp,
  Film,
  GripVertical,
  Image as ImageIcon,
  Layers,
  Loader2,
  MessageSquareQuote,
  Music,
  Plus,
  Sparkles,
  Upload,
  Video,
  Volume2,
  Wand2,
  X,
  FastForward,
} from "lucide-react";
import {
  ALLOWED_VENICE_AUDIO_MIME_TYPES,
  ALLOWED_VENICE_IMAGE_MIME_TYPES,
  ALLOWED_VENICE_VIDEO_MIME_TYPES,
  MAX_VENICE_AUDIO_BYTES,
  MAX_VENICE_IMAGE_BYTES,
  MAX_VENICE_VIDEO_BYTES,
  MUSE_V2_DEFAULT_ASPECT_RATIO,
  MUSE_V2_DEFAULT_DURATION,
  MUSE_V2_MAX_ADDITIONAL_REFERENCE_VIDEOS,
  MUSE_V2_MAX_AUDIO_DURATION_SEC,
  MUSE_V2_MAX_DURATION,
  MUSE_V2_MAX_REFERENCE_AUDIOS,
  MUSE_V2_MAX_REFERENCE_IMAGES,
  MUSE_V2_MAX_TOTAL_EDIT_VIDEO_DURATION_SEC,
  MUSE_V2_MIN_DURATION,
  MUSE_V2_MODES,
  MUSE_V2_MODE_ORDER,
  estimateMuseFallbackCostUsd,
} from "@/lib/venice-models";
import { formatUsd } from "@/lib/video-pricing";
import type {
  MuseV2AspectRatio,
  MuseV2Mode,
  VideoGenerationRecord,
} from "@/types/video";

export interface MusePrefillPayload {
  nonce: number;
  mode: MuseV2Mode;
  prompt?: string;
  duration?: number;
  aspectRatio?: MuseV2AspectRatio;
  sourceVideoUrl?: string;
  sourceVideoName?: string;
  sourceImageUrl?: string;
}

interface MuseMediaItem {
  localId: string;
  kind: "image" | "video" | "audio";
  name: string;
  file: File | null;
  previewUrl: string;
  uploadedUrl: string | null;
  durationSec?: number;
}

interface MuseVideoStudioFormProps {
  effectiveMaxDuration: number;
  onVideoCreated: (record: VideoGenerationRecord) => void;
  prefill?: MusePrefillPayload | null;
}

function makeClientId(): string {
  if (typeof crypto !== "undefined" && typeof crypto.randomUUID === "function") {
    return crypto.randomUUID();
  }
  return `muse-${Date.now()}-${Math.random().toString(36).slice(2, 10)}`;
}

/**
 * Compresse automatiquement une image trop lourde (> 6 Mo ou > 2048px) en JPEG/WebP
 * pour éviter les erreurs HTTP 413 chez Venice.
 */
async function compressImageIfNeeded(file: File): Promise<File> {
  if (file.type === "image/gif" || file.size <= 5 * 1024 * 1024) {
    return file;
  }
  return new Promise((resolve) => {
    const img = new Image();
    const objectUrl = URL.createObjectURL(file);
    img.onload = () => {
      URL.revokeObjectURL(objectUrl);
      const maxDim = 1920;
      let width = img.naturalWidth;
      let height = img.naturalHeight;
      if (width > maxDim || height > maxDim) {
        const scale = maxDim / Math.max(width, height);
        width = Math.round(width * scale);
        height = Math.round(height * scale);
      }
      const canvas = document.createElement("canvas");
      canvas.width = width;
      canvas.height = height;
      const ctx = canvas.getContext("2d");
      if (!ctx) {
        resolve(file);
        return;
      }
      ctx.drawImage(img, 0, 0, width, height);
      canvas.toBlob(
        (blob) => {
          if (!blob || blob.size >= file.size) {
            resolve(file);
            return;
          }
          const cleanName = file.name.replace(/\.[^.]+$/, "") + ".jpg";
          resolve(new File([blob], cleanName, { type: "image/jpeg" }));
        },
        "image/jpeg",
        0.86
      );
    };
    img.onerror = () => {
      URL.revokeObjectURL(objectUrl);
      resolve(file);
    };
    img.src = objectUrl;
  });
}

async function readMediaDurationSec(
  previewUrl: string,
  kind: "video" | "audio"
): Promise<number | undefined> {
  if (typeof document === "undefined") return undefined;
  return new Promise((resolve) => {
    const el = document.createElement(kind);
    el.preload = "metadata";
    el.onloadedmetadata = () => {
      const d = Number.isFinite(el.duration) && el.duration > 0 ? Math.round(el.duration * 10) / 10 : undefined;
      resolve(d);
    };
    el.onerror = () => resolve(undefined);
    el.src = previewUrl;
  });
}

/**
 * Met à jour atomiquement les étiquettes @Image1, @Video1, @Audio1 dans le prompt
 * lorsqu'un utilisateur réordonne ou supprime des références.
 */
function remapTagsInPrompt(
  prompt: string,
  prefix: "Image" | "Video" | "Audio",
  indexMap: Map<number, number>
): string {
  if (!prompt || indexMap.size === 0) return prompt;
  const regex = new RegExp(`@${prefix}(\\d+)\\b`, "gi");
  return prompt.replace(regex, (fullMatch, numStr) => {
    const oldNum = Number(numStr);
    const nextNum = indexMap.get(oldNum);
    if (!nextNum) return fullMatch;
    return `@${prefix}${nextNum}`;
  });
}

function getAspectRatioBoxStyle(ratio: MuseV2AspectRatio): { w: number; h: number } {
  switch (ratio) {
    case "9:16":
      return { w: 12, h: 20 };
    case "16:9":
      return { w: 22, h: 13 };
    case "1:1":
      return { w: 16, h: 16 };
    case "4:3":
      return { w: 19, h: 14 };
    case "3:4":
      return { w: 14, h: 19 };
    case "21:9":
      return { w: 24, h: 11 };
    case "auto":
    default:
      return { w: 17, h: 15 };
  }
}

function getModeIcon(mode: MuseV2Mode) {
  switch (mode) {
    case "text-to-video":
      return Film;
    case "image-to-video":
      return ImageIcon;
    case "reference-to-video":
      return Layers;
    case "video-to-video":
      return Wand2;
    case "extend-video":
      return FastForward;
  }
}

export const MuseVideoStudioForm: React.FC<MuseVideoStudioFormProps> = ({
  effectiveMaxDuration,
  onVideoCreated,
  prefill,
}) => {
  const [mode, setMode] = useState<MuseV2Mode>("text-to-video");
  const [prompt, setPrompt] = useState("");
  const [negativePrompt, setNegativePrompt] = useState("");
  const [showNegativePrompt, setShowNegativePrompt] = useState(false);

  const maxAllowedDuration = Math.min(MUSE_V2_MAX_DURATION, Math.max(MUSE_V2_MIN_DURATION, effectiveMaxDuration));
  const [duration, setDuration] = useState<number>(
    Math.min(MUSE_V2_DEFAULT_DURATION, maxAllowedDuration)
  );
  const [aspectRatio, setAspectRatio] = useState<MuseV2AspectRatio>(
    MUSE_V2_DEFAULT_ASPECT_RATIO
  );

  // Médias d'entrée selon le mode
  const [startImage, setStartImage] = useState<MuseMediaItem | null>(null);
  const [primaryVideo, setPrimaryVideo] = useState<MuseMediaItem | null>(null);
  const [refImages, setRefImages] = useState<MuseMediaItem[]>([]);
  const [refVideos, setRefVideos] = useState<MuseMediaItem[]>([]);
  const [refAudios, setRefAudios] = useState<MuseMediaItem[]>([]);

  // Drag & drop réordonnancement
  const [dragState, setDragState] = useState<{
    kind: "image" | "video" | "audio";
    index: number;
  } | null>(null);
  const [isDroppingFiles, setIsDroppingFiles] = useState(false);

  // Devis temps réel /api/videos/quote
  const [quotedUsd, setQuotedUsd] = useState<number>(
    estimateMuseFallbackCostUsd(MUSE_V2_DEFAULT_DURATION)
  );
  const [isExactQuote, setIsExactQuote] = useState<boolean>(false);
  const [quoteNote, setQuoteNote] = useState<string | null>(null);
  const [isLoadingQuote, setIsLoadingQuote] = useState<boolean>(false);

  // Soumission & erreurs
  const [isSubmitting, setIsSubmitting] = useState(false);
  const [submitStepLabel, setSubmitStepLabel] = useState("");
  const [formError, setFormError] = useState<string | null>(null);

  const intentKeyRef = useRef<string>(makeClientId());
  const promptTextareaRef = useRef<HTMLTextAreaElement | null>(null);
  const startImageInputRef = useRef<HTMLInputElement | null>(null);
  const primaryVideoInputRef = useRef<HTMLInputElement | null>(null);
  const refMediaInputRef = useRef<HTMLInputElement | null>(null);

  const modeDef = MUSE_V2_MODES[mode];

  const refreshIntentKey = useCallback(() => {
    intentKeyRef.current = makeClientId();
  }, []);

  // Assurer que l'aspect ratio reste valide quand le mode change
  useEffect(() => {
    if (!modeDef.allowedAspectRatios.includes(aspectRatio)) {
      setAspectRatio(modeDef.defaultAspectRatio);
    }
  }, [modeDef, aspectRatio]);

  // Assurer que la durée reste bornée entre 4 et maxAllowedDuration
  useEffect(() => {
    if (duration < MUSE_V2_MIN_DURATION) setDuration(MUSE_V2_MIN_DURATION);
    else if (duration > maxAllowedDuration) setDuration(maxAllowedDuration);
  }, [duration, maxAllowedDuration]);

  // Pré-remplissage déclenché depuis la galerie (Régénérer / Modifier / Prolonger)
  const lastPrefillNonceRef = useRef<number>(0);
  useEffect(() => {
    if (!prefill || prefill.nonce === lastPrefillNonceRef.current) return;
    lastPrefillNonceRef.current = prefill.nonce;

    setMode(prefill.mode);
    if (typeof prefill.prompt === "string") {
      setPrompt(prefill.prompt);
    }
    if (typeof prefill.duration === "number") {
      setDuration(
        Math.max(MUSE_V2_MIN_DURATION, Math.min(maxAllowedDuration, Math.round(prefill.duration)))
      );
    }
    if (prefill.aspectRatio) {
      const targetDef = MUSE_V2_MODES[prefill.mode];
      if (targetDef.allowedAspectRatios.includes(prefill.aspectRatio)) {
        setAspectRatio(prefill.aspectRatio);
      } else {
        setAspectRatio(targetDef.defaultAspectRatio);
      }
    }
    if (prefill.sourceVideoUrl) {
      setPrimaryVideo({
        localId: makeClientId(),
        kind: "video",
        name: prefill.sourceVideoName || "Vidéo de la galerie.mp4",
        file: null,
        previewUrl: prefill.sourceVideoUrl,
        uploadedUrl: prefill.sourceVideoUrl,
      });
    }
    if (prefill.sourceImageUrl && prefill.mode === "image-to-video") {
      setStartImage({
        localId: makeClientId(),
        kind: "image",
        name: "Image source",
        file: null,
        previewUrl: prefill.sourceImageUrl,
        uploadedUrl: prefill.sourceImageUrl,
      });
    }
    setFormError(null);
    refreshIntentKey();
  }, [prefill, maxAllowedDuration, refreshIntentKey]);

  // Upload d'un média local vers notre stockage Supabase (`videos-studio`) via URL signée
  const uploadLocalMediaToStorage = useCallback(
    async (item: MuseMediaItem): Promise<string> => {
      if (item.uploadedUrl) return item.uploadedUrl;
      if (!item.file) {
        throw new Error(`Fichier manquant pour "${item.name}".`);
      }

      const fileToUpload =
        item.kind === "image" ? await compressImageIfNeeded(item.file) : item.file;
      const mime = (fileToUpload.type || "application/octet-stream").toLowerCase();

      const prepRes = await fetch("/api/videos/storage-upload", {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "x-sama-admin-auth": "true",
        },
        body: JSON.stringify({
          contentType: mime,
          sizeBytes: fileToUpload.size,
        }),
      });

      const prepJson = await prepRes.json().catch(() => null);
      if (!prepRes.ok || !prepJson?.success || !prepJson?.signedUrl || !prepJson?.publicUrl) {
        throw new Error(
          prepJson?.error || `Impossible de préparer l'upload pour "${item.name}".`
        );
      }

      const putRes = await fetch(prepJson.signedUrl, {
        method: "PUT",
        headers: {
          "Content-Type": prepJson.contentType || mime,
          "x-upsert": "true",
        },
        body: fileToUpload,
      });

      if (!putRes.ok) {
        throw new Error(
          `Échec du transfert de "${item.name}" vers le stockage (HTTP ${putRes.status}).`
        );
      }

      return prepJson.publicUrl as string;
    },
    []
  );

  // Devis temps réel via POST /api/videos/quote (debouncé)
  useEffect(() => {
    let active = true;
    const timer = setTimeout(async () => {
      setIsLoadingQuote(true);
      try {
        // Si Modifier/Prolonger et vidéo locale pas encore uploadée : estimation rapide + message clair
        if (modeDef.quoteRequiresVideoUrl && !primaryVideo?.uploadedUrl) {
          if (!active) return;
          setQuotedUsd(estimateMuseFallbackCostUsd(duration));
          setIsExactQuote(false);
          setQuoteNote(
            primaryVideo
              ? "Prix exact recalculé automatiquement au lancement après transfert de la vidéo source."
              : "Ajoutez une vidéo source pour obtenir le prix exact Venice."
          );
          setIsLoadingQuote(false);
          return;
        }

        const res = await fetch("/api/videos/quote", {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            "x-sama-admin-auth": "true",
          },
          body: JSON.stringify({
            provider: "venice",
            mode,
            duration,
            aspect_ratio: aspectRatio,
            image_url: startImage?.uploadedUrl || undefined,
            video_url: primaryVideo?.uploadedUrl || undefined,
          }),
        });
        const json = await res.json().catch(() => null);
        if (!active) return;
        if (res.ok && json?.success && typeof json.quoteUsd === "number") {
          setQuotedUsd(json.quoteUsd);
          setIsExactQuote(Boolean(json.isExactQuote));
          setQuoteNote(json.note || null);
        } else {
          setQuotedUsd(estimateMuseFallbackCostUsd(duration));
          setIsExactQuote(false);
          setQuoteNote(null);
        }
      } catch {
        if (!active) return;
        setQuotedUsd(estimateMuseFallbackCostUsd(duration));
        setIsExactQuote(false);
        setQuoteNote(null);
      } finally {
        if (active) setIsLoadingQuote(false);
      }
    }, 300);

    return () => {
      active = false;
      clearTimeout(timer);
    };
  }, [mode, modeDef.quoteRequiresVideoUrl, duration, aspectRatio, primaryVideo, startImage]);

  // Insertion rapide de texte/tag à la position exacte du curseur dans le prompt
  const insertTextAtCursor = useCallback(
    (snippet: string) => {
      const textarea = promptTextareaRef.current;
      if (!textarea) {
        setPrompt((prev) => {
          const sep = prev && !prev.endsWith(" ") && !prev.endsWith("\n") ? " " : "";
          return `${prev}${sep}${snippet}`;
        });
        refreshIntentKey();
        return;
      }

      const start = textarea.selectionStart ?? prompt.length;
      const end = textarea.selectionEnd ?? prompt.length;
      const before = prompt.slice(0, start);
      const after = prompt.slice(end);
      const needsLeadingSpace =
        before.length > 0 && !/[\s\n([{"']$/.test(before) && !snippet.startsWith("\n");
      const inserted = `${needsLeadingSpace ? " " : ""}${snippet}`;
      const nextValue = `${before}${inserted}${after}`;

      setPrompt(nextValue);
      refreshIntentKey();

      requestAnimationFrame(() => {
        textarea.focus();
        const cursorPos = start + inserted.length;
        textarea.setSelectionRange(cursorPos, cursorPos);
      });
    },
    [prompt, refreshIntentKey]
  );

  const insertDialogueTemplate = useCallback(() => {
    insertTextAtCursor('Awa : "Nanga def ! "');
  }, [insertTextAtCursor]);

  // Gestion des fichiers sélectionnés ou glissés-déposés
  const classifyAndValidateFile = (
    file: File,
    opts: { allowImages: boolean; allowVideos: boolean; allowAudios: boolean }
  ): { ok: true; kind: "image" | "video" | "audio" } | { ok: false; error: string } => {
    const mime = (file.type || "").toLowerCase();
    const lowerName = file.name.toLowerCase();

    const isImg =
      (ALLOWED_VENICE_IMAGE_MIME_TYPES as readonly string[]).includes(mime) ||
      /\.(jpe?g|png|webp|gif)$/i.test(lowerName);
    const isVid =
      (ALLOWED_VENICE_VIDEO_MIME_TYPES as readonly string[]).includes(mime) ||
      /\.(mp4|mov|webm)$/i.test(lowerName);
    const isAud =
      (ALLOWED_VENICE_AUDIO_MIME_TYPES as readonly string[]).includes(mime) ||
      /\.(mp3|wav|m4a|ogg)$/i.test(lowerName);

    if (isImg && opts.allowImages) {
      if (file.size > MAX_VENICE_IMAGE_BYTES) {
        return {
          ok: false,
          error: `L'image "${file.name}" dépasse 15 Mo. Compressez-la avant l'import.`,
        };
      }
      return { ok: true, kind: "image" };
    }

    if (isVid && opts.allowVideos) {
      if (file.size > MAX_VENICE_VIDEO_BYTES) {
        return {
          ok: false,
          error: `La vidéo "${file.name}" dépasse 50 Mo. Compressez-la puis réessayez.`,
        };
      }
      return { ok: true, kind: "video" };
    }

    if (isAud && opts.allowAudios) {
      if (file.size > MAX_VENICE_AUDIO_BYTES) {
        return {
          ok: false,
          error: `L'audio "${file.name}" dépasse 15 Mo. Réduisez sa taille puis réessayez.`,
        };
      }
      return { ok: true, kind: "audio" };
    }

    const acceptedLabels: string[] = [];
    if (opts.allowImages) acceptedLabels.push("images (JPG, PNG, WebP)");
    if (opts.allowVideos) acceptedLabels.push("vidéos (MP4, MOV, WebM)");
    if (opts.allowAudios) acceptedLabels.push("audios (MP3, WAV)");
    return {
      ok: false,
      error: `Format non accepté pour "${file.name}". Formats autorisés ici : ${acceptedLabels.join(", ")}.`,
    };
  };

  const handleSelectStartImage = async (file: File | undefined) => {
    if (!file) return;
    setFormError(null);
    const check = classifyAndValidateFile(file, {
      allowImages: true,
      allowVideos: false,
      allowAudios: false,
    });
    if (!check.ok) {
      setFormError(check.error);
      return;
    }
    const previewUrl = URL.createObjectURL(file);
    setStartImage({
      localId: makeClientId(),
      kind: "image",
      name: file.name,
      file,
      previewUrl,
      uploadedUrl: null,
    });
    refreshIntentKey();
  };

  const handleSelectPrimaryVideo = async (file: File | undefined) => {
    if (!file) return;
    setFormError(null);
    const check = classifyAndValidateFile(file, {
      allowImages: false,
      allowVideos: true,
      allowAudios: false,
    });
    if (!check.ok) {
      setFormError(check.error);
      return;
    }
    const previewUrl = URL.createObjectURL(file);
    const durationSec = await readMediaDurationSec(previewUrl, "video");
    const newItem: MuseMediaItem = {
      localId: makeClientId(),
      kind: "video",
      name: file.name,
      file,
      previewUrl,
      uploadedUrl: null,
      durationSec,
    };
    setPrimaryVideo(newItem);
    refreshIntentKey();

    // Téléversement anticipé en arrière-plan afin d'obtenir le prix exact /video/quote
    try {
      const publicUrl = await uploadLocalMediaToStorage(newItem);
      setPrimaryVideo((prev) =>
        prev && prev.localId === newItem.localId
          ? { ...prev, uploadedUrl: publicUrl }
          : prev
      );
    } catch {
      // L'upload sera retenté lors de la soumission si besoin
    }
  };

  const handleAddReferences = async (filesList: FileList | File[]) => {
    const files = Array.from(filesList);
    if (files.length === 0) return;
    setFormError(null);

    const newImages: MuseMediaItem[] = [];
    const newVideos: MuseMediaItem[] = [];
    const newAudios: MuseMediaItem[] = [];
    let warning: string | null = null;

    let imgCount = refImages.length;
    let vidCount = refVideos.length;
    let audCount = refAudios.length;

    for (const file of files) {
      const check = classifyAndValidateFile(file, {
        allowImages: modeDef.supportsRefImages,
        allowVideos: modeDef.supportsRefVideos,
        allowAudios: modeDef.supportsRefAudios,
      });
      if (!check.ok) {
        if (!warning) warning = check.error;
        continue;
      }

      if (check.kind === "image") {
        if (imgCount >= MUSE_V2_MAX_REFERENCE_IMAGES) {
          warning = `Limite atteinte : ${MUSE_V2_MAX_REFERENCE_IMAGES} images de référence maximum.`;
          continue;
        }
        newImages.push({
          localId: makeClientId(),
          kind: "image",
          name: file.name,
          file,
          previewUrl: URL.createObjectURL(file),
          uploadedUrl: null,
        });
        imgCount += 1;
      } else if (check.kind === "video") {
        if (vidCount >= MUSE_V2_MAX_ADDITIONAL_REFERENCE_VIDEOS) {
          warning = `Limite atteinte : ${MUSE_V2_MAX_ADDITIONAL_REFERENCE_VIDEOS} vidéos additionnelles maximum (5 vidéos avec la source).`;
          continue;
        }
        const previewUrl = URL.createObjectURL(file);
        const durationSec = await readMediaDurationSec(previewUrl, "video");
        newVideos.push({
          localId: makeClientId(),
          kind: "video",
          name: file.name,
          file,
          previewUrl,
          uploadedUrl: null,
          durationSec,
        });
        vidCount += 1;
      } else if (check.kind === "audio") {
        if (audCount >= MUSE_V2_MAX_REFERENCE_AUDIOS) {
          warning = `Limite atteinte : ${MUSE_V2_MAX_REFERENCE_AUDIOS} pistes audio maximum.`;
          continue;
        }
        const previewUrl = URL.createObjectURL(file);
        const durationSec = await readMediaDurationSec(previewUrl, "audio");
        newAudios.push({
          localId: makeClientId(),
          kind: "audio",
          name: file.name,
          file,
          previewUrl,
          uploadedUrl: null,
          durationSec,
        });
        audCount += 1;
      }
    }

    if (newImages.length > 0) setRefImages((prev) => [...prev, ...newImages]);
    if (newVideos.length > 0) setRefVideos((prev) => [...prev, ...newVideos]);
    if (newAudios.length > 0) setRefAudios((prev) => [...prev, ...newAudios]);
    if (warning) setFormError(warning);
    refreshIntentKey();
  };

  // Réordonnancement d'une liste + mise à jour automatique des tags dans le prompt !
  const reorderList = useCallback(
    (kind: "image" | "video" | "audio", fromIndex: number, toIndex: number) => {
      if (fromIndex === toIndex) return;

      const computeAndApply = (
        list: MuseMediaItem[],
        setter: React.Dispatch<React.SetStateAction<MuseMediaItem[]>>,
        prefix: "Image" | "Video" | "Audio",
        offset: number
      ) => {
        if (
          fromIndex < 0 ||
          toIndex < 0 ||
          fromIndex >= list.length ||
          toIndex >= list.length
        ) {
          return;
        }
        const reordered = [...list];
        const [moved] = reordered.splice(fromIndex, 1);
        reordered.splice(toIndex, 0, moved);

        // Construire la table de correspondance ancien numéro -> nouveau numéro
        const map = new Map<number, number>();
        list.forEach((item, oldIdx) => {
          const newIdx = reordered.findIndex((x) => x.localId === item.localId);
          if (newIdx !== -1 && oldIdx !== newIdx) {
            map.set(oldIdx + offset, newIdx + offset);
          }
        });

        setter(reordered);
        if (map.size > 0) {
          setPrompt((prev) => remapTagsInPrompt(prev, prefix, map));
        }
        refreshIntentKey();
      };

      if (kind === "image") {
        computeAndApply(refImages, setRefImages, "Image", 1);
      } else if (kind === "video") {
        // @Video1 est la vidéo source principale ; les vidéos additionnelles sont @Video2..@Video5
        computeAndApply(refVideos, setRefVideos, "Video", 2);
      } else {
        computeAndApply(refAudios, setRefAudios, "Audio", 1);
      }
    },
    [refImages, refVideos, refAudios, refreshIntentKey]
  );

  const removeReferenceItem = useCallback(
    (kind: "image" | "video" | "audio", removeIdx: number) => {
      const applyRemoval = (
        list: MuseMediaItem[],
        setter: React.Dispatch<React.SetStateAction<MuseMediaItem[]>>,
        prefix: "Image" | "Video" | "Audio",
        offset: number
      ) => {
        const nextList = list.filter((_, i) => i !== removeIdx);
        const map = new Map<number, number>();
        list.forEach((item, oldIdx) => {
          if (oldIdx > removeIdx) {
            map.set(oldIdx + offset, oldIdx - 1 + offset);
          }
        });
        setter(nextList);
        if (map.size > 0) {
          setPrompt((prev) => remapTagsInPrompt(prev, prefix, map));
        }
        refreshIntentKey();
      };

      if (kind === "image") applyRemoval(refImages, setRefImages, "Image", 1);
      else if (kind === "video") applyRemoval(refVideos, setRefVideos, "Video", 2);
      else applyRemoval(refAudios, setRefAudios, "Audio", 1);
    },
    [refImages, refVideos, refAudios, refreshIntentKey]
  );

  // Durée totale des vidéos en mode Modifier (règle Venice : ≤ 30s au total)
  const totalEditVideosDurationSec = useMemo(() => {
    let sum = primaryVideo?.durationSec || 0;
    for (const v of refVideos) sum += v.durationSec || 0;
    return Math.round(sum * 10) / 10;
  }, [primaryVideo, refVideos]);

  // Tous les tags cliquables disponibles pour le mode courant
  const clickableTags = useMemo(() => {
    const tags: Array<{ tag: string; kind: "image" | "video" | "audio" }> = [];
    if (mode === "video-to-video" && primaryVideo) {
      tags.push({ tag: "@Video1", kind: "video" });
    }
    refVideos.forEach((_, idx) => {
      tags.push({ tag: `@Video${idx + 2}`, kind: "video" });
    });
    refImages.forEach((_, idx) => {
      tags.push({ tag: `@Image${idx + 1}`, kind: "image" });
    });
    refAudios.forEach((_, idx) => {
      tags.push({ tag: `@Audio${idx + 1}`, kind: "audio" });
    });
    return tags;
  }, [mode, primaryVideo, refVideos, refImages, refAudios]);

  // Soumission de la génération Muse Video 2
  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (isSubmitting) return;
    setFormError(null);

    const cleanPrompt = prompt.trim();
    if (!cleanPrompt) {
      setFormError("Décrivez votre scène ou vos dialogues dans le champ Prompt.");
      return;
    }
    if (cleanPrompt.length > modeDef.maxPromptLength) {
      setFormError(
        `Votre prompt dépasse la limite de ${modeDef.maxPromptLength} caractères pour ce mode.`
      );
      return;
    }
    if (modeDef.requiresImage && !startImage) {
      setFormError("Ajoutez une image de départ pour animer en mode Image.");
      return;
    }
    if (modeDef.requiresVideo && !primaryVideo) {
      setFormError(`Ajoutez une vidéo source pour le mode ${modeDef.label}.`);
      return;
    }
    if (modeDef.requiresAtLeastOneRef && refImages.length === 0) {
      setFormError(
        "Ajoutez au moins une image de référence en mode Références (l'audio seul est refusé par Venice)."
      );
      return;
    }
    if (
      mode === "video-to-video" &&
      totalEditVideosDurationSec > MUSE_V2_MAX_TOTAL_EDIT_VIDEO_DURATION_SEC
    ) {
      setFormError(
        `La durée cumulée de vos vidéos (${totalEditVideosDurationSec} s) dépasse la limite Venice de ${MUSE_V2_MAX_TOTAL_EDIT_VIDEO_DURATION_SEC} s.`
      );
      return;
    }

    setIsSubmitting(true);
    setSubmitStepLabel("Préparation des médias…");

    try {
      // 1. Upload des fichiers locaux vers Supabase Storage
      let uploadedStartImageUrl: string | undefined;
      if (mode === "image-to-video" && startImage) {
        setSubmitStepLabel("Envoi de l'image de départ…");
        uploadedStartImageUrl = await uploadLocalMediaToStorage(startImage);
        setStartImage((prev) =>
          prev ? { ...prev, uploadedUrl: uploadedStartImageUrl || null } : prev
        );
      }

      let uploadedPrimaryVideoUrl: string | undefined;
      if ((mode === "video-to-video" || mode === "extend-video") && primaryVideo) {
        setSubmitStepLabel("Envoi de la vidéo source…");
        uploadedPrimaryVideoUrl = await uploadLocalMediaToStorage(primaryVideo);
        setPrimaryVideo((prev) =>
          prev ? { ...prev, uploadedUrl: uploadedPrimaryVideoUrl || null } : prev
        );
      }

      const uploadedRefImageUrls: string[] = [];
      if (modeDef.supportsRefImages && refImages.length > 0) {
        for (let i = 0; i < refImages.length; i++) {
          setSubmitStepLabel(
            `Envoi des images de référence (${i + 1}/${refImages.length})…`
          );
          const url = await uploadLocalMediaToStorage(refImages[i]);
          uploadedRefImageUrls.push(url);
        }
        setRefImages((prev) =>
          prev.map((item, idx) => ({
            ...item,
            uploadedUrl: uploadedRefImageUrls[idx] || item.uploadedUrl,
          }))
        );
      }

      const uploadedRefVideoUrls: string[] = [];
      if (modeDef.supportsRefVideos && refVideos.length > 0) {
        for (let i = 0; i < refVideos.length; i++) {
          setSubmitStepLabel(
            `Envoi des vidéos additionnelles (${i + 1}/${refVideos.length})…`
          );
          const url = await uploadLocalMediaToStorage(refVideos[i]);
          uploadedRefVideoUrls.push(url);
        }
        setRefVideos((prev) =>
          prev.map((item, idx) => ({
            ...item,
            uploadedUrl: uploadedRefVideoUrls[idx] || item.uploadedUrl,
          }))
        );
      }

      const uploadedRefAudioUrls: string[] = [];
      if (modeDef.supportsRefAudios && refAudios.length > 0) {
        for (let i = 0; i < refAudios.length; i++) {
          setSubmitStepLabel(
            `Envoi des pistes audio (${i + 1}/${refAudios.length})…`
          );
          const url = await uploadLocalMediaToStorage(refAudios[i]);
          uploadedRefAudioUrls.push(url);
        }
        setRefAudios((prev) =>
          prev.map((item, idx) => ({
            ...item,
            uploadedUrl: uploadedRefAudioUrls[idx] || item.uploadedUrl,
          }))
        );
      }

      // 2. Lancement asynchrone sur /api/videos (provider: "venice")
      setSubmitStepLabel("Lancement chez Venice (Muse Video 2)…");

      const payload: Record<string, unknown> = {
        provider: "venice",
        mode,
        prompt: cleanPrompt,
        duration,
        resolution: "720p",
        aspect_ratio: aspectRatio,
        idempotency_key: intentKeyRef.current,
      };

      if (negativePrompt.trim()) {
        payload.negative_prompt = negativePrompt.trim();
      }
      if (uploadedStartImageUrl) {
        payload.image_url = uploadedStartImageUrl;
        payload.thumbnail_url = uploadedStartImageUrl;
      }
      if (uploadedPrimaryVideoUrl) {
        payload.video_url = uploadedPrimaryVideoUrl;
      }
      if (uploadedRefImageUrls.length > 0) {
        payload.reference_image_urls = uploadedRefImageUrls;
        if (!payload.thumbnail_url) {
          payload.thumbnail_url = uploadedRefImageUrls[0];
        }
      }
      if (uploadedRefVideoUrls.length > 0) {
        payload.reference_video_urls = uploadedRefVideoUrls;
      }
      if (uploadedRefAudioUrls.length > 0) {
        payload.reference_audio_urls = uploadedRefAudioUrls;
      }

      const res = await fetch("/api/videos", {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "x-sama-admin-auth": "true",
          "Idempotency-Key": intentKeyRef.current,
        },
        body: JSON.stringify(payload),
      });

      const json = await res.json().catch(() => null);
      if (!res.ok || !json?.success || !json?.data) {
        throw new Error(
          json?.error || "La soumission vers Muse Video 2 a échoué."
        );
      }

      refreshIntentKey();
      onVideoCreated(json.data as VideoGenerationRecord);
    } catch (err: unknown) {
      const msg =
        err instanceof Error
          ? err.message
          : "Une erreur est survenue lors du lancement Muse Video 2.";
      setFormError(msg);
    } finally {
      setIsSubmitting(false);
      setSubmitStepLabel("");
    }
  };

  const acceptRefAttr = useMemo(() => {
    const list: string[] = [];
    if (modeDef.supportsRefImages) list.push("image/jpeg,image/png,image/webp,image/gif");
    if (modeDef.supportsRefVideos) list.push("video/mp4,video/quicktime,video/webm");
    if (modeDef.supportsRefAudios) list.push("audio/mpeg,audio/wav,audio/mp4,audio/ogg,.mp3,.wav");
    return list.join(",");
  }, [modeDef]);

  return (
    <form onSubmit={handleSubmit} className="space-y-4 sm:space-y-5">
      {/* 1. Sélecteur simple 5 modes Muse Video 2 */}
      <div>
        <div className="flex items-center justify-between mb-2">
          <label className="text-[11px] font-bold text-slate-500 uppercase tracking-wider">
            Mode Muse Video 2
          </label>
          <span className="text-[10px] font-mono text-slate-400">
            {modeDef.modelId}
          </span>
        </div>
        <div className="grid grid-cols-5 gap-1 sm:gap-1.5 p-1 rounded-xl bg-slate-100/90 border border-slate-200/70">
          {MUSE_V2_MODE_ORDER.map((m) => {
            const def = MUSE_V2_MODES[m];
            const Icon = getModeIcon(m);
            const active = mode === m;
            return (
              <button
                key={m}
                type="button"
                onClick={() => {
                  setMode(m);
                  setFormError(null);
                  refreshIntentKey();
                }}
                className={`flex flex-col sm:flex-row items-center justify-center gap-1 py-2 px-1 sm:px-2 rounded-lg text-[10px] sm:text-[11px] font-bold transition-all cursor-pointer ${
                  active
                    ? "bg-white text-slate-900 shadow-xs ring-1 ring-slate-200/80"
                    : "text-slate-600 hover:text-slate-900"
                }`}
              >
                <Icon
                  className={`w-3.5 h-3.5 shrink-0 ${
                    active ? "text-sama-orange" : "text-slate-400"
                  }`}
                />
                <span className="truncate">{def.shortLabel}</span>
              </button>
            );
          })}
        </div>
        <p className="text-[11px] text-slate-500 mt-1.5 leading-relaxed">
          {modeDef.description}
        </p>
      </div>

      {/* 2. Image de départ (mode Image uniquement) */}
      {mode === "image-to-video" && (
        <div className="space-y-2">
          <label className="block text-xs font-bold text-slate-800">
            Image de départ <span className="text-sama-orange">*</span>
          </label>
          <input
            ref={startImageInputRef}
            type="file"
            accept="image/jpeg,image/png,image/webp,image/gif"
            className="hidden"
            onChange={(e) => {
              handleSelectStartImage(e.target.files?.[0]);
              e.target.value = "";
            }}
          />
          {startImage ? (
            <div className="relative rounded-xl border border-slate-200 bg-slate-50 p-2 flex items-center gap-3">
              {/* eslint-disable-next-line @next/next/no-img-element */}
              <img
                src={startImage.previewUrl}
                alt={startImage.name}
                className="w-16 h-16 rounded-lg object-cover shrink-0 border border-slate-200"
              />
              <div className="min-w-0 flex-1">
                <p className="text-xs font-bold text-slate-900 truncate">
                  {startImage.name}
                </p>
                <p className="text-[11px] text-slate-500 mt-0.5">
                  1re image de la séquence · compression auto si &gt; 5 Mo
                </p>
                <button
                  type="button"
                  onClick={() => startImageInputRef.current?.click()}
                  className="text-[11px] font-bold text-sama-orange hover:underline mt-1 cursor-pointer"
                >
                  Remplacer l&apos;image
                </button>
              </div>
              <button
                type="button"
                onClick={() => {
                  setStartImage(null);
                  refreshIntentKey();
                }}
                className="p-1.5 rounded-lg text-slate-400 hover:text-rose-600 hover:bg-rose-50 cursor-pointer"
                aria-label="Retirer l'image"
              >
                <X className="w-4 h-4" />
              </button>
            </div>
          ) : (
            <div
              onDragOver={(e) => {
                e.preventDefault();
                setIsDroppingFiles(true);
              }}
              onDragLeave={() => setIsDroppingFiles(false)}
              onDrop={(e) => {
                e.preventDefault();
                setIsDroppingFiles(false);
                handleSelectStartImage(e.dataTransfer.files?.[0]);
              }}
              onClick={() => startImageInputRef.current?.click()}
              className={`rounded-xl border-2 border-dashed p-5 text-center cursor-pointer transition-colors ${
                isDroppingFiles
                  ? "border-sama-orange bg-orange-50/70"
                  : "border-slate-200 hover:border-sama-orange/60 bg-slate-50/60"
              }`}
            >
              <Upload className="w-6 h-6 text-sama-orange mx-auto mb-1.5" />
              <p className="text-xs font-bold text-slate-800">
                Glissez-déposez ou choisissez votre image
              </p>
              <p className="text-[11px] text-slate-500 mt-0.5">
                JPG, PNG, WebP · max 15 Mo
              </p>
            </div>
          )}
        </div>
      )}

      {/* 3. Vidéo source (modes Modifier & Prolonger) */}
      {(mode === "video-to-video" || mode === "extend-video") && (
        <div className="space-y-2">
          <div className="flex items-center justify-between">
            <label className="text-xs font-bold text-slate-800">
              {mode === "extend-video"
                ? "Vidéo à prolonger"
                : "Vidéo principale à modifier"}{" "}
              <span className="text-sama-orange">*</span>
            </label>
            {mode === "video-to-video" && primaryVideo && (
              <button
                type="button"
                onClick={() => insertTextAtCursor("@Video1")}
                className="px-2 py-0.5 rounded-full bg-emerald-50 hover:bg-emerald-100 border border-emerald-200 text-[10px] font-mono font-bold text-emerald-700 cursor-pointer transition-colors"
                title="Insérer @Video1 dans le prompt"
              >
                + @Video1
              </button>
            )}
          </div>
          <input
            ref={primaryVideoInputRef}
            type="file"
            accept="video/mp4,video/quicktime,video/webm"
            className="hidden"
            onChange={(e) => {
              handleSelectPrimaryVideo(e.target.files?.[0]);
              e.target.value = "";
            }}
          />
          {primaryVideo ? (
            <div className="rounded-xl border border-slate-200 bg-slate-50 p-2.5 flex items-center gap-3">
              <video
                src={primaryVideo.previewUrl}
                muted
                playsInline
                preload="metadata"
                className="w-20 h-14 rounded-lg object-cover bg-black shrink-0 border border-slate-200"
              />
              <div className="min-w-0 flex-1">
                <p className="text-xs font-bold text-slate-900 truncate">
                  {primaryVideo.name}
                </p>
                <div className="flex items-center gap-2 mt-0.5 text-[11px] text-slate-500">
                  {primaryVideo.durationSec ? (
                    <span className="font-mono font-semibold text-slate-700">
                      {primaryVideo.durationSec}s
                    </span>
                  ) : null}
                  <span>
                    {primaryVideo.uploadedUrl ? "Prête pour devis réel" : "Sera transférée au lancement"}
                  </span>
                </div>
                <button
                  type="button"
                  onClick={() => primaryVideoInputRef.current?.click()}
                  className="text-[11px] font-bold text-sama-orange hover:underline mt-0.5 cursor-pointer"
                >
                  Changer de vidéo
                </button>
              </div>
              <button
                type="button"
                onClick={() => {
                  setPrimaryVideo(null);
                  refreshIntentKey();
                }}
                className="p-1.5 rounded-lg text-slate-400 hover:text-rose-600 hover:bg-rose-50 cursor-pointer"
                aria-label="Retirer la vidéo source"
              >
                <X className="w-4 h-4" />
              </button>
            </div>
          ) : (
            <div
              onDragOver={(e) => {
                e.preventDefault();
                setIsDroppingFiles(true);
              }}
              onDragLeave={() => setIsDroppingFiles(false)}
              onDrop={(e) => {
                e.preventDefault();
                setIsDroppingFiles(false);
                handleSelectPrimaryVideo(e.dataTransfer.files?.[0]);
              }}
              onClick={() => primaryVideoInputRef.current?.click()}
              className={`rounded-xl border-2 border-dashed p-5 text-center cursor-pointer transition-colors ${
                isDroppingFiles
                  ? "border-sama-orange bg-orange-50/70"
                  : "border-slate-200 hover:border-sama-orange/60 bg-slate-50/60"
              }`}
            >
              <Video className="w-6 h-6 text-sama-orange mx-auto mb-1.5" />
              <p className="text-xs font-bold text-slate-800">
                Glissez-déposez votre vidéo source (ou cliquez « Modifier / Prolonger » dans la galerie)
              </p>
              <p className="text-[11px] text-slate-500 mt-0.5">
                MP4, MOV, WebM · max 50 Mo
              </p>
            </div>
          )}
        </div>
      )}

      {/* 4. Zone Références multimodales (Images @Image1.., Vidéos @Video2.., Audios @Audio1..) */}
      {(modeDef.supportsRefImages ||
        modeDef.supportsRefVideos ||
        modeDef.supportsRefAudios) && (
        <div className="space-y-3 rounded-xl border border-slate-200/80 bg-slate-50/50 p-3">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <div>
              <p className="text-xs font-bold text-slate-900">
                Références{" "}
                {modeDef.requiresAtLeastOneRef ? (
                  <span className="text-sama-orange">*</span>
                ) : (
                  <span className="text-slate-400 font-normal">(optionnel)</span>
                )}
              </p>
              <p className="text-[10px] text-slate-500 mt-0.5">
                {modeDef.supportsRefImages && `Images ${refImages.length}/${MUSE_V2_MAX_REFERENCE_IMAGES}`}
                {modeDef.supportsRefVideos &&
                  ` · Vidéos +${refVideos.length}/${MUSE_V2_MAX_ADDITIONAL_REFERENCE_VIDEOS}`}
                {modeDef.supportsRefAudios &&
                  ` · Audios ${refAudios.length}/${MUSE_V2_MAX_REFERENCE_AUDIOS} (${MUSE_V2_MAX_AUDIO_DURATION_SEC}s max)`}
              </p>
            </div>
            <button
              type="button"
              onClick={() => refMediaInputRef.current?.click()}
              className="inline-flex items-center gap-1 px-2.5 py-1.5 rounded-lg bg-slate-900 hover:bg-slate-800 text-white text-[11px] font-bold cursor-pointer transition-colors"
            >
              <Plus className="w-3.5 h-3.5 text-sama-orange" />
              <span>Ajouter</span>
            </button>
            <input
              ref={refMediaInputRef}
              type="file"
              multiple
              accept={acceptRefAttr}
              className="hidden"
              onChange={(e) => {
                if (e.target.files) handleAddReferences(e.target.files);
                e.target.value = "";
              }}
            />
          </div>

          {/* Zone de glisser-déposer compacte */}
          <div
            onDragOver={(e) => {
              e.preventDefault();
              setIsDroppingFiles(true);
            }}
            onDragLeave={() => setIsDroppingFiles(false)}
            onDrop={(e) => {
              e.preventDefault();
              setIsDroppingFiles(false);
              if (e.dataTransfer.files?.length) {
                handleAddReferences(e.dataTransfer.files);
              }
            }}
            onClick={() => refMediaInputRef.current?.click()}
            className={`rounded-lg border border-dashed px-3 py-3 text-center cursor-pointer transition-colors ${
              isDroppingFiles
                ? "border-sama-orange bg-orange-50"
                : "border-slate-300 bg-white hover:border-sama-orange/60"
            }`}
          >
            <p className="text-[11px] font-semibold text-slate-700">
              Glissez-déposez vos fichiers ici · Cliquez sur un tag pour l&apos;insérer dans le prompt
            </p>
            <p className="text-[10px] text-slate-400 mt-0.5">
              Réordonner met automatiquement à jour @Image, @Video et @Audio dans votre texte
            </p>
          </div>

          {/* Miniatures Images réordonnables */}
          {refImages.length > 0 && (
            <div className="space-y-1.5">
              <div className="text-[10px] font-bold uppercase tracking-wider text-slate-500">
                Images ({refImages.length})
              </div>
              <div className="grid grid-cols-3 sm:grid-cols-4 gap-2">
                {refImages.map((item, idx) => {
                  const tag = `@Image${idx + 1}`;
                  return (
                    <div
                      key={item.localId}
                      draggable
                      onDragStart={() => setDragState({ kind: "image", index: idx })}
                      onDragOver={(e) => e.preventDefault()}
                      onDrop={(e) => {
                        e.preventDefault();
                        if (dragState?.kind === "image") {
                          reorderList("image", dragState.index, idx);
                        }
                        setDragState(null);
                      }}
                      className="group relative rounded-lg border border-slate-200 bg-white overflow-hidden shadow-2xs"
                    >
                      <div className="relative aspect-square bg-slate-100">
                        {/* eslint-disable-next-line @next/next/no-img-element */}
                        <img
                          src={item.previewUrl}
                          alt={tag}
                          className="w-full h-full object-cover"
                        />
                        <button
                          type="button"
                          onClick={() => removeReferenceItem("image", idx)}
                          className="absolute top-1 right-1 w-5 h-5 rounded-full bg-slate-900/75 text-white flex items-center justify-center hover:bg-rose-600 cursor-pointer"
                          title="Supprimer"
                        >
                          <X className="w-3 h-3" />
                        </button>
                        <div className="absolute top-1 left-1 p-0.5 rounded bg-slate-900/60 text-white hidden sm:flex">
                          <GripVertical className="w-3 h-3" />
                        </div>
                      </div>
                      <div className="p-1 flex items-center justify-between gap-0.5 bg-white">
                        <button
                          type="button"
                          onClick={() => insertTextAtCursor(tag)}
                          className="px-1.5 py-0.5 rounded bg-orange-50 hover:bg-orange-100 text-[#EA580C] font-mono text-[10px] font-bold truncate cursor-pointer"
                          title={`Insérer ${tag} dans le prompt`}
                        >
                          {tag}
                        </button>
                        {refImages.length > 1 && (
                          <div className="flex items-center">
                            <button
                              type="button"
                              disabled={idx === 0}
                              onClick={() => reorderList("image", idx, idx - 1)}
                              className="p-0.5 text-slate-400 hover:text-slate-800 disabled:opacity-25 cursor-pointer"
                              title="Déplacer avant"
                            >
                              <ArrowLeft className="w-3 h-3" />
                            </button>
                            <button
                              type="button"
                              disabled={idx === refImages.length - 1}
                              onClick={() => reorderList("image", idx, idx + 1)}
                              className="p-0.5 text-slate-400 hover:text-slate-800 disabled:opacity-25 cursor-pointer"
                              title="Déplacer après"
                            >
                              <ArrowRight className="w-3 h-3" />
                            </button>
                          </div>
                        )}
                      </div>
                    </div>
                  );
                })}
              </div>
            </div>
          )}

          {/* Miniatures Vidéos additionnelles (mode Modifier) */}
          {refVideos.length > 0 && (
            <div className="space-y-1.5">
              <div className="flex items-center justify-between text-[10px] font-bold uppercase tracking-wider text-slate-500">
                <span>Vidéos additionnelles ({refVideos.length})</span>
                <span
                  className={
                    totalEditVideosDurationSec > MUSE_V2_MAX_TOTAL_EDIT_VIDEO_DURATION_SEC
                      ? "text-rose-600"
                      : "text-slate-500"
                  }
                >
                  Total : {totalEditVideosDurationSec}s / {MUSE_V2_MAX_TOTAL_EDIT_VIDEO_DURATION_SEC}s
                </span>
              </div>
              <div className="grid grid-cols-2 gap-2">
                {refVideos.map((item, idx) => {
                  const tag = `@Video${idx + 2}`;
                  return (
                    <div
                      key={item.localId}
                      draggable
                      onDragStart={() => setDragState({ kind: "video", index: idx })}
                      onDragOver={(e) => e.preventDefault()}
                      onDrop={(e) => {
                        e.preventDefault();
                        if (dragState?.kind === "video") {
                          reorderList("video", dragState.index, idx);
                        }
                        setDragState(null);
                      }}
                      className="rounded-lg border border-slate-200 bg-white p-1.5 flex items-center gap-2"
                    >
                      <video
                        src={item.previewUrl}
                        muted
                        playsInline
                        preload="metadata"
                        className="w-12 h-9 rounded object-cover bg-black shrink-0"
                      />
                      <div className="min-w-0 flex-1">
                        <button
                          type="button"
                          onClick={() => insertTextAtCursor(tag)}
                          className="px-1.5 py-0.5 rounded bg-emerald-50 hover:bg-emerald-100 text-emerald-700 font-mono text-[10px] font-bold cursor-pointer"
                        >
                          {tag}
                        </button>
                        <p className="text-[10px] text-slate-500 truncate mt-0.5">
                          {item.durationSec ? `${item.durationSec}s · ` : ""}
                          {item.name}
                        </p>
                      </div>
                      <div className="flex flex-col items-center gap-0.5">
                        {refVideos.length > 1 && (
                          <div className="flex">
                            <button
                              type="button"
                              disabled={idx === 0}
                              onClick={() => reorderList("video", idx, idx - 1)}
                              className="p-0.5 text-slate-400 hover:text-slate-800 disabled:opacity-25 cursor-pointer"
                            >
                              <ArrowLeft className="w-3 h-3" />
                            </button>
                            <button
                              type="button"
                              disabled={idx === refVideos.length - 1}
                              onClick={() => reorderList("video", idx, idx + 1)}
                              className="p-0.5 text-slate-400 hover:text-slate-800 disabled:opacity-25 cursor-pointer"
                            >
                              <ArrowRight className="w-3 h-3" />
                            </button>
                          </div>
                        )}
                        <button
                          type="button"
                          onClick={() => removeReferenceItem("video", idx)}
                          className="p-0.5 text-slate-400 hover:text-rose-600 cursor-pointer"
                        >
                          <X className="w-3.5 h-3.5" />
                        </button>
                      </div>
                    </div>
                  );
                })}
              </div>
            </div>
          )}

          {/* Pistes Audio réordonnables (@Audio1..@Audio5) */}
          {refAudios.length > 0 && (
            <div className="space-y-1.5">
              <div className="text-[10px] font-bold uppercase tracking-wider text-slate-500">
                Pistes audio / voix ({refAudios.length}) · 30s max utilisées
              </div>
              <div className="space-y-1.5">
                {refAudios.map((item, idx) => {
                  const tag = `@Audio${idx + 1}`;
                  return (
                    <div
                      key={item.localId}
                      draggable
                      onDragStart={() => setDragState({ kind: "audio", index: idx })}
                      onDragOver={(e) => e.preventDefault()}
                      onDrop={(e) => {
                        e.preventDefault();
                        if (dragState?.kind === "audio") {
                          reorderList("audio", dragState.index, idx);
                        }
                        setDragState(null);
                      }}
                      className="rounded-lg border border-slate-200 bg-white px-2.5 py-1.5 flex items-center gap-2"
                    >
                      <Music className="w-4 h-4 text-violet-600 shrink-0" />
                      <button
                        type="button"
                        onClick={() => insertTextAtCursor(tag)}
                        className="px-1.5 py-0.5 rounded bg-violet-50 hover:bg-violet-100 text-violet-700 font-mono text-[10px] font-bold shrink-0 cursor-pointer"
                        title={`Insérer ${tag} dans le prompt`}
                      >
                        {tag}
                      </button>
                      <span className="text-[11px] text-slate-700 truncate flex-1">
                        {item.name}
                        {item.durationSec ? ` (${item.durationSec}s)` : ""}
                      </span>
                      {refAudios.length > 1 && (
                        <div className="flex items-center">
                          <button
                            type="button"
                            disabled={idx === 0}
                            onClick={() => reorderList("audio", idx, idx - 1)}
                            className="p-0.5 text-slate-400 hover:text-slate-800 disabled:opacity-25 cursor-pointer"
                          >
                            <ArrowLeft className="w-3 h-3" />
                          </button>
                          <button
                            type="button"
                            disabled={idx === refAudios.length - 1}
                            onClick={() => reorderList("audio", idx, idx + 1)}
                            className="p-0.5 text-slate-400 hover:text-slate-800 disabled:opacity-25 cursor-pointer"
                          >
                            <ArrowRight className="w-3 h-3" />
                          </button>
                        </div>
                      )}
                      <button
                        type="button"
                        onClick={() => removeReferenceItem("audio", idx)}
                        className="p-0.5 text-slate-400 hover:text-rose-600 cursor-pointer"
                      >
                        <X className="w-3.5 h-3.5" />
                      </button>
                    </div>
                  );
                })}
              </div>
            </div>
          )}
        </div>
      )}

      {/* 5. Grande zone de Prompt + Dialogue helper + Tags rapides */}
      <div className="space-y-2">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <label className="text-xs font-bold text-slate-800">
            Prompt &amp; Dialogues <span className="text-sama-orange">*</span>
          </label>
          <div className="flex items-center gap-2">
            <button
              type="button"
              onClick={insertDialogueTemplate}
              className="inline-flex items-center gap-1 px-2 py-1 rounded-lg bg-amber-50 hover:bg-amber-100 border border-amber-200/80 text-[10px] font-bold text-amber-900 cursor-pointer transition-colors"
              title='Insérer un dialogue au format Nom : "paroles"'
            >
              <MessageSquareQuote className="w-3 h-3 text-sama-orange" />
              <span>+ Dialogue</span>
            </button>
            <span className="text-[10px] font-mono text-slate-400">
              {prompt.length} / {modeDef.maxPromptLength.toLocaleString("fr-FR")}
            </span>
          </div>
        </div>

        {/* Barre d'insertion rapide des tags actifs */}
        {clickableTags.length > 0 && (
          <div className="flex flex-wrap items-center gap-1.5">
            <span className="text-[10px] font-semibold text-slate-400">
              Insérer :
            </span>
            {clickableTags.map((t) => (
              <button
                key={t.tag}
                type="button"
                onClick={() => insertTextAtCursor(t.tag)}
                className={`px-2 py-0.5 rounded-full text-[10px] font-mono font-bold border transition-colors cursor-pointer ${
                  t.kind === "video"
                    ? "bg-emerald-50 hover:bg-emerald-100 border-emerald-200 text-emerald-700"
                    : t.kind === "audio"
                    ? "bg-violet-50 hover:bg-violet-100 border-violet-200 text-violet-700"
                    : "bg-orange-50 hover:bg-orange-100 border-orange-200 text-[#EA580C]"
                }`}
              >
                {t.tag}
              </button>
            ))}
          </div>
        )}

        <textarea
          ref={promptTextareaRef}
          value={prompt}
          onChange={(e) => {
            setPrompt(e.target.value);
            if (formError) setFormError(null);
            refreshIntentKey();
          }}
          rows={5}
          maxLength={modeDef.maxPromptLength}
          disabled={isSubmitting}
          placeholder={
            mode === "extend-video"
              ? 'Décrivez la suite logique de la vidéo… Ex. La caméra recule doucement, Fatou sourit et dit : "Jërejëf, à très vite chez SAMA PUB !"'
              : mode === "video-to-video"
              ? 'Décrivez la modification souhaitée sur @Video1… Ex. Remplace l’arrière-plan par un studio moderne à Dakar, lumière dorée.'
              : 'Décrivez la scène, la caméra, l’ambiance et les dialogues…\nEx. Plan moyen cinématographique à Dakar au coucher du soleil. Awa regarde la caméra avec un grand sourire et dit : "Nanga def ! Dalal ak jàmm ci SAMA PUB."'
          }
          className="w-full min-h-[132px] rounded-xl border border-slate-200 focus:border-sama-orange focus:ring-2 focus:ring-sama-orange/20 px-3.5 py-3 text-[14px] leading-relaxed text-slate-900 placeholder:text-slate-400 outline-none resize-y transition-all bg-white"
        />

        <div className="flex flex-wrap items-center justify-between gap-2 text-[11px] text-slate-500">
          <span className="inline-flex items-center gap-1.5">
            <Volume2 className="w-3.5 h-3.5 text-emerald-600 shrink-0" />
            <span>
              Paroles entre guillemets avec le nom :{" "}
              <code className="font-mono text-[10px] bg-slate-100 px-1 py-0.5 rounded text-slate-700">
                Moussa : &quot;…&quot;
              </code>
            </span>
          </span>
          <button
            type="button"
            onClick={() => setShowNegativePrompt((v) => !v)}
            className="inline-flex items-center gap-1 text-[11px] font-semibold text-slate-500 hover:text-slate-800 cursor-pointer"
          >
            <span>Prompt négatif</span>
            {showNegativePrompt ? (
              <ChevronUp className="w-3.5 h-3.5" />
            ) : (
              <ChevronDown className="w-3.5 h-3.5" />
            )}
          </button>
        </div>

        {showNegativePrompt && (
          <input
            type="text"
            value={negativePrompt}
            onChange={(e) => {
              setNegativePrompt(e.target.value);
              refreshIntentKey();
            }}
            placeholder="Optionnel — éléments à éviter (ex: texte flou, distorsion, basse qualité)"
            className="w-full rounded-xl border border-slate-200 focus:border-sama-orange px-3 py-2 text-[13px] text-slate-800 placeholder:text-slate-400 outline-none"
          />
        )}
      </div>

      {/* 6. Format en boutons visuels (9:16 par défaut) */}
      <div className="space-y-2">
        <div className="flex items-center justify-between">
          <label className="text-xs font-bold text-slate-800">
            Format vidéo
          </label>
          <span className="text-[10px] font-semibold px-2 py-0.5 rounded-full bg-emerald-50 text-emerald-700 border border-emerald-200/70">
            720p · Audio natif inclus
          </span>
        </div>
        <div className="grid grid-cols-3 sm:grid-cols-6 gap-2">
          {modeDef.allowedAspectRatios.map((ratio) => {
            const selected = aspectRatio === ratio;
            const box = getAspectRatioBoxStyle(ratio);
            return (
              <button
                key={ratio}
                type="button"
                onClick={() => {
                  setAspectRatio(ratio);
                  refreshIntentKey();
                }}
                className={`flex flex-col items-center justify-center gap-1.5 py-2.5 px-2 rounded-xl border text-xs font-bold transition-all cursor-pointer ${
                  selected
                    ? "border-sama-orange bg-orange-50/70 text-slate-900 shadow-xs ring-1 ring-sama-orange/30"
                    : "border-slate-200 bg-white text-slate-600 hover:border-slate-300"
                }`}
              >
                <span
                  style={{ width: box.w, height: box.h }}
                  className={`rounded-[3px] border-2 transition-colors ${
                    selected
                      ? "border-sama-orange bg-sama-orange/15"
                      : "border-slate-400/70 bg-slate-100"
                  }`}
                />
                <span className="text-[11px] font-mono">
                  {ratio === "auto" ? "Auto" : ratio}
                </span>
              </button>
            );
          })}
        </div>
      </div>

      {/* 7. Durée en curseur (4s à 30s) */}
      <div className="space-y-2">
        <div className="flex items-center justify-between">
          <label className="text-xs font-bold text-slate-800">
            Durée de la vidéo
          </label>
          <span className="px-2.5 py-0.5 rounded-full bg-orange-50 border border-orange-200 text-sama-orange text-xs font-mono font-bold">
            {duration} s
          </span>
        </div>
        <input
          type="range"
          min={MUSE_V2_MIN_DURATION}
          max={maxAllowedDuration}
          step={1}
          value={duration}
          onChange={(e) => {
            setDuration(Number(e.target.value));
            refreshIntentKey();
          }}
          className="w-full accent-sama-orange cursor-pointer"
        />
        <div className="flex flex-wrap items-center gap-1.5">
          {[4, 5, 10, 15, 30]
            .filter((s) => s >= MUSE_V2_MIN_DURATION && s <= maxAllowedDuration)
            .map((preset) => (
              <button
                key={preset}
                type="button"
                onClick={() => {
                  setDuration(preset);
                  refreshIntentKey();
                }}
                className={`px-2.5 py-1 rounded-lg text-[11px] font-bold transition-colors cursor-pointer ${
                  duration === preset
                    ? "bg-slate-900 text-white"
                    : "bg-slate-100 text-slate-600 hover:bg-slate-200"
                }`}
              >
                {preset} s
              </button>
            ))}
        </div>
      </div>

      {/* 8. Prix réel Venice via /video/quote */}
      <div className="rounded-xl bg-slate-950 text-white p-3.5 flex items-center justify-between gap-3">
        <div className="min-w-0">
          <div className="flex items-center gap-1.5 text-[11px] font-bold text-slate-300">
            <Sparkles className="w-3.5 h-3.5 text-sama-orange shrink-0" />
            <span>
              {isExactQuote ? "Prix réel Venice (/video/quote)" : "Coût estimé Muse Video 2"}
            </span>
          </div>
          <p className="text-[10px] text-slate-400 mt-0.5 leading-snug">
            {quoteNote
              ? quoteNote
              : `${duration} s · 720p · ${aspectRatio} · conservation courte 6 h (à télécharger)`}
          </p>
        </div>
        <div className="text-right shrink-0">
          {isLoadingQuote ? (
            <Loader2 className="w-4 h-4 text-sama-orange animate-spin ml-auto" />
          ) : (
            <div className="text-base sm:text-lg font-extrabold font-mono text-white">
              {formatUsd(quotedUsd)}
            </div>
          )}
        </div>
      </div>

      {/* Erreur claire en français */}
      {formError && (
        <div className="flex items-start gap-2.5 p-3 rounded-xl bg-rose-50 border border-rose-200 text-xs text-rose-700 font-medium">
          <AlertCircle className="w-4 h-4 text-rose-600 shrink-0 mt-0.5" />
          <span>{formError}</span>
        </div>
      )}

      {/* Bouton Générer */}
      <button
        type="submit"
        disabled={isSubmitting}
        className="w-full py-3.5 px-4 rounded-xl bg-gradient-to-r from-sama-orange to-[#FF8533] hover:from-[#E66000] hover:to-sama-orange text-white text-sm font-bold shadow-lg shadow-orange-500/20 transition-all flex items-center justify-center gap-2 cursor-pointer disabled:opacity-60 disabled:cursor-not-allowed"
      >
        {isSubmitting ? (
          <>
            <Loader2 className="w-4 h-4 animate-spin" />
            <span>{submitStepLabel || "Lancement en cours…"}</span>
          </>
        ) : (
          <>
            <Sparkles className="w-4 h-4" />
            <span>
              Générer avec Muse Video 2 ({formatUsd(quotedUsd)})
            </span>
          </>
        )}
      </button>
    </form>
  );
};
