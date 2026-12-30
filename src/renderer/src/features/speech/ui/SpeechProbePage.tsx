import { tr } from '../../../../../shared/ui-language';
import { useEffect, useRef, useState } from 'react';
import type { ReactNode } from 'react';
import { Link, useSearchParams } from 'react-router-dom';
import { useTranslation } from 'react-i18next';

import { isVoiceSampleClip } from '../../assets/model/audioClipKind';
import { useMediaLibraryStore } from '../../assets/store/mediaLibraryStore';
import { toAssetUrl } from '../../video/model/directorMedia';
import styles from './SpeechProbePage.module.css';

interface ProbeTake {
  engine: string;
  file_path?: string;
  play_path?: string;
  voice?: string;
  available?: boolean;
  error?: string;
  split_sentences?: boolean;
  sample_rate?: number;
  channels?: number;
  duration_sec?: number;
  peak_db?: number | null;
  rms_db?: number | null;
  note?: string;
}

interface ProbeResult {
  text: string;
  spoken_text?: string;
  speaker_path: string;
  folder: string;
  note: string;
  takes: ProbeTake[];
}

function fileName(path: string): string {
  const parts = path.split('/');
  return parts[parts.length - 1] || path;
}

function takeTitle(take: ProbeTake, t: (key: string) => string): string {
  if (take.engine === 'macos-say') {
    return take.voice ? `${t('speech.take_system')} · ${take.voice}` : t('speech.take_system');
  }
  if (take.split_sentences) return t('speech.take_split');
  return t('speech.take_whole');
}

function level(value: number | null | undefined): string {
  return value == null ? '—' : `${value.toFixed(1)} dB`;
}

export function SpeechProbePage(): ReactNode {
  const { t } = useTranslation();
  const [searchParams] = useSearchParams();
  const audioClips = useMediaLibraryStore((s) => s.audioClips);
  const voicePath = useMediaLibraryStore((s) => s.voicePath);
  const loadLibrary = useMediaLibraryStore((s) => s.loadLibrary);
  const audioRef = useRef<HTMLAudioElement>(null);
  const [text, setText] = useState(searchParams.get('line') ?? '');
  const [speaker, setSpeaker] = useState(searchParams.get('sample') ?? '');
  const [busy, setBusy] = useState(false);
  const [progress, setProgress] = useState('');
  const [error, setError] = useState<string | null>(null);
  const [result, setResult] = useState<ProbeResult | null>(null);
  const [playing, setPlaying] = useState<{ title: string; url: string } | null>(null);
  const [playError, setPlayError] = useState<string | null>(null);

  useEffect(() => {
    void loadLibrary();
  }, [loadLibrary]);

  useEffect(() => {
    const el = audioRef.current;
    if (!el || !playing) return;
    el.load();
    void el.play().catch(() => setPlayError(t('speech.play_failed')));
  }, [playing, t]);

  const samples = audioClips.filter((clip) => isVoiceSampleClip(clip.name));
  const speakerPath = speaker || voicePath || '';
  const sampleName = speakerPath ? fileName(speakerPath) : '';

  const listen = (title: string, path: string) => {
    setPlayError(null);
    setPlaying({ title, url: `${toAssetUrl(path)}?v=${Date.now()}` });
  };

  const run = async () => {
    if (!text.trim() || !speakerPath || !window.api?.probeSpeech) return;
    setBusy(true);
    setError(null);
    setResult(null);
    setProgress(t('speech.starting'));
    const timer = window.setInterval(() => {
      void window.api.getVoiceTtsProgress?.().then((job) => {
        if (!job?.active && !job?.detail) return;
        const detail = job.detail || job.stage;
        setProgress(detail ? `${job.percent}% · ${detail}` : `${job.percent}%`);
      }).catch(() => undefined);
    }, 1000);
    try {
      const data = await window.api.probeSpeech({
        text: text.trim(),
        speaker_path: speakerPath,
        language: 'ru',
      });
      setResult(data);
      setProgress('');
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
      setProgress('');
    } finally {
      window.clearInterval(timer);
      setBusy(false);
    }
  };

  return (
    <div className={styles.page}>
      <p className={styles.meta}><Link to="/create">{t('speech.back')}</Link></p>
      <h1>{t('speech.title')}</h1>
      <p className={styles.lead}>{t('speech.lead')}</p>

      <label className={styles.field}>
        <span>{t('speech.phrase')}</span>
        <textarea
          value={text}
          onChange={(event) => setText(event.target.value)}
          placeholder={t('speech.placeholder')}
          disabled={busy}
        />
      </label>

      <section className={styles.take}>
        <h2>{t('speech.sample_title')}</h2>
        <label className={styles.field}>
          <span>{t('speech.voice')}</span>
          <select value={speaker} onChange={(event) => setSpeaker(event.target.value)} disabled={busy}>
            <option value="">
              {voicePath ? `${t('speech.voice_current')} · ${fileName(voicePath)}` : t('speech.voice_none')}
            </option>
            {samples.map((clip) => (
              <option key={clip.path} value={clip.path}>{clip.name}</option>
            ))}
          </select>
        </label>
        {sampleName ? <p className={styles.sampleName}>{sampleName}</p> : <p className={styles.meta}>{t('speech.sample_missing')}</p>}
        <p className={styles.meta}>{t('speech.sample_hint')}</p>
        <button type="button" onClick={() => listen(sampleName, speakerPath)} disabled={!speakerPath}>
          {t('speech.sample_listen')}
        </button>
      </section>

      <div className={styles.actions}>
        <button type="button" onClick={() => { void run(); }} disabled={busy || !text.trim() || !speakerPath}>
          {busy ? t('speech.running') : t('speech.run')}
        </button>
        {progress ? <p className={styles.progress}>{progress}</p> : null}
      </div>
      {error ? <p className={styles.meta}>{error}</p> : null}

      {playing ? (
        <section className={styles.player}>
          <p className={styles.sampleName}>{`${t('speech.now_playing')}: ${playing.title}`}</p>
          <audio
            ref={audioRef}
            src={playing.url}
            controls
            preload="auto"
            onError={() => setPlayError(t('speech.play_failed'))}
          />
          {playError ? <p className={styles.meta}>{playError}</p> : null}
        </section>
      ) : null}

      {result ? (
        <section className={styles.takes}>
          <p className={styles.lead}>{result.note}</p>
          <p className={styles.meta}>{`${t('speech.sent_as')}: «${result.spoken_text || result.text}»`}</p>
          <p className={styles.meta}>{`${t('speech.sample_title')}: ${fileName(result.speaker_path)}`}</p>
          {result.takes.map((take) => {
            const title = takeTitle(take, t);
            const playable = take.play_path || take.file_path;
            return (
              <article key={`${take.engine}-${String(take.split_sentences)}`} className={styles.take}>
                <h2>{title}</h2>
                {take.available === false ? (
                  <p className={styles.meta}>{take.error || t('speech.unavailable')}</p>
                ) : playable ? (
                  <>
                    <button type="button" onClick={() => listen(title, playable)}>
                      {t('speech.listen')}
                    </button>
                    <p className={styles.meta}>
                      {`${take.duration_sec ?? '—'} ${tr('с', 's')} · ${take.sample_rate ?? '—'} Hz · ${take.channels ?? '—'} ch · RMS ${level(take.rms_db)} · peak ${level(take.peak_db)}`}
                    </p>
                    {take.note ? <p className={styles.meta}>{take.note}</p> : null}
                    {take.file_path ? <p className={styles.path}>{take.file_path}</p> : null}
                    {take.file_path ? (
                      <button type="button" onClick={() => { void window.api.openPath(take.file_path!); }}>
                        {t('speech.open')}
                      </button>
                    ) : null}
                  </>
                ) : null}
              </article>
            );
          })}
          <button type="button" onClick={() => { void window.api.openPath(result.folder); }}>
            {t('speech.open_folder')}
          </button>
        </section>
      ) : null}
    </div>
  );
}
