/**
 * Content Packer — simplified mode.
 *
 * Three screens driven by a single state machine:
 *   upload → progress → result (or error)
 *
 * Uses window.api.packer* (exposed via preload) to talk to the sidecar.
 */
import { useCallback, useEffect, useRef, useState } from 'react';
import s from './PackerApp.module.css';
import u from './UploadScreen.module.css';
import p from './Screens.module.css';

// ---------------------------------------------------------------------------
// Types
// ---------------------------------------------------------------------------

interface ProbeResult {
  duration_sec: number;
  size_mb: number;
  whisper_available: boolean;
  llm_provider: string | null;
  ffmpeg_available: boolean;
}

interface PackerStatus {
  active: boolean;
  stage: string;
  percent: number;
  msg: string;
  pack_dir: string | null;
  clip_count: number;
  llm_provider: string | null;
  covers: string[];
  captions_path: string | null;
  error: string | null;
  eta_sec: number;
}

type Screen =
  | { id: 'upload' }
  | { id: 'progress'; videoName: string; durationSec: number }
  | { id: 'result'; packDir: string; clipCount: number; llmProvider: string | null; covers: string[]; captionsPath: string | null }
  | { id: 'error'; msg: string };

// ---------------------------------------------------------------------------
// Constants
// ---------------------------------------------------------------------------

const PLATFORMS = [
  { id: 'telegram',       label: 'Telegram',         emoji: '✈️' },
  { id: 'instagram',      label: 'Instagram',         emoji: '📸' },
  { id: 'tiktok',         label: 'TikTok',            emoji: '🎵' },
  { id: 'youtube_shorts', label: 'YouTube Shorts',    emoji: '▶️' },
];

const CLIP_COUNTS = [3, 5, 7];

const STAGE_LABELS: Record<string, string> = {
  probe:      'Анализ файла',
  transcribe: 'Транскрипция речи',
  cut:        'Выбор моментов',
  render:     'Рендер роликов',
  covers:     'Обложки',
  captions:   'Тексты постов',
  done:       'Готово',
};

const STAGE_ORDER = ['probe', 'transcribe', 'cut', 'render', 'covers', 'captions', 'done'];

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

function fmtDuration(sec: number): string {
  const h = Math.floor(sec / 3600);
  const m = Math.floor((sec % 3600) / 60);
  const s = Math.floor(sec % 60);
  if (h > 0) return `${h}:${String(m).padStart(2, '0')}:${String(s).padStart(2, '0')}`;
  return `${m}:${String(s).padStart(2, '0')}`;
}

function fmtEta(sec: number): string {
  if (sec <= 0) return '';
  if (sec < 60) return `~${sec} сек`;
  return `~${Math.ceil(sec / 60)} мин`;
}

function basename(path: string): string {
  return path.replace(/\\/g, '/').split('/').pop() ?? path;
}

// ---------------------------------------------------------------------------
// PackerApp root
// ---------------------------------------------------------------------------

interface PackerAppProps {
  onSwitchToStudio: () => void;
}

export function PackerApp({ onSwitchToStudio }: PackerAppProps): React.ReactElement {
  const [screen, setScreen] = useState<Screen>({ id: 'upload' });

  return (
    <div className={s.root}>
      {/* Top bar */}
      <header className={s.topBar}>
        <span className={s.logo}>
          Content <span className={s.logoAccent}>Packer</span>
        </span>
        <button className={s.studioBtn} onClick={onSwitchToStudio}>
          Студия ↗
        </button>
      </header>

      {/* Screen */}
      <main className={s.content}>
        {screen.id === 'upload' && (
          <UploadScreen onStart={(videoPath, _platforms, _clipCount, probe) => {
            setScreen({
              id: 'progress',
              videoName: basename(videoPath),
              durationSec: probe.duration_sec,
            });
          }} />
        )}
        {screen.id === 'progress' && (
          <ProgressScreen
            videoName={screen.videoName}
            durationSec={screen.durationSec}
            onDone={(packDir, clipCount, llmProvider, covers, captionsPath) =>
              setScreen({ id: 'result', packDir, clipCount, llmProvider, covers, captionsPath })
            }
            onError={(msg) => setScreen({ id: 'error', msg })}
          />
        )}
        {screen.id === 'result' && (
          <ResultScreen
            packDir={screen.packDir}
            clipCount={screen.clipCount}
            llmProvider={screen.llmProvider}
            covers={screen.covers}
            captionsPath={screen.captionsPath}
            onReset={() => setScreen({ id: 'upload' })}
          />
        )}
        {screen.id === 'error' && (
          <ErrorScreen
            msg={screen.msg}
            onReset={() => setScreen({ id: 'upload' })}
          />
        )}
      </main>
    </div>
  );
}

// ---------------------------------------------------------------------------
// Upload screen
// ---------------------------------------------------------------------------

interface UploadScreenProps {
  onStart: (
    videoPath: string,
    platforms: string[],
    clipCount: number,
    probe: ProbeResult,
  ) => void;
}

function UploadScreen({ onStart }: UploadScreenProps): React.ReactElement {
  const [videoPath, setVideoPath] = useState<string | null>(null);
  const [probe, setProbe] = useState<ProbeResult | null>(null);
  const [probing, setProbing] = useState(false);
  const [platforms, setPlatforms] = useState<string[]>(['telegram', 'instagram']);
  const [clipCount, setClipCount] = useState(5);
  const [urlValue, setUrlValue] = useState('');
  const [isDragOver, setIsDragOver] = useState(false);
  const [starting, setStarting] = useState(false);

  const doProbe = useCallback(async (path: string) => {
    setProbing(true);
    setProbe(null);
    try {
      const result = await window.api.packerProbe(path);
      setVideoPath(path);
      setProbe(result);
    } catch (err) {
      console.error('[packer] probe failed', err);
    } finally {
      setProbing(false);
    }
  }, []);

  /* Drag & drop */
  const onDrop = useCallback((e: React.DragEvent) => {
    e.preventDefault();
    setIsDragOver(false);
    const file = e.dataTransfer.files[0];
    if (!file) return;
    const path = window.api.getPathForFile(file);
    if (path) doProbe(path);
  }, [doProbe]);

  /* File picker via input[type=file] */
  const onFileChange = useCallback((e: React.ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files?.[0];
    if (!file) return;
    const path = window.api.getPathForFile(file);
    if (path) doProbe(path);
    e.target.value = '';
  }, [doProbe]);

  /* Native dialog (macOS-style) */
  const onPickClick = useCallback(async (e: React.MouseEvent) => {
    e.stopPropagation();
    const path = await window.api.packerPickVideo();
    if (path) doProbe(path);
  }, [doProbe]);

  const togglePlatform = (id: string) =>
    setPlatforms((prev) =>
      prev.includes(id) ? prev.filter((p) => p !== id) : [...prev, id],
    );

  const canStart = videoPath && probe && platforms.length > 0 && !starting;

  const handleStart = async () => {
    if (!canStart || !videoPath || !probe) return;
    setStarting(true);
    try {
      await window.api.packerRun({
        video_path: videoPath,
        platforms,
        clip_count: clipCount,
      });
      onStart(videoPath, platforms, clipCount, probe);
    } catch (err) {
      console.error('[packer] run failed', err);
      setStarting(false);
    }
  };

  return (
    <div className={u.wrap}>
      <h1 className={u.heading}>Загрузите видео</h1>
      <p className={u.sub}>Получите готовый пакет роликов за несколько минут</p>

      {/* Drop zone */}
      {!videoPath && (
        <>
          <div
            className={`${u.dropZone} ${isDragOver ? u.over : ''}`}
            onDragOver={(e) => { e.preventDefault(); setIsDragOver(true); }}
            onDragLeave={() => setIsDragOver(false)}
            onDrop={onDrop}
            onClick={onPickClick}
            role="button"
            tabIndex={0}
            onKeyDown={(e) => e.key === 'Enter' && onPickClick(e as unknown as React.MouseEvent)}
          >
            <input
              type="file"
              className={u.dropInput}
              accept="video/*,.mp4,.mov,.mkv,.avi,.webm"
              onChange={onFileChange}
              onClick={(e) => e.stopPropagation()}
            />
            <span className={u.dropIcon}>🎬</span>
            <span className={u.dropLabel}>
              <strong>Перетащите видео</strong> или нажмите для выбора
            </span>
            <span className={u.dropSub}>MP4, MOV, MKV, AVI, WEBM</span>
          </div>

          <div className={u.divider}>или</div>

          <div className={u.urlRow}>
            <input
              className={u.urlInput}
              type="url"
              placeholder="Вставьте YouTube-ссылку..."
              value={urlValue}
              onChange={(e) => setUrlValue(e.target.value)}
              onKeyDown={(e) => {
                if (e.key === 'Enter' && urlValue.trim()) doProbe(urlValue.trim());
              }}
            />
            <button
              className={u.urlBtn}
              disabled={!urlValue.trim() || probing}
              onClick={() => urlValue.trim() && doProbe(urlValue.trim())}
            >
              {probing ? '...' : '→'}
            </button>
          </div>
        </>
      )}

      {/* File info pill */}
      {videoPath && probe && (
        <div className={u.filePill}>
          <span className={u.filePillIcon}>🎬</span>
          <div className={u.filePillInfo}>
            <div className={u.filePillName}>{basename(videoPath)}</div>
            <div className={u.filePillMeta}>
              <span>{fmtDuration(probe.duration_sec)}</span>
              <span>{probe.size_mb} MB</span>
              <span
                className={`${u.badge} ${probe.whisper_available ? u.badgeOk : u.badgeWarn}`}
              >
                {probe.whisper_available ? '✓ Whisper' : '! Whisper'}
              </span>
              {probe.llm_provider && (
                <span className={`${u.badge} ${u.badgeOk}`}>
                  ✓ {probe.llm_provider === 'lm_studio' ? 'LM Studio' : 'Ollama'}
                </span>
              )}
            </div>
          </div>
          <button className={u.filePillClear} onClick={() => { setVideoPath(null); setProbe(null); }}>
            ✕
          </button>
        </div>
      )}

      {probing && (
        <div className={u.filePill}>
          <span className={u.filePillIcon}>⏳</span>
          <div className={u.filePillInfo}>
            <div className={u.filePillName}>Анализ файла...</div>
          </div>
        </div>
      )}

      {/* Platforms */}
      <div className={u.section}>
        <span className={u.sectionLabel}>Площадки</span>
        <div className={u.platforms}>
          {PLATFORMS.map((pl) => (
            <button
              key={pl.id}
              className={`${u.platformChip} ${platforms.includes(pl.id) ? u.selected : ''}`}
              onClick={() => togglePlatform(pl.id)}
            >
              <span className={u.platformEmoji}>{pl.emoji}</span>
              {pl.label}
            </button>
          ))}
        </div>
      </div>

      {/* Clip count */}
      <div className={u.section}>
        <span className={u.sectionLabel}>Количество роликов</span>
        <div className={u.clipCount}>
          {CLIP_COUNTS.map((n) => (
            <button
              key={n}
              className={`${u.clipChip} ${clipCount === n ? u.selected : ''}`}
              onClick={() => setClipCount(n)}
            >
              {n} ролика
            </button>
          ))}
        </div>
      </div>

      {/* CTA */}
      <button className={u.cta} disabled={!canStart} onClick={handleStart}>
        {starting ? 'Запускаем...' : '✦ Создать пакет'}
      </button>
    </div>
  );
}

// ---------------------------------------------------------------------------
// Progress screen
// ---------------------------------------------------------------------------

interface ProgressScreenProps {
  videoName: string;
  durationSec: number;
  onDone: (packDir: string, clipCount: number, llmProvider: string | null, covers: string[], captionsPath: string | null) => void;
  onError: (msg: string) => void;
}

function ProgressScreen({ videoName, durationSec, onDone, onError }: ProgressScreenProps): React.ReactElement {
  const [status, setStatus] = useState<PackerStatus>({
    active: true, stage: 'probe', percent: 1, msg: 'Запуск...',
    pack_dir: null, clip_count: 0, llm_provider: null,
    covers: [], captions_path: null,
    error: null, eta_sec: 0,
  });
  const pollRef = useRef<ReturnType<typeof setInterval> | null>(null);
  const doneRef = useRef(false);

  useEffect(() => {
    pollRef.current = setInterval(async () => {
      try {
        const s = await window.api.packerStatus();
        setStatus(s);
        if (doneRef.current) return;
        if (s.stage === 'done' && s.pack_dir) {
          doneRef.current = true;
          clearInterval(pollRef.current!);
          onDone(s.pack_dir, s.clip_count, s.llm_provider, s.covers ?? [], s.captions_path ?? null);
        } else if (s.stage === 'error') {
          doneRef.current = true;
          clearInterval(pollRef.current!);
          onError(s.error ?? 'Неизвестная ошибка');
        }
      } catch {
        /* sidecar may be briefly restarting */
      }
    }, 800);

    return () => { if (pollRef.current) clearInterval(pollRef.current); };
  }, [onDone, onError]);

  const handleCancel = async () => {
    await window.api.packerCancel();
  };

  const currentStageIdx = STAGE_ORDER.indexOf(status.stage);

  return (
    <div className={p.card}>
      {/* File row */}
      <div className={p.fileRow}>
        <span className={p.fileName}>{videoName}</span>
        <span className={p.fileDur}>{fmtDuration(durationSec)}</span>
      </div>

      {/* Progress bar */}
      <div className={p.barWrap}>
        <div className={p.barTrack}>
          <div className={p.barFill} style={{ width: `${status.percent}%` }} />
        </div>
        <div className={p.barMeta}>
          <span>{status.msg}</span>
          <span>
            {status.percent}%
            {status.eta_sec > 0 ? ` · ${fmtEta(status.eta_sec)}` : ''}
          </span>
        </div>
      </div>

      {/* Stage list */}
      <div className={p.stages}>
        {STAGE_ORDER.filter((s) => s !== 'done').map((stageId, idx) => {
          const isDone = idx < currentStageIdx;
          const isActive = idx === currentStageIdx;
          return (
            <div
              key={stageId}
              className={`${p.stage} ${isDone ? p.done : ''} ${isActive ? p.active : ''}`}
            >
              {isActive ? (
                <span className={p.spinner} />
              ) : (
                <span className={p.stageIcon}>{isDone ? '✓' : '○'}</span>
              )}
              <span className={p.stageMsg}>
                {isActive ? status.msg || STAGE_LABELS[stageId] : STAGE_LABELS[stageId]}
              </span>
            </div>
          );
        })}
      </div>

      <button className={p.cancelBtn} onClick={handleCancel}>Отмена</button>
    </div>
  );
}

// ---------------------------------------------------------------------------
// Result screen
// ---------------------------------------------------------------------------

interface ResultScreenProps {
  packDir: string;
  clipCount: number;
  llmProvider: string | null;
  covers: string[];
  captionsPath: string | null;
  onReset: () => void;
}

function ResultScreen({ packDir, clipCount, llmProvider, covers, captionsPath, onReset }: ResultScreenProps): React.ReactElement {
  const [toast, setToast] = useState(false);
  const [captionsText, setCaptionsText] = useState<string | null>(null);
  const [copied, setCopied] = useState(false);

  // Load captions preview on mount
  useEffect(() => {
    if (!captionsPath) return;
    window.api.packerReadCaptions(captionsPath).then((text) => {
      if (text) setCaptionsText(text);
    }).catch(() => { /* ignore */ });
  }, [captionsPath]);

  const openFolder = async () => {
    await window.api.packerOpenResult(packDir);
    setToast(true);
    setTimeout(() => setToast(false), 2200);
  };

  const copyAll = async () => {
    if (!captionsText) return;
    await navigator.clipboard.writeText(captionsText);
    setCopied(true);
    setTimeout(() => setCopied(false), 2000);
  };

  const llmLabel = llmProvider === 'lm_studio'
    ? 'LM Studio'
    : llmProvider === 'ollama'
    ? 'Ollama'
    : null;

  // Caption preview: first ~300 chars
  const captionsPreview = captionsText
    ? captionsText.slice(0, 320) + (captionsText.length > 320 ? '…' : '')
    : null;

  return (
    <div className={p.card}>
      <div className={p.successIcon}>✅</div>

      <h2 className={p.resultHeading}>Пакет готов!</h2>
      <p className={p.resultSub}>
        {clipCount} {clipCount === 1 ? 'ролик' : clipCount < 5 ? 'ролика' : 'роликов'} · обложки · тексты постов
      </p>

      {/* Cover preview strip */}
      {covers.length > 0 && (
        <div className={p.previewStrip}>
          {covers.slice(0, 5).map((cover, i) => (
            <img
              key={i}
              className={p.previewThumb}
              src={`asset://${cover}`}
              alt={`Обложка ${i + 1}`}
              draggable={false}
            />
          ))}
        </div>
      )}

      {/* LLM badge */}
      <div className={`${p.llmBadge} ${llmLabel ? p.withLlm : ''}`}>
        <span className={`${p.llmDot} ${llmLabel ? p.active : ''}`} />
        {llmLabel
          ? `Тексты сгенерированы через ${llmLabel}`
          : 'Шаблонные тексты · установи LM Studio для AI-текстов'}
      </div>

      {/* Captions preview */}
      {captionsPreview && (
        <div className={p.captionBlock}>
          <pre className={p.captionPreview}>{captionsPreview}</pre>
          <button
            className={`${p.copyBtn} ${copied ? p.copyBtnDone : ''}`}
            onClick={copyAll}
          >
            {copied ? '✓ Скопировано' : '📋 Скопировать все тексты'}
          </button>
        </div>
      )}

      {/* Actions */}
      <div className={p.actions}>
        <button className={p.btnPrimary} onClick={openFolder}>
          📁 Открыть папку
        </button>
        <button className={p.btnSecondary} onClick={onReset}>
          ← Новое видео
        </button>
      </div>

      {/* Toast */}
      {toast && (
        <div className={p.toast}>✓ Папка открыта</div>
      )}
    </div>
  );
}

// ---------------------------------------------------------------------------
// Error screen
// ---------------------------------------------------------------------------

function ErrorScreen({ msg, onReset }: { msg: string; onReset: () => void }): React.ReactElement {
  return (
    <div className={p.card}>
      <div className={p.errorIcon}>❌</div>
      <h2 className={p.resultHeading}>Что-то пошло не так</h2>
      <p className={p.errorMsg}>{msg}</p>
      <div className={p.actions}>
        <button className={p.btnSecondary} onClick={onReset}>← Попробовать снова</button>
      </div>
    </div>
  );
}
