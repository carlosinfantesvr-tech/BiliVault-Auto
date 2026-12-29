import 'dotenv/config';
import { getOfflineDriveAccessToken, hasOfflineDriveCredentials } from '../server/driveAuth.ts';
import { PipelineWorker } from '../server/worker.ts';

/**
 * Standalone unattended Background Worker entry point for Render.com.
 *
 * Uses:
 * - GOOGLE_REFRESH_TOKEN + GOOGLE_CLIENT_ID + GOOGLE_CLIENT_SECRET for unattended Drive uploads
 * - BILIVAULT_BASE_URL + BILIVAULT_USERNAME + BILIVAULT_PASSWORD for authorized BiliVault jobs
 * - AUTOMATION_ENABLED=true and AUTOMATION_INTERVAL_MINUTES=60 for automatic cloud cycles
 *
 * Note: For single-service deployments without a shared Render Disk, `server.ts`
 * already runs the exact same PipelineWorker + driveAuth automatically in-process.
 */
const DOWNLOAD_DIR = process.env.DOWNLOAD_DIR || '/data/downloads';
const STATE_DIR = process.env.STATE_DIR || '/data/state';
const OWNER_KEY = process.env.WORKER_OWNER_KEY || 'render_worker';
const AUTOMATION_ENABLED = String(process.env.AUTOMATION_ENABLED || 'false').toLowerCase() === 'true';
const INTERVAL_MINUTES = Number.parseInt(process.env.AUTOMATION_INTERVAL_MINUTES || '60', 10) || 60;

async function main() {
  const worker = new PipelineWorker(DOWNLOAD_DIR, STATE_DIR);
  const tools = await worker.detectTools();
  console.log('[Billy Vault Auto Worker] Herramientas detectadas:', {
    curl: Boolean(tools.curl),
    ffmpeg: Boolean(tools.ffmpeg),
    ytdlp: Boolean(tools.ytdlp),
    driveOfflineConfigured: hasOfflineDriveCredentials(),
  });

  const refresh = async () => {
    try {
      const token = await getOfflineDriveAccessToken(true);
      if (token) {
        worker.setUserDriveToken(OWNER_KEY, token);
        console.log('[Billy Vault Auto Worker] Token offline de Google Drive renovado.');
      }
    } catch (err) {
      console.error('[Billy Vault Auto Worker] Error renovando token offline de Google Drive:', err);
    }
  };

  if (hasOfflineDriveCredentials()) {
    await refresh();
    // Renovar token de Google Drive cada 45 minutos (antes de expirar a los 60 min).
    setInterval(() => {
      void refresh();
    }, 45 * 60 * 1000);
  } else {
    console.warn(
      '[Billy Vault Auto Worker] Faltan GOOGLE_CLIENT_ID / GOOGLE_CLIENT_SECRET / GOOGLE_REFRESH_TOKEN; las subidas automáticas esperarán a que configures el token offline.',
    );
  }

  if (AUTOMATION_ENABLED) {
    worker.setAutomationConfig({ enabled: true, intervalMinutes: INTERVAL_MINUTES });
    console.log(
      `[Billy Vault Auto Worker] Automatización activada cada ${INTERVAL_MINUTES} min.`,
    );
  }

  worker.startLoop();

  if (AUTOMATION_ENABLED) {
    const token = await getOfflineDriveAccessToken();
    const snap = await worker.runAutomationCycle(OWNER_KEY, token || undefined);
    console.log('[Billy Vault Auto Worker] Ciclo inicial:', snap.lastRunSummary);
  } else {
    const source = await worker.checkSourceHealth();
    console.log('[Billy Vault Auto Worker] Estado inicial de fuente:', source.message);
  }

  console.log('[Billy Vault Auto Worker] Bucle persistente en ejecución.');
}

void main();
