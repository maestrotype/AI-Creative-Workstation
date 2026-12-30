export interface RegistryModel {
  id: string;
  name?: string;
  task?: string;
  backends?: string[];
  quantization?: string | null;
  required_bytes?: number | null;
  resolution?: string | null;
  max_duration_sec?: number | null;
  installed?: boolean;
  compatibility?: string;
  compatibility_reasons?: string[];
  statuses?: string[];
  ready_to_run?: boolean;
}

export type Readiness = 'ready' | 'low_memory' | 'not_installed' | 'unsupported';

export const GIB = 1024 ** 3;

const BACKEND_NAMES: Record<string, string> = {
  mlx: 'MLX',
  metal: 'Metal',
  coreml: 'Core ML',
  cuda: 'CUDA',
  pytorch: 'PyTorch',
};

export function backendName(id: string): string {
  return BACKEND_NAMES[id] ?? id;
}

/** Collapse the engine's compatibility report into one status a person can act on. */
export function modelReadiness(
  model: RegistryModel,
  backends: Record<string, { available?: boolean }> = {},
): Readiness {
  if (model.statuses) {
    if (model.ready_to_run) return 'ready';
    if (model.statuses.includes('unsupported_hardware')) return 'unsupported';
    if (!model.installed) return 'not_installed';
    return model.statuses.includes('insufficient_memory') ? 'low_memory' : 'not_installed';
  }
  if (model.compatibility === 'supported' || model.compatibility === 'limited') return 'ready';
  if ((model.backends ?? []).some((name) => !backends[name]?.available)) return 'unsupported';
  if (!model.installed) return 'not_installed';
  if ((model.compatibility_reasons ?? []).some((reason) => /memory|vram|ram\b/i.test(reason))) return 'low_memory';
  return 'unsupported';
}
