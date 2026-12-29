const BILIBILI_UA =
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36';

const COOKIE_TTL_MS = 6 * 60 * 60 * 1000; // 6 hours
const MIN_API_GAP_MS = 750; // Pace Bilibili API calls to reduce datacenter HTTP 412 triggers

interface CachedBilibiliCookies {
  header: string;
  fetchedAtMs: number;
}

let cachedCookies: CachedBilibiliCookies | null = null;
let inflightCookiePromise: Promise<string> | null = null;
let nextAllowedApiCallMs = 0;

function readEnvCookie(): string | null {
  const raw = (process.env.BILIBILI_COOKIE || '').trim();
  if (raw) return raw;
  const sess = (process.env.BILIBILI_SESSDATA || '').trim();
  if (sess) return sess.includes('SESSDATA=') ? sess : `SESSDATA=${sess}`;
  return null;
}

function sleepAbortable(ms: number, signal?: AbortSignal): Promise<void> {
  if (ms <= 0) return Promise.resolve();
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

function combineSignal(signal: AbortSignal | undefined, timeoutMs: number): AbortSignal {
  const timeoutSig = AbortSignal.timeout(timeoutMs);
  return signal ? AbortSignal.any([signal, timeoutSig]) : timeoutSig;
}

async function paceBilibiliApiCall(signal?: AbortSignal): Promise<void> {
  const now = Date.now();
  const jitter = Math.floor(Math.random() * 250);
  const scheduled = Math.max(now, nextAllowedApiCallMs);
  nextAllowedApiCallMs = scheduled + MIN_API_GAP_MS + jitter;
  const waitMs = scheduled - now;
  if (waitMs > 0) {
    await sleepAbortable(waitMs, signal);
  }
}

export function buildBilibiliBrowserHeaders(
  referer = 'https://www.bilibili.com/',
  cookieHeader?: string,
): Record<string, string> {
  const headers: Record<string, string> = {
    'User-Agent': BILIBILI_UA,
    Accept: 'application/json, text/plain, */*',
    'Accept-Language': 'zh-CN,zh;q=0.9,en-US;q=0.8,en;q=0.7',
    Origin: 'https://www.bilibili.com',
    Referer: referer,
    'Sec-Ch-Ua': '"Google Chrome";v="131", "Chromium";v="131", "Not_A Brand";v="24"',
    'Sec-Ch-Ua-Mobile': '?0',
    'Sec-Ch-Ua-Platform': '"Windows"',
    'Sec-Fetch-Dest': 'empty',
    'Sec-Fetch-Mode': 'cors',
    'Sec-Fetch-Site': 'same-site',
  };
  if (cookieHeader && cookieHeader.trim().length > 0) {
    headers.Cookie = cookieHeader.trim();
  }
  return headers;
}

/**
 * Fetches anonymous buvid3/buvid4 fingerprint cookies from Bilibili's SPI endpoint
 * (or merges optional BILIBILI_COOKIE/BILIBILI_SESSDATA env vars) so cloud/Render IPs
 * avoid immediate HTTP 412 rejections on /x/web-interface/view and /x/player/playurl.
 */
export async function getBilibiliCookieHeader(
  signal?: AbortSignal,
  forceRefresh = false,
): Promise<string> {
  const envCookie = readEnvCookie();
  if (!forceRefresh && cachedCookies && Date.now() - cachedCookies.fetchedAtMs < COOKIE_TTL_MS) {
    return mergeCookies(envCookie, cachedCookies.header);
  }
  if (!forceRefresh && inflightCookiePromise) {
    const anon = await inflightCookiePromise;
    return mergeCookies(envCookie, anon);
  }

  inflightCookiePromise = (async () => {
    const parts: string[] = [];
    try {
      const spiRes = await fetch('https://api.bilibili.com/x/frontend/finger/spi', {
        method: 'GET',
        headers: buildBilibiliBrowserHeaders('https://www.bilibili.com/'),
        signal: combineSignal(signal, 10_000),
      });
      if (spiRes.ok) {
        const payload = (await spiRes.json()) as {
          code?: number;
          data?: { b_3?: string; b_4?: string };
        };
        if (payload.code === 0 && payload.data) {
          if (payload.data.b_3) parts.push(`buvid3=${payload.data.b_3}`);
          if (payload.data.b_4) parts.push(`buvid4=${payload.data.b_4}`);
        }
      }
    } catch {
      // Fallback: continue without SPI cookie if blocked transiently
    }

    // Grab any extra session cookies (e.g. b_nut) from the homepage when SPI alone returned nothing.
    if (parts.length === 0) {
      try {
        const homeRes = await fetch('https://www.bilibili.com/', {
          method: 'GET',
          headers: {
            'User-Agent': BILIBILI_UA,
            Accept: 'text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8',
            'Accept-Language': 'zh-CN,zh;q=0.9,en;q=0.8',
          },
          signal: combineSignal(signal, 10_000),
        });
        const setCookies =
          typeof homeRes.headers.getSetCookie === 'function' ? homeRes.headers.getSetCookie() : [];
        for (const sc of setCookies) {
          const kv = sc.split(';')[0]?.trim();
          if (kv && /^(buvid3|buvid4|b_nut|_uuid)=/i.test(kv)) {
            parts.push(kv);
          }
        }
        await homeRes.body?.cancel().catch(() => {});
      } catch {
        // ignore fallback failure
      }
    }

    const header = parts.join('; ');
    if (header) {
      cachedCookies = { header, fetchedAtMs: Date.now() };
    }
    return header;
  })();

  try {
    const anon = await inflightCookiePromise;
    return mergeCookies(envCookie, anon);
  } finally {
    inflightCookiePromise = null;
  }
}

function mergeCookies(envCookie: string | null, anonCookie: string): string {
  const map = new Map<string, string>();
  for (const source of [anonCookie, envCookie || '']) {
    for (const pair of source.split(';')) {
      const idx = pair.indexOf('=');
      if (idx <= 0) continue;
      const k = pair.slice(0, idx).trim();
      const v = pair.slice(idx + 1).trim();
      if (k && v) map.set(k, v);
    }
  }
  return Array.from(map.entries())
    .map(([k, v]) => `${k}=${v}`)
    .join('; ');
}

export function clearBilibiliCookieCache(): void {
  cachedCookies = null;
}

export async function fetchBilibiliJson(
  url: string,
  referer: string,
  signal?: AbortSignal,
  timeoutMs = 15_000,
): Promise<{ status: number; ok: boolean; data: Record<string, unknown> | null }> {
  await paceBilibiliApiCall(signal);
  let cookieHeader = await getBilibiliCookieHeader(signal, false);

  for (let attempt = 0; attempt < 2; attempt += 1) {
    const res = await fetch(url, {
      method: 'GET',
      headers: buildBilibiliBrowserHeaders(referer, cookieHeader),
      signal: combineSignal(signal, timeoutMs),
    });

    if (res.status === 412 && attempt === 0) {
      await res.body?.cancel().catch(() => {});
      clearBilibiliCookieCache();
      await sleepAbortable(1200 + Math.floor(Math.random() * 600), signal);
      cookieHeader = await getBilibiliCookieHeader(signal, true);
      continue;
    }

    if (!res.ok) {
      await res.body?.cancel().catch(() => {});
      return { status: res.status, ok: false, data: null };
    }

    const text = await res.text();
    if (text.length > 6 * 1024 * 1024) {
      throw new Error('Respuesta JSON de Bilibili demasiado grande.');
    }
    const data = JSON.parse(text) as Record<string, unknown>;
    const code = Number(data.code);
    if (code === -412 && attempt === 0) {
      clearBilibiliCookieCache();
      await sleepAbortable(1200 + Math.floor(Math.random() * 600), signal);
      cookieHeader = await getBilibiliCookieHeader(signal, true);
      continue;
    }
    return { status: res.status, ok: true, data };
  }

  return { status: 412, ok: false, data: null };
}

function extractCidFromHtml(html: string, partNum: number): number | null {
  // Prefer pages array match inside window.__INITIAL_STATE__
  const pagesMatch = html.match(/"pages"\s*:\s*(\[[\s\S]*?\])\s*,\s*"(?:subtitle|ugc_season|honor_reply|desc|staff)/);
  if (pagesMatch) {
    try {
      const pages = JSON.parse(pagesMatch[1]) as Array<{ page?: number; cid?: number }>;
      const match = pages.find((p) => Number(p.page) === partNum) || pages[0];
      if (match?.cid && Number.isFinite(Number(match.cid))) {
        return Number(match.cid);
      }
    } catch {
      // fall through to simpler regex
    }
  }
  const directCid = html.match(/"videoData"\s*:\s*\{[\s\S]{0,1200}?"cid"\s*:\s*(\d{5,14})/);
  if (directCid) return Number(directCid[1]);
  const fallbackCid = html.match(/"cid"\s*:\s*(\d{5,14})/);
  return fallbackCid ? Number(fallbackCid[1]) : null;
}

/**
 * Resolves a Bilibili video's CID using a 4-tier anti-412 fallback chain:
 *  1. /x/web-interface/view (with buvid3/buvid4 cookies + 1 refresh retry on 412)
 *  2. /x/player/pagelist (lighter endpoint that often bypasses /view HTTP 412)
 *  3. /x/web-interface/wbi/view
 *  4. HTML video page (__INITIAL_STATE__)
 */
export async function resolveBilibiliCid(
  bvid: string,
  partNum: number,
  signal?: AbortSignal,
): Promise<{ cid: number; source: 'view' | 'pagelist' | 'wbi_view' | 'html' }> {
  const referer = `https://www.bilibili.com/video/${bvid}/`;
  let sawAntiBot = false;
  let lastErrorMsg = '';

  const endpoints: Array<{ source: 'view' | 'pagelist' | 'wbi_view'; url: string }> = [
    { source: 'view', url: `https://api.bilibili.com/x/web-interface/view?bvid=${encodeURIComponent(bvid)}` },
    { source: 'pagelist', url: `https://api.bilibili.com/x/player/pagelist?bvid=${encodeURIComponent(bvid)}` },
    { source: 'wbi_view', url: `https://api.bilibili.com/x/web-interface/wbi/view?bvid=${encodeURIComponent(bvid)}` },
  ];

  for (const ep of endpoints) {
    if (signal?.aborted) {
      const err = new Error('Operación cancelada.');
      err.name = 'AbortError';
      throw err;
    }
    try {
      const res = await fetchBilibiliJson(ep.url, referer, signal, 14_000);
      if (!res.ok) {
        if (res.status === 412 || res.status === 403 || res.status === 429) {
          sawAntiBot = true;
        }
        lastErrorMsg = `Bilibili /${ep.source === 'view' ? 'view' : ep.source} respondió HTTP ${res.status}.`;
        continue;
      }
      const payload = res.data || {};
      const code = Number(payload.code);
      if (code === -412) {
        sawAntiBot = true;
        lastErrorMsg = `Bilibili /${ep.source} rechazado por anti-bot (código -412).`;
        continue;
      }
      if (code !== 0 || !payload.data) {
        lastErrorMsg = `No se pudo resolver ${bvid} (${String(payload.message || `código ${code}`)}).`;
        // Genuine deleted/private video (-404 / -403 / 62002) should not keep hammering fallbacks
        if (code === -404 || code === 62002) break;
        continue;
      }

      if (ep.source === 'pagelist' && Array.isArray(payload.data)) {
        const list = payload.data as Array<{ page?: number; cid?: number }>;
        const match = list.find((p) => Number(p.page) === partNum) || list[0];
        if (match?.cid) {
          return { cid: Number(match.cid), source: 'pagelist' };
        }
      } else if (typeof payload.data === 'object') {
        const dataObj = payload.data as { cid?: number; pages?: Array<{ page?: number; cid?: number }> };
        const pageEntry = dataObj.pages?.find((p) => Number(p.page) === partNum);
        const cid = pageEntry?.cid || dataObj.cid;
        if (cid) {
          return { cid: Number(cid), source: ep.source };
        }
      }
    } catch (err) {
      if (err instanceof Error && err.name === 'AbortError') throw err;
      lastErrorMsg = err instanceof Error ? err.message : String(err);
    }
  }

  // Tier 4: Scrape HTML page (__INITIAL_STATE__)
  try {
    await paceBilibiliApiCall(signal);
    const cookieHeader = await getBilibiliCookieHeader(signal, false);
    const htmlRes = await fetch(referer, {
      method: 'GET',
      headers: {
        'User-Agent': BILIBILI_UA,
        Accept: 'text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8',
        'Accept-Language': 'zh-CN,zh;q=0.9,en;q=0.8',
        ...(cookieHeader ? { Cookie: cookieHeader } : {}),
      },
      signal: combineSignal(signal, 14_000),
    });
    if (htmlRes.ok) {
      const html = await htmlRes.text();
      const cid = extractCidFromHtml(html, partNum);
      if (cid) {
        return { cid, source: 'html' };
      }
    } else if (htmlRes.status === 412 || htmlRes.status === 403 || htmlRes.status === 429) {
      sawAntiBot = true;
      lastErrorMsg = `Bilibili /view y página web respondieron HTTP ${htmlRes.status}.`;
    }
  } catch (err) {
    if (err instanceof Error && err.name === 'AbortError') throw err;
  }

  const finalErr = new Error(
    lastErrorMsg || `No se pudo resolver CID para ${bvid} (parte ${partNum}).`,
  ) as Error & { statusCode?: number };
  if (sawAntiBot) finalErr.statusCode = 412;
  throw finalErr;
}

/**
 * Resolves playable MP4 URLs from Bilibili using cookies + fallback to /wbi/playurl on HTTP 412.
 */
export async function resolveBilibiliPlayUrl(
  bvid: string,
  cid: number,
  signal?: AbortSignal,
): Promise<{ urls: string[]; size: number }> {
  const referer = `https://www.bilibili.com/video/${bvid}/`;
  const endpoints = [
    'https://api.bilibili.com/x/player/playurl',
    'https://api.bilibili.com/x/player/wbi/playurl',
  ];
  let sawAntiBot = false;
  let lastErrorMsg = '';

  for (const base of endpoints) {
    const playUrl = new URL(base);
    playUrl.searchParams.set('bvid', bvid);
    playUrl.searchParams.set('cid', String(cid));
    playUrl.searchParams.set('qn', '80');
    playUrl.searchParams.set('fnval', '1');
    playUrl.searchParams.set('platform', 'html5');
    playUrl.searchParams.set('high_quality', '1');

    const res = await fetchBilibiliJson(playUrl.toString(), referer, signal, 15_000);
    if (!res.ok) {
      if (res.status === 412 || res.status === 403 || res.status === 429) {
        sawAntiBot = true;
      }
      lastErrorMsg = `Bilibili /playurl respondió HTTP ${res.status}.`;
      continue;
    }
    const payload = res.data as {
      code?: number;
      message?: string;
      data?: { durl?: Array<{ url?: string; backup_url?: string[]; size?: number }> };
    };
    if (payload.code === -412) {
      sawAntiBot = true;
      lastErrorMsg = `Bilibili /playurl rechazado por anti-bot (HTTP 412 / código -412) para ${bvid}: ${payload.message || 'anti-bot'}.`;
      continue;
    }
    if (payload.code !== 0 || !payload.data?.durl?.length) {
      lastErrorMsg = `No hay stream MP4 público disponible para ${bvid}: ${payload.message || `código ${payload.code}`}.`;
      continue;
    }

    const first = payload.data.durl[0];
    const baseCandidates = [first.url, ...(Array.isArray(first.backup_url) ? first.backup_url : [])].filter(
      (u): u is string => typeof u === 'string' && /^https?:\/\//i.test(u),
    );
    if (baseCandidates.length > 0) {
      return { urls: baseCandidates, size: Number(first.size || 0) };
    }
  }

  const err = new Error(lastErrorMsg || `Bilibili no devolvió URL de descarga directa para ${bvid}.`) as Error & {
    statusCode?: number;
  };
  if (sawAntiBot) err.statusCode = 412;
  throw err;
}
