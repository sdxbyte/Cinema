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

export function isTmdbConfigured(): boolean {
  return false;
}

export async function searchTmdbMetadata(_query: string, _type: 'movie' | 'tv' = 'movie'): Promise<{
  configured: boolean;
  results: TmdbSearchResult[];
  attribution: string;
  error?: string;
}> {
  return {
    configured: false,
    results: [],
    attribution: TMDB_ATTRIBUTION,
    error: 'Keyless open-source scrapers are enabled by default.',
  };
}
