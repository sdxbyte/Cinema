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
import type {
  GitHubUpdateCheck,
  GitHubUpdateProgress,
} from '../../packages/playback/src/native-bridge.ts';
import {
  authorizeStandalonePlaybackAsync,
  getBundledSeedCatalog,
  hydrateStandaloneMediaIndex,
  isStrictEnHiCatalogMovie,
  isStrictEnHiCatalogSeries,
  scrapeStandaloneCatalog,
} from './client-scraper.ts';
import { matchesYearRange } from '../../services/metadata/src/language-utils.ts';
import {
  enqueueOfflineProgress,
  listQueuedOfflineProgress,
  loadCatalogCache,
  loadCatalogCacheEntry,
  removeQueuedOfflineProgress,
  saveCatalogCache,
} from './offline-downloads.ts';
import {
  FIFTEEN_MINUTES_MS,
  hydratePersistentUserState,
  isCatalogCacheStale,
  readPersistentState,
  removePersistentState,
  writePersistentState,
} from './persistent-state.ts';
import { getScopedGuestKey } from './profiles.ts';

// Hydrate guest library & user preferences from Android native bridge on startup
if (typeof window !== 'undefined') {
  hydratePersistentUserState();
}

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
const STANDALONE_SCRAPE_META_KEY = 'cinema_standalone_scrape_meta_v1';

let standaloneRefreshInFlight: Promise<unknown> | null = null;

export function isNativeApp(): boolean {
  return typeof window !== 'undefined' && Capacitor.isNativePlatform();
}

export function getApiBaseUrl(): string {
  if (!isNativeApp()) return '';
  try {
    const saved = readPersistentState(SERVER_URL_STORAGE_KEY)?.trim();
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
    writePersistentState(SERVER_URL_STORAGE_KEY, cleaned);
  } else {
    removePersistentState(SERVER_URL_STORAGE_KEY);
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
    const raw = readPersistentState(key);
    return raw ? (JSON.parse(raw) as T) : fallback;
  } catch {
    return fallback;
  }
}

function writeGuestJson<T>(key: string, value: T): void {
  if (typeof window === 'undefined') return;
  try {
    writePersistentState(key, JSON.stringify(value));
  } catch {
    // Ignore quota errors
  }
}

interface StandaloneScrapeMeta {
  lastRunAt: string;
  nextPage: number;
  movieCount: number;
  seriesCount: number;
  totalRuns: number;
  sourceCounts: {
    internetArchiveMovies: number;
    internetArchiveSeries: number;
    wikiFlix: number;
    agentReachExa: number;
  };
}

function readStandaloneScrapeMeta(): StandaloneScrapeMeta | null {
  if (typeof window === 'undefined') return null;
  try {
    const raw = readPersistentState(STANDALONE_SCRAPE_META_KEY);
    if (!raw) return null;
    return JSON.parse(raw) as StandaloneScrapeMeta;
  } catch {
    return null;
  }
}

function recordStandaloneScrapeMeta(
  movieCount: number,
  seriesCount: number,
  nextPage: number,
  sourceCounts?: StandaloneScrapeMeta['sourceCounts'],
): void {
  if (typeof window === 'undefined') return;
  const prev = readStandaloneScrapeMeta();
  const next: StandaloneScrapeMeta = {
    lastRunAt: new Date().toISOString(),
    nextPage,
    movieCount,
    seriesCount,
    totalRuns: (prev?.totalRuns || 0) + 1,
    sourceCounts: sourceCounts
      ? {
          internetArchiveMovies: (prev?.sourceCounts?.internetArchiveMovies || 0) + sourceCounts.internetArchiveMovies,
          internetArchiveSeries: (prev?.sourceCounts?.internetArchiveSeries || 0) + sourceCounts.internetArchiveSeries,
          wikiFlix: (prev?.sourceCounts?.wikiFlix || 0) + sourceCounts.wikiFlix,
          agentReachExa: (prev?.sourceCounts?.agentReachExa || 0) + sourceCounts.agentReachExa,
        }
      : prev?.sourceCounts || {
          internetArchiveMovies: movieCount,
          internetArchiveSeries: seriesCount,
          wikiFlix: 0,
          agentReachExa: 0,
        },
  };
  try {
    writePersistentState(STANDALONE_SCRAPE_META_KEY, JSON.stringify(next));
  } catch {
    // Ignore
  }
}

function triggerStandaloneBackgroundSync(): void {
  if (standaloneRefreshInFlight) return;
  if (typeof navigator !== 'undefined' && navigator.onLine === false) return;
  const meta = readStandaloneScrapeMeta();
  const pageToSync = meta?.nextPage && meta.nextPage >= 1 && meta.nextPage <= 30 ? meta.nextPage : 1;
  standaloneRefreshInFlight = cinemaApi
    .refreshScrapedCatalog(undefined, pageToSync)
    .then((res) => {
      if ((res.addedMovies > 0 || res.addedSeries > 0) && typeof window !== 'undefined') {
        window.dispatchEvent(new CustomEvent('cinema:catalog-updated'));
      }
    })
    .catch(() => {})
    .finally(() => {
      standaloneRefreshInFlight = null;
    });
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
  const guestProg = readGuestJson<WatchProgressRecord[]>(getScopedGuestKey(GUEST_PROGRESS_KEY), []);
  const guestWatchlist = readGuestJson<Array<{ contentType: 'movie' | 'series'; contentId: string; createdAt: string }>>(
    getScopedGuestKey(GUEST_WATCHLIST_KEY),
    [],
  );
  const guestFavorites = readGuestJson<Array<{ contentType: 'movie' | 'series'; contentId: string; createdAt: string }>>(
    getScopedGuestKey(GUEST_FAVORITES_KEY),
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
    if (isNativeApp() && !getApiBaseUrl()) {
      const cachedEntry = await loadCatalogCacheEntry<HomeFeedPayload>('home_feed_v3').catch(() => null);
      if (
        cachedEntry &&
        cachedEntry.data &&
        (cachedEntry.data.movies.length > 0 || cachedEntry.data.series.length > 0)
      ) {
        await hydrateStandaloneMediaIndex(cachedEntry.data).catch(() => 0);
        const sanitizedData: HomeFeedPayload = {
          ...cachedEntry.data,
          movies: cachedEntry.data.movies.filter((m) => isStrictEnHiCatalogMovie(m)),
          series: cachedEntry.data.series.filter((s) => isStrictEnHiCatalogSeries(s)),
        };
        const meta = readStandaloneScrapeMeta();
        if (isCatalogCacheStale(meta?.lastRunAt || cachedEntry.updatedAt, FIFTEEN_MINUTES_MS)) {
          triggerStandaloneBackgroundSync();
        }
        return mergeGuestStateIntoFeed(sanitizedData);
      }

      // Return bundled seed immediately on fresh install and trigger live multi-source discovery in background
      const seed = await getBundledSeedCatalog();
      const feed: HomeFeedPayload = {
        featured: seed.movies.find((m) => m.isFeatured) || seed.movies[0] || null,
        movies: seed.movies,
        series: seed.series,
        continueWatching: [],
        recentlyWatched: [],
        watchlist: [],
        favorites: [],
        recommendations: [],
      };
      await saveCatalogCache('home_feed_v3', feed).catch(() => {});
      triggerStandaloneBackgroundSync();
      return mergeGuestStateIntoFeed(feed);
    }

    try {
      const feed = await apiFetch<HomeFeedPayload>('/api/catalog/home');
      const sanitizedFeed: HomeFeedPayload = {
        ...feed,
        movies: feed.movies.filter((m) => isStrictEnHiCatalogMovie(m)),
        series: feed.series.filter((s) => isStrictEnHiCatalogSeries(s)),
      };
      await saveCatalogCache('home_feed_v3', sanitizedFeed).catch(() => {});
      return mergeGuestStateIntoFeed(sanitizedFeed);
    } catch (err) {
      if (isNativeApp()) {
        try {
          const cached = await loadCatalogCache<HomeFeedPayload>('home_feed_v3');
          if (cached && (cached.movies.length > 0 || cached.series.length > 0)) {
            await hydrateStandaloneMediaIndex(cached).catch(() => 0);
            const sanitizedCached: HomeFeedPayload = {
              ...cached,
              movies: cached.movies.filter((m) => isStrictEnHiCatalogMovie(m)),
              series: cached.series.filter((s) => isStrictEnHiCatalogSeries(s)),
            };
            return mergeGuestStateIntoFeed(sanitizedCached);
          }
          const seed = await getBundledSeedCatalog();
          if (seed.movies.length > 0 || seed.series.length > 0) {
            const feed: HomeFeedPayload = {
              featured: seed.movies.find((m) => m.isFeatured) || seed.movies[0] || null,
              movies: seed.movies,
              series: seed.series,
              continueWatching: [],
              recentlyWatched: [],
              watchlist: [],
              favorites: [],
              recommendations: [],
            };
            await saveCatalogCache('home_feed_v3', feed).catch(() => {});
            triggerStandaloneBackgroundSync();
            return mergeGuestStateIntoFeed(feed);
          }
        } catch {
          // Fall through to offline cache
        }
      }
      const cached = await loadCatalogCache<HomeFeedPayload>('home_feed_v3');
      if (cached) {
        const sanitizedCached: HomeFeedPayload = {
          ...cached,
          movies: cached.movies.filter((m) => isStrictEnHiCatalogMovie(m)),
          series: cached.series.filter((s) => isStrictEnHiCatalogSeries(s)),
        };
        return mergeGuestStateIntoFeed(sanitizedCached);
      }
      throw err;
    }
  },

  refreshScrapedCatalog: async (query?: string, page?: number, language?: string, yearRange?: string) => {
    const resolvedPage = page ?? (readStandaloneScrapeMeta()?.nextPage || 1);
    if (isNativeApp() && !getApiBaseUrl()) {
      const prev = await loadCatalogCache<HomeFeedPayload>('home_feed_v3').catch(() => null);
      if (prev) {
        await hydrateStandaloneMediaIndex(prev).catch(() => 0);
      }
      const prevMovieIds = new Set((prev?.movies || []).map((m) => m.id));
      const prevSeriesIds = new Set((prev?.series || []).map((s) => s.id));
      const scraped = await scrapeStandaloneCatalog(query, resolvedPage, language, yearRange, { forceLive: true });

      const mergedMovies = [...(prev?.movies || [])];
      for (const m of scraped.movies) {
        if (!mergedMovies.some((x) => x.id === m.id)) mergedMovies.push(m);
      }
      const mergedSeries = [...(prev?.series || [])];
      for (const s of scraped.series) {
        if (!mergedSeries.some((x) => x.id === s.id)) mergedSeries.push(s);
      }

      const addedMovies = mergedMovies.filter((m) => !prevMovieIds.has(m.id)).length;
      const addedSeries = mergedSeries.filter((s) => !prevSeriesIds.has(s.id)).length;

      const feed: HomeFeedPayload = {
        featured: prev?.featured || mergedMovies.find((m) => m.isFeatured) || mergedMovies[0] || null,
        movies: mergedMovies,
        series: mergedSeries,
        continueWatching: prev?.continueWatching || [],
        recentlyWatched: prev?.recentlyWatched || [],
        watchlist: prev?.watchlist || [],
        favorites: prev?.favorites || [],
        recommendations: prev?.recommendations || [],
      };
      await saveCatalogCache('home_feed_v3', feed).catch(() => {});
      const nextPageCursor = (resolvedPage % 30) + 1;
      recordStandaloneScrapeMeta(mergedMovies.length, mergedSeries.length, nextPageCursor, scraped.sourceCounts);
      return {
        ok: true,
        page: resolvedPage,
        addedMovies,
        addedSeries,
        sourcesChecked: scraped.sourcesChecked,
      };
    }
    return apiFetch<{ ok: boolean; page?: number; addedMovies: number; addedSeries: number; sourcesChecked: string[] }>(
      '/api/catalog/scrape',
      {
        method: 'POST',
        body: JSON.stringify({ query, page: resolvedPage, language, yearRange }),
      },
    );
  },

  runScheduledStandaloneSyncIfDue: async (): Promise<boolean> => {
    if (!isNativeApp() || getApiBaseUrl()) return false;
    if (typeof navigator !== 'undefined' && navigator.onLine === false) return false;
    const meta = readStandaloneScrapeMeta();
    const cachedEntry = await loadCatalogCacheEntry<HomeFeedPayload>('home_feed_v3').catch(() => null);
    if (!isCatalogCacheStale(meta?.lastRunAt || cachedEntry?.updatedAt, FIFTEEN_MINUTES_MS)) {
      return false;
    }
    triggerStandaloneBackgroundSync();
    return true;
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
    preferredAudioLanguage?: string;
    forceRefresh?: boolean;
    action: 'stream' | 'download';
  }) => {
    if (isNativeApp() && !getApiBaseUrl()) {
      const standalone = await authorizeStandalonePlaybackAsync(body.contentType, body.contentId, {
        preferredAudioLanguage: body.preferredAudioLanguage,
        forceRefresh: body.forceRefresh,
      });
      if (standalone) {
        return standalone;
      }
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
      const scopedProgKey = getScopedGuestKey(GUEST_PROGRESS_KEY);
      const list = readGuestJson<WatchProgressRecord[]>(scopedProgKey, []);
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
      writeGuestJson(scopedProgKey, list.slice(0, 40));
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

  removeProgress: async (contentType: 'movie' | 'episode', contentId: string) => {
    const scopedProgKey = getScopedGuestKey(GUEST_PROGRESS_KEY);
    const list = readGuestJson<WatchProgressRecord[]>(scopedProgKey, []);
    const filtered = list.filter((p) => !(p.contentType === contentType && p.contentId === contentId));
    if (filtered.length !== list.length) {
      writeGuestJson(scopedProgKey, filtered);
    }
    await removeQueuedOfflineProgress(`${contentType}:${contentId}`).catch(() => {});
    if (!inMemoryToken) {
      return { removed: filtered.length !== list.length };
    }
    return apiFetch<{ removed: boolean }>(
      `/api/progress/${encodeURIComponent(contentType)}/${encodeURIComponent(contentId)}`,
      { method: 'DELETE' },
    );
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
      const scopedWatchKey = getScopedGuestKey(GUEST_WATCHLIST_KEY);
      const list = readGuestJson<Array<{ contentType: 'movie' | 'series'; contentId: string; createdAt: string }>>(
        scopedWatchKey,
        [],
      );
      const exists = list.some((w) => w.contentType === contentType && w.contentId === contentId);
      const next = exists
        ? list.filter((w) => !(w.contentType === contentType && w.contentId === contentId))
        : [{ contentType, contentId, createdAt: new Date().toISOString() }, ...list];
      writeGuestJson(scopedWatchKey, next);
      return { saved: !exists };
    }
    return apiFetch<{ saved: boolean }>('/api/watchlist/toggle', {
      method: 'POST',
      body: JSON.stringify({ contentType, contentId }),
    });
  },

  toggleFavorite: async (contentType: 'movie' | 'series', contentId: string) => {
    if (!inMemoryToken) {
      const scopedFavKey = getScopedGuestKey(GUEST_FAVORITES_KEY);
      const list = readGuestJson<Array<{ contentType: 'movie' | 'series'; contentId: string; createdAt: string }>>(
        scopedFavKey,
        [],
      );
      const exists = list.some((w) => w.contentType === contentType && w.contentId === contentId);
      const next = exists
        ? list.filter((w) => !(w.contentType === contentType && w.contentId === contentId))
        : [{ contentType, contentId, createdAt: new Date().toISOString() }, ...list];
      writeGuestJson(scopedFavKey, next);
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
    if (isNativeApp() && !getApiBaseUrl()) {
      const meta = readStandaloneScrapeMeta();
      const lastRunAt = meta?.lastRunAt || null;
      const totalMovies = meta?.movieCount || 0;
      const totalSeries = meta?.seriesCount || 0;
      const totalRuns = meta?.totalRuns || (lastRunAt ? 1 : 0);
      const counts = meta?.sourceCounts;
      return {
        scheduledIntervalMinutes: 15,
        aiEnabled: false,
        lastRunAt,
        sources: [
          {
            id: 'internet-archive',
            name: 'Internet Archive Cinema',
            enabled: true,
            intervalMinutes: 15,
            lastRunAt,
            lastStatus: lastRunAt ? 'success' : 'idle',
            lastError: null,
            itemsAdded: counts?.internetArchiveMovies ?? totalMovies,
            totalRuns,
          },
          {
            id: 'internet-archive-tv',
            name: 'Internet Archive TV Series',
            enabled: true,
            intervalMinutes: 15,
            lastRunAt,
            lastStatus: lastRunAt ? 'success' : 'idle',
            lastError: null,
            itemsAdded: counts?.internetArchiveSeries ?? totalSeries,
            totalRuns,
          },
          {
            id: 'wikiflix',
            name: 'WikiFlix & Wikimedia Classics',
            enabled: true,
            intervalMinutes: 15,
            lastRunAt,
            lastStatus: lastRunAt ? 'success' : 'idle',
            lastError: null,
            itemsAdded: counts?.wikiFlix ?? 0,
            totalRuns,
          },
          {
            id: 'agent-reach-exa',
            name: 'Agent-Reach Public Indexer',
            enabled: true,
            intervalMinutes: 15,
            lastRunAt,
            lastStatus: lastRunAt ? 'success' : 'idle',
            lastError: null,
            itemsAdded: counts?.agentReachExa ?? 0,
            totalRuns,
          },
        ],
        totalMovies,
        totalSeries,
        migrations: [],
      };
    }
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
    const fallbackApkUrl = data.tag_name
      ? `https://github.com/sdxbyte/Cinema/releases/download/${encodeURIComponent(data.tag_name.trim())}/cinema-universal.apk`
      : 'https://github.com/sdxbyte/Cinema/releases/latest/download/cinema-universal.apk';
    return {
      currentVersionName: currentVersion,
      currentVersionCode: 1,
      latestVersion,
      updateAvailable: compareSemverVersions(latestVersion, currentVersion) > 0,
      releaseNotes: (data.body || '').slice(0, 1600),
      releaseUrl: data.html_url || 'https://github.com/sdxbyte/Cinema/releases/latest',
      apkDownloadUrl: apkAsset?.browser_download_url || fallbackApkUrl,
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

export function isStagedVersionReady(
  readyVersion: string | undefined | null,
  targetVersion: string,
): boolean {
  const ready = readyVersion?.trim();
  if (!ready || ready.toLowerCase() === 'latest') return true;
  return compareSemverVersions(ready, targetVersion) >= 0;
}

export type AutoUpdateAction =
  | 'none'
  | 'start_download'
  | 'start_ota_download'
  | 'poll_progress'
  | 'prompt_install'
  | 'apply_ota_reload';

export function evaluateAutoUpdateAction(
  check: GitHubUpdateCheck,
  progress: GitHubUpdateProgress | null,
  dismissedVersion?: string | null,
): AutoUpdateAction {
  if (!check.updateAvailable) {
    return 'none';
  }

  if (check.updateKind === 'ota_web' && check.webBundleDownloadUrl) {
    if (progress?.status === 'ota_ready') {
      return isStagedVersionReady(progress.readyVersion, check.latestVersion)
        ? 'apply_ota_reload'
        : 'start_ota_download';
    }
    if (progress?.status === 'downloading' || progress?.status === 'verifying') {
      return 'poll_progress';
    }
    return 'start_ota_download';
  }

  if (!check.apkDownloadUrl) {
    return 'none';
  }
  if (progress?.status === 'ready') {
    if (isStagedVersionReady(progress.readyVersion, check.latestVersion)) {
      if (dismissedVersion && compareSemverVersions(dismissedVersion, check.latestVersion) >= 0) {
        return 'none';
      }
      return 'prompt_install';
    }
    return 'start_download';
  }
  if (progress?.status === 'downloading' || progress?.status === 'verifying') {
    return 'poll_progress';
  }
  return 'start_download';
}
