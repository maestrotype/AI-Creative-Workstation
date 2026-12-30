import type { DossierTheme } from './transcriptDoc';

/** Filter value for every topic. */
export const ALL_TOPICS = '*';
/** Filter and group value for recordings without a topic. */
export const NO_TOPIC = '';

export interface ShelfView {
  hidden: string[];
  /** Manually assigned topic per path. An empty string clears an inherited topic. */
  topics: Record<string, string>;
  filter: string;
  grouped: boolean;
  collapsed: boolean;
}

export interface TopicGroup<T> {
  topic: string;
  items: T[];
}

const VIEW_KEY = 'acw-text-shelf-view';

const DEFAULT_VIEW: ShelfView = { hidden: [], topics: {}, filter: ALL_TOPICS, grouped: false, collapsed: false };

export function cleanTopic(raw: string): string {
  const topic = raw.replace(/\s+/g, ' ').trim().slice(0, 60);
  return topic === ALL_TOPICS ? '' : topic;
}

export function loadShelfView(): ShelfView {
  try {
    const raw = localStorage.getItem(VIEW_KEY);
    if (!raw) return DEFAULT_VIEW;
    const saved = JSON.parse(raw) as Partial<ShelfView>;
    const topics: Record<string, string> = {};
    for (const [path, topic] of Object.entries(saved.topics ?? {})) {
      if (typeof topic === 'string') topics[path] = cleanTopic(topic);
    }
    return {
      hidden: Array.isArray(saved.hidden) ? saved.hidden.filter((path) => typeof path === 'string') : [],
      topics,
      filter: typeof saved.filter === 'string' ? saved.filter : ALL_TOPICS,
      grouped: saved.grouped === true,
      collapsed: saved.collapsed === true,
    };
  } catch {
    return DEFAULT_VIEW;
  }
}

export function saveShelfView(view: ShelfView): void {
  try {
    localStorage.setItem(VIEW_KEY, JSON.stringify(view));
  } catch {
    /* ignore quota */
  }
}

export function setHidden(view: ShelfView, paths: string[], hidden: boolean): ShelfView {
  const rest = view.hidden.filter((path) => !paths.includes(path));
  return { ...view, hidden: hidden ? [...rest, ...new Set(paths)] : rest };
}

/** Reuse the spelling of an existing topic that differs only by case. */
export function assignTopic(view: ShelfView, paths: string[], raw: string, known: string[] = []): ShelfView {
  const cleaned = cleanTopic(raw);
  const topic = known.find((item) => item.toLowerCase() === cleaned.toLowerCase()) ?? cleaned;
  const topics = { ...view.topics };
  for (const path of paths) topics[path] = topic;
  return { ...view, topics };
}

/** Manual topic first, then the knowledge theme the recording was filed under. */
export function topicOf(view: ShelfView, themes: DossierTheme[], path: string): string {
  const manual = view.topics[path];
  if (manual !== undefined) return manual;
  return themes.find((theme) => theme.claims.some((claim) => claim.path === path))?.name ?? NO_TOPIC;
}

/** Named topics alphabetically, recordings without a topic last. */
export function groupByTopic<T>(items: T[], topicFor: (item: T) => string): TopicGroup<T>[] {
  const groups = new Map<string, TopicGroup<T>>();
  for (const item of items) {
    const topic = topicFor(item);
    const key = topic.toLowerCase();
    const group = groups.get(key) ?? { topic, items: [] };
    group.items.push(item);
    groups.set(key, group);
  }
  return [...groups.values()].sort((a, b) => {
    if (a.topic === NO_TOPIC) return 1;
    if (b.topic === NO_TOPIC) return -1;
    return a.topic.localeCompare(b.topic);
  });
}

export function sameTopic(a: string, b: string): boolean {
  return a.toLowerCase() === b.toLowerCase();
}

/** Knowledge themes without anything that came from hidden recordings. */
export function visibleThemes(themes: DossierTheme[], hidden: string[]): DossierTheme[] {
  if (hidden.length === 0) return themes;
  return themes.flatMap((theme) => {
    const claims = theme.claims.filter((claim) => !hidden.includes(claim.path));
    if (claims.length === theme.claims.length) return [theme];
    if (claims.length === 0) return [];
    // Notes summarise several recordings at once, so none of them is safe to keep.
    return [{ ...theme, claims, notes: [] }];
  });
}
