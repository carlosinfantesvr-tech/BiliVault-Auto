import React, { useState } from 'react';
import {
  AlertCircle,
  CheckCircle2,
  FileText,
  Globe,
  Loader2,
  Plus,
  Search,
  Trash2,
} from 'lucide-react';
import {
  DEFAULT_ORIGIN_URL,
  formatDuration,
  type CatalogSource,
  type DiscoveredVideoCandidate,
  type SourceType,
} from '../shared/catalog.ts';
import { apiFetch } from '../lib/api.ts';

interface ExploreResponse {
  sourceType: SourceType;
  sourceTitle: string;
  totalReported: number;
  pagesScanned: number;
  duplicatesSkipped: number;
  items: DiscoveredVideoCandidate[];
  warnings: string[];
  notes: string[];
}

interface ExplorerViewProps {
  sources: CatalogSource[];
  onSaveDiscovered: (
    sourceName: string,
    sourceType: SourceType,
    sourceUrl: string,
    items: DiscoveredVideoCandidate[],
    warnings: string[],
  ) => Promise<void>;
  onDeleteSource: (source: CatalogSource) => void;
}

export const ExplorerView: React.FC<ExplorerViewProps> = ({
  sources,
  onSaveDiscovered,
  onDeleteSource,
}) => {
  const [mode, setMode] = useState<'url' | 'manifest'>('url');
  const [urlInput, setUrlInput] = useState(DEFAULT_ORIGIN_URL);
  const [maxItems, setMaxItems] = useState(500);
  const [manifestText, setManifestText] = useState('');
  const [manifestName, setManifestName] = useState('Catálogo importado');
  const [loading, setLoading] = useState(false);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [result, setResult] = useState<ExploreResponse | null>(null);

  const handleExploreUrl = async (e: React.FormEvent) => {
    e.preventDefault();
    setLoading(true);
    setError(null);
    setResult(null);
    try {
      const data = await apiFetch<ExploreResponse>('/api/catalog/explore', {
        method: 'POST',
        body: JSON.stringify({ url: urlInput.trim(), maxItems }),
      });
      setResult(data);
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Error explorando el origen.');
    } finally {
      setLoading(false);
    }
  };

  const handleParseManifest = async (e: React.FormEvent) => {
    e.preventDefault();
    setLoading(true);
    setError(null);
    setResult(null);
    try {
      const data = await apiFetch<ExploreResponse>('/api/catalog/import', {
        method: 'POST',
        body: JSON.stringify({ content: manifestText, maxItems }),
      });
      setResult({ ...data, sourceTitle: manifestName.trim() || data.sourceTitle });
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Error analizando el manifiesto.');
    } finally {
      setLoading(false);
    }
  };

  const handleFileUpload = (e: React.ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files?.[0];
    if (!file) return;
    const reader = new FileReader();
    reader.onload = () => {
      setManifestText(String(reader.result || ''));
      setManifestName(file.name.replace(/\.[^.]+$/, ''));
    };
    reader.readAsText(file);
  };

  const handleCommitToInventory = async () => {
    if (!result) return;
    setSaving(true);
    try {
      await onSaveDiscovered(
        result.sourceTitle,
        result.sourceType,
        mode === 'url' ? urlInput.trim() : `manifest://${encodeURIComponent(result.sourceTitle)}`,
        result.items,
        result.warnings,
      );
      setResult(null);
    } finally {
      setSaving(false);
    }
  };

  return (
    <div className="space-y-8">
      <div className="flex flex-col gap-4 border-b border-[#1F2A3D] pb-5 sm:flex-row sm:items-end sm:justify-between">
        <div>
          <h1 className="font-display text-2xl font-semibold tracking-tight text-white">
            Explorador de catálogo
          </h1>
          <p className="mt-1.5 text-sm text-[#94A3B8]">
            Inspecciona instancias de BiliVault, colecciones públicas paginadas de Bilibili o importa manifiestos JSON, CSV o TXT.
          </p>
        </div>

        <div className="flex items-center gap-1 rounded-lg bg-[#111827] p-1 border border-[#1F2A3D] self-start">
          <button
            type="button"
            onClick={() => {
              setMode('url');
              setError(null);
            }}
            className={`whitespace-nowrap rounded-md px-3.5 py-1.5 text-xs font-medium transition-colors ${
              mode === 'url' ? 'bg-[#2563EB] text-white' : 'text-[#94A3B8] hover:text-white'
            }`}
          >
            URL remota / Bilibili
          </button>
          <button
            type="button"
            onClick={() => {
              setMode('manifest');
              setError(null);
            }}
            className={`whitespace-nowrap rounded-md px-3.5 py-1.5 text-xs font-medium transition-colors ${
              mode === 'manifest' ? 'bg-[#2563EB] text-white' : 'text-[#94A3B8] hover:text-white'
            }`}
          >
            Importar manifiesto
          </button>
        </div>
      </div>

      {mode === 'url' ? (
        <form
          onSubmit={handleExploreUrl}
          className="rounded-xl border border-[#1F2A3D] bg-[#111827] p-6 space-y-4"
        >
          <div className="grid grid-cols-1 gap-4 lg:grid-cols-12">
            <div className="lg:col-span-9">
              <label htmlFor="explore-url" className="block text-xs font-medium text-[#CBD5E1]">
                URL de origen (Bilibili colección, serie, favoritos, vídeo multiparte o instancia BiliVault)
              </label>
              <div className="relative mt-2">
                <Globe className="pointer-events-none absolute left-3 top-1/2 h-4 w-4 -translate-y-1/2 text-[#64748B]" />
                <input
                  id="explore-url"
                  type="url"
                  required
                  value={urlInput}
                  onChange={(e) => setUrlInput(e.target.value)}
                  placeholder="https://space.bilibili.com/.../lists/... o https://bilivault.onrender.com"
                  className="w-full rounded-lg border border-[#243248] bg-[#0B0F17] py-2.5 pl-10 pr-3 text-sm text-white placeholder:text-[#475569] focus:border-[#3B82F6] focus:outline-none"
                />
              </div>
            </div>
            <div className="lg:col-span-3">
              <label htmlFor="explore-max" className="block text-xs font-medium text-[#CBD5E1]">
                Límite máximo de vídeos
              </label>
              <input
                id="explore-max"
                type="number"
                min={1}
                max={2000}
                value={maxItems}
                onChange={(e) => setMaxItems(Math.max(1, Math.min(2000, Number(e.target.value) || 500)))}
                className="mt-2 w-full rounded-lg border border-[#243248] bg-[#0B0F17] px-3 py-2.5 font-mono text-sm tabular-nums text-white focus:border-[#3B82F6] focus:outline-none"
              />
            </div>
          </div>

          <div className="flex flex-wrap items-center justify-between gap-3 pt-1">
            <p className="text-xs text-[#64748B]">
              Sin elusión de autenticación, CAPTCHA ni DRM. Las credenciales de BiliVault privado solo se leen desde variables de entorno del servidor.
            </p>
            <button
              type="submit"
              disabled={loading}
              className="inline-flex items-center gap-2 whitespace-nowrap rounded-lg bg-[#2563EB] px-4 py-2 text-sm font-medium text-white transition-colors hover:bg-[#1D4ED8] disabled:opacity-60"
            >
              {loading ? <Loader2 className="h-4 w-4 animate-spin" /> : <Search className="h-4 w-4" />}
              {loading ? 'Explorando...' : 'Explorar origen'}
            </button>
          </div>
        </form>
      ) : (
        <form
          onSubmit={handleParseManifest}
          className="rounded-xl border border-[#1F2A3D] bg-[#111827] p-6 space-y-4"
        >
          <div className="grid grid-cols-1 gap-4 sm:grid-cols-2">
            <div>
              <label htmlFor="manifest-name" className="block text-xs font-medium text-[#CBD5E1]">
                Nombre del catálogo
              </label>
              <input
                id="manifest-name"
                type="text"
                value={manifestName}
                onChange={(e) => setManifestName(e.target.value)}
                className="mt-2 w-full rounded-lg border border-[#243248] bg-[#0B0F17] px-3 py-2 text-sm text-white focus:border-[#3B82F6] focus:outline-none"
              />
            </div>
            <div>
              <label htmlFor="manifest-file" className="block text-xs font-medium text-[#CBD5E1]">
                Cargar archivo (.json, .csv o .txt)
              </label>
              <input
                id="manifest-file"
                type="file"
                accept=".json,.csv,.txt"
                onChange={handleFileUpload}
                className="mt-2 block w-full text-xs text-[#94A3B8] file:mr-3 file:rounded-md file:border-0 file:bg-[#1E293B] file:px-3 file:py-2 file:text-xs file:font-medium file:text-white hover:file:bg-[#334155]"
              />
            </div>
          </div>

          <div>
            <label htmlFor="manifest-body" className="block text-xs font-medium text-[#CBD5E1]">
              Pega URLs (una por línea), CSV (title,url,category,description) o JSON de vídeos
            </label>
            <textarea
              id="manifest-body"
              rows={7}
              required
              value={manifestText}
              onChange={(e) => setManifestText(e.target.value)}
              placeholder={`https://www.bilibili.com/video/BV1xx411c7mD/ | Double Lift Tutorial | Card Magic\nhttps://example.org/lesson.mp4 | Classic Palm Lesson | Coin Magic`}
              className="mt-2 w-full rounded-lg border border-[#243248] bg-[#0B0F17] p-3 font-mono text-xs text-white placeholder:text-[#475569] focus:border-[#3B82F6] focus:outline-none"
            />
          </div>

          <div className="flex justify-end">
            <button
              type="submit"
              disabled={loading}
              className="inline-flex items-center gap-2 whitespace-nowrap rounded-lg bg-[#2563EB] px-4 py-2 text-sm font-medium text-white transition-colors hover:bg-[#1D4ED8] disabled:opacity-60"
            >
              {loading ? <Loader2 className="h-4 w-4 animate-spin" /> : <FileText className="h-4 w-4" />}
              {loading ? 'Analizando...' : 'Analizar y deduplicar'}
            </button>
          </div>
        </form>
      )}

      {error && (
        <div className="flex items-start gap-3 rounded-xl border border-[#7F1D1D] bg-[#450A0A]/30 p-4 text-sm text-[#FCA5A5]">
          <AlertCircle className="mt-0.5 h-4 w-4 shrink-0" />
          <span>{error}</span>
        </div>
      )}

      {result && (
        <section className="rounded-xl border border-[#243248] bg-[#111827] overflow-hidden">
          <div className="flex flex-col gap-4 border-b border-[#1F2A3D] p-5 sm:flex-row sm:items-center sm:justify-between">
            <div>
              <h2 className="font-display text-base font-semibold text-white">{result.sourceTitle}</h2>
              <div className="mt-1 flex flex-wrap items-center gap-2 text-xs text-[#94A3B8] tabular-nums">
                <span>{result.items.length} vídeos únicos</span>
                <span aria-hidden="true">·</span>
                <span>{result.pagesScanned} pág. exploradas</span>
                <span aria-hidden="true">·</span>
                <span>{result.duplicatesSkipped} duplicados descartados</span>
                <span aria-hidden="true">·</span>
                <span>{result.totalReported} reportados en origen</span>
              </div>
            </div>

            {result.items.length > 0 && (
              <button
                type="button"
                disabled={saving}
                onClick={handleCommitToInventory}
                className="inline-flex items-center gap-2 whitespace-nowrap rounded-lg bg-[#16A34A] px-4 py-2 text-sm font-medium text-white transition-colors hover:bg-[#15803D] disabled:opacity-60"
              >
                {saving ? <Loader2 className="h-4 w-4 animate-spin" /> : <Plus className="h-4 w-4" />}
                Guardar {result.items.length} en inventario
              </button>
            )}
          </div>

          {(result.notes.length > 0 || result.warnings.length > 0) && (
            <div className="space-y-2 border-b border-[#1F2A3D] bg-[#0F1522] p-4 text-xs">
              {result.notes.map((n, idx) => (
                <div key={`n-${idx}`} className="flex items-start gap-2 text-[#CBD5E1]">
                  <CheckCircle2 className="mt-0.5 h-3.5 w-3.5 shrink-0 text-[#38BDF8]" />
                  <span>{n}</span>
                </div>
              ))}
              {result.warnings.map((w, idx) => (
                <div key={`w-${idx}`} className="flex items-start gap-2 text-[#FBBF24]">
                  <AlertCircle className="mt-0.5 h-3.5 w-3.5 shrink-0" />
                  <span>{w}</span>
                </div>
              ))}
            </div>
          )}

          {result.items.length > 0 ? (
            <div className="max-h-96 overflow-auto">
              <table className="w-full text-left text-xs">
                <thead className="sticky top-0 bg-[#0F1522] text-[#94A3B8]">
                  <tr className="border-b border-[#1F2A3D]">
                    <th className="px-4 py-2.5 font-medium">#</th>
                    <th className="px-4 py-2.5 font-medium">ID</th>
                    <th className="px-4 py-2.5 font-medium">Título</th>
                    <th className="px-4 py-2.5 font-medium">Categoría inicial</th>
                    <th className="px-4 py-2.5 text-right font-medium">Duración</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-[#1A2436]">
                  {result.items.slice(0, 200).map((item) => (
                    <tr key={item.canonicalUrl} className="hover:bg-[#161F30]">
                      <td className="px-4 py-2.5 font-mono tabular-nums text-[#64748B]">{item.orderIndex}</td>
                      <td className="px-4 py-2.5 font-mono text-[#94A3B8]">{item.externalId}</td>
                      <td className="max-w-md truncate px-4 py-2.5 text-[#E2E8F0]">{item.originalTitle}</td>
                      <td className="px-4 py-2.5 text-[#94A3B8]">{item.category || 'Pendiente de IA'}</td>
                      <td className="px-4 py-2.5 text-right font-mono tabular-nums text-[#94A3B8]">
                        {formatDuration(item.durationSec)}
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
              {result.items.length > 200 && (
                <div className="border-t border-[#1F2A3D] px-4 py-2.5 text-xs text-[#64748B]">
                  Mostrando primeros 200 de {result.items.length} vídeos. Todos se guardarán al confirmar.
                </div>
              )}
            </div>
          ) : (
            <div className="p-6 text-sm text-[#94A3B8]">
              Este origen no devolvió vídeos públicos listables automáticamente. Revisa los avisos superiores o importa una colección/serie de Bilibili o un manifiesto JSON/CSV/TXT.
            </div>
          )}
        </section>
      )}

      <section className="space-y-3">
        <h2 className="font-display text-base font-semibold text-white">Orígenes guardados</h2>
        {sources.length === 0 ? (
          <div className="rounded-xl border border-[#1F2A3D] bg-[#111827] p-6 text-sm text-[#94A3B8]">
            Todavía no hay orígenes registrados. Explora una colección de Bilibili, verifica <span className="font-mono text-[#CBD5E1]">bilivault.onrender.com</span> o importa un manifiesto para empezar.
          </div>
        ) : (
          <div className="overflow-x-auto rounded-xl border border-[#1F2A3D] bg-[#111827]">
            <table className="w-full text-left text-xs">
              <thead className="border-b border-[#1F2A3D] bg-[#0F1522] text-[#94A3B8]">
                <tr>
                  <th className="px-4 py-3 font-medium">Nombre</th>
                  <th className="px-4 py-3 font-medium">Tipo</th>
                  <th className="px-4 py-3 font-medium">URL</th>
                  <th className="px-4 py-3 text-right font-medium">Detectados</th>
                  <th className="px-4 py-3 text-right font-medium">Acciones</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-[#1A2436]">
                {sources.map((src) => (
                  <tr key={src.id} className="hover:bg-[#161F30]">
                    <td className="px-4 py-3 font-medium text-[#E2E8F0]">{src.name}</td>
                    <td className="px-4 py-3 font-mono text-[#94A3B8]">{src.sourceType}</td>
                    <td className="max-w-xs truncate px-4 py-3 text-[#94A3B8]">{src.url}</td>
                    <td className="px-4 py-3 text-right font-mono tabular-nums text-[#E2E8F0]">
                      {src.totalDiscovered}
                    </td>
                    <td className="px-4 py-3 text-right">
                      <button
                        type="button"
                        onClick={() => onDeleteSource(src)}
                        className="inline-flex items-center gap-1 rounded px-2 py-1 text-[#94A3B8] transition-colors hover:bg-[#1E293B] hover:text-[#EF4444]"
                      >
                        <Trash2 className="h-3.5 w-3.5" />
                        Eliminar
                      </button>
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </section>
    </div>
  );
};
