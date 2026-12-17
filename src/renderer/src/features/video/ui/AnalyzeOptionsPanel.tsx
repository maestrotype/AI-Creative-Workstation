import type { ReactNode } from 'react';

import { useDirector } from './DirectorBoard';
import styles from './VideoPage.module.css';

/** Depth + LM Studio / Ollama — shown where «Анализировать» actually lives. */
export function AnalyzeOptionsPanel({ disabled = false }: { disabled?: boolean }): ReactNode {
  const d = useDirector();
  const deep = d.videoAnalysisProfile === 'deep';

  return (
  <>
      <fieldset className={styles.toolRow} disabled={disabled}>
        <legend className={styles.hintTight}>{d.t('video.pipe_analyze_profile')}</legend>
        <label className={styles.hintTight}>
          <input
            type="radio"
            name="analyze-profile"
            checked={!deep}
            onChange={() => d.setVideoAnalysisProfile('narration')}
          />
          {' '}
          {d.t('video.pipe_analyze_profile_narration')}
        </label>
        <label className={styles.hintTight}>
          <input
            type="radio"
            name="analyze-profile"
            checked={deep}
            onChange={() => d.setVideoAnalysisProfile('deep')}
          />
          {' '}
          {d.t('video.pipe_analyze_profile_deep')}
        </label>
      </fieldset>
      {deep ? <p className={styles.hintTight}>{d.t('video.pipe_analyze_profile_deep_hint')}</p> : null}
      <fieldset className={styles.toolRow} disabled={disabled}>
        <legend className={styles.hintTight}>{d.t('video.pipe_llm_provider')}</legend>
        <label className={styles.hintTight}>
          <input
            type="radio"
            name="analyze-llm"
            checked={d.videoLlmProvider === 'lm_studio'}
            onChange={() => d.setVideoLlmProvider('lm_studio')}
          />
          {' '}
          {d.t('video.pipe_llm_lm_studio')}
        </label>
        <label className={styles.hintTight}>
          <input
            type="radio"
            name="analyze-llm"
            checked={d.videoLlmProvider === 'ollama'}
            onChange={() => d.setVideoLlmProvider('ollama')}
          />
          {' '}
          {d.t('video.pipe_llm_ollama')}
        </label>
      </fieldset>
      <p className={styles.hintTight}>
        {d.videoLlmProvider === 'lm_studio'
          ? d.t('video.pipe_llm_lm_studio_hint')
          : d.t('video.pipe_llm_ollama_hint')}
      </p>
    </>
  );
}