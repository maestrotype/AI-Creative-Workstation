import { describe, expect, it } from 'vitest';

import { modelReadiness } from './modelReadiness';
import { studioTab } from './studioReturn';

const mac = { mlx: { available: true }, cuda: { available: false } };

describe('modelReadiness', () => {
  it('maps engine compatibility to a user status', () => {
    expect(modelReadiness({ id: 'a', compatibility: 'limited', installed: true }, mac)).toBe('ready');
    expect(modelReadiness({ id: 'b', backends: ['cuda'], installed: false, compatibility: 'unsupported' }, mac)).toBe('unsupported');
    expect(modelReadiness({ id: 'c', backends: ['mlx'], installed: false, compatibility: 'unsupported' }, mac)).toBe('not_installed');
    expect(modelReadiness({
      id: 'd',
      backends: ['mlx'],
      installed: true,
      compatibility: 'unsupported',
      compatibility_reasons: ['available memory is below the required budget plus reserve'],
    }, mac)).toBe('low_memory');
  });
});

describe('studioTab', () => {
  it('opens the right section for each kind of link', () => {
    expect(studioTab(new URLSearchParams(''))).toBe('overview');
    expect(studioTab(new URLSearchParams('from=/create'))).toBe('models');
    expect(studioTab(new URLSearchParams('family=video'))).toBe('models');
    expect(studioTab(new URLSearchParams('tab=cloud&from=/create'))).toBe('cloud');
  });
});
