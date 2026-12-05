import React, { useEffect, useState } from 'react';
import {
  ArrowLeft,
  Check,
  Download,
  Heart,
  Pause,
  Play,
  Plus,
  RefreshCw,
  RotateCcw,
  Send,
  Share2,
  ShieldAlert,
  Smartphone,
  Square,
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
  if (bytes < 1024 * 1024 * 1024) return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
  return `${(bytes / (1024 * 1024 * 1024)).toFixed(2)} GB`;
}

const CircularDownloadProgress: React.FC<{ percent: number }> = ({ percent }) => {
  const radius = 12;
  const circumference = 2 * Math.PI * radius;
  const clamped = Math.max(4, Math.min(100, percent));
  const dashOffset = circumference - (clamped / 100) * circumference;
  return (
    <span className="relative inline-flex h-8 w-8 items-center justify-center shrink-0">
      <svg className="h-8 w-8 -rotate-90" viewBox="0 0 32 32" aria-hidden="true">
        <circle cx="16" cy="16" r={radius} fill="none" stroke="rgba(255,255,255,0.18)" strokeWidth="2.5" />
        <circle
          cx="16"
          cy="16"
          r={radius}
          fill="none"
          stroke="#e50914"
          strokeWidth="2.5"
          strokeLinecap="round"
          strokeDasharray={circumference}
          strokeDashoffset={dashOffset}
        />
      </svg>
      <Square className="h-2.5 w-2.5 fill-white text-white" aria-hidden="true" />
    </span>
  );
};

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
  const [activeSubTab, setActiveSubTab] = useState<'episodes' | 'related'>('episodes');
  const [shareNote, setShareNote] = useState('');
  const [shareStatus, setShareStatus] = useState<string | null>(null);
  const [sharing, setSharing] = useState(false);
  const [fetchedMovieSubs, setFetchedMovieSubs] = useState<SubtitleTrack[] | null>(null);

  useEffect(() => {
    setSelectedSeasonIdx(0);
    setActiveSubTab(series ? 'episodes' : 'related');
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
  }, [movie?.id, series?.id, series]);

  if (!movie && !series) return null;

  const isMovie = Boolean(movie);
  const title = movie?.title || series?.title || '';
  const overview = movie?.overview || series?.overview || '';
  const backdropUrl = upgradeHdImageUrl(
    movie?.backdropUrl || series?.backdropUrl || movie?.posterUrl || series?.posterUrl,
  );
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
  const allSeriesEpisodes = series?.seasons.flatMap((sea) => sea.episodes) || [];
  const firstPlayableSeriesEp = allSeriesEpisodes.find((ep) => ep.availability.playable) || null;
  const resumedSeriesEp = (() => {
    for (const ep of allSeriesEpisodes) {
      const p = progressMap.get(`episode:${ep.id}`);
      if (p && !p.completed && p.positionSeconds > 0 && ep.availability.playable) {
        return ep;
      }
    }
    return firstPlayableSeriesEp;
  })();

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
    const origin =
      typeof window !== 'undefined' && window.location.origin.startsWith('http')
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
      const origin =
        typeof window !== 'undefined' && window.location.origin.startsWith('http')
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

  const handleDownloadSeason = () => {
    if (!series || !currentSeason) return;
    const candidates = currentSeason.episodes.filter(
      (ep) =>
        ep.availability.downloadable &&
        !offlineEntries.some((d) => d.contentType === 'episode' && d.contentId === ep.id),
    );
    for (const ep of candidates) {
      onDownload(
        'episode',
        ep.id,
        `${series.title} · S${ep.seasonNumber}E${ep.episodeNumber} — ${ep.title}`,
        series.posterUrl,
      );
    }
  };

  const seasonHasDownloadableRemaining = Boolean(
    currentSeason?.episodes.some(
      (ep) =>
        ep.availability.downloadable &&
        !offlineEntries.some((d) => d.contentType === 'episode' && d.contentId === ep.id),
    ),
  );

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
    const watchPct =
      epProg && epProg.durationSeconds > 0
        ? Math.round((epProg.positionSeconds / epProg.durationSeconds) * 100)
        : 0;
    const thumb = upgradeHdImageUrl(ep.stillUrl || series?.backdropUrl || series?.posterUrl);

    return (
      <div
        key={ep.id}
        className="border-b border-white/[0.08] py-4 last:border-b-0 space-y-2.5"
      >
        <div className="flex items-center gap-3.5">
          {/* Netflix 16:9 Episode Thumbnail */}
          <button
            type="button"
            disabled={!epOffline && !ep.availability.playable}
            onClick={() => {
              if (epOffline) {
                onPlayOffline(epOffline.assetId, 'episode', ep.id, `${series!.title} · ${ep.title}`);
              } else if (ep.availability.playable) {
                onPlay('episode', ep.id, false);
              }
            }}
            aria-label={epOffline ? `Play ${ep.title} offline` : `Play ${ep.title}`}
            className="relative h-18 w-32 sm:h-20 sm:w-36 shrink-0 overflow-hidden rounded bg-[#141414] border border-white/10 group disabled:opacity-60"
          >
            {thumb ? (
              <img
                src={thumb}
                alt={ep.title}
                referrerPolicy="no-referrer"
                className="h-full w-full object-cover"
              />
            ) : (
              <div className="h-full w-full bg-zinc-900" />
            )}
            {(epOffline || ep.availability.playable) && (
              <span className="absolute inset-0 flex items-center justify-center bg-black/35 group-hover:bg-black/20 transition-colors">
                <span className="flex h-9 w-9 items-center justify-center rounded-full border border-white/80 bg-black/60 text-white">
                  <Play className="h-4 w-4 fill-current ml-0.5" />
                </span>
              </span>
            )}
            {watchPct > 0 && !epProg?.completed && (
              <span className="absolute bottom-0 left-0 right-0 h-1 bg-white/25">
                <span
                  className="block h-full bg-[#e50914]"
                  style={{ width: `${Math.min(100, Math.max(4, watchPct))}%` }}
                />
              </span>
            )}
          </button>

          {/* Episode Title + Duration + Status */}
          <div className="min-w-0 flex-1 space-y-1">
            <button
              type="button"
              disabled={!epOffline && !ep.availability.playable}
              onClick={() => {
                if (epOffline) {
                  onPlayOffline(epOffline.assetId, 'episode', ep.id, `${series!.title} · ${ep.title}`);
                } else if (ep.availability.playable) {
                  onPlay('episode', ep.id, false);
                }
              }}
              className="text-left block w-full"
            >
              <p className="text-sm font-semibold text-white truncate">
                <span className="font-mono text-xs text-[#b3b3b3] tabular-nums mr-1.5">
                  {ep.episodeNumber}.
                </span>
                {ep.title}
              </p>
            </button>
            <div className="flex flex-wrap items-center gap-1.5 text-xs text-[#b3b3b3] tabular-nums">
              {ep.runtimeMinutes && <span>{ep.runtimeMinutes}m</span>}
              {ep.subtitleLanguages && ep.subtitleLanguages.length > 0 && (
                <>
                  <span aria-hidden="true">·</span>
                  <span>Subtitles: {ep.subtitleLanguages.map((c) => getLanguageLabel(c)).join(', ')}</span>
                </>
              )}
              {epOffline && (
                <>
                  <span aria-hidden="true">·</span>
                  <span className="text-emerald-400 font-medium">Downloaded</span>
                </>
              )}
            </div>
          </div>

          {/* Right-Aligned Netflix Episode Download Trigger */}
          <div className="flex items-center gap-1 shrink-0">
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
                className="inline-flex min-h-[44px] min-w-[44px] items-center justify-center rounded-full text-zinc-200 hover:bg-white/10 transition-colors"
              >
                <Download className="h-5 w-5" />
              </button>
            )}

            {epOfflineEntry &&
              (epOfflineEntry.status === 'downloading' || epOfflineEntry.status === 'queued') && (
                <button
                  type="button"
                  onClick={() => onPauseDownload?.(epOfflineEntry.assetId)}
                  aria-label={`Pause download for ${ep.title}`}
                  className="inline-flex min-h-[44px] min-w-[44px] items-center justify-center rounded-full hover:bg-white/10"
                >
                  <CircularDownloadProgress percent={epPct} />
                </button>
              )}

            {epOfflineEntry &&
              (epOfflineEntry.status === 'paused' || epOfflineEntry.status === 'failed') && (
                <button
                  type="button"
                  onClick={() => onResumeDownload?.(epOfflineEntry)}
                  aria-label={`Resume download for ${ep.title}`}
                  className="inline-flex min-h-[44px] min-w-[44px] items-center justify-center rounded-full text-white hover:bg-white/10"
                >
                  <RefreshCw className="h-4 w-4" />
                </button>
              )}

            {epOffline && (
              <button
                type="button"
                onClick={() =>
                  onPlayOffline(epOffline.assetId, 'episode', ep.id, `${series!.title} · ${ep.title}`)
                }
                aria-label={`Play offline ${ep.title}`}
                className="inline-flex min-h-[44px] min-w-[44px] items-center justify-center rounded-full text-emerald-400 hover:bg-white/10"
              >
                <Smartphone className="h-4 w-4" />
              </button>
            )}

            {epOfflineEntry && onDeleteDownload && (
              <button
                type="button"
                onClick={() => onDeleteDownload(epOfflineEntry.assetId)}
                aria-label={`Delete download for ${ep.title}`}
                className="inline-flex min-h-[44px] min-w-[44px] items-center justify-center rounded-full text-zinc-400 hover:text-[#e50914] hover:bg-white/10"
              >
                <Trash2 className="h-4 w-4" />
              </button>
            )}
          </div>
        </div>

        {ep.overview && (
          <p className="text-xs text-[#b3b3b3] line-clamp-2 leading-relaxed">{ep.overview}</p>
        )}
      </div>
    );
  };

  return (
    <div
      role="dialog"
      aria-modal="true"
      aria-label={title}
      className="fixed inset-0 z-50 overflow-y-auto bg-black/85 backdrop-blur-sm sm:p-6 flex items-end sm:items-start justify-center cinema-fade-in"
      onClick={(e) => {
        if (e.target === e.currentTarget) onClose();
      }}
    >
      <div className="relative w-full max-w-4xl overflow-hidden rounded-t-2xl sm:rounded-xl border border-white/10 bg-[#181818] shadow-2xl sm:my-auto max-h-[94vh] sm:max-h-none overflow-y-auto cinema-sheet-up sm:cinema-modal-pop">
        {/* Netflix Modal Top Preview Frame */}
        <div className="relative h-56 sm:h-80 w-full bg-[#141414]">
          {backdropUrl && (
            <img
              src={backdropUrl}
              alt={title}
              referrerPolicy="no-referrer"
              className="h-full w-full object-cover opacity-85"
            />
          )}
          <div className="absolute inset-0 bg-gradient-to-t from-[#181818] via-[#181818]/45 to-black/30" />

          <button
            type="button"
            onClick={onClose}
            aria-label="Go back"
            className="sm:hidden absolute top-3.5 left-3.5 z-20 flex h-11 w-11 items-center justify-center rounded-full bg-[#141414]/85 text-white hover:bg-[#141414] border border-white/15 active:scale-95 transition-all"
          >
            <ArrowLeft className="h-5 w-5" />
          </button>
          <button
            type="button"
            onClick={onClose}
            aria-label="Close details"
            className="absolute top-3.5 right-3.5 z-20 flex h-11 w-11 items-center justify-center rounded-full bg-[#141414]/85 text-white hover:bg-[#141414] border border-white/15 active:scale-95 transition-all"
          >
            <X className="h-5 w-5" />
          </button>

          {/* Center quick play button on backdrop for playable movie/series */}
          {(movie?.availability.playable || firstPlayableSeriesEp) && (
            <button
              type="button"
              onClick={() => {
                if (movie) onPlay('movie', movie.id, false);
                else if (resumedSeriesEp) onPlay('episode', resumedSeriesEp.id, false);
              }}
              aria-label={`Play ${title}`}
              className="absolute left-1/2 top-1/2 -translate-x-1/2 -translate-y-1/2 z-10 flex h-14 w-14 items-center justify-center rounded-full border-2 border-white/85 bg-black/60 text-white hover:scale-105 active:scale-95 transition-transform shadow-2xl"
            >
              <Play className="h-6 w-6 fill-current ml-0.5" />
            </button>
          )}
        </div>

        {/* Content Body */}
        <div className="relative -mt-12 px-4 sm:px-8 pb-8 space-y-5">
          <div className="flex flex-col sm:flex-row gap-6 items-start">
            {posterUrl && (
              <img
                src={posterUrl}
                alt={title}
                referrerPolicy="no-referrer"
                className="hidden sm:block w-36 aspect-[2/3] rounded border border-white/15 object-cover shadow-2xl shrink-0"
              />
            )}

            <div className="flex-1 min-w-0 w-full space-y-3">
              {/* Brand N-Mark Eyebrow */}
              <div className="inline-flex items-center gap-1.5">
                <svg viewBox="0 0 24 32" className="h-3.5 w-2.5 shrink-0" aria-hidden="true">
                  <path d="M2 2h4.2l11.6 19.6V2H22v28h-4.2L6.2 10.4V30H2V2z" fill="#e50914" />
                </svg>
                <span className="text-[11px] font-bold tracking-[0.22em] text-zinc-300 uppercase">
                  {isMovie ? 'FILM' : 'SERIES'}
                </span>
              </div>

              <h2 className="font-display text-2xl sm:text-3xl font-extrabold tracking-tight text-white">
                {title}
              </h2>

              <div className="flex flex-wrap items-center gap-2 text-xs text-[#b3b3b3] tabular-nums">
                {year && <span className="font-semibold text-white">{year}</span>}
                {movie?.runtimeMinutes && (
                  <>
                    <span aria-hidden="true">·</span>
                    <span>{movie.runtimeMinutes}m</span>
                  </>
                )}
                {series && (
                  <>
                    <span aria-hidden="true">·</span>
                    <span>
                      {series.seasons.length} Season{series.seasons.length === 1 ? '' : 's'}
                    </span>
                  </>
                )}
                <span aria-hidden="true">·</span>
                <span className="text-white">{getLanguageLabel(languageCode)}</span>
                {rating && (
                  <>
                    <span aria-hidden="true">·</span>
                    <span>{rating.toFixed(1)} ★</span>
                  </>
                )}
                <span className="border border-white/30 px-1 py-0.5 text-[10px] font-mono leading-none text-zinc-300">
                  HD
                </span>
                {genres.length > 0 && (
                  <>
                    <span aria-hidden="true">·</span>
                    <span>{genres.slice(0, 3).join(', ')}</span>
                  </>
                )}
              </div>

              {movieSubtitleLabels.length > 0 && (
                <p className="inline-flex items-center gap-1.5 text-xs text-zinc-200">
                  <Subtitles className="h-3.5 w-3.5 text-[#e50914] shrink-0" aria-hidden="true" />
                  <span>Subtitles: {movieSubtitleLabels.join(', ')}</span>
                </p>
              )}

              {/* Stacked Netflix Primary Actions */}
              <div className="pt-1 flex flex-col sm:flex-row sm:flex-wrap items-stretch sm:items-center gap-2.5">
                {movie && (
                  <>
                    {movieOffline && (
                      <button
                        type="button"
                        onClick={() => onPlayOffline(movieOffline.assetId, 'movie', movie.id, movie.title)}
                        className="inline-flex min-h-[44px] items-center justify-center gap-2 rounded bg-emerald-600 px-6 py-2.5 text-sm font-bold text-white hover:bg-emerald-500 transition-colors whitespace-nowrap"
                      >
                        <Play className="h-4 w-4 fill-current" />
                        Play Offline
                      </button>
                    )}

                    {movie.availability.playable ? (
                      <button
                        type="button"
                        onClick={() => onPlay('movie', movie.id, false)}
                        className="inline-flex min-h-[44px] items-center justify-center gap-2 rounded bg-white px-7 py-2.5 text-sm font-bold text-black hover:bg-white/90 transition-colors whitespace-nowrap"
                      >
                        <Play className="h-4 w-4 fill-current" />
                        {movieProgress && !movieProgress.completed && movieProgress.positionSeconds > 0
                          ? 'Resume'
                          : 'Play'}
                      </button>
                    ) : (
                      <div className="inline-flex items-center gap-2 rounded border border-amber-500/30 bg-amber-500/10 px-4 py-2 text-xs text-amber-200">
                        <ShieldAlert className="h-4 w-4 text-amber-400 shrink-0" />
                        <span>Metadata only — no stream attached</span>
                      </div>
                    )}

                    {movieProgress && movieProgress.positionSeconds > 0 && movie.availability.playable && (
                      <button
                        type="button"
                        onClick={() => onPlay('movie', movie.id, true)}
                        className="inline-flex min-h-[44px] items-center justify-center gap-1.5 rounded bg-[#2a2a2e] px-5 py-2.5 text-sm font-semibold text-white hover:bg-[#38383d] whitespace-nowrap"
                      >
                        <RotateCcw className="h-4 w-4" />
                        Restart
                      </button>
                    )}

                    {movie.availability.downloadable && !movieOfflineEntry && (
                      <button
                        type="button"
                        onClick={() => onDownload('movie', movie.id, movie.title, movie.posterUrl)}
                        className="inline-flex min-h-[44px] items-center justify-center gap-2 rounded bg-[#2a2a2e] px-5 py-2.5 text-sm font-semibold text-white hover:bg-[#38383d] whitespace-nowrap"
                      >
                        <Download className="h-4 w-4" />
                        {movie.availability.maxFileSizeBytes > 0
                          ? `Download (${formatBytes(movie.availability.maxFileSizeBytes)})`
                          : 'Download'}
                      </button>
                    )}

                    {movieOfflineEntry &&
                      (movieOfflineEntry.status === 'downloading' || movieOfflineEntry.status === 'queued') && (
                        <div className="flex items-center gap-2">
                          <button
                            type="button"
                            onClick={() => onPauseDownload?.(movieOfflineEntry.assetId)}
                            className="flex-1 sm:flex-initial inline-flex min-h-[44px] items-center justify-center gap-2 rounded bg-[#2a2a2e] px-4 py-2 text-sm font-semibold text-white tabular-nums whitespace-nowrap"
                          >
                            <Pause className="h-4 w-4 text-[#e50914]" />
                            {movieOfflineEntry.totalBytes > 0
                              ? `Downloading ${Math.min(100, Math.round((movieOfflineEntry.bytesDownloaded / movieOfflineEntry.totalBytes) * 100))}%`
                              : 'Downloading...'}
                          </button>
                          {onDeleteDownload && (
                            <button
                              type="button"
                              onClick={() => onDeleteDownload(movieOfflineEntry.assetId)}
                              aria-label="Cancel download"
                              className="inline-flex min-h-[44px] min-w-[44px] items-center justify-center rounded bg-[#2a2a2e] text-zinc-300 hover:text-[#e50914]"
                            >
                              <X className="h-4 w-4" />
                            </button>
                          )}
                        </div>
                      )}

                    {movieOfflineEntry &&
                      (movieOfflineEntry.status === 'paused' || movieOfflineEntry.status === 'failed') && (
                        <div className="flex items-center gap-2">
                          <button
                            type="button"
                            onClick={() => onResumeDownload?.(movieOfflineEntry)}
                            className="flex-1 sm:flex-initial inline-flex min-h-[44px] items-center justify-center gap-2 rounded bg-[#2a2a2e] px-4 py-2 text-sm font-semibold text-white hover:bg-[#38383d] whitespace-nowrap"
                          >
                            <RefreshCw className="h-4 w-4" />
                            {movieOfflineEntry.status === 'paused' ? 'Resume Download' : 'Retry Download'}
                          </button>
                          {onDeleteDownload && (
                            <button
                              type="button"
                              onClick={() => onDeleteDownload(movieOfflineEntry.assetId)}
                              aria-label="Delete download"
                              className="inline-flex min-h-[44px] min-w-[44px] items-center justify-center rounded bg-[#2a2a2e] text-zinc-300 hover:text-[#e50914]"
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
                        className="inline-flex min-h-[44px] items-center justify-center gap-1.5 rounded border border-emerald-500/35 bg-emerald-500/10 px-4 py-2 text-xs font-semibold text-emerald-300 hover:border-[#e50914]/50 hover:text-[#e50914] whitespace-nowrap"
                      >
                        <Check className="h-4 w-4" />
                        Downloaded · Delete
                      </button>
                    )}
                  </>
                )}

                {series && (
                  <>
                    {resumedSeriesEp ? (
                      <button
                        type="button"
                        onClick={() => onPlay('episode', resumedSeriesEp.id, false)}
                        className="inline-flex min-h-[44px] items-center justify-center gap-2 rounded bg-white px-7 py-2.5 text-sm font-bold text-black hover:bg-white/90 transition-colors whitespace-nowrap"
                      >
                        <Play className="h-4 w-4 fill-current" />
                        {progressMap.get(`episode:${resumedSeriesEp.id}`)?.positionSeconds
                          ? `Resume S${resumedSeriesEp.seasonNumber}:E${resumedSeriesEp.episodeNumber}`
                          : `Play S${resumedSeriesEp.seasonNumber}:E${resumedSeriesEp.episodeNumber}`}
                      </button>
                    ) : (
                      <div className="inline-flex items-center gap-2 rounded border border-amber-500/30 bg-amber-500/10 px-4 py-2 text-xs text-amber-200">
                        <ShieldAlert className="h-4 w-4 text-amber-400 shrink-0" />
                        <span>Metadata only — no stream attached</span>
                      </div>
                    )}

                    {seasonHasDownloadableRemaining && currentSeason && (
                      <button
                        type="button"
                        onClick={handleDownloadSeason}
                        className="inline-flex min-h-[44px] items-center justify-center gap-2 rounded bg-[#2a2a2e] px-5 py-2.5 text-sm font-semibold text-white hover:bg-[#38383d] whitespace-nowrap"
                      >
                        <Download className="h-4 w-4" />
                        Download Season {currentSeason.seasonNumber}
                      </button>
                    )}
                  </>
                )}
              </div>

              <p className="text-sm text-zinc-200 leading-relaxed max-w-2xl pt-1">{overview}</p>

              {cast.length > 0 && (
                <p className="text-xs text-[#b3b3b3]">
                  <span className="text-zinc-500">Cast: </span>
                  {cast.map((c) => `${c.name} (${c.character})`).join(' · ')}
                </p>
              )}

              {/* Netflix Action Icon Bar (My List · Rate · Share) */}
              <div className="flex items-center gap-6 pt-1">
                <button
                  type="button"
                  onClick={() => onToggleWatchlist(contentType, contentId)}
                  className="inline-flex min-h-[48px] min-w-[64px] flex-col items-center justify-center gap-1 text-zinc-200 hover:text-white active:scale-95 transition-transform"
                >
                  {inWatchlist ? (
                    <Check className="h-5 w-5 text-emerald-400" />
                  ) : (
                    <Plus className="h-5 w-5" />
                  )}
                  <span className="text-[11px] font-medium text-[#b3b3b3]">
                    {inWatchlist ? 'In My List' : 'My List'}
                  </span>
                </button>

                <button
                  type="button"
                  onClick={() => onToggleFavorite(contentType, contentId)}
                  aria-label={inFavorites ? 'Remove from favorites' : 'Add to favorites'}
                  className="inline-flex min-h-[48px] min-w-[64px] flex-col items-center justify-center gap-1 text-zinc-200 hover:text-white active:scale-95 transition-transform"
                >
                  <Heart
                    className={`h-5 w-5 ${inFavorites ? 'fill-[#e50914] text-[#e50914]' : ''}`}
                  />
                  <span className="text-[11px] font-medium text-[#b3b3b3]">
                    {inFavorites ? 'Liked' : 'Rate'}
                  </span>
                </button>

                <button
                  type="button"
                  onClick={handleQuickShare}
                  className="inline-flex min-h-[48px] min-w-[64px] flex-col items-center justify-center gap-1 text-zinc-200 hover:text-white active:scale-95 transition-transform"
                >
                  <Share2 className="h-5 w-5" />
                  <span className="text-[11px] font-medium text-[#b3b3b3]">Share</span>
                </button>
              </div>

              {movie?.availability.attributionText && (
                <p className="text-xs text-zinc-500">
                  Source: {movie.availability.attributionText}
                  {movie.availability.qualities.length > 0
                    ? ` · ${movie.availability.qualities.join(', ')}`
                    : ''}
                </p>
              )}
            </div>
          </div>

          {/* Netflix Underlined Section Tabs */}
          {series && series.seasons.length > 0 && (
            <div className="border-t border-white/[0.08] pt-3 space-y-4">
              <div className="flex items-center gap-6 border-b border-white/[0.08]">
                <button
                  type="button"
                  onClick={() => setActiveSubTab('episodes')}
                  className={`py-3 text-sm font-bold tracking-wide transition-colors border-b-2 ${
                    activeSubTab === 'episodes'
                      ? 'border-[#e50914] text-white'
                      : 'border-transparent text-[#b3b3b3] hover:text-white'
                  }`}
                >
                  Episodes
                </button>
                {(relatedMovies.length > 0 || relatedSeries.length > 0) && (
                  <button
                    type="button"
                    onClick={() => setActiveSubTab('related')}
                    className={`py-3 text-sm font-bold tracking-wide transition-colors border-b-2 ${
                      activeSubTab === 'related'
                        ? 'border-[#e50914] text-white'
                        : 'border-transparent text-[#b3b3b3] hover:text-white'
                    }`}
                  >
                    More Like This
                  </button>
                )}
              </div>

              {activeSubTab === 'episodes' && (
                <div className="space-y-2">
                  <div className="flex flex-wrap items-center justify-between gap-3">
                    <div className="flex flex-wrap items-center gap-1.5">
                      {series.seasons.map((sea, idx) => (
                        <button
                          key={sea.id}
                          type="button"
                          onClick={() => setSelectedSeasonIdx(idx)}
                          className={`rounded min-h-[38px] px-3.5 py-1.5 text-xs font-semibold transition-colors whitespace-nowrap ${
                            selectedSeasonIdx === idx
                              ? 'bg-[#2a2a2e] text-white border border-white/25'
                              : 'bg-transparent text-[#b3b3b3] hover:text-white border border-transparent'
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
          )}

          {/* More Like This Grid */}
          {(relatedMovies.length > 0 || relatedSeries.length > 0) &&
            (!series || activeSubTab === 'related') && (
              <div className="border-t border-white/[0.08] pt-5 space-y-3">
                {!series && <h3 className="font-display text-lg font-bold text-white">More Like This</h3>}
                <div className="grid grid-cols-2 sm:grid-cols-3 gap-3">
                  {relatedMovies.slice(0, 3).map((rm) => (
                    <button
                      key={rm.id}
                      type="button"
                      onClick={() => onSelectMovie?.(rm)}
                      className="group overflow-hidden rounded bg-[#232327] text-left border border-white/[0.06] hover:border-white/25 transition-colors"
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
                      className="group overflow-hidden rounded bg-[#232327] text-left border border-white/[0.06] hover:border-white/25 transition-colors"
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
                          {rs.firstAirYear || 'Series'} · {rs.seasons.length} Season
                          {rs.seasons.length === 1 ? '' : 's'}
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
                className="flex-1 rounded border border-white/15 bg-[#181818] px-3 py-2 text-xs text-white placeholder:text-zinc-500 focus:border-white focus:outline-none"
              />
              <button
                type="submit"
                disabled={sharing || !shareNote.trim()}
                className="inline-flex min-h-[42px] items-center justify-center gap-1.5 rounded bg-white/15 px-4 py-2 text-xs font-semibold text-white hover:bg-white/25 disabled:opacity-50 whitespace-nowrap"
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
