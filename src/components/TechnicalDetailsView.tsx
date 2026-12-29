import React from 'react';
import {
  Activity,
  Clock,
  Download,
  FolderSync,
  Loader2,
  RefreshCw,
  RotateCcw,
  ScrollText,
  Search,
  Settings,
  Sparkles,
  Square,
  Zap,
  ListVideo,
  CheckCircle2,
} from 'lucide-react';
import {
  DEFAULT_ROOT_FOLDER,
  DOWNLOAD_ENGINE_OPTIONS,
  SCHEDULE_INTERVAL_OPTIONS,
  formatBytes,
  type AutomationSnapshot,
  type CatalogSource,
  type DiscoveredVideoCandidate,
  type DownloadEngineMode,
  type DriveFolderMap,
  type PipelineLog,
  type SourceType,
  type VaultProfile,
  type VideoRecord,
  type WorkerRuntimeSnapshot,
} from '../shared/catalog.ts';
import { DriveView } from './DriveView.tsx';
import { ExplorerView } from './ExplorerView.tsx';
import { InventoryView } from './InventoryView.tsx';
import { LogsView } from './LogsView.tsx';
import { SystemView } from './SystemView.tsx';

export type TechnicalTab = 'overview' | 'explorer' | 'inventory' | 'drive' | 'logs' | 'system';

interface HealthPayload {
  ready: boolean;
  node: string;
  ytdlp: string | null;
  ffmpeg: string | null;
  curl?: string | null;
  engineMode?: DownloadEngineMode;
  activeEngineResolved?: string;
  maxConcurrency?: number;
  adaptiveConcurrency?: number;
  ramUsageMb?: number;
  ramTotalMb?: number;
  cpuCount?: number;
  geminiConfigured: boolean;
  remoteBiliVaultConfigured: boolean;
  driveOfflineConfigured?: boolean;
  diskUsedBytes: number;
  diskFreeBytes: number | null;
}

interface TechnicalDetailsViewProps {
  activeTab: TechnicalTab;
  onChangeTab: (tab: TechnicalTab) => void;
  onClose: () => void;
  profile: VaultProfile;
  sources: CatalogSource[];
  videos: VideoRecord[];
  logs: PipelineLog[];
  folders: DriveFolderMap[];
  health: HealthPayload | null;
  workerSnap: WorkerRuntimeSnapshot | null;
  automation: AutomationSnapshot | null;
  driveTokenReady: boolean;
  isCheckingSource: boolean;
  isClassifying: boolean;
  isAutoOrganizing: boolean;
  organizeProgress: string | null;
  stats: {
    total: number;
    downloaded: number;
    uploaded: number;
    verified: number;
    pending: number;
    failed: number;
    retryCount: number;
    totalBytes: number;
  };
  categoryBreakdown: Array<[string, number]>;
  onChangeEngine: (patch: { engineMode?: DownloadEngineMode; maxConcurrency?: number }) => Promise<void>;
  onChangeSchedule: (intervalMinutes: number) => Promise<void>;
  onCheckSource: () => Promise<void>;
  onRetryErrors: () => Promise<void>;
  onStopPending: () => Promise<void>;
  onAutoOrganizeAll: () => Promise<void>;
  onExportReport: (format: 'json' | 'csv') => void;
  onSaveDiscovered: (
    sourceName: string,
    sourceType: SourceType,
    sourceUrl: string,
    items: DiscoveredVideoCandidate[],
    warnings: string[],
  ) => Promise<void>;
  onDeleteSource: (src: CatalogSource) => void;
  onClassifyBatch: (targets: VideoRecord[]) => Promise<void>;
  onEnqueueVideos: (targets: VideoRecord[]) => Promise<void>;
  onEditClassification: (
    video: VideoRecord,
    patch: { normalizedTitle: string; filename: string; category: string; subcategory: string },
  ) => Promise<void>;
  onRetryVideo: (video: VideoRecord) => Promise<void>;
  onDeleteVideo: (video: VideoRecord) => void;
  onReconnectDrive: () => Promise<void>;
  onSyncRootFolder: (
    folderName: string,
  ) => Promise<{
    folderId: string;
    contents: Array<{ id: string; name: string; mimeType?: string; size?: string; webViewLink?: string }>;
  } | null>;
  onSyncCategories: () => Promise<void>;
  onSaveSettings: (patch: { batchSize: number; maxConcurrency: number; maxRetries: number }) => Promise<void>;
}

const formatDateTime = (iso?: string | null) => {
  if (!iso) return 'Sin programar';
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return '—';
  return d.toLocaleString('es-ES', {
    day: '2-digit',
    month: 'short',
    hour: '2-digit',
    minute: '2-digit',
  });
};

const ENGINE_LABELS: Record<string, string> = {
  auto: 'Automático',
  turbo: 'Turbo curl HTTP/2 8×',
  node_parallel: 'Node 8× Segmentado',
  ytdlp: 'yt-dlp + FFmpeg',
  bilivault: 'BiliVault remoto',
};

export const TechnicalDetailsView: React.FC<TechnicalDetailsViewProps> = ({
  activeTab,
  onChangeTab,
  onClose,
  profile,
  sources,
  videos,
  logs,
  folders,
  health,
  workerSnap,
  automation,
  driveTokenReady,
  isCheckingSource,
  isClassifying,
  isAutoOrganizing,
  organizeProgress,
  stats,
  categoryBreakdown,
  onChangeEngine,
  onChangeSchedule,
  onCheckSource,
  onRetryErrors,
  onStopPending,
  onAutoOrganizeAll,
  onExportReport,
  onSaveDiscovered,
  onDeleteSource,
  onClassifyBatch,
  onEnqueueVideos,
  onEditClassification,
  onRetryVideo,
  onDeleteVideo,
  onReconnectDrive,
  onSyncRootFolder,
  onSyncCategories,
  onSaveSettings,
}) => {
  const tabs: Array<{ id: TechnicalTab; label: string; icon: typeof Activity }> = [
    { id: 'overview', label: 'Workers y motores', icon: Zap },
    { id: 'explorer', label: 'Explorador', icon: Search },
    { id: 'inventory', label: 'Inventario', icon: ListVideo },
    { id: 'drive', label: 'Google Drive', icon: FolderSync },
    { id: 'logs', label: 'Logs y errores', icon: ScrollText },
    { id: 'system', label: 'Sistema y Render', icon: Settings },
  ];

  const sourceHealth = automation?.sourceHealth;
  const currentInterval = automation?.intervalMinutes ?? profile.scheduleIntervalMinutes ?? 60;
  const engineStats = workerSnap?.engineStats || [];

  return (
    <div className="space-y-6">
      <div className="flex flex-wrap items-center justify-between gap-4 border-b border-[#1F2A3D] pb-4">
        <div>
          <h2 className="font-display text-lg font-semibold tracking-tight text-white">Detalles técnicos</h2>
          <p className="mt-0.5 text-xs text-[#94A3B8]">
            Control avanzado de motores, rendimiento real, catálogo, Google Drive, errores y despliegue en Render.
          </p>
        </div>
        <button
          type="button"
          onClick={onClose}
          className="whitespace-nowrap rounded-lg border border-[#2B3B54] bg-[#151D2C] px-3.5 py-1.5 text-xs font-medium text-[#E2E8F0] hover:bg-[#1E293B]"
        >
          Volver al panel simple
        </button>
      </div>

      {/* Segmented Navigation Tabs */}
      <div className="flex flex-wrap items-center gap-1 rounded-xl border border-[#1F2A3D] bg-[#0E1420] p-1">
        {tabs.map((item) => {
          const Icon = item.icon;
          const active = activeTab === item.id;
          return (
            <button
              key={item.id}
              type="button"
              onClick={() => onChangeTab(item.id)}
              className={`inline-flex items-center gap-2 whitespace-nowrap rounded-lg px-3 py-2 text-xs font-medium transition-colors ${
                active ? 'bg-[#172338] text-white' : 'text-[#94A3B8] hover:bg-[#131C2D] hover:text-white'
              }`}
            >
              <Icon className="h-3.5 w-3.5 shrink-0" />
              <span>{item.label}</span>
            </button>
          );
        })}
      </div>

      {activeTab === 'overview' && (
        <div className="space-y-6">
          {/* Engine selector + adaptive concurrency + quick actions */}
          <section className="rounded-xl border border-[#1F2A3D] bg-[#111827] p-6 space-y-5">
            <div className="flex flex-wrap items-center justify-between gap-4">
              <div>
                <h3 className="font-display text-sm font-semibold text-white">Motor y concurrencia</h3>
                <p className="mt-0.5 text-xs text-[#94A3B8]">
                  En modo automático el servidor selecciona el motor más rápido y seguro según fallos reales y RAM disponible.
                </p>
              </div>
              <div className="flex flex-wrap items-center gap-2">
                <select
                  aria-label="Seleccionar motor de descarga"
                  value={workerSnap?.engineMode || health?.engineMode || 'auto'}
                  onChange={(e) => void onChangeEngine({ engineMode: e.target.value as DownloadEngineMode })}
                  className="rounded-lg border border-[#2B3B54] bg-[#0E1420] px-3 py-2 text-xs text-[#E2E8F0] focus:border-[#3B82F6] focus:outline-none"
                >
                  {DOWNLOAD_ENGINE_OPTIONS.map((opt) => (
                    <option key={opt.value} value={opt.value}>
                      {opt.label}
                    </option>
                  ))}
                </select>
                <select
                  aria-label="Vídeos simultáneos"
                  value={workerSnap?.maxConcurrency || profile.maxConcurrency || 1}
                  onChange={(e) => void onChangeEngine({ maxConcurrency: Number(e.target.value) })}
                  className="rounded-lg border border-[#2B3B54] bg-[#0E1420] px-3 py-2 font-mono text-xs tabular-nums text-[#E2E8F0] focus:border-[#3B82F6] focus:outline-none"
                >
                  {[1, 2, 3, 4, 5, 6].map((n) => (
                    <option key={n} value={n}>
                      {n === 1 ? '1× simultáneo' : `${n}× simultáneos`}
                    </option>
                  ))}
                </select>
              </div>
            </div>

            <div className="grid grid-cols-2 gap-4 border-t border-[#1A2436] pt-4 text-xs sm:grid-cols-3 lg:grid-cols-6">
              <div>
                <div className="text-[#64748B]">Motor activo</div>
                <div className="mt-1 font-mono text-[#E2E8F0]">
                  {ENGINE_LABELS[workerSnap?.activeEngineResolved || 'turbo'] || '—'}
                </div>
              </div>
              <div>
                <div className="text-[#64748B]">Concurrencia real</div>
                <div className="mt-1 font-mono tabular-nums text-[#E2E8F0]">
                  {workerSnap?.adaptiveConcurrency ?? workerSnap?.maxConcurrency ?? 1}×
                </div>
              </div>
              <div>
                <div className="text-[#64748B]">Vel. descarga</div>
                <div className="mt-1 font-mono tabular-nums text-[#38BDF8]">
                  {formatBytes(workerSnap?.downloadBytesPerSecond || 0)}/s
                </div>
              </div>
              <div>
                <div className="text-[#64748B]">Vel. subida</div>
                <div className="mt-1 font-mono tabular-nums text-[#22C55E]">
                  {formatBytes(workerSnap?.uploadBytesPerSecond || 0)}/s
                </div>
              </div>
              <div>
                <div className="text-[#64748B]">Ritmo real</div>
                <div className="mt-1 font-mono tabular-nums text-[#E2E8F0]">
                  {workerSnap?.tasksPerMinute ?? 0} /min
                </div>
              </div>
              <div>
                <div className="text-[#64748B]">RAM / CPU</div>
                <div className="mt-1 font-mono tabular-nums text-[#E2E8F0]">
                  {workerSnap?.ramUsageMb ?? health?.ramUsageMb ?? '—'} / {workerSnap?.ramTotalMb ?? health?.ramTotalMb ?? '—'} MB · {workerSnap?.cpuCount ?? health?.cpuCount ?? 1}c
                </div>
              </div>
            </div>

            {/* Real measured benchmark table per engine */}
            <div className="overflow-x-auto border-t border-[#1A2436] pt-4">
              <table className="w-full text-left text-xs">
                <thead>
                  <tr className="border-b border-[#1A2436] text-[#64748B]">
                    <th className="py-2 pr-4 font-medium">Motor</th>
                    <th className="py-2 px-3 text-right font-medium">Éxitos</th>
                    <th className="py-2 px-3 text-right font-medium">Fallos</th>
                    <th className="py-2 px-3 text-right font-medium">Vel. media</th>
                    <th className="py-2 px-3 text-right font-medium">Última vel.</th>
                    <th className="py-2 pl-3 font-medium">Último aviso</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-[#1A2436]">
                  {engineStats.map((s) => (
                    <tr key={s.mode}>
                      <td className="py-2.5 pr-4 font-medium text-[#E2E8F0] whitespace-nowrap">
                        {ENGINE_LABELS[s.mode] || s.mode}
                      </td>
                      <td className="py-2.5 px-3 text-right font-mono tabular-nums text-[#22C55E]">
                        {s.successes}
                      </td>
                      <td className="py-2.5 px-3 text-right font-mono tabular-nums text-[#EF4444]">
                        {s.failures}
                      </td>
                      <td className="py-2.5 px-3 text-right font-mono tabular-nums text-[#CBD5E1] whitespace-nowrap">
                        {s.avgBytesPerSec > 0 ? `${formatBytes(s.avgBytesPerSec)}/s` : '—'}
                      </td>
                      <td className="py-2.5 px-3 text-right font-mono tabular-nums text-[#CBD5E1] whitespace-nowrap">
                        {s.lastBytesPerSec > 0 ? `${formatBytes(s.lastBytesPerSec)}/s` : '—'}
                      </td>
                      <td className="py-2.5 pl-3 text-[#94A3B8] max-w-xs truncate">
                        {s.lastError || 'Sin errores'}
                      </td>
                    </tr>
                  ))}
                  {engineStats.length === 0 && (
                    <tr>
                      <td colSpan={6} className="py-4 text-[#94A3B8]">
                        Aún no hay mediciones reales de motores en esta sesión.
                      </td>
                    </tr>
                  )}
                </tbody>
              </table>
            </div>

            <div className="flex flex-wrap items-center gap-2 border-t border-[#1A2436] pt-4">
              <button
                type="button"
                onClick={onRetryErrors}
                className="inline-flex items-center gap-1.5 whitespace-nowrap rounded-lg border border-[#2B3B54] bg-[#151D2C] px-3 py-1.5 text-xs font-medium text-[#FBBF24] hover:bg-[#1E293B]"
              >
                <RotateCcw className="h-3.5 w-3.5" />
                Reintentar errores
              </button>
              <button
                type="button"
                onClick={onStopPending}
                className="inline-flex items-center gap-1.5 whitespace-nowrap rounded-lg border border-[#2B3B54] bg-[#151D2C] px-3 py-1.5 text-xs font-medium text-[#FCA5A5] hover:bg-[#1E293B]"
              >
                <Square className="h-3.5 w-3.5" />
                Vaciar pendientes
              </button>
              <button
                type="button"
                disabled={isAutoOrganizing || videos.length === 0}
                onClick={onAutoOrganizeAll}
                className="inline-flex items-center gap-1.5 whitespace-nowrap rounded-lg border border-[#4C1D95] bg-[#2E1065]/40 px-3 py-1.5 text-xs font-medium text-[#DDD6FE] hover:bg-[#4C1D95]/50 disabled:opacity-50"
              >
                {isAutoOrganizing ? <Loader2 className="h-3.5 w-3.5 animate-spin" /> : <Sparkles className="h-3.5 w-3.5" />}
                {organizeProgress || 'Organizar biblioteca (IA)'}
              </button>
              <button
                type="button"
                onClick={() => onExportReport('csv')}
                className="inline-flex items-center gap-1.5 whitespace-nowrap rounded-lg border border-[#2B3B54] bg-[#151D2C] px-3 py-1.5 text-xs font-medium text-[#E2E8F0] hover:bg-[#1E293B]"
              >
                <Download className="h-3.5 w-3.5" />
                Exportar CSV
              </button>
            </div>
          </section>

          {/* Watchdog + Connections + Scheduler */}
          <div className="grid grid-cols-1 gap-6 lg:grid-cols-2">
            <section className="rounded-xl border border-[#1F2A3D] bg-[#111827] p-6 space-y-4">
              <div className="flex items-center justify-between gap-2">
                <div className="flex items-center gap-2">
                  <Activity className="h-4 w-4 text-[#22C55E]" />
                  <h3 className="font-display text-sm font-semibold text-white">Watchdog y recuperación</h3>
                </div>
                <span className="text-xs text-[#94A3B8]">
                  Timeout:{' '}
                  <span className="font-mono text-[#E2E8F0]">{workerSnap?.watchdogTimeoutSec ?? 90}s</span>
                </span>
              </div>

              <div className="divide-y divide-[#1A2436] text-xs">
                <div className="flex justify-between py-2">
                  <span className="text-[#94A3B8]">Estado worker</span>
                  <span className="font-mono text-[#E2E8F0]">{workerSnap?.status ?? 'idle'}</span>
                </div>
                <div className="flex justify-between py-2">
                  <span className="text-[#94A3B8]">Tareas bloqueadas / recuperadas</span>
                  <span className="font-mono tabular-nums text-[#E2E8F0]">
                    {workerSnap?.activeStuckCount ?? 0} / {workerSnap?.stuckTasksRecovered ?? 0}
                  </span>
                </div>
                <div className="flex justify-between py-2">
                  <span className="text-[#94A3B8]">Circuito fuente</span>
                  <span
                    className={`font-mono ${
                      workerSnap?.circuitBreakers?.source.state === 'open' ? 'text-[#EF4444]' : 'text-[#22C55E]'
                    }`}
                  >
                    {workerSnap?.circuitBreakers?.source.state ?? 'closed'}
                  </span>
                </div>
                <div className="flex justify-between py-2">
                  <span className="text-[#94A3B8]">Circuito Google Drive</span>
                  <span
                    className={`font-mono ${
                      workerSnap?.circuitBreakers?.drive.state === 'open' ? 'text-[#EF4444]' : 'text-[#22C55E]'
                    }`}
                  >
                    {workerSnap?.circuitBreakers?.drive.state ?? 'closed'}
                  </span>
                </div>
                <div className="flex justify-between py-2">
                  <span className="text-[#94A3B8]">Total reintentos acumulados</span>
                  <span className="font-mono tabular-nums text-[#E2E8F0]">
                    {workerSnap?.totalRetries ?? stats.retryCount}
                  </span>
                </div>
                <div className="flex justify-between py-2">
                  <span className="text-[#94A3B8]">Fuentes auto-escaneadas</span>
                  <span className="font-mono tabular-nums text-[#E2E8F0]">
                    {workerSnap?.registeredSourcesCount ?? sources.length}
                  </span>
                </div>
                <div className="flex justify-between py-2">
                  <span className="text-[#94A3B8]">Espacio en Drive</span>
                  <span className="font-mono tabular-nums text-[#E2E8F0]">
                    {workerSnap?.driveQuota?.availableBytes !== null &&
                    workerSnap?.driveQuota?.availableBytes !== undefined
                      ? formatBytes(workerSnap.driveQuota.availableBytes)
                      : 'No consultado'}
                  </span>
                </div>
              </div>
            </section>

            <section className="rounded-xl border border-[#1F2A3D] bg-[#111827] p-6 space-y-4">
              <div className="flex items-center justify-between gap-2">
                <div className="flex items-center gap-2">
                  <Clock className="h-4 w-4 text-[#60A5FA]" />
                  <h3 className="font-display text-sm font-semibold text-white">Conexiones y programación</h3>
                </div>
                <button
                  type="button"
                  onClick={onCheckSource}
                  disabled={isCheckingSource}
                  className="inline-flex items-center gap-1.5 rounded-lg border border-[#2B3B54] bg-[#151D2C] px-2.5 py-1 text-xs font-medium text-[#E2E8F0] hover:bg-[#1E293B] disabled:opacity-60"
                >
                  {isCheckingSource ? <Loader2 className="h-3 w-3 animate-spin" /> : <RefreshCw className="h-3 w-3" />}
                  Comprobar
                </button>
              </div>

              <div className="divide-y divide-[#1A2436] text-xs">
                <div className="flex items-center justify-between gap-3 py-2.5">
                  <span className="text-[#94A3B8]">Frecuencia de revisión</span>
                  <select
                    aria-label="Frecuencia de revisión automática"
                    value={currentInterval}
                    onChange={(e) => void onChangeSchedule(Number(e.target.value))}
                    className="rounded-lg border border-[#2B3B54] bg-[#0E1420] px-2.5 py-1 text-xs text-[#E2E8F0]"
                  >
                    {SCHEDULE_INTERVAL_OPTIONS.map((opt) => (
                      <option key={opt.value} value={opt.value}>
                        {opt.label}
                      </option>
                    ))}
                  </select>
                </div>
                <div className="flex justify-between py-2.5">
                  <span className="text-[#94A3B8]">Última ejecución</span>
                  <span className="font-mono tabular-nums text-[#E2E8F0]">
                    {formatDateTime(automation?.lastRunAt || profile.lastRunAt)}
                  </span>
                </div>
                <div className="flex justify-between py-2.5">
                  <span className="text-[#94A3B8]">Próxima ejecución</span>
                  <span className="font-mono tabular-nums text-[#E2E8F0]">
                    {automation?.enabled ? formatDateTime(automation?.nextRunAt || profile.nextRunAt) : 'En pausa'}
                  </span>
                </div>
                <div className="flex justify-between py-2.5">
                  <span className="text-[#94A3B8]">BiliVault</span>
                  <span className={sourceHealth?.ok ? 'text-[#22C55E]' : 'text-[#FBBF24]'}>
                    {sourceHealth ? (sourceHealth.ok ? 'Conectada' : 'Con aviso') : health?.remoteBiliVaultConfigured ? 'Configurada' : 'Pendiente'}
                  </span>
                </div>
                <div className="flex justify-between py-2.5">
                  <span className="text-[#94A3B8]">Google Drive · {profile.driveRootFolderName || DEFAULT_ROOT_FOLDER}</span>
                  <span className={`inline-flex items-center gap-1 ${driveTokenReady || health?.driveOfflineConfigured ? 'text-[#22C55E]' : 'text-[#FBBF24]'}`}>
                    {(driveTokenReady || health?.driveOfflineConfigured) && <CheckCircle2 className="h-3.5 w-3.5" />}
                    {health?.driveOfflineConfigured ? '24/7 activo' : driveTokenReady ? 'Sesión activa' : 'Reconectar'}
                  </span>
                </div>
              </div>
              {automation?.lastRunSummary && (
                <p className="text-[11px] text-[#94A3B8]">{automation.lastRunSummary}</p>
              )}
            </section>
          </div>

          {/* Categories summary */}
          <section className="rounded-xl border border-[#1F2A3D] bg-[#111827] overflow-hidden">
            <div className="flex items-center justify-between border-b border-[#1F2A3D] px-5 py-3.5">
              <h3 className="font-display text-sm font-semibold text-white">Categorías detectadas</h3>
              <button
                type="button"
                onClick={() => onChangeTab('inventory')}
                className="text-xs text-[#60A5FA] hover:underline"
              >
                Ver inventario ({stats.total})
              </button>
            </div>
            {categoryBreakdown.length === 0 ? (
              <div className="p-5 text-xs text-[#94A3B8]">Sin categorías registradas aún.</div>
            ) : (
              <div className="grid grid-cols-2 divide-y divide-[#1A2436] sm:grid-cols-4">
                {categoryBreakdown.map(([cat, count]) => (
                  <div key={cat} className="flex items-center justify-between px-5 py-3 text-xs">
                    <span className="truncate text-[#E2E8F0] pr-2">{cat}</span>
                    <span className="font-mono tabular-nums text-[#94A3B8]">{count}</span>
                  </div>
                ))}
              </div>
            )}
          </section>
        </div>
      )}

      {activeTab === 'explorer' && (
        <ExplorerView
          sources={sources}
          onSaveDiscovered={onSaveDiscovered}
          onDeleteSource={onDeleteSource}
        />
      )}

      {activeTab === 'inventory' && (
        <InventoryView
          videos={videos}
          isClassifying={isClassifying}
          onClassifyBatch={onClassifyBatch}
          onEnqueueVideos={onEnqueueVideos}
          onEditClassification={onEditClassification}
          onRetryVideo={onRetryVideo}
          onDeleteVideo={onDeleteVideo}
          onGoExplore={() => onChangeTab('explorer')}
        />
      )}

      {activeTab === 'drive' && (
        <DriveView
          profile={profile}
          videos={videos}
          folders={folders}
          hasDriveToken={driveTokenReady}
          onReconnectDrive={onReconnectDrive}
          onSyncRootFolder={onSyncRootFolder}
          onSyncCategories={onSyncCategories}
        />
      )}

      {activeTab === 'logs' && (
        <LogsView
          logs={logs}
          videos={videos}
          onRetryAllErrors={onRetryErrors}
          onExportReport={onExportReport}
        />
      )}

      {activeTab === 'system' && (
        <SystemView
          profile={profile}
          health={health}
          onSaveSettings={onSaveSettings}
        />
      )}
    </div>
  );
};
