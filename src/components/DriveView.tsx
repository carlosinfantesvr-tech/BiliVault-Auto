import React, { useMemo, useState } from 'react';
import {
  AlertCircle,
  CheckCircle2,
  ExternalLink,
  Folder,
  FolderSync,
  Loader2,
  RefreshCw,
} from 'lucide-react';
import {
  DEFAULT_ROOT_FOLDER,
  formatBytes,
  isSafeHttpUrl,
  type DriveFolderMap,
  type VaultProfile,
  type VideoRecord,
} from '../shared/catalog.ts';
import { apiFetch } from '../lib/api.ts';

interface DriveItem {
  id: string;
  name: string;
  mimeType?: string;
  size?: string;
  webViewLink?: string;
}

interface DriveViewProps {
  profile: VaultProfile;
  videos: VideoRecord[];
  folders: DriveFolderMap[];
  hasDriveToken: boolean;
  onReconnectDrive: () => Promise<void>;
  onSyncRootFolder: (folderName: string) => Promise<{ folderId: string; contents: DriveItem[] } | null>;
  onSyncCategories: () => Promise<void>;
}

export const DriveView: React.FC<DriveViewProps> = ({
  profile,
  videos,
  folders,
  hasDriveToken,
  onReconnectDrive,
  onSyncRootFolder,
  onSyncCategories,
}) => {
  const [rootName, setRootName] = useState(profile.driveRootFolderName || DEFAULT_ROOT_FOLDER);
  const [busy, setBusy] = useState(false);
  const [syncingCats, setSyncingCats] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [driveContents, setDriveContents] = useState<DriveItem[]>([]);
  const [verifying, setVerifying] = useState(false);
  const [verifyMessage, setVerifyMessage] = useState<string | null>(null);

  // Only show categories that actually have videos (never create empty folders unnecessarily).
  const activeCategories = useMemo(() => {
    const map = new Map<string, { category: string; subcategory: string; count: number }>();
    for (const v of videos) {
      if (v.isDuplicate) continue;
      const cat = v.category || 'Miscellaneous';
      const sub = v.subcategory || '';
      const key = `${cat}::${sub}`;
      const existing = map.get(key);
      if (existing) {
        existing.count += 1;
      } else {
        map.set(key, { category: cat, subcategory: sub, count: 1 });
      }
    }
    return Array.from(map.values()).sort((a, b) => a.category.localeCompare(b.category));
  }, [videos]);

  const handleConnectAndSync = async () => {
    setBusy(true);
    setError(null);
    try {
      const res = await onSyncRootFolder(rootName.trim() || DEFAULT_ROOT_FOLDER);
      if (res) {
        setDriveContents(res.contents);
      }
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Error sincronizando Google Drive.');
    } finally {
      setBusy(false);
    }
  };

  const handleListCurrent = async () => {
    if (!profile.driveRootFolderId) return;
    setBusy(true);
    setError(null);
    try {
      const data = await apiFetch<{ files: DriveItem[] }>(
        `/api/drive/list?folderId=${encodeURIComponent(profile.driveRootFolderId)}`,
        { method: 'GET' },
        { requireDriveToken: true },
      );
      setDriveContents(data.files || []);
    } catch (err) {
      setError(err instanceof Error ? err.message : 'No se pudo leer el contenido de Drive.');
    } finally {
      setBusy(false);
    }
  };

  const handleSyncActiveCats = async () => {
    setSyncingCats(true);
    setError(null);
    try {
      await onSyncCategories();
      await handleListCurrent();
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Error creando carpetas en Google Drive.');
    } finally {
      setSyncingCats(false);
    }
  };

  const handleVerifyUploaded = async () => {
    setVerifying(true);
    setVerifyMessage(null);
    setError(null);
    try {
      const targets = videos.filter((v) => v.driveFileId && !v.isDuplicate);
      const verifiedMissingId = videos.filter(
        (v) => v.status === 'VERIFIED' && !v.driveFileId && !v.isDuplicate,
      ).length;
      if (targets.length === 0) {
        setVerifyMessage(
          verifiedMissingId > 0
            ? `Hay ${verifiedMissingId} vídeo(s) marcados como completados sin driveFileId registrado.`
            : 'Todavía no hay archivos con driveFileId registrados para verificar.',
        );
        return;
      }
      let okCount = 0;
      let missingCount = 0;
      for (let i = 0; i < targets.length; i += 1) {
        const v = targets[i];
        setVerifyMessage(`Verificando en Google Drive ${i + 1} / ${targets.length}...`);
        const res = await apiFetch<{ verified: boolean }>(
          '/api/drive/verify-file',
          { method: 'POST', body: JSON.stringify({ fileId: v.driveFileId }) },
          { requireDriveToken: true },
        );
        if (res.verified) okCount += 1;
        else missingCount += 1;
      }
      const missingIdNote =
        verifiedMissingId > 0 ? `, ${verifiedMissingId} sin driveFileId en base de datos` : '';
      setVerifyMessage(
        `Verificación real completada (${targets.length} revisados): ${okCount} confirmado(s) en Drive, ${missingCount} no encontrado(s)${missingIdNote}.`,
      );
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Error verificando archivos en Drive.');
    } finally {
      setVerifying(false);
    }
  };

  return (
    <div className="space-y-8">
      <div className="flex flex-col gap-4 border-b border-[#1F2A3D] pb-5 sm:flex-row sm:items-end sm:justify-between">
        <div>
          <h1 className="font-display text-2xl font-semibold tracking-tight text-white">
            Sincronización con Google Drive
          </h1>
          <p className="mt-1.5 text-sm text-[#94A3B8]">
            Gestiona la carpeta raíz <strong className="text-[#E2E8F0]">{profile.driveRootFolderName}</strong>, evita carpetas vacías y verifica archivos reales antes de completar cada tarea.
          </p>
        </div>

        {!hasDriveToken && (
          <button
            type="button"
            onClick={onReconnectDrive}
            className="whitespace-nowrap rounded-lg bg-[#2563EB] px-4 py-2 text-sm font-medium text-white hover:bg-[#1D4ED8]"
          >
            Reconectar Google Drive
          </button>
        )}
      </div>

      {!hasDriveToken && (
        <div className="flex items-start gap-3 rounded-xl border border-[#78350F] bg-[#451A03]/30 p-4 text-sm text-[#FCD34D]">
          <AlertCircle className="mt-0.5 h-4 w-4 shrink-0" />
          <span>
            Tu sesión de Google Drive no tiene un token activo en memoria en esta pestaña. Pulsa «Reconectar Google Drive» para autorizar el acceso temporal sin almacenar credenciales en disco.
          </span>
        </div>
      )}

      <section className="rounded-xl border border-[#1F2A3D] bg-[#111827] p-6 space-y-4">
        <div className="flex flex-col gap-4 lg:flex-row lg:items-end">
          <div className="flex-1">
            <label htmlFor="drive-root-input" className="block text-xs font-medium text-[#CBD5E1]">
              Carpeta principal de destino en Google Drive
            </label>
            <input
              id="drive-root-input"
              type="text"
              value={rootName}
              onChange={(e) => setRootName(e.target.value)}
              className="mt-2 w-full rounded-lg border border-[#243248] bg-[#0B0F17] px-3 py-2.5 text-sm text-white focus:border-[#3B82F6] focus:outline-none"
            />
          </div>
          <div className="flex flex-wrap items-center gap-2">
            <button
              type="button"
              disabled={busy || !hasDriveToken}
              onClick={handleConnectAndSync}
              className="inline-flex items-center gap-2 whitespace-nowrap rounded-lg bg-[#2563EB] px-4 py-2.5 text-sm font-medium text-white hover:bg-[#1D4ED8] disabled:opacity-50"
            >
              {busy ? <Loader2 className="h-4 w-4 animate-spin" /> : <FolderSync className="h-4 w-4" />}
              Asegurar carpeta raíz
            </button>
            <button
              type="button"
              disabled={syncingCats || !hasDriveToken || activeCategories.length === 0}
              onClick={handleSyncActiveCats}
              className="inline-flex items-center gap-2 whitespace-nowrap rounded-lg border border-[#2B3B54] bg-[#151D2C] px-4 py-2.5 text-sm font-medium text-[#E2E8F0] hover:bg-[#1E293B] disabled:opacity-50"
            >
              {syncingCats ? <Loader2 className="h-4 w-4 animate-spin" /> : <Folder className="h-4 w-4" />}
              Sincronizar categorías activas ({activeCategories.length})
            </button>
            <button
              type="button"
              disabled={verifying || !hasDriveToken}
              onClick={handleVerifyUploaded}
              className="inline-flex items-center gap-2 whitespace-nowrap rounded-lg border border-[#2B3B54] bg-[#151D2C] px-4 py-2.5 text-sm font-medium text-[#E2E8F0] hover:bg-[#1E293B] disabled:opacity-50"
            >
              {verifying ? <Loader2 className="h-4 w-4 animate-spin" /> : <RefreshCw className="h-4 w-4" />}
              Verificar archivos
            </button>
          </div>
        </div>

        <div className="text-xs text-[#64748B] font-mono">
          ID raíz actual: {profile.driveRootFolderId || 'Sin vincular todavía'}
        </div>
      </section>

      {error && (
        <div className="flex items-start gap-3 rounded-xl border border-[#7F1D1D] bg-[#450A0A]/30 p-4 text-sm text-[#FCA5A5]">
          <AlertCircle className="mt-0.5 h-4 w-4 shrink-0" />
          <span>{error}</span>
        </div>
      )}

      {verifyMessage && (
        <div className="flex items-start gap-3 rounded-xl border border-[#14532D] bg-[#052E16]/30 p-4 text-sm text-[#86EFAC]">
          <CheckCircle2 className="mt-0.5 h-4 w-4 shrink-0" />
          <span>{verifyMessage}</span>
        </div>
      )}

      <div className="grid grid-cols-1 gap-6 lg:grid-cols-2">
        <section className="rounded-xl border border-[#1F2A3D] bg-[#111827] overflow-hidden">
          <div className="flex items-center justify-between border-b border-[#1F2A3D] px-5 py-4">
            <h2 className="font-display text-sm font-semibold text-white">Contenido real en Drive</h2>
            <button
              type="button"
              disabled={!profile.driveRootFolderId || !hasDriveToken || busy}
              onClick={handleListCurrent}
              className="text-xs font-medium text-[#60A5FA] hover:text-[#93C5FD] disabled:opacity-40"
            >
              Actualizar
            </button>
          </div>
          {driveContents.length === 0 ? (
            <div className="p-6 text-sm text-[#94A3B8]">
              Pulsa «Asegurar carpeta raíz» o «Actualizar» para listar los archivos y carpetas reales dentro de Google Drive.
            </div>
          ) : (
            <div className="divide-y divide-[#1A2436]">
              {driveContents.map((item) => {
                const isFolder = item.mimeType === 'application/vnd.google-apps.folder';
                return (
                  <div key={item.id} className="flex items-center justify-between px-5 py-3 text-xs">
                    <div className="min-w-0">
                      <div className="truncate font-medium text-[#E2E8F0]">
                        {isFolder ? '[Carpeta] ' : ''}
                        {item.name}
                      </div>
                      <div className="font-mono text-[11px] text-[#64748B]">
                        {item.id}
                        {!isFolder && item.size ? ` · ${formatBytes(Number(item.size))}` : ''}
                      </div>
                    </div>
                    {item.webViewLink && isSafeHttpUrl(item.webViewLink) && (
                      <a
                        href={item.webViewLink}
                        target="_blank"
                        rel="noreferrer"
                        className="ml-3 shrink-0 text-[#60A5FA] hover:text-[#93C5FD]"
                      >
                        <ExternalLink className="h-3.5 w-3.5" />
                      </a>
                    )}
                  </div>
                );
              })}
            </div>
          )}
        </section>

        <section className="rounded-xl border border-[#1F2A3D] bg-[#111827] overflow-hidden">
          <div className="border-b border-[#1F2A3D] px-5 py-4">
            <h2 className="font-display text-sm font-semibold text-white">
              Mapa de carpetas mapeadas ({folders.length})
            </h2>
            <p className="mt-0.5 text-xs text-[#64748B]">
              Solo se crean subcarpetas para categorías que realmente contienen vídeos.
            </p>
          </div>
          {folders.length === 0 ? (
            <div className="p-6 text-sm text-[#94A3B8]">
              No hay subcarpetas sincronizadas todavía. Cuando clasifiques vídeos y sincronices, aparecerán aquí con su ID de Drive.
            </div>
          ) : (
            <div className="divide-y divide-[#1A2436]">
              {folders.map((f) => (
                <div key={f.id} className="flex items-center justify-between px-5 py-3 text-xs">
                  <span className="truncate text-[#E2E8F0]">{f.folderPath}</span>
                  <span className="ml-3 shrink-0 font-mono text-[11px] text-[#64748B]">
                    {f.driveFolderId}
                  </span>
                </div>
              ))}
            </div>
          )}
        </section>
      </div>
    </div>
  );
};
