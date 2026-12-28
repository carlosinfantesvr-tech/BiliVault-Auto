import React from 'react';
import { AlertCircle } from 'lucide-react';

interface State {
  hasError: boolean;
  message: string;
}

export class ErrorBoundary extends React.Component<{ children: React.ReactNode }, State> {
  state: State = { hasError: false, message: '' };

  static getDerivedStateFromError(error: Error): State {
    return {
      hasError: true,
      message: error?.message || 'Ha ocurrido un error inesperado en la interfaz.',
    };
  }

  componentDidCatch(error: Error): void {
    console.error('UI ErrorBoundary:', error);
  }

  render() {
    if (!this.state.hasError) {
      return this.props.children;
    }

    return (
      <div className="flex min-h-screen items-center justify-center bg-[#0B0F17] p-6 text-[#E6ECF5]">
        <div className="w-full max-w-lg rounded-xl border border-[#243248] bg-[#111827] p-6">
          <div className="flex items-start gap-3">
            <AlertCircle className="mt-0.5 h-5 w-5 shrink-0 text-[#EF4444]" />
            <div>
              <h1 className="font-display text-lg font-semibold text-white">Error de aplicación</h1>
              <p className="mt-2 break-words text-sm text-[#94A3B8]">{this.state.message}</p>
              <button
                type="button"
                onClick={() => window.location.reload()}
                className="mt-5 rounded-lg bg-[#2563EB] px-4 py-2 text-sm font-medium text-white transition-colors hover:bg-[#1D4ED8]"
              >
                Recargar panel
              </button>
            </div>
          </div>
        </div>
      </div>
    );
  }
}
