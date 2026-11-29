import { Capacitor } from '@capacitor/core';
import type {
  ActivityLogEntry,
  AuthorizedPlaybackPayload,
  DownloadRecord,
  EpisodeItem,
  InvitationRecord,
  MediaSource,
  MovieItem,
  SeasonItem,
  SeriesItem,
  SourceAdapterConfig,
  SubtitleTrack,
  UserPreferences,
  UserProfile,
  WatchProgressRecord,
} from '../../packages/shared/src/types.ts';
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

const DEFAULT_REMOTE_API_URL = 'https://ais-pre-4to4jxhrsoxzapzxz3jzg5-576079603907.europe-west2.run.app';
const SERVER_URL_STORAGE_KEY = 'cinema_server_url';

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
  const envUrl = (import.meta as unknown as { env?: Record<string, string | undefined> }).env?.VITE_CINEMA_API_URL?.trim();
  return (envUrl || DEFAULT_REMOTE_API_URL).replace(/\/$/, '');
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

export function resolveApiUrl(pathOrUrl: string): string {
  if (!pathOrUrl.startsWith('/')) return pathOrUrl;
  const base = getApiBaseUrl();
  return base ? `${base}${pathOrUrl}` : pathOrUrl;
}

async function apiFetch<T>(url: string, init: RequestInit = {}): Promise<T> {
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
}

export interface AdminOverviewPayload {
  stats: {
    totalUsers: number;
    activeUsers: number;
    totalMovies: number;
    totalSeries: number;
    totalEpisodes: number;
    availableSources: number;
    failedSources: number;
    totalDownloads: number;
    storageBytes: number;
  };
  users: UserProfile[];
  invitations: InvitationRecord[];
  adapters: SourceAdapterConfig[];
  logs: ActivityLogEntry[];
  movies: MovieItem[];
  series: SeriesItem[];
  tmdbConfigured: boolean;
}

export const cinemaApi = {
  getBootstrapStatus: () =>
    apiFetch<{ adminInitialized: boolean; bootstrapSecretRequired: boolean }>('/api/auth/bootstrap-status'),

  bootstrapAdmin: (body: { email: string; displayName: string; password: string; bootstrapSecret?: string }) =>
    apiFetch<{ token: string; profile: UserProfile }>('/api/auth/bootstrap-admin', {
      method: 'POST',
      body: JSON.stringify(body),
    }),

  login: (body: { email: string; password: string }) =>
    apiFetch<{ token: string; profile: UserProfile }>('/api/auth/login', {
      method: 'POST',
      body: JSON.stringify(body),
    }),

  validateInvitation: (token: string) =>
    apiFetch<{ valid: boolean; role?: string; expiresAt?: string; label?: string | null; reason?: string }>(
      '/api/auth/invitations/validate',
      {
        method: 'POST',
        body: JSON.stringify({ token }),
      },
    ),

  redeemInvitation: (body: { token: string; email: string; displayName: string; password: string }) =>
    apiFetch<{ token: string; profile: UserProfile }>('/api/auth/invitations/redeem', {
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
      return feed;
    } catch (err) {
      const cached = await loadCatalogCache<HomeFeedPayload>('home_feed');
      if (cached && !navigator.onLine) {
        return cached;
      }
      throw err;
    }
  },

  searchCatalog: (params: {
    q?: string;
    type?: string;
    genre?: string;
    year?: string;
    language?: string;
    sort?: string;
  }) => {
    const sp = new URLSearchParams();
    if (params.q) sp.set('q', params.q);
    if (params.type) sp.set('type', params.type);
    if (params.genre) sp.set('genre', params.genre);
    if (params.year) sp.set('year', params.year);
    if (params.language) sp.set('language', params.language);
    if (params.sort) sp.set('sort', params.sort);
    return apiFetch<{ movies: MovieItem[]; series: SeriesItem[] }>(`/api/catalog/search?${sp.toString()}`);
  },

  getMovieDetail: (id: string) =>
    apiFetch<{ movie: MovieItem; subtitles: SubtitleTrack[] }>(`/api/catalog/movies/${encodeURIComponent(id)}`),

  getSeriesDetail: (id: string) =>
    apiFetch<{ series: SeriesItem }>(`/api/catalog/series/${encodeURIComponent(id)}`),

  authorizePlayback: async (body: {
    contentType: 'movie' | 'episode';
    contentId: string;
    preferredQuality?: string;
    action: 'stream' | 'download';
  }) => {
    const payload = await apiFetch<AuthorizedPlaybackPayload>('/api/playback/authorize', {
      method: 'POST',
      body: JSON.stringify(body),
    });
    return {
      ...payload,
      streamUrl: resolveApiUrl(payload.streamUrl),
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
    if (typeof navigator !== 'undefined' && !navigator.onLine) return 0;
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

  toggleWatchlist: (contentType: 'movie' | 'series', contentId: string) =>
    apiFetch<{ saved: boolean }>('/api/watchlist/toggle', {
      method: 'POST',
      body: JSON.stringify({ contentType, contentId }),
    }),

  toggleFavorite: (contentType: 'movie' | 'series', contentId: string) =>
    apiFetch<{ favorited: boolean }>('/api/favorites/toggle', {
      method: 'POST',
      body: JSON.stringify({ contentType, contentId }),
    }),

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
  }) =>
    apiFetch<{ download: DownloadRecord }>('/api/downloads/records', {
      method: 'POST',
      body: JSON.stringify(body),
    }),

  updatePreferences: (patch: Partial<Omit<UserPreferences, 'userId'>>) =>
    apiFetch<{ preferences: UserPreferences }>('/api/preferences', {
      method: 'PATCH',
      body: JSON.stringify(patch),
    }),

  // Admin APIs
  getAdminOverview: () => apiFetch<AdminOverviewPayload>('/api/admin/overview'),

  createInvitation: (body: { label?: string; role: 'admin' | 'member'; maxUses: number; expiresInHours: number }) =>
    apiFetch<{ invitation: InvitationRecord; rawToken: string }>('/api/admin/invitations', {
      method: 'POST',
      body: JSON.stringify(body),
    }),

  revokeInvitation: (id: string) =>
    apiFetch<{ invitation: InvitationRecord }>(`/api/admin/invitations/${encodeURIComponent(id)}/revoke`, {
      method: 'PATCH',
    }),

  updateUserStatus: (id: string, status: 'active' | 'suspended') =>
    apiFetch<{ user: UserProfile }>(`/api/admin/users/${encodeURIComponent(id)}/status`, {
      method: 'PATCH',
      body: JSON.stringify({ status }),
    }),

  createMovie: (body: Record<string, unknown>) =>
    apiFetch<{ movie: MovieItem }>('/api/admin/movies', {
      method: 'POST',
      body: JSON.stringify(body),
    }),

  updateMovie: (id: string, patch: Record<string, unknown>) =>
    apiFetch<{ movie: MovieItem }>(`/api/admin/movies/${encodeURIComponent(id)}`, {
      method: 'PATCH',
      body: JSON.stringify(patch),
    }),

  deleteMovie: (id: string) =>
    apiFetch<{ ok: boolean }>(`/api/admin/movies/${encodeURIComponent(id)}`, {
      method: 'DELETE',
    }),

  createSeries: (body: Record<string, unknown>) =>
    apiFetch<{ series: SeriesItem }>('/api/admin/series', {
      method: 'POST',
      body: JSON.stringify(body),
    }),

  deleteSeries: (id: string) =>
    apiFetch<{ ok: boolean }>(`/api/admin/series/${encodeURIComponent(id)}`, {
      method: 'DELETE',
    }),

  addSeason: (seriesId: string, body: { seasonNumber: number; title: string; overview?: string }) =>
    apiFetch<{ season: SeasonItem }>(`/api/admin/series/${encodeURIComponent(seriesId)}/seasons`, {
      method: 'POST',
      body: JSON.stringify(body),
    }),

  addEpisode: (seasonId: string, body: Record<string, unknown>) =>
    apiFetch<{ episode: EpisodeItem }>(`/api/admin/seasons/${encodeURIComponent(seasonId)}/episodes`, {
      method: 'POST',
      body: JSON.stringify(body),
    }),

  getContentSources: (contentType: 'movie' | 'episode', contentId: string) =>
    apiFetch<{ sources: MediaSource[]; subtitles: SubtitleTrack[] }>(
      `/api/admin/sources?contentType=${encodeURIComponent(contentType)}&contentId=${encodeURIComponent(contentId)}`,
    ),

  addMediaSource: (body: Record<string, unknown>) =>
    apiFetch<{ source: MediaSource }>('/api/admin/sources', {
      method: 'POST',
      body: JSON.stringify(body),
    }),

  deleteMediaSource: (id: string) =>
    apiFetch<{ ok: boolean }>(`/api/admin/sources/${encodeURIComponent(id)}`, {
      method: 'DELETE',
    }),

  addSubtitle: (body: Record<string, unknown>) =>
    apiFetch<{ subtitle: SubtitleTrack }>('/api/admin/subtitles', {
      method: 'POST',
      body: JSON.stringify(body),
    }),

  toggleAdapter: (id: string, isEnabled: boolean) =>
    apiFetch<{ adapter: SourceAdapterConfig }>(`/api/admin/adapters/${encodeURIComponent(id)}`, {
      method: 'PATCH',
      body: JSON.stringify({ isEnabled }),
    }),

  runSourceHealthCheck: () =>
    apiFetch<{ checkedSources: number; healthy: number; unavailable: number }>(
      '/api/admin/sources/health-check',
      { method: 'POST' },
    ),

  searchTmdb: (q: string, type: 'movie' | 'tv' = 'movie') =>
    apiFetch<{ configured: boolean; results: Array<Record<string, unknown>>; attribution: string; error?: string }>(
      `/api/admin/tmdb/search?q=${encodeURIComponent(q)}&type=${type}`,
    ),

  searchFreeCatalog: (q: string, type: 'movie' | 'tv' = 'movie') =>
    apiFetch<{ results: Array<Record<string, unknown>>; attribution: string; error?: string }>(
      `/api/admin/free-catalog/search?q=${encodeURIComponent(q)}&type=${type}`,
    ),
};
