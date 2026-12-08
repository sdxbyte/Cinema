import type { MovieItem, SeriesItem, WatchProgressRecord } from '../../packages/shared/src/types.ts';
import { normalizeLanguageCode } from '../../services/metadata/src/language-utils.ts';
import { readPersistentState, writePersistentState } from './persistent-state.ts';

export type RecommendedCatalogEntry =
  | { kind: 'movie'; item: MovieItem; year: number; rating: number; score: number; reason: string }
  | { kind: 'series'; item: SeriesItem; year: number; rating: number; score: number; reason: string };

/**
 * Deterministic personalization engine (zero AI/LLM calls).
 * Ranks unseen or uncompleted movies and series based on the viewer's watch history,
 * My List, Favorites, preferred audio language, release recency, and ratings.
 */
export function computeDeterministicRecommendations(params: {
  movies: MovieItem[];
  series: SeriesItem[];
  progress: WatchProgressRecord[];
  watchlistKeys: Set<string>;
  favoriteKeys: Set<string>;
  preferredAudioLanguage?: string;
  limit?: number;
}): RecommendedCatalogEntry[] {
  const { movies, series, progress, watchlistKeys, favoriteKeys, preferredAudioLanguage = 'en', limit = 18 } = params;

  const genreWeights = new Map<string, number>();
  const languageWeights = new Map<string, number>();
  const completedKeys = new Set<string>();
  const watchedKeys = new Set<string>();

  const bumpSignals = (genres: string[], language: string, weight: number) => {
    const lang = normalizeLanguageCode(language, 'en');
    languageWeights.set(lang, (languageWeights.get(lang) || 0) + weight);
    for (const g of genres) {
      const key = g.trim().toLowerCase();
      if (key) genreWeights.set(key, (genreWeights.get(key) || 0) + weight);
    }
  };

  // Seed slight affinity for explicitly selected audio language preference
  if (preferredAudioLanguage) {
    const pref = normalizeLanguageCode(preferredAudioLanguage, 'en');
    languageWeights.set(pref, (languageWeights.get(pref) || 0) + 1.5);
  }

  const movieById = new Map(movies.map((m) => [m.id, m]));
  const episodeToSeries = new Map<string, SeriesItem>();
  for (const s of series) {
    for (const sea of s.seasons) {
      for (const ep of sea.episodes) {
        episodeToSeries.set(ep.id, s);
      }
    }
  }

  for (const key of watchlistKeys) {
    const [cType, cId] = key.split(':');
    if (cType === 'movie') {
      const m = movieById.get(cId);
      if (m) bumpSignals(m.genres, m.language, 3);
    } else if (cType === 'series') {
      const s = series.find((x) => x.id === cId);
      if (s) bumpSignals(s.genres, s.language, 3);
    }
  }

  for (const key of favoriteKeys) {
    const [cType, cId] = key.split(':');
    if (cType === 'movie') {
      const m = movieById.get(cId);
      if (m) bumpSignals(m.genres, m.language, 4);
    } else if (cType === 'series') {
      const s = series.find((x) => x.id === cId);
      if (s) bumpSignals(s.genres, s.language, 4);
    }
  }

  for (const p of progress) {
    watchedKeys.add(`${p.contentType}:${p.contentId}`);
    if (p.completed) completedKeys.add(`${p.contentType}:${p.contentId}`);
    if (p.contentType === 'movie') {
      const m = movieById.get(p.contentId);
      if (m) bumpSignals(m.genres, m.language, p.completed ? 2.5 : 2);
    } else {
      const s = episodeToSeries.get(p.contentId);
      if (s) {
        watchedKeys.add(`series:${s.id}`);
        bumpSignals(s.genres, s.language, p.completed ? 2.5 : 2);
      }
    }
  }

  const hasPersonalSignals = genreWeights.size > 0 || watchedKeys.size > 0 || watchlistKeys.size > 0 || favoriteKeys.size > 0;
  const candidates: RecommendedCatalogEntry[] = [];

  for (const m of movies) {
    if (!m.availability.playable) continue;
    const key = `movie:${m.id}`;
    if (completedKeys.has(key) || (hasPersonalSignals && watchlistKeys.has(key))) continue;

    let score = (m.rating || 6.8) * 0.6;
    if ((m.releaseYear || 0) >= 2020) score += 1.2;
    else if ((m.releaseYear || 0) >= 2010) score += 0.6;
    if (m.posterUrl) score += 0.5;
    if (m.subtitleLanguages && m.subtitleLanguages.length > 0) score += 0.4;

    let topGenre: string | null = null;
    let topGenreWeight = 0;
    for (const g of m.genres) {
      const w = genreWeights.get(g.toLowerCase()) || 0;
      if (w > 0) {
        score += w * 1.4;
        if (w > topGenreWeight) {
          topGenreWeight = w;
          topGenre = g;
        }
      }
    }
    const langWeight = languageWeights.get(normalizeLanguageCode(m.language, 'en')) || 0;
    score += langWeight * 0.9;

    const reason = topGenre
      ? `Matches ${topGenre}`
      : langWeight > 1.5
        ? 'Preferred language'
        : 'Popular pick';

    candidates.push({
      kind: 'movie',
      item: m,
      year: m.releaseYear || 0,
      rating: m.rating || 7.0,
      score,
      reason,
    });
  }

  for (const s of series) {
    const playable = s.seasons.some((sea) => sea.episodes.some((ep) => ep.availability.playable));
    if (!playable) continue;
    const key = `series:${s.id}`;
    if (hasPersonalSignals && watchlistKeys.has(key)) continue;

    let score = (s.rating || 7.1) * 0.65;
    if ((s.firstAirYear || 0) >= 2020) score += 1.2;
    if (s.posterUrl) score += 0.5;

    let topGenre: string | null = null;
    let topGenreWeight = 0;
    for (const g of s.genres) {
      const w = genreWeights.get(g.toLowerCase()) || 0;
      if (w > 0) {
        score += w * 1.4;
        if (w > topGenreWeight) {
          topGenreWeight = w;
          topGenre = g;
        }
      }
    }
    const langWeight = languageWeights.get(normalizeLanguageCode(s.language, 'en')) || 0;
    score += langWeight * 0.9;

    const reason = topGenre
      ? `Matches ${topGenre}`
      : langWeight > 1.5
        ? 'Preferred language'
        : 'Featured series';

    candidates.push({
      kind: 'series',
      item: s,
      year: s.firstAirYear || 0,
      rating: s.rating || 7.2,
      score,
      reason,
    });
  }

  candidates.sort((a, b) => b.score - a.score || b.year - a.year);
  return candidates.slice(0, limit);
}

export interface CinemaLibraryBackup {
  version: 1;
  exportedAt: string;
  watchlist: unknown[];
  favorites: unknown[];
  progress: unknown[];
  preferences: Record<string, string>;
}

const BACKUP_PREF_KEYS = [
  'cinema_subtitle_lang_v1',
  'cinema_subtitle_size_v1',
  'cinema_subtitle_style_v1',
  'cinema_audio_lang_v1',
  'cinema_preferred_quality_v1',
  'cinema_autoplay_next_v1',
  'cinema_smart_downloads_v1',
  'cinema_wifi_only_downloads_v1',
  'cinema_download_quality_v1',
  'cinema_download_audio_mode_v1',
  'cinema_profiles_v1',
  'cinema_active_profile_v1',
];

export function exportCinemaLibraryBackup(): CinemaLibraryBackup {
  const safeParse = (key: string): unknown[] => {
    try {
      const raw = readPersistentState(key);
      const parsed = raw ? JSON.parse(raw) : [];
      return Array.isArray(parsed) ? parsed : [];
    } catch {
      return [];
    }
  };
  const preferences: Record<string, string> = {};
  for (const key of BACKUP_PREF_KEYS) {
    try {
      const val = readPersistentState(key);
      if (val !== null) preferences[key] = val;
    } catch {
      // Ignore storage error
    }
  }
  return {
    version: 1,
    exportedAt: new Date().toISOString(),
    watchlist: safeParse('cinema_guest_watchlist_v1'),
    favorites: safeParse('cinema_guest_favorites_v1'),
    progress: safeParse('cinema_guest_progress_v1'),
    preferences,
  };
}

export function restoreCinemaLibraryBackup(rawJson: string): { restoredItems: number } {
  const parsed = JSON.parse(rawJson) as Partial<CinemaLibraryBackup>;
  if (!parsed || parsed.version !== 1) {
    throw new Error('Unsupported backup file format.');
  }
  let count = 0;
  if (Array.isArray(parsed.watchlist)) {
    writePersistentState('cinema_guest_watchlist_v1', JSON.stringify(parsed.watchlist));
    count += parsed.watchlist.length;
  }
  if (Array.isArray(parsed.favorites)) {
    writePersistentState('cinema_guest_favorites_v1', JSON.stringify(parsed.favorites));
    count += parsed.favorites.length;
  }
  if (Array.isArray(parsed.progress)) {
    writePersistentState('cinema_guest_progress_v1', JSON.stringify(parsed.progress));
    count += parsed.progress.length;
  }
  if (parsed.preferences && typeof parsed.preferences === 'object') {
    for (const key of BACKUP_PREF_KEYS) {
      const val = parsed.preferences[key];
      if (typeof val === 'string') {
        writePersistentState(key, val);
      }
    }
  }
  return { restoredItems: count };
}
