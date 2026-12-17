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
          <h3 className={styles.voTitle}>Аудио</h3>
        </div>

        <div className={styles.voPaceBox}>
          <div className={styles.voHeardLabel}>Исходный звук видео</div>
          <div className={styles.voPaceChips} role="group" aria-label="Исходный звук видео">
            {([
              ['original', 'Оставить'],
              ['duck', 'Приглушить'],
              ['replace', 'Заменить'],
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
          <div className={styles.voHeardLabel}>Реплика на A1</div>
          <textarea
            className={styles.voiceInput}
            value={d.voiceLine}
            onChange={(event) => d.setVoiceLine(event.target.value)}
            placeholder="Введите реплику для озвучки"
            disabled={busy || d.voiceRecording}
            rows={3}
          />
          <div className={styles.toolRow}>
            <button type="button" className={styles.toolBtn} onClick={d.toggleVoiceRecord} disabled={busy}>
              {d.voiceRecording ? 'Остановить запись' : 'Записать голос'}
            </button>
            <button type="button" className={styles.toolBtn} onClick={d.pickAudio} disabled={busy}>
              Добавить аудиофайл
            </button>
            <button
              type="button"
              className={styles.toolPrimary}
              onClick={d.generateVoiceover}
              disabled={busy || !d.voiceLine.trim() || !d.ttsReady}
            >
              Озвучить моим голосом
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
