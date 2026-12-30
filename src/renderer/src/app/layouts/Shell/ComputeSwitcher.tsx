import { useEffect, useState } from 'react';
import type { ReactNode } from 'react';
import { useTranslation } from 'react-i18next';
import { Link } from 'react-router-dom';

import { formatUsd } from '@shared/compute-providers.config';
import { formatHardwareLabel, type HardwarePassport } from '@shared/hardware-detect';
import styles from './ComputeSwitcher.module.css';

type ComputeState = Awaited<ReturnType<NonNullable<Window['api']>['getComputeState']>>;

const ICONS: Record<string, string> = {
  local: '💻',
  cloud_rtx_5060ti_16gb: '☁️',
  cloud_rtx_5070ti_16gb: '☁️',
  cloud_rtx_5090_32gb: '🚀',
};

export function ComputeSwitcher(): ReactNode {
  const { t } = useTranslation();
  const [state, setState] = useState<ComputeState | null>(null);
  const [pingOk, setPingOk] = useState<boolean | null>(null);

  useEffect(() => {
    let cancelled = false;
    const pull = async () => {
      if (!window.api?.getComputeState) return;
      try {
        const next = await window.api.getComputeState();
        if (cancelled) return;
        setState(next);
        const ping = await window.api.pingComputeProfile?.(next.activeProfileId);
        if (!cancelled) setPingOk(Boolean(ping?.ok));
      } catch {
        if (!cancelled) setPingOk(false);
      }
    };
    void pull();
    const timer = window.setInterval(() => { void pull(); }, 8000);
    return () => {
      cancelled = true;
      window.clearInterval(timer);
    };
  }, []);

  if (!state) return null;
  const active = state.profiles.find((profile) => profile.id === state.activeProfileId) || state.profiles[0];
  const hardwareLabel = (state.hardware ? formatHardwareLabel(state.hardware as HardwarePassport) : '')
    || (active?.local ? t('compute.local_short') : active?.shortName);
  const billing = state.billing;
  const account = billing?.account;
  const cloudActive = Boolean(active && !active.local);
  const low = account?.status === 'low_balance' || (cloudActive && (account?.balanceUsd ?? 0) < 0.5 && account?.status !== 'unregistered');

  return (
    <div className={styles.cluster}>
      <div className={styles.wrap}>
        <label className={styles.label}>
          <span className={styles.sr}>{t('compute.switcher')}</span>
          <select
            className={styles.select}
            value={state.activeProfileId}
            onChange={(event) => {
              const id = event.target.value;
              void window.api?.setComputeProfile?.(id).then(async (next) => {
                setState(next);
                const ping = await window.api?.pingComputeProfile?.(id);
                setPingOk(Boolean(ping?.ok));
              });
            }}
          >
            {state.profiles.map((profile) => (
              <option key={profile.id} value={profile.id}>
                {ICONS[profile.id] || ''} {profile.local ? t('compute.local_short') : profile.shortName}
              </option>
            ))}
          </select>
        </label>
        <span className={styles.hw} title={hardwareLabel}>{hardwareLabel}</span>
        <span
          className={styles.dot}
          data-ok={pingOk === true ? 'true' : pingOk === false ? 'false' : 'unknown'}
          title={pingOk ? t('compute.connected') : t('compute.disconnected')}
        />
        {active && !active.local ? (
          <span className={styles.rate}>{t('compute.rate', { rate: active.hourlyRateUsd.toFixed(2) })}</span>
        ) : null}
      </div>
      {cloudActive ? (
        !billing?.billingKeySet || account?.status === 'unregistered' || account?.status === 'invalid_key' ? (
          <Link className={styles.badge} data-tone="warn" to="/studio?tab=cloud">
            {t('compute.connect_cloud')}
          </Link>
        ) : (
          <Link
            className={styles.badge}
            data-tone={low ? 'low' : 'ok'}
            to="/studio?tab=cloud"
            title={account?.detail}
          >
            {low
              ? t('compute.low_balance', { amount: formatUsd(account?.balanceUsd ?? 0) })
              : t('compute.balance_chip', {
                balance: formatUsd(account?.balanceUsd ?? 0),
                session: formatUsd(billing?.sessionSpendUsd ?? state.sessionCostUsd),
              })}
          </Link>
        )
      ) : null}
    </div>
  );
}
