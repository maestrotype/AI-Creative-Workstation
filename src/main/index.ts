import { UI_LANGUAGE_KEY, setUiLanguage, tr } from '../shared/ui-language';
import { app, shell, BrowserWindow, ipcMain, protocol, net, dialog, desktopCapturer, session } from 'electron';
import { basename, dirname, extname, join, resolve, sep } from 'path';
import { pathToFileURL } from 'url';
import { electronApp, optimizer, is } from '@electron-toolkit/utils';
// import icon from '../../resources/icon.png?asset'

import { spawn, spawnSync, ChildProcess, execFileSync } from 'child_process';
import { copyFileSync, existsSync, mkdirSync, readFileSync, readdirSync, rmSync, statSync, statfsSync, unlinkSync, writeFileSync } from 'fs';
import { homedir, freemem, totalmem } from 'os';
import { initDb, getDb } from './db';
import { models, settings } from './db/schema';
import { eq } from 'drizzle-orm';
import {
  createProject,
  deleteProject,
  importImageBytesIntoProject,
  importIntoProject,
  listProjects,
  loadProject,
  saveProject,
  type ProjectDoc,
  type ProjectFormat,
} from './projectStore';
import { deleteFilmTemplate, listFilmTemplates, saveFilmTemplate } from './templateStore';
import {
  canvasRoot,
  canvasRootStatus,
  rememberCanvasRoot,
  setCanvasUserDataRoot,
} from './canvasFs';
import { ECOMMERCE_TEMPLATE_ID, type FilmTemplateDraft } from '../shared/filmTemplate';
import {
  YOUTUBE_DOWNLOAD_DIR_KEY,
  assertDownloadDir,
  defaultYoutubeDownloadDir,
  parseYtDlpPrint,
  youtubeDownloadArgs,
  type YoutubeDownloadKind,
} from '../shared/youtubeDownload';
import { registerOllamaIpc, stopOllamaIfStartedByApp, prepareOllamaForScript } from './ollamaEngine';
import { ComputeRouterService } from './computeRouter';
import { HardwareDetectorService } from './hardwareDetector';
import { CloudBillingService } from './cloudBilling';
import { AUTO_MODEL_ID, pickAutoModel, recommendedPack, resolveModelForHardware } from '../shared/model-auto-select';
import { isModelCompatible } from '../shared/hardware-detect';
import { PROVIDER_KEY_URLS, isCloudProviderId } from '../shared/cloud-billing';
import { isComputeProfileId, type PipelineKind } from '../shared/compute-providers.config';

app.setName('AI Creative Workstation');
process.title = 'AI Creative Workstation';
const legacyUserData = join(app.getPath('appData'), 'canvas');
if (existsSync(legacyUserData)) {
  app.setPath('userData', legacyUserData);
}
setCanvasUserDataRoot(join(app.getPath('userData'), 'Canvas'));

process.on('uncaughtException', (err) => {
  if (err.message.includes('EPIPE')) {
    return;
  }
  console.error('Uncaught Exception:', err);
});

const SIDECAR_URL = 'http://127.0.0.1:57291';
const SIDECAR_PORT = 57291;
const ACTIVE_MODEL_KEY = 'active_model_id';
const ACTIVE_3D_MODEL_KEY = 'active_3d_model_id';
const ACTIVE_VIDEO_MODEL_KEY = 'active_video_model_id';
let sidecarProcess: ChildProcess | null = null;
let engineStatus: 'stopped' | 'starting' | 'ready' | 'error' = 'stopped';
let engineDetail = '';
let ignoreSidecarExit = false;

/** In-flight boot. Concurrent ensureSidecarReady must join this, not kill+restart. */
let sidecarBoot: Promise<{ ok: boolean; error?: string }> | null = null;

// Active download.py processes keyed by model id. If the handle is dropped,
// killing/retrying leaves orphans (PPID=1) that keep using RAM and writing disk.
const activeDownloads: Map<string, ChildProcess> = new Map();
let micRecorder: ChildProcess | null = null;
let micOutPath: string | null = null;

const voiceInstallJob = {
  active: false,
  stage: 'idle',
  percent: 0,
  detail: '',
};

const lipSyncInstallJob = {
  active: false,
  stage: 'idle',
  percent: 0,
  detail: '',
};

const voiceProfileCache = {
  data: null as unknown,
  at: 0,
  inflight: null as Promise<unknown> | null,
};
const VOICE_PROFILE_TTL_MS = 30_000;

function invalidateVoiceProfileCache(): void {
  voiceProfileCache.data = null;
  voiceProfileCache.at = 0;
}

async function fetchVoiceProfile(force = false): Promise<unknown> {
  const now = Date.now();
  if (!force && voiceProfileCache.data && now - voiceProfileCache.at < VOICE_PROFILE_TTL_MS) {
    return voiceProfileCache.data;
  }
  if (voiceProfileCache.inflight) {
    return voiceProfileCache.inflight;
  }
  voiceProfileCache.inflight = (async () => {
    const ready = await ensureSidecarReady();
    if (!ready.ok) {
      if (voiceProfileCache.data) return voiceProfileCache.data;
      throw new Error(ready.error || 'Sidecar unavailable');
    }
    try {
      const url = `${SIDECAR_URL}/api/audio/voice${force ? '?refresh=1' : ''}`;
      const res = await net.fetch(url, { signal: AbortSignal.timeout(8_000) });
      if (!res.ok) {
        const body = await res.text();
        throw new Error(body || `HTTP ${res.status}`);
      }
      const data = await res.json();
      voiceProfileCache.data = data;
      voiceProfileCache.at = Date.now();
      return data;
    } catch (err) {
      // Sidecar restart / net::ERR_FAILED: keep the UI going on the last good profile.
      if (voiceProfileCache.data) return voiceProfileCache.data;
      throw err;
    }
  })();
  try {
    return await voiceProfileCache.inflight;
  } finally {
    voiceProfileCache.inflight = null;
  }
}

function sidecarRootDir(): string {
  return join(__dirname, '../../sidecar');
}

function voiceVenvPython(): string {
  return join(sidecarRootDir(), '.venv-tts/bin/python3');
}

function lipSyncVenvPython(): string {
  return join(sidecarRootDir(), '.venv-lipsync/bin/python3');
}

function lipSyncModelsDir(): string {
  return join(canvasRoot(), 'Models', 'TalkingHead');
}

function lipSyncWeightsReady(): boolean {
  const snapshots = join(lipSyncModelsDir(), 'hub', 'models--ampixa--talkinghead', 'snapshots');
  if (!existsSync(snapshots)) return false;
  try {
    return readdirSync(snapshots).length > 0;
  } catch {
    return false;
  }
}

function lipSyncEngineStatusPayload() {
  const supported = process.platform === 'darwin' && process.arch === 'arm64';
  return {
    supported,
    engine: 'ampixa-talkinghead',
    backend: supported ? 'coreml' : 'unavailable',
    packages_ready: existsSync(lipSyncVenvPython()),
    weights_ready: lipSyncWeightsReady(),
    neural_available: supported && existsSync(lipSyncVenvPython()) && lipSyncWeightsReady(),
    installing: lipSyncInstallJob.active,
    stage: lipSyncInstallJob.stage,
    percent: lipSyncInstallJob.percent,
    detail: lipSyncInstallJob.detail,
    cache_path: lipSyncModelsDir(),
  };
}

function coquiTtsCacheDir(): string {
  return join(homedir(), 'Library/Application Support/tts');
}

function xttsWeightsDir(): string {
  return join(coquiTtsCacheDir(), 'tts_models--multilingual--multi-dataset--xtts_v2');
}

function voiceVerifyScript(): string {
  return join(sidecarRootDir(), 'verify_xtts.py');
}

function voicePackagesReady(): boolean {
  // File check only — spawning verify_xtts.py imports torch/TTS and freezes
  // the Electron main process for many seconds on every status poll.
  return existsSync(voiceVenvPython());
}

function voiceWeightsReady(): boolean {
  const dir = xttsWeightsDir();
  if (!existsSync(dir)) return false;
  try {
    return readdirSync(dir).some(
      (name) => name.endsWith('.pth') || name === 'config.json' || name === 'model.pth',
    );
  } catch {
    return false;
  }
}

function voiceEngineStatusPayload() {
  return {
    packages_ready: voicePackagesReady(),
    weights_ready: voiceWeightsReady(),
    installing: voiceInstallJob.active,
    stage: voiceInstallJob.stage,
    percent: voiceInstallJob.percent,
    detail: voiceInstallJob.detail,
    cache_path: coquiTtsCacheDir(),
  };
}

function parseVoiceProgressLine(line: string): void {
  if (!line.startsWith('{')) return;
  try {
    const payload = JSON.parse(line) as { progress?: number; stage?: string; detail?: string };
    if (payload.progress == null) return;
    voiceInstallJob.stage = String(payload.stage ?? voiceInstallJob.stage);
    voiceInstallJob.percent = Number(payload.progress);
    voiceInstallJob.detail = String(payload.detail ?? voiceInstallJob.detail);
    broadcast('voice-engine-updated', voiceEngineStatusPayload());
  } catch {
    /* ignore non-json lines */
  }
}

async function downloadXttsWeights(): Promise<void> {
  const py = voiceVenvPython();
  const script = join(sidecarRootDir(), 'download_xtts.py');
  if (!existsSync(py) || !existsSync(script)) {
    throw new Error('Voice packages are not installed yet.');
  }
  voiceInstallJob.stage = 'weights';
  voiceInstallJob.percent = 35;
  voiceInstallJob.detail = 'Downloading XTTS v2 weights (~2 GB)';
  broadcast('voice-engine-updated', voiceEngineStatusPayload());

  await new Promise<void>((resolve, reject) => {
    const proc = spawn(py, [script], {
      cwd: sidecarRootDir(),
      stdio: ['ignore', 'pipe', 'pipe'],
      env: { ...process.env, COQUI_TOS_AGREED: '1' },
    });
    let lastError = 'XTTS download failed';
    proc.stdout?.on('data', (chunk: Buffer) => {
      for (const line of chunk.toString().split('\n')) {
        const trimmed = line.trim();
        if (!trimmed) continue;
        parseVoiceProgressLine(trimmed);
        if (trimmed.includes('"ok"')) {
          try {
            const payload = JSON.parse(trimmed) as { ok?: boolean; error?: string };
            if (payload.ok === false) lastError = payload.error ?? lastError;
          } catch {
            /* ignore */
          }
        }
      }
    });
    proc.stderr?.on('data', (chunk: Buffer) => {
      const text = chunk.toString().trim();
      if (text) voiceInstallJob.detail = text.slice(-200);
    });
    proc.on('error', (err) => reject(err));
    proc.on('close', (code) => {
      if (code === 0 && voiceWeightsReady()) resolve();
      else if (/EOF when reading a line|CPML|confirm/i.test(lastError)) {
        reject(new Error('Coqui license prompt failed. Restart the app and click Download again.'));
      } else reject(new Error(lastError));
    });
  });
}

function ffmpegBin(): string {
  try {
    return execFileSync('which', ['ffmpeg'], { encoding: 'utf8' }).trim();
  } catch {
    throw new Error('ffmpeg is not installed (brew install ffmpeg)');
  }
}

function ffprobeBin(): string {
  try {
    return execFileSync('which', ['ffprobe'], { encoding: 'utf8' }).trim();
  } catch {
    return ffmpegBin().replace(/ffmpeg$/i, 'ffprobe');
  }
}

function clipPosterPath(videoPath: string): string {
  return videoPath.replace(/\.[^.]+$/i, '.thumb.jpg');
}

function ensureClipPoster(videoPath: string): string | null {
  if (!existsSync(videoPath)) return null;
  const dest = clipPosterPath(videoPath);
  try {
    if (existsSync(dest) && statSync(dest).mtimeMs >= statSync(videoPath).mtimeMs && statSync(dest).size > 800) {
      return dest;
    }
  } catch {
    /* rebuild */
  }
  const duration = probeMediaDurationSec(videoPath) || 1.7;
  const mid = Math.max(0, Math.min(duration * 0.45, duration - 0.05));
  const result = spawnSync(
    ffmpegBin(),
    [
      '-y',
      '-ss', mid.toFixed(3),
      '-i', videoPath,
      '-frames:v', '1',
      '-q:v', '3',
      dest,
    ],
    { encoding: 'utf8', timeout: 20_000 },
  );
  if (result.status !== 0 || !existsSync(dest) || statSync(dest).size < 800) {
    try {
      if (existsSync(dest)) unlinkSync(dest);
    } catch {
      /* ignore */
    }
    return null;
  }
  return dest;
}

function probeMediaDurationSec(filePath: string): number {
  try {
    const raw = execFileSync(
      ffprobeBin(),
      ['-v', 'error', '-show_entries', 'format=duration', '-of', 'csv=p=0', filePath],
      { encoding: 'utf8', timeout: 30_000 },
    ).trim();
    const n = Number.parseFloat(raw.split('\n')[0] ?? '');
    return Number.isFinite(n) && n > 0 ? n : 0;
  } catch {
    return 0;
  }
}

/** Full Whisper passes on long files can run far longer than the old fixed 15-minute cap. */
function transcribeSidecarTimeoutMs(payload: {
  path?: string;
  model_size?: string;
  thorough?: boolean;
}): number {
  const maxMs = 3 * 60 * 60 * 1000;
  const path = payload.path?.trim() ?? '';
  const durationSec = path && existsSync(path) ? probeMediaDurationSec(path) : 0;
  const heavy = Boolean(payload.thorough)
    || payload.model_size === 'medium'
    || payload.model_size === 'large-v3';
  if (heavy) {
    const scaled = Math.max(45 * 60 * 1000, Math.round(durationSec * 4.5 * 1000));
    return Math.min(maxMs, scaled);
  }
  const scaled = Math.max(15 * 60 * 1000, Math.round(durationSec * 2 * 1000));
  return Math.min(60 * 60 * 1000, scaled);
}

function probeVideoStream(filePath: string): { codec: string; pix: string; transfer: string } {
  try {
    const raw = execFileSync(
      ffprobeBin(),
      [
        '-v', 'error',
        '-select_streams', 'v:0',
        '-show_entries', 'stream=codec_name,pix_fmt,color_transfer',
        '-of', 'csv=p=0',
        filePath,
      ],
      { encoding: 'utf8', timeout: 20_000 },
    ).trim().split('\n')[0] ?? '';
    const [codec = '', pix = '', transfer = ''] = raw.split(',').map((part) => part.trim().toLowerCase());
    return { codec, pix, transfer };
  } catch {
    return { codec: '', pix: '', transfer: '' };
  }
}

function needsH264Proxy(codec: string, pix = '', transfer = ''): boolean {
  if (!codec || !['h264', 'avc1', 'vp8', 'theora'].includes(codec)) return true;
  if (pix && pix !== 'yuv420p' && pix !== 'yuvj420p') return true;
  if (transfer && !['bt709', 'iec61966-2-1', 'smpte170m', 'bt470m', 'bt470bg', 'unknown'].includes(transfer)) {
    return true;
  }
  return false;
}

function previewProxyPath(sourcePath: string): string {
  const st = statSync(sourcePath);
  const stamp = `${sourcePath}:${st.size}:${Math.floor(st.mtimeMs)}`;
  let hash = 0;
  for (let i = 0; i < stamp.length; i += 1) hash = (hash * 31 + stamp.charCodeAt(i)) >>> 0;
  const dir = join(homedir(), 'Documents/Canvas/Generated/Video/drafts');
  mkdirSync(dir, { recursive: true });
  return join(dir, `preview-${hash.toString(16)}.mp4`);
}

function ffmpegUserError(raw: string, fallback: string): string {
  const text = (raw || '').trim();
  if (!text) return fallback;
  const skip = /^(ffmpeg version|built with|configuration:|libav|libsw|libpostproc)/i;
  const lines = text
    .split('\n')
    .map((line) => line.trim())
    .filter((line) => line && !skip.test(line) && !line.startsWith('--'));
  if (lines.length > 0) return lines.slice(-8).join(' ').slice(0, 400);
  return text.slice(-400);
}

function runFfmpeg(args: string[]): Promise<void> {
  return new Promise((resolve, reject) => {
    const child = spawn(ffmpegBin(), args);
    let err = '';
    child.stderr.on('data', (chunk) => {
      err += String(chunk);
      if (err.length > 8000) err = err.slice(-4000);
    });
    child.on('error', reject);
    child.on('close', (code) => {
      if (code === 0) resolve();
      else reject(new Error(ffmpegUserError(err, `ffmpeg exited ${code}`)));
    });
  });
}

async function ensureH264Preview(sourcePath: string, force: boolean): Promise<{ path: string; transcoded: boolean }> {
  const stream = probeVideoStream(sourcePath);
  const out = previewProxyPath(sourcePath);
  if (!force && !needsH264Proxy(stream.codec, stream.pix, stream.transfer)) {
    return { path: sourcePath, transcoded: false };
  }
  if (existsSync(out) && !force) {
    rememberPickedMedia(out);
    return { path: out, transcoded: true };
  }
  await runFfmpeg([
    '-y',
    '-i', sourcePath,
    '-map', '0:v:0',
    '-map', '0:a?',
    '-vf', 'scale=trunc(iw/2)*2:trunc(ih/2)*2',
    '-c:v', 'libx264',
    '-pix_fmt', 'yuv420p',
    '-colorspace', 'bt709',
    '-color_primaries', 'bt709',
    '-color_trc', 'bt709',
    '-preset', 'veryfast',
    '-crf', '23',
    '-c:a', 'aac',
    '-ac', '2',
    '-b:a', '128k',
    '-movflags', '+faststart',
    out,
  ]);
  rememberPickedMedia(out);
  return { path: out, transcoded: true };
}

function formatSidecarDetail(detail: unknown, status: number, raw: string): string {
  if (typeof detail === 'string' && detail.trim()) return detail.slice(0, 400);
  if (Array.isArray(detail)) {
    const parts = detail.map((item) => {
      if (item && typeof item === 'object' && 'msg' in item) return String((item as { msg: unknown }).msg);
      return JSON.stringify(item);
    });
    const joined = parts.filter(Boolean).join('; ');
    if (joined) return joined.slice(0, 400);
  }
  if (detail != null && String(detail).trim() && String(detail) !== '[object Object]') {
    return String(detail).slice(0, 400);
  }
  const clipped = raw.replace(/\s+/g, ' ').trim().slice(0, 400);
  return clipped || `HTTP ${status}`;
}

async function sidecarJson(
  path: string,
  body: unknown,
  timeoutMs = 120_000,
  externalSignal?: AbortSignal,
): Promise<Record<string, unknown>> {
  const ready = await ensureSidecarReady();
  if (!ready.ok) {
    throw new Error(ready.error || 'Sidecar unavailable');
  }
  const timeout = AbortSignal.timeout(timeoutMs);
  const signal = externalSignal
    ? AbortSignal.any([timeout, externalSignal])
    : timeout;
  const res = await net.fetch(`${SIDECAR_URL}${path}`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
    signal,
  });
  const data = (await res.json().catch(() => ({}))) as { detail?: unknown };
  if (!res.ok) {
    throw new Error(data.detail != null ? String(data.detail).slice(0, 400) : `HTTP ${res.status}`);
  }
  return data as Record<string, unknown>;
}

let transcribeAbort: AbortController | null = null;

function killDownload(modelId: string | null): void {
  if (!modelId) return;
  const proc = activeDownloads.get(modelId);
  if (proc && !proc.killed) {
    proc.kill('SIGTERM');
    activeDownloads.delete(modelId);
  }
}

async function isSidecarAlive(): Promise<boolean> {
  try {
    const res = await net.fetch(`${SIDECAR_URL}/health`, { signal: AbortSignal.timeout(1500) });
    return res.ok;
  } catch {
    return false;
  }
}

function setEngineStatus(status: typeof engineStatus, detail = ''): void {
  engineStatus = status;
  engineDetail = detail;
  broadcast('engine-status', { status, detail });
}

function killProcessOnSidecarPort(force = false): void {
  const { execSync } = require('child_process') as typeof import('child_process');
  const signal = force ? 'SIGKILL' : 'SIGTERM';
  try {
    const pids = execSync(`lsof -ti tcp:${SIDECAR_PORT}`, { encoding: 'utf8' }).trim();
    for (const pid of pids.split('\n').filter(Boolean)) {
      const n = Number(pid);
      if (!n || n === process.pid) continue;
      try {
        process.kill(n, signal);
      } catch {
        /* already gone */
      }
    }
  } catch {
    /* lsof exits 1 when nothing is listening */
  }
}

async function waitForSidecarPortFree(maxMs = 3000): Promise<boolean> {
  const { execSync } = require('child_process') as typeof import('child_process');
  const started = Date.now();
  while (Date.now() - started < maxMs) {
    try {
      execSync(`lsof -ti tcp:${SIDECAR_PORT}`, { encoding: 'utf8', stdio: 'pipe' });
      await new Promise((r) => setTimeout(r, 150));
    } catch {
      return true;
    }
  }
  return false;
}

async function recoverSidecarPort(): Promise<void> {
  killProcessOnSidecarPort(false);
  if (!(await waitForSidecarPortFree(1200))) {
    killProcessOnSidecarPort(true);
    await waitForSidecarPortFree(2000);
  }
}

function getSettingValue(key: string): string | null {
  const db = getDb();
  const result = db.select().from(settings).where(eq(settings.key, key)).get();
  return result ? result.value : null;
}

function putSettingValue(key: string, value: string): void {
  const db = getDb();
  db.insert(settings)
    .values({ key, value })
    .onConflictDoUpdate({ target: settings.key, set: { value } })
    .run();
}

const hardwareDetector = new HardwareDetectorService();
let computeRouter: ComputeRouterService;
const cloudBilling = new CloudBillingService({
  getSetting: getSettingValue,
  putSetting: putSettingValue,
  fetch: (url, init) => net.fetch(url, init),
  hourlyRate: (id) => computeRouter.getState().profiles.find((profile) => profile.id === id)?.hourlyRateUsd ?? 0,
  activeProfileId: () => computeRouter.getActiveProfileId(),
});
computeRouter = new ComputeRouterService({
  getSetting: getSettingValue,
  putSetting: putSettingValue,
  fetch: (url, init) => net.fetch(url, init),
  localSidecarUrl: SIDECAR_URL,
  ensureLocalSidecar: () => ensureSidecarReady(),
  hardware: hardwareDetector,
  billing: cloudBilling,
});

function activePassport() {
  return hardwareDetector.passportFor(computeRouter.getActiveProfile());
}

function resolveJobModel(kind: PipelineKind, modelId: string | null | undefined): string {
  return resolveModelForHardware(kind, modelId, activePassport()).modelId;
}

function computePublicState() {
  const profile = computeRouter.getActiveProfile();
  const hardware = hardwareDetector.passportFor(profile);
  return {
    ...computeRouter.getState(),
    hardware,
    advice: {
      llm: pickAutoModel('llm', hardware),
      image: pickAutoModel('image', hardware),
      video: pickAutoModel('video', hardware),
      '3d': pickAutoModel('3d', hardware),
      voice: pickAutoModel('voice', hardware),
    },
    billing: cloudBilling.getState(),
  };
}

function applyAutoModelsIfNeeded(): void {
  const hardware = activePassport();
  if (getSettingValue('compute_auto_default_v1') !== '1') {
    putSettingValue(ACTIVE_MODEL_KEY, AUTO_MODEL_ID);
    putSettingValue(ACTIVE_VIDEO_MODEL_KEY, AUTO_MODEL_ID);
    putSettingValue(ACTIVE_3D_MODEL_KEY, AUTO_MODEL_ID);
    putSettingValue('compute_auto_default_v1', '1');
    return;
  }
  const image = getSettingValue(ACTIVE_MODEL_KEY);
  if (!image || image === AUTO_MODEL_ID || !isModelCompatible(image, hardware, 'image')) {
    putSettingValue(ACTIVE_MODEL_KEY, AUTO_MODEL_ID);
  }
  const video = getSettingValue(ACTIVE_VIDEO_MODEL_KEY);
  if (!video || video === AUTO_MODEL_ID || !isModelCompatible(video, hardware, 'video')) {
    putSettingValue(ACTIVE_VIDEO_MODEL_KEY, AUTO_MODEL_ID);
  }
  const mesh = getSettingValue(ACTIVE_3D_MODEL_KEY);
  if (!mesh || mesh === AUTO_MODEL_ID || !isModelCompatible(mesh, hardware, '3d')) {
    putSettingValue(ACTIVE_3D_MODEL_KEY, AUTO_MODEL_ID);
  }
}

function fileToDataUrl(filePath: string): string | null {
  try {
    if (!filePath || !existsSync(filePath)) return null;
    const ext = extname(filePath).toLowerCase();
    const mime = ext === '.jpg' || ext === '.jpeg' ? 'image/jpeg' : ext === '.webp' ? 'image/webp' : 'image/png';
    return `data:${mime};base64,${readFileSync(filePath).toString('base64')}`;
  } catch {
    return null;
  }
}

function listReadyModels(kind: 'image' | 'video' | '3d' = 'image'): { id: string; name: string }[] {
  const db = getDb();
  const rows = db
    .select()
    .from(models)
    .all()
    .filter((m) => m.status === 'ready' && m.type === kind)
    .map((m) => ({ id: m.id, name: m.name }));
  if (kind !== 'video') return rows;
  const extra: { id: string; name: string }[] = [];
  if (hasLocalTi2v() && !rows.some((m) => m.id === TI2V_MODEL_ID)) {
    extra.push({ id: TI2V_MODEL_ID, name: 'Wan 2.2 TI2V 5B (MLX)' });
  }
  if (hasH3Endpoint() && !rows.some((m) => m.id === H3_MODEL_ID)) {
    extra.push({ id: H3_MODEL_ID, name: 'MiniMax H3 Base' });
  }
  if (hasRunwayKey() && !rows.some((m) => m.id === RUNWAY_MODEL_ID)) {
    extra.push({ id: RUNWAY_MODEL_ID, name: 'Runway Gen-4.5' });
  }
  if (hasKlingKey() && !rows.some((m) => m.id === KLING_MODEL_ID)) {
    extra.push({ id: KLING_MODEL_ID, name: 'Kling 4.0' });
  }
  if (hasSeedanceKey() && !rows.some((m) => m.id === SEEDANCE_MODEL_ID)) {
    extra.push({ id: SEEDANCE_MODEL_ID, name: 'Seedance 2.5' });
  }
  if (hasWan3Key() && !rows.some((m) => m.id === WAN3_MODEL_ID)) {
    extra.push({ id: WAN3_MODEL_ID, name: 'Wan 3.0' });
  }
  if (hasLumaKey() && !rows.some((m) => m.id === LUMA_MODEL_ID)) {
    extra.push({ id: LUMA_MODEL_ID, name: 'Luma Dream Machine' });
  }
  return extra.length ? [...extra, ...rows] : rows;
}

function resolveActiveModelId(): string | null {
  const stored = getSettingValue(ACTIVE_MODEL_KEY);
  if (!stored || stored === AUTO_MODEL_ID) return AUTO_MODEL_ID;
  const ready = listReadyModels('image');
  if (stored && ready.some((m) => m.id === stored) && isModelCompatible(stored, activePassport(), 'image')) {
    return stored;
  }
  if (ready.length === 0) return AUTO_MODEL_ID;
  putSettingValue(ACTIVE_MODEL_KEY, AUTO_MODEL_ID);
  return AUTO_MODEL_ID;
}

const RUNWAY_MODEL_ID = 'runwayml/gen4.5';
const H3_MODEL_ID = 'MiniMaxAI/MiniMax-H3';
const TI2V_MODEL_ID = 'Anes1032/Wan2.2-TI2V-5B-mlx-q8';
const KLING_MODEL_ID = 'kling-ai/kling-4.0';
const SEEDANCE_MODEL_ID = 'seedance/seedance-2.5';
const WAN3_MODEL_ID = 'alibaba/wan3.0-video';
const LUMA_MODEL_ID = 'luma/dream-machine-1.6';

function hasRunwayKey(): boolean {
  return Boolean(getSettingValue('RUNWAY_API_SECRET')?.trim());
}

function hasKlingKey(): boolean {
  return Boolean(getSettingValue('KLING_API_KEY')?.trim());
}

function hasSeedanceKey(): boolean {
  return Boolean(getSettingValue('SEEDANCE_API_KEY')?.trim() || getSettingValue('FAL_KEY')?.trim());
}

function hasWan3Key(): boolean {
  return Boolean(
    getSettingValue('DASHSCOPE_API_KEY')?.trim()
    || getSettingValue('WAN3_API_KEY')?.trim()
    || getSettingValue('QWEN_API_KEY')?.trim(),
  );
}

function hasLumaKey(): boolean {
  return Boolean(getSettingValue('LUMA_API_KEY')?.trim());
}

function hasH3Endpoint(): boolean {
  return Boolean(getSettingValue('H3_ENDPOINT')?.trim());
}

function hasLocalTi2v(): boolean {
  const dir = modelDirFor(TI2V_MODEL_ID);
  return existsSync(join(dir, 'model.safetensors'))
    && existsSync(join(dir, 't5_encoder.safetensors'))
    && existsSync(join(dir, 'vae.safetensors'));
}

function runwayModelRow() {
  return {
    id: RUNWAY_MODEL_ID,
    name: 'Runway Gen-4.5',
    type: 'video',
    path: null as string | null,
    status: 'ready',
    errorMessage: null as string | null,
    createdAt: new Date(0),
  };
}

function klingModelRow() {
  return {
    id: KLING_MODEL_ID,
    name: 'Kling 4.0',
    type: 'video',
    path: null as string | null,
    status: 'ready',
    errorMessage: null as string | null,
    createdAt: new Date(0),
  };
}

function seedanceModelRow() {
  return {
    id: SEEDANCE_MODEL_ID,
    name: 'Seedance 2.5',
    type: 'video',
    path: null as string | null,
    status: 'ready',
    errorMessage: null as string | null,
    createdAt: new Date(0),
  };
}

function wan3ModelRow() {
  return {
    id: WAN3_MODEL_ID,
    name: 'Wan 3.0',
    type: 'video',
    path: null as string | null,
    status: 'ready',
    errorMessage: null as string | null,
    createdAt: new Date(0),
  };
}

function lumaModelRow() {
  return {
    id: LUMA_MODEL_ID,
    name: 'Luma Dream Machine',
    type: 'video',
    path: null as string | null,
    status: 'ready',
    errorMessage: null as string | null,
    createdAt: new Date(0),
  };
}

function h3ModelRow() {
  return {
    id: H3_MODEL_ID,
    name: 'MiniMax H3 Base',
    type: 'video',
    path: null as string | null,
    status: 'ready',
    errorMessage: null as string | null,
    createdAt: new Date(0),
  };
}

function resolveActiveVideoModelId(): string | null {
  const ready = listReadyModels('video');
  const stored = getSettingValue(ACTIVE_VIDEO_MODEL_KEY);
  if (!stored || stored === AUTO_MODEL_ID) return AUTO_MODEL_ID;
  if (stored && !isModelCompatible(stored, activePassport(), 'video')) return AUTO_MODEL_ID;
  if (stored === RUNWAY_MODEL_ID && hasRunwayKey()) return stored;
  if (stored === H3_MODEL_ID && (ready.some((m) => m.id === H3_MODEL_ID) || hasH3Endpoint())) return stored;
  if (stored && ready.some((m) => m.id === stored)) return stored;
  return resolveVideoModelForMode('ai_video');
}

function resolveVideoModelForMode(mode: string): string | null {
  const ready = listReadyModels('video');
  const stored = getSettingValue(ACTIVE_VIDEO_MODEL_KEY);
  if (mode === 'image_animation') {
    const svd = ready.find((m) => /stable-video-diffusion|img2vid/i.test(m.id));
    return svd?.id ?? null;
  }
  if (mode === 't2v') {
    const wan = ready.find((m) => /wan/i.test(m.id) && !/ti2v|anes1032|wan3|alibaba\/wan3/i.test(m.id));
    return wan?.id ?? null;
  }
  // Prompt-driven product video: local TI2V first, then cloud keys, then H3 / Runway. SVD is animation.
  if (hasLocalTi2v()) return TI2V_MODEL_ID;
  if (stored) {
    if (stored === RUNWAY_MODEL_ID && hasRunwayKey()) return stored;
    if (stored === KLING_MODEL_ID && hasKlingKey()) return stored;
    if (stored === SEEDANCE_MODEL_ID && hasSeedanceKey()) return stored;
    if (stored === WAN3_MODEL_ID && hasWan3Key()) return stored;
    if (stored === LUMA_MODEL_ID && hasLumaKey()) return stored;
    if (stored === H3_MODEL_ID && (ready.some((m) => m.id === H3_MODEL_ID) || hasH3Endpoint())) return stored;
    if (ready.some((m) => m.id === stored) && /runway|kling|seedance|wan3|luma|dream|minimax|h3/i.test(stored)) return stored;
  }
  if (hasSeedanceKey()) return SEEDANCE_MODEL_ID;
  if (hasKlingKey()) return KLING_MODEL_ID;
  if (hasWan3Key()) return WAN3_MODEL_ID;
  if (hasLumaKey()) return LUMA_MODEL_ID;
  if (ready.some((m) => m.id === H3_MODEL_ID) || hasH3Endpoint()) return H3_MODEL_ID;
  if (hasRunwayKey()) return RUNWAY_MODEL_ID;
  return null;
}

function resolveActive3dModelId(): string | null {
  const stored = getSettingValue(ACTIVE_3D_MODEL_KEY);
  if (!stored || stored === AUTO_MODEL_ID) return AUTO_MODEL_ID;
  const ready = listReadyModels('3d');
  if (ready.length === 0) return AUTO_MODEL_ID;
  if (stored && ready.some((m) => m.id === stored)) return stored;
  const hunyuan = ready.find((m) => m.id === 'tencent/Hunyuan3D-2mini');
  const pick = hunyuan ?? ready[0];
  putSettingValue(ACTIVE_3D_MODEL_KEY, pick.id);
  return pick.id;
}

function startSidecar(): void {
  const sidecarDir = join(__dirname, '../../sidecar');
  const sidecarPath = join(sidecarDir, 'main.py');
  console.log('Starting Python Sidecar:', sidecarPath);
  setEngineStatus('starting');

  const dataRoot = canvasRoot();
  console.log('Canvas data root:', dataRoot);
  sidecarProcess = spawn('python3', ['-u', sidecarPath], {
    cwd: sidecarDir,
    env: {
      ...process.env,
      PYTHONUNBUFFERED: '1',
      ACW_CANVAS_ROOT: dataRoot,
      PYTORCH_ENABLE_MPS_FALLBACK: '1',
      PYTORCH_MPS_HIGH_WATERMARK_RATIO: '0.0',
      PYTORCH_MPS_LOW_WATERMARK_RATIO: '0.0',
    },
    stdio: 'inherit',
  });

  sidecarProcess.on('error', (err) => {
    console.error('Failed to start sidecar:', err);
    setEngineStatus('error', err.message);
  });

  sidecarProcess.on('exit', (code) => {
    sidecarProcess = null;
    if (ignoreSidecarExit) {
      ignoreSidecarExit = false;
      return;
    }
    if (engineStatus !== 'stopped') {
      console.error(`Sidecar exited with code ${code}`);
      setEngineStatus('error', `exited ${code ?? 'unknown'}`);
      // Wan/Metal can SIGABRT the Python process — bring the engine back without restarting the app.
      setTimeout(() => {
        if (engineStatus !== 'stopped') {
          void bootSidecar(45_000);
        }
      }, 1200);
    }
  });
}

async function bootSidecar(timeoutMs = 20_000): Promise<{ ok: boolean; error?: string }> {
  if (sidecarBoot) return sidecarBoot;
  sidecarBoot = (async () => {
    try {
      if (await isSidecarAlive()) {
        setEngineStatus('ready');
        return { ok: true };
      }
      if (sidecarProcess && !sidecarProcess.killed) {
        ignoreSidecarExit = true;
        sidecarProcess.kill('SIGTERM');
        sidecarProcess = null;
      }
      await recoverSidecarPort();

      startSidecar();

      const startedAt = Date.now();
      while (Date.now() - startedAt < timeoutMs) {
        if (await isSidecarAlive()) {
          setEngineStatus('ready');
          return { ok: true };
        }
        await new Promise((r) => setTimeout(r, 400));
      }

      const msg = 'Sidecar did not become ready. Check that python3 can import fastapi/uvicorn.';
      setEngineStatus('error', msg);
      return { ok: false, error: msg };
    } finally {
      sidecarBoot = null;
    }
  })();
  return sidecarBoot;
}

async function ensureSidecarReady(timeoutMs = 20_000): Promise<{ ok: boolean; error?: string }> {
  if (sidecarBoot) return sidecarBoot;
  if (await isSidecarAlive()) {
    setEngineStatus('ready');
    return { ok: true };
  }
  return bootSidecar(timeoutMs);
}

function broadcast(channel: string, ...args: any[]) {
  BrowserWindow.getAllWindows().forEach((win) => {
    win.webContents.send(channel, ...args);
  });
}

function toCacheKey(modelId: string): string {
  return modelId.replaceAll('/', '__');
}

function modelDirFor(modelId: string): string {
  return join(homedir(), 'Documents/Canvas/Models', toCacheKey(modelId));
}

function modelsRootDir(): string {
  return join(homedir(), 'Documents/Canvas/Models');
}

function dirSizeBytes(dir: string): number {
  if (!existsSync(dir)) return 0;
  let total = 0;
  for (const name of readdirSync(dir)) {
    const filePath = join(dir, name);
    try {
      const st = statSync(filePath);
      if (st.isDirectory()) total += dirSizeBytes(filePath);
      else total += st.size;
    } catch {
      // skip unreadable
    }
  }
  return total;
}

function getStudioResourcesSnapshot() {
  const modelsDir = modelsRootDir();
  if (!existsSync(modelsDir)) mkdirSync(modelsDir, { recursive: true });
  let diskFree = 0;
  let diskTotal = 0;
  try {
    const fsStats = statfsSync(modelsDir);
    diskFree = fsStats.bavail * fsStats.bsize;
    diskTotal = fsStats.blocks * fsStats.bsize;
  } catch {
    // leave zeros
  }
  return {
    ram_total: totalmem(),
    ram_free: freemem(),
    disk_total: diskTotal,
    disk_free: diskFree,
    models_dir: modelsDir,
  };
}

async function unloadFromSidecar(modelId: string): Promise<{ unloaded: boolean; reason?: string }> {
  const row = getDb().select().from(models).where(eq(models.id, modelId)).get();
  if (row?.type === '3d') {
    try {
      const res = await net.fetch(`${SIDECAR_URL}/api/3d/unload`, {
        method: 'POST',
        signal: AbortSignal.timeout(180_000),
      });
      if (!res.ok) return { unloaded: false, reason: `http-${res.status}` };
      const body = (await res.json()) as { unloaded?: boolean };
      return { unloaded: Boolean(body.unloaded), reason: undefined };
    } catch (e) {
      console.warn('unload 3d sidecar:', e);
      return { unloaded: false, reason: 'sidecar-unavailable' };
    }
  }
  const raw = (modelId || '').trim();
  const cacheKey = raw.startsWith('ollama:') ? raw : toCacheKey(raw);
  try {
    const res = await net.fetch(`${SIDECAR_URL}/api/models/unload`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ model_id: raw, cache_key: cacheKey }),
      signal: AbortSignal.timeout(180_000),
    });
    if (!res.ok) {
      console.warn(`unload-model: sidecar returned ${res.status} for ${cacheKey}`);
      return { unloaded: false, reason: `http-${res.status}` };
    }
    const body = (await res.json()) as { unloaded?: boolean; reason?: string; loaded?: string[] };
    const loaded = body.loaded ?? [];
    const gone = !loaded.includes(cacheKey);
    return { unloaded: Boolean(body.unloaded) || gone, reason: body.reason };
  } catch (e) {
    console.warn(`unload-model: could not unload ${cacheKey} from sidecar memory:`, e);
    return { unloaded: false, reason: 'sidecar-unavailable' };
  }
}

const pickedMediaPaths = new Set<string>();

const AUDIO_EXTS = new Set([
  '.wav', '.mp3', '.flac', '.m4a', '.aac',
  '.ogg', '.oga', '.opus', '.webm',
  '.wma', '.aiff', '.aif', '.caf',
]);

const MEDIA_EXTS = new Set([
  '.mp4', '.mov', '.m4v', '.webm', '.mkv',
  '.png', '.jpg', '.jpeg', '.webp',
  ...AUDIO_EXTS,
]);

function audioLibraryDir(): string {
  return join(homedir(), 'Documents/Canvas/Generated/Audio');
}

function ytDlpBin(): string | null {
  const candidates = [
    '/opt/homebrew/bin/yt-dlp',
    '/usr/local/bin/yt-dlp',
    join(homedir(), '.local/bin/yt-dlp'),
  ];
  for (const candidate of candidates) {
    if (existsSync(candidate)) return candidate;
  }
  try {
    const found = execFileSync('which', ['yt-dlp'], { encoding: 'utf8' }).trim();
    return found || null;
  } catch {
    return null;
  }
}

function youtubeVideoId(raw: string): string | null {
  let url: URL;
  try {
    url = new URL(raw.trim());
  } catch {
    return null;
  }
  const host = url.hostname.replace(/^www\./, '').toLowerCase();
  let id = '';
  if (host === 'youtu.be') id = url.pathname.split('/').filter(Boolean)[0] || '';
  else if (
    host === 'youtube.com'
    || host === 'm.youtube.com'
    || host === 'music.youtube.com'
    || host === 'youtube-nocookie.com'
  ) {
    if (url.pathname === '/watch') id = url.searchParams.get('v') || '';
    else {
      const match = url.pathname.match(/^\/(?:shorts|embed|live|v)\/([^/?]+)/);
      id = match?.[1] || '';
    }
  }
  return /^[A-Za-z0-9_-]{6,20}$/.test(id) ? id : null;
}

function youtubeDir(): string {
  return join(audioLibraryDir(), 'youtube');
}

function currentYoutubeDownloadDir(): string {
  const stored = getSettingValue(YOUTUBE_DOWNLOAD_DIR_KEY);
  if (stored) {
    try {
      return assertDownloadDir(stored);
    } catch {
      /* a stale setting falls back to the visible default */
    }
  }
  return defaultYoutubeDownloadDir(homedir());
}

function youtubePoster(dir: string, id: string): string | null {
  const named = ['.jpg', '.jpeg', '.webp', '.png'].map((ext) => join(dir, `${id}${ext}`));
  for (const candidate of named) {
    if (existsSync(candidate) && statSync(candidate).size > 800) return candidate;
  }
  try {
    const found = readdirSync(dir).find((name) => (
      name.startsWith(`${id}.`) && /\.(jpe?g|webp|png)$/i.test(name)
    ));
    if (found) {
      const candidate = join(dir, found);
      if (statSync(candidate).size > 800) return candidate;
    }
  } catch {
    /* ignore */
  }
  return null;
}

function readYoutubeImport(dir: string, id: string): { path: string; title: string; poster: string | null } | null {
  const metaPath = join(dir, `${id}.json`);
  if (!existsSync(metaPath)) return null;
  try {
    const meta = JSON.parse(readFileSync(metaPath, 'utf8')) as { path?: string; title?: string; poster?: string | null };
    if (!meta.path || !existsSync(meta.path)) return null;
    return {
      path: meta.path,
      title: meta.title || id,
      poster: meta.poster && existsSync(meta.poster) ? meta.poster : youtubePoster(dir, id),
    };
  } catch {
    return null;
  }
}

function explainYoutubeError(detail: string): string {
  const text = detail.replace(/\s+/g, ' ');
  if (/legal complaint|not available on this country/i.test(text)) {
    return tr('Этот ролик в вашей стране недоступен: на него жалоба. Скачать его нельзя.', 'This video is unavailable in your country because of a legal complaint and cannot be downloaded.');
  }
  if (/private video/i.test(text)) {
    return tr('Ролик закрытый. YouTube его не отдаёт.', 'This video is private. YouTube will not provide it.');
  }
  if (/been removed|has been terminated|video unavailable/i.test(text) && /copyright|terminated/i.test(text)) {
    return tr('Ролик снят. Скачать нечего.', 'This video was removed. There is nothing to download.');
  }
  if (/sign in to confirm your age|age-restricted|confirm you.?re not a bot/i.test(text)) {
    return tr('YouTube просит вход или подтверждение возраста. Такой ролик отсюда не берётся.', 'YouTube requires sign-in or age confirmation. This video cannot be downloaded here.');
  }
  if (/video unavailable/i.test(text)) {
    return tr('YouTube не отдал этот ролик. Он закрыт, удалён или недоступен в вашей стране.', 'YouTube did not provide this video. It is private, removed, or unavailable in your country.');
  }
  const line = (text.split('ERROR:').pop() || text).trim();
  return line.replace(/^\[youtube\]\s+\S+:\s*/, '').slice(0, 240);
}

async function youtubeBlockReason(bin: string, id: string): Promise<string> {
  try {
    await runYtDlp(bin, [
      '--skip-download',
      '--no-playlist',
      '--no-warnings',
      '--extractor-args', 'youtube:player_client=android,ios,tv,mweb',
      `https://www.youtube.com/watch?v=${id}`,
    ]);
  } catch (error) {
    return error instanceof Error ? error.message : String(error);
  }
  return '';
}

function runYtDlp(bin: string, args: string[], timeoutMs = 15 * 60 * 1000): Promise<string> {
  return new Promise((resolveOut, reject) => {
    const child = spawn(bin, args, { stdio: ['ignore', 'pipe', 'pipe'] });
    let out = '';
    let err = '';
    const timer = setTimeout(() => {
      child.kill('SIGTERM');
      reject(new Error(tr('Загрузка с YouTube заняла слишком много времени', 'The YouTube download took too long')));
    }, timeoutMs);
    child.stdout.on('data', (chunk) => { out += String(chunk); });
    child.stderr.on('data', (chunk) => { err += String(chunk); });
    child.on('error', (error) => {
      clearTimeout(timer);
      reject(error);
    });
    child.on('close', (code) => {
      clearTimeout(timer);
      if (code === 0) resolveOut(out);
      else reject(new Error((err || out || `yt-dlp ${code}`).trim().slice(-500)));
    });
  });
}

function isAudioExtension(filePath: string): boolean {
  return AUDIO_EXTS.has(extname(filePath).toLowerCase());
}

function isInsideDir(filePath: string, dir: string): boolean {
  const file = resolve(filePath);
  const root = resolve(dir);
  return file === root || file.startsWith(root.endsWith(sep) ? root : root + sep);
}

function uniqueLibraryDest(fileName: string): string {
  const dir = audioLibraryDir();
  mkdirSync(dir, { recursive: true });
  const ext = extname(fileName).toLowerCase() || '.wav';
  const stem = basename(fileName, extname(fileName)).replace(/[^a-zA-Z0-9._-]+/g, '-').slice(0, 80) || 'audio';
  let dest = join(dir, `${stem}${ext}`);
  let n = 2;
  while (existsSync(dest)) {
    dest = join(dir, `${stem}-${n}${ext}`);
    n += 1;
  }
  return dest;
}

const TRANSCODE_AUDIO_EXTS = new Set(['.ogg', '.oga', '.opus', '.wma', '.webm']);

function transcodeAudioToWav(src: string, dest: string): void {
  const result = spawnSync(
    ffmpegBin(),
    ['-y', '-i', src, '-vn', '-ac', '2', '-ar', '48000', '-c:a', 'pcm_s16le', dest],
    { encoding: 'utf8' },
  );
  if (result.status !== 0 || !existsSync(dest)) {
    throw new Error(ffmpegUserError(result.stderr || result.stdout || '', 'ffmpeg could not convert this audio'));
  }
}

function importAudioIntoLibrary(src: string): string | null {
  const resolved = resolve(src);
  if (!existsSync(resolved) || !statSync(resolved).isFile() || !isAudioExtension(resolved)) {
    return null;
  }
  const dir = audioLibraryDir();
  mkdirSync(dir, { recursive: true });
  const ext = extname(resolved).toLowerCase();
  const stem = basename(resolved, extname(resolved));
  const shouldWav = TRANSCODE_AUDIO_EXTS.has(ext);
  if (isInsideDir(resolved, dir) && !shouldWav) {
    return rememberPickedMedia(resolved);
  }
  const tagged = /^(mic|system|capture|tts|vo|fit|voiceover|import)-/i.test(stem)
    ? stem
    : `import-${stem}`;
  if (shouldWav) {
    const dest = uniqueLibraryDest(`${isInsideDir(resolved, dir) ? stem : tagged}.wav`);
    try {
      transcodeAudioToWav(resolved, dest);
      if (isInsideDir(resolved, dir) && dest !== resolved) {
        try {
          unlinkSync(resolved);
        } catch {
          /* keep original copy if delete fails */
        }
        pickedMediaPaths.delete(resolved);
      }
      return rememberPickedMedia(dest);
    } catch {
      if (isInsideDir(resolved, dir)) return rememberPickedMedia(resolved);
      const copied = uniqueLibraryDest(`${tagged}.wav`);
      copyFileSync(resolved, copied);
      return rememberPickedMedia(copied);
    }
  }
  const dest = uniqueLibraryDest(`${tagged}${ext}`);
  copyFileSync(resolved, dest);
  return rememberPickedMedia(dest);
}

const VIDEO_EXTS = new Set(['.mp4', '.mov', '.m4v', '.webm', '.mkv']);

function pickedMediaStorePath(): string {
  return join(app.getPath('userData'), 'picked-media.json');
}

function loadPickedMedia(): void {
  try {
    const raw = JSON.parse(readFileSync(pickedMediaStorePath(), 'utf8')) as unknown;
    if (!Array.isArray(raw)) return;
    for (const item of raw) {
      if (typeof item !== 'string') continue;
      const resolved = resolve(item);
      if (existsSync(resolved)) pickedMediaPaths.add(resolved);
    }
  } catch {
    /* first run */
  }
}

function persistPickedMedia(): void {
  try {
    mkdirSync(app.getPath('userData'), { recursive: true });
    writeFileSync(pickedMediaStorePath(), JSON.stringify([...pickedMediaPaths].slice(-500)));
  } catch {
    /* ignore */
  }
}

function rememberPickedMedia(filePath: string | null): string | null {
  if (!filePath) return null;
  const resolved = resolve(filePath);
  if (!existsSync(resolved)) return null;
  const ext = extname(resolved).toLowerCase();
  if (!MEDIA_EXTS.has(ext)) return null;
  if (!pickedMediaPaths.has(resolved)) {
    pickedMediaPaths.add(resolved);
    persistPickedMedia();
  }
  return resolved;
}

function isUnderDir(filePath: string, dir: string): boolean {
  const base = resolve(dir);
  return filePath === base || filePath.startsWith(`${base}/`);
}

function resolveAllowedVideoFile(sourcePath: string): string | null {
  const ext = extname(sourcePath).toLowerCase();
  if (!VIDEO_EXTS.has(ext)) return null;
  if (!sourcePath || !existsSync(sourcePath)) return null;
  const resolved = resolve(sourcePath);
  if (pickedMediaPaths.has(resolved)) return resolved;
  const allowed = [
    join(app.getPath('userData'), 'video-drafts'),
    join(homedir(), 'Library/Application Support/canvas/video-drafts'),
    join(homedir(), 'Documents/Canvas/Generated/Video'),
  ];
  const ok = allowed.some((dir) => isUnderDir(resolved, dir));
  return ok ? resolved : null;
}

function resolveAllowedMediaFile(sourcePath: string): string | null {
  if (!sourcePath) return null;
  const ext = extname(sourcePath).toLowerCase();
  if (!MEDIA_EXTS.has(ext)) return null;
  if (!existsSync(sourcePath)) return null;
  const resolved = resolve(sourcePath);
  if (pickedMediaPaths.has(resolved)) return resolved;
  if (isUnderDir(resolved, join(homedir(), 'Documents/Canvas'))) return resolved;
  if (isUnderDir(resolved, join(app.getPath('userData'), 'video-drafts'))) return resolved;
  if (isUnderDir(resolved, join(homedir(), 'Library/Application Support/canvas/video-drafts'))) return resolved;
  return resolveAllowedVideoFile(sourcePath);
}

function resolveAllowedMeshFile(sourcePath: string): string | null {
  const ext = extname(sourcePath).toLowerCase();
  if (ext !== '.glb' && ext !== '.obj') return null;
  if (!sourcePath || !existsSync(sourcePath)) return null;
  const allowed = [
    join(app.getPath('userData'), 'mesh-drafts'),
    join(homedir(), 'Library/Application Support/canvas/mesh-drafts'),
    join(homedir(), 'Documents/Canvas/Generated/3D'),
  ];
  const resolved = resolve(sourcePath);
  const ok = allowed.some((dir) => {
    const base = resolve(dir);
    return resolved === base || resolved.startsWith(`${base}/`);
  });
  return ok ? resolved : null;
}

function setupIpc() {
  loadPickedMedia();
  ipcMain.handle('get-models', async () => {
    const db = getDb();
    const rows = db.select().from(models).all();
    const injected = [];
    if (hasLocalTi2v() && !rows.some((row) => row.id === TI2V_MODEL_ID)) {
      injected.push({
        id: TI2V_MODEL_ID,
        name: 'Wan 2.2 TI2V 5B (MLX)',
        type: 'video',
        path: modelDirFor(TI2V_MODEL_ID),
        status: 'ready',
        errorMessage: null as string | null,
        createdAt: new Date(0),
      });
    }
    if (hasH3Endpoint() && !rows.some((row) => row.id === H3_MODEL_ID)) {
      injected.push(h3ModelRow());
    }
    if (hasRunwayKey() && !rows.some((row) => row.id === RUNWAY_MODEL_ID)) {
      injected.push(runwayModelRow());
    }
    if (hasKlingKey() && !rows.some((row) => row.id === KLING_MODEL_ID)) {
      injected.push(klingModelRow());
    }
    if (hasSeedanceKey() && !rows.some((row) => row.id === SEEDANCE_MODEL_ID)) {
      injected.push(seedanceModelRow());
    }
    if (hasWan3Key() && !rows.some((row) => row.id === WAN3_MODEL_ID)) {
      injected.push(wan3ModelRow());
    }
    if (hasLumaKey() && !rows.some((row) => row.id === LUMA_MODEL_ID)) {
      injected.push(lumaModelRow());
    }
    return injected.length ? [...injected, ...rows] : rows;
  });

  ipcMain.handle('get-studio-resources', async () => getStudioResourcesSnapshot());

  ipcMain.handle('get-model-disk-usage', async () => {
    const db = getDb();
    const rows = db.select().from(models).all();
    const usage: Record<string, number> = {};
    for (const row of rows) {
      usage[row.id] = dirSizeBytes(modelDirFor(row.id));
    }
    if (hasLocalTi2v() && usage[TI2V_MODEL_ID] == null) {
      usage[TI2V_MODEL_ID] = dirSizeBytes(modelDirFor(TI2V_MODEL_ID));
    }
    return usage;
  });

  ipcMain.handle('get-loaded-models', async () => {
    try {
      const res = await net.fetch(`${SIDECAR_URL}/api/models/loaded`, {
        signal: AbortSignal.timeout(3000),
      });
      if (!res.ok) return [];
      const body = (await res.json()) as { loaded?: string[] };
      return body.loaded ?? [];
    } catch {
      return [];
    }
  });

  ipcMain.handle('compute-get-state', async () => computePublicState());
  ipcMain.handle('compute-set-profile', async (_, id: string) => {
    computeRouter.setActiveProfile(id);
    if (id !== 'local') {
      await computeRouter.ping(id).catch(() => null);
      await cloudBilling.verifyAccount(isComputeProfileId(id) ? id : undefined).catch(() => null);
    }
    applyAutoModelsIfNeeded();
    broadcast('models-updated');
    return computePublicState();
  });
  ipcMain.handle('compute-update-profile', async (_, payload: {
    id: string;
    endpoint?: string;
    llmEndpoint?: string;
    comfyEndpoint?: string;
    hourlyRateUsd?: number;
    apiKey?: string;
    provider?: string;
    billingKey?: string;
  }) => {
    computeRouter.updateProfile(payload.id, payload);
    if (isComputeProfileId(payload.id) && payload.id !== 'local') {
      if (payload.provider) cloudBilling.setProvider(payload.id, payload.provider);
      if (typeof payload.billingKey === 'string') cloudBilling.saveBillingKey(payload.id, payload.billingKey);
    }
    return computePublicState();
  });
  ipcMain.handle('compute-ping', async (_, id?: string) => {
    const result = await computeRouter.ping(id);
    if (id && id !== 'local') {
      await cloudBilling.verifyAccount(isComputeProfileId(id) ? id : undefined).catch(() => null);
    } else if (!id && computeRouter.getActiveProfileId() !== 'local') {
      await cloudBilling.verifyAccount(computeRouter.getActiveProfileId()).catch(() => null);
    }
    return result;
  });
  ipcMain.handle('hardware-refresh', async () => {
    hardwareDetector.scanLocal();
    if (computeRouter.getActiveProfileId() !== 'local') {
      await computeRouter.ping().catch(() => null);
    }
    applyAutoModelsIfNeeded();
    return computePublicState();
  });
  ipcMain.handle('hardware-download-pack', async () => {
    const pack = recommendedPack(activePassport());
    const started: string[] = [];
    for (const item of pack) {
      if (item.type === 'llm') {
        started.push(item.id);
        continue;
      }
      if (item.type === 'voice') {
        started.push(item.id);
        continue;
      }
      setupDownload(getDb(), { id: item.id, name: item.name, type: item.type });
      started.push(item.id);
    }
    return { ok: true, models: started, pack };
  });
  ipcMain.handle('billing-verify', async (_, profileId?: string) => {
    await cloudBilling.verifyAccount(isComputeProfileId(profileId) ? profileId : undefined);
    return computePublicState();
  });
  ipcMain.handle('billing-sync', async () => {
    await cloudBilling.syncBalance();
    return computePublicState();
  });
  ipcMain.handle('open-external-url', async (_, url: string) => {
    if (!/^https:\/\//i.test(url)) return false;
    await shell.openExternal(url);
    return true;
  });
  ipcMain.handle('billing-provider-url', async (_, provider: string) => {
    return isCloudProviderId(provider) ? PROVIDER_KEY_URLS[provider] : null;
  });
  ipcMain.handle('compute-compare', async (_, payload?: { kind?: string; modelId?: string }) => {
    const kind = payload?.kind === 'video' || payload?.kind === '3d' || payload?.kind === 'llm' || payload?.kind === 'voice'
      ? payload.kind
      : 'image';
    return computeRouter.compare(kind, payload?.modelId);
  });

  ipcMain.handle('get-engine-status', async () => {
    if (engineStatus !== 'ready' && (await isSidecarAlive())) {
      setEngineStatus('ready');
    } else if (engineStatus === 'ready' && !(await isSidecarAlive())) {
      setEngineStatus('error', 'health timeout');
    }
    return { status: engineStatus, detail: engineDetail };
  });

  ipcMain.handle('restart-engine', async () => {
    if (sidecarProcess && !sidecarProcess.killed) {
      ignoreSidecarExit = true;
      sidecarProcess.kill('SIGTERM');
      sidecarProcess = null;
    }
    sidecarBoot = null;
    setEngineStatus('starting');
    await recoverSidecarPort();
    return bootSidecar(45_000);
  });

  ipcMain.handle('get-runtime-status', async () => {
    const ram = getStudioResourcesSnapshot();
    const base = {
      job: {
        active: false,
        kind: '',
        stage: 'idle',
        percent: 0,
        detail: '',
        model_id: '',
        elapsed_sec: 0,
        error: null as string | null,
      },
      loaded: [] as string[],
      memory: { sidecar_rss_bytes: 0, mps_allocated_bytes: 0 },
      busy: false,
      ram_total: ram.ram_total,
      ram_free: ram.ram_free,
      ram_available: ram.ram_free,
      ram_used: Math.max(0, ram.ram_total - ram.ram_free),
      ram_percent: ram.ram_total > 0 ? Math.round(((ram.ram_total - ram.ram_free) / ram.ram_total) * 1000) / 10 : 0,
      engine: engineStatus,
    };
    if (!(await isSidecarAlive())) {
      return { ...base, engine: engineStatus === 'ready' ? 'error' : engineStatus };
    }
    try {
      const res = await net.fetch(`${SIDECAR_URL}/api/runtime/status`, {
        signal: AbortSignal.timeout(2500),
      });
      if (!res.ok) return base;
      const body = (await res.json()) as {
        job?: typeof base.job;
        loaded?: string[];
        memory?: {
          sidecar_rss_bytes?: number;
          mps_allocated_bytes?: number;
          ram_total?: number;
          ram_available?: number;
          ram_used?: number;
          ram_percent?: number;
        };
        busy?: boolean;
        ram_total?: number;
        ram_available?: number;
        ram_used?: number;
        ram_percent?: number;
        video_backend?: {
          id: string;
          state: string;
          installed: boolean;
          approx_bytes: number;
        };
      };
      const ramTotal = body.ram_total || body.memory?.ram_total || base.ram_total;
      const ramAvailable = body.ram_available || body.memory?.ram_available || base.ram_available;
      const ramUsed = body.ram_used || body.memory?.ram_used || Math.max(0, ramTotal - ramAvailable);
      return {
        ...base,
        job: { ...base.job, ...(body.job ?? {}) },
        loaded: body.loaded ?? [],
        memory: {
          sidecar_rss_bytes: body.memory?.sidecar_rss_bytes ?? 0,
          mps_allocated_bytes: body.memory?.mps_allocated_bytes ?? 0,
        },
        busy: Boolean(body.busy),
        ram_total: ramTotal,
        ram_free: ramAvailable,
        ram_available: ramAvailable,
        ram_used: ramUsed,
        ram_percent: body.ram_percent || body.memory?.ram_percent || (ramTotal > 0 ? (ramUsed / ramTotal) * 100 : 0),
        video_backend: body.video_backend,
      };
    } catch {
      return base;
    }
  });

  ipcMain.handle('cancel-runtime-job', async () => {
    try {
      const res = await net.fetch(`${SIDECAR_URL}/api/runtime/cancel`, {
        method: 'POST',
        signal: AbortSignal.timeout(4000),
      });
      return { ok: res.ok };
    } catch {
      return { ok: false };
    }
  });

  ipcMain.handle('unload-all-models', async () => {
    try {
      const res = await net.fetch(`${SIDECAR_URL}/api/models/unload-all`, {
        method: 'POST',
        signal: AbortSignal.timeout(180_000),
      });
      const body = (await res.json().catch(() => ({}))) as { unloaded?: number; detail?: string };
      if (!res.ok) {
        return { ok: false, reason: body.detail ? String(body.detail) : `http-${res.status}` };
      }
      broadcast('models-updated');
      return { ok: true, unloaded: body.unloaded ?? 0 };
    } catch {
      return { ok: false, reason: 'sidecar-unavailable' };
    }
  });

  ipcMain.handle('unload-model', async (_, modelId: string) => {
    const result = await unloadFromSidecar(modelId);
    broadcast('models-updated');
    return result;
  });

  ipcMain.handle('get-active-model', async () => resolveActiveModelId());

  ipcMain.handle('set-active-model', async (_, modelId: string) => {
    if (modelId === AUTO_MODEL_ID) {
      putSettingValue(ACTIVE_MODEL_KEY, AUTO_MODEL_ID);
      broadcast('models-updated');
      return true;
    }
    const ready = listReadyModels('image');
    if (!ready.some((m) => m.id === modelId)) {
      throw new Error('Model is not installed');
    }
    putSettingValue(ACTIVE_MODEL_KEY, modelId);
    broadcast('models-updated');
    return true;
  });

  ipcMain.handle('get-active-3d-model', async () => resolveActive3dModelId());

  ipcMain.handle('set-active-3d-model', async (_, modelId: string) => {
    if (modelId === AUTO_MODEL_ID) {
      putSettingValue(ACTIVE_3D_MODEL_KEY, AUTO_MODEL_ID);
      broadcast('models-updated');
      return true;
    }
    const ready = listReadyModels('3d');
    if (!ready.some((m) => m.id === modelId)) {
      throw new Error('Model is not installed');
    }
    putSettingValue(ACTIVE_3D_MODEL_KEY, modelId);
    broadcast('models-updated');
    return true;
  });

  ipcMain.handle('get-active-video-model', async () => resolveActiveVideoModelId());

  ipcMain.handle('set-active-video-model', async (_, modelId: string) => {
    const id = (modelId || '').trim();
    if (!id) {
      putSettingValue(ACTIVE_VIDEO_MODEL_KEY, '');
      broadcast('models-updated');
      return true;
    }
    if (id === AUTO_MODEL_ID) {
      putSettingValue(ACTIVE_VIDEO_MODEL_KEY, AUTO_MODEL_ID);
      broadcast('models-updated');
      return true;
    }
    if (id === RUNWAY_MODEL_ID && hasRunwayKey()) {
      putSettingValue(ACTIVE_VIDEO_MODEL_KEY, id);
      broadcast('models-updated');
      return true;
    }
    if (id === H3_MODEL_ID && (hasH3Endpoint() || listReadyModels('video').some((m) => m.id === id))) {
      putSettingValue(ACTIVE_VIDEO_MODEL_KEY, id);
      broadcast('models-updated');
      return true;
    }
    const ready = listReadyModels('video');
    if (!ready.some((m) => m.id === id)) {
      throw new Error('Model is not installed');
    }
    putSettingValue(ACTIVE_VIDEO_MODEL_KEY, id);
    broadcast('models-updated');
    return true;
  });

  ipcMain.handle('generate-video', async (_, payload: {
    prompt: string;
    spoken_line?: string;
    speaker_path?: string;
    format: string;
    duration_sec?: number;
    model_id?: string;
    image_path?: string;
    image_base64?: string;
    mode?: string;
    num_frames?: number;
    shot_index?: number;
    shot_total?: number;
    seed?: number;
    segments?: { prompt: string; seconds: number }[];
  }) => {
    const cloudProfile = computeRouter.getActiveProfile();
    if (cloudProfile.local) {
      const ready = await ensureSidecarReady();
      if (!ready.ok) {
        throw new Error(ready.error || 'Sidecar unavailable');
      }
    }
    const mode = (payload.mode || 'ai_video').trim() || 'ai_video';
    const requestedVideo = payload.model_id || resolveActiveVideoModelId() || resolveVideoModelForMode(mode);
    const modelId = (mode === 'image_animation' || mode === 't2v' || mode === 'character_replacement')
      ? (requestedVideo && requestedVideo !== AUTO_MODEL_ID ? requestedVideo : resolveVideoModelForMode(mode))
      : (resolveJobModel('video', requestedVideo)
        || resolveVideoModelForMode(mode)
        || (!cloudProfile.local ? resolveJobModel('video', AUTO_MODEL_ID) : null));
    if (!modelId) {
      if (mode === 'image_animation') {
        throw new Error(
          'VIDEO_CAPABILITY_UNSUPPORTED: No SVD model is installed. Studio → Video → SVD XT for short image animation only.',
        );
      }
      throw new Error(
        'VIDEO_CAPABILITY_UNSUPPORTED: No prompt-driven image-to-video provider. SVD cannot do this. Install Wan 2.2 TI2V-5B (Studio → Video) or add a Runway API key / MiniMax H3 endpoint.',
      );
    }
    const useH3 = /minimax|h3/i.test(modelId);
    const useRunway = /runway/i.test(modelId);
    const useKling = /kling/i.test(modelId);
    const useSeedance = /seedance/i.test(modelId);
    const useWan3 = /wan3|wan-3|alibaba\/wan3/i.test(modelId);
    const useLuma = /luma|dream/i.test(modelId);
    const useTi2v = /ti2v|anes1032/i.test(modelId);
    const useLtx = /ltx/i.test(modelId);
    const useCogVideo = /cogvideo/i.test(modelId);
    const useHunyuan = /hunyuan/i.test(modelId);
    const useWan = /wan/i.test(modelId) && !useTi2v && !useWan3 && !/animate/i.test(modelId);
    const useSvd = /stable-video-diffusion|img2vid|svd/i.test(modelId) && !useTi2v;

    let apiSecret = '';
    if (useRunway) apiSecret = getSettingValue('RUNWAY_API_SECRET')?.trim() || '';
    else if (useKling) apiSecret = getSettingValue('KLING_API_KEY')?.trim() || '';
    else if (useSeedance) apiSecret = getSettingValue('SEEDANCE_API_KEY')?.trim() || getSettingValue('FAL_KEY')?.trim() || '';
    else if (useWan3) {
      apiSecret = getSettingValue('DASHSCOPE_API_KEY')?.trim()
        || getSettingValue('WAN3_API_KEY')?.trim()
        || getSettingValue('QWEN_API_KEY')?.trim()
        || '';
    }
    else if (useLuma) apiSecret = getSettingValue('LUMA_API_KEY')?.trim() || '';

    const h3Endpoint = useH3 ? (getSettingValue('H3_ENDPOINT')?.trim() || '') : '';
    if (mode === 'ai_video' && useSvd) {
      throw new Error(
        'VIDEO_CAPABILITY_UNSUPPORTED: SVD is image animation, not AI video. It ignores the motion prompt.',
      );
    }
    if (mode === 'ai_video' && useWan) {
      throw new Error(
        'VIDEO_CAPABILITY_UNSUPPORTED: Wan 2.1 T2V is text-to-video and will not keep this product photo. Use Wan 2.2 TI2V, Wan 3.0, Runway, or H3.',
      );
    }
    if (useRunway && !apiSecret) {
      throw new Error('VIDEO_CAPABILITY_UNSUPPORTED: Runway API key is missing. Set it in Settings.');
    }
    if (useKling && !apiSecret) {
      throw new Error('VIDEO_CAPABILITY_UNSUPPORTED: Kling API key is missing. Set it in Settings.');
    }
    if (useSeedance && !apiSecret) {
      throw new Error('VIDEO_CAPABILITY_UNSUPPORTED: Seedance/fal.ai API key is missing. Set it in Settings.');
    }
    if (useWan3 && !apiSecret) {
      throw new Error('VIDEO_CAPABILITY_UNSUPPORTED: DashScope / Qwen Cloud API key is missing. Set DASHSCOPE_API_KEY in Settings.');
    }
    if (useLuma && !apiSecret) {
      throw new Error('VIDEO_CAPABILITY_UNSUPPORTED: Luma API key is missing. Set it in Settings.');
    }
    const useAnimate = /animate/i.test(modelId) && /wan/i.test(modelId);
    if (useAnimate) {
      throw new Error(
        'VIDEO_CAPABILITY_UNSUPPORTED: Wan 2.2 Animate is character replacement, not image-to-video. Use Create → Character replacement.',
      );
    }
    if (!useH3 && !useRunway && !useKling && !useSeedance && !useWan3 && !useLuma && !useWan && !useSvd && !useTi2v && !useLtx && !useCogVideo && !useHunyuan) {
      throw new Error('VIDEO_CAPABILITY_UNSUPPORTED: Unknown video provider.');
    }
    if (!useWan && !payload.image_path && !payload.image_base64) {
      throw new Error('IMAGE_REQUIRED');
    }
    let durationSec = payload.duration_sec ?? 5;
    let numFrames: number | null = payload.num_frames ?? null;
    let preparedSpeechPath = '';
    let speechSec = 0;
    const spoken = payload.spoken_line?.trim() || '';
    if (spoken && useTi2v && !payload.segments?.length) {
      try {
        const language = /[а-яё]/i.test(spoken) ? 'ru' : 'en';
        const speech = await sidecarJson('/api/audio/tts', {
          text: spoken,
          language,
          speaker_path: payload.speaker_path || undefined,
        }, 10 * 60 * 1000);
        preparedSpeechPath = typeof speech.file_path === 'string' ? speech.file_path : '';
        speechSec = Number(speech.duration_sec);
        if (preparedSpeechPath && Number.isFinite(speechSec) && speechSec > 0) {
          const plan = await sidecarJson('/api/intelligence/plan', {
            pipeline: 'talking_head',
            speech_sec: speechSec,
          }, 30_000) as { video_duration_sec?: number; num_frames?: number };
          if (Number(plan.video_duration_sec) > 0) durationSec = Number(plan.video_duration_sec);
          if (Number(plan.num_frames) > 0) numFrames = Number(plan.num_frames);
        }
      } catch {
        preparedSpeechPath = '';
      }
    }
    const videoBody = {
      prompt: payload.prompt,
      format: payload.format,
      duration_sec: durationSec,
      model_id: modelId,
      image_path: cloudProfile.local ? (payload.image_path || null) : null,
      image_base64: payload.image_base64 || (payload.image_path ? fileToDataUrl(payload.image_path) : null),
      api_secret: apiSecret || null,
      h3_endpoint: h3Endpoint || null,
      mode,
      num_frames: numFrames,
      shot_index: payload.shot_index ?? null,
      shot_total: payload.shot_total ?? null,
      seed: payload.seed ?? null,
      segments: payload.segments?.length ? payload.segments : null,
    };
    const routedVideo = await computeRouter.runPipeline({
      kind: 'video',
      modelId,
      remoteBody: videoBody,
      timeoutMs: (payload.segments?.length ? 4 : 1) * 60 * 60 * 1000,
      local: async (adaptedModelId) => {
        const res = await net.fetch(`${SIDECAR_URL}/api/generate/video`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ ...videoBody, model_id: adaptedModelId || modelId, image_path: payload.image_path || null }),
          signal: AbortSignal.timeout((payload.segments?.length ? 4 : 1) * 60 * 60 * 1000),
        });
        const localBody = (await res.json().catch(() => ({}))) as {
          detail?: unknown;
          job_id?: string;
          file_path?: string | null;
          status?: string;
          capability?: string;
          provider_id?: string;
          prompt_consumed?: boolean;
          quality?: Record<string, unknown>;
        };
        if (!res.ok) {
          throw new Error(localBody.detail != null ? String(localBody.detail).slice(0, 400) : `HTTP ${res.status}`);
        }
        return localBody as Record<string, unknown>;
      },
    });
    const body = routedVideo as {
      detail?: unknown;
      job_id?: string;
      file_path?: string | null;
      status?: string;
      capability?: string;
      provider_id?: string;
      prompt_consumed?: boolean;
      quality?: Record<string, unknown>;
      compute?: unknown;
      compute_note?: unknown;
    };
    let sourceFilePath = body.file_path ?? null;
    let filePath = sourceFilePath;
    let voiceApplied = false;
    let lipSyncMode: string | null = null;
    let postgenWarnings: string[] = [];
    if (sourceFilePath && spoken) {
      try {
        let speechPath = preparedSpeechPath;
        if (!speechPath) {
          const language = /[а-яё]/i.test(spoken) ? 'ru' : 'en';
          const speech = await sidecarJson('/api/audio/tts', {
            text: spoken,
            language,
            speaker_path: payload.speaker_path || undefined,
          }, 10 * 60 * 1000);
          speechPath = typeof speech.file_path === 'string' ? speech.file_path : '';
          const measured = Number(speech.duration_sec);
          if (Number.isFinite(measured) && measured > 0) speechSec = measured;
        }
        if (!speechPath) throw new Error('TTS_OUTPUT_MISSING');
        if (speechSec > 0) {
          const matched = await sidecarJson('/api/video/match-speech-length', {
            video_path: sourceFilePath,
            speech_sec: speechSec,
          }, 3 * 60 * 1000) as { file_path?: string };
          if (typeof matched.file_path === 'string' && matched.file_path) {
            sourceFilePath = matched.file_path;
          }
        }
        const fittedPath = speechPath;
        let synced: Record<string, unknown>;
        try {
          synced = await sidecarJson('/api/video/lip-sync', {
            video_path: sourceFilePath,
            audio_path: fittedPath,
            mode: 'auto',
            emotion: null,
            output_name: `spoken-${body.job_id || Date.now()}`,
          }, 30 * 60 * 1000);
        } catch (lipErr) {
          const lipDetail = lipErr instanceof Error ? lipErr.message : String(lipErr);
          synced = await sidecarJson('/api/video/lip-sync', {
            video_path: sourceFilePath,
            audio_path: fittedPath,
            mode: 'mux_only',
            output_name: `spoken-${body.job_id || Date.now()}`,
          }, 3 * 60 * 1000);
          synced.warnings = [`LIP_SYNC_FAILED:${lipDetail.slice(-180)}`];
        }
        if (typeof synced.file_path === 'string' && synced.file_path.trim()) {
          filePath = synced.file_path;
          voiceApplied = true;
          lipSyncMode = typeof synced.mode_used === 'string' ? synced.mode_used : 'mux_only';
          postgenWarnings = Array.isArray(synced.warnings)
            ? synced.warnings.map(String)
            : [];
        }
      } catch (err) {
        const detail = err instanceof Error ? err.message : String(err);
        postgenWarnings = [`VOICE_POSTPROCESS_FAILED:${detail.slice(-300)}`];
      }
    }
    if (filePath) {
      rememberPickedMedia(filePath);
      try {
        writeFileSync(
          filePath.replace(/\.[^.]+$/i, '.json'),
          JSON.stringify({
            prompt: payload.prompt,
            spoken_line: payload.spoken_line?.trim() || null,
            capability: body.capability ?? null,
            prompt_consumed: Boolean(body.prompt_consumed),
            status: body.status ?? 'completed',
            quality: body.quality ?? null,
            provider_id: body.provider_id ?? modelId,
            voice_applied: voiceApplied,
            lip_sync_mode: lipSyncMode,
            postgen_warnings: postgenWarnings,
            source_video_path: filePath !== sourceFilePath ? sourceFilePath : null,
            compute: body.compute ?? null,
          }, null, 2),
          'utf8',
        );
      } catch {
        /* keep the mp4 even if metadata write fails */
      }
    }
    return {
      job_id: body.job_id,
      file_path: filePath,
      model_id: modelId,
      status: body.status ?? 'completed',
      capability: body.capability,
      provider_id: body.provider_id ?? modelId,
      prompt_consumed: Boolean(body.prompt_consumed),
      spoken_line: payload.spoken_line?.trim() || null,
      quality: body.quality ?? null,
      voice_applied: voiceApplied,
      lip_sync_mode: lipSyncMode,
      postgen_warnings: postgenWarnings,
      compute: body.compute ?? null,
      compute_note: body.compute_note ?? null,
    };
  });

  ipcMain.handle('get-wan-animate-status', async () => {
    const ready = await ensureSidecarReady();
    if (!ready.ok) {
      return {
        ready_to_run: false,
        installed: false,
        statuses: ['unsupported_hardware'],
        compatibility_reasons: [ready.error || 'Sidecar unavailable'],
        quality_benchmark: 'unavailable',
      };
    }
    const res = await net.fetch(`${SIDECAR_URL}/api/wan-animate/status`, {
      signal: AbortSignal.timeout(15_000),
    });
    if (!res.ok) {
      throw new Error(`HTTP ${res.status}`);
    }
    return res.json();
  });

  ipcMain.handle('generate-character-replace', async (_, payload: {
    prompt: string;
    video_path: string;
    character_image_path: string;
    resolution?: string;
    sample_steps?: number;
    seed?: number;
    model_id?: string;
    project_id?: string;
    task_id?: string;
  }) => {
    const ready = await ensureSidecarReady();
    if (!ready.ok) {
      throw new Error(ready.error || 'Sidecar unavailable');
    }
    const videoPath = resolveAllowedMediaFile(payload.video_path) || resolveAllowedVideoFile(payload.video_path);
    const imagePath = resolveAllowedMediaFile(payload.character_image_path);
    if (!videoPath) throw new Error('VIDEO_REQUIRED: Attach the source video.');
    if (!imagePath) throw new Error('IMAGE_REQUIRED: Attach the replacement character image.');
    const res = await net.fetch(`${SIDECAR_URL}/api/generate/character-replace`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        prompt: payload.prompt || '',
        video_path: videoPath,
        character_image_path: imagePath,
        resolution: payload.resolution || '832x480',
        sample_steps: payload.sample_steps ?? 20,
        seed: payload.seed ?? null,
        model_id: payload.model_id || 'Wan-AI/Wan2.2-Animate-14B',
        project_id: payload.project_id || null,
        task_id: payload.task_id || null,
      }),
      signal: AbortSignal.timeout(4 * 60 * 60 * 1000),
    });
    const body = (await res.json().catch(() => ({}))) as {
      detail?: unknown;
      job_id?: string;
      file_path?: string | null;
      status?: string;
      capability?: string;
      provider_id?: string;
      prompt_consumed?: boolean;
      model_id?: string;
      backend?: string;
      quality?: Record<string, unknown>;
    };
    if (!res.ok) {
      throw new Error(body.detail != null ? String(body.detail).slice(0, 400) : `HTTP ${res.status}`);
    }
    if (body.file_path) rememberPickedMedia(body.file_path);
    return {
      job_id: body.job_id,
      file_path: body.file_path ?? null,
      model_id: body.model_id || 'Wan-AI/Wan2.2-Animate-14B',
      status: body.status ?? 'completed',
      capability: body.capability,
      provider_id: body.provider_id,
      prompt_consumed: Boolean(body.prompt_consumed),
      backend: body.backend,
      quality: body.quality ?? null,
    };
  });

  ipcMain.handle('face-swap', async (_, payload: { targetImage: string; sourceFace: string; selector?: string }) => {
    const ready = await ensureSidecarReady();
    if (!ready.ok) throw new Error(ready.error || 'Sidecar unavailable');

    const targetIsVideo = /\.(mp4|mov|m4v|webm|mkv|avi)$/i.test(payload.targetImage || '');
    const res = await net.fetch(`${SIDECAR_URL}/api/generate/face-swap`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        target_image: payload.targetImage,
        source_face: payload.sourceFace,
        target_face_selector: payload.selector || 'center',
      }),
      // Image swap ~1 min; video frame loop up to ~10 min.
      signal: AbortSignal.timeout(targetIsVideo ? 10 * 60 * 1000 : 60_000),
    });
    const body = (await res.json().catch(() => ({}))) as {
      detail?: unknown;
      success?: boolean;
      output_path?: string;
      data_url?: string;
      faces_detected_source?: number;
      faces_detected_target?: number;
      kind?: 'image' | 'video';
      frame_count?: number;
      duration_sec?: number;
    };
    if (!res.ok) {
      throw new Error(body.detail != null ? String(body.detail).slice(0, 400) : `HTTP ${res.status}`);
    }
    if (body.output_path) rememberPickedMedia(body.output_path);
    return body;
  });

  ipcMain.handle('generate-image', async (_, payload: {
    prompt: string;
    format: string;
    style: string;
    job?: string;
    model_id?: string;
    image_base64?: string;
    images_base64?: string[];
  }) => {
    const modelId = resolveJobModel('image', payload.model_id || resolveActiveModelId())
      || (!computeRouter.getActiveProfile().local ? 'black-forest-labs/FLUX.1-schnell' : null);
    if (!modelId) {
      throw new Error('NO_MODEL');
    }
    const remoteBody = {
      prompt: payload.prompt,
      format: payload.format,
      style: payload.style,
      job: payload.job || 'title',
      model_id: modelId,
      image_base64: payload.image_base64 || null,
      images_base64: payload.images_base64 || null,
    };
    const routed = await computeRouter.runPipeline({
      kind: 'image',
      modelId,
      remoteBody,
      timeoutMs: 15 * 60 * 1000,
      local: async (adaptedModelId) => {
        const ready = await ensureSidecarReady();
        if (!ready.ok) {
          throw new Error(ready.error || 'Sidecar unavailable');
        }
        const usedModel = adaptedModelId || modelId;
        const res = await net.fetch(`${SIDECAR_URL}/api/generate/image`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ ...remoteBody, model_id: usedModel }),
          signal: AbortSignal.timeout(15 * 60 * 1000),
        });
        const body = (await res.json().catch(() => ({}))) as {
          detail?: unknown;
          job_id?: string;
          file_path?: string | null;
        };
        if (!res.ok) {
          const detail = body.detail != null ? String(body.detail).slice(0, 400) : `HTTP ${res.status}`;
          throw new Error(detail);
        }
        return { job_id: body.job_id, file_path: body.file_path ?? null, model_id: usedModel };
      },
    });
    return {
      job_id: routed.job_id,
      file_path: routed.file_path ?? null,
      model_id: routed.model_id || modelId,
      compute: routed.compute ?? null,
      compute_note: routed.compute_note ?? null,
    };
  });

  ipcMain.handle('assemble-video', async (_, payload: {
    image_paths: string[];
    durations: number[];
    width: number;
    height: number;
    output_name: string;
  }) => {
    const ready = await ensureSidecarReady();
    if (!ready.ok) {
      throw new Error(ready.error || 'Sidecar unavailable');
    }
    const res = await net.fetch(`${SIDECAR_URL}/api/video/assemble`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(payload),
      signal: AbortSignal.timeout(10 * 60 * 1000),
    });
    const body = (await res.json().catch(() => ({}))) as { detail?: unknown; file_path?: string };
    if (!res.ok) {
      throw new Error(body.detail != null ? String(body.detail).slice(0, 400) : `HTTP ${res.status}`);
    }
    return { file_path: body.file_path as string };
  });

  ipcMain.handle('match-product-footage', async (_, payload: { stillPath: string; videoPath: string }) => {
    const ready = await ensureSidecarReady();
    if (!ready.ok) {
      return { match: false, reason: 'sidecar' };
    }
    const res = await net.fetch(`${SIDECAR_URL}/api/video/product-match`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        still_path: payload.stillPath,
        video_path: payload.videoPath,
      }),
      signal: AbortSignal.timeout(60 * 1000),
    });
    const body = (await res.json().catch(() => ({}))) as { match?: boolean; reason?: string; detail?: unknown };
    if (!res.ok) {
      return { match: false, reason: body.detail != null ? String(body.detail).slice(0, 200) : 'error' };
    }
    return { match: Boolean(body.match), reason: body.reason || '' };
  });

  ipcMain.handle('list-projects', async () => listProjects());

  ipcMain.handle('get-canvas-root-status', async () => canvasRootStatus());

  ipcMain.handle('open-canvas-privacy-settings', async () => {
    // Full Disk Access pane on macOS. Files and Folders is nearby in the same section.
    await shell.openExternal(
      'x-apple.systempreferences:com.apple.preference.security?Privacy_AllFiles',
    );
    return { ok: true };
  });

  ipcMain.handle('pick-canvas-folder', async () => {
    const status = canvasRootStatus();
    const picked = await dialog.showOpenDialog({
      title: tr('Выберите папку Canvas', 'Choose the Canvas folder'),
      message: tr('Обычно это Documents/Canvas — там лежат Projects, Models и Generated.', 'Usually Documents/Canvas, which holds Projects, Models and Generated.'),
      defaultPath: status.documents,
      properties: ['openDirectory', 'createDirectory'],
    });
    if (picked.canceled || !picked.filePaths[0]) return { ok: false as const, root: status.root };
    const root = rememberCanvasRoot(picked.filePaths[0]);
    // Sidecar must see the same root for analysis and TTS writes.
    if (sidecarProcess && !sidecarProcess.killed) {
      ignoreSidecarExit = true;
      sidecarProcess.kill('SIGTERM');
      sidecarProcess = null;
      sidecarBoot = null;
      await bootSidecar(45_000);
    }
    return { ok: true as const, root };
  });

  ipcMain.handle('create-project', async (_, payload: {
    name?: string;
    format?: ProjectFormat;
    preset?: 'marketplace' | 'hero' | 'youtube' | 'shorts';
    templateId?: string | null;
  } = {}) => {
    const preset = payload.preset === 'hero' || payload.preset === 'youtube' || payload.preset === 'shorts' || payload.preset === 'marketplace'
      ? payload.preset
      : 'youtube';
    const format = preset === 'shorts' || payload.format === 'shorts' ? 'shorts' : 'landscape';
    const templateId = typeof payload.templateId === 'string' && payload.templateId.trim()
      ? payload.templateId.trim()
      : payload.templateId === null
        ? null
        : preset === 'marketplace'
          ? ECOMMERCE_TEMPLATE_ID
          : null;
    return createProject(payload.name || tr('Новый фильм', 'New Project'), format, preset, templateId);
  });

  ipcMain.handle('list-film-templates', async () => listFilmTemplates());

  ipcMain.handle('save-film-template', async (_, draft: FilmTemplateDraft) => saveFilmTemplate(draft));

  ipcMain.handle('delete-film-template', async (_, id: string) => ({ deleted: deleteFilmTemplate(id) }));

  ipcMain.handle('load-project', async (_, id: string) => loadProject(id));

  ipcMain.handle('save-project', async (_, doc: ProjectDoc) => {
    if (!doc?.id) throw new Error('project id is required');
    return saveProject(doc);
  });

  ipcMain.handle('delete-project', async (_, id: string) => ({ deleted: deleteProject(id) }));

  ipcMain.handle('import-pasted-image-into-project', async (_, payload: {
    projectId: string;
    data: ArrayBuffer;
    mime?: string;
  }) => {
    if (!payload?.projectId) throw new Error('project id is required');
    const filePath = importImageBytesIntoProject(
      payload.projectId,
      Buffer.from(payload.data),
      payload.mime,
    );
    return { file_path: filePath, poster_path: null };
  });

  ipcMain.handle('import-into-project', async (_, payload: { projectId: string; path: string }) => {
    const filePath = importIntoProject(payload.projectId, payload.path);
    let posterPath: string | null = null;
    const isVideo = /\.(mp4|mov|m4v|webm|mkv)$/i.test(filePath);
    if (isVideo) {
      try {
        const outPoster = `${filePath}.poster.jpg`;
        await runFfmpeg(['-y', '-ss', '0.5', '-i', filePath, '-vframes', '1', '-q:v', '2', outPoster]);
        if (existsSync(outPoster)) posterPath = outPoster;
      } catch {
        try {
          const outPoster = `${filePath}.poster.jpg`;
          await runFfmpeg(['-y', '-ss', '0.0', '-i', filePath, '-vframes', '1', '-q:v', '2', outPoster]);
          if (existsSync(outPoster)) posterPath = outPoster;
        } catch {
          // ignore poster error
        }
      }
    }
    return { file_path: filePath, poster_path: posterPath };
  });

  ipcMain.handle('render-timeline', async (_, payload: {
    clips: Array<{
      kind: string;
      track: string;
      path: string | null;
      text: string | null;
      start_sec: number;
      duration_sec: number;
      source_in_sec: number;
      effect?: string | null;
      muted?: boolean;
      volume?: number;
    }>;
    width: number;
    height: number;
    fps: number;
    audio_policy?: 'original' | 'duck' | 'replace';
    overlay_positions?: Record<string, { x: number; y: number }>;
    callouts?: unknown[];
  }) => {
    const ready = await ensureSidecarReady();
    if (!ready.ok) {
      throw new Error(ready.error || 'Sidecar unavailable');
    }
    const res = await net.fetch(`${SIDECAR_URL}/api/video/render-timeline`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(payload),
      // Long marketplace films re-encode every chapter; allow up to an hour.
      signal: AbortSignal.timeout(60 * 60 * 1000),
    });
    const body = (await res.json().catch(() => ({}))) as { detail?: unknown; file_path?: string };
    if (!res.ok) {
      throw new Error(body.detail != null ? String(body.detail).slice(0, 400) : `HTTP ${res.status}`);
    }
    return { file_path: body.file_path as string };
  });

  ipcMain.handle('save-subtitles', async (_, payload: { content: string; defaultName?: string }) => {
    const result = await dialog.showSaveDialog({
      title: 'Save subtitles',
      defaultPath: payload.defaultName || 'subtitles.srt',
      filters: [{ name: 'SubRip subtitles', extensions: ['srt'] }],
    });
    if (result.canceled || !result.filePath) return null;
    writeFileSync(result.filePath, payload.content || '', 'utf8');
    return result.filePath;
  });

  ipcMain.handle('save-screen-recording', async (_, payload: { data: ArrayBuffer; name?: string }) => {
    const dir = join(homedir(), 'Documents/Canvas/Generated/Video/drafts');
    mkdirSync(dir, { recursive: true });
    const safe = (payload.name || `screen-${Date.now()}`)
      .replace(/[^a-zA-Z0-9._-]+/g, '-')
      .replace(/\.webm$/i, '');
    const file = join(dir, `${safe}.webm`);
    writeFileSync(file, Buffer.from(payload.data));
    rememberPickedMedia(file);
    return { file_path: file };
  });

  const videoHistoryPath = () => join(homedir(), 'Documents/Canvas/Generated/Video/idea-history.json');

  const clipSidecarPath = (videoPath: string) => videoPath.replace(/\.[^.]+$/i, '.json');

  const readClipSidecar = (videoPath: string): Record<string, unknown> | null => {
    const file = clipSidecarPath(videoPath);
    if (!existsSync(file)) return null;
    try {
      const parsed = JSON.parse(readFileSync(file, 'utf8')) as unknown;
      return parsed && typeof parsed === 'object' ? parsed as Record<string, unknown> : null;
    } catch {
      return null;
    }
  };

  ipcMain.handle('load-video-history', async () => {
    const p = videoHistoryPath();
    if (!existsSync(p)) return null;
    try {
      return JSON.parse(readFileSync(p, 'utf8'));
    } catch {
      return null;
    }
  });

  ipcMain.handle('save-video-history', async (_, payload: unknown) => {
    const dir = join(homedir(), 'Documents/Canvas/Generated/Video');
    mkdirSync(dir, { recursive: true });
    writeFileSync(videoHistoryPath(), JSON.stringify(payload, null, 2), 'utf8');
    return true;
  });

  const knowledgePath = () => join(homedir(), 'Documents/Canvas/Knowledge/themes.json');

  ipcMain.handle('load-knowledge', async () => {
    const file = knowledgePath();
    if (!existsSync(file)) return [];
    try {
      const data = JSON.parse(readFileSync(file, 'utf8'));
      return Array.isArray(data) ? data : [];
    } catch {
      return [];
    }
  });

  ipcMain.handle('save-knowledge', async (_, payload: unknown) => {
    if (!Array.isArray(payload)) return false;
    const dir = join(homedir(), 'Documents/Canvas/Knowledge');
    mkdirSync(dir, { recursive: true });
    writeFileSync(knowledgePath(), JSON.stringify(payload, null, 2), 'utf8');
    return true;
  });

  ipcMain.handle('list-generated-stills', async () => {
    const generated = join(homedir(), 'Documents/Canvas/Generated');
    const videoDir = join(generated, 'Video');
    const rows: { path: string; mtime: number }[] = [];
    const pushIf = (dir: string, test: (name: string) => boolean) => {
      if (!existsSync(dir)) return;
      for (const name of readdirSync(dir)) {
        if (!test(name)) continue;
        const path = join(dir, name);
        try {
          rows.push({ path, mtime: statSync(path).mtimeMs });
        } catch {
          /* skip */
        }
      }
    };
    pushIf(generated, (name) => /\.(png|jpe?g|webp)$/i.test(name));
    pushIf(videoDir, (name) => /\.(mp4|mov|m4v|webm|mkv)$/i.test(name));
    const youtubeDirPath = currentYoutubeDownloadDir();
    pushIf(youtubeDirPath, (name) => /\.(mp4|mov|m4v|webm|mkv)$/i.test(name));
    const listed = rows.sort((a, b) => b.mtime - a.mtime).slice(0, 80);
    return listed.map((row) => {
      const video = /\.(mp4|mov|m4v|webm|mkv)$/i.test(row.path);
      if (video) rememberPickedMedia(row.path);
      const meta = readClipSidecar(row.path);
      const quality = meta?.quality && typeof meta.quality === 'object'
        ? { ...(meta.quality as Record<string, unknown>) }
        : ({} as Record<string, unknown>);
      if (video && !(typeof quality.duration_sec === 'number' && quality.duration_sec > 0)) {
        const probed = probeMediaDurationSec(row.path);
        if (probed > 0) quality.duration_sec = Math.round(probed * 1000) / 1000;
      }
      return {
        ...row,
        poster: video
          ? (isInsideDir(row.path, youtubeDirPath) ? null : ensureClipPoster(row.path))
          : null,
        prompt: typeof meta?.prompt === 'string' ? meta.prompt : null,
        spoken_line: typeof meta?.spoken_line === 'string' ? meta.spoken_line : null,
        voice_applied: typeof meta?.voice_applied === 'boolean' ? meta.voice_applied : false,
        lip_sync_mode: typeof meta?.lip_sync_mode === 'string' ? meta.lip_sync_mode : null,
        postgen_warnings: Array.isArray(meta?.postgen_warnings) ? meta.postgen_warnings.map(String) : [],
        capability: typeof meta?.capability === 'string' ? meta.capability : null,
        prompt_consumed: typeof meta?.prompt_consumed === 'boolean' ? meta.prompt_consumed : null,
        status: typeof meta?.status === 'string' ? meta.status : null,
        provider_id: typeof meta?.provider_id === 'string' ? meta.provider_id : null,
        quality: Object.keys(quality).length ? quality : null,
        compute: computeRouter.stampForFile(row.path),
      };
    });
  });

  ipcMain.handle('delete-generated-still', async (_, sourcePath: string) => {
    const resolved = resolveAllowedMediaFile(sourcePath);
    if (!resolved) {
      throw new Error('File is not available to delete');
    }
    const generated = resolve(join(homedir(), 'Documents/Canvas/Generated'));
    const videoDir = resolve(join(generated, 'Video'));
    const youtubeDirPath = resolve(currentYoutubeDownloadDir());
    const parent = resolve(dirname(resolved));
    const still = parent === generated && /\.(png|jpe?g|webp)$/i.test(resolved);
    const clip = parent === videoDir && /\.(mp4|mov|m4v|webm|mkv)$/i.test(resolved);
    const youtubeClip = parent === youtubeDirPath && /\.(mp4|mov|m4v|webm|mkv)$/i.test(resolved);
    if (!still && !clip && !youtubeClip) {
      throw new Error('Only generated stills and clips can be deleted');
    }
    unlinkSync(resolved);
    if (still || clip || youtubeClip) {
      for (const extra of [
        ...((clip || youtubeClip)
          ? [clipPosterPath(resolved), resolved.replace(/\.[^.]+$/i, '.poster.jpg')]
          : []),
        clipSidecarPath(resolved),
      ]) {
        if (existsSync(extra)) {
          try {
            unlinkSync(extra);
          } catch {
            /* ignore */
          }
        }
      }
    }
    return true;
  });

  ipcMain.handle('pick-video', async () => {
    const result = await dialog.showOpenDialog({
      title: 'Choose a screen recording',
      properties: ['openFile'],
      filters: [{ name: 'Video', extensions: ['mp4', 'mov', 'm4v', 'webm', 'mkv'] }],
    });
    if (result.canceled || result.filePaths.length === 0) return null;
    return rememberPickedMedia(result.filePaths[0]);
  });

  ipcMain.handle('import-youtube', async (_, rawUrl: string) => {
    const id = youtubeVideoId(String(rawUrl || ''));
    if (!id) throw new Error(tr('Нужна ссылка на ролик YouTube', 'A YouTube video link is required'));
    const dir = youtubeDir();
    mkdirSync(dir, { recursive: true });
    const cached = readYoutubeImport(dir, id);
    if (cached) return cached;
    const bin = ytDlpBin();
    if (!bin) throw new Error('YT_DLP_MISSING');
    let stdout = '';
    try {
      stdout = await runYtDlp(bin, [
        '--no-playlist',
        '--no-warnings',
        '-f', 'bestaudio/best',
        '-x',
        '--audio-format', 'm4a',
        '--write-thumbnail',
        '--convert-thumbnails', 'jpg',
        '-o', join(dir, '%(id)s.%(ext)s'),
        '--print', 'after_move:filepath:%(filepath)s',
        '--print', 'after_move:title:%(title)s',
        `https://www.youtube.com/watch?v=${id}`,
      ]);
    } catch (error) {
      const detail = error instanceof Error ? error.message : String(error);
      const clearer = /video unavailable/i.test(detail) && !/legal complaint|private video|country/i.test(detail)
        ? await youtubeBlockReason(bin, id)
        : '';
      throw new Error(explainYoutubeError(clearer || detail));
    }
    let filePath = '';
    let title = id;
    for (const line of stdout.split('\n')) {
      if (line.startsWith('filepath:')) filePath = line.slice('filepath:'.length).trim();
      if (line.startsWith('title:')) title = line.slice('title:'.length).trim() || title;
    }
    if (!filePath || !existsSync(filePath)) {
      const fallback = join(dir, `${id}.m4a`);
      if (!existsSync(fallback)) throw new Error(tr('Не удалось сохранить звук ролика', 'Could not save the video audio'));
      filePath = fallback;
    }
    const saved = {
      path: filePath,
      title: title.replace(/\s+/g, ' ').trim().slice(0, 180) || id,
      poster: youtubePoster(dir, id),
    };
    writeFileSync(join(dir, `${id}.json`), JSON.stringify(saved));
    rememberPickedMedia(filePath);
    return saved;
  });

  ipcMain.handle('youtube-download-dir', async () => {
    const dir = currentYoutubeDownloadDir();
    mkdirSync(dir, { recursive: true });
    return { dir };
  });

  ipcMain.handle('pick-youtube-download-dir', async () => {
    const current = currentYoutubeDownloadDir();
    mkdirSync(current, { recursive: true });
    const picked = await dialog.showOpenDialog({
      title: tr('Папка для YouTube', 'YouTube folder'),
      message: tr('MP3 и видео сохраняются сюда. В этом окне можно создать новую папку.', 'MP3 and video files are saved here. You can create a new folder in this window.'),
      defaultPath: current,
      buttonLabel: tr('Выбрать эту папку', 'Choose this folder'),
      properties: ['openDirectory', 'createDirectory'],
    });
    if (picked.canceled || !picked.filePaths[0]) return { ok: false as const, dir: current };
    const dir = assertDownloadDir(picked.filePaths[0]);
    mkdirSync(dir, { recursive: true });
    putSettingValue(YOUTUBE_DOWNLOAD_DIR_KEY, dir);
    return { ok: true as const, dir };
  });

  ipcMain.handle('download-youtube', async (_, payload: { url?: string; kind?: YoutubeDownloadKind }) => {
    const id = youtubeVideoId(String(payload?.url || ''));
    if (!id) throw new Error(tr('Нужна ссылка на ролик YouTube', 'A YouTube video link is required'));
    const kind: YoutubeDownloadKind = payload?.kind === 'video' ? 'video' : 'audio';
    const dir = currentYoutubeDownloadDir();
    mkdirSync(dir, { recursive: true });
    const bin = ytDlpBin();
    if (!bin) throw new Error('YT_DLP_MISSING');
    try {
      ffmpegBin();
    } catch {
      throw new Error('FFMPEG_MISSING');
    }
    const watch = `https://www.youtube.com/watch?v=${id}`;
    let stdout = '';
    try {
      stdout = await runYtDlp(bin, youtubeDownloadArgs(kind, dir, watch), 45 * 60 * 1000);
    } catch (error) {
      const detail = error instanceof Error ? error.message : String(error);
      const clearer = /video unavailable/i.test(detail) && !/legal complaint|private video|country/i.test(detail)
        ? await youtubeBlockReason(bin, id)
        : '';
      throw new Error(explainYoutubeError(clearer || detail));
    }
    const parsed = parseYtDlpPrint(stdout);
    let filePath = parsed.path;
    const ext = kind === 'audio' ? '.mp3' : '.mp4';
    if (!filePath || !existsSync(filePath) || !isInsideDir(filePath, dir)) {
      const found = readdirSync(dir).find((name) => name.includes(`[${id}]`) && name.toLowerCase().endsWith(ext));
      if (!found) {
        throw new Error(kind === 'audio' ? tr('Не удалось сохранить MP3', 'Could not save the MP3') : tr('Не удалось сохранить видео', 'Could not save the video'));
      }
      filePath = join(dir, found);
    }
    rememberPickedMedia(filePath);
    return {
      path: filePath,
      title: parsed.title.replace(/\s+/g, ' ').trim().slice(0, 180) || id,
      dir,
      kind,
    };
  });

  ipcMain.handle('reveal-path', async (_, filePath: string) => {
    const resolved = resolve(String(filePath || ''));
    if (!existsSync(resolved)) return false;
    const dir = currentYoutubeDownloadDir();
    if (resolve(dir) !== resolved && !isInsideDir(resolved, dir)) return false;
    shell.showItemInFolder(resolved);
    return true;
  });

  ipcMain.handle('probe-media-duration', async (_, filePath: string) => {
    if (!filePath || !existsSync(filePath)) return 0;
    return probeMediaDurationSec(filePath);
  });

  ipcMain.handle('media-poster', async (_, filePath: string) => {
    if (!filePath || !existsSync(filePath)) return null;
    if (VIDEO_EXTS.has(extname(filePath).toLowerCase())) return ensureClipPoster(filePath);
    return youtubePoster(dirname(filePath), basename(filePath, extname(filePath)));
  });

  ipcMain.handle('remember-dropped-media', async (_, filePath: string) => {
    return rememberPickedMedia(filePath);
  });

  ipcMain.handle('pick-image', async () => {
    const result = await dialog.showOpenDialog({
      title: 'Choose a reference image',
      properties: ['openFile'],
      filters: [{ name: 'Images', extensions: ['png', 'jpg', 'jpeg', 'webp'] }],
    });
    if (result.canceled || result.filePaths.length === 0) return null;
    return rememberPickedMedia(result.filePaths[0]);
  });

  ipcMain.handle('pick-images', async () => {
    const result = await dialog.showOpenDialog({
      title: 'Choose reference photos',
      properties: ['openFile', 'multiSelections'],
      filters: [{ name: 'Images', extensions: ['png', 'jpg', 'jpeg', 'webp'] }],
    });
    if (result.canceled || result.filePaths.length === 0) return null;
    return result.filePaths.map((p) => rememberPickedMedia(p)).filter((p): p is string => Boolean(p));
  });

  ipcMain.handle('clean-screencast', async (_, payload: { input_path: string; prompt: string; dry_run?: boolean }) => {
    const ready = await ensureSidecarReady();
    if (!ready.ok) {
      throw new Error(ready.error || 'Sidecar unavailable');
    }
    const res = await net.fetch(`${SIDECAR_URL}/api/video/clean-screencast`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(payload),
      signal: AbortSignal.timeout(30 * 60 * 1000),
    });
    const body = (await res.json().catch(() => ({}))) as {
      detail?: unknown;
      file_path?: string | null;
      plan?: unknown;
    };
    if (!res.ok) {
      throw new Error(body.detail != null ? String(body.detail).slice(0, 400) : `HTTP ${res.status}`);
    }
    return body;
  });

  ipcMain.handle('erase-video-region', async (_, payload: {
    input_path: string;
    x: number;
    y: number;
    w: number;
    h: number;
    start_sec?: number;
    end_sec?: number;
  }) => {
    return sidecarJson('/api/video/erase-region', payload, 30 * 60 * 1000);
  });

  ipcMain.handle('transcribe-audio', async (_, payload: {
    path: string;
    language?: string;
    model_size?: string;
    thorough?: boolean;
  }) => {
    if (transcribeAbort) {
      transcribeAbort.abort();
      transcribeAbort = null;
    }
    const controller = new AbortController();
    transcribeAbort = controller;
    try {
      return await sidecarJson(
        '/api/audio/transcribe',
        payload,
        transcribeSidecarTimeoutMs(payload),
        controller.signal,
      );
    } catch (error) {
      if (controller.signal.aborted) {
        throw new Error('CANCELLED');
      }
      throw error;
    } finally {
      if (transcribeAbort === controller) transcribeAbort = null;
    }
  });

  ipcMain.handle('get-transcribe-progress', async () => {
    const ready = await ensureSidecarReady();
    if (!ready.ok) {
      return { active: false, stage: 'idle', percent: 0, detail: '', elapsed_sec: 0, error: null };
    }
    const res = await net.fetch(`${SIDECAR_URL}/api/audio/transcribe/progress`, {
      signal: AbortSignal.timeout(3000),
    });
    return res.json();
  });

  ipcMain.handle('cancel-transcribe', async () => {
    transcribeAbort?.abort();
    const ready = await ensureSidecarReady();
    if (ready.ok) {
      await net.fetch(`${SIDECAR_URL}/api/audio/transcribe/cancel`, {
        method: 'POST',
        signal: AbortSignal.timeout(5000),
      }).catch(() => undefined);
    }
    return { ok: true };
  });

  ipcMain.handle('ask-transcript', async (_, payload: {
    question?: string;
    mode?: string;
    language?: string;
    model?: string;
    segments?: Array<{ start: number; end: number; text: string }>;
  }) => {
    return sidecarJson('/api/script/ask-transcript', payload, 20 * 60 * 1000);
  });

  ipcMain.handle('transcript-models', async () => {
    return sidecarJson('/api/script/transcript-models', {}, 15_000);
  });

  ipcMain.handle('compare-transcripts', async (_, payload: {
    question?: string;
    language?: string;
    model?: string;
    films: Array<{ path: string; name: string; segments: Array<{ start: number; end: number; text: string }> }>;
  }) => {
    return sidecarJson('/api/script/compare-transcripts', payload, 40 * 60 * 1000);
  });

  ipcMain.handle('suggest-theme', async (_, payload: {
    language?: string;
    model?: string;
    themes: Array<{ id: string; name: string }>;
    segments: Array<{ start: number; end: number; text: string }>;
  }) => {
    return sidecarJson('/api/script/suggest-theme', payload, 8 * 60 * 1000);
  });

  ipcMain.handle('file-theme', async (_, payload: {
    language?: string;
    model?: string;
    name: string;
    film_name?: string;
    prior: Array<{ path: string; film: string; start: number; index: number; claim: string; text?: string }>;
    segments: Array<{ start: number; end: number; text: string }>;
  }) => {
    return sidecarJson('/api/script/file-theme', payload, 20 * 60 * 1000);
  });

  ipcMain.handle('translate-transcript', async (_, payload: {
    lines: string[];
    target?: string;
  }) => {
    return sidecarJson('/api/script/translate-transcript', payload, 20 * 60 * 1000);
  });

  ipcMain.handle('analyze-video', async (_, payload: {
    video_path: string;
    transcribe?: boolean;
    scene_detect?: boolean;
    language?: string;
    use_cache?: boolean;
    analysis_profile?: 'narration' | 'deep';
    llm_provider?: 'ollama' | 'lm_studio';
  }) => {
    if (payload.llm_provider !== 'lm_studio') {
      await prepareOllamaForScript(broadcast).catch(() => { /* captions degrade gracefully */ });
    }
    return sidecarJson('/api/video/analyze', payload, 60 * 60 * 1000);
  });

  ipcMain.handle('get-video-analyze-progress', async () => {
    const ready = await ensureSidecarReady();
    if (!ready.ok) {
      return { active: false, stage: 'idle', percent: 0, detail: '', elapsed_sec: 0, error: null };
    }
    const res = await net.fetch(`${SIDECAR_URL}/api/video/analyze/progress`, { signal: AbortSignal.timeout(3000) });
    return res.json();
  });

  ipcMain.handle('get-video-analyze-cache', async (
    _,
    videoPath: string,
    analysisProfile?: 'narration' | 'deep',
    llmProvider?: 'ollama' | 'lm_studio',
  ) => {
    const ready = await ensureSidecarReady();
    if (!ready.ok) return { status: 'miss', context: null };
    try {
      const profile = analysisProfile === 'deep' ? 'deep' : 'narration';
      const provider = llmProvider === 'lm_studio' ? 'lm_studio' : 'ollama';
      const url = `${SIDECAR_URL}/api/video/analyze/cache?video_path=${encodeURIComponent(videoPath)}&analysis_profile=${profile}&llm_provider=${provider}`;
      const res = await net.fetch(url, { signal: AbortSignal.timeout(8000) });
      if (!res.ok) return { status: 'miss', context: null };
      return res.json();
    } catch {
      return { status: 'miss', context: null };
    }
  });

  ipcMain.handle('generate-script', async (_, payload: {
    video_context: Record<string, unknown>;
    prompt?: string;
    project_context?: string;
    language?: string;
    target_wpm?: number;
    prefer_ollama?: boolean;
    ollama_model?: string;
  }) => {
    const ollamaModel = resolveJobModel('llm', payload.ollama_model || AUTO_MODEL_ID);
    const nextPayload = { ...payload, ollama_model: ollamaModel };
    return computeRouter.runLLM(async () => {
      await prepareOllamaForScript(broadcast);
      return sidecarJson('/api/script/generate', nextPayload, 60 * 60 * 1000);
    }, nextPayload as unknown as Record<string, unknown>);
  });

  ipcMain.handle('fit-chapter-script', async (_, payload: {
    chapters: Array<{
      title: string;
      script: string;
      beats: Array<{ start: number; end: number; target_words: number; brief: string; seen: string }>;
    }>;
    language?: string;
    ollama_model?: string;
  }) => {
    await prepareOllamaForScript(broadcast);
    return sidecarJson('/api/script/fit-chapters', payload, 45 * 60 * 1000);
  });

  ipcMain.handle('translate-script', async (_, payload: {
    lines: string[];
    source?: string;
    target?: string;
    ollama_model?: string;
  }) => {
    await prepareOllamaForScript(broadcast);
    return sidecarJson('/api/script/translate', payload, 3 * 60 * 1000);
  });

  ipcMain.handle('expand-script', async (_, payload: {
    text: string;
    brief?: string;
    target_sec: number;
    language?: string;
    seen?: string;
    measured_sec?: number;
    part?: number;
    parts?: number;
    target_wpm?: number;
  }) => {
    await prepareOllamaForScript(broadcast);
    return sidecarJson('/api/script/expand', payload, 3 * 60 * 1000);
  });

  ipcMain.handle('review-script', async (_, payload: {
    segments: Array<{
      start_sec: number;
      end_sec: number;
      text: string;
      brief?: string;
      purpose?: string;
      visual_summary?: string;
    }>;
    language?: string;
    ollama_model?: string;
    critic?: boolean;
  }) => {
    await prepareOllamaForScript(broadcast);
    return sidecarJson('/api/script/review', payload, 15 * 60 * 1000);
  });

  ipcMain.handle('shorten-script', async (_, payload: {
    text: string;
    target_sec: number;
    language?: string;
    target_wpm?: number;
    visual_summary?: string;
    purpose?: string;
  }) => {
    await prepareOllamaForScript(broadcast);
    return sidecarJson('/api/script/shorten', payload, 3 * 60 * 1000);
  });

  ipcMain.handle('pick-audio', async () => {
    const result = await dialog.showOpenDialog({
      title: 'Choose an audio file',
      properties: ['openFile', 'multiSelections'],
      filters: [{
        name: 'Audio',
        extensions: [...AUDIO_EXTS].map((ext) => ext.slice(1)),
      }],
    });
    if (result.canceled || result.filePaths.length === 0) return null;
    return rememberPickedMedia(result.filePaths[0]);
  });

  ipcMain.handle('import-library-audio', async (_, paths?: string[]) => {
    let files = Array.isArray(paths) ? paths.filter((p) => typeof p === 'string' && p.length > 0) : [];
    if (files.length === 0) {
      const result = await dialog.showOpenDialog({
        title: 'Add audio to library',
        properties: ['openFile', 'multiSelections'],
        filters: [{
          name: 'Audio',
          extensions: [...AUDIO_EXTS].map((ext) => ext.slice(1)),
        }],
      });
      if (result.canceled || result.filePaths.length === 0) return { imported: [] as string[] };
      files = result.filePaths;
    }
    const imported: string[] = [];
    for (const src of files) {
      const dest = importAudioIntoLibrary(src);
      if (dest) imported.push(dest);
    }
    return { imported };
  });

  ipcMain.handle('delete-library-audio', async (_, filePath: string) => {
    if (typeof filePath !== 'string' || !filePath) {
      throw new Error('No file selected');
    }
    const resolved = resolve(filePath);
    if (!isInsideDir(resolved, audioLibraryDir()) || !isAudioExtension(resolved)) {
      throw new Error('Can only delete files from the audio library folder');
    }
    if (micOutPath && resolve(micOutPath) === resolved) {
      throw new Error('Stop recording before deleting this file');
    }
    if (existsSync(resolved)) unlinkSync(resolved);
    pickedMediaPaths.delete(resolved);
    persistPickedMedia();
    return { deleted: true };
  });

  ipcMain.handle('delete-library-audio-many', async (_, filePaths: string[]) => {
    const paths = Array.isArray(filePaths) ? filePaths.filter((p) => typeof p === 'string' && p.length > 0) : [];
    let deleted = 0;
    const skipped: string[] = [];
    for (const filePath of paths) {
      const resolved = resolve(filePath);
      if (!isInsideDir(resolved, audioLibraryDir()) || !isAudioExtension(resolved)) {
        skipped.push(filePath);
        continue;
      }
      if (micOutPath && resolve(micOutPath) === resolved) {
        skipped.push(filePath);
        continue;
      }
      try {
        if (existsSync(resolved)) unlinkSync(resolved);
        pickedMediaPaths.delete(resolved);
        deleted += 1;
      } catch {
        skipped.push(filePath);
      }
    }
    persistPickedMedia();
    return { deleted, skipped };
  });

  ipcMain.handle('list-media-library', async () => {
    const audioDir = audioLibraryDir();
    const voicePath = join(homedir(), 'Documents/Canvas/Voice/speaker.wav');
    const audio: { path: string; name: string; mtime: number }[] = [];
    if (existsSync(audioDir)) {
      for (const name of readdirSync(audioDir)) {
        if (!isAudioExtension(name)) continue;
        if (/^(tts|lock|fit|vo)[-_]/i.test(name)) continue;
        let filePath = join(audioDir, name);
        if (TRANSCODE_AUDIO_EXTS.has(extname(name).toLowerCase())) {
          try {
            const converted = importAudioIntoLibrary(filePath);
            if (converted) filePath = converted;
          } catch {
            /* keep ogg entry; play will retry */
          }
        }
        try {
          audio.push({ path: filePath, name: basename(filePath), mtime: statSync(filePath).mtimeMs });
        } catch {
          // skip unreadable entries
        }
      }
      audio.sort((a, b) => b.mtime - a.mtime);
    }
    return {
      audio,
      voice_path: existsSync(voicePath) ? voicePath : null,
    };
  });

  ipcMain.handle('get-intelligence', async () => {
    const ready = await ensureSidecarReady();
    if (!ready.ok) {
      return { ok: false, error: ready.error || 'Sidecar unavailable' };
    }
    const getJson = async (path: string) => {
      const res = await net.fetch(`${SIDECAR_URL}${path}`, { signal: AbortSignal.timeout(30_000) });
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      return res.json();
    };
    try {
      const [hardware, runtime, registry, videoChoice, talkingChoice, compare] = await Promise.all([
        getJson('/api/intelligence/hardware'),
        getJson('/api/intelligence/runtime'),
        getJson('/api/intelligence/registry'),
        sidecarJson('/api/intelligence/select', { task: 'image_to_video', mode: 'best' }, 30_000),
        sidecarJson('/api/intelligence/select', { task: 'lip_sync', mode: 'best' }, 30_000),
        getJson('/api/intelligence/compare'),
      ]);
      return {
        ok: true,
        hardware,
        runtime,
        registry,
        selection: { image_to_video: videoChoice, lip_sync: talkingChoice },
        compare,
      };
    } catch (err) {
      return { ok: false, error: err instanceof Error ? err.message : String(err) };
    }
  });

  ipcMain.handle('prepare-library-audio', async (_, filePath: string) => {
    if (typeof filePath !== 'string' || !filePath) {
      throw new Error('No file selected');
    }
    const resolved = resolve(filePath);
    if (!isInsideDir(resolved, audioLibraryDir()) || !isAudioExtension(resolved)) {
      throw new Error('File is not in the audio library');
    }
    if (TRANSCODE_AUDIO_EXTS.has(extname(resolved).toLowerCase())) {
      const converted = importAudioIntoLibrary(resolved);
      if (!converted) throw new Error('Could not convert this audio for playback');
      return { path: converted, converted: converted !== resolved };
    }
    rememberPickedMedia(resolved);
    return { path: resolved, converted: false };
  });

  function findUvBin(): string | null {
    const candidates = ['/opt/homebrew/bin/uv', '/usr/local/bin/uv'];
    for (const candidate of candidates) {
      if (existsSync(candidate)) return candidate;
    }
    try {
      const found = execFileSync('which', ['uv'], { encoding: 'utf8' }).trim();
      return found || null;
    } catch {
      return null;
    }
  }

  ipcMain.handle('get-voice-engine-status', async () => voiceEngineStatusPayload());

  ipcMain.handle('install-voice-engine', async () => {
    if (voiceInstallJob.active) {
      throw new Error('Voice engine install is already running.');
    }
    voiceInstallJob.active = true;
    voiceInstallJob.stage = 'packages';
    voiceInstallJob.percent = 5;
    voiceInstallJob.detail = 'Installing Coqui TTS packages';
    broadcast('voice-engine-updated', voiceEngineStatusPayload());

    const sidecarDir = sidecarRootDir();
    const venvDir = join(sidecarDir, '.venv-tts');
    const venvPy = voiceVenvPython();
    const reqFile = join(sidecarDir, 'requirements-tts.txt');
    const uv = findUvBin();

    try {
      if (!uv) {
        throw new Error('Install uv first (brew install uv), then download XTTS in Studio → Voice.');
      }

      if (!existsSync(venvDir)) {
        const pyInstall = spawnSync(uv, ['python', 'install', '3.11'], {
          cwd: sidecarDir,
          encoding: 'utf8',
          timeout: 10 * 60 * 1000,
        });
        if (pyInstall.status !== 0 && !existsSync(venvPy)) {
          throw new Error((pyInstall.stderr || pyInstall.stdout || 'Could not install Python 3.11').slice(-400));
        }
        voiceInstallJob.percent = 12;
        voiceInstallJob.detail = 'Creating voice engine environment';
        broadcast('voice-engine-updated', voiceEngineStatusPayload());
        const venv = spawnSync(uv, ['venv', '--python', '3.11', '.venv-tts'], {
          cwd: sidecarDir,
          encoding: 'utf8',
          timeout: 2 * 60 * 1000,
        });
        if (venv.status !== 0) {
          throw new Error((venv.stderr || venv.stdout || 'Could not create voice engine environment').slice(-400));
        }
      }

      voiceInstallJob.percent = 18;
      voiceInstallJob.detail = voicePackagesReady()
        ? 'Checking voice engine'
        : existsSync(venvPy)
          ? 'Repairing voice engine dependencies'
          : 'Installing Coqui TTS (~1.7 GB packages)';
      broadcast('voice-engine-updated', voiceEngineStatusPayload());

      const pipArgs = existsSync(reqFile)
        ? ['pip', 'install', '-r', 'requirements-tts.txt', '-p', '.venv-tts']
        : ['pip', 'install', 'TTS==0.22.0', 'transformers>=4.33.0,<4.50.0', '-p', '.venv-tts'];
      const install = spawnSync(uv, pipArgs, {
        cwd: sidecarDir,
        encoding: 'utf8',
        timeout: 45 * 60 * 1000,
        maxBuffer: 16 * 1024 * 1024,
      });
      if (install.status !== 0) {
        throw new Error((install.stderr || install.stdout || 'Could not install Coqui TTS').slice(-500));
      }

      const verifyScript = voiceVerifyScript();
      const verify = spawnSync(venvPy, [verifyScript], {
        encoding: 'utf8',
        timeout: 60_000,
        env: { ...process.env, COQUI_TOS_AGREED: '1' },
      });
      if (verify.status !== 0) {
        const detail = (verify.stderr || verify.stdout || 'Voice engine verification failed').trim();
        throw new Error(detail.slice(-500));
      }

      if (!voiceWeightsReady()) {
        await downloadXttsWeights();
      }

      voiceInstallJob.percent = 100;
      voiceInstallJob.stage = 'done';
      voiceInstallJob.detail = 'XTTS ready';
      invalidateVoiceProfileCache();
      await fetchVoiceProfile(true).catch(() => { /* warm cache */ });
      broadcast('voice-engine-updated', voiceEngineStatusPayload());
      return { ok: true };
    } finally {
      voiceInstallJob.active = false;
      broadcast('voice-engine-updated', voiceEngineStatusPayload());
    }
  });

  ipcMain.handle('delete-voice-engine', async () => {
    if (voiceInstallJob.active) {
      throw new Error('Wait until the voice engine install finishes.');
    }
    const venvDir = join(sidecarRootDir(), '.venv-tts');
    if (existsSync(venvDir)) rmSync(venvDir, { recursive: true, force: true });
    if (existsSync(coquiTtsCacheDir())) rmSync(coquiTtsCacheDir(), { recursive: true, force: true });
    invalidateVoiceProfileCache();
    broadcast('voice-engine-updated', voiceEngineStatusPayload());
    return { deleted: true };
  });

  ipcMain.handle('get-lip-sync-engine-status', async () => lipSyncEngineStatusPayload());

  ipcMain.handle('install-lip-sync-engine', async () => {
    if (lipSyncInstallJob.active) {
      throw new Error('Lip-sync engine install is already running.');
    }
    if (process.platform !== 'darwin' || process.arch !== 'arm64') {
      throw new Error('This local engine requires an Apple Silicon Mac.');
    }
    lipSyncInstallJob.active = true;
    lipSyncInstallJob.stage = 'packages';
    lipSyncInstallJob.percent = 5;
    lipSyncInstallJob.detail = 'Preparing the Apple Silicon lip-sync engine';
    broadcast('lip-sync-engine-updated', lipSyncEngineStatusPayload());

    const sidecarDir = sidecarRootDir();
    const venvDir = join(sidecarDir, '.venv-lipsync');
    const venvPy = lipSyncVenvPython();
    const uv = findUvBin();
    try {
      if (!uv) {
        throw new Error('Install uv first (brew install uv), then retry.');
      }
      if (!existsSync(venvDir)) {
        const pyInstall = spawnSync(uv, ['python', 'install', '3.11'], {
          cwd: sidecarDir,
          encoding: 'utf8',
          timeout: 10 * 60 * 1000,
        });
        if (pyInstall.status !== 0 && !existsSync(venvPy)) {
          throw new Error((pyInstall.stderr || pyInstall.stdout || 'Could not install Python 3.11').slice(-500));
        }
        lipSyncInstallJob.percent = 12;
        lipSyncInstallJob.detail = 'Creating isolated lip-sync environment';
        broadcast('lip-sync-engine-updated', lipSyncEngineStatusPayload());
        const venv = spawnSync(uv, ['venv', '--python', '3.11', '.venv-lipsync'], {
          cwd: sidecarDir,
          encoding: 'utf8',
          timeout: 2 * 60 * 1000,
        });
        if (venv.status !== 0) {
          throw new Error((venv.stderr || venv.stdout || 'Could not create lip-sync environment').slice(-500));
        }
      }

      lipSyncInstallJob.percent = 22;
      lipSyncInstallJob.detail = 'Installing Core ML talking-head packages';
      broadcast('lip-sync-engine-updated', lipSyncEngineStatusPayload());
      const install = spawnSync(uv, ['pip', 'install', '-r', 'requirements-lipsync.txt', '-p', '.venv-lipsync'], {
        cwd: sidecarDir,
        encoding: 'utf8',
        timeout: 45 * 60 * 1000,
        maxBuffer: 32 * 1024 * 1024,
      });
      if (install.status !== 0) {
        throw new Error((install.stderr || install.stdout || 'Could not install lip-sync packages').slice(-800));
      }

      mkdirSync(lipSyncModelsDir(), { recursive: true });
      lipSyncInstallJob.percent = 58;
      lipSyncInstallJob.stage = 'weights';
      lipSyncInstallJob.detail = 'Downloading talking-head weights (~250 MB)';
      broadcast('lip-sync-engine-updated', lipSyncEngineStatusPayload());
      const download = spawnSync(venvPy, [
        '-c',
        "from huggingface_hub import snapshot_download; snapshot_download('ampixa/talkinghead')",
      ], {
        cwd: sidecarDir,
        encoding: 'utf8',
        timeout: 30 * 60 * 1000,
        maxBuffer: 16 * 1024 * 1024,
        env: { ...process.env, HF_HOME: lipSyncModelsDir() },
      });
      if (download.status !== 0 || !lipSyncWeightsReady()) {
        throw new Error((download.stderr || download.stdout || 'Could not download lip-sync weights').slice(-800));
      }

      lipSyncInstallJob.percent = 92;
      lipSyncInstallJob.stage = 'verify';
      lipSyncInstallJob.detail = 'Checking Core ML backend';
      broadcast('lip-sync-engine-updated', lipSyncEngineStatusPayload());
      const verify = spawnSync(venvPy, [join(sidecarDir, 'talking_head_worker.py'), '--check'], {
        cwd: sidecarDir,
        encoding: 'utf8',
        timeout: 2 * 60 * 1000,
        env: { ...process.env, HF_HOME: lipSyncModelsDir() },
      });
      if (verify.status !== 0) {
        throw new Error((verify.stderr || verify.stdout || 'Lip-sync verification failed').slice(-800));
      }

      lipSyncInstallJob.percent = 100;
      lipSyncInstallJob.stage = 'done';
      lipSyncInstallJob.detail = 'Local neural lip-sync is ready';
      broadcast('lip-sync-engine-updated', lipSyncEngineStatusPayload());
      return { ok: true };
    } finally {
      lipSyncInstallJob.active = false;
      broadcast('lip-sync-engine-updated', lipSyncEngineStatusPayload());
    }
  });

  ipcMain.handle('delete-lip-sync-engine', async () => {
    if (lipSyncInstallJob.active) {
      throw new Error('Wait until the lip-sync engine install finishes.');
    }
    const venvDir = join(sidecarRootDir(), '.venv-lipsync');
    if (existsSync(venvDir)) rmSync(venvDir, { recursive: true, force: true });
    if (existsSync(lipSyncModelsDir())) rmSync(lipSyncModelsDir(), { recursive: true, force: true });
    broadcast('lip-sync-engine-updated', lipSyncEngineStatusPayload());
    return { deleted: true };
  });

  registerOllamaIpc(ipcMain, broadcast);


  ipcMain.handle('start-mic-record', async (_, format: string = 'wav') => {
    if (micRecorder && !micRecorder.killed) {
      throw new Error('Already recording');
    }
    const ext = ['wav', 'mp3', 'flac'].includes(format) ? format : 'wav';
    const dir = join(homedir(), 'Documents/Canvas/Generated/Audio');
    mkdirSync(dir, { recursive: true });
    micOutPath = join(dir, `mic-${Date.now()}.${ext}`);
    const ffmpeg = ffmpegBin();
    micRecorder = spawn(ffmpeg, [
      '-y',
      '-f', 'avfoundation',
      '-i', ':0',
      '-ac', '1',
      '-ar', '48000',
      ...(ext === 'mp3' ? ['-c:a', 'libmp3lame', '-q:a', '2'] : ext === 'flac' ? ['-c:a', 'flac'] : ['-c:a', 'pcm_s16le']),
      micOutPath,
    ], { stdio: ['ignore', 'pipe', 'pipe'] });
    micRecorder.on('exit', () => {
      micRecorder = null;
    });
    return { file_path: micOutPath };
  });

  ipcMain.handle('stop-mic-record', async () => {
    const out = micOutPath;
    const proc = micRecorder;
    micRecorder = null;
    micOutPath = null;
    if (proc && !proc.killed) {
      proc.kill('SIGINT');
      await new Promise((resolve) => setTimeout(resolve, 800));
    }
    if (!out || !existsSync(out)) {
      throw new Error('Recording did not produce a file. Allow microphone access in System Settings.');
    }
    return { file_path: out };
  });

  ipcMain.handle('save-audio-buffer', async (_, payload: { data: ArrayBuffer; format: string; name?: string }) => {
    const dir = join(homedir(), 'Documents/Canvas/Generated/Audio');
    mkdirSync(dir, { recursive: true });
    const webm = join(dir, `capture-${Date.now()}.webm`);
    const bytes = Buffer.from(payload.data);
    if (bytes.byteLength < 256) {
      throw new Error('RECORDING_TOO_SHORT');
    }
    writeFileSync(webm, bytes);
    const fmt = payload.format || 'wav';
    const converted = await sidecarJson('/api/audio/convert', {
      input_path: webm,
      format: fmt,
      output_name: payload.name || `system-${Date.now()}`,
    });
    return { file_path: converted.file_path as string };
  });

  ipcMain.handle('get-voice-profile', async () => {
    try {
      return await fetchVoiceProfile();
    } catch {
      return {
        has_sample: false,
        file_path: null,
        tts_ready: false,
        engine: 'none',
        sample_sec: null,
        sample_warning: null,
        sample_peak_db: null,
      };
    }
  });

  ipcMain.handle('get-voice-tts-progress', async () => {
    const ready = await ensureSidecarReady();
    if (!ready.ok) {
      return { active: false, stage: 'idle', percent: 0, detail: '', elapsed_sec: 0, error: null };
    }
    const res = await net.fetch(`${SIDECAR_URL}/api/audio/tts/progress`, { signal: AbortSignal.timeout(3000) });
    return res.json();
  });

  ipcMain.handle('save-voice-sample', async (_, inputPath: string) => {
    const result = await sidecarJson('/api/audio/voice', { input_path: inputPath });
    invalidateVoiceProfileCache();
    return result;
  });

  ipcMain.handle('probe-speech', async (_, payload: {
    text: string;
    speaker_path?: string;
    language?: string;
  }) => sidecarJson('/api/audio/speech-probe', payload, 10 * 60 * 1000));

  ipcMain.handle('synthesize-voice', async (_, payload: {
    text: string;
    language?: string;
    skip_prepare?: boolean;
    prepared_text?: string;
  }) => computeRouter.runPipeline({
    kind: 'voice',
    modelId: resolveJobModel('voice', AUTO_MODEL_ID),
    remoteBody: payload as unknown as Record<string, unknown>,
    timeoutMs: 10 * 60 * 1000,
    local: async () => sidecarJson('/api/audio/tts', payload, 10 * 60 * 1000) as Promise<Record<string, unknown>>,
  }));

  ipcMain.handle('synthesize-voice-batch', async (_, payload: {
    items: Array<{ text: string; index: number; prepared_text?: string }>;
    language?: string;
    seed?: number;
    skip_prepare?: boolean;
  }) => sidecarJson('/api/audio/tts/batch', payload, 60 * 60 * 1000));

  ipcMain.handle('fit-speech-duration', async (_, payload: {
    file_path: string;
    target_sec: number;
    force?: boolean;
    fill_window?: boolean;
    match_picture?: boolean;
  }) => sidecarJson('/api/audio/fit-speech', payload, 3 * 60 * 1000));

  ipcMain.handle('stretch-video', async (_, payload: {
    path: string;
    target_sec: number;
    output_name?: string;
  }) => {
    const data = await sidecarJson('/api/video/stretch', payload, 10 * 60 * 1000);
    const out = data.file_path;
    if (typeof out === 'string' && out.trim()) rememberPickedMedia(out);
    return data;
  });

  ipcMain.handle('get-lip-sync-status', async () => {
    const ready = await ensureSidecarReady();
    if (!ready.ok) throw new Error(ready.error || 'Sidecar unavailable');
    const res = await net.fetch(`${SIDECAR_URL}/api/video/lip-sync/status`, {
      signal: AbortSignal.timeout(10_000),
    });
    if (!res.ok) throw new Error(await res.text());
    return res.json();
  });

  ipcMain.handle('lip-sync-video', async (_, payload: {
    video_path: string;
    audio_path: string;
    mode?: 'auto' | 'neural' | 'mux_only';
    output_name?: string;
    emotion?: string;
  }) => {
    const data = await sidecarJson('/api/video/lip-sync', payload, 30 * 60 * 1000);
    const out = data.file_path;
    if (typeof out === 'string' && out.trim()) {
      rememberPickedMedia(out);
      try {
        const sourceMetaPath = payload.video_path.replace(/\.[^.]+$/i, '.json');
        const sourceMeta = existsSync(sourceMetaPath)
          ? JSON.parse(readFileSync(sourceMetaPath, 'utf8')) as Record<string, unknown>
          : {};
        writeFileSync(out.replace(/\.[^.]+$/i, '.json'), JSON.stringify({
          ...sourceMeta,
          voice_applied: true,
          lip_sync_mode: data.mode_used ?? 'mux_only',
          postgen_warnings: data.warnings ?? [],
          lip_sync_quality: data.quality ?? null,
        }, null, 2), 'utf8');
      } catch {
        /* output remains valid even when optional metadata cannot be copied */
      }
    }
    return data;
  });

  ipcMain.handle('mix-voiceover-track', async (_, payload: {
    parts: Array<{ file_path: string; start_sec: number }>;
    total_sec?: number;
    output_name?: string;
  }) => {
    const data = await sidecarJson('/api/audio/voiceover-track', payload, 5 * 60 * 1000);
    const mixed = data.file_path;
    if (typeof mixed === 'string' && mixed.trim()) rememberPickedMedia(mixed);
    return data;
  });

  ipcMain.handle('enhance-audio', async (_, payload: {
    input_path: string;
    denoise?: boolean;
    normalize?: boolean;
    output_name?: string;
  }) => sidecarJson('/api/audio/enhance', payload, 10 * 60 * 1000));

  ipcMain.handle('extract-audio-from-video', async (_, payload: {
    video_path: string;
    mode?: string;
    output_dir?: string;
  }) => sidecarJson('/api/audio/extract-from-video', payload, 5 * 60 * 1000));

  ipcMain.handle('prepare-voice-text', async (_, payload: {
    text: string;
    language?: string;
    apply_stress?: boolean;
  }) => sidecarJson('/api/audio/prepare-text', payload, 120_000));

  ipcMain.handle('get-voice-lexicon', async () => {
    const ready = await ensureSidecarReady();
    if (!ready.ok) throw new Error(ready.error || 'Sidecar unavailable');
    const res = await net.fetch(`${SIDECAR_URL}/api/audio/lexicon`, { signal: AbortSignal.timeout(10000) });
    return res.json();
  });

  ipcMain.handle('fix-voice-pronunciation', async (_, payload: {
    prompt: string;
    word?: string;
    context_text?: string;
  }) => sidecarJson('/api/audio/lexicon/fix', payload, 120_000));

  ipcMain.handle('delete-voice-lexicon', async (_, word: string) => {
    const ready = await ensureSidecarReady();
    if (!ready.ok) throw new Error(ready.error || 'Sidecar unavailable');
    const res = await net.fetch(
      `${SIDECAR_URL}/api/audio/lexicon?word=${encodeURIComponent(word)}`,
      { method: 'DELETE', signal: AbortSignal.timeout(10000) },
    );
    if (!res.ok) {
      const body = await res.text();
      throw new Error(body || `HTTP ${res.status}`);
    }
    return res.json();
  });

  ipcMain.handle('apply-video-timeline', async (_, payload: {
    prompt: string;
    video_path?: string;
    audio_path?: string;
    dry_run?: boolean;
  }) => sidecarJson('/api/video/timeline', payload, 20 * 60 * 1000));

  ipcMain.handle('get-3d-status', async () => {
    const ready = await ensureSidecarReady();
    if (!ready.ok) {
      return { ready: false, detail: ready.error || 'Sidecar unavailable', weights_local: false };
    }
    const res = await net.fetch(`${SIDECAR_URL}/api/3d/status`, { signal: AbortSignal.timeout(5000) });
    return res.json();
  });

  ipcMain.handle('get-3d-progress', async () => {
    try {
      const res = await net.fetch(`${SIDECAR_URL}/api/3d/progress`, { signal: AbortSignal.timeout(2000) });
      if (!res.ok) return { stage: 'idle', percent: 0, detail: '', device: '', engine: '', weights_cached: false };
      return res.json();
    } catch {
      return { stage: 'idle', percent: 0, detail: '', device: '', engine: '', weights_cached: false };
    }
  });

  ipcMain.handle('generate-mesh', async (_, payload: {
    image_path: string;
    model_id?: string;
    output_format?: 'glb' | 'obj';
    mc_resolution?: number;
    remove_background?: boolean;
  }) => {
    const modelId = resolveJobModel('3d', payload.model_id || resolveActive3dModelId() || AUTO_MODEL_ID);
    const imageBase64 = fileToDataUrl(payload.image_path);
    const routed = await computeRouter.runPipeline({
      kind: '3d',
      modelId,
      timeoutMs: 40 * 60 * 1000,
      remoteBody: {
        image_path: '',
        image_base64: imageBase64,
        model_id: modelId,
        output_format: payload.output_format ?? 'glb',
        mc_resolution: payload.mc_resolution ?? 256,
        remove_background: payload.remove_background ?? true,
      },
      local: async (adaptedModelId) => {
        const sidecarReady = await ensureSidecarReady();
        if (!sidecarReady.ok) {
          throw new Error(sidecarReady.error || 'Sidecar unavailable');
        }
        const usedModel = adaptedModelId || modelId;
        const res = await net.fetch(`${SIDECAR_URL}/api/3d/mesh`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            image_path: payload.image_path,
            model_id: usedModel,
            output_format: payload.output_format ?? 'glb',
            mc_resolution: payload.mc_resolution ?? 256,
            remove_background: payload.remove_background ?? true,
          }),
          signal: AbortSignal.timeout(40 * 60 * 1000),
        });
        const raw = await res.text();
        let body: {
          detail?: unknown;
          job_id?: string;
          file_path?: string | null;
          model_id?: string;
          format?: string;
        } = {};
        try {
          body = raw ? (JSON.parse(raw) as typeof body) : {};
        } catch {
          body = {};
        }
        if (!res.ok) {
          throw new Error(formatSidecarDetail(body.detail, res.status, raw));
        }
        return body as Record<string, unknown>;
      },
    });
    return routed;
  });

  ipcMain.handle('open-path', async (_, filePath: string) => {
    await shell.openPath(filePath);
    return true;
  });

  ipcMain.handle('save-mesh-as', async (_, sourcePath: string) => {
    const resolved = resolveAllowedMeshFile(sourcePath);
    if (!resolved) {
      throw new Error('No mesh draft to save');
    }
    const ext = extname(resolved).replace('.', '').toLowerCase() || 'glb';
    const result = await dialog.showSaveDialog({
      title: 'Save mesh',
      defaultPath: `mesh.${ext}`,
      filters: [{ name: ext.toUpperCase(), extensions: [ext] }],
    });
    if (result.canceled || !result.filePath) return null;
    copyFileSync(resolved, result.filePath);
    return result.filePath;
  });

  ipcMain.handle('save-video-as', async (_, sourcePath: string, defaultName?: string) => {
    const resolved = resolveAllowedVideoFile(sourcePath);
    if (!resolved) {
      throw new Error('No video draft to save');
    }
    const exportDir = join(homedir(), 'Documents/Canvas/Generated/Video');
    mkdirSync(exportDir, { recursive: true });
    const stem = (defaultName || 'video')
      .replace(/\.mp4$/i, '')
      .replace(/[^a-zA-Z0-9._\u0400-\u04FF-]+/g, '-')
      .replace(/-+/g, '-')
      .slice(0, 80) || 'video';
    const result = await dialog.showSaveDialog({
      title: 'Save video',
      defaultPath: join(exportDir, `${stem}.mp4`),
      filters: [{ name: 'MP4', extensions: ['mp4'] }],
    });
    if (result.canceled || !result.filePath) return null;
    copyFileSync(resolved, result.filePath);
    return result.filePath;
  });

  ipcMain.handle('save-media-as', async (_, sourcePath: string) => {
    const resolved = resolveAllowedMediaFile(sourcePath);
    if (!resolved) {
      throw new Error('File is not available to save');
    }
    const ext = extname(resolved).replace('.', '').toLowerCase() || 'bin';
    const image = ['png', 'jpg', 'jpeg', 'webp'].includes(ext);
    const video = ['mp4', 'mov', 'm4v', 'webm', 'mkv'].includes(ext);
    const result = await dialog.showSaveDialog({
      title: image ? 'Save image' : video ? 'Save video' : 'Save file',
      defaultPath: basename(resolved),
      filters: [{ name: ext.toUpperCase(), extensions: [ext] }],
    });
    if (result.canceled || !result.filePath) return null;
    copyFileSync(resolved, result.filePath);
    return result.filePath;
  });

  ipcMain.handle('grade-video', async (_, payload: {
    video_path: string;
    prompt?: string;
    overlay_path?: string | null;
  }) => {
    const ready = await ensureSidecarReady();
    if (!ready.ok) {
      throw new Error(ready.error || 'Sidecar unavailable');
    }
    const remembered = rememberPickedMedia(payload.video_path) || payload.video_path;
    const res = await net.fetch(`${SIDECAR_URL}/api/video/grade`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        video_path: remembered,
        prompt: payload.prompt || '',
        overlay_path: payload.overlay_path || null,
      }),
      signal: AbortSignal.timeout(10 * 60 * 1000),
    });
    const body = (await res.json().catch(() => ({}))) as { detail?: unknown; file_path?: string };
    if (!res.ok) {
      const detail = typeof body.detail === 'string' ? body.detail : JSON.stringify(body.detail || '');
      throw new Error(detail || 'Could not grade video');
    }
    if (body.file_path) rememberPickedMedia(body.file_path);
    return { file_path: body.file_path ?? null };
  });

  ipcMain.handle('discard-video-draft', async (_, sourcePath: string) => {
    const resolved = resolveAllowedVideoFile(sourcePath);
    if (!resolved) return false;
    unlinkSync(resolved);
    return true;
  });

  ipcMain.handle('read-mesh-file', async (_, sourcePath: string) => {
    const resolved = resolveAllowedMeshFile(sourcePath);
    if (!resolved) throw new Error('Mesh file is not available to preview');
    const buf = readFileSync(resolved);
    return buf.buffer.slice(buf.byteOffset, buf.byteOffset + buf.byteLength);
  });

  ipcMain.handle('read-video-draft', async (_, sourcePath: string) => {
    const resolved = resolveAllowedVideoFile(sourcePath);
    if (!resolved) throw new Error('Video file is not available to preview');
    const buf = readFileSync(resolved);
    return buf.buffer.slice(buf.byteOffset, buf.byteOffset + buf.byteLength);
  });

  ipcMain.handle('read-media-file', async (_, sourcePath: string) => {
    const remembered = rememberPickedMedia(sourcePath);
    const resolved = remembered ?? resolveAllowedMediaFile(sourcePath);
    if (!resolved) throw new Error('Media file is not available to preview');
    const buf = readFileSync(resolved);
    return buf.buffer.slice(buf.byteOffset, buf.byteOffset + buf.byteLength);
  });

  ipcMain.handle('ensure-video-preview', async (_, sourcePath: string, force?: boolean) => {
    const remembered = rememberPickedMedia(sourcePath);
    const resolved = remembered ?? resolveAllowedMediaFile(sourcePath);
    if (!resolved) throw new Error('Video is not available to preview');
    return ensureH264Preview(resolved, Boolean(force));
  });

  ipcMain.handle('discard-mesh-draft', async (_, sourcePath: string) => {
    const resolved = resolveAllowedMeshFile(sourcePath);
    if (!resolved) return false;
    unlinkSync(resolved);
    return true;
  });

  ipcMain.handle('add-model', async (_, model) => {
    // We keep this for adding custom local models manually if needed
    const db = getDb();
    db.insert(models).values({
      id: model.id,
      name: model.name,
      type: model.type,
      status: 'ready',
      createdAt: new Date(),
    }).run();
    return true;
  });

  ipcMain.handle('download-model', async (_, model) => {
    const db = getDb();
    
    return setupDownload(db, model);
  });
  ipcMain.handle('retry-download', async (_, model) => {
    // Stop an in-flight download so we do not run two download.py on one folder.
    killDownload(model.id);
    const db = getDb();
    // Keep any partial download: huggingface_hub resumes .incomplete files,
    // so retrying continues from where the previous attempt stopped.
    db.delete(models).where(eq(models.id, model.id)).run();
    return setupDownload(db, model);
  });

  ipcMain.handle('delete-model', async (_, modelId: string) => {
    const db = getDb();
    db.delete(models).where(eq(models.id, modelId)).run();

    // Kill an in-flight download, then unload RAM, then delete files.
    killDownload(modelId);

    await unloadFromSidecar(modelId);

    const fs = require('fs');
    const modelDir = modelDirFor(modelId);
    if (fs.existsSync(modelDir)) {
      fs.rmSync(modelDir, { recursive: true, force: true });
    }

    if (getSettingValue(ACTIVE_MODEL_KEY) === modelId) {
      const next = listReadyModels('image')[0];
      if (next) putSettingValue(ACTIVE_MODEL_KEY, next.id);
      else getDb().delete(settings).where(eq(settings.key, ACTIVE_MODEL_KEY)).run();
    }
    if (getSettingValue(ACTIVE_3D_MODEL_KEY) === modelId) {
      const next3d = listReadyModels('3d')[0];
      if (next3d) putSettingValue(ACTIVE_3D_MODEL_KEY, next3d.id);
      else getDb().delete(settings).where(eq(settings.key, ACTIVE_3D_MODEL_KEY)).run();
    }
    if (getSettingValue(ACTIVE_VIDEO_MODEL_KEY) === modelId) {
      const nextVid = listReadyModels('video')[0];
      if (nextVid) putSettingValue(ACTIVE_VIDEO_MODEL_KEY, nextVid.id);
      else getDb().delete(settings).where(eq(settings.key, ACTIVE_VIDEO_MODEL_KEY)).run();
    }

    broadcast('models-updated');
    return true;
  });

  ipcMain.handle('get-setting', async (_, key: string) => {
    const db = getDb();
    // Assuming settings is imported from schema
    const result = db.select().from(settings).where(eq(settings.key, key)).get();
    return result ? result.value : null;
  });

  ipcMain.handle('set-setting', async (_, key: string, value: string) => {
    const db = getDb();
    db.insert(settings).values({ key, value }).onConflictDoUpdate({
      target: settings.key,
      set: { value }
    }).run();
    if (key === UI_LANGUAGE_KEY) setUiLanguage(value);
    if (
      key === 'RUNWAY_API_SECRET'
      || key === 'H3_ENDPOINT'
      || key === 'FAL_KEY'
      || key === 'SEEDANCE_API_KEY'
      || key === 'KLING_API_KEY'
      || key === 'DASHSCOPE_API_KEY'
      || key === 'WAN3_API_KEY'
      || key === 'QWEN_API_KEY'
      || key === 'LUMA_API_KEY'
    ) {
      if (key === 'RUNWAY_API_SECRET' && value.trim() && !hasH3Endpoint()) {
        putSettingValue(ACTIVE_VIDEO_MODEL_KEY, RUNWAY_MODEL_ID);
      }
      if (key === 'H3_ENDPOINT' && value.trim()) {
        putSettingValue(ACTIVE_VIDEO_MODEL_KEY, H3_MODEL_ID);
      }
      broadcast('models-updated');
    }
    return true;
  });

  // ── Content Packer ──────────────────────────────────────────────────────

  /** Open a native file-picker and return the chosen video path (or null). */
  ipcMain.handle('packer:pick-video', async () => {
    const result = await dialog.showOpenDialog({
      title: tr('Выберите видео', 'Choose a video'),
      properties: ['openFile'],
      filters: [{ name: tr('Видео', 'Video'), extensions: ['mp4', 'mov', 'mkv', 'avi', 'webm', 'm4v'] }],
    });
    return result.canceled ? null : result.filePaths[0] ?? null;
  });

  /** Probe a video file: duration, capabilities, LLM availability. */
  ipcMain.handle('packer:probe', async (_, videoPath: string) => {
    const ready = await ensureSidecarReady();
    if (!ready.ok) throw new Error(ready.error ?? 'Sidecar unavailable');
    const res = await net.fetch(`${SIDECAR_URL}/api/packer/probe`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ video_path: videoPath }),
      signal: AbortSignal.timeout(10_000),
    });
    if (!res.ok) {
      const body = await res.text();
      throw new Error(body || `HTTP ${res.status}`);
    }
    return res.json();
  });

  /** Start the packer pipeline. Returns immediately; poll packer:status for progress. */
  ipcMain.handle('packer:run', async (_, opts: {
    video_path: string;
    platforms: string[];
    clip_count: number;
    output_dir?: string;
  }) => {
    const ready = await ensureSidecarReady();
    if (!ready.ok) throw new Error(ready.error ?? 'Sidecar unavailable');
    const res = await net.fetch(`${SIDECAR_URL}/api/packer/run`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(opts),
      signal: AbortSignal.timeout(10_000),
    });
    if (!res.ok) {
      const body = await res.text();
      throw new Error(body || `HTTP ${res.status}`);
    }
    return res.json();
  });

  /** Poll current packer job state. */
  ipcMain.handle('packer:status', async () => {
    const ready = await ensureSidecarReady();
    if (!ready.ok) return { active: false, stage: 'idle', percent: 0, msg: '', error: ready.error };
    try {
      const res = await net.fetch(`${SIDECAR_URL}/api/packer/status`, {
        signal: AbortSignal.timeout(4_000),
      });
      return res.json();
    } catch {
      return { active: false, stage: 'idle', percent: 0, msg: '', error: 'unreachable' };
    }
  });

  /** Cancel the running packer job. */
  ipcMain.handle('packer:cancel', async () => {
    try {
      const res = await net.fetch(`${SIDECAR_URL}/api/packer/cancel`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({}),
        signal: AbortSignal.timeout(4_000),
      });
      return res.json();
    } catch {
      return { ok: false };
    }
  });

  /** Open a finished pack folder in Finder / Explorer. */
  ipcMain.handle('packer:open-result', async (_, dir: string) => {
    return shell.openPath(dir);
  });

  ipcMain.handle('packer:read-captions', async (_, filePath: string) => {
    if (!filePath || !existsSync(filePath)) return null;
    return readFileSync(filePath, 'utf-8');
  });
}

function setupDownload(db: ReturnType<typeof getDb>, model: any): boolean {
    // Save as downloading
    db.insert(models).values({
      id: model.id,
      name: model.name,
      type: model.type,
      status: 'downloading',
      createdAt: new Date(),
    }).onConflictDoUpdate({
      target: models.id,
      set: { status: 'downloading' }
    }).run();

    broadcast('models-updated');

    const downloadScript = join(__dirname, '../../sidecar/download.py');
    const tokenRecord = db.select().from(settings).where(eq(settings.key, 'HF_TOKEN')).get();
    const args = [downloadScript, model.id];

    // Pass the token via environment instead of argv so it does not show up
    // in the process list.
    const dlProcess = spawn('python3', args, {
      env: tokenRecord && tokenRecord.value
        ? { ...process.env, HF_TOKEN: tokenRecord.value }
        : process.env,
    });

    // Keep the process handle so delete/retry can kill it instead of leaking orphans.
    activeDownloads.set(model.id, dlProcess);

    let finalPath = '';
    let sidecarError = '';

    dlProcess.stdout.on('data', (data) => {
      const output = data.toString();
      console.log(`[Download] ${output}`);
      if (output.includes('DONE:')) {
        finalPath = output.split('DONE:')[1].trim();
      } else if (output.includes('ERROR:')) {
        // The sidecar prints the real error here; stderr only has tqdm bars.
        sidecarError = output.split('ERROR:')[1].trim();
      } else if (output.includes('PROGRESS:')) {
        const line = output.split('PROGRESS:')[1]?.trim().split('\n')[0] ?? '';
        const parts = line.split(':');
        const percent = parseInt(parts[0] ?? '', 10);
        const downloadedBytes = parseInt(parts[1] ?? '', 10);
        const totalBytes = parseInt(parts[2] ?? '', 10);
        if (!Number.isNaN(percent)) {
          broadcast('download-progress', {
            modelId: model.id,
            percent,
            downloadedBytes: Number.isNaN(downloadedBytes) ? 0 : downloadedBytes,
            totalBytes: Number.isNaN(totalBytes) ? 0 : totalBytes,
          });
        }
      }
    });

    dlProcess.stderr.on('data', (data) => {
      // tqdm progress bars — log only. Real progress is reported by the sidecar
      // as byte-based PROGRESS lines on stdout (file-count % is misleading).
      console.log(`[Download stderr] ${data}`);
    });

    dlProcess.on('close', (code) => {
      // Finished (success, error, or killed) — drop the handle.
      activeDownloads.delete(model.id);

      if (code === 0 && finalPath) {
        db.update(models)
          .set({ status: 'ready', path: finalPath, errorMessage: null })
          .where(eq(models.id, model.id))
          .run();
        if (model.type === 'image' && !getSettingValue(ACTIVE_MODEL_KEY)) {
          putSettingValue(ACTIVE_MODEL_KEY, model.id);
        }
      } else {
        const errorMsg = sidecarError || `Download failed with exit code ${code}`;
        db.update(models)
          .set({ status: 'error', errorMessage: errorMsg })
          .where(eq(models.id, model.id))
          .run();
        console.error(`Model ${model.id} failed to download: ${errorMsg}`);
        // Keep the partial download on disk: huggingface_hub resumes .incomplete
        // files, so a retry continues from where it stopped instead of starting over.
      }
      broadcast('models-updated');
    });

    return true;
}

// Register custom protocol for local assets
protocol.registerSchemesAsPrivileged([
  { scheme: 'asset', privileges: { bypassCSP: true, supportFetchAPI: true, secure: true, stream: true } },
]);

function assetPathFromUrl(url: string): string {
  const stripped = url.replace(/^asset:\/\//, '').split('?')[0];
  const decoded = decodeURIComponent(stripped);
  return decoded.startsWith('/') ? decoded : `/${decoded}`;
}

function assetContentType(filePath: string): string {
  const ext = extname(filePath).toLowerCase();
  if (ext === '.mp4' || ext === '.m4v') return 'video/mp4';
  if (ext === '.mov') return 'video/quicktime';
  if (ext === '.webm') return 'video/webm';
  if (ext === '.mkv') return 'video/x-matroska';
  if (ext === '.png') return 'image/png';
  if (ext === '.jpg' || ext === '.jpeg') return 'image/jpeg';
  if (ext === '.webp') return 'image/webp';
  if (ext === '.gif') return 'image/gif';
  if (ext === '.wav') return 'audio/wav';
  if (ext === '.mp3') return 'audio/mpeg';
  return 'application/octet-stream';
}

function serveAssetFile(request: Request): Response | Promise<Response> {
  const filePath = assetPathFromUrl(request.url);
  if (!existsSync(filePath)) {
    return new Response('Not found', { status: 404 });
  }

  try {
    const stat = statSync(filePath);
    if (!stat.isFile()) {
      return new Response('Not a file', { status: 400 });
    }
    const headers = new Headers();
    const range = request.headers.get('range');
    if (range) headers.set('Range', range);
    return net.fetch(pathToFileURL(filePath).href, {
      headers,
      bypassCustomProtocolHandlers: true,
    }).then((res) => {
      const out = new Headers(res.headers);
      if (!out.get('content-type') || out.get('content-type') === 'application/octet-stream') {
        out.set('Content-Type', assetContentType(filePath));
      }
      out.set('Accept-Ranges', 'bytes');
      return new Response(res.body, { status: res.status, statusText: res.statusText, headers: out });
    });
  } catch {
    return new Response('Unreadable', { status: 500 });
  }
}

function createWindow(): void {
  const mainWindow = new BrowserWindow({
    width: 1200,
    height: 800,
    title: 'AI Creative Workstation',
    show: false,
    autoHideMenuBar: true,
    webPreferences: {
      preload: join(__dirname, '../preload/index.mjs'),
      sandbox: false,
      autoplayPolicy: 'no-user-gesture-required',
    }
  });

  mainWindow.on('ready-to-show', () => {
    mainWindow.show();
  });

  mainWindow.webContents.setWindowOpenHandler((details) => {
    shell.openExternal(details.url);
    return { action: 'deny' };
  });

  if (is.dev && process.env['ELECTRON_RENDERER_URL']) {
    mainWindow.loadURL(process.env['ELECTRON_RENDERER_URL']);
  } else {
    mainWindow.loadFile(join(__dirname, '../renderer/index.html'));
  }
}

app.whenReady().then(() => {
  electronApp.setAppUserModelId('com.aicreativeworkstation.app');

  if (process.platform === 'darwin') {
    // macOS only exposes system-audio loopback through ScreenCaptureKit.
    // useSystemPicker triggers the native dialog (with "Share system audio").
    session.defaultSession.setDisplayMediaRequestHandler((_request, callback) => {
      callback({ audio: 'loopback' });
    }, { useSystemPicker: true });
  } else {
    session.defaultSession.setDisplayMediaRequestHandler((_request, callback) => {
      desktopCapturer.getSources({ types: ['screen'] }).then((sources) => {
        const source = sources[0];
        if (!source) {
          callback({});
          return;
        }
        callback({ video: source, audio: 'loopback' });
      }).catch(() => callback({}));
    });
  }

  // Local files for images and video preview (video needs byte-range + stream privilege).
  protocol.handle('asset', (request) => serveAssetFile(request));

  initDb();
  setUiLanguage(getSettingValue(UI_LANGUAGE_KEY));
  hardwareDetector.scanLocal();
  applyAutoModelsIfNeeded();
  setupIpc();
  void cloudBilling.syncBalance().catch(() => { /* billing is optional until a key is saved */ });

  void bootSidecar();

  app.on('browser-window-created', (_, window) => {
    optimizer.watchWindowShortcuts(window);
  });

  createWindow();

  app.on('activate', function () {
    if (BrowserWindow.getAllWindows().length === 0) createWindow();
  });
});

app.on('window-all-closed', () => {
  if (process.platform !== 'darwin') {
    app.quit();
  }
});

app.on('quit', () => {
  engineStatus = 'stopped';
  // Kill leftover download.py so they do not survive as orphans after quit.
  for (const [modelId, proc] of Array.from(activeDownloads.entries())) {
    if (proc && !proc.killed) proc.kill('SIGTERM');
    activeDownloads.delete(modelId);
  }
  if (micRecorder && !micRecorder.killed) {
    micRecorder.kill('SIGINT');
    micRecorder = null;
  }
  if (sidecarProcess) {
    sidecarProcess.kill();
    sidecarProcess = null;
  }
  stopOllamaIfStartedByApp();
});


