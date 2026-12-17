import { describe, expect, it } from 'vitest';

import { stillFromState } from './resultStill';

describe('stillFromState', () => {
  it('uses the poster of a video reference when there is no photo', () => {
    const still = stillFromState({
      referenceImages: [{
        name: 'clip.mp4',
        kind: 'video',
        sourcePath: '/clips/clip.mp4',
        dataUrl: 'data:image/jpeg;base64,AAAA',
      }],
      result: null,
      clipStillPath: null,
    });
    expect(still.path).toBeUndefined();
    expect(still.dataUrl).toBe('data:image/jpeg;base64,AAAA');
  });

  it('keeps a real photo ahead of a video poster', () => {
    const still = stillFromState({
      referenceImages: [
        { name: 'clip.mp4', kind: 'video', sourcePath: '/clips/clip.mp4', dataUrl: 'data:image/jpeg;base64,POSTER' },
        { name: 'face.jpg', kind: 'image', sourcePath: '/photos/face.jpg', dataUrl: 'data:image/jpeg;base64,FACE' },
      ],
      result: null,
      clipStillPath: null,
    });
    expect(still.path).toBe('/photos/face.jpg');
  });
});
