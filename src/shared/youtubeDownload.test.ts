import { join } from 'path';
import { describe, expect, it } from 'vitest';

import {
  assertDownloadDir,
  defaultYoutubeDownloadDir,
  parseYtDlpPrint,
  youtubeDownloadArgs,
} from './youtubeDownload';

describe('youtube download folder', () => {
  it('defaults to Documents/Canvas/YouTube so the files have one visible place', () => {
    expect(defaultYoutubeDownloadDir('/Users/me')).toBe('/Users/me/Documents/Canvas/YouTube');
  });

  it('keeps a user folder and refuses system roots', () => {
    expect(assertDownloadDir('/Users/me/Music/Inbox')).toBe('/Users/me/Music/Inbox');
    expect(assertDownloadDir('/Volumes/Media/YouTube')).toBe('/Volumes/Media/YouTube');
    expect(() => assertDownloadDir('/usr/local')).toThrow(/системн/i);
    expect(() => assertDownloadDir('/Users/me/../../usr/bin')).toThrow(/системн/i);
    expect(() => assertDownloadDir('relative/folder')).toThrow(/полный путь/i);
  });
});

describe('youtube download command', () => {
  it('extracts mp3 into the chosen folder', () => {
    const args = youtubeDownloadArgs('audio', '/Users/me/Documents/Canvas/YouTube', 'https://www.youtube.com/watch?v=abcdefghijk');
    expect(args).toContain('--audio-format');
    expect(args).toContain('mp3');
    expect(args).toContain(join('/Users/me/Documents/Canvas/YouTube', '%(title).80s [%(id)s].%(ext)s'));
    expect(args.at(-1)).toBe('https://www.youtube.com/watch?v=abcdefghijk');
  });

  it('saves a merged mp4 into the same folder', () => {
    const args = youtubeDownloadArgs('video', '/Users/me/Documents/Canvas/YouTube', 'https://www.youtube.com/watch?v=abcdefghijk');
    expect(args).toContain('--merge-output-format');
    expect(args).toContain('mp4');
    expect(args).not.toContain('mp3');
  });

  it('reads the saved path and title from yt-dlp', () => {
    expect(parseYtDlpPrint('filepath:/tmp/Song [abc].mp3\ntitle:Song\n')).toEqual({
      path: '/tmp/Song [abc].mp3',
      title: 'Song',
    });
  });
});
