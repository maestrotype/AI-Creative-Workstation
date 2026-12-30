import { tr } from './ui-language';
/**
 * Compute hardware profiles for local M4 Max and rented NVIDIA GPUs.
 * Hourly rates are defaults; the Studio UI can override them.
 */

export type ComputeProfileId =
  | 'local'
  | 'cloud_rtx_5060ti_16gb'
  | 'cloud_rtx_5070ti_16gb'
  | 'cloud_rtx_5090_32gb';

export type PrecisionMode = 'fp16' | 'fp4_quant' | 'fp16_full';

export type PipelineKind = 'image' | 'video' | '3d' | 'llm' | 'voice';

export interface ComputeProviderProfile {
  readonly id: ComputeProfileId;
  readonly name: string;
  readonly shortName: string;
  readonly endpoint: string;
  readonly llmEndpoint: string;
  readonly comfyEndpoint: string;
  readonly vramLimitGb: number;
  readonly hourlyRateUsd: number;
  readonly precisionMode: PrecisionMode;
  readonly local: boolean;
}

export interface ComputeProfileOverrides {
  endpoint?: string;
  llmEndpoint?: string;
  comfyEndpoint?: string;
  hourlyRateUsd?: number;
  apiKeySet?: boolean;
}

export interface ComputeJobStamp {
  profileId: ComputeProfileId;
  profileName: string;
  shortName: string;
  durationSec: number;
  costUsd: number;
  modelId?: string;
  adaptedModelId?: string;
  precisionMode: PrecisionMode;
  estimated?: boolean;
}

export interface GpuFitRow {
  profileId: ComputeProfileId;
  shortName: string;
  vramLimitGb: number;
  hourlyRateUsd: number;
  fits: boolean;
  needsQuant: boolean;
  estimatedVramGb: number;
  estimatedSec: number;
  estimatedCostUsd: number;
  note: string;
}

export const COMPUTE_PROFILES: readonly ComputeProviderProfile[] = [
  {
    id: 'local',
    name: 'Локально (M4 Max)',
    shortName: 'M4 Max',
    endpoint: 'http://127.0.0.1:57291',
    llmEndpoint: 'http://127.0.0.1:11434',
    comfyEndpoint: 'http://127.0.0.1:8188',
    vramLimitGb: 48,
    hourlyRateUsd: 0,
    precisionMode: 'fp16',
    local: true,
  },
  {
    id: 'cloud_rtx_5060ti_16gb',
    name: 'Облако: RTX 5060 Ti (16 ГБ)',
    shortName: 'RTX 5060 Ti',
    endpoint: '',
    llmEndpoint: '',
    comfyEndpoint: '',
    vramLimitGb: 16,
    hourlyRateUsd: 0.28,
    precisionMode: 'fp4_quant',
    local: false,
  },
  {
    id: 'cloud_rtx_5070ti_16gb',
    name: 'Облако: RTX 5070 Ti (16 ГБ)',
    shortName: 'RTX 5070 Ti',
    endpoint: '',
    llmEndpoint: '',
    comfyEndpoint: '',
    vramLimitGb: 16,
    hourlyRateUsd: 0.39,
    precisionMode: 'fp4_quant',
    local: false,
  },
  {
    id: 'cloud_rtx_5090_32gb',
    name: 'Облако: RTX 5090 (32 ГБ)',
    shortName: 'RTX 5090',
    endpoint: '',
    llmEndpoint: '',
    comfyEndpoint: '',
    vramLimitGb: 32,
    hourlyRateUsd: 0.65,
    precisionMode: 'fp16_full',
    local: false,
  },
] as const;

export const CLOUD_PROFILE_IDS: readonly ComputeProfileId[] = [
  'cloud_rtx_5060ti_16gb',
  'cloud_rtx_5070ti_16gb',
  'cloud_rtx_5090_32gb',
];

/** CUDA speed vs this Mac's M4 Max. Estimates for planning, not measured jobs. */
export const SPEED_VS_M4_MAX: Record<ComputeProfileId, number> = {
  local: 1,
  cloud_rtx_5060ti_16gb: 1.35,
  cloud_rtx_5070ti_16gb: 1.85,
  cloud_rtx_5090_32gb: 3.6,
};

export const DEFAULT_BASELINE_SEC: Record<PipelineKind, number> = {
  image: 45,
  video: 900,
  '3d': 90,
  llm: 40,
  voice: 25,
};

export function isComputeProfileId(value: string | null | undefined): value is ComputeProfileId {
  return COMPUTE_PROFILES.some((profile) => profile.id === value);
}

export function profileById(id: ComputeProfileId): ComputeProviderProfile {
  const found = COMPUTE_PROFILES.find((profile) => profile.id === id);
  if (!found) throw new Error(`Unknown compute profile: ${id}`);
  return found;
}

export function mergeProfile(
  base: ComputeProviderProfile,
  overrides?: ComputeProfileOverrides | null,
): ComputeProviderProfile {
  if (!overrides) return base;
  const hourly = overrides.hourlyRateUsd;
  return {
    ...base,
    endpoint: overrides.endpoint != null ? overrides.endpoint.trim() : base.endpoint,
    llmEndpoint: overrides.llmEndpoint != null ? overrides.llmEndpoint.trim() : base.llmEndpoint,
    comfyEndpoint: overrides.comfyEndpoint != null ? overrides.comfyEndpoint.trim() : base.comfyEndpoint,
    hourlyRateUsd: typeof hourly === 'number' && Number.isFinite(hourly) && hourly >= 0
      ? hourly
      : base.hourlyRateUsd,
  };
}

export function costUsd(durationSec: number, hourlyRateUsd: number): number {
  if (!Number.isFinite(durationSec) || durationSec <= 0) return 0;
  if (!Number.isFinite(hourlyRateUsd) || hourlyRateUsd <= 0) return 0;
  return (durationSec / 3600) * hourlyRateUsd;
}

export function formatUsd(value: number): string {
  if (!Number.isFinite(value) || value <= 0) return '$0';
  if (value < 0.01) return `$${value.toFixed(3)}`;
  return `$${value.toFixed(2)}`;
}

export function formatDurationSec(durationSec: number): string {
  const total = Math.max(0, Math.round(durationSec));
  if (total < 60) return tr(`${total} сек`, `${total}s`);
  const minutes = Math.floor(total / 60);
  const seconds = total % 60;
  if (seconds === 0) return tr(`${minutes} мин`, `${minutes} min`);
  return tr(`${minutes} мин ${seconds} сек`, `${minutes} min ${seconds}s`);
}

export function formatComputeBadge(stamp: ComputeJobStamp): string {
  return `${stamp.shortName} • ${formatDurationSec(stamp.durationSec)} • ${formatUsd(stamp.costUsd)}`;
}

export function estimateVramGb(modelId: string | undefined, kind: PipelineKind): number {
  const id = (modelId || '').toLowerCase();
  if (kind === 'llm' || /qwen|llama|mistral|ollama/.test(id)) {
    if (/32b/.test(id)) return 22;
    if (/14b/.test(id)) return 12;
    if (/vl/.test(id)) return 10;
    return 8;
  }
  if (kind === '3d' || /hunyuan3d|triposr|trellis/.test(id)) {
    if (/trellis/.test(id) && /hq|high/.test(id)) return 20;
    if (/hunyuan3d-2(?!mini)/.test(id) || /hunyuan3d\/2\.0/.test(id)) return 18;
    return 10;
  }
  if (kind === 'video' || /wan|hunyuan|ltx|cogvideo|svd|stable-video/.test(id)) {
    if (/hunyuan/.test(id)) return 28;
    if (/animate-14b|t2v-14b|wan2\.1.*14|wan 3/.test(id)) return 28;
    if (/ti2v|5b/.test(id)) return 14;
    if (/ltx|cogvideo/.test(id)) return 16;
    if (/svd|stable-video/.test(id)) return 10;
    return 16;
  }
  if (/flux/.test(id) && /dev/.test(id)) return 24;
  if (/flux/.test(id)) return 16;
  if (/sdxl/.test(id)) return 10;
  return 8;
}

export function adaptModelForProfile(
  modelId: string | undefined,
  kind: PipelineKind,
  profile: ComputeProviderProfile,
): { modelId: string | undefined; changed: boolean; reason: string | null } {
  if (!modelId) return { modelId, changed: false, reason: null };
  const id = modelId.toLowerCase();
  if (!profile.local && /mlx|anes1032|ti2v/.test(id)) {
    return {
      modelId: profile.precisionMode === 'fp4_quant' ? 'THUDM/CogVideoX-5B' : 'tencent/HunyuanVideo',
      changed: true,
      reason: tr('MLX-веса Wan TI2V не запускаются на NVIDIA — выбрана CUDA-модель под эту видеокарту.', 'MLX Wan TI2V weights do not run on NVIDIA, so a CUDA model was chosen for this GPU.'),
    };
  }
  if (profile.local && /hunyuanvideo|cogvideo/.test(id)) {
    return {
      modelId: 'Anes1032/Wan2.2-TI2V-5B-mlx-q8',
      changed: true,
      reason: tr('HunyuanVideo / CogVideoX на Mac зависают при загрузке — выбран Wan 2.2 TI2V-5B (MLX).', 'HunyuanVideo / CogVideoX hang while loading on Mac, so Wan 2.2 TI2V-5B (MLX) was chosen.'),
    };
  }
  if (profile.precisionMode !== 'fp4_quant') {
    return { modelId, changed: false, reason: null };
  }
  const vram = estimateVramGb(modelId, kind);
  if (vram <= profile.vramLimitGb) {
    if (vram > profile.vramLimitGb - 2) {
      return {
        modelId,
        changed: false,
        reason: tr(`Модель ~${vram} ГБ близка к лимиту ${profile.vramLimitGb} ГБ — включены квант и CPU offload.`, `The ~${vram} GB model is close to the ${profile.vramLimitGb} GB limit, so quantization and CPU offload are on.`),
      };
    }
    return { modelId, changed: false, reason: null };
  }

  if (kind === 'image' || /flux|sdxl/.test(id)) {
    if (/flux/.test(id) && /dev/.test(id)) {
      return {
        modelId: 'black-forest-labs/FLUX.1-schnell',
        changed: true,
        reason: tr('FLUX.1 Dev не помещается в 16 ГБ — выбран FLUX.1 Schnell (FP8/квант).', 'FLUX.1 Dev does not fit in 16 GB, so FLUX.1 Schnell (FP8/quantized) was chosen.'),
      };
    }
    if (/flux/.test(id)) {
      return {
        modelId: 'stabilityai/sdxl-turbo',
        changed: true,
        reason: tr('FLUX не влезает в доступную VRAM — запасной путь SDXL Turbo.', 'FLUX does not fit in available VRAM, so SDXL Turbo is used instead.'),
      };
    }
  }

  if (kind === 'video' || /wan|hunyuan|ltx|cogvideo/.test(id)) {
    if (/hunyuan|14b|wan3|wan-3|alibaba\/wan3/.test(id)) {
      const fallback = profile.local
        ? 'Anes1032/Wan2.2-TI2V-5B-mlx-q8'
        : 'THUDM/CogVideoX-5B';
      return {
        modelId: fallback,
        changed: true,
        reason: profile.local
          ? tr('Полный Wan 14B / HunyuanVideo не влезает в доступную память Mac — выбран Wan 2.2 TI2V-5B.', 'Full Wan 14B / HunyuanVideo does not fit in Mac memory, so Wan 2.2 TI2V-5B was chosen.')
          : tr('Полный Wan 14B / HunyuanVideo не влезает в 16 ГБ — выбран CogVideoX-5B с квантом и --lowvram.', 'Full Wan 14B / HunyuanVideo does not fit in 16 GB, so quantized CogVideoX-5B with --lowvram was chosen.'),
      };
    }
  }

  if (kind === '3d' || /trellis|hunyuan3d/.test(id)) {
    if (/trellis/.test(id) || /hunyuan3d-2(?!mini)/.test(id)) {
      return {
        modelId: 'tencent/Hunyuan3D-2mini',
        changed: true,
        reason: tr('TRELLIS HQ / полный Hunyuan3D не влезает в 16 ГБ — выбран Hunyuan3D-2mini.', 'TRELLIS HQ / full Hunyuan3D does not fit in 16 GB, so Hunyuan3D-2mini was chosen.'),
      };
    }
  }

  if (kind === 'llm' || /qwen|32b/.test(id)) {
    if (/32b/.test(id)) {
      return {
        modelId: 'qwen2.5:14b',
        changed: true,
        reason: tr('Qwen 32B не помещается в 16 ГБ — выбран Qwen 2.5 14B Q4.', 'Qwen 32B does not fit in 16 GB, so Qwen 2.5 14B Q4 was chosen.'),
      };
    }
  }

  return {
    modelId,
    changed: false,
    reason: tr(`Модель ~${vram} ГБ близка к лимиту ${profile.vramLimitGb} ГБ — включены квант и CPU offload.`, `The ~${vram} GB model is close to the ${profile.vramLimitGb} GB limit, so quantization and CPU offload are on.`),
  };
}

export function compareGpus(input: {
  kind: PipelineKind;
  modelId?: string;
  baselineSec: number;
  rates?: Partial<Record<ComputeProfileId, number>>;
}): GpuFitRow[] {
  const baseline = input.baselineSec > 0 ? input.baselineSec : DEFAULT_BASELINE_SEC[input.kind];
  return COMPUTE_PROFILES.map((profile) => {
    const adapted = adaptModelForProfile(input.modelId, input.kind, profile);
    const estimatedVramGb = estimateVramGb(adapted.modelId || input.modelId, input.kind);
    const fits = estimatedVramGb <= profile.vramLimitGb;
    const needsQuant = profile.precisionMode === 'fp4_quant' && (
      adapted.changed || estimatedVramGb > profile.vramLimitGb - 2
    );
    const speed = SPEED_VS_M4_MAX[profile.id] || 1;
    const quantPenalty = needsQuant ? 1.12 : 1;
    const estimatedSec = Math.max(1, (baseline / speed) * quantPenalty);
    const hourly = input.rates?.[profile.id] ?? profile.hourlyRateUsd;
    const estimatedCostUsd = costUsd(estimatedSec, hourly);
    let note = fits
      ? (needsQuant ? tr('Влезет после кванта / offload', 'Fits with quantization / offload') : tr('Полные веса помещаются', 'Full weights fit'))
      : tr('Не влезет без более сильного сжатия', 'Needs stronger compression to fit');
    if (adapted.reason) note = adapted.reason;
    return {
      profileId: profile.id,
      shortName: profile.shortName,
      vramLimitGb: profile.vramLimitGb,
      hourlyRateUsd: hourly,
      fits,
      needsQuant,
      estimatedVramGb,
      estimatedSec,
      estimatedCostUsd,
      note,
    };
  });
}

export function monthKey(date = new Date()): string {
  const year = date.getFullYear();
  const month = String(date.getMonth() + 1).padStart(2, '0');
  return `${year}-${month}`;
}
