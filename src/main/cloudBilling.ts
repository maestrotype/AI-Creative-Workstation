import { tr } from '../shared/ui-language';
/**
 * Verifies RunPod / Vast.ai / fal.ai accounts and tracks cloud spend.
 */
import { safeStorage } from 'electron';

import {
  CLOUD_PROFILE_IDS,
  COMPUTE_PROFILES,
  costUsd,
  DEFAULT_BASELINE_SEC,
  type ComputeProfileId,
  type PipelineKind,
} from '../shared/compute-providers.config';
import {
  accountStatusFrom,
  estimatedCostPerVideo,
  estimatedVideos,
  formatRemainingBudget,
  isCloudProviderId,
  remainingMinutes,
  type BillingAccount,
  type CloudProviderId,
  type GpuBudgetForecast,
  type UsageLedgerEntry,
} from '../shared/cloud-billing';

const PROVIDER_KEY = 'compute_billing_providers';
const BILLING_KEYS = 'compute_billing_keys';
const ACCOUNT_KEY = 'compute_billing_account';
const USAGE_KEY = 'compute_usage_ledger';

export interface CloudBillingDeps {
  getSetting: (key: string) => string | null;
  putSetting: (key: string, value: string) => void;
  fetch: (url: string, init?: RequestInit) => Promise<{
    ok: boolean;
    status: number;
    json: () => Promise<unknown>;
    text?: () => Promise<string>;
  }>;
  hourlyRate: (id: ComputeProfileId) => number;
  activeProfileId: () => ComputeProfileId;
}

export interface BillingPublicState {
  account: BillingAccount;
  billingKeySet: boolean;
  sessionSpendUsd: number;
  todaySpendUsd: number;
  lifetimeSpendUsd: number;
  forecasts: GpuBudgetForecast[];
  forecastText: string;
  ledger: UsageLedgerEntry[];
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

function emptyAccount(): BillingAccount {
  return {
    provider: null,
    status: 'unregistered',
    balanceUsd: 0,
    syncedAt: null,
    detail: tr('Ключ облачного провайдера не добавлен', 'No cloud provider key added'),
  };
}

function asNumber(value: unknown): number {
  const n = typeof value === 'number' ? value : Number(value);
  return Number.isFinite(n) ? n : 0;
}

export class CloudBillingService {
  private sessionSpendUsd = 0;
  private syncTimer: ReturnType<typeof setTimeout> | null = null;

  constructor(private readonly deps: CloudBillingDeps) {}

  getProvider(profileId: ComputeProfileId): CloudProviderId | null {
    const all = parseJson<Record<string, string>>(this.deps.getSetting(PROVIDER_KEY), {});
    return isCloudProviderId(all[profileId]) ? all[profileId] : null;
  }

  setProvider(profileId: ComputeProfileId, provider: string): void {
    if (profileId === 'local' || !isCloudProviderId(provider)) return;
    const all = parseJson<Record<string, string>>(this.deps.getSetting(PROVIDER_KEY), {});
    all[profileId] = provider;
    this.deps.putSetting(PROVIDER_KEY, JSON.stringify(all));
  }

  saveBillingKey(profileId: ComputeProfileId, apiKey: string): void {
    if (profileId === 'local') return;
    const keys = parseJson<Record<string, string>>(this.deps.getSetting(BILLING_KEYS), {});
    if (apiKey.trim()) keys[profileId] = encryptSecret(apiKey.trim());
    else delete keys[profileId];
    this.deps.putSetting(BILLING_KEYS, JSON.stringify(keys));
  }

  hasBillingKey(profileId = this.deps.activeProfileId()): boolean {
    return Boolean(this.readBillingKey(profileId));
  }

  getState(): BillingPublicState {
    const account = this.readAccount();
    const ledger = this.readLedger();
    const today = new Date().toISOString().slice(0, 10);
    const todaySpendUsd = ledger
      .filter((row) => new Date(row.timestamp).toISOString().slice(0, 10) === today)
      .reduce((sum, row) => sum + row.costUsd, 0);
    const lifetimeSpendUsd = ledger.reduce((sum, row) => sum + row.costUsd, 0);
    const forecasts = COMPUTE_PROFILES
      .filter((profile) => !profile.local)
      .map((profile) => {
        const hourly = this.deps.hourlyRate(profile.id);
        const perVideo = estimatedCostPerVideo(profile.id, hourly);
        return {
          profileId: profile.id,
          shortName: profile.shortName,
          remainingMinutes: remainingMinutes(account.balanceUsd, hourly),
          estimatedVideos: estimatedVideos(account.balanceUsd, perVideo),
        };
      });
    const active = forecasts.find((row) => row.profileId === this.deps.activeProfileId()) || forecasts[forecasts.length - 1];
    const forecastText = active
      ? tr(`Хватит примерно на ~${formatRemainingBudget(active.remainingMinutes)} работы ${active.shortName} или ~${active.estimatedVideos} видеороликов`, `Enough for about ${formatRemainingBudget(active.remainingMinutes)} on ${active.shortName} or ~${active.estimatedVideos} videos`)
      : '';
    return {
      account,
      billingKeySet: this.hasBillingKey(),
      sessionSpendUsd: this.sessionSpendUsd,
      todaySpendUsd,
      lifetimeSpendUsd,
      forecasts,
      forecastText,
      ledger: ledger.slice(0, 40),
    };
  }

  async verifyAccount(profileId?: ComputeProfileId): Promise<BillingAccount> {
    const id = profileId && profileId !== 'local' ? profileId : this.firstCloudWithKey();
    if (!id) {
      const account = emptyAccount();
      this.writeAccount(account);
      return account;
    }
    const provider = this.getProvider(id);
    const apiKey = this.readBillingKey(id);
    if (!provider || !apiKey) {
      const account = emptyAccount();
      this.writeAccount(account);
      return account;
    }
    const probed = await this.probeProvider(provider, apiKey);
    const status = accountStatusFrom({
      hasKey: true,
      authorized: probed.authorized,
      found: probed.found,
      balanceUsd: probed.balanceUsd,
    });
    const account: BillingAccount = {
      provider,
      status,
      email: probed.email,
      accountId: probed.accountId,
      balanceUsd: probed.balanceUsd,
      syncedAt: Date.now(),
      detail: status === 'invalid_key'
        ? tr('Ключ отклонён провайдером', 'The provider rejected the key')
        : status === 'unregistered'
          ? tr('Аккаунт не найден', 'Account not found')
          : status === 'low_balance'
            ? tr(`Мало средств (${probed.balanceUsd.toFixed(2)})`, `Low balance (${probed.balanceUsd.toFixed(2)})`)
            : tr(`Аккаунт активен${probed.email ? ` (${probed.email})` : ''}`, `Account active${probed.email ? ` (${probed.email})` : ''}`),
    };
    this.writeAccount(account);
    return account;
  }

  async syncBalance(): Promise<BillingAccount> {
    return this.verifyAccount(this.deps.activeProfileId() === 'local' ? undefined : this.deps.activeProfileId());
  }

  scheduleSyncAfterJob(): void {
    if (this.syncTimer) clearTimeout(this.syncTimer);
    this.syncTimer = setTimeout(() => {
      void this.syncBalance().catch(() => { /* provider can lag */ });
    }, 2500);
  }

  recordUsage(input: {
    profileId: ComputeProfileId;
    gpuModel: string;
    taskType: PipelineKind;
    durationSec: number;
    costUsd: number;
    tokensUsed?: number;
  }): void {
    if (input.profileId === 'local' || input.costUsd <= 0) return;
    const account = this.readAccount();
    const entry: UsageLedgerEntry = {
      timestamp: Date.now(),
      provider: this.getProvider(input.profileId) || 'cloud',
      gpuModel: input.gpuModel,
      taskType: input.taskType,
      durationSec: input.durationSec,
      tokensUsed: input.tokensUsed,
      costUsd: input.costUsd,
      balanceAfterUsd: account.syncedAt ? Math.max(0, account.balanceUsd - input.costUsd) : null,
    };
    this.sessionSpendUsd += input.costUsd;
    const ledger = this.readLedger();
    ledger.unshift(entry);
    this.deps.putSetting(USAGE_KEY, JSON.stringify(ledger.slice(0, 500)));
    this.scheduleSyncAfterJob();
  }

  async assertCanRun(profileId: ComputeProfileId, kind: PipelineKind, hourlyRateUsd: number): Promise<void> {
    if (profileId === 'local') return;
    if (!this.hasBillingKey(profileId) && !this.hasAnyBillingKey()) return;
    let account = this.readAccount();
    if (!account.syncedAt || Date.now() - account.syncedAt > 60_000) {
      account = await this.verifyAccount(profileId);
    }
    if (account.status === 'unregistered' || account.status === 'invalid_key') return;
    const estimate = costUsd(
      DEFAULT_BASELINE_SEC[kind] / 1,
      hourlyRateUsd,
    );
    if (account.balanceUsd <= 0 || account.balanceUsd < estimate) {
      const gpu = COMPUTE_PROFILES.find((profile) => profile.id === profileId)?.shortName || 'GPU';
      throw new Error(
        tr(`Недостаточно средств на балансе провайдера для запуска на ${gpu}. Пополните счет или переключитесь на локальный M4 Max.`, `Not enough provider balance to run on ${gpu}. Top up or switch to the local M4 Max.`),
      );
    }
  }

  private firstCloudWithKey(): ComputeProfileId | null {
    for (const id of CLOUD_PROFILE_IDS) {
      if (this.readBillingKey(id) && this.getProvider(id)) return id;
    }
    return null;
  }

  private hasAnyBillingKey(): boolean {
    return CLOUD_PROFILE_IDS.some((id) => this.readBillingKey(id));
  }

  private readBillingKey(profileId: ComputeProfileId): string {
    const keys = parseJson<Record<string, string>>(this.deps.getSetting(BILLING_KEYS), {});
    return decryptSecret(keys[profileId] || '');
  }

  private readAccount(): BillingAccount {
    return parseJson<BillingAccount>(this.deps.getSetting(ACCOUNT_KEY), emptyAccount());
  }

  private writeAccount(account: BillingAccount): void {
    this.deps.putSetting(ACCOUNT_KEY, JSON.stringify(account));
  }

  private readLedger(): UsageLedgerEntry[] {
    return parseJson<UsageLedgerEntry[]>(this.deps.getSetting(USAGE_KEY), []);
  }

  private async probeProvider(provider: CloudProviderId, apiKey: string): Promise<{
    authorized: boolean;
    found: boolean;
    balanceUsd: number;
    email?: string;
    accountId?: string;
  }> {
    if (provider === 'runpod') return this.probeRunpod(apiKey);
    if (provider === 'vast') return this.probeVast(apiKey);
    return this.probeFal(apiKey);
  }

  private async probeRunpod(apiKey: string) {
    try {
      const res = await this.deps.fetch('https://api.runpod.io/graphql', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${apiKey}`,
        },
        body: JSON.stringify({
          query: 'query { myself { id email currentSpendPerHr clientBalance currentBalance } }',
        }),
        signal: AbortSignal.timeout(8000),
      });
      if (res.status === 401 || res.status === 403) {
        return { authorized: false, found: false, balanceUsd: 0 };
      }
      const body = await res.json() as {
        data?: { myself?: { id?: string; email?: string; clientBalance?: number; currentBalance?: number } };
        errors?: unknown;
      };
      const me = body.data?.myself;
      if (!me) return { authorized: res.ok, found: false, balanceUsd: 0 };
      return {
        authorized: true,
        found: true,
        balanceUsd: asNumber(me.clientBalance ?? me.currentBalance),
        email: me.email,
        accountId: me.id,
      };
    } catch {
      return { authorized: false, found: false, balanceUsd: 0 };
    }
  }

  private async probeVast(apiKey: string) {
    try {
      const res = await this.deps.fetch('https://console.vast.ai/api/v0/users/current/', {
        headers: { Authorization: `Bearer ${apiKey}` },
        signal: AbortSignal.timeout(8000),
      });
      if (res.status === 401 || res.status === 403) {
        return { authorized: false, found: false, balanceUsd: 0 };
      }
      if (!res.ok) {
        const alt = await this.deps.fetch(`https://console.vast.ai/api/v0/users/current/?api_key=${encodeURIComponent(apiKey)}`, {
          signal: AbortSignal.timeout(8000),
        });
        if (alt.status === 401 || alt.status === 403) {
          return { authorized: false, found: false, balanceUsd: 0 };
        }
        if (!alt.ok) return { authorized: false, found: false, balanceUsd: 0 };
        return this.readVastBody(await alt.json());
      }
      return this.readVastBody(await res.json());
    } catch {
      return { authorized: false, found: false, balanceUsd: 0 };
    }
  }

  private readVastBody(body: unknown) {
    const row = body as { id?: number | string; email?: string; balance?: number; credit?: number };
    if (!row || (row.id == null && !row.email)) {
      return { authorized: true, found: false, balanceUsd: 0 };
    }
    return {
      authorized: true,
      found: true,
      balanceUsd: asNumber(row.balance ?? row.credit),
      email: row.email,
      accountId: row.id != null ? String(row.id) : undefined,
    };
  }

  private async probeFal(apiKey: string) {
    const headers = { Authorization: `Key ${apiKey}` };
    const urls = [
      'https://rest.alpha.fal.ai/billing/user_details',
      'https://api.fal.ai/v1/account/billing',
    ];
    for (const url of urls) {
      try {
        const res = await this.deps.fetch(url, { headers, signal: AbortSignal.timeout(8000) });
        if (res.status === 401 || res.status === 403) {
          return { authorized: false, found: false, balanceUsd: 0 };
        }
        if (!res.ok) continue;
        const body = await res.json() as {
          email?: string;
          user_id?: string;
          balance?: number;
          credits?: number;
          user?: { email?: string; id?: string };
        };
        return {
          authorized: true,
          found: true,
          balanceUsd: asNumber(body.balance ?? body.credits),
          email: body.email || body.user?.email,
          accountId: body.user_id || body.user?.id,
        };
      } catch {
        /* try next endpoint */
      }
    }
    return { authorized: false, found: false, balanceUsd: 0 };
  }
}
