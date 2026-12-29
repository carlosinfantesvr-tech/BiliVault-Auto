import 'dotenv/config';
import fs from 'node:fs';
import path from 'node:path';
import express from 'express';
import { z } from 'zod';
import {
  DEFAULT_ROOT_FOLDER,
  buildVideoFilename,
  canonicalizeSourceUrl,
  computeRetrySchedule,
  normalizeFilenameStem,
} from './src/shared/catalog.ts';
import { classifyVideoBatch } from './server/classifier.ts';
import {
  createDriveFolder,
  ensureDriveFolderPath,
  findExistingVideoInDrive,
  getDriveFileMetadata,
  listDriveFolderContents,
} from './server/drive.ts';
import { exploreSourceUrl, parseCatalogManifest } from './server/explorer.ts';
import {
  isPrivateIp,
  redactSecrets,
  requireFirebaseAuth,
  resolveSafeChildPath,
  validateSafeExternalUrl,
  type AuthedRequest,
} from './server/security.ts';
import { PipelineWorker } from './server/worker.ts';

const PORT = Number.parseInt(process.env.PORT || '3000', 10) || 3000;
const DOWNLOAD_DIR = process.env.DOWNLOAD_DIR || './.data/downloads';
const STATE_DIR = process.env.STATE_DIR || './.data/state';
const IS_PROD = process.env.NODE_ENV === 'production';

const app = express();
app.disable('x-powered-by');
app.set('trust proxy', 1);

app.use((_req, res, next) => {
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('Referrer-Policy', 'strict-origin-when-cross-origin');
  res.setHeader('Cross-Origin-Resource-Policy', 'same-origin');
  next();
});

app.use(express.json({ limit: '4mb' }));

const worker = new PipelineWorker(DOWNLOAD_DIR, STATE_DIR);
void worker.detectTools().then(() => {
  const autoEnv = String(process.env.AUTOMATION_ENABLED || '').toLowerCase() === 'true';
  if (autoEnv) {
    const intervalMin = Number.parseInt(process.env.AUTOMATION_INTERVAL_MINUTES || '60', 10) || 60;
    worker.setAutomationConfig({ enabled: true, intervalMinutes: intervalMin });
  }
  worker.startLoop();
  // Kick off an immediate non-blocking recovery & discovery cycle on boot when automation is enabled.
  if (autoEnv || worker.getAutomationSnapshot().enabled) {
    setTimeout(() => {
      void worker.runAutomationCycle();
    }, 3_000).unref?.();
  }
});

// Public health endpoint (compatible with Render health checks)
app.get('/api/health', (_req, res) => {
  const tools = worker.getToolStatus();
  const auto = worker.getAutomationSnapshot();
  const snap = worker.getSnapshot('__health__');
  const queue = worker.getGlobalQueueDiagnostics();
  res.json({
    ready: true,
    node: process.version,
    ytdlp: tools.ytdlp,
    ffmpeg: tools.ffmpeg,
    curl: tools.curl,
    engineMode: tools.engineMode,
    activeEngineResolved: tools.activeEngineResolved,
    maxConcurrency: tools.maxConcurrency,
    adaptiveConcurrency: tools.adaptiveConcurrency,
    ramUsageMb: tools.ramUsageMb,
    ramTotalMb: tools.ramTotalMb,
    cpuCount: tools.cpuCount,
    geminiConfigured: Boolean(process.env.GEMINI_API_KEY),
    remoteBiliVaultConfigured: tools.remoteBiliVaultConfigured,
    driveOfflineConfigured: tools.driveOfflineConfigured,
    automationEnabled: auto.enabled,
    workerStatus: snap.status,
    recoveryState: snap.recoveryState,
    stuckTasksRecovered: snap.stuckTasksRecovered,
    watchdogTimeoutSec: snap.watchdogTimeoutSec,
    registeredSourcesCount: snap.registeredSourcesCount,
    circuitBreakers: snap.circuitBreakers,
    queue,
    diskUsedBytes: tools.diskUsedBytes,
    diskFreeBytes: tools.diskFreeBytes,
    timestamp: new Date().toISOString(),
  });
});

// Protected catalog exploration
app.post('/api/catalog/explore', requireFirebaseAuth, async (req: AuthedRequest, res) => {
  const schema = z.object({
    url: z.string().min(5).max(2048),
    maxItems: z.number().int().min(1).max(2000).optional(),
  });
  const parsed = schema.safeParse(req.body);
  if (!parsed.success) {
    res.status(400).json({ error: 'URL o límite inválido.' });
    return;
  }

  try {
    const result = await exploreSourceUrl(parsed.data.url, parsed.data.maxItems || 500);
    res.json(result);
  } catch (err) {
    res.status(400).json({ error: redactSecrets(err instanceof Error ? err.message : 'Error explorando catálogo.') });
  }
});

// Protected manifest import (JSON / CSV / newline URLs)
app.post('/api/catalog/import', requireFirebaseAuth, async (req: AuthedRequest, res) => {
  const schema = z.object({
    content: z.string().min(1).max(2 * 1024 * 1024),
    maxItems: z.number().int().min(1).max(2000).optional(),
  });
  const parsed = schema.safeParse(req.body);
  if (!parsed.success) {
    res.status(400).json({ error: 'Contenido de manifiesto inválido.' });
    return;
  }

  try {
    const result = await parseCatalogManifest(parsed.data.content, parsed.data.maxItems || 2000);
    res.json(result);
  } catch (err) {
    res.status(400).json({ error: redactSecrets(err instanceof Error ? err.message : 'Error procesando manifiesto.') });
  }
});

// Protected AI metadata classification using Gemini
app.post('/api/ai/classify', requireFirebaseAuth, async (req: AuthedRequest, res) => {
  const schema = z.object({
    videos: z
      .array(
        z.object({
          id: z.string().min(1).max(128),
          externalId: z.string().min(1).max(160),
          originalTitle: z.string().min(1).max(300),
          description: z.string().max(1000).optional(),
          sourceUrl: z.string().min(1).max(1000),
          durationSec: z.number().min(0).optional(),
          orderIndex: z.number().int().min(0).optional(),
          existingCategory: z.string().max(80).optional(),
        }),
      )
      .min(1)
      .max(25),
  });

  const parsed = schema.safeParse(req.body);
  if (!parsed.success) {
    res.status(400).json({ error: 'Lote de clasificación inválido (máximo 25 vídeos por petición).' });
    return;
  }

  try {
    const results = await classifyVideoBatch(
      parsed.data.videos.map((v, i) => ({
        ...v,
        orderIndex: v.orderIndex ?? i + 1,
      })),
    );
    res.json({ results });
  } catch (err) {
    const msg = err instanceof Error ? err.message : 'Error llamando al clasificador IA.';
    const status = msg.includes('GEMINI_API_KEY') ? 503 : 502;
    res.status(status).json({ error: redactSecrets(msg) });
  }
});

// Protected worker queue controls
app.get('/api/worker/status', requireFirebaseAuth, (req: AuthedRequest, res) => {
  if (req.uid && req.driveToken) {
    worker.setUserDriveToken(req.uid, req.driveToken);
  }
  const snapshot = worker.getSnapshot(req.uid!);
  res.json({
    ...snapshot,
    automation: worker.getAutomationSnapshot(),
    tools: worker.getToolStatus(),
  });
});

// Server-Sent Events stream for real-time dashboard updates without heavy polling
app.get('/api/worker/stream', requireFirebaseAuth, (req: AuthedRequest, res) => {
  const uid = req.uid!;
  if (req.driveToken) {
    worker.setUserDriveToken(uid, req.driveToken);
  }

  res.setHeader('Content-Type', 'text/event-stream; charset=utf-8');
  res.setHeader('Cache-Control', 'no-cache, no-transform');
  res.setHeader('Connection', 'keep-alive');
  res.setHeader('X-Accel-Buffering', 'no');
  res.flushHeaders?.();

  let lastPayloadHash = '';
  const pushSnapshot = () => {
    try {
      const payload = {
        ...worker.getSnapshot(uid),
        automation: worker.getAutomationSnapshot(),
        tools: worker.getToolStatus(),
      };
      const serialized = JSON.stringify(payload);
      // Include stall/ETA/headline so 0 B/s and blocked/recovering transitions always reach the browser live
      const stalledBucket = typeof payload.secondsSinceLastProgress === 'number' ? Math.floor(payload.secondsSinceLastProgress / 10) : -1;
      const hashKey = `${payload.status}|${payload.activeDownloads}|${payload.activeUploads}|${payload.queuedCount}|${payload.inProgressCount ?? 0}|${payload.bytesPerSecond}|${payload.completedCount}|${payload.failedCount}|${payload.retryingCount}|${payload.activeStuckCount}|${payload.estimatedSecondsRemaining ?? 'none'}|${stalledBucket}|${payload.recoveryState}|${payload.stopReason ?? ''}|${payload.statusHeadline}|${serialized.length}`;
      if (hashKey === lastPayloadHash) return;
      lastPayloadHash = hashKey;
      res.write(`data: ${serialized}\n\n`);
    } catch {
      // ignore closed socket errors
    }
  };

  pushSnapshot();
  const unsubscribe = worker.subscribe(pushSnapshot);
  const heartbeat = setInterval(() => {
    try {
      res.write(': keepalive\n\n');
    } catch {
      // ignore
    }
  }, 15_000);
  heartbeat.unref?.();

  req.on('close', () => {
    unsubscribe();
    clearInterval(heartbeat);
  });
});

// Persist active source URLs on the server so unattended cycles detect new videos automatically
app.post('/api/worker/register-sources', requireFirebaseAuth, (req: AuthedRequest, res) => {
  const schema = z.object({
    sources: z
      .array(
        z.object({
          id: z.string().min(1).max(128),
          name: z.string().min(1).max(160),
          url: z.string().min(5).max(1000),
          rootFolderName: z.string().max(160).optional(),
          rootFolderId: z.string().max(160).optional(),
          maxRetries: z.number().int().min(1).max(8).optional(),
        }),
      )
      .max(50),
  });
  const parsed = schema.safeParse(req.body);
  if (!parsed.success) {
    res.status(400).json({ error: 'Lista de fuentes inválida.' });
    return;
  }
  const registered = worker.registerSources(req.uid!, parsed.data.sources);
  res.json({ registered, total: worker.getSnapshot(req.uid!).registeredSourcesCount ?? registered });
});

// Non-destructively reconcile Firestore-verified records (with driveFileId) into the server queue
// so Render ephemeral-disk redeploys never recount or re-download already backed-up videos.
app.post('/api/worker/reconcile-verified', requireFirebaseAuth, (req: AuthedRequest, res) => {
  const schema = z.object({
    records: z
      .array(
        z.object({
          videoId: z.string().min(1).max(160),
          externalId: z.string().min(1).max(160),
          title: z.string().max(300),
          sourceUrl: z.string().min(5).max(1000),
          category: z.string().max(120).optional(),
          subcategory: z.string().max(120).optional(),
          filename: z.string().max(260).optional(),
          orderIndex: z.number().int().min(0).max(1_000_000).optional(),
          driveFileId: z.string().min(5).max(160),
          driveWebViewLink: z.string().max(500).optional(),
          driveFolderPath: z.string().max(260).optional(),
          verifiedAt: z.string().max(64).optional(),
          totalBytes: z.number().min(0).max(100_000_000_000).optional(),
        }),
      )
      .max(1000),
  });
  const parsed = schema.safeParse(req.body);
  if (!parsed.success) {
    res.status(400).json({ error: 'Lista de registros verificados inválida.' });
    return;
  }
  const result = worker.reconcileVerified(req.uid!, parsed.data.records);
  res.json({ ...result, snapshot: worker.getSnapshot(req.uid!) });
});

// Protected source connectivity check (BiliVault connector)
app.get('/api/source/check', requireFirebaseAuth, async (_req: AuthedRequest, res) => {
  try {
    const health = await worker.checkSourceHealth();
    res.json(health);
  } catch (err) {
    res.status(502).json({
      error: redactSecrets(err instanceof Error ? err.message : 'No se pudo comprobar la fuente.'),
    });
  }
});

// Protected cloud automation scheduler endpoints
app.get('/api/automation/status', requireFirebaseAuth, (_req: AuthedRequest, res) => {
  res.json(worker.getAutomationSnapshot());
});

app.post('/api/automation/toggle', requireFirebaseAuth, (req: AuthedRequest, res) => {
  const schema = z.object({
    enabled: z.boolean(),
    intervalMinutes: z.number().int().min(5).max(10080).optional(),
  });
  const parsed = schema.safeParse(req.body);
  if (!parsed.success) {
    res.status(400).json({ error: 'Parámetros de automatización inválidos.' });
    return;
  }
  if (req.uid && req.driveToken) {
    worker.setUserDriveToken(req.uid, req.driveToken);
  }
  const snapshot = worker.setAutomationConfig({
    enabled: parsed.data.enabled,
    intervalMinutes: parsed.data.intervalMinutes,
  });
  res.json(snapshot);
});

app.post('/api/automation/schedule', requireFirebaseAuth, (req: AuthedRequest, res) => {
  const schema = z.object({
    intervalMinutes: z.number().int().min(5).max(10080),
  });
  const parsed = schema.safeParse(req.body);
  if (!parsed.success) {
    res.status(400).json({ error: 'Frecuencia de programación inválida (5–10080 minutos).' });
    return;
  }
  const snapshot = worker.setAutomationConfig({
    intervalMinutes: parsed.data.intervalMinutes,
  });
  res.json(snapshot);
});

app.post('/api/automation/run-now', requireFirebaseAuth, async (req: AuthedRequest, res) => {
  try {
    const snapshot = await worker.runAutomationCycle(req.uid, req.driveToken);
    res.json(snapshot);
  } catch (err) {
    res.status(500).json({
      error: redactSecrets(err instanceof Error ? err.message : 'Error ejecutando ciclo de automatización.'),
    });
  }
});

// Unified one-click start: checks BiliVault & Drive, syncs pending videos without duplicates,
// picks optimal engine automatically, recovers errors, and starts parallel download + upload.
app.post('/api/automation/start-all', requireFirebaseAuth, async (req: AuthedRequest, res) => {
  const schema = z.object({
    items: z
      .array(
        z.object({
          videoId: z.string().min(1).max(128),
          externalId: z.string().min(1).max(160),
          title: z.string().min(1).max(300),
          sourceUrl: z.string().min(1).max(1000),
          category: z.string().min(1).max(80),
          subcategory: z.string().max(80).default(''),
          filename: z.string().max(240).optional(),
          orderIndex: z.number().int().min(0).default(1),
          rootFolderName: z.string().max(160).optional(),
          rootFolderId: z.string().max(160).optional(),
          maxRetries: z.number().int().min(1).max(8).optional(),
        }),
      )
      .max(1000)
      .optional(),
  });
  const parsed = schema.safeParse(req.body || {});
  if (!parsed.success) {
    res.status(400).json({ error: 'Lista de tareas inválida.' });
    return;
  }

  try {
    const result = await worker.startAllAutomation(req.uid!, req.driveToken, parsed.data.items || []);
    res.json(result);
  } catch (err) {
    res.status(500).json({
      error: redactSecrets(err instanceof Error ? err.message : 'Error iniciando automatización.'),
    });
  }
});

app.post('/api/worker/engine', requireFirebaseAuth, (req: AuthedRequest, res) => {
  const schema = z.object({
    engineMode: z.enum(['auto', 'turbo', 'node_parallel', 'ytdlp', 'bilivault']).optional(),
    maxConcurrency: z.number().int().min(1).max(6).optional(),
  });
  const parsed = schema.safeParse(req.body);
  if (!parsed.success) {
    res.status(400).json({ error: 'Configuración de motor inválida (concurrencia 1–6).' });
    return;
  }
  worker.setEngineConfig(parsed.data);
  res.json(worker.getSnapshot(req.uid!));
});

app.post('/api/worker/enqueue', requireFirebaseAuth, (req: AuthedRequest, res) => {
  const schema = z.object({
    maxConcurrency: z.number().int().min(1).max(6).optional(),
    autoStart: z.boolean().optional(),
    items: z
      .array(
        z.object({
          videoId: z.string().min(1).max(128),
          externalId: z.string().min(1).max(160),
          title: z.string().min(1).max(300),
          sourceUrl: z.string().min(1).max(1000),
          category: z.string().min(1).max(80),
          subcategory: z.string().max(80).default(''),
          filename: z.string().max(240).optional(),
          orderIndex: z.number().int().min(0).default(1),
          rootFolderName: z.string().max(160).optional(),
          rootFolderId: z.string().max(160).optional(),
          maxRetries: z.number().int().min(1).max(8).optional(),
        }),
      )
      .min(1)
      .max(200),
  });

  const parsed = schema.safeParse(req.body);
  if (!parsed.success) {
    res.status(400).json({ error: 'Solicitud de cola inválida.' });
    return;
  }

  const out = worker.enqueueJobs(req.uid!, parsed.data.items, {
    maxConcurrency: parsed.data.maxConcurrency,
    autoStart: parsed.data.autoStart,
    driveToken: req.driveToken,
  });
  res.json({ ...out, snapshot: worker.getSnapshot(req.uid!) });
});

app.post('/api/worker/pause', requireFirebaseAuth, (req: AuthedRequest, res) => {
  worker.pause();
  res.json(worker.getSnapshot(req.uid!));
});

app.post('/api/worker/resume', requireFirebaseAuth, (req: AuthedRequest, res) => {
  worker.resume(req.uid!, req.driveToken);
  res.json(worker.getSnapshot(req.uid!));
});

app.post('/api/worker/stop', requireFirebaseAuth, (req: AuthedRequest, res) => {
  const removed = worker.stopPending(req.uid!);
  res.json({ removed, snapshot: worker.getSnapshot(req.uid!) });
});

app.post('/api/worker/retry-errors', requireFirebaseAuth, (req: AuthedRequest, res) => {
  const retried = worker.retryFailed(req.uid!, req.driveToken);
  res.json({ retried, snapshot: worker.getSnapshot(req.uid!) });
});

// Protected Google Drive folder sync & verification proxy (uses caller's Bearer X-Drive-Token)
app.post('/api/drive/ensure-root', requireFirebaseAuth, async (req: AuthedRequest, res) => {
  if (!req.driveToken) {
    res.status(401).json({ error: 'Falta token de acceso de Google Drive. Reconecta tu cuenta.' });
    return;
  }
  const schema = z.object({ folderName: z.string().min(1).max(160).optional() });
  const parsed = schema.safeParse(req.body || {});
  const name = parsed.success && parsed.data.folderName ? parsed.data.folderName : DEFAULT_ROOT_FOLDER;

  try {
    const folder = await createDriveFolder(req.driveToken, name);
    const contents = await listDriveFolderContents(req.driveToken, folder.id);
    res.json({ folder, contents });
  } catch (err) {
    const statusCode = (err as { statusCode?: number }).statusCode === 401 ? 401 : 502;
    res.status(statusCode).json({ error: redactSecrets(err instanceof Error ? err.message : 'Error en Google Drive.') });
  }
});

app.post('/api/drive/sync-folder', requireFirebaseAuth, async (req: AuthedRequest, res) => {
  if (!req.driveToken) {
    res.status(401).json({ error: 'Falta token de acceso de Google Drive.' });
    return;
  }
  const schema = z.object({
    rootFolderName: z.string().min(1).max(160).optional(),
    rootFolderId: z.string().max(160).optional(),
    category: z.string().min(1).max(80),
    subcategory: z.string().max(80).optional(),
  });
  const parsed = schema.safeParse(req.body);
  if (!parsed.success) {
    res.status(400).json({ error: 'Datos de carpeta inválidos.' });
    return;
  }
  try {
    const info = await ensureDriveFolderPath(
      req.driveToken,
      parsed.data.rootFolderName || DEFAULT_ROOT_FOLDER,
      parsed.data.category,
      parsed.data.subcategory,
      parsed.data.rootFolderId,
    );
    res.json(info);
  } catch (err) {
    const statusCode = (err as { statusCode?: number }).statusCode === 401 ? 401 : 502;
    res.status(statusCode).json({ error: redactSecrets(err instanceof Error ? err.message : 'Error sincronizando carpeta Drive.') });
  }
});

app.post('/api/drive/verify-file', requireFirebaseAuth, async (req: AuthedRequest, res) => {
  if (!req.driveToken) {
    res.status(401).json({ error: 'Falta token de acceso de Google Drive.' });
    return;
  }
  const schema = z.object({
    fileId: z.string().max(160).optional(),
    folderId: z.string().max(160).optional(),
    fileName: z.string().max(240).optional(),
    externalId: z.string().max(160).optional(),
  });
  const parsed = schema.safeParse(req.body);
  if (!parsed.success) {
    res.status(400).json({ error: 'Parámetros de verificación inválidos.' });
    return;
  }
  try {
    const file = parsed.data.fileId
      ? await getDriveFileMetadata(req.driveToken, parsed.data.fileId)
      : parsed.data.folderId && parsed.data.fileName
        ? await findExistingVideoInDrive(
            req.driveToken,
            parsed.data.folderId,
            parsed.data.fileName,
            parsed.data.externalId,
          )
        : null;
    res.json({ verified: Boolean(file && file.id && !file.trashed), file });
  } catch (err) {
    const statusCode = (err as { statusCode?: number }).statusCode === 401 ? 401 : 502;
    res.status(statusCode).json({ error: redactSecrets(err instanceof Error ? err.message : 'Error verificando archivo en Drive.') });
  }
});

app.get('/api/drive/list', requireFirebaseAuth, async (req: AuthedRequest, res) => {
  if (!req.driveToken) {
    res.status(401).json({ error: 'Falta token de acceso de Google Drive.' });
    return;
  }
  const folderId = String(req.query.folderId || '').trim();
  if (!folderId || folderId.length > 160) {
    res.status(400).json({ error: 'folderId requerido.' });
    return;
  }
  try {
    const files = await listDriveFolderContents(req.driveToken, folderId);
    res.json({ files });
  } catch (err) {
    const statusCode = (err as { statusCode?: number }).statusCode === 401 ? 401 : 502;
    res.status(statusCode).json({ error: redactSecrets(err instanceof Error ? err.message : 'Error listando carpeta Drive.') });
  }
});

// Protected real self-test suite (non-destructive)
app.post('/api/system/run-tests', requireFirebaseAuth, async (_req, res) => {
  const results: Array<{ name: string; status: 'pass' | 'warn' | 'fail'; detail: string }> = [];

  // 1. SSRF private IP block
  const ssrfLoopback = await validateSafeExternalUrl('https://127.0.0.1/secret');
  const ssrfMeta = await validateSafeExternalUrl('https://169.254.169.254/latest/meta-data');
  const ssrfPass = !ssrfLoopback.ok && !ssrfMeta.ok && isPrivateIp('10.0.0.5') && !isPrivateIp('8.8.8.8');
  results.push({
    name: 'Protección SSRF y bloqueo de IPs privadas',
    status: ssrfPass ? 'pass' : 'fail',
    detail: ssrfPass
      ? 'Bloqueados correctamente localhost, metadatos link-local y rangos privados.'
      : 'Falló el filtrado de direcciones internas.',
  });

  // 2. Path traversal & filename normalization
  const escaped = resolveSafeChildPath(DOWNLOAD_DIR, '../../etc/passwd');
  const safeName = buildVideoFilename(7, 'Card Control: Double Lift / Tutorial!', 'BV1abc123');
  const traversalOk = escaped === null || !escaped.includes('/etc/passwd');
  const stemOk = !normalizeFilenameStem('../bad:name*?.mp4').includes('/');
  results.push({
    name: 'Confinamiento de rutas temporales y normalización',
    status: traversalOk && stemOk ? 'pass' : 'fail',
    detail: `Ejemplo generado: ${safeName}`,
  });

  // 3. Canonical URL duplicate detection
  const u1 = canonicalizeSourceUrl('https://www.bilibili.com/video/BV1xx411c7mD/?spm_id_from=333.1007');
  const u2 = canonicalizeSourceUrl('https://m.bilibili.com/video/BV1xx411c7mD');
  results.push({
    name: 'Deduplicación por URL canónica',
    status: u1 === u2 ? 'pass' : 'fail',
    detail: u1 === u2 ? `Ambas URLs se unificaron en ${u1}` : 'No coincidieron las URLs canónicas.',
  });

  // 4. Mandatory 3-pass retry schedule
  const r1 = computeRetrySchedule(0, 0, 5);
  const r2 = computeRetrySchedule(2, 1, 5);
  const r3 = computeRetrySchedule(4, 2, 5);
  const rFinal = computeRetrySchedule(5, 3, 5);
  const retryOk = r1.shouldRetry && r2.nextPass === 2 && r3.nextPass === 3 && !rFinal.shouldRetry;
  results.push({
    name: 'Máquina de estados y backoff de 3 pasadas',
    status: retryOk ? 'pass' : 'fail',
    detail: retryOk
      ? `Pasada 1 (${Math.round(r1.delayMs / 1000)}s) -> Pasada 2 (${Math.round(r2.delayMs / 1000)}s) -> Pasada 3 (${Math.round(r3.delayMs / 1000)}s) -> FAILED_FINAL`
      : 'La transición de reintentos no cumple el esquema.',
  });

  // 5. Local media binaries & storage
  const tools = await worker.detectTools();
  results.push({
    name: 'Binarios FFmpeg y yt-dlp',
    status: tools.ffmpeg && tools.ytdlp ? 'pass' : tools.ffmpeg ? 'warn' : 'fail',
    detail: `ffmpeg=${tools.ffmpeg ?? 'no encontrado'} · yt-dlp=${tools.ytdlp ?? 'no instalado en este contenedor (incluido en Dockerfile de Render)'}`,
  });

  // 6. Gemini AI key configured
  results.push({
    name: 'Motor de clasificación IA (Gemini)',
    status: process.env.GEMINI_API_KEY ? 'pass' : 'warn',
    detail: process.env.GEMINI_API_KEY
      ? 'GEMINI_API_KEY disponible en el servidor.'
      : 'Falta GEMINI_API_KEY en Settings > Secrets.',
  });

  // 7. Remote origin probe (bilivault.onrender.com)
  try {
    const healthRes = await fetch('https://bilivault.onrender.com/api/health', {
      signal: AbortSignal.timeout(7000),
    });
    const health = healthRes.ok ? ((await healthRes.json()) as { ytdlp?: string; ffmpeg?: string }) : null;
    results.push({
      name: 'Conectividad con bilivault.onrender.com',
      status: healthRes.ok ? 'pass' : 'warn',
      detail: healthRes.ok
        ? `HTTP 200 · yt-dlp=${health?.ytdlp ?? 'n/a'} · ${health?.ffmpeg ?? 'n/a'} (interfaz principal protegida con Basic Auth 401).`
        : `Respondió HTTP ${healthRes.status}.`,
    });
  } catch (err) {
    results.push({
      name: 'Conectividad con bilivault.onrender.com',
      status: 'warn',
      detail: err instanceof Error ? err.message : 'Sin respuesta.',
    });
  }

  // 8. Disk writability check
  const testFile = path.join(DOWNLOAD_DIR, '.write_probe');
  try {
    fs.writeFileSync(testFile, 'ok');
    fs.unlinkSync(testFile);
    results.push({
      name: 'Permisos de almacenamiento temporal',
      status: 'pass',
      detail: `Directorio ${path.resolve(DOWNLOAD_DIR)} escribible y limpio.`,
    });
  } catch (err) {
    results.push({
      name: 'Permisos de almacenamiento temporal',
      status: 'fail',
      detail: err instanceof Error ? err.message : 'No se pudo escribir en DOWNLOAD_DIR.',
    });
  }

  res.json({
    passed: results.filter((r) => r.status === 'pass').length,
    warnings: results.filter((r) => r.status === 'warn').length,
    failed: results.filter((r) => r.status === 'fail').length,
    results,
  });
});

async function startServer() {
  if (!IS_PROD) {
    const { createServer: createViteServer } = await import('vite');
    const vite = await createViteServer({
      server: {
        middlewareMode: true,
        hmr: false,
        ws: false,
      },
      appType: 'spa',
    });
    // Preserve all /@vite/client exports (updateStyle, removeStyle, createHotContext, etc.)
    // while suppressing the unconditional HMR WebSocket connect() in middleware mode.
    app.get('/@vite/client', async (_req, res, next) => {
      try {
        const result = await vite.transformRequest('/@vite/client');
        if (!result?.code) {
          next();
          return;
        }
        const patched = result.code.replace(
          'transport.connect(createHMRHandler(handleMessage));',
          '/* HMR WebSocket disabled in middleware mode */',
        );
        res.setHeader('Content-Type', 'application/javascript; charset=utf-8');
        res.setHeader('Cache-Control', 'no-store');
        res.send(patched);
      } catch {
        next();
      }
    });
    app.use(vite.middlewares);
  } else {
    const distDir = path.resolve('dist');
    app.use(express.static(distDir));
    app.get(/^(?!\/api(?:\/|$)).*/, (_req, res) => {
      res.sendFile(path.join(distDir, 'index.html'));
    });
  }

  app.listen(PORT, '0.0.0.0', () => {
    console.log(`Billy Vault Auto server listening on http://0.0.0.0:${PORT}`);
  });
}

void startServer();
