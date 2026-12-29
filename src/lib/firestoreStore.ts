import {
  collection,
  deleteDoc,
  doc,
  getDoc,
  getDocs,
  limit,
  orderBy,
  query,
  serverTimestamp,
  setDoc,
  updateDoc,
  where,
  writeBatch,
} from 'firebase/firestore';
import {
  BLUEPRINT_LIMITS,
  DEFAULT_ROOT_FOLDER,
  buildVideoFilename,
  clampText,
  quickOrganizeVideoMetadata,
  sanitizeDocId,
  type CatalogSource,
  type DiscoveredVideoCandidate,
  type DriveFolderMap,
  type LogLevel,
  type LogPhase,
  type PipelineLog,
  type SourceType,
  type VaultProfile,
  type VideoRecord,
  type VideoStatus,
} from '../shared/catalog.ts';
import { OperationType, db, handleFirestoreError } from './firebase.ts';

function userPath(uid: string, sub: string): string {
  return `users/${uid}/${sub}`;
}

export async function ensureVaultProfile(uid: string, displayName?: string | null): Promise<VaultProfile> {
  const colPath = userPath(uid, 'profile');
  const ref = doc(db, colPath, 'main');
  try {
    const snap = await getDoc(ref);
    if (snap.exists()) {
      return snap.data() as VaultProfile;
    }
    const created: VaultProfile = {
      ownerId: uid,
      displayName: clampText(displayName || 'Operador', 120),
      driveRootFolderName: DEFAULT_ROOT_FOLDER,
      batchSize: 20,
      maxConcurrency: 4,
      maxRetries: 5,
      engineStatus: 'idle',
      automationEnabled: false,
      scheduleIntervalMinutes: 60,
      createdAt: serverTimestamp(),
      updatedAt: serverTimestamp(),
    };
    await setDoc(ref, created);
    return created;
  } catch (error) {
    handleFirestoreError(error, OperationType.WRITE, `${colPath}/main`);
  }
}

export async function updateVaultProfile(
  uid: string,
  patch: Partial<
    Pick<
      VaultProfile,
      | 'displayName'
      | 'driveRootFolderId'
      | 'driveRootFolderName'
      | 'batchSize'
      | 'maxConcurrency'
      | 'maxRetries'
      | 'engineStatus'
      | 'automationEnabled'
      | 'scheduleIntervalMinutes'
      | 'lastRunAt'
      | 'nextRunAt'
    >
  >,
): Promise<void> {
  const path = userPath(uid, 'profile');
  const ref = doc(db, path, 'main');
  const safePatch: Record<string, unknown> = { updatedAt: serverTimestamp() };
  if (patch.displayName !== undefined) safePatch.displayName = clampText(patch.displayName, 120);
  if (patch.driveRootFolderId !== undefined) safePatch.driveRootFolderId = clampText(patch.driveRootFolderId, BLUEPRINT_LIMITS.driveId);
  if (patch.driveRootFolderName !== undefined) safePatch.driveRootFolderName = clampText(patch.driveRootFolderName || DEFAULT_ROOT_FOLDER, 160);
  if (patch.batchSize !== undefined) safePatch.batchSize = Math.max(1, Math.min(100, Math.round(patch.batchSize)));
  if (patch.maxConcurrency !== undefined) safePatch.maxConcurrency = Math.max(1, Math.min(10, Math.round(patch.maxConcurrency)));
  if (patch.maxRetries !== undefined) safePatch.maxRetries = Math.max(1, Math.min(10, Math.round(patch.maxRetries)));
  if (patch.engineStatus !== undefined) safePatch.engineStatus = patch.engineStatus;
  if (patch.automationEnabled !== undefined) safePatch.automationEnabled = Boolean(patch.automationEnabled);
  if (patch.scheduleIntervalMinutes !== undefined) safePatch.scheduleIntervalMinutes = Math.max(5, Math.min(10080, Math.round(patch.scheduleIntervalMinutes)));
  if (patch.lastRunAt !== undefined) safePatch.lastRunAt = clampText(patch.lastRunAt, 64);
  if (patch.nextRunAt !== undefined) safePatch.nextRunAt = clampText(patch.nextRunAt, 64);
  try {
    await updateDoc(ref, safePatch);
  } catch (error) {
    handleFirestoreError(error, OperationType.UPDATE, `${path}/main`);
  }
}

export async function loadAllWorkspaceData(uid: string): Promise<{
  profile: VaultProfile;
  sources: CatalogSource[];
  videos: VideoRecord[];
  logs: PipelineLog[];
  folders: DriveFolderMap[];
}> {
  const profile = await ensureVaultProfile(uid);

  const fetchCollection = async <T>(sub: string, maxDocs: number, orderField?: string): Promise<T[]> => {
    const colPath = userPath(uid, sub);
    try {
      const colRef = collection(db, colPath);
      const q = orderField
        ? query(colRef, where('ownerId', '==', uid), orderBy(orderField, 'desc'), limit(maxDocs))
        : query(colRef, where('ownerId', '==', uid), limit(maxDocs));
      const snap = await getDocs(q);
      return snap.docs.map((d) => ({ id: d.id, ...(d.data() as Record<string, unknown>) }) as T);
    } catch (error) {
      handleFirestoreError(error, OperationType.LIST, colPath);
    }
  };

  const [sources, videos, logs, folders] = await Promise.all([
    fetchCollection<CatalogSource>('sources', 50),
    fetchCollection<VideoRecord>('videos', 1000),
    fetchCollection<PipelineLog>('logs', 120, 'createdAt'),
    fetchCollection<DriveFolderMap>('folders', 100),
  ]);

  videos.sort((a, b) => (a.orderIndex || 0) - (b.orderIndex || 0));
  return { profile, sources, videos, logs, folders };
}

export async function addLogEntry(
  uid: string,
  level: LogLevel,
  phase: LogPhase,
  message: string,
  videoId?: string,
): Promise<PipelineLog> {
  const colPath = userPath(uid, 'logs');
  const id = sanitizeDocId(`log_${Date.now()}_${Math.random().toString(36).slice(2, 7)}`);
  const payload: Record<string, unknown> = {
    ownerId: uid,
    level,
    phase,
    message: clampText(message, BLUEPRINT_LIMITS.logMessage) || 'Evento registrado.',
    createdAt: serverTimestamp(),
  };
  if (videoId) payload.videoId = sanitizeDocId(videoId);
  try {
    await setDoc(doc(db, colPath, id), payload);
    return {
      id,
      ownerId: uid,
      videoId,
      level,
      phase,
      message: payload.message as string,
      createdAt: new Date().toISOString(),
    };
  } catch (error) {
    handleFirestoreError(error, OperationType.CREATE, `${colPath}/${id}`);
  }
}

export async function upsertCatalogSource(
  uid: string,
  input: {
    id?: string;
    name: string;
    sourceType: SourceType;
    url: string;
    totalDiscovered: number;
    status?: 'active' | 'scanning' | 'error' | 'paused';
    lastError?: string;
  },
): Promise<CatalogSource> {
  const colPath = userPath(uid, 'sources');
  const id = sanitizeDocId(input.id || `src_${Date.now()}`);
  const ref = doc(db, colPath, id);
  const nowIso = new Date().toISOString();

  try {
    const snap = await getDoc(ref);
    if (snap.exists()) {
      await updateDoc(ref, {
        name: clampText(input.name, 160),
        url: clampText(input.url, BLUEPRINT_LIMITS.url),
        lastScannedAt: nowIso,
        totalDiscovered: Math.max(0, input.totalDiscovered),
        status: input.status || 'active',
        lastError: clampText(input.lastError || '', 400),
        updatedAt: serverTimestamp(),
      });
      return { id, ...(snap.data() as Omit<CatalogSource, 'id'>), lastScannedAt: nowIso, totalDiscovered: input.totalDiscovered };
    }
    const created: Record<string, unknown> = {
      ownerId: uid,
      name: clampText(input.name, 160) || 'Origen',
      sourceType: input.sourceType,
      url: clampText(input.url, BLUEPRINT_LIMITS.url),
      lastScannedAt: nowIso,
      totalDiscovered: Math.max(0, input.totalDiscovered),
      status: input.status || 'active',
      lastError: clampText(input.lastError || '', 400),
      createdAt: serverTimestamp(),
      updatedAt: serverTimestamp(),
    };
    await setDoc(ref, created);
    return {
      id,
      ownerId: uid,
      name: created.name as string,
      sourceType: input.sourceType,
      url: created.url as string,
      lastScannedAt: nowIso,
      totalDiscovered: created.totalDiscovered as number,
      status: created.status as CatalogSource['status'],
      lastError: created.lastError as string,
    };
  } catch (error) {
    handleFirestoreError(error, OperationType.WRITE, `${colPath}/${id}`);
  }
}

export async function deleteCatalogSource(uid: string, sourceId: string): Promise<void> {
  const path = userPath(uid, 'sources');
  try {
    await deleteDoc(doc(db, path, sanitizeDocId(sourceId)));
  } catch (error) {
    handleFirestoreError(error, OperationType.DELETE, `${path}/${sourceId}`);
  }
}

export async function saveDiscoveredVideos(
  uid: string,
  sourceId: string,
  candidates: DiscoveredVideoCandidate[],
  existingVideos: VideoRecord[],
): Promise<{ added: number; duplicatesMarked: number }> {
  const colPath = userPath(uid, 'videos');
  const byCanonical = new Map<string, string>();
  const byExtId = new Map<string, string>();
  for (const v of existingVideos) {
    byCanonical.set(v.canonicalUrl, v.id);
    byExtId.set(v.externalId, v.id);
  }

  let added = 0;
  let duplicatesMarked = 0;
  let maxOrder = existingVideos.reduce((acc, v) => Math.max(acc, v.orderIndex || 0), 0);

  // Write in chunks of 400 (Firestore batch limit is 500)
  const chunkSize = 400;
  for (let i = 0; i < candidates.length; i += chunkSize) {
    const slice = candidates.slice(i, i + chunkSize);
    const batch = writeBatch(db);
    let ops = 0;

    for (const c of slice) {
      const existingByUrl = byCanonical.get(c.canonicalUrl);
      const existingById = byExtId.get(c.externalId);
      const dupId = existingByUrl || existingById;
      if (dupId) {
        duplicatesMarked += 1;
        continue;
      }

      maxOrder += 1;
      const vidId = sanitizeDocId(`vid_${c.externalId}`);
      const ref = doc(db, colPath, vidId);
      const organized = quickOrganizeVideoMetadata(c.originalTitle || c.externalId, c.description || '', c.category || '');
      const hasExplicitSub = Boolean(c.subcategory && c.subcategory.trim());
      const finalCategory = organized.category || c.category || 'Needs Review';
      const finalSubcategory = hasExplicitSub ? c.subcategory!.trim() : organized.subcategory;
      const finalTitle = organized.normalizedTitle || c.originalTitle || c.externalId;
      const payload: Record<string, unknown> = {
        ownerId: uid,
        sourceId: sanitizeDocId(sourceId),
        externalId: clampText(c.externalId, BLUEPRINT_LIMITS.externalId),
        originalTitle: clampText(c.originalTitle || c.externalId, BLUEPRINT_LIMITS.title),
        normalizedTitle: clampText(finalTitle, BLUEPRINT_LIMITS.title),
        filename: buildVideoFilename(maxOrder, finalTitle, c.externalId),
        description: clampText(c.description || '', BLUEPRINT_LIMITS.description),
        sourceUrl: clampText(c.sourceUrl, BLUEPRINT_LIMITS.url),
        canonicalUrl: clampText(c.canonicalUrl, BLUEPRINT_LIMITS.url),
        category: clampText(finalCategory, BLUEPRINT_LIMITS.category),
        subcategory: clampText(finalSubcategory, BLUEPRINT_LIMITS.subcategory),
        tags: organized.tags,
        confidence: organized.confidence,
        needsReview: organized.needsReview,
        estimatedSizeBytes: Math.max(0, Number(c.estimatedSizeBytes || 0)),
        actualSizeBytes: 0,
        durationSec: Math.max(0, Number(c.durationSec || 0)),
        status: 'PENDING' as VideoStatus,
        retryCount: 0,
        retryPass: 0,
        isDuplicate: false,
        orderIndex: maxOrder,
        createdAt: serverTimestamp(),
        updatedAt: serverTimestamp(),
      };

      batch.set(ref, payload);
      byCanonical.set(c.canonicalUrl, vidId);
      byExtId.set(c.externalId, vidId);
      added += 1;
      ops += 1;
    }

    if (ops > 0) {
      try {
        await batch.commit();
      } catch (error) {
        handleFirestoreError(error, OperationType.WRITE, colPath);
      }
    }
  }

  return { added, duplicatesMarked };
}

export async function updateVideoClassification(
  uid: string,
  videoId: string,
  data: {
    normalizedTitle: string;
    filename: string;
    category: string;
    subcategory: string;
    tags: string[];
    confidence: number;
    needsReview: boolean;
    status?: VideoStatus;
  },
): Promise<void> {
  const path = userPath(uid, 'videos');
  const safeId = sanitizeDocId(videoId);
  try {
    await updateDoc(doc(db, path, safeId), {
      normalizedTitle: clampText(data.normalizedTitle, BLUEPRINT_LIMITS.title),
      filename: clampText(data.filename, BLUEPRINT_LIMITS.filename),
      category: clampText(data.category, BLUEPRINT_LIMITS.category) || 'Needs Review',
      subcategory: clampText(data.subcategory || '', BLUEPRINT_LIMITS.subcategory),
      tags: data.tags.slice(0, BLUEPRINT_LIMITS.maxTags).map((t) => clampText(t, BLUEPRINT_LIMITS.tag)),
      confidence: Math.max(0, Math.min(1, Number(data.confidence || 0))),
      needsReview: Boolean(data.needsReview),
      status: data.status || 'CLASSIFIED',
      updatedAt: serverTimestamp(),
    });
  } catch (error) {
    handleFirestoreError(error, OperationType.UPDATE, `${path}/${safeId}`);
  }
}

export async function syncVideoRuntimeProgress(
  uid: string,
  videoId: string,
  patch: {
    status: VideoStatus;
    retryCount?: number;
    retryPass?: number;
    lastError?: string;
    errorPhase?: string;
    actualSizeBytes?: number;
    driveFileId?: string;
    driveFolderId?: string;
    driveFolderPath?: string;
    driveWebViewLink?: string;
    verifiedAt?: string;
    downloadedAt?: string;
  },
): Promise<void> {
  const path = userPath(uid, 'videos');
  const safeId = sanitizeDocId(videoId);
  const safePatch: Record<string, unknown> = {
    status: patch.status,
    updatedAt: serverTimestamp(),
  };
  if (patch.retryCount !== undefined) safePatch.retryCount = Math.max(0, Math.min(20, patch.retryCount));
  if (patch.retryPass !== undefined) safePatch.retryPass = Math.max(0, Math.min(5, patch.retryPass));
  if (patch.lastError !== undefined) safePatch.lastError = clampText(patch.lastError, BLUEPRINT_LIMITS.error);
  if (patch.errorPhase !== undefined) safePatch.errorPhase = clampText(patch.errorPhase, BLUEPRINT_LIMITS.errorPhase);
  if (patch.actualSizeBytes !== undefined) safePatch.actualSizeBytes = Math.max(0, patch.actualSizeBytes);
  if (patch.driveFileId !== undefined) safePatch.driveFileId = clampText(patch.driveFileId, BLUEPRINT_LIMITS.driveId);
  if (patch.driveFolderId !== undefined) safePatch.driveFolderId = clampText(patch.driveFolderId, BLUEPRINT_LIMITS.driveId);
  if (patch.driveFolderPath !== undefined) safePatch.driveFolderPath = clampText(patch.driveFolderPath, BLUEPRINT_LIMITS.drivePath);
  if (patch.driveWebViewLink !== undefined) safePatch.driveWebViewLink = clampText(patch.driveWebViewLink, BLUEPRINT_LIMITS.driveLink);
  if (patch.verifiedAt !== undefined) safePatch.verifiedAt = clampText(patch.verifiedAt, 64);
  if (patch.downloadedAt !== undefined) safePatch.downloadedAt = clampText(patch.downloadedAt, 64);

  try {
    await updateDoc(doc(db, path, safeId), safePatch);
  } catch (error) {
    handleFirestoreError(error, OperationType.UPDATE, `${path}/${safeId}`);
  }
}

export async function resetVideoForRetry(uid: string, videoId: string): Promise<void> {
  const path = userPath(uid, 'videos');
  const safeId = sanitizeDocId(videoId);
  try {
    await updateDoc(doc(db, path, safeId), {
      status: 'PENDING',
      retryCount: 0,
      retryPass: 0,
      lastError: '',
      errorPhase: '',
      nextRetryAt: '',
      updatedAt: serverTimestamp(),
    });
  } catch (error) {
    handleFirestoreError(error, OperationType.UPDATE, `${path}/${safeId}`);
  }
}

export async function deleteVideoRecord(uid: string, videoId: string): Promise<void> {
  const path = userPath(uid, 'videos');
  try {
    await deleteDoc(doc(db, path, sanitizeDocId(videoId)));
  } catch (error) {
    handleFirestoreError(error, OperationType.DELETE, `${path}/${videoId}`);
  }
}

export async function saveFolderMapping(
  uid: string,
  mapping: { category: string; subcategory?: string; folderPath: string; driveFolderId: string; parentFolderId?: string },
): Promise<void> {
  const colPath = userPath(uid, 'folders');
  const id = sanitizeDocId(mapping.folderPath.replace(/\//g, '__'));
  const ref = doc(db, colPath, id);
  try {
    const snap = await getDoc(ref);
    if (snap.exists()) {
      await updateDoc(ref, {
        category: clampText(mapping.category, BLUEPRINT_LIMITS.category),
        subcategory: clampText(mapping.subcategory || '', BLUEPRINT_LIMITS.subcategory),
        folderPath: clampText(mapping.folderPath, BLUEPRINT_LIMITS.drivePath),
        driveFolderId: clampText(mapping.driveFolderId, BLUEPRINT_LIMITS.driveId),
        parentFolderId: clampText(mapping.parentFolderId || '', BLUEPRINT_LIMITS.driveId),
        updatedAt: serverTimestamp(),
      });
    } else {
      await setDoc(ref, {
        ownerId: uid,
        category: clampText(mapping.category, BLUEPRINT_LIMITS.category),
        subcategory: clampText(mapping.subcategory || '', BLUEPRINT_LIMITS.subcategory),
        folderPath: clampText(mapping.folderPath, BLUEPRINT_LIMITS.drivePath),
        driveFolderId: clampText(mapping.driveFolderId, BLUEPRINT_LIMITS.driveId),
        parentFolderId: clampText(mapping.parentFolderId || '', BLUEPRINT_LIMITS.driveId),
        createdAt: serverTimestamp(),
        updatedAt: serverTimestamp(),
      });
    }
  } catch (error) {
    handleFirestoreError(error, OperationType.WRITE, `${colPath}/${id}`);
  }
}
