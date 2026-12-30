import { afterEach, describe, expect, it, vi } from 'vitest';

import { pickPromptFilmVideoModel, planFilmShots, startPromptFilm } from './promptFilm';

afterEach(() => {
  vi.unstubAllGlobals();
});

describe('planFilmShots', () => {
  it('returns nothing for an empty prompt', () => {
    expect(planFilmShots('   ')).toEqual([]);
  });

  it('splits a numbered list into shots', () => {
    const shots = planFilmShots('1. Hero walks in\n2. She opens the case\n3. Logo end card');
    expect(shots).toHaveLength(3);
    expect(shots[0]?.prompt).toBe('Hero walks in');
    expect(shots[2]?.prompt).toBe('Logo end card');
  });

  it('splits then / затем beats', () => {
    const shots = planFilmShots('A courier rides through rain затем he leaves the parcel at the door');
    expect(shots).toHaveLength(2);
    expect(shots[1]?.prompt).toMatch(/parcel/);
  });

  it('turns one sentence into three cinematic beats and caps at six', () => {
    expect(planFilmShots('A glass bottle on wet stone')).toHaveLength(3);
    const many = planFilmShots('1. a\n2. b\n3. c\n4. d\n5. e\n6. f\n7. g');
    expect(many).toHaveLength(6);
  });
});

describe('pickPromptFilmVideoModel', () => {
  it('prefers a ready cloud model over local TI2V', () => {
    expect(pickPromptFilmVideoModel([
      { id: 'Anes1032/Wan2.2-TI2V-5B-mlx-q8', type: 'video', status: 'ready' },
      { id: 'kling-ai/kling-4.0', type: 'video', status: 'ready' },
      { id: 'seedance/seedance-2.5', type: 'video', status: 'ready' },
    ])).toBe('seedance/seedance-2.5');
  });

  it('keeps an explicit active model when it is ready', () => {
    expect(pickPromptFilmVideoModel([
      { id: 'seedance/seedance-2.5', type: 'video', status: 'ready' },
      { id: 'luma/dream-machine-1.6', type: 'video', status: 'ready' },
    ], 'luma/dream-machine-1.6')).toBe('luma/dream-machine-1.6');
  });
});

describe('startPromptFilm', () => {
  it('films each planned shot and saves them onto a new project', async () => {
    let saved: any = null;
    const generateVideo = vi.fn()
      .mockResolvedValueOnce({ file_path: '/tmp/shot-1.mp4', model_id: 'seedance/seedance-2.5', quality: { duration_sec: 5 } })
      .mockResolvedValueOnce({ file_path: '/tmp/shot-2.mp4', model_id: 'seedance/seedance-2.5', quality: { duration_sec: 5 } })
      .mockResolvedValueOnce({ file_path: '/tmp/shot-3.mp4', model_id: 'seedance/seedance-2.5', quality: { duration_sec: 5 } });
    vi.stubGlobal('window', {
      api: {
        getModels: vi.fn().mockResolvedValue([{ id: 'seedance/seedance-2.5', type: 'video', status: 'ready' }]),
        getActiveVideoModel: vi.fn().mockResolvedValue('auto'),
        generateImage: vi.fn().mockResolvedValue({ file_path: '/tmp/still.jpg' }),
        generateVideo,
        createProject: vi.fn().mockResolvedValue({
          id: 'film-1',
          name: 'Untitled',
          scenes: [],
          shots: [],
          timeline: null,
        }),
        saveProject: vi.fn().mockImplementation(async (doc) => { saved = doc; }),
      },
    });
    vi.stubGlobal('localStorage', {
      getItem: vi.fn(),
      setItem: vi.fn(),
    });

    const result = await startPromptFilm({
      prompt: 'A glass bottle on wet stone',
      untitled: 'Untitled',
    });

    expect(generateVideo).toHaveBeenCalledTimes(3);
    expect(result.projectId).toBe('film-1');
    expect(saved?.brief).toBe('A glass bottle on wet stone');
    expect(saved?.scenes).toHaveLength(3);
    expect(saved?.shots).toHaveLength(3);
    expect(saved?.scenes?.[0]?.clipPath).toBe('/tmp/shot-1.mp4');
  });
});
