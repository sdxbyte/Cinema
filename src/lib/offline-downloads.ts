import { openDB, type IDBPDatabase } from 'idb';
import { getNativeMedia3Bridge } from '../../packages/playback/src/native-bridge.ts';
import type { DownloadStatus, MediaFormat } from '../../packages/shared/src/types.ts';
import {
  isEnglishOrHindiCode,
  normalizeLanguageCode,
  srtToVtt,
} from '../../services/metadata/src/language-utils.ts';

function filterEnHiAudioTracks(tracks?: string[]): string[] | undefined {
  if (!tracks) return undefined;
  const cleaned = Array.from(
    new Set(
      tracks
        .map((t) => normalizeLanguageCode(t, ''))
        .filter((code) => isEnglishOrHindiCode(code)),
    ),
  );
  return cleaned;
}

function hasOnlyDisallowedAudioTracks(tracks?: string[]): boolean {
  if (!tracks || tracks.length === 0) return false;
  return !tracks.some((t) => isEnglishOrHindiCode(t));
}

function sanitizeOfflineEntry(entry: OfflineDownloadEntry): OfflineDownloadEntry {
  const filteredAudio = filterEnHiAudioTracks(entry.audioTracks);
  const filteredExtras = entry.extraAudioStreams
    ?.filter((ex) => isEnglishOrHindiCode(ex.languageCode))
    .map((ex) => ({
      ...ex,
      languageCode: normalizeLanguageCode(ex.languageCode, 'en'),
    }));
  const filteredNativeSubs = entry.nativeSubtitles?.filter((sub) =>
    isEnglishOrHindiCode(sub.languageCode),
  );
  const filteredSubs = entry.subtitles?.filter((sub) => isEnglishOrHindiCode(sub.languageCode));
  return {
    ...entry,
    audioTracks:
      filteredAudio && filteredAudio.length > 0
        ? filteredAudio
        : filteredExtras && filteredExtras.length > 0
          ? Array.from(new Set(filteredExtras.map((e) => e.languageCode)))
          : entry.audioTracks?.length
            ? ['en']
            : undefined,
    extraAudioStreams: filteredExtras && filteredExtras.length > 0 ? filteredExtras : undefined,
    nativeSubtitles: filteredNativeSubs,
    subtitles: filteredSubs,
  };
}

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
  streamUrl?: string;
  extraAudioStreams?: Array<{
    languageCode: string;
    label?: string;
    streamUrl?: string;
    localUri?: string;
    opfsFileName?: string;
    format: MediaFormat;
    qualityLabel?: string;
    fileSizeBytes?: number;
    blob?: Blob;
  }>;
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
          extraAudioStreams:
            item.extraAudioStreams && item.extraAudioStreams.length > 0
              ? item.extraAudioStreams.map((ex) => ({
                  languageCode: ex.languageCode,
                  label: ex.label,
                  localUri: ex.localUri,
                  format: (ex.format as MediaFormat) || 'mp4',
                  qualityLabel: ex.qualityLabel,
                  fileSizeBytes: ex.fileSizeBytes,
                }))
              : existing?.extraAudioStreams,
          nativeSubtitles:
            item.subtitles && item.subtitles.length > 0 ? item.subtitles : existing?.nativeSubtitles || [],
          expiresAt: null,
          updatedAt: existing?.updatedAt || new Date().toISOString(),
        });
      }
      return Array.from(byId.values())
        .filter((entry) => !hasOnlyDisallowedAudioTracks(entry.audioTracks))
        .map(sanitizeOfflineEntry)
        .sort((a, b) => Date.parse(b.updatedAt) - Date.parse(a.updatedAt));
    } catch {
      // Fallback to IndexedDB records if plugin call unavailable
    }
  }

  return browserRows
    .filter((entry) => !hasOnlyDisallowedAudioTracks(entry.audioTracks))
    .map(sanitizeOfflineEntry)
    .sort((a, b) => Date.parse(b.updatedAt) - Date.parse(a.updatedAt));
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

export interface OfflinePlayableStreamVariant {
  assetId: string;
  qualityLabel: string;
  streamUrl: string;
  format: MediaFormat;
  fileSizeBytes: number;
  audioTracks: string[];
}

export async function getOfflinePlayableMedia(assetId: string): Promise<{
  objectUrl: string;
  format: MediaFormat;
  subtitles: Array<{ languageCode: string; label: string; url: string }>;
  nativeLocalUri?: string;
  cacheKey?: string;
  audioTracks?: string[];
  availableStreams?: OfflinePlayableStreamVariant[];
} | null> {
  const all = await listOfflineDownloads();
  const entry = all.find((d) => d.assetId === assetId);
  if (!entry || entry.status !== 'completed') return null;

  const primaryAudio = entry.audioTracks && entry.audioTracks.length > 0 ? entry.audioTracks : ['en'];

  if (entry.storageBackend === 'android_media3' && entry.nativeLocalUri) {
    const nativeStreams: OfflinePlayableStreamVariant[] = [
      {
        assetId: entry.assetId,
        qualityLabel: entry.quality || '720p',
        streamUrl: entry.nativeLocalUri,
        format: entry.format,
        fileSizeBytes: entry.totalBytes,
        audioTracks: primaryAudio,
      },
      ...(entry.extraAudioStreams || [])
        .filter((ex) => Boolean(ex.localUri))
        .map((ex, idx) => ({
          assetId: `${entry.assetId}__dub_${ex.languageCode}_${idx}`,
          qualityLabel: ex.qualityLabel || entry.quality || '720p',
          streamUrl: ex.localUri!,
          format: ex.format || entry.format,
          fileSizeBytes: ex.fileSizeBytes || 0,
          audioTracks: [ex.languageCode],
        })),
    ];
    return {
      objectUrl: entry.nativeLocalUri,
      nativeLocalUri: entry.nativeLocalUri,
      cacheKey: entry.cacheKey || entry.assetId,
      format: entry.format,
      audioTracks: Array.from(
        new Set([...primaryAudio, ...(entry.extraAudioStreams || []).map((ex) => ex.languageCode)]),
      ),
      availableStreams: nativeStreams,
      subtitles: entry.nativeSubtitles || [],
    };
  }

  const mediaBlob = await resolveEntryMediaBlob(entry);
  if (!mediaBlob) return null;

  const objectUrl = URL.createObjectURL(mediaBlob);
  const browserStreams: OfflinePlayableStreamVariant[] = [
    {
      assetId: entry.assetId,
      qualityLabel: entry.quality || '720p',
      streamUrl: objectUrl,
      format: entry.format,
      fileSizeBytes: mediaBlob.size,
      audioTracks: primaryAudio,
    },
  ];
  for (let i = 0; i < (entry.extraAudioStreams || []).length; i += 1) {
    const ex = entry.extraAudioStreams![i];
    let exBlob: Blob | null = null;
    if (ex.opfsFileName) {
      exBlob = await readOpfsFile(ex.opfsFileName);
    }
    if ((!exBlob || exBlob.size === 0) && ex.blob && ex.blob.size > 0) {
      exBlob = ex.blob;
    }
    if (exBlob && exBlob.size > 0) {
      browserStreams.push({
        assetId: `${entry.assetId}__dub_${ex.languageCode}_${i}`,
        qualityLabel: ex.qualityLabel || entry.quality || '720p',
        streamUrl: URL.createObjectURL(exBlob),
        format: ex.format || entry.format,
        fileSizeBytes: exBlob.size,
        audioTracks: [ex.languageCode],
      });
    }
  }
  const mergedAudioTracks = Array.from(
    new Set([...primaryAudio, ...browserStreams.flatMap((st) => st.audioTracks)]),
  );
  const subtitles = (entry.subtitles || []).map((s) => ({
    languageCode: s.languageCode,
    label: s.label,
    url: URL.createObjectURL(new Blob([s.vttText], { type: 'text/vtt' })),
  }));
  return {
    objectUrl,
    format: entry.format,
    audioTracks: mergedAudioTracks,
    availableStreams: browserStreams,
    subtitles,
  };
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
  availableStreams?: OfflinePlayableStreamVariant[];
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

const BROWSER_PARALLEL_THRESHOLD_BYTES = 4 * 1024 * 1024;
const BROWSER_CHUNK_BYTES = 4 * 1024 * 1024;
const BROWSER_MAX_WORKERS = 8;
const BROWSER_MAX_INFLIGHT_WINDOW = 12;
const BROWSER_STALL_TIMEOUT_MS = 12_000;
const FALLBACK_WRITE_COALESCE_BYTES = 1024 * 1024; // 1 MB OPFS IPC batching

function isSafeBrowserDownloadUrl(rawUrl: string): boolean {
  if (rawUrl.startsWith('/')) return true;
  try {
    const parsed = new URL(rawUrl, typeof window !== 'undefined' ? window.location.origin : 'https://cinema.local');
    if (parsed.protocol === 'https:') return true;
    return (
      parsed.protocol === 'http:' &&
      (parsed.hostname === 'localhost' || parsed.hostname === '127.0.0.1')
    );
  } catch {
    return false;
  }
}

async function probeBrowserRangeSupport(
  streamUrl: string,
  signal: AbortSignal,
): Promise<{ totalBytes: number; supportsRanges: boolean }> {
  try {
    const head = await fetch(streamUrl, { method: 'HEAD', signal });
    if (head.ok) {
      const len = Number(head.headers.get('content-length') || 0);
      const accept = (head.headers.get('accept-ranges') || '').toLowerCase() === 'bytes';
      if (len > 0 && accept) {
        return { totalBytes: len, supportsRanges: true };
      }
    }
  } catch {
    // HEAD may be rejected or CORS-restricted; verify with 1-byte Range probe below
  }

  try {
    const probe = await fetch(streamUrl, {
      headers: { Range: 'bytes=0-0' },
      signal,
    });
    if (probe.status === 206) {
      await probe.body?.cancel().catch(() => {});
      const rangeHeader = probe.headers.get('content-range') || '';
      const total = Number.parseInt(rangeHeader.split('/')[1] || '0', 10);
      if (total > 0) {
        return { totalBytes: total, supportsRanges: true };
      }
    }
    const len = Number(probe.headers.get('content-length') || 0);
    await probe.body?.cancel().catch(() => {});
    return { totalBytes: len > 0 ? len : 0, supportsRanges: false };
  } catch {
    return { totalBytes: 0, supportsRanges: false };
  }
}

async function fetchRangeChunkWithTimeout(
  streamUrl: string,
  start: number,
  end: number,
  parentSignal: AbortSignal,
  onDelta: (bytes: number) => void,
): Promise<Uint8Array> {
  const chunkCtrl = new AbortController();
  const onParentAbort = () => chunkCtrl.abort();
  if (parentSignal.aborted) {
    throw new DOMException('Aborted', 'AbortError');
  }
  parentSignal.addEventListener('abort', onParentAbort, { once: true });

  let stallTimer: ReturnType<typeof setTimeout> | null = null;
  const resetStallTimer = () => {
    if (stallTimer) clearTimeout(stallTimer);
    stallTimer = setTimeout(() => chunkCtrl.abort(new Error('Chunk socket stalled')), BROWSER_STALL_TIMEOUT_MS);
  };

  try {
    resetStallTimer();
    const response = await fetch(streamUrl, {
      headers: { Range: `bytes=${start}-${end}` },
      signal: chunkCtrl.signal,
    });

    if (start > 0 && response.status !== 206) {
      throw new Error(`Range request returned HTTP ${response.status} instead of 206`);
    }
    if (!response.ok || !response.body) {
      throw new Error(`Chunk download failed with status ${response.status}`);
    }

    const expectedLen = end - start + 1;
    const out = new Uint8Array(expectedLen);
    let offset = 0;
    const reader = response.body.getReader();

    while (offset < expectedLen) {
      const { done, value } = await reader.read();
      if (done) break;
      if (value && value.byteLength > 0) {
        resetStallTimer();
        const remaining = expectedLen - offset;
        const sliceLen = Math.min(remaining, value.byteLength);
        out.set(sliceLen === value.byteLength ? value : value.subarray(0, sliceLen), offset);
        offset += sliceLen;
        onDelta(sliceLen);
      }
    }

    if (offset < expectedLen) {
      throw new Error(`Truncated chunk (${offset}/${expectedLen} bytes)`);
    }
    return out;
  } finally {
    if (stallTimer) clearTimeout(stallTimer);
    parentSignal.removeEventListener('abort', onParentAbort);
  }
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
  extraAudioStreams?: Array<{
    languageCode: string;
    label?: string;
    streamUrl: string;
    format: MediaFormat;
    qualityLabel?: string;
    totalBytes?: number;
  }>;
  seriesId?: string;
  seriesTitle?: string;
  seasonNumber?: number;
  episodeNumber?: number;
  onProgress: (entry: OfflineDownloadEntry) => void;
}): Promise<OfflineDownloadEntry> {
  if (!isSafeBrowserDownloadUrl(params.streamUrl)) {
    throw new Error('Blocked unsafe download URL.');
  }
  if (hasOnlyDisallowedAudioTracks(params.audioTracks)) {
    throw new Error('Only English and Hindi spoken titles are permitted for offline download.');
  }

  const sanitizedAudioTracks = filterEnHiAudioTracks(params.audioTracks);
  const sanitizedSubtitles = params.subtitles.filter((sub) => isEnglishOrHindiCode(sub.languageCode));
  const sanitizedExtraStreams = (params.extraAudioStreams || [])
    .filter((ex) => isEnglishOrHindiCode(ex.languageCode))
    .map((ex) => ({
      ...ex,
      languageCode: normalizeLanguageCode(ex.languageCode, 'en'),
    }));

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
      audioTracks: sanitizedAudioTracks,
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
    audioTracks: sanitizedAudioTracks,
    extraAudioStreams: sanitizedExtraStreams.map((ex) => ({
      languageCode: ex.languageCode,
      label: ex.label,
      streamUrl: ex.streamUrl,
      format: ex.format,
      qualityLabel: ex.qualityLabel,
      fileSizeBytes: ex.totalBytes,
    })),
    seriesId: params.seriesId,
    seriesTitle: params.seriesTitle,
    seasonNumber: params.seasonNumber,
    episodeNumber: params.episodeNumber,
    storageBackend: useOpfs ? 'opfs' : 'indexeddb',
    opfsFileName: useOpfs ? opfsFileName : undefined,
    streamUrl: params.streamUrl,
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
    let windowStartMs = Date.now();
    let windowBytes = 0;
    let liveSpeed = 0;
    let lastEmitAt = 0;

    const emitProgress = (delta: number) => {
      received += delta;
      windowBytes += delta;
      const now = Date.now();
      const winElapsed = now - windowStartMs;
      if (winElapsed >= 2500) {
        liveSpeed = Math.round((windowBytes * 1000) / Math.max(1, winElapsed));
        windowStartMs = now;
        windowBytes = 0;
      }
      if (now - lastEmitAt > 200) {
        const instantSpeed =
          liveSpeed > 0 ? liveSpeed : Math.round((windowBytes * 1000) / Math.max(250, now - windowStartMs));
        const total = contentLength || received;
        const remaining = total > received && instantSpeed > 0 ? Math.ceil((total - received) / instantSpeed) : null;
        entry = {
          ...entry,
          bytesDownloaded: received,
          totalBytes: total,
          speedBytesPerSec: instantSpeed,
          etaSeconds: remaining,
          updatedAt: new Date().toISOString(),
        };
        params.onProgress(entry);
        lastEmitAt = now;
      }
    };

    if (useOpfs && opfsDir) {
      const fileHandle = await opfsDir.getFileHandle(opfsFileName, { create: true });
      opfsWritable = await fileHandle.createWritable();
    }

    const probe = await probeBrowserRangeSupport(params.streamUrl, controller.signal);
    if (probe.totalBytes > 0) {
      contentLength = probe.totalBytes;
    }

    if (quota.supported && quota.quotaBytes > 0 && contentLength > 0) {
      const available = quota.quotaBytes - quota.usageBytes;
      if (contentLength > available) {
        throw new Error('Movie or series file exceeds available device storage.');
      }
    }

    let completedParallel = false;

    if (probe.supportsRanges && contentLength >= BROWSER_PARALLEL_THRESHOLD_BYTES) {
      const chunks: Array<{ index: number; start: number; end: number }> = [];
      let cursor = 0;
      let idx = 0;
      while (cursor < contentLength) {
        const end = Math.min(cursor + BROWSER_CHUNK_BYTES - 1, contentLength - 1);
        chunks.push({ index: idx, start: cursor, end });
        cursor = end + 1;
        idx += 1;
      }

      const pendingFlush = new Map<number, Uint8Array>();
      let nextWriteIdx = 0;
      let nextPullIdx = 0;
      let flushLock: Promise<void> = Promise.resolve();

      const drainOrderedChunks = () => {
        flushLock = flushLock.then(async () => {
          while (pendingFlush.has(nextWriteIdx)) {
            const buf = pendingFlush.get(nextWriteIdx)!;
            pendingFlush.delete(nextWriteIdx);
            if (opfsWritable) {
              await opfsWritable.write(new Uint8Array(buf));
            } else {
              fallbackChunks.push(buf);
            }
            nextWriteIdx += 1;
          }
        });
        return flushLock;
      };

      const workerCount = Math.min(BROWSER_MAX_WORKERS, chunks.length);
      try {
        await Promise.all(
          Array.from({ length: workerCount }, async () => {
            while (!controller.signal.aborted) {
              while (
                !controller.signal.aborted &&
                nextPullIdx - nextWriteIdx >= BROWSER_MAX_INFLIGHT_WINDOW
              ) {
                await new Promise((r) => setTimeout(r, 40));
              }
              const myIdx = nextPullIdx;
              if (myIdx >= chunks.length) break;
              nextPullIdx += 1;
              const chunk = chunks[myIdx];

              let chunkData: Uint8Array | null = null;
              let lastErr: unknown = null;
              for (let attempt = 0; attempt < 4; attempt += 1) {
                if (controller.signal.aborted) {
                  throw new DOMException('Aborted', 'AbortError');
                }
                let reportedForAttempt = 0;
                try {
                  chunkData = await fetchRangeChunkWithTimeout(
                    params.streamUrl,
                    chunk.start,
                    chunk.end,
                    controller.signal,
                    (delta) => {
                      reportedForAttempt += delta;
                      emitProgress(delta);
                    },
                  );
                  break;
                } catch (err) {
                  lastErr = err;
                  if (controller.signal.aborted) throw err;
                  // Roll back partial progress delta from the aborted attempt
                  if (reportedForAttempt > 0) {
                    received = Math.max(0, received - reportedForAttempt);
                  }
                  await new Promise((r) => setTimeout(r, 350 * (attempt + 1)));
                }
              }

              if (!chunkData) {
                throw lastErr instanceof Error ? lastErr : new Error('Chunk transfer failed');
              }
              pendingFlush.set(chunk.index, chunkData);
              await drainOrderedChunks();
            }
          }),
        );
        await drainOrderedChunks();
        completedParallel = !controller.signal.aborted && nextWriteIdx === chunks.length;
      } catch (parallelErr) {
        if (controller.signal.aborted) throw parallelErr;
        // Fallback to buffered single-stream fetch below if Range requests fail mid-flight
        received = 0;
        windowBytes = 0;
        windowStartMs = Date.now();
        liveSpeed = 0;
        fallbackChunks = [];
        if (opfsWritable) {
          await opfsWritable.seek(0);
          await opfsWritable.truncate(0);
        }
      }
    }

    if (!completedParallel) {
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
        const pendingWriteParts: Uint8Array[] = [];
        let pendingWriteBytes = 0;

        const flushPendingOpfs = async () => {
          if (!opfsWritable || pendingWriteBytes === 0) return;
          const merged = new Uint8Array(pendingWriteBytes);
          let pos = 0;
          for (const part of pendingWriteParts) {
            merged.set(part, pos);
            pos += part.byteLength;
          }
          pendingWriteParts.length = 0;
          pendingWriteBytes = 0;
          await opfsWritable.write(merged);
        };

        try {
          while (true) {
            const { done, value } = await reader.read();
            if (done) break;
            if (value) {
              if (opfsWritable) {
                pendingWriteParts.push(value);
                pendingWriteBytes += value.byteLength;
                if (pendingWriteBytes >= FALLBACK_WRITE_COALESCE_BYTES) {
                  await flushPendingOpfs();
                }
              } else {
                fallbackChunks.push(value);
              }
              emitProgress(value.byteLength);
            }
          }
          await flushPendingOpfs();
          break; // Completed cleanly
        } catch (streamErr) {
          await flushPendingOpfs().catch(() => {});
          if (controller.signal.aborted || attempt >= maxRetries) {
            throw streamErr;
          }
          await new Promise((r) => setTimeout(r, 600 * (attempt + 1)));
        }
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
    for (const sub of sanitizedSubtitles) {
      try {
        const subResp = await fetch(sub.url);
        if (subResp.ok) {
          const rawSub = await subResp.text();
          cachedSubtitles.push({
            languageCode: normalizeLanguageCode(sub.languageCode, 'en'),
            label: sub.label,
            vttText: /^WEBVTT/i.test(rawSub.trim()) ? rawSub : srtToVtt(rawSub),
          });
        }
      } catch {
        // Non-fatal if an optional subtitle fails during offline save
      }
    }

    const cachedExtraStreams: NonNullable<OfflineDownloadEntry['extraAudioStreams']> = [];
    for (const ex of sanitizedExtraStreams) {
      if (!ex.streamUrl || !isSafeBrowserDownloadUrl(ex.streamUrl) || ex.format === 'hls' || ex.format === 'dash') {
        continue;
      }
      try {
        const exResp = await fetch(ex.streamUrl, { signal: controller.signal });
        if (!exResp.ok) continue;
        const exBlob = await exResp.blob();
        if (exBlob.size <= 0) continue;
        const exExt = ex.format === 'webm' ? 'webm' : 'mp4';
        const exOpfsName = `${sanitizeFileName(params.assetId)}__dub_${sanitizeFileName(ex.languageCode)}.${exExt}`;
        if (useOpfs && opfsDir) {
          const exHandle = await opfsDir.getFileHandle(exOpfsName, { create: true });
          const exWritable = await exHandle.createWritable();
          await exWritable.write(exBlob);
          await exWritable.close();
          cachedExtraStreams.push({
            languageCode: ex.languageCode,
            label: ex.label,
            streamUrl: ex.streamUrl,
            opfsFileName: exOpfsName,
            format: ex.format,
            qualityLabel: ex.qualityLabel || params.quality,
            fileSizeBytes: exBlob.size,
          });
        } else {
          cachedExtraStreams.push({
            languageCode: ex.languageCode,
            label: ex.label,
            streamUrl: ex.streamUrl,
            format: ex.format,
            qualityLabel: ex.qualityLabel || params.quality,
            fileSizeBytes: exBlob.size,
            blob: exBlob,
          });
        }
        finalSize += exBlob.size;
      } catch {
        // Non-fatal if companion dubbed track fails mid-transfer
      }
    }

    const mergedAudioTracks = Array.from(
      new Set([
        ...(sanitizedAudioTracks || []),
        ...cachedExtraStreams.map((ex) => ex.languageCode),
      ]),
    );

    entry = {
      ...entry,
      status: 'completed',
      bytesDownloaded: finalSize,
      totalBytes: finalSize,
      speedBytesPerSec: 0,
      etaSeconds: 0,
      audioTracks: mergedAudioTracks.length > 0 ? mergedAudioTracks : entry.audioTracks,
      extraAudioStreams: cachedExtraStreams.length > 0 ? cachedExtraStreams : undefined,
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

export async function resumeOfflineDownload(
  assetId: string,
  onProgress?: (entry: OfflineDownloadEntry) => void,
): Promise<boolean> {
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
  if (!onProgress) {
    return false;
  }
  const entry = await getOfflineDownload(assetId);
  if (!entry || !entry.streamUrl || !isSafeBrowserDownloadUrl(entry.streamUrl)) {
    return false;
  }
  void startOfflineDownload({
    assetId: entry.assetId,
    contentType: entry.contentType,
    contentId: entry.contentId,
    title: entry.title,
    posterUrl: entry.posterUrl,
    quality: entry.quality,
    format: entry.format,
    streamUrl: entry.streamUrl,
    totalBytes: entry.totalBytes,
    checksumSha256: entry.checksumSha256,
    subtitles: entry.nativeSubtitles || [],
    audioTracks: entry.audioTracks,
    extraAudioStreams: (entry.extraAudioStreams || [])
      .filter((ex) => Boolean(ex.streamUrl))
      .map((ex) => ({
        languageCode: ex.languageCode,
        label: ex.label,
        streamUrl: ex.streamUrl!,
        format: ex.format,
        qualityLabel: ex.qualityLabel,
        totalBytes: ex.fileSizeBytes,
      })),
    seriesId: entry.seriesId,
    seriesTitle: entry.seriesTitle,
    seasonNumber: entry.seasonNumber,
    episodeNumber: entry.episodeNumber,
    onProgress,
  });
  return true;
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
  for (const ex of existing?.extraAudioStreams || []) {
    if (ex.opfsFileName) {
      await deleteOpfsFile(ex.opfsFileName);
    }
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

const LEGACY_CACHE_KEYS = [
  'home_feed_v1',
  'home_feed_v2',
  'standalone_media_index_v1',
  'standalone_media_index_v2',
];

export async function purgeStaleNonEnHiOfflineCaches(): Promise<void> {
  try {
    const db = await getDb();
    for (const legacyKey of LEGACY_CACHE_KEYS) {
      await db.delete('catalog_cache', legacyKey).catch(() => {});
    }
    const rows = (await db.getAll('downloads')) as OfflineDownloadEntry[];
    for (const row of rows) {
      if (hasOnlyDisallowedAudioTracks(row.audioTracks)) {
        await deleteOfflineDownload(row.assetId).catch(() => {});
      } else {
        const cleaned = sanitizeOfflineEntry(row);
        const origTrackCount = row.audioTracks?.length || 0;
        const cleanTrackCount = cleaned.audioTracks?.length || 0;
        const origExtraCount = row.extraAudioStreams?.length || 0;
        const cleanExtraCount = cleaned.extraAudioStreams?.length || 0;
        const origSubCount = (row.subtitles?.length || 0) + (row.nativeSubtitles?.length || 0);
        const cleanSubCount = (cleaned.subtitles?.length || 0) + (cleaned.nativeSubtitles?.length || 0);
        if (cleanTrackCount !== origTrackCount || cleanExtraCount !== origExtraCount || cleanSubCount !== origSubCount) {
          await db.put('downloads', cleaned).catch(() => {});
        }
      }
    }
  } catch {
    // Ignore IndexedDB unavailability in SSR/tests
  }
}
