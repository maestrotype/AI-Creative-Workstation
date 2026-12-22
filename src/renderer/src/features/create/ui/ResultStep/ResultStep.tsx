import { useEffect, useState } from 'react';
import type { ReactNode } from 'react';
import { Link, useNavigate } from 'react-router-dom';
import { useTranslation } from 'react-i18next';
import { useCreateStore } from '../../store/createStore';
import { useHomeStore } from '../../../home/store/homeStore';
import { filePathFromAssetUrl, useWorkspaceBridgeStore } from '../../../studio/store/workspaceBridgeStore';
import { attachGeneratedToFilm } from '../../../projects/model/attachToFilm';
import { startProjectFromVideo } from '../../../projects/model/startVoiceover';
import { isJobLikeId } from '../../model/resultStill';
import { mediaMime, toAssetUrl } from '../../../video/model/directorMedia';
import { formatComputeBadge } from '@shared/compute-providers.config';
import { DownloadIcon, ImageIcon, RefreshIcon, TrashIcon } from '../../../../shared/ui/icons';
import styles from './ResultStep.module.css';
import { cx } from '../../../../shared/lib/cx';

function ResultVideo({ src, label }: { src: string; label: string }): ReactNode {
  const diskPath = filePathFromAssetUrl(src);
  const [playUrl, setPlayUrl] = useState(() => (diskPath ? toAssetUrl(diskPath) : src));
  const [loadError, setLoadError] = useState<string | null>(null);

  useEffect(() => {
    setLoadError(null);
    const next = diskPath ? toAssetUrl(diskPath) : src;
    setPlayUrl((prev) => {
      if (prev.startsWith('blob:')) URL.revokeObjectURL(prev);
      return next;
    });
    return () => {
      /* blob revoked on next src change / unmount via setPlayUrl path above */
    };
  }, [src, diskPath]);

  useEffect(() => () => {
    if (playUrl.startsWith('blob:')) URL.revokeObjectURL(playUrl);
  }, [playUrl]);

  const fallbackToBlob = async () => {
    if (!diskPath || !window.api?.readMediaFile) {
      setLoadError('Не удалось открыть клип');
      return;
    }
    try {
      await window.api.rememberDroppedMedia?.(diskPath);
      const buf = await window.api.readMediaFile(diskPath);
      const next = URL.createObjectURL(new Blob([buf], { type: mediaMime(diskPath) }));
      setPlayUrl((prev) => {
        if (prev.startsWith('blob:')) URL.revokeObjectURL(prev);
        return next;
      });
      setLoadError(null);
    } catch (err) {
      setLoadError(err instanceof Error ? err.message : String(err));
    }
  };

  return (
    <div className={styles.videoContainer}>
      <video
        key={playUrl}
        src={playUrl}
        className={styles.generatedImage}
        preload="auto"
        playsInline
        controls
        aria-label={label}
        onLoadedMetadata={(event) => {
          const video = event.currentTarget;
          video.muted = false;
          video.volume = 1;
          if (video.duration > 0) setLoadError(null);
        }}
        onPlay={(event) => {
          const video = event.currentTarget;
          video.muted = false;
          video.volume = 1;
        }}
        onError={() => {
          if (playUrl.startsWith('blob:')) {
            setLoadError('Клип есть на диске, но плеер его не декодирует');
            return;
          }
          void fallbackToBlob();
        }}
      />
      {loadError ? <p className={styles.error}>{loadError}</p> : null}
    </div>
  );
}

export function ResultStep(): ReactNode {
  const { t } = useTranslation();
  const result = useCreateStore((s) => s.result);
  const job = useCreateStore((s) => s.job);
  const prompt = useCreateStore((s) => s.prompt);
  const spokenLine = useCreateStore((s) => s.spokenLine);
  const referenceImages = useCreateStore((s) => s.referenceImages);
  const sourceVideoPath = useCreateStore((s) => s.sourceVideoPath);
  const characterImagePath = useCreateStore((s) => s.characterImagePath);
  const tryVariation = useCreateStore((s) => s.tryVariation);
  const startOver = useCreateStore((s) => s.startOver);
  const makeClipFromResult = useCreateStore((s) => s.makeClipFromResult);
  const animateFromResult = useCreateStore((s) => s.animateFromResult);
  const removeAssetByUrl = useHomeStore((s) => s.removeAssetByUrl);
  const setLastImagePath = useWorkspaceBridgeStore((s) => s.setLastImagePath);
  const setPendingTitleCard = useWorkspaceBridgeStore((s) => s.setPendingTitleCard);
  const navigate = useNavigate();
  const [downloadError, setDownloadError] = useState<string | null>(null);
  const [gradeBusy, setGradeBusy] = useState(false);
  const [deleteBusy, setDeleteBusy] = useState(false);
  const [filmBusy, setFilmBusy] = useState(false);
  const [filmStatus, setFilmStatus] = useState<string | null>(null);
  const [filmId, setFilmId] = useState<string | null>(null);

  const videoRef = referenceImages.find((ref) => ref.kind === 'video' && ref.sourcePath);

  useEffect(() => {
    const path = filePathFromAssetUrl(result?.thumbnailUrl);
    if (path) setLastImagePath(path);
  }, [result, setLastImagePath]);

  if (!result) return null;
  const resultPath = filePathFromAssetUrl(result.thumbnailUrl);
  const isVideoResult = result.kind === 'video' || Boolean(resultPath && /\.(mp4|mov|m4v|webm|mkv)$/i.test(resultPath));
  // Never treat job id (vid_…) as a missing prompt — that hid real prompts on every AI clip.
  const displayPrompt = (result.prompt || prompt || '').trim();
  const promptMissing = !displayPrompt || isJobLikeId(displayPrompt);
  const isReplace = result.capability === 'CHARACTER_REPLACEMENT';
  const isSvd = result.capability === 'IMAGE_ANIMATION' || result.promptConsumed === false;
  const isAiVideo = !isReplace && (result.capability === 'IMAGE_TO_VIDEO' || result.promptConsumed === true);

  const sendToVideo = async () => {
    const path = filePathFromAssetUrl(result.thumbnailUrl);
    if (!path) {
      setDownloadError(t('create.error.need_still'));
      return;
    }
    setFilmBusy(true);
    setDownloadError(null);
    try {
      const film = await attachGeneratedToFilm({
        path,
        kind: isVideoResult ? 'video' : 'image',
        prompt: result.prompt,
        quality: result.quality,
        status: result.videoStatus,
      });
      setFilmId(film.projectId);
      if (!isVideoResult) {
        setLastImagePath(path);
        setPendingTitleCard(path);
      }
      navigate(`/video?project=${encodeURIComponent(film.projectId)}&voice=1`);
    } catch (err) {
      setDownloadError(err instanceof Error ? err.message : String(err));
    } finally {
      setFilmBusy(false);
    }
  };

  const addToFilm = async () => {
    const path = filePathFromAssetUrl(result.thumbnailUrl);
    if (!path) {
      setDownloadError(t('create.error.need_still'));
      return;
    }
    setFilmBusy(true);
    setFilmStatus(null);
    setDownloadError(null);
    try {
      const film = await attachGeneratedToFilm({
        path,
        kind: isVideoResult ? 'video' : 'image',
        prompt: result.prompt,
        quality: result.quality,
        status: result.videoStatus,
      });
      setFilmId(film.projectId);
      setFilmStatus(t('create.added_to_film', { name: film.name }));
    } catch (err) {
      setDownloadError(err instanceof Error ? err.message : String(err));
    } finally {
      setFilmBusy(false);
    }
  };

  const downloadStill = async () => {
    const path = filePathFromAssetUrl(result.thumbnailUrl);
    if (!path) {
      setDownloadError(t('create.error.need_still'));
      return;
    }
    if (!window.api?.saveMediaAs) {
      setDownloadError(t('create.error.generation_failed'));
      return;
    }
    setDownloadError(null);
    try {
      await window.api.saveMediaAs(path);
    } catch (err) {
      setDownloadError(err instanceof Error ? err.message : String(err));
    }
  };

  const downloadGradedVideo = async () => {
    const videoPath = videoRef?.sourcePath;
    if (!videoPath || !window.api?.gradeVideo) return;
    setGradeBusy(true);
    setDownloadError(null);
    try {
      await window.api.rememberDroppedMedia?.(videoPath);
      const still = filePathFromAssetUrl(result.thumbnailUrl);
      const out = await window.api.gradeVideo({
        video_path: videoPath,
        prompt,
        overlay_path: still,
      });
      if (out.file_path) await window.api.saveMediaAs(out.file_path);
    } catch (err) {
      setDownloadError(err instanceof Error ? err.message : String(err));
    } finally {
      setGradeBusy(false);
    }
  };

  const discardResult = async () => {
    const path = filePathFromAssetUrl(result.thumbnailUrl);
    setDeleteBusy(true);
    setDownloadError(null);
    try {
      if (path && window.api?.deleteGeneratedStill) {
        await window.api.deleteGeneratedStill(path);
      }
    } catch (err) {
      setDownloadError(err instanceof Error ? err.message : String(err));
    } finally {
      removeAssetByUrl(result.thumbnailUrl);
      if (path) setLastImagePath(null);
      setDeleteBusy(false);
      startOver();
    }
  };

  return (
    <div className={styles.container}>
      <p className={styles.jobTag}>
        {t(
          isVideoResult
            ? (result.capability === 'IMAGE_ANIMATION'
              ? 'create.medium_animate'
              : result.capability === 'CHARACTER_REPLACEMENT'
                ? 'create.medium_replace'
                : 'create.medium_video')
            : `create.job_${job}`,
        )}
      </p>
      <div className={styles.imageArea}>
        {result.thumbnailUrl ? (
          isVideoResult ? (
            <ResultVideo
              key={result.id}
              src={result.thumbnailUrl}
              label={t('create.preview_toggle')}
            />
          ) : (
            <img
              key={result.id}
              src={result.thumbnailUrl}
              alt={result.prompt}
              className={styles.generatedImage}
            />
          )
        ) : (
          <div className={styles.placeholderContent}>
            <ImageIcon size={48} />
            <span>{t('create.status.generation_successful')}</span>
          </div>
        )}
      </div>

      <p className={styles.prompt}>
        {promptMissing
          ? t(isVideoResult ? 'create.clip_unnamed' : 'create.still_unnamed')
          : `"${displayPrompt}"`}
      </p>
      {result.spokenLine ? (
        <p className={styles.prompt}>{`«${result.spokenLine}»`}</p>
      ) : null}
      {result.compute ? (
        <p className={styles.hint}>
          {formatComputeBadge({
            profileId: result.compute.profileId as 'local',
            profileName: result.compute.profileName || result.compute.shortName,
            shortName: result.compute.shortName,
            durationSec: result.compute.durationSec,
            costUsd: result.compute.costUsd,
            precisionMode: 'fp16',
          })}
        </p>
      ) : null}
      {isVideoResult ? (
        <>
          <p className={styles.hint}>
            {isReplace
              ? t('create.replace_clip_hint')
              : isSvd
                ? t('create.clip_animation_hint')
                : isAiVideo
                  ? t('create.clip_ai_hint')
                  : t('create.clip_library_hint')}
          </p>
          {isReplace ? null : (
          <p className={styles.quality}>
            {t('create.quality_ok', {
              provider: result.providerId
                ? (result.providerId.split('/').pop() || result.providerId)
                : t('create.provider_unknown'),
              duration: result.quality?.duration_sec ?? '—',
              motion: result.quality?.motion_score == null
                ? t('create.quality_motion_unknown')
                : t('create.quality_motion_good'),
            })}
          </p>
          )}
          {result.quality?.identity_warning ? (
            <p className={styles.warn}>{t('create.quality_identity')}</p>
          ) : null}
          {result.quality?.low_motion || result.videoStatus === 'low_motion' ? (
            <p className={styles.warn}>{t('create.quality_low_motion')}</p>
          ) : null}
          {isReplace ? (
            <>
              <p className={styles.hint}>
                {t('create.replace_result_meta', {
                  backend: result.quality?.backend || 'cuda',
                  resolution: result.quality?.resolution || '—',
                  source: result.quality?.source_duration_sec ?? '—',
                  duration: result.quality?.duration_sec ?? '—',
                })}
              </p>
              <p className={styles.hint}>{t('create.replace_benchmark_unavailable')}</p>
              {(sourceVideoPath || characterImagePath) ? (
                <div className={styles.replaceSources}>
                  {sourceVideoPath ? (
                    <video src={toAssetUrl(sourceVideoPath)} controls playsInline preload="metadata" />
                  ) : null}
                  {characterImagePath ? (
                    <img src={toAssetUrl(characterImagePath)} alt={t('create.replace_character_image')} />
                  ) : null}
                </div>
              ) : null}
            </>
          ) : null}
          {result.quality?.prompt_intent ? (
            <p className={styles.hint}>{t(`create.intent_${result.quality.prompt_intent}`)}</p>
          ) : null}
          {result.voiceApplied ? (
            <p className={result.lipSyncMode === 'neural_local' ? styles.quality : styles.warn}>
              {result.lipSyncMode === 'neural_local'
                ? t('create.voice_synced_local')
                : t('create.voice_added_without_lips')}
            </p>
          ) : result.spokenLine ? (
            <p className={styles.warn}>{t('create.voice_not_added')}</p>
          ) : null}
          {result.postWarnings?.length ? (
            <p className={styles.hint}>{result.postWarnings.join(' · ')}</p>
          ) : null}
          <p className={styles.hint}>{t('create.preview_click')}</p>
          {!isReplace && (result.quality?.duration_sec ?? 0) > 0 && (result.quality?.duration_sec ?? 0) < 4 ? (
            <p className={styles.hint}>{t('create.clip_short_local')}</p>
          ) : null}
          {filmStatus ? (
            <p className={styles.hint}>
              {filmStatus}
              {filmId ? (
                <>
                  {' '}
                  <button type="button" className={styles.actionButton} onClick={() => navigate(`/projects/${filmId}`)}>
                    {t('create.btn_open_film')}
                  </button>
                </>
              ) : null}
            </p>
          ) : null}
          <details className={styles.details}>
            <summary>{t('create.quality_details')}</summary>
            <pre>
              {JSON.stringify(
                {
                  capability: result.capability,
                  providerId: result.providerId,
                  promptConsumed: result.promptConsumed,
                  ...result.quality,
                },
                null,
                2,
              )}
            </pre>
          </details>
        </>
      ) : null}
      {downloadError ? <p className={styles.error}>{downloadError}</p> : null}

      <div className={styles.actions}>
        <button
          type="button"
          className={cx(styles.actionButton, styles.primaryAction)}
          onClick={tryVariation}
        >
          <RefreshIcon size={18} />
          {t('create.btn_try_variations')}
        </button>

        {!isVideoResult ? (
          <>
            <button type="button" className={styles.actionButton} onClick={makeClipFromResult}>
              {t('create.btn_make_clip')}
            </button>
            <button type="button" className={styles.actionButton} onClick={animateFromResult}>
              {t('create.btn_animate')}
            </button>
          </>
        ) : null}

        {isVideoResult ? (
          <>
            <button
              type="button"
              className={cx(styles.actionButton, styles.primaryAction)}
              disabled={filmBusy || !resultPath}
              onClick={() => {
                if (!resultPath) return;
                setFilmBusy(true);
                setFilmStatus(null);
                void startProjectFromVideo(resultPath, {
                  untitled: t('projects.untitled'),
                  chapterTitle: t('projects.imported_video_chapter'),
                  voice: !result.voiceApplied,
                  brief: displayPrompt,
                  spokenLine: result.voiceApplied ? undefined : (spokenLine.trim() || result.spokenLine),
                }).then((href) => {
                  navigate(href);
                }).catch((err: unknown) => {
                  setFilmStatus(err instanceof Error ? err.message : String(err));
                }).finally(() => setFilmBusy(false));
              }}
            >
              {t(result.voiceApplied ? 'create.btn_open_film' : 'create.btn_open_voice')}
            </button>
            <button
              type="button"
              className={styles.actionButton}
              disabled={filmBusy}
              onClick={() => { void addToFilm(); }}
            >
              {t('create.btn_add_to_film')}
            </button>
          </>
        ) : (
          <button
            type="button"
            className={styles.actionButton}
            disabled={filmBusy}
            onClick={() => { void addToFilm(); }}
          >
            {t('home.use_as_product')}
          </button>
        )}

        <button type="button" className={styles.actionButton} onClick={() => { void downloadStill(); }}>
          <DownloadIcon size={18} />
            {t(isVideoResult ? 'create.btn_download_video_file' : 'create.btn_download_image')}
        </button>

        {videoRef ? (
          <button
            type="button"
            className={styles.actionButton}
            disabled={gradeBusy}
            onClick={() => { void downloadGradedVideo(); }}
          >
            <DownloadIcon size={18} />
            {gradeBusy ? t('create.btn_grading_video') : t('create.btn_download_video')}
          </button>
        ) : null}

        {job === 'product' ? (
          <>
            <Link to="/threed" className={styles.actionButton}>
              {t('create.btn_send_3d')}
            </Link>
            <Link to="/assets" className={styles.actionButton}>
              {t('create.btn_open_assets')}
            </Link>
            <button type="button" className={styles.actionButton} disabled={filmBusy} onClick={() => { void sendToVideo(); }}>
              {t('create.btn_send_video_insert')}
            </button>
          </>
        ) : (
          <>
            <button type="button" className={styles.actionButton} disabled={filmBusy} onClick={() => { void sendToVideo(); }}>
              {job === 'frame' ? t('create.btn_send_video_frame') : t('create.btn_send_video')}
            </button>
            <Link to="/threed" className={styles.actionButton}>
              {t('create.btn_send_3d')}
            </Link>
            <Link to="/assets" className={styles.actionButton}>
              {t('create.btn_open_assets')}
            </Link>
          </>
        )}
      </div>

      <div className={styles.actions}>
        <button type="button" className={styles.actionButton} onClick={startOver}>
          {t('create.btn_start_over')}
        </button>
        <button
          type="button"
          className={cx(styles.actionButton, styles.dangerAction)}
          disabled={deleteBusy}
          onClick={() => { void discardResult(); }}
        >
          <TrashIcon size={18} />
          {t('create.btn_delete_result')}
        </button>
      </div>
    </div>
  );
}
