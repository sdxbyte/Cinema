import React, { useState } from 'react';
import { Bookmark, Check, Download, Heart, Play, RotateCcw, ShieldAlert, X } from 'lucide-react';
import type { EpisodeItem, MovieItem, SeriesItem, WatchProgressRecord } from '../../packages/shared/src/types.ts';
import type { OfflineDownloadEntry } from '../lib/offline-downloads.ts';

interface DetailModalProps {
  movie?: MovieItem | null;
  series?: SeriesItem | null;
  progressMap: Map<string, WatchProgressRecord>;
  watchlistKeys: Set<string>;
  favoriteKeys: Set<string>;
  offlineEntries: OfflineDownloadEntry[];
  onClose: () => void;
  onPlay: (contentType: 'movie' | 'episode', contentId: string, startAtZero?: boolean) => void;
  onPlayOffline: (assetId: string, contentType: 'movie' | 'episode', contentId: string, title: string) => void;
  onDownload: (contentType: 'movie' | 'episode', contentId: string, title: string, posterUrl: string | null) => void;
  onToggleWatchlist: (contentType: 'movie' | 'series', contentId: string) => void;
  onToggleFavorite: (contentType: 'movie' | 'series', contentId: string) => void;
}

function formatBytes(bytes: number): string {
  if (!bytes) return '0 B';
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

export const DetailModal: React.FC<DetailModalProps> = ({
  movie,
  series,
  progressMap,
  watchlistKeys,
  favoriteKeys,
  offlineEntries,
  onClose,
  onPlay,
  onPlayOffline,
  onDownload,
  onToggleWatchlist,
  onToggleFavorite,
}) => {
  const [selectedSeasonIdx, setSelectedSeasonIdx] = useState(0);

  if (!movie && !series) return null;

  const isMovie = Boolean(movie);
  const title = movie?.title || series?.title || '';
  const overview = movie?.overview || series?.overview || '';
  const backdropUrl = movie?.backdropUrl || series?.backdropUrl || movie?.posterUrl || series?.posterUrl || null;
  const posterUrl = movie?.posterUrl || series?.posterUrl || null;
  const year = movie?.releaseYear ?? series?.firstAirYear ?? null;
  const rating = movie?.rating ?? series?.rating ?? null;
  const genres = movie?.genres || series?.genres || [];
  const cast = movie?.cast || series?.cast || [];
  const contentType: 'movie' | 'series' = isMovie ? 'movie' : 'series';
  const contentId = (movie?.id || series?.id)!;
  const inWatchlist = watchlistKeys.has(`${contentType}:${contentId}`);
  const inFavorites = favoriteKeys.has(`${contentType}:${contentId}`);

  const movieProgress = movie ? progressMap.get(`movie:${movie.id}`) : undefined;
  const movieOffline = movie
    ? offlineEntries.find((d) => d.contentType === 'movie' && d.contentId === movie.id && d.status === 'completed')
    : undefined;

  const currentSeason = series?.seasons[selectedSeasonIdx] || series?.seasons[0] || null;

  const renderEpisodeRow = (ep: EpisodeItem) => {
    const epProg = progressMap.get(`episode:${ep.id}`);
    const epOffline = offlineEntries.find(
      (d) => d.contentType === 'episode' && d.contentId === ep.id && d.status === 'completed',
    );
    const pct =
      epProg && epProg.durationSeconds > 0
        ? Math.round((epProg.positionSeconds / epProg.durationSeconds) * 100)
        : 0;

    return (
      <div
        key={ep.id}
        className="flex flex-col sm:flex-row sm:items-center justify-between gap-4 border-b border-white/[0.06] py-4 last:border-b-0"
      >
        <div className="min-w-0 space-y-1">
          <div className="flex items-center gap-2 text-sm font-medium text-white">
            <span className="font-mono text-xs text-zinc-400 tabular-nums">
              E{String(ep.episodeNumber).padStart(2, '0')}
            </span>
            <span className="truncate">{ep.title}</span>
          </div>
          <p className="text-xs text-zinc-400 line-clamp-2 leading-relaxed">{ep.overview}</p>
          <div className="flex items-center gap-2 text-xs text-zinc-500 tabular-nums">
            {ep.runtimeMinutes && <span>{ep.runtimeMinutes} min</span>}
            {pct > 0 && !epProg?.completed && (
              <>
                <span aria-hidden="true">·</span>
                <span className="text-rose-400">{pct}% watched</span>
              </>
            )}
            {epOffline && (
              <>
                <span aria-hidden="true">·</span>
                <span className="text-emerald-400">Available offline</span>
              </>
            )}
          </div>
        </div>

        <div className="flex items-center gap-2 shrink-0">
          {epOffline ? (
            <button
              type="button"
              onClick={() => onPlayOffline(epOffline.assetId, 'episode', ep.id, `${series!.title} · ${ep.title}`)}
              className="inline-flex items-center gap-1.5 rounded-lg bg-emerald-600 px-3 py-2 text-xs font-medium text-white hover:bg-emerald-500 whitespace-nowrap"
            >
              <Play className="h-3.5 w-3.5 fill-current" />
              Play Offline
            </button>
          ) : ep.availability.playable ? (
            <button
              type="button"
              onClick={() => onPlay('episode', ep.id, false)}
              className="inline-flex items-center gap-1.5 rounded-lg bg-rose-600 px-3 py-2 text-xs font-medium text-white hover:bg-rose-500 whitespace-nowrap"
            >
              <Play className="h-3.5 w-3.5 fill-current" />
              {epProg && !epProg.completed && epProg.positionSeconds > 0 ? 'Resume' : 'Play'}
            </button>
          ) : (
            <span className="text-xs text-zinc-500">Metadata Only</span>
          )}

          {ep.availability.downloadable && !epOffline && (
            <button
              type="button"
              onClick={() =>
                onDownload(
                  'episode',
                  ep.id,
                  `${series!.title} · S${ep.seasonNumber}E${ep.episodeNumber} — ${ep.title}`,
                  series!.posterUrl,
                )
              }
              aria-label={`Download ${ep.title}`}
              className="inline-flex items-center gap-1.5 rounded-lg border border-white/15 bg-white/5 px-3 py-2 text-xs font-medium text-zinc-200 hover:bg-white/10 whitespace-nowrap"
            >
              <Download className="h-3.5 w-3.5" />
              Save
            </button>
          )}
        </div>
      </div>
    );
  };

  return (
    <div
      role="dialog"
      aria-modal="true"
      aria-label={title}
      className="fixed inset-0 z-50 overflow-y-auto bg-black/80 backdrop-blur-sm p-4 sm:p-8 flex items-start justify-center"
      onClick={(e) => {
        if (e.target === e.currentTarget) onClose();
      }}
    >
      <div className="relative w-full max-w-4xl overflow-hidden rounded-2xl border border-white/10 bg-[#111319] shadow-2xl my-auto">
        {/* Hero Backdrop */}
        <div className="relative h-64 sm:h-80 w-full bg-[#08090c]">
          {backdropUrl && (
            <img
              src={backdropUrl}
              alt={title}
              referrerPolicy="no-referrer"
              className="h-full w-full object-cover opacity-75"
            />
          )}
          <div className="absolute inset-0 bg-gradient-to-t from-[#111319] via-[#111319]/40 to-transparent" />
          <button
            type="button"
            onClick={onClose}
            aria-label="Close details"
            className="absolute top-4 right-4 flex h-10 w-10 items-center justify-center rounded-full bg-black/70 text-white hover:bg-black transition-colors"
          >
            <X className="h-5 w-5" />
          </button>
        </div>

        {/* Content Body */}
        <div className="relative -mt-20 px-6 pb-8 sm:px-8 space-y-6">
          <div className="flex flex-col sm:flex-row gap-6 items-start">
            {posterUrl && (
              <img
                src={posterUrl}
                alt={title}
                referrerPolicy="no-referrer"
                className="hidden sm:block w-36 aspect-[3/4] rounded-xl border border-white/15 object-cover shadow-xl shrink-0"
              />
            )}

            <div className="flex-1 min-w-0 space-y-3 pt-2">
              <h2 className="font-display text-2xl sm:text-3xl font-bold tracking-tight text-white">
                {title}
              </h2>

              {/* Unboxed Zero-Pill Metadata */}
              <div className="flex flex-wrap items-center gap-2 text-xs text-zinc-400 tabular-nums">
                {year && <span>{year}</span>}
                {movie?.runtimeMinutes && (
                  <>
                    <span aria-hidden="true">·</span>
                    <span>{movie.runtimeMinutes} min</span>
                  </>
                )}
                {series && (
                  <>
                    <span aria-hidden="true">·</span>
                    <span>{series.seasons.length} Season{series.seasons.length === 1 ? '' : 's'}</span>
                  </>
                )}
                {rating && (
                  <>
                    <span aria-hidden="true">·</span>
                    <span>Rating {rating.toFixed(1)}</span>
                  </>
                )}
                {genres.length > 0 && (
                  <>
                    <span aria-hidden="true">·</span>
                    <span>{genres.join(', ')}</span>
                  </>
                )}
              </div>

              <p className="text-sm text-zinc-300 leading-relaxed max-w-2xl">{overview}</p>

              {cast.length > 0 && (
                <p className="text-xs text-zinc-400">
                  <span className="text-zinc-500">Cast: </span>
                  {cast.map((c) => `${c.name} (${c.character})`).join(' · ')}
                </p>
              )}

              {/* Primary Actions */}
              <div className="pt-2 flex flex-wrap items-center gap-3">
                {movie && (
                  <>
                    {movieOffline && (
                      <button
                        type="button"
                        onClick={() => onPlayOffline(movieOffline.assetId, 'movie', movie.id, movie.title)}
                        className="inline-flex items-center gap-2 rounded-lg bg-emerald-600 px-5 py-2.5 text-sm font-semibold text-white hover:bg-emerald-500 transition-colors whitespace-nowrap"
                      >
                        <Play className="h-4 w-4 fill-current" />
                        Play Offline
                      </button>
                    )}

                    {movie.availability.playable ? (
                      <>
                        <button
                          type="button"
                          onClick={() => onPlay('movie', movie.id, false)}
                          className="inline-flex items-center gap-2 rounded-lg bg-rose-600 px-5 py-2.5 text-sm font-semibold text-white hover:bg-rose-500 transition-colors whitespace-nowrap"
                        >
                          <Play className="h-4 w-4 fill-current" />
                          {movieProgress && !movieProgress.completed && movieProgress.positionSeconds > 0
                            ? 'Resume'
                            : 'Play'}
                        </button>

                        {movieProgress && movieProgress.positionSeconds > 0 && (
                          <button
                            type="button"
                            onClick={() => onPlay('movie', movie.id, true)}
                            className="inline-flex items-center gap-1.5 rounded-lg border border-white/15 bg-white/5 px-4 py-2.5 text-sm font-medium text-zinc-200 hover:bg-white/10 whitespace-nowrap"
                          >
                            <RotateCcw className="h-4 w-4" />
                            Restart
                          </button>
                        )}
                      </>
                    ) : (
                      <div className="inline-flex items-center gap-2 rounded-lg border border-amber-500/30 bg-amber-500/10 px-4 py-2 text-xs text-amber-200">
                        <ShieldAlert className="h-4 w-4 text-amber-400 shrink-0" />
                        <span>Metadata only — no authorized stream attached</span>
                      </div>
                    )}

                    {movie.availability.downloadable && !movieOffline && (
                      <button
                        type="button"
                        onClick={() => onDownload('movie', movie.id, movie.title, movie.posterUrl)}
                        className="inline-flex items-center gap-2 rounded-lg border border-white/15 bg-white/5 px-4 py-2.5 text-sm font-medium text-white hover:bg-white/10 whitespace-nowrap"
                      >
                        <Download className="h-4 w-4" />
                        Download ({formatBytes(movie.availability.maxFileSizeBytes)})
                      </button>
                    )}
                  </>
                )}

                <button
                  type="button"
                  onClick={() => onToggleWatchlist(contentType, contentId)}
                  className="inline-flex items-center gap-2 rounded-lg border border-white/15 bg-white/5 px-4 py-2.5 text-sm font-medium text-zinc-200 hover:bg-white/10 whitespace-nowrap"
                >
                  {inWatchlist ? <Check className="h-4 w-4 text-emerald-400" /> : <Bookmark className="h-4 w-4" />}
                  {inWatchlist ? 'In Watchlist' : 'Watchlist'}
                </button>

                <button
                  type="button"
                  onClick={() => onToggleFavorite(contentType, contentId)}
                  aria-label={inFavorites ? 'Remove from favorites' : 'Add to favorites'}
                  className="inline-flex items-center gap-2 rounded-lg border border-white/15 bg-white/5 px-3.5 py-2.5 text-sm font-medium text-zinc-200 hover:bg-white/10 whitespace-nowrap"
                >
                  <Heart className={`h-4 w-4 ${inFavorites ? 'fill-rose-500 text-rose-500' : ''}`} />
                </button>
              </div>

              {movie?.availability.attributionText && (
                <p className="text-xs text-zinc-500 pt-1">
                  Rights: {movie.availability.attributionText}
                  {movie.availability.qualities.length > 0 ? ` · ${movie.availability.qualities.join(', ')}` : ''}
                </p>
              )}
            </div>
          </div>

          {/* Series Seasons & Episodes */}
          {series && series.seasons.length > 0 && (
            <div className="border-t border-white/[0.08] pt-6 space-y-4">
              <div className="flex items-center justify-between gap-4 flex-wrap">
                <h3 className="font-display text-lg font-semibold text-white">Episodes</h3>
                <div className="flex items-center gap-1 rounded-lg bg-black/40 p-1 border border-white/[0.06]">
                  {series.seasons.map((sea, idx) => (
                    <button
                      key={sea.id}
                      type="button"
                      onClick={() => setSelectedSeasonIdx(idx)}
                      className={`rounded-md px-3 py-1.5 text-xs font-medium transition-colors whitespace-nowrap ${
                        selectedSeasonIdx === idx ? 'bg-white/12 text-white' : 'text-zinc-400 hover:text-white'
                      }`}
                    >
                      Season {sea.seasonNumber}
                    </button>
                  ))}
                </div>
              </div>

              <div>{currentSeason?.episodes.map(renderEpisodeRow)}</div>
            </div>
          )}
        </div>
      </div>
    </div>
  );
};
