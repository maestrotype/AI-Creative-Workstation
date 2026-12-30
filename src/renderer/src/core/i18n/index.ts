import i18n from 'i18next';
import { initReactI18next } from 'react-i18next';

import { UI_LANGUAGE_KEY, setUiLanguage } from '../../../../shared/ui-language';
import en from './locales/en.json';
import ru from './locales/ru.json';

const resources = {
  en: { translation: en },
  ru: { translation: ru },
};

function storedLanguage(): string {
  try {
    return localStorage.getItem(UI_LANGUAGE_KEY) === 'en' ? 'en' : 'ru';
  } catch {
    return 'ru';
  }
}

function applyLanguage(language: string): void {
  setUiLanguage(language);
  document.documentElement.lang = language;
  try {
    localStorage.setItem(UI_LANGUAGE_KEY, language);
  } catch {
    /* ignore quota */
  }
  // The main process localizes its own messages and dialogs.
  void window.api?.setSetting?.(UI_LANGUAGE_KEY, language)?.catch(() => undefined);
}

const initialLanguage = storedLanguage();
applyLanguage(initialLanguage);
i18n.on('languageChanged', applyLanguage);

// Initialize i18next
i18n
  .use(initReactI18next)
  .init({
    resources,
    lng: initialLanguage,
    fallbackLng: 'en',
    interpolation: {
      escapeValue: false, // React already escapes values
    },
  });

export default i18n;
