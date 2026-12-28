import { spawn } from 'node:child_process';
import dns from 'node:dns/promises';
import fs from 'node:fs';
import net from 'node:net';
import path from 'node:path';
import type { Request, Response, NextFunction } from 'express';
import { initializeApp, getApps } from 'firebase-admin/app';
import { getAuth } from 'firebase-admin/auth';
import firebaseConfig from '../firebase-applet-config.json' with { type: 'json' };

const adminApp =
  getApps().length > 0
    ? getApps()[0]
    : initializeApp({ projectId: firebaseConfig.projectId });

const adminAuth = getAuth(adminApp);

export interface AuthedRequest extends Request {
  uid?: string;
  userEmail?: string;
  driveToken?: string;
}

export async function requireFirebaseAuth(
  req: AuthedRequest,
  res: Response,
  next: NextFunction,
): Promise<void> {
  const authHeader = req.headers.authorization;
  if (!authHeader || !authHeader.startsWith('Bearer ')) {
    res.status(401).json({ error: 'Sesión requerida. Inicia sesión con Google.' });
    return;
  }

  const token = authHeader.slice(7).trim();
  if (!token || token.length > 8192) {
    res.status(401).json({ error: 'Token de autenticación inválido.' });
    return;
  }

  try {
    const decoded = await adminAuth.verifyIdToken(token);
    req.uid = decoded.uid;
    req.userEmail = decoded.email;
    const driveHeader = req.headers['x-drive-token'];
    if (typeof driveHeader === 'string' && driveHeader.trim().length > 10 && driveHeader.length < 4096) {
      req.driveToken = driveHeader.trim();
    }
    next();
  } catch {
    res.status(401).json({ error: 'Token expirado o no válido. Vuelve a iniciar sesión.' });
  }
}

export function isPrivateIp(ip: string): boolean {
  if (net.isIPv4(ip)) {
    const parts = ip.split('.').map(Number);
    const [a, b] = parts;
    if (a === 0 || a === 10 || a === 127) return true;
    if (a === 169 && b === 254) return true;
    if (a === 172 && b >= 16 && b <= 31) return true;
    if (a === 192 && b === 168) return true;
    if (a === 100 && b >= 64 && b <= 127) return true;
    if (a >= 224) return true;
    return false;
  }
  if (net.isIPv6(ip)) {
    const lower = ip.toLowerCase();
    if (lower === '::1' || lower === '::') return true;
    if (lower.startsWith('fe80:') || lower.startsWith('fc') || lower.startsWith('fd')) return true;
    if (lower.startsWith('::ffff:')) {
      return isPrivateIp(lower.slice(7));
    }
  }
  return false;
}

export async function validateSafeExternalUrl(
  rawUrl: string,
  opts: { allowHttp?: boolean; allowedHosts?: Set<string> } = {},
): Promise<{ ok: true; url: string; hostname: string } | { ok: false; error: string }> {
  if (typeof rawUrl !== 'string') {
    return { ok: false, error: 'URL requerida.' };
  }
  const trimmed = rawUrl.trim();
  if (!trimmed || trimmed.length > 2048 || /[\u0000-\u001f\u007f\s]/.test(trimmed)) {
    return { ok: false, error: 'Formato de URL no válido.' };
  }

  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    return { ok: false, error: 'La URL no tiene una estructura válida.' };
  }

  const allowedProtocols = opts.allowHttp ? new Set(['https:', 'http:']) : new Set(['https:']);
  if (!allowedProtocols.has(parsed.protocol)) {
    return {
      ok: false,
      error: opts.allowHttp ? 'Solo se permiten URLs HTTP/HTTPS.' : 'Solo se permiten URLs HTTPS seguras.',
    };
  }

  if (parsed.username || parsed.password) {
    return { ok: false, error: 'No se permiten credenciales incrustadas en la URL.' };
  }

  if (parsed.port && parsed.port !== '443' && parsed.port !== '80') {
    return { ok: false, error: 'No se permiten puertos personalizados.' };
  }

  const hostname = parsed.hostname.toLowerCase();
  if (
    hostname === 'localhost' ||
    hostname.endsWith('.local') ||
    hostname.endsWith('.internal') ||
    hostname === 'metadata.google.internal'
  ) {
    return { ok: false, error: 'Destino interno o local bloqueado por seguridad.' };
  }

  if (net.isIP(hostname) && isPrivateIp(hostname)) {
    return { ok: false, error: 'Dirección IP privada o de enlace local bloqueada.' };
  }

  if (opts.allowedHosts && !opts.allowedHosts.has(hostname)) {
    return { ok: false, error: `Dominio no permitido: ${hostname}` };
  }

  try {
    const records = await dns.lookup(hostname, { all: true });
    if (!records.length) {
      return { ok: false, error: 'No se pudo resolver el dominio de origen.' };
    }
    for (const record of records) {
      if (isPrivateIp(record.address)) {
        return { ok: false, error: 'El dominio resuelve a una IP privada bloqueada.' };
      }
    }
  } catch {
    // Allow DNS failures to surface cleanly if offline during tests, only blocking explicit private IPs.
    return { ok: false, error: `No se pudo resolver DNS para ${hostname}.` };
  }

  return { ok: true, url: parsed.toString(), hostname };
}

export function resolveSafeChildPath(baseDir: string, fileName: string): string | null {
  const safeBase = path.basename(String(fileName || ''));
  if (!safeBase || safeBase === '.' || safeBase === '..' || safeBase.includes('\0')) {
    return null;
  }
  const resolvedBase = path.resolve(baseDir);
  const resolvedTarget = path.resolve(resolvedBase, safeBase);
  if (!resolvedTarget.startsWith(resolvedBase + path.sep)) {
    return null;
  }
  return resolvedTarget;
}

export function ensureDir(dirPath: string): string {
  const resolved = path.resolve(dirPath);
  fs.mkdirSync(resolved, { recursive: true });
  return fs.realpathSync(resolved);
}

export function probeBinaryVersion(command: string, args: string[], timeoutMs = 4500): Promise<string | null> {
  return new Promise((resolve) => {
    let stdout = '';
    let stderr = '';
    let done = false;

    const finish = (val: string | null) => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      resolve(val);
    };

    let child;
    try {
      child = spawn(command, args, { shell: false, stdio: ['ignore', 'pipe', 'pipe'] });
    } catch {
      finish(null);
      return;
    }

    const timer = setTimeout(() => {
      try {
        child.kill('SIGTERM');
      } catch {
        // ignore
      }
      finish(null);
    }, timeoutMs);

    child.stdout.on('data', (chunk: Buffer) => {
      if (stdout.length < 2048) stdout += chunk.toString('utf8');
    });
    child.stderr.on('data', (chunk: Buffer) => {
      if (stderr.length < 2048) stderr += chunk.toString('utf8');
    });
    child.on('error', () => finish(null));
    child.on('close', (code) => {
      if (code !== 0) {
        finish(null);
        return;
      }
      const line = (stdout || stderr).trim().split(/\r?\n/)[0]?.trim() || '';
      finish(line || null);
    });
  });
}

export function getDiskFreeBytes(targetDir: string): number | null {
  try {
    const stat = fs.statfsSync(targetDir);
    return Number(stat.bavail) * Number(stat.bsize);
  } catch {
    return null;
  }
}

export function getDirectorySizeBytes(targetDir: string): number {
  let total = 0;
  try {
    const entries = fs.readdirSync(targetDir, { withFileTypes: true });
    for (const entry of entries) {
      if (!entry.isFile()) continue;
      try {
        total += fs.statSync(path.join(targetDir, entry.name)).size;
      } catch {
        // ignore transient file
      }
    }
  } catch {
    return 0;
  }
  return total;
}

export function redactSecrets(message: string): string {
  return String(message || '')
    .replace(/Bearer\s+[A-Za-z0-9._\-~+/]+=*/gi, 'Bearer [REDACTED]')
    .replace(/Basic\s+[A-Za-z0-9+/=]+/gi, 'Basic [REDACTED]')
    .replace(/(password|token|secret|apikey|api_key)=([^&\s]+)/gi, '$1=[REDACTED]');
}
