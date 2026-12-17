import { afterEach, describe, expect, it } from 'vitest';

import {
  filmsOnDesk,
  forgetAsk,
  listShelf,
  recallAsk,
  recallTranscript,
  rememberAsk,
  rememberShelf,
  rememberTranscript,
} from './transcriptDoc';

const store = new Map<string, string>();

afterEach(() => {
  store.clear();
});

function installStorage(): void {
  const localStorage = {
    getItem: (key: string) => store.get(key) ?? null,
    setItem: (key: string, value: string) => {
      store.set(key, value);
    },
    removeItem: (key: string) => {
      store.delete(key);
    },
  };
  Object.defineProperty(globalThis, 'localStorage', { value: localStorage, configurable: true });
}

describe('review history', () => {
  it('keeps the previous film when a new one is opened', () => {
    const project = [{ path: '/clips/whatsapp.mp4', name: 'WhatsApp', kind: 'video' }];
    const first = { path: '/youtube/one.m4a', name: 'First', kind: 'audio', poster: '/youtube/one.jpg', savedAt: 2 };
    const second = { path: '/youtube/two.m4a', name: 'Second', kind: 'audio', savedAt: 3 };
    const films = filmsOnDesk(project, [second, first], null);
    expect(films.map((item) => item.path)).toEqual([
      '/clips/whatsapp.mp4',
      '/youtube/two.m4a',
      '/youtube/one.m4a',
    ]);
  });

  it('stores speech and the last answer separately for each film', () => {
    installStorage();
    rememberTranscript({
      path: '/youtube/one.m4a',
      name: 'First',
      language: 'ru',
      fullText: 'речь',
      segments: [{ start: 0, end: 1, text: 'речь' }],
    });
    rememberAsk('/youtube/one.m4a', {
      mode: 'summary',
      question: 'дай обзор',
      answer: { answer: 'Обзор первого.', found: true, ok: true, hits: [] },
    });
    rememberShelf({ path: '/youtube/two.m4a', name: 'Second', kind: 'audio' });
    rememberTranscript({
      path: '/youtube/two.m4a',
      name: 'Second',
      language: 'en',
      fullText: 'speech',
      segments: [{ start: 0, end: 1, text: 'speech' }],
    });

    expect(recallTranscript('/youtube/one.m4a')?.fullText).toBe('речь');
    expect(recallAsk('/youtube/one.m4a')?.answer?.answer).toBe('Обзор первого.');
    expect(listShelf().map((item) => item.path).sort()).toEqual([
      '/youtube/one.m4a',
      '/youtube/two.m4a',
    ]);

    forgetAsk('/youtube/one.m4a');
    expect(recallAsk('/youtube/one.m4a')).toBeNull();
    expect(recallTranscript('/youtube/one.m4a')?.fullText).toBe('речь');
  });
});
