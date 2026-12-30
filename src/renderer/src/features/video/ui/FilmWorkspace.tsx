import { assemblyDisplayText, projectDisplayName, tr } from '../../../../../shared/ui-language';
import type { ReactNode, PointerEvent as ReactPointerEvent } from 'react';
import { useCallback, useEffect, useRef, useState } from 'react';
import { Link } from 'react-router-dom';
import { useTranslation } from 'react-i18next';

import { formatClock } from '../model/directorTimeline';
import { toAssetUrl } from '../model/directorMedia';
import { useDirector } from './DirectorBoard';
import { DirectorGeneratePane, DirectorResultPane, DirectorSourcesPane } from './DirectorPanes';
import { FilmProcessMap } from './FilmProcessMap';
import { TrackMixer } from './TrackMixer';
import { ClipInspector } from './ClipInspector';
import { AudioWorkspace } from './AudioWorkspace';
import { FromIdeaPanel } from './FromIdeaPanel';
import { FromRecordingPanel } from './FromRecordingPanel';
import s from './FilmWorkspace.module.css';

/** Prefer room for process map + mixer chrome + V2/V1/A1/A2/C1. */
const TIMELINE_PREF = 420;
/** Never shrink timeline below process map + V2/V1/A1. */
const TIMELINE_MIN = 300;
const FRAME_MIN = 200;
/** Cap preview share so maximizing the window grows the timeline, not only the stage. */
const STAGE_SHARE_MAX = 0.52;
const SPLITTER = 8;
const COLUMN_KEY = 'acw-film-columns';
const MEDIA_MIN = 200;
const MEDIA_MAX = 420;
const INSPECTOR_MIN = 280;
const INSPECTOR_MAX = 560;
const NARRATION_WIDTH = 400;

function readColumns(): { media: number; inspector: number } {
  try {
    const raw = localStorage.getItem(COLUMN_KEY);
    const parsed = raw ? JSON.parse(raw) as { media?: number; inspector?: number } : null;
    return {
      media: clamp(parsed?.media ?? 248, MEDIA_MIN, MEDIA_MAX),
      inspector: clamp(parsed?.inspector ?? 300, INSPECTOR_MIN, INSPECTOR_MAX),
    };
  } catch {
    return { media: 248, inspector: NARRATION_WIDTH };
  }
}

function clamp(value: number, min: number, max: number): number {
  return Math.min(max, Math.max(min, value));
}

export function FilmWorkspace({
  openNarration = false,
}: {
  openNarration?: boolean;
}): ReactNode {
  const { t } = useTranslation();
  const d = useDirector();
  const filmName = projectDisplayName(d.projectScope?.name?.trim() || t('projects.untitled'));
  const productThumb = d.productStillPath ? toAssetUrl(d.productStillPath) : null;

  const [frameH, setFrameH] = useState(360);
  const [frameOverride, setFrameOverride] = useState<number | null>(null);
  const [splitting, setSplitting] = useState(false);
  const [columns, setColumns] = useState(readColumns);
  const [columnDrag, setColumnDrag] = useState<'media' | 'inspector' | null>(null);
  const [mediaTab, setMediaTab] = useState<'assets' | 'generate' | 'record'>('assets');
  const [generateTab, setGenerateTab] = useState<'storyboard' | 'ai'>('storyboard');
  const [inspectorTab, setInspectorTab] = useState<'edit' | 'audio'>(openNarration ? 'audio' : 'edit');
  const dragRef = useRef<{ startY: number; startH: number } | null>(null);
  const columnDragRef = useRef<{ edge: 'media' | 'inspector'; startX: number; startW: number } | null>(null);
  const rootRef = useRef<HTMLDivElement | null>(null);
  const openedNarrationRef = useRef(false);
  const lastAvailableRef = useRef(0);

  const openVoiceover = useCallback(() => {
    setInspectorTab('audio');
    void d.openVoiceover();
  }, [d]);

  useEffect(() => {
    if (inspectorTab !== 'audio') return;
    setColumns((prev) => (
      prev.inspector >= NARRATION_WIDTH ? prev : { ...prev, inspector: NARRATION_WIDTH }
    ));
  }, [inspectorTab]);

  useEffect(() => {
    if (!openNarration || openedNarrationRef.current) return;
    openedNarrationRef.current = true;
    setInspectorTab('audio');
    void d.openVoiceover();
  }, [openNarration, d]);

  useEffect(() => {
    const onShotReady = () => setMediaTab('assets');
    window.addEventListener('acw-ai-shot-ready', onShotReady);
    return () => window.removeEventListener('acw-ai-shot-ready', onShotReady);
  }, []);

  useEffect(() => {
    const root = rootRef.current;
    if (!root) return undefined;
    const measure = () => {
      const topChrome = root.querySelector('[data-film-top]') as HTMLElement | null;
      const topH = topChrome?.offsetHeight
        ?? root.querySelector('header')?.clientHeight
        ?? 40;
      const available = Math.max(0, root.clientHeight - topH - SPLITTER);
      // Maximize / large resize: drop a stale manual split so the timeline can grow.
      const grew = available - lastAvailableRef.current;
      lastAvailableRef.current = available;
      if (frameOverride != null && grew > 160) {
        setFrameOverride(null);
        return;
      }
      const maxStage = Math.max(0, available - TIMELINE_MIN);
      const preferred = available - TIMELINE_PREF;
      const capped = available * STAGE_SHARE_MAX;
      const autoStage = clamp(Math.min(preferred, capped), Math.min(FRAME_MIN, maxStage), maxStage);
      const nextH = frameOverride == null
        ? autoStage
        : clamp(frameOverride, Math.min(FRAME_MIN, maxStage), maxStage);
      setFrameH((prev) => (Math.abs(prev - nextH) < 0.5 ? prev : nextH));
      root.style.setProperty('--frame-h', `${Math.round(nextH)}px`);
    };
    measure();
    const observer = new ResizeObserver(measure);
    observer.observe(root);
    return () => observer.disconnect();
  }, [frameOverride]);

  useEffect(() => {
    if (!splitting) return undefined;
    const onMove = (e: PointerEvent) => {
      const drag = dragRef.current;
      if (!drag) return;
      setFrameOverride(drag.startH + (e.clientY - drag.startY));
    };
    const onUp = () => {
      dragRef.current = null;
      setSplitting(false);
    };
    window.addEventListener('pointermove', onMove);
    window.addEventListener('pointerup', onUp);
    return () => {
      window.removeEventListener('pointermove', onMove);
      window.removeEventListener('pointerup', onUp);
    };
  }, [splitting]);

  const onSplitPointerDown = (e: ReactPointerEvent<HTMLDivElement>) => {
    e.preventDefault();
    dragRef.current = { startY: e.clientY, startH: frameH };
    setSplitting(true);
  };

  useEffect(() => {
    if (!columnDrag) return undefined;
    const onMove = (e: PointerEvent) => {
      const drag = columnDragRef.current;
      if (!drag) return;
      const delta = e.clientX - drag.startX;
      setColumns((prev) => {
        const next = drag.edge === 'media'
          ? { ...prev, media: clamp(drag.startW + delta, MEDIA_MIN, MEDIA_MAX) }
          : { ...prev, inspector: clamp(drag.startW - delta, INSPECTOR_MIN, INSPECTOR_MAX) };
        return next.media === prev.media && next.inspector === prev.inspector ? prev : next;
      });
    };
    const onUp = () => {
      columnDragRef.current = null;
      setColumnDrag(null);
      setColumns((prev) => {
        localStorage.setItem(COLUMN_KEY, JSON.stringify(prev));
        return prev;
      });
    };
    window.addEventListener('pointermove', onMove);
    window.addEventListener('pointerup', onUp);
    return () => {
      window.removeEventListener('pointermove', onMove);
      window.removeEventListener('pointerup', onUp);
    };
  }, [columnDrag]);

  const onColumnPointerDown = (edge: 'media' | 'inspector') => (e: ReactPointerEvent<HTMLDivElement>) => {
    e.preventDefault();
    columnDragRef.current = {
      edge,
      startX: e.clientX,
      startW: edge === 'media' ? columns.media : columns.inspector,
    };
    setColumnDrag(edge);
  };

  return (
    <div
      ref={rootRef}
      className={s.root}
      style={{
        gridTemplateRows: 'auto var(--frame-h, 420px) 8px minmax(0, 1fr)',
      }}
    >
      <div className={s.topChrome} data-film-top>
      <header className={s.toolbar}>
        <div className={s.brand}>
          {productThumb ? <img className={s.productMark} src={productThumb} alt="" /> : null}
          <div className={s.brandText}>
            <span className={s.filmName}>{filmName}</span>
            <span className={s.sub}>
              {inspectorTab === 'audio'
                ? t('video.dub_toolbar_sub')
                : d.productStillPath
                  ? t('video.dub_product_sub')
                  : t('video.dub_edit_sub')}
              {d.assemblyRationale ? ` · ${assemblyDisplayText(d.assemblyRationale)}` : ''}
            </span>
          </div>
        </div>
        <div className={s.transport}>
          <button
            type="button"
            className={s.play}
            onClick={d.togglePlay}
            disabled={d.clips.length === 0 || d.bins.some((b) => b.proxying)}
          >
            {d.playing ? t('video.dir_pause') : t('video.dir_play')}
          </button>
          <span className={s.timecode}>
            {formatClock(d.playhead)} / {formatClock(d.total)}
          </span>
        </div>
        <div className={s.tools}>
          <button
            type="button"
            className={s.ghost}
            onClick={d.saveTimelineAsTemplate}
            disabled={!d.clips.some((clip) => clip.track === 'v1')}
            title={t('video.save_template_hint')}
          >
            {t('projects.save_template')}
          </button>
          <button
            type="button"
            className={s.export}
            onClick={d.exportVideo}
            disabled={d.clips.length === 0 || d.exportBusy || d.bins.some((b) => b.proxying)}
          >
            {d.exportBusy ? t('video.dir_exporting') : t('video.dir_export')}
          </button>
          {d.exportPath && !d.exportSavedTo ? (
            <button type="button" className={s.exportSave} onClick={d.saveExportAs}>
              {t('video.save_as')}
            </button>
          ) : null}
        </div>
      </header>
      {d.exportError || d.exportPath ? (
        <div className={s.exportBar} role="status">
          {d.exportError ? <p className={s.exportError}>{d.exportError}</p> : null}
          {d.exportSavedTo ? (
            <p className={s.exportOk}>
              {t('video.saved_to')} <code>{d.exportSavedTo}</code>
              {' '}
              <button
                type="button"
                className={s.exportLink}
                onClick={() => { void window.api?.openPath?.(d.exportSavedTo!); }}
              >
                {t('video.dir_open_folder')}
              </button>
            </p>
          ) : null}
          {d.exportPath && !d.exportSavedTo && !d.exportError ? (
            <p className={s.exportOk}>{t('video.dir_export_done')}</p>
          ) : null}
        </div>
      ) : null}
      {inspectorTab === 'audio' ? (
        <div className={s.jobBanner} role="status">
          <strong>{t('video.dub_banner_title')}</strong>
          <span>
            {d.voiceHasSample
              ? t('video.dub_banner_ready', { name: d.voiceSampleName || t('video.vo_dub_sample_fallback') })
              : t('video.dub_banner_need')}
          </span>
          {d.voiceHasSample ? null : (
            <Link to="/assets?tab=voice">{t('video.dub_need_sample_link')}</Link>
          )}
        </div>
      ) : null}
      </div>

      <div
        className={s.stage}
        data-stage
        style={{
          gridTemplateColumns: `${columns.media}px 6px minmax(0, 1fr) 6px ${columns.inspector}px`,
        }}
      >
        <aside className={s.media}>
          <div className={s.panelTabs} role="tablist" aria-label="Media tools">
            {(['assets', 'generate', 'record'] as const).map((tab) => (
              <button
                key={tab}
                type="button"
                role="tab"
                aria-selected={mediaTab === tab}
                data-on={mediaTab === tab || undefined}
                onClick={() => setMediaTab(tab)}
              >
                {tab === 'assets' ? t('video.media_tab_assets') : tab === 'generate' ? t('video.media_tab_generate') : t('video.media_tab_record')}
              </button>
            ))}
          </div>
          <div className={s.panelContent}>
            {mediaTab === 'assets' ? (
              <DirectorSourcesPane onOpenVoiceover={openVoiceover} compact />
            ) : null}
            {mediaTab === 'generate' ? (
              <div className={s.generateShell}>
                <div className={s.subTabs}>
                  <button type="button" data-on={generateTab === 'storyboard' || undefined} onClick={() => setGenerateTab('storyboard')}>{t('video.generate_tab_idea')}</button>
                  <button type="button" data-on={generateTab === 'ai' || undefined} onClick={() => setGenerateTab('ai')}>{t('video.generate_tab_clip')}</button>
                </div>
                <div className={s.generateBody}>
                  {generateTab === 'storyboard' ? (
                    <FromIdeaPanel
                      embedded
                      projectId={d.projectScope?.id ?? null}
                      onSendToTimeline={(items) => {
                        d.addSources(items.map((item) => ({
                          kind: 'image' as const,
                          path: item.path,
                          name: item.name,
                          durationSec: item.durationSec,
                        })), true);
                        setMediaTab('assets');
                      }}
                    />
                  ) : (
                    <DirectorGeneratePane />
                  )}
                </div>
              </div>
            ) : null}
            {mediaTab === 'record' ? (
              <FromRecordingPanel
                embedded
                trackSource={(() => {
                  const clip = d.clips.find((item) => (
                    item.track === 'v1'
                    && d.playhead >= item.startSec
                    && d.playhead < item.startSec + item.durationSec
                  )) ?? d.clips.find((item) => item.track === 'v1');
                  const bin = clip?.binId ? d.bins.find((item) => item.id === clip.binId) : null;
                  if (!bin || bin.kind !== 'video' || !bin.path) return null;
                  return { path: bin.path, name: clip?.label || bin.name || tr('Клип', 'Clip') };
                })()}
                onProduced={(path) => {
                  const clip = d.clips.find((item) => (
                    item.track === 'v1'
                    && d.playhead >= item.startSec
                    && d.playhead < item.startSec + item.durationSec
                  ));
                  if (clip?.binId) d.patchBin(clip.binId, { path });
                  else d.addSources([{ kind: 'video', path }], true);
                }}
              />
            ) : null}
          </div>
        </aside>
        <div
          className={s.colHandle}
          onPointerDown={onColumnPointerDown('media')}
          role="separator"
          aria-orientation="vertical"
          title={tr('Потяните, чтобы изменить ширину левой колонки', 'Drag to resize the left panel')}
        />
        <section className={s.preview} data-preview>
          <DirectorResultPane
            previewActive
            compact
          />
        </section>
        <div
          className={s.colHandle}
          onPointerDown={onColumnPointerDown('inspector')}
          role="separator"
          aria-orientation="vertical"
          title={tr('Потяните, чтобы изменить ширину правой колонки', 'Drag to resize the right panel')}
        />
        <aside className={s.inspector}>
          <div className={s.panelTabs} role="tablist" aria-label="Inspector">
            <button type="button" role="tab" data-on={inspectorTab === 'edit' || undefined} aria-selected={inspectorTab === 'edit'} onClick={() => setInspectorTab('edit')}>
              {d.selectedCallout ? t('video.inspector_hint') : d.selectedClip ? t('video.inspector_clip') : t('video.inspector_film')}
            </button>
            <button type="button" role="tab" data-on={inspectorTab === 'audio' || undefined} aria-selected={inspectorTab === 'audio'} onClick={openVoiceover}>
              {tr('Аудио', 'Audio')}
            </button>
          </div>
          <div className={s.panelContent}>
            {inspectorTab === 'edit' ? <ClipInspector onOpenVoiceover={openVoiceover} /> : <AudioWorkspace />}
          </div>
        </aside>
      </div>

      <div
        className={s.splitHandle}
        onPointerDown={onSplitPointerDown}
        title={tr('Потяните, чтобы изменить высоту превью и таймлайна. Двойной щелчок — подогнать автоматически.', 'Drag to resize the preview and timeline. Double-click to fit automatically.')}
        onDoubleClick={() => setFrameOverride(null)}
        role="separator"
        aria-orientation="horizontal"
        aria-valuenow={Math.round(frameH)}
      >
        <span className={s.splitGrip} />
      </div>

      <section className={s.timeline}>
        <FilmProcessMap onOpenVoiceover={openVoiceover} />
        <div className={s.editBar} role="toolbar" aria-label={t('video.dir_edit_bar')}>
          <button
            type="button"
            className={s.ghost}
            disabled={!d.canUndo}
            onClick={d.undo}
            title={t('video.dir_undo_hint')}
          >
            {t('video.dir_undo')}
          </button>
          <button
            type="button"
            className={s.ghost}
            disabled={!d.canRedo}
            onClick={d.redo}
            title={t('video.dir_redo_hint')}
          >
            {t('video.dir_redo')}
          </button>
          <span className={s.editSplit} aria-hidden />
          <button
            type="button"
            className={s.ghost}
            onClick={d.splitAtPlayhead}
            disabled={!d.selectedClip && !d.clips.length}
            title={t('video.dir_split_hint')}
          >
            {t('video.dir_split')}
          </button>
          <button
            type="button"
            className={s.ghost}
            data-on={d.cutInSec != null || undefined}
            onClick={d.markCutStart}
            title={t('video.dir_cut_in_hint')}
          >
            {t('video.dir_cut_in')}{d.cutInSec != null ? ` ${formatClock(d.cutInSec)}` : ''}
          </button>
          <button
            type="button"
            className={s.ghost}
            data-on={d.cutOutSec != null || undefined}
            onClick={d.markCutEnd}
            title={t('video.dir_cut_out_hint')}
          >
            {t('video.dir_cut_out')}{d.cutOutSec != null ? ` ${formatClock(d.cutOutSec)}` : ''}
          </button>
          <button
            type="button"
            className={s.ghost}
            onClick={d.exciseMarkedRange}
            disabled={d.cutInSec == null || d.cutOutSec == null}
            title={t('video.dir_excise_hint')}
          >
            {t('video.dir_excise')}
          </button>
          <button
            type="button"
            className={s.ghost}
            onClick={() => d.replaceChapterMedia()}
            disabled={!d.clips.some((clip) => clip.id === d.selectedClip && clip.track.startsWith('v')) && !d.bins.some((bin) => bin.id === d.selectedBin && bin.kind === 'video')}
            title={t('video.dir_replace_clip_hint')}
          >
            {t('video.dir_replace_clip')}
          </button>
        </div>
        <div className={s.timelineBody}>
          <TrackMixer embedded />
        </div>
      </section>
    </div>
  );
}
