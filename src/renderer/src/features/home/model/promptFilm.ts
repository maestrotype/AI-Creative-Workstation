import { inferShotPurpose } from '../../video/model/autoAssemble';
import { editorHref, writeLastProjectId } from '../../projects/model/handoff';
import {
  newScene,
  shotFromGeneration,
  timelineFromScenes,
  type ProjectDoc,
  type ProjectScene,
} from '../../projects/model/project';

export interface FilmShotPlan {
  title: string;
  prompt: string;
  durationSec: number;
}

export interface PromptFilmProgress {
  current: number;
  total: number;
  title: string;
  stage: 'still' | 'clip';
}

export interface PromptFilmInput {
  prompt: string;
  stillPath?: string | null;
  stillDataUrl?: string | null;
  untitled: string;
  onProgress?: (progress: PromptFilmProgress) => void;
}

export interface PromptFilmResult {
  projectId: string;
  href: string;
  name: string;
}

const CLOUD_ORDER = [
  /seedance/i,
  /kling/i,
  /wan3|wan-3|alibaba\/wan3/i,
  /luma|dream/i,
  /runway/i,
];

const LOCAL_ORDER = [
  /ti2v|anes1032/i,
  /minimax|h3/i,
  /hunyuan/i,
  /cogvideo/i,
  /ltx/i,
];

function cleanIpc(err: unknown): Error {
  const raw = err instanceof Error ? err.message : String(err);
  return new Error(raw.replace(/^Error invoking remote method '[^']+':\s*(?:Error:\s*)?/i, '').trim());
}

function shotTitle(prompt: string, index: number): string {
  const compact = prompt.replace(/\s+/g, ' ').trim();
  if (!compact) return `Shot ${index + 1}`;
  return compact.length > 42 ? `${compact.slice(0, 42).trim()}…` : compact;
}

/** Split a film prompt into shootable beats. A single sentence becomes three shots. */
export function planFilmShots(raw: string): FilmShotPlan[] {
  const text = raw.trim();
  if (!text) return [];

  const numbered = text
    .split(/\n+/)
    .map((line) => line.replace(/^\s*\d+[\).\:\-]\s*/, '').trim())
    .filter(Boolean);
  let parts = numbered.length > 1 ? numbered : [];

  if (parts.length <= 1) {
    parts = text
      .split(/(?:\s+(?:then|затем|потом|далее|после этого)\s+)/i)
      .map((part) => part.trim())
      .filter(Boolean);
  }

  if (parts.length <= 1) {
    parts = [
      `Opening wide shot. ${text}`,
      `The action continues in the same world. ${text}`,
      `Closing shot. ${text}`,
    ];
  }

  return parts.slice(0, 6).map((prompt, index) => ({
    title: shotTitle(prompt, index),
    prompt,
    durationSec: 5,
  }));
}

function isPromptVideoModel(id: string): boolean {
  const key = id.toLowerCase();
  if (/stable-video-diffusion|img2vid|svd/.test(key)) return false;
  if (/animate/.test(key) && /wan/.test(key)) return false;
  if (/wan/.test(key) && !/ti2v|anes1032|wan3|wan-3/.test(key)) return false;
  return CLOUD_ORDER.some((rule) => rule.test(key))
    || LOCAL_ORDER.some((rule) => rule.test(key))
    || /ti2v|i2v|video/.test(key);
}

export function pickPromptFilmVideoModel(
  models: Array<{ id?: string; type?: string; status?: string }>,
  activeId?: string | null,
): string | null {
  const ready = models
    .filter((row) => row.type === 'video' && (!row.status || row.status === 'ready') && row.id)
    .map((row) => String(row.id))
    .filter(isPromptVideoModel);

  if (activeId && activeId !== 'auto' && ready.includes(activeId)) return activeId;

  for (const rule of CLOUD_ORDER) {
    const hit = ready.find((id) => rule.test(id));
    if (hit) return hit;
  }
  for (const rule of LOCAL_ORDER) {
    const hit = ready.find((id) => rule.test(id));
    if (hit) return hit;
  }
  return ready[0] ?? null;
}

async function makeStill(prompt: string, fallbackPath?: string | null, fallbackDataUrl?: string | null): Promise<{ path?: string; dataUrl?: string }> {
  if (!window.api?.generateImage) {
    if (fallbackPath || fallbackDataUrl) return { path: fallbackPath || undefined, dataUrl: fallbackDataUrl || undefined };
    throw new Error('NO_STILL');
  }
  try {
    const still = await window.api.generateImage({
      prompt,
      format: 'wide',
      style: 'cinematic',
      job: 'frame',
    });
    if (still.file_path) return { path: still.file_path };
  } catch {
    /* Fall through to the attached photo. */
  }
  if (fallbackPath || fallbackDataUrl) return { path: fallbackPath || undefined, dataUrl: fallbackDataUrl || undefined };
  throw new Error('NO_STILL');
}

export async function startPromptFilm(input: PromptFilmInput): Promise<PromptFilmResult> {
  const prompt = input.prompt.trim();
  if (!prompt) throw new Error('NEED_PROMPT');
  if (!window.api?.generateVideo || !window.api.createProject || !window.api.saveProject) {
    throw new Error('Projects are unavailable');
  }

  const shots = planFilmShots(prompt);
  const models = window.api.getModels ? await window.api.getModels() : [];
  const active = window.api.getActiveVideoModel ? await window.api.getActiveVideoModel() : null;
  const modelId = pickPromptFilmVideoModel(models, active);
  if (!modelId) throw new Error('NEED_MODEL');

  const name = prompt.replace(/\s+/g, ' ').slice(0, 48) || input.untitled;
  const created = await window.api.createProject({
    name,
    format: 'landscape',
    preset: 'youtube',
    templateId: null,
  }) as ProjectDoc;
  if (!created?.id) throw new Error('Could not create film');
  writeLastProjectId(created.id);

  const scenes: ProjectScene[] = [];
  const filmShots: ProjectDoc['shots'] = [];
  let productStill: string | null = input.stillPath ?? null;
  let previousStillPath = input.stillPath ?? null;
  let previousStillData = input.stillDataUrl ?? null;

  try {
    for (let index = 0; index < shots.length; index += 1) {
      const shot = shots[index];
      input.onProgress?.({ current: index + 1, total: shots.length, title: shot.title, stage: 'still' });
      const reuseAttached = index === 0 && (input.stillPath || input.stillDataUrl);
      const still = reuseAttached
        ? { path: input.stillPath || undefined, dataUrl: input.stillDataUrl || undefined }
        : await makeStill(shot.prompt, previousStillPath, previousStillData);
      if (still.path) {
        previousStillPath = still.path;
        productStill = productStill || still.path;
      }
      if (still.dataUrl) previousStillData = still.dataUrl;

      input.onProgress?.({ current: index + 1, total: shots.length, title: shot.title, stage: 'clip' });
      const clip = await window.api.generateVideo({
        prompt: shot.prompt,
        format: 'wide',
        duration_sec: shot.durationSec,
        model_id: modelId,
        image_path: still.path,
        image_base64: still.dataUrl,
        mode: 'ai_video',
        shot_index: index + 1,
        shot_total: shots.length,
      });
      if (!clip.file_path) throw new Error('Clip generation returned no file');

      const scene: ProjectScene = {
        ...newScene(shot.title),
        prompt: shot.prompt,
        recordSteps: shot.prompt,
        durationSec: Number(clip.quality?.duration_sec) || shot.durationSec,
        stillPath: still.path ?? null,
        clipPath: clip.file_path,
        motion: 'i2v',
      };
      scenes.push(scene);
      filmShots.push(shotFromGeneration({
        path: clip.file_path,
        prompt: shot.prompt,
        purpose: inferShotPurpose(shot.prompt),
        provider: clip.provider_id,
        modelId: clip.model_id || modelId,
        sourceAsset: still.path ?? null,
        projectId: created.id,
        quality: clip.quality,
        status: clip.status,
      }));
    }

    const next: ProjectDoc = {
      ...created,
      name,
      brief: prompt,
      templateId: null,
      scenes,
      shots: filmShots,
      productStillPath: productStill,
      timeline: timelineFromScenes({ scenes }),
    };
    await window.api.saveProject(next);
    writeLastProjectId(next.id);
    return { projectId: next.id, href: editorHref(next.id), name: next.name };
  } catch (err) {
    throw cleanIpc(err);
  }
}
