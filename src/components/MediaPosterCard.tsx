import React, { useState } from 'react';
import { Film, Play } from 'lucide-react';

interface MediaPosterCardProps {
  title: string;
  subtitle: string;
  posterUrl: string | null;
  playable: boolean;
  isOfflineCached?: boolean;
  progressPercent?: number;
  remainingText?: string;
  isTestFixture?: boolean;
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
  onSelect,
}) => {
  const [imgFailed, setImgFailed] = useState(false);

  return (
    <button
      type="button"
      onClick={onSelect}
      className="group text-left focus:outline-none focus-visible:ring-2 focus-visible:ring-rose-500 rounded-xl w-full"
    >
      <div className="relative aspect-[3/4] w-full overflow-hidden rounded-xl border border-white/[0.08] bg-[#141720]">
        {posterUrl && !imgFailed ? (
          <img
            src={posterUrl}
            alt={title}
            loading="lazy"
            referrerPolicy="no-referrer"
            onError={() => setImgFailed(true)}
            className="h-full w-full object-cover transition-transform duration-300 group-hover:scale-[1.03]"
          />
        ) : (
          <div className="flex h-full w-full flex-col items-center justify-center bg-gradient-to-br from-[#191d28] to-[#0c0e14] p-4 text-center">
            <Film className="h-8 w-8 text-zinc-500 mb-2" aria-hidden="true" />
            <span className="text-xs font-medium text-zinc-300 line-clamp-2">{title}</span>
          </div>
        )}

        <div className="absolute inset-0 bg-gradient-to-t from-black/80 via-black/15 to-transparent opacity-60 group-hover:opacity-90 transition-opacity" />

        {playable && (
          <div className="absolute inset-0 flex items-center justify-center opacity-0 group-hover:opacity-100 transition-opacity">
            <span className="flex h-11 w-11 items-center justify-center rounded-full bg-rose-600/95 text-white shadow-lg">
              <Play className="h-5 w-5 fill-current ml-0.5" aria-hidden="true" />
            </span>
          </div>
        )}

        {typeof progressPercent === 'number' && progressPercent > 0 && (
          <div className="absolute bottom-0 left-0 right-0 h-1 bg-white/20">
            <div
              className="h-full bg-rose-500"
              style={{ width: `${Math.min(100, Math.max(2, progressPercent))}%` }}
            />
          </div>
        )}
      </div>

      <div className="mt-2.5 space-y-0.5">
        <h3 className="text-sm font-medium text-zinc-100 group-hover:text-white truncate">{title}</h3>
        <div className="flex items-center gap-1.5 text-xs text-zinc-400 truncate tabular-nums">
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
      </div>
    </button>
  );
};
