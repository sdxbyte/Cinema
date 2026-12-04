import React, { useEffect, useState } from 'react';
import {
  ArrowLeft,
  Bookmark,
  Check,
  Download,
  Heart,
  Pause,
  Play,
  RefreshCw,
  RotateCcw,
  Send,
  Share2,
  ShieldAlert,
  Subtitles,
  Trash2,
  X,
} from 'lucide-react';
import type {
  EpisodeItem,
  MovieItem,
  RecommendationRecord,
  SeriesItem,
  SubtitleTrack,
  WatchProgressRecord,
} from '../../packages/shared/src/types.ts';
import { getLanguageLabel } from '../../services/metadata/src/language-utils.ts';
import { cinemaApi } from '../lib/api.ts';
import { upgradeHdImageUrl } from '../lib/image-utils.ts';
import type { OfflineDownloadEntry } from '../lib/offline-downloads.ts';

interface DetailModalProps {
  movie?: MovieItem | null;
  series?: SeriesItem | null;
  relatedMovies?: MovieItem[];
  relatedSeries?: SeriesItem[];
  progressMap: Map<string, WatchProgressRecord>;
  watchlistKeys: Set<string>;
  favoriteKeys: Set<string>;
  offlineEntries: OfflineDownloadEntry[];
  onClose: () => void;
  onSelectMovie?: (movie: MovieItem) => void;
  onSelectSeries?: (series: SeriesItem) => void;
  onPlay: (contentType: 'movie' | 'episode', contentId: string, startAtZero?: boolean) => void;
  onPlayOffline: (assetId: string, contentType: 'movie' | 'episode', contentId: string, title: string) => void;
  onDownload: (contentType: 'movie' | 'episode', contentId: string, title: string, posterUrl: string | null) => void;
  onPauseDownload?: (assetId: string) => void;
  onResumeDownload?: (entry: OfflineDownloadEntry) => void;
  onDeleteDownload?: (assetId: string) => void;
  onToggleWatchlist: (contentType: 'movie' | 'series', contentId: string) => void;
  onToggleFavorite: (contentType: 'movie' | 'series', contentId: string) => void;
  onRecommendationCreated?: (rec: RecommendationRecord) => void;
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
  relatedMovies = [],
  relatedSeries = [],
  progressMap,
  watchlistKeys,
  favoriteKeys,
  offlineEntries,
  onClose,
  onSelectMovie,
  onSelectSeries,
  onPlay,
  onPlayOffline,
  onDownload,
  onPauseDownload,
  onResumeDownload,
  onDeleteDownload,
  onToggleWatchlist,
  onToggleFavorite,
  onRecommendationCreated,
}) => {
  const [selectedSeasonIdx, setSelectedSeasonIdx] = useState(0);
  const [shareNote, setShareNote] = useState('');
  const [shareStatus, setShareStatus] = useState<string | null>(null);
  const [sharing, setSharing] = useState(false);
  const [fetchedMovieSubs, setFetchedMovieSubs] = useState<SubtitleTrack[] | null>(null);

  useEffect(() => {
    setSelectedSeasonIdx(0);
    setFetchedMovieSubs(null);
    if (!movie) return;
    let active = true;
    cinemaApi
      .getMovieDetail(movie.id)
      .then((res) => {
        if (active) setFetchedMovieSubs(res.subtitles || []);
      })
      .catch(() => {});
    return () => {
      active = false;
    };
  }, [movie?.id, series?.id]);

  if (!movie && !series) return null;

  const isMovie = Boolean(movie);
  const title = movie?.title || series?.title || '';
  const overview = movie?.overview || series?.overview || '';
  const backdropUrl = upgradeHdImageUrl(movie?.backdropUrl || series?.backdropUrl || movie?.posterUrl || series?.posterUrl);
  const posterUrl = upgradeHdImageUrl(movie?.posterUrl || series?.posterUrl);
  const year = movie?.releaseYear ?? series?.firstAirYear ?? null;
  const rating = movie?.rating ?? series?.rating ?? null;
  const languageCode = movie?.language || series?.language || 'en';
  const genres = movie?.genres || series?.genres || [];
  const cast = movie?.cast || series?.cast || [];
  const contentType: 'movie' | 'series' = isMovie ? 'movie' : 'series';
  const contentId = (movie?.id || series?.id)!;
  const inWatchlist = watchlistKeys.has(`${contentType}:${contentId}`);
  const inFavorites = favoriteKeys.has(`${contentType}:${contentId}`);
  const movieSubtitleLabels = Array.from(
    new Set(
      fetchedMovieSubs && fetchedMovieSubs.length > 0
        ? fetchedMovieSubs.map((s) => s.label || getLanguageLabel(s.languageCode))
        : (movie?.subtitleLanguages || []).map((c) => getLanguageLabel(c)),
    ),
  );

  const movieProgress = movie ? progressMap.get(`movie:${movie.id}`) : undefined;
  const movieOfflineEntry = movie
    ? offlineEntries.find((d) => d.contentType === 'movie' && d.contentId === movie.id)
    : undefined;
  const movieOffline = movieOfflineEntry?.status === 'completed' ? movieOfflineEntry : undefined;

  const currentSeason = series?.seasons[selectedSeasonIdx] || series?.seasons[0] || null;

  const shareOrCopyUrl = async (url: string, label: string) => {
    try {
      if (typeof navigator !== 'undefined' && navigator.share) {
        await navigator.share({ title: `${title} · CINEMA`, text: label, url });
        setShareStatus('Shared');
        return;
      }
      if (typeof navigator !== 'undefined' && navigator.clipboard) {
        await navigator.clipboard.writeText(url);
        setShareStatus('Link copied');
        return;
      }
    } catch {
      // Ignore user share cancellation
    }
    setShareStatus(`Share link ready: ${url}`);
  };

  const handleQuickShare = async () => {
    const origin = typeof window !== 'undefined' && window.location.origin.startsWith('http')
      ? window.location.origin
      : 'https://cinema.app';
    const url = `${origin}/?watch=${encodeURIComponent(`${contentType}:${contentId}`)}`;
    await shareOrCopyUrl(url, `Watch ${title} on CINEMA`);
  };

  const handlePublishRecommendation = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!shareNote.trim()) return;
    setSharing(true);
    setShareStatus(null);
    try {
      const { recommendation } = await cinemaApi.createRecommendation({
        contentType,
        contentId,
        note: shareNote.trim(),
      });
      setShareNote('');
      onRecommendationCreated?.(recommendation);
      const origin = typeof window !== 'undefined' && window.location.origin.startsWith('http')
        ? window.location.origin
        : 'https://cinema.app';
      const recUrl = `${origin}/?rec=${encodeURIComponent(recommendation.shareCode)}`;
      await shareOrCopyUrl(recUrl, `${title} — "${recommendation.note}"`);
    } catch (err) {
      setShareStatus(err instanceof Error ? err.message : 'Unable to save recommendation.');
    } finally {
      setSharing(false);
    }
  };

  const renderEpisodeRow = (ep: EpisodeItem) => {
    const epProg = progressMap.get(`episode:${ep.id}`);
    const epOfflineEntry = offlineEntries.find(
      (d) => d.contentType === 'episode' && d.contentId === ep.id,
    );
    const epOffline = epOfflineEntry?.status === 'completed' ? epOfflineEntry : undefined;
    const epPct =
      epOfflineEntry && epOfflineEntry.totalBytes > 0
        ? Math.min(100, Math.round((epOfflineEntry.bytesDownloaded / epOfflineEntry.totalBytes) * 100))
        : 0;
    const pct =
      epProg && epProg.durationSeconds > 0
        ? Math.round((epProg.positionSeconds / epProg.durationSeconds) * 100)
        : 0;

    return (
      <div
        key={ep.id}
        className="flex flex-col sm:flex-row sm:items-center justify-between gap-4 border-b border-white/[0.08] py-4 last:border-b-0"
      >
        <div className="min-w-0 space-y-1">
          <div className="flex items-center gap-2.5 text-sm font-semibold text-white">
            <span className="font-mono text-xs text-[#b3b3b3] tabular-nums">
              {String(ep.episodeNumber).padStart(2, '0')}
            </span>
            <span className="truncate">{ep.title}</span>
          </div>
          <p className="text-xs text-[#b3b3b3] line-clamp-2 leading-relaxed">{ep.overview}</p>
          <div className="flex flex-wrap items-center gap-2 text-xs text-zinc-400 tabular-nums">
            {ep.runtimeMinutes && <span>{ep.runtimeMinutes} min</span>}
            {ep.subtitleLanguages && ep.subtitleLanguages.length > 0 && (
              <>
                <span aria-hidden="true">·</span>
                <span className="text-zinc-200">
                  Subtitles: {ep.subtitleLanguages.map((c) => getLanguageLabel(c)).join(', ')}
                </span>
              </>
            )}
            {pct > 0 && !epProg?.completed && (
              <>
                <span aria-hidden="true">·</span>
                <span className="text-[#e50914]">{pct}% watched</span>
              </>
            )}
            {epOffline && (
              <>
                <span aria-hidden="true">·</span>
                <span className="text-emerald-400 font-medium">Downloaded in app</span>
              </>
            )}
          </div>
        </div>

        <div className="flex items-center gap-2 shrink-0">
          {epOffline ? (
            <button
              type="button"
              onClick={() => onPlayOffline(epOffline.assetId, 'episode', ep.id, `${series!.title} · ${ep.title}`)}
              className="inline-flex min-h-[40px] items-center gap-1.5 rounded-md bg-emerald-600 px-3.5 py-2 text-xs font-semibold text-white hover:bg-emerald-500 whitespace-nowrap"
            >
              <Play className="h-3.5 w-3.5 fill-current" />
              Play Offline
            </button>
          ) : ep.availability.playable ? (
            <button
              type="button"
              onClick={() => onPlay('episode', ep.id, false)}
              className="inline-flex min-h-[40px] items-center gap-1.5 rounded-md bg-white px-3.5 py-2 text-xs font-bold text-black hover:bg-white/90 whitespace-nowrap"
            >
              <Play className="h-3.5 w-3.5 fill-current" />
              {epProg && !epProg.completed && epProg.positionSeconds > 0 ? 'Resume' : 'Play'}
            </button>
          ) : (
            <span className="text-xs text-zinc-500">Metadata Only</span>
          )}

          {ep.availability.downloadable && !epOfflineEntry && (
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
              className="inline-flex min-h-[40px] items-center gap-1.5 rounded-md border border-white/20 bg-white/5 px-3 py-2 text-xs font-medium text-zinc-200 hover:bg-white/10 whitespace-nowrap"
            >
              <Download className="h-3.5 w-3.5" />
              {ep.availability.maxFileSizeBytes > 0
                ? `Save (${formatBytes(ep.availability.maxFileSizeBytes)})`
                : 'Save'}
            </button>
          )}

          {epOfflineEntry && (epOfflineEntry.status === 'downloading' || epOfflineEntry.status === 'queued') && (
            <button
              type="button"
              onClick={() => onPauseDownload?.(epOfflineEntry.assetId)}
              aria-label={`Pause download for ${ep.title}`}
              className="inline-flex min-h-[40px] items-center gap-1.5 rounded-md border border-[#e50914]/50 bg-[#e50914]/15 px-3 py-2 text-xs font-semibold text-white tabular-nums whitespace-nowrap"
            >
              <Pause className="h-3.5 w-3.5" />
              {epPct > 0 ? `${epPct}%` : 'Saving'}
            </button>
          )}

          {epOfflineEntry && (epOfflineEntry.status === 'paused' || epOfflineEntry.status === 'failed') && (
            <button
              type="button"
              onClick={() => onResumeDownload?.(epOfflineEntry)}
              className="inline-flex min-h-[40px] items-center gap-1.5 rounded-md border border-white/20 bg-white/5 px-3 py-2 text-xs font-medium text-white hover:bg-white/10 whitespace-nowrap"
            >
              <RefreshCw className="h-3.5 w-3.5" />
              {epOfflineEntry.status === 'paused' ? 'Resume' : 'Retry'}
            </button>
          )}

          {epOfflineEntry && onDeleteDownload && (
            <button
              type="button"
              onClick={() => onDeleteDownload(epOfflineEntry.assetId)}
              aria-label={`Delete download for ${ep.title}`}
              className="inline-flex min-h-[40px] min-w-[40px] items-center justify-center rounded-md border border-white/15 bg-white/5 text-zinc-400 hover:text-[#e50914]"
            >
              <Trash2 className="h-3.5 w-3.5" />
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
      className="fixed inset-0 z-50 overflow-y-auto bg-black/80 backdrop-blur-sm sm:p-6 flex items-end sm:items-start justify-center cinema-fade-in"
      onClick={(e) => {
        if (e.target === e.currentTarget) onClose();
      }}
    >
      <div className="relative w-full max-w-4xl overflow-hidden rounded-t-2xl sm:rounded-2xl border border-white/10 bg-[#181818] shadow-2xl sm:my-auto max-h-[92vh] sm:max-h-none overflow-y-auto cinema-sheet-up sm:cinema-modal-pop">
        {/* Netflix Modal Backdrop */}
        <div className="relative h-60 sm:h-80 w-full bg-[#141414]">
          {backdropUrl && (
            <img
              src={backdropUrl}
              alt={title}
              referrerPolicy="no-referrer"
              className="h-full w-full object-cover opacity-80"
            />
          )}
          <div className="absolute inset-0 bg-gradient-to-t from-[#181818] via-[#181818]/45 to-transparent" />
          <button
            type="button"
            onClick={onClose}
            aria-label="Go back"
            className="sm:hidden absolute top-4 left-4 flex h-10 w-10 items-center justify-center rounded-full bg-[#141414]/85 text-white hover:bg-[#141414] border border-white/15 active:scale-95 transition-all"
          >
            <ArrowLeft className="h-5 w-5" />
          </button>
          <button
            type="button"
            onClick={onClose}
            aria-label="Close details"
            className="absolute top-4 right-4 flex h-10 w-10 items-center justify-center rounded-full bg-[#141414]/85 text-white hover:bg-[#141414] border border-white/15 active:scale-95 transition-all"
          >
            <X className="h-5 w-5" />
          </button>
        </div>

        {/* Content Body */}
        <div className="relative -mt-20 px-5 pb-8 sm:px-8 space-y-6">
          <div className="flex flex-col sm:flex-row gap-6 items-start">
            {posterUrl && (
              <img
                src={posterUrl}
                alt={title}
                referrerPolicy="no-referrer"
                className="hidden sm:block w-36 aspect-[2/3] rounded-md border border-white/15 object-cover shadow-2xl shrink-0"
              />
            )}

            <div className="flex-1 min-w-0 space-y-3 pt-2">
              <h2 className="font-display text-2xl sm:text-3xl font-extrabold tracking-tight text-white">
                {title}
              </h2>

              <div className="flex flex-wrap items-center gap-2 text-xs text-[#b3b3b3] tabular-nums">
                {year && <span className="font-semibold text-white">{year}</span>}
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
                <span aria-hidden="true">·</span>
                <span className="text-white">{getLanguageLabel(languageCode)}</span>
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

              {movieSubtitleLabels.length > 0 && (
                <p className="inline-flex items-center gap-1.5 text-xs text-zinc-200">
                  <Subtitles className="h-3.5 w-3.5 text-[#e50914] shrink-0" aria-hidden="true" />
                  <span>Subtitles: {movieSubtitleLabels.join(', ')}</span>
                </p>
              )}

              <p className="text-sm text-zinc-200 leading-relaxed max-w-2xl">{overview}</p>

              {cast.length > 0 && (
                <p className="text-xs text-[#b3b3b3]">
                  <span className="text-zinc-500">Cast: </span>
                  {cast.map((c) => `${c.name} (${c.character})`).join(' · ')}
                </p>
              )}

              {/* Primary Netflix Actions */}
              <div className="pt-2 flex flex-wrap items-center gap-2.5">
                {movie && (
                  <>
                    {movieOffline && (
                      <button
                        type="button"
                        onClick={() => onPlayOffline(movieOffline.assetId, 'movie', movie.id, movie.title)}
                        className="inline-flex min-h-[44px] items-center gap-2 rounded-md bg-emerald-600 px-5 py-2.5 text-sm font-semibold text-white hover:bg-emerald-500 transition-colors whitespace-nowrap"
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
                          className="inline-flex min-h-[44px] items-center gap-2 rounded-md bg-white px-6 py-2.5 text-sm font-bold text-black hover:bg-white/90 transition-colors whitespace-nowrap"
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
                            className="inline-flex min-h-[44px] items-center gap-1.5 rounded-md border border-white/25 bg-white/5 px-4 py-2.5 text-sm font-medium text-white hover:bg-white/10 whitespace-nowrap"
                          >
                            <RotateCcw className="h-4 w-4" />
                            Restart
                          </button>
                        )}
                      </>
                    ) : (
                      <div className="inline-flex items-center gap-2 rounded-md border border-amber-500/30 bg-amber-500/10 px-4 py-2 text-xs text-amber-200">
                        <ShieldAlert className="h-4 w-4 text-amber-400 shrink-0" />
                        <span>Metadata only — no stream attached</span>
                      </div>
                    )}

                    {movie.availability.downloadable && !movieOfflineEntry && (
                      <button
                        type="button"
                        onClick={() => onDownload('movie', movie.id, movie.title, movie.posterUrl)}
                        className="inline-flex min-h-[44px] items-center gap-2 rounded-md border border-white/25 bg-white/5 px-4 py-2.5 text-sm font-medium text-white hover:bg-white/10 whitespace-nowrap"
                      >
                        <Download className="h-4 w-4" />
                        {movie.availability.maxFileSizeBytes > 0
                          ? `Download (${formatBytes(movie.availability.maxFileSizeBytes)})`
                          : 'Download in App'}
                      </button>
                    )}

                    {movieOfflineEntry &&
                      (movieOfflineEntry.status === 'downloading' || movieOfflineEntry.status === 'queued') && (
                        <div className="inline-flex items-center gap-1.5">
                          <button
                            type="button"
                            onClick={() => onPauseDownload?.(movieOfflineEntry.assetId)}
                            className="inline-flex min-h-[44px] items-center gap-2 rounded-md border border-[#e50914]/50 bg-[#e50914]/15 px-4 py-2.5 text-sm font-semibold text-white tabular-nums whitespace-nowrap"
                          >
                            <Pause className="h-4 w-4" />
                            {movieOfflineEntry.totalBytes > 0
                              ? `Downloading ${Math.min(100, Math.round((movieOfflineEntry.bytesDownloaded / movieOfflineEntry.totalBytes) * 100))}%`
                              : 'Downloading...'}
                          </button>
                          {onDeleteDownload && (
                            <button
                              type="button"
                              onClick={() => onDeleteDownload(movieOfflineEntry.assetId)}
                              aria-label="Cancel download"
                              className="inline-flex min-h-[44px] min-w-[44px] items-center justify-center rounded-md border border-white/20 bg-white/5 text-zinc-300 hover:text-[#e50914]"
                            >
                              <X className="h-4 w-4" />
                            </button>
                          )}
                        </div>
                      )}

                    {movieOfflineEntry &&
                      (movieOfflineEntry.status === 'paused' || movieOfflineEntry.status === 'failed') && (
                        <div className="inline-flex items-center gap-1.5">
                          <button
                            type="button"
                            onClick={() => onResumeDownload?.(movieOfflineEntry)}
                            className="inline-flex min-h-[44px] items-center gap-2 rounded-md border border-white/25 bg-white/5 px-4 py-2.5 text-sm font-medium text-white hover:bg-white/10 whitespace-nowrap"
                          >
                            <RefreshCw className="h-4 w-4" />
                            {movieOfflineEntry.status === 'paused' ? 'Resume Download' : 'Retry Download'}
                          </button>
                          {onDeleteDownload && (
                            <button
                              type="button"
                              onClick={() => onDeleteDownload(movieOfflineEntry.assetId)}
                              aria-label="Delete download"
                              className="inline-flex min-h-[44px] min-w-[44px] items-center justify-center rounded-md border border-white/20 bg-white/5 text-zinc-300 hover:text-[#e50914]"
                            >
                              <Trash2 className="h-4 w-4" />
                            </button>
                          )}
                        </div>
                      )}

                    {movieOffline && onDeleteDownload && (
                      <button
                        type="button"
                        onClick={() => onDeleteDownload(movieOffline.assetId)}
                        className="inline-flex min-h-[44px] items-center gap-1.5 rounded-md border border-emerald-500/35 bg-emerald-500/10 px-3.5 py-2.5 text-xs font-medium text-emerald-300 hover:border-[#e50914]/50 hover:text-[#e50914] whitespace-nowrap"
                      >
                        <Check className="h-4 w-4" />
                        Downloaded
                      </button>
                    )}
                  </>
                )}

                <button
                  type="button"
                  onClick={() => onToggleWatchlist(contentType, contentId)}
                  className="inline-flex min-h-[44px] items-center gap-2 rounded-md border border-white/25 bg-white/5 px-4 py-2.5 text-sm font-medium text-white hover:bg-white/10 whitespace-nowrap"
                >
                  {inWatchlist ? <Check className="h-4 w-4 text-emerald-400" /> : <Bookmark className="h-4 w-4" />}
                  {inWatchlist ? 'In My List' : 'My List'}
                </button>

                <button
                  type="button"
                  onClick={() => onToggleFavorite(contentType, contentId)}
                  aria-label={inFavorites ? 'Remove from favorites' : 'Add to favorites'}
                  className="inline-flex min-h-[44px] min-w-[44px] items-center justify-center rounded-md border border-white/25 bg-white/5 px-3.5 py-2.5 text-sm font-medium text-white hover:bg-white/10 whitespace-nowrap"
                >
                  <Heart className={`h-4 w-4 ${inFavorites ? 'fill-[#e50914] text-[#e50914]' : ''}`} />
                </button>

                <button
                  type="button"
                  onClick={handleQuickShare}
                  className="inline-flex min-h-[44px] items-center gap-2 rounded-md border border-white/25 bg-white/5 px-4 py-2.5 text-sm font-medium text-white hover:bg-white/10 whitespace-nowrap"
                >
                  <Share2 className="h-4 w-4" />
                  Share
                </button>
              </div>

              {movie?.availability.attributionText && (
                <p className="text-xs text-zinc-500 pt-1">
                  Source: {movie.availability.attributionText}
                  {movie.availability.qualities.length > 0 ? ` · ${movie.availability.qualities.join(', ')}` : ''}
                </p>
              )}
            </div>
          </div>

          {/* Series Seasons & Episodes */}
          {series && series.seasons.length > 0 && (
            <div className="border-t border-white/[0.08] pt-6 space-y-4">
              <div className="flex items-center justify-between gap-4 flex-wrap">
                <h3 className="font-display text-lg font-bold text-white">Episodes</h3>
                <div className="flex flex-wrap items-center gap-1 rounded-md bg-[#141414] p-1 border border-white/[0.08]">
                  {series.seasons.map((sea, idx) => (
                    <button
                      key={sea.id}
                      type="button"
                      onClick={() => setSelectedSeasonIdx(idx)}
                      className={`rounded px-3 py-1.5 text-xs font-semibold transition-colors whitespace-nowrap ${
                        selectedSeasonIdx === idx ? 'bg-white text-black' : 'text-[#b3b3b3] hover:text-white'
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

          {/* More Like This (Netflix staple) */}
          {(relatedMovies.length > 0 || relatedSeries.length > 0) && (
            <div className="border-t border-white/[0.08] pt-6 space-y-3">
              <h3 className="font-display text-lg font-bold text-white">More Like This</h3>
              <div className="grid grid-cols-2 sm:grid-cols-3 gap-3">
                {relatedMovies.slice(0, 3).map((rm) => (
                  <button
                    key={rm.id}
                    type="button"
                    onClick={() => onSelectMovie?.(rm)}
                    className="group overflow-hidden rounded-md bg-[#1f1f23] text-left border border-white/[0.06] hover:border-white/25 transition-colors"
                  >
                    <div className="aspect-video w-full bg-[#141414] overflow-hidden">
                      {rm.posterUrl && (
                        <img
                          src={rm.posterUrl}
                          alt={rm.title}
                          referrerPolicy="no-referrer"
                          className="h-full w-full object-cover group-hover:scale-105 transition-transform duration-200"
                        />
                      )}
                    </div>
                    <div className="p-3 space-y-1">
                      <p className="text-xs font-semibold text-white truncate">{rm.title}</p>
                      <p className="text-[11px] text-[#b3b3b3] truncate tabular-nums">
                        {rm.releaseYear || 'Cinema'} · {getLanguageLabel(rm.language)}
                      </p>
                    </div>
                  </button>
                ))}
                {relatedSeries.slice(0, 3).map((rs) => (
                  <button
                    key={rs.id}
                    type="button"
                    onClick={() => onSelectSeries?.(rs)}
                    className="group overflow-hidden rounded-md bg-[#1f1f23] text-left border border-white/[0.06] hover:border-white/25 transition-colors"
                  >
                    <div className="aspect-video w-full bg-[#141414] overflow-hidden">
                      {rs.posterUrl && (
                        <img
                          src={rs.posterUrl}
                          alt={rs.title}
                          referrerPolicy="no-referrer"
                          className="h-full w-full object-cover group-hover:scale-105 transition-transform duration-200"
                        />
                      )}
                    </div>
                    <div className="p-3 space-y-1">
                      <p className="text-xs font-semibold text-white truncate">{rs.title}</p>
                      <p className="text-[11px] text-[#b3b3b3] truncate tabular-nums">
                        {rs.firstAirYear || 'Series'} · {rs.seasons.length} Season{rs.seasons.length === 1 ? '' : 's'}
                      </p>
                    </div>
                  </button>
                ))}
              </div>
            </div>
          )}

          {/* Share Recommendation Box */}
          <div className="rounded-lg border border-white/[0.08] bg-[#141414] p-4 space-y-2.5">
            <div className="flex items-center justify-between gap-3">
              <p className="text-xs font-semibold text-zinc-200">Recommend to friends</p>
              {shareStatus && <span className="text-xs text-emerald-400">{shareStatus}</span>}
            </div>
            <form onSubmit={handlePublishRecommendation} className="flex flex-col sm:flex-row gap-2.5">
              <input
                type="text"
                maxLength={400}
                value={shareNote}
                onChange={(e) => setShareNote(e.target.value)}
                placeholder="Write why people should watch this..."
                className="flex-1 rounded-md border border-white/15 bg-[#181818] px-3 py-2 text-xs text-white placeholder:text-zinc-500 focus:border-white focus:outline-none"
              />
              <button
                type="submit"
                disabled={sharing || !shareNote.trim()}
                className="inline-flex min-h-[40px] items-center justify-center gap-1.5 rounded-md bg-white/15 px-4 py-2 text-xs font-semibold text-white hover:bg-white/25 disabled:opacity-50 whitespace-nowrap"
              >
                <Send className="h-3.5 w-3.5" />
                Share Recommendation
              </button>
            </form>
          </div>
        </div>
      </div>
    </div>
  );
};
