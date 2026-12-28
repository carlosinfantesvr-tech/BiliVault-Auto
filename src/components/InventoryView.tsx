import React, { useMemo, useState } from 'react';
import {
  Check,
  ExternalLink,
  Loader2,
  Play,
  RotateCcw,
  Search,
  Sparkles,
  Trash2,
  X,
} from 'lucide-react';
import {
  ALL_VIDEO_STATUSES,
  INITIAL_CATEGORIES,
  STATUS_LABELS_ES,
  STATUS_TONES,
  buildVideoFilename,
  formatBytes,
  formatDuration,
  isSafeHttpUrl,
  type VideoRecord,
  type VideoStatus,
} from '../shared/catalog.ts';

interface InventoryViewProps {
  videos: VideoRecord[];
  isClassifying: boolean;
  onClassifyBatch: (targets: VideoRecord[]) => Promise<void>;
  onEnqueueVideos: (targets: VideoRecord[]) => Promise<void>;
  onEditClassification: (
    video: VideoRecord,
    patch: { normalizedTitle: string; category: string; subcategory: string; filename: string },
  ) => Promise<void>;
  onRetryVideo: (video: VideoRecord) => Promise<void>;
  onDeleteVideo: (video: VideoRecord) => void;
  onGoExplore: () => void;
}

export const InventoryView: React.FC<InventoryViewProps> = ({
  videos,
  isClassifying,
  onClassifyBatch,
  onEnqueueVideos,
  onEditClassification,
  onRetryVideo,
  onDeleteVideo,
  onGoExplore,
}) => {
  const [searchTerm, setSearchTerm] = useState('');
  const [statusFilter, setStatusFilter] = useState<string>('ALL');
  const [categoryFilter, setCategoryFilter] = useState<string>('ALL');
  const [editingId, setEditingId] = useState<string | null>(null);
  const [draftTitle, setDraftTitle] = useState('');
  const [draftCategory, setDraftCategory] = useState('');
  const [draftSubcategory, setDraftSubcategory] = useState('');

  const availableCategories = useMemo(() => {
    const set = new Set<string>(INITIAL_CATEGORIES);
    for (const v of videos) {
      if (v.category) set.add(v.category);
    }
    return Array.from(set).sort();
  }, [videos]);

  const filtered = useMemo(() => {
    const q = searchTerm.trim().toLowerCase();
    return videos.filter((v) => {
      if (statusFilter !== 'ALL' && v.status !== statusFilter) return false;
      if (categoryFilter !== 'ALL' && v.category !== categoryFilter) return false;
      if (!q) return true;
      return (
        v.originalTitle.toLowerCase().includes(q) ||
        (v.normalizedTitle || '').toLowerCase().includes(q) ||
        v.externalId.toLowerCase().includes(q) ||
        v.category.toLowerCase().includes(q) ||
        v.subcategory.toLowerCase().includes(q) ||
        v.tags.some((t) => t.toLowerCase().includes(q))
      );
    });
  }, [videos, searchTerm, statusFilter, categoryFilter]);

  const unclassifiedVisible = useMemo(
    () => filtered.filter((v) => v.confidence < 0.55 || v.category === 'Needs Review').slice(0, 20),
    [filtered],
  );

  const startEdit = (v: VideoRecord) => {
    setEditingId(v.id);
    setDraftTitle(v.normalizedTitle || v.originalTitle);
    setDraftCategory(v.category || 'Needs Review');
    setDraftSubcategory(v.subcategory || '');
  };

  const commitEdit = async (v: VideoRecord) => {
    const filename = buildVideoFilename(v.orderIndex, draftTitle || v.originalTitle, v.externalId);
    await onEditClassification(v, {
      normalizedTitle: draftTitle.trim() || v.originalTitle,
      category: draftCategory.trim() || 'Needs Review',
      subcategory: draftSubcategory.trim(),
      filename,
    });
    setEditingId(null);
  };

  return (
    <div className="space-y-6">
      <div className="flex flex-col gap-4 border-b border-[#1F2A3D] pb-5 lg:flex-row lg:items-end lg:justify-between">
        <div>
          <h1 className="font-display text-2xl font-semibold tracking-tight text-white">
            Inventario persistente
          </h1>
          <p className="mt-1.5 text-sm text-[#94A3B8] tabular-nums">
            {videos.length} vídeo(s) en total · {filtered.length} mostrado(s)
          </p>
        </div>

        <div className="flex flex-wrap items-center gap-2">
          <button
            type="button"
            disabled={isClassifying || unclassifiedVisible.length === 0}
            onClick={() => onClassifyBatch(unclassifiedVisible)}
            className="inline-flex items-center gap-2 whitespace-nowrap rounded-lg border border-[#2B3B54] bg-[#151D2C] px-3.5 py-2 text-xs font-medium text-[#E2E8F0] transition-colors hover:bg-[#1E293B] disabled:opacity-50"
          >
            {isClassifying ? <Loader2 className="h-3.5 w-3.5 animate-spin" /> : <Sparkles className="h-3.5 w-3.5 text-[#A78BFA]" />}
            Clasificar lote con IA ({unclassifiedVisible.length})
          </button>
          <button
            type="button"
            disabled={filtered.length === 0}
            onClick={() => onEnqueueVideos(filtered.filter((v) => v.status !== 'VERIFIED').slice(0, 50))}
            className="inline-flex items-center gap-2 whitespace-nowrap rounded-lg bg-[#2563EB] px-3.5 py-2 text-xs font-medium text-white transition-colors hover:bg-[#1D4ED8] disabled:opacity-50"
          >
            <Play className="h-3.5 w-3.5" />
            Encolar visibles
          </button>
        </div>
      </div>

      <div className="grid grid-cols-1 gap-3 md:grid-cols-12">
        <div className="relative md:col-span-6">
          <Search className="pointer-events-none absolute left-3 top-1/2 h-4 w-4 -translate-y-1/2 text-[#64748B]" />
          <input
            type="text"
            value={searchTerm}
            onChange={(e) => setSearchTerm(e.target.value)}
            placeholder="Buscar por título, ID, categoría o etiqueta..."
            className="w-full rounded-lg border border-[#243248] bg-[#111827] py-2 pl-9 pr-3 text-sm text-white placeholder:text-[#475569] focus:border-[#3B82F6] focus:outline-none"
          />
        </div>
        <select
          aria-label="Filtrar por estado"
          value={statusFilter}
          onChange={(e) => setStatusFilter(e.target.value)}
          className="rounded-lg border border-[#243248] bg-[#111827] px-3 py-2 text-xs text-[#E2E8F0] focus:border-[#3B82F6] focus:outline-none md:col-span-3"
        >
          <option value="ALL">Todos los estados</option>
          {ALL_VIDEO_STATUSES.map((st: VideoStatus) => (
            <option key={st} value={st}>
              {st} — {STATUS_LABELS_ES[st]}
            </option>
          ))}
        </select>
        <select
          aria-label="Filtrar por categoría"
          value={categoryFilter}
          onChange={(e) => setCategoryFilter(e.target.value)}
          className="rounded-lg border border-[#243248] bg-[#111827] px-3 py-2 text-xs text-[#E2E8F0] focus:border-[#3B82F6] focus:outline-none md:col-span-3"
        >
          <option value="ALL">Todas las categorías</option>
          {availableCategories.map((cat) => (
            <option key={cat} value={cat}>
              {cat}
            </option>
          ))}
        </select>
      </div>

      {videos.length === 0 ? (
        <div className="rounded-xl border border-[#1F2A3D] bg-[#111827] p-10 text-center">
          <h2 className="font-display text-base font-semibold text-white">Inventario vacío</h2>
          <p className="mx-auto mt-2 max-w-md text-sm text-[#94A3B8]">
            Explora una colección pública de Bilibili o importa un manifiesto JSON, CSV o TXT para registrar los vídeos en tu biblioteca persistente.
          </p>
          <button
            type="button"
            onClick={onGoExplore}
            className="mt-5 rounded-lg bg-[#2563EB] px-4 py-2 text-sm font-medium text-white transition-colors hover:bg-[#1D4ED8]"
          >
            Ir al explorador
          </button>
        </div>
      ) : (
        <div className="overflow-x-auto rounded-xl border border-[#1F2A3D] bg-[#111827]">
          <table className="w-full min-w-[960px] text-left text-xs">
            <thead className="border-b border-[#1F2A3D] bg-[#0F1522] text-[#94A3B8]">
              <tr>
                <th className="px-4 py-3 font-medium">#</th>
                <th className="px-4 py-3 font-medium">Título / Archivo</th>
                <th className="px-4 py-3 font-medium">Categoría / Subcategoría</th>
                <th className="px-4 py-3 font-medium">Estado</th>
                <th className="px-4 py-3 text-right font-medium">Confianza</th>
                <th className="px-4 py-3 text-right font-medium">Tamaño</th>
                <th className="px-4 py-3 text-right font-medium">Reintentos</th>
                <th className="px-4 py-3 text-right font-medium">Acciones</th>
              </tr>
            </thead>
            <tbody className="divide-y divide-[#1A2436]">
              {filtered.map((video) => {
                const isEditing = editingId === video.id;
                const displaySize = video.actualSizeBytes || video.estimatedSizeBytes || 0;
                return (
                  <tr key={video.id} className="align-top hover:bg-[#151E2E]">
                    <td className="px-4 py-3 font-mono tabular-nums text-[#64748B]">
                      {video.orderIndex}
                    </td>
                    <td className="max-w-xs px-4 py-3">
                      {isEditing ? (
                        <input
                          type="text"
                          value={draftTitle}
                          onChange={(e) => setDraftTitle(e.target.value)}
                          className="w-full rounded border border-[#3B82F6] bg-[#0B0F17] px-2 py-1 text-xs text-white focus:outline-none"
                        />
                      ) : (
                        <>
                          <div className="font-medium text-[#E2E8F0]">
                            {video.normalizedTitle || video.originalTitle}
                          </div>
                          <div className="mt-0.5 truncate font-mono text-[11px] text-[#64748B]">
                            {video.externalId} · {formatDuration(video.durationSec)}
                            {video.tags.length > 0 ? ` · ${video.tags.slice(0, 3).join(', ')}` : ''}
                          </div>
                          {video.lastError && (
                            <div className="mt-1 text-[11px] text-[#FCA5A5]">
                              {video.errorPhase ? `[${video.errorPhase}] ` : ''}
                              {video.lastError}
                            </div>
                          )}
                        </>
                      )}
                    </td>
                    <td className="px-4 py-3">
                      {isEditing ? (
                        <div className="space-y-1.5">
                          <select
                            value={draftCategory}
                            onChange={(e) => setDraftCategory(e.target.value)}
                            className="w-full rounded border border-[#2B3B54] bg-[#0B0F17] px-2 py-1 text-xs text-white"
                          >
                            {availableCategories.map((c) => (
                              <option key={c} value={c}>
                                {c}
                              </option>
                            ))}
                          </select>
                          <input
                            type="text"
                            value={draftSubcategory}
                            onChange={(e) => setDraftSubcategory(e.target.value)}
                            placeholder="Subcategoría"
                            className="w-full rounded border border-[#2B3B54] bg-[#0B0F17] px-2 py-1 text-xs text-white"
                          />
                        </div>
                      ) : (
                        <div className="text-[#CBD5E1]">
                          <span>{video.category}</span>
                          {video.subcategory ? (
                            <>
                              <span className="mx-1.5 text-[#475569]">/</span>
                              <span className="text-[#94A3B8]">{video.subcategory}</span>
                            </>
                          ) : null}
                        </div>
                      )}
                    </td>
                    <td className="px-4 py-3">
                      <span className={`font-mono text-[11px] font-medium ${STATUS_TONES[video.status]}`}>
                        {video.status}
                      </span>
                      <div className="mt-0.5 text-[11px] text-[#64748B]">
                        {STATUS_LABELS_ES[video.status]}
                      </div>
                    </td>
                    <td className="px-4 py-3 text-right font-mono tabular-nums text-[#CBD5E1]">
                      {Math.round((video.confidence || 0) * 100)}%
                    </td>
                    <td className="px-4 py-3 text-right font-mono tabular-nums text-[#94A3B8]">
                      {displaySize > 0 ? formatBytes(displaySize) : '—'}
                    </td>
                    <td className="px-4 py-3 text-right font-mono tabular-nums text-[#94A3B8]">
                      {video.retryCount} / P{video.retryPass}
                    </td>
                    <td className="px-4 py-3 text-right">
                      <div className="inline-flex items-center gap-1">
                        {isEditing ? (
                          <>
                            <button
                              type="button"
                              onClick={() => commitEdit(video)}
                              title="Guardar cambios"
                              className="rounded p-1.5 text-[#22C55E] hover:bg-[#1E293B]"
                            >
                              <Check className="h-3.5 w-3.5" />
                            </button>
                            <button
                              type="button"
                              onClick={() => setEditingId(null)}
                              title="Cancelar"
                              className="rounded p-1.5 text-[#94A3B8] hover:bg-[#1E293B]"
                            >
                              <X className="h-3.5 w-3.5" />
                            </button>
                          </>
                        ) : (
                          <>
                            <button
                              type="button"
                              onClick={() => startEdit(video)}
                              className="rounded px-2 py-1 text-[11px] text-[#CBD5E1] hover:bg-[#1E293B]"
                            >
                              Editar
                            </button>
                            {(video.status === 'FAILED_FINAL' || video.status === 'RETRY_PENDING') && (
                              <button
                                type="button"
                                onClick={() => onRetryVideo(video)}
                                title="Reintentar"
                                className="rounded p-1.5 text-[#F59E0B] hover:bg-[#1E293B]"
                              >
                                <RotateCcw className="h-3.5 w-3.5" />
                              </button>
                            )}
                            {video.driveWebViewLink && isSafeHttpUrl(video.driveWebViewLink) && (
                              <a
                                href={video.driveWebViewLink}
                                target="_blank"
                                rel="noreferrer"
                                title="Abrir en Google Drive"
                                className="rounded p-1.5 text-[#60A5FA] hover:bg-[#1E293B]"
                              >
                                <ExternalLink className="h-3.5 w-3.5" />
                              </a>
                            )}
                            <button
                              type="button"
                              onClick={() => onDeleteVideo(video)}
                              title="Eliminar registro"
                              className="rounded p-1.5 text-[#94A3B8] hover:bg-[#1E293B] hover:text-[#EF4444]"
                            >
                              <Trash2 className="h-3.5 w-3.5" />
                            </button>
                          </>
                        )}
                      </div>
                    </td>
                  </tr>
                );
              })}
            </tbody>
          </table>
        </div>
      )}
    </div>
  );
};
