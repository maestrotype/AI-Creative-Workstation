/**
 * Create feature — Zustand store (state machine).
 *
 * State machine:
 *   step: 'intent' → 'generating' → 'result'
 *                                       ↓ (Try variations)
 *                                    'generating'
 *   step: 'intent' → 'generating' → 'error' (retry / back)
 *
 * All business logic and side-effects live here.
 * UI components select slices and call actions only.
 */
import { create } from 'zustand';

import type { Asset, GenerationResult } from '../../../core/types';
import {
  runGeneration,
  runVideoGeneration,
  GenerationError,
  type CreateJob,
  type GenerationFormat,
  type GenerationStyle,
  type GenerationProgress,
} from '../api/generationApi';
import type { ReferenceImage } from '../../../shared/ui/IntentInput/IntentInput';
import { filePathFromAssetUrl } from '../../studio/store/workspaceBridgeStore';
import { toAssetUrl } from '../../video/model/directorMedia';
import { modeForMedium } from '../model/videoCapability';
import {
  isJobLikeId,
  isVideoPath,
  promptForVideoAction,
  stillFromState,
  stillPathFromCreateState,
} from '../model/resultStill';

/* ─── Types ─────────────────────────────────────────────────────────── */

export type CreateStep = 'intent' | 'generating' | 'result' | 'error';
export type CreateMedium = 'image' | 'video' | 'animate';
/** How a video shot is started. Text needs no still; the other two use a reference. */
export type VideoShotMode = 'reference' | 'image' | 'text';

/** Error shown on ErrorStep. */
export interface GenerationErrorState {
  message: string;
  kind: 'sidecar_unavailable' | 'generation_failed' | 'no_model' | 'gpu_memory' | 'need_still' | 'no_video_model' | 'video_capability' | 'low_motion';
}

interface CreateState {
  /* ── Current step ────────────────────────────────────────────── */
  step: CreateStep;

  /* ── Intent step ──────────────────────────────────────────────── */
  prompt: string;
  medium: CreateMedium;
  job: CreateJob;
  format: GenerationFormat;
  style: GenerationStyle;
  referenceImages: ReferenceImage[];
  videoDurationSec: number;
  spokenLine: string;
  videoShotMode: VideoShotMode;
  setPrompt: (prompt: string) => void;
  setMedium: (medium: CreateMedium) => void;
  setJob: (job: CreateJob) => void;
  setFormat: (format: GenerationFormat) => void;
  setStyle: (style: GenerationStyle) => void;
  setReferenceImages: (images: ReferenceImage[]) => void;
  setVideoDurationSec: (sec: number) => void;
  setSpokenLine: (line: string) => void;
  setVideoShotMode: (mode: VideoShotMode) => void;

  /* ── Generating step ─────────────────────────────────────────── */
  generationProgress: GenerationProgress | null;
  cancel: (() => void) | null;
  startGeneration: (stillPath?: string, modelId?: string) => void;
  cancelGeneration: () => void;
  /** Still used when making a clip so variations do not lose the photo. */
  clipStillPath: string | null;

  /* ── Error step ─────────────────────────────────────────────── */
  error: GenerationErrorState | null;
  retryGeneration: () => void;

  /* ── Result step ──────────────────────────────────────────────── */
  result: GenerationResult | null;
  /** Callback injected by HomePage to push result into recentAssets. */
  onResultReady: ((result: GenerationResult) => void) | null;
  setOnResultReady: (cb: (result: GenerationResult) => void) => void;
  tryVariation: () => void;
  makeClipFromResult: () => void;
  animateFromResult: () => void;
  /** Back to intent with the same prompt / refs so the user can edit or drop the reference. */
  startOver: () => void;
  /** Open a home-grid still on the result step (variation / download / delete). */
  openFromAsset: (asset: Asset) => void;

  /* ── Navigation ──────────────────────────────────────────────── */
  reset: () => void;
}

/* ─── Initial values ─────────────────────────────────────────────── */

const INITIAL: Pick<
  CreateState,
  'step' | 'prompt' | 'medium' | 'job' | 'format' | 'style' | 'referenceImages' | 'videoDurationSec' | 'spokenLine' | 'videoShotMode' | 'generationProgress' | 'cancel' | 'result' | 'error' | 'clipStillPath'
> = {
  step: 'intent',
  prompt: '',
  medium: 'image',
  job: 'title',
  format: 'wide',
  style: 'subtle',
  referenceImages: [],
  videoDurationSec: 5,
  spokenLine: '',
  videoShotMode: 'reference',
  generationProgress: null,
  cancel: null,
  result: null,
  error: null,
  clipStillPath: null,
};

/* ─── Store ─────────────────────────────────────────────────────────── */

export const useCreateStore = create<CreateState>()((set, get) => ({
  ...INITIAL,
  onResultReady: null,

  /* ── Intent actions ─────────────────────────────────────────── */
  setPrompt: (prompt) => set({ prompt }),
  setMedium: (medium) => set({
    medium,
    format: medium === 'image' ? get().format : 'wide',
  }),
  setJob: (job) => set({
    job,
    format: job === 'product' ? 'square' : 'wide',
  }),
  setFormat: (format) => set({ format }),
  setStyle: (style) => set({ style }),
  setReferenceImages: (images) => set({ referenceImages: images }),
  setVideoDurationSec: (videoDurationSec) => set({ videoDurationSec }),
  setSpokenLine: (spokenLine) => set({ spokenLine }),
  setVideoShotMode: (videoShotMode) => set({ videoShotMode }),

  /* ── Generation ─────────────────────────────────────────────── */
  startGeneration: (stillPath, modelId) => {
    const state = get();
    const { format, style, job, medium, referenceImages, onResultReady, videoDurationSec, spokenLine, videoShotMode } = state;
    const videoMode = videoShotMode === 'text' && medium === 'video'
      ? 't2v'
      : modeForMedium(medium);
    let prompt = state.prompt.trim();
    const line = spokenLine.trim();
    if ((medium === 'video' || medium === 'animate') && line) {
      prompt = [
        prompt,
        'Персонаж естественно произносит реплику: живая артикуляция и подходящая мимика.',
      ].filter(Boolean).join('\n');
    }
    if (!prompt) {
      if (videoMode) {
        prompt = promptForVideoAction(
          state.prompt,
          state.result?.prompt || '',
          medium === 'animate' ? 'animate' : 'video',
        );
        set({ prompt });
      } else {
        const fromResult = (state.result?.prompt || '').trim();
        if (fromResult && !isJobLikeId(fromResult)) {
          prompt = fromResult;
          set({ prompt });
        } else {
          set({
            step: 'error',
            error: { message: 'Prompt is empty', kind: 'generation_failed' },
            generationProgress: null,
            cancel: null,
          });
          return;
        }
      }
    }

    set({ step: 'generating', generationProgress: null, cancel: null, result: null, error: null });

    const still = stillPath ? { path: stillPath } : stillFromState(state);
    if ((medium === 'video' || medium === 'animate') && still.path) {
      set({ clipStillPath: still.path });
    }

    const { promise, cancel } = videoMode
      ? runVideoGeneration(
        {
          prompt,
          spokenLine: line || undefined,
          format,
          imagePath: videoMode === 't2v' ? undefined : still.path,
          imageDataUrl: videoMode === 't2v' || still.path ? undefined : still.dataUrl,
          mode: videoMode,
          modelId: modelId || undefined,
          durationSec: Math.max(1, videoDurationSec || 5),
        },
        (generationProgress) => set({ generationProgress }),
      )
      : runGeneration(
        { prompt, format, style, job, imageDataUrls: referenceImages.map((img) => img.dataUrl) },
        (generationProgress) => set({ generationProgress }),
      );

    set({ cancel });

    promise.then((result) => {
      set({ step: 'result', result, generationProgress: null, cancel: null });
      onResultReady?.(result);
    }).catch((err: unknown) => {
      if (err instanceof DOMException && err.name === 'AbortError') {
        set({ step: 'intent', generationProgress: null, cancel: null });
      } else {
        const mapped: GenerationErrorState =
          err instanceof GenerationError
            ? { message: err.message, kind: err.kind }
            : { message: String(err), kind: 'generation_failed' };
        set({ step: 'error', error: mapped, generationProgress: null, cancel: null });
      }
    });
  },

  retryGeneration: () => {
    get().startGeneration();
  },

  cancelGeneration: () => {
    get().cancel?.();
  },

  /* ── Result actions ─────────────────────────────────────────── */
  setOnResultReady: (cb) => set({ onResultReady: cb }),

  tryVariation: () => {
    const state = get();
    const resultPath = filePathFromAssetUrl(state.result?.thumbnailUrl);
    if (state.result?.kind === 'video' || isVideoPath(resultPath)) {
      const prompt = promptForVideoAction(state.prompt, state.result?.prompt || '', 'video');
      set({ prompt });
      get().startGeneration(state.clipStillPath || stillPathFromCreateState(state) || undefined);
      return;
    }
    get().startGeneration();
  },

  makeClipFromResult: () => {
    const state = get();
    const still = stillPathFromCreateState(state);
    if (!still) {
      set({
        step: 'error',
        error: { message: 'IMAGE_REQUIRED', kind: 'need_still' },
        generationProgress: null,
        cancel: null,
      });
      return;
    }
    const prompt = promptForVideoAction(state.prompt, state.result?.prompt || '', 'video');
    set({ medium: 'video', clipStillPath: still, prompt });
    get().startGeneration(still);
  },

  animateFromResult: () => {
    const state = get();
    const still = stillPathFromCreateState(state);
    if (!still) {
      set({
        step: 'error',
        error: { message: 'IMAGE_REQUIRED', kind: 'need_still' },
        generationProgress: null,
        cancel: null,
      });
      return;
    }
    const prompt = promptForVideoAction(state.prompt, state.result?.prompt || '', 'animate');
    set({ medium: 'animate', clipStillPath: still, prompt });
    get().startGeneration(still);
  },

  startOver: () => {
    get().cancel?.();
    set({
      step: 'intent',
      generationProgress: null,
      cancel: null,
      result: null,
      error: null,
    });
  },

  openFromAsset: (asset) => {
    const mediaPath = (asset.kind === 'video' && isVideoPath(asset.id))
      ? asset.id
      : filePathFromAssetUrl(asset.thumbnailUrl);
    const video = asset.kind === 'video' || isVideoPath(mediaPath);
    const storedPrompt = (asset.prompt || '').trim();
    const nameIsJobId = isJobLikeId(asset.name) || isJobLikeId(storedPrompt);
    const prompt = storedPrompt && !isJobLikeId(storedPrompt)
      ? storedPrompt
      : (nameIsJobId ? '' : (asset.name || '').trim());
    set({
      step: 'result',
      medium: video ? 'video' : 'image',
      prompt,
      spokenLine: asset.spokenLine || '',
      clipStillPath: video ? get().clipStillPath : (mediaPath && !isVideoPath(mediaPath) ? mediaPath : null),
      result: {
        id: asset.id,
        prompt,
        spokenLine: asset.spokenLine || undefined,
        voiceApplied: asset.voiceApplied,
        lipSyncMode: asset.lipSyncMode,
        postWarnings: asset.postWarnings,
        thumbnailUrl: mediaPath
          ? toAssetUrl(mediaPath)
          : asset.thumbnailUrl,
        createdAt: asset.updatedAt,
        kind: video ? 'video' : 'image',
        capability: asset.capability ?? undefined,
        providerId: asset.providerId ?? undefined,
        videoStatus: asset.videoStatus ?? undefined,
        promptConsumed: asset.promptConsumed ?? undefined,
        quality: asset.quality ?? undefined,
      },
      error: null,
      generationProgress: null,
      cancel: null,
    });
    if (video && mediaPath && window.api?.probeMediaDuration && !(asset.quality?.duration_sec)) {
      void window.api.probeMediaDuration(mediaPath).then((sec) => {
        if (!(sec > 0)) return;
        const current = get().result;
        if (!current || current.id !== asset.id) return;
        set({
          result: {
            ...current,
            quality: {
              ...current.quality,
              duration_sec: Math.round(sec * 1000) / 1000,
            },
          },
        });
      }).catch(() => undefined);
    }
  },

  /* ── Navigation ─────────────────────────────────────────────── */
  reset: () => set({ ...INITIAL }),
}));
