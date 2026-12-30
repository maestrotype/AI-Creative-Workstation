import { tr } from './ui-language';
/**
 * Hardware passport for the active compute node.
 * Apple Silicon reports a Metal/MLX memory budget (~75% of RAM).
 */

import type { ComputeProfileId } from './compute-providers.config';

export type HardwarePlatform = 'apple_silicon' | 'nvidia_cuda' | 'cpu';
export type HardwareClass = 'apple' | 'cuda_16' | 'cuda_24plus' | 'cpu';

export interface HardwarePassport {
  platform: HardwarePlatform;
  hardwareClass: HardwareClass;
  gpuName: string;
  vramGb: number;
  ramGb: number;
  cudaVersion?: string;
  os: string;
  arch: string;
  source: 'local' | 'cloud' | 'profile';
  profileId: ComputeProfileId;
  label: string;
}

export const APPLE_VRAM_RATIO = 0.75;

export function roundGb(value: number): number {
  if (!Number.isFinite(value) || value <= 0) return 0;
  return Math.round(value * 10) / 10;
}

export function appleVramBudgetGb(ramGb: number): number {
  return Math.max(1, Math.round(ramGb * APPLE_VRAM_RATIO));
}

export function classifyHardware(input: {
  platform: HardwarePlatform;
  vramGb: number;
}): HardwareClass {
  if (input.platform === 'cpu') return 'cpu';
  if (input.platform === 'apple_silicon') return 'apple';
  return input.vramGb >= 24 ? 'cuda_24plus' : 'cuda_16';
}

export function formatHardwareLabel(passport: Pick<HardwarePassport, 'platform' | 'gpuName' | 'vramGb' | 'source'>): string {
  const vram = Math.round(passport.vramGb);
  if (passport.platform === 'apple_silicon') {
    const chip = passport.gpuName.replace(/^Apple\s+/i, '').trim() || 'Apple Silicon';
    return tr(`💻 Mac ${chip} (${vram} ГБ доступно)`, `💻 Mac ${chip} (${vram} GB available)`);
  }
  if (passport.platform === 'nvidia_cuda') {
    const prefix = passport.source === 'local' ? tr('🚀 ПК', '🚀 PC') : '☁️';
    return tr(`${prefix}: ${passport.gpuName} (${vram} ГБ VRAM)`, `${prefix}: ${passport.gpuName} (${vram} GB VRAM)`);
  }
  return tr(`CPU Only (${Math.round(passport.vramGb) || 0} ГБ)`, `CPU Only (${Math.round(passport.vramGb) || 0} GB)`);
}

export function passportFromProfile(input: {
  profileId: ComputeProfileId;
  local: boolean;
  shortName: string;
  vramLimitGb: number;
  detected?: Partial<HardwarePassport> | null;
}): HardwarePassport {
  if (input.detected?.gpuName && input.detected.vramGb) {
    const platform = input.detected.platform
      || (input.local ? 'cpu' : 'nvidia_cuda');
    const vramGb = roundGb(input.detected.vramGb);
    const ramGb = roundGb(input.detected.ramGb || vramGb);
    const hardwareClass = classifyHardware({ platform, vramGb });
    const passport: HardwarePassport = {
      platform,
      hardwareClass,
      gpuName: input.detected.gpuName,
      vramGb,
      ramGb,
      cudaVersion: input.detected.cudaVersion,
      os: input.detected.os || '',
      arch: input.detected.arch || '',
      source: input.local ? 'local' : 'cloud',
      profileId: input.profileId,
      label: '',
    };
    passport.label = formatHardwareLabel(passport);
    return passport;
  }

  if (input.local) {
    const passport: HardwarePassport = {
      platform: 'cpu',
      hardwareClass: 'cpu',
      gpuName: input.shortName,
      vramGb: input.vramLimitGb,
      ramGb: input.vramLimitGb,
      os: '',
      arch: '',
      source: 'profile',
      profileId: input.profileId,
      label: '',
    };
    passport.label = formatHardwareLabel(passport);
    return passport;
  }

  const platform: HardwarePlatform = 'nvidia_cuda';
  const vramGb = input.vramLimitGb;
  const passport: HardwarePassport = {
    platform,
    hardwareClass: classifyHardware({ platform, vramGb }),
    gpuName: input.shortName,
    vramGb,
    ramGb: vramGb,
    os: '',
    arch: '',
    source: 'profile',
    profileId: input.profileId,
    label: '',
  };
  passport.label = formatHardwareLabel(passport);
  return passport;
}

export function isMlxModel(modelId: string | undefined): boolean {
  return /mlx|anes1032|ti2v/i.test(modelId || '');
}

export function isCudaOnlyLocalModel(modelId: string | undefined): boolean {
  return /hunyuanvideo|cogvideo/i.test(modelId || '');
}

export function isPaidCloudApiModel(modelId: string | undefined): boolean {
  return /runway|kling|seedance|wan3|alibaba\/wan3|luma|dream|minimax|h3/i.test(modelId || '');
}

export function isModelCompatible(
  modelId: string | undefined,
  passport: HardwarePassport,
  kind?: 'image' | 'video' | '3d' | 'llm' | 'voice',
): boolean {
  if (!modelId || modelId === 'auto') return true;
  if (isPaidCloudApiModel(modelId)) return true;
  if (isMlxModel(modelId) && passport.platform !== 'apple_silicon') return false;
  if (isCudaOnlyLocalModel(modelId) && passport.platform !== 'nvidia_cuda') return false;
  if (passport.hardwareClass === 'cuda_16') {
    if (kind === 'llm' && /32b/i.test(modelId)) return false;
    if ((kind === 'video' || !kind) && /hunyuanvideo|t2v-14b|animate-14b|wan2\.[12].*14b/i.test(modelId)) {
      return false;
    }
  }
  return true;
}
