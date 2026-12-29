import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import type { User } from 'firebase/auth';
import {
  AlertTriangle,
  CheckCircle2,
  Loader2,
  LogOut,
  Pause,
  Play,
  SlidersHorizontal,
  X,
} from 'lucide-react';
import {
  DEFAULT_ROOT_FOLDER,
  DOWNLOAD_ENGINE_OPTIONS,
  STATUS_LABELS_ES,
  STATUS_TONES,
  buildDriveFolderPath,
  buildVideoFilename,
  computeUnifiedLibraryCounters,
  formatBytes,
  quickOrganizeVideoMetadata,
  type AutomationSnapshot,
  type CatalogSource,
  type DiscoveredVideoCandidate,
  type DownloadEngineMode,
  type DriveFolderMap,
  type PipelineLog,
  type SourceType,
  type VaultProfile,
  type VideoRecord,
  type WorkerRuntimeSnapshot,
} from './shared/catalog.ts';
import { apiFetch, connectWorkerStream } from './lib/api.ts';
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
import { SignedOutLanding } from './components/SignedOutLanding.tsx';
import { TechnicalDetailsView, type TechnicalTab } from './components/TechnicalDetailsView.tsx';

interface HealthPayload {
  ready: boolean;
  node: string;
  ytdlp: string | null;
  ffmpeg: string | null;
  curl?: string | null;
  engineMode?: DownloadEngineMode;
  activeEngineResolved?: string;
  maxConcurrency?: number;
  adaptiveConcurrency?: number;
  ramUsageMb?: number;
  ramTotalMb?: number;
  cpuCount?: number;
  geminiConfigured: boolean;
  remoteBiliVaultConfigured: boolean;
  driveOfflineConfigured?: boolean;
  diskUsedBytes: number;
  diskFreeBytes: number | null;
}

type StreamPayload = WorkerRuntimeSnapshot & {
  automation?: AutomationSnapshot;
};

const ENGINE_DISPLAY_NAMES: Record<string, string> = {
  auto: 'Automático',
  turbo: 'Turbo HTTP/2',
  node_parallel: 'Node 8×',
  ytdlp: 'yt-dlp + FFmpeg',
  bilivault: 'BiliVault',
};

function formatEta(
  seconds: number | null | undefined,
  pendingCount: number,
  opts?: { isStalled?: boolean; isRunning?: boolean },
): string {
  if (pendingCount <= 0) return 'Completado';
  if (opts?.isStalled) return 'Sin actividad';
  if (seconds === null || seconds === undefined || !Number.isFinite(seconds) || seconds <= 0) {
    return opts?.isRunning ? 'Calculando...' : 'En pausa';
  }
  if (seconds < 60) return `~${Math.max(1, Math.round(seconds))} s`;
  const mins = Math.round(seconds / 60);
  if (mins < 60) return `~${mins} min`;
  const hrs = Math.floor(mins / 60);
  const remMins = mins % 60;
  return remMins > 0 ? `~${hrs} h ${remMins} min` : `~${hrs} h`;
}

function formatRelativeTime(iso?: string | null): string {
  if (!iso) return 'Sin actividad';
  const ts = new Date(iso).getTime();
  if (!Number.isFinite(ts)) return 'Sin actividad';
  const diffSec = Math.max(0, Math.floor((Date.now() - ts) / 1000));
  if (diffSec < 15) return 'Hace unos segundos';
  if (diffSec < 60) return `Hace ${diffSec} s`;
  const diffMin = Math.floor(diffSec / 60);
  if (diffMin < 60) return `Hace ${diffMin} min`;
  const d = new Date(ts);
  return d.toLocaleString('es-ES', {
    day: '2-digit',
    month: 'short',
    hour: '2-digit',
    minute: '2-digit',
  });
}

export default function App() {
  const [isCheckingAuth, setIsCheckingAuth] = useState(true);
  const [user, setUser] = useState<User | null>(null);
  const [driveTokenReady, setDriveTokenReady] = useState(false);
  const [isLoggingIn, setIsLoggingIn] = useState(false);
  const [authNotice, setAuthNotice] = useState<string | null>(null);

  const [showTechnicalDetails, setShowTechnicalDetails] = useState(false);
  const [techTab, setTechTab] = useState<TechnicalTab>('overview');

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

  const [isStartingAll, setIsStartingAll] = useState(false);
  const [isPausing, setIsPausing] = useState(false);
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

  const videosRef = useRef<VideoRecord[]>([]);
  useEffect(() => {
    videosRef.current = videos;
  }, [videos]);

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

      // Reconcile verified Firestore records that actually have a driveFileId so Render
      // ephemeral-disk redeploys never re-download or double-count them as pending.
      const verifiedWithDrive = data.videos
        .filter((v) => v.status === 'VERIFIED' && Boolean(v.driveFileId) && !v.isDuplicate)
        .slice(0, 1000)
        .map((v) => ({
          videoId: v.id,
          externalId: v.externalId,
          title: v.normalizedTitle || v.originalTitle,
          sourceUrl: v.sourceUrl,
          category: v.category || 'Miscellaneous',
          subcategory: v.subcategory || '',
          filename: v.filename,
          orderIndex: v.orderIndex,
          driveFileId: v.driveFileId!,
          driveWebViewLink: v.driveWebViewLink,
          driveFolderPath: v.driveFolderPath,
          verifiedAt: typeof v.verifiedAt === 'string' ? v.verifiedAt : undefined,
          totalBytes: v.actualSizeBytes || v.estimatedSizeBytes || 0,
        }));
      const syncPendingAfterReconcile = async () => {
        if (verifiedWithDrive.length > 0) {
          try {
            const res = await apiFetch<{ snapshot?: WorkerRuntimeSnapshot }>('/api/worker/reconcile-verified', {
              method: 'POST',
              body: JSON.stringify({ records: verifiedWithDrive }),
            });
            if (res?.snapshot) setWorkerSnap(res.snapshot);
          } catch {
            // Non-blocking reconciliation
          }
        }

        // Autonomous queue rebuild after Render ephemeral-disk redeploy:
        // If automation is enabled in Firestore and unfinished videos exist, automatically
        // re-sync them into the server queue without waiting for a manual click.
        const unfinishedItems = data.videos
          .filter((v) => v.status !== 'VERIFIED' && !v.isDuplicate)
          .slice(0, 1000)
          .map((v) => ({
            videoId: v.id,
            externalId: v.externalId,
            title: v.normalizedTitle || v.originalTitle,
            sourceUrl: v.sourceUrl,
            category: v.category || 'Miscellaneous',
            subcategory: v.subcategory || '',
            filename: v.filename,
            orderIndex: v.orderIndex,
            rootFolderName: data.profile.driveRootFolderName || DEFAULT_ROOT_FOLDER,
            rootFolderId: data.profile.driveRootFolderId,
            maxRetries: data.profile.maxRetries || 5,
          }));
        if (data.profile.automationEnabled && unfinishedItems.length > 0) {
          try {
            const res = await apiFetch<{
              automation?: AutomationSnapshot;
              snapshot?: WorkerRuntimeSnapshot;
            }>('/api/automation/start-all', {
              method: 'POST',
              body: JSON.stringify({ items: unfinishedItems }),
            });
            if (res?.automation) setAutomation(res.automation);
            if (res?.snapshot) setWorkerSnap(res.snapshot);
          } catch {
            // Non-blocking auto-resume
          }
        }
      };

      void syncPendingAfterReconcile();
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
        setWorkerSnap(null);
        setAutomation(null);
        setIsCheckingAuth(false);
      },
    );
    return unsubscribe;
  }, [refreshWorkspace]);

  // Health probe once on mount + every 60s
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
    const id = setInterval(loadHealth, 60_000);
    return () => clearInterval(id);
  }, []);

  // Real-time authenticated SSE stream replacing heavy 2.5s polling
  useEffect(() => {
    if (!user) return;
    let active = true;

    const handleSnapshot = (snap: StreamPayload) => {
      if (!active) return;
      setWorkerSnap(snap);
      if (snap.automation) {
        setAutomation(snap.automation);
      }

      const syncJobs = async () => {
        const updatedMap = new Map<string, WorkerRuntimeSnapshot['jobs'][number]>();
        const existingById = new Map<string, VideoRecord>();
        const existingByExt = new Map<string, VideoRecord>();
        for (const v of videosRef.current) {
          existingById.set(v.id, v);
          if (v.externalId) existingByExt.set(v.externalId.toLowerCase(), v);
        }
        for (const job of snap.jobs) {
          const matchedExisting =
            existingById.get(job.videoId) ||
            (job.externalId ? existingByExt.get(job.externalId.toLowerCase()) : undefined);
          // Never let a fresh/redeployed server worker overwrite an already VERIFIED Firestore record back to PENDING.
          if (matchedExisting && matchedExisting.status === 'VERIFIED' && job.status !== 'VERIFIED') {
            continue;
          }
          const targetDocId = matchedExisting?.id || job.videoId;
          const sig = `${job.status}|${job.retryCount}|${job.driveFileId || ''}|${job.error || ''}`;
          if (lastSyncedJobStatusRef.current.get(targetDocId) === sig) continue;
          lastSyncedJobStatusRef.current.set(targetDocId, sig);
          try {
            await syncVideoRuntimeProgress(user.uid, targetDocId, {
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
            updatedMap.set(targetDocId, job);
          } catch {
            // Avoid interrupting stream if Firestore rejects a verified-locked update
          }
        }
        if (updatedMap.size > 0 && active) {
          setVideos((prev) =>
            prev.map((v) => {
              const job = updatedMap.get(v.id);
              if (!job) return v;
              return {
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
              };
            }),
          );
        }
      };

      void syncJobs();
    };

    const disconnect = connectWorkerStream<StreamPayload>('/api/worker/stream', {
      onMessage: handleSnapshot,
      onAuthError: () => {
        clearCachedDriveToken();
        setDriveTokenReady(false);
      },
    });

    return () => {
      active = false;
      disconnect();
    };
  }, [user]);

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
      showNotice('success', 'Google Drive reconectado correctamente.');
    } catch (err) {
      showNotice('error', err instanceof Error ? err.message : 'No se pudo reconectar Google Drive.');
    }
  };

  const handleLogout = async () => {
    await logoutGoogle();
  };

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

  // Unified one-click start: checks BiliVault + Drive, syncs pending queue without duplicates,
  // picks optimal engine automatically, recovers errors, downloads & uploads in parallel.
  const handleStartAllAutomation = async () => {
    if (!user || isStartingAll) return;
    setIsStartingAll(true);
    try {
      const rootFolderName = profile?.driveRootFolderName || DEFAULT_ROOT_FOLDER;
      const items = videos
        .filter((v) => v.status !== 'VERIFIED' && !v.isDuplicate)
        .slice(0, 1000)
        .map((v) => ({
          videoId: v.id,
          externalId: v.externalId,
          title: v.normalizedTitle || v.originalTitle,
          sourceUrl: v.sourceUrl,
          category: v.category || 'Miscellaneous',
          subcategory: v.subcategory || '',
          filename: v.filename,
          orderIndex: v.orderIndex,
          rootFolderName,
          rootFolderId: profile?.driveRootFolderId,
          maxRetries: profile?.maxRetries || 5,
        }));

      const resp = await apiFetch<{
        automation: AutomationSnapshot;
        snapshot: WorkerRuntimeSnapshot;
        enqueued: number;
        driveConnected: boolean;
      }>('/api/automation/start-all', {
        method: 'POST',
        body: JSON.stringify({ items }),
      });

      setAutomation(resp.automation);
      setWorkerSnap(resp.snapshot);
      await updateVaultProfile(user.uid, {
        automationEnabled: true,
        ...(resp.automation.nextRunAt ? { nextRunAt: resp.automation.nextRunAt } : {}),
      });
      setProfile((prev) =>
        prev
          ? {
              ...prev,
              automationEnabled: true,
              nextRunAt: resp.automation.nextRunAt || prev.nextRunAt,
            }
          : prev,
      );

      if (!resp.driveConnected && !health?.driveOfflineConfigured) {
        showNotice(
          'info',
          `Automatización iniciada (${resp.enqueued} nuevos en cola). Reconecta Google Drive para completar las subidas.`,
        );
      } else {
        showNotice(
          'success',
          resp.enqueued > 0
            ? `Automatización iniciada: ${resp.enqueued} vídeo(s) añadidos a la cola automática.`
            : 'Automatización iniciada y revisando vídeos pendientes.',
        );
      }
      await appendLocalLog(
        'success',
        'system',
        `Automatización iniciada en modo automático (${resp.enqueued} vídeos nuevos sincronizados).`,
      );
    } catch (err) {
      showNotice('error', err instanceof Error ? err.message : 'No se pudo iniciar la automatización.');
    } finally {
      setIsStartingAll(false);
    }
  };

  const isWorkerPaused = workerSnap?.status === 'paused' || (!automation?.enabled && workerSnap?.status !== 'running');

  const handlePauseOrResume = async () => {
    if (!user || isPausing) return;
    setIsPausing(true);
    try {
      if (isWorkerPaused) {
        const snap = await apiFetch<WorkerRuntimeSnapshot>('/api/worker/resume', { method: 'POST' });
        setWorkerSnap(snap);
        await appendLocalLog('info', 'system', 'Procesamiento reanudado desde el último estado guardado.');
        showNotice('success', 'Automatización reanudada.');
      } else {
        const snap = await apiFetch<WorkerRuntimeSnapshot>('/api/worker/pause', { method: 'POST' });
        setWorkerSnap(snap);
        await appendLocalLog('info', 'system', 'Procesamiento pausado de forma segura.');
        showNotice('info', 'Automatización pausada. Los fragmentos descargados se conservan.');
      }
    } catch (err) {
      showNotice('error', err instanceof Error ? err.message : 'No se pudo cambiar el estado del sistema.');
    } finally {
      setIsPausing(false);
    }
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
      if (
        ['PENDING', 'DOWNLOADING', 'CLASSIFYING', 'CLASSIFIED', 'UPLOAD_PENDING', 'UPLOADING', 'RETRY_PENDING', 'DOWNLOADED', 'UPLOADED'].includes(
          v.status,
        )
      ) {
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

  // Mathematically consistent mutually-exclusive counters:
  // Detectados === Completados + Pendientes + En proceso + Errores (deduplicated by externalId)
  const unifiedCounters = useMemo(
    () => computeUnifiedLibraryCounters(videos, workerSnap?.jobs || []),
    [videos, workerSnap?.jobs],
  );
  const detectedCount = unifiedCounters.detected;
  const completedCount = unifiedCounters.completed;
  const pendingCount = unifiedCounters.pending;
  const inProgressCount = unifiedCounters.inProgress;
  const failedCount = unifiedCounters.errors;
  const unfinishedCount = pendingCount + inProgressCount;
  const downloadingNow = workerSnap?.activeDownloads ?? 0;
  const uploadingNow = workerSnap?.activeUploads ?? 0;
  const totalSpeedBps = workerSnap?.bytesPerSecond ?? 0;
  const overallPct = detectedCount > 0 ? Math.min(100, Math.round((completedCount / detectedCount) * 100)) : 0;

  const isStalledNow =
    workerSnap?.status === 'running' &&
    (downloadingNow > 0 || uploadingNow > 0) &&
    totalSpeedBps < 1024 &&
    ((workerSnap?.activeStuckCount ?? 0) > 0 || (workerSnap?.secondsSinceLastProgress ?? 0) >= 20);

  // Determine overall plain-Spanish state
  const overallStatus = useMemo(() => {
    if (
      workerSnap?.recoveryState === 'circuit_open' ||
      (failedCount > 0 && downloadingNow === 0 && uploadingNow === 0 && pendingCount === 0 && workerSnap?.status !== 'running')
    ) {
      return {
        label: 'Necesita atención',
        tone: 'text-[#EF4444]',
        icon: AlertTriangle,
      };
    }
    if (
      isStalledNow ||
      workerSnap?.recoveryState === 'recovering' ||
      (workerSnap?.activeStuckCount ?? 0) > 0 ||
      ((workerSnap?.retryingCount ?? 0) > 0 && downloadingNow === 0 && uploadingNow === 0)
    ) {
      return {
        label:
          (workerSnap?.activeStuckCount ?? 0) > 0
            ? 'Bloqueado · recuperando'
            : isStalledNow
              ? 'Sin actividad · recuperando'
              : 'Recuperándose',
        tone: 'text-[#F59E0B]',
        icon: AlertTriangle,
      };
    }
    if (workerSnap?.status === 'running' || downloadingNow > 0 || uploadingNow > 0) {
      return {
        label: 'Funcionando',
        tone: 'text-[#22C55E]',
        icon: CheckCircle2,
      };
    }
    if (automation?.enabled) {
      return {
        label: 'Funcionando',
        tone: 'text-[#38BDF8]',
        icon: CheckCircle2,
      };
    }
    return {
      label: 'Pausado',
      tone: 'text-[#94A3B8]',
      icon: Pause,
    };
  }, [workerSnap, failedCount, downloadingNow, uploadingNow, pendingCount, isStalledNow, automation?.enabled]);

  // Jobs shown under "¿Qué está haciendo ahora?"
  const activeDisplayJobs = useMemo(() => {
    const jobs = workerSnap?.jobs || [];
    if (jobs.length === 0) return [];
    const activeOnes = jobs.filter(
      (j) =>
        j.isStuck ||
        j.status === 'DOWNLOADING' ||
        j.status === 'UPLOADING' ||
        j.status === 'UPLOADED' ||
        j.status === 'RETRY_PENDING' ||
        j.status === 'UPLOAD_PENDING' ||
        j.status === 'DOWNLOADED',
    );
    if (activeOnes.length > 0) {
      return activeOnes.slice(0, 6);
    }
    return jobs
      .filter((j) => j.status === 'VERIFIED' || j.status === 'FAILED_FINAL')
      .slice(0, 4);
  }, [workerSnap]);

  const lastActivityIso = useMemo(() => {
    const candidates: string[] = [];
    if (workerSnap?.jobs[0]?.updatedAt) candidates.push(workerSnap.jobs[0].updatedAt);
    if (automation?.recentActivity[0]?.ts) candidates.push(automation.recentActivity[0].ts);
    if (automation?.lastRunAt) candidates.push(automation.lastRunAt);
    if (profile?.lastRunAt) candidates.push(profile.lastRunAt);
    if (candidates.length === 0) return null;
    candidates.sort((a, b) => new Date(b).getTime() - new Date(a).getTime());
    return candidates[0];
  }, [workerSnap, automation, profile]);

  // Handlers passed to TechnicalDetailsView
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
    setTechTab('inventory');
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
        const isWeak =
          !v.category || v.category === 'Needs Review' || v.category === 'Miscellaneous' || (v.confidence || 0) < 0.6;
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
      await appendLocalLog(
        'info',
        'download',
        `Encolados ${resp.enqueued} vídeo(s) (${resp.skipped} omitidos por estar activos o verificados).`,
      );
      showNotice('info', `Cola iniciada: ${resp.enqueued} vídeo(s) en procesamiento.`);
    } catch (err) {
      showNotice('error', err instanceof Error ? err.message : 'No se pudo iniciar la cola.');
    }
  };

  const handleStopPending = async () => {
    if (!user) return;
    setConfirmState({
      open: true,
      title: '¿Detener tareas pendientes?',
      description:
        'Se vaciarán las tareas en espera del worker actual sin eliminar los registros guardados en el inventario.',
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
        folderPath:
          info.folderPath || buildDriveFolderPath(profile.driveRootFolderName, pair.category, pair.subcategory),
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
      const header = [
        'orderIndex',
        'externalId',
        'title',
        'category',
        'subcategory',
        'status',
        'confidence',
        'retryCount',
        'retryPass',
        'driveFileId',
        'driveWebViewLink',
        'lastError',
      ];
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

  const StatusIcon = overallStatus.icon;
  const activeEngineLabel =
    ENGINE_DISPLAY_NAMES[workerSnap?.activeEngineResolved || health?.activeEngineResolved || 'turbo'] || 'Automático';
  const showReconnectButton = !driveTokenReady && !health?.driveOfflineConfigured;

  return (
    <div className="flex min-h-screen flex-col bg-[#0B0F17] text-[#E6ECF5]">
      {/* Clean 3-zone single-line top bar */}
      <header className="sticky top-0 z-20 flex h-14 items-center justify-between gap-4 border-b border-[#1F2A3D] bg-[#0B0F17]/95 px-4 backdrop-blur-xs sm:px-6 lg:px-8">
        <button
          type="button"
          onClick={() => setShowTechnicalDetails(false)}
          className="font-display text-sm font-semibold tracking-tight text-white whitespace-nowrap shrink-0"
        >
          Billy Vault Auto
        </button>

        <nav className="hidden items-center gap-6 sm:flex">
          <button
            type="button"
            onClick={() => setShowTechnicalDetails(false)}
            className={`text-xs font-medium whitespace-nowrap shrink-0 transition-colors ${
              !showTechnicalDetails ? 'text-white' : 'text-[#94A3B8] hover:text-white'
            }`}
          >
            Inicio
          </button>
          <button
            type="button"
            onClick={() => {
              setTechTab('explorer');
              setShowTechnicalDetails(true);
            }}
            className={`text-xs font-medium whitespace-nowrap shrink-0 transition-colors ${
              showTechnicalDetails && techTab === 'explorer' ? 'text-white' : 'text-[#94A3B8] hover:text-white'
            }`}
          >
            Catálogo
          </button>
          <button
            type="button"
            onClick={() => {
              setTechTab('overview');
              setShowTechnicalDetails(true);
            }}
            className={`text-xs font-medium whitespace-nowrap shrink-0 transition-colors ${
              showTechnicalDetails && techTab !== 'explorer' ? 'text-white' : 'text-[#94A3B8] hover:text-white'
            }`}
          >
            Detalles técnicos
          </button>
        </nav>

        <div className="flex items-center gap-3 shrink-0">
          {showReconnectButton ? (
            <button
              type="button"
              onClick={handleReconnectDrive}
              className="whitespace-nowrap rounded-lg border border-[#78350F] bg-[#451A03]/40 px-3 py-1.5 text-xs font-medium text-[#FCD34D] hover:bg-[#78350F]/40"
            >
              Reconectar Drive
            </button>
          ) : (
            <button
              type="button"
              onClick={handleLogout}
              className="inline-flex items-center gap-1.5 whitespace-nowrap rounded-lg border border-[#243248] px-3 py-1.5 text-xs font-medium text-[#CBD5E1] hover:bg-[#172338]"
            >
              <LogOut className="h-3.5 w-3.5" />
              Cerrar sesión
            </button>
          )}
        </div>
      </header>

      <main className="mx-auto w-full max-w-[1100px] flex-1 px-4 py-6 sm:px-6 lg:px-8 lg:py-10">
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
            Cargando tu biblioteca...
          </div>
        ) : !showTechnicalDetails && profile ? (
          <div className="space-y-8">
            {/* Simple primary control hero */}
            <section className="rounded-xl border border-[#1F2A3D] bg-[#111827] p-6 sm:p-8 space-y-6">
              <div className="flex flex-col gap-6 sm:flex-row sm:items-center sm:justify-between">
                <div className="space-y-1.5">
                  <div className={`inline-flex items-center gap-2 text-sm font-medium ${overallStatus.tone}`}>
                    <StatusIcon className="h-4 w-4 shrink-0" />
                    <span>{overallStatus.label}</span>
                  </div>
                  <h1 className="font-display text-2xl font-semibold tracking-tight text-white">
                    {profile.driveRootFolderName || DEFAULT_ROOT_FOLDER}
                  </h1>
                  <p className="text-xs text-[#94A3B8] tabular-nums">
                    {completedCount} de {detectedCount} vídeos completados en Drive
                    {' · '}
                    Motor: {activeEngineLabel}
                    {` · ${downloadingNow} descargando, ${uploadingNow} subiendo`}
                    {(workerSnap?.retryingCount ?? 0) > 0
                      ? ` · ${workerSnap?.retryingCount} recuperables`
                      : ''}
                    {failedCount > 0
                      ? ` · ${failedCount} definitivos${unfinishedCount > 0 ? ' (la cola continúa)' : ''}`
                      : ''}
                    {unifiedCounters.completedMissingDriveId > 0
                      ? ` · ${unifiedCounters.completedMissingDriveId} sin ID de Drive`
                      : ''}
                    {showReconnectButton ? ' · Drive pendiente de reconectar' : ''}
                  </p>
                  {workerSnap?.stopReason && (
                    <p className={`text-xs font-medium ${isStalledNow ? 'text-[#F59E0B]' : 'text-[#FCD34D]'}`}>
                      Motivo: {workerSnap.stopReason}
                    </p>
                  )}
                </div>

                <div className="flex flex-wrap items-center gap-3">
                  <button
                    type="button"
                    onClick={handleStartAllAutomation}
                    disabled={isStartingAll}
                    className="inline-flex items-center gap-2 whitespace-nowrap rounded-lg bg-[#2563EB] px-5 py-2.5 text-sm font-medium text-white transition-colors hover:bg-[#1D4ED8] disabled:opacity-60"
                  >
                    {isStartingAll ? <Loader2 className="h-4 w-4 animate-spin" /> : <Play className="h-4 w-4" />}
                    Iniciar automatización
                  </button>

                  <button
                    type="button"
                    onClick={handlePauseOrResume}
                    disabled={isPausing}
                    className="inline-flex items-center gap-2 whitespace-nowrap rounded-lg border border-[#2B3B54] bg-[#151D2C] px-4 py-2.5 text-sm font-medium text-[#E2E8F0] transition-colors hover:bg-[#1E293B] disabled:opacity-60"
                  >
                    {isPausing ? (
                      <Loader2 className="h-4 w-4 animate-spin" />
                    ) : isWorkerPaused ? (
                      <Play className="h-4 w-4" />
                    ) : (
                      <Pause className="h-4 w-4" />
                    )}
                    {isWorkerPaused ? 'Reanudar' : 'Pausar'}
                  </button>
                </div>
              </div>

              {/* Overall progress bar */}
              <div className="space-y-2 border-t border-[#1A2436] pt-5">
                <div className="flex items-center justify-between text-xs tabular-nums">
                  <span className="text-[#94A3B8]">
                    Progreso total: <span className="font-mono font-medium text-white">{overallPct}%</span>
                  </span>
                  <span className={`font-mono ${isStalledNow ? 'text-[#F59E0B]' : 'text-[#94A3B8]'}`}>
                    {formatEta(workerSnap?.estimatedSecondsRemaining, unfinishedCount, {
                      isStalled: isStalledNow,
                      isRunning: workerSnap?.status === 'running',
                    })}
                  </span>
                </div>
                <div className="h-2 w-full overflow-hidden rounded-full bg-[#1F2A3D]">
                  <div
                    className="h-full bg-[#22C55E] transition-all duration-500"
                    style={{ width: `${overallPct}%` }}
                  />
                </div>
              </div>

              <div className="flex flex-wrap items-center justify-between gap-3 pt-1">
                <span className="text-xs text-[#64748B]">
                  Puedes cerrar la web: el servidor mantiene el estado guardado cuando está activo en Render.
                </span>
                <button
                  type="button"
                  onClick={() => {
                    setTechTab('overview');
                    setShowTechnicalDetails(true);
                  }}
                  className="inline-flex items-center gap-1.5 text-xs font-medium text-[#94A3B8] hover:text-white transition-colors"
                >
                  <SlidersHorizontal className="h-3.5 w-3.5" />
                  Detalles técnicos
                </button>
              </div>
            </section>

            {/* Clean single-elevation 8-stat grid: Detectados = Completados + Pendientes + En proceso + Errores */}
            <section className="grid grid-cols-2 gap-4 sm:grid-cols-4">
              {[
                { label: 'Detectados', value: String(detectedCount), tone: 'text-white' },
                { label: 'Completados', value: String(completedCount), tone: 'text-[#22C55E]' },
                { label: 'Pendientes', value: String(pendingCount), tone: 'text-[#FBBF24]' },
                { label: 'En proceso', value: String(inProgressCount), tone: 'text-[#38BDF8]' },
                {
                  label: 'Errores (rec. / def.)',
                  value: `${workerSnap?.retryingCount ?? 0} / ${failedCount}`,
                  tone: failedCount > 0 ? 'text-[#EF4444]' : (workerSnap?.retryingCount ?? 0) > 0 ? 'text-[#F59E0B]' : 'text-[#94A3B8]',
                },
                {
                  label: 'Velocidad real',
                  value: isStalledNow ? '0 B/s · sin actividad' : `${formatBytes(totalSpeedBps)}/s`,
                  tone: isStalledNow ? 'text-[#F59E0B]' : 'text-white',
                },
                {
                  label: 'Tiempo estimado',
                  value: formatEta(workerSnap?.estimatedSecondsRemaining, unfinishedCount, {
                    isStalled: isStalledNow,
                    isRunning: workerSnap?.status === 'running',
                  }),
                  tone: isStalledNow ? 'text-[#F59E0B]' : 'text-[#CBD5E1]',
                },
                {
                  label: 'Último progreso',
                  value:
                    typeof workerSnap?.secondsSinceLastProgress === 'number'
                      ? workerSnap.secondsSinceLastProgress < 60
                        ? `Hace ${workerSnap.secondsSinceLastProgress}s`
                        : `Hace ${Math.floor(workerSnap.secondsSinceLastProgress / 60)} min`
                      : formatRelativeTime(lastActivityIso),
                  tone: isStalledNow ? 'text-[#F59E0B]' : 'text-[#CBD5E1]',
                },
              ].map((stat) => (
                <div key={stat.label} className="rounded-xl border border-[#1F2A3D] bg-[#111827] px-5 py-4">
                  <div className="text-xs text-[#94A3B8]">{stat.label}</div>
                  <div className={`mt-1.5 font-mono text-lg font-semibold tabular-nums truncate ${stat.tone}`}>
                    {stat.value}
                  </div>
                </div>
              ))}
            </section>

            {/* "¿Qué está haciendo ahora?" */}
            <section className="rounded-xl border border-[#1F2A3D] bg-[#111827] overflow-hidden">
              <div className="border-b border-[#1F2A3D] px-6 py-4 space-y-1">
                <h2 className="font-display text-sm font-semibold text-white">¿Qué está haciendo ahora?</h2>
                <p className="text-xs text-[#94A3B8]">
                  {workerSnap?.statusHeadline ||
                    (pendingCount > 0
                      ? `Hay ${pendingCount} vídeo(s) pendientes. Pulsa «Iniciar automatización» para continuar.`
                      : detectedCount > 0
                        ? 'Todos los vídeos detectados están procesados.'
                        : 'Añade una fuente desde «Catálogo» o pulsa «Iniciar automatización».')}
                </p>
              </div>

              {activeDisplayJobs.length > 0 ? (
                <div className="divide-y divide-[#1A2436]">
                  {activeDisplayJobs.map((j) => {
                    const dlPct = j.downloadProgressPct ?? (j.status === 'VERIFIED' ? 100 : j.progressPct);
                    const ulPct = j.uploadProgressPct ?? (j.status === 'VERIFIED' ? 100 : 0);
                    const displayStatus = j.isStuck ? 'Bloqueado' : STATUS_LABELS_ES[j.status];
                    const displayTone = j.isStuck ? 'text-[#EF4444]' : STATUS_TONES[j.status];
                    const showUploadBar =
                      j.status === 'UPLOADING' ||
                      j.status === 'UPLOADED' ||
                      j.status === 'VERIFIED' ||
                      j.status === 'UPLOAD_PENDING' ||
                      j.status === 'DOWNLOADED';
                    const activePct = showUploadBar ? ulPct : dlPct;
                    const activeBarColor = j.status === 'VERIFIED' ? 'bg-[#22C55E]' : j.isStuck ? 'bg-[#EF4444]' : showUploadBar ? 'bg-[#60A5FA]' : 'bg-[#38BDF8]';
                    const engineLabel = ENGINE_DISPLAY_NAMES[j.engineUsed || workerSnap?.activeEngineResolved || 'turbo'] || 'Automático';

                    return (
                      <div key={j.videoId} className="px-6 py-4 space-y-2.5 text-xs">
                        <div className="flex items-center justify-between gap-4">
                          <div className="min-w-0 truncate font-medium text-[#E2E8F0]">{j.title}</div>
                          <span className={`shrink-0 font-medium whitespace-nowrap ${displayTone}`}>
                            {displayStatus}
                          </span>
                        </div>

                        <div className="h-1.5 w-full overflow-hidden rounded-full bg-[#1F2A3D]">
                          <div
                            className={`h-full transition-all duration-300 ${activeBarColor}`}
                            style={{ width: `${Math.max(0, Math.min(100, activePct))}%` }}
                          />
                        </div>

                        <div className="flex flex-wrap items-center justify-between gap-2 text-[11px] text-[#64748B] tabular-nums">
                          <span>
                            {showUploadBar ? `Subida ${ulPct}%` : `Descarga ${dlPct}%`}
                            {j.totalBytes > 0
                              ? ` · ${formatBytes(showUploadBar ? j.bytesUploaded : j.bytesDownloaded)} / ${formatBytes(j.totalBytes)}`
                              : ''}
                            {` · ${engineLabel}`}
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

                        {j.error && <div className="text-[11px] text-[#FCA5A5]">{j.error}</div>}
                      </div>
                    );
                  })}
                </div>
              ) : (
                <div className="px-6 py-8 text-xs text-[#94A3B8]">
                  No hay transferencias activas en este momento.
                </div>
              )}
            </section>
          </div>
        ) : showTechnicalDetails && profile ? (
          <TechnicalDetailsView
            activeTab={techTab}
            onChangeTab={setTechTab}
            onClose={() => setShowTechnicalDetails(false)}
            profile={profile}
            sources={sources}
            videos={videos}
            logs={logs}
            folders={folders}
            health={health}
            workerSnap={workerSnap}
            automation={automation}
            driveTokenReady={driveTokenReady}
            isCheckingSource={isCheckingSource}
            isClassifying={isClassifying}
            isAutoOrganizing={isAutoOrganizing}
            organizeProgress={organizeProgress}
            stats={stats}
            categoryBreakdown={categoryBreakdown}
            onChangeEngine={handleChangeEngine}
            onChangeSchedule={handleChangeSchedule}
            onCheckSource={handleCheckSource}
            onRetryErrors={handleRetryErrors}
            onStopPending={handleStopPending}
            onAutoOrganizeAll={handleAutoOrganizeAll}
            onExportReport={handleExportReport}
            onSaveDiscovered={handleSaveDiscovered}
            onDeleteSource={(src) => {
              setConfirmState({
                open: true,
                title: `¿Eliminar origen "${src.name}"?`,
                description:
                  'Se eliminará la referencia del origen. Los vídeos ya guardados en el inventario se mantendrán intactos.',
                confirmLabel: 'Eliminar',
                destructive: true,
                action: async () => {
                  await deleteCatalogSource(user.uid, src.id);
                  setSources((prev) => prev.filter((s) => s.id !== src.id));
                  showNotice('info', `Origen "${src.name}" eliminado.`);
                },
              });
            }}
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
                description:
                  'Se eliminará este registro del inventario en la nube (no borra archivos ya guardados en Google Drive).',
                confirmLabel: 'Eliminar registro',
                destructive: true,
                action: async () => {
                  await deleteVideoRecord(user.uid, video.id);
                  setVideos((prev) => prev.filter((v) => v.id !== video.id));
                  showNotice('info', 'Registro eliminado del inventario.');
                },
              });
            }}
            onReconnectDrive={handleReconnectDrive}
            onSyncRootFolder={handleSyncRootFolder}
            onSyncCategories={handleSyncCategories}
            onSaveSettings={async (patch) => {
              await updateVaultProfile(user.uid, patch);
              setProfile((prev) => (prev ? { ...prev, ...patch } : prev));
            }}
          />
        ) : null}
      </main>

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
