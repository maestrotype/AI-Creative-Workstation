import { useEffect, useState } from 'react';
import type { ReactNode } from 'react';
import { useTranslation } from 'react-i18next';

import { GIB, backendName, modelReadiness, type Readiness } from '../model/modelReadiness';
import styles from './CloudComputePanel.module.css';

type Snapshot = Awaited<ReturnType<NonNullable<Window['api']>['getIntelligence']>>;

const TONES: Record<Readiness, string> = {
  ready: 'ok',
  low_memory: 'warn',
  not_installed: 'idle',
  unsupported: 'idle',
};

const PRESSURE_TONES: Record<string, string> = { normal: 'ok', warn: 'warn', critical: 'bad' };

function measured(cell: unknown): number | null {
  const value = cell as { kind?: string; value?: unknown } | null | undefined;
  return value?.kind === 'measured' && typeof value.value === 'number' ? value.value : null;
}

export function IntelligencePanel({ children }: { children?: ReactNode }): ReactNode {
  const { t } = useTranslation();
  const [data, setData] = useState<Snapshot | null>(null);
  const [attempt, setAttempt] = useState(0);
  const [loading, setLoading] = useState(true);

  useEffect(() => {
    let alive = true;
    if (!window.api?.getIntelligence) return undefined;
    setLoading(true);
    void window.api.getIntelligence().then((snapshot) => {
      if (alive) setData(snapshot);
    }).catch((err: unknown) => {
      if (alive) setData({ ok: false, error: err instanceof Error ? err.message : String(err) });
    }).finally(() => {
      if (alive) setLoading(false);
    });
    return () => {
      alive = false;
    };
  }, [attempt]);

  const refresh = (
    <button type="button" className={styles.btn} disabled={loading} onClick={() => setAttempt((n) => n + 1)}>
      {loading ? t('resources.checking') : t('resources.refresh')}
    </button>
  );

  if (!window.api?.getIntelligence) return <>{children}</>;
  if (!data) {
    return (
      <>
        <section className={styles.panel}><p className={styles.meta}>{t('resources.checking_machine')}</p></section>
        {children}
      </>
    );
  }
  if (!data.ok) {
    return (
      <>
        <section className={styles.panel}>
          <div className={styles.panelHead}>
            <div>
              <h2>{t('resources.machine')}</h2>
              <p className={styles.meta} title={data.error}>{t('resources.engine_offline')}</p>
            </div>
            {refresh}
          </div>
        </section>
        {children}
      </>
    );
  }

  const gb = (value: number) => t('resources.gb', { value: Math.round(value) });
  const memory = data.hardware?.memory;
  const totalGb = memory?.total_gb ?? (data.runtime?.total_bytes ?? 0) / GIB;
  const freeGb = data.runtime?.available_bytes != null ? data.runtime.available_bytes / GIB : null;
  const usedPct = freeGb != null && totalGb > 0 ? Math.min(100, Math.max(0, ((totalGb - freeGb) / totalGb) * 100)) : null;
  const pressure = data.runtime?.pressure && PRESSURE_TONES[data.runtime.pressure] ? data.runtime.pressure : null;
  const pressureTone = pressure ? PRESSURE_TONES[pressure] : 'idle';
  const cpuLoad = typeof data.runtime?.cpu_percent === 'number' ? Math.round(data.runtime.cpu_percent) : null;
  const cores = data.hardware?.cpu?.physical_cores || data.hardware?.cpu?.logical_cores;
  const backendMap = data.hardware?.backends || {};
  const backends = Object.keys(backendMap).filter((name) => backendMap[name]?.available);
  const rows = data.compare?.rows || [];
  const models = data.registry?.models || [];
  const chosen = new Set([data.selection?.image_to_video?.model_id, data.selection?.lip_sync?.model_id].filter(Boolean));
  const memoryKind = memory?.kind === 'unified'
    ? t('resources.unified')
    : memory?.kind === 'dedicated'
      ? t('resources.dedicated', { value: gb((memory.vram_bytes || 0) / GIB) })
      : t('resources.memory');

  return (
    <>
      <section className={styles.panel}>
        <div className={styles.panelHead}>
          <div>
            <span className={styles.eyebrow}>{t('resources.machine')}</span>
            <h2 className={styles.hero}>{data.hardware?.identity?.cpu || t('resources.cpu_unknown')}</h2>
          </div>
          {refresh}
        </div>
        <div className={styles.stats}>
          <div className={styles.stat}>
            <span>{memoryKind}</span>
            <strong>{totalGb > 0 ? gb(totalGb) : '—'}</strong>
            <small>{cores ? t('resources.cores', { value: cores }) : data.hardware?.identity?.arch}</small>
          </div>
          <div className={styles.stat}>
            <span>{t('resources.free_memory')}</span>
            <strong>{freeGb != null ? gb(freeGb) : '—'}</strong>
            {usedPct != null ? (
              <div className={styles.meter} data-tone={pressureTone}><i style={{ width: `${usedPct}%` }} /></div>
            ) : null}
            {pressure ? <small>{t(`resources.pressure_${pressure}`)}</small> : null}
          </div>
          <div className={styles.stat}>
            <span>{t('resources.cpu_load')}</span>
            <strong>{cpuLoad != null ? `${cpuLoad}%` : '—'}</strong>
            {cpuLoad != null ? <div className={styles.meter}><i style={{ width: `${cpuLoad}%` }} /></div> : null}
          </div>
          <div className={styles.stat}>
            <span>{t('resources.acceleration')}</span>
            <div className={styles.tags}>
              {backends.length > 0
                ? backends.map((name) => <em key={name} className={styles.tag}>{backendName(name)}</em>)
                : <small>—</small>}
            </div>
          </div>
        </div>
      </section>

      {children}

      {models.length > 0 ? (
        <section className={styles.panel}>
          <div className={styles.panelHead}>
            <div>
              <h2>{t('resources.readiness')}</h2>
              <p className={styles.meta}>{t('resources.readiness_lead')}</p>
            </div>
          </div>
          <ul className={styles.modelList}>
            {models.map((model) => {
              const status = modelReadiness(model, backendMap);
              const row = rows.find((item) => item.model_id === model.id);
              const speed = measured(row?.generation_speed);
              const quality = measured(row?.quality);
              const specs = [
                (model.backends ?? []).map(backendName).join(', ') || 'CPU',
                model.required_bytes ? t('resources.needs_memory', { value: gb(model.required_bytes / GIB) }) : '',
                model.resolution?.replace('x', '×') || '',
                model.max_duration_sec ? t('resources.up_to_sec', { value: Math.round(model.max_duration_sec) }) : '',
                speed != null ? t('resources.speed', { value: Math.round(speed * 10) / 10 }) : '',
                quality != null ? t('resources.quality', { value: Math.round(quality * 10) / 10 }) : '',
              ].filter(Boolean);
              const missing = (model.backends ?? []).filter((name) => !backendMap[name]?.available).map(backendName);
              return (
                <li key={model.id}>
                  <span className={styles.task}>{t(`resources.task_${model.id === 'ruaccent' ? 'stress' : model.task}`, { defaultValue: model.task })}</span>
                  <div className={styles.modelName}>
                    <strong>
                      {model.id === 'xtts-v2' ? 'XTTS v2' : model.name || model.id}
                      {chosen.has(model.id) ? <em className={styles.pick}>{t('resources.selected')}</em> : null}
                    </strong>
                    <small>{specs.join(' · ')}</small>
                  </div>
                  <span className={styles.badge} data-tone={TONES[status]} title={model.compatibility_reasons?.join('; ') || undefined}>
                    {status === 'unsupported' && missing.length > 0
                      ? t('resources.requires', { value: missing.join(', ') })
                      : t(`resources.status_${status}`)}
                  </span>
                </li>
              );
            })}
          </ul>
        </section>
      ) : null}
    </>
  );
}
