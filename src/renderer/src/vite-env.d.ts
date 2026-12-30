/// <reference types="vite/client" />

interface Window {
  api: {
    getModels: () => Promise<any[]>;
    getStudioResources: () => Promise<{
      ram_total: number;
      ram_free: number;
      disk_total: number;
      disk_free: number;
      models_dir: string;
    }>;
    getModelDiskUsage: () => Promise<Record<string, number>>;
    addModel: (model: any) => Promise<boolean>;
    downloadModel: (model: any) => Promise<boolean>;
    retryDownload: (model: any) => Promise<boolean>;
    unloadModel: (modelId: string) => Promise<{ unloaded: boolean; reason?: string }>;
    deleteModel: (modelId: string) => Promise<boolean>;
    getLoadedModels: () => Promise<string[]>;
    getActiveModel: () => Promise<string | null>;
    setActiveModel: (modelId: string) => Promise<boolean>;
    getActive3dModel: () => Promise<string | null>;
    setActive3dModel: (modelId: string) => Promise<boolean>;
    getActiveVideoModel: () => Promise<string | null>;
    setActiveVideoModel: (modelId: string) => Promise<boolean>;
    getEngineStatus: () => Promise<{ status: string; detail: string }>;
    getComputeState: () => Promise<{
      activeProfileId: string;
      profiles: Array<{
        id: string;
        name: string;
        shortName: string;
        endpoint: string;
        llmEndpoint: string;
        comfyEndpoint: string;
        vramLimitGb: number;
        hourlyRateUsd: number;
        precisionMode: string;
        local: boolean;
        apiKeySet: boolean;
      }>;
      sessionCostUsd: number;
      monthCostUsd: number;
      monthKey: string;
      connection: {
        profileId: string;
        ok: boolean;
        sidecar: boolean;
        comfy: boolean;
        llm: boolean;
        detail: string;
        gpuName?: string;
        vramGb?: number;
        cudaVersion?: string;
      } | null;
      hardware?: {
        platform: string;
        hardwareClass: string;
        gpuName: string;
        vramGb: number;
        ramGb: number;
        cudaVersion?: string;
        label: string;
        source: string;
        profileId: string;
      };
      advice?: Record<string, {
        kind: string;
        modelId: string;
        displayName: string;
        format: string;
        hint: string;
        cloudRecommended?: boolean;
      }>;
      billing?: {
        account: {
          provider: string | null;
          status: string;
          email?: string;
          accountId?: string;
          balanceUsd: number;
          syncedAt: number | null;
          detail: string;
        };
        billingKeySet: boolean;
        sessionSpendUsd: number;
        todaySpendUsd: number;
        lifetimeSpendUsd: number;
        forecasts: Array<{
          profileId: string;
          shortName: string;
          remainingMinutes: number;
          estimatedVideos: number;
        }>;
        forecastText: string;
        ledger: Array<{
          timestamp: number;
          provider: string;
          gpuModel: string;
          taskType: string;
          durationSec: number;
          costUsd: number;
          balanceAfterUsd: number | null;
        }>;
      };
    }>;
    setComputeProfile: (id: string) => Promise<Awaited<ReturnType<NonNullable<Window['api']>['getComputeState']>>>;
    updateComputeProfile: (payload: {
      id: string;
      endpoint?: string;
      llmEndpoint?: string;
      comfyEndpoint?: string;
      hourlyRateUsd?: number;
      apiKey?: string;
      provider?: string;
      billingKey?: string;
    }) => Promise<Awaited<ReturnType<NonNullable<Window['api']>['getComputeState']>>>;
    pingComputeProfile: (id?: string) => Promise<{
      profileId: string;
      ok: boolean;
      sidecar: boolean;
      comfy: boolean;
      llm: boolean;
      detail: string;
      gpuName?: string;
      vramGb?: number;
      cudaVersion?: string;
    }>;
    refreshHardware: () => Promise<Awaited<ReturnType<NonNullable<Window['api']>['getComputeState']>>>;
    downloadRecommendedPack: () => Promise<{ ok: boolean; models: string[] }>;
    verifyBillingAccount: (profileId?: string) => Promise<Awaited<ReturnType<NonNullable<Window['api']>['getComputeState']>>>;
    syncBillingBalance: () => Promise<Awaited<ReturnType<NonNullable<Window['api']>['getComputeState']>>>;
    openExternalUrl: (url: string) => Promise<boolean>;
    billingProviderUrl: (provider: string) => Promise<string | null>;
    compareComputeGpus: (payload?: { kind?: string; modelId?: string }) => Promise<Array<{
      profileId: string;
      shortName: string;
      vramLimitGb: number;
      hourlyRateUsd: number;
      fits: boolean;
      needsQuant: boolean;
      estimatedVramGb: number;
      estimatedSec: number;
      estimatedCostUsd: number;
      note: string;
    }>>;
    restartEngine: () => Promise<{ ok: boolean; error?: string }>;
    getRuntimeStatus: () => Promise<{
      job: {
        active: boolean;
        kind: string;
        stage: string;
        percent: number;
        detail: string;
        model_id: string;
        elapsed_sec: number;
        error: string | null;
      };
      loaded: string[];
      memory: { sidecar_rss_bytes: number; mps_allocated_bytes: number };
      busy: boolean;
      ram_total: number;
      ram_free: number;
      ram_available?: number;
      ram_used?: number;
      ram_percent?: number;
      engine: string;
      video_backend?: {
        id: string;
        state: string;
        installed: boolean;
        approx_bytes: number;
      };
    }>;
    cancelRuntimeJob: () => Promise<{ ok: boolean }>;
    unloadAllModels: () => Promise<{ ok: boolean; unloaded?: number; reason?: string }>;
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
    }) => Promise<{
      job_id: string;
      file_path: string | null;
      model_id: string;
      status?: string;
      capability?: string;
      provider_id?: string;
      prompt_consumed?: boolean;
      spoken_line?: string | null;
      voice_applied?: boolean;
      lip_sync_mode?: 'neural_local' | 'mux_only' | null;
      postgen_warnings?: string[];
      compute?: {
        profileId: string;
        profileName: string;
        shortName: string;
        durationSec: number;
        costUsd: number;
        precisionMode: string;
      } | null;
      compute_note?: string | null;
      quality?: {
        duration_sec?: number;
        fps?: number;
        frame_count?: number;
        motion_score?: number | null;
        motion_mae?: number;
        identity_mae?: number | null;
        identity_warning?: boolean;
        low_motion?: boolean;
        prompt_wan?: string;
        prompt_intent?: string;
        prompt_english?: string;
        source_duration_sec?: number;
        width?: number;
        height?: number;
        resolution?: string;
        backend?: string;
        model_id?: string;
        elapsed_sec?: number;
        quality_benchmark?: string;
      } | null;
    }>;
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
    }) => Promise<{
      job_id: string;
      file_path: string | null;
      model_id: string;
      status?: string;
      capability?: string;
      provider_id?: string;
      prompt_consumed?: boolean;
      backend?: string;
      quality?: {
        duration_sec?: number;
        source_duration_sec?: number;
        fps?: number;
        frame_count?: number;
        width?: number;
        height?: number;
        resolution?: string;
        backend?: string;
        model_id?: string;
        elapsed_sec?: number;
        quality_benchmark?: string;
      } | null;
    }>;
    getWanAnimateStatus: () => Promise<{
      ready_to_run?: boolean;
      installed?: boolean;
      statuses?: string[];
      compatibility_reasons?: string[];
      backend?: string | null;
      required_backend?: string;
      resolutions?: string[];
      quality_benchmark?: string;
      disk_bytes?: number;
      required_vram_bytes?: number;
      recommended_vram_bytes?: number;
      required_system_ram_bytes?: number;
      capabilities?: string[];
    }>;
    generateImage: (payload: {
      prompt: string;
      format: string;
      style: string;
      job?: string;
      model_id?: string;
      image_base64?: string;
      images_base64?: string[];
    }) => Promise<{
      job_id: string;
      file_path: string | null;
      model_id: string;
      compute?: {
        profileId: string;
        shortName: string;
        durationSec: number;
        costUsd: number;
      } | null;
      compute_note?: string | null;
    }>;
    faceSwap?: (payload: { targetImage: string; sourceFace: string; selector?: string }) => Promise<{
      success: boolean;
      output_path: string;
      data_url: string;
      faces_detected_source: number;
      faces_detected_target: number;
      kind?: 'image' | 'video';
      frame_count?: number;
      duration_sec?: number;
    }>;
    listProjects: () => Promise<Array<{
      id: string;
      name: string;
      format: 'landscape' | 'shorts';
      sceneCount: number;
      updatedAt: number;
      coverPath: string | null;
      assembledPath: string | null;
    }>>;
    getCanvasRootStatus?: () => Promise<{
      root: string;
      documents: string;
      usingDocuments: boolean;
      deniedDocuments: boolean;
      override: string | null;
    }>;
    openCanvasPrivacySettings?: () => Promise<{ ok: boolean }>;
    pickCanvasFolder?: () => Promise<{ ok: boolean; root: string }>;
    createProject: (payload?: {
      name?: string;
      format?: 'landscape' | 'shorts';
      preset?: 'marketplace' | 'hero' | 'youtube' | 'shorts';
      templateId?: string | null;
    }) => Promise<{
      schemaVersion: number;
      id: string;
      name: string;
      kind: string;
      format: 'landscape' | 'shorts';
      preset: 'marketplace' | 'hero' | 'youtube' | 'shorts';
      templateId?: string | null;
      brief: string;
      scenes: Array<{
        id: string;
        title: string;
        prompt: string;
        recordSteps: string;
        effectPrompt: string;
        textOverlay: string;
        durationSec: number;
        stillPath: string | null;
        clipPath: string | null;
        motion: 'still_motion' | 'import' | 'i2v';
      }>;
      shots?: unknown[];
      timeline?: unknown;
      voiceover?: unknown;
      callouts?: unknown[];
      analysisRef?: unknown;
      exportSettings?: unknown;
      productStillPath?: string | null;
      assembledPath: string | null;
      assembledFingerprint?: string | null;
      createdAt: number;
      updatedAt: number;
    }>;
    loadProject: (id: string) => Promise<{
      schemaVersion: number;
      id: string;
      name: string;
      kind: string;
      format: 'landscape' | 'shorts';
      preset: 'marketplace' | 'hero' | 'youtube' | 'shorts';
      templateId?: string | null;
      brief: string;
      scenes: Array<{
        id: string;
        title: string;
        prompt: string;
        recordSteps: string;
        effectPrompt: string;
        textOverlay: string;
        durationSec: number;
        stillPath: string | null;
        clipPath: string | null;
        motion: 'still_motion' | 'import' | 'i2v';
      }>;
      shots?: unknown[];
      timeline?: unknown;
      voiceover?: unknown;
      callouts?: unknown[];
      analysisRef?: unknown;
      exportSettings?: unknown;
      productStillPath?: string | null;
      assembledPath: string | null;
      assembledFingerprint?: string | null;
      createdAt: number;
      updatedAt: number;
    } | null>;
    saveProject: (doc: unknown) => Promise<unknown>;
    listFilmTemplates: () => Promise<Array<{
      id: string;
      name: string;
      brief: string;
      format: 'landscape' | 'shorts';
      builtin: boolean;
      chapters: Array<{
        title: string;
        prompt: string;
        recordSteps: string;
        effectPrompt: string;
        textOverlay: string;
        durationSec: number;
        motion: 'still_motion' | 'import' | 'i2v';
      }>;
      createdAt: number;
      updatedAt: number;
    }>>;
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
    }) => Promise<{
      id: string;
      name: string;
      brief: string;
      format: 'landscape' | 'shorts';
      builtin: boolean;
      chapters: Array<{
        title: string;
        prompt: string;
        recordSteps: string;
        effectPrompt: string;
        textOverlay: string;
        durationSec: number;
        motion: 'still_motion' | 'import' | 'i2v';
      }>;
      createdAt: number;
      updatedAt: number;
    }>;
    deleteFilmTemplate: (id: string) => Promise<{ deleted: boolean }>;
    deleteProject: (id: string) => Promise<{ deleted: boolean }>;
    importIntoProject: (payload: { projectId: string; path: string }) => Promise<{ file_path: string; poster_path?: string | null }>;
    importPastedImageIntoProject: (payload: { projectId: string; data: ArrayBuffer; mime?: string }) => Promise<{ file_path: string; poster_path?: null }>;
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
    }) => Promise<{ file_path: string }>;
    saveSubtitles: (payload: { content: string; defaultName?: string }) => Promise<string | null>;
    saveScreenRecording: (payload: { data: ArrayBuffer; name?: string }) => Promise<{ file_path: string }>;
    loadVideoHistory: (projectId?: string) => Promise<{
      savedAt: number;
      currentId: string;
      drafts: Array<{
        id: string;
        updatedAt: number;
        topic: string;
        format: 'landscape' | 'shorts';
        durationSec: number;
        plan: unknown;
        outputPath: string | null;
      }>;
    } | null>;
    saveVideoHistory: (payload: unknown, projectId?: string) => Promise<boolean>;
    loadKnowledge: () => Promise<unknown>;
    saveKnowledge: (themes: unknown) => Promise<boolean>;
    listGeneratedStills: () => Promise<Array<{
      path: string;
      mtime: number;
      poster?: string | null;
      prompt?: string | null;
      spoken_line?: string | null;
      voice_applied?: boolean;
      lip_sync_mode?: 'neural_local' | 'mux_only' | null;
      postgen_warnings?: string[];
      capability?: string | null;
      prompt_consumed?: boolean | null;
      status?: string | null;
      provider_id?: string | null;
      quality?: Record<string, unknown> | null;
      compute?: {
        profileId: string;
        profileName: string;
        shortName: string;
        durationSec: number;
        costUsd: number;
        precisionMode: string;
      } | null;
    }>>;
    deleteGeneratedStill: (sourcePath: string) => Promise<boolean>;
    pickVideo: () => Promise<string | null>;
    importYoutube: (url: string) => Promise<{ path: string; title: string; poster: string | null }>;
    youtubeDownloadDir: () => Promise<{ dir: string }>;
    pickYoutubeDownloadDir: () => Promise<{ ok: boolean; dir: string }>;
    downloadYoutube: (payload: { url: string; kind: 'audio' | 'video' }) => Promise<{
      path: string;
      title: string;
      dir: string;
      kind: 'audio' | 'video';
    }>;
    revealPath: (filePath: string) => Promise<boolean>;
    probeMediaDuration: (filePath: string) => Promise<number>;
    mediaPoster: (filePath: string) => Promise<string | null>;
    matchProductFootage: (stillPath: string, videoPath: string) => Promise<{ match: boolean; reason?: string }>;
    rememberDroppedMedia: (filePath: string) => Promise<string | null>;
    getPathForFile: (file: File) => string;
    pickImage: () => Promise<string | null>;
    pickImages: () => Promise<string[] | null>;
    pickAudio: () => Promise<string | null>;
    getIntelligence: () => Promise<{
      ok: boolean;
      error?: string;
      hardware?: {
        identity?: { cpu?: string | null; gpu?: string | null; os?: string; arch?: string };
        cpu?: { physical_cores?: number | null; logical_cores?: number | null };
        memory?: { kind?: string; total_gb?: number; unified_bytes?: number | null; vram_bytes?: number | null };
        backends?: Record<string, { available?: boolean }>;
      };
      runtime?: {
        pressure?: string;
        available_bytes?: number;
        total_bytes?: number;
        cpu_percent?: number | null;
        mlx?: { kind?: string; reason?: string };
      };
      registry?: { models?: import('./features/studio/model/modelReadiness').RegistryModel[] };
      selection?: {
        image_to_video?: { model_id?: string | null; reason?: string; quality_basis?: string };
        lip_sync?: { model_id?: string | null; reason?: string; quality_basis?: string };
      };
      compare?: { rows?: Array<Record<string, { kind?: string; value?: unknown } | string | string[] | null>> };
    }>;
    listMediaLibrary: () => Promise<{
      audio: { path: string; name: string; mtime: number }[];
      voice_path: string | null;
    }>;
    importLibraryAudio: (paths?: string[]) => Promise<{ imported: string[] }>;
    deleteLibraryAudio: (filePath: string) => Promise<{ deleted: boolean }>;
    deleteLibraryAudioMany: (filePaths: string[]) => Promise<{ deleted: number; skipped: string[] }>;
    prepareLibraryAudio: (filePath: string) => Promise<{ path: string; converted: boolean }>;
    installVoiceEngine: () => Promise<{ ok: boolean }>;
    deleteVoiceEngine: () => Promise<{ deleted: boolean }>;
    getVoiceEngineStatus: () => Promise<{
      packages_ready: boolean;
      weights_ready: boolean;
      installing: boolean;
      stage: string;
      percent: number;
      detail: string;
      cache_path: string;
    }>;
    onVoiceEngineUpdated: (callback: (data: {
      packages_ready: boolean;
      weights_ready: boolean;
      installing: boolean;
      stage: string;
      percent: number;
      detail: string;
      cache_path: string;
    }) => void) => () => void;
    installLipSyncEngine: () => Promise<{ ok: boolean }>;
    deleteLipSyncEngine: () => Promise<{ deleted: boolean }>;
    getLipSyncEngineStatus: () => Promise<{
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
    }>;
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
    }) => void) => () => void;
    installOllamaEngine: () => Promise<{ ok: boolean }>;
    pullOllamaModel: (modelName: string) => Promise<{ ok: boolean }>;
    setOllamaActiveModel: (modelName: string) => Promise<{ ok: boolean; model: string | null }>;
    deleteOllamaModel: (targetModel?: string) => Promise<{ deleted: boolean }>;
    startOllamaServe: () => Promise<{ ok: boolean }>;
    getOllamaEngineStatus: () => Promise<{
      binary_found: boolean;
      server_running: boolean;
      model_on_disk: boolean;
      model_ready: boolean;
      installing: boolean;
      stage: string;
      percent: number;
      detail: string;
      model: string;
      installed_models?: string[];
      started_by_app: boolean;
    }>;
    onOllamaEngineUpdated: (callback: (data: {
      binary_found: boolean;
      server_running: boolean;
      model_on_disk: boolean;
      model_ready: boolean;
      installing: boolean;
      stage: string;
      percent: number;
      detail: string;
      model: string;
      installed_models?: string[];
      started_by_app: boolean;
    }) => void) => () => void;
    startMicRecord: (format: string) => Promise<{ file_path: string }>;
    stopMicRecord: () => Promise<{ file_path: string }>;
    saveAudioBuffer: (payload: { data: ArrayBuffer; format: string; name?: string }) => Promise<{ file_path: string }>;
    getVoiceProfile: () => Promise<{
      has_sample: boolean;
      file_path: string | null;
      source_path?: string | null;
      source_name?: string | null;
      tts_ready: boolean;
      engine?: 'xtts' | 'macos' | 'none' | string;
      sample_sec?: number | null;
      sample_warning?: string | null;
      sample_peak_db?: number | null;
    }>;
    getVoiceTtsProgress: () => Promise<{
      active: boolean;
      stage: string;
      percent: number;
      detail: string;
      elapsed_sec: number;
      error: string | null;
    }>;
    saveVoiceSample: (inputPath: string) => Promise<{ file_path: string }>;
    probeSpeech: (payload: {
      text: string;
      speaker_path?: string;
      language?: string;
    }) => Promise<{
      status: string;
      text: string;
      spoken_text?: string;
      language: string;
      speaker_path: string;
      folder: string;
      note: string;
      takes: Array<{
        engine: string;
        file_path?: string;
        play_path?: string;
        voice?: string;
        available?: boolean;
        error?: string;
        split_sentences?: boolean;
        sample_rate?: number;
        channels?: number;
        duration_sec?: number;
        peak_db?: number | null;
        rms_db?: number | null;
        note?: string;
      }>;
    }>;
    synthesizeVoice: (payload: {
      text: string;
      language?: string;
      skip_prepare?: boolean;
      prepared_text?: string;
    }) => Promise<{ file_path: string; spoken_text?: string }>;
    synthesizeVoiceBatch?: (payload: {
      items: Array<{ text: string; index: number; prepared_text?: string }>;
      language?: string;
      seed?: number;
      skip_prepare?: boolean;
    }) => Promise<{
      status: string;
      engine: string;
      results: Array<{
        index: number;
        file_path: string;
        duration_sec?: number;
        skipped?: boolean;
        spoken_text?: string;
      }>;
    }>;
    stretchVideo?: (payload: {
      path: string;
      target_sec: number;
      output_name?: string;
    }) => Promise<{
      status: string;
      file_path: string;
      duration_sec: number;
      source_sec: number;
      factor: number;
      stretched: boolean;
    }>;
    getLipSyncStatus?: () => Promise<{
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
    }>;
    lipSyncVideo?: (payload: {
      video_path: string;
      audio_path: string;
      mode?: 'auto' | 'neural' | 'mux_only';
      output_name?: string;
      emotion?: 'happy' | 'neutral' | 'angry' | 'sad' | 'surprise' | 'fear' | 'disgust' | 'contempt';
    }) => Promise<{
      status: 'completed' | 'degraded';
      mode_used: 'neural_local' | 'mux_only';
      engine?: string;
      file_path: string;
      warnings: string[];
      quality?: { lip_sync_applied: boolean; elapsed_sec?: number };
    }>;
    fitSpeechDuration?: (payload: {
      file_path: string;
      target_sec: number;
      force?: boolean;
      fill_window?: boolean;
      match_picture?: boolean;
    }) => Promise<{
      file_path: string;
      source_sec: number;
      speech_sec: number;
      output_sec: number;
      window_sec: number;
      tempo: number;
      fitted: boolean;
      needs_shorten: boolean;
      needs_expand: boolean;
      matched_picture?: boolean;
    }>;
    mixVoiceoverTrack?: (payload: {
      parts: Array<{ file_path: string; start_sec: number; max_duration_sec?: number }>;
      total_sec?: number;
      output_name?: string;
    }) => Promise<{
      status: string;
      file_path: string;
      parts: number;
      fit?: Array<{
        index: number;
        source_sec: number;
        output_sec: number;
        window_sec: number;
        tempo: number;
        fitted: boolean;
      }>;
    }>;
    enhanceAudio?: (payload: {
      input_path: string;
      denoise?: boolean;
      normalize?: boolean;
      output_name?: string;
    }) => Promise<{ status: string; file_path: string; duration_sec: number }>;
    extractAudioFromVideo?: (payload: {
      video_path: string;
      mode?: 'audio_only' | 'mute_video' | 'both';
      output_dir?: string;
    }) => Promise<{
      status: string;
      audio_path: string | null;
      muted_video_path: string | null;
      duration_sec: number;
    }>;
    prepareVoiceText: (payload: { text: string; language?: string; apply_stress?: boolean }) => Promise<{
      status: string;
      original: string;
      normalized: string;
      stressed: string;
      spoken: string;
      marked?: string;
      language: string;
      warnings: string[];
      stress_available: boolean;
      lexicon_applied?: string[];
    }>;
    getVoiceLexicon: () => Promise<{
      path: string;
      entries: Array<{ word: string; spoken: string; stress?: string; note?: string }>;
    }>;
    fixVoicePronunciation: (payload: {
      prompt: string;
      word?: string;
      context_text?: string;
    }) => Promise<{
      status: string;
      word: string;
      entry: { spoken: string; stress?: string; note?: string };
      parsed_as?: string;
      needs_spoken_hint?: boolean;
      prepared?: {
        original: string;
        normalized: string;
        stressed: string;
        spoken: string;
        marked?: string;
        lexicon_applied?: string[];
      };
    }>;
    deleteVoiceLexicon: (word: string) => Promise<{ status: string; word: string }>;
    applyVideoTimeline: (payload: {
      prompt: string;
      video_path?: string;
      audio_path?: string;
      dry_run?: boolean;
    }) => Promise<{
      status: string;
      file_path: string | null;
      plan?: { notes: string[]; cues?: { at_sec: number; kind: string; body: string }[] };
    }>;
    cleanScreencast: (payload: {
      input_path: string;
      prompt: string;
      dry_run?: boolean;
    }) => Promise<{
      status: string;
      file_path: string | null;
      plan?: { notes: string[]; trim_end_sec: number };
    }>;
    eraseVideoRegion: (payload: {
      input_path: string;
      x: number;
      y: number;
      w: number;
      h: number;
      start_sec?: number;
      end_sec?: number;
    }) => Promise<{ file_path: string }>;
    transcribeAudio: (payload: { path: string; language?: string; model_size?: string; thorough?: boolean }) => Promise<{
      segments: Array<{ start: number; end: number; text: string }>;
      language: string;
      full_text: string;
      warnings: string[];
    }>;
    getTranscribeProgress: () => Promise<{
      active: boolean;
      stage: string;
      percent: number;
      detail: string;
      elapsed_sec: number;
      error?: string | null;
    }>;
    cancelTranscribe: () => Promise<{ ok: boolean }>;
    askTranscript: (payload: {
      question?: string;
      mode?: 'summary' | 'overview' | 'points' | 'prompt';
      language?: string;
      model?: string;
      segments: Array<{ start: number; end: number; text: string }>;
    }) => Promise<{
      answer: string;
      found: boolean;
      ok: boolean;
      hits: Array<{ index: number; start: number; end: number; text: string; note: string }>;
    }>;
    transcriptModels: () => Promise<{ models: Array<{ id: string; label: string; loaded: boolean }> }>;
    compareTranscripts: (payload: {
      question: string;
      language?: string;
      model?: string;
      films: Array<{ path: string; name: string; segments: Array<{ start: number; end: number; text: string }> }>;
    }) => Promise<{
      answer: string;
      ok: boolean;
      model?: string;
      groups: Array<{
        kind: 'agree' | 'conflict' | 'only';
        text: string;
        points: Array<{ path: string; name: string; index: number; start: number; text: string; claim: string }>;
      }>;
    }>;
    suggestTheme: (payload: {
      language?: string;
      model?: string;
      themes: Array<{ id: string; name: string }>;
      segments: Array<{ start: number; end: number; text: string }>;
    }) => Promise<{
      action: 'existing' | 'new';
      themeId: string;
      name: string;
      reason: string;
      ok: boolean;
    }>;
    fileTheme: (payload: {
      language?: string;
      model?: string;
      name: string;
      film_name?: string;
      prior: Array<{ path: string; film: string; start: number; index: number; claim: string; text?: string }>;
      segments: Array<{ start: number; end: number; text: string }>;
    }) => Promise<{
      ok: boolean;
      claims: Array<{ index: number; start: number; end: number; text: string; claim: string }>;
      groups: Array<{
        kind: 'agree' | 'conflict' | 'only';
        text: string;
        points: Array<{ path: string; name: string; index: number; start: number; text: string; claim: string }>;
      }>;
    }>;
    translateTranscript: (payload: { lines: string[]; target: 'ru' | 'en' | 'uk' }) => Promise<{ lines: string[] }>;
    analyzeVideo: (payload: {
      video_path: string;
      transcribe?: boolean;
      scene_detect?: boolean;
      language?: string;
      use_cache?: boolean;
      analysis_profile?: 'narration' | 'deep';
      llm_provider?: 'ollama' | 'lm_studio';
    }) => Promise<{ status: string; context: Record<string, unknown> }>;
    getVideoAnalyzeProgress: () => Promise<{
      active: boolean;
      stage: string;
      percent: number;
      detail: string;
      elapsed_sec: number;
      error: string | null;
      whisper_available?: boolean;
    }>;
    getVideoAnalyzeCache: (
      videoPath: string,
      analysisProfile?: 'narration' | 'deep',
      llmProvider?: 'ollama' | 'lm_studio',
    ) => Promise<{
      status: 'hit' | 'miss';
      context: Record<string, unknown> | null;
    }>;
    generateScript: (payload: {
      video_context: Record<string, unknown>;
      prompt?: string;
      project_context?: string;
      language?: string;
      target_wpm?: number;
      prefer_ollama?: boolean;
      ollama_model?: string;
    }) => Promise<{
      segments: Array<{
        start_sec: number;
        end_sec: number;
        text: string;
        role: string;
        purpose?: string;
        visual_summary?: string;
        estimated_sec?: number;
      }>;
      meta: { tone: string; language: string; words_per_min: number; provider: string; model?: string | null };
    }>;
    fitChapterScript: (payload: {
      chapters: Array<{
        title: string;
        script: string;
        beats: Array<{ start: number; end: number; target_words: number; brief: string; seen: string }>;
      }>;
      language?: string;
      ollama_model?: string;
    }) => Promise<{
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
    }>;
    translateScript: (payload: {
      lines: string[];
      source?: string;
      target?: string;
      ollama_model?: string;
    }) => Promise<{ lines: string[] }>;
    expandScript?: (payload: {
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
    }) => Promise<{ text: string }>;
    reviewScript?: (payload: {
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
    }) => Promise<{
      segments: Array<{ start_sec: number; end_sec: number; text: string }>;
      report: {
        rewritten: number[];
        critic_flagged: number[];
        remaining: Array<{ index: number; issues: string[] }>;
      };
    }>;
    shortenScript: (payload: {
      text: string;
      target_sec: number;
      language?: string;
      target_wpm?: number;
      visual_summary?: string;
      purpose?: string;
    }) => Promise<{ text: string }>;
    get3dStatus: () => Promise<{
      ready: boolean;
      detail?: string | null;
      model_id?: string;
      weights?: string;
      weights_local?: boolean;
      loaded?: boolean;
      hunyuan_id?: string;
      hunyuan_ready?: boolean;
      hunyuan_detail?: string | null;
      hunyuan_weights_local?: boolean;
      hunyuan_loaded?: boolean;
    }>;
    get3dProgress: () => Promise<{
      stage: string;
      percent: number;
      detail?: string;
      device?: string;
      engine?: string;
      weights_cached?: boolean;
    }>;
    generateMesh: (payload: {
      image_path: string;
      model_id?: string;
      output_format?: 'glb' | 'obj';
      mc_resolution?: number;
      remove_background?: boolean;
    }) => Promise<{
      job_id: string;
      file_path: string | null;
      model_id: string;
      format: string;
      compute?: {
        shortName: string;
        durationSec: number;
        costUsd: number;
      } | null;
    }>;
    saveMeshAs: (sourcePath: string) => Promise<string | null>;
    readMeshFile: (sourcePath: string) => Promise<ArrayBuffer>;
    readVideoDraft: (sourcePath: string) => Promise<ArrayBuffer>;
    readMediaFile: (sourcePath: string) => Promise<ArrayBuffer>;
    ensureVideoPreview: (sourcePath: string, force?: boolean) => Promise<{ path: string; transcoded: boolean }>;
    discardMeshDraft: (sourcePath: string) => Promise<boolean>;
    saveVideoAs: (sourcePath: string, defaultName?: string) => Promise<string | null>;
    saveMediaAs: (sourcePath: string) => Promise<string | null>;
    gradeVideo: (payload: {
      video_path: string;
      prompt?: string;
      overlay_path?: string | null;
    }) => Promise<{ file_path: string | null }>;
    discardVideoDraft: (sourcePath: string) => Promise<boolean>;
    openPath: (filePath: string) => Promise<boolean>;
    getSetting: (key: string) => Promise<string | null>;
    setSetting: (key: string, value: string) => Promise<boolean>;

    // ── Content Packer ────────────────────────────────────────────────
    packerPickVideo: () => Promise<string | null>;
    packerProbe: (videoPath: string) => Promise<{
      duration_sec: number;
      size_mb: number;
      whisper_available: boolean;
      llm_provider: string | null;
      ffmpeg_available: boolean;
    }>;
    packerRun: (opts: {
      video_path: string;
      platforms: string[];
      clip_count: number;
      output_dir?: string;
    }) => Promise<{ ok: boolean; msg: string }>;
    packerStatus: () => Promise<{
      active: boolean;
      stage: string;
      percent: number;
      msg: string;
      pack_dir: string | null;
      clip_count: number;
      llm_provider: string | null;
      covers: string[];
      captions_path: string | null;
      error: string | null;
      eta_sec: number;
    }>;
    packerCancel: () => Promise<{ ok: boolean }>;
    packerOpenResult: (dir: string) => Promise<string>;
    packerReadCaptions: (filePath: string) => Promise<string | null>;
    onModelsUpdated: (callback: () => void) => (() => void);
    onEngineStatus: (callback: (data: { status: string; detail: string }) => void) => (() => void);
    onDownloadProgress: (callback: (data: {
    modelId: string;
    percent: number;
    downloadedBytes: number;
    totalBytes: number;
  }) => void) => (() => void);
  };
}
