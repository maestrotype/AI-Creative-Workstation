import { tr } from './ui-language';
/**
 * Picks the default model for each task from the active hardware class.
 * Names map onto weights this app can actually run.
 */

import type { PipelineKind } from './compute-providers.config';
import type { HardwareClass, HardwarePassport } from './hardware-detect';
import { isModelCompatible } from './hardware-detect';

export const AUTO_MODEL_ID = 'auto';

export interface AutoModelPick {
  kind: PipelineKind;
  modelId: string;
  displayName: string;
  format: string;
  hint: string;
  cloudRecommended?: boolean;
}

const PICKS: Record<HardwareClass, Record<PipelineKind, Omit<AutoModelPick, 'kind' | 'hint'>>> = {
  apple: {
    llm: { modelId: 'qwen2.5:32b', displayName: 'Qwen 2.5 32B', format: 'MLX / Ollama' },
    image: { modelId: 'black-forest-labs/FLUX.1-dev', displayName: 'FLUX.1 Dev', format: 'MPS / Metal' },
    video: { modelId: 'Anes1032/Wan2.2-TI2V-5B-mlx-q8', displayName: 'Wan 2.2 TI2V-5B', format: 'MLX' },
    '3d': {
      modelId: 'tencent/Hunyuan3D-2mini',
      displayName: 'Hunyuan3D-2mini',
      format: 'Metal',
      cloudRecommended: true,
    },
    voice: { modelId: 'xtts_v2', displayName: 'Coqui XTTS v2', format: 'локально' },
  },
  cuda_16: {
    llm: { modelId: 'qwen2.5:14b', displayName: 'Qwen 2.5 14B', format: 'GGUF Q4 / FP4' },
    image: { modelId: 'black-forest-labs/FLUX.1-dev', displayName: 'FLUX.1 Dev', format: 'FP4 CUDA' },
    video: { modelId: 'THUDM/CogVideoX-5B', displayName: 'CogVideoX-5B', format: 'CUDA + lowvram' },
    '3d': { modelId: 'tencent/Hunyuan3D-2mini', displayName: 'Hunyuan3D-2mini', format: 'CUDA 16GB' },
    voice: { modelId: 'xtts_v2', displayName: 'Coqui XTTS v2', format: 'CUDA' },
  },
  cuda_24plus: {
    llm: { modelId: 'qwen2.5:32b', displayName: 'Qwen 2.5 32B', format: 'FP8 / Q6' },
    image: { modelId: 'black-forest-labs/FLUX.1-dev', displayName: 'FLUX.1 Dev', format: 'FP16 / FP8 Full' },
    video: { modelId: 'tencent/HunyuanVideo', displayName: 'HunyuanVideo 13B', format: 'Full CUDA' },
    '3d': { modelId: 'tencent/Hunyuan3D-2mini', displayName: 'Hunyuan3D-2mini', format: 'Full CUDA' },
    voice: { modelId: 'xtts_v2', displayName: 'Coqui XTTS v2', format: 'CUDA' },
  },
  cpu: {
    llm: { modelId: 'qwen2.5:7b', displayName: 'Qwen 2.5 7B', format: 'CPU' },
    image: { modelId: 'stabilityai/sdxl-turbo', displayName: 'SDXL Turbo', format: 'CPU' },
    video: { modelId: 'Lightricks/LTX-Video', displayName: 'LTX-Video', format: 'CPU preview' },
    '3d': { modelId: 'stabilityai/TripoSR', displayName: 'TripoSR', format: 'CPU' },
    voice: { modelId: 'xtts_v2', displayName: 'Coqui XTTS v2', format: 'CPU' },
  },
};

export function isAutoModelId(modelId: string | null | undefined): boolean {
  return !modelId || modelId === AUTO_MODEL_ID;
}

export function pickAutoModel(kind: PipelineKind, passport: HardwarePassport): AutoModelPick {
  const row = PICKS[passport.hardwareClass][kind];
  const gpu = passport.gpuName;
  const cloudNote = row.cloudRecommended
    ? tr(' Для тяжёлого 3D лучше облачный CUDA-узел.', ' A cloud CUDA node is better for heavy 3D.')
    : '';
  return {
    kind,
    ...row,
    format: row.format === 'локально' ? tr('локально', 'local') : row.format,
    hint: tr(`Выбрано автоматически: ${row.displayName} [${row.format}] под ${gpu}.${cloudNote}`, `Auto-selected: ${row.displayName} [${row.format === 'локально' ? 'local' : row.format}] for ${gpu}.${cloudNote}`),
  };
}

export function pickAllAutoModels(passport: HardwarePassport): Record<PipelineKind, AutoModelPick> {
  return {
    llm: pickAutoModel('llm', passport),
    image: pickAutoModel('image', passport),
    video: pickAutoModel('video', passport),
    '3d': pickAutoModel('3d', passport),
    voice: pickAutoModel('voice', passport),
  };
}

export function resolveModelForHardware(
  kind: PipelineKind,
  modelId: string | null | undefined,
  passport: HardwarePassport,
): { modelId: string; auto: boolean; pick: AutoModelPick } {
  const pick = pickAutoModel(kind, passport);
  if (isAutoModelId(modelId) || !isModelCompatible(modelId ?? undefined, passport, kind)) {
    return { modelId: pick.modelId, auto: true, pick };
  }
  return { modelId: modelId as string, auto: false, pick };
}

export function recommendedPack(passport: HardwarePassport): Array<{
  id: string;
  name: string;
  type: 'image' | 'video' | '3d' | 'llm' | 'voice';
}> {
  const picks = pickAllAutoModels(passport);
  return [
    { id: picks.image.modelId, name: picks.image.displayName, type: 'image' },
    { id: picks.video.modelId, name: picks.video.displayName, type: 'video' },
    { id: picks['3d'].modelId, name: picks['3d'].displayName, type: '3d' },
    { id: picks.llm.modelId, name: picks.llm.displayName, type: 'llm' },
    { id: picks.voice.modelId, name: picks.voice.displayName, type: 'voice' },
  ];
}
