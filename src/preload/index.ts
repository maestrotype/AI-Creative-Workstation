import { contextBridge, ipcRenderer, webUtils } from 'electron';
import { electronAPI } from '@electron-toolkit/preload';

// Custom APIs for renderer
const api = {
  getModels: () => ipcRenderer.invoke('get-models'),
  getStudioResources: () => ipcRenderer.invoke('get-studio-resources'),
  getModelDiskUsage: () => ipcRenderer.invoke('get-model-disk-usage'),
  addModel: (model: any) => ipcRenderer.invoke('add-model', model),
  downloadModel: (model: any) => ipcRenderer.invoke('download-model', model),
  retryDownload: (model: any) => ipcRenderer.invoke('retry-download', model),
  unloadModel: (modelId: string) => ipcRenderer.invoke('unload-model', modelId),
  deleteModel: (modelId: string) => ipcRenderer.invoke('delete-model', modelId),
  getLoadedModels: () => ipcRenderer.invoke('get-loaded-models'),
  getActiveModel: () => ipcRenderer.invoke('get-active-model'),
  setActiveModel: (modelId: string) => ipcRenderer.invoke('set-active-model', modelId),
  getActive3dModel: () => ipcRenderer.invoke('get-active-3d-model'),
  setActive3dModel: (modelId: string) => ipcRenderer.invoke('set-active-3d-model', modelId),
  getActiveVideoModel: () => ipcRenderer.invoke('get-active-video-model'),
  setActiveVideoModel: (modelId: string) => ipcRenderer.invoke('set-active-video-model', modelId),
  getEngineStatus: () => ipcRenderer.invoke('get-engine-status'),
  getComputeState: () => ipcRenderer.invoke('compute-get-state'),
  setComputeProfile: (id: string) => ipcRenderer.invoke('compute-set-profile', id),
  updateComputeProfile: (payload: {
    id: string;
    endpoint?: string;
    llmEndpoint?: string;
    comfyEndpoint?: string;
    hourlyRateUsd?: number;
    apiKey?: string;
    provider?: string;
    billingKey?: string;
  }) => ipcRenderer.invoke('compute-update-profile', payload),
  pingComputeProfile: (id?: string) => ipcRenderer.invoke('compute-ping', id),
  compareComputeGpus: (payload?: { kind?: string; modelId?: string }) =>
    ipcRenderer.invoke('compute-compare', payload),
  refreshHardware: () => ipcRenderer.invoke('hardware-refresh'),
  downloadRecommendedPack: () => ipcRenderer.invoke('hardware-download-pack'),
  verifyBillingAccount: (profileId?: string) => ipcRenderer.invoke('billing-verify', profileId),
  syncBillingBalance: () => ipcRenderer.invoke('billing-sync'),
  openExternalUrl: (url: string) => ipcRenderer.invoke('open-external-url', url),
  billingProviderUrl: (provider: string) => ipcRenderer.invoke('billing-provider-url', provider),
  restartEngine: () => ipcRenderer.invoke('restart-engine') as Promise<{ ok: boolean; error?: string }>,
  getRuntimeStatus: () => ipcRenderer.invoke('get-runtime-status'),
  cancelRuntimeJob: () => ipcRenderer.invoke('cancel-runtime-job'),
  unloadAllModels: () => ipcRenderer.invoke('unload-all-models'),
    generateVideo: (payload: {
      prompt: string;
      spoken_line?: string;
      speaker_path?: string;
      format: string;
      duration_sec?: number;
      model_id?: string;
      image_path?: string;
      image_base64?: string;
      mode?: string;
      num_frames?: number;
      shot_index?: number;
      shot_total?: number;
      seed?: number;
      segments?: { prompt: string; seconds: number }[];
    }) => ipcRenderer.invoke('generate-video', payload),
  generateCharacterReplace: (payload: {
    prompt: string;
    video_path: string;
    character_image_path: string;
    resolution?: string;
    sample_steps?: number;
    seed?: number;
    model_id?: string;
    project_id?: string;
    task_id?: string;
  }) => ipcRenderer.invoke('generate-character-replace', payload),
  getWanAnimateStatus: () => ipcRenderer.invoke('get-wan-animate-status'),
  faceSwap: (payload: { targetImage: string; sourceFace: string; selector?: string }) =>
    ipcRenderer.invoke('face-swap', payload),
  generateImage: (payload: {
    prompt: string;
    format: string;
    style: string;
    job?: string;
    model_id?: string;
    image_base64?: string;
    images_base64?: string[];
  }) => ipcRenderer.invoke('generate-image', payload),
  assembleVideo: (payload: {
    image_paths: string[];
    durations: number[];
    width: number;
    height: number;
    output_name: string;
  }) => ipcRenderer.invoke('assemble-video', payload),
  listProjects: () => ipcRenderer.invoke('list-projects'),
  getCanvasRootStatus: () => ipcRenderer.invoke('get-canvas-root-status') as Promise<{
    root: string;
    documents: string;
    usingDocuments: boolean;
    deniedDocuments: boolean;
    override: string | null;
  }>,
  openCanvasPrivacySettings: () => ipcRenderer.invoke('open-canvas-privacy-settings'),
  pickCanvasFolder: () => ipcRenderer.invoke('pick-canvas-folder') as Promise<{ ok: boolean; root: string }>,
  createProject: (payload?: {
    name?: string;
    format?: 'landscape' | 'shorts';
    preset?: 'marketplace' | 'hero' | 'youtube' | 'shorts';
    templateId?: string | null;
  }) => ipcRenderer.invoke('create-project', payload),
  loadProject: (id: string) => ipcRenderer.invoke('load-project', id),
  saveProject: (doc: unknown) => ipcRenderer.invoke('save-project', doc),
  listFilmTemplates: () => ipcRenderer.invoke('list-film-templates'),
  saveFilmTemplate: (draft: {
    name: string;
    brief: string;
    format: 'landscape' | 'shorts';
    chapters: Array<{
      title: string;
      prompt: string;
      recordSteps: string;
      effectPrompt: string;
      textOverlay: string;
      durationSec: number;
      motion: 'still_motion' | 'import' | 'i2v';
    }>;
  }) => ipcRenderer.invoke('save-film-template', draft),
  deleteFilmTemplate: (id: string) => ipcRenderer.invoke('delete-film-template', id) as Promise<{ deleted: boolean }>,
  deleteProject: (id: string) => ipcRenderer.invoke('delete-project', id),
  importIntoProject: (payload: { projectId: string; path: string }) =>
    ipcRenderer.invoke('import-into-project', payload),
  importPastedImageIntoProject: (payload: { projectId: string; data: ArrayBuffer; mime?: string }) =>
    ipcRenderer.invoke('import-pasted-image-into-project', payload) as Promise<{ file_path: string; poster_path?: null }>,
  renderTimeline: (payload: {
    clips: Array<{
      kind: string;
      track: string;
      path: string | null;
      text: string | null;
      start_sec: number;
      duration_sec: number;
      source_in_sec: number;
      muted?: boolean;
      volume?: number;
      effect?: string | null;
    }>;
    width: number;
    height: number;
    fps: number;
    callouts?: Array<{
      id: string;
      start_sec: number;
      duration_sec: number;
      target_x: number;
      target_y: number;
      box_x: number;
      box_y: number;
      box_w?: number;
      box_h?: number;
      text: string;
      title?: string;
      type?: string;
      size?: string;
      anchor?: string;
      color?: string;
      theme?: string;
      arrow_style?: string;
      sticker_path?: string;
      sticker_scale?: number;
    }>;
    audio_policy?: 'original' | 'duck' | 'replace';
    overlay_positions?: Record<string, { x: number; y: number }>;
  }) => ipcRenderer.invoke('render-timeline', payload),
  saveSubtitles: (payload: { content: string; defaultName?: string }) =>
    ipcRenderer.invoke('save-subtitles', payload) as Promise<string | null>,
  saveScreenRecording: (payload: { data: ArrayBuffer; name?: string }) =>
    ipcRenderer.invoke('save-screen-recording', payload) as Promise<{ file_path: string }>,
  loadVideoHistory: (projectId?: string) => ipcRenderer.invoke('load-video-history', projectId),
  saveVideoHistory: (payload: unknown, projectId?: string) => ipcRenderer.invoke('save-video-history', payload, projectId),
  loadKnowledge: () => ipcRenderer.invoke('load-knowledge'),
  saveKnowledge: (themes: unknown) => ipcRenderer.invoke('save-knowledge', themes) as Promise<boolean>,
  listGeneratedStills: () => ipcRenderer.invoke('list-generated-stills') as Promise<{
    path: string;
    mtime: number;
    poster?: string | null;
    prompt?: string | null;
    capability?: string | null;
    prompt_consumed?: boolean | null;
    status?: string | null;
    provider_id?: string | null;
    quality?: Record<string, unknown> | null;
  }[]>,
  deleteGeneratedStill: (sourcePath: string) => ipcRenderer.invoke('delete-generated-still', sourcePath) as Promise<boolean>,
  pickVideo: () => ipcRenderer.invoke('pick-video'),
  importYoutube: (url: string) => ipcRenderer.invoke('import-youtube', url) as Promise<{
    path: string;
    title: string;
    poster: string | null;
  }>,
  youtubeDownloadDir: () => ipcRenderer.invoke('youtube-download-dir') as Promise<{ dir: string }>,
  pickYoutubeDownloadDir: () => ipcRenderer.invoke('pick-youtube-download-dir') as Promise<{ ok: boolean; dir: string }>,
  downloadYoutube: (payload: { url: string; kind: 'audio' | 'video' }) =>
    ipcRenderer.invoke('download-youtube', payload) as Promise<{
      path: string;
      title: string;
      dir: string;
      kind: 'audio' | 'video';
    }>,
  revealPath: (filePath: string) => ipcRenderer.invoke('reveal-path', filePath) as Promise<boolean>,
  probeMediaDuration: (filePath: string) => ipcRenderer.invoke('probe-media-duration', filePath) as Promise<number>,
  mediaPoster: (filePath: string) => ipcRenderer.invoke('media-poster', filePath) as Promise<string | null>,
  matchProductFootage: (stillPath: string, videoPath: string) =>
    ipcRenderer.invoke('match-product-footage', { stillPath, videoPath }) as Promise<{ match: boolean; reason?: string }>,
  rememberDroppedMedia: (filePath: string) =>
    ipcRenderer.invoke('remember-dropped-media', filePath) as Promise<string | null>,
  getPathForFile: (file: File) => {
    try {
      return webUtils.getPathForFile(file);
    } catch {
      return '';
    }
  },
  pickImage: () => ipcRenderer.invoke('pick-image'),
  pickImages: () => ipcRenderer.invoke('pick-images'),
  pickAudio: () => ipcRenderer.invoke('pick-audio'),
  listMediaLibrary: () => ipcRenderer.invoke('list-media-library'),
  getIntelligence: () => ipcRenderer.invoke('get-intelligence'),
  importLibraryAudio: (paths?: string[]) => ipcRenderer.invoke('import-library-audio', paths),
  deleteLibraryAudio: (filePath: string) => ipcRenderer.invoke('delete-library-audio', filePath),
  deleteLibraryAudioMany: (filePaths: string[]) => ipcRenderer.invoke('delete-library-audio-many', filePaths),
  prepareLibraryAudio: (filePath: string) => ipcRenderer.invoke('prepare-library-audio', filePath),
  installVoiceEngine: () => ipcRenderer.invoke('install-voice-engine'),
  deleteVoiceEngine: () => ipcRenderer.invoke('delete-voice-engine'),
  getVoiceEngineStatus: () => ipcRenderer.invoke('get-voice-engine-status'),
  installLipSyncEngine: () => ipcRenderer.invoke('install-lip-sync-engine'),
  deleteLipSyncEngine: () => ipcRenderer.invoke('delete-lip-sync-engine'),
  getLipSyncEngineStatus: () => ipcRenderer.invoke('get-lip-sync-engine-status'),
  installOllamaEngine: () => ipcRenderer.invoke('install-ollama-engine'),
  pullOllamaModel: (modelName: string) => ipcRenderer.invoke('pull-ollama-model', modelName),
  setOllamaActiveModel: (modelName: string) => ipcRenderer.invoke('set-ollama-active-model', modelName),
  deleteOllamaModel: (targetModel?: string) => ipcRenderer.invoke('delete-ollama-model', targetModel),
  startOllamaServe: () => ipcRenderer.invoke('start-ollama-serve'),
  getOllamaEngineStatus: () => ipcRenderer.invoke('get-ollama-engine-status'),
  startMicRecord: (format: string) => ipcRenderer.invoke('start-mic-record', format),
  stopMicRecord: () => ipcRenderer.invoke('stop-mic-record'),
  saveAudioBuffer: (payload: { data: ArrayBuffer; format: string; name?: string }) =>
    ipcRenderer.invoke('save-audio-buffer', payload),
  getVoiceProfile: () => ipcRenderer.invoke('get-voice-profile'),
  getVoiceTtsProgress: () => ipcRenderer.invoke('get-voice-tts-progress'),
  saveVoiceSample: (inputPath: string) => ipcRenderer.invoke('save-voice-sample', inputPath),
  probeSpeech: (payload: {
    text: string;
    speaker_path?: string;
    language?: string;
  }) => ipcRenderer.invoke('probe-speech', payload),
  synthesizeVoice: (payload: {
    text: string;
    language?: string;
    skip_prepare?: boolean;
    prepared_text?: string;
  }) => ipcRenderer.invoke('synthesize-voice', payload),
  synthesizeVoiceBatch: (payload: {
    items: Array<{ text: string; index: number; prepared_text?: string }>;
    language?: string;
    seed?: number;
    skip_prepare?: boolean;
  }) => ipcRenderer.invoke('synthesize-voice-batch', payload),
  stretchVideo: (payload: {
    path: string;
    target_sec: number;
    output_name?: string;
  }) => ipcRenderer.invoke('stretch-video', payload) as Promise<{
    status: string;
    file_path: string;
    duration_sec: number;
    source_sec: number;
    factor: number;
    stretched: boolean;
  }>,
  getLipSyncStatus: () => ipcRenderer.invoke('get-lip-sync-status') as Promise<{
    available: boolean;
    neural_available: boolean;
    modes: string[];
    default_mode: 'neural' | 'mux_only';
    local?: {
      supported: boolean;
      engine: string;
      backend: string;
      packages_ready: boolean;
      weights_ready: boolean;
      neural_available: boolean;
    };
  }>,
  lipSyncVideo: (payload: {
    video_path: string;
    audio_path: string;
    mode?: 'auto' | 'neural' | 'mux_only';
    output_name?: string;
    emotion?: 'happy' | 'neutral' | 'angry' | 'sad' | 'surprise' | 'fear' | 'disgust' | 'contempt';
  }) => ipcRenderer.invoke('lip-sync-video', payload) as Promise<{
    status: 'completed' | 'degraded';
    mode_used: 'neural_local' | 'mux_only';
    engine?: string;
    file_path: string;
    warnings: string[];
    quality?: { lip_sync_applied: boolean; elapsed_sec?: number };
  }>,
  fitSpeechDuration: (payload: {
    file_path: string;
    target_sec: number;
    force?: boolean;
    fill_window?: boolean;
    match_picture?: boolean;
  }) => ipcRenderer.invoke('fit-speech-duration', payload) as Promise<{
    file_path: string;
    source_sec: number;
    speech_sec: number;
    output_sec: number;
    window_sec: number;
    tempo: number;
    fitted: boolean;
    needs_shorten: boolean;
    needs_expand: boolean;
  }>,
  mixVoiceoverTrack: (payload: {
    parts: Array<{ file_path: string; start_sec: number; max_duration_sec?: number }>;
    total_sec?: number;
    output_name?: string;
  }) => ipcRenderer.invoke('mix-voiceover-track', payload),
  enhanceAudio: (payload: {
    input_path: string;
    denoise?: boolean;
    normalize?: boolean;
    output_name?: string;
  }) => ipcRenderer.invoke('enhance-audio', payload) as Promise<{
    status: string;
    file_path: string;
    duration_sec: number;
  }>,
  extractAudioFromVideo: (payload: {
    video_path: string;
    mode?: 'audio_only' | 'mute_video' | 'both';
    output_dir?: string;
  }) => ipcRenderer.invoke('extract-audio-from-video', payload) as Promise<{
    status: string;
    audio_path: string | null;
    muted_video_path: string | null;
    duration_sec: number;
  }>,
  prepareVoiceText: (payload: { text: string; language?: string; apply_stress?: boolean }) =>
    ipcRenderer.invoke('prepare-voice-text', payload),
  getVoiceLexicon: () => ipcRenderer.invoke('get-voice-lexicon'),
  fixVoicePronunciation: (payload: { prompt: string; word?: string; context_text?: string }) =>
    ipcRenderer.invoke('fix-voice-pronunciation', payload),
  deleteVoiceLexicon: (word: string) => ipcRenderer.invoke('delete-voice-lexicon', word),
  applyVideoTimeline: (payload: {
    prompt: string;
    video_path?: string;
    audio_path?: string;
    dry_run?: boolean;
  }) => ipcRenderer.invoke('apply-video-timeline', payload),
  cleanScreencast: (payload: { input_path: string; prompt: string; dry_run?: boolean }) =>
    ipcRenderer.invoke('clean-screencast', payload),
  eraseVideoRegion: (payload: {
    input_path: string;
    x: number;
    y: number;
    w: number;
    h: number;
    start_sec?: number;
    end_sec?: number;
  }) => ipcRenderer.invoke('erase-video-region', payload) as Promise<{ file_path: string }>,
  transcribeAudio: (payload: { path: string; language?: string; model_size?: string; thorough?: boolean }) =>
    ipcRenderer.invoke('transcribe-audio', payload) as Promise<{
      segments: Array<{ start: number; end: number; text: string }>;
      language: string;
      full_text: string;
      warnings: string[];
    }>,
  getTranscribeProgress: () => ipcRenderer.invoke('get-transcribe-progress') as Promise<{
    active: boolean;
    stage: string;
    percent: number;
    detail: string;
    elapsed_sec: number;
    error?: string | null;
  }>,
  cancelTranscribe: () => ipcRenderer.invoke('cancel-transcribe') as Promise<{ ok: boolean }>,
  askTranscript: (payload: {
    question?: string;
    mode?: 'summary' | 'overview' | 'points' | 'prompt';
    language?: string;
    model?: string;
    segments: Array<{ start: number; end: number; text: string }>;
  }) => ipcRenderer.invoke('ask-transcript', payload) as Promise<{
    answer: string;
    found: boolean;
    ok: boolean;
    hits: Array<{ index: number; start: number; end: number; text: string; note: string }>;
  }>,
  transcriptModels: () => ipcRenderer.invoke('transcript-models') as Promise<{
    models: Array<{ id: string; label: string; loaded: boolean }>;
  }>,
  compareTranscripts: (payload: {
    question: string;
    language?: string;
    model?: string;
    films: Array<{ path: string; name: string; segments: Array<{ start: number; end: number; text: string }> }>;
  }) => ipcRenderer.invoke('compare-transcripts', payload) as Promise<{
    answer: string;
    ok: boolean;
    model?: string;
    groups: Array<{
      kind: 'agree' | 'conflict' | 'only';
      text: string;
      points: Array<{ path: string; name: string; index: number; start: number; text: string; claim: string }>;
    }>;
  }>,
  suggestTheme: (payload: {
    language?: string;
    model?: string;
    themes: Array<{ id: string; name: string }>;
    segments: Array<{ start: number; end: number; text: string }>;
  }) => ipcRenderer.invoke('suggest-theme', payload) as Promise<{
    action: 'existing' | 'new';
    themeId: string;
    name: string;
    reason: string;
    ok: boolean;
  }>,
  fileTheme: (payload: {
    language?: string;
    model?: string;
    name: string;
    film_name?: string;
    prior: Array<{ path: string; film: string; start: number; index: number; claim: string; text?: string }>;
    segments: Array<{ start: number; end: number; text: string }>;
  }) => ipcRenderer.invoke('file-theme', payload) as Promise<{
    ok: boolean;
    claims: Array<{ index: number; start: number; end: number; text: string; claim: string }>;
    groups: Array<{
      kind: 'agree' | 'conflict' | 'only';
      text: string;
      points: Array<{ path: string; name: string; index: number; start: number; text: string; claim: string }>;
    }>;
  }>,
  translateTranscript: (payload: { lines: string[]; target: 'ru' | 'en' | 'uk' }) =>
    ipcRenderer.invoke('translate-transcript', payload) as Promise<{ lines: string[] }>,
  analyzeVideo: (payload: {
    video_path: string;
    transcribe?: boolean;
    scene_detect?: boolean;
    language?: string;
    use_cache?: boolean;
    analysis_profile?: 'narration' | 'deep';
    llm_provider?: 'ollama' | 'lm_studio';
  }) => ipcRenderer.invoke('analyze-video', payload),
  getVideoAnalyzeProgress: () => ipcRenderer.invoke('get-video-analyze-progress'),
  getVideoAnalyzeCache: (
    videoPath: string,
    analysisProfile?: 'narration' | 'deep',
    llmProvider?: 'ollama' | 'lm_studio',
  ) => ipcRenderer.invoke('get-video-analyze-cache', videoPath, analysisProfile, llmProvider),
  generateScript: (payload: {
    video_context: Record<string, unknown>;
    prompt?: string;
    project_context?: string;
    language?: string;
    target_wpm?: number;
    prefer_ollama?: boolean;
    ollama_model?: string;
  }) => ipcRenderer.invoke('generate-script', payload),
  fitChapterScript: (payload: {
    chapters: Array<{
      title: string;
      script: string;
      beats: Array<{ start: number; end: number; target_words: number; brief: string; seen: string }>;
    }>;
    language?: string;
    ollama_model?: string;
  }) => ipcRenderer.invoke('fit-chapter-script', payload) as Promise<{
    segments: Array<{
      start_sec: number;
      end_sec: number;
      anchor_sec?: number;
      text: string;
      role: string;
      purpose?: string;
      visual_summary?: string;
      estimated_sec?: number;
    }>;
    meta: { tone: string; language: string; words_per_min: number; provider: string; model?: string | null; note?: string | null };
  }>,
  translateScript: (payload: {
    lines: string[];
    source?: string;
    target?: string;
    ollama_model?: string;
  }) => ipcRenderer.invoke('translate-script', payload) as Promise<{ lines: string[] }>,
  expandScript: (payload: {
    text: string;
    brief?: string;
    target_sec: number;
    language?: string;
    seen?: string;
    already?: string;
    measured_sec?: number;
    part?: number;
    parts?: number;
    target_wpm?: number;
  }) => ipcRenderer.invoke('expand-script', payload) as Promise<{ text: string }>,
  reviewScript: (payload: {
    segments: Array<{
      start_sec: number;
      end_sec: number;
      text: string;
      brief?: string;
      purpose?: string;
      visual_summary?: string;
    }>;
    language?: string;
    ollama_model?: string;
    critic?: boolean;
  }) => ipcRenderer.invoke('review-script', payload) as Promise<{
    segments: Array<{ start_sec: number; end_sec: number; text: string }>;
    report: {
      rewritten: number[];
      critic_flagged: number[];
      remaining: Array<{ index: number; issues: string[] }>;
    };
  }>,
  shortenScript: (payload: {
    text: string;
    target_sec: number;
    language?: string;
    target_wpm?: number;
    visual_summary?: string;
    purpose?: string;
  }) => ipcRenderer.invoke('shorten-script', payload),
  get3dStatus: () => ipcRenderer.invoke('get-3d-status'),
  get3dProgress: () => ipcRenderer.invoke('get-3d-progress'),
  generateMesh: (payload: {
    image_path: string;
    model_id?: string;
    output_format?: 'glb' | 'obj';
    mc_resolution?: number;
    remove_background?: boolean;
  }) => ipcRenderer.invoke('generate-mesh', payload),
  saveMeshAs: (sourcePath: string) => ipcRenderer.invoke('save-mesh-as', sourcePath),
  readMeshFile: (sourcePath: string) => ipcRenderer.invoke('read-mesh-file', sourcePath) as Promise<ArrayBuffer>,
  readVideoDraft: (sourcePath: string) => ipcRenderer.invoke('read-video-draft', sourcePath) as Promise<ArrayBuffer>,
  readMediaFile: (sourcePath: string) => ipcRenderer.invoke('read-media-file', sourcePath) as Promise<ArrayBuffer>,
  ensureVideoPreview: (sourcePath: string, force?: boolean) =>
    ipcRenderer.invoke('ensure-video-preview', sourcePath, force) as Promise<{ path: string; transcoded: boolean }>,
  discardMeshDraft: (sourcePath: string) => ipcRenderer.invoke('discard-mesh-draft', sourcePath),
  saveVideoAs: (sourcePath: string, defaultName?: string) =>
    ipcRenderer.invoke('save-video-as', sourcePath, defaultName),
  saveMediaAs: (sourcePath: string) => ipcRenderer.invoke('save-media-as', sourcePath),
  gradeVideo: (payload: {
    video_path: string;
    prompt?: string;
    overlay_path?: string | null;
  }) => ipcRenderer.invoke('grade-video', payload) as Promise<{ file_path: string | null }>,
  discardVideoDraft: (sourcePath: string) => ipcRenderer.invoke('discard-video-draft', sourcePath),
  openPath: (filePath: string) => ipcRenderer.invoke('open-path', filePath),
  getSetting: (key: string) => ipcRenderer.invoke('get-setting', key),
  setSetting: (key: string, value: string) => ipcRenderer.invoke('set-setting', key, value),

  // ── Content Packer ──────────────────────────────────────────────────────
  packerPickVideo: () =>
    ipcRenderer.invoke('packer:pick-video') as Promise<string | null>,
  packerProbe: (videoPath: string) =>
    ipcRenderer.invoke('packer:probe', videoPath) as Promise<{
      duration_sec: number;
      size_mb: number;
      whisper_available: boolean;
      llm_provider: string | null;
      ffmpeg_available: boolean;
    }>,
  packerRun: (opts: {
    video_path: string;
    platforms: string[];
    clip_count: number;
    output_dir?: string;
  }) => ipcRenderer.invoke('packer:run', opts) as Promise<{ ok: boolean; msg: string }>,
  packerStatus: () =>
    ipcRenderer.invoke('packer:status') as Promise<{
      active: boolean;
      stage: string;
      percent: number;
      msg: string;
      pack_dir: string | null;
      clip_count: number;
      llm_provider: string | null;
      error: string | null;
      eta_sec: number;
    }>,
  packerCancel: () =>
    ipcRenderer.invoke('packer:cancel') as Promise<{ ok: boolean }>,
  packerOpenResult: (dir: string) =>
    ipcRenderer.invoke('packer:open-result', dir) as Promise<string>,
  packerReadCaptions: (filePath: string) =>
    ipcRenderer.invoke('packer:read-captions', filePath) as Promise<string | null>,
  onModelsUpdated: (callback: () => void) => {
    ipcRenderer.on('models-updated', callback);
    return () => { ipcRenderer.removeListener('models-updated', callback); };
  },
  onEngineStatus: (callback: (data: { status: string; detail: string }) => void) => {
    const handler = (_: unknown, data: { status: string; detail: string }) => callback(data);
    ipcRenderer.on('engine-status', handler);
    return () => { ipcRenderer.removeListener('engine-status', handler); };
  },
  onDownloadProgress: (callback: (data: {
    modelId: string;
    percent: number;
    downloadedBytes: number;
    totalBytes: number;
  }) => void) => {
    const handler = (_: unknown, data: {
      modelId: string;
      percent: number;
      downloadedBytes: number;
      totalBytes: number;
    }) => callback(data);
    ipcRenderer.on('download-progress', handler);
    return () => { ipcRenderer.removeListener('download-progress', handler); };
  },
  onVoiceEngineUpdated: (callback: (data: {
    packages_ready: boolean;
    weights_ready: boolean;
    installing: boolean;
    stage: string;
    percent: number;
    detail: string;
    cache_path: string;
  }) => void) => {
    const handler = (_: unknown, data: {
      packages_ready: boolean;
      weights_ready: boolean;
      installing: boolean;
      stage: string;
      percent: number;
      detail: string;
      cache_path: string;
    }) => callback(data);
    ipcRenderer.on('voice-engine-updated', handler);
    return () => { ipcRenderer.removeListener('voice-engine-updated', handler); };
  },
  onLipSyncEngineUpdated: (callback: (data: {
    supported: boolean;
    engine: string;
    backend: string;
    packages_ready: boolean;
    weights_ready: boolean;
    neural_available: boolean;
    installing: boolean;
    stage: string;
    percent: number;
    detail: string;
    cache_path: string;
  }) => void) => {
    const handler = (_: unknown, data: Parameters<typeof callback>[0]) => callback(data);
    ipcRenderer.on('lip-sync-engine-updated', handler);
    return () => { ipcRenderer.removeListener('lip-sync-engine-updated', handler); };
  },
  onOllamaEngineUpdated: (callback: (data: {
    binary_found: boolean;
    server_running: boolean;
    model_ready: boolean;
    installing: boolean;
    stage: string;
    percent: number;
    detail: string;
    model: string;
    started_by_app: boolean;
  }) => void) => {
    const handler = (_: unknown, data: {
      binary_found: boolean;
      server_running: boolean;
      model_ready: boolean;
      installing: boolean;
      stage: string;
      percent: number;
      detail: string;
      model: string;
      started_by_app: boolean;
    }) => callback(data);
    ipcRenderer.on('ollama-engine-updated', handler);
    return () => { ipcRenderer.removeListener('ollama-engine-updated', handler); };
  },
};

// Use `contextBridge` APIs to expose Electron APIs to
// renderer only if context isolation is enabled, otherwise
// just add to the DOM global.
if (process.contextIsolated) {
  try {
    contextBridge.exposeInMainWorld('electron', electronAPI);
    contextBridge.exposeInMainWorld('api', api);
  } catch (error) {
    console.error(error);
  }
} else {
  // @ts-ignore (define in dts)
  window.electron = electronAPI;
  // @ts-ignore (define in dts)
  window.api = api;
}
