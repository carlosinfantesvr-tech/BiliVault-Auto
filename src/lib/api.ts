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
