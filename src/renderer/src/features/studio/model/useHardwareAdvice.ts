import { useEffect, useState } from 'react';

import { AUTO_MODEL_ID } from '@shared/model-auto-select';
import { isModelCompatible, type HardwarePassport } from '@shared/hardware-detect';

type ComputeState = Awaited<ReturnType<NonNullable<Window['api']>['getComputeState']>>;

export function useHardwareAdvice(): {
  state: ComputeState | null;
  hardware: ComputeState['hardware'] | null;
  autoHint: (kind: 'image' | 'video' | '3d' | 'llm' | 'voice') => string;
  compatible: (modelId: string, kind?: 'image' | 'video' | '3d' | 'llm' | 'voice') => boolean;
} {
  const [state, setState] = useState<ComputeState | null>(null);

  useEffect(() => {
    let cancelled = false;
    const pull = async () => {
      if (!window.api?.getComputeState) return;
      try {
        const next = await window.api.getComputeState();
        if (!cancelled) setState(next);
      } catch {
        /* header stays on the last snapshot */
      }
    };
    void pull();
    const timer = window.setInterval(() => { void pull(); }, 8000);
    const unsub = window.api?.onModelsUpdated?.(() => { void pull(); }) ?? (() => {});
    return () => {
      cancelled = true;
      window.clearInterval(timer);
      unsub();
    };
  }, []);

  const hardware = state?.hardware ?? null;

  return {
    state,
    hardware,
    autoHint: (kind) => state?.advice?.[kind]?.hint || '',
    compatible: (modelId, kind) => {
      if (!hardware || modelId === AUTO_MODEL_ID) return true;
      return isModelCompatible(modelId, hardware as HardwarePassport, kind);
    },
  };
}
