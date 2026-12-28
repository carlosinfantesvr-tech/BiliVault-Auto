import type { DiscoveredVideoCandidate, SourceType } from '../../src/shared/catalog.ts';

export interface SourceHealthResult {
  ok: boolean;
  configured: boolean;
  authRequired: boolean;
  authenticated: boolean;
  origin: string;
  ytdlp?: string | null;
  ffmpeg?: string | null;
  activeJobs?: number;
  message: string;
  checkedAt: string;
}

export interface DiscoverResult {
  sourceType: SourceType;
  sourceTitle: string;
  totalReported: number;
  pagesScanned: number;
  duplicatesSkipped: number;
  items: DiscoveredVideoCandidate[];
  warnings: string[];
  notes: string[];
}

export interface MediaDownloadRequest {
  sourceUrl: string;
  targetPath: string;
  externalId: string;
  signal?: AbortSignal;
  onProgress?: (pct: number, bytesDownloaded: number, totalBytes: number) => void;
}

export interface VideoSourceConnector {
  readonly id: string;
  readonly label: string;
  checkConnection(): Promise<SourceHealthResult>;
  discover(targetUrl: string, maxItems: number): Promise<DiscoverResult>;
  downloadMedia?(req: MediaDownloadRequest): Promise<{ filePath: string; sizeBytes: number }>;
}
