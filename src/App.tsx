import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import type { User } from 'firebase/auth';
import {
  Activity,
  AlertTriangle,
  CheckCircle2,
  Clock,
  Download,
  FolderSync,
  LayoutDashboard,
  ListVideo,
  Loader2,
  LogOut,
  Menu,
  Pause,
  Play,
  RefreshCw,
  RotateCcw,
  ScrollText,
  Search,
  Settings,
  Sparkles,
  Square,
  X,
  Zap,
} from 'lucide-react';
import {
  DEFAULT_ROOT_FOLDER,
  DOWNLOAD_ENGINE_OPTIONS,
  SCHEDULE_INTERVAL_OPTIONS,
  STATUS_LABELS_ES,
  STATUS_TONES,
  buildDriveFolderPath,
  buildVideoFilename,
  formatBytes,
  quickOrganizeVideoMetadata,
  type AutomationSnapshot,
  type CatalogSource,
  type DiscoveredVideoCandidate,
  type DownloadEngineMode,
  type DriveFolderMap,
  type PipelineLog,
  type SchedulerState,
  type SourceType,
  type VaultProfile,
  type VideoRecord,
  type WorkerRuntimeSnapshot,
} from './shared/catalog.ts';
import { apiFetch } from './lib/api.ts';
import {
  clearCachedDriveToken,
  googleSignInWithDrive,
  initAuth,
  logoutGoogle,
} from './lib/firebase.ts';
import {
  addLogEntry,
  deleteCatalogSource,
  deleteVideoRecord,
  loadAllWorkspaceData,
  resetVideoForRetry,
  saveDiscoveredVideos,
  saveFolderMapping,
  syncVideoRuntimeProgress,
  updateVaultProfile,
  updateVideoClassification,
  upsertCatalogSource,
} from './lib/firestoreStore.ts';
import { ConfirmModal } from './components/ConfirmModal.tsx';
import { DriveView } from './components/DriveView.tsx';
import { ExplorerView } from './components/ExplorerView.tsx';
import { InventoryView } from './components/InventoryView.tsx';
import { LogsView } from './components/LogsView.tsx';
import { SignedOutLanding } from './components/SignedOutLanding.tsx';
import { SystemView } from './components/SystemView.tsx';

type NavTab = 'dashboard' | 'explorer' | 'inventory' | 'drive' | 'logs' | 'system';

interface HealthPayload {
  ready: boolean;
  node: string;
  ytdlp: string | null;
  ffmpeg: string | null;
  curl?: string | null;
  engineMode?: DownloadEngineMode;
  maxConcurrency?: number;
  geminiConfigured: boolean;
  remoteBiliVaultConfigured: boolean;
  driveOfflineConfigured?: boolean;
  diskUsedBytes: number;
  diskFreeBytes: number | null;
}

export default function App() {
  const [isCheckingAuth, setIsCheckingAuth] = useState(true);
  const [user, setUser] = useState<User | null>(null);
  const [driveTokenReady, setDriveTokenReady] = useState(false);
  const [isLoggingIn, setIsLoggingIn] = useState(false);
  const [authNotice, setAuthNotice] = useState<string | null>(null);

  const [tab, setTab] = useState<NavTab>('dashboard');
  const [mobileNavOpen, setMobileNavOpen] = useState(false);

  const [loadingWorkspace, setLoadingWorkspace] = useState(false);
  const [workspaceError, setWorkspaceError] = useState<string | null>(null);
  const [banner, setBanner] = useState<{ tone: 'info' | 'success' | 'error'; text: string } | null>(null);

  const [profile, setProfile] = useState<VaultProfile | null>(null);
  const [sources, setSources] = useState<CatalogSource[]>([]);
  const [videos, setVideos] = useState<VideoRecord[]>([]);
  const [logs, setLogs] = useState<PipelineLog[]>([]);
  const [folders, setFolders] = useState<DriveFolderMap[]>([]);
  const [health, setHealth] = useState<HealthPayload | null>(null);
  const [workerSnap, setWorkerSnap] = useState<WorkerRuntimeSnapshot | null>(null);
  const [automation, setAutomation] = useState<AutomationSnapshot | null>(null);
  const [isTogglingAutomation, setIsTogglingAutomation] = useState(false);
  const [isRunningCycle, setIsRunningCycle] = useState(false);
  const [isCheckingSource, setIsCheckingSource] = useState(false);
  const [isClassifying, setIsClassifying] = useState(false);
  const [isAutoOrganizing, setIsAutoOrganizing] = useState(false);
  const [organizeProgress, setOrganizeProgress] = useState<string | null>(null);

  const [confirmState, setConfirmState] = useState<{
    open: boolean;
    title: string;
    description: string;
    confirmLabel?: string;
    destructive?: boolean;
    action: () => Promise<void>;
  } | null>(null);

  const lastSyncedJobStatusRef = useRef<Map<string, string>>(new Map());

  const showNotice = useCallback((tone: 'info' | 'success' | 'error', text: string) => {
    setBanner({ tone, text });
  }, []);

  const refreshWorkspace = useCallback(async (uid: string) => {
    setLoadingWorkspace(true);
    setWorkspaceError(null);
    try {
      const data = await loadAllWorkspaceData(uid);
      setProfile(data.profile);
      setSources(data.sources);
      setVideos(data.videos);
      setLogs(data.logs);
      setFolders(data.folders);
      // Mirror active sources to the server queue so unattended cycles discover new videos automatically.
      const activeSources = data.sources
        .filter((s) => s.status !== 'paused' && /^https?:\/\//i.test(s.url))
        .map((s) => ({
          id: s.id,
          name: s.name,
          url: s.url,
          rootFolderName: data.profile.driveRootFolderName || DEFAULT_ROOT_FOLDER,
          rootFolderId: data.profile.driveRootFolderId,
          maxRetries: data.profile.maxRetries,
        }));
      if (activeSources.length > 0) {
        void apiFetch('/api/worker/register-sources', {
          method: 'POST',
          body: JSON.stringify({ sources: activeSources }),
        }).catch(() => {
          // Non-blocking sync
        });
      }
    } catch (err) {
      setWorkspaceError(err instanceof Error ? err.message : 'Error cargando datos persistentes.');
    } finally {
      setLoadingWorkspace(false);
    }
  }, []);

  useEffect(() => {
    const unsubscribe = initAuth(
      (signedInUser, driveToken) => {
        setUser(signedInUser);
        setDriveTokenReady(Boolean(driveToken));
        setIsCheckingAuth(false);
        void refreshWorkspace(signedInUser.uid);
      },
      () => {
        setUser(null);
        setDriveTokenReady(false);
        setProfile(null);
        setSources([]);
        setVideos([]);
        setLogs([]);
        setFolders([]);
        setIsCheckingAuth(false);
      },
    );
    return unsubscribe;
  }, [refreshWorkspace]);

  // Load server health once and every 30s
  useEffect(() => {
    const loadHealth = async () => {
      try {
        const res = await fetch('/api/health', { cache: 'no-store' });
        if (res.ok) {
          setHealth((await res.json()) as HealthPayload);
        }
      } catch {
        // ignore transient network check
      }
    };
    void loadHealth();
    const id = setInterval(loadHealth, 30_000);
    return () => clearInterval(id);
  }, []);

  // Poll server-side worker status and persist changed statuses back into Firestore
  useEffect(() => {
    if (!user) return;
    let active = true;

    const pollWorker = async () => {
      try {
        const snap = await apiFetch<WorkerRuntimeSnapshot & { automation?: AutomationSnapshot }>(
          '/api/worker/status',
          { method: 'GET' },
        );
        if (!active) return;
        setWorkerSnap(snap);
        if (snap.automation) {
          setAutomation(snap.automation);
        }

        // Sync changed job statuses into persistent Firestore inventory (never redundant writes)
        for (const job of snap.jobs) {
          const sig = `${job.status}|${job.retryCount}|${job.driveFileId || ''}|${job.error || ''}`;
          if (lastSyncedJobStatusRef.current.get(job.videoId) === sig) continue;
          lastSyncedJobStatusRef.current.set(job.videoId, sig);

          try {
            await syncVideoRuntimeProgress(user.uid, job.videoId, {
              status: job.status,
              retryCount: job.retryCount,
              retryPass: job.retryPass,
              lastError: job.error || '',
              errorPhase: job.errorPhase || '',
              actualSizeBytes: job.totalBytes || job.tempFileSizeBytes || 0,
              ...(job.driveFileId && job.status !== 'VERIFIED' ? { driveFileId: job.driveFileId } : {}),
              ...(job.driveWebViewLink ? { driveWebViewLink: job.driveWebViewLink } : {}),
              ...(job.driveFolderPath ? { driveFolderPath: job.driveFolderPath } : {}),
              ...(job.status === 'VERIFIED' ? { verifiedAt: job.updatedAt } : {}),
            });
            setVideos((prev) =>
              prev.map((v) =>
                v.id === job.videoId
                  ? {
                      ...v,
                      status: job.status,
                      retryCount: job.retryCount,
                      retryPass: job.retryPass,
                      lastError: job.error,
                      errorPhase: job.errorPhase,
                      actualSizeBytes: job.totalBytes || job.tempFileSizeBytes || v.actualSizeBytes,
                      driveFileId: job.driveFileId || v.driveFileId,
                      driveWebViewLink: job.driveWebViewLink || v.driveWebViewLink,
                      driveFolderPath: job.driveFolderPath || v.driveFolderPath,
                    }
                  : v,
              ),
            );
          } catch {
            // Avoid interrupting worker poll if Firestore rejects a verified-locked update.
          }
        }
      } catch (err) {
        if ((err as { status?: number }).status === 401) {
          clearCachedDriveToken();
          setDriveTokenReady(false);
        }
      }
    };

    void pollWorker();
    const interval = setInterval(pollWorker, workerSnap?.status === 'running' ? 2500 : 8000);
    return () => {
      active = false;
      clearInterval(interval);
    };
  }, [user, workerSnap?.status]);

  const handleLogin = async () => {
    setIsLoggingIn(true);
    setAuthNotice(null);
    try {
      const { user: signedIn, driveAccessToken } = await googleSignInWithDrive();
      setUser(signedIn);
      setDriveTokenReady(Boolean(driveAccessToken));
      await refreshWorkspace(signedIn.uid);
    } catch (err) {
      setAuthNotice(
        err instanceof Error
          ? err.message
          : 'No se pudo completar el inicio de sesión con Google. Permite las ventanas emergentes e inténtalo de nuevo.',
      );
    } finally {
      setIsLoggingIn(false);
    }
  };

  const handleReconnectDrive = async () => {
    setAuthNotice(null);
    try {
      const { driveAccessToken } = await googleSignInWithDrive();
      setDriveTokenReady(Boolean(driveAccessToken));
      showNotice('success', 'Google Drive reconectado en memoria.');
    } catch (err) {
      showNotice('error', err instanceof Error ? err.message : 'No se pudo reconectar Google Drive.');
    }
  };

  const handleLogout = async () => {
    await logoutGoogle();
  };

  const stats = useMemo(() => {
    const total = videos.length;
    let downloaded = 0;
    let uploaded = 0;
    let verified = 0;
    let pending = 0;
    let failed = 0;
    let retryCount = 0;
    let totalBytes = 0;

    for (const v of videos) {
      retryCount += v.retryCount || 0;
      totalBytes += v.actualSizeBytes || 0;
      if (['DOWNLOADED', 'UPLOAD_PENDING', 'UPLOADING', 'UPLOADED', 'VERIFIED'].includes(v.status)) {
        downloaded += 1;
      }
      if (['UPLOADED', 'VERIFIED'].includes(v.status)) uploaded += 1;
      if (v.status === 'VERIFIED') verified += 1;
      if (['PENDING', 'DOWNLOADING', 'CLASSIFYING', 'CLASSIFIED', 'UPLOAD_PENDING', 'UPLOADING', 'RETRY_PENDING'].includes(v.status)) {
        pending += 1;
      }
      if (v.status === 'FAILED_FINAL') failed += 1;
    }

    return { total, downloaded, uploaded, verified, pending, failed, retryCount, totalBytes };
  }, [videos]);

  const categoryBreakdown = useMemo(() => {
    const counts = new Map<string, number>();
    for (const v of videos) {
      const cat = v.category || 'Needs Review';
      counts.set(cat, (counts.get(cat) || 0) + 1);
    }
    return Array.from(counts.entries())
      .sort((a, b) => b[1] - a[1])
      .slice(0, 8);
  }, [videos]);

  const appendLocalLog = useCallback(
    async (level: PipelineLog['level'], phase: PipelineLog['phase'], message: string, videoId?: string) => {
      if (!user) return;
      try {
        const entry = await addLogEntry(user.uid, level, phase, message, videoId);
        setLogs((prev) => [entry, ...prev].slice(0, 120));
      } catch {
        // non-blocking
      }
    },
    [user],
  );

  const handleSaveDiscovered = async (
    sourceName: string,
    sourceType: SourceType,
    sourceUrl: string,
    items: DiscoveredVideoCandidate[],
    warnings: string[],
  ) => {
    if (!user) return;
    const savedSource = await upsertCatalogSource(user.uid, {
      name: sourceName,
      sourceType,
      url: sourceUrl,
      totalDiscovered: items.length,
      status: warnings.length > 0 && items.length === 0 ? 'error' : 'active',
      lastError: warnings[0] || '',
    });
    const { added, duplicatesMarked } = await saveDiscoveredVideos(user.uid, savedSource.id, items, videos);
    await appendLocalLog(
      'success',
      'explore',
      `Origen "${sourceName}" guardado: ${added} vídeo(s) nuevos, ${duplicatesMarked} duplicado(s) omitidos.`,
    );
    showNotice('success', `Se añadieron ${added} vídeos nuevos al inventario (${duplicatesMarked} duplicados omitidos).`);
    await refreshWorkspace(user.uid);
    setTab('inventory');
  };

  const handleClassifyBatch = async (targets: VideoRecord[]) => {
    if (!user || targets.length === 0) return;
    setIsClassifying(true);
    try {
      const resp = await apiFetch<{
        results: Array<{
          id: string;
          category: string;
          subcategory: string;
          tags: string[];
          normalizedTitle: string;
          filename: string;
          confidence: number;
          needsReview: boolean;
        }>;
      }>('/api/ai/classify', {
        method: 'POST',
        body: JSON.stringify({
          videos: targets.map((v) => ({
            id: v.id,
            externalId: v.externalId,
            originalTitle: v.originalTitle,
            description: v.description || '',
            sourceUrl: v.sourceUrl,
            durationSec: v.durationSec || 0,
            orderIndex: v.orderIndex,
            existingCategory: v.category,
          })),
        }),
      });

      for (const r of resp.results) {
        await updateVideoClassification(user.uid, r.id, {
          ...r,
          status: 'CLASSIFIED',
        });
      }
      await appendLocalLog('success', 'classify', `Clasificados ${resp.results.length} vídeo(s) con IA.`);
      showNotice('success', `Clasificación completada para ${resp.results.length} vídeo(s).`);
      await refreshWorkspace(user.uid);
    } catch (err) {
      const msg = err instanceof Error ? err.message : 'Error clasificando con IA.';
      await appendLocalLog('error', 'classify', msg);
      showNotice('error', msg);
    } finally {
      setIsClassifying(false);
    }
  };

  const handleChangeEngine = async (patch: { engineMode?: DownloadEngineMode; maxConcurrency?: number }) => {
    if (!user) return;
    try {
      const snap = await apiFetch<WorkerRuntimeSnapshot>('/api/worker/engine', {
        method: 'POST',
        body: JSON.stringify(patch),
      });
      setWorkerSnap(snap);
      if (patch.maxConcurrency !== undefined) {
        await updateVaultProfile(user.uid, { maxConcurrency: patch.maxConcurrency });
        setProfile((prev) => (prev ? { ...prev, maxConcurrency: patch.maxConcurrency! } : prev));
      }
      const modeLabel =
        DOWNLOAD_ENGINE_OPTIONS.find((o) => o.value === snap.engineMode)?.label || snap.engineMode;
      showNotice('success', `Motor actualizado: ${modeLabel} · ${snap.maxConcurrency} vídeos simultáneos.`);
    } catch (err) {
      showNotice('error', err instanceof Error ? err.message : 'No se pudo cambiar el motor de descarga.');
    }
  };

  const handleAutoOrganizeAll = async () => {
    if (!user || isAutoOrganizing || videos.length === 0) return;
    setIsAutoOrganizing(true);
    setOrganizeProgress('Aplicando reglas rápidas de magia...');
    try {
      let localOrganized = 0;
      const needAi: VideoRecord[] = [];

      for (const v of videos) {
        const isWeak = !v.category || v.category === 'Needs Review' || v.category === 'Miscellaneous' || (v.confidence || 0) < 0.6;
        if (!isWeak) continue;

        const quick = quickOrganizeVideoMetadata(v.originalTitle, v.description || '', v.category);
        if (!quick.needsReview && quick.confidence >= 0.78) {
          const filename = buildVideoFilename(v.orderIndex, quick.normalizedTitle, v.externalId);
          await updateVideoClassification(user.uid, v.id, {
            normalizedTitle: quick.normalizedTitle,
            filename,
            category: quick.category,
            subcategory: quick.subcategory,
            tags: quick.tags,
            confidence: quick.confidence,
            needsReview: false,
            status: v.status === 'PENDING' ? 'CLASSIFIED' : v.status,
          });
          localOrganized += 1;
        } else {
          needAi.push(v);
        }
      }

      let aiOrganized = 0;
      if (needAi.length > 0 && health?.geminiConfigured) {
        for (let i = 0; i < needAi.length; i += 25) {
          const batch = needAi.slice(i, i + 25);
          setOrganizeProgress(`Organizando con IA ${Math.min(i + batch.length, needAi.length)} / ${needAi.length}...`);
          try {
            const resp = await apiFetch<{
              results: Array<{
                id: string;
                category: string;
                subcategory: string;
                tags: string[];
                normalizedTitle: string;
                filename: string;
                confidence: number;
                needsReview: boolean;
              }>;
            }>('/api/ai/classify', {
              method: 'POST',
              body: JSON.stringify({
                videos: batch.map((v) => ({
                  id: v.id,
                  externalId: v.externalId,
                  originalTitle: v.originalTitle,
                  description: v.description || '',
                  sourceUrl: v.sourceUrl,
                  durationSec: v.durationSec || 0,
                  orderIndex: v.orderIndex,
                  existingCategory: v.category,
                })),
              }),
            });
            for (const r of resp.results) {
              await updateVideoClassification(user.uid, r.id, {
                ...r,
                status: 'CLASSIFIED',
              });
              aiOrganized += 1;
            }
          } catch (aiErr) {
            await appendLocalLog(
              'warn',
              'classify',
              `Lote IA interrumpido tras ${aiOrganized} vídeo(s): ${aiErr instanceof Error ? aiErr.message : 'Error de IA'}`,
            );
            break;
          }
        }
      }

      await refreshWorkspace(user.uid);
      const summary = `Biblioteca organizada: ${localOrganized} al instante + ${aiOrganized} con IA.`;
      await appendLocalLog('success', 'classify', summary);
      showNotice('success', summary);
    } catch (err) {
      showNotice('error', err instanceof Error ? err.message : 'Error organizando la biblioteca.');
    } finally {
      setIsAutoOrganizing(false);
      setOrganizeProgress(null);
    }
  };

  const handleEnqueueVideos = async (targets: VideoRecord[]) => {
    if (!user || !profile || targets.length === 0) return;
    try {
      const resp = await apiFetch<{ enqueued: number; skipped: number; snapshot: WorkerRuntimeSnapshot }>(
        '/api/worker/enqueue',
        {
          method: 'POST',
          body: JSON.stringify({
            maxConcurrency: profile.maxConcurrency,
            autoStart: true,
            items: targets.map((v) => ({
              videoId: v.id,
              externalId: v.externalId,
              title: v.normalizedTitle || v.originalTitle,
              sourceUrl: v.sourceUrl,
              category: v.category || 'Miscellaneous',
              subcategory: v.subcategory || '',
              filename: v.filename,
              orderIndex: v.orderIndex,
              rootFolderName: profile.driveRootFolderName || DEFAULT_ROOT_FOLDER,
              rootFolderId: profile.driveRootFolderId,
              maxRetries: profile.maxRetries,
            })),
          }),
        },
      );
      setWorkerSnap(resp.snapshot);
      await appendLocalLog('info', 'download', `Encolados ${resp.enqueued} vídeo(s) (${resp.skipped} omitidos por estar activos o verificados).`);
      showNotice('info', `Cola iniciada: ${resp.enqueued} vídeo(s) en procesamiento.`);
    } catch (err) {
      showNotice('error', err instanceof Error ? err.message : 'No se pudo iniciar la cola.');
    }
  };

  const handleStartProcessing = async () => {
    const batchSize = profile?.batchSize || 20;
    const ready = videos
      .filter((v) => v.status !== 'VERIFIED' && !v.isDuplicate)
      .slice(0, batchSize);
    if (ready.length === 0) {
      showNotice('info', 'No hay vídeos pendientes para procesar. Explora o importa un catálogo primero.');
      return;
    }
    await handleEnqueueVideos(ready);
  };

  const handlePause = async () => {
    try {
      const snap = await apiFetch<WorkerRuntimeSnapshot>('/api/worker/pause', { method: 'POST' });
      setWorkerSnap(snap);
      await appendLocalLog('info', 'system', 'Procesamiento pausado: no se lanzarán nuevas tareas.');
      showNotice('info', 'Procesamiento pausado.');
    } catch (err) {
      showNotice('error', err instanceof Error ? err.message : 'Error pausando.');
    }
  };

  const handleResume = async () => {
    try {
      const snap = await apiFetch<WorkerRuntimeSnapshot>('/api/worker/resume', { method: 'POST' });
      setWorkerSnap(snap);
      await appendLocalLog('info', 'system', 'Procesamiento reanudado desde el último estado persistente.');
      showNotice('info', 'Procesamiento reanudado.');
    } catch (err) {
      showNotice('error', err instanceof Error ? err.message : 'Error reanudando.');
    }
  };

  const handleStopPending = async () => {
    if (!user) return;
    setConfirmState({
      open: true,
      title: '¿Detener tareas pendientes?',
      description: 'Se vaciarán las tareas en espera del worker actual sin eliminar los registros guardados en el inventario.',
      confirmLabel: 'Detener pendientes',
      destructive: true,
      action: async () => {
        const res = await apiFetch<{ removed: number; snapshot: WorkerRuntimeSnapshot }>('/api/worker/stop', {
          method: 'POST',
        });
        setWorkerSnap(res.snapshot);
        await appendLocalLog('warn', 'system', `Se detuvieron ${res.removed} tarea(s) pendientes.`);
        showNotice('info', `Detenidas ${res.removed} tareas pendientes.`);
      },
    });
  };

  const handleRetryErrors = async () => {
    if (!user) return;
    try {
      const res = await apiFetch<{ retried: number; snapshot: WorkerRuntimeSnapshot }>('/api/worker/retry-errors', {
        method: 'POST',
      });
      setWorkerSnap(res.snapshot);
      await appendLocalLog('info', 'retry', `Reintentando ${res.retried} vídeo(s) en cola de recuperación.`);
      showNotice('info', `Reencolados ${res.retried} vídeo(s) para recuperación.`);
    } catch (err) {
      showNotice('error', err instanceof Error ? err.message : 'Error al reintentar.');
    }
  };

  const handleToggleAutomation = async () => {
    if (!user) return;
    const nextEnabled = !(automation?.enabled ?? profile?.automationEnabled ?? false);
    setIsTogglingAutomation(true);
    try {
      const snap = await apiFetch<AutomationSnapshot>('/api/automation/toggle', {
        method: 'POST',
        body: JSON.stringify({
          enabled: nextEnabled,
          intervalMinutes: automation?.intervalMinutes ?? profile?.scheduleIntervalMinutes ?? 60,
        }),
      });
      setAutomation(snap);
      await updateVaultProfile(user.uid, {
        automationEnabled: snap.enabled,
        scheduleIntervalMinutes: snap.intervalMinutes,
        ...(snap.nextRunAt ? { nextRunAt: snap.nextRunAt } : {}),
      });
      setProfile((prev) =>
        prev
          ? {
              ...prev,
              automationEnabled: snap.enabled,
              scheduleIntervalMinutes: snap.intervalMinutes,
              nextRunAt: snap.nextRunAt || undefined,
            }
          : prev,
      );
      await appendLocalLog(
        snap.enabled ? 'success' : 'warn',
        'system',
        snap.enabled
          ? `Automatización activada (cada ${snap.intervalMinutes} min).`
          : 'Automatización pausada.',
      );
      showNotice(
        snap.enabled ? 'success' : 'info',
        snap.enabled ? 'Automatización activada.' : 'Automatización pausada.',
      );
    } catch (err) {
      showNotice('error', err instanceof Error ? err.message : 'No se pudo cambiar el estado de la automatización.');
    } finally {
      setIsTogglingAutomation(false);
    }
  };

  const handleChangeSchedule = async (intervalMinutes: number) => {
    if (!user) return;
    try {
      const snap = await apiFetch<AutomationSnapshot>('/api/automation/schedule', {
        method: 'POST',
        body: JSON.stringify({ intervalMinutes }),
      });
      setAutomation(snap);
      await updateVaultProfile(user.uid, {
        scheduleIntervalMinutes: snap.intervalMinutes,
        ...(snap.nextRunAt ? { nextRunAt: snap.nextRunAt } : {}),
      });
      setProfile((prev) =>
        prev
          ? {
              ...prev,
              scheduleIntervalMinutes: snap.intervalMinutes,
              nextRunAt: snap.nextRunAt || undefined,
            }
          : prev,
      );
      showNotice('success', 'Frecuencia de ejecución actualizada.');
    } catch (err) {
      showNotice('error', err instanceof Error ? err.message : 'No se pudo actualizar la frecuencia.');
    }
  };

  const handleRunAutomationNow = async () => {
    if (!user) return;
    setIsRunningCycle(true);
    try {
      const snap = await apiFetch<AutomationSnapshot>('/api/automation/run-now', {
        method: 'POST',
      });
      setAutomation(snap);
      if (snap.lastRunAt) {
        await updateVaultProfile(user.uid, {
          lastRunAt: snap.lastRunAt,
          ...(snap.nextRunAt ? { nextRunAt: snap.nextRunAt } : {}),
        });
        setProfile((prev) =>
          prev
            ? {
                ...prev,
                lastRunAt: snap.lastRunAt || undefined,
                nextRunAt: snap.nextRunAt || undefined,
              }
            : prev,
        );
      }
      await appendLocalLog(
        snap.sourceHealth?.ok ? 'success' : 'warn',
        'system',
        snap.lastRunSummary || 'Ciclo manual de automatización ejecutado.',
      );
      showNotice(
        snap.sourceHealth?.ok ? 'success' : 'info',
        snap.lastRunSummary || 'Ejecución manual completada.',
      );
    } catch (err) {
      showNotice('error', err instanceof Error ? err.message : 'Error ejecutando ciclo manual.');
    } finally {
      setIsRunningCycle(false);
    }
  };

  const handleCheckSource = async () => {
    setIsCheckingSource(true);
    try {
      const result = await apiFetch<NonNullable<AutomationSnapshot['sourceHealth']>>('/api/source/check', {
        method: 'GET',
      });
      setAutomation((prev) => (prev ? { ...prev, sourceHealth: result } : prev));
      showNotice(result.ok ? 'success' : 'error', result.message);
    } catch (err) {
      showNotice('error', err instanceof Error ? err.message : 'No se pudo comprobar la fuente.');
    } finally {
      setIsCheckingSource(false);
    }
  };

  const handleSyncRootFolder = async (folderName: string) => {
    if (!user) return null;
    const data = await apiFetch<{
      folder: { id: string; name: string };
      contents: Array<{ id: string; name: string; mimeType?: string; size?: string; webViewLink?: string }>;
    }>(
      '/api/drive/ensure-root',
      { method: 'POST', body: JSON.stringify({ folderName }) },
      { requireDriveToken: true },
    );
    await updateVaultProfile(user.uid, {
      driveRootFolderId: data.folder.id,
      driveRootFolderName: data.folder.name,
    });
    setProfile((prev) =>
      prev ? { ...prev, driveRootFolderId: data.folder.id, driveRootFolderName: data.folder.name } : prev,
    );
    await appendLocalLog('success', 'drive', `Carpeta raíz "${data.folder.name}" vinculada (${data.folder.id}).`);
    showNotice('success', `Carpeta "${data.folder.name}" sincronizada en Google Drive.`);
    return { folderId: data.folder.id, contents: data.contents || [] };
  };

  const handleSyncCategories = async () => {
    if (!user || !profile) return;
    const uniquePaths = new Map<string, { category: string; subcategory: string }>();
    for (const v of videos) {
      if (v.isDuplicate) continue;
      const cat = v.category || 'Miscellaneous';
      const sub = v.subcategory || '';
      const key = `${cat}::${sub}`;
      if (!uniquePaths.has(key)) uniquePaths.set(key, { category: cat, subcategory: sub });
    }

    for (const pair of uniquePaths.values()) {
      const info = await apiFetch<{ rootFolderId: string; targetFolderId: string; folderPath: string }>(
        '/api/drive/sync-folder',
        {
          method: 'POST',
          body: JSON.stringify({
            rootFolderName: profile.driveRootFolderName,
            rootFolderId: profile.driveRootFolderId,
            category: pair.category,
            subcategory: pair.subcategory,
          }),
        },
        { requireDriveToken: true },
      );
      await saveFolderMapping(user.uid, {
        category: pair.category,
        subcategory: pair.subcategory,
        folderPath: info.folderPath || buildDriveFolderPath(profile.driveRootFolderName, pair.category, pair.subcategory),
        driveFolderId: info.targetFolderId,
        parentFolderId: info.rootFolderId,
      });
    }
    await appendLocalLog('success', 'drive', `Sincronizadas ${uniquePaths.size} carpeta(s) activas en Google Drive.`);
    showNotice('success', `Se crearon/verificaron ${uniquePaths.size} carpetas activas en Google Drive.`);
    await refreshWorkspace(user.uid);
  };

  const handleExportReport = (format: 'json' | 'csv') => {
    const filename = `billy-vault-auto-report-${new Date().toISOString().slice(0, 10)}.${format}`;
    let blob: Blob;
    if (format === 'json') {
      blob = new Blob([JSON.stringify({ stats, videos, logs }, null, 2)], { type: 'application/json' });
    } else {
      const header = ['orderIndex', 'externalId', 'title', 'category', 'subcategory', 'status', 'confidence', 'retryCount', 'retryPass', 'driveFileId', 'driveWebViewLink', 'lastError'];
      const esc = (v: unknown) => `"${String(v ?? '').replace(/"/g, '""')}"`;
      const rows = videos.map((v) =>
        [
          v.orderIndex,
          v.externalId,
          v.normalizedTitle || v.originalTitle,
          v.category,
          v.subcategory,
          v.status,
          v.confidence,
          v.retryCount,
          v.retryPass,
          v.driveFileId || '',
          v.driveWebViewLink || '',
          v.lastError || '',
        ]
          .map(esc)
          .join(','),
      );
      blob = new Blob([[header.join(','), ...rows].join('\n')], { type: 'text/csv;charset=utf-8;' });
    }
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = filename;
    a.click();
    URL.revokeObjectURL(url);
  };

  if (isCheckingAuth) {
    return (
      <div className="flex min-h-screen items-center justify-center bg-[#0B0F17] text-[#94A3B8]">
        <Loader2 className="h-6 w-6 animate-spin text-[#3B82F6]" />
      </div>
    );
  }

  if (!user) {
    return <SignedOutLanding onSignIn={handleLogin} isSigningIn={isLoggingIn} notice={authNotice} />;
  }

  const navItems: Array<{ id: NavTab; label: string; icon: typeof LayoutDashboard }> = [
    { id: 'dashboard', label: 'Panel', icon: LayoutDashboard },
    { id: 'explorer', label: 'Explorador', icon: Search },
    { id: 'inventory', label: 'Inventario', icon: ListVideo },
    { id: 'drive', label: 'Google Drive', icon: FolderSync },
    { id: 'logs', label: 'Errores y logs', icon: ScrollText },
    { id: 'system', label: 'Pruebas y Render', icon: Settings },
  ];

  const completionPct = stats.total > 0 ? Math.round((stats.verified / stats.total) * 100) : 0;

  const formatDateTime = (iso?: string | null) => {
    if (!iso) return 'Sin programar';
    const d = new Date(iso);
    if (Number.isNaN(d.getTime())) return '—';
    return d.toLocaleString('es-ES', {
      day: '2-digit',
      month: 'short',
      hour: '2-digit',
      minute: '2-digit',
    });
  };

  const schedulerState: SchedulerState = isRunningCycle
    ? 'processing'
    : automation?.state || (profile?.automationEnabled ? 'active' : 'paused');

  const schedulerLabel: Record<SchedulerState, string> = {
    active: 'Activo',
    paused: 'Pausado',
    processing: 'Procesando',
    error: 'Error',
  };

  const schedulerTone: Record<SchedulerState, string> = {
    active: 'text-[#22C55E]',
    paused: 'text-[#94A3B8]',
    processing: 'text-[#60A5FA]',
    error: 'text-[#EF4444]',
  };

  const isAutomationOn = automation?.enabled ?? Boolean(profile?.automationEnabled);
  const currentInterval = automation?.intervalMinutes ?? profile?.scheduleIntervalMinutes ?? 60;
  const lastRunText = formatDateTime(automation?.lastRunAt || profile?.lastRunAt);
  const nextRunText = isAutomationOn ? formatDateTime(automation?.nextRunAt || profile?.nextRunAt) : 'En pausa';
  const sourceHealth = automation?.sourceHealth;

  return (
    <div className="flex min-h-screen bg-[#0B0F17] text-[#E6ECF5]">
      {/* Desktop Sidebar */}
      <aside className="hidden w-60 shrink-0 flex-col border-r border-[#1F2A3D] bg-[#0E1420] lg:flex">
        <div className="border-b border-[#1F2A3D] px-5 py-5">
          <span className="font-display text-base font-semibold tracking-tight text-white">
            BILLY VAULT AUTO
          </span>
        </div>

        <nav className="flex-1 space-y-1 p-3">
          {navItems.map((item) => {
            const Icon = item.icon;
            const active = tab === item.id;
            return (
              <button
                key={item.id}
                type="button"
                onClick={() => setTab(item.id)}
                className={`flex w-full items-center gap-3 rounded-lg px-3 py-2.5 text-left text-sm font-medium transition-colors whitespace-nowrap ${
                  active ? 'bg-[#172338] text-white' : 'text-[#94A3B8] hover:bg-[#131C2D] hover:text-white'
                }`}
              >
                <Icon className="h-4 w-4 shrink-0" />
                <span>{item.label}</span>
              </button>
            );
          })}
        </nav>

        <div className="border-t border-[#1F2A3D] p-4 space-y-3">
          <div className="min-w-0">
            <div className="truncate text-xs font-medium text-[#E2E8F0]">
              {user.displayName || 'Cuenta Google'}
            </div>
            <div className="truncate text-[11px] text-[#64748B]">
              {driveTokenReady ? 'Drive autorizado en sesión' : 'Reconectar Drive'}
            </div>
          </div>
          <button
            type="button"
            onClick={handleLogout}
            className="flex w-full items-center gap-2 rounded-lg border border-[#243248] px-3 py-2 text-xs font-medium text-[#CBD5E1] hover:bg-[#172338]"
          >
            <LogOut className="h-3.5 w-3.5" />
            Cerrar sesión
          </button>
        </div>
      </aside>

      {/* Mobile Drawer */}
      {mobileNavOpen && (
        <div className="fixed inset-0 z-40 flex lg:hidden">
          <div className="fixed inset-0 bg-black/60" onClick={() => setMobileNavOpen(false)} />
          <aside className="relative z-50 flex w-64 flex-col border-r border-[#1F2A3D] bg-[#0E1420]">
            <div className="flex items-center justify-between border-b border-[#1F2A3D] px-5 py-4">
              <span className="font-display text-sm font-semibold text-white">BILLY VAULT AUTO</span>
              <button type="button" onClick={() => setMobileNavOpen(false)} className="text-[#94A3B8]">
                <X className="h-5 w-5" />
              </button>
            </div>
            <nav className="flex-1 space-y-1 p-3">
              {navItems.map((item) => {
                const Icon = item.icon;
                return (
                  <button
                    key={item.id}
                    type="button"
                    onClick={() => {
                      setTab(item.id);
                      setMobileNavOpen(false);
                    }}
                    className={`flex w-full items-center gap-3 rounded-lg px-3 py-2.5 text-sm font-medium ${
                      tab === item.id ? 'bg-[#172338] text-white' : 'text-[#94A3B8]'
                    }`}
                  >
                    <Icon className="h-4 w-4" />
                    {item.label}
                  </button>
                );
              })}
            </nav>
          </aside>
        </div>
      )}

      {/* Main Content */}
      <div className="flex min-w-0 flex-1 flex-col">
        <header className="sticky top-0 z-20 flex h-14 items-center justify-between gap-4 border-b border-[#1F2A3D] bg-[#0B0F17]/95 px-4 backdrop-blur-xs sm:px-6 lg:px-8">
          <div className="flex items-center gap-3 min-w-0">
            <button
              type="button"
              onClick={() => setMobileNavOpen(true)}
              aria-label="Abrir navegación"
              className="rounded-md p-1.5 text-[#94A3B8] hover:bg-[#172338] lg:hidden"
            >
              <Menu className="h-5 w-5" />
            </button>
            <span className="truncate text-sm text-[#94A3B8]">
              Biblioteca / <span className="font-medium text-white">{profile?.driveRootFolderName || DEFAULT_ROOT_FOLDER}</span>
            </span>
          </div>

          <div className="flex items-center gap-2 shrink-0">
            {!driveTokenReady && (
              <button
                type="button"
                onClick={handleReconnectDrive}
                className="whitespace-nowrap rounded-lg border border-[#78350F] bg-[#451A03]/40 px-3 py-1.5 text-xs font-medium text-[#FCD34D] hover:bg-[#78350F]/40"
              >
                Reconectar Drive
              </button>
            )}
            <button
              type="button"
              onClick={() => setTab('explorer')}
              className="whitespace-nowrap rounded-lg bg-[#2563EB] px-3.5 py-1.5 text-xs font-medium text-white hover:bg-[#1D4ED8]"
            >
              Explorar catálogo
            </button>
          </div>
        </header>

        <main className="mx-auto w-full max-w-[1280px] flex-1 px-4 py-6 sm:px-6 lg:px-8 lg:py-8">
          {banner && (
            <div
              className={`mb-6 flex items-center justify-between gap-4 rounded-xl border px-4 py-3 text-sm ${
                banner.tone === 'error'
                  ? 'border-[#7F1D1D] bg-[#450A0A]/30 text-[#FCA5A5]'
                  : banner.tone === 'success'
                    ? 'border-[#14532D] bg-[#052E16]/30 text-[#86EFAC]'
                    : 'border-[#1E3A8A] bg-[#172554]/30 text-[#93C5FD]'
              }`}
            >
              <span>{banner.text}</span>
              <button type="button" onClick={() => setBanner(null)} className="text-current opacity-80 hover:opacity-100">
                <X className="h-4 w-4" />
              </button>
            </div>
          )}

          {workspaceError && (
            <div className="mb-6 flex items-start gap-3 rounded-xl border border-[#7F1D1D] bg-[#450A0A]/30 p-4 text-sm text-[#FCA5A5]">
              <AlertTriangle className="mt-0.5 h-4 w-4 shrink-0" />
              <span>{workspaceError}</span>
            </div>
          )}

          {loadingWorkspace && !profile ? (
            <div className="flex items-center justify-center py-24 text-sm text-[#94A3B8]">
              <Loader2 className="mr-2 h-5 w-5 animate-spin text-[#3B82F6]" />
              Cargando inventario persistente...
            </div>
          ) : tab === 'dashboard' && profile ? (
            <div className="space-y-6">
              {/* Top Title + Global Actions */}
              <div className="flex flex-col gap-4 border-b border-[#1F2A3D] pb-5 lg:flex-row lg:items-end lg:justify-between">
                <div>
                  <h1 className="font-display text-2xl font-semibold tracking-tight text-white">
                    Billy Vault Auto
                  </h1>
                  <p className="mt-1.5 text-sm text-[#94A3B8]">
                    Estado del automatizador:{' '}
                    <span className={`font-semibold ${schedulerTone[schedulerState]}`}>
                      {schedulerLabel[schedulerState]}
                    </span>
                    {' · '}
                    Cola: <span className="font-mono tabular-nums text-[#E2E8F0]">{workerSnap?.queuedCount || 0}</span>
                    {' · '}
                    Velocidad: <span className="font-mono tabular-nums text-[#E2E8F0]">{formatBytes(workerSnap?.bytesPerSecond || 0)}/s</span>
                  </p>
                </div>

                <div className="flex flex-wrap items-center gap-2">
                  <button
                    type="button"
                    onClick={handleToggleAutomation}
                    disabled={isTogglingAutomation}
                    className={`inline-flex items-center gap-1.5 whitespace-nowrap rounded-lg px-3.5 py-2 text-xs font-medium transition-colors ${
                      isAutomationOn
                        ? 'border border-[#78350F] bg-[#451A03]/40 text-[#FCD34D] hover:bg-[#78350F]/40'
                        : 'bg-[#16A34A] text-white hover:bg-[#15803D]'
                    }`}
                  >
                    {isTogglingAutomation ? (
                      <Loader2 className="h-3.5 w-3.5 animate-spin" />
                    ) : isAutomationOn ? (
                      <Pause className="h-3.5 w-3.5" />
                    ) : (
                      <Play className="h-3.5 w-3.5" />
                    )}
                    {isAutomationOn ? 'Pausar automatización' : 'Activar automatización'}
                  </button>
                  <button
                    type="button"
                    onClick={handleRunAutomationNow}
                    disabled={isRunningCycle}
                    className="inline-flex items-center gap-1.5 whitespace-nowrap rounded-lg bg-[#2563EB] px-3.5 py-2 text-xs font-medium text-white hover:bg-[#1D4ED8] disabled:opacity-60"
                  >
                    {isRunningCycle ? (
                      <Loader2 className="h-3.5 w-3.5 animate-spin" />
                    ) : (
                      <RefreshCw className="h-3.5 w-3.5" />
                    )}
                    Ejecutar ahora
                  </button>
                  <button
                    type="button"
                    onClick={handleRetryErrors}
                    className="inline-flex items-center gap-1.5 whitespace-nowrap rounded-lg border border-[#2B3B54] bg-[#151D2C] px-3 py-2 text-xs font-medium text-[#FBBF24] hover:bg-[#1E293B]"
                  >
                    <RotateCcw className="h-3.5 w-3.5" />
                    Reintentar errores
                  </button>
                  <button
                    type="button"
                    onClick={() => setTab('drive')}
                    className="inline-flex items-center gap-1.5 whitespace-nowrap rounded-lg border border-[#2B3B54] bg-[#151D2C] px-3 py-2 text-xs font-medium text-[#E2E8F0] hover:bg-[#1E293B]"
                  >
                    <FolderSync className="h-3.5 w-3.5" />
                    Sincronizar Drive
                  </button>
                </div>
              </div>

              {/* KPI Grid */}
              <div className="grid grid-cols-2 gap-4 sm:grid-cols-3 lg:grid-cols-5">
                {[
                  { label: 'Vídeos detectados', value: stats.total, tone: 'text-white' },
                  { label: 'Descargados', value: stats.downloaded, tone: 'text-[#38BDF8]' },
                  { label: 'Subidos a Drive', value: stats.uploaded, tone: 'text-[#22C55E]' },
                  { label: 'Pendientes', value: stats.pending, tone: 'text-[#FBBF24]' },
                  { label: 'Errores', value: stats.failed, tone: 'text-[#EF4444]' },
                ].map((kpi) => (
                  <div key={kpi.label} className="rounded-xl border border-[#1F2A3D] bg-[#111827] p-5">
                    <div className="text-xs text-[#94A3B8]">{kpi.label}</div>
                    <div className={`mt-2 font-mono text-2xl font-semibold tabular-nums ${kpi.tone}`}>
                      {kpi.value}
                    </div>
                  </div>
                ))}
              </div>

              {/* Speed Engine & One-Click Library Organizer */}
              <section className="flex flex-col gap-4 rounded-xl border border-[#1F2A3D] bg-[#111827] p-5 lg:flex-row lg:items-center lg:justify-between">
                <div className="flex flex-wrap items-center gap-4">
                  <div className="flex items-center gap-2">
                    <Zap className="h-4 w-4 text-[#38BDF8]" />
                    <span className="text-xs font-semibold text-white">Motor y velocidad</span>
                  </div>
                  <select
                    aria-label="Seleccionar motor de descarga"
                    value={workerSnap?.engineMode || health?.engineMode || 'turbo'}
                    onChange={(e) => void handleChangeEngine({ engineMode: e.target.value as DownloadEngineMode })}
                    className="rounded-lg border border-[#2B3B54] bg-[#0E1420] px-3 py-1.5 text-xs text-[#E2E8F0] focus:border-[#3B82F6] focus:outline-none"
                  >
                    {DOWNLOAD_ENGINE_OPTIONS.map((opt) => (
                      <option key={opt.value} value={opt.value}>
                        {opt.label}
                      </option>
                    ))}
                  </select>
                  <label className="flex items-center gap-2 text-xs text-[#94A3B8]">
                    <span>Paralelos</span>
                    <select
                      aria-label="Vídeos simultáneos"
                      value={workerSnap?.maxConcurrency || profile.maxConcurrency || 1}
                      onChange={(e) => void handleChangeEngine({ maxConcurrency: Number(e.target.value) })}
                      className="rounded-lg border border-[#2B3B54] bg-[#0E1420] px-2.5 py-1.5 font-mono text-xs tabular-nums text-[#E2E8F0] focus:border-[#3B82F6] focus:outline-none"
                    >
                      {[1, 2, 3, 4, 5, 6].map((n) => (
                        <option key={n} value={n}>
                          {n === 1 ? '1× (Máx. vel.)' : `${n}× vídeos`}
                        </option>
                      ))}
                    </select>
                  </label>
                  <div className="text-xs text-[#94A3B8] tabular-nums">
                    Descargas: <span className="font-mono text-[#38BDF8]">{workerSnap?.activeDownloads || 0}</span>
                    {' '}
                    (<span className="font-mono text-[#38BDF8]">{formatBytes(workerSnap?.downloadBytesPerSecond ?? workerSnap?.bytesPerSecond ?? 0)}/s</span>)
                    {' · '}
                    Subidas: <span className="font-mono text-[#22C55E]">{workerSnap?.activeUploads || 0}</span>
                    {' '}
                    (<span className="font-mono text-[#22C55E]">{formatBytes(workerSnap?.uploadBytesPerSecond || 0)}/s</span>)
                  </div>
                </div>

                <div className="flex flex-wrap items-center gap-2">
                  <button
                    type="button"
                    disabled={isAutoOrganizing || videos.length === 0}
                    onClick={handleAutoOrganizeAll}
                    className="inline-flex items-center gap-1.5 whitespace-nowrap rounded-lg border border-[#4C1D95] bg-[#2E1065]/40 px-3.5 py-2 text-xs font-medium text-[#DDD6FE] transition-colors hover:bg-[#4C1D95]/50 disabled:opacity-50"
                  >
                    {isAutoOrganizing ? (
                      <Loader2 className="h-3.5 w-3.5 animate-spin" />
                    ) : (
                      <Sparkles className="h-3.5 w-3.5 text-[#C4B5FD]" />
                    )}
                    {organizeProgress || 'Organizar biblioteca (IA)'}
                  </button>
                </div>
              </section>

              {/* Autonomous Watchdog & Recovery Telemetry */}
              {workerSnap && (
                <section className="rounded-xl border border-[#1F2A3D] bg-[#111827] p-5">
                  <div className="flex flex-wrap items-center justify-between gap-2 border-b border-[#1A2436] pb-3">
                    <div className="flex items-center gap-2">
                      <Activity className="h-4 w-4 text-[#22C55E]" />
                      <h2 className="font-display text-sm font-semibold text-white">Watchdog y recuperación automática</h2>
                    </div>
                    <span
                      className={`text-xs font-semibold ${
                        workerSnap.recoveryState === 'circuit_open'
                          ? 'text-[#EF4444]'
                          : workerSnap.recoveryState === 'recovering'
                            ? 'text-[#F59E0B]'
                            : workerSnap.recoveryState === 'degraded'
                              ? 'text-[#FBBF24]'
                              : 'text-[#22C55E]'
                      }`}
                    >
                      {workerSnap.recoveryState === 'circuit_open'
                        ? 'Circuit breaker abierto'
                        : workerSnap.recoveryState === 'recovering'
                          ? 'Recuperando tarea bloqueada'
                          : workerSnap.recoveryState === 'degraded'
                            ? 'Degradado (reintentos activos)'
                            : 'Saludable'}
                    </span>
                  </div>

                  <div className="mt-4 grid grid-cols-2 gap-3 sm:grid-cols-3 lg:grid-cols-6 text-xs">
                    <div className="rounded-lg border border-[#1F2A3D] bg-[#0E1420] p-3">
                      <div className="text-[11px] text-[#64748B]">Worker real</div>
                      <div className="mt-1 font-mono font-medium text-[#E2E8F0]">
                        {workerSnap.status}
                      </div>
                    </div>
                    <div className="rounded-lg border border-[#1F2A3D] bg-[#0E1420] p-3">
                      <div className="text-[11px] text-[#64748B]">Último avance</div>
                      <div className="mt-1 font-mono tabular-nums text-[#E2E8F0]">
                        {workerSnap.secondsSinceLastProgress !== null && workerSnap.secondsSinceLastProgress !== undefined
                          ? `hace ${workerSnap.secondsSinceLastProgress}s`
                          : '—'}
                      </div>
                    </div>
                    <div className="rounded-lg border border-[#1F2A3D] bg-[#0E1420] p-3">
                      <div className="text-[11px] text-[#64748B]">Ritmo</div>
                      <div className="mt-1 font-mono tabular-nums text-[#E2E8F0]">
                        {workerSnap.tasksPerMinute ?? 0} /min
                      </div>
                    </div>
                    <div className="rounded-lg border border-[#1F2A3D] bg-[#0E1420] p-3">
                      <div className="text-[11px] text-[#64748B]">Bloqueadas / recup.</div>
                      <div className="mt-1 font-mono tabular-nums text-[#E2E8F0]">
                        <span className={(workerSnap.activeStuckCount || 0) > 0 ? 'text-[#F59E0B]' : ''}>
                          {workerSnap.activeStuckCount ?? 0}
                        </span>
                        {' / '}
                        {workerSnap.stuckTasksRecovered ?? 0}
                      </div>
                    </div>
                    <div className="rounded-lg border border-[#1F2A3D] bg-[#0E1420] p-3">
                      <div className="text-[11px] text-[#64748B]">Reintentos</div>
                      <div className="mt-1 font-mono tabular-nums text-[#E2E8F0]">
                        {workerSnap.totalRetries ?? stats.retryCount}
                      </div>
                    </div>
                    <div className="rounded-lg border border-[#1F2A3D] bg-[#0E1420] p-3">
                      <div className="text-[11px] text-[#64748B]">Última actividad</div>
                      <div className="mt-1 font-mono tabular-nums text-[#E2E8F0]">
                        {formatDateTime(workerSnap.lastSystemActivityAt)}
                      </div>
                    </div>
                  </div>

                  <div className="mt-3 flex flex-wrap items-center gap-x-5 gap-y-1 text-[11px] text-[#94A3B8]">
                    <span>
                      Timeout watchdog:{' '}
                      <span className="font-mono text-[#E2E8F0]">{workerSnap.watchdogTimeoutSec ?? 90}s</span>
                    </span>
                    <span>
                      Circuito fuente:{' '}
                      <span
                        className={`font-mono ${
                          workerSnap.circuitBreakers?.source.state === 'open' ? 'text-[#EF4444]' : 'text-[#22C55E]'
                        }`}
                      >
                        {workerSnap.circuitBreakers?.source.state ?? 'closed'}
                      </span>
                    </span>
                    <span>
                      Circuito Drive:{' '}
                      <span
                        className={`font-mono ${
                          workerSnap.circuitBreakers?.drive.state === 'open' ? 'text-[#EF4444]' : 'text-[#22C55E]'
                        }`}
                      >
                        {workerSnap.circuitBreakers?.drive.state ?? 'closed'}
                      </span>
                    </span>
                    {workerSnap.driveQuota && workerSnap.driveQuota.availableBytes !== null && (
                      <span>
                        Espacio libre en Drive:{' '}
                        <span className="font-mono text-[#E2E8F0]">
                          {formatBytes(workerSnap.driveQuota.availableBytes)}
                        </span>
                      </span>
                    )}
                    <span>
                      Fuentes auto:{' '}
                      <span className="font-mono text-[#E2E8F0]">{workerSnap.registeredSourcesCount ?? 0}</span>
                    </span>
                  </div>
                </section>
              )}

              {/* Scheduler + Connections Row */}
              <div className="grid grid-cols-1 gap-6 lg:grid-cols-12">
                <section className="rounded-xl border border-[#1F2A3D] bg-[#111827] p-6 lg:col-span-7">
                  <div className="flex flex-wrap items-center justify-between gap-3">
                    <div className="flex items-center gap-2">
                      <Clock className="h-4 w-4 text-[#60A5FA]" />
                      <h2 className="font-display text-sm font-semibold text-white">Programación en la nube</h2>
                    </div>
                    <label className="flex items-center gap-2 text-xs text-[#94A3B8]">
                      <span>Frecuencia</span>
                      <select
                        value={currentInterval}
                        onChange={(e) => void handleChangeSchedule(Number(e.target.value))}
                        className="rounded-lg border border-[#2B3B54] bg-[#0E1420] px-2.5 py-1.5 text-xs text-[#E2E8F0] focus:border-[#3B82F6] focus:outline-none"
                      >
                        {SCHEDULE_INTERVAL_OPTIONS.map((opt) => (
                          <option key={opt.value} value={opt.value}>
                            {opt.label}
                          </option>
                        ))}
                      </select>
                    </label>
                  </div>

                  <div className="mt-5 grid grid-cols-1 gap-4 sm:grid-cols-2">
                    <div className="rounded-lg border border-[#1F2A3D] bg-[#0E1420] p-4">
                      <div className="text-[11px] text-[#64748B]">Última ejecución</div>
                      <div className="mt-1 font-mono text-sm tabular-nums text-[#E2E8F0]">
                        {lastRunText}
                      </div>
                    </div>
                    <div className="rounded-lg border border-[#1F2A3D] bg-[#0E1420] p-4">
                      <div className="text-[11px] text-[#64748B]">Próxima ejecución programada</div>
                      <div className="mt-1 font-mono text-sm tabular-nums text-[#E2E8F0]">
                        {nextRunText}
                      </div>
                    </div>
                  </div>

                  {automation?.lastRunSummary && (
                    <p className="mt-4 text-xs text-[#94A3B8]">{automation.lastRunSummary}</p>
                  )}

                  <div className="mt-5 border-t border-[#1F2A3D] pt-4">
                    <div className="flex flex-wrap items-center justify-between gap-2 text-xs">
                      <span className="text-[#94A3B8]">Progreso verificado en Drive</span>
                      <span className="font-mono tabular-nums text-[#E2E8F0]">
                        {completionPct}% ({stats.verified} / {stats.total}) · {formatBytes(stats.totalBytes)}
                      </span>
                    </div>
                    <div className="mt-2 h-1.5 w-full overflow-hidden rounded-full bg-[#1F2A3D]">
                      <div
                        className="h-full bg-[#22C55E] transition-all duration-300"
                        style={{ width: `${completionPct}%` }}
                      />
                    </div>
                    <div className="mt-4 flex flex-wrap items-center gap-2">
                      <button
                        type="button"
                        onClick={handleStartProcessing}
                        className="inline-flex items-center gap-1.5 rounded-lg border border-[#2B3B54] bg-[#151D2C] px-3 py-1.5 text-xs font-medium text-[#E2E8F0] hover:bg-[#1E293B]"
                      >
                        <Play className="h-3.5 w-3.5" />
                        Procesar lote pendiente
                      </button>
                      <button
                        type="button"
                        onClick={workerSnap?.status === 'running' ? handlePause : handleResume}
                        className="inline-flex items-center gap-1.5 rounded-lg border border-[#2B3B54] bg-[#151D2C] px-3 py-1.5 text-xs font-medium text-[#E2E8F0] hover:bg-[#1E293B]"
                      >
                        {workerSnap?.status === 'running' ? (
                          <Pause className="h-3.5 w-3.5" />
                        ) : (
                          <Play className="h-3.5 w-3.5" />
                        )}
                        {workerSnap?.status === 'running' ? 'Pausar cola' : 'Reanudar cola'}
                      </button>
                      <button
                        type="button"
                        onClick={handleStopPending}
                        className="inline-flex items-center gap-1.5 rounded-lg border border-[#2B3B54] bg-[#151D2C] px-3 py-1.5 text-xs font-medium text-[#FCA5A5] hover:bg-[#1E293B]"
                      >
                        <Square className="h-3.5 w-3.5" />
                        Vaciar pendientes
                      </button>
                      <button
                        type="button"
                        onClick={() => handleExportReport('csv')}
                        className="inline-flex items-center gap-1.5 rounded-lg border border-[#2B3B54] bg-[#151D2C] px-3 py-1.5 text-xs font-medium text-[#E2E8F0] hover:bg-[#1E293B]"
                      >
                        <Download className="h-3.5 w-3.5" />
                        Exportar CSV
                      </button>
                    </div>
                  </div>
                </section>

                {/* Connection Status */}
                <section className="rounded-xl border border-[#1F2A3D] bg-[#111827] p-6 lg:col-span-5">
                  <div className="flex items-center justify-between gap-2">
                    <h2 className="font-display text-sm font-semibold text-white">Estado de conexiones</h2>
                    <button
                      type="button"
                      onClick={handleCheckSource}
                      disabled={isCheckingSource}
                      className="inline-flex items-center gap-1.5 rounded-lg border border-[#2B3B54] bg-[#151D2C] px-2.5 py-1 text-xs font-medium text-[#E2E8F0] hover:bg-[#1E293B] disabled:opacity-60"
                    >
                      {isCheckingSource ? (
                        <Loader2 className="h-3 w-3 animate-spin" />
                      ) : (
                        <RefreshCw className="h-3 w-3" />
                      )}
                      Comprobar fuente
                    </button>
                  </div>

                  <div className="mt-4 space-y-3">
                    <div className="rounded-lg border border-[#1F2A3D] bg-[#0E1420] p-4">
                      <div className="flex items-center justify-between gap-2">
                        <span className="text-xs font-medium text-[#E2E8F0]">Fuente: BiliVault</span>
                        <span
                          className={`text-xs font-medium ${
                            sourceHealth
                              ? sourceHealth.ok
                                ? sourceHealth.authenticated
                                  ? 'text-[#22C55E]'
                                  : 'text-[#FBBF24]'
                                : 'text-[#EF4444]'
                              : health?.remoteBiliVaultConfigured
                                ? 'text-[#60A5FA]'
                                : 'text-[#94A3B8]'
                          }`}
                        >
                          {sourceHealth
                            ? sourceHealth.ok
                              ? sourceHealth.authenticated
                                ? 'Autenticada'
                                : 'Credenciales pendientes'
                              : 'Sin conexión'
                            : health?.remoteBiliVaultConfigured
                              ? 'Configurada'
                              : 'Pendiente de comprobar'}
                        </span>
                      </div>
                      <p className="mt-1.5 text-[11px] leading-relaxed text-[#94A3B8]">
                        {sourceHealth?.message ||
                          'Conector autorizado a bilivault.onrender.com mediante variables de entorno del servidor.'}
                      </p>
                    </div>

                    <div className="rounded-lg border border-[#1F2A3D] bg-[#0E1420] p-4">
                      <div className="flex items-center justify-between gap-2">
                        <span className="text-xs font-medium text-[#E2E8F0]">
                          Google Drive · {profile.driveRootFolderName || DEFAULT_ROOT_FOLDER}
                        </span>
                        <span
                          className={`inline-flex items-center gap-1 text-xs font-medium ${
                            driveTokenReady ? 'text-[#22C55E]' : 'text-[#FBBF24]'
                          }`}
                        >
                          {driveTokenReady && <CheckCircle2 className="h-3.5 w-3.5" />}
                          {driveTokenReady ? 'Conectado' : 'Requiere reconexión'}
                        </span>
                      </div>
                      <p className="mt-1.5 text-[11px] leading-relaxed text-[#94A3B8]">
                        {health?.driveOfflineConfigured
                          ? 'Modo nube 24/7 activo: token offline configurado para subir sin mantener el iPad abierto.'
                          : profile.driveRootFolderId
                            ? `Carpeta raíz vinculada (${profile.driveRootFolderId}). Para subir sin iPad abierto, añade GOOGLE_REFRESH_TOKEN en Render.`
                            : 'Vincula la carpeta Learn Some Magic desde la sección Google Drive.'}
                      </p>
                    </div>

                    <div className="flex items-center justify-between rounded-lg border border-[#1F2A3D] bg-[#0E1420] px-4 py-3 text-xs">
                      <span className="text-[#94A3B8]">Motor multimedia</span>
                      <span className="font-mono text-[#E2E8F0]">
                        {health?.ytdlp && workerSnap?.engineMode === 'ytdlp'
                          ? 'yt-dlp + FFmpeg'
                          : health?.curl
                            ? `Turbo curl HTTP/2 8×`
                            : health?.ffmpeg
                              ? 'Node 8× + FFmpeg'
                              : 'Remoto / Render'}
                      </span>
                    </div>
                  </div>
                </section>
              </div>

              {/* Recent Activity + Categories */}
              <div className="grid grid-cols-1 gap-6 lg:grid-cols-2">
                <section className="rounded-xl border border-[#1F2A3D] bg-[#111827] overflow-hidden">
                  <div className="flex items-center justify-between border-b border-[#1F2A3D] px-5 py-4">
                    <div className="flex items-center gap-2">
                      <Activity className="h-4 w-4 text-[#60A5FA]" />
                      <h2 className="font-display text-sm font-semibold text-white">Actividad reciente</h2>
                    </div>
                    <button
                      type="button"
                      onClick={() => setTab('logs')}
                      className="text-xs text-[#60A5FA] hover:underline"
                    >
                      Ver historial
                    </button>
                  </div>
                  {workerSnap && workerSnap.jobs.length > 0 ? (
                    <div className="divide-y divide-[#1A2436]">
                      {workerSnap.jobs.slice(0, 6).map((j) => {
                        const dlPct = j.downloadProgressPct ?? (j.status === 'VERIFIED' ? 100 : j.progressPct);
                        const ulPct = j.uploadProgressPct ?? (j.status === 'VERIFIED' ? 100 : 0);
                        return (
                          <div key={j.videoId} className="px-5 py-3.5 text-xs space-y-2">
                            <div className="flex items-center justify-between gap-3">
                              <div className="min-w-0 truncate font-medium text-[#E2E8F0]">{j.title}</div>
                              <span className={`shrink-0 font-medium ${STATUS_TONES[j.status]}`}>
                                {STATUS_LABELS_ES[j.status]}
                              </span>
                            </div>

                            <div className="grid grid-cols-2 gap-3">
                              <div>
                                <div className="flex items-center justify-between text-[11px] text-[#94A3B8] tabular-nums">
                                  <span>Descarga</span>
                                  <span className="font-mono">{dlPct}%</span>
                                </div>
                                <div className="mt-1 h-1 w-full overflow-hidden rounded-full bg-[#1F2A3D]">
                                  <div
                                    className="h-full bg-[#38BDF8] transition-all duration-300"
                                    style={{ width: `${dlPct}%` }}
                                  />
                                </div>
                              </div>
                              <div>
                                <div className="flex items-center justify-between text-[11px] text-[#94A3B8] tabular-nums">
                                  <span>Subida a Drive</span>
                                  <span className="font-mono">{ulPct}%</span>
                                </div>
                                <div className="mt-1 h-1 w-full overflow-hidden rounded-full bg-[#1F2A3D]">
                                  <div
                                    className="h-full bg-[#22C55E] transition-all duration-300"
                                    style={{ width: `${ulPct}%` }}
                                  />
                                </div>
                              </div>
                            </div>

                            <div className="flex items-center justify-between gap-2 text-[11px] text-[#64748B] tabular-nums">
                              <span>
                                {j.totalBytes > 0
                                  ? `${formatBytes(j.status === 'UPLOADING' ? j.bytesUploaded : j.bytesDownloaded)} / ${formatBytes(j.totalBytes)}`
                                  : 'Esperando metadatos'}
                                {j.retryCount > 0 ? ` · Reintento ${j.retryCount}` : ''}
                                {j.stalledSec && j.stalledSec >= 20 ? (
                                  <span className={j.isStuck ? ' text-[#EF4444]' : ' text-[#FBBF24]'}>
                                    {` · Sin avance ${j.stalledSec}s`}
                                  </span>
                                ) : null}
                              </span>
                              {j.driveWebViewLink && (
                                <a
                                  href={j.driveWebViewLink}
                                  target="_blank"
                                  rel="noreferrer"
                                  className="text-[#60A5FA] hover:underline"
                                >
                                  Abrir en Drive
                                </a>
                              )}
                            </div>

                            {j.error && (
                              <div className="text-[11px] text-[#FCA5A5]">{j.error}</div>
                            )}
                          </div>
                        );
                      })}
                    </div>
                  ) : automation && automation.recentActivity.length > 0 ? (
                    <div className="divide-y divide-[#1A2436]">
                      {automation.recentActivity.slice(0, 6).map((act) => (
                        <div key={act.id} className="flex items-start justify-between gap-3 px-5 py-3 text-xs">
                          <span className="text-[#E2E8F0]">{act.message}</span>
                          <span className="shrink-0 font-mono text-[11px] text-[#64748B] tabular-nums">
                            {formatDateTime(act.ts)}
                          </span>
                        </div>
                      ))}
                    </div>
                  ) : logs.length > 0 ? (
                    <div className="divide-y divide-[#1A2436]">
                      {logs.slice(0, 6).map((entry) => (
                        <div key={entry.id} className="flex items-start justify-between gap-3 px-5 py-3 text-xs">
                          <span className="text-[#E2E8F0]">{entry.message}</span>
                          <span className="shrink-0 font-mono text-[11px] text-[#64748B]">
                            {entry.phase}
                          </span>
                        </div>
                      ))}
                    </div>
                  ) : (
                    <div className="p-6 text-sm text-[#94A3B8]">
                      Aún no hay actividad registrada. Pulsa «Ejecutar ahora» o explora un catálogo para comenzar.
                    </div>
                  )}
                </section>

                <section className="rounded-xl border border-[#1F2A3D] bg-[#111827] overflow-hidden">
                  <div className="flex items-center justify-between border-b border-[#1F2A3D] px-5 py-4">
                    <h2 className="font-display text-sm font-semibold text-white">Categorías detectadas</h2>
                    <button
                      type="button"
                      onClick={() => setTab('inventory')}
                      className="text-xs text-[#60A5FA] hover:underline"
                    >
                      Ver inventario
                    </button>
                  </div>
                  {categoryBreakdown.length === 0 ? (
                    <div className="p-6 text-sm text-[#94A3B8]">
                      Explora una fuente o importa un manifiesto para ver las categorías reales de tu biblioteca.
                    </div>
                  ) : (
                    <div className="divide-y divide-[#1A2436]">
                      {categoryBreakdown.map(([cat, count]) => (
                        <div key={cat} className="flex items-center justify-between px-5 py-3 text-xs">
                          <span className="text-[#E2E8F0]">{cat}</span>
                          <span className="font-mono tabular-nums text-[#94A3B8]">{count}</span>
                        </div>
                      ))}
                    </div>
                  )}
                </section>
              </div>
            </div>
          ) : tab === 'explorer' ? (
            <ExplorerView
              sources={sources}
              onSaveDiscovered={handleSaveDiscovered}
              onDeleteSource={(src) => {
                setConfirmState({
                  open: true,
                  title: `¿Eliminar origen "${src.name}"?`,
                  description: 'Se eliminará la referencia del origen. Los vídeos ya guardados en el inventario se mantendrán intactos.',
                  confirmLabel: 'Eliminar',
                  destructive: true,
                  action: async () => {
                    await deleteCatalogSource(user.uid, src.id);
                    setSources((prev) => prev.filter((s) => s.id !== src.id));
                    showNotice('info', `Origen "${src.name}" eliminado.`);
                  },
                });
              }}
            />
          ) : tab === 'inventory' ? (
            <InventoryView
              videos={videos}
              isClassifying={isClassifying}
              onClassifyBatch={handleClassifyBatch}
              onEnqueueVideos={handleEnqueueVideos}
              onEditClassification={async (video, patch) => {
                await updateVideoClassification(user.uid, video.id, {
                  ...patch,
                  tags: video.tags,
                  confidence: Math.max(video.confidence || 0, 0.9),
                  needsReview: false,
                  status: video.status === 'PENDING' ? 'CLASSIFIED' : video.status,
                });
                await refreshWorkspace(user.uid);
                showNotice('success', 'Clasificación actualizada.');
              }}
              onRetryVideo={async (video) => {
                await resetVideoForRetry(user.uid, video.id);
                await handleEnqueueVideos([{ ...video, status: 'PENDING', retryCount: 0, retryPass: 0 }]);
              }}
              onDeleteVideo={(video) => {
                setConfirmState({
                  open: true,
                  title: `¿Eliminar "${video.normalizedTitle || video.originalTitle}"?`,
                  description: 'Se eliminará este registro del inventario en la nube (no borra archivos ya guardados en Google Drive).',
                  confirmLabel: 'Eliminar registro',
                  destructive: true,
                  action: async () => {
                    await deleteVideoRecord(user.uid, video.id);
                    setVideos((prev) => prev.filter((v) => v.id !== video.id));
                    showNotice('info', 'Registro eliminado del inventario.');
                  },
                });
              }}
              onGoExplore={() => setTab('explorer')}
            />
          ) : tab === 'drive' && profile ? (
            <DriveView
              profile={profile}
              videos={videos}
              folders={folders}
              hasDriveToken={driveTokenReady}
              onReconnectDrive={handleReconnectDrive}
              onSyncRootFolder={handleSyncRootFolder}
              onSyncCategories={handleSyncCategories}
            />
          ) : tab === 'logs' ? (
            <LogsView
              logs={logs}
              videos={videos}
              onRetryAllErrors={handleRetryErrors}
              onExportReport={handleExportReport}
            />
          ) : tab === 'system' && profile ? (
            <SystemView
              profile={profile}
              health={health}
              onSaveSettings={async (patch) => {
                await updateVaultProfile(user.uid, patch);
                setProfile((prev) => (prev ? { ...prev, ...patch } : prev));
              }}
            />
          ) : null}
        </main>
      </div>

      <ConfirmModal
        open={Boolean(confirmState?.open)}
        title={confirmState?.title || ''}
        description={confirmState?.description || ''}
        confirmLabel={confirmState?.confirmLabel}
        destructive={confirmState?.destructive}
        onCancel={() => setConfirmState(null)}
        onConfirm={() => {
          const run = confirmState?.action;
          setConfirmState(null);
          if (run) void run();
        }}
      />
    </div>
  );
}
