import { afterEach, describe, expect, it, vi } from 'vitest';

import { isVoiceoverIntent, startProjectFromVideo } from './startVoiceover';

afterEach(() => {
  vi.unstubAllGlobals();
});

describe('isVoiceoverIntent', () => {
  it('recognises a request to replace speech on a finished video', () => {
    expect(isVoiceoverIntent(
      'Проанализируй видео, нужно переделать озвучку голосом из моих ресурсов которые сохранены',
    )).toBe(true);
    expect(isVoiceoverIntent('Replace the voiceover with my sample')).toBe(true);
  });

  it('leaves picture prompts on the create page', () => {
    expect(isVoiceoverIntent('Серая шёлковая сумка по этой кожаной')).toBe(false);
    expect(isVoiceoverIntent('Титр для админки 3D Store')).toBe(false);
  });
});

describe('startProjectFromVideo', () => {
  it('seeds a known line as a ready script without analyzing silent video', async () => {
    let saved: any = null;
    vi.stubGlobal('window', {
      api: {
        createProject: vi.fn().mockResolvedValue({
          id: 'project-1',
          exportSettings: { preset: 'youtube-1080p', width: 1920, height: 1080, fps: 30, audioPolicy: 'duck' },
        }),
        importIntoProject: vi.fn().mockResolvedValue({
          file_path: '/project/clip.mp4',
          poster_path: '/project/poster.jpg',
        }),
        probeMediaDuration: vi.fn().mockResolvedValue(8),
        saveProject: vi.fn().mockImplementation(async (doc) => { saved = doc; }),
        deleteProject: vi.fn(),
      },
    });

    await startProjectFromVideo('/source/clip.mp4', {
      untitled: 'Без названия',
      chapterTitle: 'Видео',
      voice: true,
      brief: 'Визуальный промпт',
      spokenLine: '  Привет, это готовая реплика.  ',
    });

    expect(saved.brief).toBe('Визуальный промпт');
    expect(saved.scenes[0].prompt).toBe('Привет, это готовая реплика.');
    expect(saved.voiceover.status).toBe('scripted');
    expect(saved.voiceover.sourceBinId).toBe(saved.timeline.bins[0].id);
    expect(saved.voiceover.script.meta.provider).toBe('known_line');
    expect(saved.voiceover.script.segments[0]).toMatchObject({
      start_sec: 0,
      end_sec: 8,
      text: 'Привет, это готовая реплика.',
    });
  });
});
