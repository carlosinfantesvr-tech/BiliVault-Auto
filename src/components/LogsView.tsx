import React, { useMemo, useState } from 'react';
import { Download, RotateCcw } from 'lucide-react';
import {
  STATUS_TONES,
  type PipelineLog,
  type VideoRecord,
} from '../shared/catalog.ts';

interface LogsViewProps {
  logs: PipelineLog[];
  videos: VideoRecord[];
  onRetryAllErrors: () => Promise<void>;
  onExportReport: (format: 'json' | 'csv') => void;
}

export const LogsView: React.FC<LogsViewProps> = ({
  logs,
  videos,
  onRetryAllErrors,
  onExportReport,
}) => {
  const [levelFilter, setLevelFilter] = useState<'all' | 'info' | 'warn' | 'error' | 'success'>('all');

  const errorVideos = useMemo(
    () => videos.filter((v) => v.status === 'FAILED_FINAL' || v.status === 'RETRY_PENDING'),
    [videos],
  );

  const filteredLogs = useMemo(() => {
    if (levelFilter === 'all') return logs;
    return logs.filter((l) => l.level === levelFilter);
  }, [logs, levelFilter]);

  const formatTs = (val: unknown) => {
    if (!val) return '—';
    if (typeof val === 'string') return val.replace('T', ' ').slice(0, 19);
    if (typeof val === 'object' && 'seconds' in val && typeof (val as { seconds: number }).seconds === 'number') {
      return new Date((val as { seconds: number }).seconds * 1000).toISOString().replace('T', ' ').slice(0, 19);
    }
    return '—';
  };

  const levelTone = (level: PipelineLog['level']) => {
    if (level === 'error') return 'text-[#EF4444]';
    if (level === 'warn') return 'text-[#F59E0B]';
    if (level === 'success') return 'text-[#22C55E]';
    return 'text-[#60A5FA]';
  };

  return (
    <div className="space-y-8">
      <div className="flex flex-col gap-4 border-b border-[#1F2A3D] pb-5 sm:flex-row sm:items-end sm:justify-between">
        <div>
          <h1 className="font-display text-2xl font-semibold tracking-tight text-white">
            Errores y registros
          </h1>
          <p className="mt-1.5 text-sm text-[#94A3B8] tabular-nums">
            {errorVideos.length} vídeo(s) en recuperación o error definitivo · {logs.length} evento(s) registrados
          </p>
        </div>

        <div className="flex flex-wrap items-center gap-2">
          <button
            type="button"
            disabled={errorVideos.length === 0}
            onClick={onRetryAllErrors}
            className="inline-flex items-center gap-2 whitespace-nowrap rounded-lg bg-[#D97706] px-3.5 py-2 text-xs font-medium text-white hover:bg-[#B45309] disabled:opacity-40"
          >
            <RotateCcw className="h-3.5 w-3.5" />
            Reintentar errores ({errorVideos.length})
          </button>
          <button
            type="button"
            onClick={() => onExportReport('csv')}
            className="inline-flex items-center gap-2 whitespace-nowrap rounded-lg border border-[#2B3B54] bg-[#151D2C] px-3.5 py-2 text-xs font-medium text-[#E2E8F0] hover:bg-[#1E293B]"
          >
            <Download className="h-3.5 w-3.5" />
            Exportar CSV
          </button>
          <button
            type="button"
            onClick={() => onExportReport('json')}
            className="inline-flex items-center gap-2 whitespace-nowrap rounded-lg border border-[#2B3B54] bg-[#151D2C] px-3.5 py-2 text-xs font-medium text-[#E2E8F0] hover:bg-[#1E293B]"
          >
            <Download className="h-3.5 w-3.5" />
            Exportar JSON
          </button>
        </div>
      </div>

      <section className="rounded-xl border border-[#1F2A3D] bg-[#111827] overflow-hidden">
        <div className="border-b border-[#1F2A3D] px-5 py-4">
          <h2 className="font-display text-sm font-semibold text-white">
            Cola de recuperación y errores definitivos ({errorVideos.length})
          </h2>
        </div>
        {errorVideos.length === 0 ? (
          <div className="p-6 text-sm text-[#94A3B8]">
            No hay vídeos con errores pendientes ni fallos definitivos.
          </div>
        ) : (
          <div className="overflow-x-auto">
            <table className="w-full text-left text-xs">
              <thead className="border-b border-[#1F2A3D] bg-[#0F1522] text-[#94A3B8]">
                <tr>
                  <th className="px-4 py-2.5 font-medium">Vídeo</th>
                  <th className="px-4 py-2.5 font-medium">Estado</th>
                  <th className="px-4 py-2.5 font-medium">Fase</th>
                  <th className="px-4 py-2.5 text-right font-medium">Intento / Pasada</th>
                  <th className="px-4 py-2.5 font-medium">Motivo</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-[#1A2436]">
                {errorVideos.map((v) => (
                  <tr key={v.id}>
                    <td className="px-4 py-3 text-[#E2E8F0]">{v.normalizedTitle || v.originalTitle}</td>
                    <td className={`px-4 py-3 font-mono ${STATUS_TONES[v.status]}`}>{v.status}</td>
                    <td className="px-4 py-3 font-mono text-[#94A3B8]">{v.errorPhase || '—'}</td>
                    <td className="px-4 py-3 text-right font-mono tabular-nums text-[#CBD5E1]">
                      {v.retryCount} / P{v.retryPass}
                    </td>
                    <td className="max-w-md px-4 py-3 text-[#FCA5A5]">{v.lastError || 'Error no detallado'}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </section>

      <section className="rounded-xl border border-[#1F2A3D] bg-[#111827] overflow-hidden">
        <div className="flex flex-wrap items-center justify-between gap-3 border-b border-[#1F2A3D] px-5 py-4">
          <h2 className="font-display text-sm font-semibold text-white">Registro de auditoría</h2>
          <div className="flex items-center gap-1 rounded-lg border border-[#1F2A3D] bg-[#0B0F17] p-1">
            {(['all', 'info', 'success', 'warn', 'error'] as const).map((lvl) => (
              <button
                key={lvl}
                type="button"
                onClick={() => setLevelFilter(lvl)}
                className={`rounded px-2.5 py-1 text-[11px] font-medium capitalize transition-colors ${
                  levelFilter === lvl ? 'bg-[#2563EB] text-white' : 'text-[#94A3B8] hover:text-white'
                }`}
              >
                {lvl === 'all' ? 'Todos' : lvl}
              </button>
            ))}
          </div>
        </div>

        {filteredLogs.length === 0 ? (
          <div className="p-6 text-sm text-[#94A3B8]">
            Sin eventos registrados para este filtro.
          </div>
        ) : (
          <div className="max-h-[440px] divide-y divide-[#1A2436] overflow-y-auto font-mono text-xs">
            {filteredLogs.map((log) => (
              <div key={log.id} className="grid grid-cols-1 gap-1 px-5 py-2.5 sm:grid-cols-[150px_70px_80px_1fr] sm:items-start sm:gap-3">
                <span className="tabular-nums text-[#64748B]">{formatTs(log.createdAt)}</span>
                <span className={`uppercase ${levelTone(log.level)}`}>{log.level}</span>
                <span className="text-[#94A3B8]">{log.phase}</span>
                <span className="break-words font-sans text-[#E2E8F0]">{log.message}</span>
              </div>
            ))}
          </div>
        )}
      </section>
    </div>
  );
};
