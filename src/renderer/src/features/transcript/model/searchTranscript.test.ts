import { describe, expect, it } from 'vitest';

import { highlightParts, searchTerms, searchTranscript, speechParagraphs } from './searchTranscript';

const lines = [
  { start: 1, end: 4, text: 'Підривають разом з машиною. О, якщо це знайшов?' },
  { start: 8, end: 12, text: 'Дивимося під сідушку. Щось схоже на маячок.' },
  { start: 20, end: 24, text: 'Сьогодні в роботі над помилками.' },
];

describe('searchTranscript', () => {
  it('finds a word inside a longer spoken form', () => {
    const hits = searchTranscript(lines, 'машин');
    expect(hits.map((hit) => hit.index)).toEqual([0]);
  });

  it('finds a concrete thing and leaves the other lines alone', () => {
    const hits = searchTranscript(lines, 'маячок');
    expect(hits).toHaveLength(1);
    expect(hits[0]?.text).toContain('маячок');
  });

  it('matches a phrase even when it starts with a filler', () => {
    const hits = searchTranscript(lines, 'схоже на маячок');
    expect(hits[0]?.index).toBe(1);
  });

  it('does not treat a question made of fillers as a keyword search', () => {
    expect(searchTerms('о чём это')).toEqual([]);
    expect(searchTranscript(lines, 'о чём')).toEqual([]);
  });
});

describe('speechParagraphs', () => {
  it('joins nearby whisper cuts into one readable passage', () => {
    const paragraphs = speechParagraphs([
      { start: 0, end: 2, text: 'Підривають разом з машиною.' },
      { start: 2.2, end: 4, text: 'О, а це що з ним шоу?' },
      { start: 4.1, end: 6, text: 'Ого, а я вже думав.' },
    ]);
    expect(paragraphs).toHaveLength(1);
    expect(paragraphs[0]?.text).toContain('машиною');
    expect(paragraphs[0]?.text).toContain('шоу');
    expect(paragraphs[0]?.indexes).toEqual([0, 1, 2]);
  });

  it('starts a new passage after a pause', () => {
    const paragraphs = speechParagraphs([
      { start: 0, end: 2, text: 'Первая мысль.' },
      { start: 8, end: 10, text: 'Уже другое.' },
    ]);
    expect(paragraphs.map((item) => item.text)).toEqual(['Первая мысль.', 'Уже другое.']);
  });
});

describe('highlightParts', () => {
  it('marks the matched stem inside the original line', () => {
    const parts = highlightParts(lines[0].text, ['машин']);
    expect(parts.filter((part) => part.hit).map((part) => part.text)).toEqual(['машин']);
    expect(parts.map((part) => part.text).join('')).toBe(lines[0].text);
  });
});
