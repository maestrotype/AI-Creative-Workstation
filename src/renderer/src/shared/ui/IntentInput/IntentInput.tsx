/**
 * IntentInput — the shared "describe your idea" command bar.
 *
 * Attach reference photos via paperclip, drag-and-drop, or paste (Ctrl/Cmd+V).
 */
import { useEffect, useId, useRef, useState } from 'react';
import type { ClipboardEvent, DragEvent, KeyboardEvent, ReactNode } from 'react';

import { ArrowUpIcon, PaperclipIcon, XIcon } from '../icons';
import styles from './IntentInput.module.css';

export interface ReferenceImage {
  dataUrl: string;
  name: string;
  kind?: 'image' | 'video';
  sourcePath?: string;
}

export interface IntentInputProps {
  readonly value: string;
  readonly onChange: (value: string) => void;
  readonly onSubmit: () => void;
  readonly placeholder?: string;
  readonly hint?: string;
  readonly isDisabled?: boolean;
  readonly references?: readonly ReferenceImage[];
  readonly onReferencesChange?: (images: ReferenceImage[]) => void;
  readonly maxPhotos?: number;
}

const IMAGE_TYPES = new Set(['image/png', 'image/jpeg', 'image/webp', 'image/gif', 'image/bmp']);
const VIDEO_EXT = /\.(mp4|mov|m4v|webm|mkv)$/i;
const MAX_EDGE = 1280;
const DEFAULT_MAX_PHOTOS = 4;

function isImageFile(file: File): boolean {
  return file.type.startsWith('image/')
    || IMAGE_TYPES.has(file.type)
    || /\.(png|jpe?g|webp|gif|bmp)$/i.test(file.name);
}

function isVideoFile(file: File): boolean {
  return file.type.startsWith('video/') || VIDEO_EXT.test(file.name);
}

function isMediaFile(file: File): boolean {
  return isImageFile(file) || isVideoFile(file);
}

function filesFromList(list: FileList | File[] | null | undefined): File[] {
  if (!list) return [];
  return Array.from(list).filter(isMediaFile);
}

export function mediaFilesFromClipboard(data: DataTransfer | null): File[] {
  const dt = data;
  if (!dt) return [];
  const fromFiles = filesFromList(dt.files);
  if (fromFiles.length > 0) return fromFiles;
  const fromItems: File[] = [];
  for (const item of Array.from(dt.items)) {
    if (item.kind === 'file') {
      const file = item.getAsFile();
      if (file && isMediaFile(file)) fromItems.push(file);
    }
  }
  return fromItems;
}

function diskPathOf(file: File): string | undefined {
  const fromApi = window.api?.getPathForFile?.(file);
  if (fromApi && fromApi.length > 1) return fromApi;
  const path = (file as File & { path?: string }).path;
  return path && path.length > 1 ? path : undefined;
}

const VIDEO_FRAME_TIMEOUT_MS = 12_000;

/** Extract a small JPEG poster — never read the whole video as base64. */
export async function videoToFrame(file: File, timeoutMs = VIDEO_FRAME_TIMEOUT_MS): Promise<string> {
  const url = URL.createObjectURL(file);
  try {
    const video = document.createElement('video');
    video.muted = true;
    video.playsInline = true;
    video.preload = 'metadata';
    const frame = await new Promise<string>((resolve, reject) => {
      const timer = window.setTimeout(() => {
        reject(new Error('Video is taking too long to open. Use a shorter clip or a still frame.'));
      }, timeoutMs);
      const fail = (message: string) => {
        window.clearTimeout(timer);
        reject(new Error(message));
      };
      const ok = (dataUrl: string) => {
        window.clearTimeout(timer);
        resolve(dataUrl);
      };
      video.onerror = () => fail('Could not read video');
      video.onloadeddata = () => {
        const t = Number.isFinite(video.duration) && video.duration > 0
          ? Math.min(0.8, video.duration * 0.08)
          : 0;
        try {
          video.currentTime = t;
        } catch {
          fail('Could not seek video');
        }
      };
      video.onseeked = () => {
        const w = Math.max(1, video.videoWidth || 1280);
        const h = Math.max(1, video.videoHeight || 720);
        const scale = Math.min(1, MAX_EDGE / Math.max(w, h));
        const canvas = document.createElement('canvas');
        canvas.width = Math.max(1, Math.round(w * scale));
        canvas.height = Math.max(1, Math.round(h * scale));
        const ctx = canvas.getContext('2d');
        if (!ctx) {
          fail('Could not read video frame');
          return;
        }
        ctx.drawImage(video, 0, 0, canvas.width, canvas.height);
        ok(canvas.toDataURL('image/jpeg', 0.82));
      };
      video.src = url;
    });
    return frame;
  } finally {
    URL.revokeObjectURL(url);
  }
}

async function fileToReference(file: File): Promise<ReferenceImage> {
  const sourcePath = diskPathOf(file);
  if (sourcePath) {
    await window.api?.rememberDroppedMedia?.(sourcePath);
  }
  if (isVideoFile(file)) {
    let dataUrl = '';
    try {
      dataUrl = await videoToFrame(file);
    } catch {
      // Keep the disk path; UI can show a video badge without a poster.
      dataUrl = '';
    }
    return {
      dataUrl,
      name: file.name || 'video-frame.jpg',
      kind: 'video',
      sourcePath,
    };
  }
  const bitmap = await createImageBitmap(file);
  const scale = Math.min(1, MAX_EDGE / Math.max(bitmap.width, bitmap.height));
  const width = Math.max(1, Math.round(bitmap.width * scale));
  const height = Math.max(1, Math.round(bitmap.height * scale));
  const canvas = document.createElement('canvas');
  canvas.width = width;
  canvas.height = height;
  const ctx = canvas.getContext('2d');
  if (!ctx) {
    bitmap.close();
    throw new Error('Could not read image');
  }
  ctx.drawImage(bitmap, 0, 0, width, height);
  bitmap.close();
  return {
    dataUrl: canvas.toDataURL('image/jpeg', 0.88),
    name: file.name || 'pasted-image.jpg',
    kind: 'image',
    sourcePath,
  };
}

export function IntentInput({
  value,
  onChange,
  onSubmit,
  placeholder = 'Describe what you want to create…',
  hint,
  isDisabled = false,
  references = [],
  onReferencesChange,
  maxPhotos = DEFAULT_MAX_PHOTOS,
}: IntentInputProps): ReactNode {
  const inputId = useId();
  const fileInputRef = useRef<HTMLInputElement>(null);
  const [isDragOver, setIsDragOver] = useState(false);
  const canSubmit = value.trim().length > 0 && !isDisabled;
  const canAttach = Boolean(onReferencesChange) && references.length < maxPhotos && !isDisabled;

  async function ingestFiles(files: File[]): Promise<void> {
    if (!onReferencesChange || files.length === 0 || isDisabled) return;
    const room = maxPhotos - references.length;
    if (room <= 0) return;
    try {
      const added = await Promise.all(files.slice(0, room).map(fileToReference));
      onReferencesChange([...references, ...added]);
    } catch (err) {
      console.error('Could not attach image', err);
    }
  }

  function removeAt(index: number): void {
    if (!onReferencesChange) return;
    onReferencesChange(references.filter((_, i) => i !== index));
  }

  function handleKeyDown(event: KeyboardEvent<HTMLTextAreaElement>): void {
    if (event.key !== 'Enter' || event.shiftKey) return;
    event.preventDefault();
    if (canSubmit) onSubmit();
  }

  useEffect(() => {
    const onPaste = (event: ClipboardEvent) => {
      const target = event.target;
      if (target instanceof HTMLElement && target.closest('textarea, input, [contenteditable="true"]')) return;
      const images = mediaFilesFromClipboard(event.clipboardData);
      if (images.length === 0) return;
      event.preventDefault();
      void ingestFiles(images);
    };
    window.addEventListener('paste', onPaste);
    return () => window.removeEventListener('paste', onPaste);
  });

  function handleDrop(event: DragEvent<HTMLFormElement>): void {
    event.preventDefault();
    setIsDragOver(false);
    void ingestFiles(filesFromList(event.dataTransfer.files));
  }

  return (
    <div className={styles.wrapper}>
      <form
        className={`${styles.field} ${isDragOver ? styles.fieldDrop : ''}`}
        aria-busy={isDisabled || undefined}
        onSubmit={(event) => {
          event.preventDefault();
          if (canSubmit) onSubmit();
        }}
        onDragOver={(event) => {
          event.preventDefault();
          if (!isDisabled) setIsDragOver(true);
        }}
        onDragLeave={() => setIsDragOver(false)}
        onDrop={handleDrop}
      >
        <label htmlFor={inputId} className={styles.srOnly}>
          Creative intent
        </label>

        {references.length > 0 ? (
          <ul className={styles.previewGrid}>
            {references.map((ref, index) => (
              <li key={`${ref.name}-${index}`} className={styles.previewItem}>
                <img src={ref.dataUrl} alt="" className={styles.previewThumb} />
                <button
                  type="button"
                  className={styles.previewRemove}
                  onClick={() => removeAt(index)}
                  aria-label={`Remove ${ref.name}`}
                >
                  <XIcon size={12} />
                </button>
              </li>
            ))}
          </ul>
        ) : null}

        <textarea
          id={inputId}
          name="intent"
          rows={2}
          value={value}
          placeholder={placeholder}
          disabled={isDisabled}
          className={styles.textarea}
          onChange={(event) => onChange(event.target.value)}
          onKeyDown={handleKeyDown}
        />

        <div className={styles.actions}>
          <input
            ref={fileInputRef}
            type="file"
            accept="image/png,image/jpeg,image/webp,image/gif,video/mp4,video/quicktime,video/webm"
            multiple
            className={styles.srOnly}
            tabIndex={-1}
            onChange={(event) => {
              void ingestFiles(filesFromList(event.target.files));
              event.target.value = '';
            }}
          />
          <button
            type="button"
            className={styles.attachButton}
            onClick={() => fileInputRef.current?.click()}
            disabled={!canAttach}
            aria-label="Attach reference photos"
            title="Attach a photo or a video (we take a frame)"
          >
            <PaperclipIcon size={17} />
          </button>

          <span className={styles.hint} aria-hidden="true">
            {hint ?? 'Enter ↵ to send · photos via clip or paste'}
          </span>

          <button
            type="submit"
            className={styles.submitButton}
            disabled={!canSubmit}
            aria-label="Create"
          >
            <ArrowUpIcon size={17} />
          </button>
        </div>
      </form>
    </div>
  );
}
