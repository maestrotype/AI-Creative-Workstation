import { useEffect, useState } from 'react';
import type { ReactNode } from 'react';
import { useTranslation } from 'react-i18next';
import styles from './StudioPage.module.css';

type Snapshot = Awaited<ReturnType<NonNullable<Window['api']>['getIntelligence']>>;

function cellText(cell: { kind?: string; value?: unknown } | undefined): string {
  if (!cell || cell.kind === 'unavailable' || cell.value == null) return '—';
  if (cell.kind === 'measured') return String(cell.value);
  return `${cell.value}`;
}

export function IntelligencePanel(): ReactNode {
  const { t } = useTranslation();
  const [data, setData] = useState<Snapshot | null>(null);

  useEffect(() => {
    let alive = true;
    void window.api?.getIntelligence?.().then((snapshot) => {
      if (alive) setData(snapshot);
    }).catch((err: unknown) => {
      if (alive) setData({ ok: false, error: err instanceof Error ? err.message : String(err) });
    });
    return () => {
      alive = false;
    };
  }, []);

  if (!data) return null;
  if (!data.ok) {
    return <p className={styles.hint}>{data.error}</p>;
  }
  const memory = data.hardware?.memory;
  const memoryLine = memory?.kind === 'unified'
    ? t('studio.intel_unified', { gb: memory.total_gb ?? '—' })
    : memory?.kind === 'dedicated'
      ? t('studio.intel_vram', { gb: memory.total_gb ?? '—', vram: Math.round((memory.vram_bytes || 0) / (1024 ** 3)) })
      : t('studio.intel_memory_unknown');
  const backends = Object.entries(data.hardware?.backends || {})
    .filter(([, item]) => item?.available)
    .map(([name]) => name)
    .join(', ');
  const rows = data.compare?.rows || [];

  return (
    <section className={styles.intel}>
      <h2 className={styles.intelTitle}>{t('studio.intel_title')}</h2>
      <p className={styles.hint}>
        {data.hardware?.identity?.cpu || t('studio.intel_cpu_unknown')}
        {' · '}
        {memoryLine}
        {backends ? ` · ${backends}` : ''}
      </p>
      <p className={styles.hint}>
        {t('studio.intel_pressure', { pressure: data.runtime?.pressure || '—' })}
        {' · '}
        {data.runtime?.mlx?.reason || ''}
      </p>
      <p className={styles.hint}>{data.selection?.image_to_video?.reason}</p>
      <p className={styles.hint}>{data.selection?.lip_sync?.reason}</p>
      {rows.length > 0 ? (
        <ul className={styles.intelList}>
          {rows.map((row) => {
            const speed = row.generation_speed as { kind?: string; value?: unknown } | undefined;
            const quality = row.quality as { kind?: string; value?: unknown } | undefined;
            const name = String(row.model_id || '');
            return (
              <li key={name}>
                {name}
                {' · '}
                {t('studio.intel_speed', { kind: speed?.kind || 'unavailable', value: cellText(speed) })}
                {' · '}
                {t('studio.intel_quality', { kind: quality?.kind || 'unavailable', value: cellText(quality) })}
              </li>
            );
          })}
        </ul>
      ) : null}
    </section>
  );
}
