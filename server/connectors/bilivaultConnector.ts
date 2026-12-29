import fs from 'node:fs';
import { Readable } from 'node:stream';
import { DEFAULT_ORIGIN_URL, clampText } from '../../src/shared/catalog.ts';
import { redactSecrets, validateSafeExternalUrl } from '../security.ts';
import type {
  DiscoverResult,
  MediaDownloadRequest,
  SourceHealthResult,
  VideoSourceConnector,
} from './types.ts';

/**
 * Authorized connector for a private BiliVault instance (Basic Auth via env vars).
 *
 * Technical reality verified against https://bilivault.onrender.com and server.mjs:
 * - GET /api/health returns public JSON: { ready, ytdlp, ffmpeg, active }
 * - GET / returns 401 Basic realm="BiliVault" when APP_USERNAME/APP_PASSWORD are set
 * - POST /api/download starts a single download job and returns { id }
 * - GET /api/jobs/:id returns { id, status, lines, error, file, title, originalTitle }
 * - GET /api/files/:id streams the finalized MP4 file
 * - BiliVault does NOT expose a public catalog/listing API endpoint.
 */
export class BiliVaultConnector implements VideoSourceConnector {
  readonly id = 'bilivault';
  readonly label = 'BiliVault (Conector remoto)';

  private getBaseUrl(): string {
    return (process.env.BILIVAULT_BASE_URL || DEFAULT_ORIGIN_URL).trim().replace(/\/+$/, '');
  }

  private getAuthHeader(): string | null {
    const user = (process.env.BILIVAULT_USERNAME || '').replace(/[\r\n]+/g, '').trim();
    const pass = (process.env.BILIVAULT_PASSWORD || '').replace(/[\r\n]+/g, '');
    if (!user && !pass) return null;
    const encoded = Buffer.from(`${user}:${pass}`, 'utf8').toString('base64');
    return `Basic ${encoded}`;
  }

  hasCredentials(): boolean {
    const user = (process.env.BILIVAULT_USERNAME || '').replace(/[\r\n]+/g, '').trim();
    const pass = (process.env.BILIVAULT_PASSWORD || '').replace(/[\r\n]+/g, '');
    return Boolean(user || pass);
  }

  async checkConnection(): Promise<SourceHealthResult> {
    const checkedAt = new Date().toISOString();
    const rawBase = this.getBaseUrl();
    const safe = await validateSafeExternalUrl(rawBase);
    if (!safe.ok) {
      return {
        ok: false,
        configured: this.hasCredentials(),
        authRequired: true,
        authenticated: false,
        origin: rawBase,
        message: safe.error,
        checkedAt,
      };
    }

    const origin = new URL(safe.url).origin;
    let ytdlp: string | null = null;
    let ffmpeg: string | null = null;
    let activeJobs = 0;

    try {
      const healthRes = await fetch(`${origin}/api/health`, {
        signal: AbortSignal.timeout(8_000),
      });
      if (healthRes.ok) {
        const health = (await healthRes.json()) as {
          ready?: boolean;
          ytdlp?: string | null;
          ffmpeg?: string | null;
          active?: number;
        };
        ytdlp = health.ytdlp ?? null;
        ffmpeg = health.ffmpeg ?? null;
        activeJobs = Number(health.active || 0);
      } else {
        return {
          ok: false,
          configured: this.hasCredentials(),
          authRequired: true,
          authenticated: false,
          origin,
          message: `El servidor respondió HTTP ${healthRes.status} en /api/health.`,
          checkedAt,
        };
      }
    } catch (err) {
      return {
        ok: false,
        configured: this.hasCredentials(),
        authRequired: true,
        authenticated: false,
        origin,
        message: redactSecrets(err instanceof Error ? err.message : 'No se pudo contactar con BiliVault.'),
        checkedAt,
      };
    }

    const authHeader = this.getAuthHeader();
    try {
      const rootRes = await fetch(`${origin}/`, {
        headers: authHeader ? { Authorization: authHeader } : {},
        signal: AbortSignal.timeout(8_000),
      });

      if (rootRes.status === 401) {
        return {
          ok: true,
          configured: this.hasCredentials(),
          authRequired: true,
          authenticated: false,
          origin,
          ytdlp,
          ffmpeg,
          activeJobs,
          message: this.hasCredentials()
            ? 'Credenciales rechazadas por BiliVault (HTTP 401). Verifica BILIVAULT_USERNAME y BILIVAULT_PASSWORD.'
            : 'BiliVault en línea, protegido con Basic Auth (401). Configura BILIVAULT_USERNAME y BILIVAULT_PASSWORD en el servidor.',
          checkedAt,
        };
      }

      if (!rootRes.ok) {
        return {
          ok: false,
          configured: this.hasCredentials(),
          authRequired: false,
          authenticated: false,
          origin,
          ytdlp,
          ffmpeg,
          activeJobs,
          message: `Respuesta inesperada de BiliVault: HTTP ${rootRes.status}.`,
          checkedAt,
        };
      }

      return {
        ok: true,
        configured: this.hasCredentials(),
        authRequired: Boolean(authHeader),
        authenticated: true,
        origin,
        ytdlp,
        ffmpeg,
        activeJobs,
        message: 'Conexión autorizada con BiliVault. Listo para procesar descargas de Bilibili.',
        checkedAt,
      };
    } catch (err) {
      return {
        ok: false,
        configured: this.hasCredentials(),
        authRequired: true,
        authenticated: false,
        origin,
        ytdlp,
        ffmpeg,
        activeJobs,
        message: redactSecrets(err instanceof Error ? err.message : 'Error comprobando autenticación en BiliVault.'),
        checkedAt,
      };
    }
  }

  async discover(targetUrl: string): Promise<DiscoverResult> {
    const health = await this.checkConnection();
    const warnings: string[] = [];
    const notes: string[] = [
      `Origen comprobado: ${health.origin} (${health.message})`,
      'BiliVault es un descargador privado (sin endpoint público de catálogo). Añade URLs o colecciones públicas de Bilibili desde el explorador para que la automatización las procese.',
    ];
    if (!health.authenticated) {
      warnings.push(
        'Para delegar descargas al servidor BiliVault remoto, define BILIVAULT_USERNAME y BILIVAULT_PASSWORD en el entorno del servidor.',
      );
    }
    return {
      sourceType: 'bilivault_remote',
      sourceTitle: `BiliVault (${new URL(targetUrl).host})`,
      totalReported: 0,
      pagesScanned: 1,
      duplicatesSkipped: 0,
      items: [],
      warnings,
      notes,
    };
  }

  /**
   * Delegates a single authorized Bilibili URL download to a configured remote BiliVault instance,
   * polls GET /api/jobs/:id until complete, and streams GET /api/files/:id to targetPath.
   */
  async downloadMedia(req: MediaDownloadRequest): Promise<{ filePath: string; sizeBytes: number }> {
    const authHeader = this.getAuthHeader();
    if (!authHeader) {
      throw new Error('Faltan BILIVAULT_USERNAME y BILIVAULT_PASSWORD en el servidor para usar BiliVault remoto.');
    }

    const rawBase = this.getBaseUrl();
    const safeBase = await validateSafeExternalUrl(rawBase);
    if (!safeBase.ok) {
      throw new Error(safeBase.error);
    }
    const origin = new URL(safeBase.url).origin;

    // 1. Trigger remote job
    const combineSignal = (timeoutMs: number) =>
      req.signal
        ? AbortSignal.any([req.signal, AbortSignal.timeout(timeoutMs)])
        : AbortSignal.timeout(timeoutMs);

    const startRes = await fetch(`${origin}/api/download`, {
      method: 'POST',
      headers: {
        Authorization: authHeader,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({ url: req.sourceUrl, quality: 'best', codec: 'h264' }),
      signal: combineSignal(20_000),
    });

    if (!startRes.ok) {
      const body = await startRes.text().catch(() => '');
      throw new Error(`BiliVault rechazó la descarga (HTTP ${startRes.status}): ${clampText(body, 160)}`);
    }

    const started = (await startRes.json()) as { id?: string; error?: string };
    if (!started.id) {
      throw new Error(started.error || 'BiliVault no devolvió identificador de trabajo.');
    }

    const jobId = started.id;
    const deadline = Date.now() + 20 * 60 * 1000;
    const sleepAbortable = (ms: number) =>
      new Promise<void>((resolve, reject) => {
        if (req.signal?.aborted) {
          const abortErr = new Error('Descarga remota cancelada por pausa o watchdog.');
          abortErr.name = 'AbortError';
          reject(abortErr);
          return;
        }
        const timer = setTimeout(() => {
          req.signal?.removeEventListener('abort', onAbort);
          resolve();
        }, ms);
        const onAbort = () => {
          clearTimeout(timer);
          const abortErr = new Error('Descarga remota cancelada por pausa o watchdog.');
          abortErr.name = 'AbortError';
          reject(abortErr);
        };
        req.signal?.addEventListener('abort', onAbort, { once: true });
      });

    let lastProgressSignature = '';
    let lastProgressAtMs = Date.now();
    const remoteStallLimitMs = 120_000;

    // 2. Poll remote job status with abort-aware wait and stall detection
    while (Date.now() < deadline) {
      await sleepAbortable(2500);
      const jobRes = await fetch(`${origin}/api/jobs/${encodeURIComponent(jobId)}`, {
        headers: { Authorization: authHeader },
        signal: combineSignal(15_000),
      });
      if (!jobRes.ok) {
        throw new Error(`Error consultando trabajo ${jobId} en BiliVault (HTTP ${jobRes.status}).`);
      }
      const job = (await jobRes.json()) as {
        status?: string;
        error?: string | null;
        lines?: string[];
      };

      const lastLine = job.lines?.[job.lines.length - 1] || '';
      const pctMatch = lastLine.match(/(\d+(?:\.\d+)?)%/);
      const sig = `${job.status || ''}|${lastLine}`;
      if (sig !== lastProgressSignature) {
        lastProgressSignature = sig;
        lastProgressAtMs = Date.now();
      } else if (Date.now() - lastProgressAtMs > remoteStallLimitMs) {
        throw new Error(`Watchdog: trabajo remoto ${jobId} sin progreso durante ${Math.round(remoteStallLimitMs / 1000)}s en BiliVault.`);
      }

      if (pctMatch) {
        req.onProgress?.(Math.min(95, Math.round(Number(pctMatch[1]))), 0, 0);
      }

      if (job.status === 'error') {
        throw new Error(job.error || `Trabajo remoto ${jobId} falló en BiliVault.`);
      }

      if (job.status === 'complete') {
        // 3. Stream finished MP4 to local temp path with idle timeout and safe close handling
        const fileRes = await fetch(`${origin}/api/files/${encodeURIComponent(jobId)}`, {
          headers: { Authorization: authHeader },
          signal: combineSignal(10 * 60 * 1000),
        });
        if (!fileRes.ok || !fileRes.body) {
          throw new Error(`No se pudo descargar el MP4 terminado desde BiliVault (HTTP ${fileRes.status}).`);
        }

        const partial = `${req.targetPath}.part`;
        const ws = fs.createWriteStream(partial);
        const readable = Readable.fromWeb(fileRes.body as unknown as import('node:stream/web').ReadableStream);
        let bytes = 0;
        const total = Number(fileRes.headers.get('content-length') || 0);

        await new Promise<void>((resolve, reject) => {
          let settled = false;
          let idleTimer: NodeJS.Timeout | null = null;
          const finish = (err?: Error) => {
            if (settled) return;
            settled = true;
            if (idleTimer) clearTimeout(idleTimer);
            req.signal?.removeEventListener('abort', onAbort);
            if (err) reject(err);
            else resolve();
          };
          const resetIdle = () => {
            if (idleTimer) clearTimeout(idleTimer);
            idleTimer = setTimeout(() => {
              const stallErr = new Error('Watchdog: descarga desde BiliVault sin datos durante 45s.');
              readable.destroy(stallErr);
              ws.destroy(stallErr);
              finish(stallErr);
            }, 45_000);
          };
          const onAbort = () => {
            const abortErr = Object.assign(new Error('Descarga remota cancelada.'), { name: 'AbortError' });
            readable.destroy(abortErr);
            ws.destroy(abortErr);
            finish(abortErr);
          };
          req.signal?.addEventListener('abort', onAbort, { once: true });
          resetIdle();

          readable.on('data', (chunk: Buffer) => {
            resetIdle();
            bytes += chunk.length;
            if (total > 0) {
              req.onProgress?.(Math.min(99, Math.round((bytes / total) * 100)), bytes, total);
            }
          });
          readable.on('error', (err) => finish(err instanceof Error ? err : new Error(String(err))));
          ws.on('error', (err) => finish(err instanceof Error ? err : new Error(String(err))));
          ws.on('finish', () => finish());
          ws.on('close', () => {
            if (!settled) {
              finish(new Error('El flujo de escritura remoto se cerró inesperadamente.'));
            }
          });
          readable.pipe(ws);
        });

        fs.renameSync(partial, req.targetPath);
        const sizeBytes = fs.statSync(req.targetPath).size;
        req.onProgress?.(100, sizeBytes, sizeBytes);
        return { filePath: req.targetPath, sizeBytes };
      }
    }

    throw new Error(`Tiempo máximo agotado esperando descarga remota ${jobId} en BiliVault.`);
  }
}

export const bilivaultConnector = new BiliVaultConnector();
