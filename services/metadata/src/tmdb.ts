export interface TmdbSearchResult {
  tmdbId: number;
  mediaType: 'movie' | 'tv';
  title: string;
  overview: string;
  releaseYear: number | null;
  language: string;
  posterUrl: string | null;
  backdropUrl: string | null;
  rating: number | null;
  attribution: string;
}

const TMDB_ATTRIBUTION = 'Metadata and artwork provided by The Movie Database (TMDB).';

interface CacheEntry<T> {
  value: T;
  expiresAt: number;
}

const searchCache = new Map<string, CacheEntry<TmdbSearchResult[]>>();
let lastRequestAt = 0;

export function isTmdbConfigured(): boolean {
  return Boolean(process.env.TMDB_API_KEY && process.env.TMDB_API_KEY.trim().length > 0);
}

export async function searchTmdbMetadata(query: string, type: 'movie' | 'tv' = 'movie'): Promise<{
  configured: boolean;
  results: TmdbSearchResult[];
  attribution: string;
  error?: string;
}> {
  const apiKey = process.env.TMDB_API_KEY?.trim();
  if (!apiKey) {
    return {
      configured: false,
      results: [],
      attribution: TMDB_ATTRIBUTION,
      error: 'TMDB_API_KEY is not configured on the server.',
    };
  }

  const cacheKey = `${type}:${query.toLowerCase().trim()}`;
  const cached = searchCache.get(cacheKey);
  if (cached && cached.expiresAt > Date.now()) {
    return { configured: true, results: cached.value, attribution: TMDB_ATTRIBUTION };
  }

  // Respect TMDB rate limits (minimum 250ms spacing)
  const elapsed = Date.now() - lastRequestAt;
  if (elapsed < 250) {
    await new Promise((r) => setTimeout(r, 250 - elapsed));
  }
  lastRequestAt = Date.now();

  const endpoint = `https://api.themoviedb.org/3/search/${type}?query=${encodeURIComponent(query)}&include_adult=false&language=en-US&page=1`;
  const isBearer = apiKey.startsWith('eyJ');
  const url = isBearer ? endpoint : `${endpoint}&api_key=${encodeURIComponent(apiKey)}`;
  const finalResp = await fetch(url, {
    headers: isBearer
      ? { Accept: 'application/json', Authorization: `Bearer ${apiKey}` }
      : { Accept: 'application/json' },
  });

  if (!finalResp.ok) {
    return {
      configured: true,
      results: [],
      attribution: TMDB_ATTRIBUTION,
      error: `TMDB returned status ${finalResp.status}.`,
    };
  }

  const data = (await finalResp.json()) as {
    results?: Array<{
      id: number;
      title?: string;
      name?: string;
      overview?: string;
      release_date?: string;
      first_air_date?: string;
      original_language?: string;
      poster_path?: string | null;
      backdrop_path?: string | null;
      vote_average?: number;
    }>;
  };

  const results: TmdbSearchResult[] = (data.results || []).slice(0, 10).map((item) => {
    const dateStr = item.release_date || item.first_air_date || '';
    const yearNum = dateStr ? Number.parseInt(dateStr.slice(0, 4), 10) : NaN;
    return {
      tmdbId: item.id,
      mediaType: type,
      title: item.title || item.name || 'Untitled',
      overview: item.overview || '',
      releaseYear: Number.isFinite(yearNum) ? yearNum : null,
      language: item.original_language || 'en',
      posterUrl: item.poster_path ? `https://image.tmdb.org/t/p/w500${item.poster_path}` : null,
      backdropUrl: item.backdrop_path ? `https://image.tmdb.org/t/p/w1280${item.backdrop_path}` : null,
      rating: typeof item.vote_average === 'number' ? Number(item.vote_average.toFixed(1)) : null,
      attribution: TMDB_ATTRIBUTION,
    };
  });

  searchCache.set(cacheKey, { value: results, expiresAt: Date.now() + 1000 * 60 * 10 });
  return { configured: true, results, attribution: TMDB_ATTRIBUTION };
}
