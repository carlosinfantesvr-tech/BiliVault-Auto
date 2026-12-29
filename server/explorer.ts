import { spawn } from 'node:child_process';
import crypto from 'node:crypto';
import {
  BLUEPRINT_LIMITS,
  canonicalizeSourceUrl,
  clampText,
  type DiscoveredVideoCandidate,
  type SourceType,
} from '../src/shared/catalog.ts';
import { fetchBilibiliJson } from './bilibiliSession.ts';
import { validateSafeExternalUrl, probeBinaryVersion } from './security.ts';

const BILIBILI_HEADERS = {
  'User-Agent':
    'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36',
  Accept: 'application/json',
};

const BILIBILI_ALLOWED_HOSTS = new Set([
  'bilibili.com',
  'www.bilibili.com',
  'm.bilibili.com',
  'space.bilibili.com',
  'b23.tv',
]);

export interface ExploreResult {
  sourceType: SourceType;
  sourceTitle: string;
  totalReported: number;
  pagesScanned: number;
  duplicatesSkipped: number;
  items: DiscoveredVideoCandidate[];
  warnings: string[];
  notes: string[];
}

function makeFallbackExternalId(canonicalUrl: string): string {
  const bvidMatch = canonicalUrl.match(/(BV[0-9A-Za-z]+|av\d+)/i);
  const partMatch = canonicalUrl.match(/[?&]p=(\d+)/i);
  if (bvidMatch) {
    return partMatch && Number(partMatch[1]) > 1
      ? `${bvidMatch[1]}_p${partMatch[1]}`
      : bvidMatch[1];
  }
  const hash = crypto.createHash('sha256').update(canonicalUrl).digest('hex').slice(0, 12);
  return `url_${hash}`;
}

async function fetchJsonSafe(url: string, referer?: string, headersExtra?: Record<string, string>) {
  if (/^https:\/\/api\.bilibili\.com\//i.test(url) && !headersExtra) {
    const res = await fetchBilibiliJson(url, referer || 'https://www.bilibili.com/', undefined, 12_000);
    if (!res.ok || !res.data) {
      const err = new Error(`HTTP ${res.status} al consultar origen.`) as Error & { statusCode?: number };
      err.statusCode = res.status;
      throw err;
    }
    return res.data;
  }
  const headers: Record<string, string> = {
    ...BILIBILI_HEADERS,
    ...(referer ? { Referer: referer } : {}),
    ...(headersExtra || {}),
  };
  const res = await fetch(url, {
    method: 'GET',
    headers,
    signal: AbortSignal.timeout(12_000),
  });
  if (!res.ok) {
    const err = new Error(`HTTP ${res.status} al consultar origen.`) as Error & { statusCode?: number };
    err.statusCode = res.status;
    throw err;
  }
  const text = await res.text();
  if (text.length > 6 * 1024 * 1024) {
    throw new Error('Respuesta JSON demasiado grande.');
  }
  return JSON.parse(text) as Record<string, unknown>;
}

function parseBilibiliListTarget(rawUrl: string): {
  kind: 'season' | 'series' | 'favlist' | 'space' | 'video' | 'unknown';
  mid?: string;
  listId?: string;
  bvid?: string;
} {
  const parsed = new URL(rawUrl);
  const host = parsed.hostname.toLowerCase();
  const cleanPath = parsed.pathname.replace(/^\/[a-z]{2}(?:-[a-z0-9]{2,4})?\//i, '/');

  if (host === 'space.bilibili.com') {
    const listsMatch = cleanPath.match(/^\/(\d+)\/lists\/(\d+)\/?$/i);
    if (listsMatch) {
      const t = (parsed.searchParams.get('type') || '').toLowerCase();
      return {
        kind: t === 'series' ? 'series' : 'season',
        mid: listsMatch[1],
        listId: listsMatch[2],
      };
    }
    const collectionMatch = cleanPath.match(/^\/(\d+)\/channel\/collectiondetail\/?$/i);
    if (collectionMatch && /^\d+$/.test(parsed.searchParams.get('sid') || '')) {
      return {
        kind: 'season',
        mid: collectionMatch[1],
        listId: parsed.searchParams.get('sid')!,
      };
    }
    const seriesMatch = cleanPath.match(/^\/(\d+)\/channel\/seriesdetail\/?$/i);
    if (seriesMatch && /^\d+$/.test(parsed.searchParams.get('sid') || '')) {
      return {
        kind: 'series',
        mid: seriesMatch[1],
        listId: parsed.searchParams.get('sid')!,
      };
    }
    const favMatch = cleanPath.match(/^\/(\d+)\/favlist\/?$/i);
    if (favMatch && /^\d+$/.test(parsed.searchParams.get('fid') || '')) {
      return {
        kind: 'favlist',
        mid: favMatch[1],
        listId: parsed.searchParams.get('fid')!,
      };
    }
    const spaceRoot = cleanPath.match(/^\/(\d+)(?:\/(?:video|upload\/video|upload|dynamic|lists))?\/?$/i);
    if (spaceRoot) {
      return { kind: 'space', mid: spaceRoot[1] };
    }
  }

  const videoMatch = cleanPath.match(/^\/video\/(BV[0-9A-Za-z]+)\/?$/i);
  if (videoMatch) {
    return { kind: 'video', bvid: videoMatch[1] };
  }

  const webList = cleanPath.match(/^\/list\/(\d+)\/?$/i);
  if (webList && /^\d+$/.test(parsed.searchParams.get('sid') || '')) {
    return { kind: 'season', mid: webList[1], listId: parsed.searchParams.get('sid')! };
  }

  return { kind: 'unknown' };
}

async function exploreBilibiliSeason(mid: string, seasonId: string, maxItems: number): Promise<ExploreResult> {
  const referer = `https://space.bilibili.com/${mid}/lists/${seasonId}?type=season`;
  const pageSize = 50;
  const maxPages = Math.min(40, Math.ceil(maxItems / pageSize) + 1);
  const items: DiscoveredVideoCandidate[] = [];
  const seen = new Set<string>();
  let duplicatesSkipped = 0;
  let pagesScanned = 0;
  let sourceTitle = `Bilibili Season ${seasonId}`;
  let totalReported = 0;
  const warnings: string[] = [];

  for (let page = 1; page <= maxPages && items.length < maxItems; page += 1) {
    const api = new URL('https://api.bilibili.com/x/polymer/web-space/seasons_archives_list');
    api.searchParams.set('mid', mid);
    api.searchParams.set('season_id', seasonId);
    api.searchParams.set('sort_reverse', 'false');
    api.searchParams.set('page_num', String(page));
    api.searchParams.set('page_size', String(pageSize));

    const payload = await fetchJsonSafe(api.toString(), referer);
    if (Number(payload.code) !== 0 || !payload.data || typeof payload.data !== 'object') {
      warnings.push(`Página ${page}: respuesta de Bilibili código ${String(payload.code ?? 'desconocido')}.`);
      break;
    }
    pagesScanned += 1;
    const data = payload.data as {
      meta?: { title?: string; name?: string };
      page?: { total?: number };
      archives?: Array<{ bvid?: string; title?: string; duration?: number }>;
    };
    if (page === 1) {
      sourceTitle = clampText(data.meta?.title || data.meta?.name || sourceTitle, 160);
      totalReported = Number(data.page?.total || 0);
    }
    const archives = Array.isArray(data.archives) ? data.archives : [];
    if (archives.length === 0) break;

    for (const arch of archives) {
      const bvid = typeof arch?.bvid === 'string' ? arch.bvid.trim() : '';
      if (!/^BV[0-9A-Za-z]+$/i.test(bvid)) continue;
      const sourceUrl = `https://www.bilibili.com/video/${bvid}/`;
      const canonicalUrl = canonicalizeSourceUrl(sourceUrl);
      if (seen.has(canonicalUrl)) {
        duplicatesSkipped += 1;
        continue;
      }
      seen.add(canonicalUrl);
      items.push({
        externalId: bvid,
        originalTitle: clampText(arch.title || bvid, BLUEPRINT_LIMITS.title),
        description: '',
        sourceUrl,
        canonicalUrl,
        durationSec: Number.isFinite(Number(arch.duration)) ? Number(arch.duration) : 0,
        orderIndex: items.length + 1,
      });
      if (items.length >= maxItems) break;
    }

    if (totalReported > 0 && items.length >= totalReported) break;
    if (archives.length < pageSize) break;
    await new Promise((r) => setTimeout(r, 250));
  }

  return {
    sourceType: 'bilibili_season',
    sourceTitle,
    totalReported: totalReported || items.length,
    pagesScanned,
    duplicatesSkipped,
    items,
    warnings,
    notes: [`Exploración paginada completada: ${pagesScanned} página(s), ${items.length} vídeo(s) detectado(s).`],
  };
}

async function exploreBilibiliSeries(mid: string, seriesId: string, maxItems: number): Promise<ExploreResult> {
  const referer = `https://space.bilibili.com/${mid}/lists/${seriesId}?type=series`;
  const pageSize = 50;
  const maxPages = Math.min(40, Math.ceil(maxItems / pageSize) + 1);
  const items: DiscoveredVideoCandidate[] = [];
  const seen = new Set<string>();
  let duplicatesSkipped = 0;
  let pagesScanned = 0;
  let totalReported = 0;
  const warnings: string[] = [];

  for (let page = 1; page <= maxPages && items.length < maxItems; page += 1) {
    const api = new URL('https://api.bilibili.com/x/series/archives');
    api.searchParams.set('mid', mid);
    api.searchParams.set('series_id', seriesId);
    api.searchParams.set('only_normal', 'true');
    api.searchParams.set('sort', 'asc');
    api.searchParams.set('pn', String(page));
    api.searchParams.set('ps', String(pageSize));

    const payload = await fetchJsonSafe(api.toString(), referer);
    if (Number(payload.code) !== 0 || !payload.data || typeof payload.data !== 'object') {
      warnings.push(`Página ${page}: código ${String(payload.code ?? 'desconocido')}.`);
      break;
    }
    pagesScanned += 1;
    const data = payload.data as {
      page?: { total?: number };
      archives?: Array<{ bvid?: string; title?: string; duration?: number }>;
    };
    if (page === 1) totalReported = Number(data.page?.total || 0);
    const archives = Array.isArray(data.archives) ? data.archives : [];
    if (archives.length === 0) break;

    for (const arch of archives) {
      const bvid = typeof arch?.bvid === 'string' ? arch.bvid.trim() : '';
      if (!/^BV[0-9A-Za-z]+$/i.test(bvid)) continue;
      const sourceUrl = `https://www.bilibili.com/video/${bvid}/`;
      const canonicalUrl = canonicalizeSourceUrl(sourceUrl);
      if (seen.has(canonicalUrl)) {
        duplicatesSkipped += 1;
        continue;
      }
      seen.add(canonicalUrl);
      items.push({
        externalId: bvid,
        originalTitle: clampText(arch.title || bvid, BLUEPRINT_LIMITS.title),
        description: '',
        sourceUrl,
        canonicalUrl,
        durationSec: Number.isFinite(Number(arch.duration)) ? Number(arch.duration) : 0,
        orderIndex: items.length + 1,
      });
      if (items.length >= maxItems) break;
    }

    if (totalReported > 0 && items.length >= totalReported) break;
    if (archives.length < pageSize) break;
    await new Promise((r) => setTimeout(r, 250));
  }

  return {
    sourceType: 'bilibili_series',
    sourceTitle: `Bilibili Series ${seriesId}`,
    totalReported: totalReported || items.length,
    pagesScanned,
    duplicatesSkipped,
    items,
    warnings,
    notes: [`Serie paginada explorada: ${pagesScanned} página(s), ${items.length} vídeo(s).`],
  };
}

async function exploreBilibiliFavlist(mid: string, fid: string, maxItems: number): Promise<ExploreResult> {
  const referer = `https://space.bilibili.com/${mid}/favlist?fid=${fid}`;
  const pageSize = 20;
  const maxPages = Math.min(60, Math.ceil(maxItems / pageSize) + 1);
  const items: DiscoveredVideoCandidate[] = [];
  const seen = new Set<string>();
  let duplicatesSkipped = 0;
  let pagesScanned = 0;
  let sourceTitle = `Bilibili Favlist ${fid}`;
  let totalReported = 0;
  const warnings: string[] = [];

  for (let page = 1; page <= maxPages && items.length < maxItems; page += 1) {
    const api = new URL('https://api.bilibili.com/x/v3/fav/resource/list');
    api.searchParams.set('media_id', fid);
    api.searchParams.set('pn', String(page));
    api.searchParams.set('ps', String(pageSize));
    api.searchParams.set('platform', 'web');

    const payload = await fetchJsonSafe(api.toString(), referer);
    if (Number(payload.code) !== 0 || !payload.data || typeof payload.data !== 'object') {
      warnings.push(`Página ${page}: lista privada o código ${String(payload.code ?? 'error')}.`);
      break;
    }
    pagesScanned += 1;
    const data = payload.data as {
      info?: { title?: string; media_count?: number };
      has_more?: boolean;
      medias?: Array<{ bvid?: string; title?: string; intro?: string; duration?: number }>;
    };
    if (page === 1) {
      sourceTitle = clampText(data.info?.title || sourceTitle, 160);
      totalReported = Number(data.info?.media_count || 0);
    }
    const medias = Array.isArray(data.medias) ? data.medias : [];
    if (medias.length === 0) break;

    for (const m of medias) {
      const bvid = typeof m?.bvid === 'string' ? m.bvid.trim() : '';
      if (!/^BV[0-9A-Za-z]+$/i.test(bvid)) continue;
      const sourceUrl = `https://www.bilibili.com/video/${bvid}/`;
      const canonicalUrl = canonicalizeSourceUrl(sourceUrl);
      if (seen.has(canonicalUrl)) {
        duplicatesSkipped += 1;
        continue;
      }
      seen.add(canonicalUrl);
      items.push({
        externalId: bvid,
        originalTitle: clampText(m.title || bvid, BLUEPRINT_LIMITS.title),
        description: clampText(m.intro || '', BLUEPRINT_LIMITS.description),
        sourceUrl,
        canonicalUrl,
        durationSec: Number.isFinite(Number(m.duration)) ? Number(m.duration) : 0,
        orderIndex: items.length + 1,
      });
      if (items.length >= maxItems) break;
    }

    if (!data.has_more || medias.length < pageSize) break;
    await new Promise((r) => setTimeout(r, 250));
  }

  return {
    sourceType: 'bilibili_favlist',
    sourceTitle,
    totalReported: totalReported || items.length,
    pagesScanned,
    duplicatesSkipped,
    items,
    warnings,
    notes: [`Favoritos públicos explorados: ${pagesScanned} página(s), ${items.length} vídeo(s).`],
  };
}

async function exploreBilibiliVideo(bvid: string, maxItems: number): Promise<ExploreResult> {
  const api = new URL('https://api.bilibili.com/x/web-interface/view');
  api.searchParams.set('bvid', bvid);
  const payload = await fetchJsonSafe(api.toString(), `https://www.bilibili.com/video/${bvid}/`);
  if (Number(payload.code) !== 0 || !payload.data || typeof payload.data !== 'object') {
    throw new Error(`No se pudo obtener metadatos para ${bvid} (código ${String(payload.code)}).`);
  }
  const data = payload.data as {
    title?: string;
    desc?: string;
    duration?: number;
    tname?: string;
    pages?: Array<{ page?: number; part?: string; duration?: number }>;
  };
  const pages = Array.isArray(data.pages) && data.pages.length > 0 ? data.pages : [];
  const items: DiscoveredVideoCandidate[] = [];

  if (pages.length > 1) {
    for (const p of pages.slice(0, maxItems)) {
      const partNum = Number(p.page || items.length + 1);
      const sourceUrl = `https://www.bilibili.com/video/${bvid}/?p=${partNum}`;
      items.push({
        externalId: `${bvid}_p${partNum}`,
        originalTitle: clampText(`${data.title || bvid} - P${partNum} ${p.part || ''}`, BLUEPRINT_LIMITS.title),
        description: clampText(data.desc || '', BLUEPRINT_LIMITS.description),
        sourceUrl,
        canonicalUrl: canonicalizeSourceUrl(sourceUrl),
        category: clampText(data.tname || '', BLUEPRINT_LIMITS.category) || undefined,
        durationSec: Number(p.duration || 0),
        orderIndex: partNum,
      });
    }
  } else {
    const sourceUrl = `https://www.bilibili.com/video/${bvid}/`;
    items.push({
      externalId: bvid,
      originalTitle: clampText(data.title || bvid, BLUEPRINT_LIMITS.title),
      description: clampText(data.desc || '', BLUEPRINT_LIMITS.description),
      sourceUrl,
      canonicalUrl: canonicalizeSourceUrl(sourceUrl),
      category: clampText(data.tname || '', BLUEPRINT_LIMITS.category) || undefined,
      durationSec: Number(data.duration || 0),
      orderIndex: 1,
    });
  }

  return {
    sourceType: 'bilibili_url',
    sourceTitle: clampText(data.title || bvid, 160),
    totalReported: pages.length || 1,
    pagesScanned: 1,
    duplicatesSkipped: 0,
    items,
    warnings: [],
    notes: [`Vídeo ${bvid} inspeccionado (${items.length} parte(s) detectada(s)).`],
  };
}

async function exploreBilibiliSpace(mid: string, maxItems: number): Promise<ExploreResult> {
  const referer = `https://space.bilibili.com/${mid}/video`;
  const pageSize = 50;
  const maxPages = Math.min(40, Math.ceil(maxItems / pageSize) + 1);
  const items: DiscoveredVideoCandidate[] = [];
  const seen = new Set<string>();
  let duplicatesSkipped = 0;
  let pagesScanned = 0;
  let sourceTitle = `Canal Bilibili ${mid}`;
  let totalReported = 0;
  const warnings: string[] = [];
  const notes: string[] = [];

  // Primary: public paginated space archive list (works without yt-dlp or WBI signature)
  try {
    for (let page = 1; page <= maxPages && items.length < maxItems; page += 1) {
      const api = new URL('https://api.bilibili.com/x/space/arc/list');
      api.searchParams.set('mid', mid);
      api.searchParams.set('pn', String(page));
      api.searchParams.set('ps', String(pageSize));

      const payload = await fetchJsonSafe(api.toString(), referer);
      if (Number(payload.code) !== 0 || !payload.data || typeof payload.data !== 'object') {
        warnings.push(`Página ${page} del canal: respuesta código ${String(payload.code ?? 'desconocido')}.`);
        break;
      }

      pagesScanned += 1;
      const data = payload.data as {
        page?: { count?: number; pn?: number; ps?: number };
        archives?: Array<{
          bvid?: string;
          title?: string;
          duration?: number;
          author?: { name?: string };
        }>;
      };

      const archives = Array.isArray(data.archives) ? data.archives : [];
      if (page === 1) {
        totalReported = Number(data.page?.count || 0);
        const authorName = archives[0]?.author?.name;
        if (authorName) {
          sourceTitle = clampText(`Bilibili · ${authorName}`, 160);
        }
      }
      if (archives.length === 0) break;

      for (const arch of archives) {
        const bvid = typeof arch?.bvid === 'string' ? arch.bvid.trim() : '';
        if (!/^BV[0-9A-Za-z]+$/i.test(bvid)) continue;
        const sourceUrl = `https://www.bilibili.com/video/${bvid}/`;
        const canonicalUrl = canonicalizeSourceUrl(sourceUrl);
        if (seen.has(canonicalUrl)) {
          duplicatesSkipped += 1;
          continue;
        }
        seen.add(canonicalUrl);
        items.push({
          externalId: bvid,
          originalTitle: clampText(arch.title || bvid, BLUEPRINT_LIMITS.title),
          description: '',
          sourceUrl,
          canonicalUrl,
          durationSec: Number.isFinite(Number(arch.duration)) ? Number(arch.duration) : 0,
          orderIndex: items.length + 1,
        });
        if (items.length >= maxItems) break;
      }

      if (totalReported > 0 && items.length >= totalReported) break;
      if (archives.length < pageSize) break;
      await new Promise((r) => setTimeout(r, 200));
    }
  } catch (err) {
    warnings.push(
      `No se pudo completar x/space/arc/list: ${err instanceof Error ? err.message : 'error de red'}.`,
    );
  }

  if (items.length > 0) {
    notes.push(
      `Canal explorado directamente vía API pública paginada: ${pagesScanned} página(s), ${items.length} de ${totalReported || items.length} vídeo(s) detectado(s) sin necesidad de yt-dlp.`,
    );
    return {
      sourceType: 'bilibili_space',
      sourceTitle,
      totalReported: totalReported || items.length,
      pagesScanned,
      duplicatesSkipped,
      items,
      warnings,
      notes,
    };
  }

  // Fallback: aggregate public collections (seasons/series) and public favlists of the channel
  try {
    const colApi = new URL('https://api.bilibili.com/x/polymer/web-space/seasons_series_list');
    colApi.searchParams.set('mid', mid);
    colApi.searchParams.set('page_num', '1');
    colApi.searchParams.set('page_size', '20');
    const colPayload = await fetchJsonSafe(colApi.toString(), referer);
    const itemsLists = (colPayload.data as { items_lists?: Record<string, unknown> } | undefined)?.items_lists;
    const seasonsList = Array.isArray(itemsLists?.seasons_list) ? itemsLists.seasons_list : [];
    const seriesList = Array.isArray(itemsLists?.series_list) ? itemsLists.series_list : [];

    for (const entry of seasonsList) {
      if (items.length >= maxItems) break;
      const seasonId = String((entry as { meta?: { season_id?: number } }).meta?.season_id || '');
      const seasonName = String((entry as { meta?: { name?: string } }).meta?.name || '');
      if (!/^\d+$/.test(seasonId)) continue;
      const sub = await exploreBilibiliSeason(mid, seasonId, maxItems - items.length);
      pagesScanned += sub.pagesScanned;
      for (const vid of sub.items) {
        if (seen.has(vid.canonicalUrl)) {
          duplicatesSkipped += 1;
          continue;
        }
        seen.add(vid.canonicalUrl);
        items.push({
          ...vid,
          category: vid.category || (seasonName ? clampText(seasonName, BLUEPRINT_LIMITS.category) : undefined),
          orderIndex: items.length + 1,
        });
      }
      await new Promise((r) => setTimeout(r, 200));
    }

    for (const entry of seriesList) {
      if (items.length >= maxItems) break;
      const seriesId = String((entry as { meta?: { series_id?: number } }).meta?.series_id || '');
      const seriesName = String((entry as { meta?: { name?: string } }).meta?.name || '');
      if (!/^\d+$/.test(seriesId)) continue;
      const sub = await exploreBilibiliSeries(mid, seriesId, maxItems - items.length);
      pagesScanned += sub.pagesScanned;
      for (const vid of sub.items) {
        if (seen.has(vid.canonicalUrl)) {
          duplicatesSkipped += 1;
          continue;
        }
        seen.add(vid.canonicalUrl);
        items.push({
          ...vid,
          category: vid.category || (seriesName ? clampText(seriesName, BLUEPRINT_LIMITS.category) : undefined),
          orderIndex: items.length + 1,
        });
      }
      await new Promise((r) => setTimeout(r, 200));
    }
  } catch (err) {
    warnings.push(
      `No se pudieron leer colecciones del canal: ${err instanceof Error ? err.message : 'error de red'}.`,
    );
  }

  try {
    if (items.length < maxItems) {
      const favListApi = new URL('https://api.bilibili.com/x/v3/fav/folder/created/list-all');
      favListApi.searchParams.set('up_mid', mid);
      const favPayload = await fetchJsonSafe(favListApi.toString(), referer);
      const folders = Array.isArray((favPayload.data as { list?: unknown[] } | undefined)?.list)
        ? ((favPayload.data as { list: Array<{ id?: number; title?: string }> }).list)
        : [];
      for (const folder of folders) {
        if (items.length >= maxItems) break;
        const fid = String(folder.id || '');
        if (!/^\d+$/.test(fid)) continue;
        const sub = await exploreBilibiliFavlist(mid, fid, maxItems - items.length);
        pagesScanned += sub.pagesScanned;
        for (const vid of sub.items) {
          if (seen.has(vid.canonicalUrl)) {
            duplicatesSkipped += 1;
            continue;
          }
          seen.add(vid.canonicalUrl);
          items.push({ ...vid, orderIndex: items.length + 1 });
        }
      }
    }
  } catch (err) {
    warnings.push(
      `No se pudieron leer favoritos públicos del canal: ${err instanceof Error ? err.message : 'error de red'}.`,
    );
  }

  if (items.length > 0) {
    notes.push(
      `Canal explorado vía colecciones/favoritos públicos: ${pagesScanned} página(s), ${items.length} vídeo(s) únicos detectados.`,
    );
  }

  return {
    sourceType: 'bilibili_space',
    sourceTitle,
    totalReported: totalReported || items.length,
    pagesScanned,
    duplicatesSkipped,
    items,
    warnings,
    notes,
  };
}

async function exploreViaYtDlp(targetUrl: string, maxItems: number): Promise<ExploreResult | null> {
  const ytdlpBin = (process.env.YTDLP || '').trim() || 'yt-dlp';
  const version = await probeBinaryVersion(ytdlpBin, ['--version']);
  if (!version) return null;

  return new Promise((resolve, reject) => {
    const args = [
      '--flat-playlist',
      '--yes-playlist',
      '--no-warnings',
      '--dump-single-json',
      '--playlist-end',
      String(Math.min(2000, maxItems)),
      '--',
      targetUrl,
    ];
    let stdout = '';
    let stderr = '';
    let settled = false;
    const finish = (err: Error | null, value?: ExploreResult) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      if (err) reject(err);
      else resolve(value ?? null);
    };

    const child = spawn(ytdlpBin, args, { shell: false, stdio: ['ignore', 'pipe', 'pipe'] });
    const timer = setTimeout(() => {
      try {
        child.kill('SIGTERM');
      } catch {
        // ignore
      }
      finish(new Error('Tiempo de espera agotado al explorar la lista con yt-dlp.'));
    }, 60_000);

    child.stdout.on('data', (chunk: Buffer) => {
      if (stdout.length < 16 * 1024 * 1024) stdout += chunk.toString('utf8');
    });
    child.stderr.on('data', (chunk: Buffer) => {
      if (stderr.length < 16_384) stderr += chunk.toString('utf8');
    });
    child.on('error', (err) => finish(err));
    child.on('close', (code) => {
      if (code !== 0) {
        finish(new Error(stderr.trim() || `yt-dlp salió con código ${code}.`));
        return;
      }
      try {
        const parsed = JSON.parse(stdout) as {
          title?: string;
          playlist_count?: number;
          entries?: Array<{ id?: string; title?: string; url?: string; webpage_url?: string; duration?: number; description?: string }>;
        };
        const rawEntries = Array.isArray(parsed.entries) ? parsed.entries : [];
        const items: DiscoveredVideoCandidate[] = [];
        const seen = new Set<string>();
        let duplicatesSkipped = 0;

        for (const entry of rawEntries) {
          const candidateUrl = entry.webpage_url || (entry.url?.startsWith('https://') ? entry.url : '');
          if (!candidateUrl) continue;
          const canonicalUrl = canonicalizeSourceUrl(candidateUrl);
          if (seen.has(canonicalUrl)) {
            duplicatesSkipped += 1;
            continue;
          }
          seen.add(canonicalUrl);
          items.push({
            externalId: clampText(entry.id || makeFallbackExternalId(canonicalUrl), BLUEPRINT_LIMITS.externalId),
            originalTitle: clampText(entry.title || entry.id || 'Video', BLUEPRINT_LIMITS.title),
            description: clampText(entry.description || '', BLUEPRINT_LIMITS.description),
            sourceUrl: candidateUrl,
            canonicalUrl,
            durationSec: Number(entry.duration || 0),
            orderIndex: items.length + 1,
          });
          if (items.length >= maxItems) break;
        }

        finish(null, {
          sourceType: 'bilibili_space',
          sourceTitle: clampText(parsed.title || targetUrl, 160),
          totalReported: Number(parsed.playlist_count || items.length),
          pagesScanned: 1,
          duplicatesSkipped,
          items,
          warnings: [],
          notes: [`Exploración completada mediante yt-dlp ${version}.`],
        });
      } catch {
        finish(new Error('No se pudo analizar la salida JSON de yt-dlp.'));
      }
    });
  });
}

async function probeRemoteBiliVault(targetUrl: string): Promise<ExploreResult> {
  const safe = await validateSafeExternalUrl(targetUrl);
  if (!safe.ok) {
    throw new Error(safe.error);
  }
  const baseOrigin = new URL(safe.url).origin;
  const warnings: string[] = [];
  const notes: string[] = [];

  // Step 1: Check public /api/health endpoint
  let healthText = 'no disponible';
  try {
    const healthRes = await fetch(`${baseOrigin}/api/health`, {
      signal: AbortSignal.timeout(8_000),
    });
    if (healthRes.ok) {
      const health = (await healthRes.json()) as {
        ready?: boolean;
        ytdlp?: string | null;
        ffmpeg?: string | null;
        active?: number;
      };
      healthText = `ready=${Boolean(health.ready)}, yt-dlp=${health.ytdlp ?? 'ausente'}, ffmpeg=${health.ffmpeg ?? 'ausente'}`;
      notes.push(`Instancia BiliVault verificada en ${baseOrigin}/api/health (${healthText}).`);
    }
  } catch (err) {
    warnings.push(`No se pudo consultar /api/health: ${err instanceof Error ? err.message : 'error de red'}.`);
  }

  // Step 2: Check authentication requirement without bypassing it
  const username = process.env.BILIVAULT_USERNAME || '';
  const password = process.env.BILIVAULT_PASSWORD || '';
  const headers: Record<string, string> = {};
  if (username || password) {
    const encoded = Buffer.from(`${username}:${password}`, 'utf8').toString('base64');
    headers.Authorization = `Basic ${encoded}`;
  }

  const rootRes = await fetch(`${baseOrigin}/`, {
    headers,
    signal: AbortSignal.timeout(8_000),
  });

  if (rootRes.status === 401) {
    warnings.push(
      'El servidor remoto responde HTTP 401 (Basic realm="BiliVault"). Configura BILIVAULT_USERNAME y BILIVAULT_PASSWORD en el entorno del servidor (nunca en el código) para autorizar la conexión.',
    );
    return {
      sourceType: 'bilivault_remote',
      sourceTitle: `BiliVault (${new URL(baseOrigin).host})`,
      totalReported: 0,
      pagesScanned: 1,
      duplicatesSkipped: 0,
      items: [],
      warnings,
      notes: [
        ...notes,
        'BiliVault es una interfaz de descarga privada (no un catálogo listado). Para importar ~300 vídeos, introduce una URL de colección/serie/favoritos pública de Bilibili o importa un manifiesto JSON/CSV/TXT.',
      ],
    };
  }

  notes.push(
    'Conexión autorizada al servidor BiliVault. BiliVault no expone un endpoint público de catálogo; utiliza el explorador de listas/series/favoritos de Bilibili o la importación de manifiestos para indexar vídeos, y usa este servidor como motor de descarga opcional.',
  );

  return {
    sourceType: 'bilivault_remote',
    sourceTitle: `BiliVault (${new URL(baseOrigin).host})`,
    totalReported: 0,
    pagesScanned: 1,
    duplicatesSkipped: 0,
    items: [],
    warnings,
    notes,
  };
}

export async function exploreSourceUrl(rawUrl: string, maxItems = 500): Promise<ExploreResult> {
  const safeMax = Math.max(1, Math.min(2000, Math.floor(maxItems || 500)));
  const check = await validateSafeExternalUrl(rawUrl);
  if (!check.ok) {
    throw new Error(check.error);
  }

  const parsed = new URL(check.url);
  const host = parsed.hostname.toLowerCase();

  if (host.includes('bilivault') || parsed.pathname.startsWith('/api/health')) {
    return probeRemoteBiliVault(check.url);
  }

  if (BILIBILI_ALLOWED_HOSTS.has(host)) {
    const target = parseBilibiliListTarget(check.url);
    if (target.kind === 'season' && target.mid && target.listId) {
      const season = await exploreBilibiliSeason(target.mid, target.listId, safeMax);
      if (season.items.length > 0) return season;
      return exploreBilibiliSeries(target.mid, target.listId, safeMax);
    }
    if (target.kind === 'series' && target.mid && target.listId) {
      return exploreBilibiliSeries(target.mid, target.listId, safeMax);
    }
    if (target.kind === 'favlist' && target.mid && target.listId) {
      return exploreBilibiliFavlist(target.mid, target.listId, safeMax);
    }
    if (target.kind === 'video' && target.bvid) {
      return exploreBilibiliVideo(target.bvid, safeMax);
    }
    if (target.kind === 'space' && target.mid) {
      const spaceResult = await exploreBilibiliSpace(target.mid, safeMax);
      if (spaceResult.items.length > 0) return spaceResult;
    }

    const viaYtDlp = await exploreViaYtDlp(check.url, safeMax);
    if (viaYtDlp) return viaYtDlp;

    throw new Error(
      'No se pudieron obtener vídeos públicos de este enlace de Bilibili sin yt-dlp. Verifica que el canal sea público, usa un enlace directo de colección/serie/favoritos o despliega el worker con Docker en Render.',
    );
  }

  // Fallback: inspect remote page for HTML5 video tags / public JSON links safely
  return probeRemoteBiliVault(check.url);
}

export async function parseCatalogManifest(rawContent: string, maxItems = 2000): Promise<ExploreResult> {
  const trimmed = String(rawContent || '').trim();
  if (!trimmed) {
    throw new Error('El contenido del manifiesto está vacío.');
  }

  const items: DiscoveredVideoCandidate[] = [];
  const seen = new Set<string>();
  const warnings: string[] = [];
  let duplicatesSkipped = 0;

  const pushCandidate = (
    rawUrl: string,
    title?: string,
    description?: string,
    category?: string,
    subcategory?: string,
    durationSec?: number,
    estimatedSizeBytes?: number,
  ) => {
    const cleanUrl = rawUrl.trim();
    if (!cleanUrl) return;
    let parsed: URL;
    try {
      parsed = new URL(cleanUrl);
    } catch {
      warnings.push(`URL omitida (formato inválido): ${cleanUrl.slice(0, 80)}`);
      return;
    }
    if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') {
      warnings.push(`Esquema no permitido omitido: ${cleanUrl.slice(0, 60)}`);
      return;
    }
    const canonicalUrl = canonicalizeSourceUrl(cleanUrl);
    if (seen.has(canonicalUrl)) {
      duplicatesSkipped += 1;
      return;
    }
    seen.add(canonicalUrl);
    const externalId = makeFallbackExternalId(canonicalUrl);
    items.push({
      externalId,
      originalTitle: clampText(title || externalId, BLUEPRINT_LIMITS.title),
      description: clampText(description || '', BLUEPRINT_LIMITS.description),
      sourceUrl: cleanUrl,
      canonicalUrl,
      category: category ? clampText(category, BLUEPRINT_LIMITS.category) : undefined,
      subcategory: subcategory ? clampText(subcategory, BLUEPRINT_LIMITS.subcategory) : undefined,
      durationSec: Number.isFinite(Number(durationSec)) ? Number(durationSec) : 0,
      estimatedSizeBytes: Number.isFinite(Number(estimatedSizeBytes)) ? Number(estimatedSizeBytes) : 0,
      orderIndex: items.length + 1,
    });
  };

  if (trimmed.startsWith('[') || trimmed.startsWith('{')) {
    let parsed: unknown;
    try {
      parsed = JSON.parse(trimmed);
    } catch {
      throw new Error('JSON inválido en el manifiesto.');
    }
    const list = Array.isArray(parsed)
      ? parsed
      : Array.isArray((parsed as { videos?: unknown }).videos)
        ? (parsed as { videos: unknown[] }).videos
        : Array.isArray((parsed as { items?: unknown }).items)
          ? (parsed as { items: unknown[] }).items
          : [];
    for (const entry of list.slice(0, maxItems)) {
      if (typeof entry === 'string') {
        pushCandidate(entry);
      } else if (entry && typeof entry === 'object') {
        const rec = entry as Record<string, unknown>;
        const url = String(rec.url || rec.sourceUrl || rec.link || '');
        pushCandidate(
          url,
          typeof rec.title === 'string' ? rec.title : typeof rec.originalTitle === 'string' ? rec.originalTitle : undefined,
          typeof rec.description === 'string' ? rec.description : undefined,
          typeof rec.category === 'string' ? rec.category : undefined,
          typeof rec.subcategory === 'string' ? rec.subcategory : undefined,
          Number(rec.durationSec || rec.duration || 0),
          Number(rec.estimatedSizeBytes || rec.size || 0),
        );
      }
    }
  } else {
    const lines = trimmed.split(/\r?\n/).map((l) => l.trim()).filter(Boolean);
    for (const line of lines.slice(0, maxItems)) {
      if (line.startsWith('#')) continue;
      if (line.includes(',') && !line.startsWith('http')) {
        const parts = line.split(',').map((p) => p.trim().replace(/^"|"$/g, ''));
        if (parts[0]?.toLowerCase() === 'title' && parts[1]?.toLowerCase().includes('url')) continue;
        const urlIdx = parts.findIndex((p) => /^https?:\/\//i.test(p));
        if (urlIdx >= 0) {
          pushCandidate(parts[urlIdx], parts[urlIdx === 0 ? 1 : 0], parts[3], parts[2]);
          continue;
        }
      }
      if (/^https?:\/\//i.test(line)) {
        const parts = line.split(/\s+\|\s+/);
        pushCandidate(parts[0], parts[1], parts[3], parts[2]);
      } else {
        warnings.push(`Línea omitida (no contiene URL HTTP/HTTPS): ${line.slice(0, 60)}`);
      }
    }
  }

  return {
    sourceType: 'manifest',
    sourceTitle: `Manifiesto importado (${items.length} vídeos)`,
    totalReported: items.length + duplicatesSkipped,
    pagesScanned: 1,
    duplicatesSkipped,
    items,
    warnings: warnings.slice(0, 20),
    notes: [`Se analizaron ${items.length} vídeo(s) únicos y se descartaron ${duplicatesSkipped} duplicado(s).`],
  };
}
