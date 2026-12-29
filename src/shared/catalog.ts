export type VideoStatus =
  | 'PENDING'
  | 'DOWNLOADING'
  | 'DOWNLOADED'
  | 'CLASSIFYING'
  | 'CLASSIFIED'
  | 'UPLOAD_PENDING'
  | 'UPLOADING'
  | 'UPLOADED'
  | 'VERIFIED'
  | 'RETRY_PENDING'
  | 'FAILED_FINAL';

export type SourceType =
  | 'bilibili_season'
  | 'bilibili_series'
  | 'bilibili_favlist'
  | 'bilibili_space'
  | 'bilibili_url'
  | 'bilivault_remote'
  | 'manifest';

export type SourceStatus = 'active' | 'scanning' | 'error' | 'paused';
export type EngineStatus = 'idle' | 'running' | 'paused' | 'stopping';
export type LogLevel = 'info' | 'warn' | 'error' | 'success';
export type LogPhase =
  | 'explore'
  | 'download'
  | 'classify'
  | 'upload'
  | 'verify'
  | 'retry'
  | 'system'
  | 'auth'
  | 'drive';

export const ALL_VIDEO_STATUSES: readonly VideoStatus[] = [
  'PENDING',
  'DOWNLOADING',
  'DOWNLOADED',
  'CLASSIFYING',
  'CLASSIFIED',
  'UPLOAD_PENDING',
  'UPLOADING',
  'UPLOADED',
  'VERIFIED',
  'RETRY_PENDING',
  'FAILED_FINAL',
] as const;

export const INITIAL_CATEGORIES: readonly string[] = [
  'Card Magic',
  'Close-Up Magic',
  'Coin Magic',
  'Mentalism',
  'Sleight of Hand',
  'Street Magic',
  'Stage Magic',
  'Card Flourishes',
  'Magic Theory',
  'Misdirection',
  'Rubber Band Magic',
  'Rope Magic',
  'Cups and Balls',
  'Sponge Ball Magic',
  'Prediction Magic',
  'Levitation',
  'Performance and Presentation',
  'Tutorials',
  'Miscellaneous',
  'Catalog and Documentation',
  'Needs Review',
] as const;

export const SUGGESTED_SUBCATEGORIES: Record<string, readonly string[]> = {
  'Card Magic': [
    'Controls',
    'Forces',
    'False Shuffles',
    'False Cuts',
    'Card Changes',
    'Tutorials',
  ],
  'Coin Magic': ['Palming', 'Vanishes', 'Productions', 'Tutorials'],
  'Card Flourishes': ['Cuts', 'Fans', 'Spreads', 'Aerials'],
  Mentalism: ['Billets', 'Psychological Forces', 'Predictions', 'Cold Reading'],
  'Sleight of Hand': ['Palming', 'Switches', 'Steals', 'Timing'],
  'Magic Theory': ['Framing', 'Construction', 'Psychology', 'History'],
};

export const BLUEPRINT_LIMITS = {
  id: 128,
  externalId: 160,
  title: 300,
  filename: 240,
  description: 1000,
  url: 1000,
  category: 80,
  subcategory: 80,
  tag: 50,
  maxTags: 10,
  error: 500,
  errorPhase: 60,
  logMessage: 600,
  driveId: 160,
  drivePath: 260,
  driveLink: 500,
} as const;

export const DEFAULT_ROOT_FOLDER = 'Learn Some Magic';
export const DEFAULT_ORIGIN_URL = 'https://bilivault.onrender.com';

export const STATUS_LABELS_ES: Record<VideoStatus, string> = {
  PENDING: 'Pendiente',
  DOWNLOADING: 'Descargando',
  DOWNLOADED: 'En cola de subida',
  CLASSIFYING: 'En cola',
  CLASSIFIED: 'En cola',
  UPLOAD_PENDING: 'En cola de subida',
  UPLOADING: 'Subiendo',
  UPLOADED: 'Verificando',
  VERIFIED: 'Completado',
  RETRY_PENDING: 'Recuperándose',
  FAILED_FINAL: 'Error',
};

export const STATUS_TONES: Record<VideoStatus, string> = {
  PENDING: 'text-[#94A3B8]',
  DOWNLOADING: 'text-[#60A5FA]',
  DOWNLOADED: 'text-[#38BDF8]',
  CLASSIFYING: 'text-[#A78BFA]',
  CLASSIFIED: 'text-[#818CF8]',
  UPLOAD_PENDING: 'text-[#FBBF24]',
  UPLOADING: 'text-[#60A5FA]',
  UPLOADED: 'text-[#34D399]',
  VERIFIED: 'text-[#22C55E]',
  RETRY_PENDING: 'text-[#F59E0B]',
  FAILED_FINAL: 'text-[#EF4444]',
};

export type SchedulerState = 'active' | 'paused' | 'processing' | 'error';

export const SCHEDULE_INTERVAL_OPTIONS: Array<{ value: number; label: string }> = [
  { value: 15, label: 'Cada 15 minutos' },
  { value: 30, label: 'Cada 30 minutos' },
  { value: 60, label: 'Cada hora' },
  { value: 180, label: 'Cada 3 horas' },
  { value: 360, label: 'Cada 6 horas' },
  { value: 720, label: 'Cada 12 horas' },
  { value: 1440, label: 'Una vez al día' },
];

export interface AutomationSnapshot {
  enabled: boolean;
  state: SchedulerState;
  intervalMinutes: number;
  lastRunAt: string | null;
  nextRunAt: string | null;
  lastRunSummary: string | null;
  sourceHealth: {
    ok: boolean;
    configured: boolean;
    authRequired: boolean;
    authenticated: boolean;
    origin: string;
    ytdlp?: string | null;
    ffmpeg?: string | null;
    activeJobs?: number;
    message: string;
    checkedAt: string;
  } | null;
  recentActivity: Array<{
    id: string;
    ts: string;
    level: LogLevel;
    message: string;
  }>;
}

export interface VaultProfile {
  ownerId: string;
  displayName?: string;
  driveRootFolderId?: string;
  driveRootFolderName: string;
  batchSize: number;
  maxConcurrency: number;
  maxRetries: number;
  engineStatus: EngineStatus;
  automationEnabled?: boolean;
  scheduleIntervalMinutes?: number;
  lastRunAt?: string;
  nextRunAt?: string;
  createdAt?: unknown;
  updatedAt?: unknown;
}

export interface CatalogSource {
  id: string;
  ownerId: string;
  name: string;
  sourceType: SourceType;
  url: string;
  lastScannedAt?: string;
  totalDiscovered: number;
  status: SourceStatus;
  lastError?: string;
  createdAt?: unknown;
  updatedAt?: unknown;
}

export interface VideoRecord {
  id: string;
  ownerId: string;
  sourceId?: string;
  externalId: string;
  originalTitle: string;
  normalizedTitle?: string;
  filename?: string;
  description?: string;
  sourceUrl: string;
  canonicalUrl: string;
  category: string;
  subcategory: string;
  tags: string[];
  confidence: number;
  needsReview: boolean;
  estimatedSizeBytes?: number;
  actualSizeBytes?: number;
  durationSec?: number;
  status: VideoStatus;
  retryCount: number;
  retryPass: number;
  lastError?: string;
  errorPhase?: string;
  nextRetryAt?: string;
  tempFilePath?: string;
  driveFileId?: string;
  driveFolderId?: string;
  driveFolderPath?: string;
  driveWebViewLink?: string;
  isDuplicate: boolean;
  duplicateOfId?: string;
  orderIndex: number;
  downloadedAt?: string;
  verifiedAt?: string;
  createdAt?: unknown;
  updatedAt?: unknown;
}

export interface PipelineLog {
  id: string;
  ownerId: string;
  videoId?: string;
  level: LogLevel;
  phase: LogPhase;
  message: string;
  createdAt?: unknown;
}

export interface DriveFolderMap {
  id: string;
  ownerId: string;
  category: string;
  subcategory?: string;
  folderPath: string;
  driveFolderId: string;
  parentFolderId?: string;
  createdAt?: unknown;
  updatedAt?: unknown;
}

export interface DiscoveredVideoCandidate {
  externalId: string;
  originalTitle: string;
  description: string;
  sourceUrl: string;
  canonicalUrl: string;
  category?: string;
  subcategory?: string;
  durationSec?: number;
  estimatedSizeBytes?: number;
  orderIndex: number;
}

export interface ClassificationResult {
  id: string;
  category: string;
  subcategory: string;
  tags: string[];
  normalizedTitle: string;
  filename: string;
  confidence: number;
  needsReview: boolean;
}

export type DownloadEngineMode = 'auto' | 'turbo' | 'node_parallel' | 'ytdlp' | 'bilivault';
export type ConcreteEngineMode = Exclude<DownloadEngineMode, 'auto'>;

export const DOWNLOAD_ENGINE_OPTIONS: Array<{ value: DownloadEngineMode; label: string; hint: string }> = [
  {
    value: 'auto',
    label: 'Automático (recomendado)',
    hint: 'Elige y cambia solo entre curl HTTP/2, Node 8×, yt-dlp y BiliVault según velocidad real y fallos.',
  },
  {
    value: 'turbo',
    label: 'Turbo (curl HTTP/2 8×)',
    hint: 'Descarga segmentada HTTP/2 paralela con respaldo automático.',
  },
  {
    value: 'node_parallel',
    label: 'Node 8× Segmentado',
    hint: 'Descarga paralela nativa de Node.js en bloques de 1 MiB con reanudación.',
  },
  {
    value: 'ytdlp',
    label: 'yt-dlp + FFmpeg',
    hint: 'Ideal en Docker/Render y cuando Bilibili bloquea peticiones directas (HTTP 412).',
  },
  {
    value: 'bilivault',
    label: 'BiliVault remoto',
    hint: 'Delega en bilivault.onrender.com (requiere credenciales activas).',
  },
];

export interface EnginePerformanceStat {
  mode: ConcreteEngineMode;
  attempts: number;
  successes: number;
  failures: number;
  avgBytesPerSec: number;
  lastBytesPerSec: number;
  lastError: string | null;
  lastUsedAt: string | null;
}

export type CircuitState = 'closed' | 'open' | 'half_open';
export type RecoveryState = 'healthy' | 'recovering' | 'degraded' | 'circuit_open';

export interface CircuitBreakerSnapshot {
  state: CircuitState;
  failures: number;
  openUntil: string | null;
  lastError: string | null;
}

export interface DriveQuotaSnapshot {
  limitBytes: number | null;
  usageBytes: number;
  availableBytes: number | null;
  checkedAt: string;
}

export interface WorkerRuntimeSnapshot {
  status: EngineStatus;
  workerInstanceId?: string;
  engineMode: DownloadEngineMode;
  activeEngineResolved?: ConcreteEngineMode;
  maxConcurrency: number;
  adaptiveConcurrency?: number;
  curlAvailable: boolean;
  driveOfflineConfigured: boolean;
  activeDownloads: number;
  activeUploads: number;
  queuedCount: number;
  totalCount?: number;
  pendingCount?: number;
  inProgressCount?: number;
  waitingUploadCount?: number;
  verifyingCount?: number;
  completedCount?: number;
  retryingCount?: number;
  failedCount?: number;
  totalBytesProcessed: number;
  bytesPerSecond: number;
  downloadBytesPerSecond?: number;
  uploadBytesPerSecond?: number;
  estimatedSecondsRemaining?: number | null;
  statusHeadline?: string;
  stopReason?: string | null;
  lastProgressAt?: string | null;
  secondsSinceLastProgress?: number | null;
  tasksPerMinute?: number;
  stuckTasksRecovered?: number;
  activeStuckCount?: number;
  totalRetries?: number;
  lastSystemActivityAt?: string | null;
  recoveryState?: RecoveryState;
  watchdogTimeoutSec?: number;
  registeredSourcesCount?: number;
  isTickActive?: boolean;
  ramUsageMb?: number;
  ramTotalMb?: number;
  cpuCount?: number;
  engineStats?: EnginePerformanceStat[];
  circuitBreakers?: {
    source: CircuitBreakerSnapshot;
    drive: CircuitBreakerSnapshot;
  };
  driveQuota?: DriveQuotaSnapshot | null;
  jobs: Array<{
    videoId: string;
    externalId?: string;
    title: string;
    status: VideoStatus;
    progressPct: number;
    downloadProgressPct: number;
    uploadProgressPct: number;
    bytesDownloaded: number;
    bytesUploaded: number;
    totalBytes: number;
    retryCount: number;
    retryPass: number;
    engineUsed?: ConcreteEngineMode;
    error?: string;
    errorPhase?: string;
    tempFileReady: boolean;
    tempFileSizeBytes: number;
    driveFileId?: string;
    driveWebViewLink?: string;
    driveFolderPath?: string;
    lastProgressAt?: string;
    stalledSec?: number;
    isStuck?: boolean;
    updatedAt: string;
  }>;
  updatedAt: string;
}

export interface QuickOrganizationResult {
  category: string;
  subcategory: string;
  tags: string[];
  normalizedTitle: string;
  confidence: number;
  needsReview: boolean;
}

const AUTHOR_PATTERNS: Array<{ re: RegExp; category: string; subcategory: string; tag: string }> = [
  { re: /\bdani\s*daortiz\b|\bdaortiz\b|\bchaos\s*project\b|\bsemi[\s-]*auto(?:matic)?\b|\butopia\b|\breloaded\b|\bfreedom\s*of\s*expression\b|\b100%\s*dani\b|\bmoments\b/i, category: 'Card Magic', subcategory: 'Dani DaOrtiz', tag: 'dani-daortiz' },
  { re: /\bbenjamin\s*earl\b|\bben\s*earl\b|\bnew\s*theory\b|\bpast\s*midnight\b|\blesser\s*gods\b|\bskin\b|\breal\s*coin\b|\bunderhand\b/i, category: 'Card Magic', subcategory: 'Benjamin Earl', tag: 'benjamin-earl' },
  { re: /\bjason\s*ladanye\b|\bconfident\s*deceptions\b|\bgame\s*changer\b|\bcard\s*cheat\b|\bgambling\b|\bstacking\b|\bcenter\s*deal\b|\bsecond\s*deal\b|\bbottom\s*deal\b/i, category: 'Card Magic', subcategory: 'Jason Ladanye', tag: 'jason-ladanye' },
  { re: /\basi\s*wind\b|\ba\.?w\.?a\.?c\.?a\.?a\.?n\b|\brepertoire\b|\bdouble\s*exposure\b|\btime\s*is\s*money\b/i, category: 'Card Magic', subcategory: 'Asi Wind', tag: 'asi-wind' },
  { re: /\bwoody\s*aragon\b|\bmemorandum\b|\blove\s*ritual\b/i, category: 'Card Magic', subcategory: 'Woody Aragon', tag: 'woody-aragon' },
  { re: /\broberto\s*giobbi\b|\bcard\s*college\b/i, category: 'Card Magic', subcategory: 'Roberto Giobbi', tag: 'roberto-giobbi' },
  { re: /\bjuan\s*tamariz\b|\bmnemonica\b|\bsonata\b|\bthe\s*magic\s*way\b/i, category: 'Card Magic', subcategory: 'Juan Tamariz', tag: 'juan-tamariz' },
  { re: /\blennart\s*green\b|\bgreen\s*magic\b|\bsnap\s*deal\b/i, category: 'Card Magic', subcategory: 'Lennart Green', tag: 'lennart-green' },
  { re: /\bshawn\s*farquhar\b|\bshin\s*lim\b|\bchris\s*ramsay\b|\bpenguin\s*live\b/i, category: 'Close-Up Magic', subcategory: 'Lectures', tag: 'lecture' },
  { re: /\bdavid\s*williamson\b|\bbill\s*malone\b|\bmichael\s*amm?ar\b|\bdaryl\b|\bvernon\b/i, category: 'Card Magic', subcategory: 'Classics', tag: 'classics' },
  { re: /\bderren\s*brown\b|\bmax\s*maven\b|\bbanachek\b|\bcorinda\b|\bannemann\b|\bluke\s*jermay\b|\bpeter\s*turner\b|\bmadison\b/i, category: 'Mentalism', subcategory: 'Masters', tag: 'mentalism' },
  { re: /\bdavid\s*roth\b|\beric\s*jones\b|\bshoot\s*ogawa\b|\bgarrett\s*thomas\b|\bkainoa\s*harbottle\b|\bmichael\s*rubinstein\b/i, category: 'Coin Magic', subcategory: 'Masters', tag: 'coin-magic' },
];

const TOPIC_PATTERNS: Array<{ re: RegExp; category: string; subcategory: string; tag: string; confidence: number }> = [
  { re: /\bacaan\b|any\s*card\s*at\s*any\s*number|\bbcaan\b/i, category: 'Card Magic', subcategory: 'ACAAN', tag: 'acaan', confidence: 0.9 },
  { re: /\bborrowed\s*deck\b|\bmemorized\s*deck\b|\bmemdeck\b|\bstack(?:ed)?\s*deck\b|\bfar[o]\b|\bfaro\s*shuffle\b/i, category: 'Card Magic', subcategory: 'Memdeck & Stack', tag: 'memdeck', confidence: 0.88 },
  { re: /\bfalse\s*shuffle\b|\bfalse\s*cut\b|\bshuffle\b|\bzarrow\b|\bpush[\s-]*through\b/i, category: 'Card Magic', subcategory: 'False Shuffles', tag: 'false-shuffle', confidence: 0.86 },
  { re: /\bcontrol\b|\bpass\b|\bhermann\b|\bclassic\s*pass\b|\bdouble\s*lift\b|\bdl\b|\bcull\b|\bspread\s*cull\b|\bgaff\b|\bforce\b|\bclassic\s*force\b|\bpinky\s*break\b|\btop\s*change\b|\bswitch\b|\bpalm(?:ing)?\b|\btenkai\b|\bside\s*steal\b|\bcolor\s*change\b|\bglimpse\b|\bpeek\b/i, category: 'Sleight of Hand', subcategory: 'Switches & Controls', tag: 'sleight', confidence: 0.84 },
  { re: /\bflourish|\bcardistry\b|\bspring\b|\bfan\b|\bcharlier\b|\bsybil\b|\bpirouette\b|\baerial\b/i, category: 'Card Flourishes', subcategory: 'Cuts & Fans', tag: 'cardistry', confidence: 0.87 },
  { re: /\bcoin\b|\b硬币\b|\bsilver\s*dollar\b|\bhalf\s*dollar\b|\bmuscle\s*pass\b|\bfrench\s*drop\b|\bretention\s*vanish\b|\bspellbound\b|\bmatrix\b|\bchink[\s-]*a[\s-]*chink\b/i, category: 'Coin Magic', subcategory: 'Sleights & Routines', tag: 'coin', confidence: 0.88 },
  { re: /\bmentalism\b|\bmind\s*read|\bbillet\b|\bcenter\s*tear\b|\bbook\s*test\b|\bpsychological\b|\bprediction\b|\bswamis?\b|\bnail\s*writer\b|\b读心\b|\b心灵\b/i, category: 'Mentalism', subcategory: 'Predictions & Billets', tag: 'mentalism', confidence: 0.87 },
  { re: /\bmisdirection\b|\btiming\b|\battention\b|\b错误引导\b|\boff[\s-]*beat\b/i, category: 'Misdirection', subcategory: 'Attention Control', tag: 'misdirection', confidence: 0.85 },
  { re: /\btheory\b|\bphilosophy\b|\bpsychology\b|\bframing\b|\bstructure\b|\bconstruction\b|\blecture\b|\bworkshop\b|\bseminar\b|\btalk\b|\binterview\b|\b理论\b|\b讲座\b|\b访谈\b/i, category: 'Magic Theory', subcategory: 'Construction & Psychology', tag: 'theory', confidence: 0.82 },
  { re: /\brubber\s*band\b|\bcrazy\s*man'?s?\s*handcuffs\b|\b橡皮筋\b/i, category: 'Rubber Band Magic', subcategory: 'Routines', tag: 'rubber-band', confidence: 0.9 },
  { re: /\brope\b|\bprofessor'?s?\s*nightmare\b|\bring\s*and\s*rope\b|\b绳子\b/i, category: 'Rope Magic', subcategory: 'Routines', tag: 'rope', confidence: 0.88 },
  { re: /\bsponge\s*ball\b|\b海绵球\b/i, category: 'Sponge Ball Magic', subcategory: 'Routines', tag: 'sponge-ball', confidence: 0.9 },
  { re: /\bcups\s*and\s*balls\b|\bchop\s*cup\b|\b三仙归洞\b|\b杯球\b/i, category: 'Cups and Balls', subcategory: 'Routines', tag: 'cups-and-balls', confidence: 0.9 },
  { re: /\blevitat|\bfloating\b|\binvisible\s*thread\b|\bloops\b|\b悬浮\b/i, category: 'Levitation', subcategory: 'Routines', tag: 'levitation', confidence: 0.87 },
  { re: /\bstreet\s*magic\b|\b街头\b/i, category: 'Street Magic', subcategory: 'Performances', tag: 'street', confidence: 0.8 },
  { re: /\bstage\b|\bparlor\b|\b舞台\b|\b沙龙\b/i, category: 'Stage Magic', subcategory: 'Performances', tag: 'stage', confidence: 0.8 },
  { re: /\bcard\b|\bdeck\b|\bpoker\b|\bace\b|\baces\b|\btriumph\b|\bambitious\b|\boil\s*and\s*water\b|\bsandwich\b|\btranspo\b|\breset\b|\btwisting\b|\bopen\s*travelers\b|\bcollector\b|\b纸牌\b|\b扑克\b|\b魔术\b/i, category: 'Card Magic', subcategory: 'Routines', tag: 'card-magic', confidence: 0.78 },
  { re: /\bclose[\s-]*up\b|\b近景\b|\btable\b|\bbar\s*magic\b|\bwalk[\s-]*around\b/i, category: 'Close-Up Magic', subcategory: 'Routines', tag: 'close-up', confidence: 0.76 },
];

export function quickOrganizeVideoMetadata(
  title: string,
  description = '',
  existingCategory = '',
): QuickOrganizationResult {
  const rawTitle = clampText(title || 'Magic Video', BLUEPRINT_LIMITS.title);
  const cleanedTitle = normalizeFilenameStem(rawTitle, 110);
  const haystack = `${rawTitle} ${description || ''} ${existingCategory || ''}`;

  const tags = new Set<string>();
  let authorMatch: (typeof AUTHOR_PATTERNS)[number] | null = null;
  for (const p of AUTHOR_PATTERNS) {
    if (p.re.test(haystack)) {
      tags.add(p.tag);
      if (!authorMatch) authorMatch = p;
    }
  }

  let topicMatch: (typeof TOPIC_PATTERNS)[number] | null = null;
  for (const p of TOPIC_PATTERNS) {
    if (p.re.test(haystack)) {
      tags.add(p.tag);
      if (!topicMatch) topicMatch = p;
    }
  }

  if (authorMatch && topicMatch) {
    // Keep magician collections unified under one category folder, splitting only for distinct prop disciplines
    const isDistinctDiscipline =
      topicMatch.category === 'Coin Magic' ||
      topicMatch.category === 'Mentalism' ||
      topicMatch.category === 'Rubber Band Magic' ||
      topicMatch.category === 'Rope Magic' ||
      topicMatch.category === 'Sponge Ball Magic' ||
      topicMatch.category === 'Cups and Balls';

    return {
      category: isDistinctDiscipline ? topicMatch.category : authorMatch.category,
      subcategory: authorMatch.subcategory || topicMatch.subcategory,
      tags: Array.from(tags).slice(0, BLUEPRINT_LIMITS.maxTags),
      normalizedTitle: cleanedTitle,
      confidence: Math.max(0.86, topicMatch.confidence),
      needsReview: false,
    };
  }

  if (authorMatch) {
    return {
      category: authorMatch.category,
      subcategory: authorMatch.subcategory,
      tags: Array.from(tags).slice(0, BLUEPRINT_LIMITS.maxTags),
      normalizedTitle: cleanedTitle,
      confidence: 0.85,
      needsReview: false,
    };
  }

  if (topicMatch) {
    return {
      category: topicMatch.category,
      subcategory: topicMatch.subcategory,
      tags: Array.from(tags).slice(0, BLUEPRINT_LIMITS.maxTags),
      normalizedTitle: cleanedTitle,
      confidence: topicMatch.confidence,
      needsReview: topicMatch.confidence < 0.75,
    };
  }

  const trimmedExisting = (existingCategory || '').trim();
  if (trimmedExisting && trimmedExisting !== 'Needs Review' && trimmedExisting !== 'Miscellaneous') {
    return {
      category: clampText(trimmedExisting, BLUEPRINT_LIMITS.category),
      subcategory: '',
      tags: Array.from(tags),
      normalizedTitle: cleanedTitle,
      confidence: 0.65,
      needsReview: false,
    };
  }

  return {
    category: 'Needs Review',
    subcategory: '',
    tags: [],
    normalizedTitle: cleanedTitle,
    confidence: 0.2,
    needsReview: true,
  };
}

export function clampText(value: unknown, maxLen: number): string {
  if (typeof value !== 'string') return '';
  return value.replace(/[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F]/g, ' ').trim().slice(0, maxLen);
}

export function sanitizeDocId(raw: string): string {
  const cleaned = String(raw || '')
    .replace(/[^a-zA-Z0-9_-]/g, '_')
    .replace(/_+/g, '_')
    .replace(/^_+|_+$/g, '')
    .slice(0, BLUEPRINT_LIMITS.id);
  return cleaned || `id_${Date.now()}`;
}

export function normalizeFilenameStem(raw: string, maxLen = 120): string {
  let text = String(raw || '')
    .replace(/[\u0000-\u001f\u007f]+/g, ' ')
    .replace(/【/g, ' [')
    .replace(/】/g, '] ')
    .replace(/（/g, ' (')
    .replace(/）/g, ') ')
    .replace(/[<>:"/\\|?*：｜／＼]/g, ' ')
    .replace(/\s+/g, ' ')
    .replace(/(?:\s*-\s*){2,}/g, ' - ')
    .trim()
    .replace(/^[.\s-]+|[.\s]+$/g, '');

  if (text.length > maxLen) {
    text = text.slice(0, maxLen).trim().replace(/[.\s-]+$/g, '');
  }

  if (!text || /^(?:con|prn|aux|nul|com[1-9]|lpt[1-9])$/i.test(text)) {
    return 'Magic Video';
  }
  return text;
}

export function buildVideoFilename(orderIndex: number, title: string, externalId: string): string {
  const order = String(Math.max(1, Math.floor(orderIndex || 1))).padStart(3, '0');
  const stem = normalizeFilenameStem(title, 110);
  const tag = String(externalId || 'vid').replace(/[^a-zA-Z0-9_-]/g, '').slice(0, 32) || 'vid';
  return `${order} - ${stem} [${tag}].mp4`.slice(0, BLUEPRINT_LIMITS.filename);
}

export function buildDriveFolderPath(rootName: string, category: string, subcategory?: string): string {
  const parts = [rootName || DEFAULT_ROOT_FOLDER, category || 'Miscellaneous'];
  if (subcategory && subcategory.trim() && subcategory.trim().toLowerCase() !== category.trim().toLowerCase()) {
    parts.push(subcategory.trim());
  }
  return parts
    .map((p) => normalizeFilenameStem(p, 70))
    .filter(Boolean)
    .join('/')
    .slice(0, BLUEPRINT_LIMITS.drivePath);
}

export function formatBytes(bytes: number | undefined | null): string {
  const value = Number(bytes || 0);
  if (!Number.isFinite(value) || value <= 0) return '0 B';
  const units = ['B', 'KB', 'MB', 'GB', 'TB'];
  let idx = 0;
  let num = value;
  while (num >= 1024 && idx < units.length - 1) {
    num /= 1024;
    idx += 1;
  }
  return `${num.toFixed(idx === 0 ? 0 : num >= 100 ? 0 : 1)} ${units[idx]}`;
}

export function formatDuration(seconds: number | undefined | null): string {
  const sec = Math.floor(Number(seconds || 0));
  if (!Number.isFinite(sec) || sec <= 0) return '—';
  const h = Math.floor(sec / 3600);
  const m = Math.floor((sec % 3600) / 60);
  const s = sec % 60;
  if (h > 0) return `${h}:${String(m).padStart(2, '0')}:${String(s).padStart(2, '0')}`;
  return `${m}:${String(s).padStart(2, '0')}`;
}

/**
 * Progressive exponential backoff with jitter across 3 mandatory retry passes.
 * Pass 1: immediate / short recoverable retry (5s -> 15s -> 45s)
 * Pass 2: batch recovery pass (2m -> 5m)
 * Pass 3: final recovery pass (10m)
 */
export function computeRetrySchedule(
  retryCount: number,
  retryPass: number,
  maxRetries = 5,
): { shouldRetry: boolean; nextPass: number; delayMs: number } {
  const nextCount = retryCount + 1;
  if (nextCount > maxRetries && retryPass >= 3) {
    return { shouldRetry: false, nextPass: 3, delayMs: 0 };
  }
  const pass = retryPass <= 0 ? 1 : nextCount <= 2 ? 1 : nextCount <= 4 ? 2 : 3;
  const baseMs =
    pass === 1
      ? Math.min(45_000, 5_000 * Math.pow(3, Math.max(0, nextCount - 1)))
      : pass === 2
        ? 120_000 * Math.max(1, nextCount - 2)
        : 600_000;
  const jitter = Math.floor(baseMs * (0.15 * Math.random()));
  return { shouldRetry: true, nextPass: pass, delayMs: baseMs + jitter };
}

export type PipelineErrorKind = 'temporary' | 'permanent' | 'quota' | 'auth' | 'stalled';

export function classifyPipelineError(errMessage: string, statusCode?: number): PipelineErrorKind {
  const msg = String(errMessage || '');
  if (
    statusCode === 401 ||
    /HTTP 401|invalid_grant|unauthorized|Sesión de Google Drive expirada|Authentication required/i.test(msg)
  ) {
    return 'auth';
  }
  if (
    /storageQuotaExceeded|insufficient\s*storage|espacio\s*insuficiente|quota\s*exceeded|userRateLimitExceeded|disk\s*full|ENOSPC/i.test(
      msg,
    )
  ) {
    return 'quota';
  }
  if (/watchdog|sin progreso|bloquead[oa]|stalled|Tiempo máximo.*agotado/i.test(msg)) {
    return 'stalled';
  }
  if (
    statusCode === 404 ||
    statusCode === 410 ||
    /No se encontró un identificador BV|código -404|código 62002|código 62004|稿件不可见|video unavailable|URL de descarga inválida|Nombre de archivo inseguro|No hay stream MP4 público disponible/i.test(
      msg,
    )
  ) {
    return 'permanent';
  }
  return 'temporary';
}

export function isSafeHttpUrl(raw: string | undefined | null): boolean {
  if (!raw) return false;
  try {
    const parsed = new URL(raw);
    return parsed.protocol === 'https:' || parsed.protocol === 'http:';
  } catch {
    return false;
  }
}

export function canonicalizeSourceUrl(rawUrl: string): string {
  const parsed = new URL(rawUrl.trim());
  const host = parsed.hostname.toLowerCase();
  if (host.includes('bilibili.com')) {
    let pathname = parsed.pathname.replace(/^\/[a-z]{2}(?:-[a-z0-9]{2,4})?\/(video\/|bangumi\/play\/)/i, '/$1');
    if (/^\/video\/(?:BV[0-9A-Za-z]+|av\d+)\/?$/i.test(pathname)) {
      const canonical = new URL('https://www.bilibili.com');
      canonical.pathname = pathname.endsWith('/') ? pathname : `${pathname}/`;
      const p = parsed.searchParams.get('p');
      if (p && /^\d+$/.test(p) && Number(p) > 1) {
        canonical.searchParams.set('p', p);
      }
      return canonical.toString();
    }
  }
  const tracking = ['utm_source', 'utm_medium', 'utm_campaign', 'spm_id_from', 'vd_source', 'from_spmid', 'share_source', 'share_medium'];
  for (const key of tracking) parsed.searchParams.delete(key);
  parsed.hash = '';
  return parsed.toString();
}

export interface UnifiedLibraryCounters {
  detected: number;
  completed: number;
  pending: number;
  inProgress: number;
  errors: number;
  completedWithDriveId: number;
  completedMissingDriveId: number;
  duplicatesSkipped: number;
  firestoreCount: number;
  workerOnlyCount: number;
}

const IN_PROGRESS_STATUSES = new Set<VideoStatus>([
  'DOWNLOADING',
  'DOWNLOADED',
  'CLASSIFYING',
  'UPLOAD_PENDING',
  'UPLOADING',
  'UPLOADED',
  'RETRY_PENDING',
]);

/**
 * Computes mutually exclusive library counters by merging persistent Firestore videos
 * with the live server worker queue deduplicated by externalId (fallback to videoId).
 *
 * Guaranteed invariant:
 *   detected === completed + pending + inProgress + errors
 */
export function computeUnifiedLibraryCounters(
  videos: Array<Pick<VideoRecord, 'id' | 'externalId' | 'status' | 'driveFileId' | 'isDuplicate'>>,
  workerJobs: Array<{
    videoId: string;
    externalId?: string;
    status: VideoStatus;
    driveFileId?: string;
    isStuck?: boolean;
  }> = [],
): UnifiedLibraryCounters {
  interface MergedEntry {
    fsStatus?: VideoStatus;
    fsDriveFileId?: string;
    workerStatus?: VideoStatus;
    workerDriveFileId?: string;
    workerStuck?: boolean;
  }

  const merged = new Map<string, MergedEntry>();
  const videoIdToKey = new Map<string, string>();
  let duplicatesSkipped = 0;
  let firestoreCount = 0;

  for (const v of videos) {
    if (v.isDuplicate) {
      duplicatesSkipped += 1;
      continue;
    }
    const ext = (v.externalId || '').trim().toLowerCase();
    const key = ext || `id:${v.id}`;
    if (merged.has(key)) {
      duplicatesSkipped += 1;
      const existing = merged.get(key)!;
      if (v.status === 'VERIFIED') existing.fsStatus = 'VERIFIED';
      if (v.driveFileId && !existing.fsDriveFileId) existing.fsDriveFileId = v.driveFileId;
      videoIdToKey.set(v.id, key);
      continue;
    }
    firestoreCount += 1;
    videoIdToKey.set(v.id, key);
    merged.set(key, {
      fsStatus: v.status,
      fsDriveFileId: v.driveFileId,
    });
  }

  let workerOnlyCount = 0;
  for (const j of workerJobs) {
    const ext = (j.externalId || '').trim().toLowerCase();
    const key = (ext && merged.has(ext) ? ext : videoIdToKey.get(j.videoId)) || ext || `id:${j.videoId}`;
    const existing = merged.get(key);
    if (existing) {
      existing.workerStatus = j.status;
      if (j.driveFileId) existing.workerDriveFileId = j.driveFileId;
      if (j.isStuck) existing.workerStuck = true;
    } else {
      workerOnlyCount += 1;
      merged.set(key, {
        workerStatus: j.status,
        workerDriveFileId: j.driveFileId,
        workerStuck: j.isStuck,
      });
    }
  }

  let completed = 0;
  let pending = 0;
  let inProgress = 0;
  let errors = 0;
  let completedWithDriveId = 0;
  let completedMissingDriveId = 0;

  for (const entry of merged.values()) {
    const driveFileId = entry.fsDriveFileId || entry.workerDriveFileId;
    const isCompleted = entry.fsStatus === 'VERIFIED' || entry.workerStatus === 'VERIFIED';

    if (isCompleted) {
      completed += 1;
      if (driveFileId) completedWithDriveId += 1;
      else completedMissingDriveId += 1;
      continue;
    }

    const effectiveStatus: VideoStatus = entry.workerStatus || entry.fsStatus || 'PENDING';
    if (entry.workerStuck || IN_PROGRESS_STATUSES.has(effectiveStatus)) {
      inProgress += 1;
    } else if (effectiveStatus === 'FAILED_FINAL') {
      errors += 1;
    } else {
      pending += 1;
    }
  }

  return {
    detected: merged.size,
    completed,
    pending,
    inProgress,
    errors,
    completedWithDriveId,
    completedMissingDriveId,
    duplicatesSkipped,
    firestoreCount,
    workerOnlyCount,
  };
}

