import { tr } from '../../../../../shared/ui-language';
import { createContext, useContext, useEffect, useMemo, useRef, useState } from 'react';
import type { MouseEvent, PointerEvent, ReactNode } from 'react';
import { useTranslation } from 'react-i18next';

import { useFileBlobs } from '../model/directorMedia';
import {
  allowedTracksForClip,
  buildTrackList,
  canRemoveEmptyTrack,
  clipAtTime,
  clipSpan,
  contiguousNarrationStarts,
  defaultTrackForKind,
  effectiveTrackLayout,
  ensureTrackVisible,
  isAudioTrack,
  isVideoTrack,
  endOfTrack,
  flushNarrationTrack,
  fileName,
  formatClock,
  kindFromFileName,
  newId,
  placementStart,
  packAllGaps,
  packTrack,
  splitClipAt,
  splitVideoTrackAtScenes,
  detachAudioFromClip,
  insertClipOnTrack,
  trackHasGap,
  syncClipDuration,
  exciseTimelineRange,
  resizeClipAndRipple,
  filmTotalSec,
  trimRunawayAudioClips,
  trackIndex,
  unstackAllTracks,
  sanitizeClips,
  moveClipWithRipple,
  type BinItem,
  type BinKind,
  type OverlayPos,
  type TimelineClip,
  type TrackDef,
  type TrackId,
  type TrackLayout,
} from '../model/directorTimeline';
import { assembleShots, planToTimeline, promptForShot, purposeWord, type AssembleFootage } from '../model/autoAssemble';
import { createDirectorHistory, type DirectorHistorySnap } from '../model/directorHistory';
import { humanizeFileStem, isTechnicalMediaName } from '../model/clipDisplayName';
import {
  PROJECT_SCHEMA_VERSION,
  defaultExportSettings,
  sceneHasMedia,
  shotFromGeneration,
  timelineCutIsEdited,
  timelineFromScenes,
  timelineNeedsSceneRebuild,
  type FilmShot,
  type FilmTimeline,
  type ProjectDoc,
  type ProjectExportSettings,
  type ShotPurpose,
} from '../../projects/model/project';
import { mergeMediaFromBins } from '../../../../../shared/editorProject';
import { DEFAULT_TRACK_LAYOUT } from '../model/directorTimeline';
import { takeProjectHandoff } from '../../projects/model/handoff';
import { loadDirectorSession, saveDirectorSession, type DirectorSession } from '../model/directorSessionStore';
import {
  applyStillCompose,
  applyTemplateVoiceoverDefaults,
  isStockBrief,
  binMediaDuration,
  demoteShortClipsFromV1,
  emptyVoiceoverSession,
  inferStillCompose,
  pickLongestVideoBin,
  resolveVoiceoverSource,
  type StillCompose,
  type VoiceoverSession,
  type VoiceoverSource,
} from '../model/voiceoverSession';
import { hasScreencastBin, v1Clips, visualTimelineFingerprint } from '../model/filmVisual';
import type { VideoAnalysisContext } from '../model/videoAnalysis';
import { scriptFromTranscript, segmentSpoken, type NarrationLang, type VoiceoverScript } from '../model/voiceoverScript';
import { newCallout, normalizeCalloutList, type Callout } from '../model/callout';
import { marketplaceVoiceoverSession } from '../model/marketplaceVoiceoverPack';
import {
  buildChapterPlan,
  chaptersPayload,
  v1ChapterSpans,
  withTranscript,
  type ChapterWindow,
} from '../model/chapterNarration';
import { buildRenderPlan } from '../model/renderPlan';
import { captionClipsFromScript, scriptToSrt } from '../model/captions';
import { pushNotice } from '../../../shared/lib/notice';
import { countWords, spokenOverlap } from '../model/chapterSpeech';
import {
  abutSlots,
  coverPictureGaps,
  pictureSlots,
  speechLockPlan,
  tileScriptToPicture,
} from '../model/narrationAlign';
import { isNarrationRender, narrationClipTitle, preferSpokenLine, withoutSpokenStutter } from '../model/clipDisplayName';

const LABEL_W = 118;

interface DragState {
  id: string;
  mode: 'move' | 'in' | 'out';
  startX: number;
  origStart: number;
  origDur: number;
  origSourceIn: number;
  moved: boolean;
  /** Clip layout at pointer-down — keeps live ripple stable while dragging. */
  baselineClips: TimelineClip[];
}

interface DirectorProviderProps {
  children: ReactNode;
  projectId?: string | null;
}

const DirectorContext = createContext<DirectorSnap | null>(null);

export function useDirector(): DirectorSnap {
  const value = useContext(DirectorContext);
  if (!value) throw new Error('DirectorProvider required');
  return value;
}

type DirectorSnap = {
  t: (key: string, opts?: Record<string, string | number>) => string;
  bins: BinItem[];
  clips: TimelineClip[];
  selectedBin: string | null;
  selectedClip: string | null;
  playhead: number;
  /** Updated every paint tick while playing; use for A/V sync when React playhead is throttled. */
  playheadLiveRef: React.MutableRefObject<number>;
  playing: boolean;
  seekNonce: number;
  pxPerSec: number;
  minPxPerSec: number;
  maxPxPerSec: number;
  fitTimeline: () => void;
  setViewW: (n: number) => void;
  setPxPerSec: (n: number) => void;
  captionDraft: string;
  setCaptionDraft: (v: string) => void;
  proxyError: string | null;
  blobs: Record<string, string>;
  activeBin: BinItem | null;
  activeClip: TimelineClip | null;
  total: number;
  lanesPx: number;
  ticks: number[];
  tracks: TrackDef[];
  trackLayout: TrackLayout;
  visibleLayout: TrackLayout;
  addVideoOverlayTrack: () => void;
  removeEmptyTrack: (track: TrackId) => void;
  boardScrollRef: React.RefObject<HTMLDivElement | null>;
  playheadElRef: React.RefObject<HTMLDivElement | null>;
  clockElRef: React.RefObject<HTMLSpanElement | null>;
  live: Record<string, string | undefined>;
  seekTo: (sec: number) => void;
  togglePlay: () => void;
  seekFromEvent: (e: MouseEvent<HTMLElement>) => void;
  onRulerPointerDown: (e: PointerEvent<HTMLElement>) => void;
  onRulerPointerMove: (e: PointerEvent<HTMLElement>) => void;
  onRulerPointerUp: (e: PointerEvent<HTMLElement>) => void;
  pickVideo: () => void;
  pickImage: () => void;
  pickAudio: () => void;
  removeBin: (id: string) => void;
  setSelectedBin: (id: string | null) => void;
  setSelectedClip: (id: string | null) => void;
  patchBin: (id: string, patch: Partial<BinItem>) => void;
  placeOnTrack: (track: TrackId, binId?: string | null, startSec?: number) => void;
  ingestDropped: (files: FileList | File[], opts?: { track?: TrackId; startSec?: number; binOnly?: boolean }) => void;
  dropActive: boolean;
  setDropActive: (on: boolean) => void;
  addCaption: () => void;
  removeClip: (id: string) => void;
  patchClip: (id: string, patch: Partial<TimelineClip>) => void;
  moveClipWithRipple: (id: string, targetStartSec: number) => void;
  moveClipToTrack: (id: string, track: TrackId) => void;
  replaceClips: (next: TimelineClip[]) => void;
  splitAtPlayhead: () => void;
  cutInSec: number | null;
  cutOutSec: number | null;
  markCutStart: () => void;
  markCutEnd: () => void;
  exciseMarkedRange: () => void;
  replaceChapterMedia: (binId?: string | null) => void;
  canDetachAudio: boolean;
  isSelectedClipMuted: boolean;
  detachSelectedAudio: () => void;
  toggleSelectedMute: () => void;
  clearTrack: (track: TrackId) => void;
  onClipPointerDown: (e: PointerEvent<HTMLElement>, clip: TimelineClip, mode: DragState['mode']) => void;
  onClipPointerMove: (e: PointerEvent<HTMLElement>) => void;
  onClipPointerUp: (e: PointerEvent<HTMLElement>, clip: TimelineClip) => void;
  applyProxy: (binId: string, force: boolean) => void;
  addSources: (items: SourceInput[], autoPlace?: boolean) => void;
  hasTimelineGaps: boolean;
  packGaps: () => void;
  voiceRecording: boolean;
  voiceBusy: boolean;
  voiceError: string | null;
  voiceLine: string;
  setVoiceLine: (v: string) => void;
  voiceFixPrompt: string;
  setVoiceFixPrompt: (v: string) => void;
  applyVoiceFix: () => void;
  ttsReady: boolean;
  voiceEngineReady: boolean;
  voiceHasSample: boolean;
  voiceSampleSec: number | null;
  voiceSampleWarning: string | null;
  voiceSamplePeakDb: number | null;
  voiceSampleName: string | null;
  voiceSamplePath: string | null;
  voiceSampleSourcePath: string | null;
  libraryAudio: Array<{ path: string; name: string }>;
  toggleVoiceRecord: () => void;
  voiceSampleRecording: boolean;
  toggleVoiceSampleRecord: () => void;
  pickVoiceSample: () => void;
  setVoiceSampleFromLibrary: (path: string) => void;
  generateVoiceover: () => void;
  placeLibraryAudio: (path: string) => void;
  overlayPos: Record<string, OverlayPos>;
  setOverlayPos: (track: string, pos: OverlayPos) => void;
  stillCompose: StillCompose;
  setStillCompose: (mode: StillCompose) => void;
  exportBusy: boolean;
  exportPath: string | null;
  exportError: string | null;
  exportSavedTo: string | null;
  exportVideo: () => void;
  saveExportAs: () => void;
  discardExport: () => void;
  exportSettings: ProjectExportSettings;
  setAudioPolicy: (policy: ProjectExportSettings['audioPolicy']) => void;
  enhanceSelectedAudio: () => void;
  voiceover: VoiceoverSession;
  voiceoverSource: VoiceoverSource | null;
  voiceoverBusy: boolean;
  voiceoverError: string | null;
  voiceoverProgress: { stage: string; percent: number; detail: string };
  setVoiceoverExpanded: (expanded: boolean) => void;
  openVoiceover: () => void;
  videoAnalysisProfile: 'narration' | 'deep';
  setVideoAnalysisProfile: (profile: 'narration' | 'deep') => void;
  videoLlmProvider: 'ollama' | 'lm_studio';
  setVideoLlmProvider: (provider: 'ollama' | 'lm_studio') => void;
  analyzeVoiceover: () => void;
  reanalyzeVoiceover: () => void;
  splitByAnalysis: () => void;
  saveTimelineAsTemplate: () => void;
  templateNotice: string | null;
  replaceOwnNarration: () => void;
  /** Slow/speed the picture to targetSec, then speak the same lines into that length. */
  stretchAndRespeak: (targetSec: number) => void;
  pictureMasterSec: number;
  chapterCount: number;
  replaceVoiceoverVideo: (specificPath?: string) => Promise<void>;
  scriptBusy: boolean;
  scriptError: string | null;
  scriptModel: string;
  setScriptModel: (model: string) => void;
  loadMarketplacePack: () => void;
  setScriptPrompt: (prompt: string) => void;
  setNarrationLang: (lang: NarrationLang) => void;
  setProjectContext: (value: string) => void;
  generateScript: () => void;
  updateScriptSegment: (index: number, patch: Partial<{
    text: string;
    text_en: string;
    start_sec: number;
    end_sec: number;
    role: string;
    speech_sec: number;
    speech_tempo: number;
    review_issues: string[] | undefined;
  }>) => void;
  voiceoverApplyBusy: boolean;
  voiceoverApplyError: string | null;
  voiceoverApplyProgress: { current: number; total: number; detail: string };
  narrationAlignNote: string | null;
  alignNarrationToPicture: () => void;
  applyScriptVoiceover: () => void;
  regenerateVoiceSegment: (index: number) => void;
  createCaptionsFromScript: () => void;
  exportSubtitles: () => void;
  callouts: Callout[];
  addCallout: (params: Partial<Callout> & { targetX: number; targetY: number }) => Callout;
  updateCallout: (id: string, patch: Partial<Callout>, history?: boolean) => void;
  removeCallout: (id: string) => void;
  selectedCallout: string | null;
  setSelectedCallout: (id: string | null) => void;
  showHints: boolean;
  setShowHints: (on: boolean) => void;
  canUndo: boolean;
  canRedo: boolean;
  undo: () => void;
  pushHistory: () => void;
  redo: () => void;
  pickProductStill: () => void;
  setProductStillFromBin: (binId: string) => void;
  extractAudioTrack: (mode: 'both' | 'audio_only' | 'mute_video') => Promise<void>;
  extractAudioBusy: boolean;
  extractAudioError: string | null;
  projectScope: { id: string; name: string } | null;
  filmFormat: 'landscape' | 'shorts';
  shots: FilmShot[];
  assemblyRationale: string | null;
  applyAutoAssemble: (targetSec: number) => Promise<void>;
  addShotToTimeline: (shotId: string) => void;
  removeShot: (shotId: string) => void;
  filmLoadError: string | null;
  projectHydrated: boolean;
  productStillPath: string | null;
  filmBrief: string;
  aiBusy: boolean;
  aiError: string | null;
  aiStatus: string | null;
  generateAiClip: (args: {
    mode: 'shot' | 'insert' | 'replace';
    purpose: ShotPurpose;
    prompt: string;
    durationSec: number;
  }) => void | Promise<void>;
  generateProductShotSet: () => void | Promise<void>;
  restoreClip: (clipId: string) => void;
};

export interface SourceInput {
  kind: BinKind;
  path: string;
  name?: string;
  durationSec?: number;
  track?: TrackId;
  shotId?: string;
}

function resolveBoot(projectId?: string | null): {
  session: DirectorSession | null;
  scopeId: string | null;
  scopeName: string;
} {
  takeProjectHandoff();
  const scopeId = (projectId || '').trim() || null;
  if (scopeId) {
    return { session: null, scopeId, scopeName: '' };
  }
  const existing = loadDirectorSession(null);
  return { session: existing, scopeId: null, scopeName: existing?.projectName || '' };
}

function ipcMessage(err: unknown, fallback: string): string {
  const raw = err instanceof Error ? err.message : String(err);
  const cleaned = raw.replace(/^Error invoking remote method '[^']+':\s*(?:Error:\s*)?/i, '').trim();
  return cleaned || fallback;
}

function mergeShotBins(bins: BinItem[], shots: FilmShot[]): BinItem[] {
  const paths = new Set(bins.map((bin) => bin.path));
  const extra: BinItem[] = [];
  for (const shot of shots) {
    if (!shot.artifactPath || paths.has(shot.artifactPath)) continue;
    extra.push({
      id: newId('bin'),
      kind: 'video',
      path: shot.artifactPath,
      name: shot.shotPurpose.replaceAll('_', ' ').toLowerCase(),
      durationSec: Math.max(0.4, shot.duration || 1.7),
      inSec: 0,
      outSec: Math.max(0.4, shot.duration || 1.7),
      durationKnown: true,
      shotId: shot.id,
    });
    paths.add(shot.artifactPath);
  }
  return extra.length ? [...bins, ...extra] : bins;
}

export function DirectorProvider({ children, projectId = null }: DirectorProviderProps): ReactNode {
  const { t, i18n } = useTranslation();
  const bootPack = useRef(resolveBoot(projectId)).current;
  const boot = bootPack.session;
  const scopeIdRef = useRef(bootPack.scopeId);
  const [scopeName, setScopeName] = useState(bootPack.scopeName);
  const [filmLoadError, setFilmLoadError] = useState<string | null>(null);
  const [projectHydratedState, setProjectHydratedState] = useState(!bootPack.scopeId);
  const [assembledPreview, setAssembledPreview] = useState<{
    path: string;
    durationSec: number;
    fingerprint: string;
  } | null>(null);
  const [bins, setBins] = useState<BinItem[]>(() => boot?.bins ?? []);
  const [clips, setClipsState] = useState<TimelineClip[]>(() => sanitizeClips(boot?.clips ?? []));
  /** Every write goes through sanitize so lanes never keep stacked clips. */
  const setClips = (
    update: TimelineClip[] | ((prev: TimelineClip[]) => TimelineClip[]),
  ) => {
    setClipsState((prev) => {
      const next = typeof update === 'function' ? update(prev) : update;
      return sanitizeClips(next);
    });
  };
  const [selectedBin, setSelectedBin] = useState<string | null>(() => boot?.selectedBin ?? null);
  const [selectedClip, setSelectedClip] = useState<string | null>(() => boot?.selectedClip ?? null);
  const [cutInSec, setCutInSec] = useState<number | null>(null);
  const [cutOutSec, setCutOutSec] = useState<number | null>(null);
  const scenePathRemapRef = useRef<Array<{ from: string; to: string; durationSec: number }>>([]);
  const [playhead, setPlayhead] = useState(() => boot?.playhead ?? 0);
  const [playing, setPlaying] = useState(false);
  const [seekNonce, setSeekNonce] = useState(0);
  const [pxPerSec, setPxPerSec] = useState(() => boot?.pxPerSec ?? 16);
  const [trackLayout, setTrackLayout] = useState<TrackLayout>(
    () => boot?.trackLayout ?? DEFAULT_TRACK_LAYOUT,
  );
  const [captionDraft, setCaptionDraft] = useState(() => boot?.captionDraft ?? '');
  const [overlayPos, setOverlayPosState] = useState<Record<string, OverlayPos>>(
    () => boot?.overlayPos ?? {},
  );
  const [stillCompose, setStillComposeState] = useState<StillCompose>(
    () => boot?.stillCompose ?? inferStillCompose(boot?.bins ?? [], boot?.clips ?? []),
  );
  const [shots, setShots] = useState<FilmShot[]>([]);
  const [assemblyRationale, setAssemblyRationale] = useState<string | null>(null);
  const [productStillPath, setProductStillPath] = useState<string | null>(null);
  const [selectedCallout, setSelectedCallout] = useState<string | null>(null);
  const [showHints, setShowHints] = useState(true);
  const [historyTick, setHistoryTick] = useState(0);
  const historyRef = useRef(createDirectorHistory(40));
  const applyingHistoryRef = useRef(false);
  const [filmBrief, setFilmBrief] = useState('');
  const [filmFormat, setFilmFormat] = useState<'landscape' | 'shorts'>('landscape');
  const [exportSettings, setExportSettings] = useState<ProjectExportSettings>(
    () => defaultExportSettings('landscape'),
  );
  const [aiBusy, setAiBusy] = useState(false);
  const [aiError, setAiError] = useState<string | null>(null);
  const [aiStatus, setAiStatus] = useState<string | null>(null);
  const [viewW, setViewW] = useState(640);
  const fittedOnce = useRef(false);
  const lastFitRef = useRef(16);
  const originRef = useRef({ wall: 0, head: 0 });
  const playheadRef = useRef(0);
  const playingRef = useRef(false);
  const totalRef = useRef(8);
  const boardScrollRef = useRef<HTMLDivElement>(null);
  const playheadElRef = useRef<HTMLDivElement>(null);
  const clockElRef = useRef<HTMLSpanElement>(null);
  const dragRef = useRef<DragState | null>(null);
  const scrubbingRef = useRef(false);
  const liveKeyRef = useRef('');
  const lastReactRef = useRef(0);
  const clipsRef = useRef(clips);
  clipsRef.current = clips;
  const binsRef = useRef(bins);
  binsRef.current = bins;
  const pxRef = useRef(pxPerSec);
  pxRef.current = pxPerSec;
  const trackLayoutRef = useRef(trackLayout);
  trackLayoutRef.current = trackLayout;
  const proxyBusy = useRef(new Set<string>());
  const proxyChecked = useRef(new Set<string>());
  const durationProbed = useRef(new Set<string>());
  const [proxyError, setProxyError] = useState<string | null>(null);
  const [exportBusy, setExportBusy] = useState(false);
  const [exportPath, setExportPath] = useState<string | null>(null);
  const [exportError, setExportError] = useState<string | null>(null);
  const [exportSavedTo, setExportSavedTo] = useState<string | null>(null);
  const [dropActive, setDropActive] = useState(false);
  const [voiceRecording, setVoiceRecording] = useState(false);
  const [voiceSampleRecording, setVoiceSampleRecording] = useState(false);
  const [voiceBusy, setVoiceBusy] = useState(false);
  const [voiceError, setVoiceError] = useState<string | null>(null);
  const [voiceLine, setVoiceLine] = useState('');
  const [voiceFixPrompt, setVoiceFixPrompt] = useState('');
  const [voiceover, setVoiceover] = useState<VoiceoverSession>(
    () => ({
      ...emptyVoiceoverSession(),
      ...(boot?.voiceover ?? {}),
      callouts: normalizeCalloutList(boot?.voiceover?.callouts ?? []),
    }),
  );

  useEffect(() => {
    setVoiceover((prev) => applyTemplateVoiceoverDefaults(prev, {
      scriptPrompt: t('video.vo_script_prompt_placeholder'),
      projectContext: t('video.pipe_context_placeholder'),
    }));
    setVoiceLine((prev) => (prev.trim() ? prev : t('video.dir_voice_ph')));
    setVoiceFixPrompt((prev) => (prev.trim() ? prev : t('video.dir_voice_fix_ph')));
  }, [t]);
  const sessionSnapRef = useRef({
    bins,
    clips,
    playhead,
    selectedBin,
    selectedClip,
    captionDraft,
    pxPerSec,
    trackLayout,
    overlayPos,
    voiceover,
    stillCompose,
  });
  sessionSnapRef.current = {
    bins,
    clips,
    playhead,
    selectedBin,
    selectedClip,
    captionDraft,
    pxPerSec,
    trackLayout,
    overlayPos,
    voiceover,
    stillCompose,
  };
  const stillComposeRef = useRef(stillCompose);
  stillComposeRef.current = stillCompose;
  const shotsRef = useRef(shots);
  shotsRef.current = shots;
  const assemblyRef = useRef(assemblyRationale);
  assemblyRef.current = assemblyRationale;
  const productStillPathRef = useRef(productStillPath);
  productStillPathRef.current = productStillPath;
  const voiceoverRef = useRef(voiceover);
  voiceoverRef.current = voiceover;
  const selectedCalloutRef = useRef(selectedCallout);
  selectedCalloutRef.current = selectedCallout;
  const selectedClipRef = useRef(selectedClip);
  selectedClipRef.current = selectedClip;
  const selectedBinRef = useRef(selectedBin);
  selectedBinRef.current = selectedBin;

  const takeHistorySnap = (): DirectorHistorySnap => ({
    clips: clipsRef.current,
    bins: binsRef.current,
    callouts: voiceoverRef.current.callouts ?? [],
    productStillPath: productStillPathRef.current,
    assemblyRationale: assemblyRef.current,
    trackLayout: trackLayoutRef.current,
    selectedClip: selectedClipRef.current,
    selectedBin: selectedBinRef.current,
    selectedCallout: selectedCalloutRef.current,
  });

  const pushHistory = () => {
    if (applyingHistoryRef.current) return;
    historyRef.current.push(takeHistorySnap());
    setHistoryTick((n) => n + 1);
  };

  const restoreHistorySnap = (snap: DirectorHistorySnap) => {
    applyingHistoryRef.current = true;
    setClipsState(sanitizeClips(snap.clips));
    setBins(snap.bins);
    setVoiceover((prev) => ({ ...prev, callouts: normalizeCalloutList(snap.callouts) }));
    setProductStillPath(snap.productStillPath);
    setAssemblyRationale(snap.assemblyRationale);
    setTrackLayout(snap.trackLayout);
    setSelectedClip(snap.selectedClip);
    setSelectedBin(snap.selectedBin);
    setSelectedCallout(snap.selectedCallout);
    applyingHistoryRef.current = false;
    setHistoryTick((n) => n + 1);
  };

  const undo = () => {
    const prev = historyRef.current.undo(takeHistorySnap());
    if (!prev) return;
    restoreHistorySnap(prev);
  };

  const redo = () => {
    const next = historyRef.current.redo(takeHistorySnap());
    if (!next) return;
    restoreHistorySnap(next);
  };
  const projectHydrated = useRef(!scopeIdRef.current);
  const assembledPreviewRef = useRef(assembledPreview);
  assembledPreviewRef.current = assembledPreview;
  const [voiceoverBusy, setVoiceoverBusy] = useState(false);
  const [videoAnalysisProfile, setVideoAnalysisProfile] = useState<'narration' | 'deep'>('narration');
  const [videoLlmProvider, setVideoLlmProvider] = useState<'ollama' | 'lm_studio'>('lm_studio');
  const [voiceoverError, setVoiceoverError] = useState<string | null>(null);
  const [voiceoverProgress, setVoiceoverProgress] = useState({ stage: 'idle', percent: 0, detail: '' });
  const [templateNotice, setTemplateNotice] = useState<string | null>(null);
  const [scriptBusy, setScriptBusy] = useState(false);
  const [scriptError, setScriptError] = useState<string | null>(null);
  const [scriptModel, setScriptModel] = useState('auto');
  useEffect(() => {
    void window.api?.getOllamaEngineStatus?.().then((status) => {
      const model = (status?.model || '').trim();
      if (/^qwen2\.5:(7b|14b|32b)$/i.test(model)) {
        setScriptModel((current) => (current === 'auto' ? current : model));
      }
    }).catch(() => undefined);
  }, []);
  const [voiceoverApplyBusy, setVoiceoverApplyBusy] = useState(false);
  const [voiceoverApplyError, setVoiceoverApplyError] = useState<string | null>(null);
  const [narrationAlignNote, setNarrationAlignNote] = useState<string | null>(null);
  const [pictureMaster, setPictureMaster] = useState<{ path: string; durationSec: number } | null>(null);
  const reviewNoteRef = useRef('');
  const [voiceoverApplyProgress, setVoiceoverApplyProgress] = useState({ current: 0, total: 0, detail: '' });
  const voiceoverApplyPollRef = useRef<ReturnType<typeof setInterval> | null>(null);
  const voiceoverPollRef = useRef<ReturnType<typeof setInterval> | null>(null);
  const [ttsReady, setTtsReady] = useState(false);
  const [voiceEngineReady, setVoiceEngineReady] = useState(false);
  const [voiceHasSample, setVoiceHasSample] = useState(false);
  const [voiceSampleSec, setVoiceSampleSec] = useState<number | null>(null);
  const [voiceSampleWarning, setVoiceSampleWarning] = useState<string | null>(null);
  const [voiceSamplePeakDb, setVoiceSamplePeakDb] = useState<number | null>(null);
  const [voiceSampleName, setVoiceSampleName] = useState<string | null>(null);
  const [voiceSamplePath, setVoiceSamplePath] = useState<string | null>(null);
  const [voiceSampleSourcePath, setVoiceSampleSourcePath] = useState<string | null>(null);
  const [libraryAudio, setLibraryAudio] = useState<Array<{ path: string; name: string }>>([]);
  const blobPaths = useMemo(() => {
    const binById = new Map(bins.map((b) => [b.id, b]));
    const priority: string[] = [];
    const seen = new Set<string>();
    for (const clip of clips) {
      if (!clip.binId) continue;
      const path = binById.get(clip.binId)?.path;
      if (path && !seen.has(path)) {
        seen.add(path);
        priority.push(path);
      }
    }
    for (const bin of bins) {
      if (bin.kind === 'image' || bin.proxying || seen.has(bin.path)) continue;
      seen.add(bin.path);
      priority.push(bin.path);
    }
    return priority;
  }, [bins, clips]);
  const blobs = useFileBlobs(blobPaths);

  useEffect(() => {
    if (!playing) playheadRef.current = playhead;
  }, [playhead, playing]);

  useEffect(() => {
    playingRef.current = playing;
  }, [playing]);

  useEffect(() => {
    paintPlayhead(playheadRef.current);
  }, []);

  const paintPlayhead = (sec: number) => {
    const next = Math.max(0, Math.min(totalRef.current, sec));
    playheadRef.current = next;
    const el = playheadElRef.current;
    if (el) el.style.transform = `translate3d(${LABEL_W + next * pxRef.current}px,0,0)`;
    if (clockElRef.current) {
      clockElRef.current.textContent = `${formatClock(next)} / ${formatClock(totalRef.current)}`;
    }
    return next;
  };

  const pushPlayheadReact = (sec: number, force: boolean) => {
    const list = clipsRef.current;
    const layout = effectiveTrackLayout(list, trackLayoutRef.current);
    const key = buildTrackList(layout).map(({ id }) => clipAtTime(list, id, sec)?.id).join('|');
    const now = performance.now();
    if (!force && !playingRef.current && key === liveKeyRef.current && now - lastReactRef.current < 120) return;
    liveKeyRef.current = key;
    lastReactRef.current = now;
    setPlayhead(sec);
  };

  const activeBin = bins.find((b) => b.id === selectedBin) ?? null;
  const activeClip = clips.find((c) => c.id === selectedClip) ?? null;

  const voiceoverSource = useMemo(
    () => resolveVoiceoverSource(bins, clips, selectedBin, selectedClip, assembledPreview),
    [bins, clips, selectedBin, selectedClip, assembledPreview],
  );
  const chapterCount = useMemo(() => v1ChapterSpans(clips, bins).length, [clips, bins]);

  useEffect(() => {
    const path = voiceoverSource?.path;
    if (!path) return;
    setVoiceover((prev) => {
      // If path is identical, keep everything and at most sync binId
      if (prev.sourcePath === path) {
        if (prev.sourceBinId === voiceoverSource.binId) return prev;
        return { ...prev, sourceBinId: voiceoverSource.binId };
      }
      // If initial sourcePath was not set yet, set it
      if (!prev.sourcePath) {
        return {
          ...prev,
          sourcePath: path,
          sourceBinId: voiceoverSource.binId,
        };
      }
      // If analysis was done for an existing source, keep it if paths match
      const analysisPath = prev.analysis?.source_path;
      const keep = Boolean(analysisPath && analysisPath === path);
      if ((prev.analysis || prev.script) && !keep) {
        return {
          ...prev,
          sourcePath: path,
          sourceBinId: voiceoverSource.binId,
          analysis: null,
          script: null,
          status: 'idle',
        };
      }
      return {
        ...prev,
        sourcePath: path,
        sourceBinId: voiceoverSource.binId,
        analysis: keep ? prev.analysis : null,
        script: keep ? prev.script : null,
        status: keep ? prev.status : 'idle',
      };
    });
  }, [voiceoverSource?.path]);

  useEffect(() => {
    const fp = visualTimelineFingerprint(clips, bins);
    setAssembledPreview((prev) => (prev && prev.fingerprint !== fp ? null : prev));
  }, [clips, bins]);

  useEffect(() => {
    if (!voiceoverSource?.path || productStillPathRef.current) return;
    const path = voiceoverSource.path;
    const dur = Math.max(0.5, voiceoverSource.durationSec || 10);
    setClips((prev) => {
      const hasV1Video = prev.some((c) => {
        if (c.track !== 'v1') return false;
        const b = binsRef.current.find((item) => item.id === c.binId);
        return b?.kind === 'video';
      });
      if (hasV1Video) return prev;
      let bin = binsRef.current.find((b) => b.path === path);
      let binId = bin?.id;
      if (!bin) {
        binId = newId('bin');
        const newBin: BinItem = {
          id: binId,
          kind: 'video',
          path,
          name: voiceoverSource.name || fileName(path),
          durationSec: dur,
          inSec: 0,
          outSec: dur,
          durationKnown: true,
        };
        setBins((bPrev) => (bPrev.some((x) => x.id === binId) ? bPrev : [...bPrev, newBin]));
      }
      const clip: TimelineClip = {
        id: newId('clip'),
        binId: binId!,
        track: 'v1',
        startSec: 0,
        durationSec: dur,
        sourceInSec: 0,
        label: voiceoverSource.name || fileName(path),
        autoLength: true,
      };
      return [clip, ...prev.filter((c) => c.track !== 'v1')];
    });
  }, [voiceoverSource?.path, voiceoverSource?.durationSec]);

  useEffect(() => {
    const path = voiceoverSource?.path;
    if (!path) return;
    // Stretch drafts keep the original master so 8→10s does not compound soft frames.
    if (/stretch-\d+/i.test(path) || /\/stretch-/i.test(path)) return;
    const dur = Math.max(0.5, voiceoverSource.durationSec || 0);
    setPictureMaster((prev) => (
      prev && prev.path === path && Math.abs(prev.durationSec - dur) < 0.05
        ? prev
        : { path, durationSec: dur }
    ));
  }, [voiceoverSource?.path, voiceoverSource?.durationSec]);

  useEffect(() => {
    if (productStillPathRef.current) return;
    const longest = pickLongestVideoBin(bins);
    if (!longest || binMediaDuration(longest) < 8) return;
    setClips((prev) => {
      const next = applyStillCompose(
        bins,
        demoteShortClipsFromV1(bins, prev),
        stillComposeRef.current,
      );
      const same = prev.length === next.length && prev.every((clip, i) => (
        clip.id === next[i].id
        && clip.track === next[i].track
        && Math.abs(clip.startSec - next[i].startSec) < 0.02
      ));
      return same ? prev : next;
    });
  }, [bins, productStillPath]);

  useEffect(() => {
    const path = voiceoverSource?.path ?? voiceover.sourcePath;
    if (!path || voiceover.analysis || productStillPath || !window.api?.getVideoAnalyzeCache) return;
    void window.api.getVideoAnalyzeCache(path, videoAnalysisProfile, videoLlmProvider).then((cached) => {
      if (cached.status !== 'hit' || !cached.context) return;
      const cachedDur = Number(cached.context.duration_sec) || 0;
      const fileDur = voiceoverSource?.durationSec ?? 0;
      if (fileDur >= 20 && cachedDur > 0 && cachedDur < fileDur * 0.4) return;
      const ctx = cached.context as unknown as VideoAnalysisContext;
      if (ctx.analysis_profile) {
        setVideoAnalysisProfile(ctx.analysis_profile);
      }
      if (ctx.llm_provider) {
        setVideoLlmProvider(ctx.llm_provider);
      }
      setVoiceover((prev) => ({
        ...prev,
        sourcePath: path,
        sourceBinId: voiceoverSource?.binId ?? prev.sourceBinId,
        analysis: ctx,
        status: prev.script ? prev.status : 'analyzed',
      }));
    }).catch(() => {
      /* ignore */
    });
  }, [voiceoverSource?.path, voiceoverSource?.binId, voiceover.sourcePath, voiceover.analysis, voiceover.script, voiceover.status, videoAnalysisProfile, videoLlmProvider]);

  useEffect(() => () => {
    if (voiceoverPollRef.current) clearInterval(voiceoverPollRef.current);
    if (voiceoverApplyPollRef.current) clearInterval(voiceoverApplyPollRef.current);
  }, []);

  const effectiveLayout = useMemo(
    () => effectiveTrackLayout(clips, trackLayout),
    [clips, trackLayout],
  );
  const tracks = useMemo(() => buildTrackList(effectiveLayout), [effectiveLayout]);
  const total = filmTotalSec(clips, voiceover.callouts ?? [], voiceoverSource?.durationSec ?? 0);
  totalRef.current = total;

  // Keep narration from stretching a short product cut into empty minutes.
  useEffect(() => {
    if (applyingHistoryRef.current) return;
    const trimmed = trimRunawayAudioClips(clipsRef.current);
    if (trimmed === clipsRef.current) return;
    setClipsState(sanitizeClips(trimmed));
  }, [clips]);

  // Product films need a still — bind the only image bin, or the first on-timeline still.
  useEffect(() => {
    if (productStillPathRef.current || applyingHistoryRef.current) return;
    const images = binsRef.current.filter((b) => b.kind === 'image');
    if (images.length !== 1) return;
    const pick = images[0];
    if (/title/i.test(pick.name)) return;
    setProductStillPath(pick.path);
    const id = scopeIdRef.current;
    if (id && window.api?.loadProject && window.api.saveProject) {
      void window.api.loadProject(id).then((doc) => {
        if (!doc || (doc as ProjectDoc).productStillPath) return;
        return window.api.saveProject({ ...doc, productStillPath: pick!.path });
      }).catch(() => { /* keep local */ });
    }
  }, [bins, clips, productStillPath]);

  const fitPxPerSec = Math.max(1.2, (Math.max(viewW, 240) - LABEL_W - 20) / Math.max(total, 1));
  const minPxPerSec = fitPxPerSec;
  const maxPxPerSec = Math.max(48, fitPxPerSec * 12);
  const lanesPx = Math.max(viewW - LABEL_W, total * pxPerSec);
  const ticks = useMemo(() => {
    const step = total > 180 ? 30 : total > 90 ? 10 : 5;
    const out: number[] = [];
    for (let s = 0; s <= total + 0.01; s += step) out.push(s);
    return out;
  }, [total]);

  const fitTimeline = () => {
    const next = Math.min(maxPxPerSec, Math.max(minPxPerSec, fitPxPerSec));
    lastFitRef.current = next;
    setPxPerSec(next);
  };

  useEffect(() => {
    if (viewW < 200) return;
    const fit = Math.max(1.2, (viewW - LABEL_W - 20) / Math.max(total, 1));
    const wasFit = !fittedOnce.current || Math.abs(pxRef.current - lastFitRef.current) < 0.6;
    lastFitRef.current = fit;
    const cap = Math.max(48, fit * 12);
    if (wasFit) {
      fittedOnce.current = true;
      setPxPerSec(fit);
      return;
    }
    setPxPerSec((prev) => Math.min(Math.max(prev, fit), cap));
  }, [viewW, total]);

  useEffect(() => {
    paintPlayhead(playheadRef.current);
  }, [pxPerSec, total]);

  const writeProjectRef = useRef<() => void>(() => {});

  useEffect(() => {
    const persist = () => {
      saveDirectorSession({
        savedAt: Date.now(),
        projectName: scopeName,
        ...sessionSnapRef.current,
      }, scopeIdRef.current);
    };
    const writeProject = () => {
      persist();
      const id = scopeIdRef.current;
      if (!id || !projectHydrated.current || filmLoadError || !window.api?.loadProject || !window.api.saveProject) return;
      void window.api.loadProject(id).then((doc) => {
        if (!doc) return;
        const timeline: FilmTimeline = {
          bins: sessionSnapRef.current.bins,
          clips: sessionSnapRef.current.clips,
          trackLayout: sessionSnapRef.current.trackLayout,
          overlayPos: sessionSnapRef.current.overlayPos,
          playhead: sessionSnapRef.current.playhead,
          pxPerSec: sessionSnapRef.current.pxPerSec,
          stillCompose: sessionSnapRef.current.stillCompose,
          edited: timelineCutIsEdited({
            scenes: (doc as ProjectDoc).scenes,
            timeline: {
              bins: sessionSnapRef.current.bins,
              clips: sessionSnapRef.current.clips,
              trackLayout: sessionSnapRef.current.trackLayout,
              edited: (doc as ProjectDoc).timeline?.edited,
            },
          }),
          assembly: assemblyRef.current
            ? {
                targetSec: sessionSnapRef.current.clips.reduce(
                  (max, clip) => Math.max(max, clip.startSec + clip.durationSec),
                  0,
                ),
                style: 'premium_ecommerce',
                rationale: assemblyRef.current,
                createdAt: Date.now(),
              }
            : (doc as ProjectDoc).timeline?.assembly,
        };
        const remaps = scenePathRemapRef.current.splice(0);
        const scenes = remaps.length
          ? (doc as ProjectDoc).scenes.map((scene) => {
              const remap = remaps.find((row) => scene.clipPath === row.from);
              return remap
                ? { ...scene, clipPath: remap.to, durationSec: remap.durationSec, motion: 'import' as const }
                : scene;
            })
          : (doc as ProjectDoc).scenes;
        return window.api.saveProject({
          ...doc,
          scenes,
          schemaVersion: PROJECT_SCHEMA_VERSION,
          media: mergeMediaFromBins(
            (doc as ProjectDoc).media,
            sessionSnapRef.current.bins,
            Date.now(),
          ),
          productStillPath: productStillPathRef.current ?? (doc as ProjectDoc).productStillPath ?? null,
          timeline,
          voiceover: sessionSnapRef.current.voiceover,
          callouts: normalizeCalloutList(sessionSnapRef.current.voiceover.callouts),
          analysisRef: sessionSnapRef.current.voiceover.analysis?.source_path
            ? {
                sourcePath: sessionSnapRef.current.voiceover.analysis.source_path,
                fingerprint: assembledPreviewRef.current?.fingerprint ?? null,
                updatedAt: Date.now(),
              }
            : (doc as ProjectDoc).analysisRef ?? null,
          exportSettings,
          shots: shotsRef.current.length ? shotsRef.current : (doc as ProjectDoc).shots ?? [],
          assembledPath: assembledPreviewRef.current?.path ?? (doc as ProjectDoc).assembledPath,
          assembledFingerprint: assembledPreviewRef.current?.fingerprint
            ?? (doc as ProjectDoc).assembledFingerprint
            ?? null,
        });
      }).catch(() => { /* keep local session */ });
    };
    writeProjectRef.current = writeProject;
    const timer = window.setTimeout(writeProject, 400);
    return () => window.clearTimeout(timer);
  }, [bins, clips, playhead, selectedBin, selectedClip, captionDraft, pxPerSec, trackLayout, overlayPos, voiceover, stillCompose, shots, assemblyRationale, exportSettings, filmLoadError]);

  useEffect(() => () => {
    if (projectHydrated.current) writeProjectRef.current();
  }, []);

  useEffect(() => {
    const id = scopeIdRef.current;
    if (!id || !window.api?.loadProject) {
      projectHydrated.current = true;
      return undefined;
    }
    let cancelled = false;
    void window.api.loadProject(id).then((doc) => {
      if (cancelled) return;
      if (!doc || doc.id !== id) {
        setFilmLoadError(t('projects.missing'));
        projectHydrated.current = false;
        setProjectHydratedState(true);
        return;
      }
      const film = doc as ProjectDoc;
      const cached = loadDirectorSession(id);
      const durableVoiceover = film.voiceover;
      const restoredVoiceover = durableVoiceover ?? cached?.voiceover ?? null;
      if (restoredVoiceover) {
        setVoiceover({
          ...emptyVoiceoverSession(),
          ...restoredVoiceover,
          callouts: normalizeCalloutList(
            film.callouts?.length
              ? film.callouts
              : restoredVoiceover.callouts,
          ),
        });
      } else if (film.callouts?.length) {
        setVoiceover((prev) => ({
          ...prev,
          callouts: normalizeCalloutList(film.callouts),
        }));
      }
      setFilmLoadError(null);
      setScopeName(film.name || '');
      setFilmBrief(film.brief || '');
      setFilmFormat(film.format === 'shorts' ? 'shorts' : 'landscape');
      setExportSettings({
        ...defaultExportSettings(film.format, film.preset),
        ...(film.exportSettings ?? {}),
      });
      setProductStillPath(film.productStillPath || null);
      if (Array.isArray(film.shots)) {
        setShots(film.shots.filter((shot) => !shot.projectId || shot.projectId === film.id));
      }
      const tl = film.timeline;
      const scenesReady = Array.isArray(film.scenes) && film.scenes.some(sceneHasMedia);
      if (scenesReady && timelineNeedsSceneRebuild(film)) {
        const rebuilt = timelineFromScenes(film, tl);
        setBins(rebuilt.bins as BinItem[]);
        setClips(unstackAllTracks(rebuilt.clips as TimelineClip[]));
        if (rebuilt.trackLayout) setTrackLayout(rebuilt.trackLayout);
        if (typeof rebuilt.pxPerSec === 'number') setPxPerSec(rebuilt.pxPerSec);
        if (rebuilt.assembly?.rationale) setAssemblyRationale(rebuilt.assembly.rationale);
        paintPlayhead(0);
        setPlayhead(0);
      } else if (tl && Array.isArray(tl.bins) && Array.isArray(tl.clips) && tl.clips.length > 0) {
        setBins(tl.bins as BinItem[]);
        setClips(unstackAllTracks(tl.clips as TimelineClip[]));
        if (tl.trackLayout) setTrackLayout(tl.trackLayout);
        if (tl.overlayPos) setOverlayPosState(tl.overlayPos);
        if (typeof tl.playhead === 'number') {
          paintPlayhead(tl.playhead);
          setPlayhead(tl.playhead);
        }
        if (typeof tl.pxPerSec === 'number') setPxPerSec(tl.pxPerSec);
        if (tl.stillCompose === 'intro' || tl.stillCompose === 'pip' || tl.stillCompose === 'off') {
          setStillComposeState(tl.stillCompose);
        }
        if (tl.assembly?.rationale) setAssemblyRationale(tl.assembly.rationale);
      } else if (scenesReady) {
        const rebuilt = timelineFromScenes(film, tl);
        setBins(rebuilt.bins as BinItem[]);
        setClips(unstackAllTracks(rebuilt.clips as TimelineClip[]));
        if (rebuilt.assembly?.rationale) setAssemblyRationale(rebuilt.assembly.rationale);
      } else if (film.shots?.length) {
        setBins((prev) => mergeShotBins(prev, film.shots));
      } else if (film.assembledPath) {
        const assembled = film.assembledPath;
        const binId = newId('bin');
        setBins((prev) => {
          if (prev.some((bin) => bin.path === assembled)) return prev;
          return [...prev, {
            id: binId,
            kind: 'video',
            path: assembled,
            name: film.name,
            durationSec: 8,
            inSec: 0,
            outSec: 8,
            durationKnown: false,
          }];
        });
        setClips((prev) => (prev.length ? prev : [{
          id: newId('clip'),
          binId,
          track: 'v1',
          startSec: 0,
          durationSec: 8,
          sourceInSec: 0,
          label: film.name,
          autoLength: true,
        }]));
      }
      if (film.productStillPath) {
        const stillPath = film.productStillPath;
        setBins((prev) => {
          if (prev.some((bin) => bin.path === stillPath)) return prev;
          const dur = 4;
          return [...prev, {
            id: newId('bin'),
            kind: 'image',
            path: stillPath,
            name: fileName(stillPath),
            durationSec: dur,
            inSec: 0,
            outSec: dur,
            durationKnown: true,
          }];
        });
      }
      if (film.assembledPath && film.assembledFingerprint) {
        setAssembledPreview({
          path: film.assembledPath,
          durationSec: 0,
          fingerprint: film.assembledFingerprint,
        });
      }
      projectHydrated.current = true;
      setProjectHydratedState(true);
    }).catch((err) => {
      if (cancelled) return;
      setFilmLoadError(ipcMessage(err, t('projects.missing')));
      projectHydrated.current = false;
      setProjectHydratedState(true);
    });
    return () => {
      cancelled = true;
    };
  }, []);

  useEffect(() => {
    const persist = () => {
      saveDirectorSession({
        savedAt: Date.now(),
        projectName: scopeName,
        ...sessionSnapRef.current,
      }, scopeIdRef.current);
    };
    const onHide = () => {
      persist();
      if (projectHydrated.current) writeProjectRef.current();
    };
    window.addEventListener('pagehide', onHide);
    window.addEventListener('beforeunload', onHide);
    return () => {
      window.removeEventListener('pagehide', onHide);
      window.removeEventListener('beforeunload', onHide);
      persist();
    };
  }, []);

  useEffect(() => {
    setClips((prev) => {
      let changed = false;
      const synced = prev.map((clip) => {
        const bin = bins.find((b) => b.id === clip.binId);
        if (!bin) return clip;
        const nextClip = syncClipDuration(clip, bin);
        if (nextClip.durationSec !== clip.durationSec || nextClip.sourceInSec !== clip.sourceInSec) changed = true;
        return nextClip;
      });
      if (!changed) return prev;
      return packTrack(synced, 'v1');
    });
  }, [bins]);

  useEffect(() => {
    for (const bin of bins) {
      if (bin.kind === 'image' || bin.proxying) continue;
      if (durationProbed.current.has(bin.path)) continue;
      durationProbed.current.add(bin.path);
      void window.api?.probeMediaDuration?.(bin.path).then((durationSec) => {
        if (!(durationSec > 0)) return;
        setBins((prev) => {
          const current = prev.find((item) => item.id === bin.id);
          if (!current) return prev;
          if (current.durationKnown && Math.abs(durationSec - current.durationSec) < 0.05) return prev;
          const followedSourceEnd = !current.durationKnown
            || Math.abs(current.outSec - current.durationSec) < 0.08;
          const updated = {
            ...current,
            durationSec,
            outSec: followedSourceEnd ? durationSec : Math.min(current.outSec, durationSec),
            inSec: Math.min(current.inSec, Math.max(0, durationSec - 0.4)),
            durationKnown: true,
          };
          setClips((clipList) => sanitizeClips(
            clipList.map((clip) => (clip.binId === bin.id ? syncClipDuration(clip, updated) : clip)),
          ));
          return prev.map((item) => (item.id === bin.id ? updated : item));
        });
      }).catch(() => {
        durationProbed.current.delete(bin.path);
      });
    }
  }, [bins]);

  useEffect(() => {
    if (!playing) return undefined;
    originRef.current = { wall: performance.now(), head: playheadRef.current };
    let raf = 0;
    const tick = (now: number) => {
      const next = originRef.current.head + (now - originRef.current.wall) / 1000;
      if (next >= totalRef.current) {
        paintPlayhead(totalRef.current);
        pushPlayheadReact(totalRef.current, true);
        setPlaying(false);
        return;
      }
      paintPlayhead(next);
      pushPlayheadReact(next, false);
      const scroller = boardScrollRef.current;
      if (scroller) {
        const x = LABEL_W + next * pxRef.current;
        const viewRight = scroller.scrollLeft + scroller.clientWidth - 24;
        if (x > viewRight) scroller.scrollLeft = x - scroller.clientWidth + 48;
      }
      raf = requestAnimationFrame(tick);
    };
    raf = requestAnimationFrame(tick);
    return () => cancelAnimationFrame(raf);
  }, [playing]);

  const seekTo = (sec: number) => {
    const next = paintPlayhead(sec);
    originRef.current = { wall: performance.now(), head: next };
    pushPlayheadReact(next, true);
    setSeekNonce((n) => n + 1);
  };

  const togglePlay = () => {
    const hasClips = clipsRef.current.length > 0;
    const hasVoiceSource = Boolean(voiceoverSource?.path);
    if (!hasClips && !hasVoiceSource) return;
    if (playheadRef.current >= totalRef.current - 0.05) {
      paintPlayhead(0);
      pushPlayheadReact(0, true);
      setSeekNonce((n) => n + 1);
    }
    setPlaying((on) => !on);
  };

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      const tag = (e.target as HTMLElement | null)?.tagName;
      if (tag === 'INPUT' || tag === 'TEXTAREA') return;
      if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === 'z') {
        e.preventDefault();
        if (e.shiftKey) redo();
        else undo();
        return;
      }
      if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === 'y') {
        e.preventDefault();
        redo();
        return;
      }
      if (e.code === 'Space') {
        e.preventDefault();
        togglePlay();
        return;
      }
      if ((e.key === 'Backspace' || e.key === 'Delete') && selectedClip) {
        e.preventDefault();
        removeClip(selectedClip);
      }
      if ((e.key === 'Backspace' || e.key === 'Delete') && selectedCallout) {
        e.preventDefault();
        removeCallout(selectedCallout);
      }
      if ((e.key === 's' || e.key === 'S') && !e.metaKey && !e.ctrlKey) {
        e.preventDefault();
        splitAtPlayhead();
      }
      if ((e.key === 'i' || e.key === 'I') && !e.metaKey && !e.ctrlKey) {
        e.preventDefault();
        setCutInSec(playheadRef.current);
      }
      if ((e.key === 'o' || e.key === 'O') && !e.metaKey && !e.ctrlKey) {
        e.preventDefault();
        setCutOutSec(playheadRef.current);
      }
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  });

  const applyProxy = async (binId: string, force: boolean) => {
    const bin = binsRef.current.find((item) => item.id === binId);
    if (!bin || bin.kind !== 'video' || !window.api?.ensureVideoPreview) return;
    if (!force && proxyChecked.current.has(bin.path)) return;
    if (proxyBusy.current.has(binId)) return;
    proxyBusy.current.add(binId);
    setBins((prev) => prev.map((item) => (item.id === binId ? { ...item, proxying: true } : item)));
    try {
      await window.api.rememberDroppedMedia?.(bin.path);
      const res = await window.api.ensureVideoPreview(bin.path, force);
      proxyChecked.current.add(bin.path);
      proxyChecked.current.add(res.path);
      setProxyError(null);
      setBins((prev) => prev.map((item) => (
        item.id === binId
          ? { ...item, path: res.path, proxying: false, durationKnown: res.transcoded ? false : item.durationKnown }
          : item
      )));
      if (res.transcoded) setSeekNonce((n) => n + 1);
    } catch (err: unknown) {
      proxyChecked.current.add(bin.path);
      setBins((prev) => prev.map((item) => (item.id === binId ? { ...item, proxying: false } : item)));
      const raw = err instanceof Error ? err.message : t('video.dir_proxy_fail');
      setProxyError(raw.replace(/^Error invoking remote method '[^']+':\s*(?:Error:\s*)?/i, ''));
    } finally {
      proxyBusy.current.delete(binId);
    }
  };

  useEffect(() => {
    for (const bin of bins) {
      if (bin.path) void window.api?.rememberDroppedMedia?.(bin.path);
    }
    for (const bin of bins) {
      if (bin.kind === 'video') void applyProxy(bin.id, false);
    }
  }, [bins.map((b) => `${b.id}:${b.path}`).join('|')]);

  const addBin = (
    kind: BinItem['kind'],
    path: string,
    durationSec: number,
    place?: TrackId | null,
    durationKnown = false,
  ) => {
    const item: BinItem = {
      id: newId('bin'),
      kind,
      path,
      name: fileName(path),
      durationSec,
      inSec: 0,
      outSec: durationSec,
      durationKnown: durationKnown || kind === 'image',
    };
    setBins((prev) => [...prev, item]);
    setSelectedBin(item.id);
    const target = place === undefined ? defaultTrackForKind(kind) : place;
    if (!target) return;
    setTrackLayout((layout) => ensureTrackVisible(layout, target));
    setClips((prev) => {
      const start = placementStart(prev, target, playheadRef.current, clipSpan(item));
      const clip: TimelineClip = {
        id: newId('clip'),
        binId: item.id,
        track: target,
        startSec: start,
        durationSec: clipSpan(item),
        sourceInSec: item.inSec,
        label: item.name,
        autoLength: true,
      };
      return [...prev, clip];
    });
    setSelectedClip(null);
  };

  const addSources = (items: SourceInput[], autoPlace = true) => {
    const newBins: BinItem[] = items.map((it) => {
      const dur = it.durationSec ?? (it.kind === 'image' ? 4 : 12);
      return {
        id: newId('bin'),
        kind: it.kind,
        path: it.path,
        name: it.name ?? fileName(it.path),
        durationSec: dur,
        inSec: 0,
        outSec: dur,
        durationKnown: it.kind === 'image' || it.durationSec != null,
        shotId: it.shotId,
      };
    });
    if (newBins.length === 0) return;
    setBins((prev) => [...prev, ...newBins]);
    setSelectedBin((prev) => {
      const video = newBins.find((bin) => bin.kind === 'video');
      if (video) return video.id;
      return prev ?? newBins[0].id;
    });
    if (autoPlace) {
      if (stillComposeRef.current === 'pip' || items.some((it) => it.track && it.track.startsWith('v') && it.track !== 'v1')) {
        setTrackLayout((layout) => ensureTrackVisible(layout, 'v2'));
      }
      setClips((prev) => {
        const cursors = new Map<string, number>();
        const trackEnd = (track: string) => {
          if (cursors.has(track)) return cursors.get(track)!;
          const end = endOfTrack(prev, track as TrackId);
          cursors.set(track, end);
          return end;
        };
        const added: TimelineClip[] = [];
        for (let i = 0; i < newBins.length; i += 1) {
          const bin = newBins[i];
          const wantTrack = (items[i]?.track ?? (bin.kind === 'audio' ? 'a1' : 'v1')) as TrackId;
          const span = clipSpan(bin);
          const start = trackEnd(wantTrack);
          added.push({
            id: newId('clip'),
            binId: bin.id,
            track: wantTrack.startsWith('a') ? 'a1' : wantTrack,
            startSec: start,
            durationSec: span,
            sourceInSec: 0,
            label: bin.name,
            autoLength: true,
          });
          const placedTrack = wantTrack.startsWith('a') ? 'a1' : wantTrack;
          cursors.set(placedTrack, start + span);
        }
        const next = [...prev, ...added];
        if (newBins.some((bin) => bin.kind === 'image')) {
          return applyStillCompose(
            [...binsRef.current, ...newBins],
            next,
            stillComposeRef.current,
          );
        }
        return next;
      });
    }
  };

  const exportDefaultName = () => {
    const name = scopeName.trim() || 'video';
    return name.replace(/\.mp4$/i, '');
  };

  const exportVideo = async () => {
    if (clipsRef.current.length === 0 || !window.api?.renderTimeline) return;
    setExportBusy(true);
    setExportError(null);
    setExportPath(null);
    setExportSavedTo(null);
    try {
      const result = await window.api.renderTimeline(buildRenderPlan({
        bins: binsRef.current,
        clips: clipsRef.current,
        callouts: voiceoverRef.current.callouts ?? [],
        overlayPos,
        format: filmFormat,
        settings: exportSettings,
        showHints,
      }));
      setExportPath(result.file_path);
      setExportSavedTo(null);
      pushNotice(t('video.dir_export_done'), 'info');
      if (window.api.saveVideoAs) {
        const dest = await window.api.saveVideoAs(result.file_path, exportDefaultName());
        if (dest) {
          setExportSavedTo(dest);
          pushNotice(t('video.saved_to', { path: dest }), 'info');
        }
      }
    } catch (err) {
      const raw = err instanceof Error ? err.message : String(err);
      setExportError(raw.replace(/^Error invoking remote method '[^']+':\s*(?:Error:\s*)?/i, ''));
    } finally {
      setExportBusy(false);
    }
  };

  const saveExportAs = async () => {
    if (!exportPath || !window.api?.saveVideoAs) return;
    try {
      const dest = await window.api.saveVideoAs(exportPath, exportDefaultName());
      if (dest) {
        setExportSavedTo(dest);
        pushNotice(t('video.saved_to', { path: dest }), 'info');
      }
    } catch (err) {
      setExportError(err instanceof Error ? err.message : String(err));
    }
  };

  const discardExport = async () => {
    if (exportPath) await window.api?.discardVideoDraft?.(exportPath);
    setExportPath(null);
    setExportSavedTo(null);
  };

  const enhanceSelectedAudio = async () => {
    const clip = clipsRef.current.find((item) => item.id === selectedClipRef.current);
    const bin = clip?.binId ? binsRef.current.find((item) => item.id === clip.binId) : null;
    if (!clip || !bin || bin.kind !== 'audio' || !window.api?.enhanceAudio) return;
    setVoiceBusy(true);
    setVoiceError(null);
    try {
      const result = await window.api.enhanceAudio({
        input_path: bin.path,
        denoise: true,
        normalize: true,
        output_name: `${bin.name.replace(/\.[^.]+$/, '')}-enhanced`,
      });
      const nextBin: BinItem = {
        ...bin,
        id: newId('bin'),
        path: result.file_path,
        name: `${bin.name} · enhanced`,
        durationSec: result.duration_sec || bin.durationSec,
        inSec: 0,
        outSec: result.duration_sec || bin.durationSec,
        durationKnown: true,
      };
      pushHistory();
      setBins((prev) => [...prev, nextBin]);
      setClips((prev) => prev.map((item) => (
        item.id === clip.id
          ? { ...item, binId: nextBin.id, sourceInSec: 0, durationSec: Math.min(item.durationSec, nextBin.durationSec) }
          : item
      )));
      setSelectedBin(nextBin.id);
    } catch (err) {
      setVoiceError(ipcMessage(err, tr('Не удалось улучшить аудио', 'Could not enhance the audio')));
    } finally {
      setVoiceBusy(false);
    }
  };

  const probeDuration = async (path: string, kind: BinKind): Promise<{ dur: number; known: boolean }> => {
    if (kind === 'image') return { dur: 4, known: true };
    try {
      const probed = await window.api?.probeMediaDuration?.(path);
      if (probed && probed > 0) return { dur: probed, known: true };
    } catch {
      /* fallback */
    }
    return { dur: 0.4, known: false };
  };

  const resolveDroppedPaths = async (files: FileList | File[]): Promise<Array<{ path: string; kind: BinKind }>> => {
    const list = Array.from(files);
    const out: Array<{ path: string; kind: BinKind }> = [];
    for (const file of list) {
      const kind = kindFromFileName(file.name);
      if (!kind) continue;
      let diskPath = '';
      try {
        diskPath = window.api?.getPathForFile?.(file) ?? '';
      } catch {
        diskPath = '';
      }
      if (!diskPath) {
        const legacy = (file as File & { path?: string }).path;
        if (legacy) diskPath = legacy;
      }
      if (!diskPath) continue;
      const remembered = await window.api?.rememberDroppedMedia?.(diskPath);
      if (remembered) out.push({ path: remembered, kind });
    }
    return out;
  };

  const ingestDropped = async (
    files: FileList | File[],
    opts?: { track?: TrackId; startSec?: number; binOnly?: boolean },
  ) => {
    const items = await resolveDroppedPaths(files);
    if (items.length === 0) return;
    for (const item of items) {
      const { dur, known } = await probeDuration(item.path, item.kind);
      let place: TrackId | undefined;
      if (opts?.track) {
        if (isAudioTrack(opts.track) && item.kind !== 'audio') place = defaultTrackForKind(item.kind);
        else if (isVideoTrack(opts.track) && item.kind === 'audio') place = 'a1';
        else if (opts.track.startsWith('t')) place = defaultTrackForKind(item.kind);
        else place = opts.track;
      } else {
        place = defaultTrackForKind(item.kind);
      }
      const binItem: BinItem = {
        id: newId('bin'),
        kind: item.kind,
        path: item.path,
        name: fileName(item.path),
        durationSec: dur,
        inSec: 0,
        outSec: dur,
        durationKnown: known || item.kind === 'image',
      };
      const span = Math.max(0.4, dur);
      setBins((prev) => [...prev, binItem]);
      setSelectedBin(binItem.id);
      if (!place) continue;
      setTrackLayout((layout) => ensureTrackVisible(layout, place));
      setClips((prev) => {
        const start = placementStart(prev, place, playheadRef.current, span, opts?.startSec);
        return [...prev, {
          id: newId('clip'),
          binId: binItem.id,
          track: place,
          startSec: start,
          durationSec: span,
          sourceInSec: 0,
          label: binItem.name,
          autoLength: true,
        }];
      });
    }
  };

  const pickVideo = async () => {
    const path = await window.api?.pickVideo?.();
    if (!path) return;
    const { dur, known } = await probeDuration(path, 'video');
    addBin('video', path, dur, undefined, known);
  };

  const replaceVoiceoverVideo = async (specificPath?: string) => {
    const path = specificPath || (await window.api?.pickVideo?.());
    if (!path) return;
    const { dur, known } = await probeDuration(path, 'video');
    const newBinId = newId('bin');
    const newBin: BinItem = {
      id: newBinId,
      kind: 'video',
      path,
      name: fileName(path),
      durationSec: dur,
      inSec: 0,
      outSec: dur,
      durationKnown: known,
    };
    setBins((prev) => [...prev.filter((b) => b.kind !== 'video' || b.path !== path), newBin]);
    setSelectedBin(newBinId);
    const clip: TimelineClip = {
      id: newId('clip'),
      binId: newBinId,
      track: 'v1',
      startSec: 0,
      durationSec: dur,
      sourceInSec: 0,
      label: newBin.name,
      autoLength: true,
    };
    setClips((prev) => [clip, ...prev.filter((c) => c.track !== 'v1')]);
    setSelectedClip(clip.id);
    setVoiceover((prev) => ({
      ...prev,
      sourcePath: path,
      sourceBinId: newBinId,
      analysis: null,
      script: null,
      status: 'idle',
    }));
    setVoiceoverError(null);
    setScriptError(null);
    seekTo(0);
  };

  const pickImage = async () => {
    const path = await window.api?.pickImage?.();
    if (path) {
      pushHistory();
      addBin('image', path, 4);
    }
  };

  const pickProductStill = async () => {
    const path = await window.api?.pickImage?.();
    if (!path) return;
    pushHistory();
    setProductStillPath(path);
    const existing = binsRef.current.find((b) => b.path === path && b.kind === 'image');
    if (!existing) {
      addBin('image', path, 4);
    }
    const id = scopeIdRef.current;
    if (id && window.api?.loadProject && window.api.saveProject) {
      void window.api.loadProject(id).then((doc) => {
        if (!doc) return;
        return window.api.saveProject({ ...doc, productStillPath: path });
      }).catch(() => { /* keep local */ });
    }
  };

  const setProductStillFromBin = (binId: string) => {
    const bin = binsRef.current.find((b) => b.id === binId);
    if (!bin || bin.kind !== 'image') return;
    pushHistory();
    setProductStillPath(bin.path);
    const id = scopeIdRef.current;
    if (id && window.api?.loadProject && window.api.saveProject) {
      void window.api.loadProject(id).then((doc) => {
        if (!doc) return;
        return window.api.saveProject({ ...doc, productStillPath: bin.path });
      }).catch(() => { /* keep local */ });
    }
  };

  const pickAudio = async () => {
    const path = await window.api?.pickAudio?.();
    if (!path) return;
    const { dur, known } = await probeDuration(path, 'audio');
    addBin('audio', path, dur, undefined, known);
  };

  const patchBin = (id: string, patch: Partial<BinItem>) => {
    setBins((prev) => {
      const next = prev.map((b) => (b.id === id ? { ...b, ...patch } : b));
      const updated = next.find((b) => b.id === id);
      if (updated) {
        setClips((clipList) => clipList.map((clip) => (
          clip.binId === id ? syncClipDuration(clip, updated) : clip
        )));
      }
      return next;
    });
  };

  const removeBin = (id: string) => {
    pushHistory();
    setBins((prev) => prev.filter((b) => b.id !== id));
    setClips((prev) => prev.filter((c) => c.binId !== id));
    if (selectedBin === id) setSelectedBin(null);
  };

  const placeOnTrack = (track: TrackId, binId?: string | null, startSec?: number) => {
    const bin = (binId ? binsRef.current.find((b) => b.id === binId) : null) ?? activeBin;
    if (!bin) return;
    if (isAudioTrack(track) && bin.kind !== 'audio') return;
    if (isVideoTrack(track) && bin.kind === 'audio') return;
    if (track.startsWith('t')) return;
    pushHistory();
    setTrackLayout((layout) => ensureTrackVisible(layout, track));
    const duration = clipSpan(bin);
    let queuedStart: number | null = null;
    let queuedId: string | null = null;
    setClips((prev) => {
      const clip: TimelineClip = {
        id: newId('clip'),
        binId: bin.id,
        track,
        startSec: 0,
        durationSec: duration,
        sourceInSec: bin.inSec,
        label: bin.name,
        autoLength: true,
      };
      // Explicit drop time: insert and push later clips apart instead of stacking.
      if (startSec != null && startSec >= 0) {
        const next = insertClipOnTrack(prev, track, startSec, clip);
        const placed = next.find((c) => c.id === clip.id);
        queuedStart = placed?.startSec ?? startSec;
        queuedId = clip.id;
        return next;
      }
      const start = placementStart(prev, track, playheadRef.current, duration);
      queuedStart = start;
      queuedId = clip.id;
      return [...prev, { ...clip, startSec: start }];
    });
    if (queuedId) setSelectedClip(queuedId);
    setSelectedBin(bin.id);
    if (playheadRef.current <= 0.05 && queuedStart != null) seekTo(queuedStart);
  };

  const ingestAudioPath = async (path: string) => {
    const remembered = (await window.api?.rememberDroppedMedia?.(path)) ?? path;
    const existing = binsRef.current.find((b) => b.kind === 'audio' && b.path === remembered);
    if (existing) {
      placeOnTrack('a1', existing.id);
      return;
    }
    const { dur, known } = await probeDuration(remembered, 'audio');
    addBin('audio', remembered, dur, 'a1', known);
  };

  const ingestAudioPathAt = async (
    path: string,
    startSec: number,
    label?: string,
    spanSec?: number,
    opts?: { replaceStart?: number; packOrigin?: number },
  ) => {
    const remembered = (await window.api?.rememberDroppedMedia?.(path)) ?? path;
    const { dur, known } = await probeDuration(remembered, 'audio');
    const timelineDur = spanSec && spanSec > 0.4 ? spanSec : dur;
    const item: BinItem = {
      id: newId('bin'),
      kind: 'audio',
      path: remembered,
      name: label ?? fileName(remembered),
      durationSec: dur,
      inSec: 0,
      outSec: spanSec && spanSec > 0.4 ? Math.min(dur, spanSec) : dur,
      durationKnown: known,
    };
    setBins((prev) => [...prev, item]);
    setTrackLayout((layout) => ensureTrackVisible(layout, 'a1'));
    setClips((prev) => {
      const stripped = opts?.replaceStart == null
        ? prev
        : prev.filter((clip) => !(
          clip.track === 'a1' && Math.abs(clip.startSec - opts.replaceStart!) < 0.35
        ));
      const clip: TimelineClip = {
        id: newId('clip'),
        binId: item.id,
        track: 'a1',
        startSec: Math.max(0, startSec),
        durationSec: timelineDur,
        sourceInSec: 0,
        label: item.name,
        autoLength: !(spanSec && spanSec > 0.4),
        muted: false,
        volume: 1,
      };
      const next = [...stripped, clip];
      return opts?.packOrigin == null ? next : flushNarrationTrack(next, opts.packOrigin);
    });
    try {
      await window.api?.readMediaFile?.(remembered);
    } catch {
      /* preview will retry via asset:// */
    }
  };

  const refreshVoiceTools = async () => {
    let engineReady = false;
    let hasSample = false;
    try {
      const profile = await window.api?.getVoiceProfile?.();
      if (profile) {
        hasSample = Boolean(
          profile.has_sample &&
          profile.sample_sec != null &&
          profile.sample_sec >= 0.5 &&
          profile.sample_warning !== 'SAMPLE_EMPTY',
        );
        engineReady = Boolean(profile.tts_ready);
        setVoiceSampleSec(profile.sample_sec ?? null);
        setVoiceSampleWarning(profile.sample_warning ?? null);
        setVoiceSamplePeakDb(profile.sample_peak_db ?? null);
        setVoiceSampleName(profile.source_name ?? profile.source_path ?? null);
        setVoiceSamplePath(hasSample ? (profile.file_path ?? null) : null);
        setVoiceSampleSourcePath(profile.source_path ?? null);
      } else {
        setVoiceSamplePath(null);
        setVoiceSampleSourcePath(null);
      }
    } catch {
      setVoiceSamplePath(null);
      setVoiceSampleSourcePath(null);
    }
    try {
      const engine = await window.api?.getVoiceEngineStatus?.();
      if (engine?.packages_ready && engine.weights_ready) {
        engineReady = true;
      }
    } catch {
      /* optional */
    }
    setVoiceEngineReady(engineReady);
    setVoiceHasSample(hasSample);
    setTtsReady(engineReady && hasSample);
    try {
      const lib = await window.api?.listMediaLibrary?.();
      if (lib) setLibraryAudio(lib.audio.map((a) => ({ path: a.path, name: a.name })));
    } catch {
      /* optional */
    }
  };

  useEffect(() => {
    void refreshVoiceTools();
    const cleanupVoice = window.api?.onVoiceEngineUpdated?.(() => {
      void refreshVoiceTools();
    }) ?? (() => {});
    return cleanupVoice;
  }, []);

  useEffect(() => {
    if (!voiceover.expanded) return;
    void refreshVoiceTools();
  }, [voiceover.expanded]);

  const toggleVoiceRecord = async () => {
    if (!window.api?.startMicRecord || !window.api.stopMicRecord) return;
    if (voiceRecording) {
      setVoiceBusy(true);
      try {
        const stopped = await window.api.stopMicRecord();
        setVoiceRecording(false);
        await ingestAudioPath(stopped.file_path);
        await refreshVoiceTools();
        setVoiceError(null);
      } catch (err) {
        setVoiceError(ipcMessage(err, t('video.dir_voice_fail')));
        setVoiceRecording(false);
      } finally {
        setVoiceBusy(false);
      }
      return;
    }
    setVoiceError(null);
    try {
      await window.api.startMicRecord('wav');
      setVoiceRecording(true);
    } catch (err) {
      setVoiceError(ipcMessage(err, t('video.dir_voice_fail')));
    }
  };

  const toggleVoiceSampleRecord = async () => {
    if (!window.api?.startMicRecord || !window.api.stopMicRecord || !window.api.saveVoiceSample) return;
    if (voiceSampleRecording) {
      setVoiceBusy(true);
      try {
        const stopped = await window.api.stopMicRecord();
        setVoiceSampleRecording(false);
        await window.api.saveVoiceSample(stopped.file_path);
        await refreshVoiceTools();
        setVoiceError(null);
      } catch (err) {
        setVoiceError(ipcMessage(err, t('video.vo_voice_sample_fail')));
        setVoiceSampleRecording(false);
      } finally {
        setVoiceBusy(false);
      }
      return;
    }
    if (voiceRecording) {
      setVoiceError(t('video.vo_voice_sample_busy'));
      return;
    }
    setVoiceError(null);
    try {
      await window.api.startMicRecord('wav');
      setVoiceSampleRecording(true);
    } catch (err) {
      setVoiceError(ipcMessage(err, t('video.dir_voice_fail')));
    }
  };

  const pickVoiceSample = async () => {
    if (!window.api?.pickAudio || !window.api.saveVoiceSample) return;
    const picked = await window.api.pickAudio();
    if (!picked) return;
    setVoiceBusy(true);
    setVoiceError(null);
    try {
      await window.api.saveVoiceSample(picked);
      await refreshVoiceTools();
    } catch (err) {
      setVoiceError(ipcMessage(err, t('video.vo_voice_sample_fail')));
    } finally {
      setVoiceBusy(false);
    }
  };

  const setVoiceSampleFromLibrary = async (path: string) => {
    if (!path || !window.api?.saveVoiceSample) return;
    setVoiceBusy(true);
    setVoiceError(null);
    try {
      await window.api.saveVoiceSample(path);
      await refreshVoiceTools();
    } catch (err) {
      setVoiceError(ipcMessage(err, t('video.vo_voice_sample_fail')));
    } finally {
      setVoiceBusy(false);
    }
  };

  const generateVoiceover = async () => {
    if (!voiceLine.trim() || !window.api?.synthesizeVoice) return;
    setVoiceBusy(true);
    setVoiceError(null);
    try {
      let preparedText: string | undefined;
      if (window.api.prepareVoiceText) {
        const prep = await window.api.prepareVoiceText({ text: voiceLine.trim() });
        preparedText = prep.spoken;
      }
      const result = await window.api.synthesizeVoice({
        text: voiceLine.trim(),
        prepared_text: preparedText,
      });
      await ingestAudioPath(result.file_path);
      await refreshVoiceTools();
    } catch (err) {
      setVoiceError(ipcMessage(err, t('video.dir_voice_tts_off')));
    } finally {
      setVoiceBusy(false);
    }
  };

  const applyVoiceFix = async () => {
    if (!voiceFixPrompt.trim() || !window.api?.fixVoicePronunciation) return;
    setVoiceBusy(true);
    setVoiceError(null);
    try {
      await window.api.fixVoicePronunciation({
        prompt: voiceFixPrompt.trim(),
        context_text: voiceLine.trim() || undefined,
      });
      setVoiceFixPrompt('');
      if (voiceLine.trim() && window.api.synthesizeVoice) {
        let preparedText: string | undefined;
        if (window.api.prepareVoiceText) {
          const prep = await window.api.prepareVoiceText({ text: voiceLine.trim() });
          preparedText = prep.spoken;
        }
        const result = await window.api.synthesizeVoice({
          text: voiceLine.trim(),
          prepared_text: preparedText,
        });
        await ingestAudioPath(result.file_path);
        await refreshVoiceTools();
      }
    } catch (err) {
      setVoiceError(ipcMessage(err, t('video.dir_voice_fix_fail')));
    } finally {
      setVoiceBusy(false);
    }
  };

  const setVoiceoverExpanded = (expanded: boolean) => {
    setVoiceover((prev) => ({ ...prev, expanded }));
  };

  const setStillCompose = (mode: StillCompose) => {
    setStillComposeState(mode);
    setClips((prev) => applyStillCompose(binsRef.current, prev, mode));
    if (mode === 'pip') {
      setTrackLayout((layout) => ensureTrackVisible(layout, 'v2'));
    }
  };

  const relayoutVoiceoverPicture = (prev: TimelineClip[]): TimelineClip[] => {
    const demoted = demoteShortClipsFromV1(binsRef.current, prev);
    return applyStillCompose(binsRef.current, demoted, stillComposeRef.current);
  };

  const ensureAssembledPreview = async (): Promise<{
    path: string;
    durationSec: number;
    fingerprint: string;
  } | null> => {
    const binsNow = binsRef.current;
    const clipsNow = clipsRef.current;
    const picture = v1Clips(clipsNow);
    if (picture.length === 0) return null;
    const fingerprint = visualTimelineFingerprint(clipsNow, binsNow);
    const existing = assembledPreviewRef.current;
    if (existing?.path && existing.fingerprint === fingerprint) {
      if (existing.durationSec > 0) return existing;
      const probed = await window.api?.probeMediaDuration?.(existing.path).catch(() => 0) || 0;
      const next = { ...existing, durationSec: probed || existing.durationSec };
      setAssembledPreview(next);
      return next;
    }
    const only = picture[0];
    const onlyBin = binsNow.find((item) => item.id === only.binId);
    if (
      picture.length === 1
      && onlyBin?.path
      && onlyBin.kind === 'video'
      && Math.abs(only.sourceInSec) < 0.05
      && Math.abs(only.durationSec - (onlyBin.durationSec || only.durationSec)) < 0.12
    ) {
      const next = { path: onlyBin.path, durationSec: only.durationSec, fingerprint };
      setAssembledPreview(next);
      return next;
    }
    if (!window.api?.renderTimeline) return null;
    const rendered = await window.api.renderTimeline({
      width: 1920,
      height: 1080,
      fps: 30,
      clips: picture.map((clip) => {
        const bin = binsNow.find((item) => item.id === clip.binId);
        return {
          kind: clip.text ? 'text' : bin?.kind ?? 'video',
          track: 'v1',
          path: bin?.path ?? null,
          text: clip.text ?? null,
          start_sec: clip.startSec,
          duration_sec: clip.durationSec,
          source_in_sec: clip.sourceInSec,
          muted: Boolean(clip.muted),
        };
      }),
    });
    let path = rendered.file_path;
    const id = scopeIdRef.current;
    if (id && window.api.importIntoProject) {
      const copied = await window.api.importIntoProject({ projectId: id, path });
      path = copied.file_path;
    }
    const durationSec = await window.api.probeMediaDuration(path).catch(
      () => picture.reduce((sum, clip) => sum + clip.durationSec, 0),
    );
    const next = { path, durationSec, fingerprint };
    setAssembledPreview(next);
    if (id && window.api.loadProject && window.api.saveProject) {
      const doc = await window.api.loadProject(id);
      if (doc) {
        await window.api.saveProject({
          ...doc,
          assembledPath: path,
          assembledFingerprint: fingerprint,
        });
      }
    }
    return next;
  };

  const openVoiceover = async () => {
    setVoiceover((prev) => ({ ...prev, expanded: true }));
    if (
      voiceoverRef.current.script?.meta.provider === 'known_line'
      && voiceoverRef.current.sourcePath
    ) {
      setVoiceoverError(null);
      return;
    }
    if (v1ChapterSpans(clipsRef.current, binsRef.current).length > 1) {
      setVoiceoverError(null);
      return;
    }
    if (hasScreencastBin(binsRef.current)) {
      const longest = pickLongestVideoBin(binsRef.current);
      setClips((prev) => relayoutVoiceoverPicture(prev));
      if (longest) setSelectedBin(longest.id);
      setTrackLayout((layout) => ensureTrackVisible(layout, 'v2'));
      setVoiceover((prev) => {
        const path = longest?.path ?? voiceoverSource?.path ?? prev.sourcePath;
        const samePath = path === prev.sourcePath && prev.analysis?.source_path === path;
        return {
          ...prev,
          expanded: true,
          sourcePath: path,
          sourceBinId: longest?.id ?? voiceoverSource?.binId ?? prev.sourceBinId,
          analysis: samePath ? prev.analysis : null,
          script: samePath ? prev.script : null,
          status: samePath ? prev.status : 'idle',
        };
      });
      return;
    }
    try {
      const preview = await ensureAssembledPreview();
      if (!preview?.path) {
        setVoiceoverError(t('video.vo_no_video'));
        return;
      }
      setVoiceover((prev) => {
        const same = prev.sourcePath === preview.path && prev.analysis?.source_path === preview.path;
        return {
          ...prev,
          expanded: true,
          sourcePath: preview.path,
          sourceBinId: null,
          analysis: same ? prev.analysis : null,
          script: same ? prev.script : null,
          status: same ? prev.status : 'idle',
        };
      });
    } catch (err) {
      setVoiceoverError(ipcMessage(err, t('video.vo_no_video')));
    }
  };

  const analyzeVoiceover = async (force = false): Promise<VideoAnalysisContext | null> => {
    setVoiceoverBusy(true);
    setVoiceoverProgress({
      stage: 'starting',
      percent: 4,
      detail: tr('Готовлю ролик к разбору…', 'Preparing the video for review…'),
    });
    let src: { path: string; binId: string | null; name?: string } | null = null;
    if (v1ChapterSpans(clipsRef.current, binsRef.current).length > 1) {
      try {
        const preview = await ensureAssembledPreview();
        if (!preview?.path) {
          setVoiceoverError(t('video.vo_assemble_fail'));
          setVoiceoverBusy(false);
          return null;
        }
        src = { path: preview.path, binId: null, name: 'Film' };
      } catch (err) {
        setVoiceoverError(ipcMessage(err, t('video.vo_assemble_fail')));
        setVoiceoverBusy(false);
        return null;
      }
    } else if (hasScreencastBin(binsRef.current)) {
      setClips((prev) => relayoutVoiceoverPicture(prev));
      const longest = pickLongestVideoBin(binsRef.current);
      if (longest) setSelectedBin(longest.id);
      src = longest
        ? { path: longest.path, binId: longest.id, name: longest.name }
        : voiceoverSource;
    } else {
      try {
        const preview = await ensureAssembledPreview();
        if (preview?.path) {
          src = { path: preview.path, binId: null, name: scopeName || fileName(preview.path) };
        }
      } catch (err) {
        setVoiceoverError(ipcMessage(err, t('video.vo_no_video')));
        setVoiceoverBusy(false);
        return null;
      }
    }
    if (!src?.path || !window.api?.analyzeVideo) {
      setVoiceoverError(t('video.vo_no_video'));
      setVoiceoverBusy(false);
      return null;
    }
    setVoiceoverBusy(true);
    setVoiceoverError(null);
    setVoiceoverProgress({
      stage: 'starting',
      percent: 3,
      detail: force ? t('video.vo_analyze_start') : t('video.vo_analyze_start'),
    });
    if (voiceoverPollRef.current) clearInterval(voiceoverPollRef.current);
    voiceoverPollRef.current = setInterval(() => {
      void window.api?.getVideoAnalyzeProgress?.().then((p) => {
        if (!p) return;
        setVoiceoverProgress({
          stage: p.stage,
          percent: p.percent,
          detail: p.detail || p.stage,
        });
      }).catch(() => {
        /* ignore */
      });
    }, 500);
    try {
      const result = await window.api.analyzeVideo({
        video_path: src.path,
        transcribe: true,
        scene_detect: true,
        language: 'auto',
        use_cache: !force,
        analysis_profile: videoAnalysisProfile,
        llm_provider: videoLlmProvider,
      });
      const ctx = result.context as unknown as VideoAnalysisContext & { from_cache?: boolean };
      setVoiceover((prev) => ({
        ...prev,
        sourcePath: src.path,
        sourceBinId: src.binId,
        analysis: ctx,
        script: force ? null : prev.script,
        status: force ? 'analyzed' : (prev.script ? prev.status : 'analyzed'),
      }));
      setVoiceoverProgress({
        stage: 'done',
        percent: 100,
        detail: ctx.from_cache ? t('video.vo_analyze_done_cache') : t('video.vo_analyze_done'),
      });
      return ctx;
    } catch (err) {
      setVoiceoverError(ipcMessage(err, t('video.vo_analyze_fail')));
      return null;
    } finally {
      if (voiceoverPollRef.current) {
        clearInterval(voiceoverPollRef.current);
        voiceoverPollRef.current = null;
      }
      setVoiceoverBusy(false);
    }
  };

  const reanalyzeVoiceover = () => {
    void analyzeVoiceover(true);
  };

  const analysisChapterTitle = (
    ctx: VideoAnalysisContext,
    scene: VideoAnalysisContext['scenes'][number],
    index: number,
  ): string => {
    const detail = ctx.scene_analysis?.find((row) => row.index === scene.index)
      ?? ctx.scene_analysis?.[index];
    const raw = detail?.screen_type
      || detail?.demonstrated_feature
      || detail?.caption
      || detail?.visual_summary
      || '';
    const short = raw.split(/[\n.!?]/)[0]?.trim().slice(0, 72);
    return short || t('video.chapter_n', { n: index + 1 });
  };

  const splitByAnalysis = () => {
    const ctx = voiceover.analysis;
    if (!ctx?.scenes?.length) return;
    const chapters = ctx.scenes.map((scene, index) => ({
      ...scene,
      title: analysisChapterTitle(ctx, scene, index),
    }));
    const next = splitVideoTrackAtScenes(clipsRef.current, chapters);
    if (next === clipsRef.current) {
      setVoiceoverError(t('video.vo_split_unavailable'));
      return;
    }
    pushHistory();
    setClips(next);
    setSelectedClip(null);
    setVoiceoverError(null);
    setTemplateNotice(t('video.vo_split_done', { count: chapters.length }));
  };

  const saveTimelineAsTemplate = async () => {
    if (!window.api?.saveFilmTemplate) return;
    const picture = clipsRef.current
      .filter((clip) => clip.track === 'v1')
      .sort((a, b) => a.startSec - b.startSec);
    if (!picture.length) {
      setVoiceoverError(t('video.template_no_chapters'));
      return;
    }
    const name = window.prompt(t('projects.save_template_name'), scopeName || t('projects.untitled'))?.trim();
    if (!name) return;
    const analysis = voiceover.analysis;
    try {
      const saved = await window.api.saveFilmTemplate({
        name,
        brief: filmBrief,
        format: filmFormat,
        chapters: picture.map((clip, index) => {
          const detail = analysis?.scene_analysis?.[index];
          return {
            title: clip.label || t('video.chapter_n', { n: index + 1 }),
            prompt: '',
            recordSteps: detail?.visual_summary || '',
            effectPrompt: '',
            textOverlay: '',
            durationSec: Math.max(0.5, clip.durationSec),
            motion: 'import' as const,
          };
        }),
      });
      setTemplateNotice(t('projects.save_template_ok', { name: saved.name }));
      setVoiceoverError(null);
    } catch (err) {
      setVoiceoverError(ipcMessage(err, t('video.template_save_failed')));
    }
  };

  const setScriptPrompt = (prompt: string) => {
    setVoiceover((prev) => ({ ...prev, scriptPrompt: prompt }));
  };

  const setNarrationLang = (lang: NarrationLang) => {
    setVoiceover((prev) => ({ ...prev, narrationLang: lang }));
  };

  const setProjectContext = (value: string) => {
    setVoiceover((prev) => ({ ...prev, projectContext: value }));
  };

  /** Passes 2 and 3: tile the script to the picture, then check and rewrite lines before any voice. */
  const polishScript = async (script: VoiceoverScript, lang: NarrationLang): Promise<VoiceoverScript> => {
    const spans = v1ChapterSpans(clipsRef.current, binsRef.current);
    const pictureStart = spans[0]?.startSec ?? 0;
    const pictureEnd = spans.at(-1)?.endSec ?? 0;
    const review = window.api?.reviewScript;
    const spoken = script.segments
      .map((seg) => ({ ...seg, text: segmentSpoken(seg, lang) || seg.brief || '', source: seg }))
      .filter((seg) => seg.text || seg.brief);
    const tiled = coverPictureGaps(
      tileScriptToPicture(spoken, pictureEnd, { split: true }),
      pictureEnd,
      pictureStart,
    );
    const back = (
      rows: typeof tiled,
      texts: string[],
      issues: Map<number, string[]> = new Map(),
    ): VoiceoverScript => ({
      ...script,
      segments: rows.map(({ source, ...row }, index) => {
        const text = texts[index] ?? row.text;
        return {
          ...source,
          start_sec: row.start_sec,
          end_sec: row.end_sec,
          anchor_sec: row.start_sec,
          brief: row.brief,
          text: lang === 'en' ? source.text : text,
          text_en: lang === 'en' ? text : source.text_en,
          audio_path: undefined,
          speech_sec: undefined,
          review_issues: issues.get(index),
        };
      }),
    });
    reviewNoteRef.current = '';
    if (!review) {
      return back(tiled, tiled.map((row) => row.text || row.brief || ''));
    }
    setVoiceoverProgress({
      stage: 'script',
      percent: 45,
      detail: tr(`Проверяю ${tiled.length} реплик: длина под кадр, повторы, обрывы, соответствие экрану…`, `Checking ${tiled.length} lines for timing, repetition, cut-offs, and on-screen match…`),
    });
    try {
      const reviewed = await review({
        segments: tiled.map((row) => ({
          start_sec: row.start_sec,
          end_sec: row.end_sec,
          text: row.text,
          brief: row.brief || '',
          purpose: row.purpose || '',
          visual_summary: row.visual_summary || '',
        })),
        language: lang,
        ollama_model: scriptModel,
        critic: true,
      });
      const { rewritten, critic_flagged: flagged, remaining } = reviewed.report;
      setVoiceoverProgress({
        stage: 'script',
        percent: 52,
        detail: tr(`Проверка: переписано ${rewritten.length}, редактор нашёл ${flagged.length}, осталось с замечаниями ${remaining.length}.`, `Review: ${rewritten.length} rewritten, ${flagged.length} flagged by the editor, ${remaining.length} still have issues.`),
      });
      if (remaining.length) {
        reviewNoteRef.current = tr(`Проверка текста: у ${remaining.length} реплик есть замечания — они отмечены в карточках.`, `Script review: ${remaining.length} lines have issues, marked on their cards.`);
      }
      return back(
        tiled,
        tiled.map((row, index) => reviewed.segments[index]?.text ?? row.text),
        new Map(remaining.map((item) => [item.index, item.issues])),
      );
    } catch (err) {
      reviewNoteRef.current = ipcMessage(err, tr('Проверка текста не выполнилась, озвучено без неё.', 'Script review failed, so the voiceover was made without it.'));
      const plain = coverPictureGaps(
        tileScriptToPicture(spoken, pictureEnd, { split: true }),
        pictureEnd,
        pictureStart,
      );
      return back(plain, plain.map((row) => row.text || row.brief || ''));
    }
  };

  const commitHeardScript = async (script: VoiceoverScript, narrationLang: NarrationLang) => {
    const nextSession = {
      ...voiceoverRef.current,
      script,
      narrationLang,
      status: 'scripted' as const,
    };
    voiceoverRef.current = nextSession;
    setVoiceover(nextSession);
    setClips((prev) => prev.filter((clip) => clip.track !== 'a1'));
    setVoiceoverProgress({
      stage: 'voice',
      percent: 55,
      detail: tr('Те же слова. Говорю выбранным голосом…', 'Same words. Speaking in the chosen voice…'),
    });
    await applyScriptVoiceover();
  };

  const generateScript = async (
    ctxOverride?: VideoAnalysisContext,
    planOverride?: ChapterWindow[],
  ) => {
    const session = voiceoverRef.current;
    const ctx = ctxOverride ?? session.analysis;
    if (!ctx || !window.api?.generateScript) {
      setScriptError(t('video.vo_script_need_analysis'));
      return;
    }
    const chapters = withTranscript(
      planOverride ?? buildChapterPlan(clipsRef.current, binsRef.current, {
        script: session.script,
        brief: filmBrief,
        prompt: session.scriptPrompt,
      }),
      ctx.transcript?.segments ?? [],
    );
    const narrationLang: NarrationLang = i18n.language.toLowerCase().startsWith('en') ? 'en' : 'ru';
    const heard = scriptFromTranscript(ctx.transcript, ctx.duration_sec);
    const stockBrief = isStockBrief(session.scriptPrompt, t('video.vo_script_prompt_placeholder'))
      && isStockBrief(session.projectContext, t('video.pipe_context_placeholder'));
    if (stockBrief && heard) {
      setScriptBusy(true);
      setScriptError(null);
      setVoiceoverProgress({
        stage: 'script',
        percent: 20,
        detail: tr('Беру речь, которая уже есть в ролике…', 'Taking the speech already in the video…'),
      });
      try {
        await commitHeardScript(heard, heard.meta.language === 'en' ? 'en' : narrationLang);
      } catch (err) {
        const msg = ipcMessage(err, t('video.vo_script_fail'));
        setScriptError(msg);
        pushNotice(msg);
      } finally {
        setScriptBusy(false);
      }
      return;
    }
    const chapterNote = chapters.length
      ? narrationLang === 'en'
        ? 'Replace the author narration. One finished thought per shot, about what is visible. A shot longer than 16 seconds still gets one thought of about 16 seconds, not a monologue.'
        : 'Замени авторскую озвучку. Одна законченная мысль на кадр, только по-русски, о том, что видно. Кадр длиннее 16 секунд — всё равно одна мысль примерно на 16 секунд, не монолог.'
      : '';
    setScriptBusy(true);
    setScriptError(null);
    setVoiceoverProgress({
      stage: 'script',
      percent: 18,
      detail: tr('Читаю надписи на кадрах и пишу реплики…', 'Reading on-screen text and writing lines…'),
    });
    try {
      const result = await window.api.generateScript({
        video_context: {
          ...(ctx as unknown as Record<string, unknown>),
          chapters: chaptersPayload(chapters),
        },
        prompt: [session.scriptPrompt, chapterNote].filter(Boolean).join('\n\n'),
        project_context: session.projectContext,
        language: narrationLang,
        target_wpm: 130,
        ollama_model: scriptModel,
      });
      const script = await polishScript({
        segments: result.segments.map((seg) => ({
          ...seg,
          text: narrationLang === 'en' ? '' : seg.text,
          text_en: narrationLang === 'en' ? seg.text : '',
          audio_path: undefined,
          speech_sec: undefined,
        })),
        meta: {
          ...result.meta,
          script_version: Date.now(),
        },
      }, narrationLang);
      const nextSession = {
        ...voiceoverRef.current,
        script,
        narrationLang,
        status: 'scripted' as const,
      };
      voiceoverRef.current = nextSession;
      setVoiceover(nextSession);
      setClips((prev) => prev.filter((clip) => clip.track !== 'a1'));
      setVoiceoverProgress({
        stage: 'voice',
        percent: 55,
        detail: tr('Сценарий записан. Старая дорожка снята, озвучиваю эту версию…', 'Script saved. Old track removed, voicing this version…'),
      });
      await applyScriptVoiceover();
    } catch (err) {
      const msg = ipcMessage(err, t('video.vo_script_fail'));
      const shown = /TimeoutError|aborted due to timeout/i.test(msg)
        ? t('video.job_timeout')
        : /CHAPTER_FIT_EMPTY|CHAPTER_FIT_SHORT/i.test(msg)
          ? t('video.vo_script_fit_empty')
          : /OLLAMA_SCRIPT_FAILED/i.test(msg)
            ? t('video.vo_script_ollama_fail')
            : msg;
      setScriptError(shown);
      pushNotice(shown);
    } finally {
      setScriptBusy(false);
    }
  };

  const replaceOwnNarration = async () => {
    setScriptError(null);
    setVoiceoverError(null);
    setNarrationAlignNote(null);
    setScriptBusy(true);
    setVoiceoverProgress({
      stage: 'script',
      percent: 8,
      detail: t('video.vo_step_listen'),
    });
    try {
      const session = voiceoverRef.current;
      const ctx = session.analysis ?? await analyzeVoiceover(false);
      if (!ctx) return;
      let transcript = ctx.transcript;
      const sourcePath = voiceoverSource?.path || ctx.source_path;
      if (sourcePath && window.api?.transcribeAudio) {
        setVoiceoverProgress({
          stage: 'script',
          percent: 18,
          detail: t('video.vo_step_listen_fine'),
        });
        try {
          const fresh = await window.api.transcribeAudio({
            path: sourcePath,
            language: 'auto',
            model_size: 'medium',
          });
          if (fresh.full_text?.trim()) transcript = fresh;
        } catch {
          /* The transcript already on the film is the fallback. */
        }
      }
      const narrationLang: NarrationLang = transcript?.language?.toLowerCase().startsWith('en') ? 'en' : 'ru';
      const heard = scriptFromTranscript(transcript, ctx.duration_sec);
      if (!heard) {
        const missing = ctx.warnings?.includes('WHISPER_NOT_INSTALLED')
          ? t('video.vo_whisper_missing')
          : t('video.vo_respeak_empty');
        setScriptError(missing);
        pushNotice(missing);
        return;
      }
      const nextAnalysis = {
        ...ctx,
        transcript: {
          language: transcript?.language || ctx.transcript?.language || narrationLang,
          full_text: transcript?.full_text
            || heard.segments.map((seg) => segmentSpoken(seg, narrationLang)).join(' '),
          segments: transcript?.segments?.length
            ? transcript.segments
            : heard.segments.map((seg) => ({
              start: seg.start_sec,
              end: seg.end_sec,
              text: segmentSpoken(seg, narrationLang),
            })),
        },
      };
      setVoiceoverProgress({
        stage: 'script',
        percent: 32,
        detail: t('video.vo_step_text'),
      });
      const drafted = {
        ...voiceoverRef.current,
        analysis: nextAnalysis,
        script: heard,
        narrationLang,
        status: 'scripted' as const,
      };
      voiceoverRef.current = drafted;
      setVoiceover(drafted);
      setNarrationAlignNote(t('video.vo_step_text_ready', {
        words: countWords(heard.segments.map((seg) => segmentSpoken(seg, narrationLang)).join(' ')),
        duration: formatClock(ctx.duration_sec),
      }));
      setVoiceoverProgress({
        stage: 'voice',
        percent: 40,
        detail: t('video.vo_step_speak'),
      });
      await commitHeardScript(heard, narrationLang);
    } catch (err) {
      const msg = ipcMessage(err, t('video.vo_voice_apply_fail'));
      setScriptError(msg);
      pushNotice(msg);
    } finally {
      setScriptBusy(false);
    }
  };

  const stretchAndRespeak = async (targetSec: number) => {
    const target = Math.round(Math.max(0.8, Math.min(120, targetSec)) * 10) / 10;
    setScriptError(null);
    setVoiceoverError(null);
    setNarrationAlignNote(null);
    setScriptBusy(true);
    setVoiceoverProgress({
      stage: 'script',
      percent: 6,
      detail: t('video.vo_stretch_busy', { sec: target.toFixed(0) }),
    });
    try {
      const hostClip = clipsRef.current
        .filter((clip) => clip.track === 'v1')
        .sort((a, b) => a.startSec - b.startSec)[0];
      const hostBin = hostClip?.binId
        ? binsRef.current.find((bin) => bin.id === hostClip.binId)
        : null;
      const masterPath = pictureMaster?.path
        || hostBin?.path
        || voiceoverSource?.path
        || voiceoverRef.current.sourcePath;
      if (!masterPath || !window.api?.stretchVideo) {
        throw new Error(t('video.vo_stretch_fail'));
      }
      if (!pictureMaster && voiceoverSource?.durationSec) {
        setPictureMaster({ path: masterPath, durationSec: voiceoverSource.durationSec });
      }

      const stretched = await window.api.stretchVideo({
        path: masterPath,
        target_sec: target,
        output_name: `stretch-${Date.now()}-${target.toFixed(0)}s`,
      });
      const nextPath = stretched.file_path || masterPath;
      const nextDur = Math.max(0.5, stretched.duration_sec || target);
      const remembered = (await window.api.rememberDroppedMedia?.(nextPath)) ?? nextPath;
      const nextBin: BinItem = {
        id: newId('bin'),
        kind: 'video',
        path: remembered,
        name: tr(`${fileName(masterPath).replace(/\.[^.]+$/, '')} · ${nextDur.toFixed(0)}с`, `${fileName(masterPath).replace(/\.[^.]+$/, '')} · ${nextDur.toFixed(0)}s`),
        durationSec: nextDur,
        inSec: 0,
        outSec: nextDur,
        durationKnown: true,
      };
      pushHistory();
      setBins((prev) => [...prev.filter((bin) => bin.path !== remembered), nextBin]);
      setClips((prev) => {
        const withoutV1 = prev.filter((clip) => clip.track !== 'v1');
        const v1: TimelineClip = {
          id: hostClip?.id ?? newId('clip'),
          binId: nextBin.id,
          track: 'v1',
          startSec: hostClip?.startSec ?? 0,
          durationSec: nextDur,
          sourceInSec: 0,
          label: nextBin.name,
          autoLength: true,
          muted: hostClip?.muted ?? exportSettings.audioPolicy === 'replace',
        };
        return [v1, ...withoutV1.filter((clip) => clip.track !== 'a1')];
      });
      setNarrationAlignNote(t('video.vo_stretch_ready', {
        from: (pictureMaster?.durationSec || stretched.source_sec || nextDur).toFixed(1),
        to: nextDur.toFixed(1),
      }));

      const session = voiceoverRef.current;
      const hasLines = Boolean(session.script?.segments.some((seg) => (
        (seg.text || seg.text_en || '').trim()
      )));
      if (hasLines && session.script) {
        const lang: NarrationLang = session.narrationLang === 'en' ? 'en' : 'ru';
        const fittedScript: VoiceoverScript = {
          ...session.script,
          segments: session.script.segments.map((seg, index, all) => (
            index === all.length - 1 || all.length === 1
              ? { ...seg, start_sec: 0, end_sec: nextDur }
              : seg
          )),
          meta: {
            ...session.script.meta,
            provider: session.script.meta.provider || 'transcript',
            script_version: Date.now(),
          },
        };
        const nextSession = {
          ...session,
          sourcePath: remembered,
          sourceBinId: nextBin.id,
          script: fittedScript,
          status: 'scripted' as const,
        };
        voiceoverRef.current = nextSession;
        setVoiceover(nextSession);
        setVoiceoverProgress({
          stage: 'voice',
          percent: 45,
          detail: t('video.vo_step_speak'),
        });
        await commitHeardScript(fittedScript, lang);
      } else {
        voiceoverRef.current = {
          ...session,
          sourcePath: remembered,
          sourceBinId: nextBin.id,
        };
        setVoiceover((prev) => ({
          ...prev,
          sourcePath: remembered,
          sourceBinId: nextBin.id,
        }));
        await replaceOwnNarration();
      }
    } catch (err) {
      const msg = ipcMessage(err, t('video.vo_stretch_fail'));
      setScriptError(msg);
      pushNotice(msg);
    } finally {
      setScriptBusy(false);
    }
  };

  const loadMarketplacePack = () => {
    const seeded = marketplaceVoiceoverSession();
    setVoiceover((prev) => ({
      ...prev,
      projectContext: seeded.projectContext,
      scriptPrompt: seeded.scriptPrompt,
      script: seeded.script,
      status: 'scripted',
    }));
    setScriptError(null);
  };

  const updateScriptSegment = (
    index: number,
    patch: Partial<{
      text: string;
      start_sec: number;
      end_sec: number;
      role: string;
      speech_sec: number;
      speech_tempo: number;
      review_issues: string[] | undefined;
    }>,
  ) => {
    setVoiceover((prev) => {
      if (!prev.script) return prev;
      const segments = prev.script.segments.map((seg, i) => {
        if (i !== index) return seg;
        const next = { ...seg, ...patch };
        const textChanged = 'text' in patch && patch.text !== undefined && patch.text !== seg.text;
        const englishChanged = 'text_en' in patch && patch.text_en !== undefined && patch.text_en !== seg.text_en;
        if (textChanged || englishChanged) {
          delete next.speech_sec;
          delete next.speech_tempo;
        }
        return next;
      });
      return {
        ...prev,
        script: { ...prev.script, segments },
        status: 'scripted',
      };
    });
  };

  const applyScriptVoiceover = async () => {
    const script = voiceoverRef.current.script;
    if (!script?.segments.length) {
      setVoiceoverApplyError(t('video.vo_voice_need_script'));
      return;
    }
    if (!ttsReady || !window.api?.synthesizeVoice) {
      if (!voiceEngineReady) {
        setVoiceoverApplyError(t('video.vo_voice_need_engine'));
      } else if (!voiceHasSample) {
        setVoiceoverApplyError(t('video.vo_voice_need_sample'));
      } else {
        setVoiceoverApplyError(t('video.vo_voice_need_tts'));
      }
      return;
    }
    const narrationLang: NarrationLang = voiceoverRef.current.narrationLang === 'en' ? 'en' : 'ru';
    if (!script.segments.some((seg) => segmentSpoken(seg, narrationLang))) {
      setVoiceoverApplyError(t('video.vo_voice_need_text'));
      return;
    }

    setVoiceoverApplyBusy(true);
    setVoiceoverApplyError(null);
    const replaceSourceAudio = exportSettings.audioPolicy === 'replace';
    const retiredNarrationBins = new Set(
      clipsRef.current.filter((clip) => clip.track === 'a1' && clip.binId).map((clip) => clip.binId as string),
    );
    setBins((prev) => prev.filter((bin) => !retiredNarrationBins.has(bin.id) && !isNarrationRender(bin)));
    setClips((prev) => prev
      .filter((c) => c.track !== 'a1')
      .map((c) => (
        c.track === 'v1' && replaceSourceAudio ? { ...c, muted: true } : c
      )));

    if (voiceoverApplyPollRef.current) clearInterval(voiceoverApplyPollRef.current);
    voiceoverApplyPollRef.current = setInterval(() => {
      void window.api?.getVoiceTtsProgress?.().then((p) => {
        if (!p) return;
        setVoiceoverApplyProgress((prev) => ({
          ...prev,
          detail: p.detail || p.stage || prev.detail,
        }));
      }).catch(() => {
        /* ignore */
      });
    }, 600);

    try {
      const hostClip = clipsRef.current
        .filter((clip) => clip.track === 'v1' && (!voiceover.sourceBinId || clip.binId === voiceover.sourceBinId))
        .sort((a, b) => a.startSec - b.startSec)[0];
      const timelineOffset = hostClip ? Math.max(0, hostClip.startSec - hostClip.sourceInSec) : 0;
      const parts: Array<{ file_path: string; start_sec: number; max_duration_sec?: number }> = [];
      const partLines: Array<{ text: string; scriptIndex: number; start: number; end: number }> = [];
      const pictureNow = v1ChapterSpans(clipsRef.current, binsRef.current);
      const pictureStart = pictureNow[0]?.startSec ?? 0;
      const pictureEnd = pictureNow.at(-1)?.endSec ?? 0;
      // Old scripts may still leave a leading hole. Cover it and fill text before TTS.
      const gapProbe = coverPictureGaps(
        script.segments.map((seg) => ({
          start_sec: seg.start_sec,
          end_sec: seg.end_sec,
          text: segmentSpoken(seg, narrationLang),
          brief: seg.brief || seg.visual_summary || '',
        })),
        pictureEnd,
        pictureStart,
      );
      let workingScript = script;
      const directKnownScript = script.meta.provider === 'transcript'
        || script.meta.provider === 'known_line';
      if (
        !directKnownScript
        && (
          gapProbe.length !== script.segments.length
          || gapProbe.some((row) => !row.text.trim())
        )
      ) {
        setVoiceoverApplyProgress({
          current: 0,
          total: 1,
          detail: tr('Закрываю простой в начале картинки и дыры на шкале…', 'Closing idle time at the start and gaps on the timeline…'),
        });
        workingScript = await polishScript(script, narrationLang);
        setVoiceover((prev) => ({ ...prev, script: workingScript }));
      }
      const voicedSegments = workingScript.segments
        .map((seg, scriptIndex) => ({ seg, scriptIndex }))
        .filter(({ seg }) => segmentSpoken(seg, narrationLang));
      if (!voicedSegments.length) {
        setVoiceoverApplyError(t('video.vo_voice_need_text'));
        return;
      }
      if (directKnownScript && window.api.synthesizeVoiceBatch) {
        const ttsLanguage = narrationLang === 'en' ? 'en' : 'ru';
        const heardLang = (script.meta.language || '').toLowerCase();
        const heardText = voicedSegments.map(({ seg }) => segmentSpoken(seg, narrationLang)).join(' ');
        const foreignCyrillic = /[іїєґІЇЄҐ]/.test(heardText);
        const pictureSpan = Math.max(
          0.8,
          (pictureEnd > pictureStart ? pictureEnd - pictureStart : 0)
            || voiceoverSource?.durationSec
            || script.segments.reduce((max, seg) => Math.max(max, seg.end_sec), 0),
        );
        const singleTake = voicedSegments.length === 1;
        setVoiceoverApplyProgress({
          current: 0,
          total: voicedSegments.length,
          detail: t('video.vo_step_speak'),
        });
        const batch = await window.api.synthesizeVoiceBatch({
          items: voicedSegments.map(({ seg }, index) => ({
            index,
            text: segmentSpoken(seg, narrationLang),
          })),
          language: ttsLanguage,
          skip_prepare: foreignCyrillic || (heardLang !== '' && !heardLang.startsWith('ru') && !heardLang.startsWith('en')),
        });
        const speechUpdates: Array<{
          scriptIndex: number;
          speech_sec: number;
          speech_tempo: number;
          start_sec: number;
          end_sec: number;
          review_issues?: string[];
        }> = [];
        const timingNotes: string[] = [];
        let placed = 0;
        let lipSyncAudioPath: string | null = null;
        for (const row of batch.results) {
          if (row.skipped || !row.file_path) continue;
          const entry = voicedSegments[row.index];
          if (!entry) continue;
          let playPath = row.file_path;
          let speechSec = (await probeDuration(playPath, 'audio')).dur;
          let tempo = 1;
          // One take covers the whole picture from its start. Several takes
          // share the remaining room on V1 so A1 never outruns the video.
          const startAt = singleTake
            ? Math.max(0, timelineOffset)
            : Math.max(0, Math.min(entry.seg.start_sec + timelineOffset, pictureStart + pictureSpan - 0.4));
          const roomEnd = pictureStart + pictureSpan;
          const windowSec = Math.max(0.8, roomEnd - startAt);
          setVoiceoverApplyProgress({
            current: placed + 1,
            total: voicedSegments.length,
            detail: t('video.vo_step_check'),
          });
          if (window.api.fitSpeechDuration) {
            const fitted = await window.api.fitSpeechDuration({
              file_path: playPath,
              target_sec: windowSec,
              match_picture: true,
            });
            playPath = fitted.file_path || playPath;
            speechSec = Math.min(
              windowSec,
              fitted.output_sec || fitted.speech_sec || speechSec,
            );
            tempo = fitted.tempo || 1;
          } else {
            speechSec = Math.min(speechSec, windowSec);
          }
          const plan = speechLockPlan(speechSec, windowSec);
          const spoken = segmentSpoken(entry.seg, narrationLang);
          await ingestAudioPathAt(playPath, startAt, spoken, speechSec);
          if (singleTake) lipSyncAudioPath = playPath;
          speechUpdates.push({
            scriptIndex: entry.scriptIndex,
            speech_sec: speechSec,
            speech_tempo: tempo,
            start_sec: startAt,
            end_sec: startAt + speechSec,
          });
          if (plan === 'keep' || plan === 'pad' || Math.abs(speechSec - windowSec) <= 0.12) {
            timingNotes.push(t('video.vo_timing_ok', {
              speech: speechSec.toFixed(1),
              picture: windowSec.toFixed(1),
            }));
          } else if (tempo > 1.02) {
            timingNotes.push(t('video.vo_timing_tempo', {
              speech: speechSec.toFixed(1),
              picture: windowSec.toFixed(1),
              pct: Math.round((tempo - 1) * 100),
            }));
          } else {
            timingNotes.push(t('video.vo_timing_ok', {
              speech: speechSec.toFixed(1),
              picture: windowSec.toFixed(1),
            }));
          }
          placed += 1;
        }
        if (!placed) throw new Error(t('video.vo_voice_apply_fail'));
        let lipsSynchronized = false;
        if (
          script.meta.provider === 'known_line'
          && lipSyncAudioPath
          && window.api.lipSyncVideo
        ) {
          const sourceBinId = voiceoverRef.current.sourceBinId || hostClip?.binId || null;
          const sourceBin = sourceBinId
            ? binsRef.current.find((bin) => bin.id === sourceBinId)
            : null;
          const sourcePath = sourceBin?.path || voiceoverRef.current.sourcePath;
          if (sourcePath) {
            setVoiceoverApplyProgress({
              current: placed,
              total: placed + 1,
              detail: t('video.vo_step_lips'),
            });
            const synced = await window.api.lipSyncVideo({
              video_path: sourcePath,
              audio_path: lipSyncAudioPath,
              mode: 'auto',
              output_name: `voice-${Date.now()}`,
            });
            if (synced.mode_used === 'neural_local' && synced.file_path) {
              const nextPath = (await window.api.rememberDroppedMedia?.(synced.file_path)) || synced.file_path;
              if (sourceBinId) {
                setBins((prev) => prev.map((bin) => (
                  bin.id === sourceBinId ? { ...bin, path: nextPath } : bin
                )));
              }
              setVoiceover((prev) => ({ ...prev, sourcePath: nextPath }));
              lipsSynchronized = true;
            }
          }
        }
        if (script.meta.provider === 'known_line') {
          timingNotes.push(t(lipsSynchronized ? 'video.vo_lips_synced' : 'video.vo_lips_not_synced'));
        }
        setNarrationAlignNote(timingNotes.join(' '));
        setVoiceover((prev) => {
          if (!prev.script) return { ...prev, status: 'voiced' };
          const nextSegments = prev.script.segments.map((seg, idx) => {
            const row = speechUpdates.find((item) => item.scriptIndex === idx);
            if (!row) return seg;
            return {
              ...seg,
              speech_sec: row.speech_sec,
              speech_tempo: row.speech_tempo,
              start_sec: row.start_sec,
              end_sec: row.end_sec,
              review_issues: row.review_issues,
            };
          });
          return {
            ...prev,
            status: 'voiced',
            script: { ...prev.script, segments: nextSegments },
          };
        });
        setVoiceoverApplyProgress({
          current: placed,
          total: placed,
          detail: t('video.vo_voice_apply_done'),
        });
        seekTo(0);
        return;
      }
      // The script is already one line per window. Voicing never reassigns text between windows.
      const windows = abutSlots(voicedSegments.map(({ seg }) => ({
        startSec: seg.start_sec,
        endSec: Math.max(seg.end_sec, seg.start_sec + 0.4),
      })));
      const linesToSpeak = voicedSegments.map(({ seg, scriptIndex }, index) => {
        const window = windows[index];
        const isLast = index === voicedSegments.length - 1;
        const end = isLast && pictureEnd > window.endSec && pictureEnd - window.endSec < 18
          ? pictureEnd
          : window.endSec;
        return {
          text: withoutSpokenStutter(segmentSpoken(seg, narrationLang)),
          scriptIndex,
          start: window.startSec,
          end,
        };
      });

      if (window.api.synthesizeVoiceBatch) {
        // One worker process for all segments: XTTS keeps a single speaker
        // conditioning + seed, so the cloned voice does not drift between them.
        setVoiceoverApplyProgress({
          current: 0,
          total: linesToSpeak.length,
          detail: t('video.vo_voice_batch_start'),
        });
        const batch = await window.api.synthesizeVoiceBatch({
          items: linesToSpeak.map((line, i) => ({ index: i, text: line.text })),
          language: narrationLang,
        });
        for (const row of batch.results) {
          if (row.skipped) continue;
          const entry = linesToSpeak[row.index];
          if (!entry) continue;
          partLines.push(entry);
          parts.push({
            file_path: row.file_path,
            start_sec: entry.start + timelineOffset,
            max_duration_sec: Math.max(0.5, entry.end - entry.start),
          });
        }
      } else {
        for (let i = 0; i < linesToSpeak.length; i += 1) {
          const line = linesToSpeak[i];
          const spoken = line.text;
          setVoiceoverApplyProgress({
            current: i + 1,
            total: linesToSpeak.length,
            detail: t('video.vo_voice_segment', { n: i + 1, time: formatClock(line.start) }),
          });
          let preparedText: string | undefined;
          if (window.api.prepareVoiceText) {
            const prep = await window.api.prepareVoiceText({ text: spoken });
            preparedText = prep.spoken;
          }
          const result = await window.api.synthesizeVoice({
            text: spoken,
            prepared_text: preparedText,
            language: narrationLang,
          });
          partLines.push(line);
          parts.push({
            file_path: result.file_path,
            start_sec: line.start + timelineOffset,
            max_duration_sec: Math.max(0.5, line.end - line.start),
          });
        }
      }
      const speechUpdates: Array<{
        scriptIndex: number;
        speech_sec: number;
        speech_tempo: number;
        text: string;
        audio_path: string;
        start_sec: number;
        end_sec: number;
      }> = [];

      const rows = parts.map((part, index) => {
        const line = partLines[index];
        return { part, scriptIndex: line.scriptIndex, line };
      });
      const pictureChapters = pictureNow;
      const slots = rows.map((row) => ({ startSec: row.line.start, endSec: row.line.end }));
      const lockNotes: string[] = reviewNoteRef.current ? [reviewNoteRef.current] : [];
      reviewNoteRef.current = '';
      let previousTitle = '';
      let whisperOff = false;
      const heardShare = async (path: string, text: string): Promise<number | null> => {
        if (whisperOff || !window.api?.transcribeAudio) return null;
        try {
          const heard = await window.api.transcribeAudio({ path, language: narrationLang });
          if ((heard.warnings ?? []).some((warning) => /WHISPER/.test(warning))) {
            whisperOff = true;
            return null;
          }
          return spokenOverlap(text, heard.full_text || '');
        } catch {
          whisperOff = true;
          return null;
        }
      };
      const lockFile = async (
        filePath: string,
        text: string,
        windowSec: number,
        purpose: string,
        visual: string,
        already: string,
      ) => {
        let path = filePath;
        let spoken = text;
        let dur = (await probeDuration(path, 'audio')).dur;
        let heard = await heardShare(path, spoken);
        if (heard != null && heard < 0.7 && window.api?.synthesizeVoice) {
          setVoiceoverApplyProgress({
            current: 0,
            total: rows.length,
            detail: tr('Проверка звука: синтез исказил текст, озвучиваю реплику заново…', 'Audio check: synthesis distorted the text, voicing the line again…'),
          });
          const again = await window.api.synthesizeVoice({ text: spoken, language: narrationLang });
          const second = await heardShare(again.file_path, spoken);
          if (second != null && second > heard) {
            path = again.file_path;
            heard = second;
            dur = (await probeDuration(path, 'audio')).dur;
          }
        }
        const needWords = Math.max(8, Math.round((windowSec * 130) / 60));
        for (
          let attempt = 0;
          attempt < 3
          && (dur < windowSec * 0.9 || countWords(spoken) < needWords * 0.75)
          && window.api?.expandScript
          && window.api.synthesizeVoice;
          attempt += 1
        ) {
          setVoiceoverApplyProgress({
            current: 0,
            total: rows.length,
            detail: tr(`Речь короче кадра, дописываю текст (${attempt + 1}/3)…`, `Speech is shorter than the shot, expanding the text (${attempt + 1}/3)…`),
          });
          const expanded = await window.api.expandScript({
            text: spoken,
            brief: [visual, spoken].filter(Boolean).join('. '),
            target_sec: windowSec,
            measured_sec: dur,
            language: narrationLang,
            seen: visual,
            already,
          });
          const nextText = preferSpokenLine(spoken, expanded.text);
          if (nextText !== spoken && countWords(nextText) > countWords(spoken)) {
            const again = await window.api.synthesizeVoice({ text: nextText, language: narrationLang });
            path = again.file_path;
            spoken = nextText;
            dur = (await probeDuration(path, 'audio')).dur;
          } else {
            break;
          }
        }
        if (dur > windowSec * 1.08 && window.api?.shortenScript && window.api.synthesizeVoice) {
          setVoiceoverApplyProgress({
            current: 0,
            total: rows.length,
            detail: tr('Реплика длиннее кадра, укорачиваю текст…', 'The line is longer than the shot, shortening the text…'),
          });
          const shortened = await window.api.shortenScript({
            text: spoken,
            target_sec: Math.min(240, Math.max(0.8, windowSec * 0.92)),
            language: narrationLang,
            visual_summary: visual,
            purpose,
          });
          const nextText = shortened.text?.trim();
          if (nextText && nextText !== spoken) {
            const again = await window.api.synthesizeVoice({ text: nextText, language: narrationLang });
            path = again.file_path;
            spoken = nextText;
            dur = (await probeDuration(path, 'audio')).dur;
          }
        }
        const stillLong = dur > windowSec * 1.08;
        if (window.api?.fitSpeechDuration) {
          const fitted = await window.api.fitSpeechDuration({
            file_path: path,
            target_sec: windowSec,
            force: stillLong,
            fill_window: true,
          });
          const playSec = fitted.output_sec || dur;
          return {
            filePath: fitted.file_path || path,
            text: spoken,
            speechSec: fitted.speech_sec || dur,
            playSec,
            tempo: fitted.tempo || 1,
            needsExpand: Boolean(fitted.needs_expand),
            needsShorten: Boolean(fitted.needs_shorten),
            heard,
          };
        }
        return {
          filePath: path,
          text: spoken,
          speechSec: dur,
          playSec: Math.min(dur, windowSec),
          tempo: 1,
          needsExpand: dur < windowSec * 0.9,
          needsShorten: dur > windowSec * 1.08,
          heard,
        };
      };
      for (let i = 0; i < rows.length; i += 1) {
        const row = rows[i];
        const { part, scriptIndex } = row;
        const entry = voicedSegments.find((item) => item.scriptIndex === scriptIndex);
        const slot = slots[i];
        if (!entry || !slot) continue;
        setVoiceoverApplyProgress({
          current: i + 1,
          total: rows.length,
          detail: t('video.vo_voice_segment', { n: i + 1, time: formatClock(slot.startSec) }),
        });
        const spoken = row.line?.text || segmentSpoken(entry.seg, narrationLang);
        const windowSec = Math.max(0.4, slot.endSec - slot.startSec);
        const locked = await lockFile(
          part.file_path,
          spoken,
          windowSec,
          entry.seg.purpose || '',
          entry.seg.visual_summary || '',
          speechUpdates.slice(-3).map((item) => item.text).join(' '),
        );
        if (locked.heard != null && locked.heard < 0.7) {
          lockNotes.push(tr(`Реплика ${i + 1}: в звуке слышно ${Math.round(locked.heard * 100)}% текста, прослушайте её.`, `Line ${i + 1}: ${Math.round(locked.heard * 100)}% of the text is audible. Listen to it.`));
        }
        if (locked.speechSec > windowSec + 0.4) {
          lockNotes.push(tr(`Реплика ${i + 1} укорочена под кадр ${windowSec.toFixed(1)} с.`, `Line ${i + 1} was shortened to fit the ${windowSec.toFixed(1)}s shot.`));
        }
        const start = Math.round(slot.startSec * 100) / 100;
        const playSec = Math.max(0.4, windowSec);
        const end = Math.round((start + playSec) * 100) / 100;
        if (locked.needsExpand || locked.speechSec < windowSec * 0.9) {
          lockNotes.push(
            tr(`Реплика ${i + 1}: речь ${locked.speechSec.toFixed(1)} с на окно ${windowSec.toFixed(1)} с — текст нужно дополнить.`, `Line ${i + 1}: ${locked.speechSec.toFixed(1)}s of speech in a ${windowSec.toFixed(1)}s window. Add more text.`),
          );
        }
        if (locked.needsShorten) {
          lockNotes.push(tr(`Реплика ${i + 1} всё ещё длиннее своего окна.`, `Line ${i + 1} is still longer than its window.`));
        }
        speechUpdates.push({
          scriptIndex,
          speech_sec: locked.speechSec,
          speech_tempo: locked.tempo,
          text: locked.text,
          audio_path: locked.filePath,
          start_sec: start,
          end_sec: end,
        });
        previousTitle = narrationClipTitle(locked.text, previousTitle);
        await ingestAudioPathAt(locked.filePath, start, previousTitle, playSec);
      }
      const v1End = pictureChapters.at(-1)?.endSec ?? 0;
      const voicedEnd = speechUpdates.at(-1)?.end_sec ?? 0;
      if (v1End - voicedEnd > 1.2) {
        lockNotes.push(tr(`Озвучка заканчивается на ${formatClock(voicedEnd)}, а видео — на ${formatClock(v1End)}.`, `The voiceover ends at ${formatClock(voicedEnd)}, but the video ends at ${formatClock(v1End)}.`));
      }
      setNarrationAlignNote(
        lockNotes.join(' ')
        || tr('Реплики стоят на своих главах; длина подогнана под кадр без тишины внутри блока.', 'Lines sit on their chapters, fitted to each shot without silence inside the block.'),
      );
      if (!parts.length) {
        throw new Error(t('video.vo_voice_apply_fail'));
      }
      if (speechUpdates.length) {
        setVoiceover((prev) => {
          if (!prev.script) return prev;
          const nextSegments = prev.script.segments.flatMap((seg, idx) => {
            const row = speechUpdates.find((item) => item.scriptIndex === idx);
            if (!row) return seg.text.trim() ? [seg] : [];
            return [{
              ...seg,
              text: narrationLang === 'en' ? seg.text : row.text,
              text_en: narrationLang === 'en' ? row.text : seg.text_en,
              start_sec: row.start_sec,
              end_sec: row.end_sec,
              anchor_sec: row.start_sec,
              speech_sec: row.speech_sec,
              speech_tempo: row.speech_tempo,
              audio_path: row.audio_path,
            }];
          });
          return { ...prev, script: { ...prev.script, segments: nextSegments } };
        });
      }
      setVoiceover((prev) => ({ ...prev, status: 'voiced' }));
      setVoiceoverApplyProgress({
        current: voicedSegments.length,
        total: voicedSegments.length,
        detail: t('video.vo_voice_apply_done'),
      });
      seekTo(playheadRef.current);
    } catch (err) {
      setVoiceoverApplyError(ipcMessage(err, t('video.vo_voice_apply_fail')));
    } finally {
      if (voiceoverApplyPollRef.current) {
        clearInterval(voiceoverApplyPollRef.current);
        voiceoverApplyPollRef.current = null;
      }
      setVoiceoverApplyBusy(false);
      await refreshVoiceTools();
    }
  };

  const alignNarrationToPicture = async () => {
    const narrationLang: NarrationLang = voiceoverRef.current.narrationLang === 'en' ? 'en' : 'ru';
    const chapters = v1ChapterSpans(clipsRef.current, binsRef.current);
    const audio = clipsRef.current
      .filter((clip) => clip.track === 'a1')
      .sort((a, b) => a.startSec - b.startSec || a.id.localeCompare(b.id));
    if (audio.length < 1 || chapters.length < 1) {
      setNarrationAlignNote(tr('Нужны главы на V1 и клипы на A1.', 'Chapters on V1 and clips on A1 are required.'));
      return;
    }
    const bins = binsRef.current;
    setVoiceoverApplyBusy(true);
    setVoiceoverApplyError(null);
    try {
      const rows: Array<{ label: string; filePath: string; dur: number }> = [];
      for (let i = 0; i < audio.length; i += 1) {
        const clip = audio[i];
        const bin = bins.find((item) => item.id === clip.binId);
        let filePath = bin?.path || '';
        let dur = clip.durationSec;
        if (filePath && window.api?.fitSpeechDuration) {
          setVoiceoverApplyProgress({
            current: i + 1,
            total: audio.length,
            detail: tr('Убираю краевую тишину без изменения голоса…', 'Trimming edge silence without changing the voice…'),
          });
          const fitted = await window.api.fitSpeechDuration({
            file_path: filePath,
            target_sec: Math.max(0.4, bin?.durationSec || clip.durationSec),
            force: false,
            fill_window: false,
          });
          filePath = fitted.file_path || filePath;
          dur = fitted.output_sec || fitted.speech_sec || dur;
        } else if (bin && bin.durationSec > 0.2) {
          dur = Math.min(dur, bin.durationSec);
        }
        rows.push({
          label: clip.label || 'Body',
          filePath,
          dur: Math.max(0.4, dur),
        });
      }
      const origin = chapters[0]?.startSec ?? audio[0].startSec;
      const starts = contiguousNarrationStarts(rows.map((row) => row.dur), origin);
      pushHistory();
      setClips((prev) => prev.filter((clip) => clip.track !== 'a1'));
      for (let i = 0; i < rows.length; i += 1) {
        const row = rows[i];
        if (!row.filePath) continue;
        await ingestAudioPathAt(row.filePath, starts[i] ?? origin, row.label, row.dur);
      }
      setVoiceover((prev) => {
        if (!prev.script) return prev;
        let cursor = 0;
        return {
          ...prev,
          script: {
            ...prev.script,
            segments: prev.script.segments.map((seg) => {
              if (!segmentSpoken(seg, narrationLang)) return seg;
              const row = rows[cursor];
              const start = starts[cursor];
              cursor += 1;
              if (!row || start == null) return seg;
              return {
                ...seg,
                start_sec: start,
                end_sec: Math.round((start + row.dur) * 100) / 100,
                anchor_sec: start,
              };
            }),
          },
        };
      });
      setNarrationAlignNote(
        tr('Клипы A1 собраны без пауз и без замедления голоса. Для точной синхронизации с главами перегенерируйте текст по длине окон.', 'A1 clips are joined without pauses or slowing the voice. For exact sync with chapters, regenerate the script to fit the windows.'),
      );
    } catch (err) {
      setVoiceoverApplyError(ipcMessage(err, tr('Не удалось собрать A1 без пауз', 'Could not join A1 without pauses')));
    } finally {
      setVoiceoverApplyBusy(false);
    }
  };

  const regenerateVoiceSegment = async (index: number) => {
    const script = voiceoverRef.current.script;
    const narrationLang: NarrationLang = voiceoverRef.current.narrationLang === 'en' ? 'en' : 'ru';
    const segment = script?.segments[index];
    const spoken = segment ? segmentSpoken(segment, narrationLang) : '';
    if (!script || !segment || !spoken || !window.api?.synthesizeVoice) return;
    setVoiceoverApplyBusy(true);
    setVoiceoverApplyError(null);
    setVoiceoverApplyProgress({ current: 1, total: 1, detail: tr(`Озвучиваем сегмент ${index + 1}…`, `Voicing segment ${index + 1}…`) });
    try {
      const result = await window.api.synthesizeVoice({ text: spoken, language: narrationLang });
      const chapters = v1ChapterSpans(clipsRef.current, binsRef.current);
      const spokenRows = script.segments
        .map((seg, segIndex) => ({ seg, segIndex }))
        .filter((row) => segmentSpoken(row.seg, narrationLang));
      const voiceIndex = spokenRows.findIndex((row) => row.segIndex === index);
      const slot = abutSlots(pictureSlots(chapters, spokenRows.length))[voiceIndex];
      const windowSec = slot
        ? Math.max(0.4, slot.endSec - slot.startSec)
        : Math.max(0.4, segment.end_sec - segment.start_sec);
      let filePath = result.file_path;
      let nextText = spoken;
      let measured = await probeDuration(filePath, 'audio');
      for (
        let attempt = 0;
        attempt < 3
        && measured.dur < windowSec * 0.9
        && window.api.expandScript;
        attempt += 1
      ) {
        const expanded = await window.api.expandScript({
          text: nextText,
          brief: [segment.purpose || '', nextText].filter(Boolean).join('. '),
          target_sec: windowSec,
          measured_sec: measured.dur,
          language: narrationLang,
          seen: segment.visual_summary || '',
        });
        const rewritten = preferSpokenLine(nextText, expanded.text);
        if (!rewritten || rewritten === nextText || countWords(rewritten) <= countWords(nextText)) break;
        const again = await window.api.synthesizeVoice({ text: rewritten, language: narrationLang });
        nextText = rewritten;
        filePath = again.file_path;
        measured = await probeDuration(filePath, 'audio');
      }
      let playSec = measured.dur;
      let tempo = 1;
      if (window.api.fitSpeechDuration) {
        const fitted = await window.api.fitSpeechDuration({
          file_path: filePath,
          target_sec: windowSec,
          force: false,
          fill_window: true,
        });
        filePath = fitted.file_path || filePath;
        playSec = fitted.output_sec || measured.dur;
        tempo = fitted.tempo || 1;
        measured = { dur: fitted.speech_sec || measured.dur, known: true };
      }
      const start = slot?.startSec ?? segment.start_sec;
      const end = Math.round((start + playSec) * 100) / 100;
      const timelineAt = segment.start_sec + scriptTimelineOffset();
      const nextSegments = script.segments.map((item, itemIndex) => (
        itemIndex === index
          ? {
              ...item,
              text: narrationLang === 'en' ? item.text : nextText,
              text_en: narrationLang === 'en' ? nextText : item.text_en,
              audio_path: filePath,
              speech_sec: measured.dur,
              speech_tempo: tempo,
              start_sec: start,
              anchor_sec: start,
              end_sec: end,
            }
          : item
      ));
      setVoiceover((prev) => ({
        ...prev,
        status: 'voiced',
        script: prev.script ? { ...prev.script, segments: nextSegments } : prev.script,
      }));

      await ingestAudioPathAt(filePath, start, narrationClipTitle(nextText), playSec, {
        replaceStart: timelineAt,
      });
      setVoiceoverApplyProgress({ current: 1, total: 1, detail: tr('Сегмент обновлён', 'Segment updated') });
    } catch (err) {
      setVoiceoverApplyError(ipcMessage(err, tr('Не удалось обновить сегмент озвучки', 'Could not update the voiceover segment')));
    } finally {
      setVoiceoverApplyBusy(false);
    }
  };

  const scriptTimelineOffset = () => {
    const sourceId = voiceoverRef.current.sourceBinId;
    const host = clipsRef.current
      .filter((clip) => clip.track === 'v1' && (!sourceId || clip.binId === sourceId))
      .sort((a, b) => a.startSec - b.startSec)[0];
    return host ? Math.max(0, host.startSec - host.sourceInSec) : 0;
  };

  const createCaptionsFromScript = () => {
    const script = voiceoverRef.current.script;
    if (!script?.segments.length) return;
    pushHistory();
    const captions = captionClipsFromScript(
      script,
      scriptTimelineOffset(),
      voiceoverRef.current.narrationLang === 'en' ? 'en' : 'ru',
    );
    setTrackLayout((layout) => ensureTrackVisible(layout, 't1'));
    setClips((prev) => [
      ...prev.filter((clip) => !(clip.track === 't1' && clip.id.startsWith('caption-'))),
      ...captions,
    ]);
  };

  const exportSubtitles = async () => {
    const script = voiceoverRef.current.script;
    if (!script?.segments.length || !window.api?.saveSubtitles) return;
    try {
      await window.api.saveSubtitles({
        content: scriptToSrt(
          script,
          scriptTimelineOffset(),
          voiceoverRef.current.narrationLang === 'en' ? 'en' : 'ru',
        ),
        defaultName: `${(scopeName || 'film').replace(/[^\p{L}\p{N}_-]+/gu, '-')}.srt`,
      });
    } catch (err) {
      setVoiceoverApplyError(ipcMessage(err, tr('Не удалось сохранить субтитры', 'Could not save subtitles')));
    }
  };

  const [extractAudioBusy, setExtractAudioBusy] = useState(false);
  const [extractAudioError, setExtractAudioError] = useState<string | null>(null);

  const callouts = voiceover.callouts ?? [];

  const addCallout = (params: Partial<Callout> & { targetX: number; targetY: number }): Callout => {
    pushHistory();
    const item = newCallout({
      startSec: params.startSec ?? playhead,
      endSec: params.endSec ?? (params.startSec ?? playhead) + 3,
      ...params,
    });
    setVoiceover((prev) => ({
      ...prev,
      callouts: [...(prev.callouts ?? []), item],
    }));
    setSelectedCallout(item.id);
    setSelectedClip(null);
    return item;
  };

  const updateCallout = (id: string, patch: Partial<Callout>, history = true) => {
    const keys = Object.keys(patch);
    const structural = keys.some((k) => (
      k === 'startSec' || k === 'endSec' || k === 'targetX' || k === 'targetY'
      || k === 'boxX' || k === 'boxY' || k === 'boxW' || k === 'boxH'
      || k === 'type' || k === 'size' || k === 'animationIn' || k === 'animationOut'
      || k === 'anchor' || k === 'stickerUrl' || k === 'stickerScale' || k === 'color'
    ));
    const styleOrDelete = keys.some((k) => (
      k === 'theme' || k === 'shape' || k === 'arrowStyle' || k === 'pulse' || k === 'title'
      || k === 'fill' || k === 'color' || k === 'textColor'
    ));
    if (history && (structural || styleOrDelete || keys.length === 0)) pushHistory();
    setVoiceover((prev) => ({
      ...prev,
      callouts: (prev.callouts ?? []).map((c) => (c.id === id ? { ...c, ...patch } : c)),
    }));
  };

  const removeCallout = (id: string) => {
    pushHistory();
    setVoiceover((prev) => ({
      ...prev,
      callouts: (prev.callouts ?? []).filter((c) => c.id !== id),
    }));
    if (selectedCallout === id) setSelectedCallout(null);
  };

  const extractAudioTrack = async (mode: 'both' | 'audio_only' | 'mute_video') => {
    const srcPath = voiceoverSource?.path;
    if (!srcPath || !window.api?.extractAudioFromVideo) {
      setExtractAudioError(t('video.extract_audio_no_source'));
      return;
    }
    setExtractAudioBusy(true);
    setExtractAudioError(null);
    try {
      const res = await window.api.extractAudioFromVideo({
        video_path: srcPath,
        mode,
      });
      if (res.audio_path) {
        const { dur, known } = await probeDuration(res.audio_path, 'audio');
        const audioBinId = newId('bin');
        const audioBin: BinItem = {
          id: audioBinId,
          kind: 'audio',
          path: res.audio_path,
          name: fileName(res.audio_path),
          durationSec: dur || res.duration_sec || 10,
          inSec: 0,
          outSec: dur || res.duration_sec || 10,
          durationKnown: known,
        };
        setBins((prev) => [...prev, audioBin]);
        setTrackLayout((layout) => ensureTrackVisible(layout, 'a2'));
        const audioClip: TimelineClip = {
          id: newId('clip'),
          binId: audioBinId,
          track: 'a2',
          startSec: 0,
          durationSec: audioBin.durationSec,
          sourceInSec: 0,
          label: audioBin.name,
          autoLength: true,
        };
        setClips((prev) => [...prev, audioClip]);
      }
      if (mode === 'both' && res.muted_video_path) {
        const { dur, known } = await probeDuration(res.muted_video_path, 'video');
        const mutedBinId = newId('bin');
        const mutedBin: BinItem = {
          id: mutedBinId,
          kind: 'video',
          path: res.muted_video_path,
          name: fileName(res.muted_video_path),
          durationSec: dur,
          inSec: 0,
          outSec: dur,
          durationKnown: known,
        };
        setBins((prev) => [...prev, mutedBin]);
        setClips((prev) => prev.map((c) => {
          if (c.track === 'v1' && (!voiceoverSource.binId || c.binId === voiceoverSource.binId)) {
            return {
              ...c,
              binId: mutedBinId,
              label: mutedBin.name,
            };
          }
          return c;
        }));
      }
    } catch (err) {
      setExtractAudioError(ipcMessage(err, t('video.extract_audio_failed')));
    } finally {
      setExtractAudioBusy(false);
    }
  };

  const placeLibraryAudio = (path: string) => {
    void ingestAudioPath(path).catch((err) => {
      setVoiceError(ipcMessage(err, t('video.dir_voice_fail')));
    });
  };

  const hasTimelineGaps = useMemo(
    () => [...new Set(clips.map((c) => c.track))].some((track) => !track.startsWith('t') && trackHasGap(clips, track)),
    [clips],
  );

  const packGaps = () => {
    setClips((prev) => packAllGaps(prev));
  };

  const addVideoOverlayTrack = () => {
    setTrackLayout((layout) => ({
      ...layout,
      videos: Math.min(layout.videos + 1, 8),
    }));
  };

  const removeEmptyTrack = (track: TrackId) => {
    setTrackLayout((layout) => {
      if (!canRemoveEmptyTrack(track, clipsRef.current, layout)) return layout;
      const n = trackIndex(track);
      if (track.startsWith('v')) return { ...layout, videos: Math.max(1, n - 1) };
      if (track.startsWith('a')) return { ...layout, audios: Math.max(1, n - 1) };
      return { ...layout, titles: Math.max(1, n - 1) };
    });
  };

  const addCaption = () => {
    const text = captionDraft.trim();
    if (!text) return;
    const clip: TimelineClip = {
      id: newId('cap'),
      binId: null,
      track: 't1',
      startSec: playhead,
      durationSec: 3,
      sourceInSec: 0,
      label: text.slice(0, 28),
      text,
    };
    setClips((prev) => [...prev, clip]);
    setCaptionDraft('');
    setSelectedClip(clip.id);
  };

  const removeClip = (id: string) => {
    pushHistory();
    setClips((prev) => prev.filter((c) => c.id !== id));
    if (selectedClip === id) setSelectedClip(null);
  };

  const splitAtPlayhead = () => {
    const at = playheadRef.current;
    const target = selectedClip
      ? clipsRef.current.find((clip) => clip.id === selectedClip)
      : clipAtTime(clipsRef.current, 'v1', at);
    if (!target) return;
    const next = splitClipAt(clipsRef.current, target.id, at);
    if (next === clipsRef.current) return;
    pushHistory();
    setClips(next);
  };

  const markCutStart = () => setCutInSec(playheadRef.current);
  const markCutEnd = () => setCutOutSec(playheadRef.current);

  const exciseMarkedRange = () => {
    if (cutInSec == null || cutOutSec == null) return;
    const next = exciseTimelineRange(clipsRef.current, cutInSec, cutOutSec);
    if (next === clipsRef.current) return;
    pushHistory();
    setClips(next);
    const land = Math.min(cutInSec, cutOutSec);
    paintPlayhead(land);
    pushPlayheadReact(land, true);
    setCutInSec(null);
    setCutOutSec(null);
  };

  const replaceChapterMedia = async (binId?: string | null) => {
    const selected = clipsRef.current.find((clip) => clip.id === selectedClipRef.current);
    const fromSelection = selected?.binId
      && binsRef.current.some((bin) => bin.id === selected.binId && bin.kind === 'video')
      ? selected.binId
      : null;
    const fromBin = binId
      && binsRef.current.some((bin) => bin.id === binId && bin.kind === 'video')
      ? binId
      : null;
    const targetBinId = fromBin ?? fromSelection;
    const bin = binsRef.current.find((item) => item.id === targetBinId);
    if (!bin || !window.api?.pickVideo) return;
    const picked = await window.api.pickVideo();
    if (!picked) return;
    const projectId = scopeIdRef.current;
    const stored = projectId && window.api.importIntoProject
      ? (await window.api.importIntoProject({ projectId, path: picked })).file_path
      : picked;
    const { dur, known } = await probeDuration(stored, 'video');
    const clip = clipsRef.current.find((item) => item.binId === bin.id && item.track.startsWith('v'))
      ?? clipsRef.current.find((item) => item.binId === bin.id);
    pushHistory();
    scenePathRemapRef.current.push({ from: bin.path, to: stored, durationSec: dur });
    setBins((prev) => prev.map((item) => (
      item.id === bin.id
        ? {
            ...item,
            path: stored,
            name: fileName(stored),
            durationSec: dur,
            inSec: 0,
            outSec: dur,
            durationKnown: known,
            proxying: false,
          }
        : item
    )));
    proxyChecked.current.delete(bin.path);
    if (clip) {
      setClips((prev) => resizeClipAndRipple(prev, clip.id, dur).map((item) => (
        item.id === clip.id ? { ...item, label: fileName(stored) } : item
      )));
    }
    setSelectedBin(bin.id);
  };

  const currentSelectedClipObj = selectedClip ? clips.find((c) => c.id === selectedClip) : null;
  const isSelectedClipMuted = Boolean(currentSelectedClipObj?.muted);

  const canDetachAudio = Boolean(
    currentSelectedClipObj &&
    currentSelectedClipObj.track.startsWith('v') &&
    currentSelectedClipObj.binId &&
    bins.some((b) => b.id === currentSelectedClipObj.binId && b.kind === 'video'),
  );

  const toggleSelectedMute = () => {
    if (!selectedClip) return;
    setClips((prev) =>
      prev.map((c) => (c.id === selectedClip ? { ...c, muted: !c.muted } : c)),
    );
  };

  const detachSelectedAudio = () => {
    if (!selectedClip) return;
    const { nextClips, nextBins, newClipId } = detachAudioFromClip(clipsRef.current, binsRef.current, selectedClip);
    if (newClipId) {
      pushHistory();
      setBins(nextBins);
      setClips(nextClips);
      setSelectedClip(newClipId);
    }
  };

  const addShotToTimeline = (shotId: string) => {
    const shot = shotsRef.current.find((item) => item.id === shotId);
    if (!shot?.artifactPath) return;
    const existing = binsRef.current.find((bin) => bin.shotId === shot.id || bin.path === shot.artifactPath);
    if (existing) {
      placeOnTrack('v1', existing.id);
      return;
    }
    addSources([{
      kind: 'video',
      path: shot.artifactPath,
      name: purposeWord(shot.shotPurpose),
      durationSec: shot.duration || 1.7,
      shotId: shot.id,
    }], true);
  };

  const removeShot = (shotId: string) => {
    const shot = shotsRef.current.find((item) => item.id === shotId);
    setShots((prev) => prev.filter((item) => item.id !== shotId));
    if (!shot) return;
    setBins((prev) => {
      const drop = new Set(
        prev
          .filter((bin) => bin.shotId === shotId || bin.path === shot.artifactPath)
          .map((bin) => bin.id),
      );
      setClips((clips) => clips.filter((clip) => !clip.binId || !drop.has(clip.binId)));
      return prev.filter((bin) => !drop.has(bin.id));
    });
  };

  const restoreClip = (clipId: string) => {
    const clip = clipsRef.current.find((item) => item.id === clipId);
    if (!clip?.previousBinId) return;
    const bin = binsRef.current.find((item) => item.id === clip.previousBinId);
    if (!bin) return;
    pushHistory();
    setClips((prev) => prev.map((item) => (
      item.id !== clipId
        ? item
        : {
            ...item,
            binId: bin.id,
            durationSec: clip.previousDurationSec ?? clipSpan(bin),
            sourceInSec: bin.inSec,
            label: bin.name,
            previousBinId: undefined,
            previousDurationSec: undefined,
            autoLength: false,
          }
    )));
    setSelectedBin(bin.id);
  };

  const generateAiClip = async (args: {
    mode: 'shot' | 'insert' | 'replace';
    purpose: ShotPurpose;
    prompt: string;
    durationSec: number;
  }) => {
    if (aiBusy) return;
    if (!productStillPath) {
      setAiError(t('video.ai_need_still'));
      return;
    }
    if (!window.api?.generateVideo) {
      setAiError(t('projects.no_ai_video'));
      return;
    }
    if (args.mode === 'replace' && !selectedClip) {
      setAiError(t('video.ai_need_clip'));
      return;
    }
    const replaceClipId = args.mode === 'replace' ? selectedClip : null;
    setAiBusy(true);
    setAiError(null);
    setAiStatus(t('video.ai_generating'));
    try {
      const motionModel = await window.api.getActiveVideoModel?.();
      if (!motionModel || !/runway|minimax|h3|ti2v|anes1032/i.test(motionModel)) {
        setAiError(t('projects.no_ai_video'));
        return;
      }
      const durationSec = [1.7, 3.4, 5].reduce(
        (best, n) => (Math.abs(n - args.durationSec) < Math.abs(best - args.durationSec) ? n : best),
        1.7,
      );
      const prompt = promptForShot(args.purpose, filmBrief, args.prompt);
      const result = await window.api.generateVideo({
        prompt,
        format: filmFormat === 'shorts' ? 'portrait' : 'wide',
        duration_sec: durationSec,
        model_id: motionModel,
        image_path: productStillPath,
        mode: 'ai_video',
        shot_index: 1,
        shot_total: 1,
      });
      if (!result.file_path) throw new Error(t('projects.generate_fail'));
      const duration = result.quality?.duration_sec
        ?? await window.api.probeMediaDuration(result.file_path).catch(() => durationSec);
      const replacing = replaceClipId
        ? clipsRef.current.find((clip) => clip.id === replaceClipId)
        : null;
      const replacingBin = replacing?.binId
        ? binsRef.current.find((bin) => bin.id === replacing.binId)
        : null;
      const shot = {
        ...shotFromGeneration({
          path: result.file_path,
          prompt,
          purpose: args.purpose,
          provider: result.provider_id || motionModel,
          modelId: result.provider_id || motionModel,
          sourceAsset: productStillPath,
          projectId: scopeIdRef.current,
          quality: { ...result.quality, duration_sec: duration },
          status: result.status,
        }),
        replacesShotId: replacingBin?.shotId ?? null,
      };
      setShots((prev) => [...prev, shot]);
      const dur = Math.max(0.4, duration || durationSec);
      const semantic = purposeWord(shot.shotPurpose);
      const bin: BinItem = {
        id: newId('bin'),
        kind: 'video',
        path: shot.artifactPath,
        name: semantic,
        durationSec: dur,
        inSec: 0,
        outSec: dur,
        durationKnown: true,
        shotId: shot.id,
      };
      setBins((prev) => [...prev, bin]);
      if (args.mode === 'replace' && replacing) {
        setClips((prev) => prev.map((item) => (
          item.id !== replacing.id
            ? item
            : {
                ...item,
                binId: bin.id,
                durationSec: dur,
                sourceInSec: 0,
                label: semantic,
                autoLength: false,
                previousBinId: item.previousBinId ?? replacing.binId ?? undefined,
                previousDurationSec: item.previousDurationSec ?? replacing.durationSec,
              }
        )));
        setSelectedBin(bin.id);
      } else {
        const at = playheadRef.current;
        const clip: TimelineClip = {
          id: newId('clip'),
          binId: bin.id,
          track: 'v1',
          startSec: at,
          durationSec: dur,
          sourceInSec: 0,
          label: semantic,
          autoLength: false,
        };
        setClips((prev) => insertClipOnTrack(prev, 'v1', at, clip));
        setSelectedClip(clip.id);
        setSelectedBin(bin.id);
        paintPlayhead(at);
        setPlayhead(at);
      }
      setAiStatus(null);
      pushNotice(
        args.mode === 'replace'
          ? t('video.ai_done_replace')
          : t('video.ai_done_insert', { time: formatClock(playheadRef.current) }),
        'info',
      );
      window.dispatchEvent(new CustomEvent('acw-ai-shot-ready', {
        detail: { mode: args.mode, path: result.file_path },
      }));
    } catch (err) {
      setAiError(ipcMessage(err, t('projects.generate_fail')));
      setAiStatus(null);
    } finally {
      setAiBusy(false);
    }
  };

  const generateProductShotSet = async () => {
    if (aiBusy) return;
    if (!productStillPath) {
      setAiError(t('video.ai_need_still'));
      return;
    }
    if (!window.api?.generateVideo) {
      setAiError(t('projects.no_ai_video'));
      return;
    }
    const purposes: ShotPurpose[] = ['PRODUCT_HERO', 'DETAIL', 'ANGLE', 'FEATURE'];
    setAiBusy(true);
    setAiError(null);
    try {
      const motionModel = await window.api.getActiveVideoModel?.();
      if (!motionModel || !/runway|minimax|h3|ti2v|anes1032/i.test(motionModel)) {
        setAiError(t('projects.no_ai_video'));
        return;
      }
      for (let i = 0; i < purposes.length; i += 1) {
        const purpose = purposes[i];
        setAiStatus(`${purposeWord(purpose)} (${i + 1}/${purposes.length})`);
        const prompt = promptForShot(purpose, filmBrief);
        const result = await window.api.generateVideo({
          prompt,
          format: filmFormat === 'shorts' ? 'portrait' : 'wide',
          duration_sec: 3.4,
          model_id: motionModel,
          image_path: productStillPath,
          mode: 'ai_video',
          shot_index: i + 1,
          shot_total: purposes.length,
        });
        if (!result.file_path) throw new Error(t('projects.generate_fail'));
        const duration = result.quality?.duration_sec
          ?? await window.api.probeMediaDuration(result.file_path).catch(() => 3.4);
        const shot = shotFromGeneration({
          path: result.file_path,
          prompt,
          purpose,
          provider: result.provider_id || motionModel,
          modelId: result.provider_id || motionModel,
          sourceAsset: productStillPath,
          projectId: scopeIdRef.current,
          quality: { ...result.quality, duration_sec: duration },
          status: result.status,
        });
        const semantic = purposeWord(purpose);
        const dur = Math.max(0.4, duration || 3.4);
        const bin: BinItem = {
          id: newId('bin'),
          kind: 'video',
          path: shot.artifactPath,
          name: semantic,
          durationSec: dur,
          inSec: 0,
          outSec: dur,
          durationKnown: true,
          shotId: shot.id,
        };
        setShots((prev) => [...prev, shot]);
        setBins((prev) => [...prev, bin]);
      }
      setAiStatus(null);
    } catch (err) {
      setAiError(ipcMessage(err, t('projects.generate_fail')));
      setAiStatus(null);
    } finally {
      setAiBusy(false);
    }
  };

  const applyAutoAssemble = async (targetSec: number) => {
    const still = productStillPath;
    const candidates = binsRef.current
      .filter((bin) => bin.kind === 'video')
      .filter((bin) => bin.path !== still)
      .filter((bin) => !bin.shotId);
    const footage: AssembleFootage[] = [];
    for (const bin of candidates) {
      let productMatch: AssembleFootage['productMatch'] = 'unknown';
      if (still && window.api?.matchProductFootage) {
        try {
          const verdict = await window.api.matchProductFootage(still, bin.path);
          productMatch = verdict.match ? 'same' : 'other';
        } catch {
          productMatch = 'other';
        }
      } else if (still) {
        productMatch = 'other';
      }
      footage.push({
        path: bin.path,
        durationSec: Math.max(0.4, bin.durationSec || 0),
        label: isTechnicalMediaName(bin.name)
          ? 'Uploaded'
          : (humanizeFileStem(bin.name) || bin.name || 'Uploaded'),
        kind: 'video',
        productMatch,
      });
    }
    const plan = assembleShots({
      shots: shotsRef.current,
      targetSec,
      productStillPath: still,
      projectId: scopeIdRef.current,
      footage,
    });
    if (plan.placements.length === 0) {
      const why = plan.skipped.map((row) => row.reason).filter((reason, index, all) => all.indexOf(reason) === index);
      setAssemblyRationale(why.length ? `Nothing usable · ${why.join(', ')}` : 'No usable shots');
      return;
    }
    pushHistory();
    const built = planToTimeline(plan);
    setTrackLayout((prev) => ({
      videos: Math.max(prev.videos, plan.trackLayout.videos),
      audios: Math.max(prev.audios, plan.trackLayout.audios),
      titles: Math.max(prev.titles, plan.trackLayout.titles),
    }));
    setBins((prev) => {
      const extra = built.bins.filter((bin) => !prev.some((row) => row.path === bin.path));
      return extra.length ? [...prev, ...extra] : prev;
    });
    setClips((prev) => {
      const audioAndTitles = prev.filter((clip) => clip.track.startsWith('a') || clip.track.startsWith('t'));
      const binsNow = [...binsRef.current, ...built.bins];
      const resolved = built.clips.map((clip) => {
        const fresh = built.bins.find((bin) => bin.id === clip.binId);
        const existing = binsNow.find((bin) => bin.path === fresh?.path);
        return existing ? { ...clip, binId: existing.id } : clip;
      });
      return [...resolved, ...audioAndTitles];
    });
    const unrelated = plan.skipped.filter((row) => (
      row.reason === 'other_product' || row.reason === 'unscoped' || row.reason === 'unrelated_footage' || row.reason === 'other_film'
    )).length;
    const note = [
      plan.needMoreMaterial
        ? `${plan.rationale} · ${plan.actualSec}s / ${plan.targetSec}s`
        : plan.rationale,
      unrelated ? `skipped ${unrelated} unrelated` : '',
    ].filter(Boolean).join(' · ');
    setAssemblyRationale(note);
    setPlayhead(0);
    paintPlayhead(0);
  };

  const clearTrack = (track: TrackId) => {
    pushHistory();
    setClips((prev) => prev.filter((c) => c.track !== track));
    if (activeClip?.track === track) setSelectedClip(null);
  };

  const patchClip = (id: string, patch: Partial<TimelineClip>) => {
    pushHistory();
    setClips((prev) => prev.map((c) => (c.id === id ? { ...c, ...patch } : c)));
  };

  const moveClipWithRippleFn = (id: string, targetStartSec: number) => {
    pushHistory();
    setClips((prev) => moveClipWithRipple(prev, id, targetStartSec));
  };

  const moveClipToTrackFn = (id: string, track: TrackId) => {
    pushHistory();
    setClips((prev) => {
      const clip = prev.find((item) => item.id === id);
      if (!clip || clip.track === track) return prev;
      const withTrack = prev.map((item) => (item.id === id ? { ...item, track } : item));
      return unstackAllTracks(moveClipWithRipple(withTrack, id, clip.startSec));
    });
  };

  /** Replace the full clip list in one commit (used after multi-clip shove preview). */
  const replaceClipsFn = (next: TimelineClip[]) => {
    pushHistory();
    setClips(next);
  };

  const seekFromEvent = (e: MouseEvent<HTMLElement>) => {
    if (dragRef.current?.moved || scrubbingRef.current) return;
    const rect = e.currentTarget.getBoundingClientRect();
    seekTo((e.clientX - rect.left) / pxRef.current);
  };

  const scrubAt = (e: PointerEvent<HTMLElement>, commitVideo: boolean) => {
    const rect = e.currentTarget.getBoundingClientRect();
    const next = paintPlayhead((e.clientX - rect.left) / pxRef.current);
    if (commitVideo) {
      pushPlayheadReact(next, true);
      setSeekNonce((n) => n + 1);
      return;
    }
    const now = performance.now();
    if (now - lastReactRef.current > 40) {
      lastReactRef.current = now;
      setPlayhead(next);
      setSeekNonce((n) => n + 1);
    }
  };

  const onRulerPointerDown = (e: PointerEvent<HTMLElement>) => {
    if ((e.target as HTMLElement).closest('[data-clip], button')) return;
    scrubbingRef.current = true;
    (e.currentTarget as HTMLElement).setPointerCapture(e.pointerId);
    if (playing) setPlaying(false);
    scrubAt(e, true);
  };

  const onRulerPointerMove = (e: PointerEvent<HTMLElement>) => {
    if (!scrubbingRef.current) return;
    scrubAt(e, false);
  };

  const onRulerPointerUp = (e: PointerEvent<HTMLElement>) => {
    if (!scrubbingRef.current) return;
    scrubbingRef.current = false;
    scrubAt(e, true);
  };

  const laneAtPoint = (x: number, y: number): TrackId | undefined => {
    const hits = document.elementsFromPoint(x, y);
    for (const node of hits) {
      if (!(node instanceof HTMLElement)) continue;
      if (node.dataset.clip === 'true') continue;
      const lane = (node.dataset.trackLane ? node : node.closest('[data-track-lane]')) as HTMLElement | null;
      const id = lane?.dataset.trackLane as TrackId | undefined;
      if (id) return id;
    }
    return undefined;
  };

  const applyClipDrag = (clientX: number, clientY: number) => {
    const drag = dragRef.current;
    if (!drag) return;
    const dt = (clientX - drag.startX) / pxRef.current;
    if (Math.abs(clientX - drag.startX) > 3) drag.moved = true;
    const clip = clipsRef.current.find((c) => c.id === drag.id)
      ?? drag.baselineClips.find((c) => c.id === drag.id);
    if (!clip) return;

    if (drag.mode === 'move') {
      drag.moved = drag.moved || Math.abs(clientX - drag.startX) > 3;
      let track = clip.track;
      const nextTrack = laneAtPoint(clientX, clientY);
      const layout = effectiveTrackLayout(drag.baselineClips, trackLayoutRef.current);
      const allowed = allowedTracksForClip(clip, binsRef.current, layout);
      if (nextTrack && allowed.includes(nextTrack)) {
        track = nextTrack;
        setTrackLayout((prev) => ensureTrackVisible(prev, nextTrack));
      } else if (isVideoTrack(clip.track) && !clip.track.startsWith('t')) {
        const lastId = `v${layout.videos}` as TrackId;
        const lastLane = document.querySelector(`[data-track-lane="${lastId}"]`);
        if (lastLane && clientY > lastLane.getBoundingClientRect().bottom - 6 && layout.videos < 8) {
          const extra = `v${layout.videos + 1}` as TrackId;
          setTrackLayout((prev) => ensureTrackVisible(prev, extra));
          track = extra;
        }
      }
      const desired = Math.max(0, drag.origStart + dt);
      const baseline = drag.baselineClips.map((item) => (
        item.id === drag.id ? { ...item, track } : item
      ));
      setClips(moveClipWithRipple(baseline, drag.id, desired));
      const scroller = boardScrollRef.current;
      if (scroller) {
        const box = scroller.getBoundingClientRect();
        const leftGuard = box.left + LABEL_W + 28;
        const rightGuard = box.right - 28;
        if (clientX > rightGuard) scroller.scrollLeft += 24;
        if (clientX < leftGuard) scroller.scrollLeft -= 24;
      }
      return;
    }

    const bin = binsRef.current.find((b) => b.id === clip.binId);
    const maxOut = bin ? Math.max(0.4, bin.durationSec - (drag.mode === 'out' ? drag.origSourceIn : 0)) : 3600;

    if (drag.mode === 'out') {
      drag.moved = true;
      const wanted = Math.min(maxOut, Math.max(0.4, drag.origDur + dt));
      // Extending out pushes later neighbors so trim never stacks.
      const nextDur = Math.max(0.4, wanted);
      const baseline = drag.baselineClips.map((item) => (
        item.id === drag.id ? { ...item, durationSec: nextDur, autoLength: false } : item
      ));
      const trimmed = moveClipWithRipple(baseline, drag.id, drag.origStart);
      setClips(trimmed);
      return;
    }

    drag.moved = true;
    const maxShift = drag.origDur - 0.4;
    const minShift = bin ? Math.max(-drag.origSourceIn, -(bin.inSec + drag.origSourceIn)) : -drag.origSourceIn;
    const shift = Math.min(maxShift, Math.max(minShift, dt));
    const nextStart = Math.max(0, drag.origStart + shift);
    const nextDur = drag.origDur - shift;
    const baseline = drag.baselineClips.map((item) => (
      item.id === drag.id
        ? {
            ...item,
            startSec: nextStart,
            durationSec: nextDur,
            sourceInSec: drag.origSourceIn + shift,
            autoLength: false,
          }
        : item
    ));
    setClips(moveClipWithRipple(baseline, drag.id, nextStart));
  };

  const onClipPointerDown = (e: PointerEvent<HTMLElement>, clip: TimelineClip, mode: DragState['mode']) => {
    e.stopPropagation();
    e.preventDefault();
    setSelectedClip(clip.id);
    dragRef.current = {
      id: clip.id,
      mode,
      startX: e.clientX,
      origStart: clip.startSec,
      origDur: clip.durationSec,
      origSourceIn: clip.sourceInSec,
      moved: false,
      baselineClips: clipsRef.current.map((item) => ({ ...item })),
    };
    const host = (e.currentTarget as HTMLElement).closest('[data-clip]') as HTMLElement | null;
    (host ?? e.currentTarget).setPointerCapture(e.pointerId);
  };

  const onClipPointerMove = (e: PointerEvent<HTMLElement>) => {
    applyClipDrag(e.clientX, e.clientY);
  };

  const finishClipMove = () => {
    const drag = dragRef.current;
    if (!drag || drag.mode !== 'move' || !drag.moved) return;
    const clip = clipsRef.current.find((c) => c.id === drag.id);
    if (!clip) return;
    const baseline = drag.baselineClips.map((item) => (
      item.id === drag.id ? { ...item, track: clip.track } : item
    ));
    setClips(moveClipWithRipple(baseline, drag.id, clip.startSec));
  };

  const onClipPointerUp = (e: PointerEvent<HTMLElement>, clip: TimelineClip) => {
    const drag = dragRef.current;
    if (drag && !drag.moved) seekTo(clip.startSec);
    else finishClipMove();
    dragRef.current = null;
    try {
      (e.currentTarget as HTMLElement).releasePointerCapture(e.pointerId);
    } catch {
      /* already released */
    }
  };

  useEffect(() => {
    const move = (e: globalThis.PointerEvent) => {
      if (!dragRef.current) return;
      applyClipDrag(e.clientX, e.clientY);
    };
    const up = () => {
      const drag = dragRef.current;
      if (!drag) return;
      if (!drag.moved) {
        const clip = clipsRef.current.find((c) => c.id === drag.id);
        if (clip) seekTo(clip.startSec);
      } else {
        finishClipMove();
      }
      dragRef.current = null;
    };
    window.addEventListener('pointermove', move);
    window.addEventListener('pointerup', up);
    return () => {
      window.removeEventListener('pointermove', move);
      window.removeEventListener('pointerup', up);
    };
  }, []);

  const live = useMemo(() => {
    const out: Record<string, string | undefined> = {};
    for (const { id } of tracks) {
      out[id] = clipAtTime(clips, id, playhead)?.id;
    }
    return out;
  }, [clips, playhead, tracks]);

  const snap: DirectorSnap = {
    t: t as DirectorSnap['t'],
    bins,
    clips,
    selectedBin,
    selectedClip,
    playhead,
    playheadLiveRef: playheadRef,
    playing,
    seekNonce,
    pxPerSec,
    minPxPerSec,
    maxPxPerSec,
    fitTimeline,
    setViewW,
    setPxPerSec,
    captionDraft,
    setCaptionDraft,
    proxyError,
    blobs,
    activeBin,
    activeClip,
    total,
    lanesPx,
    ticks,
    tracks,
    trackLayout,
    visibleLayout: effectiveLayout,
    addVideoOverlayTrack,
    removeEmptyTrack,
    boardScrollRef,
    playheadElRef,
    clockElRef,
    live,
    seekTo,
    togglePlay,
    seekFromEvent,
    onRulerPointerDown,
    onRulerPointerMove,
    onRulerPointerUp,
    pickVideo: () => { void pickVideo(); },
    pickImage: () => { void pickImage(); },
    pickAudio: () => { void pickAudio(); },
    removeBin,
    setSelectedBin,
    setSelectedClip,
    patchBin,
    placeOnTrack,
    ingestDropped: (files, opts) => { void ingestDropped(files, opts); },
    dropActive,
    setDropActive,
    addCaption,
    removeClip,
    splitAtPlayhead,
    cutInSec,
    cutOutSec,
    markCutStart,
    markCutEnd,
    exciseMarkedRange,
    replaceChapterMedia: (binId) => { void replaceChapterMedia(binId); },
    canDetachAudio,
    isSelectedClipMuted,
    detachSelectedAudio,
    toggleSelectedMute,
    clearTrack,
    onClipPointerDown,
    onClipPointerMove,
    onClipPointerUp,
    applyProxy: (binId, force) => { void applyProxy(binId, force); },
    addSources,
    hasTimelineGaps,
    packGaps,
    voiceRecording,
    voiceSampleRecording,
    voiceBusy,
    voiceError,
    voiceLine,
    setVoiceLine,
    voiceFixPrompt,
    setVoiceFixPrompt,
    applyVoiceFix: () => { void applyVoiceFix(); },
    ttsReady,
    voiceEngineReady,
    voiceHasSample,
    voiceSampleSec,
    voiceSampleWarning,
    voiceSamplePeakDb,
    voiceSampleName,
    voiceSamplePath,
    voiceSampleSourcePath,
    libraryAudio,
    toggleVoiceRecord: () => { void toggleVoiceRecord(); },
    toggleVoiceSampleRecord: () => { void toggleVoiceSampleRecord(); },
    pickVoiceSample: () => { void pickVoiceSample(); },
    setVoiceSampleFromLibrary: (path) => { void setVoiceSampleFromLibrary(path); },
    generateVoiceover: () => { void generateVoiceover(); },
    placeLibraryAudio,
    overlayPos,
    setOverlayPos: (track, pos) => {
      setOverlayPosState((prev) => ({ ...prev, [track]: pos }));
    },
    stillCompose,
    setStillCompose,
    exportBusy,
    exportPath,
    exportError,
    exportSavedTo,
    exportVideo: () => { void exportVideo(); },
    saveExportAs: () => { void saveExportAs(); },
    discardExport: () => { void discardExport(); },
    exportSettings,
    setAudioPolicy: (policy) => setExportSettings((prev) => ({ ...prev, audioPolicy: policy })),
    enhanceSelectedAudio: () => { void enhanceSelectedAudio(); },
    voiceover,
    voiceoverSource,
    voiceoverBusy,
    voiceoverError,
    voiceoverProgress,
    setVoiceoverExpanded,
    openVoiceover,
    videoAnalysisProfile,
    setVideoAnalysisProfile,
    videoLlmProvider,
    setVideoLlmProvider,
    analyzeVoiceover: () => { void analyzeVoiceover(false); },
    reanalyzeVoiceover,
    splitByAnalysis,
    saveTimelineAsTemplate: () => { void saveTimelineAsTemplate(); },
    templateNotice,
    replaceOwnNarration: () => { void replaceOwnNarration(); },
    stretchAndRespeak: (targetSec) => { void stretchAndRespeak(targetSec); },
    pictureMasterSec: pictureMaster?.durationSec
      ?? voiceoverSource?.durationSec
      ?? 0,
    chapterCount,
    replaceVoiceoverVideo,
    scriptBusy,
    scriptError,
    scriptModel,
    setScriptModel,
    loadMarketplacePack,
    setScriptPrompt,
    setNarrationLang,
    setProjectContext,
    generateScript: () => { void generateScript(); },
    updateScriptSegment,
    voiceoverApplyBusy,
    voiceoverApplyError,
    voiceoverApplyProgress,
    narrationAlignNote,
    alignNarrationToPicture,
    applyScriptVoiceover: () => { void applyScriptVoiceover(); },
    regenerateVoiceSegment: (index) => { void regenerateVoiceSegment(index); },
    createCaptionsFromScript,
    exportSubtitles: () => { void exportSubtitles(); },
    callouts,
    addCallout,
    updateCallout,
    removeCallout,
    selectedCallout,
    setSelectedCallout,
    showHints,
    setShowHints,
    canUndo: historyTick >= 0 && historyRef.current.canUndo,
    canRedo: historyTick >= 0 && historyRef.current.canRedo,
    undo,
    pushHistory,
    redo,
    pickProductStill: () => { void pickProductStill(); },
    setProductStillFromBin,
    extractAudioTrack,
    extractAudioBusy,
    extractAudioError,
    filmFormat,
    projectScope: scopeIdRef.current
      ? { id: scopeIdRef.current, name: scopeName }
      : null,
    shots,
    assemblyRationale,
    applyAutoAssemble,
    addShotToTimeline,
    removeShot,
    filmLoadError,
    projectHydrated: projectHydratedState,
    productStillPath,
    filmBrief,
    aiBusy,
    aiError,
    aiStatus,
    generateAiClip,
    generateProductShotSet,
    restoreClip,
    patchClip,
    moveClipWithRipple: moveClipWithRippleFn,
    moveClipToTrack: moveClipToTrackFn,
    replaceClips: replaceClipsFn,
  };

  return <DirectorContext.Provider value={snap}>{children}</DirectorContext.Provider>;
}
