import React, { useState } from 'react';
import { Check, Film, Info, Play, Plus, Smartphone, X } from 'lucide-react';
import { upgradeHdImageUrl } from '../lib/image-utils.ts';

interface MediaPosterCardProps {
  title: string;
  subtitle: string;
  posterUrl: string | null;
  playable: boolean;
  isOfflineCached?: boolean;
  progressPercent?: number;
  remainingText?: string;
  isTestFixture?: boolean;
  variant?: 'poster' | 'landscape';
  contentKind?: 'movie' | 'series';
  rank?: number;
  inWatchlist?: boolean;
  onQuickPlay?: () => void;
  onToggleWatchlist?: () => void;
  onRemoveFromContinueWatching?: () => void;
  onSelect: () => void;
}

export const MediaPosterCard: React.FC<MediaPosterCardProps> = ({
  title,
  subtitle,
  posterUrl,
  playable,
  isOfflineCached,
  progressPercent,
  remainingText,
  isTestFixture,
  variant = 'poster',
  contentKind,
  rank,
  inWatchlist,
  onQuickPlay,
  onToggleWatchlist,
  onRemoveFromContinueWatching,
  onSelect,
}) => {
  const [imgFailed, setImgFailed] = useState(false);
  const resolvedPoster = upgradeHdImageUrl(posterUrl);

  const aspectClass = variant === 'landscape' ? 'aspect-video' : 'aspect-[2/3]';

  return (
    <div className={`group relative w-full ${rank ? 'pl-8 sm:pl-10' : ''}`}>
      {typeof rank === 'number' && (
        <svg
          viewBox="0 0 80 120"
          aria-hidden="true"
          className="pointer-events-none select-none absolute left-0 bottom-8 z-10 h-24 sm:h-28 w-12 sm:w-14 drop-shadow-[0_4px_12px_rgba(0,0,0,0.85)]"
        >
          <text
            x="50%"
            y="95%"
            textAnchor="middle"
            fill="#141414"
            stroke="#71717a"
            strokeWidth="4"
            fontFamily="Outfit, sans-serif"
            fontWeight="800"
            fontSize={rank >= 10 ? '72' : '96'}
          >
            {rank}
          </text>
        </svg>
      )}

      <div
        className={`relative ${aspectClass} w-full overflow-hidden rounded bg-[#181818] transition-transform duration-200 ease-out md:group-hover:scale-[1.04] md:group-hover:z-20 shadow-md`}
      >
        <button
          type="button"
          onClick={variant === 'landscape' && playable && onQuickPlay ? onQuickPlay : onSelect}
          aria-label={title}
          className="block h-full w-full text-left focus:outline-none focus-visible:ring-2 focus-visible:ring-white"
        >
          {resolvedPoster && !imgFailed ? (
            <img
              src={resolvedPoster}
              alt={title}
              loading="lazy"
              decoding="async"
              referrerPolicy="no-referrer"
              onError={() => setImgFailed(true)}
              className="h-full w-full object-cover"
            />
          ) : (
            <div className="flex h-full w-full flex-col items-center justify-center bg-gradient-to-br from-[#232328] to-[#141414] p-3 text-center">
              <Film className="h-7 w-7 text-zinc-500 mb-2" aria-hidden="true" />
              <span className="text-xs font-medium text-zinc-200 line-clamp-2">{title}</span>
            </div>
          )}

          <div className="absolute inset-0 bg-gradient-to-t from-black/85 via-black/15 to-transparent opacity-60 group-hover:opacity-90 transition-opacity duration-200" />
        </button>

        {/* Netflix Corner Brand N-Mark on Poster Cards */}
        {variant === 'poster' && (
          <div className="pointer-events-none absolute top-2 left-2 z-10 flex items-center gap-1">
            <svg viewBox="0 0 24 32" className="h-4 w-3 drop-shadow" aria-hidden="true">
              <path d="M2 2h4.2l11.6 19.6V2H22v28h-4.2L6.2 10.4V30H2V2z" fill="#e50914" />
            </svg>
            {contentKind === 'series' && (
              <span className="text-[9px] font-bold tracking-[0.16em] text-white/85 uppercase drop-shadow">
                SERIES
              </span>
            )}
          </div>
        )}

        {/* Offline Device Ready Indicator (clean icon badge, no pill) */}
        {isOfflineCached && (
          <div
            title="Downloaded on device"
            className={`pointer-events-none absolute top-2 ${
              variant === 'landscape' && onRemoveFromContinueWatching ? 'left-2' : 'right-2'
            } z-10 flex h-6 w-6 items-center justify-center rounded-full bg-black/75 border border-emerald-400/50 text-emerald-400`}
          >
            <Smartphone className="h-3 w-3" aria-hidden="true" />
          </div>
        )}

        {/* Continue Watching Dismiss Button */}
        {variant === 'landscape' && onRemoveFromContinueWatching && (
          <button
            type="button"
            onClick={(e) => {
              e.stopPropagation();
              onRemoveFromContinueWatching();
            }}
            aria-label={`Remove ${title} from Continue Watching`}
            title="Remove from Continue Watching"
            className="absolute top-2 right-2 z-20 flex h-7 w-7 items-center justify-center rounded-full bg-black/75 border border-white/25 text-zinc-200 hover:bg-[#e50914] hover:border-[#e50914] hover:text-white transition-colors"
          >
            <X className="h-3.5 w-3.5" aria-hidden="true" />
          </button>
        )}

        {/* Landscape Continue Watching Centered Play Ring */}
        {variant === 'landscape' && playable && (
          <div className="pointer-events-none absolute inset-0 flex items-center justify-center">
            <span className="flex h-12 w-12 items-center justify-center rounded-full border-2 border-white/85 bg-black/60 text-white shadow-lg group-hover:scale-105 transition-transform">
              <Play className="h-5 w-5 fill-current ml-0.5" aria-hidden="true" />
            </span>
          </div>
        )}

        {/* Quick hover actions (desktop poster cards) */}
        {variant === 'poster' && (onQuickPlay || onToggleWatchlist) && (
          <div className="hidden md:flex items-center gap-1.5 absolute bottom-3 left-3 right-3 z-20 opacity-0 group-hover:opacity-100 transition-opacity duration-200">
            {playable && onQuickPlay && (
              <button
                type="button"
                onClick={(e) => {
                  e.stopPropagation();
                  onQuickPlay();
                }}
                aria-label={`Play ${title}`}
                className="flex h-9 w-9 items-center justify-center rounded-full bg-white text-black hover:bg-white/90 shadow-lg transition-transform active:scale-95"
              >
                <Play className="h-4 w-4 fill-current ml-0.5" aria-hidden="true" />
              </button>
            )}
            {onToggleWatchlist && (
              <button
                type="button"
                onClick={(e) => {
                  e.stopPropagation();
                  onToggleWatchlist();
                }}
                aria-label={inWatchlist ? `Remove ${title} from My List` : `Add ${title} to My List`}
                className="flex h-9 w-9 items-center justify-center rounded-full border border-white/40 bg-[#141414]/85 text-white hover:border-white transition-colors"
              >
                {inWatchlist ? <Check className="h-4 w-4 text-emerald-400" /> : <Plus className="h-4 w-4" />}
              </button>
            )}
            <button
              type="button"
              onClick={(e) => {
                e.stopPropagation();
                onSelect();
              }}
              aria-label={`Details for ${title}`}
              className="ml-auto flex h-9 w-9 items-center justify-center rounded-full border border-white/40 bg-[#141414]/85 text-white hover:border-white transition-colors"
            >
              <Info className="h-4 w-4" />
            </button>
          </div>
        )}

        {/* Progress Track (Netflix Red) */}
        {typeof progressPercent === 'number' && progressPercent > 0 && (
          <div className="absolute bottom-0 left-0 right-0 h-1 bg-white/25 z-20">
            <div
              className="h-full bg-[#e50914]"
              style={{ width: `${Math.min(100, Math.max(3, progressPercent))}%` }}
            />
          </div>
        )}
      </div>

      {/* Footer Info Row */}
      <div className="mt-1.5 flex items-start justify-between gap-2">
        <button
          type="button"
          onClick={onSelect}
          className="min-w-0 flex-1 text-left focus:outline-none py-0.5"
        >
          <h3 className="text-xs sm:text-sm font-medium text-zinc-100 group-hover:text-white truncate">
            {title}
          </h3>
          <div className="flex items-center gap-1.5 text-[11px] sm:text-xs text-[#b3b3b3] truncate tabular-nums">
            <span className="truncate">{subtitle}</span>
            {!playable && (
              <>
                <span aria-hidden="true">·</span>
                <span className="text-zinc-500">Metadata</span>
              </>
            )}
            {isOfflineCached && (
              <>
                <span aria-hidden="true">·</span>
                <span className="text-emerald-400">Saved</span>
              </>
            )}
            {remainingText && (
              <>
                <span aria-hidden="true">·</span>
                <span>{remainingText}</span>
              </>
            )}
            {isTestFixture && (
              <>
                <span aria-hidden="true">·</span>
                <span className="text-zinc-500">Fixture</span>
              </>
            )}
          </div>
        </button>

        {variant === 'landscape' && (
          <button
            type="button"
            onClick={onSelect}
            aria-label={`Details for ${title}`}
            className="flex h-9 w-9 shrink-0 items-center justify-center rounded-full text-zinc-400 hover:bg-white/10 hover:text-white transition-colors"
          >
            <Info className="h-4 w-4" aria-hidden="true" />
          </button>
        )}
      </div>
    </div>
  );
};
