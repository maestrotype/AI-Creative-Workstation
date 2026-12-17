export interface TranscriptSegment {
  start: number;
  end: number;
  text: string;
}

export interface SpeechParagraph {
  start: number;
  end: number;
  text: string;
  indexes: number[];
}

/** Whisper lines are cuts, not sentences. Join them into speech you can read. */
export function speechParagraphs(
  segments: readonly TranscriptSegment[],
  gapSec = 1.4,
): SpeechParagraph[] {
  const paragraphs: SpeechParagraph[] = [];
  segments.forEach((segment, index) => {
    const text = segment.text.trim();
    if (!text) return;
    const prev = paragraphs[paragraphs.length - 1];
    const gap = prev ? segment.start - prev.end : gapSec;
    if (prev && gap < gapSec && prev.text.length < 480) {
      prev.end = Math.max(prev.end, segment.end);
      prev.text = `${prev.text} ${text}`;
      prev.indexes.push(index);
      return;
    }
    paragraphs.push({
      start: segment.start,
      end: segment.end,
      text,
      indexes: [index],
    });
  });
  return paragraphs;
}

export interface TranscriptHit {
  index: number;
  score: number;
  start: number;
  end: number;
  text: string;
}

const STOP = new Set([
  'и', 'а', 'но', 'или', 'да', 'не', 'ни', 'же', 'бы', 'ли', 'то', 'это', 'эта', 'эти', 'этот',
  'в', 'во', 'на', 'по', 'к', 'ко', 'с', 'со', 'у', 'о', 'об', 'про', 'от', 'до', 'за', 'из', 'для',
  'что', 'чем', 'чего', 'чему', 'как', 'где', 'когда', 'там', 'тут', 'вот', 'уже', 'ещё', 'еще',
  'есть', 'был', 'была', 'было', 'были', 'быть',
  'the', 'a', 'an', 'of', 'to', 'in', 'on', 'for', 'and', 'or', 'is', 'are', 'was', 'about', 'there',
]);

export function foldText(value: string): string {
  return value.toLocaleLowerCase('ru').replace(/ё/g, 'е');
}

function escapeReg(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

/** Words worth matching. Short fillers («о», «про», «есть») are dropped. */
export function searchTerms(query: string): string[] {
  const folded = foldText(query).replace(/[^\p{L}\p{N}\s]+/gu, ' ');
  const seen = new Set<string>();
  const terms: string[] = [];
  for (const word of folded.split(/\s+/)) {
    if (word.length < 3 || STOP.has(word) || seen.has(word)) continue;
    seen.add(word);
    terms.push(word);
  }
  return terms;
}

/**
 * Find spoken lines that contain the words, or the whole phrase.
 * A concept that is never said in these words is left for the model.
 */
export function searchTranscript(
  segments: readonly TranscriptSegment[],
  query: string,
): TranscriptHit[] {
  const phrase = foldText(query).replace(/[^\p{L}\p{N}\s]+/gu, ' ').replace(/\s+/g, ' ').trim();
  const terms = searchTerms(query);
  if (phrase.length < 4 && terms.length === 0) return [];

  const hits: TranscriptHit[] = [];
  segments.forEach((segment, index) => {
    const folded = foldText(segment.text);
    let score = 0;
    if (phrase.length >= 4 && folded.includes(phrase)) score += 5;
    for (const term of terms) {
      const boundary = new RegExp(`(^|[^\\p{L}\\p{N}])${escapeReg(term)}`, 'u');
      if (boundary.test(folded)) score += 3;
      else if (folded.includes(term)) score += 1;
    }
    if (score <= 0) return;
    hits.push({
      index,
      score,
      start: segment.start,
      end: segment.end,
      text: segment.text,
    });
  });
  hits.sort((a, b) => b.score - a.score || a.start - b.start);
  return hits;
}

export function highlightParts(
  text: string,
  terms: readonly string[],
): Array<{ text: string; hit: boolean }> {
  if (!terms.length || !text) return [{ text, hit: false }];
  const folded = foldText(text);
  if (folded.length !== text.length) return [{ text, hit: false }];

  const ranges: Array<[number, number]> = [];
  for (const term of terms) {
    if (!term) continue;
    let from = 0;
    while (from < folded.length) {
      const at = folded.indexOf(term, from);
      if (at < 0) break;
      ranges.push([at, at + term.length]);
      from = at + term.length;
    }
  }
  if (!ranges.length) return [{ text, hit: false }];
  ranges.sort((a, b) => a[0] - b[0] || b[1] - a[1]);

  const merged: Array<[number, number]> = [];
  for (const range of ranges) {
    const last = merged[merged.length - 1];
    if (!last || range[0] > last[1]) merged.push([range[0], range[1]]);
    else last[1] = Math.max(last[1], range[1]);
  }

  const parts: Array<{ text: string; hit: boolean }> = [];
  let cursor = 0;
  for (const [start, end] of merged) {
    if (start > cursor) parts.push({ text: text.slice(cursor, start), hit: false });
    parts.push({ text: text.slice(start, end), hit: true });
    cursor = end;
  }
  if (cursor < text.length) parts.push({ text: text.slice(cursor), hit: false });
  return parts;
}
