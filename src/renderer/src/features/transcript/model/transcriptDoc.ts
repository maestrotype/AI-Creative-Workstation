import type { TranscriptSegment } from './searchTranscript';

export interface TranscriptDoc {
  path: string;
  name: string;
  language: string;
  fullText: string;
  segments: TranscriptSegment[];
}

export interface RememberedFilm {
  path: string;
  name: string;
  kind: string;
  poster?: string;
  savedAt: number;
}

export interface SavedAskHit {
  index: number;
  start: number;
  end: number;
  text: string;
  note: string;
}

export interface SavedAsk {
  mode: 'summary' | 'overview' | 'points' | 'prompt';
  question: string;
  answer: {
    answer: string;
    found: boolean;
    ok: boolean;
    hits: SavedAskHit[];
  } | null;
}

const HANDOFF_KEY = 'acw-text-handoff';
const CACHE_KEY = 'acw-text-cache';
const SHELF_KEY = 'acw-text-shelf';
const ASK_KEY = 'acw-text-asks';
const TRANSLATION_KEY = 'acw-text-translations';
const CACHE_LIMIT = 12;

interface CachedTranscript extends TranscriptDoc {
  savedAt?: number;
  poster?: string;
  kind?: string;
}

function writeStore(key: string, value: unknown): void {
  const text = JSON.stringify(value);
  try {
    localStorage.setItem(key, text);
  } catch {
    /* quota: the caller trims before writing */
  }
}

export function transcriptHref(input: {
  path: string;
  name?: string;
  project?: string | null;
  pull?: boolean;
}): string {
  const query = new URLSearchParams();
  query.set('source', input.path);
  if (input.name) query.set('name', input.name);
  if (input.project) query.set('project', input.project);
  if (input.pull) query.set('pull', '1');
  return `/text?${query.toString()}`;
}

export function fileTitle(path: string): string {
  const parts = path.split(/[/\\]/);
  return parts[parts.length - 1] || path;
}

/** Pass speech the edit desk already heard, so Текст does not transcribe it again. */
export function stashTranscript(doc: TranscriptDoc): void {
  try {
    sessionStorage.setItem(HANDOFF_KEY, JSON.stringify(doc));
  } catch {
    /* private mode */
  }
  rememberTranscript(doc);
}

export function takeHandoff(path: string): TranscriptDoc | null {
  try {
    const raw = sessionStorage.getItem(HANDOFF_KEY);
    if (!raw) return null;
    sessionStorage.removeItem(HANDOFF_KEY);
    const doc = JSON.parse(raw) as TranscriptDoc;
    if (!doc || doc.path !== path || !Array.isArray(doc.segments)) return null;
    return doc;
  } catch {
    return null;
  }
}

function readCache(): Record<string, CachedTranscript> {
  try {
    const raw = localStorage.getItem(CACHE_KEY);
    return raw ? JSON.parse(raw) as Record<string, CachedTranscript> : {};
  } catch {
    return {};
  }
}

function writeCache(all: Record<string, CachedTranscript>): void {
  const entries = Object.entries(all)
    .sort((a, b) => (b[1].savedAt ?? 0) - (a[1].savedAt ?? 0))
    .slice(0, CACHE_LIMIT);
  writeStore(CACHE_KEY, Object.fromEntries(entries));
}

export function rememberTranscript(doc: TranscriptDoc): void {
  const all = readCache();
  const previous = all[doc.path];
  all[doc.path] = {
    ...doc,
    savedAt: Date.now(),
    poster: previous?.poster,
    kind: previous?.kind,
  };
  writeCache(all);
}

export function recallTranscript(path: string): TranscriptDoc | null {
  const doc = readCache()[path];
  if (!doc || !Array.isArray(doc.segments) || doc.segments.length === 0) return null;
  return doc;
}

/** Films already reviewed, newest first, so a new link does not drop the previous one. */
export function listRemembered(): RememberedFilm[] {
  return Object.values(readCache())
    .filter((doc) => doc.path && Array.isArray(doc.segments) && doc.segments.length > 0)
    .map((doc) => ({
      path: doc.path,
      name: doc.name || fileTitle(doc.path),
      kind: doc.kind || (/\.(wav|mp3|m4a|aac|flac|ogg|opus)$/i.test(doc.path) ? 'audio' : 'video'),
      poster: doc.poster,
      savedAt: doc.savedAt ?? 0,
    }))
    .sort((a, b) => b.savedAt - a.savedAt);
}

export function rememberFilmFace(path: string, face: { name?: string; kind?: string; poster?: string | null }): void {
  if (!path) return;
  const all = readCache();
  const previous = all[path];
  if (!previous) return;
  all[path] = {
    ...previous,
    name: face.name || previous.name,
    kind: face.kind || previous.kind,
    poster: face.poster || previous.poster,
  };
  writeCache(all);
}

function readShelf(): RememberedFilm[] {
  try {
    const raw = localStorage.getItem(SHELF_KEY);
    const list = raw ? JSON.parse(raw) as RememberedFilm[] : [];
    return Array.isArray(list) ? list.filter((item) => item?.path) : [];
  } catch {
    return [];
  }
}

/** Keep the card even before speech is pulled, and after another file replaces it. */
export function rememberShelf(item: { path: string; name: string; kind?: string; poster?: string | null }): RememberedFilm[] {
  const next: RememberedFilm = {
    path: item.path,
    name: item.name || fileTitle(item.path),
    kind: item.kind || (/\.(wav|mp3|m4a|aac|flac|ogg|opus)$/i.test(item.path) ? 'audio' : 'video'),
    poster: item.poster || undefined,
    savedAt: Date.now(),
  };
  const list = [next, ...readShelf().filter((entry) => entry.path !== item.path)].slice(0, CACHE_LIMIT);
  writeStore(SHELF_KEY, list);
  if (item.poster || item.name) {
    rememberFilmFace(item.path, { name: item.name, kind: next.kind, poster: item.poster });
  }
  return list;
}

export function listShelf(): RememberedFilm[] {
  const byPath = new Map<string, RememberedFilm>();
  for (const item of listRemembered()) byPath.set(item.path, item);
  for (const item of readShelf()) {
    const known = byPath.get(item.path);
    byPath.set(item.path, known ? { ...item, ...known, poster: known.poster || item.poster } : item);
  }
  return [...byPath.values()].sort((a, b) => b.savedAt - a.savedAt);
}

export function filmsOnDesk(
  project: Array<{ path: string; name: string; kind: string }>,
  remembered: RememberedFilm[],
  source: { path: string; name: string; kind: string } | null,
): Array<{ path: string; name: string; kind: string }> {
  const list = project.slice();
  const extras = remembered
    .filter((item) => item.path && !list.some((entry) => entry.path === item.path))
    .sort((a, b) => b.savedAt - a.savedAt);
  for (const item of extras) {
    list.push({ path: item.path, name: item.name, kind: item.kind || 'video' });
  }
  if (source?.path && !list.some((entry) => entry.path === source.path)) {
    list.unshift(source);
  }
  return list;
}

function readAsks(): Record<string, SavedAsk & { savedAt?: number }> {
  try {
    const raw = localStorage.getItem(ASK_KEY);
    return raw ? JSON.parse(raw) as Record<string, SavedAsk & { savedAt?: number }> : {};
  } catch {
    return {};
  }
}

function askBucket(raw: unknown): Partial<Record<SavedAsk['mode'], SavedAsk & { savedAt?: number }>> {
  if (!raw || typeof raw !== 'object') return {};
  const obj = raw as Record<string, unknown>;
  const modes: SavedAsk['mode'][] = ['summary', 'overview', 'points', 'prompt'];
  const bucket: Partial<Record<SavedAsk['mode'], SavedAsk & { savedAt?: number }>> = {};
  let nested = false;
  for (const mode of modes) {
    const item = obj[mode];
    if (!item || typeof item !== 'object') continue;
    nested = true;
    const saved = item as SavedAsk & { savedAt?: number };
    if (saved.answer || saved.question) bucket[mode] = { ...saved, mode };
  }
  if (nested) return bucket;
  const stored = String((obj as { mode?: string }).mode || '');
  const mode = stored === 'topics' ? 'points' : stored === 'search' ? 'prompt' : stored;
  if (mode !== 'summary' && mode !== 'overview' && mode !== 'points' && mode !== 'prompt') return {};
  return { [mode]: { ...(obj as unknown as SavedAsk), mode } };
}

export function rememberAsk(path: string, ask: SavedAsk): void {
  if (!path) return;
  const all = readAsks() as Record<string, unknown>;
  const bucket = askBucket(all[path]);
  bucket[ask.mode] = { ...ask, savedAt: Date.now() };
  all[path] = bucket;
  const entries = Object.entries(all)
    .sort((a, b) => {
      const left = Math.max(...Object.values(askBucket(a[1])).map((item) => item?.savedAt ?? 0));
      const right = Math.max(...Object.values(askBucket(b[1])).map((item) => item?.savedAt ?? 0));
      return right - left;
    })
    .slice(0, CACHE_LIMIT);
  writeStore(ASK_KEY, Object.fromEntries(entries));
}

export function recallAsk(path: string, mode?: SavedAsk['mode']): SavedAsk | null {
  const bucket = askBucket(readAsks()[path]);
  const saved = mode
    ? bucket[mode]
    : Object.values(bucket).sort((a, b) => (b?.savedAt ?? 0) - (a?.savedAt ?? 0))[0];
  if (!saved) return null;
  return { mode: saved.mode, question: saved.question || '', answer: saved.answer ?? null };
}

export function forgetAsk(path: string): void {
  const all = readAsks();
  if (!all[path]) return;
  delete all[path];
  writeStore(ASK_KEY, all);
}

function translationKey(path: string, lang: string): string {
  return `${path}|${lang}`;
}

function readTranslations(): Record<string, { lines: string[]; savedAt: number }> {
  try {
    const raw = localStorage.getItem(TRANSLATION_KEY);
    return raw ? JSON.parse(raw) as Record<string, { lines: string[]; savedAt: number }> : {};
  } catch {
    return {};
  }
}

export function rememberTranslation(path: string, lang: string, lines: string[]): void {
  if (!path || lines.length === 0) return;
  const all = readTranslations();
  all[translationKey(path, lang)] = { lines, savedAt: Date.now() };
  const entries = Object.entries(all)
    .sort((a, b) => b[1].savedAt - a[1].savedAt)
    .slice(0, CACHE_LIMIT);
  writeStore(TRANSLATION_KEY, Object.fromEntries(entries));
}

export function recallTranslation(path: string, lang: string): string[] | null {
  const entry = readTranslations()[translationKey(path, lang)];
  return entry && Array.isArray(entry.lines) && entry.lines.length > 0 ? entry.lines : null;
}

export function forgetTranslations(path: string): void {
  const all = readTranslations();
  let changed = false;
  for (const key of Object.keys(all)) {
    if (key.startsWith(`${path}|`)) {
      delete all[key];
      changed = true;
    }
  }
  if (changed) writeStore(TRANSLATION_KEY, all);
}

const THEME_KEY = 'acw-text-themes';

export interface ThemeClaim {
  path: string;
  film: string;
  start: number;
  index: number;
  claim: string;
}

export interface ThemeNote {
  kind: 'agree' | 'conflict' | 'only';
  text: string;
  points: Array<{ path: string; name: string; start: number; index: number; claim: string }>;
}

export interface DossierTheme {
  id: string;
  name: string;
  claims: ThemeClaim[];
  notes: ThemeNote[];
  updatedAt: number;
}

function readThemes(): DossierTheme[] {
  try {
    const raw = localStorage.getItem(THEME_KEY);
    const list = raw ? JSON.parse(raw) as DossierTheme[] : [];
    return Array.isArray(list)
      ? list.filter((item) => item?.id && item.name).map((item) => ({ ...item, notes: item.notes ?? [], claims: item.claims ?? [] }))
      : [];
  } catch {
    return [];
  }
}

export function listThemes(): DossierTheme[] {
  return readThemes().sort((a, b) => b.updatedAt - a.updatedAt);
}

/** Keep an approved title and add this recording's claims to it. */
export function fileTheme(input: { id?: string; name: string; claims: ThemeClaim[]; notes?: ThemeNote[] }): DossierTheme {
  const name = input.name.replace(/\s+/g, ' ').trim().slice(0, 80);
  const themes = readThemes();
  const found = themes.find((item) => item.id === input.id)
    ?? themes.find((item) => item.name.toLowerCase() === name.toLowerCase());
  const prior = found?.claims ?? [];
  const fresh = input.claims.filter((claim) => claim.claim.trim() && !prior.some((item) => (
    item.path === claim.path && item.index === claim.index && item.claim === claim.claim
  )));
  const next: DossierTheme = {
    id: found?.id ?? crypto.randomUUID(),
    name: found?.name || name,
    claims: [...fresh, ...prior].slice(0, 200),
    notes: [...(input.notes ?? []), ...(found?.notes ?? [])].slice(0, 40),
    updatedAt: Date.now(),
  };
  const list = [next, ...themes.filter((item) => item.id !== next.id)].slice(0, 80);
  writeStore(THEME_KEY, list);
  return next;
}

export function replaceThemes(list: DossierTheme[]): DossierTheme[] {
  const clean = list.filter((item) => item?.id && item.name).slice(0, 80).map((item) => ({
    ...item,
    claims: item.claims ?? [],
    notes: item.notes ?? [],
  }));
  writeStore(THEME_KEY, clean);
  return clean.sort((a, b) => b.updatedAt - a.updatedAt);
}
