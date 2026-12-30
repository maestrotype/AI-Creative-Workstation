import { computeProfileName, tr } from '../shared/ui-language';
/**
 * Routes generation jobs to the local sidecar or a rented GPU endpoint,
 * then records duration and rental cost.
 */
import { safeStorage } from 'electron';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'fs';
import { dirname, extname, join } from 'path';
import { homedir } from 'os';

import {
  CLOUD_PROFILE_IDS,
  COMPUTE_PROFILES,
  DEFAULT_BASELINE_SEC,
  adaptModelForProfile,
  compareGpus,
  costUsd,
  isComputeProfileId,
  mergeProfile,
  monthKey,
  profileById,
  type ComputeJobStamp,
  type ComputeProfileId,
  type ComputeProfileOverrides,
  type ComputeProviderProfile,
  type GpuFitRow,
  type PipelineKind,
} from '../shared/compute-providers.config';
import type { HardwareDetectorService } from './hardwareDetector';
import type { CloudBillingService } from './cloudBilling';

const ACTIVE_KEY = 'compute_active_profile';
const OVERRIDES_KEY = 'compute_profile_overrides';
const KEYS_KEY = 'compute_api_keys';
const LEDGER_KEY = 'compute_cost_ledger';
const BASELINE_KEY = 'compute_local_baselines';

export interface ComputeRouterDeps {
  getSetting: (key: string) => string | null;
  putSetting: (key: string, value: string) => void;
  fetch: (url: string, init?: RequestInit) => Promise<{
    ok: boolean;
    status: number;
    json: () => Promise<unknown>;
    arrayBuffer: () => Promise<ArrayBuffer>;
  }>;
  localSidecarUrl: string;
  ensureLocalSidecar: () => Promise<{ ok: boolean; error?: string }>;
  hardware?: HardwareDetectorService;
  billing?: CloudBillingService;
}

export interface ComputePublicProfile extends ComputeProviderProfile {
  apiKeySet: boolean;
}

export interface ComputeState {
  activeProfileId: ComputeProfileId;
  profiles: ComputePublicProfile[];
  sessionCostUsd: number;
  monthCostUsd: number;
  monthKey: string;
  connection: ComputePingResult | null;
}

export interface ComputePingResult {
  profileId: ComputeProfileId;
  ok: boolean;
  sidecar: boolean;
  comfy: boolean;
  llm: boolean;
  detail: string;
  gpuName?: string;
  vramGb?: number;
  cudaVersion?: string;
}

interface Ledger {
  month: string;
  monthCostUsd: number;
  jobs: Array<ComputeJobStamp & { at: number; kind: PipelineKind }>;
}

interface PipelineRequest {
  kind: PipelineKind;
  modelId?: string;
  local: (adaptedModelId: string | undefined) => Promise<Record<string, unknown>>;
  remoteBody?: Record<string, unknown>;
  remotePath?: string;
  timeoutMs?: number;
}

function generatedRoot(): string {
  return join(homedir(), 'Documents/Canvas/Generated');
}

function encryptSecret(plain: string): string {
  if (!plain) return '';
  if (safeStorage.isEncryptionAvailable()) {
    return `enc:${safeStorage.encryptString(plain).toString('base64')}`;
  }
  return `plain:${Buffer.from(plain, 'utf8').toString('base64')}`;
}

function decryptSecret(stored: string): string {
  if (!stored) return '';
  try {
    if (stored.startsWith('enc:')) {
      return safeStorage.decryptString(Buffer.from(stored.slice(4), 'base64'));
    }
    if (stored.startsWith('plain:')) {
      return Buffer.from(stored.slice(6), 'base64').toString('utf8');
    }
  } catch {
    return '';
  }
  return '';
}

function parseJson<T>(raw: string | null, fallback: T): T {
  if (!raw) return fallback;
  try {
    return JSON.parse(raw) as T;
  } catch {
    return fallback;
  }
}

function normalizeUrl(url: string): string {
  return url.trim().replace(/\/+$/, '');
}

function sidecarPathFor(kind: PipelineKind): string {
  if (kind === 'image') return '/api/generate/image';
  if (kind === 'video') return '/api/generate/video';
  if (kind === '3d') return '/api/3d/mesh';
  if (kind === 'llm') return '/api/script/generate';
  return '/api/audio/tts';
}

function localOutputDir(kind: PipelineKind): string {
  const root = generatedRoot();
  if (kind === 'video') return join(root, 'Video');
  if (kind === '3d') return join(root, '3D');
  if (kind === 'voice') return join(root, 'Audio');
  return root;
}

export class ComputeRouterService {
  private sessionCostUsd = 0;
  private lastPing: ComputePingResult | null = null;

  constructor(private readonly deps: ComputeRouterDeps) {}

  getActiveProfileId(): ComputeProfileId {
    const raw = this.deps.getSetting(ACTIVE_KEY);
    return isComputeProfileId(raw) ? raw : 'local';
  }

  getActiveProfile(): ComputeProviderProfile {
    return this.resolveProfile(this.getActiveProfileId());
  }

  getState(): ComputeState {
    const ledger = this.readLedger();
    return {
      activeProfileId: this.getActiveProfileId(),
      profiles: COMPUTE_PROFILES.map((profile) => {
        const merged = this.resolveProfile(profile.id);
        return { ...merged, apiKeySet: Boolean(this.readApiKey(profile.id)) };
      }),
      sessionCostUsd: this.sessionCostUsd,
      monthCostUsd: ledger.monthCostUsd,
      monthKey: ledger.month,
      connection: this.lastPing,
    };
  }

  setActiveProfile(id: string): ComputeState {
    if (!isComputeProfileId(id)) {
      throw new Error(`Unknown compute profile: ${id}`);
    }
    this.deps.putSetting(ACTIVE_KEY, id);
    this.lastPing = null;
    return this.getState();
  }

  updateProfile(id: string, patch: ComputeProfileOverrides & { apiKey?: string }): ComputeState {
    if (!isComputeProfileId(id) || id === 'local') {
      throw new Error('Only cloud profiles can be edited');
    }
    const all = parseJson<Record<string, ComputeProfileOverrides>>(this.deps.getSetting(OVERRIDES_KEY), {});
    const current = all[id] || {};
    all[id] = {
      ...current,
      ...(patch.endpoint != null ? { endpoint: patch.endpoint } : {}),
      ...(patch.llmEndpoint != null ? { llmEndpoint: patch.llmEndpoint } : {}),
      ...(patch.comfyEndpoint != null ? { comfyEndpoint: patch.comfyEndpoint } : {}),
      ...(patch.hourlyRateUsd != null ? { hourlyRateUsd: patch.hourlyRateUsd } : {}),
    };
    this.deps.putSetting(OVERRIDES_KEY, JSON.stringify(all));
    if (typeof patch.apiKey === 'string') {
      const keys = parseJson<Record<string, string>>(this.deps.getSetting(KEYS_KEY), {});
      if (patch.apiKey.trim()) keys[id] = encryptSecret(patch.apiKey.trim());
      else delete keys[id];
      this.deps.putSetting(KEYS_KEY, JSON.stringify(keys));
    }
    return this.getState();
  }

  async ping(id?: string): Promise<ComputePingResult> {
    const profileId = isComputeProfileId(id) ? id : this.getActiveProfileId();
    const profile = this.resolveProfile(profileId);
    if (profile.local) {
      const ready = await this.deps.ensureLocalSidecar();
      const result: ComputePingResult = {
        profileId,
        ok: ready.ok,
        sidecar: ready.ok,
        comfy: false,
        llm: await this.probe(`${profile.llmEndpoint}/api/tags`),
        detail: ready.ok ? tr('Локальный движок отвечает', 'Local engine is responding') : (ready.error || tr('Локальный sidecar недоступен', 'Local sidecar is unavailable')),
      };
      this.lastPing = result;
      return result;
    }

    const headers = this.authHeaders(profileId);
    const sidecarUrl = normalizeUrl(profile.endpoint);
    const comfyUrl = normalizeUrl(profile.comfyEndpoint);
    const llmUrl = normalizeUrl(profile.llmEndpoint);
    const sidecar = sidecarUrl ? await this.probe(`${sidecarUrl}/health`, headers) : false;
    const comfy = comfyUrl ? await this.probe(`${comfyUrl}/system_stats`, headers) : false;
    const llm = llmUrl
      ? (await this.probe(`${llmUrl}/api/tags`, headers) || await this.probe(`${llmUrl}/v1/models`, headers))
      : false;
    let gpuName: string | undefined;
    let vramGb: number | undefined;
    let cudaVersion: string | undefined;
    if (sidecar && sidecarUrl) {
      try {
        const res = await this.deps.fetch(`${sidecarUrl}/api/compute/status`, {
          headers,
          signal: AbortSignal.timeout(4000),
        });
        if (res.ok) {
          const body = await res.json() as {
            gpu_name?: string;
            gpuName?: string;
            vram_gb?: number;
            vramGb?: number;
            cuda_version?: string;
            cudaVersion?: string;
          };
          gpuName = body.gpuName || body.gpu_name;
          vramGb = body.vramGb ?? body.vram_gb;
          cudaVersion = body.cudaVersion || body.cuda_version;
          this.deps.hardware?.rememberCloud(profileId, body);
        }
      } catch {
        /* optional */
      }
    }
    const ok = sidecar || comfy || llm;
    const bits = [
      sidecar ? 'sidecar' : null,
      comfy ? 'ComfyUI' : null,
      llm ? 'LLM' : null,
    ].filter(Boolean);
    const result: ComputePingResult = {
      profileId,
      ok,
      sidecar,
      comfy,
      llm,
      gpuName,
      vramGb,
      cudaVersion,
      detail: ok
        ? tr(`Связь есть: ${bits.join(', ')}${gpuName ? ` · ${gpuName}` : ''}`, `Connected: ${bits.join(', ')}${gpuName ? ` · ${gpuName}` : ''}`)
        : (sidecarUrl || comfyUrl || llmUrl
          ? tr('Эндпоинт не отвечает. Проверьте URL, ключ и что сервер запущен.', 'The endpoint is not responding. Check the URL, the key, and that the server is running.')
          : tr('Сначала укажите Endpoint URL в Студии.', 'Set the Endpoint URL in Studio first.')),
    };
    this.lastPing = result;
    return result;
  }

  compare(kind: PipelineKind, modelId?: string): GpuFitRow[] {
    const baselines = parseJson<Partial<Record<PipelineKind, number>>>(this.deps.getSetting(BASELINE_KEY), {});
    const rates: Partial<Record<ComputeProfileId, number>> = {};
    for (const profile of COMPUTE_PROFILES) {
      rates[profile.id] = this.resolveProfile(profile.id).hourlyRateUsd;
    }
    return compareGpus({
      kind,
      modelId,
      baselineSec: baselines[kind] || DEFAULT_BASELINE_SEC[kind],
      rates,
    });
  }

  stampForFile(filePath: string | null | undefined): ComputeJobStamp | null {
    if (!filePath) return null;
    const side = filePath.replace(/\.[^.]+$/i, '.json');
    if (!existsSync(side)) return null;
    try {
      const meta = JSON.parse(readFileSync(side, 'utf8')) as { compute?: ComputeJobStamp };
      return meta.compute ?? null;
    } catch {
      return null;
    }
  }

  async runPipeline(request: PipelineRequest): Promise<Record<string, unknown>> {
    const profile = this.getActiveProfile();
    if (!profile.local && this.deps.billing) {
      await this.deps.billing.assertCanRun(profile.id, request.kind, profile.hourlyRateUsd);
    }
    const adapted = adaptModelForProfile(request.modelId, request.kind, profile);
    const started = Date.now();

    let result: Record<string, unknown>;
    if (profile.local) {
      result = await request.local(adapted.modelId);
    } else {
      result = await this.runRemote(profile, request, adapted.modelId);
    }

    const durationSec = Math.max(0.1, (Date.now() - started) / 1000);
    const stamp = this.recordJob({
      kind: request.kind,
      profile,
      durationSec,
      modelId: request.modelId,
      adaptedModelId: adapted.modelId,
    });
    const filePath = typeof result.file_path === 'string' ? result.file_path : null;
    if (filePath) this.writeStamp(filePath, stamp);
    if (profile.local) this.rememberBaseline(request.kind, durationSec);
    else {
      this.deps.billing?.recordUsage({
        profileId: profile.id,
        gpuModel: profile.shortName,
        taskType: request.kind,
        durationSec: stamp.durationSec,
        costUsd: stamp.costUsd,
      });
    }

    return {
      ...result,
      model_id: (typeof result.model_id === 'string' && result.model_id) || adapted.modelId || request.modelId,
      compute: stamp,
      compute_note: adapted.reason,
    };
  }

  async runLLM<T>(local: () => Promise<T>, remoteBody?: Record<string, unknown>): Promise<T> {
    const profile = this.getActiveProfile();
    if (!profile.local && this.deps.billing) {
      await this.deps.billing.assertCanRun(profile.id, 'llm', profile.hourlyRateUsd);
    }
    const started = Date.now();
    let result: T;
    if (profile.local) {
      result = await local();
    } else {
      const remote = await this.runRemote(profile, {
        kind: 'llm',
        local: async () => ({}),
        remoteBody: remoteBody || {},
        remotePath: '/api/script/generate',
        timeoutMs: 60 * 60 * 1000,
      }, undefined);
      result = remote as T;
    }
    const durationSec = Math.max(0.1, (Date.now() - started) / 1000);
    const stamp = this.recordJob({
      kind: 'llm',
      profile,
      durationSec,
    });
    if (profile.local) this.rememberBaseline('llm', durationSec);
    else {
      this.deps.billing?.recordUsage({
        profileId: profile.id,
        gpuModel: profile.shortName,
        taskType: 'llm',
        durationSec: stamp.durationSec,
        costUsd: stamp.costUsd,
      });
    }
    return result;
  }

  private resolveProfile(id: ComputeProfileId): ComputeProviderProfile {
    const base = profileById(id);
    if (base.local) {
      return { ...base, endpoint: this.deps.localSidecarUrl };
    }
    const all = parseJson<Record<string, ComputeProfileOverrides>>(this.deps.getSetting(OVERRIDES_KEY), {});
    return mergeProfile(base, all[id]);
  }

  private readApiKey(id: ComputeProfileId): string {
    if (id === 'local') return '';
    const keys = parseJson<Record<string, string>>(this.deps.getSetting(KEYS_KEY), {});
    return decryptSecret(keys[id] || '');
  }

  private authHeaders(id: ComputeProfileId): Record<string, string> {
    const key = this.readApiKey(id);
    return key ? { Authorization: `Bearer ${key}` } : {};
  }

  private async probe(url: string, headers: Record<string, string> = {}): Promise<boolean> {
    try {
      const res = await this.deps.fetch(url, { headers, signal: AbortSignal.timeout(4000) });
      return res.ok;
    } catch {
      return false;
    }
  }

  private async runRemote(
    profile: ComputeProviderProfile,
    request: PipelineRequest,
    adaptedModelId: string | undefined,
  ): Promise<Record<string, unknown>> {
    const endpoint = normalizeUrl(profile.endpoint);
    if (!endpoint) {
      throw new Error(
        tr(`COMPUTE_ENDPOINT_MISSING: Укажите sidecar URL для ${profile.name} в Студии → Модели и ресурсы.`, `COMPUTE_ENDPOINT_MISSING: Set the sidecar URL for ${computeProfileName(profile.name)} in Models & Resources.`),
      );
    }
    const ping = await this.ping(profile.id);
    if (!ping.sidecar) {
      throw new Error(
        ping.comfy
          ? tr(`На ${profile.shortName} отвечает ComfyUI, но генерация приложения идёт через sidecar (:57291). Запустите sidecar на арендованной машине.`, `ComfyUI responds on ${profile.shortName}, but generation runs through the sidecar (:57291). Start the sidecar on the rented machine.`)
          : `COMPUTE_UNREACHABLE: ${ping.detail}`,
      );
    }

    const body = { ...(request.remoteBody || {}) };
    if (adaptedModelId) body.model_id = adaptedModelId;
    if (profile.precisionMode === 'fp4_quant') {
      body.lowvram = true;
    }

    const path = request.remotePath || sidecarPathFor(request.kind);
    const timeoutMs = request.timeoutMs ?? (request.kind === 'video' ? 60 * 60 * 1000 : 20 * 60 * 1000);
    const res = await this.deps.fetch(`${endpoint}${path}`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        ...this.authHeaders(profile.id),
      },
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(timeoutMs),
    });
    const payload = await res.json().catch(() => ({})) as Record<string, unknown> & { detail?: unknown };
    if (!res.ok) {
      throw new Error(payload.detail != null ? String(payload.detail).slice(0, 400) : `HTTP ${res.status}`);
    }
    const remotePath = typeof payload.file_path === 'string' ? payload.file_path : null;
    if (remotePath) {
      payload.file_path = await this.downloadRemoteFile(profile, remotePath, request.kind);
    }
    return payload;
  }

  private async downloadRemoteFile(
    profile: ComputeProviderProfile,
    remotePath: string,
    kind: PipelineKind,
  ): Promise<string> {
    const endpoint = normalizeUrl(profile.endpoint);
    const url = `${endpoint}/api/compute/file?path=${encodeURIComponent(remotePath)}`;
    const res = await this.deps.fetch(url, {
      headers: this.authHeaders(profile.id),
      signal: AbortSignal.timeout(5 * 60 * 1000),
    });
    if (!res.ok) {
      throw new Error(tr(`Не удалось скачать результат с ${profile.shortName}: HTTP ${res.status}`, `Could not download the result from ${profile.shortName}: HTTP ${res.status}`));
    }
    const bytes = Buffer.from(await res.arrayBuffer());
    const dir = localOutputDir(kind);
    mkdirSync(dir, { recursive: true });
    const ext = extname(remotePath) || (kind === 'video' ? '.mp4' : kind === '3d' ? '.glb' : '.png');
    const localPath = join(dir, `cloud-${profile.id}-${Date.now()}${ext}`);
    writeFileSync(localPath, bytes);
    return localPath;
  }

  private recordJob(input: {
    kind: PipelineKind;
    profile: ComputeProviderProfile;
    durationSec: number;
    modelId?: string;
    adaptedModelId?: string;
  }): ComputeJobStamp {
    const stamp: ComputeJobStamp = {
      profileId: input.profile.id,
      profileName: input.profile.name,
      shortName: input.profile.shortName,
      durationSec: Math.round(input.durationSec * 10) / 10,
      costUsd: costUsd(input.durationSec, input.profile.hourlyRateUsd),
      modelId: input.modelId,
      adaptedModelId: input.adaptedModelId,
      precisionMode: input.profile.precisionMode,
    };
    this.sessionCostUsd += stamp.costUsd;
    const ledger = this.readLedger();
    ledger.monthCostUsd += stamp.costUsd;
    ledger.jobs.unshift({ ...stamp, at: Date.now(), kind: input.kind });
    ledger.jobs = ledger.jobs.slice(0, 200);
    this.deps.putSetting(LEDGER_KEY, JSON.stringify(ledger));
    return stamp;
  }

  private readLedger(): Ledger {
    const currentMonth = monthKey();
    const stored = parseJson<Ledger>(this.deps.getSetting(LEDGER_KEY), {
      month: currentMonth,
      monthCostUsd: 0,
      jobs: [],
    });
    if (stored.month !== currentMonth) {
      return { month: currentMonth, monthCostUsd: 0, jobs: stored.jobs || [] };
    }
    return stored;
  }

  private rememberBaseline(kind: PipelineKind, durationSec: number): void {
    const baselines = parseJson<Partial<Record<PipelineKind, number>>>(this.deps.getSetting(BASELINE_KEY), {});
    const prev = baselines[kind];
    baselines[kind] = prev && prev > 0 ? (prev * 0.6 + durationSec * 0.4) : durationSec;
    this.deps.putSetting(BASELINE_KEY, JSON.stringify(baselines));
  }

  private writeStamp(filePath: string, stamp: ComputeJobStamp): void {
    const side = filePath.replace(/\.[^.]+$/i, '.json');
    let meta: Record<string, unknown> = {};
    if (existsSync(side)) {
      try {
        meta = JSON.parse(readFileSync(side, 'utf8')) as Record<string, unknown>;
      } catch {
        meta = {};
      }
    }
    meta.compute = stamp;
    try {
      mkdirSync(dirname(side), { recursive: true });
      writeFileSync(side, JSON.stringify(meta, null, 2), 'utf8');
    } catch {
      /* keep the media even if the stamp cannot be written */
    }
  }
}

export function isCloudProfile(id: ComputeProfileId): boolean {
  return CLOUD_PROFILE_IDS.includes(id);
}
