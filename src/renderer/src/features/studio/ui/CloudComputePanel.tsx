import { useEffect, useMemo, useState } from 'react';
import type { ReactNode } from 'react';
import { useTranslation } from 'react-i18next';

import { formatRemainingBudget } from '@shared/cloud-billing';
import { formatDurationSec, formatUsd } from '@shared/compute-providers.config';
import styles from './CloudComputePanel.module.css';

type ComputeState = Awaited<ReturnType<NonNullable<Window['api']>['getComputeState']>>;
type CompareRow = Awaited<ReturnType<NonNullable<Window['api']>['compareComputeGpus']>>[number];
type PingResult = Awaited<ReturnType<NonNullable<Window['api']>['pingComputeProfile']>>;

interface Draft {
  endpoint: string;
  llmEndpoint: string;
  comfyEndpoint: string;
  hourlyRateUsd: string;
  apiKey: string;
  provider: string;
  billingKey: string;
}

const CLOUD_IDS = ['cloud_rtx_5060ti_16gb', 'cloud_rtx_5070ti_16gb', 'cloud_rtx_5090_32gb'] as const;
const COMPARE_KINDS = ['image', 'video', '3d', 'llm'] as const;
const ADVICE_KINDS = ['llm', 'image', 'video', '3d', 'voice'] as const;

function money(value: number | undefined): string {
  return `$${(value && Number.isFinite(value) && value > 0 ? value : 0).toFixed(2)}`;
}

function ChipIcon(): ReactNode {
  return (
    <span className={styles.icon} aria-hidden="true">
      <svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round">
        <rect x="6" y="6" width="12" height="12" rx="2" />
        <rect x="9.5" y="9.5" width="5" height="5" rx="0.5" />
        <path d="M9 2.5V6M15 2.5V6M9 18v3.5M15 18v3.5M2.5 9H6M2.5 15H6M18 9h3.5M18 15h3.5" />
      </svg>
    </span>
  );
}

interface CloudComputePanelProps {
  view: 'overview' | 'cloud' | 'hidden';
  onOpenCloud?: () => void;
}

export function CloudComputePanel({ view, onOpenCloud }: CloudComputePanelProps): ReactNode {
  const { t, i18n } = useTranslation();
  const [state, setState] = useState<ComputeState | null>(null);
  const [kind, setKind] = useState<typeof COMPARE_KINDS[number]>('video');
  const [rows, setRows] = useState<CompareRow[]>([]);
  const [drafts, setDrafts] = useState<Record<string, Draft>>({});
  const [pings, setPings] = useState<Record<string, PingResult>>({});
  const [notes, setNotes] = useState<Record<string, { ok: boolean; text: string } | undefined>>({});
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
          hourlyRateUsd: profile.hourlyRateUsd.toFixed(2),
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
    if (view !== 'hidden') void reload();
  }, [kind, view]);

  const cloudProfiles = useMemo(
    () => (state?.profiles || []).filter((profile) => CLOUD_IDS.includes(profile.id as typeof CLOUD_IDS[number])),
    [state],
  );

  if (!state || view === 'hidden') return null;

  const edit = (id: string, patch: Partial<Draft>) => {
    setDrafts((current) => ({ ...current, [id]: { ...current[id], ...patch } }));
    setNotes((current) => ({ ...current, [id]: undefined }));
  };

  const report = (id: string, err: unknown) => {
    setNotes((current) => ({ ...current, [id]: { ok: false, text: err instanceof Error ? err.message : String(err) } }));
  };

  const save = async (id: string) => {
    const draft = drafts[id];
    if (!draft || !window.api?.updateComputeProfile) return;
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
    if (window.api.compareComputeGpus) {
      setRows(await window.api.compareComputeGpus({ kind }));
    }
  };

  const run = async (id: string, action: () => Promise<void>) => {
    setBusyId(id);
    setNotes((current) => ({ ...current, [id]: undefined }));
    try {
      await action();
    } catch (err) {
      report(id, err);
    } finally {
      setBusyId(null);
    }
  };

  const saveOnly = (id: string) => run(id, async () => {
    await save(id);
    setNotes((current) => ({ ...current, [id]: { ok: true, text: t('resources.saved') } }));
  });

  const ping = (id: string) => run(id, async () => {
    if (!window.api?.pingComputeProfile) return;
    await save(id);
    const result = await window.api.pingComputeProfile(id);
    setPings((current) => ({ ...current, [id]: result }));
  });

  if (view === 'overview') {
    const hardware = state.hardware;
    const hardwareName = !hardware
      ? t('compute.hardware_unknown')
      : hardware.platform === 'apple_silicon'
        ? `Mac ${hardware.gpuName.replace(/^Apple\s+/i, '').trim() || 'Apple Silicon'}`
        : hardware.platform === 'nvidia_cuda'
          ? hardware.gpuName
          : 'CPU';
    const hardwareMeta = hardware ? [
      state.profiles.find((profile) => profile.id === hardware.profileId)?.local !== false
        ? t('resources.source_local')
        : t('resources.source_cloud'),
      hardware.platform === 'nvidia_cuda'
        ? t('compute.vram', { gb: Math.round(hardware.vramGb) })
        : t('resources.available_for_models', { value: t('resources.gb', { value: Math.round(hardware.vramGb) }) }),
      hardware.cudaVersion ? `CUDA ${hardware.cudaVersion}` : '',
    ].filter(Boolean).join(' · ') : '';

    return (
      <section className={styles.panel}>
        <div className={styles.panelHead}>
          <div>
            <h2>{t('resources.recommended')}</h2>
            <p className={styles.meta}>
              {t('resources.recommended_lead')} <strong className={styles.inline}>{hardwareName}</strong>
              {hardwareMeta ? ` · ${hardwareMeta}` : ''}
            </p>
          </div>
          <div className={styles.actions}>
            <button
              type="button"
              className={styles.btn}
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
              className={styles.btnPrimary}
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
        </div>
        {packNote ? <p className={styles.note} data-tone="ok">{packNote}</p> : null}
        {state.advice ? (
          <ul className={styles.picks}>
            {ADVICE_KINDS.map((item) => {
              const pick = state.advice?.[item];
              if (!pick) return null;
              const local = pick.format === 'локально' || pick.format === 'local';
              return (
                <li key={item}>
                  <span className={styles.eyebrow}>{t(`compute.kind_${item}`)}</span>
                  <strong>{pick.displayName}</strong>
                  <small>{local ? t('resources.source_local') : pick.format}</small>
                  {pick.cloudRecommended ? (
                    <button type="button" className={styles.linkBtn} onClick={onOpenCloud}>
                      {t('resources.cloud_better')}&nbsp;→
                    </button>
                  ) : null}
                </li>
              );
            })}
          </ul>
        ) : null}
      </section>
    );
  }

  const account = state.billing?.account;
  const verified = account?.status === 'active' || account?.status === 'low_balance';
  const forecasts = state.billing?.forecasts || [];
  const forecast = forecasts.find((row) => row.profileId === state.activeProfileId) || forecasts[forecasts.length - 1];
  const monthDate = new Date(`${state.monthKey}-01T00:00:00`);
  const monthLabel = Number.isNaN(monthDate.getTime())
    ? state.monthKey
    : monthDate.toLocaleDateString(i18n.language, { month: 'long', year: 'numeric' });

  return (
    <div className={styles.wrap}>
      <section className={styles.panel}>
        <div className={styles.panelHead}>
          <div>
            <div className={styles.titleRow}>
              <h2>{t('compute.billing_title')}</h2>
              <span className={styles.badge} data-tone={account?.status === 'active' ? 'ok' : verified ? 'warn' : 'idle'}>
                {verified
                  ? t('compute.billing_registered', { email: account?.email || account?.accountId || 'OK' })
                  : t('compute.billing_unregistered')}
              </span>
            </div>
            <p className={styles.meta}>
              {verified && forecast
                ? t('resources.forecast', {
                  time: formatRemainingBudget(forecast.remainingMinutes),
                  gpu: forecast.shortName,
                  videos: forecast.estimatedVideos,
                })
                : t('resources.billing_hint')}
            </p>
          </div>
          <button
            type="button"
            className={styles.btn}
            disabled={busyId === 'billing'}
            onClick={() => {
              setBusyId('billing');
              void window.api?.syncBillingBalance?.().then(setState).finally(() => setBusyId(null));
            }}
          >
            {t('compute.refresh_balance')}
          </button>
        </div>
        <div className={styles.stats}>
          <div className={styles.stat}>
            <span>{t('compute.billing_balance')}</span>
            <strong>{verified ? money(account?.balanceUsd) : '—'}</strong>
          </div>
          <div className={styles.stat}>
            <span>{t('compute.billing_today')}</span>
            <strong>{money(state.billing?.todaySpendUsd)}</strong>
          </div>
          <div className={styles.stat}>
            <span>{t('resources.month_spend', { month: monthLabel })}</span>
            <strong>{money(state.monthCostUsd)}</strong>
          </div>
          <div className={styles.stat}>
            <span>{t('compute.billing_lifetime')}</span>
            <strong>{money(state.billing?.lifetimeSpendUsd)}</strong>
          </div>
        </div>
      </section>

      <header className={styles.head}>
        <h2>{t('compute.cloud_title')}</h2>
        <p className={styles.meta}>{t('compute.cloud_lead')}</p>
      </header>

      <div className={styles.cards}>
        {cloudProfiles.map((profile) => {
          const draft = drafts[profile.id];
          if (!draft) return null;
          const quant = profile.precisionMode === 'fp4_quant';
          const active = state.activeProfileId === profile.id;
          const result = pings[profile.id] || (state.connection?.profileId === profile.id ? state.connection : null);
          const configured = Boolean(profile.endpoint || profile.comfyEndpoint || profile.llmEndpoint);
          const note = notes[profile.id];
          const rate = Number(draft.hourlyRateUsd);
          const [tone, status] = !configured
            ? ['idle', t('resources.not_configured')]
            : result
              ? (result.ok ? ['ok', t('compute.connected')] : ['bad', t('compute.disconnected')])
              : ['idle', t('resources.configured')];
          const field = (key: keyof Draft, label: string, placeholder: string, type = 'text') => (
            <label className={styles.field}>
              <span>{label}</span>
              <input
                type={type}
                spellCheck={false}
                autoComplete="off"
                value={draft[key]}
                placeholder={placeholder}
                onChange={(event) => edit(profile.id, { [key]: event.target.value })}
              />
            </label>
          );
          return (
            <article key={profile.id} className={styles.card} data-active={active}>
              <div className={styles.cardHead}>
                <ChipIcon />
                <div className={styles.cardTitle}>
                  <h3>{profile.shortName}</h3>
                  <span className={styles.badge} data-tone={tone}>{active ? `${t('resources.in_use')} · ${status}` : status}</span>
                </div>
                <div className={styles.price}>
                  <strong>{money(rate)}</strong>
                  <span>{t('resources.per_hour')}</span>
                </div>
              </div>
              <div className={styles.tags}>
                <em className={styles.tag}>{t('compute.vram', { gb: profile.vramLimitGb })}</em>
                <em className={styles.tag}>{quant ? t('compute.quant') : t('compute.full')}</em>
              </div>
              <p className={styles.meta}>{quant ? t('resources.quant_hint') : t('resources.full_hint')}</p>

              <fieldset className={styles.group}>
                <legend>{t('resources.group_connection')}</legend>
                {field('endpoint', t('compute.endpoint'), 'https://….proxy.runpod.net')}
                {field('apiKey', t('compute.api_key'), profile.apiKeySet ? t('compute.api_key_saved') : t('resources.optional'), 'password')}
                {field('comfyEndpoint', t('compute.comfy'), 'http://host:8188')}
                {field('llmEndpoint', t('compute.llm'), 'http://host:11434')}
              </fieldset>

              <fieldset className={styles.group}>
                <legend>{t('resources.group_billing')}</legend>
                <div className={styles.pair}>
                  <label className={styles.field}>
                    <span>{t('compute.provider')}</span>
                    <select value={draft.provider} onChange={(event) => edit(profile.id, { provider: event.target.value })}>
                      <option value="runpod">RunPod</option>
                      <option value="vast">Vast.ai</option>
                      <option value="fal">fal.ai</option>
                    </select>
                  </label>
                  <label className={styles.field}>
                    <span>{t('compute.hourly')}</span>
                    <input
                      type="number"
                      min="0"
                      step="0.01"
                      value={draft.hourlyRateUsd}
                      onChange={(event) => edit(profile.id, { hourlyRateUsd: event.target.value })}
                    />
                  </label>
                </div>
                <div className={styles.field}>
                  <div className={styles.fieldRow}>
                    <label htmlFor={`billing-${profile.id}`}>{t('compute.billing_key')}</label>
                    <button
                      type="button"
                      className={styles.linkBtn}
                      onClick={() => {
                        void window.api?.billingProviderUrl?.(draft.provider).then((url) => {
                          if (url) void window.api?.openExternalUrl?.(url);
                        });
                      }}
                    >
                      {t('compute.get_billing_key')} ↗
                    </button>
                  </div>
                  <input
                    id={`billing-${profile.id}`}
                    type="password"
                    autoComplete="off"
                    value={draft.billingKey}
                    placeholder={state.billing?.billingKeySet ? t('compute.api_key_saved') : '••••••••'}
                    onChange={(event) => edit(profile.id, { billingKey: event.target.value })}
                  />
                </div>
              </fieldset>

              <div className={styles.cardFoot}>
                {result && configured ? (
                  <div className={styles.checks}>
                    {([
                      ['sidecar', t('resources.check_engine'), profile.endpoint],
                      ['comfy', 'ComfyUI', profile.comfyEndpoint],
                      ['llm', 'LLM', profile.llmEndpoint],
                    ] as const).filter(([, , url]) => url).map(([key, label]) => (
                      <span key={key} data-ok={result[key]}>{result[key] ? '✓' : '✕'} {label}</span>
                    ))}
                    {result.ok && result.gpuName ? <p className={styles.meta}>{result.gpuName}</p> : null}
                    {!result.ok ? <p className={styles.meta}>{t('resources.ping_failed')}</p> : null}
                  </div>
                ) : null}
                {result && !configured && pings[profile.id] ? (
                  <p className={styles.note} data-tone="bad">{t('resources.ping_empty')}</p>
                ) : null}
                {note ? <p className={styles.note} data-tone={note.ok ? 'ok' : 'bad'} role="status">{note.text}</p> : null}
                <div className={styles.actions}>
                  <button type="button" className={styles.btnPrimary} disabled={busyId === profile.id} onClick={() => { void saveOnly(profile.id); }}>
                    {t('compute.save')}
                  </button>
                  <button type="button" className={styles.btn} disabled={busyId === profile.id} onClick={() => { void ping(profile.id); }}>
                    {t('compute.ping')}
                  </button>
                </div>
              </div>
            </article>
          );
        })}
      </div>

      <section className={styles.panel}>
        <div className={styles.panelHead}>
          <div>
            <h2>{t('compute.compare_title')}</h2>
            <p className={styles.meta}>{t('compute.compare_lead')}</p>
          </div>
          <div className={styles.segmented} role="group" aria-label={t('compute.compare_title')}>
            {COMPARE_KINDS.map((item) => (
              <button key={item} type="button" aria-pressed={kind === item} onClick={() => setKind(item)}>
                {t(`compute.kind_${item}`)}
              </button>
            ))}
          </div>
        </div>
        <div className={styles.tableWrap}>
          <table className={styles.table}>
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
                  <td>
                    <div className={styles.usage}>
                      <span>{t('resources.gb_of', { value: row.estimatedVramGb, total: row.vramLimitGb })}</span>
                      <div className={styles.meter} data-tone={row.fits ? undefined : 'bad'}>
                        <i style={{ width: `${row.vramLimitGb > 0 ? Math.min(100, (row.estimatedVramGb / row.vramLimitGb) * 100) : 0}%` }} />
                      </div>
                    </div>
                  </td>
                  <td>
                    <span className={styles.badge} data-tone={row.fits ? (row.needsQuant ? 'info' : 'ok') : 'bad'}>
                      {row.fits ? (row.needsQuant ? t('compute.fit_quant') : t('compute.fit_yes')) : t('compute.fit_no')}
                    </span>
                  </td>
                  <td>{formatDurationSec(row.estimatedSec)}</td>
                  <td>{row.estimatedCostUsd > 0 ? formatUsd(row.estimatedCostUsd) : money(0)}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      </section>
    </div>
  );
}
