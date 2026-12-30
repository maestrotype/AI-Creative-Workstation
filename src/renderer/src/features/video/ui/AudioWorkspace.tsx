import { tr } from '../../../../../shared/ui-language';
import type { ReactNode } from 'react';

import { useDirector } from './DirectorBoard';
import { VoiceoverSection } from './VoiceoverSection';
import styles from './VideoPage.module.css';

export function AudioWorkspace(): ReactNode {
  const d = useDirector();
  const busy = d.voiceBusy || d.voiceoverBusy || d.voiceoverApplyBusy;
  const hasKnownLine = d.voiceover.script?.meta.provider === 'known_line';

  return (
    <div>
      <section className={styles.voSection}>
        <div className={styles.voHead}>
          <h3 className={styles.voTitle}>{tr('Аудио', 'Audio')}</h3>
        </div>

        <div className={styles.voPaceBox}>
          <div className={styles.voHeardLabel}>{tr('Исходный звук видео', 'Original video audio')}</div>
          <div className={styles.voPaceChips} role="group" aria-label={tr('Исходный звук видео', 'Original video audio')}>
            {([
              ['original', tr('Оставить', 'Keep')],
              ['duck', tr('Приглушить', 'Lower')],
              ['replace', tr('Заменить', 'Replace')],
            ] as const).map(([policy, label]) => (
              <button
                key={policy}
                type="button"
                className={styles.voPaceChip}
                data-on={d.exportSettings.audioPolicy === policy || undefined}
                onClick={() => d.setAudioPolicy(policy)}
              >
                {label}
              </button>
            ))}
          </div>
        </div>

        {!hasKnownLine ? <div className={styles.voPaceBox}>
          <div className={styles.voHeardLabel}>{tr('Реплика на A1', 'Line on A1')}</div>
          <textarea
            className={styles.voiceInput}
            value={d.voiceLine}
            onChange={(event) => d.setVoiceLine(event.target.value)}
            placeholder={tr('Введите реплику для озвучки', 'Enter a line to voice')}
            disabled={busy || d.voiceRecording}
            rows={3}
          />
          <div className={styles.toolRow}>
            <button type="button" className={styles.toolBtn} onClick={d.toggleVoiceRecord} disabled={busy}>
              {d.voiceRecording ? tr('Остановить запись', 'Stop recording') : tr('Записать голос', 'Record voice')}
            </button>
            <button type="button" className={styles.toolBtn} onClick={d.pickAudio} disabled={busy}>
              {tr('Добавить аудиофайл', 'Add audio file')}
            </button>
            <button
              type="button"
              className={styles.toolPrimary}
              onClick={d.generateVoiceover}
              disabled={busy || !d.voiceLine.trim() || !d.ttsReady}
            >
              {tr('Озвучить моим голосом', 'Voice in my voice')}
            </button>
          </div>
          {d.voiceError ? <p className={styles.voiceError}>{d.voiceError}</p> : null}
        </div> : null}
      </section>

      {d.voiceover.expanded ? (
        <VoiceoverSection />
      ) : (
        <button type="button" className={styles.toolPrimary} onClick={() => { void d.openVoiceover(); }}>
          {d.t('video.audio_open_analyze')}
        </button>
      )}
    </div>
  );
}
