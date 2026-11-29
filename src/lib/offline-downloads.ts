import { openDB, type IDBPDatabase } from 'idb';
import type { DownloadStatus, MediaFormat } from '../../packages/shared/src/types.ts';

export interface OfflineDownloadEntry {
  assetId: string;
  contentType: 'movie' | 'episode';
  contentId: string;
  title: string;
  posterUrl: string | null;
  quality: string;
  format: MediaFormat;
  status: DownloadStatus;
  bytesDownloaded: number;
  totalBytes: number;
  speedBytesPerSec: number;
  etaSeconds: number | null;
  errorMessage: string | null;
  checksumSha256: string | null;
  blob?: Blob;
  subtitles?: Array<{ languageCode: string; label: string; vttText: string }>;
  updatedAt: string;
}

export interface QueuedProgressEvent {
  id: string;
  contentType: 'movie' | 'episode';
  contentId: string;
  positionSeconds: number;
  durationSeconds: number;
  completed: boolean;
  lastPlaybackAt: string;
}

const DB_NAME = 'cinema_offline_v1';
const DB_VERSION = 1;

let dbPromise: Promise<IDBPDatabase> | null = null;

function getDb(): Promise<IDBPDatabase> {
  if (!dbPromise) {
    dbPromise = openDB(DB_NAME, DB_VERSION, {
      upgrade(db) {
        if (!db.objectStoreNames.contains('downloads')) {
          db.createObjectStore('downloads', { keyPath: 'assetId' });
        }
        if (!db.objectStoreNames.contains('catalog_cache')) {
          db.createObjectStore('catalog_cache', { keyPath: 'key' });
        }
        if (!db.objectStoreNames.contains('progress_queue')) {
          db.createObjectStore('progress_queue', { keyPath: 'id' });
        }
      },
    });
  }
  return dbPromise;
}

const activeControllers = new Map<string, AbortController>();

export async function getStorageQuotaEstimate(): Promise<{
  usageBytes: number;
  quotaBytes: number;
  supported: boolean;
}> {
  if (typeof navigator !== 'undefined' && navigator.storage && navigator.storage.estimate) {
    try {
      const est = await navigator.storage.estimate();
      return {
        usageBytes: est.usage ?? 0,
        quotaBytes: est.quota ?? 0,
        supported: true,
      };
    } catch {
      return { usageBytes: 0, quotaBytes: 0, supported: false };
    }
  }
  return { usageBytes: 0, quotaBytes: 0, supported: false };
}

export async function listOfflineDownloads(): Promise<OfflineDownloadEntry[]> {
  const db = await getDb();
  const rows = (await db.getAll('downloads')) as OfflineDownloadEntry[];
  return rows.sort((a, b) => Date.parse(b.updatedAt) - Date.parse(a.updatedAt));
}

export async function getOfflineDownload(assetId: string): Promise<OfflineDownloadEntry | null> {
  const db = await getDb();
  const entry = (await db.get('downloads', assetId)) as OfflineDownloadEntry | undefined;
  return entry ?? null;
}

export async function getOfflinePlayableMedia(assetId: string): Promise<{
  objectUrl: string;
  format: MediaFormat;
  subtitles: Array<{ languageCode: string; label: string; url: string }>;
} | null> {
  const entry = await getOfflineDownload(assetId);
  if (!entry || entry.status !== 'completed' || !entry.blob) return null;
  const objectUrl = URL.createObjectURL(entry.blob);
  const subtitles = (entry.subtitles || []).map((s) => ({
    languageCode: s.languageCode,
    label: s.label,
    url: URL.createObjectURL(new Blob([s.vttText], { type: 'text/vtt' })),
  }));
  return { objectUrl, format: entry.format, subtitles };
}

export async function getOfflinePlayableByContent(
  contentType: 'movie' | 'episode',
  contentId: string,
): Promise<{
  assetId: string;
  objectUrl: string;
  format: MediaFormat;
  subtitles: Array<{ languageCode: string; label: string; url: string }>;
} | null> {
  const all = await listOfflineDownloads();
  const match = all.find(
    (d) => d.contentType === contentType && d.contentId === contentId && d.status === 'completed' && d.blob,
  );
  if (!match) return null;
  const media = await getOfflinePlayableMedia(match.assetId);
  if (!media) return null;
  return { assetId: match.assetId, ...media };
}

async function computeSha256Hex(blob: Blob): Promise<string> {
  const buf = await blob.arrayBuffer();
  const digest = await crypto.subtle.digest('SHA-256', buf);
  return Array.from(new Uint8Array(digest))
    .map((b) => b.toString(16).padStart(2, '0'))
    .join('');
}

export async function startOfflineDownload(params: {
  assetId: string;
  contentType: 'movie' | 'episode';
  contentId: string;
  title: string;
  posterUrl: string | null;
  quality: string;
  format: MediaFormat;
  streamUrl: string;
  totalBytes: number;
  checksumSha256: string | null;
  subtitles: Array<{ languageCode: string; label: string; url: string }>;
  onProgress: (entry: OfflineDownloadEntry) => void;
  onSyncRemote?: (entry: OfflineDownloadEntry) => Promise<void>;
}): Promise<OfflineDownloadEntry> {
  if (params.format === 'hls' || params.format === 'dash') {
    const failedEntry: OfflineDownloadEntry = {
      assetId: params.assetId,
      contentType: params.contentType,
      contentId: params.contentId,
      title: params.title,
      posterUrl: params.posterUrl,
      quality: params.quality,
      format: params.format,
      status: 'failed',
      bytesDownloaded: 0,
      totalBytes: params.totalBytes,
      speedBytesPerSec: 0,
      etaSeconds: null,
      errorMessage:
        'Browser IndexedDB offline downloads require progressive MP4/WebM assets. Use Android native Media3 for HLS/DASH offline downloads.',
      checksumSha256: params.checksumSha256,
      updatedAt: new Date().toISOString(),
    };
    const db = await getDb();
    await db.put('downloads', failedEntry);
    params.onProgress(failedEntry);
    return failedEntry;
  }

  const quota = await getStorageQuotaEstimate();
  if (quota.supported && quota.quotaBytes > 0 && params.totalBytes > 0) {
    const available = quota.quotaBytes - quota.usageBytes;
    if (params.totalBytes > available) {
      throw new Error('Insufficient browser storage quota for this download.');
    }
  }

  const controller = new AbortController();
  activeControllers.set(params.assetId, controller);

  const db = await getDb();
  let entry: OfflineDownloadEntry = {
    assetId: params.assetId,
    contentType: params.contentType,
    contentId: params.contentId,
    title: params.title,
    posterUrl: params.posterUrl,
    quality: params.quality,
    format: params.format,
    status: 'downloading',
    bytesDownloaded: 0,
    totalBytes: params.totalBytes,
    speedBytesPerSec: 0,
    etaSeconds: null,
    errorMessage: null,
    checksumSha256: params.checksumSha256,
    updatedAt: new Date().toISOString(),
  };

  await db.put('downloads', entry);
  params.onProgress(entry);
  if (params.onSyncRemote) {
    params.onSyncRemote(entry).catch(() => {});
  }

  try {
    const response = await fetch(params.streamUrl, { signal: controller.signal });
    if (!response.ok || !response.body) {
      throw new Error(`Download failed with status ${response.status}.`);
    }

    const contentLength = Number(response.headers.get('content-length') || params.totalBytes || 0);
    const reader = response.body.getReader();
    const chunks: Uint8Array[] = [];
    let received = 0;
    const startedAt = Date.now();
    let lastEmitAt = 0;

    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      if (value) {
        chunks.push(value);
        received += value.byteLength;
        const now = Date.now();
        if (now - lastEmitAt > 150) {
          const elapsedSec = Math.max(0.1, (now - startedAt) / 1000);
          const speed = Math.round(received / elapsedSec);
          const remaining = contentLength > received && speed > 0 ? Math.ceil((contentLength - received) / speed) : null;
          entry = {
            ...entry,
            bytesDownloaded: received,
            totalBytes: contentLength || received,
            speedBytesPerSec: speed,
            etaSeconds: remaining,
            updatedAt: new Date().toISOString(),
          };
          params.onProgress(entry);
          lastEmitAt = now;
        }
      }
    }

    const mimeType = params.format === 'webm' ? 'video/webm' : 'video/mp4';
    const blobParts = chunks.map((chunk) => new Uint8Array(chunk));
    const blob = new Blob(blobParts, { type: mimeType });

    if (params.checksumSha256 && typeof crypto !== 'undefined' && crypto.subtle) {
      const digest = await computeSha256Hex(blob);
      if (digest !== params.checksumSha256.toLowerCase()) {
        throw new Error('Downloaded file failed SHA-256 integrity verification.');
      }
    }

    const cachedSubtitles: Array<{ languageCode: string; label: string; vttText: string }> = [];
    for (const sub of params.subtitles) {
      try {
        const subResp = await fetch(sub.url);
        if (subResp.ok) {
          cachedSubtitles.push({
            languageCode: sub.languageCode,
            label: sub.label,
            vttText: await subResp.text(),
          });
        }
      } catch {
        // Non-fatal if an optional subtitle fails during offline save
      }
    }

    entry = {
      ...entry,
      status: 'completed',
      bytesDownloaded: blob.size,
      totalBytes: blob.size,
      speedBytesPerSec: 0,
      etaSeconds: 0,
      blob,
      subtitles: cachedSubtitles,
      errorMessage: null,
      updatedAt: new Date().toISOString(),
    };
    await db.put('downloads', entry);
    params.onProgress(entry);
    if (params.onSyncRemote) {
      await params.onSyncRemote(entry).catch(() => {});
    }
    return entry;
  } catch (err) {
    const isAborted = err instanceof DOMException && err.name === 'AbortError';
    const existing = await getOfflineDownload(params.assetId);
    if (isAborted && existing?.status === 'paused') {
      params.onProgress(existing);
      return existing;
    }
    entry = {
      ...entry,
      status: isAborted ? 'paused' : 'failed',
      speedBytesPerSec: 0,
      etaSeconds: null,
      errorMessage: isAborted ? 'Download paused by user.' : err instanceof Error ? err.message : 'Download failed.',
      updatedAt: new Date().toISOString(),
    };
    await db.put('downloads', entry);
    params.onProgress(entry);
    if (params.onSyncRemote) {
      await params.onSyncRemote(entry).catch(() => {});
    }
    return entry;
  } finally {
    activeControllers.delete(params.assetId);
  }
}

export async function pauseOfflineDownload(assetId: string): Promise<void> {
  const db = await getDb();
  const entry = await getOfflineDownload(assetId);
  if (entry) {
    await db.put('downloads', {
      ...entry,
      status: 'paused',
      speedBytesPerSec: 0,
      etaSeconds: null,
      updatedAt: new Date().toISOString(),
    });
  }
  const ctrl = activeControllers.get(assetId);
  if (ctrl) ctrl.abort();
}

export async function deleteOfflineDownload(assetId: string): Promise<void> {
  const ctrl = activeControllers.get(assetId);
  if (ctrl) ctrl.abort();
  const db = await getDb();
  await db.delete('downloads', assetId);
}

// ---------------- CATALOG & PROGRESS OFFLINE CACHE ----------------

export async function saveCatalogCache(key: string, data: unknown): Promise<void> {
  const db = await getDb();
  await db.put('catalog_cache', { key, data, updatedAt: new Date().toISOString() });
}

export async function loadCatalogCache<T>(key: string): Promise<T | null> {
  const db = await getDb();
  const row = (await db.get('catalog_cache', key)) as { data: T } | undefined;
  return row ? row.data : null;
}

export async function enqueueOfflineProgress(event: Omit<QueuedProgressEvent, 'id'>): Promise<void> {
  const db = await getDb();
  const id = `${event.contentType}:${event.contentId}`;
  await db.put('progress_queue', { id, ...event });
}

export async function listQueuedOfflineProgress(): Promise<QueuedProgressEvent[]> {
  const db = await getDb();
  return (await db.getAll('progress_queue')) as QueuedProgressEvent[];
}

export async function removeQueuedOfflineProgress(id: string): Promise<void> {
  const db = await getDb();
  await db.delete('progress_queue', id);
}
