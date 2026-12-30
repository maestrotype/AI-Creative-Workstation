import { tr } from './ui-language';
import { isAbsolute, join, resolve, sep } from 'path';

export type YoutubeDownloadKind = 'audio' | 'video';

export const YOUTUBE_DOWNLOAD_DIR_KEY = 'YOUTUBE_DOWNLOAD_DIR';

const BLOCKED_ROOTS = [
  '/System',
  '/usr',
  '/bin',
  '/sbin',
  '/etc',
  '/var',
  '/private',
  '/Library',
  '/Applications',
  '/dev',
  '/opt',
];

export function defaultYoutubeDownloadDir(home: string): string {
  return join(home, 'Documents', 'Canvas', 'YouTube');
}

export function assertDownloadDir(raw: string): string {
  const trimmed = raw.trim();
  if (!trimmed || !isAbsolute(trimmed)) {
    throw new Error(tr('Нужен полный путь к папке.', 'A full folder path is required.'));
  }
  const dir = resolve(trimmed);
  if (dir === sep || dir === '/') {
    throw new Error(tr('Эту системную папку нельзя использовать. Выберите папку в Документах или на диске.', 'This system folder cannot be used. Choose a folder in Documents or on another drive.'));
  }
  for (const root of BLOCKED_ROOTS) {
    if (dir === root || dir.startsWith(root + sep)) {
      throw new Error(tr('Эту системную папку нельзя использовать. Выберите папку в Документах или на диске.', 'This system folder cannot be used. Choose a folder in Documents or on another drive.'));
    }
  }
  return dir;
}

export function youtubeDownloadArgs(kind: YoutubeDownloadKind, dir: string, pageUrl: string): string[] {
  const output = join(dir, '%(title).80s [%(id)s].%(ext)s');
  const tail = [
    '-o', output,
    '--print', 'after_move:filepath:%(filepath)s',
    '--print', 'after_move:title:%(title)s',
    pageUrl,
  ];
  if (kind === 'audio') {
    return [
      '--no-playlist',
      '--no-warnings',
      '--no-mtime',
      '-f', 'bestaudio/best',
      '-x',
      '--audio-format', 'mp3',
      '--audio-quality', '0',
      ...tail,
    ];
  }
  return [
    '--no-playlist',
    '--no-warnings',
    '--no-mtime',
    '-f', 'bv*[ext=mp4]+ba[ext=m4a]/b[ext=mp4]/bv*+ba/b',
    '--merge-output-format', 'mp4',
    ...tail,
  ];
}

export function parseYtDlpPrint(stdout: string): { path: string; title: string } {
  let path = '';
  let title = '';
  for (const line of stdout.split('\n')) {
    if (line.startsWith('filepath:')) path = line.slice('filepath:'.length).trim();
    if (line.startsWith('title:')) title = line.slice('title:'.length).trim();
  }
  return { path, title };
}
