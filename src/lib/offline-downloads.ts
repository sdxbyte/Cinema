import { openDB, type IDBPDatabase } from 'idb';
import { getNativeMedia3Bridge } from '../../packages/playback/src/native-bridge.ts';
import type { DownloadStatus, MediaFormat } from '../../packages/shared/src/types.ts';
import { srtToVtt } from '../../services/metadata/src/language-utils.ts';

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
  audioTracks?: string[];
  seriesId?: string;
  seriesTitle?: string;
  seasonNumber?: number;
  episodeNumber?: number;
  storageBackend?: 'opfs' | 'indexeddb' | 'android_media3';
  opfsFileName?: string;
  nativeLocalUri?: string;
  cacheKey?: string;
  nativeSubtitles?: Array<{ languageCode: string; label: string; url: string }>;
  blob?: Blob;
  subtitles?: Array<{ languageCode: string; label: string; vttText: string }>;
  expiresAt?: null;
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
const OPFS_DIR = 'cinema-media';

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

function sanitizeFileName(raw: string): string {
  return raw.replace(/[^a-zA-Z0-9._-]/g, '_').slice(0, 100);
}

async function getOpfsMediaDir(): Promise<FileSystemDirectoryHandle | null> {
  try {
    if (typeof navigator === 'undefined' || !navigator.storage?.getDirectory) return null;
    const root = await navigator.storage.getDirectory();
    return await root.getDirectoryHandle(OPFS_DIR, { create: true });
  } catch {
    return null;
  }
}

async function readOpfsFile(fileName: string): Promise<File | null> {
  try {
    const dir = await getOpfsMediaDir();
    if (!dir) return null;
    const handle = await dir.getFileHandle(fileName);
    return await handle.getFile();
  } catch {
    return null;
  }
}

async function deleteOpfsFile(fileName: string): Promise<void> {
  try {
    const dir = await getOpfsMediaDir();
    if (!dir) return;
    await dir.removeEntry(fileName);
  } catch {
    // Ignore if already removed
  }
}

export async function requestPersistentDeviceStorage(): Promise<boolean> {
  try {
    if (typeof navigator !== 'undefined' && navigator.storage?.persist) {
      return await navigator.storage.persist();
    }
  } catch {
    // Best-effort browser persistence request
  }
  return false;
}

export async function getStorageQuotaEstimate(): Promise<{
  usageBytes: number;
  quotaBytes: number;
  supported: boolean;
  isNativeDevice: boolean;
}> {
  const nativeBridge = getNativeMedia3Bridge();
  if (nativeBridge) {
    try {
      const info = await nativeBridge.getStorageInfo();
      return {
        usageBytes: info.usedBytes,
        quotaBytes: info.usedBytes + info.availableBytes,
        supported: true,
        isNativeDevice: true,
      };
    } catch {
      // Fall through to navigator.storage
    }
  }
  if (typeof navigator !== 'undefined' && navigator.storage && navigator.storage.estimate) {
    try {
      const est = await navigator.storage.estimate();
      return {
        usageBytes: est.usage ?? 0,
        quotaBytes: est.quota ?? 0,
        supported: true,
        isNativeDevice: false,
      };
    } catch {
      return { usageBytes: 0, quotaBytes: 0, supported: false, isNativeDevice: false };
    }
  }
  return { usageBytes: 0, quotaBytes: 0, supported: false, isNativeDevice: false };
}

export async function listOfflineDownloads(): Promise<OfflineDownloadEntry[]> {
  const db = await getDb();
  const browserRows = (await db.getAll('downloads')) as OfflineDownloadEntry[];

  const nativeBridge = getNativeMedia3Bridge();
  if (nativeBridge) {
    try {
      const nativeRes = await nativeBridge.getDownloads();
      const byId = new Map<string, OfflineDownloadEntry>();
      for (const row of browserRows) {
        byId.set(row.assetId, row);
      }
      for (const item of nativeRes.items) {
        const existing = byId.get(item.assetId);
        const total = Math.max(0, item.totalBytes > 0 ? item.totalBytes : existing?.totalBytes || 0);
        const pctBytes =
          item.percentDownloaded && item.percentDownloaded > 0 && total > 0
            ? Math.round((item.percentDownloaded / 100) * total)
            : 0;
        const downloaded =
          item.status === 'completed' && total > 0 && item.bytesDownloaded <= 0
            ? total
            : Math.max(item.bytesDownloaded, pctBytes);

        byId.set(item.assetId, {
          assetId: item.assetId,
          contentType: existing?.contentType || item.contentType || 'movie',
          contentId: existing?.contentId || item.contentId || item.assetId,
          title: existing?.title || item.title || item.assetId,
          posterUrl: existing?.posterUrl || item.posterUrl || null,
          quality: existing?.quality || item.quality || '720p',
          format: existing?.format || item.format || 'mp4',
          status: item.status,
          bytesDownloaded: downloaded,
          totalBytes: total,
          speedBytesPerSec: item.speedBytesPerSec ?? 0,
          etaSeconds: typeof item.etaSeconds === 'number' && item.etaSeconds > 0 ? item.etaSeconds : null,
          errorMessage:
            item.errorMessage || (item.status === 'failed' ? 'Download interrupted. Tap Retry to resume.' : null),
          checksumSha256: null,
          audioTracks: existing?.audioTracks || item.audioTracks,
          seriesId: existing?.seriesId || item.seriesId,
          seriesTitle: existing?.seriesTitle || item.seriesTitle,
          seasonNumber: existing?.seasonNumber ?? item.seasonNumber,
          episodeNumber: existing?.episodeNumber ?? item.episodeNumber,
          storageBackend: 'android_media3',
          nativeLocalUri: item.localUri,
          cacheKey: item.cacheKey || existing?.cacheKey || item.assetId,
          nativeSubtitles:
            item.subtitles && item.subtitles.length > 0 ? item.subtitles : existing?.nativeSubtitles || [],
          expiresAt: null,
          updatedAt: existing?.updatedAt || new Date().toISOString(),
        });
      }
      return Array.from(byId.values()).sort((a, b) => Date.parse(b.updatedAt) - Date.parse(a.updatedAt));
    } catch {
      // Fallback to IndexedDB records if plugin call unavailable
    }
  }

  return browserRows.sort((a, b) => Date.parse(b.updatedAt) - Date.parse(a.updatedAt));
}

export async function getOfflineDownload(assetId: string): Promise<OfflineDownloadEntry | null> {
  const db = await getDb();
  const entry = (await db.get('downloads', assetId)) as OfflineDownloadEntry | undefined;
  return entry ?? null;
}

async function resolveEntryMediaBlob(entry: OfflineDownloadEntry): Promise<Blob | null> {
  if (entry.storageBackend === 'opfs' && entry.opfsFileName) {
    const file = await readOpfsFile(entry.opfsFileName);
    if (file && file.size > 0) return file;
  }
  if (entry.blob && entry.blob.size > 0) {
    return entry.blob;
  }
  return null;
}

export async function getOfflinePlayableMedia(assetId: string): Promise<{
  objectUrl: string;
  format: MediaFormat;
  subtitles: Array<{ languageCode: string; label: string; url: string }>;
  nativeLocalUri?: string;
  cacheKey?: string;
  audioTracks?: string[];
} | null> {
  const all = await listOfflineDownloads();
  const entry = all.find((d) => d.assetId === assetId);
  if (!entry || entry.status !== 'completed') return null;

  if (entry.storageBackend === 'android_media3' && entry.nativeLocalUri) {
    return {
      objectUrl: entry.nativeLocalUri,
      nativeLocalUri: entry.nativeLocalUri,
      cacheKey: entry.cacheKey || entry.assetId,
      format: entry.format,
      audioTracks: entry.audioTracks,
      subtitles: entry.nativeSubtitles || [],
    };
  }

  const mediaBlob = await resolveEntryMediaBlob(entry);
  if (!mediaBlob) return null;

  const objectUrl = URL.createObjectURL(mediaBlob);
  const subtitles = (entry.subtitles || []).map((s) => ({
    languageCode: s.languageCode,
    label: s.label,
    url: URL.createObjectURL(new Blob([s.vttText], { type: 'text/vtt' })),
  }));
  return { objectUrl, format: entry.format, audioTracks: entry.audioTracks, subtitles };
}

export async function getOfflinePlayableByContent(
  contentType: 'movie' | 'episode',
  contentId: string,
): Promise<{
  assetId: string;
  objectUrl: string;
  format: MediaFormat;
  subtitles: Array<{ languageCode: string; label: string; url: string }>;
  nativeLocalUri?: string;
  cacheKey?: string;
  audioTracks?: string[];
} | null> {
  const all = await listOfflineDownloads();
  const match = all.find(
    (d) => d.contentType === contentType && d.contentId === contentId && d.status === 'completed',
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

export async function saveNativeDownloadMetadata(params: {
  assetId: string;
  contentType: 'movie' | 'episode';
  contentId: string;
  title: string;
  posterUrl: string | null;
  quality: string;
  format: MediaFormat;
  totalBytes: number;
  audioTracks?: string[];
  seriesId?: string;
  seriesTitle?: string;
  seasonNumber?: number;
  episodeNumber?: number;
  subtitles?: Array<{ languageCode: string; label: string; url: string }>;
}): Promise<void> {
  const db = await getDb();
  const entry: OfflineDownloadEntry = {
    assetId: params.assetId,
    contentType: params.contentType,
    contentId: params.contentId,
    title: params.title,
    posterUrl: params.posterUrl,
    quality: params.quality,
    format: params.format,
    status: 'queued',
    bytesDownloaded: 0,
    totalBytes: params.totalBytes,
    speedBytesPerSec: 0,
    etaSeconds: null,
    errorMessage: null,
    checksumSha256: null,
    audioTracks: params.audioTracks,
    seriesId: params.seriesId,
    seriesTitle: params.seriesTitle,
    seasonNumber: params.seasonNumber,
    episodeNumber: params.episodeNumber,
    storageBackend: 'android_media3',
    cacheKey: params.assetId,
    nativeSubtitles: params.subtitles,
    expiresAt: null,
    updatedAt: new Date().toISOString(),
  };
  await db.put('downloads', entry);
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
  audioTracks?: string[];
  seriesId?: string;
  seriesTitle?: string;
  seasonNumber?: number;
  episodeNumber?: number;
  onProgress: (entry: OfflineDownloadEntry) => void;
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
        'Browser offline downloads support MP4/WebM streams. Use the Android APK for HLS/DASH offline downloads.',
      checksumSha256: params.checksumSha256,
      audioTracks: params.audioTracks,
      seriesId: params.seriesId,
      seriesTitle: params.seriesTitle,
      seasonNumber: params.seasonNumber,
      episodeNumber: params.episodeNumber,
      expiresAt: null,
      updatedAt: new Date().toISOString(),
    };
    const db = await getDb();
    await db.put('downloads', failedEntry);
    params.onProgress(failedEntry);
    return failedEntry;
  }

  await requestPersistentDeviceStorage();

  const quota = await getStorageQuotaEstimate();
  if (quota.supported && quota.quotaBytes > 0 && params.totalBytes > 0) {
    const available = quota.quotaBytes - quota.usageBytes;
    if (params.totalBytes > available) {
      throw new Error('Not enough free in-app storage for this download.');
    }
  }

  const controller = new AbortController();
  activeControllers.set(params.assetId, controller);

  const db = await getDb();
  const opfsDir = await getOpfsMediaDir();
  const ext = params.format === 'webm' ? 'webm' : 'mp4';
  const opfsFileName = `${sanitizeFileName(params.assetId)}.${ext}`;
  const useOpfs = Boolean(opfsDir && typeof FileSystemFileHandle !== 'undefined');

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
    audioTracks: params.audioTracks,
    seriesId: params.seriesId,
    seriesTitle: params.seriesTitle,
    seasonNumber: params.seasonNumber,
    episodeNumber: params.episodeNumber,
    storageBackend: useOpfs ? 'opfs' : 'indexeddb',
    opfsFileName: useOpfs ? opfsFileName : undefined,
    expiresAt: null,
    updatedAt: new Date().toISOString(),
  };

  await db.put('downloads', entry);
  params.onProgress(entry);

  let opfsWritable: FileSystemWritableFileStream | null = null;

  try {
    let fallbackChunks: Uint8Array[] = [];
    let received = 0;
    let contentLength = params.totalBytes || 0;
    const startedAt = Date.now();
    let lastEmitAt = 0;

    if (useOpfs && opfsDir) {
      const fileHandle = await opfsDir.getFileHandle(opfsFileName, { create: true });
      opfsWritable = await fileHandle.createWritable();
    }

    const maxRetries = 3;
    for (let attempt = 0; attempt <= maxRetries; attempt += 1) {
      const headers: Record<string, string> = {};
      if (received > 0) {
        headers.Range = `bytes=${received}-`;
      }
      const response = await fetch(params.streamUrl, {
        headers,
        signal: controller.signal,
      });
      if (!response.ok || !response.body) {
        if (attempt < maxRetries && response.status >= 500) {
          await new Promise((r) => setTimeout(r, 500 * (attempt + 1)));
          continue;
        }
        throw new Error(`Download failed with status ${response.status}.`);
      }

      // If server sent full 200 instead of 206 Partial Content during retry, restart cleanly
      if (received > 0 && response.status !== 206) {
        received = 0;
        fallbackChunks = [];
        if (opfsWritable) {
          await opfsWritable.seek(0);
          await opfsWritable.truncate(0);
        }
      }

      if (!contentLength) {
        const rangeHeader = response.headers.get('content-range');
        const rangeTotal = rangeHeader ? Number.parseInt(rangeHeader.split('/')[1] || '0', 10) : 0;
        const headerLen = Number(response.headers.get('content-length') || 0);
        contentLength = rangeTotal || headerLen || 0;
      }

      if (quota.supported && quota.quotaBytes > 0 && contentLength > 0) {
        const available = quota.quotaBytes - quota.usageBytes;
        if (contentLength > available) {
          throw new Error('Movie or series file exceeds available device storage.');
        }
      }

      const reader = response.body.getReader();
      try {
        while (true) {
          const { done, value } = await reader.read();
          if (done) break;
          if (value) {
            if (opfsWritable) {
              await opfsWritable.write(new Uint8Array(value));
            } else {
              fallbackChunks.push(value);
            }
            received += value.byteLength;
            const now = Date.now();
            if (now - lastEmitAt > 150) {
              const elapsedSec = Math.max(0.1, (now - startedAt) / 1000);
              const speed = Math.round(received / elapsedSec);
              const total = contentLength || received;
              const remaining = total > received && speed > 0 ? Math.ceil((total - received) / speed) : null;
              entry = {
                ...entry,
                bytesDownloaded: received,
                totalBytes: total,
                speedBytesPerSec: speed,
                etaSeconds: remaining,
                updatedAt: new Date().toISOString(),
              };
              params.onProgress(entry);
              lastEmitAt = now;
            }
          }
        }
        break; // Completed cleanly
      } catch (streamErr) {
        if (controller.signal.aborted || attempt >= maxRetries) {
          throw streamErr;
        }
        await new Promise((r) => setTimeout(r, 600 * (attempt + 1)));
      }
    }

    let finalBlob: Blob | undefined;
    let finalSize = received;

    if (opfsWritable) {
      await opfsWritable.close();
      opfsWritable = null;
      const savedFile = await readOpfsFile(opfsFileName);
      if (savedFile) {
        finalSize = savedFile.size;
        if (params.checksumSha256 && typeof crypto !== 'undefined' && crypto.subtle) {
          const digest = await computeSha256Hex(savedFile);
          if (digest !== params.checksumSha256.toLowerCase()) {
            await deleteOpfsFile(opfsFileName);
            throw new Error('Downloaded file failed SHA-256 integrity verification.');
          }
        }
      }
    } else {
      const mimeType = params.format === 'webm' ? 'video/webm' : 'video/mp4';
      const blobParts = fallbackChunks.map((chunk) => new Uint8Array(chunk));
      finalBlob = new Blob(blobParts, { type: mimeType });
      finalSize = finalBlob.size;

      if (params.checksumSha256 && typeof crypto !== 'undefined' && crypto.subtle) {
        const digest = await computeSha256Hex(finalBlob);
        if (digest !== params.checksumSha256.toLowerCase()) {
          throw new Error('Downloaded file failed SHA-256 integrity verification.');
        }
      }
    }

    const cachedSubtitles: Array<{ languageCode: string; label: string; vttText: string }> = [];
    for (const sub of params.subtitles) {
      try {
        const subResp = await fetch(sub.url);
        if (subResp.ok) {
          const rawSub = await subResp.text();
          cachedSubtitles.push({
            languageCode: sub.languageCode,
            label: sub.label,
            vttText: /^WEBVTT/i.test(rawSub.trim()) ? rawSub : srtToVtt(rawSub),
          });
        }
      } catch {
        // Non-fatal if an optional subtitle fails during offline save
      }
    }

    entry = {
      ...entry,
      status: 'completed',
      bytesDownloaded: finalSize,
      totalBytes: finalSize,
      speedBytesPerSec: 0,
      etaSeconds: 0,
      blob: finalBlob,
      subtitles: cachedSubtitles,
      errorMessage: null,
      updatedAt: new Date().toISOString(),
    };
    await db.put('downloads', entry);
    params.onProgress(entry);
    return entry;
  } catch (err) {
    if (opfsWritable) {
      await opfsWritable.abort().catch(() => {});
    }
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
    return entry;
  } finally {
    activeControllers.delete(params.assetId);
  }
}

export async function pauseOfflineDownload(assetId: string): Promise<void> {
  const nativeBridge = getNativeMedia3Bridge();
  if (nativeBridge) {
    await nativeBridge.pauseDownload({ assetId }).catch(() => {});
  }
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

export async function resumeOfflineDownload(assetId: string): Promise<boolean> {
  const nativeBridge = getNativeMedia3Bridge();
  if (nativeBridge) {
    try {
      await nativeBridge.resumeDownload({ assetId });
      const db = await getDb();
      const entry = await getOfflineDownload(assetId);
      if (entry) {
        await db.put('downloads', {
          ...entry,
          status: 'downloading',
          errorMessage: null,
          updatedAt: new Date().toISOString(),
        });
      }
      return true;
    } catch {
      return false;
    }
  }
  return false;
}

export async function deleteOfflineDownload(assetId: string): Promise<void> {
  const nativeBridge = getNativeMedia3Bridge();
  if (nativeBridge) {
    await nativeBridge.removeDownload({ assetId }).catch(() => {});
  }
  const ctrl = activeControllers.get(assetId);
  if (ctrl) ctrl.abort();
  const existing = await getOfflineDownload(assetId);
  if (existing?.opfsFileName) {
    await deleteOpfsFile(existing.opfsFileName);
  }
  const db = await getDb();
  await db.delete('downloads', assetId);
}

// ---------------- CATALOG & PROGRESS OFFLINE CACHE ----------------

export async function saveCatalogCache(key: string, data: unknown): Promise<void> {
  const db = await getDb();
  await db.put('catalog_cache', { key, data, updatedAt: new Date().toISOString() });
}

export async function loadCatalogCacheEntry<T>(
  key: string,
): Promise<{ data: T; updatedAt: string } | null> {
  const db = await getDb();
  const row = (await db.get('catalog_cache', key)) as { data: T; updatedAt?: string } | undefined;
  if (!row) return null;
  return { data: row.data, updatedAt: row.updatedAt || new Date(0).toISOString() };
}

export async function loadCatalogCache<T>(key: string): Promise<T | null> {
  const row = await loadCatalogCacheEntry<T>(key);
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
