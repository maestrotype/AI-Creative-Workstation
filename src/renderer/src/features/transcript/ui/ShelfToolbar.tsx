import { useState } from 'react';
import type { ReactNode } from 'react';
import { useTranslation } from 'react-i18next';

import { ALL_TOPICS, NO_TOPIC, cleanTopic, sameTopic } from '../model/shelfView';
import styles from './TranscriptPage.module.css';

export interface ShelfToolbarProps {
  topics: Array<{ topic: string; count: number }>;
  total: number;
  filter: string;
  grouped: boolean;
  collapsed: boolean;
  organizing: boolean;
  showHidden: boolean;
  hiddenCount: number;
  shownCount: number;
  selectedCount: number;
  knownTopics: string[];
  canDetect: boolean;
  detecting: { done: number; total: number } | null;
  onFilter: (topic: string) => void;
  onGroup: () => void;
  onCollapse: () => void;
  onOrganize: () => void;
  onShowHidden: () => void;
  onSelectAll: () => void;
  onHide: () => void;
  onRestore: () => void;
  onAssign: (topic: string) => void;
  onDetect: () => void;
}

export function ShelfToolbar(props: ShelfToolbarProps): ReactNode {
  const { t } = useTranslation();
  const [draft, setDraft] = useState('');
  const hasTopics = props.topics.some((item) => item.topic !== NO_TOPIC);
  const busy = props.detecting !== null;
  const idle = props.selectedCount === 0 || busy;
  const label = (topic: string) => (topic === NO_TOPIC ? t('transcript.shelf_no_topic') : topic);

  const assign = (topic: string) => {
    props.onAssign(topic);
    setDraft('');
  };

  return (
    <div className={styles.shelfTools}>
      <div className={styles.shelfBar}>
        {hasTopics && !props.collapsed ? (
          <div className={styles.topicChips} role="group" aria-label={t('transcript.shelf_filter')}>
            {[{ topic: ALL_TOPICS, count: props.total }, ...props.topics].map(({ topic, count }) => {
              const on = sameTopic(props.filter, topic);
              return (
                <button
                  key={topic}
                  type="button"
                  className={styles.topicChip}
                  aria-pressed={on}
                  data-on={on || undefined}
                  onClick={() => props.onFilter(topic)}
                >
                  {topic === ALL_TOPICS ? t('transcript.shelf_all') : label(topic)}
                  <span>{count}</span>
                </button>
              );
            })}
          </div>
        ) : (
          <span className={styles.meta}>{t('transcript.shelf_count', { count: props.total })}</span>
        )}
        <div className={styles.shelfSwitches}>
          {hasTopics && !props.collapsed ? (
            <button
              type="button"
              className={styles.toolButton}
              aria-pressed={props.grouped}
              data-on={props.grouped || undefined}
              onClick={props.onGroup}
            >
              {t('transcript.shelf_group')}
            </button>
          ) : null}
          <button
            type="button"
            className={styles.toolButton}
            aria-pressed={props.organizing}
            data-on={props.organizing || undefined}
            disabled={busy}
            onClick={props.onOrganize}
          >
            {props.organizing ? t('transcript.shelf_done') : t('transcript.shelf_organize')}
          </button>
          {!props.organizing ? (
            <button
              type="button"
              className={styles.toolButton}
              aria-expanded={!props.collapsed}
              onClick={props.onCollapse}
            >
              {props.collapsed ? t('transcript.shelf_expand') : t('transcript.shelf_collapse')}
            </button>
          ) : null}
        </div>
      </div>

      {props.organizing ? (
        <div className={styles.organizePanel}>
          <div className={styles.organizeRow}>
            <strong className={styles.organizeCount}>
              {props.selectedCount > 0
                ? t('transcript.shelf_selected', { count: props.selectedCount })
                : t('transcript.shelf_pick')}
            </strong>
            <button
              type="button"
              className={styles.toolButton}
              disabled={busy || props.shownCount === 0}
              onClick={props.onSelectAll}
            >
              {props.shownCount > 0 && props.selectedCount === props.shownCount
                ? t('transcript.shelf_select_none')
                : t('transcript.shelf_select_all')}
            </button>
            {props.showHidden ? (
              <button type="button" className={styles.toolButton} data-on="true" disabled={idle} onClick={props.onRestore}>
                {t('transcript.shelf_restore')}
              </button>
            ) : (
              <button type="button" className={styles.toolButton} disabled={idle} onClick={props.onHide}>
                {t('transcript.shelf_hide')}
              </button>
            )}
            {props.hiddenCount > 0 || props.showHidden ? (
              <button
                type="button"
                className={`${styles.toolButton} ${styles.pushRight}`}
                aria-pressed={props.showHidden}
                data-on={props.showHidden || undefined}
                disabled={busy}
                onClick={props.onShowHidden}
              >
                {t('transcript.shelf_hidden', { count: props.hiddenCount })}
              </button>
            ) : null}
          </div>
          <form
            className={styles.organizeRow}
            onSubmit={(event) => {
              event.preventDefault();
              if (!idle && cleanTopic(draft)) assign(draft);
            }}
          >
            <input
              className={styles.topicInput}
              value={draft}
              list="shelf-topics"
              maxLength={60}
              aria-label={t('transcript.shelf_topic')}
              placeholder={t('transcript.shelf_topic_placeholder')}
              disabled={busy}
              onChange={(event) => setDraft(event.target.value)}
            />
            <datalist id="shelf-topics">
              {props.knownTopics.map((topic) => <option key={topic} value={topic} />)}
            </datalist>
            <button type="submit" className={styles.toolButton} disabled={idle || !cleanTopic(draft)}>
              {t('transcript.shelf_assign')}
            </button>
            <button type="button" className={styles.toolButton} disabled={idle} onClick={() => assign('')}>
              {t('transcript.shelf_clear_topic')}
            </button>
            <button
              type="button"
              className={styles.toolButton}
              disabled={idle || !props.canDetect}
              title={props.canDetect ? undefined : t('transcript.model_empty')}
              onClick={props.onDetect}
            >
              {props.detecting
                ? t('transcript.shelf_detecting', props.detecting)
                : t('transcript.shelf_detect')}
            </button>
          </form>
        </div>
      ) : null}
    </div>
  );
}
