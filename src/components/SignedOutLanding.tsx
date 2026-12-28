import React from 'react';
import { FolderSync, Layers, RefreshCw, ShieldCheck } from 'lucide-react';

interface SignedOutLandingProps {
  onSignIn: () => void;
  isSigningIn: boolean;
  notice?: string | null;
}

export const SignedOutLanding: React.FC<SignedOutLandingProps> = ({
  onSignIn,
  isSigningIn,
  notice,
}) => {
  return (
    <div className="flex min-h-screen flex-col justify-between bg-[#0B0F17] px-6 py-10 text-[#E6ECF5]">
      <header className="mx-auto flex w-full max-w-5xl items-center justify-between gap-8">
        <span className="font-display text-lg font-semibold tracking-tight text-white whitespace-nowrap shrink-0">
          BILLY VAULT AUTO
        </span>
        <span className="text-xs text-[#94A3B8] whitespace-nowrap shrink-0">
          Learn Some Magic
        </span>
      </header>

      <main className="mx-auto my-auto grid w-full max-w-5xl grid-cols-1 items-center gap-12 py-12 lg:grid-cols-12">
        <div className="lg:col-span-7">
          <h1 className="font-display text-[clamp(2rem,3.6vw,3.1rem)] font-semibold leading-[1.12] tracking-tight text-white text-balance">
            Automatiza tu biblioteca de vídeos de magia en Google Drive
          </h1>
          <p className="mt-5 max-w-xl text-base leading-relaxed text-[#94A3B8]">
            Explora colecciones paginadas, clasifica cada vídeo por técnica con IA y sincroniza
            los archivos verificados dentro de <strong className="font-medium text-[#E2E8F0]">Learn Some Magic</strong> con
            cola persistente y reintentos automáticos en tres pasadas.
          </p>

          <div className="mt-8 grid grid-cols-1 gap-5 border-t border-[#1F2A3D] pt-7 sm:grid-cols-2">
            <div className="flex items-start gap-3">
              <Layers className="mt-0.5 h-4 w-4 shrink-0 text-[#60A5FA]" />
              <div>
                <h2 className="text-sm font-semibold text-[#F1F5F9]">Exploración paginada real</h2>
                <p className="mt-1 text-xs leading-relaxed text-[#94A3B8]">
                  Colecciones, series, favoritos y manifiestos con detección de duplicados.
                </p>
              </div>
            </div>
            <div className="flex items-start gap-3">
              <FolderSync className="mt-0.5 h-4 w-4 shrink-0 text-[#60A5FA]" />
              <div>
                <h2 className="text-sm font-semibold text-[#F1F5F9]">Google Drive verificado</h2>
                <p className="mt-1 text-xs leading-relaxed text-[#94A3B8]">
                  Subidas reanudables, carpetas por categoría y comprobación final por ID.
                </p>
              </div>
            </div>
            <div className="flex items-start gap-3">
              <RefreshCw className="mt-0.5 h-4 w-4 shrink-0 text-[#60A5FA]" />
              <div>
                <h2 className="text-sm font-semibold text-[#F1F5F9]">Reintentos en 3 pasadas</h2>
                <p className="mt-1 text-xs leading-relaxed text-[#94A3B8]">
                  Backoff exponencial persistente para errores de red o cuota sin perder progreso.
                </p>
              </div>
            </div>
            <div className="flex items-start gap-3">
              <ShieldCheck className="mt-0.5 h-4 w-4 shrink-0 text-[#60A5FA]" />
              <div>
                <h2 className="text-sm font-semibold text-[#F1F5F9]">Acceso privado y seguro</h2>
                <p className="mt-1 text-xs leading-relaxed text-[#94A3B8]">
                  Inventario aislado por usuario y permisos de Drive gestionados en memoria.
                </p>
              </div>
            </div>
          </div>
        </div>

        <div className="lg:col-span-5">
          <div className="rounded-xl border border-[#1F2A3D] bg-[#111827] p-7">
            <h2 className="font-display text-lg font-semibold text-white">Conectar cuenta</h2>
            <p className="mt-2 text-sm leading-relaxed text-[#94A3B8]">
              Inicia sesión con tu cuenta de Google para acceder a tu inventario persistente en la
              nube y autorizar el acceso con permiso a Google Drive.
            </p>

            {notice && (
              <div className="mt-4 rounded-lg border border-[#7F1D1D] bg-[#450A0A]/40 px-3.5 py-2.5 text-xs text-[#FCA5A5]">
                {notice}
              </div>
            )}

            <div className="mt-6">
              <button
                type="button"
                className="gsi-material-button w-full"
                onClick={onSignIn}
                disabled={isSigningIn}
              >
                <span className="gsi-material-button-icon" aria-hidden="true">
                  <svg viewBox="0 0 48 48" className="block h-full w-full">
                    <path
                      fill="#EA4335"
                      d="M24 9.5c3.54 0 6.71 1.22 9.21 3.6l6.85-6.85C35.9 2.38 30.47 0 24 0 14.62 0 6.51 5.38 2.56 13.22l7.98 6.19C12.43 13.72 17.74 9.5 24 9.5z"
                    />
                    <path
                      fill="#4285F4"
                      d="M46.98 24.55c0-1.57-.15-3.09-.38-4.55H24v9.02h12.94c-.58 2.96-2.26 5.48-4.78 7.18l7.73 6c4.51-4.18 7.09-10.36 7.09-17.65z"
                    />
                    <path
                      fill="#FBBC05"
                      d="M10.53 28.59c-.48-1.45-.76-2.99-.76-4.59s.27-3.14.76-4.59l-7.98-6.19C.92 16.46 0 20.12 0 24c0 3.88.92 7.54 2.56 10.78l7.97-6.19z"
                    />
                    <path
                      fill="#34A853"
                      d="M24 48c6.48 0 11.93-2.13 15.89-5.81l-7.73-6c-2.15 1.45-4.92 2.3-8.16 2.3-6.26 0-11.57-4.22-13.47-9.91l-7.98 6.19C6.51 42.62 14.62 48 24 48z"
                    />
                  </svg>
                </span>
                <span>{isSigningIn ? 'Conectando...' : 'Sign in with Google'}</span>
              </button>
            </div>

            <p className="mt-4 text-xs leading-relaxed text-[#64748B]">
              No se solicita ni almacena tu contraseña de Google. El token temporal de Drive se
              mantiene únicamente en memoria durante la sesión activa.
            </p>
          </div>
        </div>
      </main>

      <footer className="mx-auto flex w-full max-w-5xl items-center justify-between border-t border-[#1F2A3D] pt-5 text-xs text-[#64748B]">
        <span>BILLY VAULT AUTO</span>
        <span>Arquitectura preparada para Render + PostgreSQL</span>
      </footer>
    </div>
  );
};
