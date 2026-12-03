import React, { useEffect, useState } from 'react';
import { Search as SearchIcon } from 'lucide-react';
import type { MovieItem, SeriesItem } from '../../packages/shared/src/types.ts';
import { type CatalogYearRange, getLanguageLabel } from '../../services/metadata/src/language-utils.ts';
import { cinemaApi } from '../lib/api.ts';
import { MediaPosterCard } from './MediaPosterCard.tsx';

const SEARCH_LANGUAGE_CODES = ['en', 'hi', 'es', 'fr', 'de', 'it', 'ja', 'ko', 'zh', 'pt', 'ru', 'ar', 'tr', 'sv'];

interface SearchViewProps {
  offlineContentKeys: Set<string>;
  onSelectMovie: (movie: MovieItem) => void;
  onSelectSeries: (series: SeriesItem) => void;
}

export const SearchView: React.FC<SearchViewProps> = ({
  offlineContentKeys,
  onSelectMovie,
  onSelectSeries,
}) => {
  const [query, setQuery] = useState('');
  const [type, setType] = useState<'all' | 'movie' | 'series'>('all');
  const [genre, setGenre] = useState('all');
  const [language, setLanguage] = useState('all');
  const [yearRange, setYearRange] = useState<CatalogYearRange>('all');
  const [year, setYear] = useState('');
  const [sort, setSort] = useState<'relevance' | 'year_desc' | 'rating_desc' | 'title_asc'>('relevance');
  const [movies, setMovies] = useState<MovieItem[]>([]);
  const [series, setSeries] = useState<SeriesItem[]>([]);
  const [loading, setLoading] = useState(false);

  useEffect(() => {
    let active = true;
    const handle = window.setTimeout(() => {
      setLoading(true);
      cinemaApi
        .searchCatalog({ q: query, type, genre, year, yearRange, language, sort })
        .then((res) => {
          if (!active) return;
          setMovies(res.movies);
          setSeries(res.series);
        })
        .catch(() => {})
        .finally(() => {
          if (active) setLoading(false);
        });
    }, 150);

    return () => {
      active = false;
      window.clearTimeout(handle);
    };
  }, [query, type, genre, year, yearRange, language, sort]);

  return (
    <section className="mx-auto max-w-[1440px] px-4 sm:px-6 lg:px-12 pt-6 space-y-6">
      <div className="space-y-4 border-b border-white/[0.08] pb-6">
        <h1 className="font-display text-2xl sm:text-3xl font-bold tracking-tight text-white">
          Search Movies & Series
        </h1>

        <div className="grid grid-cols-1 lg:grid-cols-12 gap-3">
          <div className="lg:col-span-5 relative">
            <SearchIcon className="absolute left-3.5 top-3 h-4 w-4 text-zinc-400" aria-hidden="true" />
            <input
              type="search"
              value={query}
              onChange={(e) => setQuery(e.target.value)}
              placeholder="Titles, genres, languages..."
              aria-label="Search movies and series"
              className="w-full rounded-md border border-white/15 bg-[#181818] pl-10 pr-4 py-2.5 text-sm text-white placeholder:text-zinc-500 focus:border-white focus:outline-none"
            />
          </div>

          <div className="lg:col-span-7 flex flex-wrap items-center gap-2">
            <div className="flex items-center gap-1 rounded-md bg-[#181818] p-1 border border-white/10">
              {(['all', 'movie', 'series'] as const).map((t) => (
                <button
                  key={t}
                  type="button"
                  onClick={() => setType(t)}
                  className={`rounded px-3 py-1.5 text-xs font-medium capitalize transition-colors whitespace-nowrap ${
                    type === t ? 'bg-white text-black font-semibold' : 'text-[#b3b3b3] hover:text-white'
                  }`}
                >
                  {t === 'all' ? 'All' : t === 'movie' ? 'Movies' : 'Series'}
                </button>
              ))}
            </div>

            <select
              aria-label="Filter by genre"
              value={genre}
              onChange={(e) => setGenre(e.target.value)}
              className="rounded-md border border-white/15 bg-[#181818] px-3 py-2 text-xs text-white"
            >
              <option value="all">All Genres</option>
              <option value="Sci-Fi">Sci-Fi</option>
              <option value="Thriller">Thriller</option>
              <option value="Animation">Animation</option>
              <option value="Comedy">Comedy</option>
              <option value="Documentary">Documentary</option>
              <option value="Drama">Drama</option>
            </select>

            <select
              aria-label="Filter by era"
              value={yearRange}
              onChange={(e) => setYearRange(e.target.value as CatalogYearRange)}
              className="rounded-md border border-white/15 bg-[#181818] px-3 py-2 text-xs text-white"
            >
              <option value="all">All Eras</option>
              <option value="2000-2026">2000–2026</option>
              <option value="2020-2026">2020–2026</option>
              <option value="2010-2019">2010–2019</option>
              <option value="2000-2009">2000–2009</option>
              <option value="classic">Classics (&lt; 2000)</option>
            </select>

            <input
              type="number"
              min={1888}
              max={2100}
              value={year}
              onChange={(e) => setYear(e.target.value)}
              placeholder="Year"
              aria-label="Filter by release year"
              className="w-20 rounded-md border border-white/15 bg-[#181818] px-3 py-2 text-xs text-white placeholder:text-zinc-500 font-mono"
            />

            <select
              aria-label="Filter by language"
              value={language}
              onChange={(e) => setLanguage(e.target.value)}
              className="rounded-md border border-white/15 bg-[#181818] px-3 py-2 text-xs text-white"
            >
              <option value="all">All Languages</option>
              {SEARCH_LANGUAGE_CODES.map((code) => (
                <option key={code} value={code}>
                  {getLanguageLabel(code)}
                </option>
              ))}
            </select>

            <select
              aria-label="Sort results"
              value={sort}
              onChange={(e) => setSort(e.target.value as typeof sort)}
              className="rounded-md border border-white/15 bg-[#181818] px-3 py-2 text-xs text-white"
            >
              <option value="relevance">Sort: Relevance</option>
              <option value="year_desc">Sort: Newest</option>
              <option value="rating_desc">Sort: Highest Rated</option>
              <option value="title_asc">Sort: Title A–Z</option>
            </select>
          </div>
        </div>
      </div>

      {!query.trim() && (movies.length > 0 || series.length > 0) && (
        <h2 className="font-display text-lg font-semibold text-white">Top Searches</h2>
      )}

      {loading ? (
        <div className="grid grid-cols-2 sm:grid-cols-4 md:grid-cols-5 lg:grid-cols-6 gap-4">
          {[1, 2, 3, 4, 5, 6].map((n) => (
            <div key={n} className="aspect-[2/3] rounded-md bg-white/5 animate-pulse" />
          ))}
        </div>
      ) : movies.length === 0 && series.length === 0 ? (
        <div className="rounded-xl border border-white/[0.08] bg-[#181818] p-12 text-center">
          <p className="text-base font-medium text-white">No matching titles found</p>
          <p className="mt-1 text-sm text-[#b3b3b3]">Adjust your search keywords or clear active filters.</p>
        </div>
      ) : (
        <div className="grid grid-cols-2 sm:grid-cols-4 md:grid-cols-5 lg:grid-cols-6 gap-4">
          {movies.map((m) => {
            const subHint = m.subtitleLanguages && m.subtitleLanguages.length > 0 ? ' · Subtitles' : '';
            return (
              <MediaPosterCard
                key={m.id}
                title={m.title}
                subtitle={`${m.releaseYear || 'Cinema'} · ${getLanguageLabel(m.language)}${subHint}`}
                posterUrl={m.posterUrl}
                playable={m.availability.playable}
                isOfflineCached={offlineContentKeys.has(`movie:${m.id}`)}
                isTestFixture={m.isTestFixture}
                onSelect={() => onSelectMovie(m)}
              />
            );
          })}
          {series.map((s) => (
            <MediaPosterCard
              key={s.id}
              title={s.title}
              subtitle={`${s.firstAirYear || 'Series'} · ${getLanguageLabel(s.language)} · Series`}
              posterUrl={s.posterUrl}
              playable={s.seasons.some((sea) => sea.episodes.some((ep) => ep.availability.playable))}
              isOfflineCached={false}
              isTestFixture={s.isTestFixture}
              onSelect={() => onSelectSeries(s)}
            />
          ))}
        </div>
      )}
    </section>
  );
};
