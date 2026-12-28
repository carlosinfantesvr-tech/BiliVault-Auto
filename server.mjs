import { spawn } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const PUBLIC_DIR = fileURLToPath(new URL('./public', import.meta.url));
const PUBLIC_ASSETS = new Map([
  ['/favicon.ico', { file: 'favicon.ico', type: 'image/x-icon' }],
  ['/favicon.png', { file: 'favicon.png', type: 'image/png' }],
  ['/apple-touch-icon.png', { file: 'apple-touch-icon.png', type: 'image/png' }],
  ['/icon-192.png', { file: 'icon-192.png', type: 'image/png' }],
  ['/icon-512.png', { file: 'icon-512.png', type: 'image/png' }],
  ['/icon-maskable-512.png', { file: 'icon-maskable-512.png', type: 'image/png' }],
  ['/manifest.webmanifest', { file: 'manifest.webmanifest', type: 'application/manifest+json; charset=utf-8' }],
]);

const HOST = '0.0.0.0';
const PORT = Number.parseInt(process.env.PORT || '10000', 10) || 10000;
const DOWNLOAD_DIR = path.resolve(process.env.DOWNLOAD_DIR || '/data/downloads');
const YTDLP_BIN = (process.env.YTDLP || '').trim() || 'yt-dlp';
const FFMPEG_BIN = (process.env.FFMPEG || '').trim() || 'ffmpeg';

const APP_USERNAME = process.env.APP_USERNAME ?? '';
const APP_PASSWORD = process.env.APP_PASSWORD ?? '';
const AUTH_ENABLED = APP_USERNAME.length > 0 || APP_PASSWORD.length > 0;

const ALLOWED_HOSTS = new Set([
  'bilibili.com',
  'www.bilibili.com',
  'm.bilibili.com',
  'b23.tv',
]);

const ALLOWED_PLAYLIST_HOSTS = new Set([
  ...ALLOWED_HOSTS,
  'space.bilibili.com',
]);

const ALLOWED_QUALITIES = new Set(['best', '2160', '1440', '1080', '720']);
const ALLOWED_CODECS = new Set(['h264', 'any']);
const MAX_CONCURRENT_JOBS = 3;
const MAX_BATCH_URLS = 20;
const MAX_PLAYLIST_ITEMS = 50;
const DEFAULT_PLAYLIST_LIMIT = 30;
const MAX_QUEUED_JOBS = 50;
const MAX_LOG_LINES = 40;
const MAX_STORED_JOBS = 150;
const MAX_BODY_BYTES = 64 * 1024;
const PROBE_TIMEOUT_MS = 5000;
const PLAYLIST_TIMEOUT_MS = 45000;
const TRANSLATE_TIMEOUT_MS = 5000;
const MAX_PLAYLIST_OUTPUT_BYTES = 4 * 1024 * 1024;
const MAX_TRANSLATE_CACHE = 500;
const TITLE_MARKER = 'BV_TITLE:';
const TRACKING_QUERY_PARAMS = ['spm_id_from', 'vd_source', 'from_spmid', 'share_source', 'share_medium'];
const WINDOWS_RESERVED_RE = /^(?:con|prn|aux|nul|com[1-9]|lpt[1-9])$/i;
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const OUTPUT_TEMPLATE = path.join(DOWNLOAD_DIR, '%(title).180B [%(id)s].%(ext)s');

const BASE_SECURITY_HEADERS = {
  'X-Content-Type-Options': 'nosniff',
  'Referrer-Policy': 'no-referrer',
  'Cross-Origin-Resource-Policy': 'same-origin',
};

const HTML_CSP = [
  "default-src 'self'",
  "script-src 'self' 'unsafe-inline'",
  "style-src 'self' 'unsafe-inline'",
  "img-src 'self' data:",
  "connect-src 'self'",
  "base-uri 'none'",
  "form-action 'self'",
].join('; ');

fs.mkdirSync(DOWNLOAD_DIR, { recursive: true });
const REAL_DOWNLOAD_DIR = fs.realpathSync(DOWNLOAD_DIR);

const toolVersions = {
  ytdlp: null,
  ffmpeg: null,
};

const jobs = new Map();
const pendingQueue = [];
const translationCache = new Map();
let singleJobSequence = 0;

function sha256Digest(value) {
  return crypto.createHash('sha256').update(String(value), 'utf8').digest();
}

const EXPECTED_USER_DIGEST = sha256Digest(APP_USERNAME);
const EXPECTED_PASS_DIGEST = sha256Digest(APP_PASSWORD);

function checkBasicAuth(req) {
  if (!AUTH_ENABLED) {
    return true;
  }

  const header = req.headers.authorization;
  if (typeof header !== 'string' || !header.startsWith('Basic ')) {
    return false;
  }

  const encoded = header.slice(6).trim();
  if (!encoded || encoded.length > 4096) {
    return false;
  }

  let decoded;
  try {
    decoded = Buffer.from(encoded, 'base64').toString('utf8');
  } catch {
    return false;
  }

  const separatorIndex = decoded.indexOf(':');
  if (separatorIndex === -1) {
    return false;
  }

  const user = decoded.slice(0, separatorIndex);
  const pass = decoded.slice(separatorIndex + 1);

  const userOk = crypto.timingSafeEqual(sha256Digest(user), EXPECTED_USER_DIGEST);
  const passOk = crypto.timingSafeEqual(sha256Digest(pass), EXPECTED_PASS_DIGEST);
  return userOk && passOk;
}

function sendJson(res, statusCode, payload, extraHeaders = {}) {
  const body = JSON.stringify(payload);
  res.writeHead(statusCode, {
    ...BASE_SECURITY_HEADERS,
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': 'no-store',
    'Content-Length': Buffer.byteLength(body),
    ...extraHeaders,
  });
  res.end(body);
}

function sendUnauthorized(res, isApi) {
  const authHeader = { 'WWW-Authenticate': 'Basic realm="BiliVault"' };
  if (isApi) {
    sendJson(res, 401, { error: 'Authentication required.' }, authHeader);
    return;
  }
  const message = 'Authentication required.';
  res.writeHead(401, {
    ...BASE_SECURITY_HEADERS,
    ...authHeader,
    'Content-Type': 'text/plain; charset=utf-8',
    'Cache-Control': 'no-store',
    'Content-Length': Buffer.byteLength(message),
  });
  res.end(message);
}

function probeBinary(command, args, parseOutput) {
  return new Promise((resolve) => {
    let stdout = '';
    let stderr = '';
    let settled = false;

    const finish = (value) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve(value);
    };

    let child;
    try {
      child = spawn(command, args, {
        shell: false,
        stdio: ['ignore', 'pipe', 'pipe'],
      });
    } catch {
      finish(null);
      return;
    }

    const timer = setTimeout(() => {
      try {
        child.kill('SIGTERM');
      } catch {
        // Ignore cleanup errors.
      }
      finish(null);
    }, PROBE_TIMEOUT_MS);

    child.stdout.on('data', (chunk) => {
      if (stdout.length < 4096) {
        stdout += chunk.toString('utf8');
      }
    });

    child.stderr.on('data', (chunk) => {
      if (stderr.length < 4096) {
        stderr += chunk.toString('utf8');
      }
    });

    child.on('error', () => finish(null));
    child.on('close', (code) => {
      if (code !== 0) {
        finish(null);
        return;
      }
      const raw = (stdout || stderr).trim();
      finish(raw ? parseOutput(raw) : null);
    });
  });
}

async function detectToolVersions() {
  const [ytdlp, ffmpeg] = await Promise.all([
    probeBinary(YTDLP_BIN, ['--version'], (text) => {
      const firstLine = text.split(/\r?\n/)[0]?.trim() || '';
      return firstLine || null;
    }),
    probeBinary(FFMPEG_BIN, ['-version'], (text) => {
      const firstLine = text.split(/\r?\n/)[0]?.trim() || '';
      const match = firstLine.match(/ffmpeg\s+version\s+([^\s]+)/i);
      return match ? `ffmpeg version ${match[1]}` : (firstLine || null);
    }),
  ]);

  toolVersions.ytdlp = ytdlp;
  toolVersions.ffmpeg = ffmpeg;
}

function readJsonBody(req) {
  return new Promise((resolve, reject) => {
    const contentType = String(req.headers['content-type'] || '').toLowerCase();
    if (!contentType.includes('application/json')) {
      reject(Object.assign(new Error('Content-Type must be application/json.'), { statusCode: 415 }));
      return;
    }

    const chunks = [];
    let totalBytes = 0;

    req.on('data', (chunk) => {
      totalBytes += chunk.length;
      if (totalBytes > MAX_BODY_BYTES) {
        req.destroy();
        reject(Object.assign(new Error('Request body is too large.'), { statusCode: 413 }));
        return;
      }
      chunks.push(chunk);
    });

    req.on('end', () => {
      if (totalBytes === 0) {
        reject(Object.assign(new Error('Request body is required.'), { statusCode: 400 }));
        return;
      }
      try {
        const parsed = JSON.parse(Buffer.concat(chunks).toString('utf8'));
        if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
          reject(Object.assign(new Error('JSON body must be an object.'), { statusCode: 400 }));
          return;
        }
        resolve(parsed);
      } catch {
        reject(Object.assign(new Error('Invalid JSON body.'), { statusCode: 400 }));
      }
    });

    req.on('error', () => {
      reject(Object.assign(new Error('Failed to read request body.'), { statusCode: 400 }));
    });
  });
}

function validateBilibiliUrl(rawUrl) {
  if (typeof rawUrl !== 'string') {
    return { ok: false, error: 'URL is required.' };
  }

  const trimmed = rawUrl.trim();
  if (!trimmed || trimmed.length > 2048) {
    return { ok: false, error: 'Please provide a valid HTTPS Bilibili URL.' };
  }

  if (/[\u0000-\u001f\u007f\s]/.test(trimmed)) {
    return { ok: false, error: 'URL contains invalid whitespace or control characters.' };
  }

  let parsed;
  try {
    parsed = new URL(trimmed);
  } catch {
    return { ok: false, error: 'Invalid URL format.' };
  }

  if (parsed.protocol !== 'https:') {
    return { ok: false, error: 'Only HTTPS URLs are allowed.' };
  }

  if (parsed.username || parsed.password) {
    return { ok: false, error: 'URLs with embedded credentials are not allowed.' };
  }

  if (parsed.port && parsed.port !== '443') {
    return { ok: false, error: 'Custom ports are not allowed.' };
  }

  const hostname = parsed.hostname.toLowerCase();
  if (!ALLOWED_HOSTS.has(hostname)) {
    return {
      ok: false,
      error: 'Host not allowed. Use bilibili.com, www.bilibili.com, m.bilibili.com, or b23.tv.',
    };
  }

  return { ok: true, url: normalizeBilibiliUrl(parsed, hostname) };
}

function normalizeBilibiliUrl(parsed, hostname) {
  if (hostname === 'b23.tv') {
    return parsed.toString();
  }

  // Strip localized path prefixes like /es/video/BV..., /en/video/BV..., /zh-hans/video/BV...
  // so yt-dlp routes the URL to the Bilibili extractor instead of the generic HTML extractor.
  let pathname = parsed.pathname.replace(
    /^\/[a-z]{2}(?:-[a-z0-9]{2,4})?\/(video\/|bangumi\/play\/)/i,
    '/$1'
  );

  // Normalize canonical video/bangumi host to www.bilibili.com and keep only the ?p= part selector.
  const isVideoPath = /^\/video\/(?:BV[0-9A-Za-z]+|av\d+)\/?$/i.test(pathname);
  const isBangumiPath = /^\/bangumi\/play\/(?:ep|ss)\d+\/?$/i.test(pathname);

  if (isVideoPath || isBangumiPath) {
    const canonical = new URL('https://www.bilibili.com');
    canonical.pathname = pathname.endsWith('/') ? pathname : `${pathname}/`;

    if (isVideoPath) {
      const part = parsed.searchParams.get('p');
      if (part && /^\d+$/.test(part) && Number.parseInt(part, 10) >= 1) {
        canonical.searchParams.set('p', part);
      }
    }

    return canonical.toString();
  }

  // For other Bilibili paths, still drop noisy tracking query parameters.
  for (const key of TRACKING_QUERY_PARAMS) {
    parsed.searchParams.delete(key);
  }
  parsed.hash = '';
  return parsed.toString();
}

function validatePlaylistUrl(rawUrl) {
  if (typeof rawUrl !== 'string') {
    return { ok: false, error: 'URL is required.' };
  }

  const trimmed = rawUrl.trim();
  if (!trimmed || trimmed.length > 2048) {
    return { ok: false, error: 'Please provide a valid HTTPS Bilibili playlist or list URL.' };
  }

  if (/[\u0000-\u001f\u007f\s]/.test(trimmed)) {
    return { ok: false, error: 'URL contains invalid whitespace or control characters.' };
  }

  let parsed;
  try {
    parsed = new URL(trimmed);
  } catch {
    return { ok: false, error: 'Invalid URL format.' };
  }

  if (parsed.protocol !== 'https:') {
    return { ok: false, error: 'Only HTTPS URLs are allowed.' };
  }

  if (parsed.username || parsed.password) {
    return { ok: false, error: 'URLs with embedded credentials are not allowed.' };
  }

  if (parsed.port && parsed.port !== '443') {
    return { ok: false, error: 'Custom ports are not allowed.' };
  }

  const hostname = parsed.hostname.toLowerCase();
  if (!ALLOWED_PLAYLIST_HOSTS.has(hostname)) {
    return {
      ok: false,
      error: 'Host not allowed. Use bilibili.com, www.bilibili.com, m.bilibili.com, space.bilibili.com, or b23.tv.',
    };
  }

  return { ok: true, url: normalizePlaylistUrl(parsed, hostname) };
}

function normalizePlaylistUrl(parsed, hostname) {
  if (hostname === 'b23.tv') {
    return parsed.toString();
  }

  for (const key of TRACKING_QUERY_PARAMS) {
    parsed.searchParams.delete(key);
  }
  parsed.hash = '';

  if (hostname === 'space.bilibili.com') {
    parsed.pathname = parsed.pathname.replace(/^\/[a-z]{2}(?:-[a-z0-9]{2,4})?\//i, '/');
    return parsed.toString();
  }

  let pathname = parsed.pathname.replace(
    /^\/[a-z]{2}(?:-[a-z0-9]{2,4})?\/(video\/|bangumi\/play\/|list\/)/i,
    '/$1'
  );

  // Strip ?p= on multi-part video links so yt-dlp expands the whole anthology from part 1.
  const isVideoPath = /^\/video\/(?:BV[0-9A-Za-z]+|av\d+)\/?$/i.test(pathname);
  if (isVideoPath) {
    const canonical = new URL('https://www.bilibili.com');
    canonical.pathname = pathname.endsWith('/') ? pathname : `${pathname}/`;
    return canonical.toString();
  }

  if (/^\/bangumi\/play\/(?:ep|ss)\d+\/?$/i.test(pathname) || /^\/list\//i.test(pathname)) {
    const canonical = new URL('https://www.bilibili.com');
    canonical.pathname = pathname;
    canonical.search = parsed.search;
    return canonical.toString();
  }

  parsed.pathname = pathname;
  return parsed.toString();
}

function validatePlaylistLimit(rawLimit) {
  if (rawLimit === undefined || rawLimit === null || rawLimit === '') {
    return { ok: true, limit: DEFAULT_PLAYLIST_LIMIT };
  }
  const num = typeof rawLimit === 'number' ? rawLimit : Number.parseInt(String(rawLimit).trim(), 10);
  if (!Number.isInteger(num) || num < 1 || num > MAX_PLAYLIST_ITEMS) {
    return {
      ok: false,
      error: `Invalid limit. Choose a whole number between 1 and ${MAX_PLAYLIST_ITEMS}.`,
    };
  }
  return { ok: true, limit: num };
}

function sanitizeDisplayText(raw, maxLen = 140) {
  if (typeof raw !== 'string') return null;
  const cleaned = raw.replace(/[\u0000-\u001f\u007f]+/g, ' ').replace(/\s+/g, ' ').trim();
  if (!cleaned) return null;
  return cleaned.length > maxLen ? `${cleaned.slice(0, maxLen - 1)}…` : cleaned;
}

function resolvePlaylistEntryUrl(entry, fallbackUrl) {
  if (!entry || typeof entry !== 'object') {
    return null;
  }

  const candidateUrls = [entry.webpage_url, entry.url];
  for (const raw of candidateUrls) {
    if (typeof raw !== 'string') continue;
    const trimmed = raw.trim();
    if (!trimmed) continue;

    if (trimmed.startsWith('https://')) {
      const check = validateBilibiliUrl(trimmed);
      if (check.ok) {
        return check.url;
      }
      continue;
    }

    if (/^(?:BV[0-9A-Za-z]+|av\d+)$/i.test(trimmed)) {
      const check = validateBilibiliUrl(`https://www.bilibili.com/video/${trimmed}/`);
      if (check.ok) {
        return check.url;
      }
    }
  }

  if (typeof entry.id === 'string') {
    const id = entry.id.trim();
    const partMatch = id.match(/^(BV[0-9A-Za-z]+|av\d+)_p(\d+)$/i);
    if (partMatch) {
      const check = validateBilibiliUrl(`https://www.bilibili.com/video/${partMatch[1]}/?p=${partMatch[2]}`);
      if (check.ok) {
        return check.url;
      }
    }

    if (/^(BV[0-9A-Za-z]+|av\d+)$/i.test(id)) {
      const check = validateBilibiliUrl(`https://www.bilibili.com/video/${id}/`);
      if (check.ok) {
        return check.url;
      }
    }
  }

  if (fallbackUrl) {
    const check = validateBilibiliUrl(fallbackUrl);
    if (check.ok) {
      return check.url;
    }
  }

  return null;
}

const BILIBILI_API_HEADERS_BASE = {
  'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36',
  Accept: 'application/json',
};

async function fetchBilibiliApiJson(apiUrl, referer) {
  const response = await fetch(apiUrl, {
    method: 'GET',
    headers: {
      ...BILIBILI_API_HEADERS_BASE,
      Referer: referer,
    },
    signal: AbortSignal.timeout(10000),
  });
  if (!response.ok) {
    return null;
  }
  const text = await response.text();
  if (text.length > 2 * 1024 * 1024) {
    return null;
  }
  try {
    const parsed = JSON.parse(text);
    return parsed && typeof parsed === 'object' ? parsed : null;
  } catch {
    return null;
  }
}

function parseSpaceListTarget(playlistUrl) {
  let parsed;
  try {
    parsed = new URL(playlistUrl);
  } catch {
    return null;
  }
  const host = parsed.hostname.toLowerCase();
  if (host === 'space.bilibili.com') {
    const cleanPath = parsed.pathname.replace(/^\/[a-z]{2}(?:-[a-z0-9]{2,4})?\//i, '/');

    const listsMatch = cleanPath.match(/^\/(\d+)\/lists\/(\d+)\/?$/i);
    if (listsMatch) {
      const listType = (parsed.searchParams.get('type') || '').toLowerCase();
      return {
        mid: listsMatch[1],
        listId: listsMatch[2],
        kind: listType === 'series' ? 'series' : (listType === 'season' ? 'season' : 'auto'),
      };
    }

    const legacyCollection = cleanPath.match(/^\/(\d+)\/channel\/collectiondetail\/?$/i);
    if (legacyCollection) {
      const sid = parsed.searchParams.get('sid') || '';
      if (/^\d+$/.test(sid)) {
        return { mid: legacyCollection[1], listId: sid, kind: 'season' };
      }
    }

    const legacySeries = cleanPath.match(/^\/(\d+)\/channel\/seriesdetail\/?$/i);
    if (legacySeries) {
      const sid = parsed.searchParams.get('sid') || '';
      if (/^\d+$/.test(sid)) {
        return { mid: legacySeries[1], listId: sid, kind: 'series' };
      }
    }

    const favMatch = cleanPath.match(/^\/(\d+)\/favlist\/?$/i);
    if (favMatch) {
      const fid = parsed.searchParams.get('fid') || '';
      if (/^\d+$/.test(fid)) {
        return { mid: favMatch[1], listId: fid, kind: 'favlist' };
      }
    }
  }

  if (host === 'www.bilibili.com' || host === 'bilibili.com' || host === 'm.bilibili.com') {
    const cleanPath = parsed.pathname.replace(/^\/[a-z]{2}(?:-[a-z0-9]{2,4})?\//i, '/');
    const webListMatch = cleanPath.match(/^\/list\/(\d+)\/?$/i);
    if (webListMatch) {
      const sid = parsed.searchParams.get('sid') || '';
      if (/^\d+$/.test(sid)) {
        return { mid: webListMatch[1], listId: sid, kind: 'auto' };
      }
    }
  }

  return null;
}

async function fetchBilibiliSeasonViaApi(mid, seasonId, limit) {
  const referer = `https://space.bilibili.com/${mid}/lists/${seasonId}?type=season`;
  const pageSize = Math.min(30, limit);
  const items = [];
  const seen = new Set();
  let playlistTitle = null;
  let totalReported = null;

  for (let page = 1; page <= 5 && items.length < limit; page += 1) {
    const apiUrl = new URL('https://api.bilibili.com/x/polymer/web-space/seasons_archives_list');
    apiUrl.searchParams.set('mid', mid);
    apiUrl.searchParams.set('season_id', seasonId);
    apiUrl.searchParams.set('sort_reverse', 'false');
    apiUrl.searchParams.set('page_num', String(page));
    apiUrl.searchParams.set('page_size', String(pageSize));

    const data = await fetchBilibiliApiJson(apiUrl, referer);
    if (!data || Number(data.code) !== 0 || !data.data) {
      break;
    }

    if (!playlistTitle) {
      playlistTitle = sanitizeDisplayText(data.data.meta?.title || data.data.meta?.name, 120);
    }
    if (totalReported === null && Number.isFinite(Number(data.data.page?.total))) {
      totalReported = Number(data.data.page.total);
    }

    const archives = Array.isArray(data.data.archives) ? data.data.archives : [];
    if (archives.length === 0) {
      break;
    }

    for (const arch of archives) {
      const bvid = typeof arch?.bvid === 'string' ? arch.bvid.trim() : '';
      if (!/^BV[0-9A-Za-z]+$/i.test(bvid)) {
        continue;
      }
      const check = validateBilibiliUrl(`https://www.bilibili.com/video/${bvid}/`);
      if (!check.ok || seen.has(check.url)) {
        continue;
      }
      seen.add(check.url);
      items.push({
        url: check.url,
        title: sanitizeDisplayText(arch?.title, 140),
        order: items.length + 1,
      });
      if (items.length >= limit) {
        break;
      }
    }

    if (totalReported !== null && items.length >= totalReported) {
      break;
    }
    if (archives.length < pageSize) {
      break;
    }
  }

  if (items.length === 0) {
    return null;
  }

  const totalFound = totalReported ?? items.length;
  return {
    playlistTitle,
    totalFound,
    truncated: totalFound > items.length,
    skipped: 0,
    items,
  };
}

async function fetchBilibiliSeriesViaApi(mid, seriesId, limit) {
  const referer = `https://space.bilibili.com/${mid}/lists/${seriesId}?type=series`;
  const pageSize = Math.min(30, limit);
  const items = [];
  const seen = new Set();
  let totalReported = null;

  for (let page = 1; page <= 5 && items.length < limit; page += 1) {
    const apiUrl = new URL('https://api.bilibili.com/x/series/archives');
    apiUrl.searchParams.set('mid', mid);
    apiUrl.searchParams.set('series_id', seriesId);
    apiUrl.searchParams.set('only_normal', 'true');
    apiUrl.searchParams.set('sort', 'asc');
    apiUrl.searchParams.set('pn', String(page));
    apiUrl.searchParams.set('ps', String(pageSize));

    const data = await fetchBilibiliApiJson(apiUrl, referer);
    if (!data || Number(data.code) !== 0 || !data.data) {
      break;
    }

    if (totalReported === null && Number.isFinite(Number(data.data.page?.total))) {
      totalReported = Number(data.data.page.total);
    }

    const archives = Array.isArray(data.data.archives) ? data.data.archives : [];
    if (archives.length === 0) {
      break;
    }

    for (const arch of archives) {
      const bvid = typeof arch?.bvid === 'string' ? arch.bvid.trim() : '';
      if (!/^BV[0-9A-Za-z]+$/i.test(bvid)) {
        continue;
      }
      const check = validateBilibiliUrl(`https://www.bilibili.com/video/${bvid}/`);
      if (!check.ok || seen.has(check.url)) {
        continue;
      }
      seen.add(check.url);
      items.push({
        url: check.url,
        title: sanitizeDisplayText(arch?.title, 140),
        order: items.length + 1,
      });
      if (items.length >= limit) {
        break;
      }
    }

    if (totalReported !== null && items.length >= totalReported) {
      break;
    }
    if (archives.length < pageSize) {
      break;
    }
  }

  if (items.length === 0) {
    return null;
  }

  const totalFound = totalReported ?? items.length;
  return {
    playlistTitle: null,
    totalFound,
    truncated: totalFound > items.length,
    skipped: 0,
    items,
  };
}

async function fetchBilibiliFavlistViaApi(mid, fid, limit) {
  const referer = `https://space.bilibili.com/${mid}/favlist?fid=${fid}`;
  const pageSize = Math.min(20, limit);
  const items = [];
  const seen = new Set();
  let playlistTitle = null;
  let totalReported = null;

  for (let page = 1; page <= 5 && items.length < limit; page += 1) {
    const apiUrl = new URL('https://api.bilibili.com/x/v3/fav/resource/list');
    apiUrl.searchParams.set('media_id', fid);
    apiUrl.searchParams.set('pn', String(page));
    apiUrl.searchParams.set('ps', String(pageSize));
    apiUrl.searchParams.set('platform', 'web');

    const data = await fetchBilibiliApiJson(apiUrl, referer);
    if (!data || Number(data.code) !== 0 || !data.data) {
      break;
    }

    if (!playlistTitle) {
      playlistTitle = sanitizeDisplayText(data.data.info?.title, 120);
    }
    if (totalReported === null && Number.isFinite(Number(data.data.info?.media_count))) {
      totalReported = Number(data.data.info.media_count);
    }

    const medias = Array.isArray(data.data.medias) ? data.data.medias : [];
    if (medias.length === 0) {
      break;
    }

    for (const media of medias) {
      const bvid = typeof media?.bvid === 'string' ? media.bvid.trim() : '';
      if (!/^BV[0-9A-Za-z]+$/i.test(bvid)) {
        continue;
      }
      const check = validateBilibiliUrl(`https://www.bilibili.com/video/${bvid}/`);
      if (!check.ok || seen.has(check.url)) {
        continue;
      }
      seen.add(check.url);
      items.push({
        url: check.url,
        title: sanitizeDisplayText(media?.title, 140),
        order: items.length + 1,
      });
      if (items.length >= limit) {
        break;
      }
    }

    if (!data.data.has_more || medias.length < pageSize) {
      break;
    }
  }

  if (items.length === 0) {
    return null;
  }

  const totalFound = totalReported ?? items.length;
  return {
    playlistTitle,
    totalFound,
    truncated: totalFound > items.length,
    skipped: 0,
    items,
  };
}

async function tryExtractBilibiliListViaApi(playlistUrl, limit) {
  const target = parseSpaceListTarget(playlistUrl);
  if (!target) {
    return null;
  }

  try {
    if (target.kind === 'season') {
      return await fetchBilibiliSeasonViaApi(target.mid, target.listId, limit);
    }
    if (target.kind === 'series') {
      return await fetchBilibiliSeriesViaApi(target.mid, target.listId, limit);
    }
    if (target.kind === 'favlist') {
      return await fetchBilibiliFavlistViaApi(target.mid, target.listId, limit);
    }
    const season = await fetchBilibiliSeasonViaApi(target.mid, target.listId, limit);
    if (season) {
      return season;
    }
    return await fetchBilibiliSeriesViaApi(target.mid, target.listId, limit);
  } catch {
    return null;
  }
}

async function extractPlaylistEntries(playlistUrl, limit) {
  const apiResult = await tryExtractBilibiliListViaApi(playlistUrl, limit);
  if (apiResult && apiResult.items.length > 0) {
    return apiResult;
  }

  return new Promise((resolve, reject) => {
    const args = [
      '--flat-playlist',
      '--yes-playlist',
      '--no-warnings',
      '--dump-single-json',
      '--playlist-end', String(limit),
      '--',
      playlistUrl,
    ];

    let stdout = '';
    let stderr = '';
    let stdoutBytes = 0;
    let settled = false;
    let timedOut = false;
    let outputOverflow = false;

    const finish = (err, value) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      if (err) reject(err);
      else resolve(value);
    };

    let child;
    try {
      child = spawn(YTDLP_BIN, args, {
        shell: false,
        stdio: ['ignore', 'pipe', 'pipe'],
      });
    } catch (err) {
      finish(Object.assign(new Error(err instanceof Error ? err.message : 'Failed to launch yt-dlp.'), { statusCode: 502 }));
      return;
    }

    const timer = setTimeout(() => {
      timedOut = true;
      try {
        child.kill('SIGTERM');
      } catch {
        // Ignore cleanup errors.
      }
      finish(Object.assign(new Error('Timed out while reading the playlist. Try a smaller limit or a direct collection link.'), { statusCode: 504 }));
    }, PLAYLIST_TIMEOUT_MS);

    child.stdout.on('data', (chunk) => {
      stdoutBytes += chunk.length;
      if (stdoutBytes > MAX_PLAYLIST_OUTPUT_BYTES) {
        outputOverflow = true;
        try {
          child.kill('SIGTERM');
        } catch {
          // Ignore cleanup errors.
        }
        finish(Object.assign(new Error('Playlist metadata response was too large. Try a smaller video limit.'), { statusCode: 502 }));
        return;
      }
      stdout += chunk.toString('utf8');
    });

    child.stderr.on('data', (chunk) => {
      if (stderr.length < 8192) {
        stderr += chunk.toString('utf8');
      }
    });

    child.on('error', (err) => {
      const message = err.code === 'ENOENT'
        ? 'yt-dlp executable was not found on this server.'
        : err.message;
      finish(Object.assign(new Error(message), { statusCode: 503 }));
    });

    child.on('close', (code) => {
      if (timedOut || outputOverflow) return;

      if (code !== 0) {
        const errorLines = stderr.split(/[\r\n]+/).map((line) => line.trim()).filter(Boolean);
        const lastError = errorLines.reverse().find((line) => /^ERROR:/i.test(line)) || errorLines[0];
        finish(Object.assign(new Error(lastError || `yt-dlp failed to read this list (exit code ${code}).`), { statusCode: 502 }));
        return;
      }

      let data;
      try {
        data = JSON.parse(stdout.trim());
      } catch {
        finish(Object.assign(new Error('Could not parse playlist information returned by yt-dlp.'), { statusCode: 502 }));
        return;
      }

      if (!data || typeof data !== 'object') {
        finish(Object.assign(new Error('No videos were found for this link.'), { statusCode: 400 }));
        return;
      }

      const rawEntries = Array.isArray(data.entries)
        ? data.entries
        : (data._type === 'playlist' ? [] : [data]);

      const playlistTitle = data._type === 'playlist'
        ? sanitizeDisplayText(data.title || data.playlist_title, 120)
        : null;

      const totalReported = Number.isFinite(Number(data.playlist_count))
        ? Number(data.playlist_count)
        : null;

      const items = [];
      const seen = new Set();
      let skipped = 0;

      for (const entry of rawEntries) {
        if (!entry) {
          skipped += 1;
          continue;
        }
        const entryFallback = rawEntries.length === 1 && data._type !== 'playlist' ? playlistUrl : null;
        const resolvedUrl = resolvePlaylistEntryUrl(entry, entryFallback);
        if (!resolvedUrl) {
          skipped += 1;
          continue;
        }
        if (seen.has(resolvedUrl)) {
          continue;
        }
        seen.add(resolvedUrl);

        const rawIdx = Number(entry.playlist_index);
        const playlistIndex = Number.isInteger(rawIdx) && rawIdx >= 1 ? rawIdx : (items.length + 1);

        let entryTitle = sanitizeDisplayText(entry.title, 140);
        if (!entryTitle && playlistTitle && Number.isFinite(rawIdx)) {
          entryTitle = `${playlistTitle} · #${rawIdx}`;
        }

        items.push({
          url: resolvedUrl,
          title: entryTitle,
          order: playlistIndex,
        });

        if (items.length >= limit) {
          break;
        }
      }

      if (items.length === 0) {
        finish(Object.assign(new Error('No downloadable public Bilibili videos were found at that link.'), { statusCode: 400 }));
        return;
      }

      const truncated = (totalReported !== null && totalReported > items.length)
        || (rawEntries.length >= limit && (totalReported === null || totalReported > limit));

      finish(null, {
        playlistTitle,
        totalFound: totalReported ?? rawEntries.length,
        truncated,
        skipped,
        items,
      });
    });
  });
}

function validateQuality(rawQuality) {
  const value = rawQuality === undefined || rawQuality === null || rawQuality === ''
    ? 'best'
    : (typeof rawQuality === 'string' ? rawQuality.trim() : '');

  if (!ALLOWED_QUALITIES.has(value)) {
    return {
      ok: false,
      error: 'Invalid quality. Allowed values: best, 2160, 1440, 1080, 720.',
    };
  }

  return { ok: true, quality: value };
}

function validateCodec(rawCodec) {
  const value = rawCodec === undefined || rawCodec === null || rawCodec === ''
    ? 'h264'
    : (typeof rawCodec === 'string' ? rawCodec.trim().toLowerCase() : '');

  if (!ALLOWED_CODECS.has(value)) {
    return {
      ok: false,
      error: 'Invalid codec preference. Allowed values: h264, any.',
    };
  }

  return { ok: true, codec: value };
}

function buildFormatSelector(quality, codec = 'h264') {
  if (codec === 'h264') {
    if (quality === 'best') {
      return 'bv*[vcodec^=avc]+ba[acodec^=mp4a]/bv*[vcodec^=avc]+ba/bv*+ba/b';
    }
    return `bv*[vcodec^=avc][height<=${quality}]+ba[acodec^=mp4a]/bv*[vcodec^=avc][height<=${quality}]+ba/bv*[height<=${quality}]+ba/b[height<=${quality}]`;
  }

  if (quality === 'best') {
    return 'bv*+ba/b';
  }
  return `bv*[height<=${quality}]+ba/b[height<=${quality}]`;
}

function countActiveJobs() {
  let count = 0;
  for (const job of jobs.values()) {
    if (job.status === 'running') {
      count += 1;
    }
  }
  return count;
}

function countQueuedJobs() {
  let count = 0;
  for (const job of jobs.values()) {
    if (job.status === 'queued') {
      count += 1;
    }
  }
  return count;
}

function pruneOldJobs() {
  if (jobs.size < MAX_STORED_JOBS) {
    return;
  }
  for (const [id, job] of jobs) {
    if (jobs.size < MAX_STORED_JOBS) {
      break;
    }
    if (job.status !== 'running' && job.status !== 'queued') {
      jobs.delete(id);
    }
  }
}

function serializeJob(job) {
  return {
    id: job.id,
    status: job.status,
    lines: job.lines.slice(),
    error: job.error,
    file: job.file,
    title: job.title || null,
    originalTitle: job.originalTitle || null,
    playlistTitle: job.playlistTitle || null,
    order: Number.isInteger(job.order) ? job.order : null,
    orderLabel: job.orderLabel || null,
  };
}

function appendLog(job, line) {
  const cleaned = String(line).replace(/\u0000/g, '').trimEnd();
  if (!cleaned) {
    return;
  }

  // Collapse consecutive yt-dlp download percentage updates onto the latest line.
  const isProgressLine = /^\[download\]\s+\d+(?:\.\d+)?%/.test(cleaned);
  const lastIndex = job.lines.length - 1;
  if (
    isProgressLine &&
    lastIndex >= 0 &&
    /^\[download\]\s+\d+(?:\.\d+)?%/.test(job.lines[lastIndex])
  ) {
    job.lines[lastIndex] = cleaned;
  } else {
    job.lines.push(cleaned);
  }

  if (job.lines.length > MAX_LOG_LINES) {
    job.lines.splice(0, job.lines.length - MAX_LOG_LINES);
  }
}

function snapshotMp4Files() {
  const snapshot = new Map();
  let entries;
  try {
    entries = fs.readdirSync(REAL_DOWNLOAD_DIR, { withFileTypes: true });
  } catch {
    return snapshot;
  }

  for (const entry of entries) {
    if (!entry.isFile() || path.extname(entry.name).toLowerCase() !== '.mp4') {
      continue;
    }
    try {
      const fullPath = path.join(REAL_DOWNLOAD_DIR, entry.name);
      const stat = fs.statSync(fullPath);
      snapshot.set(entry.name, stat.mtimeMs);
    } catch {
      // Ignore files removed concurrently.
    }
  }
  return snapshot;
}

function verifySafeMp4Path(candidatePath) {
  if (!candidatePath || typeof candidatePath !== 'string') {
    return null;
  }

  const resolved = path.resolve(candidatePath);
  if (!resolved.startsWith(REAL_DOWNLOAD_DIR + path.sep)) {
    return null;
  }

  if (path.extname(resolved).toLowerCase() !== '.mp4') {
    return null;
  }

  let realPath;
  try {
    realPath = fs.realpathSync(resolved);
    const stat = fs.statSync(realPath);
    if (!stat.isFile()) {
      return null;
    }
  } catch {
    return null;
  }

  if (!realPath.startsWith(REAL_DOWNLOAD_DIR + path.sep)) {
    return null;
  }

  const baseName = path.basename(realPath);
  if (baseName.includes('\0') || baseName.includes('/') || baseName.includes('\\')) {
    return null;
  }

  return { realPath, fileName: baseName };
}

function parseCandidateFromLine(line, jobCandidates) {
  const mergerMatch = line.match(/^\[Merger\]\s+Merging formats into\s+"(.+)"$/);
  if (mergerMatch) {
    jobCandidates.push(mergerMatch[1]);
    return;
  }

  const remuxMatch = line.match(/^\[VideoRemuxer\]\s+Remuxing video from .+ to "(.+)"$/);
  if (remuxMatch) {
    jobCandidates.push(remuxMatch[1]);
    return;
  }

  const alreadyMatch = line.match(/^\[download\]\s+(.+?)\s+has already been downloaded$/);
  if (alreadyMatch) {
    jobCandidates.push(alreadyMatch[1]);
    return;
  }

  const destMatch = line.match(/^\[download\]\s+Destination:\s+(.+)$/);
  if (destMatch) {
    jobCandidates.push(destMatch[1]);
  }
}

function resolveJobMp4File(candidates, beforeSnapshot, currentJobId) {
  // Check explicit yt-dlp reported paths first (newest last).
  for (let i = candidates.length - 1; i >= 0; i -= 1) {
    const raw = candidates[i].trim();
    const direct = verifySafeMp4Path(raw);
    if (direct) {
      return direct.fileName;
    }

    const parsed = path.parse(raw);
    if (parsed.dir && parsed.name) {
      const mergedMp4 = path.join(parsed.dir, `${parsed.name}.mp4`);
      const checked = verifySafeMp4Path(mergedMp4);
      if (checked) {
        return checked.fileName;
      }

      // Format-specific intermediate names like "title [id].f30080.mp4" merge to "title [id].mp4".
      const strippedName = parsed.name.replace(/\.f[0-9a-zA-Z-]+$/, '');
      if (strippedName !== parsed.name) {
        const finalMerged = path.join(parsed.dir, `${strippedName}.mp4`);
        const finalChecked = verifySafeMp4Path(finalMerged);
        if (finalChecked) {
          return finalChecked.fileName;
        }
      }
    }
  }

  // Fallback: inspect newly created or updated .mp4 files not owned by another job.
  const claimed = new Set();
  for (const [id, job] of jobs) {
    if (id !== currentJobId && job.file) {
      claimed.add(job.file);
    }
  }

  const afterSnapshot = snapshotMp4Files();
  let newestFile = null;
  let newestMtime = -1;

  for (const [name, mtime] of afterSnapshot) {
    const prevMtime = beforeSnapshot.get(name);
    const isNewOrUpdated = prevMtime === undefined || mtime > prevMtime;
    if (!isNewOrUpdated && claimed.has(name)) {
      continue;
    }
    if (isNewOrUpdated && !claimed.has(name) && mtime > newestMtime) {
      const checked = verifySafeMp4Path(path.join(REAL_DOWNLOAD_DIR, name));
      if (checked) {
        newestFile = checked.fileName;
        newestMtime = mtime;
      }
    }
  }

  return newestFile;
}

function formatOrderLabel(order, pad = 2) {
  const safeOrder = Number.isInteger(order) && order >= 1 ? order : 1;
  const safePad = Math.max(2, Number.isInteger(pad) ? pad : 2);
  return String(safeOrder).padStart(safePad, '0');
}

function nextSingleOrder() {
  if (jobs.size === 0) {
    singleJobSequence = 1;
    return 1;
  }
  singleJobSequence += 1;
  return singleJobSequence;
}

function normalizeFilenameStem(raw) {
  let text = String(raw ?? '')
    .replace(/[\u0000-\u001f\u007f]+/g, ' ')
    .replace(/【/g, ' [')
    .replace(/】/g, '] ')
    .replace(/（/g, ' (')
    .replace(/）/g, ') ')
    .replace(/：/g, ' - ')
    .replace(/｜/g, ' - ')
    .replace(/[／＼]/g, '-')
    .replace(/[“”]/g, '')
    .replace(/[？！]/g, '')
    .replace(/、/g, ', ')
    .replace(/[<>:"/\\|?*]/g, ' ')
    .replace(/\s+/g, ' ')
    .replace(/(?:\s*-\s*){2,}/g, ' - ')
    .trim()
    .replace(/^[.\s-]+|[.\s]+$/g, '');

  if (text.length > 120) {
    text = text.slice(0, 120).trim().replace(/[.\s-]+$/g, '');
  }

  if (!text || WINDOWS_RESERVED_RE.test(text)) {
    return 'Bilibili Video';
  }

  return text;
}

function cacheTranslation(key, value) {
  if (translationCache.size >= MAX_TRANSLATE_CACHE) {
    const oldestKey = translationCache.keys().next().value;
    if (oldestKey !== undefined) {
      translationCache.delete(oldestKey);
    }
  }
  translationCache.set(key, value);
}

async function fetchJsonWithLimit(url, timeoutMs = TRANSLATE_TIMEOUT_MS, maxBytes = 64 * 1024) {
  const response = await fetch(url, {
    method: 'GET',
    headers: { Accept: 'application/json' },
    signal: AbortSignal.timeout(timeoutMs),
  });
  if (!response.ok) {
    return null;
  }
  const text = await response.text();
  if (text.length > maxBytes) {
    return null;
  }
  try {
    return JSON.parse(text);
  } catch {
    return null;
  }
}

async function translateViaMyMemory(text) {
  const url = new URL('https://api.mymemory.translated.net/get');
  url.searchParams.set('q', text);
  url.searchParams.set('langpair', 'Autodetect|en');
  const data = await fetchJsonWithLimit(url);
  if (!data || Number(data.responseStatus) !== 200) {
    return null;
  }
  const translated = typeof data?.responseData?.translatedText === 'string'
    ? data.responseData.translatedText.trim()
    : '';
  if (
    !translated ||
    /^MYMEMORY WARNING/i.test(translated) ||
    /^PLEASE SELECT TWO DISTINCT LANGUAGES/i.test(translated)
  ) {
    return null;
  }
  return translated;
}

async function translateViaGooglePublic(text) {
  const url = new URL('https://translate.googleapis.com/translate_a/single');
  url.searchParams.set('client', 'gtx');
  url.searchParams.set('sl', 'auto');
  url.searchParams.set('tl', 'en');
  url.searchParams.set('dt', 't');
  url.searchParams.set('q', text);
  const data = await fetchJsonWithLimit(url);
  if (!Array.isArray(data?.[0])) {
    return null;
  }
  const translated = data[0].map((part) => (Array.isArray(part) && typeof part[0] === 'string' ? part[0] : '')).join('').trim();
  return translated || null;
}

async function translateTitleToEnglish(rawTitle) {
  const cleaned = sanitizeDisplayText(rawTitle, 200);
  if (!cleaned) {
    return null;
  }

  // Skip strings that contain no letters at all (only numbers/symbols).
  if (!/\p{L}/u.test(cleaned)) {
    return cleaned;
  }

  const cached = translationCache.get(cleaned);
  if (cached) {
    return cached;
  }

  let translated = null;
  try {
    translated = await translateViaMyMemory(cleaned);
  } catch {
    translated = null;
  }

  if (!translated) {
    try {
      translated = await translateViaGooglePublic(cleaned);
    } catch {
      translated = null;
    }
  }

  const result = sanitizeDisplayText(translated || cleaned, 140) || cleaned;
  cacheTranslation(cleaned, result);
  return result;
}

function buildContentDispositionHeader(fileName) {
  const baseName = path.basename(String(fileName || 'video.mp4'))
    .replace(/[\r\n"\\]/g, '_')
    .trim();
  const finalBase = baseName && baseName.toLowerCase().endsWith('.mp4') ? baseName : 'video.mp4';
  const isPureAscii = /^[\x20-\x7e]+$/.test(finalBase);
  if (isPureAscii) {
    return `attachment; filename="${finalBase}"`;
  }
  const asciiFallback = finalBase
    .replace(/[^\x20-\x7e]/g, '_')
    .replace(/_+/g, '_')
    .replace(/^_|_\.mp4$/g, '') || 'video.mp4';
  const safeAscii = asciiFallback.toLowerCase().endsWith('.mp4') ? asciiFallback : `${asciiFallback}.mp4`;
  const encoded = encodeURIComponent(finalBase).replace(/['()*]/g, (c) => `%${c.charCodeAt(0).toString(16).toUpperCase()}`);
  return `attachment; filename="${safeAscii}"; filename*=UTF-8''${encoded}`;
}

function deriveTitleFromFilename(fileName) {
  return String(fileName || '')
    .replace(/\.mp4$/i, '')
    .replace(/^[0-9a-f]{8}_/i, '')
    .replace(/\s*\[[^\]]+\]\s*$/, '')
    .replace(/_+/g, ' ')
    .trim();
}

async function renameJobFileToEnglish(job, sourceFileName, capturedOriginalTitle) {
  const checkedSource = verifySafeMp4Path(path.join(REAL_DOWNLOAD_DIR, sourceFileName));
  if (!checkedSource) {
    return sourceFileName;
  }

  const fallbackStem = deriveTitleFromFilename(checkedSource.fileName);
  const rawTitle = sanitizeDisplayText(
    capturedOriginalTitle || job.originalTitle || job.title || fallbackStem || 'Bilibili Video',
    200
  ) || 'Bilibili Video';

  job.originalTitle = rawTitle;

  const englishTitle = await translateTitleToEnglish(rawTitle);
  const displayTitle = englishTitle || rawTitle;
  const safeTitle = normalizeFilenameStem(displayTitle);
  const orderPrefix = job.orderLabel || formatOrderLabel(job.order, job.orderPad);

  job.title = safeTitle;

  const idMatch = checkedSource.fileName.match(/\[([0-9A-Za-z_-]+)\]\.mp4$/);
  const idTag = idMatch ? idMatch[1] : job.id.slice(0, 8);

  const candidates = [
    `${orderPrefix} - ${safeTitle}.mp4`,
    `${orderPrefix} - ${safeTitle} [${idTag}].mp4`,
  ];

  for (let suffix = 2; suffix <= 20; suffix += 1) {
    candidates.push(`${orderPrefix} - ${safeTitle} (${suffix}).mp4`);
  }

  for (const targetName of candidates) {
    if (targetName === checkedSource.fileName) {
      return checkedSource.fileName;
    }
    const baseName = path.basename(targetName);
    if (baseName !== targetName || baseName.includes('\0') || baseName.includes('..')) {
      continue;
    }
    const resolvedTarget = path.resolve(REAL_DOWNLOAD_DIR, baseName);
    if (!resolvedTarget.startsWith(REAL_DOWNLOAD_DIR + path.sep)) {
      continue;
    }
    if (fs.existsSync(resolvedTarget)) {
      continue;
    }
    try {
      fs.renameSync(checkedSource.realPath, resolvedTarget);
      const verified = verifySafeMp4Path(resolvedTarget);
      if (verified) {
        return verified.fileName;
      }
    } catch {
      return checkedSource.fileName;
    }
  }

  return checkedSource.fileName;
}

function launchJobProcess(job, url, quality, codec = 'h264') {
  job.status = 'running';

  const beforeSnapshot = snapshotMp4Files();
  const candidates = [];
  let lastErrorLine = null;
  let capturedOriginalTitle = null;
  let settled = false;

  const jobOutputTemplate = path.join(DOWNLOAD_DIR, `${job.id.slice(0, 8)}_[%(id)s].%(ext)s`);
  const formatSelector = buildFormatSelector(quality, codec);
  const args = [
    '--no-playlist',
    '--no-simulate',
    '--print', `before_dl:${TITLE_MARKER}%(title)s`,
    '--newline',
    '--progress',
    '--no-warnings',
    '--no-mtime',
    '--concurrent-fragments', '8',
    '--buffer-size', '16K',
    '--http-chunk-size', '10M',
    '--retries', '10',
    '--fragment-retries', '10',
    '--file-access-retries', '5',
    '--merge-output-format', 'mp4',
    '--format', formatSelector,
    '--output', jobOutputTemplate || OUTPUT_TEMPLATE,
  ];

  if ((process.env.FFMPEG || '').trim()) {
    args.push('--ffmpeg-location', FFMPEG_BIN);
  }

  args.push('--', url);

  const qualityLabel = quality === 'best' ? 'best available' : `up to ${quality}p`;
  const codecLabel = codec === 'h264' ? 'H.264 compatible' : 'any codec';
  appendLog(job, `Starting download (${qualityLabel}, ${codecLabel})`);
  appendLog(job, `URL: ${url}`);

  let child;
  try {
    child = spawn(YTDLP_BIN, args, {
      shell: false,
      stdio: ['ignore', 'pipe', 'pipe'],
    });
  } catch (err) {
    job.status = 'error';
    job.error = err instanceof Error ? err.message : 'Failed to launch yt-dlp.';
    appendLog(job, job.error);
    drainQueue();
    return;
  }

  const processLine = (line, isStderr) => {
    if (!isStderr && line.startsWith(TITLE_MARKER)) {
      const extracted = sanitizeDisplayText(line.slice(TITLE_MARKER.length), 200);
      if (extracted && extracted !== 'NA' && !capturedOriginalTitle) {
        capturedOriginalTitle = extracted;
        job.originalTitle = extracted;
      }
      return;
    }
    appendLog(job, line);
    parseCandidateFromLine(line, candidates);
    if (isStderr || /^ERROR:/i.test(line)) {
      lastErrorLine = line;
    }
  };

  const createLineHandler = (isStderr) => {
    let buffer = '';
    return {
      push(chunk) {
        buffer += chunk.toString('utf8');
        const parts = buffer.split(/[\r\n]+/);
        buffer = parts.pop() ?? '';
        for (const part of parts) {
          const line = part.trim();
          if (!line) continue;
          processLine(line, isStderr);
        }
      },
      flush() {
        const line = buffer.trim();
        buffer = '';
        if (!line) return;
        processLine(line, isStderr);
      },
    };
  };

  const stdoutHandler = createLineHandler(false);
  const stderrHandler = createLineHandler(true);

  child.stdout.on('data', (chunk) => stdoutHandler.push(chunk));
  child.stderr.on('data', (chunk) => stderrHandler.push(chunk));

  child.on('error', (err) => {
    if (settled) return;
    settled = true;
    stdoutHandler.flush();
    stderrHandler.flush();
    if (job.status !== 'running') return;
    job.status = 'error';
    job.error = err.code === 'ENOENT'
      ? 'yt-dlp executable was not found on this server.'
      : err.message;
    appendLog(job, job.error);
    drainQueue();
  });

  child.on('close', async (code) => {
    if (settled) return;
    settled = true;
    stdoutHandler.flush();
    stderrHandler.flush();
    if (job.status !== 'running') return;

    if (code !== 0) {
      job.status = 'error';
      job.error = lastErrorLine || `yt-dlp exited with status code ${code}.`;
      drainQueue();
      return;
    }

    const rawFinalFile = resolveJobMp4File(candidates, beforeSnapshot, job.id);
    if (!rawFinalFile) {
      job.status = 'error';
      job.error = 'Download finished, but the final MP4 file could not be verified inside DOWNLOAD_DIR.';
      appendLog(job, job.error);
      drainQueue();
      return;
    }

    const renamedFile = await renameJobFileToEnglish(job, rawFinalFile, capturedOriginalTitle);
    job.file = renamedFile;
    job.status = 'complete';
    appendLog(job, `Ready: ${renamedFile}`);
    drainQueue();
  });
}

function drainQueue() {
  while (countActiveJobs() < MAX_CONCURRENT_JOBS && pendingQueue.length > 0) {
    const next = pendingQueue.shift();
    const job = jobs.get(next.id);
    if (!job || job.status !== 'queued') {
      continue;
    }
    launchJobProcess(job, next.url, next.quality, next.codec);
  }
}

function createJobRecord(initialStatus, meta = {}) {
  pruneOldJobs();
  const id = crypto.randomUUID();
  const order = Number.isInteger(meta.order) && meta.order >= 1 ? meta.order : null;
  const orderPad = Number.isInteger(meta.orderPad) && meta.orderPad >= 2 ? meta.orderPad : 2;
  const title = sanitizeDisplayText(meta.title, 140);
  const job = {
    id,
    status: initialStatus,
    lines: [],
    error: null,
    file: null,
    title,
    originalTitle: title,
    playlistTitle: sanitizeDisplayText(meta.playlistTitle, 120),
    order,
    orderPad,
    orderLabel: order !== null ? formatOrderLabel(order, orderPad) : null,
    createdAt: Date.now(),
  };
  jobs.set(id, job);
  return job;
}

function startDownloadJob(url, quality, codec = 'h264', meta = {}) {
  const job = createJobRecord('running', meta);
  launchJobProcess(job, url, quality, codec);
  return job;
}

function enqueueOrStartJob(url, quality, codec = 'h264', meta = {}) {
  const job = createJobRecord('queued', meta);
  pendingQueue.push({ id: job.id, url, quality, codec });
  drainQueue();
  if (job.status === 'queued') {
    const position = pendingQueue.findIndex((entry) => entry.id === job.id) + 1;
    appendLog(job, `Queued for download (position #${position} of max ${MAX_CONCURRENT_JOBS} concurrent slots)`);
  }
  return job;
}

function handleFileDownload(req, res, jobId) {
  if (!UUID_RE.test(jobId)) {
    sendJson(res, 400, { error: 'Invalid job ID.' });
    return;
  }

  const job = jobs.get(jobId);
  if (!job) {
    sendJson(res, 404, { error: 'Job not found.' });
    return;
  }

  if (job.status !== 'complete') {
    sendJson(res, 409, { error: 'Download is not complete yet.' });
    return;
  }

  if (!job.file) {
    sendJson(res, 404, { error: 'No MP4 file is associated with this job.' });
    return;
  }

  const baseName = path.basename(job.file);
  if (baseName !== job.file || baseName.includes('\0') || baseName.includes('..')) {
    sendJson(res, 403, { error: 'Blocked unsafe file path.' });
    return;
  }

  if (path.extname(baseName).toLowerCase() !== '.mp4') {
    sendJson(res, 400, { error: 'Requested file is not an MP4.' });
    return;
  }

  const candidatePath = path.resolve(REAL_DOWNLOAD_DIR, baseName);
  if (!candidatePath.startsWith(REAL_DOWNLOAD_DIR + path.sep)) {
    sendJson(res, 403, { error: 'Blocked path traversal attempt.' });
    return;
  }

  let realFilePath;
  let stat;
  try {
    realFilePath = fs.realpathSync(candidatePath);
    if (!realFilePath.startsWith(REAL_DOWNLOAD_DIR + path.sep)) {
      sendJson(res, 403, { error: 'Blocked path outside download directory.' });
      return;
    }
    stat = fs.statSync(realFilePath);
    if (!stat.isFile()) {
      sendJson(res, 404, { error: 'Requested file does not exist.' });
      return;
    }
  } catch {
    sendJson(res, 404, { error: 'MP4 file not found on disk.' });
    return;
  }

  if (path.extname(realFilePath).toLowerCase() !== '.mp4') {
    sendJson(res, 400, { error: 'Requested file is not an MP4.' });
    return;
  }

  const contentDisposition = buildContentDispositionHeader(path.basename(realFilePath));
  res.writeHead(200, {
    ...BASE_SECURITY_HEADERS,
    'Content-Type': 'video/mp4',
    'Content-Disposition': contentDisposition,
    'Content-Length': stat.size,
    'Cache-Control': 'private, no-store',
  });

  if (req.method === 'HEAD') {
    res.end();
    return;
  }

  const stream = fs.createReadStream(realFilePath);
  stream.on('error', () => {
    if (!res.headersSent) {
      sendJson(res, 500, { error: 'Failed to read MP4 file.' });
    } else {
      res.destroy();
    }
  });
  req.on('close', () => {
    stream.destroy();
  });
  stream.pipe(res);
}

const HTML_PAGE = `<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width, initial-scale=1">
  <meta name="color-scheme" content="dark">
  <meta name="theme-color" content="#0b0f17">
  <meta name="mobile-web-app-capable" content="yes">
  <meta name="apple-mobile-web-app-capable" content="yes">
  <meta name="apple-mobile-web-app-status-bar-style" content="black-translucent">
  <meta name="apple-mobile-web-app-title" content="BiliVault">
  <link rel="icon" type="image/png" sizes="64x64" href="/favicon.png">
  <link rel="shortcut icon" href="/favicon.ico">
  <link rel="apple-touch-icon" sizes="180x180" href="/apple-touch-icon.png">
  <link rel="manifest" href="/manifest.webmanifest">
  <title>BiliVault</title>
  <style>
    :root {
      color-scheme: dark;
      --bg: #0b0f17;
      --surface: #111827;
      --surface-elevated: #151e2e;
      --console: #070b12;
      --border: #1f2937;
      --border-strong: #334155;
      --text: #f1f5f9;
      --text-secondary: #94a3b8;
      --text-muted: #64748b;
      --accent: #0ea5e9;
      --accent-hover: #38bdf8;
      --accent-ink: #04131d;
      --ok: #22c55e;
      --warn: #f59e0b;
      --err: #ef4444;
      --sans: ui-sans-serif, system-ui, -apple-system, "Segoe UI", Roboto, "Helvetica Neue", Arial, sans-serif;
      --mono: ui-monospace, "SFMono-Regular", Menlo, Monaco, Consolas, "Liberation Mono", monospace;
    }

    *, *::before, *::after {
      box-sizing: border-box;
    }

    html, body {
      margin: 0;
      padding: 0;
      background-color: var(--bg);
      color: var(--text);
      font-family: var(--sans);
      line-height: 1.5;
      -webkit-font-smoothing: antialiased;
    }

    body {
      min-height: 100vh;
      display: flex;
      flex-direction: column;
      background-image: radial-gradient(ellipse 80% 420px at 50% -120px, rgba(14, 165, 233, 0.11), transparent 70%);
      background-repeat: no-repeat;
    }

    .container {
      width: 100%;
      max-width: 1040px;
      margin: 0 auto;
      padding: 0 24px;
    }

    .topbar {
      border-bottom: 1px solid var(--border);
      background-color: rgba(11, 15, 23, 0.92);
    }

    .topbar-inner {
      min-height: 64px;
      display: flex;
      align-items: center;
      justify-content: space-between;
      gap: 24px;
      flex-wrap: wrap;
      padding: 12px 0;
    }

    .brand {
      display: inline-flex;
      align-items: center;
      gap: 10px;
      font-size: 18px;
      font-weight: 700;
      letter-spacing: -0.02em;
      color: var(--text);
      text-decoration: none;
      white-space: nowrap;
      flex-shrink: 0;
    }

    .brand-icon {
      width: 24px;
      height: 24px;
      color: var(--accent);
      flex-shrink: 0;
    }

    .runtime-bar {
      display: flex;
      align-items: center;
      gap: 10px;
      flex-wrap: wrap;
      font-size: 13px;
      color: var(--text-secondary);
      font-variant-numeric: tabular-nums;
    }

    .runtime-item strong {
      color: var(--text);
      font-weight: 600;
      font-family: var(--mono);
      font-size: 12px;
    }

    .runtime-item.missing strong {
      color: var(--err);
    }

    .runtime-item.ok strong {
      color: var(--ok);
    }

    .sep {
      color: var(--text-muted);
      user-select: none;
    }

    .btn-quiet {
      appearance: none;
      background: transparent;
      border: 1px solid var(--border);
      color: var(--text-secondary);
      border-radius: 6px;
      padding: 6px 12px;
      font-family: inherit;
      font-size: 12px;
      font-weight: 500;
      cursor: pointer;
      white-space: nowrap;
      transition: color 150ms ease, border-color 150ms ease, background-color 150ms ease;
    }

    .btn-quiet:hover {
      color: var(--text);
      border-color: var(--border-strong);
      background-color: var(--surface);
    }

    .btn-quiet:focus-visible,
    .btn-primary:focus-visible,
    .btn-download:focus-visible,
    input:focus-visible,
    select:focus-visible {
      outline: 2px solid var(--accent);
      outline-offset: 2px;
    }

    main {
      flex: 1;
      padding: 40px 0 64px;
    }

    .hero {
      margin-bottom: 28px;
    }

    .hero h1 {
      margin: 0 0 8px;
      font-size: clamp(28px, 4vw, 36px);
      font-weight: 700;
      letter-spacing: -0.025em;
      line-height: 1.15;
      text-wrap: balance;
    }

    .hero p {
      margin: 0;
      color: var(--text-secondary);
      font-size: 15px;
      max-width: 65ch;
    }

    .hero code {
      font-family: var(--mono);
      font-size: 13px;
      color: var(--text);
    }

    .panel {
      background-color: var(--surface);
      border: 1px solid var(--border);
      border-radius: 10px;
      padding: 24px;
    }

    .mode-switch {
      display: inline-flex;
      align-items: center;
      gap: 4px;
      padding: 4px;
      margin-bottom: 18px;
      border-radius: 8px;
      background-color: var(--bg);
      border: 1px solid var(--border);
    }

    .mode-tab {
      appearance: none;
      border: 0;
      background: transparent;
      color: var(--text-secondary);
      font-family: inherit;
      font-size: 13px;
      font-weight: 500;
      padding: 7px 14px;
      border-radius: 6px;
      cursor: pointer;
      white-space: nowrap;
      transition: background-color 150ms ease, color 150ms ease;
    }

    .mode-tab:hover {
      color: var(--text);
    }

    .mode-tab[aria-pressed="true"] {
      background-color: var(--surface-elevated);
      color: var(--text);
    }

    .mode-tab:focus-visible {
      outline: 2px solid var(--accent);
      outline-offset: 2px;
    }

    .form-grid {
      display: grid;
      grid-template-columns: minmax(0, 1fr) minmax(0, 1fr) auto;
      gap: 14px;
      align-items: end;
    }

    .form-grid.playlist-mode {
      grid-template-columns: minmax(0, 1fr) minmax(0, 1fr) minmax(150px, 0.72fr) auto;
    }

    .form-grid .field-url {
      grid-column: 1 / -1;
    }

    .field {
      display: flex;
      flex-direction: column;
      gap: 6px;
      min-width: 0;
    }

    .field[hidden] {
      display: none;
    }

    .field label {
      font-size: 13px;
      font-weight: 500;
      color: var(--text-secondary);
    }

    .field input,
    .field select,
    .field textarea {
      width: 100%;
      padding: 0 14px;
      border-radius: 8px;
      border: 1px solid var(--border-strong);
      background-color: var(--bg);
      color: var(--text);
      font-family: inherit;
      font-size: 14px;
      transition: border-color 150ms ease;
    }

    .field input,
    .field select {
      height: 44px;
    }

    .field textarea {
      min-height: 120px;
      padding: 12px 14px;
      resize: vertical;
      line-height: 1.5;
      font-family: var(--mono);
      font-size: 13px;
    }

    .field input::placeholder,
    .field textarea::placeholder {
      color: var(--text-muted);
    }

    .field input:hover,
    .field select:hover,
    .field textarea:hover {
      border-color: #475569;
    }

    .field-hint {
      font-size: 12px;
      color: var(--text-muted);
      font-variant-numeric: tabular-nums;
    }

    .btn-primary {
      appearance: none;
      height: 44px;
      padding: 0 22px;
      border-radius: 8px;
      border: 1px solid transparent;
      background-color: var(--accent);
      color: var(--accent-ink);
      font-family: inherit;
      font-size: 14px;
      font-weight: 600;
      cursor: pointer;
      white-space: nowrap;
      flex-shrink: 0;
      transition: background-color 150ms ease, opacity 150ms ease;
    }

    .btn-primary:hover:not(:disabled) {
      background-color: var(--accent-hover);
    }

    .btn-primary:disabled {
      opacity: 0.55;
      cursor: not-allowed;
    }

    .form-meta {
      margin-top: 12px;
      display: flex;
      align-items: center;
      justify-content: space-between;
      gap: 12px;
      flex-wrap: wrap;
      font-size: 12px;
      color: var(--text-muted);
    }

    .alert {
      margin-top: 16px;
      padding: 12px 14px;
      border-radius: 8px;
      border: 1px solid rgba(239, 68, 68, 0.35);
      background-color: rgba(239, 68, 68, 0.08);
      color: #fecaca;
      font-size: 13px;
      line-height: 1.45;
      word-break: break-word;
    }

    .alert[hidden] {
      display: none;
    }

    .alert.warn {
      border-color: rgba(245, 158, 11, 0.35);
      background-color: rgba(245, 158, 11, 0.08);
      color: #fde68a;
    }

    .alert.info {
      border-color: rgba(14, 165, 233, 0.35);
      background-color: rgba(14, 165, 233, 0.09);
      color: #bae6fd;
    }

    .jobs-section {
      margin-top: 36px;
    }

    .section-header {
      display: flex;
      align-items: center;
      justify-content: space-between;
      gap: 16px;
      flex-wrap: wrap;
      margin-bottom: 14px;
      padding-bottom: 12px;
      border-bottom: 1px solid var(--border);
    }

    .section-title-group {
      display: flex;
      align-items: baseline;
      gap: 12px;
      flex-wrap: wrap;
    }

    .section-actions {
      display: flex;
      align-items: center;
      gap: 8px;
      flex-wrap: wrap;
    }

    .section-header h2 {
      margin: 0;
      font-size: 18px;
      font-weight: 600;
      letter-spacing: -0.015em;
    }

    .section-count {
      font-size: 13px;
      color: var(--text-muted);
      font-variant-numeric: tabular-nums;
    }

    .btn-download-all {
      appearance: none;
      background-color: rgba(34, 197, 94, 0.14);
      border: 1px solid rgba(34, 197, 94, 0.45);
      color: #86efac;
      border-radius: 6px;
      padding: 6px 12px;
      font-family: inherit;
      font-size: 12px;
      font-weight: 600;
      cursor: pointer;
      white-space: nowrap;
      transition: background-color 150ms ease;
    }

    .btn-download-all:hover {
      background-color: rgba(34, 197, 94, 0.24);
    }

    .btn-download-all:focus-visible {
      outline: 2px solid var(--accent);
      outline-offset: 2px;
    }

    .btn-download-all[hidden],
    .btn-quiet[hidden] {
      display: none;
    }

    .empty-state {
      padding: 44px 24px;
      text-align: center;
      color: var(--text-secondary);
      border: 1px dashed var(--border);
      border-radius: 12px;
      background-color: rgba(17, 24, 39, 0.45);
      font-size: 14px;
    }

    .empty-icon {
      width: 36px;
      height: 36px;
      margin: 0 auto 12px;
      color: var(--text-muted);
    }

    .empty-state p {
      margin: 0;
    }

    .job-list {
      display: flex;
      flex-direction: column;
      gap: 12px;
    }

    .job-item {
      background-color: var(--surface);
      border: 1px solid var(--border);
      border-radius: 12px;
      padding: 18px 20px;
      transition: border-color 150ms ease;
    }

    .job-item.is-complete {
      border-color: rgba(34, 197, 94, 0.25);
    }

    .job-item.is-error {
      border-color: rgba(239, 68, 68, 0.3);
    }

    .job-row {
      display: flex;
      align-items: center;
      gap: 16px;
      flex-wrap: wrap;
    }

    .job-glyph {
      width: 44px;
      height: 44px;
      border-radius: 10px;
      display: flex;
      align-items: center;
      justify-content: center;
      flex-shrink: 0;
      background-color: var(--bg);
      border: 1px solid var(--border);
      color: var(--text-secondary);
    }

    .job-glyph svg {
      width: 20px;
      height: 20px;
    }

    .job-glyph.status-queued {
      color: var(--accent);
      background-color: rgba(14, 165, 233, 0.08);
      border-color: rgba(14, 165, 233, 0.2);
    }

    .job-glyph.status-running {
      color: var(--warn);
      background-color: rgba(245, 158, 11, 0.08);
      border-color: rgba(245, 158, 11, 0.2);
    }

    .job-glyph.status-complete {
      color: var(--ok);
      background-color: rgba(34, 197, 94, 0.1);
      border-color: rgba(34, 197, 94, 0.25);
    }

    .job-glyph.status-error {
      color: var(--err);
      background-color: rgba(239, 68, 68, 0.08);
      border-color: rgba(239, 68, 68, 0.25);
    }

    .job-identity {
      min-width: 0;
      flex: 1 1 260px;
    }

    .job-title {
      font-size: 15px;
      font-weight: 600;
      color: var(--text);
      line-height: 1.35;
      word-break: break-word;
      margin-bottom: 3px;
    }

    .job-meta-line {
      display: flex;
      align-items: center;
      gap: 8px;
      flex-wrap: wrap;
      font-size: 13px;
      color: var(--text-secondary);
      font-variant-numeric: tabular-nums;
    }

    .status-text {
      font-weight: 600;
    }

    .status-queued {
      color: var(--accent);
    }

    .status-running {
      color: var(--warn);
    }

    .status-complete {
      color: var(--ok);
    }

    .status-error {
      color: var(--err);
    }

    .job-actions {
      display: flex;
      align-items: center;
      gap: 10px;
      flex-shrink: 0;
    }

    .btn-download {
      appearance: none;
      display: inline-flex;
      align-items: center;
      justify-content: center;
      gap: 8px;
      min-height: 40px;
      padding: 8px 18px;
      border-radius: 8px;
      border: 1px solid transparent;
      background-color: var(--ok);
      color: #052e16;
      font-family: inherit;
      font-size: 13px;
      font-weight: 600;
      text-decoration: none;
      white-space: nowrap;
      transition: opacity 150ms ease, transform 150ms ease;
    }

    .btn-download:hover {
      opacity: 0.92;
      transform: translateY(-1px);
    }

    .btn-download svg {
      width: 15px;
      height: 15px;
      flex-shrink: 0;
    }

    .progress-track {
      margin-top: 14px;
      height: 6px;
      border-radius: 999px;
      background-color: var(--bg);
      border: 1px solid var(--border);
      overflow: hidden;
      position: relative;
    }

    .progress-fill {
      height: 100%;
      border-radius: 999px;
      background-color: var(--accent);
      transform-origin: left center;
      transition: transform 280ms ease;
    }

    .progress-fill.complete {
      background-color: var(--ok);
    }

    .progress-fill.indeterminate {
      width: 38%;
      animation: vault-slide 1.3s ease-in-out infinite;
    }

    @keyframes vault-slide {
      0% { transform: translateX(-100%); }
      100% { transform: translateX(300%); }
    }

    .job-error {
      margin-top: 12px;
      padding: 10px 12px;
      border-radius: 8px;
      border: 1px solid rgba(239, 68, 68, 0.35);
      background-color: rgba(239, 68, 68, 0.08);
      color: #fecaca;
      font-size: 13px;
      line-height: 1.45;
      word-break: break-word;
    }

    .log-details {
      margin-top: 12px;
      border-top: 1px solid rgba(31, 41, 55, 0.75);
      padding-top: 10px;
    }

    .log-details summary {
      display: inline-flex;
      align-items: center;
      gap: 6px;
      cursor: pointer;
      list-style: none;
      font-size: 12px;
      font-weight: 500;
      color: var(--text-muted);
      user-select: none;
      transition: color 150ms ease;
    }

    .log-details summary::-webkit-details-marker {
      display: none;
    }

    .log-details summary:hover {
      color: var(--text-secondary);
    }

    .log-details summary::before {
      content: '▸';
      display: inline-block;
      transition: transform 150ms ease;
    }

    .log-details[open] summary::before {
      transform: rotate(90deg);
    }

    .log-meta-id {
      margin-top: 8px;
      font-family: var(--mono);
      font-size: 11px;
      color: var(--text-muted);
      font-variant-numeric: tabular-nums;
      word-break: break-all;
    }

    .log-box {
      margin: 8px 0 0;
      padding: 12px 14px;
      border-radius: 8px;
      background-color: var(--console);
      border: 1px solid var(--border);
      color: #cbd5e1;
      font-family: var(--mono);
      font-size: 12px;
      line-height: 1.5;
      font-variant-numeric: tabular-nums;
      max-height: 210px;
      overflow-y: auto;
      white-space: pre-wrap;
      word-break: break-word;
    }

    .footer {
      border-top: 1px solid var(--border);
      padding: 20px 0;
      font-size: 12px;
      color: var(--text-muted);
    }

    .footer-inner {
      display: flex;
      align-items: center;
      justify-content: space-between;
      gap: 16px;
      flex-wrap: wrap;
    }

    @media (max-width: 760px) {
      .container {
        padding: 0 16px;
      }

      main {
        padding: 28px 0 48px;
      }

      .panel {
        padding: 18px;
      }

      .form-grid,
      .form-grid.playlist-mode {
        grid-template-columns: 1fr;
      }

      .btn-primary,
      .btn-download {
        width: 100%;
      }

      .job-actions {
        width: 100%;
      }
    }

    @media (prefers-reduced-motion: reduce) {
      *, *::before, *::after {
        transition: none !important;
        animation: none !important;
      }
    }
  </style>
</head>
<body>
  <header class="topbar">
    <div class="container topbar-inner">
      <a class="brand" href="/">
        <img class="brand-icon" src="/favicon.png" alt="" width="28" height="28" style="border-radius: 7px;">
        <span>BiliVault</span>
      </a>

      <div class="runtime-bar" aria-live="polite">
        <span class="runtime-item" id="health-ytdlp">yt-dlp: <strong>Checking…</strong></span>
        <span class="sep" aria-hidden="true">·</span>
        <span class="runtime-item" id="health-ffmpeg">FFmpeg: <strong>Checking…</strong></span>
        <span class="sep" aria-hidden="true">·</span>
        <span class="runtime-item" id="health-active">Active: <strong>0/3</strong></span>
        <button type="button" class="btn-quiet" id="install-app-btn" hidden>Install app</button>
        <button type="button" class="btn-quiet" id="refresh-health">Refresh</button>
      </div>
    </div>
  </header>

  <main class="container">
    <section class="hero">
      <h1>Archive Bilibili videos as MP4</h1>
      <p>Paste a single link, a batch, or an entire playlist from <code>bilibili.com</code>, <code>space.bilibili.com</code>, <code>m.bilibili.com</code>, or <code>b23.tv</code>.</p>
    </section>

    <section class="panel" aria-label="Download form">
      <div class="mode-switch" role="group" aria-label="Download mode">
        <button type="button" class="mode-tab" id="mode-single" aria-pressed="true">Single URL</button>
        <button type="button" class="mode-tab" id="mode-batch" aria-pressed="false">Multiple URLs</button>
        <button type="button" class="mode-tab" id="mode-playlist" aria-pressed="false">Playlist / List</button>
      </div>

      <form id="download-form" novalidate>
        <div class="form-grid" id="form-grid">
          <div class="field field-url" id="single-field">
            <label for="video-url">Bilibili URL</label>
            <input
              id="video-url"
              name="url"
              type="url"
              inputmode="url"
              autocomplete="off"
              spellcheck="false"
              placeholder="https://www.bilibili.com/video/BV..."
            >
          </div>

          <div class="field field-url" id="batch-field" hidden>
            <label for="video-urls">Bilibili URLs (one per line)</label>
            <textarea
              id="video-urls"
              name="urls"
              rows="5"
              autocomplete="off"
              spellcheck="false"
              placeholder="https://www.bilibili.com/video/BV...&#10;https://b23.tv/..."
            ></textarea>
            <span class="field-hint" id="batch-count">0 URLs detected · max 20 per batch</span>
          </div>

          <div class="field field-url" id="playlist-field" hidden>
            <label for="playlist-url">Playlist, series, channel, or multi-part URL</label>
            <input
              id="playlist-url"
              name="playlistUrl"
              type="url"
              inputmode="url"
              autocomplete="off"
              spellcheck="false"
              placeholder="https://space.bilibili.com/USER_ID/lists/LIST_ID?type=series"
            >
            <span class="field-hint">Supports multi-part videos (/video/BV...), series/collections, channel uploads, and public favorites.</span>
          </div>

          <div class="field">
            <label for="video-quality">Max quality</label>
            <select id="video-quality" name="quality">
              <option value="best">Best available</option>
              <option value="2160">Up to 4K</option>
              <option value="1440">Up to 1440p</option>
              <option value="1080">Up to 1080p</option>
              <option value="720">Up to 720p</option>
            </select>
          </div>

          <div class="field">
            <label for="video-codec">Video compatibility</label>
            <select id="video-codec" name="codec">
              <option value="h264">H.264 (Windows compatible)</option>
              <option value="any">Any codec (may be HEVC/AV1)</option>
            </select>
          </div>

          <div class="field" id="playlist-limit-field" hidden>
            <label for="playlist-limit">Max videos</label>
            <select id="playlist-limit" name="limit">
              <option value="10">Up to 10</option>
              <option value="20">Up to 20</option>
              <option value="30" selected>Up to 30</option>
              <option value="50">Up to 50</option>
            </select>
          </div>

          <button type="submit" class="btn-primary" id="submit-btn">Download video</button>
        </div>

        <div class="form-meta">
          <span id="form-meta-left">Playlists are disabled in this tab. Output is merged to MP4 with yt-dlp and FFmpeg.</span>
          <span>Maximum 3 concurrent downloads (extra links queue automatically)</span>
        </div>

        <div class="alert warn" id="runtime-warning" hidden></div>
        <div class="alert info" id="form-info" role="status" hidden></div>
        <div class="alert warn" id="form-warning" role="status" hidden></div>
        <div class="alert" id="form-error" role="alert" hidden></div>
      </form>
    </section>

    <section class="jobs-section" aria-label="Download jobs">
      <div class="section-header">
        <div class="section-title-group">
          <h2>Downloads</h2>
          <span class="section-count" id="jobs-count">0 jobs</span>
        </div>
        <div class="section-actions">
          <button type="button" class="btn-download-all" id="download-all-btn" hidden>Download all MP4s</button>
          <button type="button" class="btn-quiet" id="clear-finished-btn" hidden>Clear finished</button>
        </div>
      </div>

      <div class="empty-state" id="empty-state">
        <svg class="empty-icon" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
          <path d="M21 15v4a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2v-4"></path>
          <polyline points="7 10 12 15 17 10"></polyline>
          <line x1="12" y1="15" x2="12" y2="3"></line>
        </svg>
        <p>Your downloads will appear here with clean progress and a direct MP4 save button.</p>
      </div>

      <div class="job-list" id="job-list"></div>
    </section>
  </main>

  <footer class="footer">
    <div class="container footer-inner">
      <span>BiliVault</span>
      <span>Private self-hosted media archive</span>
    </div>
  </footer>

  <script>
    (() => {
      const POLL_INTERVAL_MS = 1200;
      const STORAGE_KEY = 'bilivault_job_ids';
      const MAX_BATCH_URLS = 20;

      const form = document.getElementById('download-form');
      const formGrid = document.getElementById('form-grid');
      const modeSingleBtn = document.getElementById('mode-single');
      const modeBatchBtn = document.getElementById('mode-batch');
      const modePlaylistBtn = document.getElementById('mode-playlist');
      const singleField = document.getElementById('single-field');
      const batchField = document.getElementById('batch-field');
      const playlistField = document.getElementById('playlist-field');
      const playlistLimitField = document.getElementById('playlist-limit-field');
      const urlInput = document.getElementById('video-url');
      const urlsInput = document.getElementById('video-urls');
      const playlistUrlInput = document.getElementById('playlist-url');
      const playlistLimitSelect = document.getElementById('playlist-limit');
      const batchCount = document.getElementById('batch-count');
      const qualitySelect = document.getElementById('video-quality');
      const codecSelect = document.getElementById('video-codec');
      const submitBtn = document.getElementById('submit-btn');
      const formMetaLeft = document.getElementById('form-meta-left');
      const formError = document.getElementById('form-error');
      const formWarning = document.getElementById('form-warning');
      const formInfo = document.getElementById('form-info');
      const runtimeWarning = document.getElementById('runtime-warning');
      const jobList = document.getElementById('job-list');
      const emptyState = document.getElementById('empty-state');
      const jobsCount = document.getElementById('jobs-count');
      const downloadAllBtn = document.getElementById('download-all-btn');
      const clearFinishedBtn = document.getElementById('clear-finished-btn');
      const refreshHealthBtn = document.getElementById('refresh-health');
      const healthYtdlp = document.getElementById('health-ytdlp');
      const healthFfmpeg = document.getElementById('health-ffmpeg');
      const healthActive = document.getElementById('health-active');

      const jobs = new Map();
      const pollTimers = new Map();
      const expandedLogs = new Set();
      let mode = 'single';

      function escapeHtml(value) {
        return String(value ?? '')
          .replace(/&/g, '&amp;')
          .replace(/</g, '&lt;')
          .replace(/>/g, '&gt;')
          .replace(/"/g, '&quot;')
          .replace(/'/g, '&#39;');
      }

      function saveJobIds() {
        try {
          const ids = Array.from(jobs.keys()).slice(0, 50);
          sessionStorage.setItem(STORAGE_KEY, JSON.stringify(ids));
        } catch {
          // Ignore storage errors.
        }
      }

      function loadSavedJobIds() {
        try {
          const raw = sessionStorage.getItem(STORAGE_KEY);
          if (!raw) return [];
          const parsed = JSON.parse(raw);
          return Array.isArray(parsed) ? parsed.filter((id) => typeof id === 'string') : [];
        } catch {
          return [];
        }
      }

      function showError(message) {
        if (!message) {
          formError.hidden = true;
          formError.textContent = '';
          return;
        }
        formError.textContent = message;
        formError.hidden = false;
      }

      function showWarning(message) {
        if (!message) {
          formWarning.hidden = true;
          formWarning.textContent = '';
          return;
        }
        formWarning.textContent = message;
        formWarning.hidden = false;
      }

      function showInfo(message) {
        if (!message) {
          formInfo.hidden = true;
          formInfo.textContent = '';
          return;
        }
        formInfo.textContent = message;
        formInfo.hidden = false;
      }

      function parseBatchUrls(raw) {
        const lines = String(raw || '')
          .split(/\\r?\\n/)
          .map((line) => line.trim())
          .filter(Boolean);
        return lines;
      }

      function updateSubmitLabel() {
        if (mode === 'single') {
          submitBtn.textContent = 'Download video';
          return;
        }
        if (mode === 'playlist') {
          submitBtn.textContent = 'Queue playlist';
          return;
        }
        const count = parseBatchUrls(urlsInput.value).length;
        if (count > 1) {
          submitBtn.textContent = 'Download ' + count + ' videos';
        } else {
          submitBtn.textContent = 'Download videos';
        }
      }

      function updateBatchCount() {
        const count = parseBatchUrls(urlsInput.value).length;
        if (count > MAX_BATCH_URLS) {
          batchCount.textContent = count + ' URLs detected · limit is ' + MAX_BATCH_URLS + ' per batch';
        } else {
          batchCount.textContent = count + (count === 1 ? ' URL detected' : ' URLs detected') + ' · max ' + MAX_BATCH_URLS + ' per batch';
        }
        if (mode === 'batch' && !submitBtn.disabled) {
          updateSubmitLabel();
        }
      }

      function setMode(nextMode) {
        if (nextMode === 'batch' || nextMode === 'playlist') {
          mode = nextMode;
        } else {
          mode = 'single';
        }
        const isSingle = mode === 'single';
        const isBatch = mode === 'batch';
        const isPlaylist = mode === 'playlist';
        modeSingleBtn.setAttribute('aria-pressed', String(isSingle));
        modeBatchBtn.setAttribute('aria-pressed', String(isBatch));
        modePlaylistBtn.setAttribute('aria-pressed', String(isPlaylist));
        singleField.hidden = !isSingle;
        batchField.hidden = !isBatch;
        playlistField.hidden = !isPlaylist;
        playlistLimitField.hidden = !isPlaylist;
        formGrid.classList.toggle('batch-mode', isBatch);
        formGrid.classList.toggle('playlist-mode', isPlaylist);
        formMetaLeft.textContent = isPlaylist
          ? 'Expands the list into individual MP4 downloads merged with yt-dlp and FFmpeg.'
          : 'Playlists are disabled in this tab. Output is merged to MP4 with yt-dlp and FFmpeg.';
        showError('');
        showWarning('');
        showInfo('');
        updateBatchCount();
        updateSubmitLabel();
        if (isBatch) {
          urlsInput.focus();
        } else if (isPlaylist) {
          playlistUrlInput.focus();
        } else {
          urlInput.focus();
        }
      }

      function parseProgressInfo(lines) {
        if (!Array.isArray(lines)) {
          return { percent: null, speed: '', eta: '', merging: false };
        }
        let merging = false;
        let lastProgress = null;
        for (let i = lines.length - 1; i >= 0; i -= 1) {
          const line = String(lines[i]);
          if (!merging && /^\\[(?:Merger|VideoRemuxer)\\]/i.test(line)) {
            merging = true;
          }
          if (!lastProgress) {
            const match = line.match(/\\[download\\]\\s+(\\d+(?:\\.\\d+)?)%(?:\\s+of\\s+~?\\s*\\S+)?(?:\\s+at\\s+(\\S+))?(?:\\s+ETA\\s+(\\S+))?/);
            if (match) {
              const pct = Number.parseFloat(match[1]);
              if (Number.isFinite(pct)) {
                lastProgress = {
                  percent: Math.max(0, Math.min(100, pct)),
                  speed: match[2] && match[2] !== 'Unknown' ? match[2] : '',
                  eta: match[3] && match[3] !== 'Unknown' ? match[3] : '',
                };
              }
            }
          }
        }
        if (lastProgress) {
          return { ...lastProgress, merging };
        }
        return { percent: null, speed: '', eta: '', merging };
      }

      function deriveJobTitle(job) {
        const prefix = job.orderLabel ? job.orderLabel + ' - ' : '';
        if (job.title && typeof job.title === 'string') {
          return prefix + job.title;
        }
        if (job.file) {
          const cleaned = String(job.file)
            .replace(/\\.mp4$/i, '')
            .replace(/^\\d+\\s*-\\s*/, '')
            .replace(/\\s*\\[[^\\]]+\\]\\s*$/, '')
            .replace(/_+/g, ' ')
            .trim();
          if (cleaned) return prefix + cleaned;
          return String(job.file);
        }
        if (Array.isArray(job.lines)) {
          for (let i = job.lines.length - 1; i >= 0; i -= 1) {
            const line = String(job.lines[i]);
            const dest = line.match(/^\\[download\\]\\s+Destination:\\s+(.+)$/);
            if (dest) {
              const base = dest[1].split(/[\\/]/).pop() || '';
              const cleaned = base
                .replace(/\\.f[0-9a-zA-Z-]+\\.[^.]+$/, '')
                .replace(/\\.[^.]+$/, '')
                .replace(/\\s*\\[[^\\]]+\\]\\s*$/, '')
                .replace(/_+/g, ' ')
                .trim();
              if (cleaned) return cleaned;
            }
          }
          for (const raw of job.lines) {
            const urlMatch = String(raw).match(/^URL:\\s+(https:\\/\\/\\S+)/);
            if (urlMatch) {
              const bv = urlMatch[1].match(/(BV[0-9A-Za-z]+|av\\d+|ep\\d+|ss\\d+)/i);
              if (bv) return 'Bilibili ' + bv[1];
              return urlMatch[1];
            }
          }
        }
        return 'Bilibili video';
      }

      function statusGlyphSvg(status) {
        if (status === 'complete') {
          return '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><polyline points="20 6 9 17 4 12"></polyline></svg>';
        }
        if (status === 'error') {
          return '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><circle cx="12" cy="12" r="9"></circle><line x1="12" y1="8" x2="12" y2="12"></line><line x1="12" y1="16" x2="12.01" y2="16"></line></svg>';
        }
        if (status === 'queued') {
          return '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><circle cx="12" cy="12" r="9"></circle><polyline points="12 7 12 12 15 14"></polyline></svg>';
        }
        return '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M21 15v4a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2v-4"></path><polyline points="7 10 12 15 17 10"></polyline><line x1="12" y1="15" x2="12" y2="3"></line></svg>';
      }

      function formatStatusLabel(status) {
        if (status === 'complete') return 'Ready';
        if (status === 'error') return 'Failed';
        if (status === 'queued') return 'Queued';
        return 'Downloading';
      }

      function normalizeStatus(status) {
        if (status === 'complete' || status === 'error' || status === 'queued') {
          return status;
        }
        return 'running';
      }

      function renderJobs() {
        const items = Array.from(jobs.values());
        let runningCount = 0;
        let queuedCount = 0;
        let completeCount = 0;
        let finishedCount = 0;

        for (const job of items) {
          const st = normalizeStatus(job.status);
          if (st === 'running') runningCount += 1;
          else if (st === 'queued') queuedCount += 1;
          else if (st === 'complete') {
            finishedCount += 1;
            if (job.file) completeCount += 1;
          } else if (st === 'error') {
            finishedCount += 1;
          }
        }

        const summaryParts = [items.length === 1 ? '1 video' : items.length + ' videos'];
        if (runningCount > 0) summaryParts.push(runningCount + ' downloading');
        if (queuedCount > 0) summaryParts.push(queuedCount + ' queued');
        jobsCount.textContent = summaryParts.join(' · ');

        downloadAllBtn.hidden = completeCount < 2;
        if (completeCount >= 2) {
          downloadAllBtn.textContent = 'Download all MP4s (' + completeCount + ')';
        }
        clearFinishedBtn.hidden = finishedCount === 0;
        emptyState.hidden = items.length > 0;

        if (items.length === 0) {
          jobList.innerHTML = '';
          return;
        }

        const html = items.map((job) => {
          const status = normalizeStatus(job.status);
          const safeId = escapeHtml(job.id);
          const safeTitle = escapeHtml(deriveJobTitle(job));
          const safeError = job.error ? escapeHtml(job.error) : '';
          const info = parseProgressInfo(job.lines);
          const isOpen = expandedLogs.has(job.id);
          const safeLogs = Array.isArray(job.lines) && job.lines.length > 0
            ? job.lines.map((line) => escapeHtml(line)).join('\\n')
            : 'Waiting for output…';

          const metaParts = [];
          if (status === 'queued') {
            metaParts.push('<span class="status-text status-queued">Queued</span>');
            metaParts.push('<span class="sep" aria-hidden="true">·</span><span>Waiting for slot</span>');
          } else if (status === 'running') {
            if (info.merging) {
              metaParts.push('<span class="status-text status-running">Merging MP4…</span>');
            } else {
              metaParts.push('<span class="status-text status-running">Downloading</span>');
              if (info.percent !== null) {
                metaParts.push('<span class="sep" aria-hidden="true">·</span><span>' + escapeHtml(info.percent.toFixed(1)) + '%</span>');
              }
              if (info.speed) {
                metaParts.push('<span class="sep" aria-hidden="true">·</span><span>' + escapeHtml(info.speed) + '</span>');
              }
              if (info.eta) {
                metaParts.push('<span class="sep" aria-hidden="true">·</span><span>ETA ' + escapeHtml(info.eta) + '</span>');
              }
            }
          } else if (status === 'complete') {
            metaParts.push('<span class="status-text status-complete">Ready</span>');
            metaParts.push('<span class="sep" aria-hidden="true">·</span><span>MP4</span>');
          } else {
            metaParts.push('<span class="status-text status-error">Failed</span>');
          }
          if (job.playlistTitle) {
            metaParts.push('<span class="sep" aria-hidden="true">·</span><span>' + escapeHtml(job.playlistTitle) + '</span>');
          }

          let progressHtml = '';
          if (status === 'complete') {
            progressHtml = '<div class="progress-track" aria-label="Download complete"><div class="progress-fill complete" style="transform: scaleX(1)"></div></div>';
          } else if (status === 'running') {
            if (info.percent !== null && !info.merging) {
              progressHtml = '<div class="progress-track" aria-label="Download progress ' + escapeHtml(info.percent.toFixed(1)) + '%"><div class="progress-fill" style="transform: scaleX(' + (info.percent / 100).toFixed(4) + ')"></div></div>';
            } else {
              progressHtml = '<div class="progress-track" aria-label="Preparing download"><div class="progress-fill indeterminate"></div></div>';
            }
          }

          const actionHtml = status === 'complete' && job.file
            ? '<div class="job-actions">'
              + '<a class="btn-download" href="/api/files/' + encodeURIComponent(job.id) + '" download>'
              + '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M21 15v4a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2v-4"></path><polyline points="7 10 12 15 17 10"></polyline><line x1="12" y1="15" x2="12" y2="3"></line></svg>'
              + 'Download MP4 to this computer</a>'
              + '</div>'
            : '';

          const errorHtml = safeError
            ? '<div class="job-error">' + safeError + '</div>'
            : '';

          const extraMeta = [];
          if (job.originalTitle && job.originalTitle !== job.title) {
            extraMeta.push('Original: ' + escapeHtml(job.originalTitle));
          }
          if (job.file) {
            extraMeta.push('File: ' + escapeHtml(job.file));
          }
          const extraMetaHtml = extraMeta.length > 0
            ? '<div class="log-meta-id">' + extraMeta.join(' · ') + '</div>'
            : '';

          const detailsHtml = '<details class="log-details" data-details-id="' + safeId + '"' + (isOpen ? ' open' : '') + '>'
            + '<summary>View details</summary>'
            + '<div class="log-meta-id">ID: ' + safeId + '</div>'
            + extraMetaHtml
            + '<pre class="log-box">' + safeLogs + '</pre>'
            + '</details>';

          return '<article class="job-item is-' + status + '" data-job-id="' + safeId + '">'
            + '<div class="job-row">'
            + '<div class="job-glyph status-' + status + '">' + statusGlyphSvg(status) + '</div>'
            + '<div class="job-identity">'
            + '<div class="job-title">' + safeTitle + '</div>'
            + '<div class="job-meta-line">' + metaParts.join('') + '</div>'
            + '</div>'
            + actionHtml
            + '</div>'
            + progressHtml
            + errorHtml
            + detailsHtml
            + '</article>';
        }).join('');

        jobList.innerHTML = html;

        for (const job of items) {
          if (job.status === 'running' && expandedLogs.has(job.id)) {
            const box = jobList.querySelector('[data-job-id="' + CSS.escape(job.id) + '"] .log-box');
            if (box) {
              box.scrollTop = box.scrollHeight;
            }
          }
        }
      }

      function stopPolling(id) {
        const timer = pollTimers.get(id);
        if (timer !== undefined) {
          clearInterval(timer);
          pollTimers.delete(id);
        }
      }

      async function pollJob(id) {
        try {
          const response = await fetch('/api/jobs/' + encodeURIComponent(id), { cache: 'no-store' });
          if (response.status === 404) {
            stopPolling(id);
            jobs.delete(id);
            saveJobIds();
            renderJobs();
            return;
          }
          if (!response.ok) {
            return;
          }
          const data = await response.json();
          jobs.set(id, data);
          renderJobs();

          if (data.status === 'complete' || data.status === 'error') {
            stopPolling(id);
            fetchHealth();
          }
        } catch {
          // Retry on next interval.
        }
      }

      function startPolling(id) {
        stopPolling(id);
        const timer = setInterval(() => pollJob(id), POLL_INTERVAL_MS);
        pollTimers.set(id, timer);
      }

      function prependJobs(newJobs) {
        const nextJobs = new Map();
        for (let i = newJobs.length - 1; i >= 0; i -= 1) {
          const item = newJobs[i];
          if (item && item.id) {
            nextJobs.set(item.id, item);
          }
        }
        for (const [existingId, existingJob] of jobs) {
          if (!nextJobs.has(existingId)) {
            nextJobs.set(existingId, existingJob);
          }
        }
        jobs.clear();
        for (const [k, v] of nextJobs) {
          jobs.set(k, v);
        }
        saveJobIds();
        renderJobs();
        for (const item of newJobs) {
          if (item && (item.status === 'running' || item.status === 'queued')) {
            startPolling(item.id);
          }
        }
      }

      async function fetchHealth() {
        try {
          const response = await fetch('/api/health', { cache: 'no-store' });
          if (!response.ok) {
            throw new Error('Health check returned HTTP ' + response.status);
          }
          const data = await response.json();

          if (data.ytdlp) {
            healthYtdlp.className = 'runtime-item ok';
            healthYtdlp.innerHTML = 'yt-dlp: <strong>' + escapeHtml(data.ytdlp) + '</strong>';
          } else {
            healthYtdlp.className = 'runtime-item missing';
            healthYtdlp.innerHTML = 'yt-dlp: <strong>Unavailable</strong>';
          }

          if (data.ffmpeg) {
            const ffmpegShort = String(data.ffmpeg).replace(/^ffmpeg\\s+version\\s+/i, '');
            healthFfmpeg.className = 'runtime-item ok';
            healthFfmpeg.innerHTML = 'FFmpeg: <strong>' + escapeHtml(ffmpegShort) + '</strong>';
          } else {
            healthFfmpeg.className = 'runtime-item missing';
            healthFfmpeg.innerHTML = 'FFmpeg: <strong>Unavailable</strong>';
          }

          const active = Number.isFinite(Number(data.active)) ? Number(data.active) : 0;
          healthActive.className = 'runtime-item';
          healthActive.innerHTML = 'Active: <strong>' + escapeHtml(active) + '/3</strong>';

          const missing = [];
          if (!data.ytdlp) missing.push('yt-dlp');
          if (!data.ffmpeg) missing.push('FFmpeg');
          if (missing.length > 0) {
            runtimeWarning.textContent = 'Missing server tool(s): ' + missing.join(' and ')
              + '. Downloads require yt-dlp and FFmpeg (included in the Docker image).';
            runtimeWarning.hidden = false;
          } else {
            runtimeWarning.hidden = true;
            runtimeWarning.textContent = '';
          }
        } catch {
          healthYtdlp.className = 'runtime-item missing';
          healthYtdlp.innerHTML = 'yt-dlp: <strong>Error</strong>';
          healthFfmpeg.className = 'runtime-item missing';
          healthFfmpeg.innerHTML = 'FFmpeg: <strong>Error</strong>';
        }
      }

      modeSingleBtn.addEventListener('click', () => setMode('single'));
      modeBatchBtn.addEventListener('click', () => setMode('batch'));
      modePlaylistBtn.addEventListener('click', () => setMode('playlist'));
      urlsInput.addEventListener('input', updateBatchCount);

      downloadAllBtn.addEventListener('click', () => {
        const completed = Array.from(jobs.values())
          .filter((job) => job.status === 'complete' && job.file)
          .sort((a, b) => {
            const ao = Number.isInteger(a.order) ? a.order : Number.MAX_SAFE_INTEGER;
            const bo = Number.isInteger(b.order) ? b.order : Number.MAX_SAFE_INTEGER;
            return ao - bo;
          });
        completed.forEach((job, index) => {
          setTimeout(() => {
            const link = document.createElement('a');
            link.href = '/api/files/' + encodeURIComponent(job.id);
            link.download = '';
            link.style.display = 'none';
            document.body.appendChild(link);
            link.click();
            document.body.removeChild(link);
          }, index * 350);
        });
      });

      jobList.addEventListener('toggle', (event) => {
        const target = event.target;
        if (!(target instanceof HTMLDetailsElement)) return;
        const detailsId = target.getAttribute('data-details-id');
        if (!detailsId) return;
        if (target.open) {
          expandedLogs.add(detailsId);
        } else {
          expandedLogs.delete(detailsId);
        }
      }, true);

      clearFinishedBtn.addEventListener('click', () => {
        for (const [id, job] of Array.from(jobs.entries())) {
          if (job.status === 'complete' || job.status === 'error') {
            stopPolling(id);
            jobs.delete(id);
            expandedLogs.delete(id);
          }
        }
        saveJobIds();
        renderJobs();
      });

      form.addEventListener('submit', async (event) => {
        event.preventDefault();
        showError('');
        showWarning('');
        showInfo('');

        const quality = qualitySelect.value;
        const codec = codecSelect.value;

        if (mode === 'playlist') {
          const url = playlistUrlInput.value.trim();
          const limit = Number.parseInt(playlistLimitSelect.value, 10) || 30;
          if (!url) {
            showError('Please paste an HTTPS Bilibili playlist, series, channel, or multi-part URL.');
            playlistUrlInput.focus();
            return;
          }

          submitBtn.disabled = true;
          submitBtn.textContent = 'Reading list…';

          try {
            const response = await fetch('/api/download/playlist', {
              method: 'POST',
              headers: { 'Content-Type': 'application/json' },
              body: JSON.stringify({ url, quality, codec, limit }),
            });

            const data = await response.json().catch(() => ({}));
            if (!response.ok) {
              showError(data.error || 'Unable to read this playlist or list.');
              return;
            }

            if (Array.isArray(data.jobs) && data.jobs.length > 0) {
              prependJobs(data.jobs);
              playlistUrlInput.value = '';
              const label = data.playlistTitle ? ' from "' + data.playlistTitle + '"' : '';
              showInfo('Added ' + data.jobs.length + (data.jobs.length === 1 ? ' video' : ' videos') + label + ' to the queue.');
            }

            if (data.truncated || data.skipped > 0) {
              const notes = [];
              if (data.truncated) {
                notes.push('list capped at ' + limit + ' videos (found ' + data.totalFound + ')');
              }
              if (data.skipped > 0) {
                notes.push('skipped ' + data.skipped + ' unavailable item(s)');
              }
              showWarning('Note: ' + notes.join(' · ') + '.');
            }

            fetchHealth();
          } catch {
            showError('Network error while reading the playlist.');
          } finally {
            submitBtn.disabled = false;
            updateSubmitLabel();
          }
          return;
        }

        if (mode === 'batch') {
          const urls = parseBatchUrls(urlsInput.value);
          if (urls.length === 0) {
            showError('Please paste at least one HTTPS Bilibili video URL (one per line).');
            urlsInput.focus();
            return;
          }
          if (urls.length > MAX_BATCH_URLS) {
            showError('Too many URLs. Please submit up to ' + MAX_BATCH_URLS + ' links per batch.');
            urlsInput.focus();
            return;
          }

          submitBtn.disabled = true;
          submitBtn.textContent = 'Starting…';

          try {
            const response = await fetch('/api/download/batch', {
              method: 'POST',
              headers: { 'Content-Type': 'application/json' },
              body: JSON.stringify({ urls, quality, codec }),
            });

            const data = await response.json().catch(() => ({}));
            if (!response.ok) {
              const details = Array.isArray(data.rejected) && data.rejected.length > 0
                ? ' (' + data.rejected.map((r) => r.error).slice(0, 3).join('; ') + ')'
                : '';
              showError((data.error || 'Unable to start batch download.') + details);
              return;
            }

            if (Array.isArray(data.jobs) && data.jobs.length > 0) {
              prependJobs(data.jobs);
              urlsInput.value = '';
              updateBatchCount();
            }

            if (Array.isArray(data.rejected) && data.rejected.length > 0) {
              const summary = data.rejected
                .slice(0, 5)
                .map((item) => item.url + ' (' + item.error + ')')
                .join(' · ');
              showWarning('Skipped ' + data.rejected.length + ' invalid link(s): ' + summary);
            }

            fetchHealth();
          } catch {
            showError('Network error while contacting the server.');
          } finally {
            submitBtn.disabled = false;
            updateSubmitLabel();
          }
          return;
        }

        const url = urlInput.value.trim();
        if (!url) {
          showError('Please paste an HTTPS Bilibili video URL.');
          urlInput.focus();
          return;
        }

        submitBtn.disabled = true;
        submitBtn.textContent = 'Starting…';

        try {
          const response = await fetch('/api/download', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ url, quality, codec }),
          });

          const data = await response.json().catch(() => ({}));
          if (!response.ok) {
            showError(data.error || 'Unable to start download.');
            return;
          }

          prependJobs([data]);
          urlInput.value = '';
          fetchHealth();
        } catch {
          showError('Network error while contacting the server.');
        } finally {
          submitBtn.disabled = false;
          updateSubmitLabel();
        }
      });

      refreshHealthBtn.addEventListener('click', () => fetchHealth());

      async function restoreJobs() {
        const savedIds = loadSavedJobIds();
        for (const id of savedIds) {
          try {
            const response = await fetch('/api/jobs/' + encodeURIComponent(id), { cache: 'no-store' });
            if (!response.ok) continue;
            const data = await response.json();
            jobs.set(data.id, data);
            if (data.status === 'running' || data.status === 'queued') {
              startPolling(data.id);
            }
          } catch {
            // Ignore transient failures.
          }
        }
        saveJobIds();
        renderJobs();
      }

      const installAppBtn = document.getElementById('install-app-btn');
      let deferredInstallPrompt = null;

      window.addEventListener('beforeinstallprompt', (event) => {
        event.preventDefault();
        deferredInstallPrompt = event;
        if (installAppBtn) {
          installAppBtn.hidden = false;
        }
      });

      window.addEventListener('appinstalled', () => {
        deferredInstallPrompt = null;
        if (installAppBtn) {
          installAppBtn.hidden = true;
        }
      });

      if (installAppBtn) {
        installAppBtn.addEventListener('click', async () => {
          if (!deferredInstallPrompt) return;
          deferredInstallPrompt.prompt();
          await deferredInstallPrompt.userChoice.catch(() => null);
          deferredInstallPrompt = null;
          installAppBtn.hidden = true;
        });
      }

      fetchHealth();
      restoreJobs();
      setInterval(fetchHealth, 10000);
    })();
  </script>
</body>
</html>
`;

const server = http.createServer(async (req, res) => {
  const method = req.method || 'GET';
  let pathname = '/';
  try {
    const parsedUrl = new URL(req.url || '/', `http://${req.headers.host || 'localhost'}`);
    pathname = parsedUrl.pathname;
  } catch {
    sendJson(res, 400, { error: 'Malformed request URL.' });
    return;
  }

  // Serve allowlisted static icons & manifest before Basic Auth so browsers/OS can pin the icon reliably.
  const staticAsset = PUBLIC_ASSETS.get(pathname);
  if (staticAsset && (method === 'GET' || method === 'HEAD')) {
    const filePath = path.join(PUBLIC_DIR, staticAsset.file);
    try {
      const content = fs.readFileSync(filePath);
      res.writeHead(200, {
        ...BASE_SECURITY_HEADERS,
        'Content-Type': staticAsset.type,
        'Cache-Control': 'public, max-age=86400',
        'Content-Length': content.length,
      });
      res.end(method === 'HEAD' ? undefined : content);
    } catch {
      res.writeHead(404, {
        ...BASE_SECURITY_HEADERS,
        'Content-Type': 'text/plain; charset=utf-8',
      });
      res.end('Not found');
    }
    return;
  }

  // Health endpoint stays accessible for Render health checks even when Basic Auth is enabled.
  if (pathname === '/api/health' && (method === 'GET' || method === 'HEAD')) {
    sendJson(res, 200, {
      ready: true,
      ytdlp: toolVersions.ytdlp,
      ffmpeg: toolVersions.ffmpeg,
      active: countActiveJobs(),
    });
    return;
  }

  const isApi = pathname.startsWith('/api/');
  if (!checkBasicAuth(req)) {
    sendUnauthorized(res, isApi);
    return;
  }

  if (pathname === '/' && (method === 'GET' || method === 'HEAD')) {
    res.writeHead(200, {
      ...BASE_SECURITY_HEADERS,
      'Content-Security-Policy': HTML_CSP,
      'Content-Type': 'text/html; charset=utf-8',
      'Cache-Control': 'no-store',
      'Content-Length': Buffer.byteLength(HTML_PAGE),
    });
    res.end(method === 'HEAD' ? undefined : HTML_PAGE);
    return;
  }

  if (pathname === '/api/download/batch' && method === 'POST') {
    let body;
    try {
      body = await readJsonBody(req);
    } catch (err) {
      const status = err && typeof err.statusCode === 'number' ? err.statusCode : 400;
      sendJson(res, status, { error: err instanceof Error ? err.message : 'Invalid request.' });
      return;
    }

    const qualityCheck = validateQuality(body.quality);
    if (!qualityCheck.ok) {
      sendJson(res, 400, { error: qualityCheck.error });
      return;
    }

    const codecCheck = validateCodec(body.codec);
    if (!codecCheck.ok) {
      sendJson(res, 400, { error: codecCheck.error });
      return;
    }

    if (!Array.isArray(body.urls) || body.urls.length === 0) {
      sendJson(res, 400, { error: 'Provide a non-empty array of HTTPS Bilibili URLs.' });
      return;
    }

    if (body.urls.length > MAX_BATCH_URLS) {
      sendJson(res, 400, { error: `Maximum of ${MAX_BATCH_URLS} URLs per batch.` });
      return;
    }

    if (!toolVersions.ytdlp) {
      sendJson(res, 503, { error: 'yt-dlp is not installed or unavailable on this server.' });
      return;
    }

    const seen = new Set();
    const validUrls = [];
    const rejected = [];

    for (const rawEntry of body.urls) {
      const urlCheck = validateBilibiliUrl(rawEntry);
      if (!urlCheck.ok) {
        rejected.push({
          url: typeof rawEntry === 'string' ? rawEntry.trim().slice(0, 120) : '',
          error: urlCheck.error,
        });
        continue;
      }
      if (seen.has(urlCheck.url)) {
        continue;
      }
      seen.add(urlCheck.url);
      validUrls.push(urlCheck.url);
    }

    if (validUrls.length === 0) {
      sendJson(res, 400, {
        error: 'No valid HTTPS Bilibili URLs found in the batch.',
        rejected,
      });
      return;
    }

    if (countQueuedJobs() + validUrls.length > MAX_QUEUED_JOBS) {
      sendJson(res, 429, {
        error: `Download queue is full (maximum ${MAX_QUEUED_JOBS} queued jobs). Wait for active downloads to finish.`,
      });
      return;
    }

    const batchPad = Math.max(2, String(validUrls.length).length);
    const created = validUrls.map((url, index) => enqueueOrStartJob(
      url,
      qualityCheck.quality,
      codecCheck.codec,
      { order: index + 1, orderPad: batchPad }
    ));
    sendJson(res, 202, {
      jobs: created.map(serializeJob),
      rejected,
    });
    return;
  }

  if (pathname === '/api/download/playlist' && method === 'POST') {
    let body;
    try {
      body = await readJsonBody(req);
    } catch (err) {
      const status = err && typeof err.statusCode === 'number' ? err.statusCode : 400;
      sendJson(res, status, { error: err instanceof Error ? err.message : 'Invalid request.' });
      return;
    }

    const urlCheck = validatePlaylistUrl(body.url);
    if (!urlCheck.ok) {
      sendJson(res, 400, { error: urlCheck.error });
      return;
    }

    const qualityCheck = validateQuality(body.quality);
    if (!qualityCheck.ok) {
      sendJson(res, 400, { error: qualityCheck.error });
      return;
    }

    const codecCheck = validateCodec(body.codec);
    if (!codecCheck.ok) {
      sendJson(res, 400, { error: codecCheck.error });
      return;
    }

    const limitCheck = validatePlaylistLimit(body.limit);
    if (!limitCheck.ok) {
      sendJson(res, 400, { error: limitCheck.error });
      return;
    }

    if (!toolVersions.ytdlp) {
      sendJson(res, 503, { error: 'yt-dlp is not installed or unavailable on this server.' });
      return;
    }

    let extracted;
    try {
      extracted = await extractPlaylistEntries(urlCheck.url, limitCheck.limit);
    } catch (err) {
      const status = err && typeof err.statusCode === 'number' ? err.statusCode : 502;
      sendJson(res, status, { error: err instanceof Error ? err.message : 'Failed to read playlist.' });
      return;
    }

    if (countQueuedJobs() + extracted.items.length > MAX_QUEUED_JOBS) {
      sendJson(res, 429, {
        error: `Download queue is full (maximum ${MAX_QUEUED_JOBS} queued jobs). Lower "Max videos" or wait for active downloads to finish.`,
      });
      return;
    }

    const maxOrder = extracted.items.reduce((acc, item, idx) => {
      const n = Number.isInteger(item.order) && item.order >= 1 ? item.order : idx + 1;
      return Math.max(acc, n);
    }, extracted.items.length);
    const playlistPad = Math.max(2, String(maxOrder).length);

    const created = extracted.items.map((item, idx) => enqueueOrStartJob(
      item.url,
      qualityCheck.quality,
      codecCheck.codec,
      {
        title: item.title,
        playlistTitle: extracted.playlistTitle,
        order: Number.isInteger(item.order) && item.order >= 1 ? item.order : idx + 1,
        orderPad: playlistPad,
      }
    ));

    sendJson(res, 202, {
      playlistTitle: extracted.playlistTitle,
      totalFound: extracted.totalFound,
      truncated: extracted.truncated,
      skipped: extracted.skipped,
      jobs: created.map(serializeJob),
    });
    return;
  }

  if (pathname === '/api/download' && method === 'POST') {
    let body;
    try {
      body = await readJsonBody(req);
    } catch (err) {
      const status = err && typeof err.statusCode === 'number' ? err.statusCode : 400;
      sendJson(res, status, { error: err instanceof Error ? err.message : 'Invalid request.' });
      return;
    }

    const urlCheck = validateBilibiliUrl(body.url);
    if (!urlCheck.ok) {
      sendJson(res, 400, { error: urlCheck.error });
      return;
    }

    const qualityCheck = validateQuality(body.quality);
    if (!qualityCheck.ok) {
      sendJson(res, 400, { error: qualityCheck.error });
      return;
    }

    const codecCheck = validateCodec(body.codec);
    if (!codecCheck.ok) {
      sendJson(res, 400, { error: codecCheck.error });
      return;
    }

    if (!toolVersions.ytdlp) {
      sendJson(res, 503, { error: 'yt-dlp is not installed or unavailable on this server.' });
      return;
    }

    if (countActiveJobs() >= MAX_CONCURRENT_JOBS) {
      sendJson(res, 429, {
        error: `Maximum of ${MAX_CONCURRENT_JOBS} simultaneous downloads reached. Wait for a job to finish.`,
      });
      return;
    }

    const singleOrder = nextSingleOrder();
    const job = startDownloadJob(urlCheck.url, qualityCheck.quality, codecCheck.codec, {
      order: singleOrder,
      orderPad: Math.max(2, String(singleOrder).length),
    });
    sendJson(res, 202, serializeJob(job));
    return;
  }

  if (pathname.startsWith('/api/jobs/') && (method === 'GET' || method === 'HEAD')) {
    const rawId = pathname.slice('/api/jobs/'.length);
    if (!UUID_RE.test(rawId)) {
      sendJson(res, 400, { error: 'Invalid job ID.' });
      return;
    }

    const job = jobs.get(rawId);
    if (!job) {
      sendJson(res, 404, { error: 'Job not found.' });
      return;
    }

    sendJson(res, 200, serializeJob(job));
    return;
  }

  if (pathname.startsWith('/api/files/') && (method === 'GET' || method === 'HEAD')) {
    const rawId = pathname.slice('/api/files/'.length);
    handleFileDownload(req, res, rawId);
    return;
  }

  if (isApi) {
    sendJson(res, 404, { error: 'API route not found.' });
    return;
  }

  res.writeHead(404, {
    ...BASE_SECURITY_HEADERS,
    'Content-Type': 'text/plain; charset=utf-8',
    'Cache-Control': 'no-store',
  });
  res.end('Not found');
});

async function start() {
  await detectToolVersions();

  server.listen(PORT, HOST, () => {
    console.log(`BiliVault listening on http://${HOST}:${PORT}`);
    console.log(`Download directory: ${REAL_DOWNLOAD_DIR}`);
    console.log(`Basic Auth: ${AUTH_ENABLED ? 'enabled' : 'disabled'}`);
    console.log(`yt-dlp: ${toolVersions.ytdlp ?? 'not found'}`);
    console.log(`ffmpeg: ${toolVersions.ffmpeg ?? 'not found'}`);
  });
}

start();

for (const signal of ['SIGINT', 'SIGTERM']) {
  process.on(signal, () => {
    server.close(() => process.exit(0));
    setTimeout(() => process.exit(1), 5000).unref();
  });
}
