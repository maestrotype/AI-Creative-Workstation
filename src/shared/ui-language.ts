/** Language for inline UI strings that live outside the i18n dictionaries. */
export type UiLanguage = 'ru' | 'en';

export const UI_LANGUAGE_KEY = 'UI_LANGUAGE';

let current: UiLanguage = 'ru';

export function setUiLanguage(language: string | null | undefined): void {
  current = language?.toLowerCase().startsWith('en') ? 'en' : 'ru';
}

export function tr(ru: string, en: string): string {
  return current === 'en' ? en : ru;
}

const DEFAULT_PROJECT_NAMES = new Set(['Новый проект', 'Новый фильм', 'New Project']);

/** Default project names follow the UI language; names the user chose stay as written. */
export function projectDisplayName(name: string): string {
  return DEFAULT_PROJECT_NAMES.has(name.trim()) ? tr('Новый проект', 'New Project') : name;
}

export function assemblyDisplayText(text: string): string {
  return text.replace(/^(\d+) (?:глав|chapters) ·/, (_, count: string) => tr(`${count} глав ·`, `${count} chapters ·`));
}

export function computeProfileName(name: string): string {
  if (current === 'ru') return name;
  return name.replace('Локально', 'Local').replace('Облако:', 'Cloud:').replace(' ГБ', ' GB');
}
