import { afterEach, describe, expect, it, vi } from 'vitest';

import { runVideoGeneration } from './generationApi';

afterEach(() => {
  vi.unstubAllGlobals();
});

describe('runVideoGeneration', () => {
  it('passes and preserves the spoken line separately from the visual prompt', async () => {
    const generateVideo = vi.fn().mockResolvedValue({
      job_id: 'video-1',
      file_path: '/generated/video.mp4',
      capability: 'IMAGE_TO_VIDEO',
      prompt_consumed: true,
      provider_id: 'wan',
      status: 'completed',
      voice_applied: true,
      lip_sync_mode: 'neural_local',
      postgen_warnings: [],
    });
    vi.stubGlobal('window', { api: { generateVideo } });

    const task = runVideoGeneration({
      prompt: 'Персонаж улыбается в кадре',
      spokenLine: 'Я рада вас видеть',
      format: 'wide',
    }, () => undefined);
    const result = await task.promise;

    expect(generateVideo).toHaveBeenCalledWith(expect.objectContaining({
      prompt: 'Персонаж улыбается в кадре',
      spoken_line: 'Я рада вас видеть',
    }));
    expect(result.spokenLine).toBe('Я рада вас видеть');
    expect(result.voiceApplied).toBe(true);
    expect(result.lipSyncMode).toBe('neural_local');
  });
});
