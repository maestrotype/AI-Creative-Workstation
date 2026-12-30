import type { TFunction } from 'i18next';

interface AdvicePick {
  displayName?: string;
  format?: string;
  hint?: string;
}

/** User-facing auto-model line — not the internal selection log from the engine. */
export function autoModelSummary(
  pick: AdvicePick | undefined,
  t: TFunction,
): string {
  if (!pick?.displayName) return '';
  const format = pick.format?.trim();
  if (format && format !== 'local' && format !== 'локально') {
    return t('create.auto_pick', { name: pick.displayName, format });
  }
  return t('create.auto_pick_local', { name: pick.displayName });
}