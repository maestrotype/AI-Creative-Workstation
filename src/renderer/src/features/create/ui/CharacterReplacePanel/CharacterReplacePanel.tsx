import { useEffect, useState } from 'react';
import type { ReactNode } from 'react';
import { useTranslation } from 'react-i18next';
import { toAssetUrl } from '../../../video/model/directorMedia';
import styles from './CharacterReplacePanel.module.css';

export interface AnimateStatus {
  ready_to_run?: boolean;
  installed?: boolean;
  statuses?: string[];
  compatibility_reasons?: string[];
  backend?: string | null;
  required_backend?: string;
  resolutions?: string[];
  quality_benchmark?: string;
  disk_bytes?: number;
}

interface CharacterReplacePanelProps {
  prompt: string;
  onPromptChange: (value: string) => void;
  sourceVideoPath: string;
  characterImagePath: string;
  onPickVideo: () => void;
  onYoutubeVideo: (path: string) => void;
  onPickCharacter: () => void;
  resolution: string;
  onResolutionChange: (value: string) => void;
  sampleSteps: number;
  onSampleStepsChange: (value: number) => void;
  seed: string;
  onSeedChange: (value: string) => void;
  sourceDurationSec: number | null;
  onGenerate: () => void;
  canGenerate: boolean;
}

export function CharacterReplacePanel({
  prompt,
  onPromptChange,
  sourceVideoPath,
  characterImagePath,
  onPickVideo,
  onYoutubeVideo,
  onPickCharacter,
  resolution,
  onResolutionChange,
  sampleSteps,
  onSampleStepsChange,
  seed,
  onSeedChange,
  sourceDurationSec,
  onGenerate,
  canGenerate,
}: CharacterReplacePanelProps): ReactNode {
  const { t } = useTranslation();
  const [status, setStatus] = useState<AnimateStatus | null>(null);
  const [youtubeUrl, setYoutubeUrl] = useState('');
  const [youtubeBusy, setYoutubeBusy] = useState(false);
  const [youtubeError, setYoutubeError] = useState<string | null>(null);

  const grabYoutube = async () => {
    const page = youtubeUrl.trim();
    if (!page || !window.api?.downloadYoutube) {
      setYoutubeError(t('create.replace_youtube_restart'));
      return;
    }
    setYoutubeBusy(true);
    setYoutubeError(null);
    try {
      const saved = await window.api.downloadYoutube({ url: page, kind: 'video' });
      onYoutubeVideo(saved.path);
    } catch (err) {
      const raw = err instanceof Error ? err.message : String(err);
      const msg = raw.replace(/^Error invoking remote method '[^']+':\s*(?:Error:\s*)?/i, '').trim();
      if (/YT_DLP_MISSING/i.test(msg)) setYoutubeError(t('create.replace_youtube_missing'));
      else if (/FFMPEG_MISSING/i.test(msg)) setYoutubeError(t('create.replace_youtube_ffmpeg'));
      else setYoutubeError(msg);
    } finally {
      setYoutubeBusy(false);
    }
  };

  useEffect(() => {
    let alive = true;
    void window.api?.getWanAnimateStatus?.().then((next) => {
      if (alive) setStatus(next);
    }).catch(() => {
      if (alive) setStatus(null);
    });
    return () => {
      alive = false;
    };
  }, []);

  const resolutions = status?.resolutions?.length ? status.resolutions : ['832x480', '1280x720'];
  const ready = Boolean(status?.ready_to_run);
  const reasons = status?.compatibility_reasons ?? [];

  return (
    <div className={styles.wrap}>
      <div className={styles.grid}>
        <div className={styles.card}>
          <p className={styles.cardTitle}>{t('create.replace_source_video')}</p>
          <div className={styles.preview}>
            {sourceVideoPath ? (
              <video src={toAssetUrl(sourceVideoPath)} controls playsInline preload="metadata" />
            ) : (
              <span>{t('create.replace_need_video')}</span>
            )}
          </div>
          <button type="button" className={styles.pick} onClick={onPickVideo}>
            {t('create.replace_pick_video')}
          </button>
          <form
            className={styles.youtube}
            onSubmit={(event) => {
              event.preventDefault();
              void grabYoutube();
            }}
          >
            <input
              className={styles.youtubeInput}
              value={youtubeUrl}
              placeholder={t('create.replace_youtube_url')}
              disabled={youtubeBusy}
              onChange={(event) => setYoutubeUrl(event.target.value)}
            />
            <button type="submit" className={styles.pick} disabled={youtubeBusy || !youtubeUrl.trim()}>
              {youtubeBusy ? t('create.replace_youtube_busy') : t('create.replace_youtube_go')}
            </button>
          </form>
          {youtubeError ? <p className={styles.error}>{youtubeError}</p> : null}
        </div>
        <div className={styles.card}>
          <p className={styles.cardTitle}>{t('create.replace_character_image')}</p>
          <div className={styles.preview}>
            {characterImagePath ? (
              <img src={toAssetUrl(characterImagePath)} alt={t('create.replace_character_image')} />
            ) : (
              <span>{t('create.replace_need_character')}</span>
            )}
          </div>
          <button type="button" className={styles.pick} onClick={onPickCharacter}>
            {t('create.replace_pick_character')}
          </button>
        </div>
      </div>

      <label className={styles.field}>
        <span className={styles.label}>{t('create.replace_instruction')}</span>
        <textarea
          className={styles.textarea}
          value={prompt}
          onChange={(event) => onPromptChange(event.target.value)}
          placeholder={t('create.placeholder_replace')}
        />
      </label>

      <div className={styles.meta}>
        <div className={styles.metaItem}>
          <span className={styles.metaLabel}>{t('create.model')}</span>
          <span className={styles.metaValue}>Wan 2.2 Animate 14B</span>
        </div>
        <div className={styles.metaItem}>
          <span className={styles.metaLabel}>{t('create.replace_backend')}</span>
          <span className={styles.metaValue}>
            {status?.backend || status?.required_backend || 'cuda'}
          </span>
        </div>
        <div className={styles.metaItem}>
          <span className={styles.metaLabel}>{t('create.replace_resolution')}</span>
          <select
            className={styles.select}
            value={resolution}
            onChange={(event) => onResolutionChange(event.target.value)}
          >
            {resolutions.map((item) => (
              <option key={item} value={item}>{item}</option>
            ))}
          </select>
        </div>
        <div className={styles.metaItem}>
          <span className={styles.metaLabel}>{t('create.replace_source_duration')}</span>
          <span className={styles.metaValue}>
            {sourceDurationSec != null ? `${sourceDurationSec.toFixed(2)} s` : '—'}
          </span>
        </div>
        <div className={styles.metaItem}>
          <span className={styles.metaLabel}>{t('create.replace_steps')}</span>
          <select
            className={styles.select}
            value={sampleSteps}
            onChange={(event) => onSampleStepsChange(Number(event.target.value))}
          >
            <option value={20}>20</option>
            <option value={12}>12</option>
            <option value={8}>8</option>
          </select>
        </div>
        <div className={styles.metaItem}>
          <span className={styles.metaLabel}>{t('create.replace_seed')}</span>
          <input
            className={styles.select}
            value={seed}
            onChange={(event) => onSeedChange(event.target.value)}
            inputMode="numeric"
          />
        </div>
      </div>

      <p className={styles.warn}>
        {ready ? t('create.replace_ready') : t('create.replace_not_ready')}
        {' · '}
        {t('create.replace_benchmark_unavailable')}
      </p>
      {reasons.map((reason) => (
        <p key={reason} className={styles.error}>{reason}</p>
      ))}

      <div className={styles.actions}>
        <button
          type="button"
          className={styles.createButton}
          onClick={onGenerate}
          disabled={!canGenerate || !ready}
        >
          {t('create.btn_replace')}
        </button>
      </div>
    </div>
  );
}
