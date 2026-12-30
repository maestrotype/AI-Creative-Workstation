import { useCallback, useEffect, useState } from 'react';
import type { ReactNode } from 'react';
import { useTranslation } from 'react-i18next';
import { Link, useSearchParams } from 'react-router-dom';
import { formatBytes } from '../../../shared/lib/formatBytes';
import styles from './StudioPage.module.css';
import { CATALOG_ENGINES, ENGINE_FAMILIES, type EngineFamily } from '../model/engineCatalog';
import { STUDIO_TABS, safeStudioFrom, studioReturnLabelKey, studioTab, type StudioTab } from '../model/studioReturn';
import { DownloadProgress, type DownloadProgressState } from './DownloadProgress';
import { StudioResources, type LoadedResident } from './StudioResources';
import { IntelligencePanel } from './IntelligencePanel';
import { CloudComputePanel } from './CloudComputePanel';

interface Model {
  id: string;
  name: string;
  type: string;
  status: string;
  errorMessage?: string | null;
}

interface StudioResourcesState {
  ramTotal: number;
  ramFree: number;
  diskTotal: number;
  diskFree: number;
}

function isFamily(value: string | null): value is EngineFamily {
  return ENGINE_FAMILIES.includes(value as EngineFamily);
}

function catalogSize(modelId: string): string | null {
  return CATALOG_ENGINES.find((m) => m.id === modelId)?.size ?? null;
}

function isHeavyFamily(family: EngineFamily): boolean {
  return family === 'image' || family === 'video' || family === 'llm';
}

function isHeavyModelId(modelId: string): boolean {
  return /flux|wan|sdxl|stable-diffusion|anes1032|ti2v|animate/i.test(modelId);
}

function prettyLoadedKey(key: string): string {
  const raw = key.replace(/^ollama:/i, '').replaceAll('__', '/').split('/').slice(-1)[0] || key;
  if (/qwen2\.5:32b/i.test(raw)) return 'Qwen 2.5 32B';
  if (/qwen2\.5:14b/i.test(raw)) return 'Qwen 2.5 14B';
  if (/qwen2\.5:7b/i.test(raw)) return 'Qwen 2.5 7B';
  if (/qwen2\.5vl/i.test(raw)) return 'Qwen 2.5 VL';
  if (/wan3|wan-3|alibaba\/wan3/i.test(raw)) return 'Wan 3.0';
  if (/wan.*ti2v|anes1032/i.test(raw)) return 'Wan 2.2 TI2V';
  if (/flux/i.test(raw)) return 'FLUX';
  return raw;
}

export function StudioPage(): ReactNode {
  const { t, i18n } = useTranslation();
  const [searchParams, setSearchParams] = useSearchParams();
  const family: EngineFamily = isFamily(searchParams.get('family')) ? searchParams.get('family') as EngineFamily : 'image';
  const returnTo = safeStudioFrom(searchParams.get('from'));
  const tab = studioTab(searchParams);
  const openTab = (id: StudioTab, nextFamily: EngineFamily = family) => {
    const next = new URLSearchParams({ tab: id });
    if (nextFamily !== 'image') next.set('family', nextFamily);
    if (returnTo) next.set('from', returnTo);
    setSearchParams(next);
  };
  const [models, setModels] = useState<Model[]>([]);
  const [downloadProgress, setDownloadProgress] = useState<Record<string, DownloadProgressState>>({});
  const [diskUsage, setDiskUsage] = useState<Record<string, number>>({});
  const [resources, setResources] = useState<StudioResourcesState | null>(null);
  const [loadedCacheKeys, setLoadedCacheKeys] = useState<string[]>([]);
  const [activeModelId, setActiveModelId] = useState<string | null>(null);
  const [active3dModelId, setActive3dModelId] = useState<string | null>(null);
  const [activeVideoModelId, setActiveVideoModelId] = useState<string | null>(null);
  const [unloadingId, setUnloadingId] = useState<string | null>(null);
  const [unloadError, setUnloadError] = useState<string | null>(null);
  const [jobActive, setJobActive] = useState(false);
  const [voiceHas, setVoiceHas] = useState(false);
  const [ttsReady, setTtsReady] = useState(false);
  const [voiceEngine, setVoiceEngine] = useState({
    packages_ready: false,
    weights_ready: false,
    installing: false,
    stage: 'idle',
    percent: 0,
    detail: '',
    cache_path: '',
  });
  const [voiceBusy, setVoiceBusy] = useState(false);
  const [lipSyncEngine, setLipSyncEngine] = useState({
    supported: true,
    engine: 'ampixa-talkinghead',
    backend: 'coreml',
    packages_ready: false,
    weights_ready: false,
    neural_available: false,
    installing: false,
    stage: 'idle',
    percent: 0,
    detail: '',
    cache_path: '',
  });
  const [lipSyncBusy, setLipSyncBusy] = useState(false);
  const [ollamaEngine, setOllamaEngine] = useState<NonNullable<Awaited<ReturnType<NonNullable<Window['api']>['getOllamaEngineStatus']>>>>({
    binary_found: false,
    server_running: false,
    model_on_disk: false,
    model_ready: false,
    installing: false,
    stage: 'idle',
    percent: 0,
    detail: '',
    model: 'qwen2.5:7b',
    installed_models: [],
    started_by_app: false,
  });
  const [ollamaBusy, setOllamaBusy] = useState(false);
  const [showAdvancedVideo, setShowAdvancedVideo] = useState(false);
  const [animateStatus, setAnimateStatus] = useState<Awaited<ReturnType<NonNullable<Window['api']>['getWanAnimateStatus']>> | null>(null);
  const [swapConfirm, setSwapConfirm] = useState<{ modelId: string; names: string[] } | null>(null);

  const toCacheKey = (modelId: string) => modelId.replaceAll('/', '__');
  const familyModels = models.filter((m) => m.type === family);
  const catalog = CATALOG_ENGINES.filter((m) => m.type === family);
  const ollamaKeyFor = (name: string) => loadedCacheKeys.find((key) => {
    const bare = key.replace(/^ollama:/i, '').toLowerCase();
    const want = name.toLowerCase();
    return bare === want || bare.startsWith(`${want}-`) || bare.startsWith(`${want}:`);
  }) || null;
  const ollamaResident = (name: string) => Boolean(ollamaKeyFor(name));
  const residents: LoadedResident[] = loadedCacheKeys.map((key) => ({
    key,
    label: '',
    kind: key.startsWith('ollama:') ? 'ollama' as const : 'sidecar' as const,
  }));

  const refreshResources = useCallback(async () => {
    if (!window.api?.getStudioResources || !window.api?.getModelDiskUsage) return;
    const [res, usage] = await Promise.all([
      window.api.getStudioResources(),
      window.api.getModelDiskUsage(),
    ]);
    setResources({
      ramTotal: res.ram_total,
      ramFree: res.ram_free,
      diskTotal: res.disk_total,
      diskFree: res.disk_free,
    });
    setDiskUsage(usage);
  }, []);

  const loadModels = async () => {
    if (window.api) {
      const dbModels = await window.api.getModels();
      setModels(dbModels);
      try {
        const loaded = await window.api.getLoadedModels();
        setLoadedCacheKeys(loaded);
      } catch {
        setLoadedCacheKeys([]);
      }
      try {
        setActiveModelId(await window.api.getActiveModel());
      } catch {
        setActiveModelId(null);
      }
      try {
        setActive3dModelId(await window.api.getActive3dModel());
      } catch {
        setActive3dModelId(null);
      }
      try {
        setActiveVideoModelId(await window.api.getActiveVideoModel());
      } catch {
        setActiveVideoModelId(null);
      }
      void refreshResources();
    }
  };

  const refreshVoice = useCallback(async () => {
    try {
      const profile = await window.api?.getVoiceProfile?.();
      if (profile) {
        setVoiceHas(profile.has_sample);
        setTtsReady(profile.tts_ready);
      }
    } catch {
      /* optional */
    }
    try {
      const status = await window.api?.getVoiceEngineStatus?.();
      if (status) setVoiceEngine(status);
    } catch {
      /* optional */
    }
  }, []);

  const refreshLipSync = useCallback(async () => {
    try {
      const status = await window.api?.getLipSyncEngineStatus?.();
      if (status) setLipSyncEngine(status);
    } catch {
      /* optional */
    }
  }, []);

  const refreshOllama = useCallback(async () => {
    try {
      const status = await window.api?.getOllamaEngineStatus?.();
      if (status) setOllamaEngine(status);
    } catch {
      /* optional */
    }
  }, []);

  useEffect(() => {
    void loadModels();
    void refreshResources();
    void refreshVoice();
    void refreshLipSync();
    void refreshOllama();

    const cleanupModels = window.api?.onModelsUpdated(() => { void loadModels(); }) ?? (() => {});
    const cleanupProgress = window.api?.onDownloadProgress(({ modelId, percent, downloadedBytes, totalBytes }) => {
      setDownloadProgress((prev) => ({
        ...prev,
        [modelId]: { percent, downloadedBytes, totalBytes },
      }));
      void refreshResources();
    }) ?? (() => {});
    const cleanupVoice = window.api?.onVoiceEngineUpdated?.((status) => {
      setVoiceEngine(status);
      setTtsReady(status.packages_ready && status.weights_ready);
    }) ?? (() => {});
    const cleanupLipSync = window.api?.onLipSyncEngineUpdated?.((status) => {
      setLipSyncEngine(status);
    }) ?? (() => {});
    const cleanupOllama = window.api?.onOllamaEngineUpdated?.((status) => {
      setOllamaEngine(status);
    }) ?? (() => {});

    const timer = window.setInterval(() => { void refreshResources(); }, 8000);
    const loadedTimer = window.setInterval(() => {
      void window.api?.getRuntimeStatus?.()
        .then((status) => {
          setLoadedCacheKeys(status.loaded ?? []);
          setJobActive(Boolean(status.job?.active));
          if (status.ram_total) {
            setResources((prev) => prev ? {
              ...prev,
              ramTotal: status.ram_total,
              ramFree: status.ram_available ?? status.ram_free ?? prev.ramFree,
            } : prev);
          }
        })
        .catch(() => {
          void window.api?.getLoadedModels?.().then(setLoadedCacheKeys).catch(() => {});
        });
    }, 2500);
    const ollamaTimer = window.setInterval(() => { void refreshOllama(); }, 6000);
    void window.api?.getWanAnimateStatus?.().then(setAnimateStatus).catch(() => setAnimateStatus(null));

    return () => {
      cleanupModels();
      cleanupProgress();
      cleanupVoice();
      cleanupLipSync();
      cleanupOllama();
      window.clearInterval(timer);
      window.clearInterval(loadedTimer);
      window.clearInterval(ollamaTimer);
    };
  }, [refreshResources, refreshVoice, refreshLipSync, refreshOllama]);

  const handleDownload = async (model: (typeof CATALOG_ENGINES)[number]) => {
    if (!model.downloadable || !window.api) return;
    try {
      await window.api.downloadModel(model);
    } catch (err: unknown) {
      alert('Download error: ' + (err instanceof Error ? err.message : String(err)));
    }
  };

  const handleRetry = async (model: (typeof CATALOG_ENGINES)[number]) => {
    if (window.api) await window.api.retryDownload(model);
  };

  const handleVoiceDownload = async () => {
    if (!window.api?.installVoiceEngine) return;
    setVoiceBusy(true);
    setUnloadError(null);
    try {
      await window.api.installVoiceEngine();
      await refreshVoice();
    } catch (err: unknown) {
      setUnloadError(err instanceof Error ? err.message : String(err));
    } finally {
      setVoiceBusy(false);
    }
  };

  const handleVoiceDelete = async () => {
    if (!window.api?.deleteVoiceEngine) return;
    if (!window.confirm(t('studio.voice_delete_confirm'))) return;
    setVoiceBusy(true);
    setUnloadError(null);
    try {
      await window.api.deleteVoiceEngine();
      await refreshVoice();
    } catch (err: unknown) {
      setUnloadError(err instanceof Error ? err.message : String(err));
    } finally {
      setVoiceBusy(false);
    }
  };

  const handleLipSyncDownload = async () => {
    if (!window.api?.installLipSyncEngine) return;
    setLipSyncBusy(true);
    setUnloadError(null);
    try {
      await window.api.installLipSyncEngine();
      await refreshLipSync();
    } catch (err: unknown) {
      setUnloadError(err instanceof Error ? err.message : String(err));
    } finally {
      setLipSyncBusy(false);
    }
  };

  const handleLipSyncDelete = async () => {
    if (!window.api?.deleteLipSyncEngine) return;
    if (!window.confirm(t('studio.lipsync_delete_confirm'))) return;
    setLipSyncBusy(true);
    setUnloadError(null);
    try {
      await window.api.deleteLipSyncEngine();
      await refreshLipSync();
    } catch (err: unknown) {
      setUnloadError(err instanceof Error ? err.message : String(err));
    } finally {
      setLipSyncBusy(false);
    }
  };

  const handlePullModel = async (modelName: string) => {
    if (!window.api?.pullOllamaModel) return;
    setOllamaBusy(true);
    setUnloadError(null);
    try {
      await window.api.pullOllamaModel(modelName);
      await refreshOllama();
    } catch (err: unknown) {
      setUnloadError(err instanceof Error ? err.message : String(err));
    } finally {
      setOllamaBusy(false);
    }
  };

  const handleSetActiveLlmModel = async (modelName: string) => {
    if (!window.api?.setOllamaActiveModel) return;
    try {
      await window.api.setOllamaActiveModel(modelName);
      await refreshOllama();
    } catch (err: unknown) {
      setUnloadError(err instanceof Error ? err.message : String(err));
    }
  };

  const handleOllamaStart = async () => {
    if (!window.api?.startOllamaServe) return;
    setOllamaBusy(true);
    setUnloadError(null);
    try {
      await window.api.startOllamaServe();
      await refreshOllama();
    } catch (err: unknown) {
      setUnloadError(err instanceof Error ? err.message : String(err));
    } finally {
      setOllamaBusy(false);
    }
  };

  const handleOllamaDelete = async () => {
    if (!window.api?.deleteOllamaModel) return;
    if (!window.confirm(t('studio.llm_delete_confirm'))) return;
    setOllamaBusy(true);
    setUnloadError(null);
    try {
      await window.api.deleteOllamaModel();
      await refreshOllama();
    } catch (err: unknown) {
      setUnloadError(err instanceof Error ? err.message : String(err));
    } finally {
      setOllamaBusy(false);
    }
  };

  const applyUse = async (modelId: string, unloadOthers: boolean) => {
    if (!window.api) return;
    if (unloadOthers && loadedCacheKeys.length > 0 && window.api.unloadAllModels) {
      await window.api.unloadAllModels();
    }
    if (family === 'image' && modelId) await window.api.setActiveModel(modelId);
    if (family === '3d' && modelId) await window.api.setActive3dModel(modelId);
    if (family === 'video') await window.api.setActiveVideoModel(modelId);
    await loadModels();
  };

  const handleUse = async (modelId: string) => {
    if (!window.api) return;
    if (!modelId) {
      await applyUse(modelId, false);
      return;
    }
    const others = loadedCacheKeys.filter((key) => {
      const bare = key.replace(/^ollama:/i, '').replaceAll('__', '/');
      return bare !== modelId && !bare.endsWith(`/${modelId}`) && key !== toCacheKey(modelId);
    });
    const needsSwap = isHeavyFamily(family) && isHeavyModelId(modelId) && others.length > 0;
    if (needsSwap) {
      setSwapConfirm({ modelId, names: others.map(prettyLoadedKey) });
      return;
    }
    await applyUse(modelId, false);
  };

  const handleUnload = async (modelId: string) => {
    if (!window.api) return;
    setUnloadError(null);
    setUnloadingId(modelId);
    try {
      const result = await window.api.unloadModel(modelId);
      try {
        const status = await window.api.getRuntimeStatus?.();
        if (status) {
          setLoadedCacheKeys(status.loaded ?? []);
          setJobActive(Boolean(status.job?.active));
        }
      } catch {
        /* keep previous */
      }
      await loadModels();
      if (!result.unloaded) {
        setUnloadError(t('studio.unload_failed', { reason: result.reason ?? 'unknown' }));
      }
    } catch (err) {
      setUnloadError(err instanceof Error ? err.message : String(err));
    } finally {
      setUnloadingId(null);
    }
  };

  const handleUnloadAll = async () => {
    if (!window.api?.unloadAllModels) return;
    setUnloadError(null);
    setUnloadingId('all');
    try {
      const result = await window.api.unloadAllModels();
      const status = await window.api.getRuntimeStatus?.();
      if (status) {
        setLoadedCacheKeys(status.loaded ?? []);
        setJobActive(Boolean(status.job?.active));
      }
      await loadModels();
      if (!result.ok) {
        setUnloadError(t('studio.unload_failed', { reason: result.reason ?? 'unknown' }));
      }
    } catch (err: unknown) {
      setUnloadError(err instanceof Error ? err.message : String(err));
    } finally {
      setUnloadingId(null);
    }
  };

  const handleDelete = async (modelId: string) => {
    if (!window.api) return;
    if (!window.confirm(t('studio.delete_confirm'))) return;
    await window.api.deleteModel(modelId);
    await loadModels();
  };

  const renderDiskLabel = (modelId: string, status: string) => {
    const bytes = diskUsage[modelId] ?? 0;
    if (bytes > 0) return t('studio.on_disk', { size: formatBytes(bytes) });
    if (status === 'downloading') return catalogSize(modelId) ?? t('studio.downloading_size_unknown');
    return catalogSize(modelId);
  };

  const renderModelActions = (m: Model) => {
    const inRam = loadedCacheKeys.includes(toCacheKey(m.id));
    const isDownloading = m.status === 'downloading';

    if (isDownloading) {
      return (
        <DownloadProgress progress={downloadProgress[m.id]} />
      );
    }

    return (
      <div className={styles.modelActions}>
        {m.status === 'ready' ? (
          <span className={styles.badgeReady}>{t('studio.status_ready')}</span>
        ) : m.status === 'error' ? (
          <span className={styles.status} style={{ color: '#e53e3e' }}>{t('studio.status_error')}</span>
        ) : (
          <span className={styles.status}>{m.status}</span>
        )}
        {m.status === 'ready' && family === 'image' && activeModelId === m.id && (
          <span className={styles.badgeSelected}>{t('studio.using')}</span>
        )}
        {m.status === 'ready' && family === 'video' && activeVideoModelId === m.id && (
          <>
            <span className={styles.badgeSelected} title={t('studio.using_hint')}>{t('studio.using')}</span>
            <button
              type="button"
              className={styles.textButton}
              onClick={() => { void handleUse(''); }}
            >
              {t('studio.clear_active')}
            </button>
          </>
        )}
        {m.status === 'ready' && m.id !== 'runwayml/gen4.5' && inRam && (
          <span className={styles.badgeReady}>{t('studio.in_ram')}</span>
        )}
        {m.status === 'ready' && m.id !== 'runwayml/gen4.5' && !inRam && (
          <span className={styles.statusMuted} title={t('studio.not_in_ram_hint')}>{t('studio.not_in_ram')}</span>
        )}
        {m.status === 'error' && m.errorMessage && (
          <span className={styles.errorSnippet} title={m.errorMessage ?? undefined}>
            {m.errorMessage}
          </span>
        )}
        {m.status === 'ready' && family === 'image' && activeModelId !== m.id && (
          <button
            type="button"
            className={styles.useButton}
            onClick={() => { void handleUse(m.id); }}
            title={t('studio.use_title')}
          >
            {t('studio.use')}
          </button>
        )}
        {m.status === 'ready' && family === '3d' && active3dModelId !== m.id && (
          <button
            type="button"
            className={styles.useButton}
            onClick={() => { void handleUse(m.id); }}
            title={t('studio.use_title')}
          >
            {t('studio.use')}
          </button>
        )}
        {m.status === 'ready' && family === 'video' && activeVideoModelId !== m.id && (
          <button
            type="button"
            className={styles.useButton}
            onClick={() => { void handleUse(m.id); }}
            title={t('studio.use_title')}
          >
            {t('studio.use')}
          </button>
        )}
        {m.status === 'ready' && inRam && (
          <button
            type="button"
            className={styles.textButton}
            onClick={() => { void handleUnload(m.id); }}
            disabled={unloadingId === m.id}
            title={t('studio.unload_title')}
          >
            {unloadingId === m.id ? t('studio.unloading') : t('studio.unload')}
          </button>
        )}
        {m.id !== 'runwayml/gen4.5' ? (
          <button
            type="button"
            className={styles.textButtonDanger}
            onClick={() => { void handleDelete(m.id); }}
            disabled={isDownloading}
            title={t('studio.delete_title')}
          >
            {t('studio.delete')}
          </button>
        ) : null}
      </div>
    );
  };

  const resourcesPanel = resources ? (
    <StudioResources
      ramTotal={resources.ramTotal}
      ramFree={resources.ramFree}
      diskTotal={resources.diskTotal}
      diskFree={resources.diskFree}
      loaded={residents}
      unloadingKey={unloadingId}
      jobActive={jobActive}
      onUnload={(key) => { void handleUnload(key); }}
      onUnloadAll={() => { void handleUnloadAll(); }}
    />
  ) : null;

  return (
    <div className={styles.container}>
      {swapConfirm ? (
        <div className={styles.modalBackdrop} role="dialog" aria-modal="true">
          <div className={styles.modalCard}>
            <p>
              {swapConfirm.names.length === 1
                ? t('studio.swap_confirm', { name: swapConfirm.names[0] })
                : t('studio.swap_confirm_multi', { names: swapConfirm.names.join(', ') })}
            </p>
            <div className={styles.modalActions}>
              <button
                type="button"
                className={styles.modalCancel}
                onClick={() => setSwapConfirm(null)}
              >
                {t('studio.swap_cancel')}
              </button>
              <button
                type="button"
                className={styles.modalContinue}
                onClick={() => {
                  const next = swapConfirm.modelId;
                  setSwapConfirm(null);
                  void applyUse(next, true);
                }}
              >
                {t('studio.swap_continue')}
              </button>
            </div>
          </div>
        </div>
      ) : null}
      <header className={styles.header}>
        <h1 className={styles.title}>{t('studio.title')}</h1>
        <p className={styles.lead}>{t('studio.lead')}</p>
      </header>
      {returnTo ? (
        <Link className={styles.returnBar} to={returnTo}>
          ← {t(studioReturnLabelKey(returnTo))}
        </Link>
      ) : null}

      <nav className={styles.tabs} aria-label={t('studio.title')}>
        {STUDIO_TABS.map((id) => (
          <button
            key={id}
            type="button"
            className={styles.tab}
            aria-current={tab === id ? 'page' : undefined}
            onClick={() => openTab(id)}
          >
            {t(`resources.tab_${id}`)}
          </button>
        ))}
      </nav>

      {tab === 'overview' ? (
        <>
          <IntelligencePanel>
            <CloudComputePanel view="overview" onOpenCloud={() => openTab('cloud')} />
          </IntelligencePanel>
          {resourcesPanel}
          {unloadError ? <p className={styles.unloadError}>{unloadError}</p> : null}
        </>
      ) : null}

      <CloudComputePanel view={tab === 'cloud' ? 'cloud' : 'hidden'} />

      {tab === 'models' ? (
      <>
      {resourcesPanel}

      <div className={styles.pills}>
        {ENGINE_FAMILIES.map((id) => (
          <button
            key={id}
            type="button"
            className={styles.pill}
            data-on={family === id}
            onClick={() => openTab('models', id)}
          >
            {t(`studio.family_${id}`)}
          </button>
        ))}
      </div>

      <p className={styles.hint}>{t(`studio.family_hint_${family}`)}</p>
      {family === 'video' ? (
        <p className={styles.hint}>
          {t('studio.family_video_now')}{' '}
          <Link to="/projects">{t('studio.family_video_now_projects')}</Link>
          {' · '}
          <Link to="/video">{t('studio.family_video_now_voice')}</Link>
        </p>
      ) : null}
      {unloadError ? <p className={styles.unloadError}>{unloadError}</p> : null}

      {family === 'voice' ? (
        <>
          <div className={styles.modelCard}>
            <div className={styles.modelInfo}>
              <span className={styles.modelName}>Coqui XTTS v2</span>
              <span className={styles.modelType}>
                {t('studio.voice_xtts_size')}
                {' · '}
                {voiceEngine.packages_ready ? t('studio.voice_packages_on') : t('studio.voice_packages_off')}
                {' · '}
                {voiceEngine.weights_ready ? t('studio.voice_weights_on') : t('studio.voice_weights_off')}
              </span>
              <span className={styles.modelType}>
                {voiceHas ? t('studio.voice_sample_on') : t('studio.voice_sample_off')}
                {' · '}
                {ttsReady ? t('studio.tts_on') : t('studio.tts_off')}
              </span>
            </div>
            <div className={styles.voiceActions}>
              {!voiceEngine.packages_ready || !voiceEngine.weights_ready ? (
                <button
                  type="button"
                  className={styles.downloadButton}
                  disabled={voiceBusy || voiceEngine.installing}
                  onClick={() => { void handleVoiceDownload(); }}
                >
                  {voiceEngine.installing ? t('studio.voice_downloading') : t('studio.download')}
                </button>
              ) : (
                <span className={styles.status}>✓ {t('studio.installed')}</span>
              )}
              {(voiceEngine.packages_ready || voiceEngine.weights_ready) && !voiceEngine.installing ? (
                <button
                  type="button"
                  className={styles.textButton}
                  disabled={voiceBusy}
                  onClick={() => { void handleVoiceDelete(); }}
                >
                  {t('studio.voice_delete')}
                </button>
              ) : null}
            </div>
          </div>
          <div className={styles.modelCard}>
            <div className={styles.modelInfo}>
              <span className={styles.modelName}>{t('studio.lipsync_name')}</span>
              <span className={styles.modelType}>
                {t('studio.lipsync_size')}
                {' · '}
                {lipSyncEngine.backend === 'coreml' ? 'Core ML' : t('studio.lipsync_unsupported')}
                {' · '}
                {lipSyncEngine.neural_available ? t('studio.lipsync_ready') : t('studio.lipsync_not_ready')}
              </span>
            </div>
            <div className={styles.voiceActions}>
              {!lipSyncEngine.neural_available ? (
                <button
                  type="button"
                  className={styles.downloadButton}
                  disabled={lipSyncBusy || lipSyncEngine.installing || !lipSyncEngine.supported}
                  onClick={() => { void handleLipSyncDownload(); }}
                >
                  {lipSyncEngine.installing ? t('studio.voice_downloading') : t('studio.download')}
                </button>
              ) : (
                <span className={styles.status}>✓ {t('studio.installed')}</span>
              )}
              {(lipSyncEngine.packages_ready || lipSyncEngine.weights_ready) && !lipSyncEngine.installing ? (
                <button
                  type="button"
                  className={styles.textButton}
                  disabled={lipSyncBusy}
                  onClick={() => { void handleLipSyncDelete(); }}
                >
                  {t('studio.voice_delete')}
                </button>
              ) : null}
            </div>
          </div>
          {lipSyncEngine.installing || lipSyncBusy ? (
            <DownloadProgress progress={{
              percent: lipSyncEngine.percent,
              downloadedBytes: 0,
              totalBytes: 0,
            }} />
          ) : null}
          {lipSyncEngine.detail && (lipSyncEngine.installing || lipSyncBusy) ? (
            <p className={styles.hint}>{lipSyncEngine.detail}</p>
          ) : null}
          <p className={styles.hint}>{t('studio.lipsync_hint')}</p>
          <p className={styles.hint}>{t('studio.lipsync_license')}</p>
          {voiceEngine.installing || voiceBusy ? (
            <DownloadProgress progress={{
              percent: voiceEngine.percent,
              downloadedBytes: 0,
              totalBytes: 0,
            }} />
          ) : null}
          {voiceEngine.detail && (voiceEngine.installing || voiceBusy) ? (
            <p className={styles.hint}>{voiceEngine.detail}</p>
          ) : null}
          <p className={styles.hint}>{t('studio.voice_xtts_hint')}</p>
          <p className={styles.hint}>{t('studio.voice_xtts_license')}</p>
          <Link className={styles.textButton} to="/assets">{t('studio.voice_record_in_assets')}</Link>
        </>
      ) : family === 'llm' ? (() => {
        const installedList = ollamaEngine.installed_models ?? [];
        const has7b = installedList.some((m) => m.includes('7b') && !m.includes('vl'));
        const has14b = installedList.some((m) => m.includes('14b') && !m.includes('vl'));
        const has32b = installedList.some((m) => m.includes('qwen2.5:32b'));
        const hasVl = installedList.some((m) => /qwen2\.5vl|qwen2\.5-vl/i.test(m));
        const activeModel = (ollamaEngine.model || '').toLowerCase();
        const is32bActive = activeModel.includes('qwen2.5:32b');
        const is14bActive = activeModel.includes('qwen2.5:14b');
        const is7bActive = activeModel.includes('qwen2.5:7b') && !activeModel.includes('vl');
        return (
        <>
          <div className={styles.modelCard}>
            <div className={styles.modelInfo}>
              <span className={styles.modelName}>{t('studio.llm_32_name')}</span>
              <span className={styles.modelType}>{t('studio.llm_32_size')}</span>
              <div className={styles.stateRow}>
                <span className={styles.stateChip} data-on={ollamaEngine.binary_found}>
                  {ollamaEngine.binary_found ? t('studio.llm_binary_on') : t('studio.llm_binary_off')}
                </span>
                <span className={styles.stateChip} data-on={has32b}>
                  {has32b ? t('studio.llm_model_on') : t('studio.llm_model_off')}
                </span>
                <span className={styles.stateChip} data-on={ollamaEngine.server_running}>
                  {ollamaEngine.server_running ? t('studio.llm_server_on') : t('studio.llm_server_off')}
                </span>
                <span className={styles.stateChip} data-on={has32b && ollamaEngine.server_running}>
                  {has32b && ollamaEngine.server_running ? t('studio.llm_ready_on') : t('studio.llm_ready_off')}
                </span>
              </div>
            </div>
            <div className={styles.voiceActions}>
              {has32b && ollamaEngine.server_running ? (
                is32bActive ? (
                  <span className={styles.status}>✓ {i18n.language.startsWith('ru') ? 'Активная модель' : 'Active'}</span>
                ) : (
                  <button
                    type="button"
                    className={styles.downloadButton}
                    onClick={() => { void handleSetActiveLlmModel('qwen2.5:32b'); }}
                  >
                    {t('studio.llm_32_use')}
                  </button>
                )
              ) : has32b && !ollamaEngine.server_running ? (
                <button
                  type="button"
                  className={styles.downloadButton}
                  disabled={ollamaBusy || ollamaEngine.installing}
                  onClick={() => { void handleOllamaStart(); }}
                >
                  {ollamaBusy ? t('studio.llm_starting') : t('studio.llm_start_server')}
                </button>
              ) : (
                <button
                  type="button"
                  className={styles.downloadButton}
                  disabled={ollamaBusy || ollamaEngine.installing}
                  onClick={() => { void handlePullModel('qwen2.5:32b'); }}
                >
                  {ollamaEngine.installing ? t('studio.llm_downloading') : t('studio.llm_32_download')}
                </button>
              )}
              {ollamaResident('qwen2.5:32b') ? (
                <button
                  type="button"
                  className={styles.textButton}
                  disabled={Boolean(unloadingId && unloadingId.includes('qwen2.5:32b'))}
                  title={t('studio.unload_title')}
                  onClick={() => { void handleUnload(ollamaKeyFor('qwen2.5:32b') || 'ollama:qwen2.5:32b'); }}
                >
                  {unloadingId && unloadingId.includes('qwen2.5:32b') ? t('studio.unloading') : t('studio.unload')}
                </button>
              ) : null}
              {has32b && !ollamaEngine.installing ? (
                <button
                  type="button"
                  className={styles.textButton}
                  disabled={ollamaBusy}
                  onClick={() => {
                    if (window.confirm(t('studio.llm_32_delete_confirm'))) {
                      void window.api?.deleteOllamaModel?.('qwen2.5:32b').then(refreshOllama);
                    }
                  }}
                >
                  {t('studio.llm_delete')}
                </button>
              ) : null}
            </div>
          </div>

          {/* Qwen 2.5 14B Card */}
          <div className={styles.modelCard}>
            <div className={styles.modelInfo}>
              <span className={styles.modelName}>Qwen 2.5 14B</span>
              <span className={styles.modelType}>~9.0 GB · {i18n.language.startsWith('ru') ? 'Быстрее 32B, текст слабее' : 'Faster than 32B, weaker text'}</span>
              <div className={styles.stateRow}>
                <span className={styles.stateChip} data-on={ollamaEngine.binary_found}>
                  {ollamaEngine.binary_found ? t('studio.llm_binary_on') : t('studio.llm_binary_off')}
                </span>
                <span className={styles.stateChip} data-on={has14b}>
                  {has14b ? t('studio.llm_model_on') : t('studio.llm_model_off')}
                </span>
                <span className={styles.stateChip} data-on={ollamaEngine.server_running}>
                  {ollamaEngine.server_running ? t('studio.llm_server_on') : t('studio.llm_server_off')}
                </span>
                <span className={styles.stateChip} data-on={has14b && ollamaEngine.server_running}>
                  {has14b && ollamaEngine.server_running ? t('studio.llm_ready_on') : t('studio.llm_ready_off')}
                </span>
              </div>
            </div>
            <div className={styles.voiceActions}>
              {has14b && ollamaEngine.server_running ? (
                is14bActive ? (
                  <span className={styles.status}>✓ {i18n.language.startsWith('ru') ? 'Активная модель' : 'Active'}</span>
                ) : (
                  <button
                    type="button"
                    className={styles.downloadButton}
                    onClick={() => { void handleSetActiveLlmModel('qwen2.5:14b'); }}
                  >
                    {i18n.language.startsWith('ru') ? 'Выбрать 14B' : 'Use 14B'}
                  </button>
                )
              ) : has14b && !ollamaEngine.server_running ? (
                <button
                  type="button"
                  className={styles.downloadButton}
                  disabled={ollamaBusy || ollamaEngine.installing}
                  onClick={() => { void handleOllamaStart(); }}
                >
                  {ollamaBusy ? t('studio.llm_starting') : t('studio.llm_start_server')}
                </button>
              ) : (
                <button
                  type="button"
                  className={styles.downloadButton}
                  disabled={ollamaBusy || ollamaEngine.installing}
                  onClick={() => { void handlePullModel('qwen2.5:14b'); }}
                >
                  {ollamaEngine.installing ? t('studio.llm_downloading') : `${t('studio.download')} 14B (~9 GB)`}
                </button>
              )}
              {ollamaResident('qwen2.5:14b') ? (
                <button
                  type="button"
                  className={styles.textButton}
                  disabled={Boolean(unloadingId && unloadingId.includes('qwen2.5:14b'))}
                  title={t('studio.unload_title')}
                  onClick={() => { void handleUnload(ollamaKeyFor('qwen2.5:14b') || 'ollama:qwen2.5:14b'); }}
                >
                  {unloadingId && unloadingId.includes('qwen2.5:14b') ? t('studio.unloading') : t('studio.unload')}
                </button>
              ) : null}
              {has14b && !ollamaEngine.installing ? (
                <button
                  type="button"
                  className={styles.textButton}
                  disabled={ollamaBusy}
                  onClick={() => {
                    if (window.confirm(i18n.language.startsWith('ru') ? 'Удалить qwen2.5:14b с диска?' : 'Remove qwen2.5:14b?')) {
                      void window.api?.deleteOllamaModel?.('qwen2.5:14b').then(refreshOllama);
                    }
                  }}
                >
                  {t('studio.llm_delete')}
                </button>
              ) : null}
            </div>
          </div>

          {/* Qwen 2.5 7B Card */}
          <div className={styles.modelCard}>
            <div className={styles.modelInfo}>
              <span className={styles.modelName}>Qwen 2.5 7B</span>
              <span className={styles.modelType}>{t('studio.llm_qwen_size')}</span>
              <div className={styles.stateRow}>
                <span className={styles.stateChip} data-on={ollamaEngine.binary_found}>
                  {ollamaEngine.binary_found ? t('studio.llm_binary_on') : t('studio.llm_binary_off')}
                </span>
                <span className={styles.stateChip} data-on={has7b}>
                  {has7b ? t('studio.llm_model_on') : t('studio.llm_model_off')}
                </span>
                <span className={styles.stateChip} data-on={ollamaEngine.server_running}>
                  {ollamaEngine.server_running ? t('studio.llm_server_on') : t('studio.llm_server_off')}
                </span>
                <span className={styles.stateChip} data-on={has7b && ollamaEngine.server_running}>
                  {has7b && ollamaEngine.server_running ? t('studio.llm_ready_on') : t('studio.llm_ready_off')}
                </span>
              </div>
            </div>
            <div className={styles.voiceActions}>
              {has7b && ollamaEngine.server_running ? (
                is7bActive ? (
                  <span className={styles.status}>✓ {i18n.language.startsWith('ru') ? 'Активная модель' : 'Active'}</span>
                ) : (
                  <button
                    type="button"
                    className={styles.downloadButton}
                    onClick={() => { void handleSetActiveLlmModel('qwen2.5:7b'); }}
                  >
                    {i18n.language.startsWith('ru') ? 'Выбрать 7B' : 'Use 7B'}
                  </button>
                )
              ) : has7b && !ollamaEngine.server_running ? (
                <button
                  type="button"
                  className={styles.downloadButton}
                  disabled={ollamaBusy || ollamaEngine.installing}
                  onClick={() => { void handleOllamaStart(); }}
                >
                  {ollamaBusy ? t('studio.llm_starting') : t('studio.llm_start_server')}
                </button>
              ) : (
                <button
                  type="button"
                  className={styles.downloadButton}
                  disabled={ollamaBusy || ollamaEngine.installing}
                  onClick={() => { void handlePullModel('qwen2.5:7b'); }}
                >
                  {ollamaEngine.installing ? t('studio.llm_downloading') : `${t('studio.download')} 7B (~4.7 GB)`}
                </button>
              )}
              {ollamaResident('qwen2.5:7b') ? (
                <button
                  type="button"
                  className={styles.textButton}
                  disabled={Boolean(unloadingId && /qwen2\.5:7b/i.test(unloadingId) && !/vl/i.test(unloadingId))}
                  title={t('studio.unload_title')}
                  onClick={() => { void handleUnload(ollamaKeyFor('qwen2.5:7b') || 'ollama:qwen2.5:7b'); }}
                >
                  {unloadingId && /qwen2\.5:7b/i.test(unloadingId) && !/vl/i.test(unloadingId) ? t('studio.unloading') : t('studio.unload')}
                </button>
              ) : null}
              {has7b && !ollamaEngine.installing ? (
                <button
                  type="button"
                  className={styles.textButton}
                  disabled={ollamaBusy}
                  onClick={() => { void handleOllamaDelete(); }}
                >
                  {t('studio.llm_delete')}
                </button>
              ) : null}
            </div>
          </div>

          <div className={styles.modelCard}>
            <div className={styles.modelInfo}>
              <span className={styles.modelName}>{t('studio.llm_vl_name')}</span>
              <span className={styles.modelType}>{t('studio.llm_vl_size')}</span>
              <div className={styles.stateRow}>
                <span className={styles.stateChip} data-on={ollamaEngine.binary_found}>
                  {ollamaEngine.binary_found ? t('studio.llm_binary_on') : t('studio.llm_binary_off')}
                </span>
                <span className={styles.stateChip} data-on={hasVl}>
                  {hasVl ? t('studio.llm_model_on') : t('studio.llm_model_off')}
                </span>
                <span className={styles.stateChip} data-on={ollamaEngine.server_running}>
                  {ollamaEngine.server_running ? t('studio.llm_server_on') : t('studio.llm_server_off')}
                </span>
                <span className={styles.stateChip} data-on={hasVl && ollamaEngine.server_running}>
                  {hasVl && ollamaEngine.server_running ? t('studio.llm_vl_ready_on') : t('studio.llm_ready_off')}
                </span>
              </div>
            </div>
            <div className={styles.voiceActions}>
              {hasVl && ollamaEngine.server_running ? (
                <span className={styles.status}>✓ {t('studio.llm_vl_installed')}</span>
              ) : hasVl && !ollamaEngine.server_running ? (
                <button
                  type="button"
                  className={styles.downloadButton}
                  disabled={ollamaBusy || ollamaEngine.installing}
                  onClick={() => { void handleOllamaStart(); }}
                >
                  {ollamaBusy ? t('studio.llm_starting') : t('studio.llm_start_server')}
                </button>
              ) : (
                <button
                  type="button"
                  className={styles.downloadButton}
                  disabled={ollamaBusy || ollamaEngine.installing}
                  onClick={() => { void handlePullModel('qwen2.5vl:7b'); }}
                >
                  {ollamaEngine.installing ? t('studio.llm_downloading') : t('studio.llm_vl_download')}
                </button>
              )}
              {ollamaResident('qwen2.5vl:7b') || ollamaResident('qwen2.5vl') ? (
                <button
                  type="button"
                  className={styles.textButton}
                  disabled={Boolean(unloadingId && /qwen2\.5vl/i.test(unloadingId))}
                  title={t('studio.unload_title')}
                  onClick={() => {
                    void handleUnload(ollamaKeyFor('qwen2.5vl:7b') || ollamaKeyFor('qwen2.5vl') || 'ollama:qwen2.5vl:7b');
                  }}
                >
                  {unloadingId && /qwen2\.5vl/i.test(unloadingId) ? t('studio.unloading') : t('studio.unload')}
                </button>
              ) : null}
              {hasVl && !ollamaEngine.installing ? (
                <button
                  type="button"
                  className={styles.textButton}
                  disabled={ollamaBusy}
                  onClick={() => {
                    if (window.confirm(t('studio.llm_vl_delete_confirm'))) {
                      void window.api?.deleteOllamaModel?.('qwen2.5vl:7b').then(refreshOllama);
                    }
                  }}
                >
                  {t('studio.llm_delete')}
                </button>
              ) : null}
            </div>
          </div>
          {ollamaEngine.installing || ollamaBusy ? (
            <DownloadProgress progress={{
              percent: ollamaEngine.percent,
              downloadedBytes: 0,
              totalBytes: 0,
            }} />
          ) : null}
          {ollamaEngine.detail && (ollamaEngine.installing || ollamaBusy) ? (
            <p className={styles.hint}>{ollamaEngine.detail}</p>
          ) : null}
          <p className={styles.hint}>
            {ollamaEngine.model_on_disk && !ollamaEngine.server_running
              ? t('studio.llm_needs_server')
              : t('studio.llm_qwen_hint')}
          </p>
          <Link className={styles.textButton} to={returnTo || '/video'}>
            {returnTo ? t(studioReturnLabelKey(returnTo)) : t('studio.llm_use_in_video')}
          </Link>
        </>
        );
      })() : (
        <>
          <div>
            <h3>{t('studio.my_models')}</h3>
            {familyModels.length === 0 ? (
              <p className={styles.hint}>{t('studio.no_models_family')}</p>
            ) : (
              <ul className={styles.modelList}>
                {familyModels.map((m) => {
                  const diskLabel = renderDiskLabel(m.id, m.status);
                  return (
                  <li key={m.id} className={styles.modelCard}>
                    <div className={styles.modelInfo}>
                      <span className={styles.modelName}>{m.name}</span>
                      <span className={styles.modelType}>
                        {m.type}
                        {diskLabel ? ` · ${diskLabel}` : ''}
                      </span>
                    </div>
                    {renderModelActions(m)}
                  </li>
                  );
                })}
              </ul>
            )}
          </div>

          <div>
            <h3>{t('studio.discover')}</h3>
            {family === 'video' ? (
              <p className={styles.hint}>{t('studio.capability_video')}</p>
            ) : null}
            <ul className={styles.modelList}>
              {catalog
                .filter((m) => family !== 'video' || showAdvancedVideo || m.tier !== 'advanced')
                .map((m) => {
                const localModel = models.find((local) => local.id === m.id);
                const isDownloading = localModel?.status === 'downloading';
                const isReady = localModel?.status === 'ready';
                const isError = localModel?.status === 'error';

                return (
                  <li key={m.id} className={styles.modelCard}>
                    <div className={styles.modelInfo}>
                      <span className={styles.modelName}>
                        {m.name}
                        {m.gated && <span className={styles.gated}>🔒 HF Token</span>}
                      </span>
                      <span className={styles.modelType}>
                        {m.type} · {m.size} · <span style={{ opacity: 0.7 }}>{t(m.noteKey)}</span>
                      </span>
                      {m.id === 'Wan-AI/Wan2.2-Animate-14B' && animateStatus ? (
                        <span className={styles.modelType}>
                          {(animateStatus.statuses || []).map((item) => t(`studio.animate_status_${item}`)).join(' · ')}
                          {animateStatus.backend || animateStatus.required_backend
                            ? ` · ${animateStatus.backend || animateStatus.required_backend}`
                            : ''}
                          {animateStatus.required_vram_bytes
                            ? ` · ${t('studio.animate_memory', {
                              vram: Math.round(animateStatus.required_vram_bytes / 1024 ** 3),
                              recommended: Math.round((animateStatus.recommended_vram_bytes || 0) / 1024 ** 3),
                              ram: Math.round((animateStatus.required_system_ram_bytes || 0) / 1024 ** 3),
                            })}`
                            : ''}
                          {` · ${t('studio.animate_tasks')}`}
                          {animateStatus.quality_benchmark === 'unavailable'
                            ? ` · ${t('studio.animate_benchmark_unavailable')}`
                            : ''}
                          {(animateStatus.compatibility_reasons || []).slice(0, 2).map((reason) => ` · ${reason}`).join('')}
                        </span>
                      ) : null}
                    </div>
                    {m.cloud && !localModel && (
                      <Link className={styles.textButton} to="/settings">{t('studio.runway_need_key')}</Link>
                    )}
                    {m.cloud && isReady && (
                      <span className={styles.status}>✓ {t('studio.runway_ready')}</span>
                    )}
                    {!m.downloadable && !m.cloud && !localModel && (
                      <span className={styles.status}>{t('studio.pipeline_later')}</span>
                    )}
                    {m.downloadable && !localModel && (
                      <button type="button" className={styles.downloadButton} onClick={() => { void handleDownload(m); }}>
                        {t('studio.download')}
                      </button>
                    )}
                    {isDownloading && (
                      <DownloadProgress progress={downloadProgress[m.id]} />
                    )}
                    {isReady && (
                      <div className={styles.voiceActions}>
                        <span className={styles.badgeReady}>✓ {t('studio.installed')}</span>
                        <button
                          type="button"
                          className={styles.textButtonDanger}
                          disabled={unloadingId === m.id}
                          onClick={() => { void handleDelete(m.id); }}
                        >
                          {t('studio.delete')}
                        </button>
                      </div>
                    )}
                    {isError && (
                      <div className={styles.errorActions}>
                        {localModel?.errorMessage && (
                          <span className={styles.errorSnippet}>
                            {localModel.errorMessage}
                          </span>
                        )}
                        <button
                          type="button"
                          className={styles.downloadButton}
                          style={{ background: 'var(--color-error, #e53e3e)' }}
                          onClick={() => { void handleRetry(m); }}
                        >
                          ↺ Retry
                        </button>
                      </div>
                    )}
                  </li>
                );
              })}
            </ul>
            {family === 'video' && catalog.some((m) => m.tier === 'advanced') ? (
              <button
                type="button"
                className={styles.textButton}
                onClick={() => setShowAdvancedVideo((v) => !v)}
              >
                {showAdvancedVideo ? t('studio.hide_advanced') : t('studio.show_advanced')}
              </button>
            ) : null}
          </div>
        </>
      )}
      </>
      ) : null}
    </div>
  );
}
