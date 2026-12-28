/**
 * Server-side Google OAuth2 offline token manager for unattended cloud uploads.
 *
 * Uses GOOGLE_CLIENT_ID, GOOGLE_CLIENT_SECRET, and GOOGLE_REFRESH_TOKEN from
 * server environment variables only. Never exposed to the browser or logs.
 */

interface CachedToken {
  accessToken: string;
  expiresAtMs: number;
}

let cachedOfflineToken: CachedToken | null = null;
let refreshInFlight: Promise<string | null> | null = null;

function readEnvTrimmed(name: string): string {
  return String(process.env[name] || '').trim();
}

export function hasOfflineDriveCredentials(): boolean {
  return Boolean(
    readEnvTrimmed('GOOGLE_CLIENT_ID') &&
      readEnvTrimmed('GOOGLE_CLIENT_SECRET') &&
      readEnvTrimmed('GOOGLE_REFRESH_TOKEN'),
  );
}

export function clearOfflineTokenCache(): void {
  cachedOfflineToken = null;
}

export async function getOfflineDriveAccessToken(forceRefresh = false): Promise<string | null> {
  if (!hasOfflineDriveCredentials()) return null;

  const now = Date.now();
  // Reuse cached access token until 5 minutes before expiry.
  if (!forceRefresh && cachedOfflineToken && now < cachedOfflineToken.expiresAtMs - 5 * 60_000) {
    return cachedOfflineToken.accessToken;
  }

  if (refreshInFlight) {
    return refreshInFlight;
  }

  refreshInFlight = (async () => {
    const clientId = readEnvTrimmed('GOOGLE_CLIENT_ID');
    const clientSecret = readEnvTrimmed('GOOGLE_CLIENT_SECRET');
    const refreshToken = readEnvTrimmed('GOOGLE_REFRESH_TOKEN');

    try {
      const res = await fetch('https://oauth2.googleapis.com/token', {
        method: 'POST',
        headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
        body: new URLSearchParams({
          client_id: clientId,
          client_secret: clientSecret,
          refresh_token: refreshToken,
          grant_type: 'refresh_token',
        }),
        signal: AbortSignal.timeout(15_000),
      });

      if (!res.ok) {
        console.error(`[driveAuth] Error renovando token OAuth offline: HTTP ${res.status}`);
        return null;
      }

      const data = (await res.json()) as { access_token?: string; expires_in?: number };
      if (!data.access_token) {
        return null;
      }

      const expiresInSec = Math.max(300, Number(data.expires_in || 3600));
      cachedOfflineToken = {
        accessToken: data.access_token,
        expiresAtMs: Date.now() + expiresInSec * 1000,
      };
      return data.access_token;
    } catch (err) {
      console.error(
        `[driveAuth] Fallo de red renovando token OAuth offline: ${
          err instanceof Error ? err.message : String(err)
        }`,
      );
      return null;
    } finally {
      refreshInFlight = null;
    }
  })();

  return refreshInFlight;
}
