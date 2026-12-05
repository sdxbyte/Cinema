import React, { useEffect, useState } from 'react';
import { ArrowLeft, Check, ChevronDown, Search as SearchIcon, X } from 'lucide-react';
import type { MovieItem, SeriesItem } from '../../packages/shared/src/types.ts';
import { type CatalogYearRange, getLanguageLabel } from '../../services/metadata/src/language-utils.ts';
import { cinemaApi } from '../lib/api.ts';
import { MediaPosterCard } from './MediaPosterCard.tsx';

const SEARCH_LANGUAGE_CODES = ['en', 'hi', 'es', 'fr', 'de', 'ja', 'ko', 'it', 'zh', 'pt', 'ru', 'ar', 'tr', 'sv'];
const GENRE_OPTIONS = ['all', 'Sci-Fi', 'Thriller', 'Animation', 'Comedy', 'Documentary', 'Drama'];
const ERA_OPTIONS: Array<{ value: CatalogYearRange; label: string }> = [
  { value: 'all', label: 'All Eras' },
  { value: '2000-2026', label: '2000–2026' },
  { value: '2020-2026', label: '2020–2026' },
  { value: '2010-2019', label: '2010–2019' },
  { value: '2000-2009', label: '2000–2009' },
  { value: 'classic', label: 'Classics (< 2000)' },
];
const SORT_OPTIONS: Array<{ value: 'relevance' | 'year_desc' | 'rating_desc' | 'title_asc'; label: string }> = [
  { value: 'relevance', label: 'Relevance' },
  { value: 'year_desc', label: 'Newest First' },
  { value: 'rating_desc', label: 'Highest Rated' },
  { value: 'title_asc', label: 'Title A–Z' },
];

interface SearchViewProps {
  offlineContentKeys: Set<string>;
  onSelectMovie: (movie: MovieItem) => void;
  onSelectSeries: (series: SeriesItem) => void;
  onBack?: () => void;
}

type PickerSheet = 'none' | 'genre' | 'era' | 'language' | 'sort';

export const SearchView: React.FC<SearchViewProps> = ({
  offlineContentKeys,
  onSelectMovie,
  onSelectSeries,
  onBack,
}) => {
  const [query, setQuery] = useState('');
  const [type, setType] = useState<'all' | 'movie' | 'series'>('all');
  const [genre, setGenre] = useState('all');
  const [language, setLanguage] = useState('all');
  const [yearRange, setYearRange] = useState<CatalogYearRange>('all');
  const [sort, setSort] = useState<'relevance' | 'year_desc' | 'rating_desc' | 'title_asc'>('relevance');
  const [activeSheet, setActiveSheet] = useState<PickerSheet>('none');
  const [movies, setMovies] = useState<MovieItem[]>([]);
  const [series, setSeries] = useState<SeriesItem[]>([]);
  const [loading, setLoading] = useState(false);

  useEffect(() => {
    let active = true;
    const handle = window.setTimeout(() => {
      setLoading(true);
      cinemaApi
        .searchCatalog({ q: query, type, genre, yearRange, language, sort })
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
  }, [query, type, genre, yearRange, language, sort]);

  const activeEraLabel = ERA_OPTIONS.find((e) => e.value === yearRange)?.label || 'All Eras';
  const activeSortLabel = SORT_OPTIONS.find((s) => s.value === sort)?.label || 'Relevance';

  return (
    <section className="mx-auto max-w-[1440px] px-4 sm:px-6 lg:px-12 pt-4 pb-8 space-y-5 cinema-view-enter">
      <div className="space-y-4 border-b border-white/[0.08] pb-5">
        <div className="flex items-center gap-3">
          {onBack && (
            <button
              type="button"
              onClick={onBack}
              aria-label="Go back"
              className="flex h-10 w-10 items-center justify-center rounded-full bg-white/10 text-white hover:bg-white/20 active:scale-95 transition-all shrink-0"
            >
              <ArrowLeft className="h-5 w-5" />
            </button>
          )}
          <h1 className="font-display text-xl sm:text-3xl font-bold tracking-tight text-white">
            Search Movies & Series
          </h1>
        </div>

        {/* App-native Search Input */}
        <div className="relative">
          <SearchIcon className="absolute left-3.5 top-3.5 h-4 w-4 text-zinc-400" aria-hidden="true" />
          <input
            type="search"
            value={query}
            onChange={(e) => setQuery(e.target.value)}
            placeholder="Titles, genres, languages..."
            aria-label="Search movies and series"
            className="w-full rounded-lg border border-white/15 bg-[#222226] pl-10 pr-10 py-3 text-sm text-white placeholder:text-zinc-400 focus:border-white focus:outline-none"
          />
          {query && (
            <button
              type="button"
              onClick={() => setQuery('')}
              aria-label="Clear search query"
              className="absolute right-2.5 top-2.5 flex h-7 w-7 items-center justify-center rounded-full bg-white/15 text-zinc-200 hover:bg-white/25"
            >
              <X className="h-3.5 w-3.5" />
            </button>
          )}
        </div>

        {/* Netflix Horizontal App Filter Pills */}
        <div className="flex items-center gap-2 overflow-x-auto scrollbar-hide pb-0.5">
          {(['all', 'movie', 'series'] as const).map((t) => (
            <button
              key={t}
              type="button"
              onClick={() => setType(t)}
              className={`min-h-[36px] rounded-full px-3.5 py-1.5 text-xs font-semibold capitalize transition-colors whitespace-nowrap shrink-0 ${
                type === t
                  ? 'bg-white text-black'
                  : 'border border-white/25 bg-black/40 text-zinc-200 hover:border-white'
              }`}
            >
              {t === 'all' ? 'All' : t === 'movie' ? 'Movies' : 'Series'}
            </button>
          ))}

          <button
            type="button"
            onClick={() => setActiveSheet('language')}
            className={`inline-flex min-h-[36px] items-center gap-1 rounded-full px-3.5 py-1.5 text-xs font-semibold whitespace-nowrap shrink-0 transition-colors ${
              language !== 'all'
                ? 'bg-white text-black'
                : 'border border-white/25 bg-black/40 text-zinc-200 hover:border-white'
            }`}
          >
            <span>{language === 'all' ? 'Languages' : getLanguageLabel(language)}</span>
            <ChevronDown className="h-3.5 w-3.5" />
          </button>

          <button
            type="button"
            onClick={() => setActiveSheet('era')}
            className={`inline-flex min-h-[36px] items-center gap-1 rounded-full px-3.5 py-1.5 text-xs font-semibold whitespace-nowrap shrink-0 transition-colors ${
              yearRange !== 'all'
                ? 'bg-white text-black'
                : 'border border-white/25 bg-black/40 text-zinc-200 hover:border-white'
            }`}
          >
            <span>{activeEraLabel}</span>
            <ChevronDown className="h-3.5 w-3.5" />
          </button>

          <button
            type="button"
            onClick={() => setActiveSheet('genre')}
            className={`inline-flex min-h-[36px] items-center gap-1 rounded-full px-3.5 py-1.5 text-xs font-semibold whitespace-nowrap shrink-0 transition-colors ${
              genre !== 'all'
                ? 'bg-white text-black'
                : 'border border-white/25 bg-black/40 text-zinc-200 hover:border-white'
            }`}
          >
            <span>{genre === 'all' ? 'Genres' : genre}</span>
            <ChevronDown className="h-3.5 w-3.5" />
          </button>

          <button
            type="button"
            onClick={() => setActiveSheet('sort')}
            className={`inline-flex min-h-[36px] items-center gap-1 rounded-full px-3.5 py-1.5 text-xs font-semibold whitespace-nowrap shrink-0 transition-colors ${
              sort !== 'relevance'
                ? 'bg-white text-black'
                : 'border border-white/25 bg-black/40 text-zinc-200 hover:border-white'
            }`}
          >
            <span>{activeSortLabel}</span>
            <ChevronDown className="h-3.5 w-3.5" />
          </button>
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
                contentKind="movie"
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
              contentKind="series"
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

      {/* Netflix App Filter Bottom Sheet */}
      {activeSheet !== 'none' && (
        <div
          role="dialog"
          aria-modal="true"
          className="fixed inset-0 z-50 bg-black/80 backdrop-blur-sm flex items-end sm:items-center justify-center cinema-fade-in"
          onClick={(e) => {
            if (e.target === e.currentTarget) setActiveSheet('none');
          }}
        >
          <div className="w-full sm:max-w-md rounded-t-2xl sm:rounded-2xl border border-white/15 bg-[#181818] p-5 pb-safe space-y-3 max-h-[75vh] overflow-y-auto cinema-sheet-up sm:cinema-modal-pop">
            <div className="flex items-center justify-between border-b border-white/10 pb-3">
              <h3 className="font-display text-base font-bold text-white capitalize">
                Select {activeSheet === 'era' ? 'Release Era' : activeSheet}
              </h3>
              <button
                type="button"
                onClick={() => setActiveSheet('none')}
                aria-label="Close filter sheet"
                className="flex h-9 w-9 items-center justify-center rounded-full bg-white/10 text-white hover:bg-white/20"
              >
                <X className="h-4 w-4" />
              </button>
            </div>

            {activeSheet === 'language' && (
              <div className="space-y-1">
                <button
                  type="button"
                  onClick={() => {
                    setLanguage('all');
                    setActiveSheet('none');
                  }}
                  className={`flex w-full min-h-[44px] items-center justify-between rounded-lg px-3.5 text-sm ${
                    language === 'all' ? 'bg-white/15 text-white font-semibold' : 'text-zinc-300 hover:bg-white/10'
                  }`}
                >
                  <span>All Languages</span>
                  {language === 'all' && <Check className="h-4 w-4 text-[#e50914]" />}
                </button>
                {SEARCH_LANGUAGE_CODES.map((code) => (
                  <button
                    key={code}
                    type="button"
                    onClick={() => {
                      setLanguage(code);
                      setActiveSheet('none');
                    }}
                    className={`flex w-full min-h-[44px] items-center justify-between rounded-lg px-3.5 text-sm ${
                      language === code ? 'bg-white/15 text-white font-semibold' : 'text-zinc-300 hover:bg-white/10'
                    }`}
                  >
                    <span>{getLanguageLabel(code)}</span>
                    {language === code && <Check className="h-4 w-4 text-[#e50914]" />}
                  </button>
                ))}
              </div>
            )}

            {activeSheet === 'era' && (
              <div className="space-y-1">
                {ERA_OPTIONS.map((opt) => (
                  <button
                    key={opt.value}
                    type="button"
                    onClick={() => {
                      setYearRange(opt.value);
                      setActiveSheet('none');
                    }}
                    className={`flex w-full min-h-[44px] items-center justify-between rounded-lg px-3.5 text-sm ${
                      yearRange === opt.value
                        ? 'bg-white/15 text-white font-semibold'
                        : 'text-zinc-300 hover:bg-white/10'
                    }`}
                  >
                    <span>{opt.label}</span>
                    {yearRange === opt.value && <Check className="h-4 w-4 text-[#e50914]" />}
                  </button>
                ))}
              </div>
            )}

            {activeSheet === 'genre' && (
              <div className="space-y-1">
                {GENRE_OPTIONS.map((g) => (
                  <button
                    key={g}
                    type="button"
                    onClick={() => {
                      setGenre(g);
                      setActiveSheet('none');
                    }}
                    className={`flex w-full min-h-[44px] items-center justify-between rounded-lg px-3.5 text-sm ${
                      genre === g ? 'bg-white/15 text-white font-semibold' : 'text-zinc-300 hover:bg-white/10'
                    }`}
                  >
                    <span>{g === 'all' ? 'All Genres' : g}</span>
                    {genre === g && <Check className="h-4 w-4 text-[#e50914]" />}
                  </button>
                ))}
              </div>
            )}

            {activeSheet === 'sort' && (
              <div className="space-y-1">
                {SORT_OPTIONS.map((opt) => (
                  <button
                    key={opt.value}
                    type="button"
                    onClick={() => {
                      setSort(opt.value);
                      setActiveSheet('none');
                    }}
                    className={`flex w-full min-h-[44px] items-center justify-between rounded-lg px-3.5 text-sm ${
                      sort === opt.value
                        ? 'bg-white/15 text-white font-semibold'
                        : 'text-zinc-300 hover:bg-white/10'
                    }`}
                  >
                    <span>{opt.label}</span>
                    {sort === opt.value && <Check className="h-4 w-4 text-[#e50914]" />}
                  </button>
                ))}
              </div>
            )}
          </div>
        </div>
      )}
    </section>
  );
};
