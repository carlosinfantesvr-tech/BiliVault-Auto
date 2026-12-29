import fs from 'node:fs';
import { clampText, DEFAULT_ROOT_FOLDER } from '../src/shared/catalog.ts';

const DRIVE_API = 'https://www.googleapis.com/drive/v3';
const DRIVE_UPLOAD_API = 'https://www.googleapis.com/upload/drive/v3';

export interface DriveFileInfo {
  id: string;
  name: string;
  mimeType?: string;
  size?: string;
  webViewLink?: string;
  trashed?: boolean;
  parents?: string[];
}

function escapeDriveQueryValue(val: string): string {
  return String(val || '').replace(/\\/g, '\\\\').replace(/'/g, "\\'");
}

function combineTimeoutSignal(timeoutMs: number, externalSignal?: AbortSignal): AbortSignal {
  return externalSignal
    ? AbortSignal.any([externalSignal, AbortSignal.timeout(timeoutMs)])
    : AbortSignal.timeout(timeoutMs);
}

function sleepWithSignal(ms: number, signal?: AbortSignal): Promise<void> {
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

async function driveJsonFetch<T>(
  url: string,
  token: string,
  init: RequestInit = {},
  externalSignal?: AbortSignal,
  timeoutMs = 20_000,
): Promise<T> {
  const res = await fetch(url, {
    ...init,
    headers: {
      Authorization: `Bearer ${token}`,
      ...(init.headers || {}),
    },
    signal: combineTimeoutSignal(timeoutMs, externalSignal),
  });
  if (!res.ok) {
    const body = await res.text().catch(() => '');
    const err = new Error(`Google Drive HTTP ${res.status}: ${clampText(body, 220)}`) as Error & {
      statusCode?: number;
    };
    err.statusCode = res.status;
    throw err;
  }
  return (await res.json()) as T;
}

export async function findFolderByName(
  token: string,
  name: string,
  parentId?: string,
  signal?: AbortSignal,
): Promise<DriveFileInfo | null> {
  const parts = [
    `name = '${escapeDriveQueryValue(name)}'`,
    `mimeType = 'application/vnd.google-apps.folder'`,
    `trashed = false`,
  ];
  if (parentId) {
    parts.push(`'${escapeDriveQueryValue(parentId)}' in parents`);
  }
  const params = new URLSearchParams({
    q: parts.join(' and '),
    fields: 'files(id,name,mimeType,webViewLink,parents,trashed)',
    pageSize: '10',
    supportsAllDrives: 'true',
    includeItemsFromAllDrives: 'true',
  });
  const data = await driveJsonFetch<{ files?: DriveFileInfo[] }>(
    `${DRIVE_API}/files?${params}`,
    token,
    {},
    signal,
  );
  return data.files?.[0] || null;
}

export async function createDriveFolder(
  token: string,
  name: string,
  parentId?: string,
  signal?: AbortSignal,
): Promise<DriveFileInfo> {
  const existing = await findFolderByName(token, name, parentId, signal);
  if (existing) return existing;

  const body: Record<string, unknown> = {
    name,
    mimeType: 'application/vnd.google-apps.folder',
  };
  if (parentId) {
    body.parents = [parentId];
  }
  return driveJsonFetch<DriveFileInfo>(
    `${DRIVE_API}/files?fields=id,name,mimeType,webViewLink,parents`,
    token,
    {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
    },
    signal,
  );
}

const FOLDER_CACHE_TTL_MS = 30 * 60_000;
const folderPathCache = new Map<
  string,
  { value: { rootFolderId: string; targetFolderId: string; folderPath: string }; expiresAt: number }
>();
const folderLookupCache = new Map<string, { value: DriveFileInfo; expiresAt: number }>();

export function clearDriveFolderCache(): void {
  folderPathCache.clear();
  folderLookupCache.clear();
}

export async function ensureDriveFolderPath(
  token: string,
  rootFolderName: string,
  category: string,
  subcategory?: string,
  rootFolderIdOverride?: string,
  signal?: AbortSignal,
): Promise<{ rootFolderId: string; targetFolderId: string; folderPath: string }> {
  const cleanRootName = clampText(rootFolderName || DEFAULT_ROOT_FOLDER, 120) || DEFAULT_ROOT_FOLDER;
  const cleanCategory = clampText(category || 'Miscellaneous', 70) || 'Miscellaneous';
  const cleanSub = clampText(subcategory || '', 70);
  const pathKey = `${rootFolderIdOverride || cleanRootName}::${cleanCategory.toLowerCase()}::${cleanSub.toLowerCase()}`;

  const cached = folderPathCache.get(pathKey);
  if (cached && cached.expiresAt > Date.now()) {
    return cached.value;
  }

  let rootFolder: DriveFileInfo;
  const rootKey = `root::${rootFolderIdOverride || cleanRootName.toLowerCase()}`;
  const cachedRoot = folderLookupCache.get(rootKey);
  if (cachedRoot && cachedRoot.expiresAt > Date.now()) {
    rootFolder = cachedRoot.value;
  } else {
    if (rootFolderIdOverride) {
      rootFolder = await getDriveFileMetadata(token, rootFolderIdOverride, signal);
    } else {
      rootFolder = await createDriveFolder(token, cleanRootName, undefined, signal);
    }
    folderLookupCache.set(rootKey, { value: rootFolder, expiresAt: Date.now() + FOLDER_CACHE_TTL_MS });
  }

  const catKey = `cat::${rootFolder.id}::${cleanCategory.toLowerCase()}`;
  let categoryFolder: DriveFileInfo;
  const cachedCat = folderLookupCache.get(catKey);
  if (cachedCat && cachedCat.expiresAt > Date.now()) {
    categoryFolder = cachedCat.value;
  } else {
    categoryFolder = await createDriveFolder(token, cleanCategory, rootFolder.id, signal);
    folderLookupCache.set(catKey, { value: categoryFolder, expiresAt: Date.now() + FOLDER_CACHE_TTL_MS });
  }

  let result: { rootFolderId: string; targetFolderId: string; folderPath: string };
  if (cleanSub && cleanSub.toLowerCase() !== cleanCategory.toLowerCase()) {
    const subKey = `sub::${categoryFolder.id}::${cleanSub.toLowerCase()}`;
    let targetFolder: DriveFileInfo;
    const cachedSub = folderLookupCache.get(subKey);
    if (cachedSub && cachedSub.expiresAt > Date.now()) {
      targetFolder = cachedSub.value;
    } else {
      targetFolder = await createDriveFolder(token, cleanSub, categoryFolder.id, signal);
      folderLookupCache.set(subKey, { value: targetFolder, expiresAt: Date.now() + FOLDER_CACHE_TTL_MS });
    }
    result = {
      rootFolderId: rootFolder.id,
      targetFolderId: targetFolder.id,
      folderPath: `${rootFolder.name}/${cleanCategory}/${cleanSub}`,
    };
  } else {
    result = {
      rootFolderId: rootFolder.id,
      targetFolderId: categoryFolder.id,
      folderPath: `${rootFolder.name}/${cleanCategory}`,
    };
  }

  folderPathCache.set(pathKey, { value: result, expiresAt: Date.now() + FOLDER_CACHE_TTL_MS });
  return result;
}

export async function findExistingVideoByExternalId(
  token: string,
  externalId: string,
  signal?: AbortSignal,
): Promise<DriveFileInfo | null> {
  if (!externalId || externalId.length < 3) return null;
  const qByProp = `appProperties has { key='bilivaultId' and value='${escapeDriveQueryValue(externalId)}' } and trashed = false`;
  const paramsProp = new URLSearchParams({
    q: qByProp,
    fields: 'files(id,name,size,mimeType,webViewLink,parents,trashed)',
    pageSize: '5',
    supportsAllDrives: 'true',
    includeItemsFromAllDrives: 'true',
  });
  const byProp = await driveJsonFetch<{ files?: DriveFileInfo[] }>(
    `${DRIVE_API}/files?${paramsProp}`,
    token,
    {},
    signal,
  );
  return byProp.files?.[0] || null;
}

export async function findExistingVideoInDrive(
  token: string,
  folderId: string,
  fileName: string,
  externalId?: string,
  signal?: AbortSignal,
): Promise<DriveFileInfo | null> {
  // 1. Global lookup by appProperties.bilivaultId (independent of folder/title changes)
  if (externalId) {
    const byProp = await findExistingVideoByExternalId(token, externalId, signal);
    if (byProp) return byProp;
  }

  // 2. Exact filename match inside target folder
  const qByName = `name = '${escapeDriveQueryValue(fileName)}' and '${escapeDriveQueryValue(folderId)}' in parents and trashed = false`;
  const paramsName = new URLSearchParams({
    q: qByName,
    fields: 'files(id,name,size,mimeType,webViewLink,parents,trashed)',
    pageSize: '5',
    supportsAllDrives: 'true',
    includeItemsFromAllDrives: 'true',
  });
  const byName = await driveJsonFetch<{ files?: DriveFileInfo[] }>(
    `${DRIVE_API}/files?${paramsName}`,
    token,
    {},
    signal,
  );
  if (byName.files?.[0]) return byName.files[0];

  // 3. Fallback tag match inside target folder (catches re-ordered/renamed titles like "[BV1xxx]")
  if (externalId && /^[a-zA-Z0-9_-]{5,}$/.test(externalId)) {
    const tag = `[${externalId}]`;
    const qByTag = `name contains '${escapeDriveQueryValue(tag)}' and '${escapeDriveQueryValue(folderId)}' in parents and trashed = false`;
    const paramsTag = new URLSearchParams({
      q: qByTag,
      fields: 'files(id,name,size,mimeType,webViewLink,parents,trashed)',
      pageSize: '5',
      supportsAllDrives: 'true',
      includeItemsFromAllDrives: 'true',
    });
    const byTag = await driveJsonFetch<{ files?: DriveFileInfo[] }>(
      `${DRIVE_API}/files?${paramsTag}`,
      token,
      {},
      signal,
    );
    if (byTag.files?.[0]) return byTag.files[0];
  }

  return null;
}

export async function getDriveFileMetadata(
  token: string,
  fileId: string,
  signal?: AbortSignal,
): Promise<DriveFileInfo> {
  const params = new URLSearchParams({
    fields: 'id,name,size,mimeType,webViewLink,parents,trashed',
    supportsAllDrives: 'true',
  });
  return driveJsonFetch<DriveFileInfo>(
    `${DRIVE_API}/files/${encodeURIComponent(fileId)}?${params}`,
    token,
    {},
    signal,
  );
}

export async function getDriveStorageQuota(token: string): Promise<{
  limitBytes: number | null;
  usageBytes: number;
  availableBytes: number | null;
  checkedAt: string;
}> {
  const data = await driveJsonFetch<{
    storageQuota?: { limit?: string; usage?: string; usageInDrive?: string };
  }>(`${DRIVE_API}/about?fields=storageQuota`, token);
  const rawLimit = data.storageQuota?.limit;
  const limitBytes = rawLimit && /^\d+$/.test(rawLimit) ? Number(rawLimit) : null;
  const usageBytes = Number(data.storageQuota?.usage || data.storageQuota?.usageInDrive || 0);
  const availableBytes = limitBytes !== null ? Math.max(0, limitBytes - usageBytes) : null;
  return {
    limitBytes,
    usageBytes,
    availableBytes,
    checkedAt: new Date().toISOString(),
  };
}

/**
 * Resumable streaming upload from a local file path to Google Drive without loading the video into RAM.
 */
export async function uploadFileResumableToDrive(params: {
  token: string;
  localFilePath: string;
  fileName: string;
  folderId: string;
  externalId: string;
  mimeType?: string;
  signal?: AbortSignal;
  onProgress?: (bytesSent: number, totalBytes: number, deltaBytes: number) => void;
}): Promise<DriveFileInfo> {
  const stat = fs.statSync(params.localFilePath);
  const totalBytes = stat.size;
  if (totalBytes <= 0) {
    throw new Error('El archivo temporal está vacío (0 bytes).');
  }

  const mimeType = params.mimeType || 'video/mp4';

  // Step 1: initiate resumable upload session
  const initRes = await fetch(
    `${DRIVE_UPLOAD_API}/files?uploadType=resumable&fields=id,name,size,mimeType,webViewLink,parents,trashed`,
    {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${params.token}`,
        'Content-Type': 'application/json; charset=UTF-8',
        'X-Upload-Content-Type': mimeType,
        'X-Upload-Content-Length': String(totalBytes),
      },
      body: JSON.stringify({
        name: params.fileName,
        parents: [params.folderId],
        mimeType,
        appProperties: {
          bilivaultId: params.externalId.slice(0, 120),
          source: 'billy-vault-auto',
        },
      }),
      signal: combineTimeoutSignal(25_000, params.signal),
    },
  );

  if (!initRes.ok) {
    const body = await initRes.text().catch(() => '');
    const err = new Error(
      `No se pudo iniciar subida reanudable en Drive (HTTP ${initRes.status}): ${clampText(body, 180)}`,
    ) as Error & { statusCode?: number };
    err.statusCode = initRes.status;
    throw err;
  }

  const uploadUrl = initRes.headers.get('location');
  if (!uploadUrl) {
    throw new Error('Google Drive no devolvió URL de sesión reanudable.');
  }

  // Step 2: upload in 4 MiB chunks (multiple of 256 KiB) with a reusable buffer
  // so progress % and MB/s update smoothly without buffering whole videos in RAM.
  const chunkSize = 4 * 1024 * 1024;
  const maxChunkRetries = 2;
  const reusableBuffer = Buffer.allocUnsafe(Math.min(chunkSize, totalBytes));

  const queryCommittedOffset = async (): Promise<{ offset: number; completedMeta?: DriveFileInfo }> => {
    const probeRes = await fetch(uploadUrl, {
      method: 'PUT',
      headers: {
        'Content-Length': '0',
        'Content-Range': `bytes */${totalBytes}`,
      },
      signal: combineTimeoutSignal(20_000, params.signal),
    });
    if (probeRes.status === 308) {
      const rangeHeader = probeRes.headers.get('range') || '';
      const match = rangeHeader.match(/bytes=0-(\d+)/i);
      return { offset: match ? Number(match[1]) + 1 : 0 };
    }
    if (probeRes.ok) {
      return { offset: totalBytes, completedMeta: (await probeRes.json()) as DriveFileInfo };
    }
    const errText = await probeRes.text().catch(() => '');
    const err = new Error(
      `No se pudo consultar progreso de subida reanudable en Drive (HTTP ${probeRes.status}): ${clampText(errText, 180)}`,
    ) as Error & { statusCode?: number };
    err.statusCode = probeRes.status;
    throw err;
  };

  const fd = fs.openSync(params.localFilePath, 'r');
  try {
    let offset = 0;
    let chunkRetries = 0;
    let finalMeta: DriveFileInfo | null = null;

    while (offset < totalBytes) {
      if (params.signal?.aborted) {
        const abortErr = new Error('Subida pausada por el usuario.');
        abortErr.name = 'AbortError';
        throw abortErr;
      }

      const len = Math.min(chunkSize, totalBytes - offset);
      const bytesRead = fs.readSync(fd, reusableBuffer, 0, len, offset);
      const slice = reusableBuffer.subarray(0, bytesRead);
      const end = offset + slice.length - 1;

      try {
        const chunkRes = await fetch(uploadUrl, {
          method: 'PUT',
          headers: {
            'Content-Length': String(slice.length),
            'Content-Range': `bytes ${offset}-${end}/${totalBytes}`,
            'Content-Type': mimeType,
          },
          body: slice,
          signal: combineTimeoutSignal(45_000, params.signal),
        });

        if (chunkRes.status === 308) {
          const rangeHeader = chunkRes.headers.get('range') || '';
          const match = rangeHeader.match(/bytes=0-(\d+)/i);
          const committed = match ? Number(match[1]) + 1 : offset + slice.length;
          const delta = Math.max(0, committed - offset);
          offset = committed;
          chunkRetries = 0;
          params.onProgress?.(offset, totalBytes, delta);
          continue;
        }

        if (chunkRes.ok) {
          finalMeta = (await chunkRes.json()) as DriveFileInfo;
          const delta = Math.max(0, totalBytes - offset);
          offset = totalBytes;
          params.onProgress?.(totalBytes, totalBytes, delta);
          break;
        }

        if (chunkRes.status >= 500 && chunkRetries < maxChunkRetries) {
          chunkRetries += 1;
          await sleepWithSignal(1200 * chunkRetries, params.signal);
          const recovered = await queryCommittedOffset();
          if (recovered.completedMeta?.id) {
            finalMeta = recovered.completedMeta;
            params.onProgress?.(totalBytes, totalBytes, Math.max(0, totalBytes - offset));
            break;
          }
          offset = recovered.offset;
          continue;
        }

        const errText = await chunkRes.text().catch(() => '');
        const err = new Error(
          `Error al subir fragmento a Drive (HTTP ${chunkRes.status}): ${clampText(errText, 180)}`,
        ) as Error & { statusCode?: number };
        err.statusCode = chunkRes.status;
        throw err;
      } catch (err) {
        if (err instanceof Error && err.name === 'AbortError') throw err;
        if (params.signal?.aborted) throw err;
        const statusCode = (err as { statusCode?: number }).statusCode;
        if (statusCode && statusCode >= 400 && statusCode < 500) {
          throw err;
        }
        if (chunkRetries >= maxChunkRetries) {
          throw err;
        }
        chunkRetries += 1;
        await sleepWithSignal(1200 * chunkRetries, params.signal);
        try {
          const recovered = await queryCommittedOffset();
          if (recovered.completedMeta?.id) {
            finalMeta = recovered.completedMeta;
            params.onProgress?.(totalBytes, totalBytes, Math.max(0, totalBytes - offset));
            break;
          }
          offset = recovered.offset;
        } catch (probeErr) {
          if (probeErr instanceof Error && probeErr.name === 'AbortError') throw probeErr;
          if (params.signal?.aborted) throw probeErr;
        }
      }
    }

    if (!finalMeta?.id) {
      throw new Error('Google Drive finalizó sin devolver el ID del archivo.');
    }

    return finalMeta;
  } finally {
    fs.closeSync(fd);
  }
}

export async function listDriveFolderContents(
  token: string,
  folderId: string,
): Promise<DriveFileInfo[]> {
  const params = new URLSearchParams({
    q: `'${escapeDriveQueryValue(folderId)}' in parents and trashed = false`,
    fields: 'files(id,name,mimeType,size,webViewLink,parents,trashed)',
    pageSize: '200',
    orderBy: 'folder,name',
    supportsAllDrives: 'true',
    includeItemsFromAllDrives: 'true',
  });
  const data = await driveJsonFetch<{ files?: DriveFileInfo[] }>(`${DRIVE_API}/files?${params}`, token);
  return data.files || [];
}
