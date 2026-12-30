import { tr } from '../../../../../shared/ui-language';
import { useCallback, useEffect, useRef, useState } from 'react';
import type { ReactNode } from 'react';
import { Link, useNavigate, useParams } from 'react-router-dom';
import { useTranslation } from 'react-i18next';

import { toAssetUrl } from '../../video/model/directorMedia';
import { assembleShots, planToTimeline, productShotPresets } from '../../video/model/autoAssemble';
import { clearDirectorSession } from '../../video/model/directorSessionStore';
import { writeLastProjectId } from '../model/handoff';
import { chaptersFromProject, ECOMMERCE_TEMPLATE_ID, scenesFromTemplate } from '../model/filmTemplate';
import { defaultExportSettings, inferTemplateId, marketplaceFilmSeed, newScene, normalizePreset, normalizeShotMotion, projectDuration, sceneHasMedia, sceneWantsSlowZoom, shotFromGeneration, timelineFromScenes, timelineNeedsSceneRebuild, type FilmPreset, type ProjectDoc, type ProjectFormat, type ProjectScene } from '../model/project';
import { motionPlanSeconds, snapSegmentSeconds, type MotionPlan } from '../model/motionPlan';
import type { FilmTemplate } from '../../../../../shared/filmTemplate';
import { MotionPlanEditor } from './MotionPlanEditor';
import styles from './ProjectsPage.module.css';

function ipcMessage(err: unknown): string {
  const raw = err instanceof Error ? err.message : String(err);
  const cleaned = raw.replace(/^Error invoking remote method '[^']+':\s*(?:Error:\s*)?/i, '').trim();
  if (/TimeoutError|aborted due to timeout/i.test(cleaned)) {
    return tr('Операция не успела за отведённое время. Откройте монтаж и продолжите работу с таймлайна.', 'The operation timed out. Open the editor and continue from the timeline.');
  }
  return cleaned;
}

function isEditableTarget(target: EventTarget | null): boolean {
  if (!target || !(target instanceof HTMLElement)) return false;
  const tag = target.tagName;
  if (tag === 'TEXTAREA' || tag === 'INPUT' || tag === 'SELECT') return true;
  if (target.isContentEditable) return true;
  return Boolean(target.closest('textarea, input, select, [contenteditable="true"]'));
}

function imageFileFromClipboard(event: ClipboardEvent): File | null {
  const dt = event.clipboardData;
  if (!dt) return null;
  const fromFiles = Array.from(dt.files).filter((file) => file.type.startsWith('image/'));
  if (fromFiles[0]) return fromFiles[0];
  for (const item of Array.from(dt.items)) {
    if (item.type.startsWith('image/')) {
      const file = item.getAsFile();
      if (file) return file;
    }
  }
  return null;
}

function diskPathOfFile(file: File): string | undefined {
  const path = (file as File & { path?: string }).path;
  return path && path.length > 1 ? path : undefined;
}

function insertStillPrompt(brief: string, scenePrompt: string): string {
  return [
    'Title card or motion-graphic insert for a software template demo video.',
    'Abstract UI glow, typography, product-name card. Do not invent fake screenshots of the admin or store.',
    'The real footage is a screencast the author recorded.',
    brief.trim(),
    scenePrompt.trim(),
  ].filter(Boolean).join('\n\n');
}

function motionErrorMessage(err: unknown, t: (key: string) => string): string {
  const msg = ipcMessage(err);
  if (/CONNECTION_REFUSED|Sidecar unavailable|exited/i.test(msg)) {
    return t('projects.motion_engine_restart');
  }
  if (/H3_REQUIRED|NO_VIDEO_MODEL/i.test(msg)) {
    return t('projects.no_h3');
  }
  if (/H3_NEEDS_CUDA/i.test(msg)) {
    return t('projects.h3_needs_cuda');
  }
  if (/H3_UNREACHABLE|H3_HTTP/i.test(msg)) {
    return t('projects.h3_unreachable');
  }
  if (/H3_MODEL_MISSING/i.test(msg)) {
    return t('projects.h3_missing');
  }
  if (/RUNWAY_KEY_REQUIRED/i.test(msg)) {
    return t('projects.no_runway');
  }
  if (/RUNWAY_AUTH/i.test(msg)) {
    return t('projects.runway_auth');
  }
  if (/IMAGE_REQUIRED/i.test(msg)) {
    return t('projects.need_product_still');
  }
  return msg;
}

function PlayableVideo({
  path,
  poster,
  className,
}: {
  path: string;
  poster?: string;
  className?: string;
}): ReactNode {
  const [src, setSrc] = useState('');

  useEffect(() => {
    let cancelled = false;
    setSrc('');
    const load = async () => {
      try {
        if (window.api?.ensureVideoPreview) {
          const preview = await window.api.ensureVideoPreview(path);
          if (!cancelled) setSrc(toAssetUrl(preview.path));
          return;
        }
      } catch {
        /* fall through to the original file */
      }
      if (!cancelled) setSrc(toAssetUrl(path));
    };
    void load();
    return () => {
      cancelled = true;
    };
  }, [path]);

  if (!src) {
    return <div className={className} aria-busy="true" />;
  }

  return (
    <video
      key={src}
      className={className}
      src={src}
      poster={poster}
      controls
      preload="metadata"
      playsInline
    />
  );
}

function formatClock(sec: number): string {
  const m = Math.floor(sec / 60);
  const s = Math.round(sec % 60);
  return `${m}:${String(s).padStart(2, '0')}`;
}

function ProductBrollPanel({
  doc,
  shotBusy,
  busyScene,
  shotLength,
  setShotLength,
  assembleTarget,
  setAssembleTarget,
  pickProductStill,
  generateProductShots,
  openEditorFromShots,
  openDirector,
  showBroll,
  setShowBroll,
}: {
  doc: ProjectDoc;
  shotBusy: boolean;
  busyScene: string | null;
  shotLength: number;
  setShotLength: (v: number) => void;
  assembleTarget: number;
  setAssembleTarget: (v: number) => void;
  pickProductStill: () => Promise<void>;
  generateProductShots: () => Promise<void>;
  openEditorFromShots: (assemble: boolean) => Promise<void>;
  openDirector: (voice?: boolean) => void;
  showBroll: boolean;
  setShowBroll: (v: boolean | ((prev: boolean) => boolean)) => void;
}): ReactNode {
  const { t } = useTranslation();
  return (
    <section className={styles.productPanel}>
      <div
        style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', cursor: 'pointer', userSelect: 'none' }}
        onClick={() => setShowBroll((v) => !v)}
      >
        <div>
          <h2 className={styles.h2} style={{ marginBottom: 4 }}>
            {showBroll ? '▾ ' : '▸ '} {t('projects.product_shots')}
          </h2>
          <p className={styles.muted}>{t('projects.product_shots_lead')}</p>
        </div>
        <button
          type="button"
          className={styles.ghostBtn}
          onClick={(e) => {
            e.stopPropagation();
            setShowBroll((v) => !v);
          }}
        >
          {showBroll ? t('projects.collapse_broll', tr('Свернуть', 'Collapse')) : t('projects.expand_broll', tr('Настроить B-roll', 'Set up B-roll'))}
        </button>
      </div>

      {showBroll ? (
        <>
          <div className={styles.productRow}>
            <div className={styles.thumb}>
              {doc.productStillPath ? (
                <img src={toAssetUrl(doc.productStillPath)} alt="" />
              ) : (
                <span>📷</span>
              )}
            </div>
            <div className={styles.productActions}>
              <button type="button" className={styles.ghostBtn} onClick={() => void pickProductStill()} disabled={shotBusy}>
                {t('projects.pick_product_still')}
              </button>
              <button
                type="button"
                className={styles.newButton}
                disabled={shotBusy || busyScene !== null || !doc.productStillPath}
                onClick={() => void generateProductShots()}
              >
                {shotBusy ? t('projects.generating') : t('projects.generate_shots')}
              </button>
              <label className={styles.dur}>
                {t('projects.shot_length')}
                <select
                  value={shotLength}
                  onChange={(e) => setShotLength(Number(e.target.value) || 1.7)}
                >
                  <option value={1.7}>1.7s</option>
                  <option value={3.4}>3.4s</option>
                  <option value={5}>5.0s</option>
                </select>
              </label>
              <label className={styles.dur}>
                {t('projects.assemble_target')}
                <input
                  type="number"
                  min={4}
                  max={30}
                  step={1}
                  value={assembleTarget}
                  onChange={(e) => setAssembleTarget(Number(e.target.value) || 10)}
                />
              </label>
              <button
                type="button"
                className={styles.ghostBtn}
                disabled={shotBusy || (doc.shots ?? []).length === 0}
                onClick={() => void openEditorFromShots(true)}
              >
                {t('projects.assemble_and_edit')}
              </button>
              <button
                type="button"
                className={styles.textBtn}
                onClick={() => openDirector(false)}
              >
                {t('projects.open_editor')}
              </button>
            </div>
          </div>
          {(doc.shots ?? []).length > 0 ? (
            <div className={styles.shotsGallery}>
              {(doc.shots ?? []).map((shot, index) => (
                <div key={shot.id} className={styles.shotGalleryCard}>
                  <div className={styles.shotGalleryVideoWrap}>
                    {shot.artifactPath ? (
                      <video
                        className={styles.shotGalleryVideo}
                        src={toAssetUrl(shot.artifactPath)}
                        muted
                        playsInline
                        preload="metadata"
                        onLoadedMetadata={(e) => {
                          const vid = e.currentTarget;
                          if (vid.duration > 0) {
                            vid.currentTime = Math.min(1.5, vid.duration / 2);
                          }
                        }}
                        onMouseEnter={(e) => {
                          const vid = e.currentTarget;
                          vid.loop = true;
                          void vid.play().catch(() => {});
                        }}
                        onMouseLeave={(e) => {
                          const vid = e.currentTarget;
                          vid.pause();
                          if (vid.duration > 0) {
                            vid.currentTime = Math.min(1.5, vid.duration / 2);
                          }
                        }}
                        onClick={() => openDirector(false)}
                        title={tr('Наведите для воспроизведения или нажмите для перехода в монтаж', 'Hover to play or click to open the editor')}
                      />
                    ) : (
                      <div className={styles.shotPlaceholder}>🎬</div>
                    )}
                    <span className={styles.shotBadge}>
                      {index + 1}. {shot.shotPurpose.replaceAll('_', ' ')}
                    </span>
                    <span className={styles.shotDur}>
                      {shot.duration ? `${shot.duration.toFixed(1)}s` : '3.4s'}
                    </span>
                  </div>
                  <div className={styles.shotCardFooter}>
                    <span className={styles.shotMetaText}>
                      {shot.modelId.split('/').pop() || shot.provider}
                    </span>
                    <button
                      type="button"
                      className={styles.ghostBtn}
                      onClick={() => openDirector(false)}
                      title={t('projects.open_editor')}
                    >
                      {tr('▶ В монтаж', '▶ Open editor')}
                    </button>
                  </div>
                </div>
              ))}
            </div>
          ) : null}
        </>
      ) : null}
    </section>
  );
}

export function ProjectWorkspace(): ReactNode {
  const { t } = useTranslation();
  const { projectId } = useParams<{ projectId: string }>();
  const navigate = useNavigate();
  const [doc, setDoc] = useState<ProjectDoc | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [busyScene, setBusyScene] = useState<string | null>(null);
  const [busyKind, setBusyKind] = useState<'still' | 'video' | 'import' | null>(null);
  const [status, setStatus] = useState<string | null>(null);
  const [shotBusy, setShotBusy] = useState(false);
  const [assembleTarget, setAssembleTarget] = useState(15);
  const [shotLength, setShotLength] = useState(3.4);
  const [showBroll, setShowBroll] = useState(false);
  const [dragOverSceneId, setDragOverSceneId] = useState<string | null>(null);
  const [focusedSceneId, setFocusedSceneId] = useState<string | null>(null);
  const [templates, setTemplates] = useState<FilmTemplate[]>([]);

  const docRef = useRef<ProjectDoc | null>(null);
  docRef.current = doc;
  const focusedSceneIdRef = useRef<string | null>(null);
  focusedSceneIdRef.current = focusedSceneId;

  const persist = useCallback(async (next: ProjectDoc) => {
    docRef.current = next;
    setDoc(next);
    try {
      await window.api.saveProject(next);
    } catch (err) {
      setError(ipcMessage(err));
    }
  }, []);

  const refreshTemplates = useCallback(async () => {
    if (!window.api?.listFilmTemplates) return;
    try {
      setTemplates(await window.api.listFilmTemplates());
    } catch {
      setTemplates([]);
    }
  }, []);

  useEffect(() => {
    void refreshTemplates();
  }, [refreshTemplates]);

  const attachStillToScene = useCallback(async (sceneId: string, file: File) => {
    const latest = docRef.current;
    if (!latest?.id) return;
    setBusyScene(sceneId);
    try {
      let copied: { file_path: string };
      const disk = diskPathOfFile(file);
      if (disk && window.api.importIntoProject) {
        copied = await window.api.importIntoProject({ projectId: latest.id, path: disk });
      } else if (window.api.importPastedImageIntoProject) {
        copied = await window.api.importPastedImageIntoProject({
          projectId: latest.id,
          data: await file.arrayBuffer(),
          mime: file.type,
        });
      } else {
        throw new Error('import unavailable');
      }
      const next: ProjectDoc = {
        ...latest,
        assembledPath: null,
        scenes: latest.scenes.map((row) => (
          row.id === sceneId
            ? { ...row, stillPath: copied.file_path, clipPath: null, motion: 'still_motion' }
            : row
        )),
      };
      await persist({ ...next, timeline: timelineFromScenes(next) });
      setStatus(t('projects.paste_still_ok'));
    } catch (err) {
      setError(ipcMessage(err));
    } finally {
      setBusyScene(null);
    }
  }, [persist, t]);

  useEffect(() => {
    const scenes = doc?.scenes;
    if (!scenes?.length) {
      setFocusedSceneId(null);
      return;
    }
    setFocusedSceneId((prev) => (
      prev && scenes.some((scene) => scene.id === prev) ? prev : scenes[0].id
    ));
  }, [doc?.scenes]);

  useEffect(() => {
    const onPaste = (event: ClipboardEvent) => {
      if (isEditableTarget(event.target)) return;
      const sceneId = focusedSceneIdRef.current;
      const latest = docRef.current;
      if (!sceneId || !latest?.scenes.some((scene) => scene.id === sceneId)) return;
      const file = imageFileFromClipboard(event);
      if (!file) return;
      event.preventDefault();
      void attachStillToScene(sceneId, file);
    };
    window.addEventListener('paste', onPaste);
    return () => window.removeEventListener('paste', onPaste);
  }, [attachStillToScene]);

  useEffect(() => {
    setDoc(null);
    setError(null);
    if (!projectId || !window.api?.loadProject) return;
    void window.api.loadProject(projectId).then((loaded) => {
      if (!loaded || loaded.id !== projectId) {
        setError(t('projects.missing'));
        return;
      }
      const next = {
        ...loaded,
        preset: normalizePreset(loaded.preset),
        templateId: inferTemplateId(loaded.preset, loaded.templateId),
        brief: loaded.brief,
        scenes: loaded.scenes.map((scene) => ({
          ...newScene(scene.title),
          ...scene,
          motion: normalizeShotMotion(scene.motion) || (scene.clipPath ? 'import' : scene.stillPath ? 'still_motion' : 'import'),
          prompt: scene.prompt.trim() ? scene.prompt : scene.title,
          // Keep empty / authored look. Never invent a zoom effect on load.
          effectPrompt: scene.effectPrompt ?? '',
        })),
        shots: (Array.isArray(loaded.shots) ? loaded.shots : []) as ProjectDoc['shots'],
        timeline: (loaded.timeline ?? null) as ProjectDoc['timeline'],
        productStillPath: loaded.productStillPath ?? null,
        assembledFingerprint: loaded.assembledFingerprint ?? null,
      } as ProjectDoc;
      writeLastProjectId(loaded.id);
      if (next.productStillPath || (next.shots && next.shots.length > 0)) {
        setShowBroll(true);
      }
      setDoc(next);
    }).catch((err) => setError(ipcMessage(err)));
  }, [projectId, t]);

  if (!doc) {
    return (
      <div className={styles.container}>
        <p className={styles.muted}>{error ?? t('projects.loading')}</p>
        <Link className={styles.backLink} to="/projects">{t('projects.back')}</Link>
      </div>
    );
  }

  const patch = (partial: Partial<ProjectDoc>) => {
    const latest = docRef.current ?? doc;
    void persist({ ...latest, ...partial });
  };

  const patchScene = (id: string, partial: Partial<ProjectScene>) => {
    const latest = docRef.current ?? doc;
    const scenes = latest.scenes.map((scene) => (scene.id === id ? { ...scene, ...partial } : scene));
    let timeline = latest.timeline;
    // Keep stitch effects in sync when the Look field changes (zoom on/off is via checkbox).
    if (partial.effectPrompt !== undefined && timeline) {
      const clipId = `scene-clip-${id}`;
      const nextEffect = (partial.effectPrompt || '').trim() || undefined;
      timeline = {
        ...timeline,
        clips: timeline.clips.map((clip) => (
          clip.id === clipId ? { ...clip, effect: nextEffect } : clip
        )),
      };
    }
    void persist({ ...latest, scenes, timeline });
  };

  const addScene = () => {
    const latest = docRef.current ?? doc;
    void persist({
      ...latest,
      scenes: [...latest.scenes, newScene(t('projects.scene_n', { n: latest.scenes.length + 1 }))],
    });
  };

  const applyFilmTemplate = (id: string) => {
    const latest = docRef.current ?? doc;
    if (!latest) return;
    const format = latest.format === 'shorts' ? 'shorts' : 'landscape';
    clearDirectorSession(latest.id);
    if (id === ECOMMERCE_TEMPLATE_ID) {
      const seed = marketplaceFilmSeed();
      const preset: FilmPreset = format === 'shorts' ? 'shorts' : 'marketplace';
      void persist({
        ...latest,
        templateId: ECOMMERCE_TEMPLATE_ID,
        preset,
        format,
        brief: seed.brief,
        scenes: seed.scenes,
        voiceover: seed.voiceover,
        callouts: [],
        assembledPath: null,
        timeline: null,
        exportSettings: {
          ...latest.exportSettings,
          ...defaultExportSettings(format, preset),
        },
      });
      return;
    }
    const template = templates.find((row) => row.id === id);
    if (!template) return;
    const preset: FilmPreset = format === 'shorts' ? 'shorts' : 'youtube';
    void persist({
      ...latest,
      templateId: template.id,
      preset,
      format,
      brief: template.brief,
      scenes: scenesFromTemplate(template.chapters),
      voiceover: null,
      callouts: [],
      assembledPath: null,
      timeline: null,
      exportSettings: {
        ...latest.exportSettings,
        ...defaultExportSettings(format, preset),
      },
    });
  };

  const templateName = (id: string) => (
    id === ECOMMERCE_TEMPLATE_ID
      ? t('projects.template_ecommerce')
      : templates.find((row) => row.id === id)?.name ?? id
  );

  const onTemplateChange = (id: string) => {
    const latest = docRef.current ?? doc;
    if (!latest) return;
    if (!id) {
      void persist({
        ...latest,
        templateId: null,
        preset: latest.format === 'shorts' ? 'shorts' : latest.preset === 'marketplace' ? 'youtube' : latest.preset,
      });
      return;
    }
    if (id === latest.templateId) return;
    if (latest.scenes.length > 0 && !window.confirm(t('projects.apply_template_confirm', { name: templateName(id) }))) {
      return;
    }
    applyFilmTemplate(id);
  };

  const setFormat = (format: ProjectFormat) => {
    const latest = docRef.current ?? doc;
    if (!latest || latest.format === format) return;
    const preset: FilmPreset = format === 'shorts'
      ? 'shorts'
      : latest.templateId === ECOMMERCE_TEMPLATE_ID
        ? 'marketplace'
        : latest.preset === 'shorts' || latest.preset === 'marketplace'
          ? 'youtube'
          : latest.preset;
    void persist({
      ...latest,
      format,
      preset,
      exportSettings: {
        ...latest.exportSettings,
        ...defaultExportSettings(format, preset),
      },
    });
  };

  const saveAsTemplate = async () => {
    const latest = docRef.current ?? doc;
    if (!latest || !window.api?.saveFilmTemplate) return;
    if (latest.scenes.length === 0) {
      setStatus(t('projects.save_template_need_chapters'));
      return;
    }
    const name = window.prompt(t('projects.save_template_name'), latest.name)?.trim();
    if (!name) return;
    try {
      const saved = await window.api.saveFilmTemplate({
        name,
        brief: latest.brief,
        format: latest.format === 'shorts' ? 'shorts' : 'landscape',
        chapters: chaptersFromProject(latest),
      });
      await refreshTemplates();
      await persist({
        ...latest,
        templateId: saved.id,
        preset: latest.format === 'shorts' ? 'shorts' : 'youtube',
      });
      setStatus(t('projects.save_template_ok', { name: saved.name }));
    } catch (err) {
      setError(ipcMessage(err));
    }
  };

  const removeTemplate = async () => {
    const latest = docRef.current ?? doc;
    const id = latest?.templateId;
    if (!latest || !id || id === ECOMMERCE_TEMPLATE_ID || !window.api?.deleteFilmTemplate) return;
    if (!window.confirm(t('projects.delete_template_confirm', { name: templateName(id) }))) return;
    try {
      await window.api.deleteFilmTemplate(id);
      await refreshTemplates();
      await persist({ ...latest, templateId: null });
    } catch (err) {
      setError(ipcMessage(err));
    }
  };

  const removeScene = (id: string) => {
    const latest = docRef.current ?? doc;
    void persist({ ...latest, scenes: latest.scenes.filter((scene) => scene.id !== id) });
  };

  const generateStillFile = async (scene: ProjectScene): Promise<string> => {
    if (!scene.prompt.trim() || !window.api?.generateImage) {
      throw new Error(t('projects.generate_fail'));
    }
    const result = await window.api.generateImage({
      prompt: insertStillPrompt(doc.brief, scene.prompt),
      format: doc.format === 'shorts' ? 'portrait' : 'wide',
      style: 'cinematic',
    });
    if (!result.file_path) throw new Error(t('projects.generate_fail'));
    const latest = docRef.current ?? doc;
    const copied = await window.api.importIntoProject({ projectId: latest.id, path: result.file_path });
    const next: ProjectDoc = {
      ...latest,
      assembledPath: null,
      scenes: latest.scenes.map((row) => (
        row.id === scene.id ? { ...row, stillPath: copied.file_path, clipPath: null, motion: 'still_motion' } : row
      )),
    };
    await persist({ ...next, timeline: timelineFromScenes(next) });
    return copied.file_path;
  };

  const generateScene = async (scene: ProjectScene) => {
    if (!scene.prompt.trim() && !scene.stillPath) return;
    setBusyScene(scene.id);
    setBusyKind('still');
    setError(null);
    setStatus(t('projects.generating_scene'));
    try {
      await generateStillFile(scene);
      setStatus(t('projects.generated_ok'));
    } catch (err) {
      setError(ipcMessage(err));
    } finally {
      setBusyScene(null);
      setBusyKind(null);
    }
  };

  const generateSceneVideo = async (scene: ProjectScene) => {
    if (!window.api?.importIntoProject || !window.api.generateVideo) return;
    const latest = docRef.current ?? doc;
    const still = scene.stillPath;
    if (!still) {
      setError(t('projects.need_product_still'));
      return;
    }
    const motionModel = await window.api.getActiveVideoModel?.();
    if (!motionModel || !/runway|minimax|h3|ti2v|anes1032/i.test(motionModel)) {
      setError(t('projects.no_ai_video'));
      return;
    }
    const isH3 = /minimax|h3/i.test(motionModel);
    const isTi2v = /ti2v|anes1032/i.test(motionModel);
    setBusyScene(scene.id);
    setBusyKind('video');
    setError(null);
    setStatus(t(isTi2v ? 'projects.generating_motion' : isH3 ? 'projects.generating_h3' : 'projects.generating_runway'));
    try {
      const prompt = [latest.brief, scene.prompt || scene.title].filter(Boolean).join('\n\n');
      const clipSec = Math.max(5, Math.min(10, scene.durationSec || 5));
      const result = await window.api.generateVideo({
        prompt,
        format: latest.format === 'shorts' ? 'portrait' : 'wide',
        duration_sec: clipSec,
        model_id: motionModel,
        image_path: still,
        mode: 'ai_video',
      });
      if (!result.file_path) throw new Error(t('projects.generate_fail'));
      const copied = await window.api.importIntoProject({ projectId: latest.id, path: result.file_path });
      const duration = await window.api.probeMediaDuration(copied.file_path).catch(() => 2);
      const after = docRef.current ?? latest;
      const next: ProjectDoc = {
        ...after,
        assembledPath: null,
        scenes: after.scenes.map((row) => (
          row.id === scene.id
            ? { ...row, clipPath: copied.file_path, durationSec: duration > 0 ? Math.round(duration * 10) / 10 : 2, motion: 'i2v' }
            : row
        )),
      };
      await persist({ ...next, timeline: timelineFromScenes(next) });
      setStatus(t(isTi2v ? 'projects.generated_motion_ok' : isH3 ? 'projects.generated_h3_ok' : 'projects.generated_runway_ok'));
    } catch (err) {
      setStatus(null);
      setError(motionErrorMessage(err, t));
    } finally {
      setBusyScene(null);
      setBusyKind(null);
    }
  };

  const generateSceneChain = async (scene: ProjectScene, plan: MotionPlan) => {
    if (!window.api?.importIntoProject || !window.api.generateVideo) return;
    const latest = docRef.current ?? doc;
    if (!scene.stillPath) {
      setError(t('projects.need_product_still'));
      return;
    }
    const motionModel = await window.api.getActiveVideoModel?.();
    if (!motionModel || !/ti2v|anes1032/i.test(motionModel)) {
      setError(t('projects.plan_needs_ti2v'));
      return;
    }
    setBusyScene(scene.id);
    setBusyKind('video');
    setError(null);
    setStatus(t('projects.plan_generating', { count: plan.segments.length }));
    try {
      const result = await window.api.generateVideo({
        prompt: [latest.brief, scene.prompt || scene.title].filter(Boolean).join('\n\n'),
        format: latest.format === 'shorts' ? 'portrait' : 'wide',
        model_id: motionModel,
        image_path: scene.stillPath,
        mode: 'ai_video',
        seed: plan.seed,
        segments: plan.segments.map((segment) => ({
          prompt: segment.prompt.trim(),
          seconds: snapSegmentSeconds(segment.seconds),
        })),
      });
      if (!result.file_path) throw new Error(t('projects.generate_fail'));
      const copied = await window.api.importIntoProject({ projectId: latest.id, path: result.file_path });
      const duration = await window.api.probeMediaDuration(copied.file_path).catch(() => motionPlanSeconds(plan));
      const after = docRef.current ?? latest;
      const next: ProjectDoc = {
        ...after,
        assembledPath: null,
        scenes: after.scenes.map((row) => (
          row.id === scene.id
            ? {
                ...row,
                clipPath: copied.file_path,
                durationSec: duration > 0 ? Math.round(duration * 10) / 10 : motionPlanSeconds(plan),
                motion: 'i2v',
                motionPlan: plan,
              }
            : row
        )),
      };
      await persist({ ...next, timeline: timelineFromScenes(next) });
      setStatus(t('projects.plan_done', { sec: Math.round(duration * 10) / 10 }));
    } catch (err) {
      setStatus(null);
      setError(motionErrorMessage(err, t));
    } finally {
      setBusyScene(null);
      setBusyKind(null);
    }
  };

  const pickProductStill = async () => {
    const picked = await window.api.pickImage?.();
    if (!picked || !window.api.importIntoProject) return;
    const latest = docRef.current ?? doc;
    try {
      const copied = await window.api.importIntoProject({ projectId: latest.id, path: picked });
      await persist({ ...(docRef.current ?? latest), productStillPath: copied.file_path });
    } catch (err) {
      setError(ipcMessage(err));
    }
  };

  const generateProductShots = async () => {
    if (!window.api?.generateVideo) return;
    const latest = docRef.current ?? doc;
    const still = latest.productStillPath;
    if (!still) {
      setError(t('projects.need_product_photo'));
      return;
    }
    const motionModel = await window.api.getActiveVideoModel?.();
    if (!motionModel || !/runway|minimax|h3|ti2v|anes1032/i.test(motionModel)) {
      setError(t('projects.no_ai_video'));
      return;
    }
    setShotBusy(true);
    setError(null);
    const presets = productShotPresets(latest.brief);
    let current = latest;
    try {
      for (let i = 0; i < presets.length; i += 1) {
        const spec = presets[i];
        setStatus(t('projects.generating_shot', { current: i + 1, total: presets.length }));
        const result = await window.api.generateVideo({
          prompt: spec.prompt,
          format: current.format === 'shorts' ? 'portrait' : 'wide',
          duration_sec: shotLength,
          model_id: motionModel,
          image_path: still,
          mode: 'ai_video',
          shot_index: i + 1,
          shot_total: presets.length,
        });
        if (!result.file_path) throw new Error(t('projects.generate_fail'));
        const duration = result.quality?.duration_sec
          ?? await window.api.probeMediaDuration(result.file_path).catch(() => 1.7);
        const shot = shotFromGeneration({
          path: result.file_path,
          prompt: spec.prompt,
          purpose: spec.purpose,
          provider: result.provider_id || motionModel,
          modelId: result.provider_id || motionModel,
          sourceAsset: still,
          projectId: current.id,
          quality: {
            ...result.quality,
            duration_sec: duration,
          },
          status: result.status,
        });
        current = docRef.current ?? current;
        current = {
          ...current,
          shots: [...(current.shots ?? []), shot],
        };
        await persist(current);
        setStatus(t('projects.shot_ready', { current: i + 1, total: presets.length }));
      }
      setStatus(t('projects.shots_done', { count: presets.length }));
    } catch (err) {
      setError(motionErrorMessage(err, t));
    } finally {
      setShotBusy(false);
    }
  };

  const goToDirector = async (voice = false) => {
    const latest = docRef.current ?? doc;
    writeLastProjectId(latest.id);
    if (timelineNeedsSceneRebuild(latest)) {
      await persist({ ...latest, timeline: timelineFromScenes(latest) });
    }
    const id = (docRef.current ?? latest).id;
    navigate(`/video?project=${encodeURIComponent(id)}${voice ? '&voice=1' : ''}`);
  };

  const openDirector = (voice = false) => {
    void goToDirector(voice);
  };

  const openEditorFromShots = async (assemble: boolean, voice = false) => {
    const latest = docRef.current ?? doc;
    if (!assemble) {
      openDirector(voice);
      return;
    }
    const usable = (latest.shots ?? []).filter((shot) => shot.validationStatus !== 'failed' && shot.artifactPath);
    if (usable.length < 1) {
      setError(t('projects.need_shots'));
      return;
    }
    const plan = assembleShots({
      shots: latest.shots ?? [],
      targetSec: assembleTarget,
      productStillPath: latest.productStillPath,
      projectId: latest.id,
    });
    const built = planToTimeline(plan);
    const next: ProjectDoc = {
      ...latest,
      timeline: {
        bins: built.bins,
        clips: built.clips,
        trackLayout: plan.trackLayout,
        playhead: 0,
        pxPerSec: 16,
        assembly: {
          targetSec: plan.targetSec,
          style: plan.style,
          rationale: plan.needMoreMaterial
            ? `${plan.rationale} · ${plan.actualSec}s / ${plan.targetSec}s`
            : plan.rationale,
          createdAt: Date.now(),
        },
      },
    };
    await persist(next);
    writeLastProjectId(next.id);
    navigate(`/video?project=${encodeURIComponent(next.id)}${voice ? '&voice=1' : ''}`);
  };

  const importStill = async (scene: ProjectScene) => {
    const picked = await window.api.pickImage?.();
    if (!picked || !window.api.importIntoProject) return;
    setFocusedSceneId(scene.id);
    setBusyScene(scene.id);
    try {
      const latest = docRef.current ?? doc;
      const copied = await window.api.importIntoProject({ projectId: latest.id, path: picked });
      const next: ProjectDoc = {
        ...latest,
        assembledPath: null,
        scenes: latest.scenes.map((row) => (
          row.id === scene.id ? { ...row, stillPath: copied.file_path, clipPath: null, motion: 'still_motion' } : row
        )),
      };
      await persist({ ...next, timeline: timelineFromScenes(next) });
      setStatus(t('projects.paste_still_ok'));
    } catch (err) {
      setError(ipcMessage(err));
    } finally {
      setBusyScene(null);
    }
  };

  const importClip = async (scene: ProjectScene, specificPath?: string) => {
    const picked = specificPath ?? (await window.api.pickVideo?.());
    if (!picked || !window.api.importIntoProject) return;
    setBusyScene(scene.id);
    setBusyKind('import');
    try {
      const latest = docRef.current ?? doc;
      const copied = await window.api.importIntoProject({ projectId: latest.id, path: picked });
      const duration = await window.api.probeMediaDuration(copied.file_path).catch(() => scene.durationSec);
      const next: ProjectDoc = {
        ...latest,
        assembledPath: null,
        scenes: latest.scenes.map((row) => (
          row.id === scene.id
            ? {
                ...row,
                clipPath: copied.file_path,
                stillPath: copied.poster_path || row.stillPath,
                durationSec: duration > 0 ? Math.round(duration * 10) / 10 : row.durationSec,
                motion: 'import',
              }
            : row
        )),
      };
      await persist({ ...next, timeline: timelineFromScenes(next) });
      setStatus(t('projects.clip_attached'));
    } catch (err) {
      setError(ipcMessage(err));
    } finally {
      setBusyScene(null);
      setBusyKind(null);
    }
  };

  const finishInVideo = async () => {
    const latest = docRef.current ?? doc;
    writeLastProjectId(latest.id);
    if (latest.scenes.some(sceneHasMedia)) {
      // Voiceover uses the chapter cut on the director desk. Full MP4 stitch is optional.
      if (timelineNeedsSceneRebuild(latest)) {
        await persist({ ...latest, timeline: timelineFromScenes(latest) });
      }
      const id = (docRef.current ?? latest).id;
      navigate(`/video?project=${encodeURIComponent(id)}&voice=1`);
      return;
    }
    if ((latest.shots ?? []).some((shot) => shot.artifactPath)) {
      const hasCut = (latest.timeline?.clips ?? []).some((clip) => clip.track === 'v1');
      await openEditorFromShots(!hasCut, true);
      return;
    }
    setError(t('projects.compose_need_media'));
  };

  const setSlowZoom = (scene: ProjectScene, on: boolean) => {
    if (!scene.stillPath) {
      setError(t('projects.need_product_still'));
      return;
    }
    const latest = docRef.current ?? doc;
    const next: ProjectDoc = {
      ...latest,
      assembledPath: null,
      scenes: latest.scenes.map((row) => {
        if (row.id !== scene.id) return row;
        if (on) {
          return {
            ...row,
            // Screenshot on V1; recording file stays attached but unused while zoom is on.
            motion: 'still_motion' as const,
            effectPrompt: t('projects.effect_zoom'),
          };
        }
        return {
          ...row,
          effectPrompt: t('projects.effect_static'),
        };
      }),
    };
    void persist({ ...next, timeline: timelineFromScenes(next) });
    setStatus(on ? t('projects.still_motion_ok') : t('projects.still_static_ok'));
  };

  const hasShots = (doc.shots ?? []).some((shot) => shot.artifactPath);
  const hasSceneMedia = doc.scenes.some(sceneHasMedia);
  const canFinish = hasShots || hasSceneMedia;

  return (
    <div className={styles.container}>
      <header className={styles.workHead}>
        <Link className={styles.backLink} to="/projects">{t('projects.back')}</Link>
        <input
          className={styles.nameInput}
          value={doc.name}
          onChange={(e) => patch({ name: e.target.value })}
        />
        <label className={styles.headSelect}>
          <span>{t('projects.format_label')}</span>
          <select
            className={styles.select}
            value={doc.format === 'shorts' ? 'shorts' : 'landscape'}
            onChange={(e) => setFormat(e.target.value === 'shorts' ? 'shorts' : 'landscape')}
          >
            <option value="landscape">{t('projects.format_landscape')}</option>
            <option value="shorts">{t('projects.format_shorts')}</option>
          </select>
        </label>
      </header>

      <nav className={styles.filmSteps} aria-label={tr('Этапы фильма', 'Film stages')}>
        <button
          type="button"
          className={styles.stepBtn}
          data-active="true"
          title={t('projects.step_shots')}
        >
          {t('projects.step_shots')}
        </button>
        <button
          type="button"
          className={styles.stepBtn}
          onClick={() => openDirector(false)}
          title={t('projects.step_picture')}
        >
          {t('projects.step_picture')}
        </button>
        <button
          type="button"
          className={styles.stepBtn}
          onClick={() => openDirector(true)}
          title={t('projects.step_voice')}
        >
          {t('projects.step_voice')}
        </button>
      </nav>
      <p className={styles.lead}>{t('projects.format_template_lead')}</p>
      <div className={styles.templateBar}>
        <label className={styles.headSelect}>
          <span>{t('projects.template_label')}</span>
          <select
            className={styles.select}
            value={doc.templateId ?? ''}
            onChange={(e) => onTemplateChange(e.target.value)}
          >
            <option value="">{t('projects.template_none')}</option>
            <option value={ECOMMERCE_TEMPLATE_ID}>{t('projects.template_ecommerce')}</option>
            {templates.map((row) => (
              <option key={row.id} value={row.id}>{row.name}</option>
            ))}
          </select>
        </label>
        <button type="button" className={styles.ghostBtn} onClick={() => void saveAsTemplate()}>
          {t('projects.save_template')}
        </button>
        {doc.templateId && doc.templateId !== ECOMMERCE_TEMPLATE_ID ? (
          <button type="button" className={styles.ghostBtn} onClick={() => void removeTemplate()}>
            {t('projects.delete_template')}
          </button>
        ) : null}
      </div>

      <label className={styles.field}>
        <span>{t('projects.brief')}</span>
        <textarea
          rows={4}
          value={doc.brief}
          onChange={(e) => patch({ brief: e.target.value })}
          placeholder={t('projects.brief_ph')}
        />
      </label>

      <div className={styles.sceneHead}>
          <h2 className={styles.h2}>
          {t('projects.shots')}
          <span className={styles.count}>{doc.scenes.length} · {formatClock(projectDuration(doc))}</span>
        </h2>
        {doc.scenes.length === 0 ? (
          <button
            type="button"
            className={styles.newButton}
            onClick={() => applyFilmTemplate(doc.templateId || ECOMMERCE_TEMPLATE_ID)}
          >
            {doc.templateId ? t('projects.seed_chapters') : t('projects.seed_ecommerce')}
          </button>
        ) : null}
        <button type="button" className={styles.ghostBtn} onClick={addScene}>
          {t('projects.add_shot')}
        </button>
      </div>
      {doc.scenes.length > 0 ? (
        <p className={styles.pasteHint}>{t('projects.scene_paste_hint')}</p>
      ) : null}

      {doc.scenes.length === 0 ? (
        <p className={styles.emptyHint}>{t('projects.scenes_empty')}</p>
      ) : (
        <ol className={styles.sceneList}>
          {doc.scenes.map((scene, index) => {
            const isDragOver = dragOverSceneId === scene.id;
            const isFocused = focusedSceneId === scene.id;
            return (
              <li
                key={scene.id}
                tabIndex={0}
                className={`${styles.sceneCard} ${isDragOver ? styles.dragOver : ''} ${isFocused ? styles.sceneCardFocused : ''}`}
                onFocus={() => setFocusedSceneId(scene.id)}
                onClick={(e) => {
                  if ((e.target as HTMLElement).closest('button, input, textarea, label, a')) return;
                  setFocusedSceneId(scene.id);
                }}
                onDragOver={(e) => {
                  e.preventDefault();
                  e.stopPropagation();
                  setDragOverSceneId(scene.id);
                }}
                onDragLeave={() => {
                  setDragOverSceneId((prev) => (prev === scene.id ? null : prev));
                }}
                onDrop={(e) => {
                  e.preventDefault();
                  e.stopPropagation();
                  setDragOverSceneId(null);
                  const file = e.dataTransfer.files?.[0];
                  const p = (file as unknown as { path?: string })?.path;
                  if (p) {
                    void importClip(scene, p);
                  }
                }}
              >
                <div className={styles.thumb}>
                  {scene.clipPath ? (
                    <PlayableVideo
                      className={styles.sceneVideo}
                      path={scene.clipPath}
                      poster={scene.stillPath ? toAssetUrl(scene.stillPath) : undefined}
                    />
                  ) : scene.stillPath ? (
                    <img src={toAssetUrl(scene.stillPath)} alt="" />
                  ) : (
                    <span>{index + 1}</span>
                  )}
                </div>
                <div className={styles.sceneBody}>
                  <div className={styles.sceneRow}>
                    <input
                      className={styles.inlineInput}
                      value={scene.title}
                      onChange={(e) => patchScene(scene.id, { title: e.target.value })}
                      placeholder={t('projects.scene_title_ph')}
                    />
                    <label className={styles.dur}>
                      {t('projects.seconds')}
                      <input
                        type="number"
                        min={0.5}
                        step={0.5}
                        value={scene.durationSec}
                        onChange={(e) => patchScene(scene.id, { durationSec: Number(e.target.value) || 5 })}
                      />
                    </label>
                    <button type="button" className={styles.textBtn} onClick={() => removeScene(scene.id)}>
                      {t('projects.remove')}
                    </button>
                  </div>
                  <label className={styles.sceneField}>
                    <span>{t('projects.shot_direction')}</span>
                    <textarea
                      rows={3}
                      value={scene.prompt}
                      onChange={(e) => patchScene(scene.id, { prompt: e.target.value })}
                      placeholder={t('projects.scene_prompt_ph')}
                    />
                  </label>
                  <label className={`${styles.sceneField} ${styles.recordSteps}`}>
                    <span>{t('projects.record_steps')}</span>
                    <textarea
                      rows={4}
                      value={scene.recordSteps}
                      onChange={(e) => patchScene(scene.id, { recordSteps: e.target.value })}
                      placeholder={t('projects.record_steps_ph')}
                    />
                  </label>
                  <div className={styles.sceneGrid}>
                    <label className={styles.sceneField}>
                      <span>{t('projects.text_label')}</span>
                      <input
                        className={styles.inlineInput}
                        value={scene.textOverlay}
                        onChange={(e) => patchScene(scene.id, { textOverlay: e.target.value })}
                        placeholder={t('projects.text_ph')}
                      />
                    </label>
                    <label className={styles.sceneField}>
                      <span>{t('projects.effect_label')}</span>
                      <input
                        className={styles.inlineInput}
                        value={scene.effectPrompt}
                        onChange={(e) => patchScene(scene.id, { effectPrompt: e.target.value })}
                        placeholder={t('projects.effect_ph')}
                      />
                    </label>
                  </div>
                  <div className={styles.sceneActions}>
                    <button
                      type="button"
                      className={styles.newButton}
                      disabled={busyScene === scene.id}
                      onClick={() => void importClip(scene)}
                    >
                      {scene.clipPath ? t('projects.replace_clip') : t('projects.import_clip')}
                    </button>
                    <button
                      type="button"
                      className={styles.ghostBtn}
                      disabled={busyScene === scene.id}
                      onClick={() => void importStill(scene)}
                    >
                      {t('projects.import_still')}
                    </button>
                    <button
                      type="button"
                      className={styles.ghostBtn}
                      disabled={busyScene === scene.id || !scene.prompt.trim()}
                      onClick={() => void generateScene(scene)}
                    >
                      {busyScene === scene.id && busyKind === 'still' ? t('projects.generating') : t('projects.generate_still')}
                    </button>
                    <button
                      type="button"
                      className={styles.textBtn}
                      disabled={busyScene === scene.id || !scene.stillPath}
                      onClick={() => void generateSceneVideo(scene)}
                    >
                      {busyScene === scene.id && busyKind === 'video' ? t('projects.generating') : t('projects.animate_optional')}
                    </button>
                    {scene.clipPath ? (
                      <span className={styles.clipAttachedBadge} title={scene.clipPath}>
                        ✓ {t('projects.clip_attached')} ({scene.durationSec}s)
                      </span>
                    ) : scene.stillPath ? (
                      <span className={styles.ok}>
                        ✓ {sceneWantsSlowZoom(scene.effectPrompt)
                          ? t('projects.motion_still_motion')
                          : t('projects.motion_still_static')}
                      </span>
                    ) : null}
                  </div>
                  {scene.stillPath ? (
                    <label className={styles.zoomToggle} title={t('projects.slow_zoom_hint')}>
                      <input
                        type="checkbox"
                        checked={sceneWantsSlowZoom(scene.effectPrompt)}
                        onChange={(e) => setSlowZoom(scene, e.target.checked)}
                      />
                      <span>
                        <strong>{t('projects.use_still_motion')}</strong>
                        <small>{t('projects.slow_zoom_hint')}</small>
                      </span>
                    </label>
                  ) : null}
                  {scene.stillPath ? (
                    <MotionPlanEditor
                      plan={scene.motionPlan}
                      chapterSec={scene.durationSec}
                      busy={busyScene !== null}
                      running={busyScene === scene.id && busyKind === 'video'}
                      onChange={(plan) => patchScene(scene.id, { motionPlan: plan })}
                      onRun={(plan) => void generateSceneChain(scene, plan)}
                    />
                  ) : null}
                </div>
              </li>
            );
          })}
        </ol>
      )}

      {(() => {
        const hasMedia = hasSceneMedia || hasShots;
        const step = !hasMedia ? 'scene' : 'voice';
        return (
          <aside className={styles.nextBox} data-step={step}>
            <strong>{t('projects.next_title')}</strong>
            <p data-on={step === 'scene'}>{t('projects.next_scene')}</p>
            <p data-on={step === 'voice'}>{t('projects.next_voice')}</p>
          </aside>
        );
      })()}

      <footer className={styles.composeBar}>
        {doc.assembledPath ? (
          <div className={styles.assembledWrap}>
            <PlayableVideo className={styles.assembled} path={doc.assembledPath} />
          </div>
        ) : null}
        <div className={styles.composeButtons}>
          <button
            type="button"
            className={styles.newButton}
            disabled={busyScene !== null}
            onClick={() => openDirector(false)}
          >
            {t('projects.open_editor')}
          </button>
          <button
            type="button"
            className={styles.ghostBtn}
            disabled={busyScene !== null || !canFinish}
            onClick={() => void finishInVideo()}
          >
            {t('projects.finish_voice')}
          </button>
        </div>
      </footer>
      {status ? <p className={styles.status}>{status}</p> : null}
      {error ? <p className={styles.error}>{error}</p> : null}

      {doc.templateId === ECOMMERCE_TEMPLATE_ID ? (
        <ProductBrollPanel
          doc={doc}
          shotBusy={shotBusy}
          busyScene={busyScene}
          shotLength={shotLength}
          setShotLength={setShotLength}
          assembleTarget={assembleTarget}
          setAssembleTarget={setAssembleTarget}
          pickProductStill={pickProductStill}
          generateProductShots={generateProductShots}
          openEditorFromShots={openEditorFromShots}
          openDirector={openDirector}
          showBroll={showBroll}
          setShowBroll={setShowBroll}
        />
      ) : null}
    </div>
  );
}
