import React, { useCallback, useEffect, useMemo, useState } from 'react';
import { Clapperboard, Download, Film, Home, Info, Play, RefreshCw, Search, Share2, Tv } from 'lucide-react';
import { calculateProgressMetrics } from '../packages/playback/src/sync.ts';
import { getNativeMedia3Bridge } from '../packages/playback/src/native-bridge.ts';
import {
  type CatalogYearRange,
  getLanguageLabel,
  matchesYearRange,
  normalizeLanguageCode,
} from '../services/metadata/src/language-utils.ts';
import type {
  MovieItem,
  RecommendationRecord,
  SeriesItem,
  UserPreferences,
  WatchProgressRecord,
} from '../packages/shared/src/types.ts';
import { DetailModal } from './components/DetailModal.tsx';
import { DownloadsView } from './components/DownloadsView.tsx';
import { MediaPosterCard } from './components/MediaPosterCard.tsx';
import { OfflineIndicator } from './components/OfflineIndicator.tsx';
import { PWAInstallButton } from './components/PWAInstallButton.tsx';
import { SearchView } from './components/SearchView.tsx';
import { type PlayerSessionInput, VideoPlayerModal } from './components/VideoPlayerModal.tsx';
import { cinemaApi, type HomeFeedPayload } from './lib/api.ts';
import {
  deleteOfflineDownload,
  getOfflinePlayableByContent,
  getOfflinePlayableMedia,
  listOfflineDownloads,
  type OfflineDownloadEntry,
  pauseOfflineDownload,
  saveNativeDownloadMetadata,
  startOfflineDownload,
} from './lib/offline-downloads.ts';
import { useOnlineStatus } from './lib/useOnlineStatus.ts';

type MainTab = 'home' | 'movies' | 'series' | 'search' | 'downloads';

const DEFAULT_PREFS: UserPreferences = {
  userId: '',
  preferredQuality: 'auto',
  autoplayNext: true,
  subtitleLanguage: 'en',
  subtitleSize: 'medium',
  audioLanguage: 'en',
};

function formatRemaining(seconds: number): string {
  if (seconds <= 0) return '';
  if (seconds < 60) return `${seconds}s left`;
  return `${Math.ceil(seconds / 60)}m left`;
}

const PRESET_LANGUAGES = ['en', 'hi', 'es', 'fr', 'de', 'ja', 'it', 'ru', 'zh', 'ko'];

function readSavedSubtitleLang(): string {
  try {
    return window.localStorage.getItem('cinema_subtitle_lang_v1') || 'en';
  } catch {
    return 'en';
  }
}

export default function App() {
  const isOnline = useOnlineStatus();
  const [preferences, setPreferences] = useState<UserPreferences>(() => ({
    ...DEFAULT_PREFS,
    subtitleLanguage: typeof window !== 'undefined' ? readSavedSubtitleLang() : 'en',
  }));
  const [activeTab, setActiveTab] = useState<MainTab>('home');
  const [selectedLanguage, setSelectedLanguage] = useState<string>('all');
  const [selectedYearRange, setSelectedYearRange] = useState<CatalogYearRange>('all');
  const [feed, setFeed] = useState<HomeFeedPayload | null>(null);
  const [loadingFeed, setLoadingFeed] = useState(true);
  const [scraping, setScraping] = useState(false);
  const [scrapePage, setScrapePage] = useState(7);
  const [bannerNotice, setBannerNotice] = useState<string | null>(null);

  const [selectedMovie, setSelectedMovie] = useState<MovieItem | null>(null);
  const [selectedSeries, setSelectedSeries] = useState<SeriesItem | null>(null);
  const [playerSession, setPlayerSession] = useState<PlayerSessionInput | null>(null);
  const [offlineEntries, setOfflineEntries] = useState<OfflineDownloadEntry[]>([]);
  const [handledDeepLink, setHandledDeepLink] = useState(false);

  const refreshOfflineList = useCallback(async () => {
    const items = await listOfflineDownloads().catch(() => []);
    setOfflineEntries(items);
  }, []);

  const loadFeed = useCallback(async () => {
    setLoadingFeed(true);
    try {
      const homeData = await cinemaApi.getHomeFeed();
      setFeed(homeData);
    } catch (err) {
      setBannerNotice(err instanceof Error ? err.message : 'Unable to refresh catalogue.');
    } finally {
      setLoadingFeed(false);
    }
  }, []);

  useEffect(() => {
    refreshOfflineList();
  }, [refreshOfflineList]);

  useEffect(() => {
    if (activeTab !== 'downloads' || !getNativeMedia3Bridge()) return;
    const timer = window.setInterval(() => {
      refreshOfflineList();
    }, 2000);
    return () => window.clearInterval(timer);
  }, [activeTab, refreshOfflineList]);

  useEffect(() => {
    loadFeed();
  }, [loadFeed]);

  // Handle ?rec=<shareCode> and ?watch=movie:<id>|series:<id> deep links on load
  useEffect(() => {
    if (handledDeepLink || !feed) return;
    if (typeof window === 'undefined') return;
    const params = new URLSearchParams(window.location.search);
    const recCode = params.get('rec');
    const watchParam = params.get('watch');
    if (!recCode && !watchParam) {
      setHandledDeepLink(true);
      return;
    }

    const openTarget = (type: 'movie' | 'series', id: string, banner?: string) => {
      if (type === 'movie') {
        const match = feed.movies.find((m) => m.id === id);
        if (match) setSelectedMovie(match);
      } else {
        const match = feed.series.find((s) => s.id === id);
        if (match) setSelectedSeries(match);
      }
      if (banner) setBannerNotice(banner);
    };

    if (recCode) {
      setHandledDeepLink(true);
      cinemaApi
        .getRecommendationByCode(recCode)
        .then(({ recommendation }) => {
          openTarget(
            recommendation.contentType,
            recommendation.contentId,
            `${recommendation.authorName} recommended "${recommendation.title}": ${recommendation.note}`,
          );
        })
        .catch(() => {});
      return;
    }

    if (watchParam && watchParam.includes(':')) {
      const [cType, ...rest] = watchParam.split(':');
      const cId = rest.join(':');
      setHandledDeepLink(true);
      if (cType === 'movie' || cType === 'series') {
        openTarget(cType, cId);
      }
    }
  }, [feed, handledDeepLink]);

  const handleScrapeRefresh = async () => {
    setScraping(true);
    setBannerNotice(null);
    const pageToScrape = scrapePage;
    setScrapePage((p) => p + 1);
    const targetLang = selectedLanguage !== 'all' ? selectedLanguage : undefined;
    const targetYearRange = selectedYearRange !== 'all' ? selectedYearRange : undefined;
    try {
      const summary = await cinemaApi
        .refreshScrapedCatalog(undefined, pageToScrape, targetLang, targetYearRange)
        .catch(() => null);
      await loadFeed();
      if (summary) {
        setBannerNotice(
          `Scraped ${summary.sourcesChecked.length} sites${targetLang ? ` (${getLanguageLabel(targetLang)})` : ''}${targetYearRange ? ` [${targetYearRange}]` : ''} · ${summary.addedMovies} new movies, ${summary.addedSeries} new series.`,
        );
      }
    } finally {
      setScraping(false);
    }
  };

  const progressMap = useMemo(() => {
    const map = new Map<string, WatchProgressRecord>();
    for (const p of feed?.recentlyWatched || []) {
      map.set(`${p.contentType}:${p.contentId}`, p);
    }
    return map;
  }, [feed?.recentlyWatched]);

  const watchlistKeys = useMemo(() => {
    const set = new Set<string>();
    for (const w of feed?.watchlist || []) set.add(`${w.contentType}:${w.contentId}`);
    return set;
  }, [feed?.watchlist]);

  const favoriteKeys = useMemo(() => {
    const set = new Set<string>();
    for (const f of feed?.favorites || []) set.add(`${f.contentType}:${f.contentId}`);
    return set;
  }, [feed?.favorites]);

  const offlineContentKeys = useMemo(() => {
    const set = new Set<string>();
    for (const d of offlineEntries) {
      if (d.status === 'completed') set.add(`${d.contentType}:${d.contentId}`);
    }
    return set;
  }, [offlineEntries]);

  const findNextEpisode = useCallback(
    (episodeId: string): { id: string; title: string } | null => {
      for (const s of feed?.series || []) {
        const allEps = s.seasons.flatMap((sea) => sea.episodes);
        const idx = allEps.findIndex((e) => e.id === episodeId);
        if (idx >= 0 && idx + 1 < allEps.length) {
          const next = allEps[idx + 1];
          return { id: next.id, title: `S${next.seasonNumber}E${next.episodeNumber} · ${next.title}` };
        }
      }
      return null;
    },
    [feed?.series],
  );

  const handlePlay = async (contentType: 'movie' | 'episode', contentId: string, startAtZero = false) => {
    setBannerNotice(null);
    const existingProg = progressMap.get(`${contentType}:${contentId}`);
    const startPositionSeconds =
      startAtZero || !existingProg || existingProg.completed ? 0 : existingProg.positionSeconds;

    let title = 'CINEMA Playback';
    let subtitleText: string | undefined;
    if (contentType === 'movie') {
      const m = feed?.movies.find((mov) => mov.id === contentId);
      if (m) {
        title = m.title;
        subtitleText = m.releaseYear ? String(m.releaseYear) : undefined;
      }
    } else {
      for (const s of feed?.series || []) {
        const ep = s.seasons.flatMap((sea) => sea.episodes).find((e) => e.id === contentId);
        if (ep) {
          title = s.title;
          subtitleText = `S${ep.seasonNumber}E${ep.episodeNumber} · ${ep.title}`;
          break;
        }
      }
    }

    if (!isOnline) {
      const offline = await getOfflinePlayableByContent(contentType, contentId);
      if (offline) {
        const nativeBridge = getNativeMedia3Bridge();
        if (nativeBridge && offline.nativeLocalUri) {
          const res = await nativeBridge.playMedia({
            contentType,
            contentId,
            title,
            streamUrl: offline.nativeLocalUri,
            offlineLocalUri: offline.nativeLocalUri,
            format: offline.format,
            startPositionSeconds,
            subtitles: offline.subtitles,
          });
          await cinemaApi.syncProgress({
            contentType,
            contentId,
            positionSeconds: res.lastPositionSeconds,
            durationSeconds: 0,
            completed: res.completed,
            lastPlaybackAt: new Date().toISOString(),
          });
          await loadFeed();
          return;
        }
        setPlayerSession({
          contentType,
          contentId,
          title,
          subtitleText,
          streamUrl: offline.objectUrl,
          format: offline.format,
          startPositionSeconds,
          subtitles: offline.subtitles,
          isOfflinePlayback: true,
          nextEpisode: contentType === 'episode' ? findNextEpisode(contentId) : null,
        });
        return;
      }
      setBannerNotice('You are offline and this title has not been downloaded to your device storage.');
      return;
    }

    try {
      const auth = await cinemaApi.authorizePlayback({
        contentType,
        contentId,
        preferredQuality: preferences.preferredQuality,
        action: 'stream',
      });

      const nativeBridge = getNativeMedia3Bridge();
      if (nativeBridge) {
        const res = await nativeBridge.playMedia({
          contentType,
          contentId,
          title,
          streamUrl: auth.streamUrl,
          format: auth.format,
          startPositionSeconds,
          subtitles: auth.subtitles,
        });
        await cinemaApi.syncProgress({
          contentType,
          contentId,
          positionSeconds: res.lastPositionSeconds,
          durationSeconds: auth.durationSeconds,
          completed: res.completed,
          lastPlaybackAt: new Date().toISOString(),
        });
        await loadFeed();
        return;
      }

      setPlayerSession({
        contentType,
        contentId,
        title,
        subtitleText,
        streamUrl: auth.streamUrl,
        format: auth.format,
        startPositionSeconds,
        subtitles: auth.subtitles,
        attributionText: auth.attributionText,
        nextEpisode: contentType === 'episode' ? findNextEpisode(contentId) : null,
      });
    } catch (err) {
      setBannerNotice(err instanceof Error ? err.message : 'Unable to start playback.');
    }
  };

  const handlePlayOffline = async (
    assetId: string,
    contentType: 'movie' | 'episode',
    contentId: string,
    title: string,
  ) => {
    const media = await getOfflinePlayableMedia(assetId);
    if (!media) {
      setBannerNotice('Offline file is missing or incomplete on this device.');
      return;
    }
    const existingProg = progressMap.get(`${contentType}:${contentId}`);
    const startPositionSeconds = existingProg && !existingProg.completed ? existingProg.positionSeconds : 0;

    const nativeBridge = getNativeMedia3Bridge();
    if (nativeBridge && media.nativeLocalUri) {
      const res = await nativeBridge.playMedia({
        contentType,
        contentId,
        title,
        streamUrl: media.nativeLocalUri,
        offlineLocalUri: media.nativeLocalUri,
        format: media.format,
        startPositionSeconds,
        subtitles: media.subtitles,
      });
      await cinemaApi.syncProgress({
        contentType,
        contentId,
        positionSeconds: res.lastPositionSeconds,
        durationSeconds: 0,
        completed: res.completed,
        lastPlaybackAt: new Date().toISOString(),
      });
      await loadFeed();
      return;
    }

    setPlayerSession({
      contentType,
      contentId,
      title,
      streamUrl: media.objectUrl,
      format: media.format,
      startPositionSeconds,
      subtitles: media.subtitles,
      isOfflinePlayback: true,
      nextEpisode: contentType === 'episode' ? findNextEpisode(contentId) : null,
    });
  };

  const handleDownload = async (
    contentType: 'movie' | 'episode',
    contentId: string,
    title: string,
    posterUrl: string | null,
  ) => {
    setBannerNotice(null);
    try {
      const auth = await cinemaApi.authorizePlayback({
        contentType,
        contentId,
        preferredQuality: preferences.preferredQuality,
        action: 'download',
      });

      const nativeBridge = getNativeMedia3Bridge();
      if (nativeBridge) {
        const storageInfo = await nativeBridge.getStorageInfo().catch(() => null);
        if (storageInfo && auth.fileSizeBytes > 0 && auth.fileSizeBytes > storageInfo.availableBytes) {
          setBannerNotice('Not enough free storage space on this mobile device for this download.');
          return;
        }
        await nativeBridge.enqueueDownload({
          assetId: auth.assetId,
          contentType,
          contentId,
          title,
          downloadUrl: auth.streamUrl,
          format: auth.format,
          quality: auth.qualityLabel,
          totalBytes: auth.fileSizeBytes,
        });
        await saveNativeDownloadMetadata({
          assetId: auth.assetId,
          contentType,
          contentId,
          title,
          posterUrl,
          quality: auth.qualityLabel,
          format: auth.format,
          totalBytes: auth.fileSizeBytes,
        });
        await refreshOfflineList();
        setBannerNotice(`Saving "${title}" directly to mobile device storage...`);
        return;
      }

      setBannerNotice(`Saving "${title}" directly to your device storage for offline viewing...`);
      await startOfflineDownload({
        assetId: auth.assetId,
        contentType,
        contentId,
        title,
        posterUrl,
        quality: auth.qualityLabel,
        format: auth.format,
        streamUrl: auth.streamUrl,
        totalBytes: auth.fileSizeBytes,
        checksumSha256: auth.checksumSha256,
        subtitles: auth.subtitles,
        onProgress: (updated) => {
          setOfflineEntries((prev) => {
            const idx = prev.findIndex((p) => p.assetId === updated.assetId);
            if (idx === -1) return [updated, ...prev];
            const copy = [...prev];
            copy[idx] = updated;
            return copy;
          });
        },
      });
      await refreshOfflineList();
    } catch (err) {
      setBannerNotice(err instanceof Error ? err.message : 'Download authorization failed.');
    }
  };

  const movies = feed?.movies || [];
  const series = feed?.series || [];
  const availableLanguages = useMemo(() => {
    const counts = new Map<string, number>();
    for (const m of movies) {
      const code = normalizeLanguageCode(m.language, 'en');
      counts.set(code, (counts.get(code) || 0) + 1);
    }
    for (const s of series) {
      const code = normalizeLanguageCode(s.language, 'en');
      counts.set(code, (counts.get(code) || 0) + 1);
    }
    for (const preset of PRESET_LANGUAGES) {
      if (!counts.has(preset)) counts.set(preset, 0);
    }
    return Array.from(counts.entries())
      .sort((a, b) => b[1] - a[1] || getLanguageLabel(a[0]).localeCompare(getLanguageLabel(b[0])))
      .map(([code, count]) => ({ code, label: getLanguageLabel(code), count }));
  }, [movies, series]);

  const filteredMovies = useMemo(
    () =>
      movies.filter((m) => {
        if (selectedLanguage !== 'all' && normalizeLanguageCode(m.language, 'en') !== selectedLanguage) return false;
        if (selectedYearRange !== 'all' && !matchesYearRange(m.releaseYear, selectedYearRange)) return false;
        return true;
      }),
    [movies, selectedLanguage, selectedYearRange],
  );

  const filteredSeries = useMemo(
    () =>
      series.filter((s) => {
        if (selectedLanguage !== 'all' && normalizeLanguageCode(s.language, 'en') !== selectedLanguage) return false;
        if (selectedYearRange !== 'all' && !matchesYearRange(s.firstAirYear, selectedYearRange)) return false;
        return true;
      }),
    [series, selectedLanguage, selectedYearRange],
  );

  const featured = useMemo(() => {
    if (selectedLanguage !== 'all' || selectedYearRange !== 'all') {
      return filteredMovies.find((m) => m.isFeatured) || filteredMovies[0] || feed?.featured || null;
    }
    return feed?.featured || null;
  }, [feed?.featured, filteredMovies, selectedLanguage, selectedYearRange]);

  const continueWatching = feed?.continueWatching || [];
  const recommendations = feed?.recommendations || [];

  const navItems: Array<{ id: MainTab; label: string; icon: React.ComponentType<{ className?: string }> }> = [
    { id: 'home', label: 'Home', icon: Home },
    { id: 'movies', label: 'Movies', icon: Film },
    { id: 'series', label: 'Series', icon: Tv },
    { id: 'search', label: 'Search', icon: Search },
    { id: 'downloads', label: 'Downloads', icon: Download },
  ];

  const handleOpenRecommendation = (rec: RecommendationRecord) => {
    if (rec.contentType === 'movie') {
      const m = movies.find((item) => item.id === rec.contentId);
      if (m) {
        setSelectedMovie(m);
        return;
      }
      cinemaApi
        .getMovieDetail(rec.contentId)
        .then(({ movie }) => setSelectedMovie(movie))
        .catch(() => {});
    } else {
      const s = series.find((item) => item.id === rec.contentId);
      if (s) {
        setSelectedSeries(s);
        return;
      }
      cinemaApi
        .getSeriesDetail(rec.contentId)
        .then(({ series: fetched }) => setSelectedSeries(fetched))
        .catch(() => {});
    }
  };

  return (
    <div className="min-h-screen bg-[#08090c] text-[#f4f4f6] pb-20 md:pb-12">
      <header className="sticky top-0 z-30 border-b border-white/[0.08] bg-[#08090c]/90 backdrop-blur-md">
        <div className="mx-auto flex max-w-7xl items-center justify-between gap-6 px-4 sm:px-6 h-16">
          <button
            type="button"
            onClick={() => setActiveTab('home')}
            className="font-display text-lg font-bold tracking-tight text-white whitespace-nowrap shrink-0"
          >
            CINEMA
          </button>

          <nav aria-label="Primary navigation" className="hidden md:flex items-center gap-6">
            {navItems.map((item) => (
              <button
                key={item.id}
                type="button"
                onClick={() => setActiveTab(item.id)}
                className={`text-sm font-medium transition-colors whitespace-nowrap shrink-0 pb-0.5 ${
                  activeTab === item.id
                    ? 'text-white border-b-2 border-rose-500'
                    : 'text-zinc-400 hover:text-white'
                }`}
              >
                {item.label}
              </button>
            ))}
          </nav>

          <div className="flex items-center gap-3 shrink-0">
            <PWAInstallButton />
          </div>
        </div>
      </header>

      <main className="mx-auto max-w-7xl px-4 sm:px-6 pt-6 space-y-10">
        {bannerNotice && (
          <div
            role="status"
            className="flex items-center justify-between gap-4 rounded-xl border border-white/15 bg-[#111319] px-4 py-3 text-xs text-zinc-200"
          >
            <span>{bannerNotice}</span>
            <button
              type="button"
              onClick={() => setBannerNotice(null)}
              className="text-zinc-400 hover:text-white shrink-0"
            >
              Dismiss
            </button>
          </div>
        )}

        {activeTab === 'home' && (
          <div className="space-y-10">
            {/* Featured Hero */}
            {featured && (
              <section className="relative overflow-hidden rounded-2xl border border-white/[0.08] bg-[#111319] min-h-[340px] sm:min-h-[420px] flex items-end">
                {featured.backdropUrl && (
                  <img
                    src={featured.backdropUrl}
                    alt={featured.title}
                    referrerPolicy="no-referrer"
                    className="absolute inset-0 h-full w-full object-cover"
                  />
                )}
                <div className="absolute inset-0 bg-gradient-to-t from-[#08090c] via-[#08090c]/60 to-transparent" />
                <div className="absolute inset-0 bg-gradient-to-r from-[#08090c]/90 via-[#08090c]/40 to-transparent" />

                <div className="relative z-10 p-6 sm:p-10 max-w-2xl space-y-4">
                  <div className="flex flex-wrap items-center gap-2 text-xs text-zinc-300 tabular-nums">
                    <span>Featured Now</span>
                    {featured.releaseYear && (
                      <>
                        <span aria-hidden="true">·</span>
                        <span>{featured.releaseYear}</span>
                      </>
                    )}
                    {featured.runtimeMinutes && (
                      <>
                        <span aria-hidden="true">·</span>
                        <span>{featured.runtimeMinutes} min</span>
                      </>
                    )}
                    <span aria-hidden="true">·</span>
                    <span>{getLanguageLabel(featured.language)}</span>
                    {featured.subtitleLanguages && featured.subtitleLanguages.length > 0 && (
                      <>
                        <span aria-hidden="true">·</span>
                        <span>Subtitles</span>
                      </>
                    )}
                    {featured.genres.length > 0 && (
                      <>
                        <span aria-hidden="true">·</span>
                        <span>{featured.genres.join(', ')}</span>
                      </>
                    )}
                  </div>

                  <h1 className="font-display text-3xl sm:text-5xl font-bold tracking-tight text-white text-balance">
                    {featured.title}
                  </h1>
                  <p className="text-sm sm:text-base text-zinc-300 line-clamp-3 leading-relaxed">
                    {featured.overview}
                  </p>

                  <div className="flex flex-wrap items-center gap-3 pt-1">
                    {featured.availability.playable && (
                      <button
                        type="button"
                        onClick={() => handlePlay('movie', featured.id, false)}
                        className="inline-flex items-center gap-2 rounded-lg bg-rose-600 px-5 py-2.5 text-sm font-semibold text-white hover:bg-rose-500 transition-colors whitespace-nowrap"
                      >
                        <Play className="h-4 w-4 fill-current" />
                        Watch Now
                      </button>
                    )}
                    <button
                      type="button"
                      onClick={() => setSelectedMovie(featured)}
                      className="inline-flex items-center gap-2 rounded-lg border border-white/20 bg-black/50 px-5 py-2.5 text-sm font-medium text-white hover:bg-white/10 transition-colors whitespace-nowrap backdrop-blur-sm"
                    >
                      <Info className="h-4 w-4" />
                      Details
                    </button>
                  </div>
                </div>
              </section>
            )}

            {/* Continue Watching */}
            {continueWatching.length > 0 && (
              <section className="space-y-4">
                <h2 className="font-display text-xl font-semibold text-white">Continue Watching</h2>
                <div className="grid grid-cols-2 sm:grid-cols-3 md:grid-cols-4 lg:grid-cols-5 gap-5">
                  {continueWatching.map((p) => {
                    const metrics = calculateProgressMetrics(p.positionSeconds, p.durationSeconds);
                    if (p.contentType === 'movie') {
                      const mov = movies.find((m) => m.id === p.contentId);
                      if (!mov) return null;
                      return (
                        <MediaPosterCard
                          key={p.id}
                          title={mov.title}
                          subtitle={`${metrics.percent}% watched`}
                          posterUrl={mov.posterUrl}
                          playable={mov.availability.playable}
                          isOfflineCached={offlineContentKeys.has(`movie:${mov.id}`)}
                          progressPercent={metrics.percent}
                          remainingText={formatRemaining(metrics.remainingSeconds)}
                          isTestFixture={mov.isTestFixture}
                          onSelect={() => setSelectedMovie(mov)}
                        />
                      );
                    }
                    const ser = series.find((s) =>
                      s.seasons.some((sea) => sea.episodes.some((e) => e.id === p.contentId)),
                    );
                    const ep = ser?.seasons.flatMap((sea) => sea.episodes).find((e) => e.id === p.contentId);
                    if (!ser || !ep) return null;
                    return (
                      <MediaPosterCard
                        key={p.id}
                        title={`${ser.title} · S${ep.seasonNumber}E${ep.episodeNumber}`}
                        subtitle={ep.title}
                        posterUrl={ser.posterUrl}
                        playable={ep.availability.playable}
                        isOfflineCached={offlineContentKeys.has(`episode:${ep.id}`)}
                        progressPercent={metrics.percent}
                        remainingText={formatRemaining(metrics.remainingSeconds)}
                        isTestFixture={ser.isTestFixture}
                        onSelect={() => setSelectedSeries(ser)}
                      />
                    );
                  })}
                </div>
              </section>
            )}

            {/* Shared Recommendations */}
            {recommendations.length > 0 && (
              <section className="space-y-4">
                <div className="flex items-center gap-2">
                  <Share2 className="h-4 w-4 text-rose-500" aria-hidden="true" />
                  <h2 className="font-display text-xl font-semibold text-white">Shared Recommendations</h2>
                </div>
                <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-3 gap-4">
                  {recommendations.map((rec) => (
                    <button
                      key={rec.id}
                      type="button"
                      onClick={() => handleOpenRecommendation(rec)}
                      className="flex items-start gap-3 rounded-xl border border-white/[0.08] bg-[#111319] p-3.5 text-left hover:border-white/20 transition-colors"
                    >
                      {rec.posterUrl && (
                        <img
                          src={rec.posterUrl}
                          alt={rec.title}
                          referrerPolicy="no-referrer"
                          className="h-16 w-12 rounded-md object-cover shrink-0"
                        />
                      )}
                      <div className="min-w-0 space-y-1">
                        <p className="text-sm font-semibold text-white truncate">{rec.title}</p>
                        <p className="text-xs text-zinc-300 line-clamp-2">{rec.note}</p>
                        <p className="text-[11px] text-zinc-500">Recommended by {rec.authorName}</p>
                      </div>
                    </button>
                  ))}
                </div>
              </section>
            )}

            {/* Movies */}
            <section className="space-y-4">
              <div className="flex flex-wrap items-center justify-between gap-4">
                <h2 className="font-display text-xl font-semibold text-white">Movies</h2>
                <div className="flex flex-wrap items-center gap-2.5">
                  <select
                    aria-label="Filter catalog by era"
                    value={selectedYearRange}
                    onChange={(e) => setSelectedYearRange(e.target.value as CatalogYearRange)}
                    className="rounded-lg border border-white/10 bg-[#111319] px-2.5 py-1.5 text-xs text-zinc-200 focus:border-rose-500 focus:outline-none"
                  >
                    <option value="all">All Years</option>
                    <option value="2000-2026">2000–2026</option>
                    <option value="2020-2026">2020–2026</option>
                    <option value="2010-2019">2010–2019</option>
                    <option value="2000-2009">2000–2009</option>
                    <option value="classic">Classics (&lt; 2000)</option>
                  </select>
                  <select
                    aria-label="Filter catalog by language"
                    value={selectedLanguage}
                    onChange={(e) => setSelectedLanguage(e.target.value)}
                    className="rounded-lg border border-white/10 bg-[#111319] px-2.5 py-1.5 text-xs text-zinc-200 focus:border-rose-500 focus:outline-none"
                  >
                    <option value="all">All Languages</option>
                    {availableLanguages.map((lang) => (
                      <option key={lang.code} value={lang.code}>
                        {lang.count > 0 ? `${lang.label} (${lang.count})` : lang.label}
                      </option>
                    ))}
                  </select>
                  <button
                    type="button"
                    disabled={scraping}
                    onClick={handleScrapeRefresh}
                    className="inline-flex items-center gap-1.5 rounded-lg border border-white/10 bg-white/5 px-2.5 py-1.5 text-xs font-medium text-zinc-300 hover:text-white hover:bg-white/10 disabled:opacity-50"
                  >
                    <RefreshCw className={`h-3.5 w-3.5 ${scraping ? 'animate-spin' : ''}`} />
                    {scraping ? 'Scraping...' : 'Scrape More'}
                  </button>
                  <button
                    type="button"
                    onClick={() => setActiveTab('movies')}
                    className="text-xs font-medium text-zinc-400 hover:text-white"
                  >
                    View all
                  </button>
                </div>
              </div>
              {loadingFeed && filteredMovies.length === 0 ? (
                <div className="grid grid-cols-2 sm:grid-cols-3 md:grid-cols-5 gap-5">
                  {[1, 2, 3, 4, 5].map((i) => (
                    <div key={i} className="aspect-[3/4] rounded-xl bg-white/5 animate-pulse" />
                  ))}
                </div>
              ) : filteredMovies.length === 0 ? (
                <div className="rounded-2xl border border-white/[0.08] bg-[#111319] p-8 text-center space-y-3">
                  <p className="text-sm text-zinc-300">
                    No matching {selectedLanguage === 'all' ? '' : `${getLanguageLabel(selectedLanguage)} `}movies cached yet.
                  </p>
                  <button
                    type="button"
                    disabled={scraping}
                    onClick={handleScrapeRefresh}
                    className="inline-flex items-center gap-1.5 rounded-lg bg-rose-600 px-4 py-2 text-xs font-semibold text-white hover:bg-rose-500 disabled:opacity-50"
                  >
                    <RefreshCw className={`h-3.5 w-3.5 ${scraping ? 'animate-spin' : ''}`} />
                    Scrape More Movies
                  </button>
                </div>
              ) : (
                <div className="grid grid-cols-2 sm:grid-cols-3 md:grid-cols-4 lg:grid-cols-5 gap-5">
                  {filteredMovies.map((m) => (
                    <MediaPosterCard
                      key={m.id}
                      title={m.title}
                      subtitle={`${m.releaseYear || 'Cinema'}${m.runtimeMinutes ? ` · ${m.runtimeMinutes}m` : ''} · ${getLanguageLabel(m.language)}${m.subtitleLanguages?.length ? ' · Subtitles' : ''}`}
                      posterUrl={m.posterUrl}
                      playable={m.availability.playable}
                      isOfflineCached={offlineContentKeys.has(`movie:${m.id}`)}
                      isTestFixture={m.isTestFixture}
                      onSelect={() => setSelectedMovie(m)}
                    />
                  ))}
                </div>
              )}
            </section>

            {/* Series */}
            <section className="space-y-4">
              <div className="flex items-center justify-between">
                <h2 className="font-display text-xl font-semibold text-white">Series</h2>
                <button
                  type="button"
                  onClick={() => setActiveTab('series')}
                  className="text-xs font-medium text-zinc-400 hover:text-white"
                >
                  View all
                </button>
              </div>
              {filteredSeries.length === 0 && !loadingFeed ? (
                <p className="text-sm text-zinc-400">
                  No {selectedLanguage === 'all' ? '' : `${getLanguageLabel(selectedLanguage)} `}series cached yet. Try "Scrape More" or choose All Languages.
                </p>
              ) : (
                <div className="grid grid-cols-2 sm:grid-cols-3 md:grid-cols-4 lg:grid-cols-5 gap-5">
                  {filteredSeries.map((s) => (
                    <MediaPosterCard
                      key={s.id}
                      title={s.title}
                      subtitle={`${s.firstAirYear || 'Series'} · ${s.seasons.length} Season${s.seasons.length === 1 ? '' : 's'} · ${getLanguageLabel(s.language)}`}
                      posterUrl={s.posterUrl}
                      playable={s.seasons.some((sea) => sea.episodes.some((ep) => ep.availability.playable))}
                      isTestFixture={s.isTestFixture}
                      onSelect={() => setSelectedSeries(s)}
                    />
                  ))}
                </div>
              )}
            </section>
          </div>
        )}

        {activeTab === 'movies' && (
          <section className="space-y-6">
            <div className="flex flex-wrap items-center justify-between gap-3 border-b border-white/[0.08] pb-5">
              <div className="flex items-center gap-3">
                <Clapperboard className="h-5 w-5 text-rose-500" aria-hidden="true" />
                <h1 className="font-display text-2xl sm:text-3xl font-bold tracking-tight text-white">Movies</h1>
              </div>
              <div className="flex flex-wrap items-center gap-2.5">
                <select
                  aria-label="Filter movies by era"
                  value={selectedYearRange}
                  onChange={(e) => setSelectedYearRange(e.target.value as CatalogYearRange)}
                  className="rounded-lg border border-white/10 bg-[#111319] px-2.5 py-1.5 text-xs text-zinc-200 focus:border-rose-500 focus:outline-none"
                >
                  <option value="all">All Years</option>
                  <option value="2000-2026">2000–2026</option>
                  <option value="2020-2026">2020–2026</option>
                  <option value="2010-2019">2010–2019</option>
                  <option value="2000-2009">2000–2009</option>
                  <option value="classic">Classics (&lt; 2000)</option>
                </select>
                <select
                  aria-label="Filter movies by language"
                  value={selectedLanguage}
                  onChange={(e) => setSelectedLanguage(e.target.value)}
                  className="rounded-lg border border-white/10 bg-[#111319] px-2.5 py-1.5 text-xs text-zinc-200 focus:border-rose-500 focus:outline-none"
                >
                  <option value="all">All Languages</option>
                  {availableLanguages.map((lang) => (
                    <option key={lang.code} value={lang.code}>
                      {lang.count > 0 ? `${lang.label} (${lang.count})` : lang.label}
                    </option>
                  ))}
                </select>
                <button
                  type="button"
                  disabled={scraping}
                  onClick={handleScrapeRefresh}
                  className="inline-flex items-center gap-1.5 rounded-lg border border-white/10 bg-white/5 px-3 py-1.5 text-xs font-medium text-zinc-200 hover:bg-white/10 disabled:opacity-50"
                >
                  <RefreshCw className={`h-3.5 w-3.5 ${scraping ? 'animate-spin' : ''}`} />
                  {scraping ? 'Scraping...' : 'Scrape More'}
                </button>
              </div>
            </div>
            <div className="grid grid-cols-2 sm:grid-cols-3 md:grid-cols-4 lg:grid-cols-5 gap-5">
              {filteredMovies.map((m) => (
                <MediaPosterCard
                  key={m.id}
                  title={m.title}
                  subtitle={`${m.releaseYear || 'Cinema'}${m.runtimeMinutes ? ` · ${m.runtimeMinutes}m` : ''} · ${getLanguageLabel(m.language)}${m.subtitleLanguages?.length ? ' · Subtitles' : ''}`}
                  posterUrl={m.posterUrl}
                  playable={m.availability.playable}
                  isOfflineCached={offlineContentKeys.has(`movie:${m.id}`)}
                  isTestFixture={m.isTestFixture}
                  onSelect={() => setSelectedMovie(m)}
                />
              ))}
            </div>
          </section>
        )}

        {activeTab === 'series' && (
          <section className="space-y-6">
            <div className="flex flex-wrap items-center justify-between gap-3 border-b border-white/[0.08] pb-5">
              <div className="flex items-center gap-3">
                <Tv className="h-5 w-5 text-rose-500" aria-hidden="true" />
                <h1 className="font-display text-2xl sm:text-3xl font-bold tracking-tight text-white">Series</h1>
              </div>
              <div className="flex flex-wrap items-center gap-2.5">
                <select
                  aria-label="Filter series by era"
                  value={selectedYearRange}
                  onChange={(e) => setSelectedYearRange(e.target.value as CatalogYearRange)}
                  className="rounded-lg border border-white/10 bg-[#111319] px-2.5 py-1.5 text-xs text-zinc-200 focus:border-rose-500 focus:outline-none"
                >
                  <option value="all">All Years</option>
                  <option value="2000-2026">2000–2026</option>
                  <option value="2020-2026">2020–2026</option>
                  <option value="2010-2019">2010–2019</option>
                  <option value="2000-2009">2000–2009</option>
                  <option value="classic">Classics (&lt; 2000)</option>
                </select>
                <select
                  aria-label="Filter series by language"
                  value={selectedLanguage}
                  onChange={(e) => setSelectedLanguage(e.target.value)}
                  className="rounded-lg border border-white/10 bg-[#111319] px-2.5 py-1.5 text-xs text-zinc-200 focus:border-rose-500 focus:outline-none"
                >
                  <option value="all">All Languages</option>
                  {availableLanguages.map((lang) => (
                    <option key={lang.code} value={lang.code}>
                      {lang.count > 0 ? `${lang.label} (${lang.count})` : lang.label}
                    </option>
                  ))}
                </select>
                <button
                  type="button"
                  disabled={scraping}
                  onClick={handleScrapeRefresh}
                  className="inline-flex items-center gap-1.5 rounded-lg border border-white/10 bg-white/5 px-3 py-1.5 text-xs font-medium text-zinc-200 hover:bg-white/10 disabled:opacity-50"
                >
                  <RefreshCw className={`h-3.5 w-3.5 ${scraping ? 'animate-spin' : ''}`} />
                  {scraping ? 'Scraping...' : 'Scrape More'}
                </button>
              </div>
            </div>
            <div className="grid grid-cols-2 sm:grid-cols-3 md:grid-cols-4 lg:grid-cols-5 gap-5">
              {filteredSeries.map((s) => (
                <MediaPosterCard
                  key={s.id}
                  title={s.title}
                  subtitle={`${s.firstAirYear || 'Series'} · ${s.seasons.length} Season${s.seasons.length === 1 ? '' : 's'} · ${getLanguageLabel(s.language)}`}
                  posterUrl={s.posterUrl}
                  playable={s.seasons.some((sea) => sea.episodes.some((ep) => ep.availability.playable))}
                  isTestFixture={s.isTestFixture}
                  onSelect={() => setSelectedSeries(s)}
                />
              ))}
            </div>
          </section>
        )}

        {activeTab === 'search' && (
          <SearchView
            offlineContentKeys={offlineContentKeys}
            onSelectMovie={(m) => setSelectedMovie(m)}
            onSelectSeries={(s) => setSelectedSeries(s)}
          />
        )}

        {activeTab === 'downloads' && (
          <DownloadsView
            entries={offlineEntries}
            onPause={async (assetId) => {
              await pauseOfflineDownload(assetId);
              await refreshOfflineList();
            }}
            onResumeOrRetry={(entry) =>
              handleDownload(entry.contentType, entry.contentId, entry.title, entry.posterUrl)
            }
            onDelete={async (assetId) => {
              await deleteOfflineDownload(assetId);
              await refreshOfflineList();
            }}
            onPlayOffline={(entry) =>
              handlePlayOffline(entry.assetId, entry.contentType, entry.contentId, entry.title)
            }
          />
        )}
      </main>

      {/* Mobile Bottom Thumb-Zone Tab Bar */}
      <nav
        aria-label="Mobile navigation"
        className="md:hidden fixed bottom-0 left-0 right-0 z-30 border-t border-white/[0.08] bg-[#08090c]/95 backdrop-blur-md grid grid-cols-5 h-14"
      >
        {navItems.slice(0, 5).map((item) => {
          const Icon = item.icon;
          const active = activeTab === item.id;
          return (
            <button
              key={item.id}
              type="button"
              onClick={() => setActiveTab(item.id)}
              className={`flex flex-col items-center justify-center min-h-[44px] ${
                active ? 'text-rose-500' : 'text-zinc-400'
              }`}
            >
              <Icon className="h-4 w-4" aria-hidden="true" />
              <span className="text-[10px] font-medium mt-0.5">{item.label}</span>
            </button>
          );
        })}
      </nav>

      <OfflineIndicator onOpenDownloads={() => setActiveTab('downloads')} />

      {(selectedMovie || selectedSeries) && (
        <DetailModal
          movie={selectedMovie}
          series={selectedSeries}
          progressMap={progressMap}
          watchlistKeys={watchlistKeys}
          favoriteKeys={favoriteKeys}
          offlineEntries={offlineEntries}
          onClose={() => {
            setSelectedMovie(null);
            setSelectedSeries(null);
          }}
          onPlay={(cType, cId, zero) => {
            setSelectedMovie(null);
            setSelectedSeries(null);
            handlePlay(cType, cId, zero);
          }}
          onPlayOffline={(assetId, cType, cId, title) => {
            setSelectedMovie(null);
            setSelectedSeries(null);
            handlePlayOffline(assetId, cType, cId, title);
          }}
          onDownload={handleDownload}
          onToggleWatchlist={async (cType, cId) => {
            await cinemaApi.toggleWatchlist(cType, cId);
            await loadFeed();
          }}
          onToggleFavorite={async (cType, cId) => {
            await cinemaApi.toggleFavorite(cType, cId);
            await loadFeed();
          }}
          onRecommendationCreated={() => {
            loadFeed();
          }}
        />
      )}

      {playerSession && (
        <VideoPlayerModal
          session={playerSession}
          preferences={preferences}
          onClose={() => setPlayerSession(null)}
          onProgressSynced={() => {
            if (isOnline) loadFeed();
          }}
          onPlayNextEpisode={(epId) => handlePlay('episode', epId, true)}
          onSubtitleLanguageChange={(lang) => {
            setPreferences((prev) => ({ ...prev, subtitleLanguage: lang }));
            try {
              window.localStorage.setItem('cinema_subtitle_lang_v1', lang);
            } catch {
              // Ignore storage error
            }
          }}
        />
      )}
    </div>
  );
}
