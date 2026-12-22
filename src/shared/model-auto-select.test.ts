import { describe, expect, it } from 'vitest';

import { passportFromProfile, isModelCompatible } from './hardware-detect';
import { pickAutoModel, resolveModelForHardware, AUTO_MODEL_ID } from './model-auto-select';
import {
  accountStatusFrom,
  estimatedVideos,
  remainingMinutes,
} from './cloud-billing';

const mac = passportFromProfile({
  profileId: 'local',
  local: true,
  shortName: 'M4 Max',
  vramLimitGb: 48,
  detected: {
    platform: 'apple_silicon',
    gpuName: 'M4 Max',
    vramGb: 48,
    ramGb: 64,
  },
});

const cuda16 = passportFromProfile({
  profileId: 'cloud_rtx_5070ti_16gb',
  local: false,
  shortName: 'RTX 5070 Ti',
  vramLimitGb: 16,
  detected: {
    platform: 'nvidia_cuda',
    gpuName: 'RTX 5070 Ti',
    vramGb: 16,
    cudaVersion: '12.8',
  },
});

const cuda32 = passportFromProfile({
  profileId: 'cloud_rtx_5090_32gb',
  local: false,
  shortName: 'RTX 5090',
  vramLimitGb: 32,
});

describe('hardware auto-select', () => {
  it('picks MLX video on Apple Silicon and CUDA video on NVIDIA', () => {
    expect(pickAutoModel('video', mac).modelId).toMatch(/TI2V-5B/);
    expect(pickAutoModel('video', cuda16).modelId).toBe('THUDM/CogVideoX-5B');
    expect(pickAutoModel('video', cuda32).modelId).toBe('tencent/HunyuanVideo');
    expect(pickAutoModel('llm', cuda16).modelId).toBe('qwen2.5:14b');
    expect(pickAutoModel('image', cuda16).format).toMatch(/FP4/);
  });

  it('resolves Auto and incompatible MLX weights to the CUDA pick', () => {
    expect(resolveModelForHardware('video', AUTO_MODEL_ID, cuda16).modelId).toBe('THUDM/CogVideoX-5B');
    expect(resolveModelForHardware('video', 'Anes1032/Wan2.2-TI2V-5B-mlx-q8', cuda16).auto).toBe(true);
    expect(isModelCompatible('Anes1032/Wan2.2-TI2V-5B-mlx-q8', cuda16)).toBe(false);
    expect(isModelCompatible('tencent/HunyuanVideo', mac)).toBe(false);
    expect(isModelCompatible('alibaba/wan3.0-video', mac)).toBe(true);
  });

  it('labels detected hardware for the header', () => {
    expect(mac.label).toContain('M4 Max');
    expect(mac.label).toContain('48');
    expect(cuda16.label).toContain('RTX 5070 Ti');
    expect(cuda16.label).toContain('16');
  });
});

describe('cloud billing math', () => {
  it('marks low balance and estimates remaining videos', () => {
    expect(accountStatusFrom({ hasKey: false, authorized: false, found: false, balanceUsd: 0 })).toBe('unregistered');
    expect(accountStatusFrom({ hasKey: true, authorized: false, found: false, balanceUsd: 0 })).toBe('invalid_key');
    expect(accountStatusFrom({ hasKey: true, authorized: true, found: true, balanceUsd: 0.18 })).toBe('low_balance');
    expect(accountStatusFrom({ hasKey: true, authorized: true, found: true, balanceUsd: 14.2 })).toBe('active');
    expect(remainingMinutes(14.2, 0.65)).toBeCloseTo((14.2 / 0.65) * 60);
    expect(estimatedVideos(14.2, 0.16)).toBe(88);
  });
});
