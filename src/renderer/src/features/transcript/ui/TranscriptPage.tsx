import { useEffect, useMemo, useRef, useState } from 'react';
import type { ReactNode } from 'react';
import { Link, useSearchParams } from 'react-router-dom';
import { useTranslation } from 'react-i18next';

import {
  highlightParts,
  searchTerms,
  searchTranscript,
  speechParagraphs,
} from '../model/searchTranscript';
import { toAssetUrl } from '../../video/model/directorMedia';
import {
  fileTitle,
  filmsOnDesk,
  forgetAsk,
  forgetTranslations,
  listShelf,
  recallAsk,
  recallTranscript,
  recallTranslation,
  rememberAsk,
  rememberShelf,
  rememberTranscript,
  rememberTranslation,
  takeHandoff,
  fileTheme as storeTheme,
  listThemes,
  replaceThemes,
  type DossierTheme,
  type RememberedFilm,
  type ThemeClaim,
  type TranscriptDoc,
} from '../model/transcriptDoc';
import {
  ALL_TOPICS,
  NO_TOPIC,
  assignTopic,
  groupByTopic,
  loadShelfView,
  sameTopic,
  saveShelfView,
  setHidden,
  topicOf,
  visibleThemes,
  type ShelfView,
} from '../model/shelfView';
import { modelLabel } from '../model/modelLabel';
import { ShelfToolbar } from './ShelfToolbar';
import styles from './TranscriptPage.module.css';

type AskMode = 'summary' | 'overview' | 'points' | 'prompt' | 'compare';

interface AnalysisModel {
  id: string;
  label: string;
  loaded: boolean;
}

interface ComparePoint {
  path: string;
  name: string;
  index: number;
  start: number;
  text: string;
  claim: string;
}

interface CompareResult {
  answer: string;
  ok: boolean;
  groups: Array<{ kind: 'agree' | 'conflict' | 'only'; text: string; points: ComparePoint[] }>;
}

const MODEL_KEY = 'acw-text-model';
const COMPARE_LIMIT = 4;

interface ProjectMedia {
  path: string;
  name: string;
  kind: string;
}

interface ModelHit {
  index: number;
  start: number;
  end: number;
  text: string;
  note: string;
}

interface ModelAnswer {
  answer: string;
  found: boolean;
  hits: ModelHit[];
  ok: boolean;
}

const pullsStarted = new Set<string>();

function clock(sec: number): string {
  const clamped = Math.max(0, Math.floor(sec));
  const minutes = Math.floor(clamped / 60);
  const seconds = clamped % 60;
  return `${minutes}:${String(seconds).padStart(2, '0')}`;
}

function ipcMessage(err: unknown): string {
  const raw = err instanceof Error ? err.message : String(err);
  return raw.replace(/^Error invoking remote method '[^']+':\s*(?:Error:\s*)?/i, '').trim();
}

function mediaFromProject(doc: {
  name?: string;
  assembledPath?: string | null;
  timeline?: unknown;
} | null): ProjectMedia[] {
  const timeline = doc?.timeline as {
    bins?: Array<{ kind?: string; path?: string; name?: string; durationSec?: number }>;
  } | undefined;
  const bins = (timeline?.bins ?? [])
    .filter((bin) => (bin.kind === 'video' || bin.kind === 'audio') && bin.path)
    .slice()
    .sort((a, b) => (b.durationSec ?? 0) - (a.durationSec ?? 0));
  const media = bins.map((bin) => ({
    path: bin.path as string,
    name: bin.name || fileTitle(bin.path as string),
    kind: bin.kind || 'video',
  }));
  if (media.length === 0 && doc?.assembledPath) {
    media.push({
      path: doc.assembledPath,
      name: doc.name || fileTitle(doc.assembledPath),
      kind: 'video',
    });
  }
  return media;
}

export function TranscriptPage(): ReactNode {
  const { t, i18n } = useTranslation();
  const [searchParams, setSearchParams] = useSearchParams();
  const source = searchParams.get('source') || '';
  const sourceName = searchParams.get('name') || (source ? fileTitle(source) : '');
  const projectId = searchParams.get('project');
  const [projectMedia, setProjectMedia] = useState<ProjectMedia[]>([]);
  const [posters, setPosters] = useState<Record<string, string>>({});
  const [durations, setDurations] = useState<Record<string, number>>({});
  const [doc, setDoc] = useState<TranscriptDoc | null>(null);
  const [pulling, setPulling] = useState(false);
  const [pullTick, setPullTick] = useState({ elapsed: 0, percent: 0, detail: '' });
  const pullStartedAt = useRef(0);
  const pullGeneration = useRef(0);
  const [error, setError] = useState<string | null>(null);
  const [copied, setCopied] = useState(false);
  const [mode, setMode] = useState<AskMode>('summary');
  const modeRef = useRef(mode);
  modeRef.current = mode;
  const [models, setModels] = useState<AnalysisModel[]>([]);
  const [modelId, setModelId] = useState(() => {
    try {
      return localStorage.getItem(MODEL_KEY) || '';
    } catch {
      return '';
    }
  });
  const [checked, setChecked] = useState<string[]>([]);
  const [compareResult, setCompareResult] = useState<CompareResult | null>(null);
  const [themes, setThemes] = useState<DossierTheme[]>(() => listThemes());
  const [openThemeId, setOpenThemeId] = useState<string | null>(null);
  const [themeOffer, setThemeOffer] = useState<{ action: 'existing' | 'new'; themeId: string; name: string; reason: string } | null>(null);
  const [themeName, setThemeName] = useState('');
  const pendingFocus = useRef<{ path: string; index: number } | null>(null);
  const [question, setQuestion] = useState('');
  const [asking, setAsking] = useState(false);
  const [answer, setAnswer] = useState<ModelAnswer | null>(null);
  const [askError, setAskError] = useState<string | null>(null);
  const [activeIndex, setActiveIndex] = useState<number | null>(null);
  const [viewLang, setViewLang] = useState<'source' | 'ru' | 'en'>(
    i18n.language.toLowerCase().startsWith('en') ? 'en' : 'ru',
  );
  const [speechTranslation, setSpeechTranslation] = useState<Record<string, string[]>>({});
  const [translating, setTranslating] = useState(false);
  const [translateError, setTranslateError] = useState<string | null>(null);
  const [youtubeUrl, setYoutubeUrl] = useState('');
  const [youtubeBusy, setYoutubeBusy] = useState(false);
  const [shelf, setShelf] = useState<RememberedFilm[]>(() => listShelf());
  const [view, setView] = useState<ShelfView>(() => loadShelfView());
  const [organizing, setOrganizing] = useState(false);
  const [showHidden, setShowHidden] = useState(false);
  const [selected, setSelected] = useState<string[]>([]);
  const [detecting, setDetecting] = useState<{ done: number; total: number } | null>(null);
  const [shelfError, setShelfError] = useState<string | null>(null);
  const sourceRef = useRef(source);
  sourceRef.current = source;

  const keepOnShelf = (path: string, name: string, poster?: string | null) => {
    const audio = /\.(wav|mp3|m4a|aac|flac|ogg|opus)$/i.test(path);
    setShelf(rememberShelf({
      path,
      name,
      kind: audio ? 'audio' : 'video',
      poster,
    }));
  };

  useEffect(() => {
    let cancelled = false;
    void window.api?.loadKnowledge?.().then((loaded) => {
      if (cancelled || !Array.isArray(loaded)) return;
      if (loaded.length > 0) {
        const list = replaceThemes(loaded as DossierTheme[]);
        setThemes(list);
        setOpenThemeId((current) => current ?? list[0]?.id ?? null);
        return;
      }
      const local = listThemes();
      if (local.length > 0) void window.api?.saveKnowledge?.(local);
    }).catch(() => undefined);
    return () => {
      cancelled = true;
    };
  }, []);

  useEffect(() => {
    let cancelled = false;
    const load = () => {
      void window.api?.transcriptModels?.().then((data) => {
        if (cancelled) return;
        const list = data.models ?? [];
        setModels(list);
        setModelId((current) => {
          const next = list.some((item) => item.id === current) ? current : (list[0]?.id || '');
          if (next && next !== current) {
            try {
              localStorage.setItem(MODEL_KEY, next);
            } catch {
              /* ignore quota */
            }
          }
          return next;
        });
      }).catch(() => undefined);
    };
    load();
    const timer = window.setInterval(load, 15000);
    return () => {
      cancelled = true;
      window.clearInterval(timer);
    };
  }, []);

  useEffect(() => {
    if (!projectId || !window.api?.loadProject) {
      setProjectMedia([]);
      return;
    }
    let cancelled = false;
    void window.api.loadProject(projectId).then((loaded) => {
      if (!cancelled) setProjectMedia(mediaFromProject(loaded));
    }).catch(() => {
      if (!cancelled) setProjectMedia([]);
    });
    return () => {
      cancelled = true;
    };
  }, [projectId]);

  const films = useMemo(() => {
    const audio = /\.(wav|mp3|m4a|aac|flac|ogg|opus)$/i.test(source);
    return filmsOnDesk(
      projectMedia,
      shelf,
      source
        ? { path: source, name: sourceName || fileTitle(source), kind: audio ? 'audio' : 'video' }
        : null,
    );
  }, [projectMedia, shelf, source, sourceName]);

  useEffect(() => {
    const paths = films.map((item) => item.path);
    if (paths.length === 0) return undefined;
    let cancelled = false;
    void (async () => {
      const nextPosters: Record<string, string> = {};
      const nextDurations: Record<string, number> = {};
      await Promise.all(paths.map(async (path) => {
        const [poster, duration] = await Promise.all([
          window.api?.mediaPoster?.(path).catch(() => null),
          window.api?.probeMediaDuration?.(path).catch(() => 0),
        ]);
        if (poster) nextPosters[path] = toAssetUrl(poster);
        if (duration && duration > 0) nextDurations[path] = duration;
      }));
      if (cancelled) return;
      setPosters((prev) => {
        const kept = { ...prev, ...nextPosters };
        for (const item of shelf) {
          if (item.poster && !kept[item.path]) kept[item.path] = toAssetUrl(item.poster);
        }
        return kept;
      });
      setDurations((prev) => ({ ...prev, ...nextDurations }));
    })();
    return () => {
      cancelled = true;
    };
  }, [films, shelf]);

  const stopPull = () => {
    pullGeneration.current += 1;
    void window.api?.cancelTranscribe?.();
    setPulling(false);
    setPullTick({ elapsed: 0, percent: 0, detail: '' });
    setError(t('transcript.pull_cancelled'));
  };

  const pull = async (path: string, name: string) => {
    if (!path || !window.api?.transcribeAudio) return;
    const generation = pullGeneration.current + 1;
    pullGeneration.current = generation;
    pullStartedAt.current = Date.now();
    setPullTick({ elapsed: 0, percent: 2, detail: t('transcript.pulling') });
    setPulling(true);
    setError(null);
    setAnswer(null);
    setAskError(null);
    setCopied(false);
    forgetAsk(path);
    forgetTranslations(path);
    setSpeechTranslation((prev) => {
      const next = { ...prev };
      delete next[`${path}|ru`];
      delete next[`${path}|en`];
      return next;
    });
    try {
      const language = i18n.language.toLowerCase().startsWith('en') ? 'en' : 'ru';
      const result = await window.api.transcribeAudio({
        path,
        language: 'auto',
        model_size: 'medium',
        thorough: true,
      });
      if (pullGeneration.current !== generation) return;
      const text = result.full_text.trim();
      const segments = (result.segments ?? [])
        .map((segment) => ({
          start: segment.start,
          end: segment.end,
          text: segment.text.trim(),
        }))
        .filter((segment) => segment.text);
      if (!text && segments.length === 0) {
        setDoc(null);
        setError(t('transcript.no_speech'));
        return;
      }
      const next: TranscriptDoc = {
        path,
        name,
        language: result.language || language,
        fullText: text || segments.map((segment) => segment.text).join(' '),
        segments: segments.length > 0
          ? segments
          : [{ start: 0, end: 0, text }],
      };
      rememberTranscript(next);
      setShelf(listShelf());
      if (sourceRef.current === path) setDoc(next);
    } catch (err) {
      if (pullGeneration.current !== generation) return;
      const raw = ipcMessage(err);
      setDoc(null);
      if (/CANCELLED|aborted/i.test(raw)) {
        setError(t('transcript.pull_cancelled'));
      } else if (/WHISPER_NOT_INSTALLED/i.test(raw)) {
        setError(t('transcript.whisper_missing'));
      } else if (/timeout|aborted due to timeout/i.test(raw)) {
        setError(t('transcript.pull_timeout'));
      } else {
        setError(raw);
      }
    } finally {
      if (pullGeneration.current === generation) {
        setPulling(false);
        setPullTick({ elapsed: 0, percent: 0, detail: '' });
      }
    }
  };

  useEffect(() => {
    if (!pulling) return;
    const tick = () => {
      const elapsed = Math.max(0, Math.round((Date.now() - pullStartedAt.current) / 1000));
      setPullTick((prev) => ({ ...prev, elapsed }));
      void window.api?.getTranscribeProgress?.().then((progress) => {
        if (!progress) return;
        setPullTick((prev) => ({
          elapsed: progress.elapsed_sec > 0 ? Math.round(progress.elapsed_sec) : prev.elapsed,
          percent: Math.max(prev.percent, progress.percent || 0),
          detail: progress.detail || prev.detail,
        }));
      }).catch(() => undefined);
    };
    tick();
    const id = window.setInterval(tick, 1000);
    return () => window.clearInterval(id);
  }, [pulling]);

  const pullFlag = searchParams.get('pull');

  useEffect(() => {
    setAskError(null);
    setActiveIndex(null);
    setCopied(false);
    setError(null);
    if (!source) {
      setDoc(null);
      setAnswer(null);
      return;
    }
    const savedAsk = recallAsk(source);
    if (modeRef.current !== 'compare') {
      setMode(savedAsk?.mode ?? 'summary');
      setQuestion(savedAsk?.question ?? '');
      setAnswer(savedAsk?.answer ?? null);
    }
    const handed = takeHandoff(source);
    const cached = handed ?? recallTranscript(source);
    if (cached) {
      setDoc(cached);
      setShelf(listShelf());
      return;
    }
    setDoc(null);
    if (pullFlag !== '1') return;
    const key = `${source}|${sourceName}`;
    if (pullsStarted.has(key)) return;
    pullsStarted.add(key);
    void pull(source, sourceName);
    // The source key starts a pull once. Retry goes through the button.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [source, sourceName, pullFlag]);

  useEffect(() => {
    saveShelfView(view);
  }, [view]);

  const shelfFilms = showHidden
    ? films.filter((item) => view.hidden.includes(item.path))
    : films.filter((item) => !view.hidden.includes(item.path));
  const topicGroups = groupByTopic(shelfFilms, (item) => topicOf(view, themes, item.path));
  // A filter whose topic is gone falls back to everything.
  const activeFilter = topicGroups.find((group) => sameTopic(group.topic, view.filter))?.topic ?? ALL_TOPICS;
  const shownGroups = activeFilter === ALL_TOPICS
    ? topicGroups
    : topicGroups.filter((group) => group.topic === activeFilter);
  const shownFilms = activeFilter === ALL_TOPICS ? shelfFilms : shownGroups[0].items;
  const picked = selected.filter((path) => shownFilms.some((item) => item.path === path));
  const hiddenCount = films.filter((item) => view.hidden.includes(item.path)).length;
  const knownTopics = groupByTopic(
    [...films.map((item) => topicOf(view, themes, item.path)), ...themes.map((item) => item.name)]
      .filter((topic) => topic !== NO_TOPIC),
    (topic) => topic,
  ).map((group) => group.topic);

  useEffect(() => {
    if (source || projectMedia.length === 0) return;
    const open = projectMedia.filter((item) => !loadShelfView().hidden.includes(item.path));
    const first = open.find((item) => item.kind === 'video') ?? open[0];
    if (!first) return;
    const next = new URLSearchParams(searchParams);
    next.set('source', first.path);
    next.set('name', first.name);
    next.delete('pull');
    setSearchParams(next, { replace: true });
  }, [projectMedia, source, searchParams, setSearchParams]);

  const openFile = (path: string, name: string, shouldPull: boolean) => {
    keepOnShelf(path, name, shelf.find((item) => item.path === path)?.poster);
    const next = new URLSearchParams(searchParams);
    next.set('source', path);
    next.set('name', name);
    if (shouldPull) next.set('pull', '1');
    else next.delete('pull');
    setSearchParams(next);
  };

  /** A recording the user brings in again comes back into view. */
  const reveal = (path: string) => {
    setShowHidden(false);
    setView((prev) => {
      const next = setHidden(prev, [path], false);
      return sameTopic(next.filter, topicOf(next, themes, path)) ? next : { ...next, filter: ALL_TOPICS };
    });
  };

  const choose = async (kind: 'video' | 'audio') => {
    const path = kind === 'video'
      ? await window.api?.pickVideo?.()
      : await window.api?.pickAudio?.();
    if (!path) return;
    pullsStarted.delete(`${path}|${fileTitle(path)}`);
    reveal(path);
    openFile(path, fileTitle(path), true);
  };

  const importYoutube = async () => {
    const url = youtubeUrl.trim();
    if (!url || !window.api?.importYoutube) return;
    setYoutubeBusy(true);
    setError(null);
    try {
      const saved = await window.api.importYoutube(url);
      if (saved.poster) {
        setPosters((prev) => ({ ...prev, [saved.path]: toAssetUrl(saved.poster as string) }));
      }
      pullsStarted.delete(`${saved.path}|${saved.title}`);
      reveal(saved.path);
      keepOnShelf(saved.path, saved.title, saved.poster);
      openFile(saved.path, saved.title, !recallTranscript(saved.path));
    } catch (err) {
      const raw = ipcMessage(err);
      setError(/YT_DLP_MISSING/i.test(raw) ? t('transcript.youtube_missing') : raw);
    } finally {
      setYoutubeBusy(false);
    }
  };

  const terms = mode === 'prompt' ? searchTerms(question) : [];
  const paragraphs = useMemo(
    () => (doc ? speechParagraphs(doc.segments) : []),
    [doc],
  );
  const speechIsTarget = viewLang !== 'source'
    && Boolean(doc?.language.toLowerCase().startsWith(viewLang));
  const translationKey = doc && viewLang !== 'source' ? `${doc.path}|${viewLang}` : '';
  const translatedLines = translationKey && !speechIsTarget ? speechTranslation[translationKey] : undefined;
  const shownParagraphs = useMemo(
    () => paragraphs.map((paragraph, index) => ({
      ...paragraph,
      text: translatedLines?.[index]?.trim() || paragraph.text,
    })),
    [paragraphs, translatedLines],
  );
  const localHits = useMemo(() => {
    if (mode !== 'prompt' || !doc) return [];
    if (translatedLines) {
      return searchTranscript(
        shownParagraphs.map((paragraph) => ({
          start: paragraph.start,
          end: paragraph.end,
          text: paragraph.text,
        })),
        question,
      );
    }
    return searchTranscript(doc.segments, question);
  }, [doc, mode, question, shownParagraphs, translatedLines]);

  useEffect(() => {
    if (!doc || !translationKey || speechIsTarget || speechTranslation[translationKey]) return undefined;
    const lines = paragraphs.map((paragraph) => paragraph.text);
    if (lines.length === 0 || !window.api?.translateTranscript) return undefined;
    const cached = viewLang === 'source' ? null : recallTranslation(doc.path, viewLang);
    if (cached && cached.length === lines.length) {
      setSpeechTranslation((prev) => ({ ...prev, [translationKey]: cached }));
      return undefined;
    }
    let cancelled = false;
    setTranslating(true);
    setTranslateError(null);
    void window.api.translateTranscript({ lines, target: viewLang as 'ru' | 'en' }).then((result) => {
      if (cancelled) return;
      if (result.lines.length !== lines.length) {
        setTranslateError(t('transcript.translate_fail'));
        return;
      }
      setSpeechTranslation((prev) => ({ ...prev, [translationKey]: result.lines }));
      rememberTranslation(doc.path, viewLang, result.lines);
    }).catch(() => {
      if (!cancelled) setTranslateError(t('transcript.translate_fail'));
    }).finally(() => {
      if (!cancelled) setTranslating(false);
    });
    return () => {
      cancelled = true;
    };
  }, [doc, paragraphs, speechIsTarget, speechTranslation, t, translationKey, viewLang]);
  const focusParagraph = (index: number) => {
    setActiveIndex(index);
    document.getElementById(`speech-p-${index}`)?.scrollIntoView({ block: 'center', behavior: 'smooth' });
  };

  const focusLine = (index: number) => {
    const paragraphIndex = paragraphs.findIndex((paragraph) => paragraph.indexes.includes(index));
    const target = paragraphIndex >= 0 ? paragraphIndex : index;
    focusParagraph(target);
  };

  useEffect(() => {
    const pending = pendingFocus.current;
    if (!doc || !pending || pending.path !== doc.path) return;
    pendingFocus.current = null;
    const paragraphIndex = speechParagraphs(doc.segments).findIndex((paragraph) => paragraph.indexes.includes(pending.index));
    const target = paragraphIndex >= 0 ? paragraphIndex : pending.index;
    setActiveIndex(target);
    const frame = window.requestAnimationFrame(() => {
      document.getElementById(`speech-p-${target}`)?.scrollIntoView({ block: 'center', behavior: 'smooth' });
    });
    return () => window.cancelAnimationFrame(frame);
  }, [doc]);

  const chooseModel = (id: string) => {
    setModelId(id);
    try {
      localStorage.setItem(MODEL_KEY, id);
    } catch {
      /* ignore quota */
    }
  };

  const toggleChecked = (path: string) => {
    setChecked((prev) => {
      if (prev.includes(path)) return prev.filter((item) => item !== path);
      if (prev.length >= COMPARE_LIMIT) return prev;
      return [...prev, path];
    });
  };

  const openPoint = (point: ComparePoint) => {
    pendingFocus.current = { path: point.path, index: point.index };
    if (point.path === source) {
      focusLine(point.index);
      return;
    }
    openFile(point.path, point.name, false);
  };

  const ask = async () => {
    if (!doc || asking) return;
    const trimmed = question.trim();
    if (mode === 'prompt' && trimmed.length < 2) return;
    setAsking(true);
    setAskError(null);
    setAnswer(null);
    try {
      const data = await window.api.askTranscript({
        question: trimmed,
        mode: mode === 'compare' ? 'summary' : mode,
        model: modelId,
        language: viewLang === 'source'
          ? (doc.language || (i18n.language.toLowerCase().startsWith('en') ? 'en' : 'ru'))
          : viewLang,
        segments: doc.segments,
      });
      setAnswer(data);
      if (data.ok) {
        if (mode !== 'compare') {
          rememberAsk(doc.path, { mode, question: trimmed, answer: data });
        }
      }
      if (!data.ok) setAskError(t(mode === 'prompt' ? 'transcript.model_miss_search' : 'transcript.model_miss'));
      else if (data.hits[0]) focusLine(data.hits[0].index);
    } catch (err) {
      setAskError(ipcMessage(err));
    } finally {
      setAsking(false);
    }
  };

  const runCompare = async () => {
    if (asking) return;
    const trimmed = question.trim();
    if (trimmed.length < 2 || checked.length < 2) return;
    const language = viewLang === 'source'
      ? (doc?.language || (i18n.language.toLowerCase().startsWith('en') ? 'en' : 'ru'))
      : viewLang;
    const picked = checked.flatMap((path) => {
      const known = path === doc?.path ? doc : recallTranscript(path);
      if (!known) return [];
      const film = films.find((item) => item.path === path);
      return [{ path, name: film?.name || known.name, segments: known.segments }];
    });
    const missing = checked.find((path) => !picked.some((item) => item.path === path));
    setAsking(true);
    setAskError(null);
    setCompareResult(null);
    if (missing || picked.length < 2) {
      const film = films.find((item) => item.path === missing);
      setAskError(missing ? t('transcript.compare_missing', { name: film?.name || fileTitle(missing) }) : t('transcript.compare_need'));
      setAsking(false);
      return;
    }
    try {
      const data = await window.api.compareTranscripts({
        question: trimmed,
        language,
        model: modelId,
        films: picked,
      });
      setCompareResult(data);
      if (!data.ok) setAskError(t('transcript.model_miss'));
    } catch (err) {
      setAskError(ipcMessage(err));
    } finally {
      setAsking(false);
    }
  };

  const speechLanguage = () => (
    viewLang === 'source'
      ? (doc?.language || (i18n.language.toLowerCase().startsWith('en') ? 'en' : 'ru'))
      : viewLang
  );

  const suggestTheme = async () => {
    if (!doc || asking || !window.api?.suggestTheme) return;
    setAsking(true);
    setAskError(null);
    setThemeOffer(null);
    try {
      const data = await window.api.suggestTheme({
        language: speechLanguage(),
        model: modelId,
        themes: themes.map((item) => ({ id: item.id, name: item.name })),
        segments: doc.segments,
      });
      if (!data.ok || !data.name) {
        setAskError(t('transcript.model_miss'));
        return;
      }
      setThemeOffer({ action: data.action, themeId: data.themeId, name: data.name, reason: data.reason });
      setThemeName(data.name);
    } catch (err) {
      setAskError(ipcMessage(err));
    } finally {
      setAsking(false);
    }
  };

  const acceptTheme = async () => {
    if (!doc || asking || !window.api?.fileTheme) return;
    const name = themeName.trim();
    if (name.length < 2) return;
    const typed = themes.find((item) => item.name.toLowerCase() === name.toLowerCase());
    const existing = typed ?? (
      themeOffer?.action === 'existing' && themeOffer.name === name
        ? themes.find((item) => item.id === themeOffer.themeId)
        : undefined
    );
    setAsking(true);
    setAskError(null);
    try {
      const data = await window.api.fileTheme({
        language: speechLanguage(),
        model: modelId,
        name: existing?.name || name,
        film_name: doc.name,
        prior: (existing?.claims ?? []).map((claim) => ({ ...claim, text: claim.claim })),
        segments: doc.segments,
      });
      if (!data.ok || data.claims.length === 0) {
        setAskError(t('transcript.theme_empty'));
        return;
      }
      const claims: ThemeClaim[] = data.claims.map((claim) => ({
        path: doc.path,
        film: doc.name,
        start: claim.start,
        index: claim.index,
        claim: claim.claim,
      }));
      const notes = data.groups.map((group) => ({
        kind: group.kind,
        text: group.text,
        points: group.points.map((point) => ({
          path: point.path === 'incoming' ? doc.path : point.path === 'filed' ? '' : point.path,
          name: point.name === 'Already filed' ? '' : point.name,
          start: point.start,
          index: point.index,
          claim: point.claim,
        })),
      }));
      const saved = storeTheme({ id: existing?.id, name: existing?.name || name, claims, notes });
      const list = listThemes();
      setThemes(list);
      setOpenThemeId(saved.id);
      setThemeName(saved.name);
      setThemeOffer(null);
      void window.api?.saveKnowledge?.(list);
    } catch (err) {
      setAskError(ipcMessage(err));
    } finally {
      setAsking(false);
    }
  };

  const toggleSelected = (path: string) => {
    setSelected((prev) => (prev.includes(path) ? prev.filter((item) => item !== path) : [...prev, path]));
  };

  const hidePicked = () => {
    const next = setHidden(view, picked, true);
    setView(next);
    setSelected([]);
    setChecked((prev) => prev.filter((path) => !picked.includes(path)));
    if (compareResult?.groups.some((group) => group.points.some((point) => picked.includes(point.path)))) {
      setCompareResult(null);
    }
    if (!picked.includes(source)) return;
    if (pulling) stopPull();
    const rest = shownFilms.filter((item) => !picked.includes(item.path));
    const fallback = rest.find((item) => recallTranscript(item.path)) ?? rest[0];
    if (fallback) {
      openFile(fallback.path, fallback.name, false);
      return;
    }
    const query = new URLSearchParams(searchParams);
    query.delete('source');
    query.delete('name');
    query.delete('pull');
    query.delete('project');
    setSearchParams(query, { replace: true });
  };

  const restorePicked = () => {
    setView(setHidden(view, picked, false));
    setSelected([]);
    if (picked.length >= hiddenCount) setShowHidden(false);
  };

  const detectTopics = async () => {
    if (!window.api?.suggestTheme || detecting) return;
    const docs = picked.flatMap((path) => {
      const known = recallTranscript(path);
      return known ? [known] : [];
    });
    setShelfError(null);
    const known = [...knownTopics];
    let failed = picked.length - docs.length;
    const language = i18n.language.toLowerCase().startsWith('en') ? 'en' : 'ru';
    for (const [index, item] of docs.entries()) {
      setDetecting({ done: index + 1, total: docs.length });
      try {
        const data = await window.api.suggestTheme({
          language,
          model: modelId,
          themes: known.map((name, at) => ({ id: `t${at + 1}`, name })),
          segments: item.segments,
        });
        if (!data.ok || !data.name) {
          failed += 1;
          continue;
        }
        const offered = [...known];
        if (!known.some((topic) => sameTopic(topic, data.name))) known.push(data.name);
        setView((prev) => assignTopic(prev, [item.path], data.name, offered));
      } catch {
        failed += 1;
      }
    }
    setDetecting(null);
    setSelected([]);
    if (failed > 0) setShelfError(t('transcript.shelf_detect_failed', { count: failed }));
  };

  const copy = async () => {
    if (!doc?.fullText) return;
    try {
      await navigator.clipboard.writeText(
        translatedLines?.filter(Boolean).join('\n\n') || doc.fullText,
      );
      setCopied(true);
    } catch {
      setCopied(false);
    }
  };

  const wordCount = (translatedLines ? shownParagraphs : paragraphs)
    .reduce((sum, paragraph) => sum + paragraph.text.split(/\s+/).filter(Boolean).length, 0);
  const shownThemes = visibleThemes(themes, view.hidden);
  const openTheme = shownThemes.find((item) => item.id === openThemeId) ?? shownThemes[0] ?? null;
  const claimsByFilm = new Map<string, ThemeClaim[]>();
  for (const claim of openTheme?.claims ?? []) {
    const key = claim.film || claim.path;
    claimsByFilm.set(key, [...(claimsByFilm.get(key) ?? []), claim]);
  }
  const placeholder = mode === 'prompt'
    ? t('transcript.placeholder_prompt')
    : mode === 'compare'
      ? t('transcript.placeholder_compare')
      : mode === 'points'
        ? t('transcript.placeholder_points')
        : mode === 'overview'
          ? t('transcript.placeholder_overview')
          : t('transcript.placeholder_focus');
  const questionLabel = t(`transcript.question_${mode}`);

  const filmCard = (item: ProjectMedia) => {
    const topic = topicOf(view, themes, item.path);
    const isPicked = organizing ? picked.includes(item.path) : mode === 'compare' && checked.includes(item.path);
    return (
      <div
        key={item.path}
        className={styles.film}
        role="listitem"
        data-on={item.path === source || undefined}
        data-picked={(organizing && isPicked) || undefined}
        data-single={(shownFilms.length === 1 && !organizing && !view.grouped) || undefined}
      >
        <button
          type="button"
          className={styles.filmOpen}
          title={item.name}
          onClick={() => {
            if (organizing) toggleSelected(item.path);
            else openFile(item.path, item.name, !recallTranscript(item.path));
          }}
        >
          <span className={styles.posterFrame}>
            {posters[item.path] ? (
              <img className={styles.poster} src={posters[item.path]} alt="" />
            ) : item.kind === 'video' ? (
              <video
                className={styles.poster}
                src={`${toAssetUrl(item.path)}#t=0.8`}
                muted
                playsInline
                preload="metadata"
              />
            ) : (
              <span className={styles.posterEmpty} />
            )}
            {durations[item.path] ? (
              <span className={styles.duration}>{clock(durations[item.path])}</span>
            ) : null}
          </span>
          <span className={styles.filmName}>{item.name}</span>
          {topic && !view.grouped && activeFilter === ALL_TOPICS ? (
            <span className={styles.filmTopic}>{topic}</span>
          ) : null}
        </button>
        {organizing || mode === 'compare' ? (
          <button
            type="button"
            className={styles.filmCheck}
            aria-pressed={isPicked}
            data-on={isPicked || undefined}
            aria-label={t(organizing ? 'transcript.shelf_toggle' : 'transcript.compare_toggle', { name: item.name })}
            onClick={() => (organizing ? toggleSelected(item.path) : toggleChecked(item.path))}
          >
            {isPicked ? '✓' : ''}
          </button>
        ) : null}
      </div>
    );
  };

  return (
    <div className={styles.page}>
      <header className={styles.head}>
        <span className={styles.eyebrow}>{t('nav.text')}</span>
        <h1 className={styles.title}>{t('transcript.title')}</h1>
        <p className={styles.lead}>{t('transcript.lead')}</p>
      </header>

      <section className={styles.importCard}>
        <form
          className={styles.youtube}
          onSubmit={(event) => {
            event.preventDefault();
            void importYoutube();
          }}
        >
          <input
            className={styles.youtubeInput}
            value={youtubeUrl}
            placeholder={t('transcript.youtube_placeholder')}
            disabled={youtubeBusy || pulling}
            onChange={(event) => setYoutubeUrl(event.target.value)}
          />
          <button
            type="submit"
            className={styles.primary}
            disabled={youtubeBusy || pulling || !youtubeUrl.trim()}
          >
            {youtubeBusy ? t('transcript.youtube_busy') : t('transcript.youtube_go')}
          </button>
        </form>
        <div className={styles.actions}>
          <button type="button" className={styles.button} onClick={() => { void choose('video'); }} disabled={pulling}>
            {t('transcript.pick_video')}
          </button>
          <button type="button" className={styles.button} onClick={() => { void choose('audio'); }} disabled={pulling}>
            {t('transcript.pick_audio')}
          </button>
          {source ? (
            pulling ? (
              <button type="button" className={styles.button} onClick={stopPull}>
                {t('transcript.pull_stop')}
              </button>
            ) : (
              <button
                type="button"
                className={styles.button}
                onClick={() => { void pull(source, sourceName); }}
              >
                {doc ? t('transcript.repull') : t('transcript.pull')}
              </button>
            )
          ) : null}
          <Link
            className={styles.asideLink}
            to={`/assets?tab=media&kind=video${youtubeUrl.trim() ? `&youtube=${encodeURIComponent(youtubeUrl.trim())}` : ''}`}
          >
            {t('transcript.youtube_save')}
          </Link>
        </div>
      </section>

      {films.length > 0 ? (
      <div className={styles.sourceBar}>
        {films.length > 0 ? (
          <ShelfToolbar
            topics={topicGroups.map((group) => ({ topic: group.topic, count: group.items.length }))}
            total={shelfFilms.length}
            filter={activeFilter}
            grouped={view.grouped}
            collapsed={view.collapsed}
            organizing={organizing}
            showHidden={showHidden}
            hiddenCount={hiddenCount}
            shownCount={shownFilms.length}
            selectedCount={picked.length}
            knownTopics={knownTopics}
            canDetect={Boolean(modelId)}
            detecting={detecting}
            onFilter={(filter) => setView((prev) => ({ ...prev, filter }))}
            onGroup={() => setView((prev) => ({ ...prev, grouped: !prev.grouped }))}
            onCollapse={() => setView((prev) => ({ ...prev, collapsed: !prev.collapsed }))}
            onOrganize={() => {
              setOrganizing(!organizing);
              setShowHidden(false);
              setSelected([]);
              setShelfError(null);
              setView((prev) => ({ ...prev, collapsed: false }));
            }}
            onShowHidden={() => {
              setShowHidden(!showHidden);
              setSelected([]);
            }}
            onSelectAll={() => setSelected(picked.length === shownFilms.length ? [] : shownFilms.map((item) => item.path))}
            onHide={hidePicked}
            onRestore={restorePicked}
            onAssign={(topic) => {
              setView((prev) => assignTopic(prev, picked, topic, knownTopics));
              setSelected([]);
            }}
            onDetect={() => { void detectTopics(); }}
          />
        ) : null}
        {shelfError ? <p className={styles.error}>{shelfError}</p> : null}
        {view.collapsed || films.length === 0 ? null : shownFilms.length === 0 ? (
          <p className={styles.status}>{t('transcript.shelf_empty')}</p>
        ) : view.grouped && topicGroups.some((group) => group.topic !== NO_TOPIC) ? (
          <div className={styles.topicGroups}>
            {shownGroups.map((group) => (
              <section key={group.topic} className={styles.topicGroup}>
                <h3 className={styles.topicGroupTitle}>
                  {group.topic || t('transcript.shelf_no_topic')}
                  <span>{group.items.length}</span>
                </h3>
                <div className={styles.films} role="list" aria-label={group.topic || t('transcript.shelf_no_topic')}>
                  {group.items.map(filmCard)}
                </div>
              </section>
            ))}
          </div>
        ) : (
          <div
            className={styles.films}
            data-wrap={organizing || undefined}
            role="list"
            aria-label={t('transcript.project_media')}
          >
            {shownFilms.map(filmCard)}
          </div>
        )}
      </div>
      ) : null}

      {youtubeBusy ? <p className={styles.status}>{t('transcript.youtube_busy')}</p> : null}
      {pulling ? (
        <div className={styles.pullStatus} role="status" aria-live="polite">
          <strong>
            {t('transcript.pulling_tick', {
              elapsed: clock(pullTick.elapsed),
              percent: Math.max(4, pullTick.percent),
            })}
          </strong>
          <div className={styles.pullTrack}>
            <div className={styles.pullFill} style={{ width: `${Math.min(100, Math.max(4, pullTick.percent))}%` }} />
          </div>
          {pullTick.detail ? <p className={styles.status}>{pullTick.detail}</p> : null}
          <p className={styles.status}>{t('transcript.pulling_hint')}</p>
        </div>
      ) : null}
      {error ? <p className={styles.error}>{error}</p> : null}

      {source && !doc && !pulling && !error ? (
        <p className={styles.status}>{t('transcript.not_pulled')}</p>
      ) : null}

      {!source && !pulling && !youtubeBusy ? (
        <div className={styles.empty}>
          <strong>{t('transcript.empty_title')}</strong>
          <span>{t('transcript.empty_lead')}</span>
        </div>
      ) : null}

      {doc ? (
        <div className={styles.desk}>
          <section className={styles.sheet} aria-label={t('transcript.sheet')}>
            <div className={styles.sheetHead}>
              <div>
                <h2 className={styles.sheetTitle}>{t('transcript.sheet')}</h2>
                {sourceName ? <p className={styles.filmNow} title={sourceName}>{sourceName}</p> : null}
              </div>
              <button type="button" className={styles.button} onClick={() => { void copy(); }}>
                {copied ? t('transcript.copied') : t('transcript.copy')}
              </button>
            </div>
            <div className={styles.segmented} role="group" aria-label={t('transcript.lang_label')}>
              {(['source', 'ru', 'en'] as const).map((item) => (
                <button
                  key={item}
                  type="button"
                  aria-pressed={viewLang === item}
                  onClick={() => setViewLang(item)}
                >
                  {t(`transcript.lang_${item}`)}
                </button>
              ))}
            </div>
            {translating ? <p className={styles.status}>{t('transcript.translating')}</p> : null}
            {translateError ? <p className={styles.error}>{translateError}</p> : null}
            <p className={styles.meta}>{t('transcript.words', { count: wordCount })}</p>
            <div className={styles.passages}>
              {shownParagraphs.map((paragraph, index) => {
                const modelHit = paragraph.indexes.some((segmentIndex) =>
                  (answer?.hits ?? []).some((hit) => hit.index === segmentIndex),
                );
                const wordHit = translatedLines
                  ? localHits.some((hit) => hit.index === index)
                  : paragraph.indexes.some((segmentIndex) => localHits.some((hit) => hit.index === segmentIndex));
                return (
                  <p
                    key={`${paragraph.start}-${index}`}
                    id={`speech-p-${index}`}
                    className={styles.passage}
                    data-hit={modelHit || wordHit || undefined}
                    data-on={activeIndex === index || undefined}
                  >
                    <span className={styles.time}>{clock(paragraph.start)}</span>
                    <span>
                      {highlightParts(paragraph.text, terms).map((part, partIndex) => (
                        part.hit
                          ? <mark key={partIndex} className={styles.mark}>{part.text}</mark>
                          : <span key={partIndex}>{part.text}</span>
                      ))}
                    </span>
                  </p>
                );
              })}
            </div>
          </section>

          <section className={styles.ask} aria-label={t('transcript.ask_region')}>
            <h2 className={styles.askTitle}>{t('transcript.ask_region')}</h2>
            <label className={styles.field}>
              <span>{t('transcript.model')}</span>
              <select
                className={styles.modelSelect}
                value={modelId}
                disabled={asking || models.length === 0}
                onChange={(event) => chooseModel(event.target.value)}
              >
                {models.length === 0 ? <option value="">{t('transcript.model_empty')}</option> : null}
                {models.map((item) => (
                  <option key={item.id} value={item.id}>
                    {modelLabel(item.id, item.label)}{item.loaded ? '' : ` · ${t('transcript.model_idle')}`}
                  </option>
                ))}
              </select>
            </label>
            <div className={styles.segmented} role="tablist">
              {(['summary', 'overview', 'points', 'prompt', 'compare'] as const).map((item) => (
                <button
                  key={item}
                  type="button"
                  role="tab"
                  aria-selected={mode === item}
                  data-on={mode === item || undefined}
                  onClick={() => {
                    setAskError(null);
                    if (item === 'compare') {
                      setMode(item);
                      setOrganizing(false);
                      setShowHidden(false);
                      setView((prev) => (prev.collapsed ? { ...prev, collapsed: false } : prev));
                      if (source) {
                        setChecked((prev) => (
                          prev.includes(source) ? prev : [source, ...prev].slice(0, COMPARE_LIMIT)
                        ));
                      }
                      return;
                    }
                    const saved = source ? recallAsk(source, item) : null;
                    setMode(item);
                    setQuestion(saved?.question ?? '');
                    setAnswer(saved?.answer ?? null);
                  }}
                >
                  {t(`transcript.mode_${item}`)}
                </button>
              ))}
            </div>
            {mode === 'compare' ? <p className={styles.meta}>{t('transcript.compare_pick')}</p> : null}
            {mode === 'compare' ? (
              <div className={styles.compareGroup}>
                <button
                  type="button"
                  className={styles.button}
                  onClick={() => { void suggestTheme(); }}
                  disabled={asking || !modelId || !doc}
                >
                  {asking ? t('transcript.theme_picking') : t('transcript.theme_pick')}
                </button>
                {themeOffer ? (
                  <>
                    <p className={styles.meta}>
                      {themeOffer.action === 'existing'
                        ? t('transcript.theme_existing', { name: themeOffer.name })
                        : t('transcript.theme_new')}
                    </p>
                    {themeOffer.reason ? <p className={styles.answer}>{themeOffer.reason}</p> : null}
                    <input
                      className={styles.modelSelect}
                      value={themeName}
                      onChange={(event) => setThemeName(event.target.value)}
                    />
                    <button
                      type="button"
                      className={styles.primary}
                      onClick={() => { void acceptTheme(); }}
                      disabled={asking || themeName.trim().length < 2}
                    >
                      {t('transcript.theme_approve')}
                    </button>
                  </>
                ) : (
                  <p className={styles.meta}>{t('transcript.knowledge_hint')}</p>
                )}
              </div>
            ) : null}
            <label className={styles.field}>
              <span>{questionLabel}</span>
              <textarea
                value={question}
                placeholder={placeholder}
                onChange={(event) => setQuestion(event.target.value)}
                onKeyDown={(event) => {
                  if (event.key === 'Enter' && (event.metaKey || event.ctrlKey)) {
                    event.preventDefault();
                    if (mode === 'compare') void runCompare();
                    else void ask();
                  }
                }}
              />
            </label>
            <button
              type="button"
              className={styles.primary}
              onClick={() => { if (mode === 'compare') void runCompare(); else void ask(); }}
              disabled={
                asking
                || !modelId
                || (mode === 'prompt' && question.trim().length < 2)
                || (mode === 'compare' && (checked.length < 2 || question.trim().length < 2))
              }
            >
              {asking
                ? (mode === 'compare' ? t('transcript.comparing') : t('transcript.asking'))
                : (mode === 'compare' ? t('transcript.compare') : t('transcript.ask'))}
            </button>
            {asking && mode === 'compare' ? <p className={styles.meta}>{t('transcript.model_loading')}</p> : null}
            {askError ? <p className={styles.error}>{askError}</p> : null}
            {mode === 'compare' && compareResult?.ok && compareResult.answer ? (
              <p className={styles.answer}>{compareResult.answer}</p>
            ) : null}
            {mode === 'compare' && compareResult?.ok ? compareResult.groups.map((group, groupIndex) => (
              <div key={`${group.kind}-${groupIndex}`} className={styles.compareGroup}>
                <h3 className={styles.sheetTitle}>{t(`transcript.compare_${group.kind}`)}</h3>
                {group.text ? <p className={styles.meta}>{group.text}</p> : null}
                <ul className={styles.hitList}>
                  {group.points.map((point) => (
                    <li key={`${point.path}-${point.index}-${point.start}`}>
                      <button type="button" className={styles.hit} onClick={() => openPoint(point)}>
                        <span className={styles.time}>{clock(point.start)}</span>
                        <span className={styles.hitNote}>{point.name}</span>
                        <span>{point.claim}</span>
                      </button>
                    </li>
                  ))}
                </ul>
              </div>
            )) : null}
            {mode !== 'compare' && answer?.ok && answer.answer ? <p className={styles.answer}>{answer.answer}</p> : null}
            {answer?.ok && mode === 'prompt' && !answer.found ? (
              <p className={styles.meta}>{t('transcript.not_found')}</p>
            ) : null}

            {mode === 'prompt' && question.trim().length >= 2 ? (
              <>
                <h3 className={styles.sheetTitle}>{t('transcript.local_title')}</h3>
                {localHits.length === 0 ? <p className={styles.meta}>{t('transcript.local_empty')}</p> : (
                  <ul className={styles.hitList}>
                    {localHits.slice(0, 8).map((hit) => (
                      <li key={`local-${hit.index}`}>
                        <button
                          type="button"
                          className={styles.hit}
                          onClick={() => (translatedLines ? focusParagraph(hit.index) : focusLine(hit.index))}
                        >
                          <span className={styles.time}>{clock(hit.start)}</span>
                          <span>{hit.text}</span>
                        </button>
                      </li>
                    ))}
                  </ul>
                )}
              </>
            ) : null}

            {answer?.ok && answer.hits.length > 0 ? (
              <ul className={styles.hitList}>
                {answer.hits.map((hit) => (
                  <li key={`model-${hit.index}-${hit.start}`}>
                    <button type="button" className={styles.hit} onClick={() => focusLine(hit.index)}>
                      <span className={styles.time}>{clock(hit.start)}</span>
                      <span>{hit.text}</span>
                      {hit.note ? <span className={styles.hitNote}>{hit.note}</span> : null}
                    </button>
                  </li>
                ))}
              </ul>
            ) : null}
          </section>
        </div>
      ) : null}

      {shownThemes.length > 0 || mode === 'compare' ? (
        <section className={styles.library} aria-label={t('transcript.knowledge_title')}>
          <div className={styles.libraryHead}>
            <h2 className={styles.sheetTitle}>{t('transcript.knowledge_title')}</h2>
            <p className={styles.meta}>{t('transcript.knowledge_where')}</p>
          </div>
          {shownThemes.length === 0 ? <p className={styles.meta}>{t('transcript.knowledge_empty')}</p> : (
            <>
              <div className={styles.themeGrid} role="list">
                {shownThemes.map((theme) => (
                  <button
                    key={theme.id}
                    type="button"
                    className={styles.themeCard}
                    data-on={theme.id === openTheme?.id || undefined}
                    onClick={() => {
                      setOpenThemeId(theme.id);
                      setThemeOffer({ action: 'existing', themeId: theme.id, name: theme.name, reason: '' });
                      setThemeName(theme.name);
                    }}
                  >
                    <span className={styles.themeName}>{theme.name}</span>
                    <span className={styles.hitNote}>{t('transcript.theme_claims', { count: theme.claims.length })}</span>
                  </button>
                ))}
              </div>
              {openTheme ? (
                <div className={styles.themeBody}>
                  <div className={styles.themeNotes}>
                    {openTheme.notes.length === 0 ? <p className={styles.meta}>{t('transcript.knowledge_hint')}</p> : null}
                    {openTheme.notes.slice(0, 6).map((note, noteIndex) => (
                      <article key={`${note.kind}-${noteIndex}`} className={styles.note} data-kind={note.kind}>
                        <h3>{t(`transcript.compare_${note.kind}`)}</h3>
                        {note.text ? <p>{note.text}</p> : null}
                        <ul>
                          {note.points.slice(0, 4).map((point) => (
                            <li key={`${point.path}-${point.index}-${point.claim}`}>
                              <button
                                type="button"
                                onClick={() => {
                                  if (point.path) openPoint({ ...point, text: point.claim });
                                }}
                              >
                                {point.claim}
                              </button>
                            </li>
                          ))}
                        </ul>
                      </article>
                    ))}
                  </div>
                  <div className={styles.filmClaims}>
                    {[...claimsByFilm.entries()].map(([film, claims]) => (
                      <div key={film}>
                        <h3 className={styles.sheetTitle}>{film}</h3>
                        <ul className={styles.hitList}>
                          {claims.slice(0, 8).map((claim) => (
                            <li key={`${claim.path}-${claim.index}-${claim.claim}`}>
                              <button
                                type="button"
                                className={styles.hit}
                                onClick={() => openPoint({
                                  path: claim.path,
                                  name: claim.film,
                                  index: claim.index,
                                  start: claim.start,
                                  text: claim.claim,
                                  claim: claim.claim,
                                })}
                              >
                                <span className={styles.time}>{clock(claim.start)}</span>
                                <span>{claim.claim}</span>
                              </button>
                            </li>
                          ))}
                        </ul>
                      </div>
                    ))}
                  </div>
                </div>
              ) : null}
            </>
          )}
        </section>
      ) : null}
    </div>
  );
}
