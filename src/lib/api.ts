import { getCachedDriveToken, getFreshIdToken } from './firebase.ts';

export async function apiFetch<T>(
  url: string,
  options: RequestInit = {},
  opts: { requireDriveToken?: boolean } = {},
): Promise<T> {
  const idToken = await getFreshIdToken();
  const driveToken = getCachedDriveToken();

  const headers: Record<string, string> = {
    'Content-Type': 'application/json',
    ...((options.headers as Record<string, string>) || {}),
  };

  if (idToken) {
    headers.Authorization = `Bearer ${idToken}`;
  }
  if (driveToken) {
    headers['X-Drive-Token'] = driveToken;
  } else if (opts.requireDriveToken) {
    throw new Error('Tu sesión de Google Drive necesita reconectarse. Pulsa "Reconectar Drive".');
  }

  const res = await fetch(url, {
    ...options,
    headers,
  });

  const data = (await res.json().catch(() => ({}))) as T & { error?: string };
  if (!res.ok) {
    const err = new Error(data.error || `Error HTTP ${res.status}`) as Error & { status?: number };
    err.status = res.status;
    throw err;
  }
  return data;
}

/**
 * Opens an authenticated Server-Sent Events stream using fetch() so the Firebase ID token
 * travels in the Authorization header instead of URL query parameters.
 */
export function connectWorkerStream<T>(
  url: string,
  handlers: {
    onMessage: (data: T) => void;
    onAuthError?: () => void;
    onDisconnect?: () => void;
  },
): () => void {
  let stopped = false;
  let controller: AbortController | null = null;
  let retryTimer: ReturnType<typeof setTimeout> | null = null;

  const scheduleReconnect = (delayMs: number) => {
    if (stopped) return;
    if (retryTimer) clearTimeout(retryTimer);
    retryTimer = setTimeout(() => {
      void start();
    }, delayMs);
  };

  const start = async () => {
    if (stopped) return;
    controller = new AbortController();
    try {
      const idToken = await getFreshIdToken();
      const driveToken = getCachedDriveToken();
      const headers: Record<string, string> = { Accept: 'text/event-stream' };
      if (idToken) headers.Authorization = `Bearer ${idToken}`;
      if (driveToken) headers['X-Drive-Token'] = driveToken;

      const res = await fetch(url, {
        method: 'GET',
        headers,
        signal: controller.signal,
        cache: 'no-store',
      });

      if (res.status === 401) {
        handlers.onAuthError?.();
        return;
      }
      if (!res.ok || !res.body) {
        handlers.onDisconnect?.();
        scheduleReconnect(5000);
        return;
      }

      const reader = res.body.getReader();
      const decoder = new TextDecoder();
      let buffer = '';

      while (!stopped) {
        const { done, value } = await reader.read();
        if (done) break;
        buffer += decoder.decode(value, { stream: true });
        const events = buffer.split('\n\n');
        buffer = events.pop() || '';
        for (const evt of events) {
          const lines = evt.split('\n');
          for (const line of lines) {
            if (line.startsWith('data:')) {
              const jsonText = line.slice(5).trim();
              if (!jsonText) continue;
              try {
                handlers.onMessage(JSON.parse(jsonText) as T);
              } catch {
                // ignore malformed frame
              }
            }
          }
        }
      }

      if (!stopped) {
        handlers.onDisconnect?.();
        scheduleReconnect(3000);
      }
    } catch {
      if (!stopped) {
        handlers.onDisconnect?.();
        scheduleReconnect(4000);
      }
    }
  };

  void start();

  return () => {
    stopped = true;
    if (retryTimer) clearTimeout(retryTimer);
    controller?.abort();
  };
}

