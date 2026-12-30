import { describe, expect, it } from 'vitest';
import i18n from 'i18next';

import { autoModelSummary } from './autoModelSummary';

void i18n.init({
  lng: 'en',
  interpolation: { escapeValue: false },
  resources: { en: { translation: {
    create: {
      auto_pick: '{{name}} · {{format}}',
      auto_pick_local: '{{name}} · local',
    },
  } } },
});

describe('autoModelSummary', () => {
  it('formats advice without the engine log line', () => {
    expect(autoModelSummary({
      displayName: 'FLUX.1 Dev',
      format: 'MPS / Metal',
      hint: 'Auto-selected: FLUX.1 Dev [MPS / Metal] for M4 Max.',
    }, i18n.t.bind(i18n))).toBe('FLUX.1 Dev · MPS / Metal');
    expect(autoModelSummary({ displayName: 'XTTS', format: 'local' }, i18n.t.bind(i18n))).toBe('XTTS · local');
  });
});