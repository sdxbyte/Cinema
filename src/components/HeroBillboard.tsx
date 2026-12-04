import React, { useState } from 'react';
import { Check, ChevronLeft, ChevronRight, Info, Play, Plus } from 'lucide-react';
import type { MovieItem } from '../../packages/shared/src/types.ts';
import { getLanguageLabel } from '../../services/metadata/src/language-utils.ts';
import { upgradeHdImageUrl } from '../lib/image-utils.ts';

interface HeroBillboardProps {
  items: MovieItem[];
  watchlistKeys: Set<string>;
  onPlay: (movie: MovieItem) => void;
  onMoreInfo: (movie: MovieItem) => void;
  onToggleWatchlist: (movie: MovieItem) => void;
}

export const HeroBillboard: React.FC<HeroBillboardProps> = ({
  items,
  watchlistKeys,
  onPlay,
  onMoreInfo,
  onToggleWatchlist,
}) => {
  const [index, setIndex] = useState(0);
  const [imgFailedMap, setImgFailedMap] = useState<Record<string, boolean>>({});

  if (items.length === 0) return null;
  const safeIndex = index % items.length;
  const current = items[safeIndex];
  const inWatchlist = watchlistKeys.has(`movie:${current.id}`);
  const hdPoster = upgradeHdImageUrl(current.posterUrl);
  const hdBackdrop = upgradeHdImageUrl(current.backdropUrl);
  const backdrop = hdBackdrop || hdPoster;
  const isDistinctLandscape = Boolean(hdBackdrop && hdPoster && hdBackdrop !== hdPoster);
  const showBackdrop = Boolean(backdrop && !imgFailedMap[current.id]);

  return (
    <section
      aria-label="Featured title"
      className="relative w-full overflow-hidden bg-[#141414]"
    >
      {/* Mobile Netflix App Framed Poster Hero (< md) */}
      <div className="md:hidden relative pt-3 pb-4 px-5 overflow-hidden">
        {showBackdrop && (
          <>
            <img
              src={(hdPoster || backdrop)!}
              alt=""
              aria-hidden="true"
              decoding="async"
              referrerPolicy="no-referrer"
              className="pointer-events-none absolute inset-0 h-full w-full object-cover scale-125 blur-3xl opacity-45"
            />
            <div className="pointer-events-none absolute inset-0 bg-gradient-to-b from-black/45 via-[#141414]/60 to-[#141414]" />
          </>
        )}

        <div className="relative z-10 mx-auto w-full max-w-[300px]">
          <div className="relative aspect-[3/4] w-full overflow-hidden rounded-2xl border border-white/20 bg-[#181818] flex flex-col justify-end shadow-[0_24px_55px_rgba(0,0,0,0.85)]">
            {showBackdrop ? (
              <img
                src={(hdPoster || backdrop)!}
                alt={current.title}
                decoding="async"
                fetchPriority="high"
                referrerPolicy="no-referrer"
                onError={() => setImgFailedMap((m) => ({ ...m, [current.id]: true }))}
                className="absolute inset-0 h-full w-full object-cover object-top"
              />
            ) : (
              <div className="absolute inset-0 bg-gradient-to-br from-[#2a1215] via-[#181818] to-[#141414]" />
            )}
            <div className="absolute inset-0 bg-gradient-to-t from-black/95 via-black/35 to-transparent" />

            {items.length > 1 && (
              <div className="absolute top-3 left-3 right-3 z-20 flex items-center justify-between">
                <button
                  type="button"
                  aria-label="Previous featured title"
                  onClick={() => setIndex((prev) => (prev - 1 + items.length) % items.length)}
                  className="flex h-8 w-8 items-center justify-center rounded-full bg-black/55 border border-white/20 text-white active:scale-90 transition-transform"
                >
                  <ChevronLeft className="h-4 w-4" />
                </button>
                <div className="flex items-center gap-1.5 rounded-full bg-black/50 px-2.5 py-1 backdrop-blur-sm">
                  {items.map((item, i) => (
                    <span
                      key={item.id}
                      className={`h-1.5 rounded-full transition-all ${
                        i === safeIndex ? 'w-4 bg-[#e50914]' : 'w-1.5 bg-white/40'
                      }`}
                    />
                  ))}
                </div>
                <button
                  type="button"
                  aria-label="Next featured title"
                  onClick={() => setIndex((prev) => (prev + 1) % items.length)}
                  className="flex h-8 w-8 items-center justify-center rounded-full bg-black/55 border border-white/20 text-white active:scale-90 transition-transform"
                >
                  <ChevronRight className="h-4 w-4" />
                </button>
              </div>
            )}

            <div className="relative z-10 p-4 text-center space-y-2.5">
              <p className="text-[11px] font-semibold tracking-wide text-[#e50914]">
                Featured Now
              </p>
              <h1 className="font-display text-xl font-extrabold tracking-tight text-white text-balance drop-shadow-md">
                {current.title}
              </h1>
              <div className="flex flex-wrap items-center justify-center gap-1.5 text-[11px] text-zinc-200 tabular-nums">
                {current.genres.slice(0, 2).map((g, i) => (
                  <React.Fragment key={g}>
                    {i > 0 && <span aria-hidden="true">·</span>}
                    <span>{g}</span>
                  </React.Fragment>
                ))}
                {current.genres.length > 0 && current.releaseYear && <span aria-hidden="true">·</span>}
                {current.releaseYear && <span>{current.releaseYear}</span>}
                <span aria-hidden="true">·</span>
                <span>{getLanguageLabel(current.language)}</span>
                {current.subtitleLanguages && current.subtitleLanguages.length > 0 && (
                  <>
                    <span aria-hidden="true">·</span>
                    <span>Subtitles</span>
                  </>
                )}
              </div>

              <div className="flex items-center gap-2 pt-1">
                {current.availability.playable ? (
                  <button
                    type="button"
                    onClick={() => onPlay(current)}
                    className="flex-1 flex min-h-[42px] items-center justify-center gap-1.5 rounded-md bg-white px-3 py-2 text-xs font-bold text-black shadow-lg active:scale-95 transition-transform"
                  >
                    <Play className="h-4 w-4 fill-current" aria-hidden="true" />
                    <span>Play</span>
                  </button>
                ) : (
                  <button
                    type="button"
                    onClick={() => onMoreInfo(current)}
                    className="flex-1 flex min-h-[42px] items-center justify-center gap-1.5 rounded-md bg-white px-3 py-2 text-xs font-bold text-black shadow-lg"
                  >
                    <span>Open</span>
                  </button>
                )}

                <button
                  type="button"
                  onClick={() => onToggleWatchlist(current)}
                  className="flex-1 flex min-h-[42px] items-center justify-center gap-1.5 rounded-md bg-zinc-700/80 px-3 py-2 text-xs font-semibold text-white backdrop-blur-sm active:scale-95 transition-transform"
                >
                  {inWatchlist ? <Check className="h-4 w-4 text-emerald-400" /> : <Plus className="h-4 w-4" />}
                  <span>My List</span>
                </button>

                <button
                  type="button"
                  onClick={() => onMoreInfo(current)}
                  aria-label="Details"
                  className="flex min-h-[42px] min-w-[42px] items-center justify-center rounded-md bg-zinc-700/80 text-white backdrop-blur-sm active:scale-95 transition-transform"
                >
                  <Info className="h-4 w-4" />
                </button>
              </div>
            </div>
          </div>
        </div>
      </div>

      {/* Desktop Edge-to-Edge Netflix Billboard (>= md) */}
      <div className="hidden md:flex relative min-h-[520px] lg:min-h-[600px] items-end pb-14 pt-24">
        {showBackdrop ? (
          isDistinctLandscape ? (
            <img
              src={backdrop!}
              alt={current.title}
              decoding="async"
              fetchPriority="high"
              referrerPolicy="no-referrer"
              onError={() => setImgFailedMap((m) => ({ ...m, [current.id]: true }))}
              className="absolute inset-0 h-full w-full object-cover object-center"
            />
          ) : (
            <>
              <img
                src={backdrop!}
                alt=""
                aria-hidden="true"
                decoding="async"
                referrerPolicy="no-referrer"
                onError={() => setImgFailedMap((m) => ({ ...m, [current.id]: true }))}
                className="absolute inset-0 h-full w-full object-cover object-center scale-110 blur-2xl opacity-45"
              />
              {hdPoster && (
                <div className="pointer-events-none absolute right-12 lg:right-24 top-1/2 -translate-y-1/2 z-[5] hidden lg:block">
                  <img
                    src={hdPoster}
                    alt={current.title}
                    decoding="async"
                    fetchPriority="high"
                    referrerPolicy="no-referrer"
                    className="h-[420px] w-[280px] rounded-lg object-cover shadow-[0_24px_60px_rgba(0,0,0,0.85)] border border-white/15"
                  />
                </div>
              )}
            </>
          )
        ) : (
          <div className="absolute inset-0 bg-gradient-to-br from-[#2a1215] via-[#181818] to-[#141414]" />
        )}

        <div className="absolute inset-0 bg-gradient-to-r from-[#141414] via-[#141414]/65 to-transparent" />
        <div className="absolute inset-0 bg-gradient-to-t from-[#141414] via-[#141414]/25 to-black/40" />

        <div className="relative z-10 mx-auto w-full max-w-[1440px] px-6 lg:px-12 flex items-end justify-between gap-8">
          <div className="max-w-2xl space-y-4">
            <div className="flex flex-wrap items-center gap-2 text-xs font-medium text-zinc-200 tabular-nums">
              <span className="font-semibold text-[#e50914]">Featured Now</span>
              {current.releaseYear && (
                <>
                  <span aria-hidden="true">·</span>
                  <span>{current.releaseYear}</span>
                </>
              )}
              {current.runtimeMinutes && (
                <>
                  <span aria-hidden="true">·</span>
                  <span>{current.runtimeMinutes} min</span>
                </>
              )}
              <span aria-hidden="true">·</span>
              <span>{getLanguageLabel(current.language)}</span>
              {current.subtitleLanguages && current.subtitleLanguages.length > 0 && (
                <>
                  <span aria-hidden="true">·</span>
                  <span>Subtitles</span>
                </>
              )}
              {current.genres.length > 0 && (
                <>
                  <span aria-hidden="true">·</span>
                  <span className="text-zinc-300">{current.genres.join(', ')}</span>
                </>
              )}
            </div>

            <h1 className="font-display text-4xl lg:text-6xl font-extrabold tracking-tight text-white text-balance drop-shadow-lg">
              {current.title}
            </h1>

            <p className="text-sm lg:text-base text-zinc-200 line-clamp-3 leading-relaxed max-w-xl">
              {current.overview}
            </p>

            <div className="flex flex-wrap items-center gap-3 pt-2">
              {current.availability.playable && (
                <button
                  type="button"
                  onClick={() => onPlay(current)}
                  className="inline-flex items-center gap-2 rounded-md bg-white px-6 py-2.5 text-sm font-bold text-black hover:bg-white/85 transition-colors whitespace-nowrap shadow-lg"
                >
                  <Play className="h-5 w-5 fill-current" aria-hidden="true" />
                  Watch Now
                </button>
              )}
              <button
                type="button"
                onClick={() => onMoreInfo(current)}
                className="inline-flex items-center gap-2 rounded-md bg-zinc-600/75 px-6 py-2.5 text-sm font-semibold text-white hover:bg-zinc-600/95 transition-colors whitespace-nowrap backdrop-blur-sm"
              >
                <Info className="h-5 w-5" aria-hidden="true" />
                Details
              </button>
              <button
                type="button"
                onClick={() => onToggleWatchlist(current)}
                aria-label={inWatchlist ? 'Remove from My List' : 'Add to My List'}
                className="inline-flex h-10 w-10 items-center justify-center rounded-full border border-white/45 bg-[#141414]/60 text-white hover:border-white transition-colors"
              >
                {inWatchlist ? <Check className="h-4 w-4 text-emerald-400" /> : <Plus className="h-4 w-4" />}
              </button>
            </div>
          </div>

          {items.length > 1 && (
            <div className="flex items-center gap-2 shrink-0 pb-1">
              <button
                type="button"
                aria-label="Previous featured title"
                onClick={() => setIndex((prev) => (prev - 1 + items.length) % items.length)}
                className="flex h-9 w-9 items-center justify-center rounded-full border border-white/25 bg-black/50 text-white hover:bg-black/80 transition-colors"
              >
                <ChevronLeft className="h-4 w-4" />
              </button>
              <span className="text-xs font-mono text-zinc-300 tabular-nums px-1">
                {safeIndex + 1} / {items.length}
              </span>
              <button
                type="button"
                aria-label="Next featured title"
                onClick={() => setIndex((prev) => (prev + 1) % items.length)}
                className="flex h-9 w-9 items-center justify-center rounded-full border border-white/25 bg-black/50 text-white hover:bg-black/80 transition-colors"
              >
                <ChevronRight className="h-4 w-4" />
              </button>
            </div>
          )}
        </div>
      </div>
    </section>
  );
};
