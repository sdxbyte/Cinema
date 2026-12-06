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

const CinemaBrandNMark: React.FC<{ label: string }> = ({ label }) => (
  <span className="inline-flex items-center gap-1.5 select-none">
    <svg viewBox="0 0 24 32" className="h-4 w-3 shrink-0" aria-hidden="true">
      <path d="M2 2h4.2l11.6 19.6V2H22v28h-4.2L6.2 10.4V30H2V2z" fill="#e50914" />
    </svg>
    <span className="text-[11px] font-bold tracking-[0.26em] text-zinc-200 uppercase">
      {label}
    </span>
  </span>
);

export const HeroBillboard: React.FC<HeroBillboardProps> = ({
  items,
  watchlistKeys,
  onPlay,
  onMoreInfo,
  onToggleWatchlist,
}) => {
  const [index, setIndex] = useState(0);
  const [imgFailedMap, setImgFailedMap] = useState<Record<string, boolean>>({});
  const [pausedAutoRotate, setPausedAutoRotate] = useState(false);
  const touchStartRef = React.useRef<{ x: number; y: number } | null>(null);

  React.useEffect(() => {
    if (items.length <= 1 || pausedAutoRotate) return;
    const timer = window.setInterval(() => {
      setIndex((prev) => (prev + 1) % items.length);
    }, 8000);
    return () => window.clearInterval(timer);
  }, [items.length, pausedAutoRotate]);

  if (items.length === 0) return null;
  const safeIndex = index % items.length;
  const current = items[safeIndex];
  const inWatchlist = watchlistKeys.has(`movie:${current.id}`);
  const hdPoster = upgradeHdImageUrl(current.posterUrl);
  const hdBackdrop = upgradeHdImageUrl(current.backdropUrl);
  const backdrop = hdBackdrop || hdPoster;
  const isDistinctLandscape = Boolean(hdBackdrop && hdPoster && hdBackdrop !== hdPoster);
  const showBackdrop = Boolean(backdrop && !imgFailedMap[current.id]);
  const hasSubtitles = Boolean(current.subtitleLanguages && current.subtitleLanguages.length > 0);
  const subtitleHint = hasSubtitles
    ? `${current.subtitleLanguages!
        .slice(0, 2)
        .map((c) => getLanguageLabel(c))
        .join('/')} Subtitles`
    : null;

  const handleTouchStart = (e: React.TouchEvent) => {
    setPausedAutoRotate(true);
    if (items.length <= 1 || e.touches.length !== 1) return;
    touchStartRef.current = { x: e.touches[0].clientX, y: e.touches[0].clientY };
  };

  const handleTouchEnd = (e: React.TouchEvent) => {
    setPausedAutoRotate(false);
    if (!touchStartRef.current || items.length <= 1 || e.changedTouches.length === 0) return;
    const dx = e.changedTouches[0].clientX - touchStartRef.current.x;
    const dy = e.changedTouches[0].clientY - touchStartRef.current.y;
    touchStartRef.current = null;
    if (Math.abs(dx) >= 44 && Math.abs(dx) > Math.abs(dy) * 1.25) {
      if (dx < 0) {
        setIndex((prev) => (prev + 1) % items.length);
      } else {
        setIndex((prev) => (prev - 1 + items.length) % items.length);
      }
    }
  };

  return (
    <section
      aria-label="Featured title"
      onMouseEnter={() => setPausedAutoRotate(true)}
      onMouseLeave={() => setPausedAutoRotate(false)}
      className="relative w-full overflow-hidden bg-[#141414]"
    >
      {/* Mobile Netflix App Framed Poster Hero (< md) */}
      <div className="md:hidden relative pt-2 pb-3 px-4 overflow-hidden">
        {showBackdrop && (
          <>
            <img
              src={(hdPoster || backdrop)!}
              alt=""
              aria-hidden="true"
              decoding="async"
              referrerPolicy="no-referrer"
              className="pointer-events-none absolute inset-0 h-full w-full object-cover scale-125 blur-3xl opacity-50"
            />
            <div className="pointer-events-none absolute inset-0 bg-gradient-to-b from-[#141414]/40 via-[#141414]/60 to-[#141414]" />
          </>
        )}

        <div className="relative z-10 mx-auto w-full max-w-[330px]">
          <div
            onTouchStart={handleTouchStart}
            onTouchEnd={handleTouchEnd}
            className="relative aspect-[3/4] w-full overflow-hidden rounded-xl border border-white/20 bg-[#181818] flex flex-col justify-end shadow-[0_28px_60px_rgba(0,0,0,0.9)]"
          >
            {showBackdrop ? (
              <img
                src={(hdPoster || backdrop)!}
                alt={current.title}
                decoding="async"
                fetchPriority="high"
                referrerPolicy="no-referrer"
                onError={() => setImgFailedMap((m) => ({ ...m, [current.id]: true }))}
                onClick={() => onMoreInfo(current)}
                className="absolute inset-0 h-full w-full object-cover object-top cursor-pointer"
              />
            ) : (
              <div
                onClick={() => onMoreInfo(current)}
                className="absolute inset-0 bg-gradient-to-br from-[#2a1215] via-[#181818] to-[#141414] cursor-pointer"
              />
            )}
            <div className="pointer-events-none absolute inset-0 bg-gradient-to-t from-black via-black/45 to-transparent" />

            {items.length > 1 && (
              <div className="absolute top-2.5 left-2.5 right-2.5 z-20 flex items-center justify-between">
                <button
                  type="button"
                  aria-label="Previous featured title"
                  onClick={() => setIndex((prev) => (prev - 1 + items.length) % items.length)}
                  className="flex h-11 w-11 items-center justify-center rounded-full bg-black/50 text-white active:scale-90 transition-transform"
                >
                  <ChevronLeft className="h-5 w-5" />
                </button>
                <div className="flex items-center gap-1.5 rounded-full bg-black/45 px-2.5 py-1 backdrop-blur-sm">
                  {items.map((item, i) => (
                    <span
                      key={item.id}
                      className={`h-1.5 rounded-full transition-all duration-200 ${
                        i === safeIndex ? 'w-4 bg-[#e50914]' : 'w-1.5 bg-white/40'
                      }`}
                    />
                  ))}
                </div>
                <button
                  type="button"
                  aria-label="Next featured title"
                  onClick={() => setIndex((prev) => (prev + 1) % items.length)}
                  className="flex h-11 w-11 items-center justify-center rounded-full bg-black/50 text-white active:scale-90 transition-transform"
                >
                  <ChevronRight className="h-5 w-5" />
                </button>
              </div>
            )}

            <div className="relative z-10 p-4 text-center space-y-2">
              <CinemaBrandNMark label="Featured Now" />

              <h1
                onClick={() => onMoreInfo(current)}
                className="font-display text-2xl font-extrabold tracking-tight text-white text-balance drop-shadow-md leading-tight cursor-pointer"
              >
                {current.title}
              </h1>

              <div className="flex flex-wrap items-center justify-center gap-x-1.5 gap-y-0.5 text-[11px] font-medium text-zinc-200 tabular-nums">
                {current.genres.slice(0, 2).map((g, i) => (
                  <React.Fragment key={g}>
                    {i > 0 && <span aria-hidden="true" className="text-zinc-400">·</span>}
                    <span>{g}</span>
                  </React.Fragment>
                ))}
                {current.genres.length > 0 && current.releaseYear && (
                  <span aria-hidden="true" className="text-zinc-400">·</span>
                )}
                {current.releaseYear && <span>{current.releaseYear}</span>}
                <span aria-hidden="true" className="text-zinc-400">·</span>
                <span>{getLanguageLabel(current.language)}</span>
                {subtitleHint && (
                  <>
                    <span aria-hidden="true" className="text-zinc-400">·</span>
                    <span>{subtitleHint}</span>
                  </>
                )}
              </div>

              <div className="flex items-center gap-2 pt-1.5">
                {current.availability.playable ? (
                  <button
                    type="button"
                    onClick={() => onPlay(current)}
                    className="flex-1 flex min-h-[44px] items-center justify-center gap-1.5 rounded bg-white px-3 py-2 text-sm font-bold text-black shadow-lg active:scale-95 transition-transform focus-visible:ring-2 focus-visible:ring-[#e50914] focus-visible:outline-none"
                  >
                    <Play className="h-4 w-4 fill-current" aria-hidden="true" />
                    <span>Play</span>
                  </button>
                ) : (
                  <button
                    type="button"
                    onClick={() => onMoreInfo(current)}
                    className="flex-1 flex min-h-[44px] items-center justify-center gap-1.5 rounded bg-white px-3 py-2 text-sm font-bold text-black shadow-lg focus-visible:ring-2 focus-visible:ring-[#e50914] focus-visible:outline-none"
                  >
                    <span>Open</span>
                  </button>
                )}

                <button
                  type="button"
                  onClick={() => onToggleWatchlist(current)}
                  className="flex-1 flex min-h-[44px] items-center justify-center gap-1.5 rounded bg-zinc-700/85 px-3 py-2 text-sm font-semibold text-white backdrop-blur-sm active:scale-95 transition-transform focus-visible:ring-2 focus-visible:ring-white focus-visible:outline-none"
                >
                  {inWatchlist ? (
                    <Check className="h-4 w-4 text-emerald-400" aria-hidden="true" />
                  ) : (
                    <Plus className="h-4 w-4" aria-hidden="true" />
                  )}
                  <span>My List</span>
                </button>

                <button
                  type="button"
                  onClick={() => onMoreInfo(current)}
                  aria-label="Details"
                  className="flex min-h-[44px] min-w-[44px] items-center justify-center rounded bg-zinc-700/85 text-white backdrop-blur-sm active:scale-95 transition-transform focus-visible:ring-2 focus-visible:ring-white focus-visible:outline-none"
                >
                  <Info className="h-4 w-4" />
                </button>
              </div>
            </div>
          </div>
        </div>
      </div>

      {/* Desktop Edge-to-Edge Netflix Billboard (>= md) */}
      <div className="hidden md:flex relative min-h-[540px] lg:min-h-[620px] items-end pb-14 pt-24">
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
                    className="h-[430px] w-[286px] rounded-md object-cover shadow-[0_24px_60px_rgba(0,0,0,0.85)] border border-white/15"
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
          <div className="max-w-2xl space-y-3.5">
            <CinemaBrandNMark label="Featured Now" />

            <h1 className="font-display text-4xl lg:text-6xl font-extrabold tracking-tight text-white text-balance drop-shadow-lg leading-[1.06]">
              {current.title}
            </h1>

            <div className="flex flex-wrap items-center gap-2 text-xs font-medium text-zinc-200 tabular-nums">
              {current.releaseYear && <span className="font-semibold text-white">{current.releaseYear}</span>}
              {current.runtimeMinutes && (
                <>
                  <span aria-hidden="true" className="text-zinc-500">·</span>
                  <span>{current.runtimeMinutes} min</span>
                </>
              )}
              <span aria-hidden="true" className="text-zinc-500">·</span>
              <span>{getLanguageLabel(current.language)}</span>
              {subtitleHint && (
                <>
                  <span aria-hidden="true" className="text-zinc-500">·</span>
                  <span>{subtitleHint}</span>
                </>
              )}
              {current.genres.length > 0 && (
                <>
                  <span aria-hidden="true" className="text-zinc-500">·</span>
                  <span className="text-zinc-300">{current.genres.slice(0, 3).join(' · ')}</span>
                </>
              )}
              <span className="border border-white/35 px-1 py-0.5 text-[10px] font-mono leading-none text-zinc-200">
                HD
              </span>
            </div>

            <p className="text-sm lg:text-base text-zinc-200 line-clamp-3 leading-relaxed max-w-xl">
              {current.overview}
            </p>

            <div className="flex flex-wrap items-center gap-3 pt-2">
              {current.availability.playable && (
                <button
                  type="button"
                  onClick={() => onPlay(current)}
                  className="inline-flex min-h-[44px] items-center gap-2 rounded bg-white px-7 py-2.5 text-sm font-bold text-black hover:bg-white/85 transition-colors whitespace-nowrap shadow-lg focus-visible:ring-2 focus-visible:ring-[#e50914] focus-visible:outline-none"
                >
                  <Play className="h-5 w-5 fill-current" aria-hidden="true" />
                  Play
                </button>
              )}
              <button
                type="button"
                onClick={() => onMoreInfo(current)}
                className="inline-flex min-h-[44px] items-center gap-2 rounded bg-zinc-600/75 px-6 py-2.5 text-sm font-semibold text-white hover:bg-zinc-600/95 transition-colors whitespace-nowrap backdrop-blur-sm focus-visible:ring-2 focus-visible:ring-white focus-visible:outline-none"
              >
                <Info className="h-5 w-5" aria-hidden="true" />
                Details
              </button>
              <button
                type="button"
                onClick={() => onToggleWatchlist(current)}
                aria-label={inWatchlist ? 'Remove from My List' : 'Add to My List'}
                className="inline-flex h-11 w-11 items-center justify-center rounded-full border border-white/45 bg-[#141414]/60 text-white hover:border-white transition-colors focus-visible:ring-2 focus-visible:ring-white focus-visible:outline-none"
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
                className="flex h-10 w-10 items-center justify-center rounded-full border border-white/25 bg-black/50 text-white hover:bg-black/80 transition-colors"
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
                className="flex h-10 w-10 items-center justify-center rounded-full border border-white/25 bg-black/50 text-white hover:bg-black/80 transition-colors"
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
