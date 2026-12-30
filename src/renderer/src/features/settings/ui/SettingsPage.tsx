import { tr } from '../../../../../shared/ui-language';
import type { ReactNode } from 'react';
import { useState, useEffect } from 'react';
import { useTranslation } from 'react-i18next';
import styles from '../../projects/ui/ProjectsPage.module.css';

const CLOUD_KEYS = [
  { id: 'fal', setting: 'FAL_KEY', extra: 'SEEDANCE_API_KEY', titleKey: 'settings.fal_title', leadKey: 'settings.fal_lead', href: 'https://fal.ai/dashboard/keys', placeholder: 'fal-xxxxxxxx' },
  { id: 'kling', setting: 'KLING_API_KEY', titleKey: 'settings.kling_title', leadKey: 'settings.kling_lead', href: 'https://app.klingai.com/global/dev', placeholder: 'kling-xxxxxxxx' },
  { id: 'wan3', setting: 'DASHSCOPE_API_KEY', titleKey: 'settings.wan3_title', leadKey: 'settings.wan3_lead', href: 'https://www.alibabacloud.com/help/en/model-studio/', placeholder: 'sk-xxxxxxxx' },
  { id: 'luma', setting: 'LUMA_API_KEY', titleKey: 'settings.luma_title', leadKey: 'settings.luma_lead', href: 'https://platform.lumalabs.ai/', placeholder: 'luma-api-xxxxxxxx' },
] as const;

export function SettingsPage(): ReactNode {
  const { t, i18n } = useTranslation();
  const [hfToken, setHfToken] = useState('');
  const [runwayKey, setRunwayKey] = useState('');
  const [h3Endpoint, setH3Endpoint] = useState('');
  const [cloudKeys, setCloudKeys] = useState<Record<string, string>>({});
  const [saved, setSaved] = useState(false);
  const [runwaySaved, setRunwaySaved] = useState(false);
  const [h3Saved, setH3Saved] = useState(false);
  const [cloudSaved, setCloudSaved] = useState<string | null>(null);

  useEffect(() => {
    window.api?.getSetting('HF_TOKEN').then(val => {
      if (val) setHfToken(val);
    });
    window.api?.getSetting('RUNWAY_API_SECRET').then(val => {
      if (val) setRunwayKey(val);
    });
    window.api?.getSetting('H3_ENDPOINT').then(val => {
      if (val) setH3Endpoint(val);
    });
    void Promise.all(CLOUD_KEYS.map(async (item) => {
      const primary = await window.api?.getSetting(item.setting);
      const extra = 'extra' in item ? await window.api?.getSetting(item.extra) : '';
      return [item.id, primary || extra || ''] as const;
    })).then((rows) => {
      setCloudKeys(Object.fromEntries(rows));
    });
  }, []);

  const changeLanguage = (lng: string) => {
    i18n.changeLanguage(lng);
  };

  const handleSaveToken = async () => {
    await window.api?.setSetting('HF_TOKEN', hfToken.trim());
    setSaved(true);
    setTimeout(() => setSaved(false), 2000);
  };

  const handleSaveH3 = async () => {
    await window.api?.setSetting('H3_ENDPOINT', h3Endpoint.trim());
    setH3Saved(true);
    setTimeout(() => setH3Saved(false), 2000);
  };

  const handleSaveRunway = async () => {
    await window.api?.setSetting('RUNWAY_API_SECRET', runwayKey.trim());
    setRunwaySaved(true);
    setTimeout(() => setRunwaySaved(false), 2000);
  };

  const handleSaveCloud = async (item: (typeof CLOUD_KEYS)[number]) => {
    const value = (cloudKeys[item.id] || '').trim();
    await window.api?.setSetting(item.setting, value);
    if ('extra' in item) await window.api?.setSetting(item.extra, value);
    setCloudSaved(item.id);
    setTimeout(() => setCloudSaved((current) => (current === item.id ? null : current)), 2000);
  };

  return (
    <div className={styles.container}>
      <header className={styles.header}>
        <h1 className={styles.title}>{t('settings.title')}</h1>
      </header>

      {/* Language */}
      <section style={{ marginBottom: '2.5rem' }}>
        <h2 style={{ fontSize: '14px', fontWeight: 600, color: 'var(--color-text-secondary)', textTransform: 'uppercase', letterSpacing: '0.05em', marginBottom: '0.75rem' }}>
          {t('settings.language')}
        </h2>
        <div style={{ display: 'flex', gap: '0.75rem' }}>
          <button
            onClick={() => changeLanguage('en')}
            style={{ padding: '0.5rem 1.25rem', cursor: 'pointer', borderRadius: '8px', border: '1px solid var(--color-border-subtle)', background: i18n.language === 'en' ? 'var(--color-accent)' : 'var(--color-bg-card)', color: i18n.language === 'en' ? '#000' : 'var(--color-text-primary)', fontWeight: 500 }}
          >
            {t('settings.en')}
          </button>
          <button
            onClick={() => changeLanguage('ru')}
            style={{ padding: '0.5rem 1.25rem', cursor: 'pointer', borderRadius: '8px', border: '1px solid var(--color-border-subtle)', background: i18n.language === 'ru' ? 'var(--color-accent)' : 'var(--color-bg-card)', color: i18n.language === 'ru' ? '#000' : 'var(--color-text-primary)', fontWeight: 500 }}
          >
            {t('settings.ru')}
          </button>
        </div>
      </section>

      {/* HF Token */}
      <section style={{ marginBottom: '2.5rem' }}>
        <h2 style={{ fontSize: '14px', fontWeight: 600, color: 'var(--color-text-secondary)', textTransform: 'uppercase', letterSpacing: '0.05em', marginBottom: '0.5rem' }}>
          Hugging Face Token
        </h2>
        <p style={{ fontSize: '13px', color: 'var(--color-text-secondary)', marginBottom: '0.75rem', lineHeight: 1.5 }}>
          {tr('Нужен для скачивания закрытых моделей (FLUX.1 Schnell, FLUX.1 Dev).', 'Required to download gated models (FLUX.1 Schnell, FLUX.1 Dev).')}
          {tr('Получи на', 'Get one at')} <a href="https://huggingface.co/settings/tokens" target="_blank" rel="noreferrer" style={{ color: 'var(--color-accent)' }}>huggingface.co/settings/tokens</a> {tr('(тип: Read).', '(type: Read).')}
          {tr('Перед скачиванием FLUX — прими лицензию на странице модели на сайте HF.', 'Before downloading FLUX, accept the license on the model page on Hugging Face.')}
        </p>
        <div style={{ display: 'flex', gap: '0.75rem', alignItems: 'center' }}>
          <input
            type="password"
            value={hfToken}
            onChange={e => { setHfToken(e.target.value); setSaved(false); }}
            placeholder="hf_xxxxxxxxxxxxxxxxxxxx"
            style={{
              flex: 1,
              padding: '0.6rem 0.875rem',
              borderRadius: '8px',
              border: '1px solid var(--color-border-subtle)',
              background: 'var(--color-bg-card)',
              color: 'var(--color-text-primary)',
              fontFamily: 'monospace',
              fontSize: '13px',
              outline: 'none',
            }}
          />
          <button
            type="button"
            onClick={handleSaveToken}
            style={{
              padding: '0.6rem 1.25rem',
              borderRadius: '8px',
              border: 'none',
              background: saved ? '#48bb78' : 'var(--color-accent)',
              color: '#000',
              fontWeight: 600,
              cursor: 'pointer',
              transition: 'background 0.2s',
              whiteSpace: 'nowrap',
            }}
          >
            {saved ? tr('✓ Сохранено', '✓ Saved') : tr('Сохранить', 'Save')}
          </button>
        </div>
      </section>

      <section style={{ marginBottom: '2.5rem' }}>
        <h2 style={{ fontSize: '14px', fontWeight: 600, color: 'var(--color-text-secondary)', textTransform: 'uppercase', letterSpacing: '0.05em', marginBottom: '0.5rem' }}>
          {t('settings.h3_title')}
        </h2>
        <p style={{ fontSize: '13px', color: 'var(--color-text-secondary)', marginBottom: '0.75rem', lineHeight: 1.5 }}>
          {t('settings.h3_lead')}
        </p>
        <div style={{ display: 'flex', gap: '0.75rem', alignItems: 'center' }}>
          <input
            type="url"
            value={h3Endpoint}
            onChange={(e) => { setH3Endpoint(e.target.value); setH3Saved(false); }}
            placeholder="http://127.0.0.1:30010"
            style={{
              flex: 1,
              padding: '0.6rem 0.875rem',
              borderRadius: '8px',
              border: '1px solid var(--color-border-subtle)',
              background: 'var(--color-bg-card)',
              color: 'var(--color-text-primary)',
              fontFamily: 'monospace',
              fontSize: '13px',
              outline: 'none',
            }}
          />
          <button
            type="button"
            onClick={() => { void handleSaveH3(); }}
            style={{
              padding: '0.6rem 1.25rem',
              borderRadius: '8px',
              border: 'none',
              background: h3Saved ? '#48bb78' : 'var(--color-accent)',
              color: '#000',
              fontWeight: 600,
              cursor: 'pointer',
              transition: 'background 0.2s',
              whiteSpace: 'nowrap',
            }}
          >
            {h3Saved ? t('settings.saved') : t('settings.save')}
          </button>
        </div>
      </section>

      <section style={{ marginBottom: '2.5rem' }}>
        <h2 style={{ fontSize: '14px', fontWeight: 600, color: 'var(--color-text-secondary)', textTransform: 'uppercase', letterSpacing: '0.05em', marginBottom: '0.5rem' }}>
          {t('settings.runway_title')}
        </h2>
        <p style={{ fontSize: '13px', color: 'var(--color-text-secondary)', marginBottom: '0.75rem', lineHeight: 1.5 }}>
          {t('settings.runway_lead')}{' '}
          <a href="https://dev.runwayml.com/" target="_blank" rel="noreferrer" style={{ color: 'var(--color-accent)' }}>
            dev.runwayml.com
          </a>
        </p>
        <div style={{ display: 'flex', gap: '0.75rem', alignItems: 'center' }}>
          <input
            type="password"
            value={runwayKey}
            onChange={(e) => { setRunwayKey(e.target.value); setRunwaySaved(false); }}
            placeholder="key_xxxxxxxx"
            style={{
              flex: 1,
              padding: '0.6rem 0.875rem',
              borderRadius: '8px',
              border: '1px solid var(--color-border-subtle)',
              background: 'var(--color-bg-card)',
              color: 'var(--color-text-primary)',
              fontFamily: 'monospace',
              fontSize: '13px',
              outline: 'none',
            }}
          />
          <button
            type="button"
            onClick={() => { void handleSaveRunway(); }}
            style={{
              padding: '0.6rem 1.25rem',
              borderRadius: '8px',
              border: 'none',
              background: runwaySaved ? '#48bb78' : 'var(--color-accent)',
              color: '#000',
              fontWeight: 600,
              cursor: 'pointer',
              transition: 'background 0.2s',
              whiteSpace: 'nowrap',
            }}
          >
            {runwaySaved ? t('settings.saved') : t('settings.save')}
          </button>
        </div>
      </section>

      {CLOUD_KEYS.map((item) => (
        <section key={item.id} style={{ marginBottom: '2.5rem' }}>
          <h2 style={{ fontSize: '14px', fontWeight: 600, color: 'var(--color-text-secondary)', textTransform: 'uppercase', letterSpacing: '0.05em', marginBottom: '0.5rem' }}>
            {t(item.titleKey)}
          </h2>
          <p style={{ fontSize: '13px', color: 'var(--color-text-secondary)', marginBottom: '0.75rem', lineHeight: 1.5 }}>
            {t(item.leadKey)}{' '}
            <a href={item.href} target="_blank" rel="noreferrer" style={{ color: 'var(--color-accent)' }}>
              {item.href.replace(/^https:\/\//, '')}
            </a>
          </p>
          <div style={{ display: 'flex', gap: '0.75rem', alignItems: 'center' }}>
            <input
              type="password"
              value={cloudKeys[item.id] || ''}
              onChange={(e) => {
                setCloudKeys((prev) => ({ ...prev, [item.id]: e.target.value }));
                setCloudSaved(null);
              }}
              placeholder={item.placeholder}
              style={{
                flex: 1,
                padding: '0.6rem 0.875rem',
                borderRadius: '8px',
                border: '1px solid var(--color-border-subtle)',
                background: 'var(--color-bg-card)',
                color: 'var(--color-text-primary)',
                fontFamily: 'monospace',
                fontSize: '13px',
                outline: 'none',
              }}
            />
            <button
              type="button"
              onClick={() => { void handleSaveCloud(item); }}
              style={{
                padding: '0.6rem 1.25rem',
                borderRadius: '8px',
                border: 'none',
                background: cloudSaved === item.id ? '#48bb78' : 'var(--color-accent)',
                color: '#000',
                fontWeight: 600,
                cursor: 'pointer',
                transition: 'background 0.2s',
                whiteSpace: 'nowrap',
              }}
            >
              {cloudSaved === item.id ? t('settings.saved') : t('settings.save')}
            </button>
          </div>
        </section>
      ))}
    </div>
  );
}
