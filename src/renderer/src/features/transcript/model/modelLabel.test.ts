import { describe, expect, it } from 'vitest';

import { modelLabel } from './modelLabel';

describe('modelLabel', () => {
  it('reads a local Qwen id as a short name', () => {
    expect(modelLabel('qwen3.8-27b-mlx')).toBe('Qwen 3.8 27B');
    expect(modelLabel('other', 'qwen3-8b')).toBe('Qwen 3 8B');
    expect(modelLabel('custom-model')).toBe('custom model');
  });
});
