import { useEffect, useState } from 'react';
import type { ReactNode } from 'react';
import { useSearchParams } from 'react-router-dom';
import { useTranslation } from 'react-i18next';

import { toAssetUrl } from '../../video/model/directorMedia';
import styles from './AssetsPage.module.css';

type GrabKind = 'audio' | 'video';

function ipcMessage(err: unknown): string {
  const raw = err instanceof Error ? err.message : String(err);
  return raw.replace(/^Error invoking remote method '[^']+':\s*(?:Error:\s*)?/i, '').trim();
}

async function resolveDownloadDir(): Promise<string> {
  if (window.api?.youtubeDownloadDir) {
    const result = await window.api.youtubeDownloadDir();
    if (result.dir) return result.dir;
  }
  // Preload may still be old after a hot reload — show the same default the main process uses.
  const status = await window.api?.getCanvasRootStatus?.();
  if (status?.documents) return `${status.documents.replace(/\/$/, '')}/YouTube`;
  throw new Error('YOUTUBE_API_MISSING');
}

function initialKind(search: URLSearchParams): GrabKind {
  return search.get('kind') === 'audio' ? 'audio' : 'video';
}

export function YoutubeGrab({
  onSaved,
}: {
  onSaved?: (kind: GrabKind) => void;
}): ReactNode {
  const { t } = useTranslation();
  const [search] = useSearchParams();
  const preset = search.get('youtube') ?? '';
  const [url, setUrl] = useState(preset);
  const [kind, setKind] = useState<GrabKind>(() => initialKind(search));
  const [dir, setDir] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [saved, setSaved] = useState<{ path: string; title: string; kind: GrabKind } | null>(null);

  useEffect(() => {
    if (preset) setUrl(preset);
  }, [preset]);

  useEffect(() => {
    setKind(initialKind(search));
  }, [search]);

  useEffect(() => {
    let cancelled = false;
    void resolveDownloadDir()
      .then((next) => {
        if (!cancelled) setDir(next);
      })
      .catch((err: unknown) => {
        if (cancelled) return;
        const msg = ipcMessage(err);
        setError(/YOUTUBE_API_MISSING/i.test(msg) ? t('assets.youtube_restart') : msg);
      });
    return () => { cancelled = true; };
  }, [t]);

  const fail = (err: unknown) => {
    const msg = ipcMessage(err);
    if (/YT_DLP_MISSING/i.test(msg)) setError(t('assets.youtube_missing'));
    else if (/FFMPEG_MISSING/i.test(msg)) setError(t('assets.youtube_ffmpeg'));
    else if (/No handler registered|YOUTUBE_API_MISSING|download-youtube/i.test(msg)) {
      setError(t('assets.youtube_restart'));
    } else setError(msg);
  };

  const changeDir = async () => {
    if (!window.api?.pickYoutubeDownloadDir) {
      setError(t('assets.youtube_restart'));
      return;
    }
    setError(null);
    try {
      const result = await window.api.pickYoutubeDownloadDir();
      if (result.dir) setDir(result.dir);
    } catch (err) {
      fail(err);
    }
  };

  const openDir = () => {
    if (!dir || !window.api?.openPath) return;
    void window.api.openPath(dir);
  };

  const download = async () => {
    const page = url.trim();
    if (!page) return;
    if (!window.api?.downloadYoutube) {
      setError(t('assets.youtube_restart'));
      return;
    }
    setBusy(true);
    setError(null);
    setSaved(null);
    try {
      const result = await window.api.downloadYoutube({ url: page, kind });
      setDir(result.dir);
      setSaved({ path: result.path, title: result.title, kind: result.kind });
      onSaved?.(result.kind);
    } catch (err) {
      fail(err);
    } finally {
      setBusy(false);
    }
  };

  const fileName = saved ? saved.path.split(/[/\\]/).pop() || saved.title : '';
  const canDownload = Boolean(url.trim()) && !busy;

  return (
    <section className={styles.grab} aria-label={t('assets.youtube_title')}>
      <div>
        <h2 className={styles.mediaTitle}>{t('assets.youtube_title')}</h2>
        <p className={styles.mediaLead}>{t('assets.youtube_lead')}</p>
      </div>

      <form
        className={styles.grabForm}
        onSubmit={(event) => {
          event.preventDefault();
          void download();
        }}
      >
        <input
          className={styles.grabUrl}
          value={url}
          placeholder={t('assets.youtube_url')}
          disabled={busy}
          onChange={(event) => setUrl(event.target.value)}
        />
        <div className={styles.grabModes} role="group" aria-label={t('assets.youtube_title')}>
          {(['video', 'audio'] as const).map((item) => (
            <button
              key={item}
              type="button"
              className={styles.filter}
              data-on={kind === item}
              disabled={busy}
              onClick={() => setKind(item)}
            >
              {t(item === 'audio' ? 'assets.youtube_audio' : 'assets.youtube_video')}
            </button>
          ))}
        </div>
        <button type="submit" className={styles.grabGo} disabled={!canDownload}>
          {busy
            ? t(kind === 'audio' ? 'assets.youtube_busy_audio' : 'assets.youtube_busy_video')
            : t('assets.youtube_go')}
        </button>
      </form>

      <div className={styles.grabDir}>
        <span className={styles.grabDirLabel}>{t('assets.youtube_dir_label')}</span>
        <input
          className={styles.grabPath}
          readOnly
          value={dir}
          aria-label={t('assets.youtube_dir_label')}
          placeholder={t('assets.youtube_dir_wait')}
        />
        <button type="button" className={styles.filter} onClick={() => { void changeDir(); }} disabled={busy}>
          {t('assets.youtube_change')}
        </button>
        <button type="button" className={styles.filter} onClick={openDir} disabled={busy || !dir}>
          {t('assets.youtube_open')}
        </button>
      </div>
      <p className={styles.grabHint}>{t('assets.youtube_dir_hint')}</p>

      {saved ? (
        <div className={styles.grabSaved}>
          {saved.kind === 'video' ? (
            <video
              className={styles.grabPreview}
              src={toAssetUrl(saved.path)}
              controls
              playsInline
              preload="metadata"
            />
          ) : null}
          <p className={styles.mediaNote}>
            {t('assets.youtube_done', { name: fileName })}
            {' '}
            <button
              type="button"
              className={styles.mediaLink}
              onClick={() => { void window.api?.revealPath?.(saved.path); }}
            >
              {t('assets.youtube_show')}
            </button>
          </p>
        </div>
      ) : null}
      {error ? <p className={styles.grabError}>{error}</p> : null}
    </section>
  );
}
