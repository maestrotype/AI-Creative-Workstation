import { describe, expect, it } from 'vitest';

import {
  adaptModelForProfile,
  compareGpus,
  costUsd,
  formatComputeBadge,
  formatDurationSec,
  mergeProfile,
  profileById,
} from './compute-providers.config';

describe('compute cost', () => {
  it('charges rented GPUs by the second and keeps local at zero', () => {
    expect(costUsd(3600, 0.65)).toBeCloseTo(0.65);
    expect(costUsd(28, 0.65)).toBeCloseTo(0.005055, 5);
    expect(costUsd(190, 0)).toBe(0);
  });

  it('formats the asset badge the way the history list shows it', () => {
    expect(formatDurationSec(28)).toBe('28 сек');
    expect(formatDurationSec(190)).toBe('3 мин 10 сек');
    expect(formatComputeBadge({
      profileId: 'cloud_rtx_5090_32gb',
      profileName: 'Облако: RTX 5090 (32 ГБ)',
      shortName: 'RTX 5090',
      durationSec: 28,
      costUsd: 0.005,
      precisionMode: 'fp16_full',
    })).toBe('RTX 5090 • 28 сек • $0.005');
  });
});

describe('VRAM adaptation', () => {
  const card16 = mergeProfile(profileById('cloud_rtx_5060ti_16gb'));
  const card32 = mergeProfile(profileById('cloud_rtx_5090_32gb'));

  it('keeps full FLUX Dev and Wan 14B on the 32 GB card', () => {
    expect(adaptModelForProfile('black-forest-labs/FLUX.1-dev', 'image', card32).changed).toBe(false);
    expect(adaptModelForProfile('Wan-AI/Wan2.2-T2V-14B', 'video', card32).modelId)
      .toBe('Wan-AI/Wan2.2-T2V-14B');
  });

  it('swaps models that cannot fit in 16 GB', () => {
    const flux = adaptModelForProfile('black-forest-labs/FLUX.1-dev', 'image', card16);
    expect(flux.changed).toBe(true);
    expect(flux.modelId).toBe('black-forest-labs/FLUX.1-schnell');

    const wan = adaptModelForProfile('tencent/HunyuanVideo', 'video', card16);
    expect(wan.changed).toBe(true);
    expect(wan.modelId).toBe('THUDM/CogVideoX-5B');

    const mlx = adaptModelForProfile('Anes1032/Wan2.2-TI2V-5B-mlx-q8', 'video', card16);
    expect(mlx.changed).toBe(true);
    expect(mlx.modelId).toBe('THUDM/CogVideoX-5B');
  });

  it('keeps FLUX Schnell on 16 GB and only asks for quant/offload', () => {
    const schnell = adaptModelForProfile('black-forest-labs/FLUX.1-schnell', 'image', card16);
    expect(schnell.changed).toBe(false);
    expect(schnell.modelId).toBe('black-forest-labs/FLUX.1-schnell');
  });
});

describe('GPU comparison', () => {
  it('estimates faster and cheaper cloud cards from a local baseline', () => {
    const rows = compareGpus({
      kind: 'video',
      modelId: 'Anes1032/Wan2.2-TI2V-5B-mlx-q8',
      baselineSec: 900,
    });
    const local = rows.find((row) => row.profileId === 'local');
    const ti = rows.find((row) => row.profileId === 'cloud_rtx_5060ti_16gb');
    const rtx5090 = rows.find((row) => row.profileId === 'cloud_rtx_5090_32gb');
    expect(local?.estimatedCostUsd).toBe(0);
    expect(ti?.fits).toBe(true);
    expect(rtx5090?.estimatedSec).toBeLessThan(ti?.estimatedSec ?? 0);
    expect(rtx5090?.estimatedCostUsd).toBeGreaterThan(0);
  });
});
