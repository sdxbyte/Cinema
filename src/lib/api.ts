import { Capacitor } from '@capacitor/core';
import type {
  AuthorizedPlaybackPayload,
  DownloadRecord,
  MovieItem,
  RecommendationRecord,
  SchemaMigrationRecord,
  ScrapeSourceHealth,
  SeriesItem,
  SubtitleTrack,
  UserPreferences,
  UserProfile,
  WatchProgressRecord,
} from '../../packages/shared/src/types.ts';
import type { GitHubUpdateCheck } from '../../packages/playback/src/native-bridge.ts';
import { authorizeStandalonePlayback, scrapeStandaloneCatalog } from './client-scraper.ts';
import { matchesYearRange } from '../../services/metadata/src/language-utils.ts';
import {
  enqueueOfflineProgress,
  listQueuedOfflineProgress,
  loadCatalogCache,
  removeQueuedOfflineProgress,
  saveCatalogCache,
} from './offline-downloads.ts';

// Strictly in-memory session token (never stored in localStorage/sessionStorage)
let inMemoryToken: string | null = null;

export function setAuthToken(token: string | null): void {
  inMemoryToken = token;
}

export function getAuthToken(): string | null {
  return inMemoryToken;
}

export function getDeviceId(): string {
  const nav = typeof navigator !== 'undefined' ? navigator.userAgent : 'node';
  let hash = 0;
  for (let i = 0; i < nav.length; i += 1) {
    hash = (hash * 31 + nav.charCodeAt(i)) | 0;
  }
  return `web-${Math.abs(hash).toString(16)}`;
}

const SERVER_URL_STORAGE_KEY = 'cinema_server_url';
const GUEST_PROGRESS_KEY = 'cinema_guest_progress_v1';
const GUEST_WATCHLIST_KEY = 'cinema_guest_watchlist_v1';
const GUEST_FAVORITES_KEY = 'cinema_guest_favorites_v1';

export function isNativeApp(): boolean {
  return typeof window !== 'undefined' && Capacitor.isNativePlatform();
}

export function getApiBaseUrl(): string {
  if (!isNativeApp()) return '';
  try {
    const saved = window.localStorage.getItem(SERVER_URL_STORAGE_KEY)?.trim();
    if (saved) return saved.replace(/\/$/, '');
  } catch {
    // Ignore storage read errors
  }
  return '';
}

export function setApiBaseUrl(url: string): void {
  if (typeof window === 'undefined') return;
  const cleaned = url.trim().replace(/\/$/, '');
  if (cleaned) {
    window.localStorage.setItem(SERVER_URL_STORAGE_KEY, cleaned);
  } else {
    window.localStorage.removeItem(SERVER_URL_STORAGE_KEY);
  }
}

export function hasConfiguredRemoteBackend(): boolean {
  return !isNativeApp() || Boolean(getApiBaseUrl());
}

export function resolveApiUrl(pathOrUrl: string): string {
  if (!pathOrUrl.startsWith('/')) return pathOrUrl;
  const base = getApiBaseUrl();
  return base ? `${base}${pathOrUrl}` : pathOrUrl;
}

function readGuestJson<T>(key: string, fallback: T): T {
  if (typeof window === 'undefined') return fallback;
  try {
    const raw = window.localStorage.getItem(key);
    return raw ? (JSON.parse(raw) as T) : fallback;
  } catch {
    return fallback;
  }
}

function writeGuestJson<T>(key: string, value: T): void {
  if (typeof window === 'undefined') return;
  try {
    window.localStorage.setItem(key, JSON.stringify(value));
  } catch {
    // Ignore quota errors
  }
}

async function apiFetch<T>(url: string, init: RequestInit = {}): Promise<T> {
  if (isNativeApp() && !getApiBaseUrl()) {
    throw new Error('NO_REMOTE_SERVER');
  }
  const headers = new Headers(init.headers || {});
  if (!headers.has('Content-Type') && init.body) {
    headers.set('Content-Type', 'application/json');
  }
  if (inMemoryToken) {
    headers.set('Authorization', `Bearer ${inMemoryToken}`);
  }
  headers.set('X-Requested-With', 'XMLHttpRequest');

  const response = await fetch(resolveApiUrl(url), { ...init, headers });
  const data = await response.json().catch(() => ({}));
  if (!response.ok) {
    throw new Error((data as { error?: string }).error || `Request failed (${response.status})`);
  }
  return data as T;
}

export interface HomeFeedPayload {
  featured: MovieItem | null;
  movies: MovieItem[];
  series: SeriesItem[];
  continueWatching: WatchProgressRecord[];
  recentlyWatched: WatchProgressRecord[];
  watchlist: Array<{ contentType: 'movie' | 'series'; contentId: string; createdAt: string }>;
  favorites: Array<{ contentType: 'movie' | 'series'; contentId: string; createdAt: string }>;
  recommendations?: RecommendationRecord[];
}

function mergeGuestStateIntoFeed(feed: HomeFeedPayload): HomeFeedPayload {
  if (inMemoryToken) return feed;
  const guestProg = readGuestJson<WatchProgressRecord[]>(GUEST_PROGRESS_KEY, []);
  const guestWatchlist = readGuestJson<Array<{ contentType: 'movie' | 'series'; contentId: string; createdAt: string }>>(
    GUEST_WATCHLIST_KEY,
    [],
  );
  const guestFavorites = readGuestJson<Array<{ contentType: 'movie' | 'series'; contentId: string; createdAt: string }>>(
    GUEST_FAVORITES_KEY,
    [],
  );
  return {
    ...feed,
    continueWatching: guestProg.filter((p) => !p.completed && p.positionSeconds > 0).slice(0, 12),
    recentlyWatched: guestProg.slice(0, 12),
    watchlist: guestWatchlist,
    favorites: guestFavorites,
  };
}

export const cinemaApi = {
  login: (body: { email: string; password: string }) =>
    apiFetch<{ token: string; profile: UserProfile }>('/api/auth/login', {
      method: 'POST',
      body: JSON.stringify(body),
    }),

  register: (body: { username: string; email?: string; password: string }) =>
    apiFetch<{ token: string; profile: UserProfile }>('/api/auth/register', {
      method: 'POST',
      body: JSON.stringify(body),
    }),

  getMe: () => apiFetch<{ profile: UserProfile; preferences: UserPreferences }>('/api/auth/me'),

  revokeAllSessions: () => apiFetch<{ ok: boolean }>('/api/auth/sessions/revoke-all', { method: 'POST' }),

  resetPassword: (newPassword: string) =>
    apiFetch<{ ok: boolean; token: string }>('/api/auth/password-reset', {
      method: 'POST',
      body: JSON.stringify({ newPassword }),
    }),

  getHomeFeed: async (): Promise<HomeFeedPayload> => {
    try {
      const feed = await apiFetch<HomeFeedPayload>('/api/catalog/home');
      await saveCatalogCache('home_feed', feed).catch(() => {});
      return mergeGuestStateIntoFeed(feed);
    } catch (err) {
      if (isNativeApp()) {
        try {
          const scraped = await scrapeStandaloneCatalog();
          if (scraped.movies.length > 0 || scraped.series.length > 0) {
            const feed: HomeFeedPayload = {
              featured: scraped.movies.find((m) => m.isFeatured) || scraped.movies[0] || null,
              movies: scraped.movies,
              series: scraped.series,
              continueWatching: [],
              recentlyWatched: [],
              watchlist: [],
              favorites: [],
              recommendations: [],
            };
            await saveCatalogCache('home_feed', feed).catch(() => {});
            return mergeGuestStateIntoFeed(feed);
          }
        } catch {
          // Fall through to offline cache
        }
      }
      const cached = await loadCatalogCache<HomeFeedPayload>('home_feed');
      if (cached) {
        return mergeGuestStateIntoFeed(cached);
      }
      throw err;
    }
  },

  refreshScrapedCatalog: async (query?: string, page = 1, language?: string, yearRange?: string) => {
    if (isNativeApp() && !getApiBaseUrl()) {
      const prev = await loadCatalogCache<HomeFeedPayload>('home_feed').catch(() => null);
      const prevMovieCount = prev?.movies.length ?? 0;
      const prevSeriesCount = prev?.series.length ?? 0;
      const scraped = await scrapeStandaloneCatalog(query, page, language, yearRange);
      const feed: HomeFeedPayload = {
        featured: scraped.movies[0] || prev?.featured || null,
        movies: scraped.movies,
        series: scraped.series,
        continueWatching: prev?.continueWatching || [],
        recentlyWatched: prev?.recentlyWatched || [],
        watchlist: prev?.watchlist || [],
        favorites: prev?.favorites || [],
        recommendations: prev?.recommendations || [],
      };
      await saveCatalogCache('home_feed', feed).catch(() => {});
      return {
        ok: true,
        page,
        addedMovies: Math.max(0, scraped.movies.length - prevMovieCount),
        addedSeries: Math.max(0, scraped.series.length - prevSeriesCount),
        sourcesChecked: ['Internet Archive', 'Internet Archive TV', 'WikiFlix', 'Agent-Reach Exa'],
      };
    }
    return apiFetch<{ ok: boolean; page?: number; addedMovies: number; addedSeries: number; sourcesChecked: string[] }>(
      '/api/catalog/scrape',
      {
        method: 'POST',
        body: JSON.stringify({ query, page, language, yearRange }),
      },
    );
  },

  searchCatalog: async (params: {
    q?: string;
    type?: string;
    genre?: string;
    year?: string;
    yearRange?: string;
    language?: string;
    sort?: string;
  }): Promise<{ movies: MovieItem[]; series: SeriesItem[] }> => {
    if (isNativeApp() && !getApiBaseUrl()) {
      const scraped = await scrapeStandaloneCatalog(params.q?.trim() || undefined, 1, params.language, params.yearRange);
      let movies = params.type === 'series' ? [] : scraped.movies;
      let series = params.type === 'movie' ? [] : scraped.series;
      if (params.genre && params.genre !== 'all') {
        const gLower = params.genre.toLowerCase();
        movies = movies.filter((m) => m.genres.some((g) => g.toLowerCase() === gLower));
        series = series.filter((s) => s.genres.some((g) => g.toLowerCase() === gLower));
      }
      if (params.yearRange && params.yearRange !== 'all') {
        movies = movies.filter((m) => matchesYearRange(m.releaseYear, params.yearRange));
        series = series.filter((s) => matchesYearRange(s.firstAirYear, params.yearRange));
      }
      if (params.year) {
        const y = Number.parseInt(params.year, 10);
        if (Number.isFinite(y)) {
          movies = movies.filter((m) => m.releaseYear === y);
          series = series.filter((s) => s.firstAirYear === y);
        }
      }
      return { movies, series };
    }
    const sp = new URLSearchParams();
    if (params.q) sp.set('q', params.q);
    if (params.type) sp.set('type', params.type);
    if (params.genre) sp.set('genre', params.genre);
    if (params.year) sp.set('year', params.year);
    if (params.yearRange) sp.set('yearRange', params.yearRange);
    if (params.language) sp.set('language', params.language);
    if (params.sort) sp.set('sort', params.sort);
    return apiFetch<{ movies: MovieItem[]; series: SeriesItem[] }>(`/api/catalog/search?${sp.toString()}`);
  },

  getMovieDetail: (id: string) =>
    apiFetch<{ movie: MovieItem; subtitles: SubtitleTrack[] }>(`/api/catalog/movies/${encodeURIComponent(id)}`),

  getSeriesDetail: (id: string) =>
    apiFetch<{ series: SeriesItem }>(`/api/catalog/series/${encodeURIComponent(id)}`),

  getRecommendations: async () => {
    try {
      return await apiFetch<{ recommendations: RecommendationRecord[] }>('/api/recommendations');
    } catch {
      return {
        recommendations: readGuestJson<RecommendationRecord[]>('cinema_guest_recommendations_v1', []),
      };
    }
  },

  getRecommendationByCode: (shareCode: string) =>
    apiFetch<{ recommendation: RecommendationRecord }>(`/api/recommendations/${encodeURIComponent(shareCode)}`),

  createRecommendation: async (body: { contentType: 'movie' | 'series'; contentId: string; note: string }) => {
    try {
      return await apiFetch<{ recommendation: RecommendationRecord }>('/api/recommendations', {
        method: 'POST',
        body: JSON.stringify(body),
      });
    } catch (err) {
      if (isNativeApp() && !getApiBaseUrl()) {
        const list = readGuestJson<RecommendationRecord[]>('cinema_guest_recommendations_v1', []);
        const rec: RecommendationRecord = {
          id: `local-rec-${Date.now()}`,
          userId: 'guest',
          authorName: 'Viewer',
          contentType: body.contentType,
          contentId: body.contentId,
          title: body.contentId,
          posterUrl: null,
          note: body.note,
          shareCode: Math.random().toString(36).slice(2, 10).toUpperCase(),
          createdAt: new Date().toISOString(),
        };
        writeGuestJson('cinema_guest_recommendations_v1', [rec, ...list].slice(0, 30));
        return { recommendation: rec };
      }
      throw err;
    }
  },

  authorizePlayback: async (body: {
    contentType: 'movie' | 'episode';
    contentId: string;
    preferredQuality?: string;
    action: 'stream' | 'download';
  }) => {
    const standalone = authorizeStandalonePlayback(body.contentType, body.contentId);
    if (standalone && isNativeApp() && !getApiBaseUrl()) {
      return standalone;
    }
    const payload = await apiFetch<AuthorizedPlaybackPayload>('/api/playback/authorize', {
      method: 'POST',
      body: JSON.stringify(body),
    });
    return {
      ...payload,
      streamUrl: resolveApiUrl(payload.streamUrl),
      availableStreams: payload.availableStreams?.map((st) => ({
        ...st,
        streamUrl: resolveApiUrl(st.streamUrl),
      })),
      subtitles: payload.subtitles.map((sub) => ({
        ...sub,
        url: resolveApiUrl(sub.url),
      })),
    };
  },

  syncProgress: async (body: {
    contentType: 'movie' | 'episode';
    contentId: string;
    positionSeconds: number;
    durationSeconds: number;
    completed?: boolean;
    lastPlaybackAt: string;
  }) => {
    if (!inMemoryToken) {
      const list = readGuestJson<WatchProgressRecord[]>(GUEST_PROGRESS_KEY, []);
      const idx = list.findIndex((p) => p.contentType === body.contentType && p.contentId === body.contentId);
      const record: WatchProgressRecord = {
        id: idx >= 0 ? list[idx].id : `guest-${body.contentType}-${body.contentId}`,
        userId: 'guest',
        contentType: body.contentType,
        contentId: body.contentId,
        positionSeconds: body.positionSeconds,
        durationSeconds: body.durationSeconds,
        completed: Boolean(body.completed),
        lastPlaybackAt: body.lastPlaybackAt,
        lastSyncedAt: new Date().toISOString(),
      };
      if (idx >= 0) list[idx] = record;
      else list.unshift(record);
      writeGuestJson(GUEST_PROGRESS_KEY, list.slice(0, 40));
      return { accepted: true, reason: 'Saved locally', progress: record };
    }

    if (typeof navigator !== 'undefined' && !navigator.onLine) {
      await enqueueOfflineProgress({
        contentType: body.contentType,
        contentId: body.contentId,
        positionSeconds: body.positionSeconds,
        durationSeconds: body.durationSeconds,
        completed: Boolean(body.completed),
        lastPlaybackAt: body.lastPlaybackAt,
      });
      return { accepted: true, offlineQueued: true };
    }
    try {
      return await apiFetch<{ accepted: boolean; reason: string; progress: WatchProgressRecord }>(
        '/api/progress/sync',
        {
          method: 'POST',
          body: JSON.stringify(body),
        },
      );
    } catch {
      await enqueueOfflineProgress({
        contentType: body.contentType,
        contentId: body.contentId,
        positionSeconds: body.positionSeconds,
        durationSeconds: body.durationSeconds,
        completed: Boolean(body.completed),
        lastPlaybackAt: body.lastPlaybackAt,
      });
      return { accepted: true, offlineQueued: true };
    }
  },

  flushOfflineProgress: async () => {
    if (!inMemoryToken || (typeof navigator !== 'undefined' && !navigator.onLine)) return 0;
    const queued = await listQueuedOfflineProgress();
    let synced = 0;
    for (const item of queued) {
      try {
        await apiFetch('/api/progress/sync', {
          method: 'POST',
          body: JSON.stringify({
            contentType: item.contentType,
            contentId: item.contentId,
            positionSeconds: item.positionSeconds,
            durationSeconds: item.durationSeconds,
            completed: item.completed,
            lastPlaybackAt: item.lastPlaybackAt,
          }),
        });
        await removeQueuedOfflineProgress(item.id);
        synced += 1;
      } catch {
        // Keep in queue for next retry
      }
    }
    return synced;
  },

  toggleWatchlist: async (contentType: 'movie' | 'series', contentId: string) => {
    if (!inMemoryToken) {
      const list = readGuestJson<Array<{ contentType: 'movie' | 'series'; contentId: string; createdAt: string }>>(
        GUEST_WATCHLIST_KEY,
        [],
      );
      const exists = list.some((w) => w.contentType === contentType && w.contentId === contentId);
      const next = exists
        ? list.filter((w) => !(w.contentType === contentType && w.contentId === contentId))
        : [{ contentType, contentId, createdAt: new Date().toISOString() }, ...list];
      writeGuestJson(GUEST_WATCHLIST_KEY, next);
      return { saved: !exists };
    }
    return apiFetch<{ saved: boolean }>('/api/watchlist/toggle', {
      method: 'POST',
      body: JSON.stringify({ contentType, contentId }),
    });
  },

  toggleFavorite: async (contentType: 'movie' | 'series', contentId: string) => {
    if (!inMemoryToken) {
      const list = readGuestJson<Array<{ contentType: 'movie' | 'series'; contentId: string; createdAt: string }>>(
        GUEST_FAVORITES_KEY,
        [],
      );
      const exists = list.some((w) => w.contentType === contentType && w.contentId === contentId);
      const next = exists
        ? list.filter((w) => !(w.contentType === contentType && w.contentId === contentId))
        : [{ contentType, contentId, createdAt: new Date().toISOString() }, ...list];
      writeGuestJson(GUEST_FAVORITES_KEY, next);
      return { favorited: !exists };
    }
    return apiFetch<{ favorited: boolean }>('/api/favorites/toggle', {
      method: 'POST',
      body: JSON.stringify({ contentType, contentId }),
    });
  },

  getDownloads: () => apiFetch<{ downloads: DownloadRecord[] }>('/api/downloads'),

  syncDownloadRecord: (body: {
    assetId: string;
    contentType: 'movie' | 'episode';
    contentId: string;
    deviceId: string;
    platform: 'android' | 'web_pwa';
    status: 'queued' | 'downloading' | 'paused' | 'completed' | 'failed' | 'deleted';
    quality: string;
    bytesDownloaded: number;
    totalBytes: number;
    errorMessage?: string | null;
  }) => {
    if (!inMemoryToken) return Promise.resolve({ download: null as unknown as DownloadRecord });
    return apiFetch<{ download: DownloadRecord }>('/api/downloads/records', {
      method: 'POST',
      body: JSON.stringify(body),
    });
  },

  updatePreferences: (patch: Partial<Omit<UserPreferences, 'userId'>>) =>
    apiFetch<{ preferences: UserPreferences }>('/api/preferences', {
      method: 'PATCH',
      body: JSON.stringify(patch),
    }),

  getScraperStatus: async (): Promise<{
    scheduledIntervalMinutes: number;
    aiEnabled: boolean;
    lastRunAt: string | null;
    sources: ScrapeSourceHealth[];
    totalMovies: number;
    totalSeries: number;
    migrations: SchemaMigrationRecord[];
  } | null> => {
    try {
      return await apiFetch('/api/scraper/status');
    } catch {
      return null;
    }
  },

  checkPublicGitHubRelease: async (currentVersion = '1.0.0'): Promise<GitHubUpdateCheck> => {
    const resp = await fetch('https://api.github.com/repos/sdxbyte/Cinema/releases/latest', {
      headers: { Accept: 'application/vnd.github+json' },
    });
    if (!resp.ok) {
      throw new Error(`Unable to reach GitHub Releases (${resp.status}).`);
    }
    const data = (await resp.json()) as {
      tag_name?: string;
      body?: string;
      html_url?: string;
      published_at?: string;
      assets?: Array<{ name?: string; browser_download_url?: string; size?: number; digest?: string }>;
    };
    const latestVersion = (data.tag_name || currentVersion).trim().replace(/^v/, '');
    const apkAsset = data.assets?.find(
      (a) =>
        a.name?.toLowerCase().endsWith('.apk') &&
        typeof a.browser_download_url === 'string' &&
        a.browser_download_url.startsWith('https://github.com/'),
    );
    const digest = apkAsset?.digest?.startsWith('sha256:') ? apkAsset.digest.slice(7) : undefined;
    return {
      currentVersionName: currentVersion,
      currentVersionCode: 1,
      latestVersion,
      updateAvailable: compareSemverVersions(latestVersion, currentVersion) > 0,
      releaseNotes: (data.body || '').slice(0, 1600),
      releaseUrl: data.html_url || 'https://github.com/sdxbyte/Cinema/releases/latest',
      apkDownloadUrl: apkAsset?.browser_download_url,
      apkSizeBytes: apkAsset?.size || 0,
      expectedSha256: digest,
      publishedAt: data.published_at,
    };
  },
};

export function compareSemverVersions(a: string, b: string): number {
  const pa = a
    .trim()
    .replace(/^v/i, '')
    .split('.')
    .map((part) => Number.parseInt(part.replace(/\D.*$/, ''), 10) || 0);
  const pb = b
    .trim()
    .replace(/^v/i, '')
    .split('.')
    .map((part) => Number.parseInt(part.replace(/\D.*$/, ''), 10) || 0);
  const len = Math.max(pa.length, pb.length);
  for (let i = 0; i < len; i += 1) {
    const va = pa[i] ?? 0;
    const vb = pb[i] ?? 0;
    if (va !== vb) return va > vb ? 1 : -1;
  }
  return 0;
}
