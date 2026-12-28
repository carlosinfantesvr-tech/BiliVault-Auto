import { spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { Readable } from 'node:stream';
import {
  DEFAULT_ROOT_FOLDER,
  buildVideoFilename,
  clampText,
  classifyPipelineError,
  computeRetrySchedule,
  quickOrganizeVideoMetadata,
  type AutomationSnapshot,
  type CircuitBreakerSnapshot,
  type CircuitState,
  type DownloadEngineMode,
  type DriveQuotaSnapshot,
  type EngineStatus,
  type LogLevel,
  type RecoveryState,
  type SchedulerState,
  type VideoStatus,
  type WorkerRuntimeSnapshot,
} from '../src/shared/catalog.ts';
import { bilivaultConnector } from './connectors/bilivaultConnector.ts';
import type { SourceHealthResult } from './connectors/types.ts';
import {
  ensureDriveFolderPath,
  findExistingVideoByExternalId,
  findExistingVideoInDrive,
  getDriveFileMetadata,
  getDriveStorageQuota,
  uploadFileResumableToDrive,
} from './drive.ts';
import { getOfflineDriveAccessToken, hasOfflineDriveCredentials } from './driveAuth.ts';
import { exploreSourceUrl } from './explorer.ts';
import {
  ensureDir,
  getDirectorySizeBytes,
  getDiskFreeBytes,
  probeBinaryVersion,
  redactSecrets,
  resolveSafeChildPath,
  validateSafeExternalUrl,
} from './security.ts';

export interface WorkerJobRecord {
  ownerUid: string;
  videoId: string;
  externalId: string;
  title: string;
  sourceUrl: string;
  category: string;
  subcategory: string;
  filename: string;
  orderIndex: number;
  rootFolderName: string;
  rootFolderId?: string;
  status: VideoStatus;
  progressPct: number;
  bytesDownloaded: number;
  bytesUploaded?: number;
  totalBytes: number;
  retryCount: number;
  retryPass: number;
  maxRetries: number;
  nextRetryAt?: number;
  error?: string;
  errorPhase?: string;
  tempFilePath?: string;
  driveFileId?: string;
  driveFolderId?: string;
  driveFolderPath?: string;
  driveWebViewLink?: string;
  lockedBy?: string;
  lastProgressAt?: string;
  updatedAt: string;
  downloadedAt?: string;
  verifiedAt?: string;
}

export interface RegisteredSourceRecord {
  ownerUid: string;
  id: string;
  name: string;
  url: string;
  rootFolderName?: string;
  rootFolderId?: string;
  maxRetries?: number;
  lastScannedAt?: string;
}

interface CircuitBreakerInternal {
  state: CircuitState;
  failures: number;
  trips: number;
  openUntilMs: number;
  lastError: string | null;
}

interface PersistedActivityEntry {
  id: string;
  ts: string;
  level: LogLevel;
  message: string;
}

interface PersistedWorkerState {
  status: EngineStatus;
  engineMode?: DownloadEngineMode;
  maxConcurrency?: number;
  jobs: WorkerJobRecord[];
  registeredSources?: RegisteredSourceRecord[];
  automationEnabled?: boolean;
  scheduleIntervalMinutes?: number;
  lastRunAt?: string | null;
  nextRunAt?: string | null;
  lastRunSummary?: string | null;
  stuckTasksRecovered?: number;
  recentActivity?: PersistedActivityEntry[];
  updatedAt: string;
}

function createCircuitBreaker(): CircuitBreakerInternal {
  return { state: 'closed', failures: 0, trips: 0, openUntilMs: 0, lastError: null };
}

export class PipelineWorker {
  private readonly downloadDir: string;
  private readonly stateFile: string;
  private readonly jobs = new Map<string, WorkerJobRecord>();
  private readonly registeredSources = new Map<string, RegisteredSourceRecord>();
  private readonly driveTokensByUser = new Map<string, string>();
  private readonly activeExternalIds = new Set<string>();
  private readonly jobAbortControllers = new Map<string, AbortController>();
  private readonly jobStartedAt = new Map<string, number>();
  private readonly jobLastProgressAt = new Map<string, number>();
  private pauseAbortController = new AbortController();
  private remoteAuthFailedUntil = 0;
  private status: EngineStatus = 'idle';
  private engineMode: DownloadEngineMode = 'turbo';
  private maxConcurrency = 1;
  private readonly maxUploadConcurrency = 2;
  private activeDownloads = 0;
  private activeUploads = 0;
  private totalBytesProcessed = 0;
  private recentBytes: Array<{ ts: number; bytes: number }> = [];
  private recentDownloadBytes: Array<{ ts: number; bytes: number }> = [];
  private recentUploadBytes: Array<{ ts: number; bytes: number }> = [];
  private completedTimestamps: number[] = [];
  private lastGlobalProgressAt = 0;
  private lastSystemActivityAt = Date.now();
  private stuckTasksRecovered = 0;
  private readonly watchdogTimeoutMs: number;
  private readonly sourceBreaker: CircuitBreakerInternal = createCircuitBreaker();
  private readonly driveBreaker: CircuitBreakerInternal = createCircuitBreaker();
  private driveQuota: DriveQuotaSnapshot | null = null;
  private lastQuotaCheckAtMs = 0;
  private tickTimer: NodeJS.Timeout | null = null;
  private isTickRunning = false;
  private readonly workerId = `w_${process.pid}_${Math.random().toString(36).slice(2, 6)}`;
  private ytdlpVersion: string | null = null;
  private ffmpegVersion: string | null = null;
  private curlVersion: string | null = null;
  private toolsProbed = false;
  private automationEnabled = false;
  private scheduleIntervalMinutes = 60;
  private lastRunAt: string | null = null;
  private nextRunAt: string | null = null;
  private lastRunSummary: string | null = null;
  private sourceHealth: SourceHealthResult | null = null;
  private recentActivity: PersistedActivityEntry[] = [];
  private isCycleRunning = false;

  constructor(downloadDir: string, stateDir: string) {
    this.downloadDir = ensureDir(downloadDir);
    const resolvedStateDir = ensureDir(stateDir);
    this.stateFile = path.join(resolvedStateDir, 'worker-queue.json');
    const configuredWatchdogSec = Number.parseInt(process.env.WATCHDOG_TIMEOUT_SEC || '90', 10);
    this.watchdogTimeoutMs = Math.max(20, Math.min(600, Number.isFinite(configuredWatchdogSec) ? configuredWatchdogSec : 90)) * 1000;
    this.loadPersistedState();
  }

  private jobKey(ownerUid: string, videoId: string): string {
    return `${ownerUid}::${videoId}`;
  }

  private externalKey(ownerUid: string, externalId: string): string {
    return `${ownerUid}::${externalId.toLowerCase()}`;
  }

  private isAbortError(err: unknown): boolean {
    if (!err) return false;
    if (err instanceof Error && err.name === 'AbortError') return true;
    const msg = err instanceof Error ? err.message : String(err);
    return /aborted|AbortError|pausada por el usuario/i.test(msg);
  }

  private pushActivity(level: LogLevel, message: string): void {
    this.lastSystemActivityAt = Date.now();
    const entry: PersistedActivityEntry = {
      id: `act_${Date.now()}_${Math.random().toString(36).slice(2, 6)}`,
      ts: new Date().toISOString(),
      level,
      message: redactSecrets(clampText(message, 320)),
    };
    this.recentActivity.unshift(entry);
    if (this.recentActivity.length > 50) {
      this.recentActivity = this.recentActivity.slice(0, 50);
    }
  }

  private breakerSnapshot(breaker: CircuitBreakerInternal): CircuitBreakerSnapshot {
    if (breaker.state === 'open' && Date.now() >= breaker.openUntilMs) {
      breaker.state = 'half_open';
    }
    return {
      state: breaker.state,
      failures: breaker.failures,
      openUntil: breaker.state === 'open' && breaker.openUntilMs > 0 ? new Date(breaker.openUntilMs).toISOString() : null,
      lastError: breaker.lastError,
    };
  }

  private canUseBreaker(breaker: CircuitBreakerInternal): boolean {
    if (breaker.state === 'open') {
      if (Date.now() >= breaker.openUntilMs) {
        breaker.state = 'half_open';
        return true;
      }
      return false;
    }
    return true;
  }

  private recordBreakerSuccess(breaker: CircuitBreakerInternal, label: string): void {
    const wasOpen = breaker.state !== 'closed';
    breaker.state = 'closed';
    breaker.failures = 0;
    breaker.trips = 0;
    breaker.openUntilMs = 0;
    breaker.lastError = null;
    if (wasOpen) {
      this.pushActivity('success', `Circuito de ${label} restablecido automáticamente.`);
    }
  }

  private recordBreakerFailure(
    breaker: CircuitBreakerInternal,
    label: string,
    errMessage: string,
    opts: { immediateOpenMs?: number; threshold?: number } = {},
  ): void {
    const threshold = opts.threshold ?? 5;
    breaker.failures += 1;
    breaker.lastError = redactSecrets(clampText(errMessage, 240));
    if (opts.immediateOpenMs) {
      breaker.trips += 1;
      breaker.state = 'open';
      breaker.openUntilMs = Date.now() + opts.immediateOpenMs;
      this.pushActivity(
        'warn',
        `Circuit breaker de ${label} activado (${Math.round(opts.immediateOpenMs / 60_000)} min): ${breaker.lastError}`,
      );
      return;
    }
    if (breaker.failures >= threshold || breaker.state === 'half_open') {
      breaker.trips += 1;
      const cooldownMs = Math.min(5, breaker.trips) * 60_000;
      breaker.state = 'open';
      breaker.openUntilMs = Date.now() + cooldownMs;
      this.pushActivity(
        'warn',
        `Circuit breaker de ${label} abierto (${Math.round(cooldownMs / 60_000)} min) tras ${breaker.failures} fallos seguidos.`,
      );
    }
  }

  private markJobProgress(job: WorkerJobRecord, deltaBytes = 0, direction?: 'download' | 'upload'): void {
    const now = Date.now();
    const key = this.jobKey(job.ownerUid, job.videoId);
    this.jobLastProgressAt.set(key, now);
    this.lastGlobalProgressAt = now;
    this.lastSystemActivityAt = now;
    job.lastProgressAt = new Date(now).toISOString();
    job.updatedAt = job.lastProgressAt;
    if (deltaBytes > 0) {
      this.recordBandwidth(deltaBytes, direction);
    }
  }

  private loadPersistedState(): void {
    try {
      if (!fs.existsSync(this.stateFile)) return;
      const raw = fs.readFileSync(this.stateFile, 'utf8');
      const parsed = JSON.parse(raw) as PersistedWorkerState;
      if (parsed.engineMode && ['turbo', 'node_parallel', 'ytdlp', 'bilivault'].includes(parsed.engineMode)) {
        this.engineMode = parsed.engineMode;
      }
      if (parsed.maxConcurrency && Number.isFinite(parsed.maxConcurrency)) {
        this.maxConcurrency = Math.max(1, Math.min(6, Math.round(parsed.maxConcurrency)));
      }
      this.automationEnabled = Boolean(parsed.automationEnabled);
      this.scheduleIntervalMinutes = Math.max(5, Math.min(10080, Number(parsed.scheduleIntervalMinutes || 60)));
      this.lastRunAt = parsed.lastRunAt || null;
      this.nextRunAt = parsed.nextRunAt || null;
      this.lastRunSummary = parsed.lastRunSummary || null;
      this.stuckTasksRecovered = Math.max(0, Number(parsed.stuckTasksRecovered || 0));
      this.recentActivity = Array.isArray(parsed.recentActivity) ? parsed.recentActivity.slice(0, 50) : [];

      for (const src of parsed.registeredSources || []) {
        if (src?.ownerUid && src?.id && src?.url) {
          this.registeredSources.set(this.jobKey(src.ownerUid, src.id), src);
        }
      }

      let recoveredCount = 0;
      let hasRecoverableWork = false;
      for (const job of parsed.jobs || []) {
        // Recover interrupted locks from restart without losing local temp files or partial .part chunks.
        if (job.status === 'UPLOADING') {
          job.lockedBy = undefined;
          const hasTemp = Boolean(job.tempFilePath && fs.existsSync(job.tempFilePath));
          if (job.driveFileId || hasTemp) {
            job.status = 'UPLOAD_PENDING';
            job.error = undefined;
            job.errorPhase = undefined;
          } else {
            job.status = 'RETRY_PENDING';
            job.error = 'Servidor reiniciado: archivo temporal no encontrado, se reintentará la descarga.';
            job.errorPhase = 'system';
            job.nextRetryAt = Date.now() + 3_000;
          }
          recoveredCount += 1;
        } else if (job.status === 'DOWNLOADING' || job.status === 'CLASSIFYING') {
          job.status = 'RETRY_PENDING';
          job.lockedBy = undefined;
          job.error = 'Servidor reiniciado: tarea recuperada para reanudación automática.';
          job.errorPhase = 'system';
          job.nextRetryAt = Date.now() + 3_000;
          recoveredCount += 1;
        } else if (job.lockedBy) {
          job.lockedBy = undefined;
          recoveredCount += 1;
        }
        if (
          job.status === 'PENDING' ||
          job.status === 'RETRY_PENDING' ||
          job.status === 'UPLOAD_PENDING' ||
          job.status === 'DOWNLOADED' ||
          job.status === 'UPLOADED'
        ) {
          hasRecoverableWork = true;
        }
        this.jobs.set(this.jobKey(job.ownerUid, job.videoId), job);
      }

      // Autonomous restart recovery: resume automatically if automation is enabled or queue was running.
      if ((this.automationEnabled || parsed.status === 'running') && hasRecoverableWork) {
        this.status = 'running';
        if (recoveredCount > 0) {
          this.pushActivity(
            'info',
            `Servidor reiniciado: ${recoveredCount} tarea(s) recuperadas y cola reanudada automáticamente.`,
          );
        }
      } else {
        this.status = parsed.status === 'running' ? 'idle' : parsed.status || 'idle';
      }

      if (this.automationEnabled && !this.nextRunAt) {
        this.nextRunAt = new Date(Date.now() + this.scheduleIntervalMinutes * 60_000).toISOString();
      }
    } catch {
      // Ignore corrupt state file and start clean.
    }
  }

  private persistState(): void {
    const payload: PersistedWorkerState = {
      status: this.status,
      engineMode: this.engineMode,
      maxConcurrency: this.maxConcurrency,
      jobs: Array.from(this.jobs.values()).slice(-2000),
      registeredSources: Array.from(this.registeredSources.values()).slice(-100),
      automationEnabled: this.automationEnabled,
      scheduleIntervalMinutes: this.scheduleIntervalMinutes,
      lastRunAt: this.lastRunAt,
      nextRunAt: this.nextRunAt,
      lastRunSummary: this.lastRunSummary,
      stuckTasksRecovered: this.stuckTasksRecovered,
      recentActivity: this.recentActivity.slice(0, 50),
      updatedAt: new Date().toISOString(),
    };
    const tmp = `${this.stateFile}.tmp`;
    try {
      fs.writeFileSync(tmp, JSON.stringify(payload, null, 2), 'utf8');
      fs.renameSync(tmp, this.stateFile);
    } catch {
      // Best-effort persistence.
    }
  }

  private recordBandwidth(bytes: number, direction?: 'download' | 'upload'): void {
    if (bytes <= 0) return;
    const now = Date.now();
    this.totalBytesProcessed += bytes;
    this.recentBytes.push({ ts: now, bytes });
    this.recentBytes = this.recentBytes.filter((e) => now - e.ts <= 5_000);
    if (direction === 'download') {
      this.recentDownloadBytes.push({ ts: now, bytes });
      this.recentDownloadBytes = this.recentDownloadBytes.filter((e) => now - e.ts <= 5_000);
    } else if (direction === 'upload') {
      this.recentUploadBytes.push({ ts: now, bytes });
      this.recentUploadBytes = this.recentUploadBytes.filter((e) => now - e.ts <= 5_000);
    }
  }

  private computeWindowBps(entries: Array<{ ts: number; bytes: number }>): {
    bps: number;
    pruned: Array<{ ts: number; bytes: number }>;
  } {
    const now = Date.now();
    const pruned = entries.filter((e) => now - e.ts <= 5_000);
    if (pruned.length === 0) return { bps: 0, pruned };
    const sum = pruned.reduce((acc, e) => acc + e.bytes, 0);
    return { bps: Math.round(sum / 5), pruned };
  }

  private computeBytesPerSecond(): number {
    const res = this.computeWindowBps(this.recentBytes);
    this.recentBytes = res.pruned;
    return res.bps;
  }

  private computeTasksPerMinute(): number {
    const now = Date.now();
    const windowMs = 10 * 60_000;
    this.completedTimestamps = this.completedTimestamps.filter((ts) => now - ts <= windowMs);
    if (this.completedTimestamps.length === 0) return 0;
    const spanMin = Math.max(1, (now - this.completedTimestamps[0]) / 60_000);
    return Number((this.completedTimestamps.length / spanMin).toFixed(2));
  }

  registerSources(ownerUid: string, sources: Array<Omit<RegisteredSourceRecord, 'ownerUid'>>): number {
    let added = 0;
    for (const s of sources) {
      if (!s.id || !s.url || !/^https?:\/\//i.test(s.url)) continue;
      const key = this.jobKey(ownerUid, s.id);
      const existing = this.registeredSources.get(key);
      this.registeredSources.set(key, {
        ...existing,
        ...s,
        ownerUid,
      });
      added += 1;
    }
    if (added > 0) this.persistState();
    return added;
  }

  async detectTools(): Promise<{ ytdlp: string | null; ffmpeg: string | null; curl: string | null }> {
    const ytdlpBin = (process.env.YTDLP || '').trim() || 'yt-dlp';
    const ffmpegBin = (process.env.FFMPEG || '').trim() || 'ffmpeg';
    const [ytdlp, ffmpeg, curl] = await Promise.all([
      probeBinaryVersion(ytdlpBin, ['--version']),
      probeBinaryVersion(ffmpegBin, ['-version']),
      probeBinaryVersion('curl', ['--version']),
    ]);
    this.ytdlpVersion = ytdlp;
    this.ffmpegVersion = ffmpeg;
    this.curlVersion = curl;
    this.toolsProbed = true;
    return { ytdlp, ffmpeg, curl };
  }

  setEngineConfig(opts: { engineMode?: DownloadEngineMode; maxConcurrency?: number }): {
    engineMode: DownloadEngineMode;
    maxConcurrency: number;
  } {
    if (opts.engineMode && ['turbo', 'node_parallel', 'ytdlp', 'bilivault'].includes(opts.engineMode)) {
      this.engineMode = opts.engineMode;
      this.pushActivity('info', `Motor de descarga cambiado a "${opts.engineMode}".`);
    }
    if (opts.maxConcurrency !== undefined && Number.isFinite(opts.maxConcurrency)) {
      this.maxConcurrency = Math.max(1, Math.min(6, Math.round(opts.maxConcurrency)));
      this.pushActivity('info', `Concurrencia máxima ajustada a ${this.maxConcurrency} vídeo(s) simultáneos.`);
    }
    this.persistState();
    return { engineMode: this.engineMode, maxConcurrency: this.maxConcurrency };
  }

  getToolStatus() {
    return {
      ytdlp: this.ytdlpVersion,
      ffmpeg: this.ffmpegVersion,
      curl: this.curlVersion,
      engineMode: this.engineMode,
      maxConcurrency: this.maxConcurrency,
      toolsProbed: this.toolsProbed,
      downloadDir: this.downloadDir,
      diskUsedBytes: getDirectorySizeBytes(this.downloadDir),
      diskFreeBytes: getDiskFreeBytes(this.downloadDir),
      remoteBiliVaultConfigured: bilivaultConnector.hasCredentials(),
      driveOfflineConfigured: hasOfflineDriveCredentials(),
    };
  }

  private async resolveDriveToken(ownerUid: string, preferOffline = false): Promise<string | null> {
    if (preferOffline) {
      const offline = await getOfflineDriveAccessToken(true);
      if (offline) {
        this.driveTokensByUser.set(ownerUid, offline);
        return offline;
      }
    }
    const cached = this.driveTokensByUser.get(ownerUid);
    if (cached) return cached;
    if (hasOfflineDriveCredentials()) {
      const offline = await getOfflineDriveAccessToken();
      if (offline) {
        this.driveTokensByUser.set(ownerUid, offline);
        return offline;
      }
    }
    return null;
  }

  setUserDriveToken(ownerUid: string, token?: string): void {
    if (token && token.trim().length > 10) {
      this.driveTokensByUser.set(ownerUid, token.trim());
    }
  }

  getAutomationSnapshot(): AutomationSnapshot {
    const hasFailed = Array.from(this.jobs.values()).some((j) => j.status === 'FAILED_FINAL');
    let state: SchedulerState = 'paused';
    if (this.isCycleRunning || this.activeDownloads > 0 || this.activeUploads > 0 || this.status === 'running') {
      state = 'processing';
    } else if (this.sourceHealth && !this.sourceHealth.ok && this.automationEnabled) {
      state = 'error';
    } else if (this.automationEnabled) {
      state = hasFailed ? 'error' : 'active';
    } else {
      state = 'paused';
    }

    return {
      enabled: this.automationEnabled,
      state,
      intervalMinutes: this.scheduleIntervalMinutes,
      lastRunAt: this.lastRunAt,
      nextRunAt: this.automationEnabled ? this.nextRunAt : null,
      lastRunSummary: this.lastRunSummary,
      sourceHealth: this.sourceHealth,
      recentActivity: this.recentActivity.slice(0, 25),
    };
  }

  async checkSourceHealth(): Promise<SourceHealthResult> {
    const health = await bilivaultConnector.checkConnection();
    this.sourceHealth = health;
    return health;
  }

  setAutomationConfig(opts: { enabled?: boolean; intervalMinutes?: number }): AutomationSnapshot {
    if (opts.intervalMinutes !== undefined) {
      this.scheduleIntervalMinutes = Math.max(5, Math.min(10080, Math.round(opts.intervalMinutes)));
    }
    if (opts.enabled !== undefined) {
      this.automationEnabled = opts.enabled;
      if (opts.enabled) {
        this.nextRunAt = new Date(Date.now() + this.scheduleIntervalMinutes * 60_000).toISOString();
        this.pushActivity('info', `Automatización activada (frecuencia: cada ${this.scheduleIntervalMinutes} min).`);
      } else {
        this.nextRunAt = null;
        this.status = 'paused';
        this.pushActivity('warn', 'Automatización pausada por el usuario.');
      }
    } else if (this.automationEnabled) {
      this.nextRunAt = new Date(Date.now() + this.scheduleIntervalMinutes * 60_000).toISOString();
      this.pushActivity('info', `Frecuencia actualizada a cada ${this.scheduleIntervalMinutes} min.`);
    }
    this.persistState();
    return this.getAutomationSnapshot();
  }

  private async refreshDriveQuotaIfDue(ownerUid?: string): Promise<void> {
    if (Date.now() - this.lastQuotaCheckAtMs < 10 * 60_000) return;
    const targetUid = ownerUid || Array.from(this.driveTokensByUser.keys())[0];
    const token = targetUid ? await this.resolveDriveToken(targetUid) : hasOfflineDriveCredentials() ? await getOfflineDriveAccessToken() : null;
    if (!token) return;
    this.lastQuotaCheckAtMs = Date.now();
    try {
      this.driveQuota = await getDriveStorageQuota(token);
      if (this.driveQuota.availableBytes !== null && this.driveQuota.availableBytes < 100 * 1024 * 1024) {
        this.recordBreakerFailure(
          this.driveBreaker,
          'Google Drive',
          `Espacio insuficiente en Google Drive (${Math.round(this.driveQuota.availableBytes / (1024 * 1024))} MB disponibles).`,
          { immediateOpenMs: 15 * 60_000 },
        );
      }
    } catch {
      // Non-fatal quota probe
    }
  }

  private async scanRegisteredSources(ownerUid?: string): Promise<{ added: number; scanned: number }> {
    let added = 0;
    let scanned = 0;
    const sources = Array.from(this.registeredSources.values()).filter(
      (s) => !ownerUid || s.ownerUid === ownerUid,
    );
    for (const src of sources) {
      if (!this.canUseBreaker(this.sourceBreaker)) break;
      try {
        const res = await exploreSourceUrl(src.url, 500);
        scanned += 1;
        src.lastScannedAt = new Date().toISOString();
          const knownExternalIds = new Set(
            Array.from(this.jobs.values())
              .filter((j) => j.ownerUid === src.ownerUid)
              .map((j) => j.externalId.toLowerCase()),
          );
          const newItems = res.items.filter((item) => !knownExternalIds.has(item.externalId.toLowerCase()));
          if (newItems.length > 0) {
            const existingMaxOrder = Array.from(this.jobs.values())
              .filter((j) => j.ownerUid === src.ownerUid)
              .reduce((acc, j) => Math.max(acc, j.orderIndex || 0), 0);
            let nextOrder = existingMaxOrder;
            const itemsToEnqueue = newItems.map((item) => {
              nextOrder += 1;
              const organized = quickOrganizeVideoMetadata(item.originalTitle, item.description || '', item.category || '');
              const title = organized.normalizedTitle || item.originalTitle || item.externalId;
              return {
                videoId: `vid_${item.externalId.replace(/[^a-zA-Z0-9_-]/g, '_').slice(0, 120)}`,
                externalId: item.externalId,
                title,
                sourceUrl: item.sourceUrl,
                category: organized.category || item.category || 'Miscellaneous',
                subcategory: item.subcategory || organized.subcategory || '',
                filename: buildVideoFilename(nextOrder, title, item.externalId),
                orderIndex: nextOrder,
                rootFolderName: src.rootFolderName || DEFAULT_ROOT_FOLDER,
                rootFolderId: src.rootFolderId,
                maxRetries: src.maxRetries || 5,
              };
            });
            const out = this.enqueueJobs(src.ownerUid, itemsToEnqueue, { autoStart: false });
            added += out.enqueued;
          }
        this.recordBreakerSuccess(this.sourceBreaker, 'fuente');
      } catch (err) {
        this.recordBreakerFailure(
          this.sourceBreaker,
          'fuente',
          err instanceof Error ? err.message : String(err),
        );
      }
    }
    return { added, scanned };
  }

  async runAutomationCycle(ownerUid?: string, driveToken?: string): Promise<AutomationSnapshot> {
    if (this.isCycleRunning) {
      return this.getAutomationSnapshot();
    }
    this.isCycleRunning = true;
    this.lastSystemActivityAt = Date.now();
    if (ownerUid && driveToken) {
      this.setUserDriveToken(ownerUid, driveToken);
    }

    try {
      this.lastRunAt = new Date().toISOString();
      const health = await this.checkSourceHealth();
      await this.refreshDriveQuotaIfDue(ownerUid);
      const discovery = await this.scanRegisteredSources(ownerUid);
      const retried = this.retryRecoverableForCycle(ownerUid, driveToken);

      const queuedCount = Array.from(this.jobs.values()).filter(
        (j) => !ownerUid || j.ownerUid === ownerUid,
      ).filter(
        (j) =>
          j.status === 'PENDING' ||
          j.status === 'RETRY_PENDING' ||
          j.status === 'UPLOAD_PENDING' ||
          j.status === 'DOWNLOADED' ||
          j.status === 'UPLOADED',
      ).length;

      if (queuedCount > 0) {
        if (this.pauseAbortController.signal.aborted) {
          this.pauseAbortController = new AbortController();
        }
        this.status = 'running';
        void this.tick();
      }

      const sourceNote = discovery.scanned > 0 ? ` · ${discovery.added} nuevo(s) de ${discovery.scanned} fuente(s)` : '';
      const summary = health.ok
        ? `Fuente OK (${health.authenticated ? 'autenticada' : 'directa/pública'}) · ${queuedCount} en cola${sourceNote} · ${retried} reintento(s) lanzados.`
        : `Fuente con aviso (${health.message}) · ${queuedCount} en cola${sourceNote}.`;
      this.lastRunSummary = summary;
      this.pushActivity(health.ok ? 'success' : 'warn', summary);

      if (this.automationEnabled) {
        this.nextRunAt = new Date(Date.now() + this.scheduleIntervalMinutes * 60_000).toISOString();
      }
      this.persistState();
      return this.getAutomationSnapshot();
    } finally {
      this.isCycleRunning = false;
    }
  }

  private retryRecoverableForCycle(ownerUid?: string, driveToken?: string): number {
    if (ownerUid && driveToken) {
      this.setUserDriveToken(ownerUid, driveToken);
    }
    let retried = 0;
    const now = Date.now();
    for (const job of this.jobs.values()) {
      if (ownerUid && job.ownerUid !== ownerUid) continue;
      if (job.lockedBy || job.status === 'VERIFIED' || job.status === 'DOWNLOADING' || job.status === 'UPLOADING') {
        continue;
      }
      if (job.status === 'RETRY_PENDING' && (!job.nextRetryAt || job.nextRetryAt <= now)) {
        job.nextRetryAt = undefined;
        retried += 1;
      } else if (job.status === 'FAILED_FINAL' && classifyPipelineError(job.error || '') !== 'permanent' && job.retryPass < 3) {
        job.status = job.driveFileId
          ? 'UPLOADED'
          : job.tempFilePath && fs.existsSync(job.tempFilePath)
            ? 'UPLOAD_PENDING'
            : 'PENDING';
        job.nextRetryAt = undefined;
        job.error = undefined;
        job.errorPhase = undefined;
        job.updatedAt = new Date().toISOString();
        retried += 1;
      }
    }
    return retried;
  }

  startLoop(): void {
    if (this.tickTimer) return;
    this.tickTimer = setInterval(() => {
      void this.tick();
      if (this.automationEnabled && this.nextRunAt && !this.isCycleRunning) {
        const dueAt = new Date(this.nextRunAt).getTime();
        if (Number.isFinite(dueAt) && Date.now() >= dueAt) {
          void this.runAutomationCycle();
        }
      }
    }, 2000);
    this.tickTimer.unref?.();
  }

  enqueueJobs(
    ownerUid: string,
    items: Array<{
      videoId: string;
      externalId: string;
      title: string;
      sourceUrl: string;
      category: string;
      subcategory: string;
      filename?: string;
      orderIndex: number;
      rootFolderName?: string;
      rootFolderId?: string;
      maxRetries?: number;
      status?: VideoStatus;
    }>,
    options: { maxConcurrency?: number; autoStart?: boolean; driveToken?: string } = {},
  ): { enqueued: number; skipped: number } {
    if (options.driveToken) {
      this.setUserDriveToken(ownerUid, options.driveToken);
    }
    if (options.maxConcurrency) {
      this.maxConcurrency = Math.max(1, Math.min(6, Math.floor(options.maxConcurrency)));
    }

    let enqueued = 0;
    let skipped = 0;
    const now = new Date().toISOString();

    for (const item of items) {
      const key = this.jobKey(ownerUid, item.videoId);
      const existing = this.jobs.get(key);
      if (
        existing &&
        (existing.lockedBy ||
          existing.status === 'DOWNLOADING' ||
          existing.status === 'UPLOADING' ||
          existing.status === 'UPLOADED' ||
          existing.status === 'VERIFIED' ||
          Boolean(existing.driveFileId))
      ) {
        skipped += 1;
        continue;
      }

      // Deduplicate by externalId across the same user's queue (prevents duplicate Drive files)
      const sameExternalExisting = Array.from(this.jobs.values()).find(
        (j) =>
          j.ownerUid === ownerUid &&
          j.externalId.toLowerCase() === item.externalId.toLowerCase() &&
          (j.lockedBy ||
            j.status === 'VERIFIED' ||
            j.status === 'UPLOADED' ||
            j.status === 'UPLOADING' ||
            j.status === 'DOWNLOADING' ||
            Boolean(j.driveFileId)),
      );
      if (sameExternalExisting && sameExternalExisting.videoId !== item.videoId) {
        skipped += 1;
        continue;
      }

      const hasLocalReady = Boolean(existing?.tempFilePath && fs.existsSync(existing.tempFilePath));
      const record: WorkerJobRecord = {
        ownerUid,
        videoId: item.videoId,
        externalId: item.externalId,
        title: clampText(item.title, 260) || item.externalId,
        sourceUrl: item.sourceUrl,
        category: item.category || 'Miscellaneous',
        subcategory: item.subcategory || '',
        filename: existing?.filename || item.filename || buildVideoFilename(item.orderIndex, item.title, item.externalId),
        orderIndex: item.orderIndex,
        rootFolderName: item.rootFolderName || DEFAULT_ROOT_FOLDER,
        rootFolderId: item.rootFolderId,
        status: existing?.driveFileId ? 'UPLOADED' : hasLocalReady ? 'UPLOAD_PENDING' : item.status || 'PENDING',
        progressPct: existing?.driveFileId || hasLocalReady ? 100 : 0,
        bytesDownloaded: existing?.bytesDownloaded || 0,
        totalBytes: existing?.totalBytes || 0,
        retryCount: 0,
        retryPass: 0,
        maxRetries: Math.max(1, Math.min(8, item.maxRetries || 5)),
        tempFilePath: existing?.tempFilePath,
        driveFileId: existing?.driveFileId,
        driveFolderId: existing?.driveFolderId,
        driveFolderPath: existing?.driveFolderPath,
        driveWebViewLink: existing?.driveWebViewLink,
        verifiedAt: existing?.verifiedAt,
        updatedAt: now,
      };
      this.jobs.set(key, record);
      enqueued += 1;
    }

    if (options.autoStart !== false) {
      if (this.pauseAbortController.signal.aborted) {
        this.pauseAbortController = new AbortController();
      }
      this.status = 'running';
    }
    this.persistState();
    this.startLoop();
    void this.tick();
    return { enqueued, skipped };
  }

  pause(): void {
    this.status = 'paused';
    this.pauseAbortController.abort();
    this.pushActivity('warn', 'Cola pausada: progreso parcial guardado sin duplicar archivos.');
    this.persistState();
  }

  resume(ownerUid?: string, driveToken?: string): void {
    if (ownerUid && driveToken) {
      this.setUserDriveToken(ownerUid, driveToken);
    }
    if (this.pauseAbortController.signal.aborted) {
      this.pauseAbortController = new AbortController();
    }
    this.status = 'running';
    this.persistState();
    this.startLoop();
    void this.tick();
  }

  stopPending(ownerUid: string): number {
    this.status = 'stopping';
    this.pauseAbortController.abort();
    let removed = 0;
    for (const [key, job] of this.jobs) {
      if (job.ownerUid !== ownerUid) continue;
      if (job.lockedBy) continue;
      if (job.status === 'PENDING' || job.status === 'RETRY_PENDING' || job.status === 'UPLOAD_PENDING') {
        this.jobs.delete(key);
        removed += 1;
      }
    }
    this.status = this.activeDownloads + this.activeUploads > 0 ? 'paused' : 'idle';
    this.persistState();
    return removed;
  }

  retryFailed(ownerUid: string, driveToken?: string): number {
    if (driveToken) {
      this.setUserDriveToken(ownerUid, driveToken);
    }
    let retried = 0;
    for (const job of this.jobs.values()) {
      if (job.ownerUid !== ownerUid) continue;
      if (job.lockedBy || job.status === 'VERIFIED' || job.status === 'DOWNLOADING' || job.status === 'UPLOADING') {
        continue;
      }
      if (job.status === 'FAILED_FINAL' || job.status === 'RETRY_PENDING' || job.status === 'UPLOAD_PENDING') {
        if (job.driveFileId) {
          // Never re-upload a file that already has a Drive ID; verify it instead
          job.status = 'UPLOAD_PENDING';
        } else {
          job.status = job.tempFilePath && fs.existsSync(job.tempFilePath) ? 'UPLOAD_PENDING' : 'PENDING';
        }
        job.nextRetryAt = undefined;
        job.error = undefined;
        job.errorPhase = undefined;
        job.updatedAt = new Date().toISOString();
        retried += 1;
      }
    }
    if (retried > 0) {
      if (this.pauseAbortController.signal.aborted) {
        this.pauseAbortController = new AbortController();
      }
      this.status = 'running';
      this.persistState();
      this.startLoop();
      void this.tick();
    }
    return retried;
  }

  getSnapshot(ownerUid: string): WorkerRuntimeSnapshot {
    const now = Date.now();
    const userJobs = Array.from(this.jobs.values()).filter((j) => j.ownerUid === ownerUid);
    const queuedCount = userJobs.filter(
      (j) =>
        j.status === 'PENDING' ||
        j.status === 'RETRY_PENDING' ||
        j.status === 'UPLOAD_PENDING' ||
        j.status === 'DOWNLOADED' ||
        j.status === 'UPLOADED',
    ).length;

    const dlWin = this.computeWindowBps(this.recentDownloadBytes);
    this.recentDownloadBytes = dlWin.pruned;
    const ulWin = this.computeWindowBps(this.recentUploadBytes);
    this.recentUploadBytes = ulWin.pruned;

    const sourceCb = this.breakerSnapshot(this.sourceBreaker);
    const driveCb = this.breakerSnapshot(this.driveBreaker);

    let activeStuckCount = 0;
    let totalRetries = 0;
    const mappedJobs = userJobs
      .sort((a, b) => a.orderIndex - b.orderIndex)
      .slice(0, 500)
      .map((j) => {
        totalRetries += j.retryCount || 0;
        const tempReady = Boolean(j.tempFilePath && fs.existsSync(j.tempFilePath));
        const tempSize = tempReady && j.tempFilePath ? fs.statSync(j.tempFilePath).size : 0;
        const total = j.totalBytes || tempSize || 0;
        const isUploadPhase =
          j.status === 'UPLOAD_PENDING' ||
          j.status === 'UPLOADING' ||
          j.status === 'UPLOADED' ||
          j.status === 'VERIFIED';
        const isDone = j.status === 'VERIFIED';
        const dlPct = isDone || isUploadPhase || j.status === 'DOWNLOADED'
          ? 100
          : total > 0
            ? Math.min(99, Math.round((j.bytesDownloaded / total) * 100))
            : j.progressPct;
        const uploadedBytes = isDone ? total : Number(j.bytesUploaded || 0);
        const ulPct = isDone
          ? 100
          : j.status === 'UPLOADING' && total > 0
            ? Math.min(99, Math.round((uploadedBytes / total) * 100))
            : j.status === 'UPLOADED'
              ? 100
              : 0;

        const key = this.jobKey(j.ownerUid, j.videoId);
        const lastProgMs =
          this.jobLastProgressAt.get(key) ||
          (j.lastProgressAt ? Date.parse(j.lastProgressAt) : 0) ||
          (j.updatedAt ? Date.parse(j.updatedAt) : 0);
        const isActive = j.status === 'DOWNLOADING' || j.status === 'UPLOADING';
        const stalledSec = isActive && lastProgMs > 0 ? Math.max(0, Math.floor((now - lastProgMs) / 1000)) : 0;
        const isStuck = isActive && stalledSec >= Math.floor(this.watchdogTimeoutMs / 1000);
        if (isStuck) activeStuckCount += 1;

        return {
          videoId: j.videoId,
          title: j.title,
          status: j.status,
          progressPct: j.progressPct,
          downloadProgressPct: dlPct,
          uploadProgressPct: ulPct,
          bytesDownloaded: j.bytesDownloaded,
          bytesUploaded: uploadedBytes,
          totalBytes: total,
          retryCount: j.retryCount,
          retryPass: j.retryPass,
          error: j.error,
          errorPhase: j.errorPhase,
          tempFileReady: tempReady,
          tempFileSizeBytes: tempSize,
          driveFileId: j.driveFileId,
          driveWebViewLink: j.driveWebViewLink,
          driveFolderPath: j.driveFolderPath,
          lastProgressAt: lastProgMs > 0 ? new Date(lastProgMs).toISOString() : j.updatedAt,
          stalledSec,
          isStuck,
          updatedAt: j.updatedAt,
        };
      });

    let recoveryState: RecoveryState = 'healthy';
    if (sourceCb.state === 'open' || driveCb.state === 'open') {
      recoveryState = 'circuit_open';
    } else if (activeStuckCount > 0) {
      recoveryState = 'recovering';
    } else if (sourceCb.failures > 0 || driveCb.failures > 0 || userJobs.some((j) => j.status === 'RETRY_PENDING')) {
      recoveryState = 'degraded';
    }

    return {
      status: this.status,
      workerInstanceId: this.workerId,
      engineMode: this.engineMode,
      maxConcurrency: this.maxConcurrency,
      curlAvailable: Boolean(this.curlVersion),
      driveOfflineConfigured: hasOfflineDriveCredentials(),
      activeDownloads: this.activeDownloads,
      activeUploads: this.activeUploads,
      queuedCount,
      totalBytesProcessed: this.totalBytesProcessed,
      bytesPerSecond: this.computeBytesPerSecond(),
      downloadBytesPerSecond: dlWin.bps,
      uploadBytesPerSecond: ulWin.bps,
      lastProgressAt: this.lastGlobalProgressAt > 0 ? new Date(this.lastGlobalProgressAt).toISOString() : null,
      secondsSinceLastProgress:
        this.lastGlobalProgressAt > 0 ? Math.max(0, Math.floor((now - this.lastGlobalProgressAt) / 1000)) : null,
      tasksPerMinute: this.computeTasksPerMinute(),
      stuckTasksRecovered: this.stuckTasksRecovered,
      activeStuckCount,
      totalRetries,
      lastSystemActivityAt: new Date(this.lastSystemActivityAt).toISOString(),
      recoveryState,
      watchdogTimeoutSec: Math.round(this.watchdogTimeoutMs / 1000),
      registeredSourcesCount: this.registeredSources.size,
      isTickActive: this.isTickRunning,
      circuitBreakers: {
        source: sourceCb,
        drive: driveCb,
      },
      driveQuota: this.driveQuota,
      jobs: mappedJobs,
      updatedAt: new Date().toISOString(),
    };
  }

  private scheduleRetry(
    job: WorkerJobRecord,
    phase: string,
    errMessage: string,
    statusCode?: number,
  ): void {
    const cleanErr = redactSecrets(clampText(errMessage, 450));
    const kind = classifyPipelineError(cleanErr, statusCode);
    const key = this.jobKey(job.ownerUid, job.videoId);
    job.lockedBy = undefined;
    this.jobAbortControllers.delete(key);
    this.jobStartedAt.delete(key);
    job.error = cleanErr;
    job.errorPhase = phase;
    job.updatedAt = new Date().toISOString();
    this.lastSystemActivityAt = Date.now();

    if (kind === 'permanent') {
      job.status = 'FAILED_FINAL';
      job.nextRetryAt = undefined;
      this.pushActivity('error', `Error permanente en "${job.title}" (${phase}): ${cleanErr}`);
      this.persistState();
      return;
    }

    if (kind === 'quota') {
      if (phase === 'upload') {
        this.recordBreakerFailure(this.driveBreaker, 'Google Drive', cleanErr, {
          immediateOpenMs: 15 * 60_000,
        });
        job.status = job.driveFileId ? 'UPLOADED' : 'UPLOAD_PENDING';
        job.nextRetryAt = Date.now() + 15 * 60_000;
      } else {
        job.status = 'RETRY_PENDING';
        job.nextRetryAt = Date.now() + 5 * 60_000;
      }
      this.persistState();
      return;
    }

    if (phase === 'download' && (kind === 'temporary' || kind === 'stalled')) {
      this.recordBreakerFailure(this.sourceBreaker, 'fuente', cleanErr);
    } else if (phase === 'upload' && (kind === 'temporary' || kind === 'stalled')) {
      this.recordBreakerFailure(this.driveBreaker, 'Google Drive', cleanErr);
    }

    const schedule = computeRetrySchedule(job.retryCount, job.retryPass, job.maxRetries);
    job.retryCount += 1;
    job.retryPass = schedule.nextPass;

    if (schedule.shouldRetry) {
      job.status = 'RETRY_PENDING';
      job.nextRetryAt = Date.now() + schedule.delayMs;
    } else {
      job.status = 'FAILED_FINAL';
      job.nextRetryAt = undefined;
    }
    this.persistState();
  }

  /**
   * Autonomous watchdog sweep:
   * - Detects active DOWNLOADING/UPLOADING jobs with zero progress past watchdogTimeoutMs.
   * - Aborts ONLY the stalled job's AbortController (never disrupts healthy parallel jobs).
   * - Clears orphan locks and repairs inconsistent job states safely.
   */
  public runWatchdogSweep(now = Date.now(), overrideTimeoutMs?: number): number {
    const thresholdMs = overrideTimeoutMs ?? this.watchdogTimeoutMs;
    let recovered = 0;

    for (const [key, job] of this.jobs) {
      const extKey = this.externalKey(job.ownerUid, job.externalId);
      const isProcessing = job.status === 'DOWNLOADING' || job.status === 'UPLOADING';

      // Repair inconsistent upload states where temp file vanished without a Drive ID.
      if (
        (job.status === 'UPLOAD_PENDING' || job.status === 'DOWNLOADED') &&
        !job.lockedBy &&
        !job.driveFileId &&
        (!job.tempFilePath || !fs.existsSync(job.tempFilePath))
      ) {
        job.status = 'PENDING';
        job.error = 'Archivo temporal ausente: reencolado automáticamente para descarga.';
        job.errorPhase = 'system';
        job.updatedAt = new Date(now).toISOString();
        recovered += 1;
        this.stuckTasksRecovered += 1;
        continue;
      }

      if (!isProcessing && !job.lockedBy) continue;

      const controller = this.jobAbortControllers.get(key);
      const lastProgMs =
        this.jobLastProgressAt.get(key) ||
        this.jobStartedAt.get(key) ||
        (job.lastProgressAt ? Date.parse(job.lastProgressAt) : 0) ||
        (job.updatedAt ? Date.parse(job.updatedAt) : 0);

      // Case A: Orphan lock (marked locked/processing with no active controller running)
      if (!controller && now - lastProgMs > 15_000) {
        job.lockedBy = undefined;
        this.activeExternalIds.delete(extKey);
        this.jobStartedAt.delete(key);
        this.jobLastProgressAt.delete(key);
        if (job.status === 'UPLOADING') {
          job.status = job.driveFileId ? 'UPLOADED' : job.tempFilePath && fs.existsSync(job.tempFilePath) ? 'UPLOAD_PENDING' : 'PENDING';
        } else if (job.status === 'DOWNLOADING') {
          job.status = 'RETRY_PENDING';
          job.nextRetryAt = now + 5_000;
        }
        job.error = 'Watchdog: bloqueo huérfano liberado automáticamente.';
        job.errorPhase = 'watchdog';
        job.updatedAt = new Date(now).toISOString();
        this.stuckTasksRecovered += 1;
        recovered += 1;
        this.pushActivity('warn', `Watchdog liberó tarea huérfana "${job.title}".`);
        continue;
      }

      // Case B: Active job stalled with zero progress beyond watchdogTimeoutMs
      if (isProcessing && lastProgMs > 0 && now - lastProgMs > thresholdMs) {
        const stalledSec = Math.round((now - lastProgMs) / 1000);
        this.stuckTasksRecovered += 1;
        recovered += 1;
        const msg = `Watchdog: "${job.title}" bloqueada sin progreso durante ${stalledSec}s. Cancelando y reprogramando.`;
        this.pushActivity('warn', msg);
        if (controller && !controller.signal.aborted) {
          controller.abort(new Error(`Watchdog: tarea bloqueada sin progreso durante ${stalledSec}s.`));
        } else {
          job.lockedBy = undefined;
          this.activeExternalIds.delete(extKey);
          this.jobAbortControllers.delete(key);
          this.jobStartedAt.delete(key);
          this.jobLastProgressAt.delete(key);
          this.scheduleRetry(job, job.status === 'UPLOADING' ? 'upload' : 'download', msg);
        }
      }
    }

    if (recovered > 0) {
      this.persistState();
    }
    return recovered;
  }

  private async tick(): Promise<void> {
    if (this.isTickRunning) return;
    this.isTickRunning = true;
    try {
      const now = Date.now();
      // Always run watchdog sweep to recover stalled/orphaned locks and repair inconsistencies.
      this.runWatchdogSweep(now);

      if (this.status !== 'running') return;

      const candidates = Array.from(this.jobs.values()).sort((a, b) => a.orderIndex - b.orderIndex);

      // Phase 1: Upload ready local files (or verify already-uploaded driveFileId) to Google Drive in parallel
      if (this.canUseBreaker(this.driveBreaker)) {
        for (const job of candidates) {
          if (this.activeUploads >= Math.max(this.maxUploadConcurrency, this.maxConcurrency)) break;
          if (job.lockedBy) continue;
          const extKey = this.externalKey(job.ownerUid, job.externalId);
          if (this.activeExternalIds.has(extKey)) continue;

          if (job.status === 'UPLOAD_PENDING' || job.status === 'DOWNLOADED' || job.status === 'UPLOADED') {
            const token = await this.resolveDriveToken(job.ownerUid);
            if (!token) continue;
            if (!job.driveFileId && (!job.tempFilePath || !fs.existsSync(job.tempFilePath))) {
              job.status = 'PENDING';
              continue;
            }
            const jobKey = this.jobKey(job.ownerUid, job.videoId);
            const controller = new AbortController();
            const combinedSignal = AbortSignal.any([this.pauseAbortController.signal, controller.signal]);
            this.jobAbortControllers.set(jobKey, controller);
            this.jobStartedAt.set(jobKey, now);
            this.jobLastProgressAt.set(jobKey, now);
            job.lockedBy = this.workerId;
            job.lastProgressAt = new Date(now).toISOString();
            this.activeExternalIds.add(extKey);
            this.activeUploads += 1;
            void this.runUploadAndVerify(job, token, combinedSignal, controller.signal).finally(() => {
              this.jobAbortControllers.delete(jobKey);
              this.jobStartedAt.delete(jobKey);
              this.activeExternalIds.delete(extKey);
              this.activeUploads = Math.max(0, this.activeUploads - 1);
            });
          }
        }
      }

      // Phase 2: Start downloads for PENDING or due RETRY_PENDING jobs (prioritize new PENDING before retries)
      if (this.canUseBreaker(this.sourceBreaker)) {
        const downloadCandidates = [
          ...candidates.filter((j) => j.status === 'PENDING'),
          ...candidates.filter((j) => j.status === 'RETRY_PENDING' && (!j.nextRetryAt || j.nextRetryAt <= now)),
        ];
        for (const job of downloadCandidates) {
          if (this.activeDownloads >= this.maxConcurrency) break;
          if (job.lockedBy) continue;
          const extKey = this.externalKey(job.ownerUid, job.externalId);
          if (this.activeExternalIds.has(extKey)) continue;

          const jobKey = this.jobKey(job.ownerUid, job.videoId);
          const controller = new AbortController();
          const combinedSignal = AbortSignal.any([this.pauseAbortController.signal, controller.signal]);
          this.jobAbortControllers.set(jobKey, controller);
          this.jobStartedAt.set(jobKey, now);
          this.jobLastProgressAt.set(jobKey, now);
          job.lockedBy = this.workerId;
          job.lastProgressAt = new Date(now).toISOString();
          this.activeExternalIds.add(extKey);
          this.activeDownloads += 1;
          void this.runDownload(job, combinedSignal, controller.signal).finally(() => {
            this.jobAbortControllers.delete(jobKey);
            this.jobStartedAt.delete(jobKey);
            this.activeExternalIds.delete(extKey);
            this.activeDownloads = Math.max(0, this.activeDownloads - 1);
          });
        }
      }

      // Transition to idle when nothing left is queued or active
      const remaining = Array.from(this.jobs.values()).some(
        (j) =>
          j.status === 'PENDING' ||
          j.status === 'DOWNLOADING' ||
          j.status === 'DOWNLOADED' ||
          j.status === 'UPLOAD_PENDING' ||
          j.status === 'UPLOADING' ||
          j.status === 'UPLOADED' ||
          j.status === 'RETRY_PENDING',
      );
      if (!remaining && this.activeDownloads === 0 && this.activeUploads === 0) {
        this.status = 'idle';
        this.persistState();
      }
    } finally {
      this.isTickRunning = false;
    }
  }

  private async runDownload(
    job: WorkerJobRecord,
    signal: AbortSignal,
    watchdogSignal?: AbortSignal,
  ): Promise<void> {
    if (signal.aborted || this.status !== 'running') {
      job.lockedBy = undefined;
      return;
    }

    // Skip downloading completely if the file is already verified/present in Google Drive
    const driveToken = await this.resolveDriveToken(job.ownerUid);
    if (driveToken && job.externalId) {
      try {
        const existingInDrive = await findExistingVideoByExternalId(driveToken, job.externalId);
        if (existingInDrive && existingInDrive.id && !existingInDrive.trashed) {
          job.status = 'VERIFIED';
          job.driveFileId = existingInDrive.id;
          job.driveWebViewLink =
            existingInDrive.webViewLink || `https://drive.google.com/file/d/${existingInDrive.id}/view`;
          job.totalBytes = Number(existingInDrive.size || job.totalBytes || 0);
          job.progressPct = 100;
          job.verifiedAt = new Date().toISOString();
          job.error = undefined;
          job.errorPhase = undefined;
          job.lockedBy = undefined;
          this.pushActivity('info', `Omitido "${job.title}": ya existe en Google Drive.`);
          this.persistState();
          return;
        }
      } catch {
        // Non-blocking: proceed with download if Drive pre-check fails transiently.
      }
    }

    job.status = 'DOWNLOADING';
    job.error = undefined;
    job.errorPhase = undefined;
    job.updatedAt = new Date().toISOString();
    this.persistState();

    // Check free disk space (require at least 50 MB buffer)
    const freeBytes = getDiskFreeBytes(this.downloadDir);
    if (freeBytes !== null && freeBytes < 50 * 1024 * 1024) {
      this.scheduleRetry(job, 'download', 'Espacio temporal insuficiente (< 50 MB disponibles).');
      return;
    }

    const safeCheck = await validateSafeExternalUrl(job.sourceUrl, { allowHttp: true });
    if (!safeCheck.ok) {
      this.scheduleRetry(job, 'download', safeCheck.error);
      return;
    }

    const targetPath = resolveSafeChildPath(this.downloadDir, job.filename);
    if (!targetPath) {
      this.scheduleRetry(job, 'download', 'Nombre de archivo inseguro tras normalización.');
      return;
    }

    const parsed = new URL(safeCheck.url);
    const isDirectMedia = /\.(mp4|mov|webm|mkv)(\?|$)/i.test(parsed.pathname + parsed.search);
    const isBilibiliUrl = /(?:^|\.)(?:bilibili\.com|b23\.tv)$/i.test(parsed.hostname);

    try {
      if (isDirectMedia) {
        await this.downloadWithSelectedEngine(job, safeCheck.url, targetPath, {}, signal);
      } else {
        if (!this.toolsProbed) await this.detectTools();

        const useYtDlp = this.engineMode === 'ytdlp' && Boolean(this.ytdlpVersion);
        const useRemote = this.engineMode === 'bilivault';

        if (useYtDlp) {
          await this.downloadViaYtDlp(job, safeCheck.url, targetPath, signal);
        } else if (isBilibiliUrl) {
          if (useRemote && bilivaultConnector.hasCredentials() && Date.now() >= this.remoteAuthFailedUntil) {
            try {
              this.pushActivity('info', `Delegando descarga de "${job.title}" al conector remoto de BiliVault.`);
              await bilivaultConnector.downloadMedia({
                sourceUrl: safeCheck.url,
                targetPath,
                externalId: job.externalId,
                signal,
                onProgress: (pct, bytes, total) => {
                  const delta = Math.max(0, bytes - job.bytesDownloaded);
                  job.progressPct = pct;
                  if (bytes > 0) job.bytesDownloaded = bytes;
                  if (total > 0) job.totalBytes = total;
                  this.markJobProgress(job, delta, 'download');
                },
              });
            } catch (remoteErr) {
              if (this.isAbortError(remoteErr) || signal.aborted) throw remoteErr;
              const remoteMsg = remoteErr instanceof Error ? remoteErr.message : String(remoteErr);
              const isAuthReject = /HTTP 40[13]/.test(remoteMsg) || /Authentication required/i.test(remoteMsg);
              if (isAuthReject) {
                this.remoteAuthFailedUntil = Date.now() + 10 * 60 * 1000;
                this.pushActivity(
                  'warn',
                  `BiliVault devolvió 401: cambiando a motor Turbo (curl HTTP/2 8×) directo de Bilibili.`,
                );
                await this.downloadViaBilibiliDirect(job, safeCheck.url, targetPath, signal);
              } else {
                throw remoteErr;
              }
            }
          } else {
            const label =
              this.engineMode === 'turbo' && this.curlVersion
                ? 'Turbo curl HTTP/2 8×'
                : 'Node 8×';
            this.pushActivity('info', `Descarga ${label} de "${job.title}" desde Bilibili.`);
            await this.downloadViaBilibiliDirect(job, safeCheck.url, targetPath, signal);
          }
        } else if (this.ytdlpVersion) {
          await this.downloadViaYtDlp(job, safeCheck.url, targetPath, signal);
        } else if (bilivaultConnector.hasCredentials()) {
          await bilivaultConnector.downloadMedia({
            sourceUrl: safeCheck.url,
            targetPath,
            externalId: job.externalId,
            signal,
            onProgress: (pct, bytes, total) => {
              const delta = Math.max(0, bytes - job.bytesDownloaded);
              job.progressPct = pct;
              if (bytes > 0) job.bytesDownloaded = bytes;
              if (total > 0) job.totalBytes = total;
              this.markJobProgress(job, delta, 'download');
            },
          });
        } else {
          throw new Error(
            'Ni yt-dlp local ni las credenciales remotas de BiliVault (BILIVAULT_USERNAME / BILIVAULT_PASSWORD) están configuradas.',
          );
        }
      }

      if (signal.aborted) {
        if (watchdogSignal?.aborted) {
          this.scheduleRetry(
            job,
            'download',
            watchdogSignal.reason instanceof Error ? watchdogSignal.reason.message : 'Watchdog canceló descarga bloqueada.',
          );
          return;
        }
        job.status = 'PENDING';
        job.lockedBy = undefined;
        job.updatedAt = new Date().toISOString();
        this.persistState();
        return;
      }

      const stat = fs.statSync(targetPath);
      if (stat.size <= 0) {
        throw new Error('La descarga finalizó con un archivo vacío (0 bytes).');
      }

      job.tempFilePath = targetPath;
      job.bytesDownloaded = stat.size;
      job.totalBytes = stat.size;
      job.progressPct = 100;
      job.downloadedAt = new Date().toISOString();
      job.status = 'UPLOAD_PENDING';
      job.lockedBy = undefined;
      this.markJobProgress(job);
      this.recordBreakerSuccess(this.sourceBreaker, 'fuente');
      this.persistState();
    } catch (err) {
      if (watchdogSignal?.aborted) {
        this.scheduleRetry(
          job,
          'download',
          watchdogSignal.reason instanceof Error ? watchdogSignal.reason.message : 'Watchdog canceló descarga bloqueada.',
        );
        return;
      }
      if (this.isAbortError(err) || signal.aborted) {
        // Clean pause: keep .part + .part.meta chunks for instant resume, do NOT consume retries
        job.status = 'PENDING';
        job.error = undefined;
        job.errorPhase = undefined;
        job.lockedBy = undefined;
        job.updatedAt = new Date().toISOString();
        this.persistState();
        return;
      }
      this.scheduleRetry(
        job,
        'download',
        err instanceof Error ? err.message : 'Error durante descarga.',
        (err as { statusCode?: number }).statusCode,
      );
    }
  }

  /**
   * Dispatch media stream download to the fastest configured engine:
   * - turbo (default): curl --http2 --parallel --parallel-max 8 in 2 MiB waves (~5.34 MB/s cold)
   *   with automatic fallback to Node 8x parallel Range downloader.
   * - node_parallel: Node fetch 8x parallel 1 MiB Range downloader.
   */
  private async downloadWithSelectedEngine(
    job: WorkerJobRecord,
    url: string,
    targetPath: string,
    extraHeaders: Record<string, string>,
    signal: AbortSignal,
    expectedSize = 0,
  ): Promise<void> {
    if (!this.toolsProbed) await this.detectTools();
    if (this.engineMode !== 'node_parallel' && this.curlVersion) {
      try {
        await this.downloadViaCurlTurbo(job, url, targetPath, extraHeaders, signal, expectedSize);
        return;
      } catch (err) {
        if (this.isAbortError(err) || signal.aborted) throw err;
        this.pushActivity(
          'warn',
          `Turbo curl falló en "${job.title}", usando respaldo Node 8×: ${err instanceof Error ? err.message : String(err)}`,
        );
      }
    }
    await this.downloadSegmentedOrDirect(job, url, targetPath, extraHeaders, signal, expectedSize);
  }

  /**
   * Fastest single-video engine benchmarked in this container:
   * Uses `curl --http2 --parallel --parallel-max 8 --config -` over stdin (avoids the curl `--` bug
   * that breaks subsequent `--next` legs and avoids CLI arg-length limits).
   * Streams 16 × 2 MiB (32 MiB) sliding waves so all 8 HTTP/2 slots stay saturated (~3.85–5.34 MB/s cold).
   * Writes into exact offsets of .part with a persistent .part.meta bitmap for instant pause/resume.
   */
  private async downloadViaCurlTurbo(
    job: WorkerJobRecord,
    url: string,
    targetPath: string,
    extraHeaders: Record<string, string>,
    signal: AbortSignal,
    expectedSize = 0,
  ): Promise<void> {
    if (!/^https?:\/\//i.test(url)) {
      throw new Error('URL de descarga inválida.');
    }

    const partialPath = `${targetPath}.part`;
    const metaPath = `${targetPath}.part.meta`;
    const chunkSize = 2 * 1024 * 1024; // 2 MiB (benchmarked optimal for Akamai HTTP/2 parallel)
    const parallelMax = 8;
    const waveSize = 16; // Keep all 8 slots saturated across a 32 MiB sliding batch

    // Probe Range support and exact total size
    let totalBytes = expectedSize;
    let supportsRange = false;
    try {
      const probeRes = await fetch(url, {
        method: 'GET',
        headers: { ...extraHeaders, Range: 'bytes=0-0' },
        signal: AbortSignal.any([signal, AbortSignal.timeout(12_000)]),
      });
      if (probeRes.status === 206) {
        supportsRange = true;
        const cr = probeRes.headers.get('content-range') || '';
        const match = cr.match(/\/(\d+)$/);
        if (match) totalBytes = Number(match[1]);
      } else if (probeRes.ok) {
        totalBytes = Number(probeRes.headers.get('content-length') || totalBytes || 0);
      }
      await probeRes.body?.cancel().catch(() => {});
    } catch (err) {
      if (this.isAbortError(err) || signal.aborted) throw err;
    }

    if (!supportsRange || totalBytes < 4 * 1024 * 1024) {
      await this.downloadDirectStream(job, url, targetPath, extraHeaders, signal);
      return;
    }

    const totalChunks = Math.ceil(totalBytes / chunkSize);
    const completed = new Set<number>();

    if (fs.existsSync(metaPath) && fs.existsSync(partialPath)) {
      try {
        const meta = JSON.parse(fs.readFileSync(metaPath, 'utf8')) as {
          totalBytes?: number;
          chunkSize?: number;
          completed?: number[];
        };
        if (meta.totalBytes === totalBytes && meta.chunkSize === chunkSize && Array.isArray(meta.completed)) {
          for (const idx of meta.completed) {
            if (Number.isInteger(idx) && idx >= 0 && idx < totalChunks) completed.add(idx);
          }
        }
      } catch {
        // corrupt bitmap -> start fresh
      }
    }

    const persistMeta = () => {
      try {
        fs.writeFileSync(
          metaPath,
          JSON.stringify({ totalBytes, chunkSize, completed: Array.from(completed) }),
          'utf8',
        );
      } catch {
        // best effort
      }
    };

    const escapeCurlCfg = (val: string) => val.replace(/\\/g, '/').replace(/[\r\n"]/g, '');

    const fd = fs.openSync(partialPath, completed.size > 0 && fs.existsSync(partialPath) ? 'r+' : 'w+');
    let downloadedBytes = 0;
    for (const idx of completed) {
      const start = idx * chunkSize;
      const end = Math.min(totalBytes - 1, start + chunkSize - 1);
      downloadedBytes += end - start + 1;
    }
    job.totalBytes = totalBytes;
    job.bytesDownloaded = downloadedBytes;
    job.progressPct = totalBytes > 0 ? Math.min(99, Math.round((downloadedBytes / totalBytes) * 100)) : 0;

    const waveDir = fs.mkdtempSync(path.join(this.downloadDir, '.curlwave-'));
    const pendingChunks: number[] = [];
    for (let i = 0; i < totalChunks; i += 1) {
      if (!completed.has(i)) pendingChunks.push(i);
    }

    try {
      const safeHeaderLines = Object.entries(extraHeaders).map(
        ([k, v]) => `header = "${escapeCurlCfg(`${k}: ${v}`)}"`,
      );
      const safeUrl = escapeCurlCfg(url);

      for (let i = 0; i < pendingChunks.length; i += waveSize) {
        if (signal.aborted) {
          persistMeta();
          const abortErr = new Error('Descarga pausada por el usuario.');
          abortErr.name = 'AbortError';
          throw abortErr;
        }

        const wave = pendingChunks.slice(i, i + waveSize);
        const waveFiles: Array<{ chunkIdx: number; start: number; expectedLen: number; file: string }> = [];
        const cfgBlocks: string[] = [];

        wave.forEach((chunkIdx, pos) => {
          const start = chunkIdx * chunkSize;
          const end = Math.min(totalBytes - 1, start + chunkSize - 1);
          const expectedLen = end - start + 1;
          const file = path.join(waveDir, `c_${chunkIdx}.bin`);
          waveFiles.push({ chunkIdx, start, expectedLen, file });
          const block = [
            pos > 0 ? 'next' : '',
            `url = "${safeUrl}"`,
            `range = "${start}-${end}"`,
            `output = "${escapeCurlCfg(file)}"`,
            ...safeHeaderLines,
          ].filter(Boolean);
          cfgBlocks.push(block.join('\n'));
        });

        const cfgPayload = `${cfgBlocks.join('\n')}\n`;
        const args = [
          '--silent',
          '--show-error',
          '--location',
          '--http2',
          '--parallel',
          '--parallel-immediate',
          '--parallel-max',
          String(Math.min(parallelMax, wave.length)),
          '--retry',
          '3',
          '--retry-delay',
          '1',
          '--connect-timeout',
          '15',
          '--speed-limit',
          '1024',
          '--speed-time',
          '25',
          '--max-time',
          '90',
          '--config',
          '-',
        ];

        // Poll partial chunk sizes every 500ms so UI shows real live MB/s and updates watchdog heartbeat
        let lastObservedWaveBytes = 0;
        const pollTimer = setInterval(() => {
          let currentWaveBytes = 0;
          for (const wf of waveFiles) {
            try {
              if (fs.existsSync(wf.file)) {
                currentWaveBytes += fs.statSync(wf.file).size;
              }
            } catch {
              // ignore transient stat error
            }
          }
          const delta = currentWaveBytes - lastObservedWaveBytes;
          if (delta > 0) {
            lastObservedWaveBytes = currentWaveBytes;
            const approxTotal = Math.min(totalBytes, downloadedBytes + currentWaveBytes);
            job.bytesDownloaded = approxTotal;
            job.progressPct = Math.min(99, Math.round((approxTotal / totalBytes) * 100));
            this.markJobProgress(job, delta, 'download');
          }
        }, 500);

        try {
          await new Promise<void>((resolve, reject) => {
            let stderr = '';
            const child = spawn('curl', args, { shell: false, stdio: ['pipe', 'ignore', 'pipe'] });
            const onAbort = () => {
              try {
                child.kill('SIGTERM');
              } catch {
                // ignore
              }
            };
            signal.addEventListener('abort', onAbort, { once: true });

            child.stderr.on('data', (chunk: Buffer) => {
              if (stderr.length < 2048) stderr += chunk.toString('utf8');
            });
            child.on('error', (err) => {
              signal.removeEventListener('abort', onAbort);
              reject(err);
            });
            child.on('close', (code) => {
              signal.removeEventListener('abort', onAbort);
              if (signal.aborted) {
                const abortErr = new Error('Descarga pausada por el usuario.');
                abortErr.name = 'AbortError';
                reject(abortErr);
                return;
              }
              if (code !== 0) {
                reject(new Error(stderr.trim().split(/\r?\n/).pop() || `curl salió con código ${code}.`));
                return;
              }
              resolve();
            });

            child.stdin.on('error', () => {
              // ignore EPIPE if aborted early
            });
            child.stdin.write(cfgPayload, 'utf8');
            child.stdin.end();
          });
        } finally {
          clearInterval(pollTimer);
        }

        // Assemble verified chunks from this wave into .part at exact offsets
        let assembledWaveBytes = 0;
        for (const wf of waveFiles) {
          if (!fs.existsSync(wf.file)) {
            throw new Error(`Falta bloque ${wf.chunkIdx} tras ola curl.`);
          }
          const buf = fs.readFileSync(wf.file);
          fs.unlinkSync(wf.file);
          if (buf.length < wf.expectedLen) {
            throw new Error(`Bloque ${wf.chunkIdx} incompleto (${buf.length}/${wf.expectedLen}).`);
          }
          const exact = buf.length === wf.expectedLen ? buf : buf.subarray(0, wf.expectedLen);
          await new Promise<void>((resolve, reject) => {
            fs.write(fd, exact, 0, exact.length, wf.start, (err) => {
              if (err) reject(err);
              else resolve();
            });
          });
          completed.add(wf.chunkIdx);
          downloadedBytes += wf.expectedLen;
          assembledWaveBytes += wf.expectedLen;
        }
        const remainingDelta = assembledWaveBytes - lastObservedWaveBytes;
        if (remainingDelta > 0) {
          this.recordBandwidth(remainingDelta, 'download');
        }

        job.bytesDownloaded = downloadedBytes;
        job.progressPct = Math.min(99, Math.round((downloadedBytes / totalBytes) * 100));
        this.markJobProgress(job);
        persistMeta();
      }
    } finally {
      fs.closeSync(fd);
      try {
        fs.rmSync(waveDir, { recursive: true, force: true });
      } catch {
        // ignore temp cleanup failure
      }
    }

    if (signal.aborted) {
      const abortErr = new Error('Descarga pausada por el usuario.');
      abortErr.name = 'AbortError';
      throw abortErr;
    }
    if (completed.size < totalChunks) {
      throw new Error(`Descarga Turbo incompleta (${completed.size}/${totalChunks} bloques).`);
    }

    fs.renameSync(partialPath, targetPath);
    try {
      if (fs.existsSync(metaPath)) fs.unlinkSync(metaPath);
    } catch {
      // ignore cleanup warning
    }
  }

  /**
   * High-speed 8x parallel HTTP Range downloader with persistent chunk bitmap (.part.meta)
   * so pausing mid-download resumes cleanly without losing progress or corrupting the file.
   */
  private async downloadSegmentedOrDirect(
    job: WorkerJobRecord,
    url: string,
    targetPath: string,
    extraHeaders: Record<string, string>,
    signal: AbortSignal,
    expectedSize = 0,
  ): Promise<void> {
    const partialPath = `${targetPath}.part`;
    const metaPath = `${targetPath}.part.meta`;
    const chunkSize = 1 * 1024 * 1024; // 1 MiB (benchmarked ~8.9 MB/s vs 0.8 MB/s single stream on Bilibili Akamai CDN)
    const parallelWorkers = 8;

    // Probe Range support and exact total file size
    let totalBytes = expectedSize;
    let supportsRange = false;
    try {
      const probeRes = await fetch(url, {
        method: 'GET',
        headers: { ...extraHeaders, Range: 'bytes=0-0' },
        signal: AbortSignal.any([signal, AbortSignal.timeout(12_000)]),
      });
      if (probeRes.status === 206) {
        supportsRange = true;
        const cr = probeRes.headers.get('content-range') || '';
        const match = cr.match(/\/(\d+)$/);
        if (match) totalBytes = Number(match[1]);
      } else if (probeRes.ok) {
        totalBytes = Number(probeRes.headers.get('content-length') || totalBytes || 0);
      }
      await probeRes.body?.cancel().catch(() => {});
    } catch (err) {
      if (this.isAbortError(err) || signal.aborted) throw err;
    }

    if (!supportsRange || totalBytes < 4 * 1024 * 1024) {
      await this.downloadDirectStream(job, url, targetPath, extraHeaders, signal);
      return;
    }

    const totalChunks = Math.ceil(totalBytes / chunkSize);
    const completed = new Set<number>();

    // Resume from existing bitmap if it matches exact file & chunk size
    if (fs.existsSync(metaPath) && fs.existsSync(partialPath)) {
      try {
        const meta = JSON.parse(fs.readFileSync(metaPath, 'utf8')) as {
          totalBytes?: number;
          chunkSize?: number;
          completed?: number[];
        };
        if (meta.totalBytes === totalBytes && meta.chunkSize === chunkSize && Array.isArray(meta.completed)) {
          for (const idx of meta.completed) {
            if (Number.isInteger(idx) && idx >= 0 && idx < totalChunks) completed.add(idx);
          }
        }
      } catch {
        // corrupt metadata -> start fresh
      }
    }

    const fd = fs.openSync(partialPath, completed.size > 0 && fs.existsSync(partialPath) ? 'r+' : 'w+');
    let downloadedBytes = 0;
    for (const idx of completed) {
      const start = idx * chunkSize;
      const end = Math.min(totalBytes - 1, start + chunkSize - 1);
      downloadedBytes += end - start + 1;
    }
    job.totalBytes = totalBytes;
    job.bytesDownloaded = downloadedBytes;
    job.progressPct = totalBytes > 0 ? Math.min(99, Math.round((downloadedBytes / totalBytes) * 100)) : 0;

    const persistMeta = () => {
      try {
        fs.writeFileSync(
          metaPath,
          JSON.stringify({ totalBytes, chunkSize, completed: Array.from(completed) }),
          'utf8',
        );
      } catch {
        // best effort
      }
    };

    const pendingChunks: number[] = [];
    for (let i = 0; i < totalChunks; i += 1) {
      if (!completed.has(i)) pendingChunks.push(i);
    }

    let cursor = 0;
    let sinceSave = 0;
    let fatalError: Error | null = null;

    const writeAt = (buf: Buffer, pos: number) =>
      new Promise<void>((resolve, reject) => {
        fs.write(fd, buf, 0, buf.length, pos, (err) => {
          if (err) reject(err);
          else resolve();
        });
      });

    const downloadOneChunk = async (chunkIdx: number) => {
      const start = chunkIdx * chunkSize;
      const end = Math.min(totalBytes - 1, start + chunkSize - 1);
      const expectedLen = end - start + 1;

      for (let attempt = 1; attempt <= 4; attempt += 1) {
        if (signal.aborted || fatalError) return;
        try {
          const res = await fetch(url, {
            method: 'GET',
            headers: {
              ...extraHeaders,
              Range: `bytes=${start}-${end}`,
            },
            signal: AbortSignal.any([signal, AbortSignal.timeout(45_000)]),
          });
          if (res.status !== 206 && res.status !== 200) {
            throw new Error(`Chunk ${chunkIdx} HTTP ${res.status}`);
          }
          const ab = await res.arrayBuffer();
          const buf = Buffer.from(ab);
          if (buf.length < expectedLen) {
            throw new Error(`Chunk ${chunkIdx} incompleto (${buf.length}/${expectedLen})`);
          }
          await writeAt(buf.length === expectedLen ? buf : buf.subarray(0, expectedLen), start);
          completed.add(chunkIdx);
          downloadedBytes += expectedLen;
          job.bytesDownloaded = downloadedBytes;
          job.progressPct = Math.min(99, Math.round((downloadedBytes / totalBytes) * 100));
          this.markJobProgress(job, expectedLen, 'download');
          sinceSave += 1;
          if (sinceSave >= 8) {
            sinceSave = 0;
            persistMeta();
          }
          return;
        } catch (err) {
          if (this.isAbortError(err) || signal.aborted) {
            persistMeta();
            throw err;
          }
          if (attempt === 4) {
            throw err instanceof Error ? err : new Error(String(err));
          }
          await new Promise((r) => setTimeout(r, 400 * attempt));
        }
      }
    };

    try {
      const workerCount = Math.min(parallelWorkers, pendingChunks.length);
      await Promise.all(
        Array.from({ length: workerCount }, async () => {
          while (!fatalError && !signal.aborted) {
            const idx = cursor;
            cursor += 1;
            if (idx >= pendingChunks.length) break;
            try {
              await downloadOneChunk(pendingChunks[idx]);
            } catch (err) {
              fatalError = err instanceof Error ? err : new Error(String(err));
              persistMeta();
              break;
            }
          }
        }),
      );
      persistMeta();
    } finally {
      fs.closeSync(fd);
    }

    if (signal.aborted) {
      const abortErr = new Error('Descarga pausada por el usuario.');
      abortErr.name = 'AbortError';
      throw abortErr;
    }
    if (fatalError) {
      throw fatalError;
    }
    if (completed.size < totalChunks) {
      throw new Error(`Descarga incompleta (${completed.size}/${totalChunks} bloques).`);
    }

    fs.renameSync(partialPath, targetPath);
    try {
      if (fs.existsSync(metaPath)) fs.unlinkSync(metaPath);
    } catch {
      // ignore cleanup warning
    }
  }

  private async downloadDirectStream(
    job: WorkerJobRecord,
    url: string,
    targetPath: string,
    extraHeaders: Record<string, string> = {},
    signal?: AbortSignal,
  ): Promise<void> {
    const partialPath = `${targetPath}.part`;
    let existingBytes = 0;
    if (fs.existsSync(partialPath)) {
      existingBytes = fs.statSync(partialPath).size;
    }

    const headers: Record<string, string> = { ...extraHeaders };
    if (existingBytes > 0) {
      headers.Range = `bytes=${existingBytes}-`;
    }

    const buildSignal = () =>
      signal ? AbortSignal.any([signal, AbortSignal.timeout(15 * 60 * 1000)]) : AbortSignal.timeout(15 * 60 * 1000);

    let res = await fetch(url, {
      method: 'GET',
      headers,
      signal: buildSignal(),
    });

    if (res.status === 416 && existingBytes > 0) {
      try {
        fs.unlinkSync(partialPath);
      } catch {
        // ignore
      }
      existingBytes = 0;
      delete headers.Range;
      res = await fetch(url, {
        method: 'GET',
        headers,
        signal: buildSignal(),
      });
    }

    if (!res.ok && res.status !== 206) {
      throw new Error(`Servidor de origen respondió HTTP ${res.status}.`);
    }

    const isResume = res.status === 206 && existingBytes > 0;
    const contentLength = Number(res.headers.get('content-length') || 0);
    job.totalBytes = isResume ? existingBytes + contentLength : contentLength;
    job.bytesDownloaded = isResume ? existingBytes : 0;

    if (!res.body) {
      throw new Error('La respuesta no contiene stream binario.');
    }

    const writeStream = fs.createWriteStream(partialPath, { flags: isResume ? 'a' : 'w' });
    const readable = Readable.fromWeb(res.body as unknown as import('node:stream/web').ReadableStream);

    await new Promise<void>((resolve, reject) => {
      let idleTimer: NodeJS.Timeout | null = null;
      const resetIdle = () => {
        if (idleTimer) clearTimeout(idleTimer);
        idleTimer = setTimeout(() => {
          const stallErr = new Error('Watchdog: stream directo sin progreso.');
          readable.destroy(stallErr);
          writeStream.destroy();
        }, Math.min(this.watchdogTimeoutMs, 60_000));
      };
      const clearIdle = () => {
        if (idleTimer) clearTimeout(idleTimer);
      };
      resetIdle();
      readable.on('data', (chunk: Buffer) => {
        resetIdle();
        job.bytesDownloaded += chunk.length;
        if (job.totalBytes > 0) {
          job.progressPct = Math.min(99, Math.round((job.bytesDownloaded / job.totalBytes) * 100));
        }
        this.markJobProgress(job, chunk.length, 'download');
      });
      readable.on('error', (err) => {
        clearIdle();
        reject(err);
      });
      writeStream.on('error', (err) => {
        clearIdle();
        reject(err);
      });
      writeStream.on('finish', () => {
        clearIdle();
        resolve();
      });
      readable.pipe(writeStream);
    });

    fs.renameSync(partialPath, targetPath);
  }

  private async downloadViaBilibiliDirect(
    job: WorkerJobRecord,
    sourceUrl: string,
    targetPath: string,
    signal: AbortSignal,
  ): Promise<void> {
    const bvidMatch = sourceUrl.match(/(BV[0-9A-Za-z]+)/i);
    if (!bvidMatch) {
      throw new Error('No se encontró un identificador BV válido en el enlace de Bilibili.');
    }
    const bvid = bvidMatch[1];
    const partMatch = sourceUrl.match(/[?&]p=(\d+)/i);
    const partNum = partMatch ? Math.max(1, Number.parseInt(partMatch[1], 10) || 1) : 1;

    const headers: Record<string, string> = {
      'User-Agent':
        'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36',
      Referer: `https://www.bilibili.com/video/${bvid}/`,
    };

    const viewRes = await fetch(`https://api.bilibili.com/x/web-interface/view?bvid=${encodeURIComponent(bvid)}`, {
      headers,
      signal: AbortSignal.any([signal, AbortSignal.timeout(15_000)]),
    });
    if (!viewRes.ok) {
      throw new Error(`Bilibili /view respondió HTTP ${viewRes.status}.`);
    }
    const viewData = (await viewRes.json()) as {
      code?: number;
      message?: string;
      data?: { cid?: number; pages?: Array<{ page?: number; cid?: number }> };
    };
    if (viewData.code !== 0 || !viewData.data) {
      throw new Error(`No se pudo resolver el vídeo ${bvid}: ${viewData.message || `código ${viewData.code}`}.`);
    }

    const pageEntry = viewData.data.pages?.find((p) => Number(p.page) === partNum);
    const cid = pageEntry?.cid || viewData.data.cid;
    if (!cid) {
      throw new Error(`No se encontró CID para ${bvid} (parte ${partNum}).`);
    }

    const playUrl = new URL('https://api.bilibili.com/x/player/playurl');
    playUrl.searchParams.set('bvid', bvid);
    playUrl.searchParams.set('cid', String(cid));
    playUrl.searchParams.set('qn', '80');
    playUrl.searchParams.set('fnval', '1');
    playUrl.searchParams.set('platform', 'html5');
    playUrl.searchParams.set('high_quality', '1');

    const playRes = await fetch(playUrl.toString(), {
      headers,
      signal: AbortSignal.any([signal, AbortSignal.timeout(15_000)]),
    });
    if (!playRes.ok) {
      throw new Error(`Bilibili /playurl respondió HTTP ${playRes.status}.`);
    }
    const playData = (await playRes.json()) as {
      code?: number;
      message?: string;
      data?: { durl?: Array<{ url?: string; backup_url?: string[]; size?: number }> };
    };
    if (playData.code !== 0 || !playData.data?.durl?.length) {
      throw new Error(`No hay stream MP4 público disponible para ${bvid}: ${playData.message || `código ${playData.code}`}.`);
    }

    const first = playData.data.durl[0];
    const baseCandidates = [first.url, ...(Array.isArray(first.backup_url) ? first.backup_url : [])].filter(
      (u): u is string => typeof u === 'string' && /^https?:\/\//i.test(u),
    );
    // Add verified alternate Bilibili mirror host for resilience when primary edge throttles
    const candidates: string[] = [...baseCandidates];
    for (const u of baseCandidates) {
      try {
        const parsed = new URL(u);
        if (parsed.hostname.includes('akamaized.net')) {
          const mirror = new URL(u);
          mirror.hostname = 'upos-sz-estgoss.bilivideo.com';
          if (!candidates.includes(mirror.toString())) {
            candidates.push(mirror.toString());
          }
        }
      } catch {
        // ignore malformed candidate
      }
    }
    if (candidates.length === 0) {
      throw new Error(`Bilibili no devolvió URL de descarga directa para ${bvid}.`);
    }

    let lastErr: Error | null = null;
    for (const candidate of candidates) {
      const safeStream = await validateSafeExternalUrl(candidate, { allowHttp: true });
      if (!safeStream.ok) {
        lastErr = new Error(safeStream.error);
        continue;
      }
      try {
        await this.downloadWithSelectedEngine(
          job,
          safeStream.url,
          targetPath,
          headers,
          signal,
          Number(first.size || 0),
        );
        return;
      } catch (err) {
        if (this.isAbortError(err) || signal.aborted) throw err;
        lastErr = err instanceof Error ? err : new Error(String(err));
      }
    }
    throw lastErr || new Error(`Falló la descarga directa de ${bvid}.`);
  }

  private async downloadViaYtDlp(
    job: WorkerJobRecord,
    url: string,
    targetPath: string,
    signal?: AbortSignal,
  ): Promise<void> {
    const ytdlpBin = (process.env.YTDLP || '').trim() || 'yt-dlp';
    const args = [
      '--no-playlist',
      '--newline',
      '--progress',
      '--no-warnings',
      '--no-mtime',
      '--retries', '5',
      '--fragment-retries', '5',
      '--socket-timeout', '25',
      '--continue',
      '--merge-output-format', 'mp4',
      '--format', 'bv*[vcodec^=avc]+ba[acodec^=mp4a]/bv*+ba/b',
      '--output', targetPath,
      '--',
      url,
    ];

    await new Promise<void>((resolve, reject) => {
      let stderr = '';
      const child = spawn(ytdlpBin, args, { shell: false, stdio: ['ignore', 'pipe', 'pipe'] });
      let stallTimer: NodeJS.Timeout | null = null;
      const killChild = () => {
        try {
          child.kill('SIGTERM');
        } catch {
          // ignore
        }
      };
      const resetStall = () => {
        if (stallTimer) clearTimeout(stallTimer);
        stallTimer = setTimeout(() => {
          killChild();
          reject(new Error('Watchdog: yt-dlp sin progreso durante demasiado tiempo.'));
        }, this.watchdogTimeoutMs);
      };
      const onAbort = () => killChild();
      signal?.addEventListener('abort', onAbort, { once: true });
      resetStall();

      const timer = setTimeout(() => {
        killChild();
        reject(new Error('Tiempo máximo de descarga agotado en yt-dlp.'));
      }, 30 * 60 * 1000);

      const cleanup = () => {
        clearTimeout(timer);
        if (stallTimer) clearTimeout(stallTimer);
        signal?.removeEventListener('abort', onAbort);
      };

      child.stdout.on('data', (chunk: Buffer) => {
        resetStall();
        const text = chunk.toString('utf8');
        const match = text.match(/\[download\]\s+(\d+(?:\.\d+)?)%/);
        if (match) {
          job.progressPct = Math.min(99, Math.round(Number(match[1])));
          this.markJobProgress(job);
        }
      });
      child.stderr.on('data', (chunk: Buffer) => {
        if (stderr.length < 4096) stderr += chunk.toString('utf8');
      });
      child.on('error', (err) => {
        cleanup();
        reject(err);
      });
      child.on('close', (code) => {
        cleanup();
        if (signal?.aborted) {
          const abortErr = new Error('Descarga yt-dlp cancelada por pausa o watchdog.');
          abortErr.name = 'AbortError';
          reject(abortErr);
          return;
        }
        if (code !== 0) {
          reject(new Error(stderr.trim().split(/\r?\n/).pop() || `yt-dlp salió con código ${code}.`));
          return;
        }
        resolve();
      });
    });
  }

  private async runUploadAndVerify(
    job: WorkerJobRecord,
    token: string,
    signal: AbortSignal,
    watchdogSignal?: AbortSignal,
  ): Promise<void> {
    if (signal.aborted || this.status !== 'running') {
      job.lockedBy = undefined;
      return;
    }

    job.status = 'UPLOADING';
    this.markJobProgress(job);
    this.persistState();

    try {
      // If a Drive file ID is already recorded, never re-upload — verify it directly
      if (job.driveFileId) {
        const existingMeta = await getDriveFileMetadata(token, job.driveFileId);
        if (existingMeta.id && !existingMeta.trashed) {
          job.status = 'VERIFIED';
          job.driveWebViewLink =
            existingMeta.webViewLink || `https://drive.google.com/file/d/${existingMeta.id}/view`;
          job.totalBytes = Number(existingMeta.size || job.totalBytes || 0);
          job.progressPct = 100;
          job.verifiedAt = new Date().toISOString();
          job.error = undefined;
          job.errorPhase = undefined;
          job.lockedBy = undefined;
          if (job.tempFilePath && fs.existsSync(job.tempFilePath)) {
            try {
              fs.unlinkSync(job.tempFilePath);
              job.tempFilePath = undefined;
            } catch {
              // ignore
            }
          }
          this.persistState();
          return;
        }
        job.driveFileId = undefined;
      }

      const folders = await ensureDriveFolderPath(
        token,
        job.rootFolderName,
        job.category,
        job.subcategory,
        job.rootFolderId,
      );
      job.driveFolderId = folders.targetFolderId;
      job.driveFolderPath = folders.folderPath;

      // Triple duplicate check in Google Drive (appProperties, exact name, and [externalId] tag)
      let driveFile = await findExistingVideoInDrive(
        token,
        folders.targetFolderId,
        job.filename,
        job.externalId,
      );

      if (!driveFile) {
        if (!job.tempFilePath || !fs.existsSync(job.tempFilePath)) {
          job.status = 'PENDING';
          job.lockedBy = undefined;
          this.persistState();
          return;
        }
        job.bytesUploaded = 0;
        job.progressPct = 0;
        driveFile = await uploadFileResumableToDrive({
          token,
          localFilePath: job.tempFilePath,
          fileName: job.filename,
          folderId: folders.targetFolderId,
          externalId: job.externalId,
          signal,
          onProgress: (sent, total, deltaBytes) => {
            job.bytesUploaded = sent;
            job.totalBytes = total || job.totalBytes;
            job.progressPct = total > 0 ? Math.min(99, Math.round((sent / total) * 100)) : 50;
            this.markJobProgress(job, deltaBytes, 'upload');
          },
        });
      } else {
        this.pushActivity('info', `Duplicado evitado en Drive: "${job.filename}" ya estaba subido.`);
      }

      job.status = 'UPLOADED';
      job.driveFileId = driveFile.id;
      job.bytesUploaded = job.totalBytes;
      job.updatedAt = new Date().toISOString();
      this.persistState();

      // Mandatory Drive verification step before marking VERIFIED
      const verifiedMeta = await getDriveFileMetadata(token, driveFile.id);
      if (!verifiedMeta.id || verifiedMeta.trashed) {
        throw new Error('La verificación en Google Drive falló: archivo no encontrado o en papelera.');
      }

      job.status = 'VERIFIED';
      job.driveFileId = verifiedMeta.id;
      job.driveWebViewLink = verifiedMeta.webViewLink || `https://drive.google.com/file/d/${verifiedMeta.id}/view`;
      job.totalBytes = Number(verifiedMeta.size || job.totalBytes || 0);
      job.bytesUploaded = job.totalBytes;
      job.progressPct = 100;
      job.verifiedAt = new Date().toISOString();
      job.error = undefined;
      job.errorPhase = undefined;
      job.lockedBy = undefined;

      // Safe temp file cleanup strictly after verified Drive upload
      if (job.tempFilePath && fs.existsSync(job.tempFilePath)) {
        try {
          fs.unlinkSync(job.tempFilePath);
          job.tempFilePath = undefined;
        } catch {
          // ignore cleanup warning
        }
      }
      this.recordBreakerSuccess(this.driveBreaker, 'Google Drive');
      this.completedTimestamps.push(Date.now());
      if (this.completedTimestamps.length > 200) {
        this.completedTimestamps = this.completedTimestamps.slice(-200);
      }
      this.persistState();
    } catch (err) {
      if (watchdogSignal?.aborted) {
        const msg =
          watchdogSignal.reason instanceof Error
            ? watchdogSignal.reason.message
            : 'Watchdog canceló subida bloqueada a Drive.';
        job.status = job.driveFileId ? 'UPLOADED' : 'UPLOAD_PENDING';
        this.scheduleRetry(job, 'upload', msg);
        return;
      }
      if (this.isAbortError(err) || signal.aborted) {
        // Keep tempFilePath and status UPLOAD_PENDING so resume won't re-download or duplicate
        job.status = job.driveFileId ? 'UPLOADED' : 'UPLOAD_PENDING';
        job.error = undefined;
        job.errorPhase = undefined;
        job.lockedBy = undefined;
        job.updatedAt = new Date().toISOString();
        this.persistState();
        return;
      }
      const errMsg = err instanceof Error ? err.message : 'Error subiendo a Google Drive.';
      const statusCode = (err as { statusCode?: number }).statusCode;
      if (statusCode === 401 || /HTTP 401/.test(errMsg)) {
        // Session token expired after closing browser: clear and try offline refresh token if configured
        this.driveTokensByUser.delete(job.ownerUid);
        if (hasOfflineDriveCredentials()) {
          const refreshed = await getOfflineDriveAccessToken(true);
          if (refreshed) {
            this.driveTokensByUser.set(job.ownerUid, refreshed);
            job.status = job.driveFileId ? 'UPLOADED' : 'UPLOAD_PENDING';
            job.lockedBy = undefined;
            job.updatedAt = new Date().toISOString();
            this.persistState();
            return;
          }
        }
        job.status = job.driveFileId ? 'UPLOADED' : 'UPLOAD_PENDING';
        job.error = 'Sesión de Google Drive expirada. Reconecta Drive o configura GOOGLE_REFRESH_TOKEN en Render para subidas 24/7.';
        job.errorPhase = 'drive';
        job.lockedBy = undefined;
        job.updatedAt = new Date().toISOString();
        this.persistState();
        return;
      }
      this.scheduleRetry(job, 'upload', errMsg, statusCode);
    }
  }
}
