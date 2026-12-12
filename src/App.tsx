import React, { lazy, Suspense, useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  ArrowLeft,
  Bookmark,
  Check,
  ChevronDown,
  Clapperboard,
  Download,
  ExternalLink,
  Heart,
  Home,
  RefreshCw,
  Search,
  Share2,
  ShieldCheck,
  Tv,
  User,
  X,
} from 'lucide-react';
import { calculateProgressMetrics } from '../packages/playback/src/sync.ts';
import {
  getNativeMedia3Bridge,
  type GitHubUpdateCheck,
  type GitHubUpdateProgress,
} from '../packages/playback/src/native-bridge.ts';
import {
  type CatalogYearRange,
  getLanguageLabel,
  isEnglishOrHindiCode,
  languageCodesMatch,
  matchesYearRange,
  normalizeLanguageCode,
  selectBestStreamForAudioAndPixels,
} from '../services/metadata/src/language-utils.ts';
import type {
  MovieItem,
  RecommendationRecord,
  SeriesItem,
  UserPreferences,
  WatchProgressRecord,
} from '../packages/shared/src/types.ts';
import { CarouselRow } from './components/CarouselRow.tsx';
import { HeroBillboard } from './components/HeroBillboard.tsx';
import { MediaPosterCard } from './components/MediaPosterCard.tsx';
import { OfflineIndicator } from './components/OfflineIndicator.tsx';
import { PWAInstallButton } from './components/PWAInstallButton.tsx';
import type { PlayerSessionInput } from './components/VideoPlayerModal.tsx';

const DetailModal = lazy(() => import('./components/DetailModal.tsx').then((m) => ({ default: m.DetailModal })));
const DownloadsView = lazy(() => import('./components/DownloadsView.tsx').then((m) => ({ default: m.DownloadsView })));
const ProfileView = lazy(() => import('./components/ProfileView.tsx').then((m) => ({ default: m.ProfileView })));
const SearchView = lazy(() => import('./components/SearchView.tsx').then((m) => ({ default: m.SearchView })));
const VideoPlayerModal = lazy(() =>
  import('./components/VideoPlayerModal.tsx').then((m) => ({ default: m.VideoPlayerModal })),
);
import {
  cinemaApi,
  evaluateAutoUpdateAction,
  type HomeFeedPayload,
} from './lib/api.ts';
import { isStrictEnHiCatalogMovie, isStrictEnHiCatalogSeries } from './lib/client-scraper.ts';
import {
  deleteOfflineDownload,
  getOfflinePlayableByContent,
  getOfflinePlayableMedia,
  listOfflineDownloads,
  type OfflineDownloadEntry,
  pauseOfflineDownload,
  purgeStaleNonEnHiOfflineCaches,
  resumeOfflineDownload,
  saveNativeDownloadMetadata,
  startOfflineDownload,
} from './lib/offline-downloads.ts';
import { computeDeterministicRecommendations } from './lib/recommendations.ts';
import {
  FIFTEEN_MINUTES_MS,
  readPersistentState,
  writePersistentState,
} from './lib/persistent-state.ts';
import {
  createHouseholdProfile,
  deleteHouseholdProfile,
  getActiveProfileId,
  type HouseholdProfile,
  isKidsSafeMovie,
  isKidsSafeSeries,
  loadHouseholdProfiles,
  setActiveProfileId,
  toggleHouseholdProfileKidsMode,
} from './lib/profiles.ts';
import { getDirectoryPathForState, type MainTab, parseCinemaRoute } from './lib/routing.ts';
import { useOnlineStatus } from './lib/useOnlineStatus.ts';

const DEFAULT_PREFS: UserPreferences = {
  userId: '',
  preferredQuality: 'auto',
  autoplayNext: true,
  subtitleLanguage: 'en',
  subtitleSize: 'medium',
  audioLanguage: 'en',
  smartDownloads: true,
  wifiOnlyDownloads: true,
  downloadQuality: 'standard',
  downloadAudioMode: 'both',
};

const PRESET_LANGUAGES = ['en', 'hi'];

const ERA_FILTER_OPTIONS: Array<{ value: CatalogYearRange; label: string }> = [
  { value: 'all', label: 'All Years' },
  { value: '2000-2026', label: '2000–2026' },
  { value: '2020-2026', label: '2020–2026' },
  { value: '2010-2019', label: '2010–2019' },
  { value: '2000-2009', label: '2000–2009' },
  { value: 'classic', label: 'Classics (< 2000)' },
];

function formatRemaining(seconds: number): string {
  if (seconds <= 0) return '';
  if (seconds < 60) return `${seconds}s left`;
  return `${Math.ceil(seconds / 60)}m left`;
}

function sanitizeStrictEnHiLang(raw: string | null | undefined, allowOff = false): string {
  const trimmed = (raw || '').trim();
  if (allowOff && trimmed.toLowerCase() === 'off') return 'off';
  const norm = normalizeLanguageCode(trimmed, 'en');
  return isEnglishOrHindiCode(norm) ? norm : 'en';
}

function readSavedSubtitleLang(): string {
  try {
    return sanitizeStrictEnHiLang(readPersistentState('cinema_subtitle_lang_v1'), true);
  } catch {
    return 'en';
  }
}

function readSavedSubtitleSize(): 'small' | 'medium' | 'large' {
  try {
    const val = readPersistentState('cinema_subtitle_size_v1');
    if (val === 'small' || val === 'medium' || val === 'large') return val;
  } catch {
    // Ignore storage error
  }
  return 'medium';
}

function readSavedAudioLang(): string {
  try {
    return sanitizeStrictEnHiLang(readPersistentState('cinema_audio_lang_v1'), false);
  } catch {
    return 'en';
  }
}

function readSavedPreferredQuality(): string {
  try {
    return readPersistentState('cinema_preferred_quality_v1') || 'auto';
  } catch {
    return 'auto';
  }
}

function readSavedAutoplayNext(): boolean {
  try {
    const raw = readPersistentState('cinema_autoplay_next_v1');
    return raw === null ? true : raw !== 'false';
  } catch {
    return true;
  }
}

function readSavedSmartDownloads(): boolean {
  try {
    const raw = readPersistentState('cinema_smart_downloads_v1');
    return raw === null ? true : raw !== 'false';
  } catch {
    return true;
  }
}

function readSavedWifiOnlyDownloads(): boolean {
  try {
    const raw = readPersistentState('cinema_wifi_only_downloads_v1');
    return raw === null ? true : raw !== 'false';
  } catch {
    return true;
  }
}

function readSavedDownloadQuality(): 'standard' | 'high' {
  try {
    const raw = readPersistentState('cinema_download_quality_v1');
    if (raw === 'high' || raw === 'standard') return raw;
  } catch {
    // Ignore storage error
  }
  return 'standard';
}

function readSavedDownloadAudioMode(): 'both' | 'en' | 'hi' {
  try {
    const raw = readPersistentState('cinema_download_audio_mode_v1');
    if (raw === 'both' || raw === 'en' || raw === 'hi') return raw;
  } catch {
    // Ignore storage error
  }
  return 'both';
}

function isUnmeteredOrWifiConnection(): boolean {
  if (typeof navigator === 'undefined') return true;
  const conn = (navigator as Navigator & { connection?: { type?: string; saveData?: boolean } }).connection;
  if (!conn) return true;
  if (conn.saveData) return false;
  if (conn.type && conn.type === 'cellular') return false;
  return true;
}

const OTA_CHECK_INTERVAL_MS = 2 * 60 * 1000;

export default function App() {
  const isOnline = useOnlineStatus();
  const [preferences, setPreferences] = useState<UserPreferences>(() => ({
    ...DEFAULT_PREFS,
    preferredQuality: typeof window !== 'undefined' ? readSavedPreferredQuality() : 'auto',
    autoplayNext: typeof window !== 'undefined' ? readSavedAutoplayNext() : true,
    subtitleLanguage: typeof window !== 'undefined' ? readSavedSubtitleLang() : 'en',
    subtitleSize: typeof window !== 'undefined' ? readSavedSubtitleSize() : 'medium',
    audioLanguage: typeof window !== 'undefined' ? readSavedAudioLang() : 'en',
    smartDownloads: typeof window !== 'undefined' ? readSavedSmartDownloads() : true,
    wifiOnlyDownloads: typeof window !== 'undefined' ? readSavedWifiOnlyDownloads() : true,
    downloadQuality: typeof window !== 'undefined' ? readSavedDownloadQuality() : 'standard',
    downloadAudioMode: typeof window !== 'undefined' ? readSavedDownloadAudioMode() : 'both',
  }));
  const [activeTab, setActiveTab] = useState<MainTab>(() => {
    if (typeof window === 'undefined') return 'home';
    return parseCinemaRoute(window.location.pathname, window.location.search).tab || 'home';
  });
  const [selectedLanguage, setSelectedLanguage] = useState<string>('all');
  const [selectedYearRange, setSelectedYearRange] = useState<CatalogYearRange>('all');
  const [selectedGenre, setSelectedGenre] = useState<string>('All');
  const [homeFocusTab, setHomeFocusTab] = useState<'all' | 'movies' | 'series' | 'hindi' | 'toprated'>('all');
  const [profiles, setProfiles] = useState<HouseholdProfile[]>(() =>
    typeof window !== 'undefined' ? loadHouseholdProfiles() : [],
  );
  const [activeProfileId, setActiveProfileIdState] = useState<string>(() =>
    typeof window !== 'undefined' ? getActiveProfileId() : 'primary',
  );
  const [profileMenuOpen, setProfileMenuOpen] = useState(false);
  const [feed, setFeed] = useState<HomeFeedPayload | null>(null);
  const [loadingFeed, setLoadingFeed] = useState(true);
  const [scraping, setScraping] = useState(false);
  const [scrapePage, setScrapePage] = useState(7);
  const [bannerNotice, setBannerNotice] = useState<string | null>(null);

  const [selectedMovie, setSelectedMovie] = useState<MovieItem | null>(null);
  const [selectedSeries, setSelectedSeries] = useState<SeriesItem | null>(null);
  const [playerSession, setPlayerSession] = useState<PlayerSessionInput | null>(null);
  const [filterSheet, setFilterSheet] = useState<'none' | 'language' | 'era'>('none');
  const [offlineEntries, setOfflineEntries] = useState<OfflineDownloadEntry[]>([]);
  const [handledDeepLink, setHandledDeepLink] = useState(false);
  const [backSyncTick, setBackSyncTick] = useState(0);
  const [autoUpdateProgress, setAutoUpdateProgress] = useState<GitHubUpdateProgress | null>(null);
  const [autoUpdatePrompt, setAutoUpdatePrompt] = useState<{
    version: string;
    releaseNotes: string;
    releaseUrl: string;
    apkDownloadUrl?: string;
    sizeBytes: number;
    error?: string;
    needsPermission?: boolean;
    installing?: boolean;
    installerLaunched?: boolean;
  } | null>(null);
  const dismissedUpdateVersionRef = useRef<string | null>(null);
  const appliedOtaVersionRef = useRef<string | null>(null);
  const lastUpdateCheckAtRef = useRef<number>(0);
  const autoUpdateCheckInFlightRef = useRef(false);
  const pendingUpdateCheckRef = useRef<GitHubUpdateCheck | null>(null);
  const smartDownloadedCompletedRef = useRef<Set<string>>(new Set());

  const hasBackLayer = Boolean(
    playerSession ||
      autoUpdatePrompt ||
      selectedMovie ||
      selectedSeries ||
      filterSheet !== 'none' ||
      activeTab !== 'home',
  );
  const backHandlerRef = useRef<() => boolean>(() => false);
  backHandlerRef.current = () => {
    if (playerSession) {
      window.dispatchEvent(new CustomEvent('cinema:player-back'));
      return true;
    }
    if (autoUpdatePrompt) {
      dismissedUpdateVersionRef.current = autoUpdatePrompt.version;
      setAutoUpdatePrompt(null);
      return true;
    }
    if (selectedMovie || selectedSeries) {
      setSelectedMovie(null);
      setSelectedSeries(null);
      return true;
    }
    if (filterSheet !== 'none') {
      setFilterSheet('none');
      return true;
    }
    if (activeTab !== 'home') {
      setActiveTab('home');
      return true;
    }
    return false;
  };

  useEffect(() => {
    if (typeof window === 'undefined') return;
    const win = window as Window & {
      __cinemaBackActive?: boolean;
      CinemaBackBridge?: { setHasBackLayer?: (active: boolean) => void };
    };
    win.__cinemaBackActive = hasBackLayer;
    try {
      win.CinemaBackBridge?.setHasBackLayer?.(hasBackLayer);
    } catch {
      // Ignore bridge errors in web browser
    }
  }, [hasBackLayer]);

  const historyOverlayPushedRef = useRef(false);
  const ignoreNextPopStateRef = useRef(false);

  useEffect(() => {
    if (typeof window === 'undefined') return;
    if (hasBackLayer && !historyOverlayPushedRef.current) {
      try {
        window.history.pushState({ cinemaLayer: true }, '');
        historyOverlayPushedRef.current = true;
      } catch {
        // Ignore history restrictions
      }
    } else if (!hasBackLayer && historyOverlayPushedRef.current) {
      historyOverlayPushedRef.current = false;
      if (window.history.state?.cinemaLayer) {
        ignoreNextPopStateRef.current = true;
        window.history.back();
      }
    }
  }, [hasBackLayer, backSyncTick]);

  useEffect(() => {
    if (typeof window === 'undefined' || !handledDeepLink) return;
    const nextPath = getDirectoryPathForState({
      activeTab,
      selectedMovieId: selectedMovie?.id,
      selectedSeriesId: selectedSeries?.id,
    });
    if (window.location.pathname !== nextPath || window.location.search) {
      try {
        window.history.replaceState(window.history.state, '', nextPath);
      } catch {
        // Ignore history restrictions
      }
    }
  }, [activeTab, selectedMovie?.id, selectedSeries?.id, handledDeepLink]);

  useEffect(() => {
    if (typeof window === 'undefined') return;
    const onNativeBack = () => {
      backHandlerRef.current();
    };
    const onPopState = () => {
      if (ignoreNextPopStateRef.current) {
        ignoreNextPopStateRef.current = false;
        return;
      }
      historyOverlayPushedRef.current = false;
      backHandlerRef.current();
      setBackSyncTick((t) => t + 1);
    };
    const onAppPause = () => {
      cinemaApi.flushOfflineProgress().catch(() => {});
    };
    window.addEventListener('cinema:native-back', onNativeBack);
    window.addEventListener('cinema:app-pause', onAppPause);
    window.addEventListener('popstate', onPopState);
    return () => {
      window.removeEventListener('cinema:native-back', onNativeBack);
      window.removeEventListener('cinema:app-pause', onAppPause);
      window.removeEventListener('popstate', onPopState);
    };
  }, []);

  const refreshOfflineList = useCallback(async () => {
    const items = await listOfflineDownloads().catch(() => []);
    setOfflineEntries(items);
  }, []);

  const lastFeedRefreshAtRef = useRef<number>(Date.now());
  const playerSessionRef = useRef<PlayerSessionInput | null>(null);
  playerSessionRef.current = playerSession;

  const loadFeed = useCallback(async () => {
    setLoadingFeed(true);
    try {
      const homeData = await cinemaApi.getHomeFeed();
      lastFeedRefreshAtRef.current = Date.now();
      const strictMovies = homeData.movies.filter((m) => isStrictEnHiCatalogMovie(m));
      const strictSeries = homeData.series.filter((s) => isStrictEnHiCatalogSeries(s));
      const validMovieIds = new Set(strictMovies.map((m) => m.id));
      const validSeriesIds = new Set(strictSeries.map((s) => s.id));
      const validEpisodeIds = new Set(
        strictSeries.flatMap((s) => s.seasons.flatMap((sea) => sea.episodes.map((ep) => ep.id))),
      );
      const isValidProgressItem = (p: WatchProgressRecord) =>
        p.contentType === 'movie' ? validMovieIds.has(p.contentId) : validEpisodeIds.has(p.contentId);
      const isValidSavedItem = (w: { contentType: 'movie' | 'series'; contentId: string }) =>
        w.contentType === 'movie' ? validMovieIds.has(w.contentId) : validSeriesIds.has(w.contentId);
      const strictFeatured =
        homeData.featured && validMovieIds.has(homeData.featured.id)
          ? homeData.featured
          : strictMovies.find((m) => m.isFeatured && m.availability.playable) || strictMovies[0] || null;

      setFeed({
        ...homeData,
        featured: strictFeatured,
        movies: strictMovies,
        series: strictSeries,
        continueWatching: (homeData.continueWatching || []).filter(isValidProgressItem),
        recentlyWatched: (homeData.recentlyWatched || []).filter(isValidProgressItem),
        watchlist: (homeData.watchlist || []).filter(isValidSavedItem),
        favorites: (homeData.favorites || []).filter(isValidSavedItem),
        recommendations: (homeData.recommendations || []).filter(isValidSavedItem),
      });
    } catch (err) {
      setBannerNotice(err instanceof Error ? err.message : 'Unable to refresh catalogue.');
    } finally {
      setLoadingFeed(false);
    }
  }, []);

  useEffect(() => {
    refreshOfflineList();
  }, [refreshOfflineList]);

  const hasActiveDownloads = useMemo(
    () => offlineEntries.some((e) => e.status === 'queued' || e.status === 'downloading'),
    [offlineEntries],
  );

  useEffect(() => {
    const shouldPollNative =
      Boolean(getNativeMedia3Bridge()) &&
      (activeTab === 'downloads' || Boolean(selectedMovie) || Boolean(selectedSeries) || hasActiveDownloads);
    if (!shouldPollNative) return;
    const timer = window.setInterval(() => {
      refreshOfflineList();
    }, 1200);
    return () => window.clearInterval(timer);
  }, [activeTab, selectedMovie, selectedSeries, hasActiveDownloads, refreshOfflineList]);

  const triggerOtaHotReload = useCallback((version: string) => {
    const nativeBridge = getNativeMedia3Bridge();
    if (!nativeBridge) return;
    if (appliedOtaVersionRef.current === version) return;
    appliedOtaVersionRef.current = version;
    setBannerNotice(`Updated to v${version} · Reloading...`);
    window.setTimeout(() => {
      nativeBridge.applyOtaUpdate().catch(() => {});
    }, 350);
  }, []);

  const runAutomaticUpdateCycle = useCallback(async (force = false) => {
    const nativeBridge = getNativeMedia3Bridge();
    if (!nativeBridge) return;
    if (autoUpdateCheckInFlightRef.current) return;

    const prog = await nativeBridge.getGitHubUpdateProgress().catch(() => null);
    if (prog && prog.status !== 'idle') {
      setAutoUpdateProgress(prog);
    }

    if (typeof navigator !== 'undefined' && navigator.onLine === false) {
      if (prog?.status === 'ota_ready' && prog.readyVersion && !playerSessionRef.current) {
        triggerOtaHotReload(prog.readyVersion);
      } else if (
        prog?.status === 'ready' &&
        prog.readyVersion &&
        !playerSessionRef.current &&
        dismissedUpdateVersionRef.current !== prog.readyVersion
      ) {
        setAutoUpdatePrompt({
          version: prog.readyVersion,
          releaseNotes: '',
          releaseUrl: 'https://github.com/sdxbyte/Cinema/releases/latest',
          apkDownloadUrl: 'https://github.com/sdxbyte/Cinema/releases/latest/download/cinema-universal.apk',
          sizeBytes: prog.totalBytes || 0,
        });
      }
      return;
    }

    const now = Date.now();
    if (!force && lastUpdateCheckAtRef.current > 0 && now - lastUpdateCheckAtRef.current < OTA_CHECK_INTERVAL_MS) {
      return;
    }

    autoUpdateCheckInFlightRef.current = true;
    try {
      const check = await nativeBridge.checkGitHubUpdate();
      lastUpdateCheckAtRef.current = Date.now();
      pendingUpdateCheckRef.current = check;

      const action = evaluateAutoUpdateAction(check, prog, dismissedUpdateVersionRef.current);
      if (action === 'apply_ota_reload') {
        if (!playerSessionRef.current) {
          triggerOtaHotReload(check.latestVersion);
        }
      } else if (action === 'start_ota_download' && check.webBundleDownloadUrl) {
        await nativeBridge.downloadOtaWebBundle({
          webBundleDownloadUrl: check.webBundleDownloadUrl,
          expectedSha256: check.webBundleSha256 || null,
          targetVersion: check.latestVersion,
          expectedSizeBytes: check.webBundleSizeBytes || 0,
        });
        setAutoUpdateProgress({
          status: 'downloading',
          bytesDownloaded: 0,
          totalBytes: check.webBundleSizeBytes || 0,
          percent: 0,
          readyVersion: check.latestVersion,
          updateKind: 'ota_web',
        });
      } else if (action === 'prompt_install') {
        if (!playerSessionRef.current) {
          setAutoUpdatePrompt({
            version: check.latestVersion,
            releaseNotes: check.releaseNotes,
            releaseUrl: check.releaseUrl,
            apkDownloadUrl: check.apkDownloadUrl,
            sizeBytes: check.apkSizeBytes,
          });
        }
      } else if (action === 'start_download' && check.apkDownloadUrl) {
        await nativeBridge.downloadGitHubUpdate({
          apkDownloadUrl: check.apkDownloadUrl,
          expectedSha256: check.expectedSha256 || null,
          targetVersion: check.latestVersion,
          expectedSizeBytes: check.apkSizeBytes || 0,
        });
        setAutoUpdateProgress({
          status: 'downloading',
          bytesDownloaded: 0,
          totalBytes: check.apkSizeBytes || 0,
          percent: 0,
          readyVersion: check.latestVersion,
          updateKind: 'apk',
        });
      }
    } catch {
      // Background update check stays silent on transient network hiccups
    } finally {
      autoUpdateCheckInFlightRef.current = false;
    }
  }, [triggerOtaHotReload]);

  useEffect(() => {
    const nativeBridge = getNativeMedia3Bridge();
    if (!nativeBridge) return;
    if (!autoUpdateProgress || (autoUpdateProgress.status !== 'downloading' && autoUpdateProgress.status !== 'verifying')) {
      return;
    }
    const timer = window.setInterval(() => {
      nativeBridge
        .getGitHubUpdateProgress()
        .then((prog) => {
          setAutoUpdateProgress(prog);
          const check = pendingUpdateCheckRef.current;
          const targetVer = check?.latestVersion || prog.readyVersion || 'latest';
          if (prog.status === 'ota_ready') {
            if (!playerSessionRef.current) {
              triggerOtaHotReload(targetVer);
            }
          } else if (prog.status === 'ready') {
            if (
              !playerSessionRef.current &&
              dismissedUpdateVersionRef.current !== targetVer
            ) {
              setAutoUpdatePrompt({
                version: targetVer,
                releaseNotes: check?.releaseNotes || '',
                releaseUrl: check?.releaseUrl || 'https://github.com/sdxbyte/Cinema/releases/latest',
                apkDownloadUrl: check?.apkDownloadUrl,
                sizeBytes: check?.apkSizeBytes || prog.totalBytes || 0,
              });
            }
          }
        })
        .catch(() => {});
    }, 500);
    return () => window.clearInterval(timer);
  }, [autoUpdateProgress, triggerOtaHotReload]);

  useEffect(() => {
    if (!isOnline) return;
    const preloadPlayer = () => {
      void import('./components/VideoPlayerModal.tsx');
    };
    if (activeTab === 'downloads' || offlineEntries.length > 0) {
      preloadPlayer();
      return;
    }
    const timer = window.setTimeout(preloadPlayer, 500);
    return () => window.clearTimeout(timer);
  }, [isOnline, activeTab, offlineEntries.length]);

  useEffect(() => {
    if (playerSession) return;
    if (!getNativeMedia3Bridge()) return;
    const check = pendingUpdateCheckRef.current;
    const targetVer = check?.latestVersion || autoUpdateProgress?.readyVersion;
    if (!targetVer) return;
    if (autoUpdateProgress?.status === 'ota_ready') {
      triggerOtaHotReload(targetVer);
      return;
    }
    if (autoUpdateProgress?.status !== 'ready' || autoUpdatePrompt) return;
    if (dismissedUpdateVersionRef.current === targetVer) return;
    setAutoUpdatePrompt({
      version: targetVer,
      releaseNotes: check?.releaseNotes || '',
      releaseUrl: check?.releaseUrl || 'https://github.com/sdxbyte/Cinema/releases/latest',
      apkDownloadUrl: check?.apkDownloadUrl,
      sizeBytes: check?.apkSizeBytes || autoUpdateProgress.totalBytes || 0,
    });
  }, [playerSession, autoUpdateProgress, autoUpdatePrompt, triggerOtaHotReload]);

  useEffect(() => {
    writePersistentState('cinema_audio_lang_v1', readSavedAudioLang());
    writePersistentState('cinema_subtitle_lang_v1', readSavedSubtitleLang());
    purgeStaleNonEnHiOfflineCaches().then(() => refreshOfflineList()).catch(() => {});
    loadFeed();
    const startupUpdateTimer = window.setTimeout(() => {
      runAutomaticUpdateCycle(true).catch(() => {});
    }, 2000);
    const onCatalogUpdated = () => {
      loadFeed();
    };
    const trigger15mAutoRefresh = () => {
      cinemaApi.runScheduledStandaloneSyncIfDue().catch(() => {});
      runAutomaticUpdateCycle(false).catch(() => {});
      if (
        !playerSessionRef.current &&
        Date.now() - lastFeedRefreshAtRef.current >= FIFTEEN_MINUTES_MS
      ) {
        loadFeed();
      }
    };
    const onOnline = () => {
      cinemaApi.flushOfflineProgress().catch(() => {});
      trigger15mAutoRefresh();
    };
    const onVisibilityOrResume = () => {
      if (typeof document === 'undefined' || document.visibilityState === 'visible') {
        trigger15mAutoRefresh();
      }
    };
    const syncTimer = window.setInterval(trigger15mAutoRefresh, 60 * 1000);
    const onInstallResult = (ev: Event) => {
      const detail = (ev as CustomEvent<{ ok?: boolean; message?: string }>).detail;
      if (detail && detail.ok === false && detail.message) {
        setAutoUpdatePrompt((prev) => (prev ? { ...prev, error: detail.message } : prev));
        setBannerNotice(detail.message);
      }
    };
    window.addEventListener('cinema:catalog-updated', onCatalogUpdated);
    window.addEventListener('cinema:install-result', onInstallResult);
    window.addEventListener('online', onOnline);
    window.addEventListener('cinema:app-resume', onVisibilityOrResume);
    if (typeof document !== 'undefined') {
      document.addEventListener('visibilitychange', onVisibilityOrResume);
    }
    return () => {
      window.clearTimeout(startupUpdateTimer);
      window.clearInterval(syncTimer);
      window.removeEventListener('cinema:catalog-updated', onCatalogUpdated);
      window.removeEventListener('cinema:install-result', onInstallResult);
      window.removeEventListener('online', onOnline);
      window.removeEventListener('cinema:app-resume', onVisibilityOrResume);
      if (typeof document !== 'undefined') {
        document.removeEventListener('visibilitychange', onVisibilityOrResume);
      }
    };
  }, [loadFeed, runAutomaticUpdateCycle]);

  const openDeepLinkRoute = useCallback(
    async (pathname: string, search: string) => {
      if (!feed) return;
      const parsed = parseCinemaRoute(pathname, search);
      if (parsed.tab) {
        setActiveTab(parsed.tab);
      }
      if (!parsed.recCode && !parsed.watch) return;

      const openTarget = async (type: 'movie' | 'series', id: string, banner?: string) => {
        if (type === 'movie') {
          let match = feed.movies.find((m) => m.id === id) || null;
          if (!match) {
            const fetched = await cinemaApi.getMovieDetail(id).catch(() => null);
            match = fetched?.movie || null;
          }
          if (match) setSelectedMovie(match);
        } else {
          let match = feed.series.find((s) => s.id === id) || null;
          if (!match) {
            const fetched = await cinemaApi.getSeriesDetail(id).catch(() => null);
            match = fetched?.series || null;
          }
          if (match) setSelectedSeries(match);
        }
        if (banner) setBannerNotice(banner);
      };

      if (parsed.recCode) {
        try {
          const { recommendation } = await cinemaApi.getRecommendationByCode(parsed.recCode);
          await openTarget(
            recommendation.contentType,
            recommendation.contentId,
            `${recommendation.authorName} recommended "${recommendation.title}": ${recommendation.note}`,
          );
          return;
        } catch {
          if (parsed.watch) {
            await openTarget(parsed.watch.contentType, parsed.watch.contentId);
          }
          return;
        }
      }

      if (parsed.watch) {
        await openTarget(parsed.watch.contentType, parsed.watch.contentId);
      }
    },
    [feed],
  );

  // Handle directory routes (/movies/:id, /series/:id, /share/:code, /watch/:typeAndId), query deep links, and Android App Links
  useEffect(() => {
    if (handledDeepLink || !feed) return;
    if (typeof window === 'undefined') return;

    setHandledDeepLink(true);
    const win = window as Window & { __cinemaPendingDeepLinkUrl?: string };
    if (win.__cinemaPendingDeepLinkUrl) {
      const pending = win.__cinemaPendingDeepLinkUrl;
      delete win.__cinemaPendingDeepLinkUrl;
      try {
        const u = new URL(pending);
        void openDeepLinkRoute(u.pathname, u.search);
        return;
      } catch {
        // Fall through to current window.location
      }
    }
    void openDeepLinkRoute(window.location.pathname, window.location.search);
  }, [feed, handledDeepLink, openDeepLinkRoute]);

  useEffect(() => {
    if (typeof window === 'undefined' || !feed) return;
    const onNativeDeepLink = (ev: Event) => {
      const detailUrl = (ev as CustomEvent<{ url?: string }>).detail?.url;
      if (!detailUrl) return;
      try {
        const u = new URL(detailUrl);
        void openDeepLinkRoute(u.pathname, u.search);
      } catch {
        // Ignore malformed deep link URLs
      }
    };
    window.addEventListener('cinema:deep-link', onNativeDeepLink);
    return () => window.removeEventListener('cinema:deep-link', onNativeDeepLink);
  }, [feed, openDeepLinkRoute]);

  const handleScrapeRefresh = async () => {
    setScraping(true);
    setBannerNotice(null);
    const pageToScrape = scrapePage;
    setScrapePage((p) => (p % 30) + 1);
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
    (episodeId: string): { id: string; title: string; overview?: string; stillUrl?: string | null } | null => {
      for (const s of feed?.series || []) {
        const allEps = s.seasons.flatMap((sea) => sea.episodes);
        const idx = allEps.findIndex((e) => e.id === episodeId);
        if (idx >= 0 && idx + 1 < allEps.length) {
          const next = allEps[idx + 1];
          return {
            id: next.id,
            title: `S${next.seasonNumber}E${next.episodeNumber} · ${next.title}`,
            overview: next.overview,
            stillUrl: next.stillUrl || s.backdropUrl || s.posterUrl,
          };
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
    let overview: string | undefined;
    let backdropUrl: string | null | undefined;
    let audioLanguage = 'en';
    let qualityLabel: string | undefined;
    let seriesContext: PlayerSessionInput['seriesContext'] = null;

    if (contentType === 'movie') {
      const m = feed?.movies.find((mov) => mov.id === contentId);
      if (m) {
        if (!isStrictEnHiCatalogMovie(m)) {
          setBannerNotice('Only English and Hindi spoken titles are permitted.');
          return;
        }
        title = m.title;
        subtitleText = m.releaseYear ? String(m.releaseYear) : undefined;
        overview = m.overview;
        backdropUrl = m.backdropUrl || m.posterUrl;
        audioLanguage = sanitizeStrictEnHiLang(m.language, false);
        qualityLabel = m.availability.qualities[0];
      }
    } else {
      for (const s of feed?.series || []) {
        const ep = s.seasons.flatMap((sea) => sea.episodes).find((e) => e.id === contentId);
        if (ep) {
          if (!isStrictEnHiCatalogSeries(s)) {
            setBannerNotice('Only English and Hindi spoken titles are permitted.');
            return;
          }
          title = s.title;
          subtitleText = `S${ep.seasonNumber}E${ep.episodeNumber} · ${ep.title}`;
          overview = ep.overview || s.overview;
          backdropUrl = ep.stillUrl || s.backdropUrl || s.posterUrl;
          audioLanguage = sanitizeStrictEnHiLang(s.language, false);
          qualityLabel = ep.availability.qualities[0];
          seriesContext = {
            seriesId: s.id,
            seriesTitle: s.title,
            seasons: s.seasons,
          };
          break;
        }
      }
    }

    const nextEp = contentType === 'episode' ? findNextEpisode(contentId) : null;
    const flatSeriesEpisodes = seriesContext
      ? seriesContext.seasons.flatMap((sea) =>
          sea.episodes.map((ep) => ({
            id: ep.id,
            seasonNumber: ep.seasonNumber,
            episodeNumber: ep.episodeNumber,
            title: ep.title,
            runtimeMinutes: ep.runtimeMinutes,
          })),
        )
      : undefined;

    const filterStrictTracks = (tracks: string[] | undefined, fallback: string) => {
      const cleaned = Array.from(
        new Set((tracks || []).map((t) => normalizeLanguageCode(t, '')).filter((t) => isEnglishOrHindiCode(t))),
      );
      return cleaned.length > 0 ? cleaned : [sanitizeStrictEnHiLang(fallback, false)];
    };

    const pickPreferredAudioLanguage = (tracks: string[] | undefined, fallback: string) => {
      const strictTracks = filterStrictTracks(tracks, fallback);
      return (
        strictTracks.find((t) => languageCodesMatch(t, preferences.audioLanguage)) ||
        strictTracks[0] ||
        sanitizeStrictEnHiLang(fallback, false)
      );
    };

    if (!isOnline) {
      const offline = await getOfflinePlayableByContent(contentType, contentId);
      if (offline) {
        const nativeBridge = getNativeMedia3Bridge();
        const resolvedAudioTracks = filterStrictTracks(offline.audioTracks, audioLanguage);
        const pickedOfflineLang = pickPreferredAudioLanguage(resolvedAudioTracks, audioLanguage);
        const strictOfflineSubs = offline.subtitles.filter((sub) => isEnglishOrHindiCode(sub.languageCode));
        const strictOfflineStreams = (offline.availableStreams || []).map((st) => ({
          ...st,
          audioTracks: filterStrictTracks(st.audioTracks, audioLanguage),
        }));
        const pickedOfflineStream =
          strictOfflineStreams.find((st) =>
            st.audioTracks.some((t) => languageCodesMatch(t, pickedOfflineLang)),
          ) || strictOfflineStreams[0];
        if (nativeBridge && offline.nativeLocalUri) {
          const res = await nativeBridge.playMedia({
            contentType,
            contentId,
            title,
            subtitleText,
            streamUrl: pickedOfflineStream?.streamUrl || offline.nativeLocalUri,
            offlineLocalUri: pickedOfflineStream?.streamUrl || offline.nativeLocalUri,
            cacheKey: offline.cacheKey || offline.assetId,
            format: pickedOfflineStream?.format || offline.format,
            qualityLabel: pickedOfflineStream?.qualityLabel || qualityLabel,
            audioLanguage: pickedOfflineLang,
            audioTracks: resolvedAudioTracks,
            availableStreams: strictOfflineStreams,
            preferredSubtitleLanguage: preferences.subtitleLanguage,
            preferredSubtitleSize: preferences.subtitleSize,
            preferredQuality: preferences.preferredQuality,
            startPositionSeconds,
            subtitles: strictOfflineSubs,
            nextEpisode: nextEp,
            episodes: flatSeriesEpisodes,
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
          if (res.completed) {
            void runSmartDownloadsTransition(contentType, contentId);
          }
          if (res.selectedEpisodeId) {
            await handlePlay('episode', res.selectedEpisodeId, false);
          }
          return;
        }
        setPlayerSession({
          contentType,
          contentId,
          title,
          subtitleText,
          overview,
          backdropUrl,
          streamUrl: pickedOfflineStream?.streamUrl || offline.objectUrl,
          format: pickedOfflineStream?.format || offline.format,
          qualityLabel: pickedOfflineStream?.qualityLabel || qualityLabel,
          audioLanguage: pickedOfflineLang,
          audioTracks: resolvedAudioTracks,
          availableStreams: strictOfflineStreams,
          startPositionSeconds,
          subtitles: strictOfflineSubs,
          isOfflinePlayback: true,
          nextEpisode: nextEp,
          seriesContext,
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
        preferredAudioLanguage: preferences.audioLanguage,
        action: 'stream',
      });
      const strictAuthTracks = filterStrictTracks(auth.audioTracks, audioLanguage);
      const strictAuthSubs = auth.subtitles.filter((sub) => isEnglishOrHindiCode(sub.languageCode));
      const strictAuthStreams = (auth.availableStreams || []).map((st) => ({
        ...st,
        audioTracks: filterStrictTracks(st.audioTracks, audioLanguage),
      }));
      const pickedAuthLang = pickPreferredAudioLanguage(strictAuthTracks, audioLanguage);

      const nativeBridge = getNativeMedia3Bridge();
      if (nativeBridge) {
        const res = await nativeBridge.playMedia({
          contentType,
          contentId,
          title,
          subtitleText,
          streamUrl: auth.streamUrl,
          format: auth.format,
          qualityLabel: auth.qualityLabel || qualityLabel,
          audioLanguage: pickedAuthLang,
          audioTracks: strictAuthTracks,
          availableStreams: strictAuthStreams,
          preferredSubtitleLanguage: preferences.subtitleLanguage,
          preferredSubtitleSize: preferences.subtitleSize,
          preferredQuality: preferences.preferredQuality,
          startPositionSeconds,
          subtitles: strictAuthSubs,
          nextEpisode: nextEp,
          episodes: flatSeriesEpisodes,
        });
        if (res.selectedSubtitleLanguage) {
          const safeSub = sanitizeStrictEnHiLang(res.selectedSubtitleLanguage, true);
          setPreferences((prev) => ({ ...prev, subtitleLanguage: safeSub }));
          writePersistentState('cinema_subtitle_lang_v1', safeSub);
        }
        if (res.selectedSubtitleSize) {
          setPreferences((prev) => ({ ...prev, subtitleSize: res.selectedSubtitleSize! }));
          writePersistentState('cinema_subtitle_size_v1', res.selectedSubtitleSize);
        }
        if (res.selectedAudioLanguage) {
          const safeAudio = sanitizeStrictEnHiLang(res.selectedAudioLanguage, false);
          setPreferences((prev) => ({ ...prev, audioLanguage: safeAudio }));
          writePersistentState('cinema_audio_lang_v1', safeAudio);
        }
        if (res.selectedQualityPreference) {
          setPreferences((prev) => ({ ...prev, preferredQuality: res.selectedQualityPreference! }));
          writePersistentState('cinema_preferred_quality_v1', res.selectedQualityPreference);
        }
        await cinemaApi.syncProgress({
          contentType,
          contentId,
          positionSeconds: res.lastPositionSeconds,
          durationSeconds: auth.durationSeconds,
          completed: res.completed,
          lastPlaybackAt: new Date().toISOString(),
        });
        await loadFeed();
        if (res.completed) {
          void runSmartDownloadsTransition(contentType, contentId);
        }
        if (res.selectedEpisodeId) {
          await handlePlay('episode', res.selectedEpisodeId, true);
        }
        return;
      }

      setPlayerSession({
        contentType,
        contentId,
        title,
        subtitleText,
        overview,
        backdropUrl,
        streamUrl: auth.streamUrl,
        format: auth.format,
        qualityLabel: auth.qualityLabel || qualityLabel,
        audioLanguage: pickedAuthLang,
        audioTracks: strictAuthTracks,
        availableStreams: strictAuthStreams,
        durationSeconds: auth.durationSeconds,
        startPositionSeconds,
        subtitles: strictAuthSubs,
        attributionText: auth.attributionText,
        nextEpisode: nextEp,
        seriesContext,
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

    let audioLanguage = 'en';
    let backdropUrl: string | null | undefined;
    let seriesContext: PlayerSessionInput['seriesContext'] = null;
    if (contentType === 'movie') {
      const m = feed?.movies.find((mov) => mov.id === contentId);
      if (m) {
        audioLanguage = m.language || 'en';
        backdropUrl = m.backdropUrl || m.posterUrl;
      }
    } else {
      for (const s of feed?.series || []) {
        const ep = s.seasons.flatMap((sea) => sea.episodes).find((e) => e.id === contentId);
        if (ep) {
          audioLanguage = s.language || 'en';
          backdropUrl = ep.stillUrl || s.backdropUrl || s.posterUrl;
          seriesContext = { seriesId: s.id, seriesTitle: s.title, seasons: s.seasons };
          break;
        }
      }
    }

    const nextEp = contentType === 'episode' ? findNextEpisode(contentId) : null;
    const flatSeriesEpisodes = seriesContext
      ? seriesContext.seasons.flatMap((sea) =>
          sea.episodes.map((ep) => ({
            id: ep.id,
            seasonNumber: ep.seasonNumber,
            episodeNumber: ep.episodeNumber,
            title: ep.title,
            runtimeMinutes: ep.runtimeMinutes,
          })),
        )
      : undefined;
    const nativeBridge = getNativeMedia3Bridge();
    const safeOfflineLang = sanitizeStrictEnHiLang(audioLanguage, false);
    const cleanedTracks = Array.from(
      new Set((media.audioTracks || []).map((t) => normalizeLanguageCode(t, '')).filter((t) => isEnglishOrHindiCode(t))),
    );
    const resolvedAudioTracks = cleanedTracks.length > 0 ? cleanedTracks : [safeOfflineLang];
    const pickedAudioLang =
      resolvedAudioTracks.find((t) => languageCodesMatch(t, preferences.audioLanguage)) ||
      resolvedAudioTracks[0] ||
      safeOfflineLang;
    const strictOfflineSubs = media.subtitles.filter((sub) => isEnglishOrHindiCode(sub.languageCode));
    const strictAvailableStreams = (media.availableStreams || []).map((st) => {
      const tracks = Array.from(
        new Set(st.audioTracks.map((t) => normalizeLanguageCode(t, '')).filter((t) => isEnglishOrHindiCode(t))),
      );
      return { ...st, audioTracks: tracks.length > 0 ? tracks : [safeOfflineLang] };
    });
    const pickedAudioStream =
      strictAvailableStreams.find((st) => st.audioTracks.some((t) => languageCodesMatch(t, pickedAudioLang))) ||
      strictAvailableStreams[0];
    if (nativeBridge && media.nativeLocalUri) {
      const res = await nativeBridge.playMedia({
        contentType,
        contentId,
        title,
        streamUrl: pickedAudioStream?.streamUrl || media.nativeLocalUri,
        offlineLocalUri: pickedAudioStream?.streamUrl || media.nativeLocalUri,
        cacheKey: media.cacheKey || assetId,
        format: pickedAudioStream?.format || media.format,
        qualityLabel: pickedAudioStream?.qualityLabel,
        audioLanguage: pickedAudioLang,
        audioTracks: resolvedAudioTracks,
        availableStreams: strictAvailableStreams,
        preferredSubtitleLanguage: preferences.subtitleLanguage,
        preferredSubtitleSize: preferences.subtitleSize,
        preferredQuality: preferences.preferredQuality,
        startPositionSeconds,
        subtitles: strictOfflineSubs,
        nextEpisode: nextEp,
        episodes: flatSeriesEpisodes,
      });
      if (res.selectedSubtitleLanguage) {
        const safeSub = sanitizeStrictEnHiLang(res.selectedSubtitleLanguage, true);
        setPreferences((prev) => ({ ...prev, subtitleLanguage: safeSub }));
        writePersistentState('cinema_subtitle_lang_v1', safeSub);
      }
      if (res.selectedSubtitleSize) {
        setPreferences((prev) => ({ ...prev, subtitleSize: res.selectedSubtitleSize! }));
        writePersistentState('cinema_subtitle_size_v1', res.selectedSubtitleSize);
      }
      if (res.selectedAudioLanguage) {
        const safeAudio = sanitizeStrictEnHiLang(res.selectedAudioLanguage, false);
        setPreferences((prev) => ({ ...prev, audioLanguage: safeAudio }));
        writePersistentState('cinema_audio_lang_v1', safeAudio);
      }
      if (res.selectedQualityPreference) {
        setPreferences((prev) => ({ ...prev, preferredQuality: res.selectedQualityPreference! }));
        writePersistentState('cinema_preferred_quality_v1', res.selectedQualityPreference);
      }
      await cinemaApi.syncProgress({
        contentType,
        contentId,
        positionSeconds: res.lastPositionSeconds,
        durationSeconds: 0,
        completed: res.completed,
        lastPlaybackAt: new Date().toISOString(),
      });
      await loadFeed();
      if (res.completed) {
        void runSmartDownloadsTransition(contentType, contentId);
      }
      if (res.selectedEpisodeId) {
        const offlineNext = offlineEntries.find(
          (d) => d.contentType === 'episode' && d.contentId === res.selectedEpisodeId && d.status === 'completed',
        );
        if (offlineNext) {
          await handlePlayOffline(offlineNext.assetId, 'episode', res.selectedEpisodeId, offlineNext.title);
        } else {
          await handlePlay('episode', res.selectedEpisodeId, true);
        }
      }
      return;
    }

    setPlayerSession({
      contentType,
      contentId,
      title,
      backdropUrl,
      streamUrl: pickedAudioStream?.streamUrl || media.objectUrl,
      format: pickedAudioStream?.format || media.format,
      qualityLabel: pickedAudioStream?.qualityLabel,
      audioLanguage: pickedAudioLang,
      audioTracks: resolvedAudioTracks,
      availableStreams: strictAvailableStreams,
      startPositionSeconds,
      subtitles: strictOfflineSubs,
      isOfflinePlayback: true,
      nextEpisode: nextEp,
      seriesContext,
    });
  };

  const handleDownload = async (
    contentType: 'movie' | 'episode',
    contentId: string,
    title: string,
    posterUrl: string | null,
  ) => {
    setBannerNotice(null);
    let seriesId: string | undefined;
    let seriesTitle: string | undefined;
    let seasonNumber: number | undefined;
    let episodeNumber: number | undefined;
    let contentAudioFallback = 'en';

    if (contentType === 'movie') {
      const m = feed?.movies.find((mov) => mov.id === contentId);
      if (m?.language) contentAudioFallback = m.language;
    } else {
      for (const s of feed?.series || []) {
        const ep = s.seasons.flatMap((sea) => sea.episodes).find((e) => e.id === contentId);
        if (ep) {
          seriesId = s.id;
          seriesTitle = s.title;
          seasonNumber = ep.seasonNumber;
          episodeNumber = ep.episodeNumber;
          if (s.language) contentAudioFallback = s.language;
          break;
        }
      }
    }

    try {
      const dlQualityMode = preferences.downloadQuality || 'standard';
      const dlAudioMode = preferences.downloadAudioMode || 'both';
      const maxDownloadHeight = dlQualityMode === 'high' ? 2160 : 720;
      const requestedQualityPref = dlQualityMode === 'high' ? '1080p' : '720p';
      const primaryAudioPref =
        dlAudioMode === 'en' ? 'en' : dlAudioMode === 'hi' ? 'hi' : preferences.audioLanguage || 'en';

      const auth = await cinemaApi.authorizePlayback({
        contentType,
        contentId,
        preferredQuality: requestedQualityPref,
        preferredAudioLanguage: primaryAudioPref,
        action: 'download',
      });

      const resolvedAudioTracks =
        auth.audioTracks && auth.audioTracks.length > 0 ? auth.audioTracks : [contentAudioFallback];
      const streamPool = (auth.availableStreams || []).filter(
        (st) => st.streamUrl && !st.streamUrl.includes('/api/media/remux'),
      );
      const pickedPrimary =
        selectBestStreamForAudioAndPixels(streamPool, primaryAudioPref, maxDownloadHeight) ||
        {
          assetId: auth.assetId,
          streamUrl: auth.streamUrl,
          format: auth.format,
          qualityLabel: auth.qualityLabel,
          fileSizeBytes: auth.fileSizeBytes,
          audioTracks: resolvedAudioTracks,
        };

      const nativeBridge = getNativeMedia3Bridge();
      const primaryMatchesPreferred = pickedPrimary.audioTracks.some((lang) =>
        languageCodesMatch(lang, primaryAudioPref),
      );
      const directMkv =
        nativeBridge &&
        streamPool.find(
          (st) =>
            st.format === 'mkv' &&
            (st.audioTracks.length > 1 ||
              (!primaryMatchesPreferred &&
                st.audioTracks.some((lang) => languageCodesMatch(lang, primaryAudioPref)))),
        );

      const dlAssetId = directMkv ? directMkv.assetId : pickedPrimary.assetId || auth.assetId;
      const dlUrl = directMkv ? directMkv.streamUrl : pickedPrimary.streamUrl || auth.streamUrl;
      const dlFormat = directMkv ? directMkv.format : pickedPrimary.format || auth.format;
      const dlQuality = directMkv ? directMkv.qualityLabel : pickedPrimary.qualityLabel || auth.qualityLabel;
      const dlTotalBytes = directMkv ? directMkv.fileSizeBytes : pickedPrimary.fileSizeBytes || auth.fileSizeBytes;
      const dlAudioTracks =
        directMkv && directMkv.audioTracks.length > 0
          ? directMkv.audioTracks
          : pickedPrimary.audioTracks.length > 0
            ? pickedPrimary.audioTracks
            : resolvedAudioTracks;

      // When user wants both Hindi + English available offline, also package the companion language stream if distinct
      const companionAudioStreams: Array<{
        languageCode: string;
        label: string;
        streamUrl: string;
        format: typeof dlFormat;
        qualityLabel: string;
        totalBytes: number;
      }> = [];
      if (dlAudioMode === 'both') {
        for (const targetLang of ['en', 'hi'] as const) {
          if (dlAudioTracks.some((lang) => languageCodesMatch(lang, targetLang))) continue;
          const langMatches = streamPool.filter((st) =>
            st.audioTracks.some((lang) => languageCodesMatch(lang, targetLang)),
          );
          const candidate =
            langMatches.length > 0
              ? selectBestStreamForAudioAndPixels(langMatches, targetLang, maxDownloadHeight)
              : undefined;
          if (
            candidate &&
            candidate.streamUrl &&
            candidate.streamUrl !== dlUrl &&
            !companionAudioStreams.some((ex) => ex.streamUrl === candidate.streamUrl)
          ) {
            companionAudioStreams.push({
              languageCode: targetLang,
              label: getLanguageLabel(targetLang),
              streamUrl: candidate.streamUrl,
              format: candidate.format,
              qualityLabel: candidate.qualityLabel,
              totalBytes: candidate.fileSizeBytes,
            });
          }
        }
      }

      const combinedAudioTracks = Array.from(
        new Set([...dlAudioTracks, ...companionAudioStreams.map((ex) => ex.languageCode)]),
      );

      if (nativeBridge) {
        const storageInfo = await nativeBridge.getStorageInfo().catch(() => null);
        const estimatedTotal = dlTotalBytes + companionAudioStreams.reduce((s, ex) => s + (ex.totalBytes || 0), 0);
        if (storageInfo && estimatedTotal > 0 && estimatedTotal > storageInfo.availableBytes) {
          setBannerNotice('Not enough free in-app storage space on this device.');
          return;
        }

        const absoluteSubtitles = auth.subtitles.map((sub) => ({
          languageCode: sub.languageCode,
          label: sub.label,
          url:
            sub.url.startsWith('/') && typeof window !== 'undefined' && window.location.origin.startsWith('http')
              ? `${window.location.origin}${sub.url}`
              : sub.url,
        }));

        await nativeBridge.enqueueDownload({
          assetId: dlAssetId,
          contentType,
          contentId,
          title,
          posterUrl,
          downloadUrl: dlUrl,
          format: dlFormat,
          quality: dlQuality,
          totalBytes: dlTotalBytes,
          checksumSha256: dlAssetId === auth.assetId ? auth.checksumSha256 : null,
          audioTracks: combinedAudioTracks,
          seriesId,
          seriesTitle,
          seasonNumber,
          episodeNumber,
          wifiOnly: preferences.wifiOnlyDownloads !== false,
          extraAudioStreams: companionAudioStreams.map((ex) => ({
            languageCode: ex.languageCode,
            label: ex.label,
            downloadUrl: ex.streamUrl,
            format: ex.format,
            qualityLabel: ex.qualityLabel,
            totalBytes: ex.totalBytes,
          })),
          subtitles: absoluteSubtitles,
        });
        await saveNativeDownloadMetadata({
          assetId: dlAssetId,
          contentType,
          contentId,
          title,
          posterUrl,
          quality: dlQuality,
          format: dlFormat,
          totalBytes: dlTotalBytes,
          audioTracks: combinedAudioTracks,
          seriesId,
          seriesTitle,
          seasonNumber,
          episodeNumber,
          subtitles: absoluteSubtitles,
        });
        await refreshOfflineList();
        const langSummary =
          companionAudioStreams.length > 0 || (combinedAudioTracks.includes('en') && combinedAudioTracks.includes('hi'))
            ? ' (English + Hindi)'
            : '';
        setBannerNotice(`Downloading "${title}"${langSummary} inside CINEMA app storage...`);
        return;
      }

      setBannerNotice(`Saving "${title}" into in-app offline storage...`);
      await startOfflineDownload({
        assetId: dlAssetId,
        contentType,
        contentId,
        title,
        posterUrl,
        quality: dlQuality,
        format: dlFormat,
        streamUrl: dlUrl,
        totalBytes: dlTotalBytes,
        checksumSha256: dlAssetId === auth.assetId ? auth.checksumSha256 : null,
        subtitles: auth.subtitles,
        audioTracks: combinedAudioTracks,
        extraAudioStreams: companionAudioStreams,
        seriesId,
        seriesTitle,
        seasonNumber,
        episodeNumber,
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

  const runSmartDownloadsTransition = async (completedContentType: 'movie' | 'episode', completedContentId: string) => {
    if (completedContentType !== 'episode') return;
    if (preferences.smartDownloads === false) return;
    if (smartDownloadedCompletedRef.current.has(completedContentId)) return;
    smartDownloadedCompletedRef.current.add(completedContentId);

    const finishedOffline = offlineEntries.find(
      (d) => d.contentType === 'episode' && d.contentId === completedContentId && d.status === 'completed',
    );
    if (!finishedOffline) return;

    await deleteOfflineDownload(finishedOffline.assetId).catch(() => {});
    await refreshOfflineList();

    const nextEp = findNextEpisode(completedContentId);
    if (!nextEp) return;
    const nextAlreadySaved = offlineEntries.some(
      (d) => d.contentType === 'episode' && d.contentId === nextEp.id && d.status !== 'failed',
    );
    if (nextAlreadySaved) return;
    if (!isOnline) return;
    if (preferences.wifiOnlyDownloads !== false && !isUnmeteredOrWifiConnection()) return;

    const parentSeries = feed?.series.find((s) =>
      s.seasons.some((sea) => sea.episodes.some((ep) => ep.id === nextEp.id)),
    );
    const nextTitle = parentSeries ? `${parentSeries.title} · ${nextEp.title}` : nextEp.title;
    await handleDownload('episode', nextEp.id, nextTitle, nextEp.stillUrl || parentSeries?.posterUrl || null);
  };

  const handleResumeOrRetryDownload = async (entry: OfflineDownloadEntry) => {
    if (entry.status === 'paused') {
      const resumedNatively = await resumeOfflineDownload(entry.assetId);
      if (resumedNatively) {
        await refreshOfflineList();
        return;
      }
    }
    await handleDownload(entry.contentType, entry.contentId, entry.title, entry.posterUrl);
  };

  const handleToggleWatchlist = useCallback(
    async (contentType: 'movie' | 'series', contentId: string) => {
      try {
        await cinemaApi.toggleWatchlist(contentType, contentId);
        await loadFeed();
      } catch (err) {
        setBannerNotice(err instanceof Error ? err.message : 'Unable to update My List.');
      }
    },
    [loadFeed],
  );

  const handleRemoveContinueWatching = useCallback(
    async (contentType: 'movie' | 'episode', contentId: string) => {
      setFeed((prev) =>
        prev
          ? {
              ...prev,
              continueWatching: prev.continueWatching.filter(
                (p) => !(p.contentType === contentType && p.contentId === contentId),
              ),
              recentlyWatched: prev.recentlyWatched.filter(
                (p) => !(p.contentType === contentType && p.contentId === contentId),
              ),
            }
          : prev,
      );
      try {
        await cinemaApi.removeProgress(contentType, contentId);
        await loadFeed();
      } catch {
        // Optimistic UI already updated; ignore transient backend failure
      }
    },
    [loadFeed],
  );

  const activeProfile = useMemo<HouseholdProfile>(
    () =>
      profiles.find((p) => p.id === activeProfileId) ||
      profiles[0] || {
        id: 'primary',
        name: 'Primary',
        isKids: false,
        color: '#e50914',
        createdAt: '',
      },
    [profiles, activeProfileId],
  );

  const handleSelectProfile = useCallback(
    (profileId: string) => {
      const nextId = setActiveProfileId(profileId);
      setActiveProfileIdState(nextId);
      setProfileMenuOpen(false);
      loadFeed();
    },
    [loadFeed],
  );

  const handleCreateProfile = useCallback(
    (name: string, isKids: boolean) => {
      const res = createHouseholdProfile(name, isKids);
      setProfiles(res.profiles);
      setActiveProfileId(res.created.id);
      setActiveProfileIdState(res.created.id);
      loadFeed();
    },
    [loadFeed],
  );

  const handleToggleProfileKids = useCallback((profileId: string) => {
    setProfiles(toggleHouseholdProfileKidsMode(profileId));
  }, []);

  const handleDeleteProfile = useCallback(
    (profileId: string) => {
      const res = deleteHouseholdProfile(profileId);
      setProfiles(res.profiles);
      setActiveProfileIdState(res.activeId);
      loadFeed();
    },
    [loadFeed],
  );

  const rawMovies = useMemo(() => feed?.movies || [], [feed?.movies]);
  const rawSeries = useMemo(() => feed?.series || [], [feed?.series]);
  const movies = useMemo(
    () => (activeProfile.isKids ? rawMovies.filter(isKidsSafeMovie) : rawMovies),
    [rawMovies, activeProfile.isKids],
  );
  const series = useMemo(
    () => (activeProfile.isKids ? rawSeries.filter(isKidsSafeSeries) : rawSeries),
    [rawSeries, activeProfile.isKids],
  );

  const availableLanguages = useMemo(() => {
    const counts = new Map<string, number>();
    for (const m of movies) {
      const code = normalizeLanguageCode(m.language, 'en');
      if (code === 'en' || code === 'hi') counts.set(code, (counts.get(code) || 0) + 1);
    }
    for (const s of series) {
      const code = normalizeLanguageCode(s.language, 'en');
      if (code === 'en' || code === 'hi') counts.set(code, (counts.get(code) || 0) + 1);
    }
    for (const preset of PRESET_LANGUAGES) {
      if (!counts.has(preset)) counts.set(preset, 0);
    }
    const focusRank = (code: string) => (code === 'en' ? 0 : code === 'hi' ? 1 : 2);
    return Array.from(counts.entries())
      .sort(
        (a, b) =>
          focusRank(a[0]) - focusRank(b[0]) ||
          b[1] - a[1] ||
          getLanguageLabel(a[0]).localeCompare(getLanguageLabel(b[0])),
      )
      .map(([code, count]) => ({ code, label: getLanguageLabel(code), count }));
  }, [movies, series]);

  const availableGenres = useMemo(() => {
    const set = new Set<string>(['Drama', 'Thriller', 'Sci-Fi', 'Comedy', 'Animation', 'Documentary', 'Crime']);
    for (const m of movies) {
      for (const g of m.genres) set.add(g);
    }
    for (const s of series) {
      for (const g of s.genres) set.add(g);
    }
    return ['All', ...Array.from(set).sort((a, b) => a.localeCompare(b)).slice(0, 12)];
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

  const genreMovies = useMemo(() => {
    if (selectedGenre === 'All') return filteredMovies;
    const gLower = selectedGenre.toLowerCase();
    return filteredMovies.filter((m) => m.genres.some((g) => g.toLowerCase() === gLower));
  }, [filteredMovies, selectedGenre]);

  const genreSeries = useMemo(() => {
    if (selectedGenre === 'All') return filteredSeries;
    const gLower = selectedGenre.toLowerCase();
    return filteredSeries.filter((s) => s.genres.some((g) => g.toLowerCase() === gLower));
  }, [filteredSeries, selectedGenre]);

  const heroItems = useMemo(() => {
    const list: MovieItem[] = [];
    const seen = new Set<string>();
    const addIfValid = (m: MovieItem | null | undefined) => {
      if (!m || seen.has(m.id) || !m.availability.playable) return;
      seen.add(m.id);
      list.push(m);
    };
    if (selectedLanguage === 'all' && selectedYearRange === 'all') {
      addIfValid(feed?.featured);
    }
    const candidates = [...filteredMovies].sort((a, b) => (b.releaseYear || 0) - (a.releaseYear || 0));
    for (const m of candidates) {
      if (list.length >= 5) break;
      addIfValid(m);
    }
    if (list.length === 0 && feed?.featured) {
      list.push(feed.featured);
    }
    return list;
  }, [feed?.featured, filteredMovies, selectedLanguage, selectedYearRange]);

  // Netflix Swimlane Collections
  type MixedCatalogEntry =
    | { kind: 'movie'; item: MovieItem; year: number; rating: number }
    | { kind: 'series'; item: SeriesItem; year: number; rating: number };

  const allMixedItems = useMemo<MixedCatalogEntry[]>(() => {
    const combined: MixedCatalogEntry[] = [];
    for (const m of filteredMovies) {
      combined.push({ kind: 'movie', item: m, year: m.releaseYear || 0, rating: m.rating || 7.0 });
    }
    for (const s of filteredSeries) {
      combined.push({ kind: 'series', item: s, year: s.firstAirYear || 0, rating: s.rating || 7.2 });
    }
    return combined;
  }, [filteredMovies, filteredSeries]);

  const topTenItems = useMemo(() => {
    return [...allMixedItems]
      .sort((a, b) => {
        const scoreA = (a.year >= 2015 ? 2 : 0) + a.rating;
        const scoreB = (b.year >= 2015 ? 2 : 0) + b.rating;
        return scoreB - scoreA || b.year - a.year;
      })
      .slice(0, 10);
  }, [allMixedItems]);

  const latest2020sItems = useMemo(
    () =>
      allMixedItems
        .filter((e) => e.year >= 2020)
        .sort((a, b) => b.year - a.year)
        .slice(0, 24),
    [allMixedItems],
  );

  const modern2000sItems = useMemo(
    () =>
      allMixedItems
        .filter((e) => e.year >= 2000 && e.year < 2020)
        .sort((a, b) => b.year - a.year)
        .slice(0, 24),
    [allMixedItems],
  );

  const worldCinemaItems = useMemo(
    () =>
      allMixedItems
        .filter((e) => normalizeLanguageCode(e.item.language, 'en') !== 'en')
        .sort((a, b) => b.year - a.year)
        .slice(0, 24),
    [allMixedItems],
  );

  const classicItems = useMemo(
    () =>
      allMixedItems
        .filter((e) => e.year > 0 && e.year < 2000)
        .sort((a, b) => b.year - a.year)
        .slice(0, 24),
    [allMixedItems],
  );

  const recentlyAddedItems = useMemo(
    () =>
      [...allMixedItems]
        .sort((a, b) => Date.parse(b.item.createdAt) - Date.parse(a.item.createdAt) || b.year - a.year)
        .slice(0, 24),
    [allMixedItems],
  );

  const personalizedItems = useMemo(
    () =>
      computeDeterministicRecommendations({
        movies: filteredMovies,
        series: filteredSeries,
        progress: feed?.recentlyWatched || [],
        watchlistKeys,
        favoriteKeys,
        preferredAudioLanguage: preferences.audioLanguage,
        limit: 18,
      }),
    [filteredMovies, filteredSeries, feed?.recentlyWatched, watchlistKeys, favoriteKeys, preferences.audioLanguage],
  );

  const watchlistMovies = useMemo(
    () => movies.filter((m) => watchlistKeys.has(`movie:${m.id}`)),
    [movies, watchlistKeys],
  );
  const watchlistSeries = useMemo(
    () => series.filter((s) => watchlistKeys.has(`series:${s.id}`)),
    [series, watchlistKeys],
  );
  const favoriteMovies = useMemo(
    () => movies.filter((m) => favoriteKeys.has(`movie:${m.id}`)),
    [movies, favoriteKeys],
  );
  const favoriteSeries = useMemo(
    () => series.filter((s) => favoriteKeys.has(`series:${s.id}`)),
    [series, favoriteKeys],
  );

  const continueWatching = feed?.continueWatching || [];
  const recommendations = feed?.recommendations || [];
  const hasActiveFilter = selectedLanguage !== 'all' || selectedYearRange !== 'all' || homeFocusTab !== 'all';
  const activeEraLabel = ERA_FILTER_OPTIONS.find((o) => o.value === selectedYearRange)?.label || 'All Years';
  const activeLanguageLabel =
    selectedLanguage === 'all' ? 'Languages' : getLanguageLabel(selectedLanguage);

  const isHindiAccessibleMovie = useCallback(
    (m: MovieItem) =>
      normalizeLanguageCode(m.language, 'en') === 'hi' ||
      /\bhindi\b|\bdual[\s_-]*audio\b/i.test(m.title),
    [],
  );

  const isHindiAccessibleSeries = useCallback(
    (s: SeriesItem) =>
      normalizeLanguageCode(s.language, 'en') === 'hi' || /\bhindi\b|\bdual[\s_-]*audio\b/i.test(s.title),
    [],
  );

  const homeFocusedMovies = useMemo(() => {
    if (homeFocusTab === 'series') return [];
    if (homeFocusTab === 'hindi') return filteredMovies.filter(isHindiAccessibleMovie);
    if (homeFocusTab === 'toprated') {
      return [...filteredMovies].sort((a, b) => (b.rating || 0) - (a.rating || 0) || (b.releaseYear || 0) - (a.releaseYear || 0));
    }
    return filteredMovies;
  }, [filteredMovies, homeFocusTab, isHindiAccessibleMovie]);

  const homeFocusedSeries = useMemo(() => {
    if (homeFocusTab === 'movies') return [];
    if (homeFocusTab === 'hindi') return filteredSeries.filter(isHindiAccessibleSeries);
    if (homeFocusTab === 'toprated') {
      return [...filteredSeries].sort((a, b) => (b.rating || 0) - (a.rating || 0) || (b.firstAirYear || 0) - (a.firstAirYear || 0));
    }
    return filteredSeries;
  }, [filteredSeries, homeFocusTab, isHindiAccessibleSeries]);

  const relatedMedia = useMemo(() => {
    if (!selectedMovie && !selectedSeries) {
      return { relatedMovies: [] as MovieItem[], relatedSeries: [] as SeriesItem[] };
    }
    const targetGenres = new Set((selectedMovie?.genres || selectedSeries?.genres || []).map((g) => g.toLowerCase()));
    const targetLang = normalizeLanguageCode(selectedMovie?.language || selectedSeries?.language, 'en');

    const scoreMatch = (genres: string[], lang: string) => {
      let score = normalizeLanguageCode(lang, 'en') === targetLang ? 2 : 0;
      for (const g of genres) {
        if (targetGenres.has(g.toLowerCase())) score += 3;
      }
      return score;
    };

    const relatedMovies = movies
      .filter((m) => m.id !== selectedMovie?.id)
      .map((m) => ({ m, score: scoreMatch(m.genres, m.language) }))
      .sort((a, b) => b.score - a.score || (b.m.releaseYear || 0) - (a.m.releaseYear || 0))
      .slice(0, 3)
      .map((x) => x.m);

    const relatedSeries = series
      .filter((s) => s.id !== selectedSeries?.id)
      .map((s) => ({ s, score: scoreMatch(s.genres, s.language) }))
      .sort((a, b) => b.score - a.score || (b.s.firstAirYear || 0) - (a.s.firstAirYear || 0))
      .slice(0, 3)
      .map((x) => x.s);

    return { relatedMovies, relatedSeries };
  }, [movies, series, selectedMovie, selectedSeries]);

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

  const renderMixedCard = (entry: MixedCatalogEntry, rank?: number) => {
    if (entry.kind === 'movie') {
      const m = entry.item;
      return (
        <MediaPosterCard
          key={`movie:${m.id}`}
          contentKind="movie"
          title={m.title}
          subtitle={`${m.releaseYear || 'Cinema'}${m.runtimeMinutes ? ` · ${m.runtimeMinutes}m` : ''} · ${getLanguageLabel(m.language)}${m.subtitleLanguages?.length ? ' · Subtitles' : ''}`}
          posterUrl={m.posterUrl}
          playable={m.availability.playable}
          isOfflineCached={offlineContentKeys.has(`movie:${m.id}`)}
          isTestFixture={m.isTestFixture}
          rank={rank}
          inWatchlist={watchlistKeys.has(`movie:${m.id}`)}
          onQuickPlay={() => handlePlay('movie', m.id, false)}
          onToggleWatchlist={() => handleToggleWatchlist('movie', m.id)}
          onSelect={() => setSelectedMovie(m)}
        />
      );
    }
    const s = entry.item;
    const firstPlayableEp = s.seasons.flatMap((sea) => sea.episodes).find((ep) => ep.availability.playable);
    return (
      <MediaPosterCard
        key={`series:${s.id}`}
        contentKind="series"
        title={s.title}
        subtitle={`${s.firstAirYear || 'Series'} · ${s.seasons.length} Season${s.seasons.length === 1 ? '' : 's'} · ${getLanguageLabel(s.language)}`}
        posterUrl={s.posterUrl}
        playable={Boolean(firstPlayableEp)}
        isTestFixture={s.isTestFixture}
        rank={rank}
        inWatchlist={watchlistKeys.has(`series:${s.id}`)}
        onQuickPlay={firstPlayableEp ? () => handlePlay('episode', firstPlayableEp.id, false) : undefined}
        onToggleWatchlist={() => handleToggleWatchlist('series', s.id)}
        onSelect={() => setSelectedSeries(s)}
      />
    );
  };

  const desktopNavItems: Array<{ id: MainTab; label: string }> = [
    { id: 'home', label: 'Home' },
    { id: 'series', label: 'Series' },
    { id: 'movies', label: 'Movies' },
    { id: 'mylist', label: 'My List' },
    { id: 'downloads', label: 'Downloads' },
    { id: 'profile', label: 'Profile' },
  ];

  const mobileNavItems: Array<{ id: MainTab; label: string; icon: React.ComponentType<{ className?: string }> }> = [
    { id: 'home', label: 'Home', icon: Home },
    { id: 'search', label: 'Search', icon: Search },
    { id: 'mylist', label: 'My List', icon: Bookmark },
    { id: 'downloads', label: 'Downloads', icon: Download },
    { id: 'profile', label: 'Profile', icon: User },
  ];

  const handleUpdatePreferences = useCallback((patch: Partial<Omit<UserPreferences, 'userId'>>) => {
    setPreferences((prev) => {
      const next = { ...prev, ...patch };
      writePersistentState('cinema_preferred_quality_v1', next.preferredQuality);
      writePersistentState('cinema_autoplay_next_v1', String(next.autoplayNext));
      writePersistentState('cinema_subtitle_lang_v1', next.subtitleLanguage);
      writePersistentState('cinema_subtitle_size_v1', next.subtitleSize);
      writePersistentState('cinema_audio_lang_v1', next.audioLanguage);
      writePersistentState('cinema_smart_downloads_v1', String(next.smartDownloads ?? true));
      writePersistentState('cinema_wifi_only_downloads_v1', String(next.wifiOnlyDownloads ?? true));
      writePersistentState('cinema_download_quality_v1', next.downloadQuality || 'standard');
      writePersistentState('cinema_download_audio_mode_v1', next.downloadAudioMode || 'both');
      return next;
    });
  }, []);

  return (
    <div className="min-h-screen bg-[#141414] text-white pb-20 md:pb-14">
      {/* Strictly 3-Zone Netflix Top Navigation */}
      <header
        className={`sticky top-0 z-30 h-14 md:h-16 transition-colors ${
          activeTab === 'home'
            ? 'bg-gradient-to-b from-[#141414]/95 via-[#141414]/85 to-transparent backdrop-blur-sm border-b border-white/[0.06]'
            : 'bg-[#141414]/95 backdrop-blur-md border-b border-white/[0.08]'
        }`}
      >
        <div className="mx-auto flex h-full max-w-[1440px] items-center justify-between gap-8 px-4 sm:px-6 lg:px-12">
          {/* Zone 1: Brand Wordmark / Mobile App Back Header */}
          <div className="flex items-center gap-2 shrink-0">
            {activeTab !== 'home' && (
              <button
                type="button"
                aria-label="Go back"
                onClick={() => backHandlerRef.current()}
                className="md:hidden inline-flex h-10 w-10 items-center justify-center rounded-full text-white active:scale-95 hover:bg-white/10 transition-colors"
              >
                <ArrowLeft className="h-5 w-5" aria-hidden="true" />
              </button>
            )}
            <button
              type="button"
              onClick={() => setActiveTab('home')}
              className={`font-display text-xl sm:text-2xl font-extrabold tracking-tight text-[#e50914] whitespace-nowrap shrink-0 ${
                activeTab !== 'home' ? 'hidden md:inline-flex' : 'inline-flex'
              }`}
            >
              CINEMA
            </button>
            {activeTab !== 'home' && (
              <span className="md:hidden font-display text-lg font-bold tracking-tight text-white">
                {activeTab === 'movies'
                  ? 'Movies'
                  : activeTab === 'series'
                    ? 'Series'
                    : activeTab === 'mylist'
                      ? 'My List'
                      : activeTab === 'search'
                        ? 'Search'
                        : activeTab === 'profile'
                          ? 'Profile'
                          : 'Downloads'}
              </span>
            )}
          </div>

          {/* Zone 2: Primary Desktop Navigation */}
          <nav aria-label="Primary navigation" className="hidden md:flex items-center gap-6">
            {desktopNavItems.map((item) => (
              <button
                key={item.id}
                type="button"
                onClick={() => setActiveTab(item.id)}
                className={`text-sm font-medium transition-colors whitespace-nowrap shrink-0 py-1 ${
                  activeTab === item.id
                    ? 'text-white font-semibold border-b-2 border-[#e50914]'
                    : 'text-[#b3b3b3] hover:text-white'
                }`}
              >
                {item.label}
              </button>
            ))}
          </nav>

          {/* Zone 3: Search, Profile Switcher & App Install */}
          <div className="relative flex items-center gap-2 shrink-0">
            <button
              type="button"
              aria-label="Search"
              onClick={() => setActiveTab('search')}
              className={`inline-flex min-h-[40px] items-center gap-1.5 rounded-md px-2.5 py-1.5 text-xs font-medium transition-colors whitespace-nowrap ${
                activeTab === 'search'
                  ? 'bg-white text-black'
                  : 'text-zinc-200 hover:text-white hover:bg-white/10'
              }`}
            >
              <Search className="h-4 w-4 shrink-0" aria-hidden="true" />
              <span className="hidden sm:inline">Search</span>
            </button>

            <button
              type="button"
              aria-label={`Switch profile (${activeProfile.name})`}
              onClick={() => setProfileMenuOpen((open) => !open)}
              className="inline-flex min-h-[40px] items-center gap-1.5 rounded-md px-2 py-1.5 text-xs font-medium text-zinc-200 hover:text-white hover:bg-white/10 transition-colors"
            >
              <span
                className="flex h-6 w-6 items-center justify-center rounded text-[11px] font-bold text-white"
                style={{ backgroundColor: activeProfile.color }}
              >
                {activeProfile.name.slice(0, 1).toUpperCase()}
              </span>
              <span className="hidden lg:inline max-w-[80px] truncate">{activeProfile.name}</span>
              {activeProfile.isKids && (
                <span className="rounded bg-blue-500/25 px-1.5 py-0.5 text-[10px] font-bold text-blue-300">
                  Kids
                </span>
              )}
              <ChevronDown className="h-3.5 w-3.5 opacity-75" aria-hidden="true" />
            </button>

            {profileMenuOpen && (
              <div
                role="menu"
                aria-label="Switch household profile"
                className="absolute right-0 top-12 z-40 w-52 rounded-lg border border-white/15 bg-[#181818] p-2 shadow-2xl space-y-1"
              >
                {profiles.map((prof) => (
                  <button
                    key={prof.id}
                    type="button"
                    onClick={() => handleSelectProfile(prof.id)}
                    className={`flex w-full items-center justify-between gap-2 rounded-md px-2.5 py-2 text-left text-xs transition-colors ${
                      prof.id === activeProfile.id
                        ? 'bg-white/15 text-white font-semibold'
                        : 'text-zinc-300 hover:bg-white/10'
                    }`}
                  >
                    <span className="flex items-center gap-2 truncate">
                      <span
                        className="flex h-5 w-5 shrink-0 items-center justify-center rounded text-[10px] font-bold text-white"
                        style={{ backgroundColor: prof.color }}
                      >
                        {prof.name.slice(0, 1).toUpperCase()}
                      </span>
                      <span className="truncate">{prof.name}</span>
                    </span>
                    {prof.isKids && (
                      <span className="text-[10px] font-semibold text-blue-300">Kids</span>
                    )}
                  </button>
                ))}
                <button
                  type="button"
                  onClick={() => {
                    setProfileMenuOpen(false);
                    setActiveTab('profile');
                  }}
                  className="mt-1 flex w-full items-center justify-center rounded-md border-t border-white/10 pt-2 pb-1 text-[11px] font-medium text-[#b3b3b3] hover:text-white"
                >
                  Manage Profiles
                </button>
              </div>
            )}

            <PWAInstallButton />
          </div>
        </div>
      </header>

      <main>
        {bannerNotice && (
          <div className="mx-auto max-w-[1440px] px-4 sm:px-6 lg:px-12 pt-4">
            <div
              role="status"
              className="flex items-center justify-between gap-4 rounded-md border border-white/15 bg-[#181818] px-4 py-3 text-xs text-zinc-200"
            >
              <span>{bannerNotice}</span>
              <button
                type="button"
                onClick={() => setBannerNotice(null)}
                className="text-[#b3b3b3] hover:text-white shrink-0"
              >
                Dismiss
              </button>
            </div>
          </div>
        )}

        {activeTab === 'home' && (
          <div key="home" className="cinema-view-enter space-y-8 sm:space-y-10 pb-8">
            <HeroBillboard
              items={heroItems}
              watchlistKeys={watchlistKeys}
              onPlay={(m) => handlePlay('movie', m.id, false)}
              onMoreInfo={(m) => setSelectedMovie(m)}
              onToggleWatchlist={(m) => handleToggleWatchlist('movie', m.id)}
            />

            {/* Home Quick-Switch Tabs + Catalog Filter Strip */}
            <section
              aria-label="Catalog filters"
              className="mx-auto max-w-[1440px] px-4 sm:px-6 lg:px-12 flex items-center gap-2 overflow-x-auto scrollbar-hide pb-1"
            >
              <button
                type="button"
                onClick={() => setActiveTab('series')}
                className="min-h-[40px] rounded-full border border-white/25 bg-black/30 px-4 py-1.5 text-xs font-medium text-zinc-200 hover:border-white hover:text-white active:scale-95 transition-all whitespace-nowrap shrink-0"
              >
                Series
              </button>
              <button
                type="button"
                onClick={() => setActiveTab('movies')}
                className="min-h-[40px] rounded-full border border-white/25 bg-black/30 px-4 py-1.5 text-xs font-medium text-zinc-200 hover:border-white hover:text-white active:scale-95 transition-all whitespace-nowrap shrink-0"
              >
                Movies
              </button>
              {(
                [
                  { id: 'all', label: 'All' },
                  { id: 'hindi', label: 'Hindi & Dubbed' },
                  { id: 'toprated', label: 'Top Rated' },
                ] as const
              ).map((tab) => (
                <button
                  key={tab.id}
                  type="button"
                  onClick={() => setHomeFocusTab((prev) => (prev === tab.id && tab.id !== 'all' ? 'all' : tab.id))}
                  className={`min-h-[40px] rounded-full border px-4 py-1.5 text-xs active:scale-95 transition-all whitespace-nowrap shrink-0 ${
                    homeFocusTab === tab.id
                      ? 'border-white bg-white text-black font-semibold'
                      : 'border-white/25 bg-black/30 font-medium text-zinc-200 hover:border-white hover:text-white'
                  }`}
                >
                  {tab.label}
                </button>
              ))}
              <button
                type="button"
                aria-label="Filter catalog by era"
                onClick={() => setFilterSheet('era')}
                className={`inline-flex min-h-[40px] items-center gap-1.5 rounded-full border px-4 py-1.5 text-xs font-medium active:scale-95 transition-all whitespace-nowrap shrink-0 ${
                  selectedYearRange !== 'all'
                    ? 'border-white bg-white text-black font-semibold'
                    : 'border-white/25 bg-black/30 text-zinc-200 hover:border-white hover:text-white'
                }`}
              >
                <span>{activeEraLabel}</span>
                <ChevronDown className="h-3.5 w-3.5" aria-hidden="true" />
              </button>
              <button
                type="button"
                aria-label="Filter catalog by language"
                onClick={() => setFilterSheet('language')}
                className={`inline-flex min-h-[40px] items-center gap-1.5 rounded-full border px-4 py-1.5 text-xs font-medium active:scale-95 transition-all whitespace-nowrap shrink-0 ${
                  selectedLanguage !== 'all'
                    ? 'border-white bg-white text-black font-semibold'
                    : 'border-white/25 bg-black/30 text-zinc-200 hover:border-white hover:text-white'
                }`}
              >
                <span>{activeLanguageLabel}</span>
                <ChevronDown className="h-3.5 w-3.5" aria-hidden="true" />
              </button>
              {hasActiveFilter && (
                <button
                  type="button"
                  onClick={() => {
                    setSelectedLanguage('all');
                    setSelectedYearRange('all');
                    setHomeFocusTab('all');
                  }}
                  className="inline-flex min-h-[40px] items-center gap-1 rounded-full border border-white/20 bg-white/10 px-3.5 py-1.5 text-xs font-medium text-white hover:bg-white/20 active:scale-95 transition-all whitespace-nowrap shrink-0"
                >
                  <X className="h-3.5 w-3.5" aria-hidden="true" />
                  Clear
                </button>
              )}
            </section>

            {/* Continue Watching Swimlane */}
            {continueWatching.length > 0 && (
              <CarouselRow title="Continue Watching" cardSize="landscape">
                {continueWatching.map((p) => {
                  const metrics = calculateProgressMetrics(p.positionSeconds, p.durationSeconds);
                  if (p.contentType === 'movie') {
                    const mov = movies.find((m) => m.id === p.contentId);
                    if (!mov) return null;
                    return (
                      <MediaPosterCard
                        key={p.id}
                        variant="landscape"
                        title={mov.title}
                        subtitle={`${metrics.percent}% watched`}
                        posterUrl={mov.backdropUrl || mov.posterUrl}
                        playable={mov.availability.playable}
                        isOfflineCached={offlineContentKeys.has(`movie:${mov.id}`)}
                        progressPercent={metrics.percent}
                        remainingText={formatRemaining(metrics.remainingSeconds)}
                        isTestFixture={mov.isTestFixture}
                        onQuickPlay={() => handlePlay('movie', mov.id, false)}
                        onRemoveFromContinueWatching={() => handleRemoveContinueWatching('movie', mov.id)}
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
                      variant="landscape"
                      title={`${ser.title} · S${ep.seasonNumber}E${ep.episodeNumber}`}
                      subtitle={ep.title}
                      posterUrl={ser.backdropUrl || ser.posterUrl}
                      playable={ep.availability.playable}
                      isOfflineCached={offlineContentKeys.has(`episode:${ep.id}`)}
                      progressPercent={metrics.percent}
                      remainingText={formatRemaining(metrics.remainingSeconds)}
                      isTestFixture={ser.isTestFixture}
                      onQuickPlay={() => handlePlay('episode', ep.id, false)}
                      onRemoveFromContinueWatching={() => handleRemoveContinueWatching('episode', ep.id)}
                      onSelect={() => setSelectedSeries(ser)}
                    />
                  );
                })}
              </CarouselRow>
            )}

            {/* Filtered Empty / Loading Handling */}
            {loadingFeed && filteredMovies.length === 0 ? (
              <div className="mx-auto max-w-[1440px] px-4 sm:px-6 lg:px-12 grid grid-cols-2 sm:grid-cols-3 md:grid-cols-5 lg:grid-cols-6 gap-4">
                {[1, 2, 3, 4, 5, 6].map((i) => (
                  <div key={i} className="aspect-[2/3] rounded-md bg-[#181818] animate-pulse" />
                ))}
              </div>
            ) : hasActiveFilter && homeFocusedMovies.length === 0 && homeFocusedSeries.length === 0 ? (
              <div className="mx-auto max-w-[1440px] px-4 sm:px-6 lg:px-12">
                <div className="rounded-lg border border-white/[0.08] bg-[#181818] p-8 text-center space-y-3">
                  <p className="text-sm text-zinc-200">
                    No matching {selectedLanguage === 'all' ? '' : `${getLanguageLabel(selectedLanguage)} `}titles cached yet.
                  </p>
                  <button
                    type="button"
                    disabled={scraping}
                    onClick={handleScrapeRefresh}
                    className="inline-flex min-h-[40px] items-center gap-1.5 rounded-md bg-[#e50914] px-4 py-2 text-xs font-semibold text-white hover:bg-[#f40612] disabled:opacity-50"
                  >
                    <RefreshCw className={`h-3.5 w-3.5 ${scraping ? 'animate-spin' : ''}`} />
                    Scrape More Movies & Series
                  </button>
                </div>
              </div>
            ) : hasActiveFilter ? (
              <div className="space-y-8">
                {homeFocusedMovies.length > 0 && (
                  <CarouselRow
                    title={
                      homeFocusTab === 'hindi'
                        ? 'Hindi & Hindi-Dubbed Movies'
                        : homeFocusTab === 'toprated'
                          ? 'Top Rated Movies'
                          : 'Movies'
                    }
                    actionLabel="View all"
                    onAction={() => setActiveTab('movies')}
                  >
                    {homeFocusedMovies.slice(0, 36).map((m) =>
                      renderMixedCard({
                        kind: 'movie',
                        item: m,
                        year: m.releaseYear || 0,
                        rating: m.rating || 7.0,
                      }),
                    )}
                  </CarouselRow>
                )}
                {homeFocusedSeries.length > 0 && (
                  <CarouselRow
                    title={
                      homeFocusTab === 'hindi'
                        ? 'Hindi Series'
                        : homeFocusTab === 'toprated'
                          ? 'Top Rated Series'
                          : 'Series'
                    }
                    actionLabel="View all"
                    onAction={() => setActiveTab('series')}
                  >
                    {homeFocusedSeries.slice(0, 36).map((s) =>
                      renderMixedCard({
                        kind: 'series',
                        item: s,
                        year: s.firstAirYear || 0,
                        rating: s.rating || 7.2,
                      }),
                    )}
                  </CarouselRow>
                )}
              </div>
            ) : (
              <div className="space-y-9 sm:space-y-11">
                {topTenItems.length > 0 && (
                  <CarouselRow title="Top 10 in CINEMA Today" cardSize="ranked">
                    {topTenItems.map((entry, idx) => renderMixedCard(entry, idx + 1))}
                  </CarouselRow>
                )}

                {personalizedItems.length > 0 && (
                  <CarouselRow title="Recommended for You">
                    {personalizedItems.map((entry) => renderMixedCard(entry))}
                  </CarouselRow>
                )}

                {recentlyAddedItems.length > 0 && (
                  <CarouselRow title="Recently Added">
                    {recentlyAddedItems.map((entry) => renderMixedCard(entry))}
                  </CarouselRow>
                )}

                {latest2020sItems.length > 0 && (
                  <CarouselRow
                    title="Latest Releases (2020–2026)"
                    actionLabel="View all"
                    onAction={() => setActiveTab('movies')}
                  >
                    {latest2020sItems.map((entry) => renderMixedCard(entry))}
                  </CarouselRow>
                )}

                {filteredSeries.length > 0 && (
                  <CarouselRow
                    title="Series"
                    actionLabel="View all"
                    onAction={() => setActiveTab('series')}
                  >
                    {filteredSeries.slice(0, 24).map((s) =>
                      renderMixedCard({
                        kind: 'series',
                        item: s,
                        year: s.firstAirYear || 0,
                        rating: s.rating || 7.2,
                      }),
                    )}
                  </CarouselRow>
                )}

                {filteredMovies.length > 0 && (
                  <CarouselRow
                    title="Movies"
                    actionLabel="View all"
                    onAction={() => setActiveTab('movies')}
                  >
                    {filteredMovies.slice(0, 24).map((m) =>
                      renderMixedCard({
                        kind: 'movie',
                        item: m,
                        year: m.releaseYear || 0,
                        rating: m.rating || 7.0,
                      }),
                    )}
                  </CarouselRow>
                )}

                {modern2000sItems.length > 0 && (
                  <CarouselRow title="2000–2019 Modern Hits">
                    {modern2000sItems.map((entry) => renderMixedCard(entry))}
                  </CarouselRow>
                )}

                {worldCinemaItems.length > 0 && (
                  <CarouselRow title="Hindi Cinema">
                    {worldCinemaItems.map((entry) => renderMixedCard(entry))}
                  </CarouselRow>
                )}

                {classicItems.length > 0 && (
                  <CarouselRow title="Classic Cinema">
                    {classicItems.map((entry) => renderMixedCard(entry))}
                  </CarouselRow>
                )}

                {(watchlistMovies.length > 0 || watchlistSeries.length > 0) && (
                  <CarouselRow
                    title="My List"
                    actionLabel="Manage"
                    onAction={() => setActiveTab('mylist')}
                  >
                    {watchlistMovies.map((m) =>
                      renderMixedCard({
                        kind: 'movie',
                        item: m,
                        year: m.releaseYear || 0,
                        rating: m.rating || 7.0,
                      }),
                    )}
                    {watchlistSeries.map((s) =>
                      renderMixedCard({
                        kind: 'series',
                        item: s,
                        year: s.firstAirYear || 0,
                        rating: s.rating || 7.2,
                      }),
                    )}
                  </CarouselRow>
                )}
              </div>
            )}

            {/* Shared Recommendations Strip */}
            {recommendations.length > 0 && (
              <section className="mx-auto max-w-[1440px] px-4 sm:px-6 lg:px-12 space-y-3">
                <div className="flex items-center gap-2">
                  <Share2 className="h-4 w-4 text-[#e50914]" aria-hidden="true" />
                  <h2 className="font-display text-base sm:text-xl font-bold text-white">
                    Shared Recommendations
                  </h2>
                </div>
                <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-3 gap-3.5">
                  {recommendations.map((rec) => (
                    <button
                      key={rec.id}
                      type="button"
                      onClick={() => handleOpenRecommendation(rec)}
                      className="flex items-start gap-3 rounded-md border border-white/[0.08] bg-[#181818] p-3.5 text-left hover:border-white/25 transition-colors"
                    >
                      {rec.posterUrl && (
                        <img
                          src={rec.posterUrl}
                          alt={rec.title}
                          referrerPolicy="no-referrer"
                          className="h-16 w-12 rounded object-cover shrink-0"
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
          </div>
        )}

        {activeTab === 'movies' && (
          <section key="movies" className="cinema-view-enter mx-auto max-w-[1440px] px-4 sm:px-6 lg:px-12 pt-6 space-y-5">
            <div className="flex flex-wrap items-center justify-between gap-3 border-b border-white/[0.08] pb-4">
              <div className="hidden md:flex items-center gap-3">
                <Clapperboard className="h-5 w-5 text-[#e50914]" aria-hidden="true" />
                <h1 className="font-display text-2xl sm:text-3xl font-bold tracking-tight text-white">Movies</h1>
              </div>
              <div className="flex items-center gap-2 overflow-x-auto scrollbar-hide">
                <button
                  type="button"
                  aria-label="Filter movies by era"
                  onClick={() => setFilterSheet('era')}
                  className={`inline-flex min-h-[40px] items-center gap-1.5 rounded-full border px-4 py-1.5 text-xs font-medium active:scale-95 transition-all whitespace-nowrap shrink-0 ${
                    selectedYearRange !== 'all'
                      ? 'border-white bg-white text-black font-semibold'
                      : 'border-white/25 bg-[#181818] text-zinc-200 hover:border-white'
                  }`}
                >
                  <span>{activeEraLabel}</span>
                  <ChevronDown className="h-3.5 w-3.5" aria-hidden="true" />
                </button>
                <button
                  type="button"
                  aria-label="Filter movies by language"
                  onClick={() => setFilterSheet('language')}
                  className={`inline-flex min-h-[40px] items-center gap-1.5 rounded-full border px-4 py-1.5 text-xs font-medium active:scale-95 transition-all whitespace-nowrap shrink-0 ${
                    selectedLanguage !== 'all'
                      ? 'border-white bg-white text-black font-semibold'
                      : 'border-white/25 bg-[#181818] text-zinc-200 hover:border-white'
                  }`}
                >
                  <span>{activeLanguageLabel}</span>
                  <ChevronDown className="h-3.5 w-3.5" aria-hidden="true" />
                </button>
              </div>
            </div>

            <div className="flex items-center gap-2 overflow-x-auto scrollbar-hide pb-1">
              {availableGenres.map((genre) => (
                <button
                  key={genre}
                  type="button"
                  onClick={() => setSelectedGenre(genre)}
                  className={`min-h-[40px] rounded-full px-4 py-1.5 text-xs font-medium whitespace-nowrap active:scale-95 transition-all ${
                    selectedGenre === genre
                      ? 'bg-white text-black font-semibold'
                      : 'bg-[#181818] text-[#b3b3b3] border border-white/15 hover:text-white'
                  }`}
                >
                  {genre}
                </button>
              ))}
            </div>

            {genreMovies.length === 0 ? (
              <div className="rounded-lg border border-white/[0.08] bg-[#181818] p-8 text-center space-y-3">
                <p className="text-sm text-zinc-300">No movies match these filters yet.</p>
                <button
                  type="button"
                  onClick={() => {
                    setSelectedGenre('All');
                    setSelectedLanguage('all');
                    setSelectedYearRange('all');
                  }}
                  className="rounded-md bg-white px-4 py-2 text-xs font-semibold text-black"
                >
                  Reset Filters
                </button>
              </div>
            ) : (
              <div className="grid grid-cols-2 sm:grid-cols-3 md:grid-cols-4 lg:grid-cols-5 xl:grid-cols-6 gap-4">
                {genreMovies.map((m) =>
                  renderMixedCard({
                    kind: 'movie',
                    item: m,
                    year: m.releaseYear || 0,
                    rating: m.rating || 7.0,
                  }),
                )}
              </div>
            )}
          </section>
        )}

        {activeTab === 'series' && (
          <section key="series" className="cinema-view-enter mx-auto max-w-[1440px] px-4 sm:px-6 lg:px-12 pt-6 space-y-5">
            <div className="flex flex-wrap items-center justify-between gap-3 border-b border-white/[0.08] pb-4">
              <div className="hidden md:flex items-center gap-3">
                <Tv className="h-5 w-5 text-[#e50914]" aria-hidden="true" />
                <h1 className="font-display text-2xl sm:text-3xl font-bold tracking-tight text-white">Series</h1>
              </div>
              <div className="flex items-center gap-2 overflow-x-auto scrollbar-hide">
                <button
                  type="button"
                  aria-label="Filter series by era"
                  onClick={() => setFilterSheet('era')}
                  className={`inline-flex min-h-[40px] items-center gap-1.5 rounded-full border px-4 py-1.5 text-xs font-medium active:scale-95 transition-all whitespace-nowrap shrink-0 ${
                    selectedYearRange !== 'all'
                      ? 'border-white bg-white text-black font-semibold'
                      : 'border-white/25 bg-[#181818] text-zinc-200 hover:border-white'
                  }`}
                >
                  <span>{activeEraLabel}</span>
                  <ChevronDown className="h-3.5 w-3.5" aria-hidden="true" />
                </button>
                <button
                  type="button"
                  aria-label="Filter series by language"
                  onClick={() => setFilterSheet('language')}
                  className={`inline-flex min-h-[40px] items-center gap-1.5 rounded-full border px-4 py-1.5 text-xs font-medium active:scale-95 transition-all whitespace-nowrap shrink-0 ${
                    selectedLanguage !== 'all'
                      ? 'border-white bg-white text-black font-semibold'
                      : 'border-white/25 bg-[#181818] text-zinc-200 hover:border-white'
                  }`}
                >
                  <span>{activeLanguageLabel}</span>
                  <ChevronDown className="h-3.5 w-3.5" aria-hidden="true" />
                </button>
              </div>
            </div>

            <div className="flex items-center gap-2 overflow-x-auto scrollbar-hide pb-1">
              {availableGenres.map((genre) => (
                <button
                  key={genre}
                  type="button"
                  onClick={() => setSelectedGenre(genre)}
                  className={`min-h-[40px] rounded-full px-4 py-1.5 text-xs font-medium whitespace-nowrap active:scale-95 transition-all ${
                    selectedGenre === genre
                      ? 'bg-white text-black font-semibold'
                      : 'bg-[#181818] text-[#b3b3b3] border border-white/15 hover:text-white'
                  }`}
                >
                  {genre}
                </button>
              ))}
            </div>

            {genreSeries.length === 0 ? (
              <div className="rounded-lg border border-white/[0.08] bg-[#181818] p-8 text-center space-y-3">
                <p className="text-sm text-zinc-300">No series match these filters yet.</p>
                <button
                  type="button"
                  onClick={() => {
                    setSelectedGenre('All');
                    setSelectedLanguage('all');
                    setSelectedYearRange('all');
                  }}
                  className="rounded-md bg-white px-4 py-2 text-xs font-semibold text-black"
                >
                  Reset Filters
                </button>
              </div>
            ) : (
              <div className="grid grid-cols-2 sm:grid-cols-3 md:grid-cols-4 lg:grid-cols-5 xl:grid-cols-6 gap-4">
                {genreSeries.map((s) =>
                  renderMixedCard({
                    kind: 'series',
                    item: s,
                    year: s.firstAirYear || 0,
                    rating: s.rating || 7.2,
                  }),
                )}
              </div>
            )}
          </section>
        )}

        {activeTab === 'mylist' && (
          <section key="mylist" className="cinema-view-enter mx-auto max-w-[1440px] px-4 sm:px-6 lg:px-12 pt-6 space-y-8">
            <div className="border-b border-white/[0.08] pb-4 flex items-center justify-between gap-4">
              <div className="flex items-center gap-3">
                <Bookmark className="h-5 w-5 text-[#e50914]" aria-hidden="true" />
                <h1 className="font-display text-2xl sm:text-3xl font-bold tracking-tight text-white">My List</h1>
              </div>
              <span className="text-xs text-[#b3b3b3] tabular-nums">
                {watchlistMovies.length + watchlistSeries.length} saved
              </span>
            </div>

            {watchlistMovies.length === 0 && watchlistSeries.length === 0 ? (
              <div className="rounded-lg border border-white/[0.08] bg-[#181818] p-10 text-center space-y-3">
                <Bookmark className="h-9 w-9 text-zinc-500 mx-auto" aria-hidden="true" />
                <p className="text-base font-semibold text-white">Your My List is empty</p>
                <p className="text-xs text-[#b3b3b3] max-w-md mx-auto">
                  Tap + My List on any movie or series to keep it ready here for instant streaming or offline saving.
                </p>
                <button
                  type="button"
                  onClick={() => setActiveTab('home')}
                  className="inline-flex min-h-[40px] items-center rounded-md bg-white px-5 py-2 text-xs font-bold text-black hover:bg-white/90"
                >
                  Browse Home
                </button>
              </div>
            ) : (
              <div className="grid grid-cols-2 sm:grid-cols-3 md:grid-cols-4 lg:grid-cols-5 xl:grid-cols-6 gap-4">
                {watchlistMovies.map((m) =>
                  renderMixedCard({
                    kind: 'movie',
                    item: m,
                    year: m.releaseYear || 0,
                    rating: m.rating || 7.0,
                  }),
                )}
                {watchlistSeries.map((s) =>
                  renderMixedCard({
                    kind: 'series',
                    item: s,
                    year: s.firstAirYear || 0,
                    rating: s.rating || 7.2,
                  }),
                )}
              </div>
            )}

            {(favoriteMovies.length > 0 || favoriteSeries.length > 0) && (
              <div className="space-y-4 pt-2">
                <div className="flex items-center gap-2">
                  <Heart className="h-4 w-4 text-[#e50914] fill-[#e50914]" aria-hidden="true" />
                  <h2 className="font-display text-lg font-bold text-white">Favorites</h2>
                </div>
                <div className="grid grid-cols-2 sm:grid-cols-3 md:grid-cols-4 lg:grid-cols-5 xl:grid-cols-6 gap-4">
                  {favoriteMovies.map((m) =>
                    renderMixedCard({
                      kind: 'movie',
                      item: m,
                      year: m.releaseYear || 0,
                      rating: m.rating || 7.0,
                    }),
                  )}
                  {favoriteSeries.map((s) =>
                    renderMixedCard({
                      kind: 'series',
                      item: s,
                      year: s.firstAirYear || 0,
                      rating: s.rating || 7.2,
                    }),
                  )}
                </div>
              </div>
            )}
          </section>
        )}

        {activeTab === 'search' && (
          <div key="search" className="cinema-view-enter mx-auto max-w-[1440px] px-4 sm:px-6 lg:px-12 pt-6">
            <Suspense fallback={<div className="py-12 text-center text-xs text-zinc-400">Loading search…</div>}>
              <SearchView
                offlineContentKeys={offlineContentKeys}
                onSelectMovie={(m) => setSelectedMovie(m)}
                onSelectSeries={(s) => setSelectedSeries(s)}
                onBack={() => setActiveTab('home')}
              />
            </Suspense>
          </div>
        )}

        {activeTab === 'downloads' && (
          <div key="downloads" className="cinema-view-enter mx-auto max-w-[1440px] px-4 sm:px-6 lg:px-12 pt-6">
            <Suspense fallback={<div className="py-12 text-center text-xs text-zinc-400">Loading downloads…</div>}>
              <DownloadsView
                entries={offlineEntries}
                smartDownloads={preferences.smartDownloads ?? true}
                wifiOnlyDownloads={preferences.wifiOnlyDownloads ?? true}
                downloadQuality={preferences.downloadQuality || 'standard'}
                downloadAudioMode={preferences.downloadAudioMode || 'both'}
                onToggleSmartDownloads={(enabled) => handleUpdatePreferences({ smartDownloads: enabled })}
                onToggleWifiOnly={(enabled) => handleUpdatePreferences({ wifiOnlyDownloads: enabled })}
                onChangeDownloadQuality={(quality) => handleUpdatePreferences({ downloadQuality: quality })}
                onChangeDownloadAudioMode={(mode) => handleUpdatePreferences({ downloadAudioMode: mode })}
                onPause={async (assetId) => {
                  await pauseOfflineDownload(assetId);
                  await refreshOfflineList();
                }}
                onResumeOrRetry={handleResumeOrRetryDownload}
                onDelete={async (assetId) => {
                  await deleteOfflineDownload(assetId);
                  await refreshOfflineList();
                }}
                onPlayOffline={(entry) =>
                  handlePlayOffline(entry.assetId, entry.contentType, entry.contentId, entry.title)
                }
              />
            </Suspense>
          </div>
        )}

        {activeTab === 'profile' && (
          <div key="profile" className="cinema-view-enter">
            <Suspense fallback={<div className="py-12 text-center text-xs text-zinc-400">Loading profile…</div>}>
              <ProfileView
                preferences={preferences}
                watchlistCount={watchlistMovies.length + watchlistSeries.length}
                favoritesCount={favoriteMovies.length + favoriteSeries.length}
                downloadsCount={offlineEntries.filter((d) => d.status === 'completed').length}
                watchedCount={(feed?.recentlyWatched || []).length}
                catalogCounts={{ movies: movies.length, series: series.length }}
                scraping={scraping}
                profiles={profiles}
                activeProfile={activeProfile}
                onSelectProfile={handleSelectProfile}
                onCreateProfile={handleCreateProfile}
                onToggleProfileKids={handleToggleProfileKids}
                onDeleteProfile={handleDeleteProfile}
                onUpdatePreferences={handleUpdatePreferences}
                onSyncCatalog={handleScrapeRefresh}
                onOpenDownloads={() => setActiveTab('downloads')}
                onOpenMyList={() => setActiveTab('mylist')}
                onBackupRestored={() => {
                  setPreferences((prev) => ({
                    ...prev,
                    preferredQuality: readSavedPreferredQuality(),
                    autoplayNext: readSavedAutoplayNext(),
                    subtitleLanguage: readSavedSubtitleLang(),
                    subtitleSize: readSavedSubtitleSize(),
                    audioLanguage: readSavedAudioLang(),
                    smartDownloads: readSavedSmartDownloads(),
                    wifiOnlyDownloads: readSavedWifiOnlyDownloads(),
                    downloadQuality: readSavedDownloadQuality(),
                    downloadAudioMode: readSavedDownloadAudioMode(),
                  }));
                  loadFeed();
                }}
              />
            </Suspense>
          </div>
        )}
      </main>

      {/* Mobile Bottom Thumb-Zone Tab Bar (5 tabs) */}
      <nav
        aria-label="Mobile navigation"
        className="md:hidden fixed bottom-0 left-0 right-0 z-30 pb-safe border-t border-white/[0.08] bg-[#141414]/95 backdrop-blur-md grid grid-cols-5 h-14"
      >
        {mobileNavItems.map((item) => {
          const Icon = item.icon;
          const active = activeTab === item.id;
          return (
            <button
              key={item.id}
              type="button"
              onClick={() => setActiveTab(item.id)}
              className={`relative flex flex-col items-center justify-center min-h-[44px] transition-colors ${
                active ? 'text-white' : 'text-zinc-400'
              }`}
            >
              {active && (
                <span
                  aria-hidden="true"
                  className="absolute top-0 left-1/2 -translate-x-1/2 h-0.5 w-8 rounded-full bg-[#e50914]"
                />
              )}
              <Icon className={`h-4 w-4 ${active ? 'text-[#e50914]' : ''}`} aria-hidden="true" />
              <span className={`text-[10px] mt-0.5 ${active ? 'font-semibold' : 'font-medium'}`}>
                {item.label}
              </span>
            </button>
          );
        })}
      </nav>

      <OfflineIndicator onOpenDownloads={() => setActiveTab('downloads')} />

      {(selectedMovie || selectedSeries) && (
        <Suspense fallback={null}>
          <DetailModal
            movie={selectedMovie}
            series={selectedSeries}
            relatedMovies={relatedMedia.relatedMovies}
            relatedSeries={relatedMedia.relatedSeries}
            progressMap={progressMap}
            watchlistKeys={watchlistKeys}
            favoriteKeys={favoriteKeys}
            offlineEntries={offlineEntries}
            onClose={() => {
              setSelectedMovie(null);
              setSelectedSeries(null);
            }}
            onSelectMovie={(m) => {
              setSelectedSeries(null);
              setSelectedMovie(m);
            }}
            onSelectSeries={(s) => {
              setSelectedMovie(null);
              setSelectedSeries(s);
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
            onPauseDownload={async (assetId) => {
              await pauseOfflineDownload(assetId);
              await refreshOfflineList();
            }}
            onResumeDownload={handleResumeOrRetryDownload}
            onDeleteDownload={async (assetId) => {
              await deleteOfflineDownload(assetId);
              await refreshOfflineList();
            }}
            onToggleWatchlist={handleToggleWatchlist}
            onToggleFavorite={async (cType, cId) => {
              await cinemaApi.toggleFavorite(cType, cId);
              await loadFeed();
            }}
            onRecommendationCreated={() => {
              loadFeed();
            }}
          />
        </Suspense>
      )}

      {/* Netflix Bottom-Sheet / Modal Picker for Era & Audio Languages */}
      {filterSheet !== 'none' && (
        <div
          className="cinema-fade-in fixed inset-0 z-40 flex items-end sm:items-center justify-center bg-black/75 backdrop-blur-sm p-0 sm:p-4"
          role="dialog"
          aria-modal="true"
          aria-label={filterSheet === 'era' ? 'Select release era' : 'Select language'}
          onClick={() => setFilterSheet('none')}
        >
          <div
            className="cinema-sheet-up sm:cinema-modal-pop w-full sm:max-w-md rounded-t-2xl sm:rounded-xl border border-white/15 bg-[#181818] text-white shadow-2xl overflow-hidden max-h-[75vh] flex flex-col"
            onClick={(e) => e.stopPropagation()}
          >
            <div className="flex items-center justify-between border-b border-white/10 px-5 py-4">
              <h2 className="font-display text-base font-bold text-white">
                {filterSheet === 'era' ? 'Release Era' : 'Audio & Languages'}
              </h2>
              <button
                type="button"
                aria-label="Close filter sheet"
                onClick={() => setFilterSheet('none')}
                className="flex h-9 w-9 items-center justify-center rounded-full bg-white/10 text-white hover:bg-white/20"
              >
                <X className="h-4 w-4" aria-hidden="true" />
              </button>
            </div>

            <div className="overflow-y-auto p-3 space-y-1">
              {filterSheet === 'era' ? (
                ERA_FILTER_OPTIONS.map((opt) => {
                  const active = selectedYearRange === opt.value;
                  return (
                    <button
                      key={opt.value}
                      type="button"
                      onClick={() => {
                        setSelectedYearRange(opt.value);
                        setFilterSheet('none');
                      }}
                      className={`w-full flex items-center justify-between rounded-lg px-4 min-h-[46px] text-sm transition-colors ${
                        active ? 'bg-white/15 text-white font-semibold' : 'text-zinc-300 hover:bg-white/5'
                      }`}
                    >
                      <span>{opt.label}</span>
                      {active && <Check className="h-4 w-4 text-[#e50914]" aria-hidden="true" />}
                    </button>
                  );
                })
              ) : (
                <>
                  <button
                    type="button"
                    onClick={() => {
                      setSelectedLanguage('all');
                      setFilterSheet('none');
                    }}
                    className={`w-full flex items-center justify-between rounded-lg px-4 min-h-[46px] text-sm transition-colors ${
                      selectedLanguage === 'all' ? 'bg-white/15 text-white font-semibold' : 'text-zinc-300 hover:bg-white/5'
                    }`}
                  >
                    <span>All Languages</span>
                    {selectedLanguage === 'all' && <Check className="h-4 w-4 text-[#e50914]" aria-hidden="true" />}
                  </button>
                  {availableLanguages.map((lang) => {
                    const active = selectedLanguage === lang.code;
                    return (
                      <button
                        key={lang.code}
                        type="button"
                        onClick={() => {
                          setSelectedLanguage(lang.code);
                          setFilterSheet('none');
                        }}
                        className={`w-full flex items-center justify-between rounded-lg px-4 min-h-[46px] text-sm transition-colors ${
                          active ? 'bg-white/15 text-white font-semibold' : 'text-zinc-300 hover:bg-white/5'
                        }`}
                      >
                        <span>{lang.count > 0 ? `${lang.label} (${lang.count})` : lang.label}</span>
                        {active && <Check className="h-4 w-4 text-[#e50914]" aria-hidden="true" />}
                      </button>
                    );
                  })}
                </>
              )}
            </div>

            <div className="border-t border-white/10 px-5 py-3 pb-safe">
              <button
                type="button"
                disabled={scraping}
                onClick={() => {
                  setFilterSheet('none');
                  handleScrapeRefresh();
                }}
                className="w-full inline-flex min-h-[42px] items-center justify-center gap-2 rounded-lg bg-white/10 px-4 py-2 text-xs font-semibold text-white hover:bg-white/15 disabled:opacity-50"
              >
                <RefreshCw className={`h-3.5 w-3.5 ${scraping ? 'animate-spin' : ''}`} />
                {scraping ? 'Discovering Titles...' : 'Discover More Titles'}
              </button>
            </div>
          </div>
        </div>
      )}

      {playerSession && (
        <Suspense
          fallback={
            <div className="fixed inset-0 z-50 flex items-center justify-center bg-black text-xs text-zinc-300">
              Starting player…
            </div>
          }
        >
          <VideoPlayerModal
            session={playerSession}
            preferences={preferences}
            progressMap={progressMap}
            onClose={() => setPlayerSession(null)}
            onProgressSynced={() => {
              if (isOnline) loadFeed();
            }}
            onPlaybackCompleted={(cType, cId) => {
              void runSmartDownloadsTransition(cType, cId);
            }}
            onPlayNextEpisode={(epId) => {
              const offlineNext = offlineEntries.find(
                (d) => d.contentType === 'episode' && d.contentId === epId && d.status === 'completed',
              );
              if (offlineNext) {
                void handlePlayOffline(offlineNext.assetId, 'episode', epId, offlineNext.title);
              } else {
                void handlePlay('episode', epId, true);
              }
            }}
            onSubtitleLanguageChange={(lang) => {
              const safeSub = sanitizeStrictEnHiLang(lang, true);
              setPreferences((prev) => ({ ...prev, subtitleLanguage: safeSub }));
              writePersistentState('cinema_subtitle_lang_v1', safeSub);
            }}
            onSubtitleSizeChange={(size) => {
              setPreferences((prev) => ({ ...prev, subtitleSize: size }));
              writePersistentState('cinema_subtitle_size_v1', size);
            }}
            onAudioLanguageChange={(lang) => {
              const safeAudio = sanitizeStrictEnHiLang(lang, false);
              setPreferences((prev) => ({ ...prev, audioLanguage: safeAudio }));
              writePersistentState('cinema_audio_lang_v1', safeAudio);
            }}
            onQualityPreferenceChange={(quality) => {
              setPreferences((prev) => ({ ...prev, preferredQuality: quality }));
              writePersistentState('cinema_preferred_quality_v1', quality);
            }}
          />
        </Suspense>
      )}

      {/* Automatic Verified GitHub APK Install Prompt */}
      {autoUpdatePrompt && !playerSession && (
        <div
          role="dialog"
          aria-modal="true"
          aria-label="Update Ready to Install"
          className="cinema-fade-in fixed inset-0 z-50 flex items-end sm:items-center justify-center bg-black/80 backdrop-blur-sm p-0 sm:p-4"
        >
          <div className="cinema-sheet-up sm:cinema-modal-pop w-full sm:max-w-md rounded-t-2xl sm:rounded-xl border border-white/15 bg-[#181818] p-5 pb-safe space-y-4 shadow-2xl">
            <div className="flex items-start justify-between gap-3">
              <div className="flex items-center gap-3">
                <div className="flex h-11 w-11 shrink-0 items-center justify-center rounded-lg bg-[#e50914]/15 border border-[#e50914]/40 text-[#e50914]">
                  <ShieldCheck className="h-6 w-6" aria-hidden="true" />
                </div>
                <div>
                  <h2 className="font-display text-lg font-bold text-white">
                    Update Ready · v{autoUpdatePrompt.version}
                  </h2>
                  <p className="text-xs text-[#b3b3b3]">
                    Downloaded &amp; verified from GitHub
                    {autoUpdatePrompt.sizeBytes > 0
                      ? ` · ${(autoUpdatePrompt.sizeBytes / (1024 * 1024)).toFixed(1)} MB`
                      : ''}
                  </p>
                </div>
              </div>
              <button
                type="button"
                aria-label="Dismiss update prompt"
                onClick={() => {
                  dismissedUpdateVersionRef.current = autoUpdatePrompt.version;
                  setAutoUpdatePrompt(null);
                }}
                className="flex h-10 w-10 items-center justify-center rounded-full bg-white/10 text-zinc-200 hover:bg-white/20"
              >
                <X className="h-4 w-4" />
              </button>
            </div>

            {autoUpdatePrompt.releaseNotes && (
              <p className="text-xs text-zinc-300 leading-relaxed line-clamp-4 whitespace-pre-line rounded-lg bg-[#141414] border border-white/[0.06] p-3">
                {autoUpdatePrompt.releaseNotes}
              </p>
            )}

            <p className="text-xs text-zinc-400">
              Your downloads, My List, watch progress, and preferences stay completely intact.
            </p>

            {autoUpdatePrompt.needsPermission && (
              <p className="text-xs text-amber-300 bg-amber-500/10 border border-amber-500/30 rounded-lg px-3 py-2">
                Allow &quot;Install unknown apps&quot; for CINEMA in Android Settings, then navigate back—the installer will open automatically.
              </p>
            )}

            {autoUpdatePrompt.installerLaunched && !autoUpdatePrompt.error && (
              <p className="text-xs text-emerald-300 bg-emerald-500/10 border border-emerald-500/30 rounded-lg px-3 py-2">
                Android installer opened. Follow the system prompt to finish updating—or use Open APK in Browser below if your device blocks in-app installers.
              </p>
            )}

            {autoUpdateProgress?.signatureMismatch && !autoUpdatePrompt.error && (
              <p className="text-xs text-amber-300 bg-amber-500/10 border border-amber-500/30 rounded-lg px-3 py-2">
                Note: This APK uses a different signing key than your older install. If Android blocks the in-place update, uninstall the older build once and install this APK.
              </p>
            )}

            {autoUpdatePrompt.error && (
              <p className="text-xs text-[#e50914]">{autoUpdatePrompt.error}</p>
            )}

            <div className="flex flex-wrap items-center gap-2.5 pt-1">
              <button
                type="button"
                disabled={Boolean(autoUpdatePrompt.installing)}
                onClick={async () => {
                  const bridge = getNativeMedia3Bridge();
                  if (!bridge) return;
                  setAutoUpdatePrompt((prev) =>
                    prev ? { ...prev, installing: true, error: undefined } : prev,
                  );
                  try {
                    const res = await bridge.installGitHubUpdate();
                    if (res.started) {
                      setAutoUpdatePrompt((prev) =>
                        prev
                          ? {
                              ...prev,
                              installing: false,
                              needsPermission: false,
                              installerLaunched: true,
                              error: undefined,
                            }
                          : prev,
                      );
                    } else if (res.reason === 'permission_required') {
                      setAutoUpdatePrompt((prev) =>
                        prev
                          ? { ...prev, installing: false, needsPermission: true, installerLaunched: false, error: undefined }
                          : prev,
                      );
                    } else if (res.reason === 'no_apk_downloaded') {
                      setAutoUpdatePrompt((prev) =>
                        prev
                          ? {
                              ...prev,
                              installing: false,
                              error: 'Downloaded APK file was not found. Use Open APK in Browser or check Profile → App Updates.',
                            }
                          : prev,
                      );
                    } else {
                      setAutoUpdatePrompt((prev) =>
                        prev
                          ? {
                              ...prev,
                              installing: false,
                              error: `Installer did not start (${res.reason || 'unknown'}). Try Open APK in Browser below.`,
                            }
                          : prev,
                      );
                    }
                  } catch (err) {
                    setAutoUpdatePrompt((prev) =>
                      prev
                        ? {
                            ...prev,
                            installing: false,
                            error: err instanceof Error ? err.message : 'Unable to start installer.',
                          }
                        : prev,
                    );
                  }
                }}
                className="flex-1 min-h-[44px] inline-flex items-center justify-center gap-2 rounded bg-white px-4 py-2.5 text-sm font-bold text-black hover:bg-white/90 active:scale-95 transition-transform disabled:opacity-60"
              >
                <Download className="h-4 w-4" aria-hidden="true" />
                {autoUpdatePrompt.installing
                  ? 'Opening Installer...'
                  : autoUpdatePrompt.installerLaunched
                    ? 'Open Installer Again'
                    : 'Install Now'}
              </button>
              <button
                type="button"
                onClick={() => {
                  dismissedUpdateVersionRef.current = autoUpdatePrompt.version;
                  setAutoUpdatePrompt(null);
                }}
                className="min-h-[44px] rounded bg-[#2a2a2e] px-4 py-2.5 text-sm font-semibold text-zinc-200 hover:bg-[#38383d]"
              >
                Later
              </button>
            </div>

            {(autoUpdatePrompt.installerLaunched ||
              autoUpdatePrompt.error ||
              autoUpdatePrompt.needsPermission ||
              autoUpdateProgress?.signatureMismatch) && (
              <a
                href={
                  autoUpdatePrompt.apkDownloadUrl ||
                  'https://github.com/sdxbyte/Cinema/releases/latest/download/cinema-universal.apk'
                }
                target="_blank"
                rel="noopener noreferrer"
                className="w-full min-h-[40px] inline-flex items-center justify-center gap-1.5 rounded border border-white/15 bg-white/5 px-3 py-2 text-xs font-medium text-zinc-200 hover:bg-white/10"
              >
                <ExternalLink className="h-3.5 w-3.5" aria-hidden="true" />
                Open APK in Browser (Fallback)
              </a>
            )}
          </div>
        </div>
      )}
    </div>
  );
}
