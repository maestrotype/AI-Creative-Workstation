import { describe, expect, it } from 'vitest';

import {
  ALL_TOPICS,
  assignTopic,
  groupByTopic,
  loadShelfView,
  saveShelfView,
  setHidden,
  topicOf,
  visibleThemes,
  type ShelfView,
} from './shelfView';
import type { DossierTheme } from './transcriptDoc';

const base: ShelfView = { hidden: [], topics: {}, filter: ALL_TOPICS, grouped: false, collapsed: false };
const claim = (path: string) => ({ path, film: path, start: 0, index: 0, claim: 'claim' });
const theme = (name: string, paths: string[]): DossierTheme => ({
  id: name,
  name,
  claims: paths.map(claim),
  notes: [{ kind: 'agree', text: 'note', points: [] }],
  updatedAt: 1,
});

describe('review shelf view', () => {
  it('hides and restores recordings', () => {
    const hidden = setHidden(setHidden(base, ['a', 'b'], true), ['a'], true);
    expect(hidden.hidden.sort()).toEqual(['a', 'b']);
    expect(setHidden(hidden, ['a'], false).hidden).toEqual(['b']);
  });

  it('prefers a manual topic over the knowledge theme', () => {
    const themes = [theme('News', ['a'])];
    expect(topicOf(base, themes, 'a')).toBe('News');
    expect(topicOf(assignTopic(base, ['a'], '  business ', ['Business']), themes, 'a')).toBe('Business');
    expect(topicOf(assignTopic(base, ['a'], ''), themes, 'a')).toBe('');
  });

  it('groups by topic with untagged recordings last', () => {
    const groups = groupByTopic(['', 'Tech', 'art', 'tech'], (item) => item);
    expect(groups.map((group) => [group.topic, group.items.length])).toEqual([['art', 1], ['Tech', 2], ['', 1]]);
  });

  it('removes hidden recordings from knowledge', () => {
    const shown = visibleThemes([theme('News', ['a']), theme('Mixed', ['a', 'b']), theme('Kept', ['c'])], ['a']);
    expect(shown.map((item) => item.name)).toEqual(['Mixed', 'Kept']);
    expect(shown[0].claims.map((item) => item.path)).toEqual(['b']);
    expect(shown[0].notes).toEqual([]);
    expect(shown[1].notes).toHaveLength(1);
  });

  it('survives a reload', () => {
    const store = new Map<string, string>();
    Object.defineProperty(globalThis, 'localStorage', {
      configurable: true,
      value: {
        getItem: (key: string) => store.get(key) ?? null,
        setItem: (key: string, value: string) => { store.set(key, value); },
      },
    });
    const view = { ...assignTopic(setHidden(base, ['a'], true), ['b'], 'Business'), filter: 'Business', grouped: true };
    saveShelfView(view);
    expect(loadShelfView()).toEqual(view);
  });
});
