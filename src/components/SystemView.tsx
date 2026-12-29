import React, { useState } from 'react';
import {
  AlertTriangle,
  CheckCircle2,
  Loader2,
  Play,
  Save,
  XCircle,
} from 'lucide-react';
import { formatBytes, type VaultProfile } from '../shared/catalog.ts';
import { apiFetch } from '../lib/api.ts';

interface HealthInfo {
  ready: boolean;
  node: string;
  ytdlp: string | null;
  ffmpeg: string | null;
  curl?: string | null;
  engineMode?: string;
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

interface TestItem {
  name: string;
  status: 'pass' | 'warn' | 'fail';
  detail: string;
}

interface SystemViewProps {
  profile: VaultProfile;
  health: HealthInfo | null;
  onSaveSettings: (patch: { batchSize: number; maxConcurrency: number; maxRetries: number }) => Promise<void>;
}

export const SystemView: React.FC<SystemViewProps> = ({
  profile,
  health,
  onSaveSettings,
}) => {
  const [batchSize, setBatchSize] = useState(profile.batchSize);
  const [maxConcurrency, setMaxConcurrency] = useState(profile.maxConcurrency);
  const [maxRetries, setMaxRetries] = useState(profile.maxRetries);
  const [saving, setSaving] = useState(false);
  const [testing, setTesting] = useState(false);
  const [testResults, setTestResults] = useState<{
    passed: number;
    warnings: number;
    failed: number;
    results: TestItem[];
  } | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [savedMsg, setSavedMsg] = useState<string | null>(null);

  const handleSave = async (e: React.FormEvent) => {
    e.preventDefault();
    setSaving(true);
    setSavedMsg(null);
    setError(null);
    try {
      await onSaveSettings({ batchSize, maxConcurrency, maxRetries });
      setSavedMsg('Configuración guardada correctamente.');
    } catch (err) {
      setError(err instanceof Error ? err.message : 'No se pudo guardar.');
    } finally {
      setSaving(false);
    }
  };

  const handleRunTests = async () => {
    setTesting(true);
    setError(null);
    try {
      const data = await apiFetch<{
        passed: number;
        warnings: number;
        failed: number;
        results: TestItem[];
      }>('/api/system/run-tests', { method: 'POST' });
      setTestResults(data);
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Error ejecutando pruebas.');
    } finally {
      setTesting(false);
    }
  };

  return (
    <div className="space-y-8">
      <div className="border-b border-[#1F2A3D] pb-5">
        <h1 className="font-display text-2xl font-semibold tracking-tight text-white">
          Configuración, pruebas y despliegue en Render
        </h1>
        <p className="mt-1.5 text-sm text-[#94A3B8]">
          Ajusta límites de concurrencia, ejecuta la suite real de verificación y revisa las limitaciones reales de ejecución en la nube.
        </p>
      </div>

      <div className="grid grid-cols-1 gap-6 lg:grid-cols-2">
        <form onSubmit={handleSave} className="rounded-xl border border-[#1F2A3D] bg-[#111827] p-6 space-y-4">
          <h2 className="font-display text-base font-semibold text-white">Parámetros del motor por lotes</h2>
          <div className="grid grid-cols-1 gap-4 sm:grid-cols-3">
            <div>
              <label htmlFor="cfg-batch" className="block text-xs font-medium text-[#CBD5E1]">
                Tamaño de lote
              </label>
              <input
                id="cfg-batch"
                type="number"
                min={1}
                max={100}
                value={batchSize}
                onChange={(e) => setBatchSize(Number(e.target.value) || 20)}
                className="mt-1.5 w-full rounded-lg border border-[#243248] bg-[#0B0F17] px-3 py-2 font-mono text-sm tabular-nums text-white"
              />
            </div>
            <div>
              <label htmlFor="cfg-conc" className="block text-xs font-medium text-[#CBD5E1]">
                Concurrencia máx.
              </label>
              <input
                id="cfg-conc"
                type="number"
                min={1}
                max={6}
                value={maxConcurrency}
                onChange={(e) => setMaxConcurrency(Number(e.target.value) || 1)}
                className="mt-1.5 w-full rounded-lg border border-[#243248] bg-[#0B0F17] px-3 py-2 font-mono text-sm tabular-nums text-white"
              />
            </div>
            <div>
              <label htmlFor="cfg-retry" className="block text-xs font-medium text-[#CBD5E1]">
                Reintentos máx.
              </label>
              <input
                id="cfg-retry"
                type="number"
                min={1}
                max={8}
                value={maxRetries}
                onChange={(e) => setMaxRetries(Number(e.target.value) || 5)}
                className="mt-1.5 w-full rounded-lg border border-[#243248] bg-[#0B0F17] px-3 py-2 font-mono text-sm tabular-nums text-white"
              />
            </div>
          </div>

          {savedMsg && <p className="text-xs text-[#22C55E]">{savedMsg}</p>}
          {error && <p className="text-xs text-[#FCA5A5]">{error}</p>}

          <button
            type="submit"
            disabled={saving}
            className="inline-flex items-center gap-2 rounded-lg bg-[#2563EB] px-4 py-2 text-sm font-medium text-white hover:bg-[#1D4ED8] disabled:opacity-50"
          >
            {saving ? <Loader2 className="h-4 w-4 animate-spin" /> : <Save className="h-4 w-4" />}
            Guardar parámetros
          </button>
        </form>

        <section className="rounded-xl border border-[#1F2A3D] bg-[#111827] p-6 space-y-3 text-xs">
          <h2 className="font-display text-base font-semibold text-white">Diagnóstico del servidor actual</h2>
          <div className="divide-y divide-[#1A2436]">
            <div className="flex justify-between py-2">
              <span className="text-[#94A3B8]">Node.js</span>
              <span className="font-mono text-[#E2E8F0]">{health?.node ?? '—'}</span>
            </div>
            <div className="flex justify-between py-2">
              <span className="text-[#94A3B8]">FFmpeg</span>
              <span className="font-mono text-[#E2E8F0]">{health?.ffmpeg ?? 'No disponible'}</span>
            </div>
            <div className="flex justify-between py-2">
              <span className="text-[#94A3B8]">curl HTTP/2 (Turbo 8×)</span>
              <span className="font-mono text-[#E2E8F0]">{health?.curl ? health.curl : 'No disponible'}</span>
            </div>
            <div className="flex justify-between py-2">
              <span className="text-[#94A3B8]">Motor activo</span>
              <span className="font-mono text-[#E2E8F0]">
                {health?.activeEngineResolved || health?.engineMode || 'auto'} · {health?.maxConcurrency ?? 1}×
              </span>
            </div>
            <div className="flex justify-between py-2">
              <span className="text-[#94A3B8]">Concurrencia adaptativa</span>
              <span className="font-mono tabular-nums text-[#E2E8F0]">
                {health?.adaptiveConcurrency ?? health?.maxConcurrency ?? 1}× simultáneos
              </span>
            </div>
            <div className="flex justify-between py-2">
              <span className="text-[#94A3B8]">RAM / CPU</span>
              <span className="font-mono tabular-nums text-[#E2E8F0]">
                {health?.ramUsageMb ?? '—'} / {health?.ramTotalMb ?? '—'} MB · {health?.cpuCount ?? 1} núcleo(s)
              </span>
            </div>
            <div className="flex justify-between py-2">
              <span className="text-[#94A3B8]">yt-dlp</span>
              <span className="font-mono text-[#E2E8F0]">
                {health?.ytdlp ?? 'Incluido en Dockerfile de Render'}
              </span>
            </div>
            <div className="flex justify-between py-2">
              <span className="text-[#94A3B8]">Clasificador IA (Gemini)</span>
              <span className="font-mono text-[#E2E8F0]">
                {health?.geminiConfigured ? 'Configurado' : 'Pendiente en Secrets'}
              </span>
            </div>
            <div className="flex justify-between py-2">
              <span className="text-[#94A3B8]">Google Drive 24/7 (sin iPad)</span>
              <span className="font-mono text-[#E2E8F0]">
                {health?.driveOfflineConfigured
                  ? 'Token offline activo'
                  : 'Pendiente (GOOGLE_REFRESH_TOKEN)'}
              </span>
            </div>
            <div className="flex justify-between py-2">
              <span className="text-[#94A3B8]">Espacio temporal usado / libre</span>
              <span className="font-mono tabular-nums text-[#E2E8F0]">
                {formatBytes(health?.diskUsedBytes)} /{' '}
                {health?.diskFreeBytes ? formatBytes(health.diskFreeBytes) : '—'}
              </span>
            </div>
          </div>
        </section>
      </div>

      <section className="rounded-xl border border-[#1F2A3D] bg-[#111827] overflow-hidden">
        <div className="flex flex-wrap items-center justify-between gap-3 border-b border-[#1F2A3D] px-6 py-4">
          <div>
            <h2 className="font-display text-base font-semibold text-white">Pruebas de verificación</h2>
            <p className="mt-0.5 text-xs text-[#94A3B8]">
              Ejecuta comprobaciones reales no destructivas de seguridad, deduplicación, reintentos, binarios y conectividad.
            </p>
          </div>
          <button
            type="button"
            disabled={testing}
            onClick={handleRunTests}
            className="inline-flex items-center gap-2 whitespace-nowrap rounded-lg bg-[#2563EB] px-4 py-2 text-xs font-medium text-white hover:bg-[#1D4ED8] disabled:opacity-50"
          >
            {testing ? <Loader2 className="h-3.5 w-3.5 animate-spin" /> : <Play className="h-3.5 w-3.5" />}
            Ejecutar pruebas
          </button>
        </div>

        {testResults ? (
          <div className="divide-y divide-[#1A2436]">
            {testResults.results.map((item) => (
              <div key={item.name} className="flex items-start justify-between gap-4 px-6 py-3.5 text-xs">
                <div className="flex items-start gap-2.5">
                  {item.status === 'pass' ? (
                    <CheckCircle2 className="mt-0.5 h-4 w-4 shrink-0 text-[#22C55E]" />
                  ) : item.status === 'warn' ? (
                    <AlertTriangle className="mt-0.5 h-4 w-4 shrink-0 text-[#F59E0B]" />
                  ) : (
                    <XCircle className="mt-0.5 h-4 w-4 shrink-0 text-[#EF4444]" />
                  )}
                  <div>
                    <div className="font-medium text-[#E2E8F0]">{item.name}</div>
                    <div className="mt-0.5 text-[#94A3B8]">{item.detail}</div>
                  </div>
                </div>
                <span className="shrink-0 font-mono uppercase text-[#94A3B8]">{item.status}</span>
              </div>
            ))}
          </div>
        ) : (
          <div className="p-6 text-sm text-[#94A3B8]">
            Pulsa «Ejecutar pruebas» para validar toda la cadena antes de procesar lotes grandes.
          </div>
        )}
      </section>

      <section className="rounded-xl border border-[#1F2A3D] bg-[#111827] p-6 space-y-3 text-sm text-[#94A3B8]">
        <h2 className="font-display text-base font-semibold text-white">
          Arquitectura de despliegue en Render (24/7 sin ordenador encendido)
        </h2>
        <p className="leading-relaxed">
          El proyecto incluye los archivos listos en <span className="font-mono text-[#E2E8F0]">render.yaml</span>,{' '}
          <span className="font-mono text-[#E2E8F0]">Dockerfile</span>,{' '}
          <span className="font-mono text-[#E2E8F0]">render/schema.ts</span> (PostgreSQL + Drizzle ORM) y{' '}
          <span className="font-mono text-[#E2E8F0]">render/worker.ts</span> (Background Worker independiente con cola persistente y soporte de refresh token de Google para subidas desatendidas mientras tu iPad está cerrado).
        </p>
        <p className="leading-relaxed">
          <strong className="text-[#E2E8F0]">Limitaciones reales en Render:</strong> los planes Free suspenden servicios web tras inactividad y carecen de discos persistentes. Para procesar 300+ vídeos de forma continua, usa un Web Service (Starter o superior), un Background Worker independiente, PostgreSQL gestionado, Render Disk montado en <span className="font-mono text-[#E2E8F0]">/data</span> y configura <span className="font-mono text-[#E2E8F0]">GOOGLE_REFRESH_TOKEN</span> en el panel privado Environment.
        </p>
      </section>
    </div>
  );
};
