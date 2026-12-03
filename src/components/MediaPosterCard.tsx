import React, { useState } from 'react';
import { Check, Film, Play, Plus } from 'lucide-react';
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
  rank?: number;
  inWatchlist?: boolean;
  onQuickPlay?: () => void;
  onToggleWatchlist?: () => void;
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
  rank,
  inWatchlist,
  onQuickPlay,
  onToggleWatchlist,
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
        className={`relative ${aspectClass} w-full overflow-hidden rounded-md bg-[#181818] transition-transform duration-200 ease-out md:group-hover:scale-[1.04] md:group-hover:z-20 shadow-md`}
      >
        <button
          type="button"
          onClick={onSelect}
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

          <div className="absolute inset-0 bg-gradient-to-t from-black/85 via-black/15 to-transparent opacity-55 group-hover:opacity-90 transition-opacity duration-200" />
        </button>

        {/* Quick hover actions (desktop) */}
        {(onQuickPlay || onToggleWatchlist) && (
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
                className="flex h-9 w-9 items-center justify-center rounded-full border border-white/40 bg-[#141414]/80 text-white hover:border-white transition-colors"
              >
                {inWatchlist ? <Check className="h-4 w-4 text-emerald-400" /> : <Plus className="h-4 w-4" />}
              </button>
            )}
          </div>
        )}

        {/* Center play ring fallback when no quick-play bar or landscape card */}
        {playable && !onQuickPlay && (
          <div className="pointer-events-none absolute inset-0 flex items-center justify-center opacity-0 group-hover:opacity-100 transition-opacity">
            <span className="flex h-11 w-11 items-center justify-center rounded-full bg-[#e50914] text-white shadow-lg">
              <Play className="h-5 w-5 fill-current ml-0.5" aria-hidden="true" />
            </span>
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

      <button
        type="button"
        onClick={onSelect}
        className="mt-2 block w-full text-left focus:outline-none"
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
              <span className="text-emerald-400">Offline</span>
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
    </div>
  );
};
