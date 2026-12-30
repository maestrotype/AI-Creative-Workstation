import { tr } from '../../../../../shared/ui-language';
import { useRef, useState } from 'react';
import type { ReactNode } from 'react';
import { useTranslation } from 'react-i18next';

import { fileName } from '../model/directorTimeline';
import styles from './VideoPage.module.css';

export function FromRecordingPanel({
  onProduced,
  embedded,
  trackSource,
}: {
  onProduced?: (path: string) => void;
  embedded?: boolean;
  /** Video already sitting on the timeline. Cleaning starts from it. */
  trackSource?: { path: string; name: string } | null;
}): ReactNode {
  const { t } = useTranslation();

  const [screencastPath, setScreencastPath] = useState<string | null>(null);
  const [cleanPrompt, setCleanPrompt] = useState(() => t('video.clean_prompt_placeholder'));
  const [cleanBusy, setCleanBusy] = useState(false);
  const [cleanError, setCleanError] = useState<string | null>(null);
  const [cleanNotes, setCleanNotes] = useState<string[]>([]);
  const [sentName, setSentName] = useState<string | null>(null);
  const [recording, setRecording] = useState(false);
  const recorderRef = useRef<MediaRecorder | null>(null);
  const chunksRef = useRef<Blob[]>([]);

  const stopScreenRecording = () => {
    const recorder = recorderRef.current;
    if (recorder && recorder.state !== 'inactive') recorder.stop();
  };

  const toggleScreenRecording = async () => {
    if (recording) {
      stopScreenRecording();
      return;
    }
    if (!navigator.mediaDevices?.getDisplayMedia || !window.api?.saveScreenRecording) {
      setCleanError('Screen capture is unavailable on this system.');
      return;
    }
    try {
      const stream = await navigator.mediaDevices.getDisplayMedia({ video: true, audio: true });
      const mime = MediaRecorder.isTypeSupported('video/webm;codecs=vp9,opus')
        ? 'video/webm;codecs=vp9,opus'
        : 'video/webm';
      const recorder = new MediaRecorder(stream, { mimeType: mime });
      chunksRef.current = [];
      recorder.ondataavailable = (event) => {
        if (event.data.size > 0) chunksRef.current.push(event.data);
      };
      recorder.onstop = () => {
        const chunks = chunksRef.current;
        chunksRef.current = [];
        stream.getTracks().forEach((track) => track.stop());
        recorderRef.current = null;
        setRecording(false);
        void new Blob(chunks, { type: mime }).arrayBuffer()
          .then((data) => window.api.saveScreenRecording({
            data,
            name: `screen-${Date.now()}`,
          }))
          .then((saved) => {
            setScreencastPath(saved.file_path);
            setSentName(fileName(saved.file_path));
            onProduced?.(saved.file_path);
          })
          .catch((err) => setCleanError(err instanceof Error ? err.message : String(err)));
      };
      stream.getVideoTracks()[0]?.addEventListener('ended', stopScreenRecording, { once: true });
      recorderRef.current = recorder;
      recorder.start(1000);
      setRecording(true);
      setCleanError(null);
    } catch (err) {
      setCleanError(err instanceof Error ? err.message : String(err));
      setRecording(false);
    }
  };

  const handlePickScreencast = async () => {
    if (!window.api?.pickVideo) return;
    const picked = await window.api.pickVideo();
    if (picked) {
      setScreencastPath(picked);
      setCleanError(null);
      setSentName(null);
    }
  };

  const activePath = screencastPath || trackSource?.path || null;
  const activeName = screencastPath
    ? fileName(screencastPath)
    : (trackSource?.name || '');

  const handleCleanPlan = async (dryRun: boolean) => {
    if (!activePath || !window.api?.cleanScreencast) {
      setCleanError(t('video.clean_no_file'));
      return;
    }
    setCleanBusy(true);
    setCleanError(null);
    try {
      const result = await window.api.cleanScreencast({
        input_path: activePath,
        prompt: cleanPrompt,
        dry_run: dryRun,
      });
      setCleanNotes(result.plan?.notes ?? []);
      if (!dryRun && result.file_path) {
        onProduced?.(result.file_path);
        setSentName(fileName(result.file_path));
      }
    } catch (err) {
      setCleanError(err instanceof Error ? err.message : String(err));
    } finally {
      setCleanBusy(false);
    }
  };

  const handleUseRaw = () => {
    if (!activePath) return;
    onProduced?.(activePath);
    setSentName(fileName(activePath));
  };

  return (
    <>
      {embedded ? null : (
        <ol className={styles.howto}>
          <li>{t('video.rec_step_1')}</li>
          <li>{t('video.rec_step_2')}</li>
          <li>{t('video.rec_step_3')}</li>
        </ol>
      )}
      <section className={styles.card}>
        <h2 className={styles.subtitle}>{t('video.clean_title')}</h2>
        <p className={styles.hint}>
          {tr('Кнопки посреди кадра эта кнопка не стирает: она только обрезает края. Обведите их кнопкой «Стереть» под превью.', 'This only crops the edges. To remove buttons in the middle of the frame, outline them with the erase tool below the preview.')}
        </p>
        {activeName ? <p className={styles.hint}>{screencastPath ? activeName : tr(`С дорожки: ${activeName}`, `From track: ${activeName}`)}</p> : null}
        <label className={styles.label} htmlFor="clean-prompt">{t('video.clean_prompt')}</label>
        <textarea
          id="clean-prompt"
          className={styles.textarea}
          rows={3}
          value={cleanPrompt}
          onChange={(e) => setCleanPrompt(e.target.value)}
          placeholder={t('video.clean_prompt_placeholder')}
          disabled={cleanBusy}
        />
        <div className={styles.actions}>
          <button type="button" className={styles.primary} onClick={() => { void handleCleanPlan(false); }} disabled={cleanBusy || !activePath}>
            {t('video.clean_run')}
          </button>
          <button type="button" className={styles.secondary} onClick={() => { void handleCleanPlan(true); }} disabled={cleanBusy || !activePath}>
            {t('video.clean_preview')}
          </button>
        </div>
        <div className={styles.actions}>
          <button type="button" className={recording ? styles.primary : styles.secondary} onClick={() => { void toggleScreenRecording(); }} disabled={cleanBusy}>
            {recording ? tr('Стоп', 'Stop') : tr('Запись экрана', 'Record screen')}
          </button>
          <button type="button" className={styles.secondary} onClick={() => { void handlePickScreencast(); }} disabled={cleanBusy}>
            {t('video.clean_choose')}
          </button>
          {activePath && onProduced ? (
            <button type="button" className={styles.secondary} onClick={handleUseRaw} disabled={cleanBusy}>
              {t('video.rec_use_raw')}
            </button>
          ) : null}
        </div>
        {cleanBusy ? <p className={styles.progress}>{t('video.clean_working')}</p> : null}
        {cleanError ? <p className={styles.error}>{cleanError}</p> : null}
        {sentName ? <p className={styles.nextHint}>{t('video.rec_sent_to_sources', { name: sentName })}</p> : null}
        {cleanNotes.length > 0 ? (
          <ul className={styles.notes}>
            {cleanNotes.map((note) => <li key={note}>{note}</li>)}
          </ul>
        ) : null}
      </section>
    </>
  );
}
