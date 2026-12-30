import { tr } from './ui-language';
/**
 * Cloud provider billing math and account status.
 */

import { costUsd, DEFAULT_BASELINE_SEC, SPEED_VS_M4_MAX, type ComputeProfileId, type PipelineKind } from './compute-providers.config';

export type CloudProviderId = 'runpod' | 'vast' | 'fal';
export type BillingAccountStatus = 'unregistered' | 'invalid_key' | 'active' | 'low_balance';

export const LOW_BALANCE_USD = 0.5;

export const PROVIDER_KEY_URLS: Record<CloudProviderId, string> = {
  runpod: 'https://www.runpod.io/console/user/settings',
  vast: 'https://cloud.vast.ai/manage-keys/',
  fal: 'https://fal.ai/dashboard/keys',
};

export interface BillingAccount {
  provider: CloudProviderId | null;
  status: BillingAccountStatus;
  email?: string;
  accountId?: string;
  balanceUsd: number;
  syncedAt: number | null;
  detail: string;
}

export interface UsageLedgerEntry {
  timestamp: number;
  provider: string;
  gpuModel: string;
  taskType: PipelineKind;
  durationSec: number;
  tokensUsed?: number;
  costUsd: number;
  balanceAfterUsd: number | null;
}

export interface GpuBudgetForecast {
  profileId: ComputeProfileId;
  shortName: string;
  remainingMinutes: number;
  estimatedVideos: number;
}

export function accountStatusFrom(input: {
  hasKey: boolean;
  authorized: boolean;
  found: boolean;
  balanceUsd: number;
}): BillingAccountStatus {
  if (!input.hasKey) return 'unregistered';
  if (!input.authorized) return 'invalid_key';
  if (!input.found) return 'unregistered';
  if (input.balanceUsd < LOW_BALANCE_USD) return 'low_balance';
  return 'active';
}

export function remainingMinutes(balanceUsd: number, hourlyRateUsd: number): number {
  if (!Number.isFinite(balanceUsd) || balanceUsd <= 0) return 0;
  if (!Number.isFinite(hourlyRateUsd) || hourlyRateUsd <= 0) return 0;
  return (balanceUsd / hourlyRateUsd) * 60;
}

export function estimatedCostPerVideo(profileId: ComputeProfileId, hourlyRateUsd: number, baselineSec = DEFAULT_BASELINE_SEC.video): number {
  const speed = SPEED_VS_M4_MAX[profileId] || 1;
  const estimatedSec = Math.max(1, baselineSec / speed);
  return costUsd(estimatedSec, hourlyRateUsd);
}

export function estimatedVideos(balanceUsd: number, costPerVideo: number): number {
  if (!Number.isFinite(balanceUsd) || balanceUsd <= 0) return 0;
  if (!Number.isFinite(costPerVideo) || costPerVideo <= 0) return 0;
  return Math.floor(balanceUsd / costPerVideo);
}

export function formatRemainingBudget(minutes: number): string {
  const total = Math.max(0, Math.round(minutes));
  const hours = Math.floor(total / 60);
  const mins = total % 60;
  if (hours <= 0) return tr(`${mins} мин`, `${mins} min`);
  return tr(`${hours} ч ${mins} мин`, `${hours}h ${mins}m`);
}

export function isCloudProviderId(value: string | null | undefined): value is CloudProviderId {
  return value === 'runpod' || value === 'vast' || value === 'fal';
}
