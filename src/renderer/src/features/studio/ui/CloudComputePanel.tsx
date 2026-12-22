import { useEffect, useMemo, useState } from 'react';
import type { ReactNode } from 'react';
import { useTranslation } from 'react-i18next';

import { formatDurationSec, formatUsd } from '@shared/compute-providers.config';
import styles from './CloudComputePanel.module.css';

type ComputeState = Awaited<ReturnType<NonNullable<Window['api']>['getComputeState']>>;
type CompareRow = Awaited<ReturnType<NonNullable<Window['api']>['compareComputeGpus']>>[number];

const CLOUD_IDS = ['cloud_rtx_5060ti_16gb', 'cloud_rtx_5070ti_16gb', 'cloud_rtx_5090_32gb'] as const;

export function CloudComputePanel(): ReactNode {
  const { t } = useTranslation();
  const [state, setState] = useState<ComputeState | null>(null);
  const [kind, setKind] = useState<'image' | 'video' | '3d' | 'llm'>('video');
  const [rows, setRows] = useState<CompareRow[]>([]);
  const [drafts, setDrafts] = useState<Record<string, {
    endpoint: string;
    llmEndpoint: string;
    comfyEndpoint: string;
    hourlyRateUsd: string;
    apiKey: string;
    provider: string;
    billingKey: string;
  }>>({});
  const [pingNote, setPingNote] = useState<Record<string, string>>({});
  const [busyId, setBusyId] = useState<string | null>(null);
  const [packNote, setPackNote] = useState<string | null>(null);

  const reload = async () => {
    if (!window.api?.getComputeState) return;
    const next = await window.api.getComputeState();
    setState(next);
    setDrafts((current) => {
      const merged = { ...current };
      for (const profile of next.profiles) {
        if (profile.local) continue;
        merged[profile.id] = merged[profile.id] || {
          endpoint: profile.endpoint,
          llmEndpoint: profile.llmEndpoint,
          comfyEndpoint: profile.comfyEndpoint,
          hourlyRateUsd: String(profile.hourlyRateUsd),
          apiKey: '',
          provider: 'runpod',
          billingKey: '',
        };
      }
      return merged;
    });
    if (window.api.compareComputeGpus) {
      setRows(await window.api.compareComputeGpus({ kind }));
    }
  };

  useEffect(() => {
    void reload();
  }, [kind]);

  const cloudProfiles = useMemo(
    () => (state?.profiles || []).filter((profile) => CLOUD_IDS.includes(profile.id as typeof CLOUD_IDS[number])),
    [state],
  );

  if (!state) return null;

  const save = async (id: string) => {
    const draft = drafts[id];
    if (!draft || !window.api?.updateComputeProfile) return;
    setBusyId(id);
    try {
      const next = await window.api.updateComputeProfile({
        id,
        endpoint: draft.endpoint,
        llmEndpoint: draft.llmEndpoint,
        comfyEndpoint: draft.comfyEndpoint,
        hourlyRateUsd: Number(draft.hourlyRateUsd),
        apiKey: draft.apiKey || undefined,
        provider: draft.provider,
        billingKey: draft.billingKey || undefined,
      });
      setState(next);
      setDrafts((current) => ({
        ...current,
        [id]: { ...current[id], apiKey: '', billingKey: '' },
      }));
      if (draft.billingKey && window.api.verifyBillingAccount) {
        setState(await window.api.verifyBillingAccount(id));
      }
    } finally {
      setBusyId(null);
    }
  };

  const ping = async (id: string) => {
    if (!window.api?.pingComputeProfile) return;
    setBusyId(id);
    try {
      await save(id);
      const result = await window.api.pingComputeProfile(id);
      setPingNote((current) => ({ ...current, [id]: result.detail }));
    } finally {
      setBusyId(null);
    }
  };

  return (
    <section className={styles.wrap}>
      <header className={styles.head}>
        <h2>{t('compute.cloud_title')}</h2>
        <p>{t('compute.cloud_lead')}</p>
      </header>

      <div className={styles.hardware}>
        <div>
          <h3>{t('compute.hardware_title')}</h3>
          <p className={styles.meta}>{state.hardware?.label || t('compute.hardware_unknown')}</p>
          {state.hardware?.cudaVersion ? (
            <p className={styles.meta}>CUDA {state.hardware.cudaVersion}</p>
          ) : null}
        </div>
        <div className={styles.actions}>
          <button
            type="button"
            disabled={busyId === 'hardware'}
            onClick={() => {
              setBusyId('hardware');
              void window.api?.refreshHardware?.().then(setState).finally(() => setBusyId(null));
            }}
          >
            {t('compute.refresh_hardware')}
          </button>
          <button
            type="button"
            disabled={busyId === 'pack'}
            onClick={() => {
              setBusyId('pack');
              void window.api?.downloadRecommendedPack?.()
                .then((result) => setPackNote(t('compute.pack_started', { count: result.models.length })))
                .finally(() => setBusyId(null));
            }}
          >
            {t('compute.download_pack')}
          </button>
        </div>
        {packNote ? <p className={styles.note}>{packNote}</p> : null}
        {state.advice ? (
          <ul className={styles.packList}>
            {(['llm', 'image', 'video', '3d', 'voice'] as const).map((kind) => (
              <li key={kind}>{state.advice?.[kind]?.hint}</li>
            ))}
          </ul>
        ) : null}
      </div>

      <div className={styles.billing}>
        <h3>{t('compute.billing_title')}</h3>
        <p className={styles.meta}>
          {state.billing?.account.status === 'active' || state.billing?.account.status === 'low_balance'
            ? t('compute.billing_registered', { email: state.billing.account.email || state.billing.account.accountId || 'OK' })
            : t('compute.billing_unregistered')}
        </p>
        <div className={styles.billingGrid}>
          <div>
            <span>{t('compute.billing_balance')}</span>
            <strong>{formatUsd(state.billing?.account.balanceUsd ?? 0)}</strong>
          </div>
          <div>
            <span>{t('compute.billing_today')}</span>
            <strong>{formatUsd(state.billing?.todaySpendUsd ?? 0)}</strong>
          </div>
          <div>
            <span>{t('compute.billing_lifetime')}</span>
            <strong>{formatUsd(state.billing?.lifetimeSpendUsd ?? 0)}</strong>
          </div>
        </div>
        {state.billing?.forecastText ? <p className={styles.lead}>{state.billing.forecastText}</p> : null}
        <div className={styles.actions}>
          <button
            type="button"
            disabled={busyId === 'billing'}
            onClick={() => {
              setBusyId('billing');
              void window.api?.syncBillingBalance?.().then(setState).finally(() => setBusyId(null));
            }}
          >
            {t('compute.refresh_balance')}
          </button>
        </div>
      </div>

      <div className={styles.cards}>
        {cloudProfiles.map((profile) => {
          const draft = drafts[profile.id];
          if (!draft) return null;
          return (
            <article key={profile.id} className={styles.card}>
              <h3>{profile.name}</h3>
              <p className={styles.meta}>
                {t('compute.vram', { gb: profile.vramLimitGb })}
                {' · '}
                {profile.precisionMode === 'fp4_quant' ? t('compute.quant') : t('compute.full')}
              </p>
              <label>
                {t('compute.endpoint')}
                <input
                  value={draft.endpoint}
                  placeholder="https://….proxy.runpod.net"
                  onChange={(event) => setDrafts((current) => ({
                    ...current,
                    [profile.id]: { ...draft, endpoint: event.target.value },
                  }))}
                />
              </label>
              <label>
                {t('compute.comfy')}
                <input
                  value={draft.comfyEndpoint}
                  placeholder="http://host:8188"
                  onChange={(event) => setDrafts((current) => ({
                    ...current,
                    [profile.id]: { ...draft, comfyEndpoint: event.target.value },
                  }))}
                />
              </label>
              <label>
                {t('compute.llm')}
                <input
                  value={draft.llmEndpoint}
                  placeholder="http://host:11434"
                  onChange={(event) => setDrafts((current) => ({
                    ...current,
                    [profile.id]: { ...draft, llmEndpoint: event.target.value },
                  }))}
                />
              </label>
              <label>
                {t('compute.provider')}
                <select
                  value={draft.provider}
                  onChange={(event) => setDrafts((current) => ({
                    ...current,
                    [profile.id]: { ...draft, provider: event.target.value },
                  }))}
                >
                  <option value="runpod">RunPod</option>
                  <option value="vast">Vast.ai</option>
                  <option value="fal">fal.ai</option>
                </select>
              </label>
              <label>
                {t('compute.billing_key')}
                <input
                  type="password"
                  value={draft.billingKey}
                  placeholder={state.billing?.billingKeySet ? t('compute.api_key_saved') : ''}
                  onChange={(event) => setDrafts((current) => ({
                    ...current,
                    [profile.id]: { ...draft, billingKey: event.target.value },
                  }))}
                />
              </label>
              <button
                type="button"
                className={styles.linkBtn}
                onClick={() => {
                  void window.api?.billingProviderUrl?.(draft.provider).then((url) => {
                    if (url) void window.api?.openExternalUrl?.(url);
                  });
                }}
              >
                {t('compute.get_billing_key')}
              </button>
              <label>
                {t('compute.api_key')}
                <input
                  type="password"
                  value={draft.apiKey}
                  placeholder={profile.apiKeySet ? t('compute.api_key_saved') : ''}
                  onChange={(event) => setDrafts((current) => ({
                    ...current,
                    [profile.id]: { ...draft, apiKey: event.target.value },
                  }))}
                />
              </label>
              <label>
                {t('compute.hourly')}
                <input
                  type="number"
                  min="0"
                  step="0.01"
                  value={draft.hourlyRateUsd}
                  onChange={(event) => setDrafts((current) => ({
                    ...current,
                    [profile.id]: { ...draft, hourlyRateUsd: event.target.value },
                  }))}
                />
              </label>
              <div className={styles.actions}>
                <button type="button" disabled={busyId === profile.id} onClick={() => { void save(profile.id); }}>
                  {t('compute.save')}
                </button>
                <button type="button" disabled={busyId === profile.id} onClick={() => { void ping(profile.id); }}>
                  {t('compute.ping')}
                </button>
              </div>
              {pingNote[profile.id] ? <p className={styles.note}>{pingNote[profile.id]}</p> : null}
            </article>
          );
        })}
      </div>

      <div className={styles.compare}>
        <div className={styles.compareHead}>
          <h3>{t('compute.compare_title')}</h3>
          <select value={kind} onChange={(event) => setKind(event.target.value as typeof kind)}>
            <option value="image">{t('compute.kind_image')}</option>
            <option value="video">{t('compute.kind_video')}</option>
            <option value="3d">{t('compute.kind_3d')}</option>
            <option value="llm">{t('compute.kind_llm')}</option>
          </select>
        </div>
        <p className={styles.lead}>{t('compute.compare_lead')}</p>
        <table>
          <thead>
            <tr>
              <th>{t('compute.col_gpu')}</th>
              <th>{t('compute.col_vram')}</th>
              <th>{t('compute.col_fit')}</th>
              <th>{t('compute.col_time')}</th>
              <th>{t('compute.col_cost')}</th>
            </tr>
          </thead>
          <tbody>
            {rows.map((row) => (
              <tr key={row.profileId}>
                <td>{row.shortName}</td>
                <td>{row.estimatedVramGb} / {row.vramLimitGb} ГБ</td>
                <td>{row.fits ? (row.needsQuant ? t('compute.fit_quant') : t('compute.fit_yes')) : t('compute.fit_no')}</td>
                <td>{formatDurationSec(row.estimatedSec)}</td>
                <td>{formatUsd(row.estimatedCostUsd)}</td>
              </tr>
            ))}
          </tbody>
        </table>
        <p className={styles.month}>
          {t('compute.month_cost', { month: state.monthKey, cost: formatUsd(state.monthCostUsd) })}
        </p>
      </div>
    </section>
  );
}
