import { describe, expect, it } from 'vitest';

import { resolveVideoSpeech } from './spokenLine';

describe('resolveVideoSpeech', () => {
  it('takes the line written after говорит when the speech field is empty', () => {
    const resolved = resolveVideoSpeech(
      'встает и говорит - Дрома свободен и больше не служит Мазепе. Персонаж естественно произносит реплику: живая артикуляция и подходящая мимика.',
      '',
    );
    expect(resolved.line).toBe('Дрома свободен и больше не служит Мазепе.');
    expect(resolved.visual).toBe('встает и говорит');
  });

  it('keeps an explicit speech field and drops the stage direction from the camera prompt', () => {
    const resolved = resolveVideoSpeech(
      'встает и говорит. Персонаж естественно произносит реплику: живая артикуляция.',
      'Дрома свободен',
    );
    expect(resolved.line).toBe('Дрома свободен');
    expect(resolved.visual).toBe('встает и говорит.');
  });

  it('leaves a prompt without a spoken line untouched', () => {
    const resolved = resolveVideoSpeech('медленный наезд на товар', '');
    expect(resolved.line).toBe('');
    expect(resolved.visual).toBe('медленный наезд на товар');
  });
});
