import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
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
  type ConcreteEngineMode,
  type DownloadEngineMode,
  type DriveQuotaSnapshot,
  type EnginePerformanceStat,
  type EngineStatus,
  type LogLevel,
  type RecoveryState,
  type SchedulerState,
  type VideoStatus,
  type WorkerRuntimeSnapshot,
} from '../src/shared/catalog.ts';
import {
  clearBilibiliCookieCache,
  getBilibiliCookieHeader,
  resolveBilibiliCid,
  resolveBilibiliPlayUrl,
} from './bilibiliSession.ts';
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
  tempFileSizeBytes?: number;
  engineUsed?: ConcreteEngineMode;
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
  engineStats?: EnginePerformanceStat[];
  automationEnabled?: boolean;
  scheduleIntervalMinutes?: number;
  lastRunAt?: string | null;
  nextRunAt?: string | null;
  lastRunSummary?: string | null;
  stuckTasksRecovered?: number;
  recentActivity?: PersistedActivityEntry[];
  updatedAt: string;
}

const CONCRETE_ENGINES: readonly ConcreteEngineMode[] = ['turbo', 'node_parallel', 'ytdlp', 'bilivault'];

function createDefaultEngineStats(): Record<ConcreteEngineMode, EnginePerformanceStat> {
  return {
    turbo: { mode: 'turbo', attempts: 0, successes: 0, failures: 0, avgBytesPerSec: 0, lastBytesPerSec: 0, lastError: null, lastUsedAt: null },
    node_parallel: { mode: 'node_parallel', attempts: 0, successes: 0, failures: 0, avgBytesPerSec: 0, lastBytesPerSec: 0, lastError: null, lastUsedAt: null },
    ytdlp: { mode: 'ytdlp', attempts: 0, successes: 0, failures: 0, avgBytesPerSec: 0, lastBytesPerSec: 0, lastError: null, lastUsedAt: null },
    bilivault: { mode: 'bilivault', attempts: 0, successes: 0, failures: 0, avgBytesPerSec: 0, lastBytesPerSec: 0, lastError: null, lastUsedAt: null },
  };
}

function createCircuitBreaker(): CircuitBreakerInternal {
  return { state: 'closed', failures: 0, trips: 0, openUntilMs: 0, lastError: null };
}

/**
 * Reads container-level memory limit from cgroup v2/v1 so Node on Render does not
 * mistake the shared host RAM (e.g. 32 GB) for the container's real quota.
 */
function getContainerMemoryTotalMb(): number {
  const hostMb = Math.round(os.totalmem() / (1024 * 1024));
  const candidates = [
    '/sys/fs/cgroup/memory.max',
    '/sys/fs/cgroup/memory/memory.limit_in_bytes',
  ];
  for (const filePath of candidates) {
    try {
      if (!fs.existsSync(filePath)) continue;
      const raw = fs.readFileSync(filePath, 'utf8').trim();
      if (!raw || raw === 'max') continue;
      const bytes = Number(raw);
      if (!Number.isFinite(bytes) || bytes <= 0 || bytes >= 1e15) continue;
      const mb = Math.round(bytes / (1024 * 1024));
      if (mb >= 128 && mb < hostMb) {
        return mb;
      }
    } catch {
      // ignore unreadable cgroup file
    }
  }
  return hostMb;
}

/**
 * Reads container-level CPU quota from cgroup v2 so adaptive concurrency stays
 * within the container's real allocation instead of the host's physical cores.
 */
function getContainerCpuCount(): number {
  const hostCpus = Math.max(1, os.cpus().length);
  try {
    const cpuMaxPath = '/sys/fs/cgroup/cpu.max';
    if (fs.existsSync(cpuMaxPath)) {
      const [quotaRaw, periodRaw] = fs.readFileSync(cpuMaxPath, 'utf8').trim().split(/\s+/);
      if (quotaRaw && quotaRaw !== 'max') {
        const quota = Number(quotaRaw);
        const period = Number(periodRaw || '100000');
        if (Number.isFinite(quota) && Number.isFinite(period) && quota > 0 && period > 0) {
          return Math.max(1, Math.min(hostCpus, Math.ceil(quota / period)));
        }
      }
    }
  } catch {
    // ignore unreadable cgroup file
  }
  return hostCpus;
}

const ENGINE_PENALTY_DECAY_MS = 15 * 60 * 1000;
const DRIVE_OFFLINE_BACKPRESSURE_COUNT = 5;
const DRIVE_SATURATED_BACKPRESSURE_COUNT = 12;

export class PipelineWorker {
  private readonly downloadDir: string;
  private readonly stateFile: string;
  private readonly jobs = new Map<string, WorkerJobRecord>();
  private readonly registeredSources = new Map<string, RegisteredSourceRecord>();
  private readonly driveTokensByUser = new Map<string, string>();
  private readonly activeExternalIds = new Set<string>();
  private readonly jobAbortControllers = new Map<string, AbortController>();
  private readonly jobAbortedAt = new Map<string, number>();
  private readonly jobExecTokens = new Map<string, { token: symbol; direction: 'download' | 'upload' }>();
  private readonly jobStartedAt = new Map<string, number>();
  private readonly jobLastProgressAt = new Map<string, number>();
  private readonly jobStallTracker = new Map<string, { lastBytes: number; count: number }>();
  private readonly sourceFailedVideos = new Map<string, number>();
  private readonly driveFailedVideos = new Map<string, number>();
  private readonly rangeSupportHosts = new Map<string, boolean>();
  private readonly stateListeners = new Set<() => void>();
  private engineStats: Record<ConcreteEngineMode, EnginePerformanceStat> = createDefaultEngineStats();
  private persistTimer: NodeJS.Timeout | null = null;
  private notifyTimer: NodeJS.Timeout | null = null;
  private pauseAbortController = new AbortController();
  private remoteAuthFailedUntil = 0;
  private bilibiliRateLimitUntilMs = 0;
  private bilibiliRateLimitHits = 0;
  private status: EngineStatus = 'idle';
  private engineMode: DownloadEngineMode = 'ytdlp';
  private maxConcurrency = 4;
  private userOverrodeConcurrency = true;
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
  private lastBackpressureLogAt = 0;
  private tickTimer: NodeJS.Timeout | null = null;
  private isTickRunning = false;
  private tickStartedAt = 0;
  private lastAutoWakeLogAt = 0;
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

  /**
   * Ensures each active download/upload slot decrements its concurrency counter EXACTLY ONCE,
   * even if the watchdog force-reclaims a hung promise that settles much later.
   */
  private releaseActiveSlot(
    jobKey: string,
    extKey: string,
    token: symbol,
  ): boolean {
    const active = this.jobExecTokens.get(jobKey);
    if (!active || active.token !== token) return false;
    this.jobExecTokens.delete(jobKey);
    this.jobAbortControllers.delete(jobKey);
    this.jobAbortedAt.delete(jobKey);
    this.jobStartedAt.delete(jobKey);
    this.activeExternalIds.delete(extKey);
    if (active.direction === 'download') {
      this.activeDownloads = Math.max(0, this.activeDownloads - 1);
    } else {
      this.activeUploads = Math.max(0, this.activeUploads - 1);
    }
    return true;
  }

  private clearStallArtifacts(job: WorkerJobRecord): void {
    const targetPath = resolveSafeChildPath(this.downloadDir, job.filename);
    if (!targetPath) return;
    const baseName = path.basename(targetPath);
    const stem = baseName.replace(/\.mp4$/i, '');
    for (const candidate of [`${targetPath}.part`, `${targetPath}.part.meta`, `${targetPath}.ytdl`, `${targetPath}.temp.mp4`]) {
      try {
        if (fs.existsSync(candidate)) fs.unlinkSync(candidate);
      } catch {
        // best effort cleanup
      }
    }
    try {
      const entries = fs.readdirSync(this.downloadDir);
      for (const name of entries) {
        if (
          name.startsWith(`${baseName}.part`) ||
          name.startsWith(`${baseName}.ytdl`) ||
          (stem.length >= 8 &&
            name.startsWith(`${stem}.`) &&
            name !== baseName &&
            /\.(?:f\d+|part|ytdl|temp|aria2)(?:[.-]|$)/i.test(name.slice(stem.length)))
        ) {
          try {
            fs.unlinkSync(path.join(this.downloadDir, name));
          } catch {
            // ignore transient file
          }
        }
      }
    } catch {
      // ignore unreadable downloadDir
    }
    job.bytesDownloaded = 0;
    job.progressPct = 0;
  }

  /**
   * Non-destructively scans downloadDir for finished MP4 files belonging to unfinished jobs
   * (e.g. left on disk after a restart or interrupted fallback) and promotes them directly to
   * UPLOAD_PENDING so they are uploaded to Drive instead of re-downloaded or wasted.
   */
  public recoverOrphanLocalFiles(ownerUid?: string): number {
    let recovered = 0;
    const now = new Date().toISOString();
    for (const job of this.jobs.values()) {
      if (ownerUid && job.ownerUid !== ownerUid) continue;
      if (job.lockedBy || job.status === 'VERIFIED' || job.driveFileId) continue;
      if (job.status === 'UPLOAD_PENDING' && job.tempFilePath && fs.existsSync(job.tempFilePath)) continue;
      const targetPath = resolveSafeChildPath(this.downloadDir, job.filename);
      if (!targetPath) continue;
      try {
        if (!fs.existsSync(targetPath)) continue;
        const stat = fs.statSync(targetPath);
        if (!stat.isFile() || stat.size < 64 * 1024) continue;
        job.tempFilePath = targetPath;
        job.tempFileSizeBytes = stat.size;
        job.bytesDownloaded = stat.size;
        job.totalBytes = stat.size;
        job.progressPct = 100;
        job.downloadedAt = job.downloadedAt || now;
        job.status = 'UPLOAD_PENDING';
        job.error = undefined;
        job.errorPhase = undefined;
        job.nextRetryAt = undefined;
        job.updatedAt = now;
        recovered += 1;
      } catch {
        // ignore transient file
      }
    }
    if (recovered > 0) {
      this.pushActivity(
        'info',
        `Recuperados ${recovered} archivo(s) MP4 ya descargados en disco directamente a la cola de subida a Drive.`,
      );
      this.persistState(true);
    }
    return recovered;
  }

  private getYtDlpAssociatedBytes(targetPath: string): number {
    const baseName = path.basename(targetPath);
    const stem = baseName.replace(/\.mp4$/i, '');
    let total = 0;
    try {
      const entries = fs.readdirSync(this.downloadDir);
      for (const name of entries) {
        if (
          name === baseName ||
          name.startsWith(`${baseName}.part`) ||
          name === `${baseName}.temp.mp4` ||
          (stem.length >= 8 &&
            name.startsWith(`${stem}.`) &&
            !name.endsWith('.meta') &&
            !name.endsWith('.ytdl'))
        ) {
          try {
            const st = fs.statSync(path.join(this.downloadDir, name));
            if (st.isFile()) total += st.size;
          } catch {
            // ignore transient file
          }
        }
      }
    } catch {
      return 0;
    }
    return total;
  }

  private parseHumanBytes(rawValue: string, rawUnit: string): number {
    const value = Number(rawValue);
    if (!Number.isFinite(value) || value < 0) return 0;
    const unit = rawUnit.toLowerCase();
    const mult =
      unit === 'kib' ? 1024 :
      unit === 'mib' ? 1024 ** 2 :
      unit === 'gib' ? 1024 ** 3 :
      unit === 'tib' ? 1024 ** 4 :
      unit === 'kb' ? 1000 :
      unit === 'mb' ? 1000 ** 2 :
      unit === 'gb' ? 1000 ** 3 :
      unit === 'tb' ? 1000 ** 4 :
      1;
    return Math.round(value * mult);
  }

  private sleepWithSignal(ms: number, signal?: AbortSignal): Promise<void> {
    if (!signal) return new Promise((resolve) => setTimeout(resolve, ms));
    if (signal.aborted) {
      const err = new Error('Operación cancelada.');
      err.name = 'AbortError';
      return Promise.reject(err);
    }
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        signal.removeEventListener('abort', onAbort);
        resolve();
      }, ms);
      const onAbort = () => {
        clearTimeout(timer);
        const err = new Error('Operación cancelada.');
        err.name = 'AbortError';
        reject(err);
      };
      signal.addEventListener('abort', onAbort, { once: true });
    });
  }

  /**
   * Terminates a hung child process with SIGTERM followed by SIGKILL escalation so
   * wedged curl / yt-dlp processes never pin worker slots or exhaust RAM on Render.
   */
  private killChildProcessHard(child: ReturnType<typeof spawn>, onForceDead?: () => void): void {
    try {
      if (child.exitCode === null && !child.killed) {
        child.kill('SIGTERM');
      }
    } catch {
      // ignore
    }
    const killTimer = setTimeout(() => {
      try {
        if (child.exitCode === null) {
          child.kill('SIGKILL');
        }
      } catch {
        // ignore
      }
    }, 2500);
    killTimer.unref?.();
    if (onForceDead) {
      const forceTimer = setTimeout(() => {
        if (child.exitCode === null) {
          onForceDead();
        }
      }, 4500);
      forceTimer.unref?.();
    }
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
    opts: { immediateOpenMs?: number; threshold?: number; videoKey?: string; failedVideoMap?: Map<string, number> } = {},
  ): void {
    const now = Date.now();
    const threshold = opts.threshold ?? 5;
    breaker.lastError = redactSecrets(clampText(errMessage, 240));
    if (opts.immediateOpenMs) {
      breaker.failures += 1;
      breaker.trips += 1;
      breaker.state = 'open';
      breaker.openUntilMs = now + opts.immediateOpenMs;
      this.pushActivity(
        'warn',
        `Circuit breaker de ${label} activado (${Math.round(opts.immediateOpenMs / 60_000)} min): ${breaker.lastError}`,
      );
      return;
    }

    // Isolate single bad videos: only open the global breaker when multiple DISTINCT videos fail within 10 min.
    if (opts.failedVideoMap && opts.videoKey) {
      for (const [k, ts] of opts.failedVideoMap) {
        if (now - ts > 10 * 60_000) opts.failedVideoMap.delete(k);
      }
      opts.failedVideoMap.set(opts.videoKey, now);
      breaker.failures = opts.failedVideoMap.size;
      const minDistinctVideos = 3;
      if (opts.failedVideoMap.size < minDistinctVideos && breaker.state !== 'half_open') {
        return;
      }
    } else {
      breaker.failures += 1;
    }

    if (breaker.failures >= threshold || (opts.failedVideoMap && opts.failedVideoMap.size >= 3) || breaker.state === 'half_open') {
      breaker.trips += 1;
      const cooldownMs = Math.min(3, breaker.trips) * 60_000;
      breaker.state = 'open';
      breaker.openUntilMs = now + cooldownMs;
      this.pushActivity(
        'warn',
        `Circuit breaker de ${label} abierto (${Math.round(cooldownMs / 60_000)} min) tras fallos en ${breaker.failures} vídeos distintos.`,
      );
    }
  }

  subscribe(listener: () => void): () => void {
    this.stateListeners.add(listener);
    return () => {
      this.stateListeners.delete(listener);
    };
  }

  private notifyListeners(immediate = false): void {
    if (this.stateListeners.size === 0) return;
    if (immediate) {
      if (this.notifyTimer) {
        clearTimeout(this.notifyTimer);
        this.notifyTimer = null;
      }
      for (const fn of this.stateListeners) {
        try {
          fn();
        } catch {
          // ignore listener failure
        }
      }
      return;
    }
    if (this.notifyTimer) return;
    this.notifyTimer = setTimeout(() => {
      this.notifyTimer = null;
      for (const fn of this.stateListeners) {
        try {
          fn();
        } catch {
          // ignore listener failure
        }
      }
    }, 350);
    this.notifyTimer.unref?.();
  }

  getAdaptiveConcurrency(): number {
    const totalMemMb = getContainerMemoryTotalMb();
    const cpuCount = getContainerCpuCount();
    const isRender = Boolean(process.env.RENDER || process.env.RENDER_SERVICE_ID);
    if (totalMemMb <= 650 || cpuCount <= 1) return 1; // Render Free / ultra-small container
    if (totalMemMb <= 1600 || isRender) return 2; // Cap Render auto concurrency at 2 to prevent saturation
    return Math.min(4, cpuCount);
  }

  private effectiveDownloadConcurrency(): number {
    if (this.userOverrodeConcurrency || this.engineMode === 'ytdlp') {
      return Math.max(1, Math.min(6, this.maxConcurrency));
    }
    if (this.engineMode === 'auto') {
      return Math.max(1, Math.min(4, this.getAdaptiveConcurrency()));
    }
    return Math.max(1, Math.min(6, this.maxConcurrency));
  }

  private recordEngineOutcome(
    mode: ConcreteEngineMode,
    ok: boolean,
    bytes = 0,
    elapsedMs = 0,
    errMessage?: string,
  ): void {
    const stat = this.engineStats[mode];
    if (!stat) return;
    stat.attempts += 1;
    stat.lastUsedAt = new Date().toISOString();
    if (ok) {
      stat.successes += 1;
      stat.lastError = null;
      if (bytes > 0 && elapsedMs > 100) {
        const bps = Math.round((bytes / elapsedMs) * 1000);
        stat.lastBytesPerSec = bps;
        stat.avgBytesPerSec =
          stat.avgBytesPerSec > 0 ? Math.round(stat.avgBytesPerSec * 0.65 + bps * 0.35) : bps;
      }
    } else {
      stat.failures += 1;
      stat.lastError = errMessage ? redactSecrets(clampText(errMessage, 200)) : stat.lastError;
    }
  }

  private resolvePreferredEngine(): ConcreteEngineMode {
    if (this.engineMode !== 'auto') {
      if (this.engineMode === 'ytdlp' && !this.ytdlpVersion) {
        return this.curlVersion ? 'turbo' : 'node_parallel';
      }
      if (this.engineMode === 'turbo' && !this.curlVersion) {
        return 'node_parallel';
      }
      return this.engineMode;
    }

    // Build candidate list based on genuinely available tools on this server.
    const available: ConcreteEngineMode[] = [];
    if (this.curlVersion) available.push('turbo');
    available.push('node_parallel');
    if (this.ytdlpVersion) available.push('ytdlp');
    if (bilivaultConnector.hasCredentials() && Date.now() >= this.remoteAuthFailedUntil) {
      available.push('bilivault');
    }

    // Pick the engine with the best combined reliability + measured speed score.
    // Penalties decay after 15 minutes so turbo / yt-dlp automatically get re-tested
    // instead of remaining permanently stuck on node_parallel after a transient burst.
    const nowMs = Date.now();
    let best: ConcreteEngineMode = available[0] || 'node_parallel';
    let bestScore = -Infinity;
    for (const mode of available) {
      const s = this.engineStats[mode];
      const basePriority =
        mode === 'turbo' ? 120 : mode === 'ytdlp' ? 110 : mode === 'node_parallel' ? 90 : 70;
      const lastUsedMs = s.lastUsedAt ? Date.parse(s.lastUsedAt) : 0;
      const isPenaltyFresh = lastUsedMs > 0 && nowMs - lastUsedMs < ENGINE_PENALTY_DECAY_MS;
      const successRate =
        s.attempts > 0 && isPenaltyFresh ? s.successes / s.attempts : 0.7;
      const speedBonus = s.avgBytesPerSec > 0 && isPenaltyFresh ? Math.min(80, s.avgBytesPerSec / (128 * 1024)) : 0;
      const antiBotPenalty =
        isPenaltyFresh &&
        s.lastError &&
        /412|403|429|anti-bot/i.test(s.lastError) &&
        s.failures > s.successes
          ? -60
          : 0;
      const failurePenalty =
        isPenaltyFresh && s.failures > s.successes + 2 ? -45 : 0;
      const score = basePriority * successRate + speedBonus + antiBotPenalty + failurePenalty;
      if (score > bestScore) {
        bestScore = score;
        best = mode;
      }
    }
    return best;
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
    this.notifyListeners(false);
  }

  private loadPersistedState(): void {
    try {
      if (!fs.existsSync(this.stateFile)) return;
      const raw = fs.readFileSync(this.stateFile, 'utf8');
      const parsed = JSON.parse(raw) as PersistedWorkerState;
      if (parsed.engineMode && ['auto', 'turbo', 'node_parallel', 'ytdlp', 'bilivault'].includes(parsed.engineMode)) {
        this.engineMode = parsed.engineMode;
      }
      if (parsed.maxConcurrency && Number.isFinite(parsed.maxConcurrency)) {
        this.maxConcurrency = Math.max(1, Math.min(6, Math.round(parsed.maxConcurrency)));
      }
      if (Array.isArray(parsed.engineStats)) {
        for (const entry of parsed.engineStats) {
          if (entry?.mode && CONCRETE_ENGINES.includes(entry.mode)) {
            this.engineStats[entry.mode] = {
              mode: entry.mode,
              attempts: Number(entry.attempts || 0),
              successes: Number(entry.successes || 0),
              failures: Number(entry.failures || 0),
              avgBytesPerSec: Number(entry.avgBytesPerSec || 0),
              lastBytesPerSec: Number(entry.lastBytesPerSec || 0),
              lastError: entry.lastError || null,
              lastUsedAt: entry.lastUsedAt || null,
            };
          }
        }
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
        if (job.tempFilePath && (!job.tempFileSizeBytes || job.tempFileSizeBytes <= 0)) {
          try {
            if (fs.existsSync(job.tempFilePath)) {
              job.tempFileSizeBytes = fs.statSync(job.tempFilePath).size;
            }
          } catch {
            job.tempFileSizeBytes = 0;
          }
        }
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
          job.status === 'CLASSIFIED' ||
          job.status === 'RETRY_PENDING' ||
          job.status === 'UPLOAD_PENDING' ||
          job.status === 'DOWNLOADED' ||
          job.status === 'UPLOADED'
        ) {
          hasRecoverableWork = true;
        }
        this.jobs.set(this.jobKey(job.ownerUid, job.videoId), job);
      }

      // Recover any complete local MP4 files left on disk before deciding whether queue has work.
      if (this.recoverOrphanLocalFiles() > 0) {
        hasRecoverableWork = true;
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

  private flushPersistNow(): void {
    const payload: PersistedWorkerState = {
      status: this.status,
      engineMode: this.engineMode,
      maxConcurrency: this.maxConcurrency,
      jobs: Array.from(this.jobs.values()).slice(-2000),
      registeredSources: Array.from(this.registeredSources.values()).slice(-100),
      engineStats: CONCRETE_ENGINES.map((m) => this.engineStats[m]),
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
      // Compact JSON cuts write size & CPU overhead by ~40% vs pretty-printing on every tick
      fs.writeFileSync(tmp, JSON.stringify(payload), 'utf8');
      fs.renameSync(tmp, this.stateFile);
    } catch {
      // Best-effort persistence.
    }
  }

  private persistState(immediate = false): void {
    this.notifyListeners(immediate);
    if (immediate) {
      if (this.persistTimer) {
        clearTimeout(this.persistTimer);
        this.persistTimer = null;
      }
      this.flushPersistNow();
      return;
    }
    if (this.persistTimer) return;
    this.persistTimer = setTimeout(() => {
      this.persistTimer = null;
      this.flushPersistNow();
    }, 450);
    this.persistTimer.unref?.();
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
    if (added > 0) this.persistState(true);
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
    if (opts.engineMode && ['auto', 'turbo', 'node_parallel', 'ytdlp', 'bilivault'].includes(opts.engineMode)) {
      this.engineMode = opts.engineMode;
      if (opts.engineMode === 'auto' && opts.maxConcurrency === undefined) {
        this.userOverrodeConcurrency = false;
      }
      this.pushActivity('info', `Motor de descarga cambiado a "${opts.engineMode}".`);
    }
    if (opts.maxConcurrency !== undefined && Number.isFinite(opts.maxConcurrency)) {
      this.maxConcurrency = Math.max(1, Math.min(6, Math.round(opts.maxConcurrency)));
      this.userOverrodeConcurrency = true;
      this.pushActivity('info', `Concurrencia máxima ajustada a ${this.maxConcurrency} vídeo(s) simultáneos.`);
    }
    this.persistState(true);
    return { engineMode: this.engineMode, maxConcurrency: this.maxConcurrency };
  }

  getToolStatus() {
    const mem = process.memoryUsage();
    return {
      ytdlp: this.ytdlpVersion,
      ffmpeg: this.ffmpegVersion,
      curl: this.curlVersion,
      engineMode: this.engineMode,
      activeEngineResolved: this.resolvePreferredEngine(),
      maxConcurrency: this.maxConcurrency,
      adaptiveConcurrency: this.effectiveDownloadConcurrency(),
      ramUsageMb: Math.round(mem.rss / (1024 * 1024)),
      ramTotalMb: getContainerMemoryTotalMb(),
      cpuCount: getContainerCpuCount(),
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
    this.persistState(true);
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
          const out = this.enqueueJobs(src.ownerUid, itemsToEnqueue, { autoStart: this.automationEnabled });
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

  async startAllAutomation(
    ownerUid: string,
    driveToken?: string,
    pendingItems: Array<{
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
    }> = [],
  ): Promise<{
    automation: AutomationSnapshot;
    snapshot: WorkerRuntimeSnapshot;
    enqueued: number;
    driveConnected: boolean;
  }> {
    if (driveToken) {
      this.setUserDriveToken(ownerUid, driveToken);
    }
    if (!this.toolsProbed) await this.detectTools();

    // Sync any unfinished client-side inventory records into the persistent server queue (deduplicated).
    let enqueued = 0;
    if (pendingItems.length > 0) {
      const res = this.enqueueJobs(ownerUid, pendingItems, { autoStart: false, driveToken });
      enqueued = res.enqueued;
    }

    // Re-enable automation & reset circuit breakers + cooldowns cleanly on explicit user start.
    this.automationEnabled = true;
    this.bilibiliRateLimitUntilMs = 0;
    this.bilibiliRateLimitHits = 0;
    this.nextRunAt = new Date(Date.now() + this.scheduleIntervalMinutes * 60_000).toISOString();
    if (this.sourceBreaker.state === 'open') {
      this.sourceBreaker.state = 'half_open';
      this.sourceBreaker.openUntilMs = 0;
    }
    if (this.driveBreaker.state === 'open') {
      this.driveBreaker.state = 'half_open';
      this.driveBreaker.openUntilMs = 0;
    }
    if (this.pauseAbortController.signal.aborted) {
      this.pauseAbortController = new AbortController();
    }

    // Recover any complete MP4 files already sitting in downloadDir straight into UPLOAD_PENDING.
    this.recoverOrphanLocalFiles(ownerUid);

    // Check Drive readiness honestly without failing the start sequence if offline creds aren't set yet.
    const resolvedDriveToken = await this.resolveDriveToken(ownerUid);
    const driveConnected = Boolean(resolvedDriveToken);

    // Kick off non-blocking source health check + discovery + retry cycle immediately.
    const hasQueued = Array.from(this.jobs.values()).some(
      (j) =>
        j.ownerUid === ownerUid &&
        (j.status === 'PENDING' ||
          j.status === 'CLASSIFIED' ||
          j.status === 'RETRY_PENDING' ||
          j.status === 'UPLOAD_PENDING' ||
          j.status === 'DOWNLOADED' ||
          j.status === 'UPLOADED'),
    );
    if (hasQueued || enqueued > 0) {
      this.status = 'running';
    }
    this.pushActivity(
      'info',
      `Automatización iniciada: ${enqueued} vídeo(s) sincronizados · motor ${this.resolvePreferredEngine()} · Drive ${driveConnected ? 'listo' : 'pendiente de reconectar'}.`,
    );
    this.persistState(true);
    this.startLoop();
    void this.tick();

    // Run full health + quota + source scan in the background so the button responds instantly.
    void this.runAutomationCycle(ownerUid, driveToken);

    return {
      automation: this.getAutomationSnapshot(),
      snapshot: this.getSnapshot(ownerUid),
      enqueued,
      driveConnected,
    };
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
          j.status === 'CLASSIFIED' ||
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
      } else if (job.status === 'FAILED_FINAL' && classifyPipelineError(job.error || '') !== 'permanent') {
        job.status = job.driveFileId
          ? 'UPLOADED'
          : job.tempFilePath && fs.existsSync(job.tempFilePath)
            ? 'UPLOAD_PENDING'
            : 'PENDING';
        job.retryPass = Math.min(job.retryPass || 0, 1);
        job.retryCount = job.retryCount >= job.maxRetries ? Math.max(0, job.maxRetries - 1) : job.retryCount;
        job.nextRetryAt = undefined;
        job.error = undefined;
        job.errorPhase = undefined;
        job.updatedAt = new Date().toISOString();
        retried += 1;
      }
    }
    return retried;
  }

  private hasRunnableJobs(now = Date.now()): boolean {
    for (const j of this.jobs.values()) {
      if (j.lockedBy) continue;
      if (
        j.status === 'PENDING' ||
        j.status === 'CLASSIFIED' ||
        j.status === 'UPLOAD_PENDING' ||
        j.status === 'DOWNLOADED' ||
        j.status === 'UPLOADED'
      ) {
        return true;
      }
      if (j.status === 'RETRY_PENDING' && (!j.nextRetryAt || j.nextRetryAt <= now)) {
        return true;
      }
    }
    return false;
  }

  startLoop(): void {
    if (this.tickTimer) return;
    this.tickTimer = setInterval(() => {
      const now = Date.now();
      // Run watchdog sweep independently so a slow await inside tick() can NEVER freeze recovery.
      this.runWatchdogSweep(now);

      // Guard against an unexpectedly hung tick() (e.g. stalled token refresh)
      if (this.isTickRunning && this.tickStartedAt > 0 && now - this.tickStartedAt > 30_000) {
        this.pushActivity('warn', 'Watchdog: ciclo interno del scheduler bloqueado > 30s. Liberando automáticamente.');
        this.isTickRunning = false;
        this.tickStartedAt = 0;
      }

      // Autonomous queue supervisor: if automation is enabled and runnable videos sit idle, wake up immediately.
      if (this.automationEnabled && this.status === 'idle' && this.hasRunnableJobs(now)) {
        if (this.pauseAbortController.signal.aborted) {
          this.pauseAbortController = new AbortController();
        }
        this.status = 'running';
        if (now - this.lastAutoWakeLogAt > 60_000) {
          this.lastAutoWakeLogAt = now;
          this.pushActivity('info', 'Scheduler autónomo: detectados vídeos pendientes, reanudando cola automáticamente.');
        }
        this.persistState(true);
      }

      void this.tick();

      if (this.automationEnabled && this.nextRunAt && !this.isCycleRunning) {
        const dueAt = new Date(this.nextRunAt).getTime();
        if (Number.isFinite(dueAt) && now >= dueAt) {
          void this.runAutomationCycle();
        }
      }
    }, 2000);
    this.tickTimer.unref?.();
  }

  getGlobalQueueDiagnostics() {
    let totalJobs = 0;
    let completedCount = 0;
    let pendingCount = 0;
    let inProgressCount = 0;
    let waitingUploadCount = 0;
    let retryingCount = 0;
    let failedCount = 0;
    let waitingUploadBytes = 0;

    for (const j of this.jobs.values()) {
      totalJobs += 1;
      if (j.status === 'VERIFIED') completedCount += 1;
      else if (j.status === 'FAILED_FINAL') failedCount += 1;
      else if (j.status === 'UPLOAD_PENDING' || j.status === 'DOWNLOADED') {
        waitingUploadCount += 1;
        waitingUploadBytes += Number(j.tempFileSizeBytes || j.bytesDownloaded || j.totalBytes || 0);
        inProgressCount += 1;
      } else if (j.status === 'RETRY_PENDING') {
        retryingCount += 1;
        inProgressCount += 1;
      } else if (j.status === 'DOWNLOADING' || j.status === 'UPLOADING' || j.status === 'UPLOADED' || j.status === 'CLASSIFYING') {
        inProgressCount += 1;
      } else {
        pendingCount += 1;
      }
    }

    const offlineReady = hasOfflineDriveCredentials();
    const anyDriveConnected = offlineReady || this.driveTokensByUser.size > 0;
    const stopReason = this.computeStopReason({
      waitingUploadCount,
      waitingUploadBytes,
      pendingCount,
      retryingCount,
      inProgressCount,
      completedCount,
      driveConnected: anyDriveConnected,
      sourceCbState: this.breakerSnapshot(this.sourceBreaker).state,
      driveCbState: this.breakerSnapshot(this.driveBreaker).state,
      isGloballyStalled:
        this.status === 'running' &&
        (this.activeDownloads > 0 || this.activeUploads > 0) &&
        this.computeBytesPerSecond() < 1024 &&
        this.lastGlobalProgressAt > 0 &&
        Date.now() - this.lastGlobalProgressAt >= 20_000,
    });

    return {
      totalJobs,
      completedCount,
      pendingCount,
      inProgressCount,
      waitingUploadCount,
      retryingCount,
      failedCount,
      activeDownloads: this.activeDownloads,
      activeUploads: this.activeUploads,
      stopReason,
    };
  }

  private computeStopReason(ctx: {
    waitingUploadCount: number;
    waitingUploadBytes: number;
    pendingCount: number;
    retryingCount: number;
    inProgressCount: number;
    completedCount: number;
    driveConnected: boolean;
    sourceCbState: CircuitState;
    driveCbState: CircuitState;
    isGloballyStalled: boolean;
  }): string | null {
    if (this.status === 'paused') {
      return 'Pausado por el usuario.';
    }
    if (ctx.sourceCbState === 'open') {
      return 'Fuente temporalmente en pausa (disyuntor abierto tras fallos en varios vídeos distintos). Reintento automático en curso.';
    }
    if (ctx.driveCbState === 'open') {
      return 'Google Drive limitado o sin espacio (disyuntor abierto). Reintento automático en curso.';
    }
    if (ctx.waitingUploadCount >= DRIVE_OFFLINE_BACKPRESSURE_COUNT && !ctx.driveConnected) {
      const gbText = (ctx.waitingUploadBytes / (1024 ** 3)).toFixed(2);
      return `Descargas nuevas en pausa para proteger el disco: ${ctx.waitingUploadCount} vídeo(s) (${gbText} GB) esperando conexión con Google Drive.`;
    }
    if (Date.now() < this.bilibiliRateLimitUntilMs && this.activeDownloads === 0) {
      const waitSec = Math.max(1, Math.ceil((this.bilibiliRateLimitUntilMs - Date.now()) / 1000));
      return `Enfriamiento automático anti-HTTP 412 de Bilibili (${waitSec}s restantes).`;
    }
    if (ctx.isGloballyStalled) {
      return 'Sin actividad real (0 B/s). Watchdog preparando cancelación y recuperación automática.';
    }
    if (this.activeDownloads > 0 || this.activeUploads > 0) {
      return null;
    }
    if (ctx.waitingUploadCount > 0 && !ctx.driveConnected) {
      return `Hay ${ctx.waitingUploadCount} vídeo(s) descargados esperando conexión con Google Drive.`;
    }
    if (ctx.retryingCount > 0) {
      return `Esperando turno de reintento automático para ${ctx.retryingCount} vídeo(s).`;
    }
    if (ctx.pendingCount === 0 && ctx.inProgressCount === 0 && ctx.completedCount > 0) {
      return null;
    }
    if (this.status !== 'running' && ctx.pendingCount > 0) {
      return `Cola detenida con ${ctx.pendingCount} vídeo(s) pendientes. Pulsa «Iniciar automatización» para reanudar.`;
    }
    return null;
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
      const preservedStatus: VideoStatus = existing?.driveFileId
        ? 'UPLOADED'
        : hasLocalReady
          ? 'UPLOAD_PENDING'
          : existing?.status === 'RETRY_PENDING'
            ? 'RETRY_PENDING'
            : item.status || 'PENDING';
      const preservedProgress = existing?.driveFileId || hasLocalReady
        ? 100
        : existing && existing.bytesDownloaded > 0 && existing.progressPct > 0
          ? Math.min(99, existing.progressPct)
          : 0;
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
        status: preservedStatus,
        progressPct: preservedProgress,
        bytesDownloaded: existing?.bytesDownloaded || 0,
        bytesUploaded: existing?.bytesUploaded || 0,
        totalBytes: existing?.totalBytes || 0,
        retryCount: existing?.status === 'RETRY_PENDING' ? existing.retryCount : 0,
        retryPass: existing?.status === 'RETRY_PENDING' ? existing.retryPass : 0,
        nextRetryAt: existing?.status === 'RETRY_PENDING' ? existing.nextRetryAt : undefined,
        maxRetries: Math.max(1, Math.min(8, item.maxRetries || 5)),
        tempFilePath: existing?.tempFilePath,
        tempFileSizeBytes: existing?.tempFileSizeBytes,
        driveFileId: existing?.driveFileId,
        driveFolderId: existing?.driveFolderId,
        driveFolderPath: existing?.driveFolderPath,
        driveWebViewLink: existing?.driveWebViewLink,
        verifiedAt: existing?.verifiedAt,
        error: existing?.status === 'RETRY_PENDING' ? existing.error : undefined,
        errorPhase: existing?.status === 'RETRY_PENDING' ? existing.errorPhase : undefined,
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
    this.persistState(true);
    this.startLoop();
    void this.tick();
    return { enqueued, skipped };
  }

  pause(): void {
    this.status = 'paused';
    this.pauseAbortController.abort();
    this.pushActivity('warn', 'Cola pausada: progreso parcial guardado sin duplicar archivos.');
    this.persistState(true);
  }

  resume(ownerUid?: string, driveToken?: string): void {
    if (ownerUid && driveToken) {
      this.setUserDriveToken(ownerUid, driveToken);
    }
    if (this.pauseAbortController.signal.aborted) {
      this.pauseAbortController = new AbortController();
    }
    this.status = 'running';
    this.persistState(true);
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
    this.persistState(true);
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
      this.persistState(true);
      this.startLoop();
      void this.tick();
    }
    return retried;
  }

  /**
   * Non-destructively reconciles already-verified Firestore records (with a real driveFileId)
   * into the server worker queue so post-redeploy source scans never re-download or double-count
   * completed backups as pending. Never deletes any job or file.
   */
  reconcileVerified(
    ownerUid: string,
    records: Array<{
      videoId: string;
      externalId: string;
      title: string;
      sourceUrl: string;
      category?: string;
      subcategory?: string;
      filename?: string;
      orderIndex?: number;
      driveFileId: string;
      driveWebViewLink?: string;
      driveFolderPath?: string;
      verifiedAt?: string;
      totalBytes?: number;
    }>,
  ): { reconciled: number; alreadyVerified: number } {
    let reconciled = 0;
    let alreadyVerified = 0;
    const now = new Date().toISOString();

    for (const r of records) {
      const driveId = (r.driveFileId || '').trim();
      const ext = (r.externalId || '').trim();
      if (!driveId || !ext) continue;

      const byId = this.jobs.get(this.jobKey(ownerUid, r.videoId));
      const byExt = Array.from(this.jobs.values()).find(
        (j) => j.ownerUid === ownerUid && j.externalId.toLowerCase() === ext.toLowerCase(),
      );
      const existing = byId || byExt;

      if (existing && existing.status === 'VERIFIED' && existing.driveFileId) {
        alreadyVerified += 1;
        continue;
      }

      if (existing) {
        // Never interrupt an active upload; mark idle/pending/retry/error duplicates cleanly as VERIFIED
        if (!existing.lockedBy) {
          existing.status = 'VERIFIED';
          existing.progressPct = 100;
          existing.driveFileId = driveId;
          if (r.driveWebViewLink) existing.driveWebViewLink = r.driveWebViewLink;
          if (r.driveFolderPath) existing.driveFolderPath = r.driveFolderPath;
          if (r.totalBytes && r.totalBytes > 0) existing.totalBytes = r.totalBytes;
          existing.verifiedAt = r.verifiedAt || existing.verifiedAt || now;
          existing.error = undefined;
          existing.errorPhase = undefined;
          existing.nextRetryAt = undefined;
          existing.updatedAt = now;
          reconciled += 1;
        }
        continue;
      }

      const key = this.jobKey(ownerUid, r.videoId);
      const orderIndex = r.orderIndex || 0;
      this.jobs.set(key, {
        ownerUid,
        videoId: r.videoId,
        externalId: ext,
        title: clampText(r.title, 260) || ext,
        sourceUrl: r.sourceUrl,
        category: r.category || 'Miscellaneous',
        subcategory: r.subcategory || '',
        filename: r.filename || buildVideoFilename(orderIndex, r.title || ext, ext),
        orderIndex,
        rootFolderName: DEFAULT_ROOT_FOLDER,
        status: 'VERIFIED',
        progressPct: 100,
        bytesDownloaded: r.totalBytes || 0,
        bytesUploaded: r.totalBytes || 0,
        totalBytes: r.totalBytes || 0,
        retryCount: 0,
        retryPass: 0,
        maxRetries: 5,
        driveFileId: driveId,
        driveWebViewLink: r.driveWebViewLink,
        driveFolderPath: r.driveFolderPath,
        verifiedAt: r.verifiedAt || now,
        updatedAt: now,
      });
      reconciled += 1;
    }

    if (reconciled > 0) {
      this.persistState(true);
    }
    return { reconciled, alreadyVerified };
  }

  getSnapshot(ownerUid: string): WorkerRuntimeSnapshot {
    const now = Date.now();
    const userJobs = Array.from(this.jobs.values()).filter((j) => j.ownerUid === ownerUid);

    let pendingCount = 0;
    let inProgressCount = 0;
    let waitingUploadCount = 0;
    let verifyingCount = 0;
    let completedCount = 0;
    let retryingCount = 0;
    let failedCount = 0;
    let knownTotalBytesSum = 0;
    let knownTotalBytesCount = 0;
    let remainingBytesEstimate = 0;
    let activeStuckCount = 0;
    let totalRetries = 0;

    for (const j of userJobs) {
      if (j.totalBytes > 0) {
        knownTotalBytesSum += j.totalBytes;
        knownTotalBytesCount += 1;
      }
      if (j.status === 'VERIFIED') {
        completedCount += 1;
      } else if (j.status === 'FAILED_FINAL') {
        failedCount += 1;
      } else if (j.status === 'UPLOAD_PENDING' || j.status === 'DOWNLOADED') {
        waitingUploadCount += 1;
        inProgressCount += 1;
      } else if (j.status === 'UPLOADED') {
        verifyingCount += 1;
        inProgressCount += 1;
      } else if (j.status === 'RETRY_PENDING') {
        retryingCount += 1;
        inProgressCount += 1;
      } else if (j.status === 'DOWNLOADING' || j.status === 'UPLOADING' || j.status === 'CLASSIFYING') {
        inProgressCount += 1;
      } else {
        // PENDING / CLASSIFIED
        pendingCount += 1;
      }
    }

    const avgFileBytes = knownTotalBytesCount > 0 ? knownTotalBytesSum / knownTotalBytesCount : 0;
    for (const j of userJobs) {
      if (j.status === 'VERIFIED' || j.status === 'FAILED_FINAL') continue;
      if (j.status === 'DOWNLOADING' && j.totalBytes > 0) {
        remainingBytesEstimate += Math.max(0, j.totalBytes - j.bytesDownloaded);
      } else if (j.status === 'UPLOADING' && j.totalBytes > 0) {
        remainingBytesEstimate += Math.max(0, j.totalBytes - Number(j.bytesUploaded || 0));
      } else {
        remainingBytesEstimate += j.totalBytes > 0 ? j.totalBytes : avgFileBytes;
      }
    }

    const queuedCount = pendingCount + retryingCount + waitingUploadCount + verifyingCount;
    const dlWin = this.computeWindowBps(this.recentDownloadBytes);
    this.recentDownloadBytes = dlWin.pruned;
    const ulWin = this.computeWindowBps(this.recentUploadBytes);
    this.recentUploadBytes = ulWin.pruned;
    const totalBps = this.computeBytesPerSecond();
    const tasksPerMinute = this.computeTasksPerMinute();

    const sourceCb = this.breakerSnapshot(this.sourceBreaker);
    const driveCb = this.breakerSnapshot(this.driveBreaker);

    const mappedJobs = userJobs
      .sort((a, b) => a.orderIndex - b.orderIndex)
      .slice(0, 500)
      .map((j) => {
        totalRetries += j.retryCount || 0;
        // Use cached tempFileSizeBytes to avoid synchronous fs.statSync across 500 jobs on every snapshot.
        const tempSize = j.tempFileSizeBytes || 0;
        const tempReady = Boolean(j.tempFilePath && tempSize > 0);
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
          externalId: j.externalId,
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
          engineUsed: j.engineUsed,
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
    } else if (sourceCb.failures > 0 || driveCb.failures > 0 || retryingCount > 0) {
      recoveryState = 'degraded';
    }

    const secondsSinceLastProgress =
      this.lastGlobalProgressAt > 0 ? Math.max(0, Math.floor((now - this.lastGlobalProgressAt) / 1000)) : null;

    // Honest ETA: NEVER show a fake/growing ETA when speed is 0 B/s or tasks are stalled.
    const hasActiveTransfers = this.activeDownloads > 0 || this.activeUploads > 0;
    const isGloballyStalled =
      this.status === 'running' &&
      hasActiveTransfers &&
      totalBps < 1024 &&
      (activeStuckCount > 0 || (secondsSinceLastProgress !== null && secondsSinceLastProgress >= 20));

    let estimatedSecondsRemaining: number | null = null;
    const unfinishedCount =
      pendingCount + retryingCount + waitingUploadCount + verifyingCount + this.activeDownloads + this.activeUploads;
    if (unfinishedCount > 0 && !isGloballyStalled && activeStuckCount === 0 && totalBps >= 10_000) {
      if (remainingBytesEstimate > 0) {
        estimatedSecondsRemaining = Math.round(remainingBytesEstimate / totalBps);
      } else if (tasksPerMinute >= 0.1) {
        estimatedSecondsRemaining = Math.round((unfinishedCount / tasksPerMinute) * 60);
      }
    }

    // Clear plain-Spanish headline describing what the system is doing right now.
    let statusHeadline = 'Todo listo. Pulsa «Iniciar automatización» para continuar.';
    if (this.status === 'paused') {
      statusHeadline = 'En pausa. El progreso guardado se conserva para reanudar sin repetir descargas.';
    } else if (sourceCb.state === 'open') {
      statusHeadline = 'La fuente rechazó varios vídeos distintos seguidos. Esperando brevemente para reintentar automáticamente.';
    } else if (driveCb.state === 'open') {
      statusHeadline = 'Google Drive está temporalmente limitado o sin espacio. Pausando subidas de forma segura.';
    } else if (isGloballyStalled || activeStuckCount > 0) {
      const secs = Math.max(20, secondsSinceLastProgress || 0);
      const durText =
        secs >= 60 ? `${Math.floor(secs / 60)} min ${secs % 60} s` : `${secs} s`;
      statusHeadline = `Sin actividad real (0 B/s durante ${durText}). Watchdog cancelando y recuperando automáticamente las tareas bloqueadas.`;
    } else if (this.activeDownloads > 0 && this.activeUploads > 0) {
      statusHeadline = `Descargando ${this.activeDownloads} ${this.activeDownloads === 1 ? 'vídeo' : 'vídeos'} y subiendo ${this.activeUploads} a Google Drive.`;
    } else if (this.activeDownloads > 0) {
      statusHeadline = `Descargando ${this.activeDownloads} ${this.activeDownloads === 1 ? 'vídeo' : 'vídeos'} en este momento.`;
    } else if (this.activeUploads > 0) {
      statusHeadline = `Subiendo ${this.activeUploads} ${this.activeUploads === 1 ? 'vídeo' : 'vídeos'} a Google Drive.`;
    } else if (waitingUploadCount > 0 && !this.driveTokensByUser.has(ownerUid) && !hasOfflineDriveCredentials()) {
      const waitingBytes = userJobs
        .filter((j) => j.status === 'UPLOAD_PENDING' || j.status === 'DOWNLOADED')
        .reduce((sum, j) => sum + Number(j.tempFileSizeBytes || j.bytesDownloaded || j.totalBytes || 0), 0);
      const waitingGbText = waitingBytes > 0 ? ` (${(waitingBytes / (1024 ** 3)).toFixed(2)} GB)` : '';
      statusHeadline =
        waitingUploadCount >= DRIVE_OFFLINE_BACKPRESSURE_COUNT
          ? `Hay ${waitingUploadCount} vídeo(s)${waitingGbText} descargados esperando conexión con Google Drive. Nuevas descargas en pausa para proteger el disco.`
          : `Hay ${waitingUploadCount} vídeo(s)${waitingGbText} descargados esperando conexión con Google Drive.`;
    } else if (retryingCount > 0 && this.status === 'running') {
      statusHeadline = `Recuperando ${retryingCount} ${retryingCount === 1 ? 'vídeo' : 'vídeos'} con reintento automático.`;
    } else if (unfinishedCount === 0 && completedCount > 0) {
      statusHeadline =
        failedCount > 0
          ? `Completados ${completedCount} vídeos en Drive (${failedCount} en error permanente).`
          : `Completados ${completedCount} vídeos verificados en Google Drive.`;
    } else if (pendingCount > 0 && this.status === 'running') {
      statusHeadline = `Preparando la descarga de ${pendingCount} vídeos pendientes en cola.`;
    }

    const waitingUploadBytes = userJobs
      .filter((j) => j.status === 'UPLOAD_PENDING' || j.status === 'DOWNLOADED')
      .reduce((sum, j) => sum + Number(j.tempFileSizeBytes || j.bytesDownloaded || j.totalBytes || 0), 0);
    const ownerDriveConnected = this.driveTokensByUser.has(ownerUid) || hasOfflineDriveCredentials();
    const stopReason = this.computeStopReason({
      waitingUploadCount,
      waitingUploadBytes,
      pendingCount,
      retryingCount,
      inProgressCount,
      completedCount,
      driveConnected: ownerDriveConnected,
      sourceCbState: sourceCb.state,
      driveCbState: driveCb.state,
      isGloballyStalled: isGloballyStalled || activeStuckCount > 0,
    });

    const mem = process.memoryUsage();
    return {
      status: this.status,
      workerInstanceId: this.workerId,
      engineMode: this.engineMode,
      activeEngineResolved: this.resolvePreferredEngine(),
      maxConcurrency: this.maxConcurrency,
      adaptiveConcurrency: this.effectiveDownloadConcurrency(),
      curlAvailable: Boolean(this.curlVersion),
      driveOfflineConfigured: hasOfflineDriveCredentials(),
      activeDownloads: this.activeDownloads,
      activeUploads: this.activeUploads,
      queuedCount,
      totalCount: userJobs.length,
      pendingCount,
      inProgressCount,
      waitingUploadCount,
      verifyingCount,
      completedCount,
      retryingCount,
      failedCount,
      totalBytesProcessed: this.totalBytesProcessed,
      bytesPerSecond: totalBps,
      downloadBytesPerSecond: dlWin.bps,
      uploadBytesPerSecond: ulWin.bps,
      estimatedSecondsRemaining,
      statusHeadline,
      stopReason,
      lastProgressAt: this.lastGlobalProgressAt > 0 ? new Date(this.lastGlobalProgressAt).toISOString() : null,
      secondsSinceLastProgress,
      tasksPerMinute,
      stuckTasksRecovered: this.stuckTasksRecovered,
      activeStuckCount,
      totalRetries,
      lastSystemActivityAt: new Date(this.lastSystemActivityAt).toISOString(),
      recoveryState,
      watchdogTimeoutSec: Math.round(this.watchdogTimeoutMs / 1000),
      registeredSourcesCount: this.registeredSources.size,
      isTickActive: this.isTickRunning,
      ramUsageMb: Math.round(mem.rss / (1024 * 1024)),
      ramTotalMb: getContainerMemoryTotalMb(),
      cpuCount: getContainerCpuCount(),
      engineStats: CONCRETE_ENGINES.map((m) => this.engineStats[m]),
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
      this.jobStallTracker.delete(key);
      this.pushActivity('error', `Error permanente en "${job.title}" (${phase}): ${cleanErr}. La cola continúa con los demás vídeos.`);
      this.persistState(true);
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
      this.persistState(true);
      return;
    }

    const activeBandwidthFlowing = this.computeBytesPerSecond() >= 1024;
    if (phase === 'download' && (kind === 'temporary' || (kind === 'stalled' && !activeBandwidthFlowing))) {
      this.recordBreakerFailure(this.sourceBreaker, 'fuente', cleanErr, {
        videoKey: key,
        failedVideoMap: this.sourceFailedVideos,
      });
    } else if (phase === 'upload' && (kind === 'temporary' || (kind === 'stalled' && !activeBandwidthFlowing))) {
      this.recordBreakerFailure(this.driveBreaker, 'Google Drive', cleanErr, {
        videoKey: key,
        failedVideoMap: this.driveFailedVideos,
      });
    }

    const schedule = computeRetrySchedule(job.retryCount, job.retryPass, job.maxRetries);
    job.retryCount += 1;
    job.retryPass = schedule.nextPass;

    if (schedule.shouldRetry) {
      job.status = 'RETRY_PENDING';
      job.nextRetryAt = Date.now() + schedule.delayMs;
      this.pushActivity(
        'warn',
        `Reintento ${job.retryCount}/${job.maxRetries} programado en ${Math.round(schedule.delayMs / 1000)}s para "${job.title}": ${cleanErr}`,
      );
    } else {
      job.status = 'FAILED_FINAL';
      job.nextRetryAt = undefined;
      this.jobStallTracker.delete(key);
      this.pushActivity(
        'error',
        `Tarea marcada como ERROR tras ${job.retryCount} intentos: "${job.title}" (${cleanErr}). Continuando automáticamente con el resto.`,
      );
    }
    this.persistState(true);
  }

  /**
   * Real 2-stage autonomous watchdog sweep:
   * - Stage 1: Aborts ONLY the stalled job's AbortController after watchdogTimeoutMs without byte progress.
   * - Stage 2: If an aborted promise still hasn't settled after 10s (or orphan lock > 15s),
   *   force-reclaims its concurrency slot safely via execution token so the queue can NEVER deadlock.
   * - Resets corrupt/blocked .part chunks if a video stalls twice in a row at the exact same byte offset.
   */
  public runWatchdogSweep(now = Date.now(), overrideTimeoutMs?: number): number {
    const thresholdMs = overrideTimeoutMs ?? this.watchdogTimeoutMs;
    const forceReleaseGraceMs = 10_000;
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
      const activeExec = this.jobExecTokens.get(key);
      const lastProgMs =
        this.jobLastProgressAt.get(key) ||
        this.jobStartedAt.get(key) ||
        (job.lastProgressAt ? Date.parse(job.lastProgressAt) : 0) ||
        (job.updatedAt ? Date.parse(job.updatedAt) : 0);

      // Case A: Orphan lock (marked locked/processing with no active controller running)
      if (!controller && now - lastProgMs > 15_000) {
        if (activeExec) {
          this.releaseActiveSlot(key, extKey, activeExec.token);
        } else {
          this.activeExternalIds.delete(extKey);
          this.jobStartedAt.delete(key);
          this.jobLastProgressAt.delete(key);
        }
        job.lockedBy = undefined;
        if (job.status === 'UPLOADING') {
          job.status = job.driveFileId
            ? 'UPLOADED'
            : job.tempFilePath && fs.existsSync(job.tempFilePath)
              ? 'UPLOAD_PENDING'
              : 'PENDING';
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
        const phase = job.status === 'UPLOADING' ? 'upload' : 'download';
        const msg = `Watchdog: "${job.title}" bloqueada sin progreso durante ${stalledSec}s. Cancelando y recuperando.`;

        // Stage 1: Trigger clean abort once and record timestamp.
        if (controller && !controller.signal.aborted) {
          this.jobAbortedAt.set(key, now);
          this.stuckTasksRecovered += 1;
          recovered += 1;
          this.pushActivity('warn', msg);
          controller.abort(new Error(`Watchdog: tarea bloqueada sin progreso durante ${stalledSec}s.`));
          continue;
        }

        // Stage 2: Force-reclaim wedged execution slot if aborted promise refused to settle.
        const abortedAt = this.jobAbortedAt.get(key) || 0;
        if (!controller || (abortedAt > 0 && now - abortedAt >= forceReleaseGraceMs)) {
          this.stuckTasksRecovered += 1;
          recovered += 1;
          if (activeExec) {
            this.releaseActiveSlot(key, extKey, activeExec.token);
          } else {
            this.activeExternalIds.delete(extKey);
            this.jobAbortControllers.delete(key);
            this.jobAbortedAt.delete(key);
            this.jobStartedAt.delete(key);
          }
          this.jobLastProgressAt.delete(key);
          job.lockedBy = undefined;

          if (phase === 'download') {
            const prev = this.jobStallTracker.get(key);
            const curBytes = job.bytesDownloaded || 0;
            const repeatedSameOffset = prev && prev.lastBytes === curBytes ? prev.count + 1 : 1;
            this.jobStallTracker.set(key, { lastBytes: curBytes, count: repeatedSameOffset });
            if (repeatedSameOffset >= 2) {
              this.clearStallArtifacts(job);
              this.pushActivity(
                'warn',
                `Watchdog limpió fragmentos atascados de "${job.title}" (${curBytes} bytes) para reintentar desde cero.`,
              );
            }
          }
          this.pushActivity('warn', `${msg} (liberación forzada de slot).`);
          this.scheduleRetry(job, phase, msg);
        }
      }
    }

    if (recovered > 0) {
      this.persistState(true);
    }
    return recovered;
  }

  private async tick(): Promise<void> {
    if (this.isTickRunning) return;
    this.isTickRunning = true;
    this.tickStartedAt = Date.now();
    try {
      const now = Date.now();
      this.runWatchdogSweep(now);

      if (this.activeDownloads > 0 || this.activeUploads > 0) {
        this.notifyListeners(false);
      }

      if (this.status !== 'running') return;

      const candidates = Array.from(this.jobs.values()).sort((a, b) => a.orderIndex - b.orderIndex);

      // Phase 1: Upload ready local files (or verify already-uploaded driveFileId) to Google Drive in parallel
      if (this.canUseBreaker(this.driveBreaker)) {
        const tokenCacheByOwner = new Map<string, string | null>();
        const resolveTokenBounded = async (ownerUid: string): Promise<string | null> => {
          if (tokenCacheByOwner.has(ownerUid)) return tokenCacheByOwner.get(ownerUid) ?? null;
          const token = await Promise.race<string | null>([
            this.resolveDriveToken(ownerUid),
            new Promise<null>((resolve) => setTimeout(() => resolve(null), 8_000)),
          ]);
          tokenCacheByOwner.set(ownerUid, token);
          return token;
        };
        for (const job of candidates) {
          if (this.activeUploads >= Math.max(this.maxUploadConcurrency, this.maxConcurrency)) break;
          if (job.lockedBy) continue;
          const extKey = this.externalKey(job.ownerUid, job.externalId);
          if (this.activeExternalIds.has(extKey)) continue;

          if (job.status === 'UPLOAD_PENDING' || job.status === 'DOWNLOADED' || job.status === 'UPLOADED') {
            const token = await resolveTokenBounded(job.ownerUid);
            if (!token) continue;
            if (!job.driveFileId && (!job.tempFilePath || !fs.existsSync(job.tempFilePath))) {
              job.status = 'PENDING';
              continue;
            }
            const jobKey = this.jobKey(job.ownerUid, job.videoId);
            const execToken = Symbol('upload');
            const controller = new AbortController();
            const combinedSignal = AbortSignal.any([this.pauseAbortController.signal, controller.signal]);
            this.jobAbortControllers.set(jobKey, controller);
            this.jobAbortedAt.delete(jobKey);
            this.jobExecTokens.set(jobKey, { token: execToken, direction: 'upload' });
            this.jobStartedAt.set(jobKey, now);
            this.jobLastProgressAt.set(jobKey, now);
            job.lockedBy = this.workerId;
            job.lastProgressAt = new Date(now).toISOString();
            this.activeExternalIds.add(extKey);
            this.activeUploads += 1;
            void this.runUploadAndVerify(job, token, combinedSignal, controller.signal, execToken).finally(() => {
              this.releaseActiveSlot(jobKey, extKey, execToken);
              setImmediate(() => {
                if (this.status === 'running') void this.tick();
              });
            });
          }
        }
      }

      // Phase 2: Start downloads for PENDING or due RETRY_PENDING jobs (prioritize new PENDING before retries)
      if (this.canUseBreaker(this.sourceBreaker)) {
        // Compute upload-queue backpressure per owner so downloaded files never fill Render's disk
        // while Google Drive is disconnected or uploads lag behind.
        const waitingByOwner = new Map<string, { count: number; bytes: number }>();
        let totalWaitingUploads = 0;
        for (const j of candidates) {
          if (j.status === 'UPLOAD_PENDING' || j.status === 'DOWNLOADED') {
            totalWaitingUploads += 1;
            const prev = waitingByOwner.get(j.ownerUid) || { count: 0, bytes: 0 };
            prev.count += 1;
            prev.bytes += Number(j.tempFileSizeBytes || j.bytesDownloaded || j.totalBytes || 0);
            waitingByOwner.set(j.ownerUid, prev);
          }
        }
        const baseDlLimit = this.effectiveDownloadConcurrency();
        const rssMb = Math.round(process.memoryUsage().rss / (1024 * 1024));
        const totalMemMb = getContainerMemoryTotalMb();
        const freeDiskBytes = getDiskFreeBytes(this.downloadDir);
        const memoryTight = totalMemMb <= 700 && rssMb >= Math.round(totalMemMb * 0.72);
        const diskTight = freeDiskBytes !== null && freeDiskBytes < 250 * 1024 * 1024;
        const dlLimit =
          totalWaitingUploads >= DRIVE_SATURATED_BACKPRESSURE_COUNT || memoryTight || diskTight
            ? 1
            : baseDlLimit;
        if ((memoryTight || diskTight) && now - this.lastBackpressureLogAt > 3 * 60_000) {
          this.lastBackpressureLogAt = now;
          this.pushActivity(
            'warn',
            memoryTight
              ? `Memoria alta (${rssMb}/${totalMemMb} MB): limitando temporalmente nuevas descargas a 1 simultánea para evitar reinicios OOM.`
              : `Espacio temporal bajo (<250 MB libres): limitando temporalmente nuevas descargas a 1 simultánea.`,
          );
        }
        const offlineDriveReady = hasOfflineDriveCredentials();
        const downloadCandidates = [
          ...candidates.filter((j) => j.status === 'PENDING' || j.status === 'CLASSIFIED'),
          ...candidates.filter((j) => j.status === 'RETRY_PENDING' && (!j.nextRetryAt || j.nextRetryAt <= now)),
        ];
        for (const job of downloadCandidates) {
          if (this.activeDownloads >= dlLimit) break;
          if (job.lockedBy) continue;
          const ownerWaiting = waitingByOwner.get(job.ownerUid);
          const ownerDriveConnected = offlineDriveReady || this.driveTokensByUser.has(job.ownerUid);
          if (ownerWaiting && ownerWaiting.count >= DRIVE_OFFLINE_BACKPRESSURE_COUNT && !ownerDriveConnected) {
            if (now - this.lastBackpressureLogAt > 5 * 60_000) {
              this.lastBackpressureLogAt = now;
              const gbText = (ownerWaiting.bytes / (1024 ** 3)).toFixed(2);
              this.pushActivity(
                'warn',
                `Backpressure activo: ${ownerWaiting.count} vídeos (${gbText} GB) en disco esperando conexión con Google Drive. Se pausan nuevas descargas hasta reconectar Drive (ningún archivo se ha borrado).`,
              );
            }
            continue;
          }
          const extKey = this.externalKey(job.ownerUid, job.externalId);
          if (this.activeExternalIds.has(extKey)) continue;

          const jobKey = this.jobKey(job.ownerUid, job.videoId);
          const execToken = Symbol('download');
          const controller = new AbortController();
          const combinedSignal = AbortSignal.any([this.pauseAbortController.signal, controller.signal]);
          this.jobAbortControllers.set(jobKey, controller);
          this.jobAbortedAt.delete(jobKey);
          this.jobExecTokens.set(jobKey, { token: execToken, direction: 'download' });
          this.jobStartedAt.set(jobKey, now);
          this.jobLastProgressAt.set(jobKey, now);
          job.lockedBy = this.workerId;
          job.lastProgressAt = new Date(now).toISOString();
          this.activeExternalIds.add(extKey);
          this.activeDownloads += 1;
          void this.runDownload(job, combinedSignal, controller.signal, execToken).finally(() => {
            this.releaseActiveSlot(jobKey, extKey, execToken);
            setImmediate(() => {
              if (this.status === 'running') void this.tick();
            });
          });
        }
      }

      // Transition to idle when nothing left is queued or active
      const remaining = Array.from(this.jobs.values()).some(
        (j) =>
          j.status === 'PENDING' ||
          j.status === 'CLASSIFIED' ||
          j.status === 'DOWNLOADING' ||
          j.status === 'DOWNLOADED' ||
          j.status === 'UPLOAD_PENDING' ||
          j.status === 'UPLOADING' ||
          j.status === 'UPLOADED' ||
          j.status === 'RETRY_PENDING',
      );
      if (!remaining && this.activeDownloads === 0 && this.activeUploads === 0) {
        this.status = 'idle';
        this.persistState(true);
      }
    } finally {
      this.isTickRunning = false;
      this.tickStartedAt = 0;
    }
  }

  private async runDownload(
    job: WorkerJobRecord,
    signal: AbortSignal,
    watchdogSignal?: AbortSignal,
    execToken?: symbol,
  ): Promise<void> {
    const jobKey = this.jobKey(job.ownerUid, job.videoId);
    const isStaleRun = () => Boolean(execToken && this.jobExecTokens.get(jobKey)?.token !== execToken);
    if (signal.aborted || this.status !== 'running' || isStaleRun()) {
      if (!isStaleRun()) job.lockedBy = undefined;
      return;
    }

    job.status = 'DOWNLOADING';
    job.error = undefined;
    job.errorPhase = undefined;
    job.updatedAt = new Date().toISOString();
    this.persistState();

    // Skip downloading completely if the file is already verified/present in Google Drive
    const driveToken = await this.resolveDriveToken(job.ownerUid);
    if (isStaleRun()) return;
    if (driveToken && job.externalId) {
      try {
        const existingInDrive = await findExistingVideoByExternalId(driveToken, job.externalId, signal);
        if (isStaleRun()) return;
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
          this.jobStallTracker.delete(jobKey);
          this.pushActivity('info', `Omitido "${job.title}": ya existe en Google Drive.`);
          this.persistState(true);
          return;
        }
      } catch (err) {
        if (isStaleRun()) return;
        if (this.isAbortError(err) || signal.aborted) {
          // Handled cleanly below
        }
        // Non-blocking: proceed with download if Drive pre-check fails transiently.
      }
    }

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

        const resolvedEngine = this.resolvePreferredEngine();
        job.engineUsed = resolvedEngine;
        const dlStartMs = Date.now();
        const useYtDlp = resolvedEngine === 'ytdlp' && Boolean(this.ytdlpVersion);
        const useRemote = resolvedEngine === 'bilivault';

        const downloadRemoteBiliVault = () =>
          bilivaultConnector.downloadMedia({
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

        if (isBilibiliUrl && Date.now() < this.bilibiliRateLimitUntilMs) {
          if (bilivaultConnector.hasCredentials() && Date.now() >= this.remoteAuthFailedUntil) {
            job.engineUsed = 'bilivault';
            this.pushActivity(
              'info',
              `Bilibili en enfriamiento anti-412: usando conector remoto BiliVault para "${job.title}".`,
            );
            await downloadRemoteBiliVault();
            // Do NOT return early — fall through so statSync transitions job to UPLOAD_PENDING!
          } else {
            const waitSec = Math.max(10, Math.ceil((this.bilibiliRateLimitUntilMs - Date.now()) / 1000));
            const coolErr = new Error(
              `Bilibili HTTP 412: enfriamiento anti-bot activo (${waitSec}s restantes).`,
            ) as Error & { statusCode?: number };
            coolErr.statusCode = 412;
            throw coolErr;
          }
        } else if (useYtDlp) {
          try {
            await this.downloadViaYtDlp(job, safeCheck.url, targetPath, signal);
            this.bilibiliRateLimitHits = 0;
            this.recordEngineOutcome('ytdlp', true, fs.existsSync(targetPath) ? fs.statSync(targetPath).size : 0, Date.now() - dlStartMs);
          } catch (ytErr) {
            if (this.isAbortError(ytErr) || signal.aborted) throw ytErr;
            const ytMsg = ytErr instanceof Error ? ytErr.message : String(ytErr);
            this.recordEngineOutcome('ytdlp', false, 0, Date.now() - dlStartMs, ytMsg);
            if (isBilibiliUrl) {
              try {
                this.pushActivity('warn', `yt-dlp falló en "${job.title}": probando motor directo con sesión buvid3.`);
                await this.downloadViaBilibiliDirect(job, safeCheck.url, targetPath, signal);
                job.engineUsed = this.curlVersion ? 'turbo' : 'node_parallel';
                this.bilibiliRateLimitHits = 0;
              } catch (directErr) {
                if (this.isAbortError(directErr) || signal.aborted) throw directErr;
                const dCode = (directErr as { statusCode?: number }).statusCode;
                const dMsg = directErr instanceof Error ? directErr.message : String(directErr);
                const is412 = dCode === 412 || /HTTP 412|código -412|anti-bot/i.test(dMsg);
                if (is412) {
                  this.bilibiliRateLimitHits = Math.min(4, this.bilibiliRateLimitHits + 1);
                  const coolMs = Math.min(180_000, 45_000 * this.bilibiliRateLimitHits);
                  this.bilibiliRateLimitUntilMs = Date.now() + coolMs;
                }
                let recoveredViaRemote = false;
                if (bilivaultConnector.hasCredentials() && Date.now() >= this.remoteAuthFailedUntil) {
                  try {
                    job.engineUsed = 'bilivault';
                    this.pushActivity(
                      'warn',
                      `Bilibili rechazó descarga directa (${dCode || 'error'}) en "${job.title}": intentando conector remoto BiliVault.`,
                    );
                    await downloadRemoteBiliVault();
                    recoveredViaRemote = true;
                  } catch (remoteFallbackErr) {
                    if (this.isAbortError(remoteFallbackErr) || signal.aborted) throw remoteFallbackErr;
                    const rfMsg =
                      remoteFallbackErr instanceof Error ? remoteFallbackErr.message : String(remoteFallbackErr);
                    this.recordEngineOutcome('bilivault', false, 0, Date.now() - dlStartMs, rfMsg);
                    if (/HTTP 40[13]/.test(rfMsg) || /Authentication required/i.test(rfMsg)) {
                      this.remoteAuthFailedUntil = Date.now() + 10 * 60 * 1000;
                    }
                  }
                }
                if (!recoveredViaRemote) throw directErr;
              }
            } else {
              throw ytErr;
            }
          }
        } else if (isBilibiliUrl) {
          const downloadDirectWithFallback = async (remoteAlreadyTried: boolean): Promise<void> => {
            const directMode: ConcreteEngineMode = this.curlVersion ? 'turbo' : 'node_parallel';
            try {
              job.engineUsed = directMode;
              await this.downloadViaBilibiliDirect(job, safeCheck.url, targetPath, signal);
            } catch (directErr) {
              if (this.isAbortError(directErr) || signal.aborted) throw directErr;
              const statusCode = (directErr as { statusCode?: number }).statusCode;
              const directMsg = directErr instanceof Error ? directErr.message : String(directErr);
              this.recordEngineOutcome(directMode, false, 0, Date.now() - dlStartMs, directMsg);
              const shouldFallbackEngine =
                statusCode === 412 ||
                statusCode === 403 ||
                statusCode === 429 ||
                /HTTP (?:403|412|429)|código -412|Watchdog|bloqueada|sin progreso|timeout|timed out|incomplet|ECONNRESET|ETIMEDOUT|EPIPE|EAI_AGAIN|socket hang up|curl/i.test(
                  directMsg,
                );

              if (!shouldFallbackEngine) throw directErr;

              let fallbackErr: unknown = directErr;

              if (this.ytdlpVersion) {
                try {
                  job.engineUsed = 'ytdlp';
                  const reasonLabel =
                    statusCode === 412 || statusCode === 403 || statusCode === 429
                      ? `HTTP ${statusCode}`
                      : 'bloqueo/timeout';
                  this.pushActivity(
                    'warn',
                    `Motor directo falló (${reasonLabel}) en "${job.title}": cambiando automáticamente a yt-dlp.`,
                  );
                  await this.downloadViaYtDlp(job, safeCheck.url, targetPath, signal);
                  return;
                } catch (ytErr) {
                  if (this.isAbortError(ytErr) || signal.aborted) throw ytErr;
                  this.recordEngineOutcome('ytdlp', false, 0, Date.now() - dlStartMs, ytErr instanceof Error ? ytErr.message : String(ytErr));
                  fallbackErr = ytErr;
                }
              }

              if (
                !remoteAlreadyTried &&
                bilivaultConnector.hasCredentials() &&
                Date.now() >= this.remoteAuthFailedUntil
              ) {
                try {
                  job.engineUsed = 'bilivault';
                  this.pushActivity(
                    'warn',
                    `Bilibili bloqueó descarga directa de "${job.title}": intentando conector remoto BiliVault.`,
                  );
                  await downloadRemoteBiliVault();
                  return;
                } catch (remoteFallbackErr) {
                  if (this.isAbortError(remoteFallbackErr) || signal.aborted) throw remoteFallbackErr;
                  const rfMsg =
                    remoteFallbackErr instanceof Error ? remoteFallbackErr.message : String(remoteFallbackErr);
                  this.recordEngineOutcome('bilivault', false, 0, Date.now() - dlStartMs, rfMsg);
                  if (/HTTP 40[13]/.test(rfMsg) || /Authentication required/i.test(rfMsg)) {
                    this.remoteAuthFailedUntil = Date.now() + 10 * 60 * 1000;
                  }
                  fallbackErr = remoteFallbackErr;
                }
              }

              throw fallbackErr;
            }
          };

          if (useRemote && bilivaultConnector.hasCredentials() && Date.now() >= this.remoteAuthFailedUntil) {
            try {
              this.pushActivity('info', `Delegando descarga de "${job.title}" al conector remoto de BiliVault.`);
              await downloadRemoteBiliVault();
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
                await downloadDirectWithFallback(true);
              } else {
                throw remoteErr;
              }
            }
          } else {
            const label =
              resolvedEngine === 'turbo' && this.curlVersion
                ? 'Turbo curl HTTP/2 8×'
                : 'Node 8×';
            this.pushActivity('info', `Descarga ${label} de "${job.title}" desde Bilibili.`);
            await downloadDirectWithFallback(false);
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

      if (isStaleRun()) return;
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
        this.persistState(true);
        return;
      }

      const stat = fs.statSync(targetPath);
      if (stat.size <= 0) {
        throw new Error('La descarga finalizó con un archivo vacío (0 bytes).');
      }

      job.tempFilePath = targetPath;
      job.tempFileSizeBytes = stat.size;
      job.bytesDownloaded = stat.size;
      job.totalBytes = stat.size;
      job.progressPct = 100;
      job.downloadedAt = new Date().toISOString();
      job.status = 'UPLOAD_PENDING';
      job.lockedBy = undefined;
      this.jobStallTracker.delete(jobKey);
      this.sourceFailedVideos.delete(jobKey);
      if (job.engineUsed) {
        this.recordEngineOutcome(job.engineUsed, true, stat.size, Math.max(200, Date.now() - (this.jobStartedAt.get(jobKey) || Date.now())));
      }
      this.markJobProgress(job);
      this.recordBreakerSuccess(this.sourceBreaker, 'fuente');
      this.persistState(true);
    } catch (err) {
      if (isStaleRun()) return;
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
        this.persistState(true);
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
    const chunkSize = 2 * 1024 * 1024; // 2 MiB (optimal for HTTP/2 parallel)
    const parallelMax = 8;
    const waveSize = 8; // Flush every 16 MiB instead of 32 MiB to eliminate head-of-line stalling

    // Probe Range support once per CDN host and cache it to skip redundant round-trips on subsequent videos.
    let totalBytes = expectedSize;
    let supportsRange = false;
    let streamHost = '';
    try {
      streamHost = new URL(url).hostname.toLowerCase();
    } catch {
      streamHost = '';
    }
    const cachedRange = streamHost ? this.rangeSupportHosts.get(streamHost) : undefined;
    if (cachedRange === true && expectedSize >= 4 * 1024 * 1024) {
      supportsRange = true;
    } else if (cachedRange !== false) {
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
          if (streamHost) this.rangeSupportHosts.set(streamHost, true);
        } else if (probeRes.ok) {
          totalBytes = Number(probeRes.headers.get('content-length') || totalBytes || 0);
          if (streamHost) this.rangeSupportHosts.set(streamHost, false);
        }
        await probeRes.body?.cancel().catch(() => {});
      } catch (err) {
        if (this.isAbortError(err) || signal.aborted) throw err;
      }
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
          '1',
          '--retry-delay',
          '1',
          '--connect-timeout',
          '12',
          '--speed-limit',
          '2048',
          '--speed-time',
          '15',
          '--max-time',
          '55',
          '--config',
          '-',
        ];

        // Non-blocking async poll of partial chunk sizes every 500ms + internal zero-byte stall killer
        let lastObservedWaveBytes = 0;
        let lastWaveProgressAt = Date.now();
        let pollingInFlight = false;
        const internalStallMs = Math.min(35_000, Math.max(15_000, Math.floor(this.watchdogTimeoutMs * 0.7)));
        let activeChild: ReturnType<typeof spawn> | null = null;
        let stallRejected: ((err: Error) => void) | null = null;

        const pollTimer = setInterval(() => {
          if (Date.now() - lastWaveProgressAt >= internalStallMs && activeChild && stallRejected) {
            const stallErr = new Error(
              `Watchdog: ola curl sin datos nuevos durante ${Math.round(internalStallMs / 1000)}s.`,
            );
            this.killChildProcessHard(activeChild, () => stallRejected?.(stallErr));
            stallRejected(stallErr);
            return;
          }
          if (pollingInFlight) return;
          pollingInFlight = true;
          void Promise.all(
            waveFiles.map((wf) => fs.promises.stat(wf.file).then((s) => s.size).catch(() => 0)),
          )
            .then((sizes) => {
              const currentWaveBytes = sizes.reduce((acc, n) => acc + n, 0);
              const delta = currentWaveBytes - lastObservedWaveBytes;
              if (delta > 0) {
                lastObservedWaveBytes = currentWaveBytes;
                lastWaveProgressAt = Date.now();
                const approxTotal = Math.min(totalBytes, downloadedBytes + currentWaveBytes);
                job.bytesDownloaded = approxTotal;
                job.progressPct = Math.min(99, Math.round((approxTotal / totalBytes) * 100));
                this.markJobProgress(job, delta, 'download');
              }
            })
            .finally(() => {
              pollingInFlight = false;
            });
        }, 500);

        try {
          await new Promise<void>((resolve, reject) => {
            let stderr = '';
            let settled = false;
            const child = spawn('curl', args, { shell: false, stdio: ['pipe', 'ignore', 'pipe'] });
            activeChild = child;

            const finish = (err?: Error) => {
              if (settled) return;
              settled = true;
              signal.removeEventListener('abort', onAbort);
              activeChild = null;
              stallRejected = null;
              if (err) reject(err);
              else resolve();
            };

            stallRejected = (err: Error) => finish(err);

            const onAbort = () => {
              const abortErr = new Error('Descarga pausada o cancelada por watchdog.');
              abortErr.name = 'AbortError';
              this.killChildProcessHard(child, () => finish(abortErr));
            };
            signal.addEventListener('abort', onAbort, { once: true });

            child.stderr.on('data', (chunk: Buffer) => {
              if (stderr.length < 2048) stderr += chunk.toString('utf8');
            });
            child.on('error', (err) => finish(err));
            child.on('close', (code) => {
              if (signal.aborted) {
                const abortErr = new Error('Descarga pausada o cancelada por watchdog.');
                abortErr.name = 'AbortError';
                finish(abortErr);
                return;
              }
              if (code !== 0) {
                finish(new Error(stderr.trim().split(/\r?\n/).pop() || `curl salió con código ${code}.`));
                return;
              }
              finish();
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

        // Assemble verified chunks asynchronously so the Node.js event loop stays responsive.
        let assembledWaveBytes = 0;
        for (const wf of waveFiles) {
          let buf: Buffer;
          try {
            buf = await fs.promises.readFile(wf.file);
          } catch {
            throw new Error(`Falta bloque ${wf.chunkIdx} tras ola curl.`);
          }
          void fs.promises.unlink(wf.file).catch(() => {});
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
    const parallelWorkers = this.activeDownloads > 1 ? 4 : 8;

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

      for (let attempt = 1; attempt <= 3; attempt += 1) {
        if (signal.aborted || fatalError) return;
        try {
          const res = await fetch(url, {
            method: 'GET',
            headers: {
              ...extraHeaders,
              Range: `bytes=${start}-${end}`,
            },
            signal: AbortSignal.any([signal, AbortSignal.timeout(25_000)]),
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
          if (attempt === 3) {
            throw err instanceof Error ? err : new Error(String(err));
          }
          await this.sleepWithSignal(400 * attempt, signal);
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
      let settled = false;
      let idleTimer: NodeJS.Timeout | null = null;
      const finish = (err?: Error) => {
        if (settled) return;
        settled = true;
        if (idleTimer) clearTimeout(idleTimer);
        signal?.removeEventListener('abort', onAbort);
        if (err) reject(err);
        else resolve();
      };
      const resetIdle = () => {
        if (idleTimer) clearTimeout(idleTimer);
        idleTimer = setTimeout(() => {
          const stallErr = new Error('Watchdog: stream directo sin progreso.');
          readable.destroy(stallErr);
          writeStream.destroy(stallErr);
          finish(stallErr);
        }, Math.min(this.watchdogTimeoutMs, 45_000));
      };
      const onAbort = () => {
        const abortErr = new Error('Descarga directa cancelada por pausa o watchdog.');
        abortErr.name = 'AbortError';
        readable.destroy(abortErr);
        writeStream.destroy(abortErr);
        finish(abortErr);
      };
      signal?.addEventListener('abort', onAbort, { once: true });
      resetIdle();
      readable.on('data', (chunk: Buffer) => {
        resetIdle();
        job.bytesDownloaded += chunk.length;
        if (job.totalBytes > 0) {
          job.progressPct = Math.min(99, Math.round((job.bytesDownloaded / job.totalBytes) * 100));
        }
        this.markJobProgress(job, chunk.length, 'download');
      });
      readable.on('error', (err) => finish(err instanceof Error ? err : new Error(String(err))));
      writeStream.on('error', (err) => finish(err instanceof Error ? err : new Error(String(err))));
      writeStream.on('finish', () => finish());
      writeStream.on('close', () => {
        if (!settled) {
          finish(new Error('El flujo de escritura se cerró antes de completar la descarga.'));
        }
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

    const mediaHeaders: Record<string, string> = {
      'User-Agent':
        'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36',
      Origin: 'https://www.bilibili.com',
      Referer: `https://www.bilibili.com/video/${bvid}/`,
    };

    // Multi-tier anti-412 CID & playurl resolution (buvid3/buvid4 cookies + /pagelist + /wbi + HTML fallback)
    const { cid } = await resolveBilibiliCid(bvid, partNum, signal);
    const { urls: baseCandidates, size: expectedSize } = await resolveBilibiliPlayUrl(bvid, cid, signal);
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
          mediaHeaders,
          signal,
          expectedSize,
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
    let isBilibili = false;
    try {
      const host = new URL(url).hostname;
      isBilibili = /(?:^|\.)(?:bilibili\.com|b23\.tv)$/i.test(host);
    } catch {
      isBilibili = false;
    }

    const args = [
      '--no-playlist',
      '--newline',
      '--progress',
      '--no-warnings',
      '--no-mtime',
      '--retries', '5',
      '--fragment-retries', '5',
      '--concurrent-fragments', '1',
      '--buffer-size', '16K',
      '--socket-timeout', '25',
      '--continue',
      '--merge-output-format', 'mp4',
      '--format', 'bv*[vcodec^=avc]+ba[acodec^=mp4a]/bv*+ba/b',
    ];
    const ffmpegEnv = (process.env.FFMPEG || '').trim();
    if (ffmpegEnv) {
      args.push('--ffmpeg-location', ffmpegEnv);
    }
    if (isBilibili) {
      args.push(
        '--user-agent',
        'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36',
        '--referer',
        'https://www.bilibili.com/',
        '--sleep-requests',
        '2',
      );
      try {
        const cookieHeader = await getBilibiliCookieHeader(signal, false);
        if (cookieHeader) {
          args.push('--add-headers', `Cookie: ${cookieHeader}`);
        }
      } catch {
        // proceed without cookie header if aborted/unavailable
      }
    }
    args.push('--output', targetPath, '--', url);

    await new Promise<void>((resolve, reject) => {
      let stderr = '';
      let settled = false;
      let lastPct = -1;
      let lastDiskBytes = this.getYtDlpAssociatedBytes(targetPath);
      const child = spawn(ytdlpBin, args, { shell: false, stdio: ['ignore', 'pipe', 'pipe'] });
      let stallTimer: NodeJS.Timeout | null = null;
      let diskPollTimer: NodeJS.Timeout | null = null;
      let timer: NodeJS.Timeout | null = null;

      const finish = (err?: Error) => {
        if (settled) return;
        settled = true;
        if (timer) clearTimeout(timer);
        if (stallTimer) clearTimeout(stallTimer);
        if (diskPollTimer) clearInterval(diskPollTimer);
        signal?.removeEventListener('abort', onAbort);
        if (err) reject(err);
        else resolve();
      };

      const resetStall = () => {
        if (stallTimer) clearTimeout(stallTimer);
        stallTimer = setTimeout(() => {
          const stallErr = new Error('Watchdog: yt-dlp sin progreso durante demasiado tiempo.');
          this.killChildProcessHard(child, () => finish(stallErr));
        }, this.watchdogTimeoutMs);
      };

      const onAbort = () => {
        const abortErr = new Error('Descarga yt-dlp cancelada por pausa o watchdog.');
        abortErr.name = 'AbortError';
        this.killChildProcessHard(child, () => finish(abortErr));
      };
      signal?.addEventListener('abort', onAbort, { once: true });
      resetStall();

      // Poll real bytes written to disk every 2s so yt-dlp feeds real speed/bytesDownloaded
      // and NEVER gets falsely killed by the watchdog during slow/large files.
      diskPollTimer = setInterval(() => {
        if (settled) return;
        const currentBytes = this.getYtDlpAssociatedBytes(targetPath);
        if (currentBytes > lastDiskBytes) {
          const delta = currentBytes - lastDiskBytes;
          lastDiskBytes = currentBytes;
          job.bytesDownloaded = currentBytes;
          if (job.totalBytes > 0) {
            job.progressPct = Math.max(
              job.progressPct,
              Math.min(99, Math.round((currentBytes / job.totalBytes) * 100)),
            );
          }
          resetStall();
          this.markJobProgress(job, delta, 'download');
        }
      }, 2_000);

      timer = setTimeout(() => {
        const timeoutErr = new Error('Tiempo máximo de descarga agotado en yt-dlp.');
        this.killChildProcessHard(child, () => finish(timeoutErr));
      }, 20 * 60 * 1000);

      child.stdout.on('data', (chunk: Buffer) => {
        const lines = chunk.toString('utf8').split(/[\r\n]+/);
        for (const line of lines) {
          if (!line) continue;
          const pctMatch = line.match(/\[download\]\s+(\d+(?:\.\d+)?)%(?:\s+of\s+~?\s*(\d+(?:\.\d+)?)\s*(B|KiB|MiB|GiB|TiB|KB|MB|GB|TB))?/i);
          if (pctMatch) {
            const rawPct = Number(pctMatch[1]);
            if (pctMatch[2] && pctMatch[3]) {
              const parsedTotal = this.parseHumanBytes(pctMatch[2], pctMatch[3]);
              if (parsedTotal > job.totalBytes) job.totalBytes = parsedTotal;
            }
            const pctInt = Math.min(99, Math.round(rawPct));
            if (rawPct > lastPct + 0.05) {
              lastPct = rawPct;
              resetStall();
              job.progressPct = Math.max(job.progressPct, pctInt);
              if (job.totalBytes > 0 && lastDiskBytes === 0) {
                const estBytes = Math.round((rawPct / 100) * job.totalBytes);
                const delta = Math.max(0, estBytes - job.bytesDownloaded);
                if (estBytes > job.bytesDownloaded) job.bytesDownloaded = estBytes;
                this.markJobProgress(job, delta, 'download');
              } else {
                this.markJobProgress(job);
              }
            }
          } else if (/\[Merger\]|\[ffmpeg\]|Merging formats|\[ExtractAudio\]|\[Fixup/i.test(line)) {
            resetStall();
            this.markJobProgress(job);
          }
        }
      });
      child.stderr.on('data', (chunk: Buffer) => {
        if (stderr.length < 4096) stderr += chunk.toString('utf8');
      });
      child.on('error', (err) => finish(err));
      child.on('close', (code) => {
        if (signal?.aborted) {
          const abortErr = new Error('Descarga yt-dlp cancelada por pausa o watchdog.');
          abortErr.name = 'AbortError';
          finish(abortErr);
          return;
        }
        if (code !== 0) {
          if (/412|precondition/i.test(stderr)) {
            clearBilibiliCookieCache();
          }
          const lastLine = stderr.trim().split(/\r?\n/).pop() || `yt-dlp salió con código ${code}.`;
          const err = new Error(lastLine) as Error & { statusCode?: number };
          const statusMatch = stderr.match(/HTTP Error (\d{3})/i);
          if (statusMatch) err.statusCode = Number(statusMatch[1]);
          finish(err);
          return;
        }
        finish();
      });
    });
  }

  private async runUploadAndVerify(
    job: WorkerJobRecord,
    token: string,
    signal: AbortSignal,
    watchdogSignal?: AbortSignal,
    execToken?: symbol,
  ): Promise<void> {
    const jobKey = this.jobKey(job.ownerUid, job.videoId);
    const isStaleRun = () => Boolean(execToken && this.jobExecTokens.get(jobKey)?.token !== execToken);
    if (signal.aborted || this.status !== 'running' || isStaleRun()) {
      if (!isStaleRun()) job.lockedBy = undefined;
      return;
    }

    job.status = 'UPLOADING';
    this.markJobProgress(job);
    this.persistState();

    try {
      // If a Drive file ID is already recorded, never re-upload — verify it directly
      if (job.driveFileId) {
        const existingMeta = await getDriveFileMetadata(token, job.driveFileId, signal);
        if (isStaleRun()) return;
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
              job.tempFileSizeBytes = 0;
            } catch {
              // ignore
            }
          }
          this.persistState(true);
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
        signal,
      );
      if (isStaleRun()) return;
      job.driveFolderId = folders.targetFolderId;
      job.driveFolderPath = folders.folderPath;

      // Triple duplicate check in Google Drive (appProperties, exact name, and [externalId] tag)
      let driveFile = await findExistingVideoInDrive(
        token,
        folders.targetFolderId,
        job.filename,
        job.externalId,
        signal,
      );
      if (isStaleRun()) return;

      if (!driveFile) {
        if (!job.tempFilePath || !fs.existsSync(job.tempFilePath)) {
          job.status = 'PENDING';
          job.lockedBy = undefined;
          this.persistState(true);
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
            if (isStaleRun()) return;
            job.bytesUploaded = sent;
            job.totalBytes = total || job.totalBytes;
            job.progressPct = total > 0 ? Math.min(99, Math.round((sent / total) * 100)) : 50;
            this.markJobProgress(job, deltaBytes, 'upload');
          },
        });
      } else {
        this.pushActivity('info', `Duplicado evitado en Drive: "${job.filename}" ya estaba subido.`);
      }
      if (isStaleRun()) return;

      job.status = 'UPLOADED';
      job.driveFileId = driveFile.id;
      job.bytesUploaded = job.totalBytes;
      job.updatedAt = new Date().toISOString();
      this.persistState(true);

      // Mandatory Drive verification step before marking VERIFIED
      const verifiedMeta = await getDriveFileMetadata(token, driveFile.id, signal);
      if (isStaleRun()) return;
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
      this.driveFailedVideos.delete(jobKey);

      // Safe temp file cleanup strictly after verified Drive upload
      if (job.tempFilePath && fs.existsSync(job.tempFilePath)) {
        try {
          fs.unlinkSync(job.tempFilePath);
          job.tempFilePath = undefined;
          job.tempFileSizeBytes = 0;
        } catch {
          // ignore cleanup warning
        }
      }
      this.recordBreakerSuccess(this.driveBreaker, 'Google Drive');
      this.completedTimestamps.push(Date.now());
      if (this.completedTimestamps.length > 200) {
        this.completedTimestamps = this.completedTimestamps.slice(-200);
      }
      this.persistState(true);
    } catch (err) {
      if (isStaleRun()) return;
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
        this.persistState(true);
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
            this.persistState(true);
            return;
          }
        }
        job.status = job.driveFileId ? 'UPLOADED' : 'UPLOAD_PENDING';
        job.error = 'Sesión de Google Drive expirada. Reconecta Drive o configura GOOGLE_REFRESH_TOKEN en Render para subidas 24/7.';
        job.errorPhase = 'drive';
        job.lockedBy = undefined;
        job.updatedAt = new Date().toISOString();
        this.persistState(true);
        return;
      }
      this.scheduleRetry(job, 'upload', errMsg, statusCode);
    }
  }
}
