import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import Hls from 'hls.js';
import {
  ArrowLeft,
  Cast,
  Check,
  Gauge,
  ListVideo,
  Lock,
  Maximize,
  MessageSquareText,
  Minimize,
  Pause,
  PictureInPicture2,
  Play,
  Plus,
  RotateCcw,
  RotateCw,
  Scan,
  SkipForward,
  SlidersHorizontal,
  Sun,
  Unlock,
  Volume1,
  Volume2,
  VolumeX,
  X,
} from 'lucide-react';
import type {
  MediaFormat,
  SeasonItem,
  UserPreferences,
  WatchProgressRecord,
} from '../../packages/shared/src/types.ts';
import {
  extractPixelHeight,
  formatPixelTierLabel,
  getLanguageLabel,
  isEnglishOrHindiCode,
  languageCodesMatch,
  normalizeLanguageCode,
  parseQualityPreferenceToHeight,
  selectBestStreamForAudioAndPixels,
  srtToVtt,
} from '../../services/metadata/src/language-utils.ts';
import { cinemaApi } from '../lib/api.ts';
import { upgradeHdImageUrl } from '../lib/image-utils.ts';
import { findActiveCues, parseVttCues, type SubtitleCue } from '../lib/subtitle-cues.ts';

export interface PlayerStreamVariant {
  assetId: string;
  qualityLabel: string;
  streamUrl: string;
  format: MediaFormat;
  fileSizeBytes: number;
  audioTracks: string[];
  isRemux?: boolean;
  audioStreamIndex?: number;
}

export interface PlayerSessionInput {
  contentType: 'movie' | 'episode';
  contentId: string;
  title: string;
  subtitleText?: string;
  overview?: string;
  backdropUrl?: string | null;
  streamUrl: string;
  format: MediaFormat;
  qualityLabel?: string;
  durationSeconds?: number;
  audioLanguage?: string;
  audioTracks?: string[];
  availableStreams?: PlayerStreamVariant[];
  startPositionSeconds: number;
  subtitles: Array<{ languageCode: string; label: string; url: string; isDefault?: boolean }>;
  isOfflinePlayback?: boolean;
  attributionText?: string | null;
  nextEpisode?: {
    id: string;
    title: string;
    overview?: string;
    stillUrl?: string | null;
  } | null;
  seriesContext?: {
    seriesId: string;
    seriesTitle: string;
    seasons: SeasonItem[];
  } | null;
}

export type SubtitleAppearanceStyle = 'classic' | 'yellow' | 'box';

interface AudioTrackOption {
  id: string;
  index: number;
  code: string;
  label: string;
  kind: 'hls' | 'native' | 'stream' | 'metadata';
  streamUrl?: string;
  format?: MediaFormat;
  qualityLabel?: string;
}

interface ResolvedSubtitleTrack {
  trackKey: string;
  languageCode: string;
  label: string;
  url: string;
  isDefault?: boolean;
  cues: SubtitleCue[];
}

function assignSubtitleTrackKeys<T extends { languageCode: string }>(
  items: T[],
): Array<T & { trackKey: string }> {
  const seen = new Set<string>();
  return items.map((item, idx) => {
    const base = item.languageCode.startsWith('custom-')
      ? item.languageCode
      : normalizeLanguageCode(item.languageCode, 'en') || 'en';
    const trackKey = !seen.has(base) ? base : `${base}#${idx}`;
    seen.add(trackKey);
    return { ...item, trackKey };
  });
}

interface VideoPlayerModalProps {
  session: PlayerSessionInput;
  preferences: UserPreferences;
  progressMap?: Map<string, WatchProgressRecord>;
  onClose: () => void;
  onProgressSynced?: () => void;
  onPlaybackCompleted?: (contentType: 'movie' | 'episode', contentId: string) => void;
  onPlayNextEpisode?: (episodeId: string) => void;
  onSubtitleLanguageChange?: (languageCode: string) => void;
  onSubtitleSizeChange?: (size: 'small' | 'medium' | 'large') => void;
  onAudioLanguageChange?: (languageCode: string) => void;
  onQualityPreferenceChange?: (quality: string) => void;
}

const SPEEDS = [
  { value: 0.5, shortLabel: '0.5x', label: '0.5x' },
  { value: 0.75, shortLabel: '0.75x', label: '0.75x' },
  { value: 1, shortLabel: '1x', label: '1x (Normal)' },
  { value: 1.25, shortLabel: '1.25x', label: '1.25x' },
  { value: 1.5, shortLabel: '1.5x', label: '1.5x' },
  { value: 2, shortLabel: '2x', label: '2x' },
];

type ActivePopover = 'none' | 'audioSubtitles' | 'speed' | 'quality' | 'episodes';

function formatClock(sec: number): string {
  if (!Number.isFinite(sec) || sec < 0) return '0:00';
  const total = Math.floor(sec);
  const h = Math.floor(total / 3600);
  const m = Math.floor((total % 3600) / 60);
  const s = total % 60;
  if (h > 0) return `${h}:${String(m).padStart(2, '0')}:${String(s).padStart(2, '0')}`;
  return `${m}:${String(s).padStart(2, '0')}`;
}

function isRemuxStreamUrl(url: string): boolean {
  return url.includes('/api/media/remux');
}

function parseRemuxStartSeconds(url: string): number {
  const match = /[?&]start=(\d+(?:\.\d+)?)/.exec(url);
  return match ? Math.max(0, Math.floor(Number.parseFloat(match[1]) || 0)) : 0;
}

function stripRemuxStartParam(url: string): string {
  return url.replace(/([?&])start=[^&]*/g, '$1').replace(/[?&]+$/, '').replace(/\?&/, '?');
}

function withRemuxStartSeconds(url: string, startSec: number): string {
  const clamped = Math.max(0, Math.floor(startSec));
  const clean = stripRemuxStartParam(url);
  if (clamped <= 0) return clean;
  return `${clean}${clean.includes('?') ? '&' : '?'}start=${clamped}`;
}

function readSavedSubStyle(): SubtitleAppearanceStyle {
  try {
    const val = window.localStorage.getItem('cinema_subtitle_style_v1');
    if (val === 'classic' || val === 'yellow' || val === 'box') return val;
  } catch {
    // Ignore storage error
  }
  return 'classic';
}

export const VideoPlayerModal: React.FC<VideoPlayerModalProps> = ({
  session,
  preferences,
  progressMap,
  onClose,
  onProgressSynced,
  onPlaybackCompleted,
  onPlayNextEpisode,
  onSubtitleLanguageChange,
  onSubtitleSizeChange,
  onAudioLanguageChange,
  onQualityPreferenceChange,
}) => {
  const containerRef = useRef<HTMLDivElement>(null);
  const videoRef = useRef<HTMLVideoElement>(null);
  const progressBarRef = useRef<HTMLDivElement>(null);
  const subFileInputRef = useRef<HTMLInputElement>(null);
  const hlsRef = useRef<Hls | null>(null);
  const hudTimerRef = useRef<number | null>(null);
  const pauseIdleTimerRef = useRef<number | null>(null);
  const rippleTimerRef = useRef<number | null>(null);
  const toastTimerRef = useRef<number | null>(null);
  const edgeGaugeTimerRef = useRef<number | null>(null);
  const resumeAtRef = useRef<number>(session.startPositionSeconds || 0);
  const lastTapRef = useRef<{ time: number; side: 'left' | 'right' | 'center' }>({
    time: 0,
    side: 'center',
  });
  const touchGestureRef = useRef<{
    startX: number;
    startY: number;
    mode: 'none' | 'brightness' | 'volume' | 'pinch';
    startVal: number;
    pinchStartDist?: number;
  }>({ startX: 0, startY: 0, mode: 'none', startVal: 1 });
  const isScrubbingRef = useRef(false);
  const scrubTargetRef = useRef<number | null>(null);

  const preferredAudioLangRef = useRef<string>(preferences.audioLanguage);
  preferredAudioLangRef.current = preferences.audioLanguage;
  const preferredSubLangRef = useRef<string>(preferences.subtitleLanguage);
  preferredSubLangRef.current = preferences.subtitleLanguage;
  const previousWorkingStreamRef = useRef<{
    streamUrl: string;
    format: MediaFormat;
    qualityLabel: string;
  } | null>(null);
  const manualAudioChoiceRef = useRef<boolean>(false);

  const pickInitialSubtitle = useCallback(() => {
    const allowedSubs = session.subtitles.filter((s) => isEnglishOrHindiCode(s.languageCode));
    if (allowedSubs.length === 0) return 'off';
    const prefLang = preferredSubLangRef.current;
    if (prefLang === 'off') return 'off';
    const keyed = assignSubtitleTrackKeys(allowedSubs);
    const prefMatch = keyed.find((s) => languageCodesMatch(s.languageCode, prefLang));
    if (prefMatch) return prefMatch.trackKey;
    const enMatch = keyed.find((s) => languageCodesMatch(s.languageCode, 'en'));
    if (enMatch) return enMatch.trackKey;
    const hiMatch = keyed.find((s) => languageCodesMatch(s.languageCode, 'hi'));
    if (hiMatch) return hiMatch.trackKey;
    return keyed.find((s) => s.isDefault)?.trackKey || keyed[0]?.trackKey || 'off';
  }, [session.subtitles]);

  const initialStreamUrl = useMemo(() => {
    const startSec = session.startPositionSeconds || 0;
    if (isRemuxStreamUrl(session.streamUrl) && startSec > 15) {
      return withRemuxStartSeconds(session.streamUrl, startSec);
    }
    return session.streamUrl;
  }, [session.streamUrl, session.startPositionSeconds]);

  const remuxBaseOffsetRef = useRef<number>(parseRemuxStartSeconds(initialStreamUrl));
  const [remuxBaseOffset, setRemuxBaseOffset] = useState<number>(() => parseRemuxStartSeconds(initialStreamUrl));
  const [activeStreamUrl, setActiveStreamUrl] = useState(initialStreamUrl);
  const [activeFormat, setActiveFormat] = useState<MediaFormat>(session.format);
  const [activeQualityLabel, setActiveQualityLabel] = useState(session.qualityLabel || 'HD');

  useEffect(() => {
    const startSec = session.startPositionSeconds || 0;
    const isRemux = isRemuxStreamUrl(initialStreamUrl);
    resumeAtRef.current = isRemux ? 0 : startSec;
    const offset = parseRemuxStartSeconds(initialStreamUrl);
    remuxBaseOffsetRef.current = offset;
    setRemuxBaseOffset(offset);
    setActiveStreamUrl(initialStreamUrl);
    setActiveFormat(session.format);
    setActiveQualityLabel(session.qualityLabel || 'HD');
  }, [session.contentId, initialStreamUrl, session.format, session.qualityLabel, session.startPositionSeconds]);

  const [isPlaying, setIsPlaying] = useState(false);
  const [isBuffering, setIsBuffering] = useState(true);
  const [pausedIdle, setPausedIdle] = useState(false);
  const [volume, setVolume] = useState(1);
  const [isMuted, setIsMuted] = useState(false);
  const [brightness, setBrightness] = useState(1);
  const [currentTime, setCurrentTime] = useState(session.startPositionSeconds || 0);
  const [duration, setDuration] = useState(session.durationSeconds || 0);
  const [bufferedEnd, setBufferedEnd] = useState(0);
  const [showRemainingTime, setShowRemainingTime] = useState(true);
  const [playbackRate, setPlaybackRate] = useState(1);
  const [fillScreen, setFillScreen] = useState(false);
  const [isLocked, setIsLocked] = useState(false);
  const [lockNoticeVisible, setLockNoticeVisible] = useState(false);
  const [nextHoverPreview, setNextHoverPreview] = useState(false);

  const [activePopover, setActivePopover] = useState<ActivePopover>('none');
  const [activeSeasonIdx, setActiveSeasonIdx] = useState(() => {
    if (!session.seriesContext) return 0;
    const idx = session.seriesContext.seasons.findIndex((sea) =>
      sea.episodes.some((ep) => ep.id === session.contentId),
    );
    return idx >= 0 ? idx : 0;
  });

  const [activeSubtitle, setActiveSubtitle] = useState<string>(pickInitialSubtitle);
  const [subtitleStyle, setSubtitleStyle] = useState<SubtitleAppearanceStyle>(() =>
    typeof window !== 'undefined' ? readSavedSubStyle() : 'classic',
  );
  const [subtitleOffsetSeconds, setSubtitleOffsetSeconds] = useState(0);
  const [fetchingSubtitles, setFetchingSubtitles] = useState(false);
  const [resolvedSubtitles, setResolvedSubtitles] = useState<ResolvedSubtitleTrack[]>(() =>
    assignSubtitleTrackKeys(
      session.subtitles.filter((s) => isEnglishOrHindiCode(s.languageCode)),
    ).map((s) => ({ ...s, cues: [] })),
  );

  const [extraDiscoveredStreams, setExtraDiscoveredStreams] = useState<PlayerStreamVariant[]>(
    () => session.availableStreams || [],
  );
  const [nativeAudioTracks, setNativeAudioTracks] = useState<AudioTrackOption[]>([]);
  const [hlsAudioTracks, setHlsAudioTracks] = useState<AudioTrackOption[]>([]);
  const [hlsLevels, setHlsLevels] = useState<Array<{ index: number; label: string; height?: number }>>([]);
  const [selectedHlsLevel, setSelectedHlsLevel] = useState<number>(-1);
  const [selectedPixelHeight, setSelectedPixelHeight] = useState<number>(() =>
    parseQualityPreferenceToHeight(preferences.preferredQuality),
  );

  useEffect(() => {
    setExtraDiscoveredStreams(session.availableStreams || []);
    setNativeAudioTracks([]);
    setHlsAudioTracks([]);
    setSelectedPixelHeight(parseQualityPreferenceToHeight(preferences.preferredQuality));
    previousWorkingStreamRef.current = null;
    manualAudioChoiceRef.current = false;
  }, [session.contentId, session.availableStreams, preferences.preferredQuality]);

  const baseAudioOptions = useMemo<AudioTrackOption[]>(() => {
    const streamOptions: AudioTrackOption[] = [];
    const variants = extraDiscoveredStreams;
    const nonMkvCoveredLangs = new Set<string>();
    const rawPrimaryNorm = normalizeLanguageCode(session.audioLanguage, 'en');
    const primaryNorm = isEnglishOrHindiCode(rawPrimaryNorm) ? rawPrimaryNorm : 'en';

    for (const variant of variants) {
      if (variant.format !== 'mkv' || variant.isRemux) {
        const langs =
          variant.audioTracks && variant.audioTracks.length > 0
            ? variant.audioTracks
            : [primaryNorm];
        for (const rawLang of langs) {
          const code = normalizeLanguageCode(rawLang, '');
          if (code && isEnglishOrHindiCode(code)) nonMkvCoveredLangs.add(code);
        }
      }
    }

    // Group stream variants cleanly by audio language (Netflix-style: Audio list never duplicates per pixel tier)
    const buckets = new Map<string, { code: string; variants: PlayerStreamVariant[]; hasRemux: boolean; remuxTrackIdx?: number }>();

    variants.forEach((variant, vIdx) => {
      if (!variant.streamUrl) return;
      const langs =
        variant.audioTracks && variant.audioTracks.length > 0
          ? variant.audioTracks
          : [primaryNorm];

      langs.forEach((rawLang, langIdx) => {
        const rawTrim = String(rawLang || '').trim().toLowerCase();
        const isUnknown = !rawTrim || rawTrim === 'und' || rawTrim === 'unknown';
        const code = isUnknown ? 'und' : normalizeLanguageCode(rawLang, '');
        if (code !== 'und' && (!code || !isEnglishOrHindiCode(code))) {
          return;
        }

        // Only expose MKV variants directly if they offer an audio track not already covered by MP4/remux
        if (variant.format === 'mkv' && !variant.isRemux && code !== 'und' && nonMkvCoveredLangs.has(code)) {
          return;
        }

        const bucketKey = variant.isRemux
          ? `remux:${code}:${variant.audioStreamIndex ?? langIdx}`
          : code === 'und'
            ? `und:${vIdx}`
            : `lang:${code}`;

        const existing = buckets.get(bucketKey);
        if (existing) {
          existing.variants.push(variant);
        } else {
          buckets.set(bucketKey, {
            code,
            variants: [variant],
            hasRemux: Boolean(variant.isRemux),
            remuxTrackIdx: variant.audioStreamIndex,
          });
        }
      });
    });

    for (const bucket of buckets.values()) {
      const bestForPixels =
        selectBestStreamForAudioAndPixels(
          bucket.variants,
          bucket.code === 'und' ? undefined : bucket.code,
          selectedPixelHeight,
        ) || bucket.variants[0];
      if (!bestForPixels) continue;

      const langDisplay =
        bucket.code === 'und' ? `Audio Track ${streamOptions.length + 1}` : getLanguageLabel(bucket.code);
      const isOrig = bucket.code !== 'und' && languageCodesMatch(bucket.code, primaryNorm);
      const niceLabel =
        bucket.code === 'und'
          ? langDisplay
          : bestForPixels.format === 'mkv' && !bestForPixels.isRemux
            ? `${langDisplay} (MKV)`
            : isOrig
              ? `${langDisplay} [Original]`
              : `${langDisplay} (Dubbed)`;

      streamOptions.push({
        id: `stream:${bestForPixels.assetId}:${bucket.remuxTrackIdx ?? streamOptions.length}:${bucket.code}`,
        index: streamOptions.length,
        code: bucket.code,
        label: niceLabel,
        kind: 'stream',
        streamUrl: bestForPixels.streamUrl,
        format: bestForPixels.format,
        qualityLabel: bestForPixels.qualityLabel,
      });
    }

    const finalizeStrictEnHiOptions = (list: AudioTrackOption[]): AudioTrackOption[] => {
      const filtered = list.filter((t) => t.code === 'und' || isEnglishOrHindiCode(t.code));
      const named = filtered.filter((t) => isEnglishOrHindiCode(t.code));
      const pool = named.length > 0 ? named : filtered;
      const rank = (c: string) => {
        const n = normalizeLanguageCode(c, '');
        if (n === 'en') return 0;
        if (n === 'hi') return 1;
        return 2;
      };
      return [...pool].sort((a, b) => rank(a.code) - rank(b.code));
    };

    if (hlsAudioTracks.length > 0) {
      const merged = [...hlsAudioTracks];
      for (const opt of streamOptions) {
        if (
          opt.streamUrl &&
          stripRemuxStartParam(opt.streamUrl) !== stripRemuxStartParam(activeStreamUrl) &&
          !merged.some((m) => m.code !== 'und' && languageCodesMatch(m.code, opt.code))
        ) {
          merged.push({ ...opt, index: merged.length });
        }
      }
      const finalized = finalizeStrictEnHiOptions(merged);
      if (finalized.length > 0) return finalized;
    }

    if (nativeAudioTracks.length > 1) {
      const merged = [...nativeAudioTracks];
      for (const opt of streamOptions) {
        if (
          opt.streamUrl &&
          stripRemuxStartParam(opt.streamUrl) !== stripRemuxStartParam(activeStreamUrl) &&
          !merged.some((n) => n.code !== 'und' && languageCodesMatch(n.code, opt.code))
        ) {
          merged.push({ ...opt, index: merged.length });
        }
      }
      const finalized = finalizeStrictEnHiOptions(merged);
      if (finalized.length > 0) return finalized;
    }

    if (streamOptions.length > 0) {
      const finalized = finalizeStrictEnHiOptions(streamOptions);
      if (finalized.length > 0) return finalized;
    }

    if (nativeAudioTracks.length === 1 && (nativeAudioTracks[0].code === 'und' || isEnglishOrHindiCode(nativeAudioTracks[0].code))) {
      return nativeAudioTracks;
    }

    return [
      {
        id: `meta:${primaryNorm}`,
        index: 0,
        code: primaryNorm,
        label: `${getLanguageLabel(primaryNorm)} [Original]`,
        kind: 'metadata',
      },
    ];
  }, [
    activeStreamUrl,
    extraDiscoveredStreams,
    hlsAudioTracks,
    nativeAudioTracks,
    selectedPixelHeight,
    session.audioLanguage,
  ]);

  const [audioTracks, setAudioTracks] = useState<AudioTrackOption[]>(baseAudioOptions);
  const resolveMatchingAudioId = useCallback(
    (options: AudioTrackOption[], streamUrl: string, currentChoiceId?: string): string => {
      if (
        currentChoiceId &&
        (currentChoiceId.startsWith('native:') || currentChoiceId.startsWith('hls:')) &&
        options.some((t) => t.id === currentChoiceId)
      ) {
        return currentChoiceId;
      }
      const cleanActive = stripRemuxStartParam(streamUrl);
      const streamMatches = options.filter(
        (t) => t.streamUrl && stripRemuxStartParam(t.streamUrl) === cleanActive,
      );
      if (streamMatches.length === 1) return streamMatches[0].id;
      if (streamMatches.length > 1) {
        const existingChoice = currentChoiceId ? streamMatches.find((t) => t.id === currentChoiceId) : undefined;
        if (existingChoice) return existingChoice.id;
        const prefStream = streamMatches.find((t) => languageCodesMatch(t.code, preferredAudioLangRef.current));
        if (prefStream) return prefStream.id;
        return streamMatches[0].id;
      }
      const prefMatch = options.find((t) => languageCodesMatch(t.code, preferredAudioLangRef.current));
      if (prefMatch) return prefMatch.id;
      const primaryCodeMatch = options.find((t) =>
        languageCodesMatch(t.code, normalizeLanguageCode(session.audioLanguage, 'en')),
      );
      return primaryCodeMatch?.id || options[0]?.id || 'meta:en';
    },
    [session.audioLanguage],
  );
  const [selectedAudioId, setSelectedAudioId] = useState<string>(() =>
    resolveMatchingAudioId(baseAudioOptions, initialStreamUrl),
  );

  useEffect(() => {
    setAudioTracks(baseAudioOptions);
    setSelectedAudioId((prev) => resolveMatchingAudioId(baseAudioOptions, activeStreamUrl, prev));
  }, [baseAudioOptions, activeStreamUrl, resolveMatchingAudioId]);

  const [isFullscreen, setIsFullscreen] = useState(false);
  const [pipSupported, setPipSupported] = useState(false);
  const [hudVisible, setHudVisible] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [retryCount, setRetryCount] = useState(0);
  const [useCors, setUseCors] = useState(session.subtitles.length > 0);
  const [nextCountdown, setNextCountdown] = useState<number | null>(null);
  const [skipIntroDismissed, setSkipIntroDismissed] = useState(false);

  // Scrubber preview state
  const [hoverTime, setHoverTime] = useState<number | null>(null);
  const [hoverPercent, setHoverPercent] = useState<number>(0);

  // Seek ripple, edge vertical sliders & Gesture feedback
  const [seekRipple, setSeekRipple] = useState<{ side: 'left' | 'right'; seconds: number } | null>(null);
  const [edgeGauge, setEdgeGauge] = useState<{ side: 'left' | 'right'; type: 'brightness' | 'volume'; percent: number } | null>(null);
  const [osdToast, setOsdToast] = useState<{ type: 'brightness' | 'volume' | 'info'; label: string; percent?: number } | null>(null);

  const hlsRecoveredRef = useRef(0);
  const lastSavedRef = useRef<number>(0);

  const showToast = useCallback((toast: { type: 'brightness' | 'volume' | 'info'; label: string; percent?: number }) => {
    setOsdToast(toast);
    if (toastTimerRef.current) window.clearTimeout(toastTimerRef.current);
    toastTimerRef.current = window.setTimeout(() => setOsdToast(null), 1300);
  }, []);

  const showEdgeGaugeOverlay = useCallback((side: 'left' | 'right', type: 'brightness' | 'volume', percent: number) => {
    setEdgeGauge({ side, type, percent });
    if (edgeGaugeTimerRef.current) window.clearTimeout(edgeGaugeTimerRef.current);
    edgeGaugeTimerRef.current = window.setTimeout(() => setEdgeGauge(null), 1100);
  }, []);

  const wakeHud = useCallback(() => {
    setHudVisible(true);
    setPausedIdle(false);
    if (hudTimerRef.current) window.clearTimeout(hudTimerRef.current);
    if (pauseIdleTimerRef.current) window.clearTimeout(pauseIdleTimerRef.current);
    hudTimerRef.current = window.setTimeout(() => {
      if (videoRef.current && !videoRef.current.paused && activePopover === 'none') {
        setHudVisible(false);
      }
    }, 3200);
  }, [activePopover]);

  useEffect(() => {
    if (!isPlaying && !isLocked && !error && activePopover === 'none') {
      if (pauseIdleTimerRef.current) window.clearTimeout(pauseIdleTimerRef.current);
      pauseIdleTimerRef.current = window.setTimeout(() => {
        setPausedIdle(true);
      }, 3600);
    } else {
      setPausedIdle(false);
      if (pauseIdleTimerRef.current) window.clearTimeout(pauseIdleTimerRef.current);
    }
    return () => {
      if (pauseIdleTimerRef.current) window.clearTimeout(pauseIdleTimerRef.current);
    };
  }, [isPlaying, isLocked, error, activePopover]);

  useEffect(() => {
    wakeHud();
    return () => {
      if (hudTimerRef.current) window.clearTimeout(hudTimerRef.current);
      if (pauseIdleTimerRef.current) window.clearTimeout(pauseIdleTimerRef.current);
      if (rippleTimerRef.current) window.clearTimeout(rippleTimerRef.current);
      if (toastTimerRef.current) window.clearTimeout(toastTimerRef.current);
      if (edgeGaugeTimerRef.current) window.clearTimeout(edgeGaugeTimerRef.current);
    };
  }, [wakeHud]);

  useEffect(() => {
    const onFsChange = () => setIsFullscreen(Boolean(document.fullscreenElement));
    document.addEventListener('fullscreenchange', onFsChange);
    return () => document.removeEventListener('fullscreenchange', onFsChange);
  }, []);

  const totalDuration = useMemo(
    () =>
      Math.max(
        session.durationSeconds || 0,
        Number.isFinite(duration) ? duration + remuxBaseOffset : 0,
      ),
    [session.durationSeconds, duration, remuxBaseOffset],
  );

  const persistProgress = useCallback(
    async (explicitCompleted = false) => {
      const vid = videoRef.current;
      if (!vid) return;
      const pos = isRemuxStreamUrl(activeStreamUrl)
        ? remuxBaseOffsetRef.current + (vid.currentTime || 0)
        : vid.currentTime || 0;
      const dur = Math.max(
        session.durationSeconds || 0,
        Number.isFinite(vid.duration) ? vid.duration + remuxBaseOffsetRef.current : 0,
        totalDuration,
      );
      await cinemaApi.syncProgress({
        contentType: session.contentType,
        contentId: session.contentId,
        positionSeconds: pos,
        durationSeconds: dur,
        completed: explicitCompleted,
        lastPlaybackAt: new Date().toISOString(),
      });
      onProgressSynced?.();
    },
    [session.contentType, session.contentId, session.durationSeconds, activeStreamUrl, totalDuration, onProgressSynced],
  );

  // Initialize HTML5 / HLS video source
  useEffect(() => {
    const vid = videoRef.current;
    if (!vid) return;

    setPipSupported(Boolean(document.pictureInPictureEnabled && !vid.disablePictureInPicture));
    setError(null);
    setIsBuffering(true);
    setHlsLevels([]);
    setSelectedHlsLevel(-1);
    setSkipIntroDismissed(false);
    setNextCountdown(null);
    hlsRecoveredRef.current = 0;

    if (hlsRef.current) {
      hlsRef.current.destroy();
      hlsRef.current = null;
    }

    if (activeFormat === 'hls' && !vid.canPlayType('application/vnd.apple.mpegurl')) {
      if (Hls.isSupported()) {
        const hls = new Hls({
          enableWorker: true,
          maxBufferLength: 30,
          fragLoadingMaxRetry: 4,
          manifestLoadingMaxRetry: 3,
          levelLoadingMaxRetry: 3,
        });
        hlsRef.current = hls;
        hls.loadSource(activeStreamUrl);
        hls.attachMedia(vid);
        const applyHlsAudioTracks = () => {
          if (hls.audioTracks.length === 0) {
            setHlsAudioTracks([]);
            return;
          }
          const rawTracks: AudioTrackOption[] = hls.audioTracks
            .map((t, idx) => {
              const rawCode = (t.lang || t.name || '').trim();
              const code = rawCode ? normalizeLanguageCode(rawCode, 'und') : 'und';
              const fallbackLabel =
                code === 'und'
                  ? `Audio Track ${idx + 1}`
                  : `${getLanguageLabel(code)}${idx === 0 ? ' [Original]' : ''}`;
              return {
                id: `hls:${idx}`,
                index: idx,
                code,
                label: t.name || fallbackLabel,
                kind: 'hls' as const,
              };
            })
            .filter((t) => t.code === 'und' || isEnglishOrHindiCode(t.code));
          const namedEnHi = rawTracks.filter((t) => isEnglishOrHindiCode(t.code));
          const tracks = namedEnHi.length > 0 ? namedEnHi : rawTracks;
          setHlsAudioTracks(tracks);
          if (!manualAudioChoiceRef.current && tracks.length > 0) {
            const prefAudio = tracks.find((t) => languageCodesMatch(t.code, preferredAudioLangRef.current));
            const chosen = prefAudio || tracks[0];
            if (chosen && hls.audioTrack !== chosen.index) {
              hls.audioTrack = chosen.index;
            }
            if (chosen) {
              setSelectedAudioId(chosen.id);
            }
          }
        };
        const applyHlsSubtitleTracks = () => {
          if (!hls.subtitleTracks || hls.subtitleTracks.length === 0) return;
          setResolvedSubtitles((prev) => {
            const merged = [...prev];
            hls.subtitleTracks.forEach((st, idx) => {
              const code = normalizeLanguageCode(st.lang || st.name, '');
              if (!code || !isEnglishOrHindiCode(code)) return;
              const label = st.name || getLanguageLabel(code);
              if (!merged.some((m) => languageCodesMatch(m.languageCode, code) && m.label === label)) {
                const rawItem = {
                  languageCode: code,
                  label,
                  url: `hls-sub://${idx}`,
                  cues: [] as SubtitleCue[],
                };
                const keyed = assignSubtitleTrackKeys([...merged, rawItem]);
                merged.push(keyed[keyed.length - 1]);
              }
            });
            return merged;
          });
        };
        hls.on(Hls.Events.MANIFEST_PARSED, () => {
          const levels = hls.levels.map((lvl, idx) => ({
            index: idx,
            height: lvl.height || undefined,
            label: lvl.height ? formatPixelTierLabel(lvl.height) : `Level ${idx + 1}`,
          }));
          setHlsLevels(levels);
          const prefH = parseQualityPreferenceToHeight(preferences.preferredQuality);
          if (prefH > 0 && levels.some((l) => l.height)) {
            const matchedIdx = levels.reduce((bestIdx, cur, idx) => {
              if (!cur.height) return bestIdx;
              const bestH = bestIdx >= 0 ? levels[bestIdx].height || 0 : 0;
              if (bestIdx < 0) return idx;
              return Math.abs(cur.height - prefH) < Math.abs(bestH - prefH) ? idx : bestIdx;
            }, -1);
            if (matchedIdx >= 0) {
              hls.currentLevel = matchedIdx;
              setSelectedHlsLevel(matchedIdx);
            }
          }
          applyHlsAudioTracks();
          applyHlsSubtitleTracks();
          if (resumeAtRef.current > 0) {
            vid.currentTime = resumeAtRef.current;
          }
          vid.play().catch(() => {});
        });
        hls.on(Hls.Events.AUDIO_TRACKS_UPDATED, applyHlsAudioTracks);
        hls.on(Hls.Events.SUBTITLE_TRACKS_UPDATED, applyHlsSubtitleTracks);
        hls.on(Hls.Events.ERROR, (_e, data) => {
          if (!data.fatal) return;
          if (hlsRecoveredRef.current < 2) {
            hlsRecoveredRef.current += 1;
            if (data.type === Hls.ErrorTypes.NETWORK_ERROR) {
              hls.startLoad();
              return;
            }
            if (data.type === Hls.ErrorTypes.MEDIA_ERROR) {
              hls.recoverMediaError();
              return;
            }
          }
          setError('Adaptive stream failed to load. Check network or retry playback.');
        });
      } else {
        setError('HLS streaming is not supported in this browser.');
      }
    } else {
      vid.src = activeStreamUrl;
      vid.load();
    }

    return () => {
      if (hlsRef.current) {
        hlsRef.current.destroy();
        hlsRef.current = null;
      }
    };
  }, [activeStreamUrl, activeFormat, retryCount, useCors]);

  // Fetch & parse all subtitle tracks into WebVTT blob URLs AND cue arrays (never reset on user track selection!)
  useEffect(() => {
    setActiveSubtitle(pickInitialSubtitle());
    setSubtitleOffsetSeconds(0);
    const keyedInitial = assignSubtitleTrackKeys(
      session.subtitles.filter((s) => isEnglishOrHindiCode(s.languageCode)),
    );
    setResolvedSubtitles(keyedInitial.map((s) => ({ ...s, cues: [] })));
    let active = true;
    const createdBlobUrls: string[] = [];

    Promise.all(
      keyedInitial.map(async (sub) => {
        try {
          if (sub.url.startsWith('hls-sub://')) {
            return { ...sub, cues: [] as SubtitleCue[] };
          }
          if (
            !sub.url.startsWith('blob:') &&
            !sub.url.startsWith('data:') &&
            !sub.url.startsWith('file:') &&
            !sub.url.startsWith('http://localhost') &&
            !sub.url.startsWith('/') &&
            (session.isOfflinePlayback || (typeof navigator !== 'undefined' && !navigator.onLine))
          ) {
            return { ...sub, cues: [] as SubtitleCue[] };
          }
          const resp = await fetch(sub.url);
          if (!resp.ok) return { ...sub, cues: [] as SubtitleCue[] };
          const raw = await resp.text();
          const cues = parseVttCues(raw);
          if (sub.url.startsWith('blob:') || sub.url.startsWith('data:')) {
            return { ...sub, cues };
          }
          const vtt = /^WEBVTT/i.test(raw.trim()) ? raw : srtToVtt(raw);
          const blobUrl = URL.createObjectURL(new Blob([vtt], { type: 'text/vtt' }));
          createdBlobUrls.push(blobUrl);
          return { ...sub, url: blobUrl, cues };
        } catch {
          return { ...sub, cues: [] as SubtitleCue[] };
        }
      }),
    ).then((updated) => {
      if (!active) return;
      setResolvedSubtitles((prev) => {
        const customUploads = prev.filter((item) => item.languageCode.startsWith('custom-'));
        const hlsTracks = prev.filter((item) => item.url.startsWith('hls-sub://'));
        const merged = [...updated];
        for (const extra of [...hlsTracks, ...customUploads]) {
          if (!merged.some((m) => m.trackKey === extra.trackKey)) {
            merged.push(extra);
          }
        }
        const subRank = (code: string) => {
          const n = normalizeLanguageCode(code, '');
          if (n === 'en') return 0;
          if (n === 'hi') return 1;
          return 2;
        };
        merged.sort((a, b) => subRank(a.languageCode) - subRank(b.languageCode));
        return assignSubtitleTrackKeys(merged);
      });
    });

    return () => {
      active = false;
      for (const u of createdBlobUrls) URL.revokeObjectURL(u);
    };
    // Intentionally omit pickInitialSubtitle so selecting subtitles never wipes fetched blobs or custom tracks
  }, [session.contentId, session.subtitles, session.isOfflinePlayback]);

  const activeSubTrack = useMemo(
    () =>
      resolvedSubtitles.find((s) => s.trackKey === activeSubtitle) ||
      resolvedSubtitles.find((s) => languageCodesMatch(s.languageCode, activeSubtitle)) ||
      null,
    [resolvedSubtitles, activeSubtitle],
  );

  const activeOverlayCues = useMemo(() => {
    if (!activeSubTrack || activeSubtitle === 'off' || activeSubTrack.cues.length === 0) return [];
    return findActiveCues(activeSubTrack.cues, currentTime, subtitleOffsetSeconds);
  }, [activeSubTrack, activeSubtitle, currentTime, subtitleOffsetSeconds]);

  const syncTextTracks = useCallback(() => {
    const vid = videoRef.current;
    if (hlsRef.current && hlsRef.current.subtitleTracks && hlsRef.current.subtitleTracks.length > 0) {
      if (activeSubtitle === 'off' || !activeSubTrack) {
        hlsRef.current.subtitleTrack = -1;
      } else {
        const hlsSubIdx = hlsRef.current.subtitleTracks.findIndex(
          (st) =>
            (st.name && st.name === activeSubTrack.label) ||
            languageCodesMatch(st.lang || st.name, activeSubTrack.languageCode),
        );
        if (hlsSubIdx >= 0) hlsRef.current.subtitleTrack = hlsSubIdx;
      }
    }
    if (!vid) return;
    const tracks = vid.textTracks;
    const hasCustomCues = Boolean(activeSubTrack && activeSubTrack.cues.length > 0);
    for (let i = 0; i < tracks.length; i += 1) {
      const track = tracks[i];
      const matches =
        activeSubtitle !== 'off' &&
        Boolean(activeSubTrack) &&
        ((Boolean(track.label) && track.label === activeSubTrack!.label) ||
          languageCodesMatch(track.language, activeSubTrack!.languageCode));
      if (matches) {
        track.mode = hasCustomCues ? 'hidden' : 'showing';
      } else {
        track.mode = 'disabled';
      }
    }
  }, [activeSubtitle, activeSubTrack]);

  useEffect(() => {
    syncTextTracks();
    const vid = videoRef.current;
    if (!vid || !vid.textTracks) return;
    const onAddTrack = () => syncTextTracks();
    vid.textTracks.addEventListener?.('addtrack', onAddTrack);
    return () => {
      vid.textTracks.removeEventListener?.('addtrack', onAddTrack);
    };
  }, [syncTextTracks, resolvedSubtitles]);

  // Periodic sync + background visibilitychange + unmount save
  useEffect(() => {
    const timer = window.setInterval(() => {
      const vid = videoRef.current;
      const absPos = vid ? remuxBaseOffsetRef.current + vid.currentTime : 0;
      if (vid && !vid.paused && Math.abs(absPos - lastSavedRef.current) >= 4) {
        lastSavedRef.current = absPos;
        persistProgress(false).catch(() => {});
      }
    }, 8000);

    const handleVisibility = () => {
      if (document.visibilityState === 'hidden') {
        persistProgress(false).catch(() => {});
      }
    };
    document.addEventListener('visibilitychange', handleVisibility);

    return () => {
      window.clearInterval(timer);
      document.removeEventListener('visibilitychange', handleVisibility);
      persistProgress(false).catch(() => {});
    };
  }, [persistProgress]);

  const seekToTime = useCallback(
    (rawTarget: number, commitRemux = true) => {
      wakeHud();
      const vid = videoRef.current;
      const maxDur = totalDuration || vid?.duration || 0;
      const target = maxDur > 0 ? Math.max(0, Math.min(maxDur, rawTarget)) : Math.max(0, rawTarget);

      if (!isRemuxStreamUrl(activeStreamUrl)) {
        if (vid) vid.currentTime = target;
        setCurrentTime(target);
        return;
      }

      const base = remuxBaseOffsetRef.current;
      const bufEnd = vid && vid.buffered.length > 0 ? base + vid.buffered.end(vid.buffered.length - 1) : base;
      if (vid && target >= base && target <= bufEnd) {
        vid.currentTime = target - base;
        setCurrentTime(target);
        return;
      }

      setCurrentTime(target);
      if (commitRemux) {
        const startInt = Math.floor(target);
        remuxBaseOffsetRef.current = startInt;
        setRemuxBaseOffset(startInt);
        resumeAtRef.current = 0;
        setActiveStreamUrl(withRemuxStartSeconds(activeStreamUrl, startInt));
      }
    },
    [activeStreamUrl, totalDuration, wakeHud],
  );

  const seekBy = useCallback(
    (delta: number, showRippleSide?: 'left' | 'right') => {
      wakeHud();
      const maxDur = totalDuration || 0;
      const target = maxDur > 0 ? Math.max(0, Math.min(maxDur, currentTime + delta)) : Math.max(0, currentTime + delta);
      seekToTime(target, true);
      if (showRippleSide) {
        setSeekRipple((prev) => ({
          side: showRippleSide,
          seconds:
            prev && prev.side === showRippleSide ? prev.seconds + Math.abs(delta) : Math.abs(delta),
        }));
        if (rippleTimerRef.current) window.clearTimeout(rippleTimerRef.current);
        rippleTimerRef.current = window.setTimeout(() => setSeekRipple(null), 700);
      }
    },
    [currentTime, totalDuration, seekToTime, wakeHud],
  );

  const togglePlay = useCallback(() => {
    if (isLocked) {
      setLockNoticeVisible(true);
      window.setTimeout(() => setLockNoticeVisible(false), 1800);
      return;
    }
    wakeHud();
    const vid = videoRef.current;
    if (!vid) return;
    if (vid.paused) vid.play().catch(() => {});
    else vid.pause();
  }, [isLocked, wakeHud]);

  const handleClose = useCallback(async () => {
    await persistProgress(false).catch(() => {});
    onClose();
  }, [persistProgress, onClose]);

  const toggleMute = useCallback(() => {
    const vid = videoRef.current;
    if (!vid) return;
    const nextMuted = !vid.muted;
    vid.muted = nextMuted;
    setIsMuted(nextMuted);
    showToast({
      type: 'volume',
      label: nextMuted ? 'Muted' : `${Math.round(vid.volume * 100)}%`,
      percent: nextMuted ? 0 : Math.round(vid.volume * 100),
    });
  }, [showToast]);

  const adjustVolume = useCallback(
    (nextVol: number) => {
      const clamped = Math.max(0, Math.min(1, nextVol));
      setVolume(clamped);
      if (videoRef.current) {
        videoRef.current.volume = clamped;
        videoRef.current.muted = clamped === 0;
        setIsMuted(clamped === 0);
      }
      showToast({
        type: 'volume',
        label: clamped === 0 ? 'Muted' : `${Math.round(clamped * 100)}%`,
        percent: Math.round(clamped * 100),
      });
    },
    [showToast],
  );

  const switchStreamVariant = useCallback(
    (variant: { streamUrl: string; format: MediaFormat; qualityLabel: string }) => {
      if (isRemuxStreamUrl(variant.streamUrl)) {
        const nextUrl = withRemuxStartSeconds(variant.streamUrl, currentTime > 2 ? currentTime : 0);
        const startOffset = parseRemuxStartSeconds(nextUrl);
        remuxBaseOffsetRef.current = startOffset;
        setRemuxBaseOffset(startOffset);
        resumeAtRef.current = 0;
        setActiveStreamUrl(nextUrl);
      } else {
        remuxBaseOffsetRef.current = 0;
        setRemuxBaseOffset(0);
        resumeAtRef.current = currentTime;
        setActiveStreamUrl(variant.streamUrl);
      }
      setActiveFormat(variant.format);
      setActiveQualityLabel(variant.qualityLabel);
      showToast({ type: 'info', label: `Quality: ${variant.qualityLabel}` });
    },
    [currentTime, showToast],
  );

  const handleSelectAudioOption = useCallback(
    (track: AudioTrackOption) => {
      if (track.kind === 'metadata') {
        showToast({ type: 'info', label: `Only one audio track in stream (${track.label})` });
        return;
      }
      manualAudioChoiceRef.current = true;
      setSelectedAudioId(track.id);
      if (track.kind === 'hls' && hlsRef.current && hlsRef.current.audioTracks.length > track.index) {
        hlsRef.current.audioTrack = track.index;
      } else if (track.kind === 'native' && videoRef.current) {
        const nativeVid = videoRef.current as HTMLVideoElement & {
          audioTracks?: ArrayLike<{ enabled: boolean }>;
        };
        if (nativeVid.audioTracks && nativeVid.audioTracks.length > track.index) {
          for (let i = 0; i < nativeVid.audioTracks.length; i += 1) {
            nativeVid.audioTracks[i].enabled = i === track.index;
          }
        }
      } else if (track.kind === 'stream' && track.streamUrl) {
        // Preserve chosen Pixel tier when switching Audio language
        const matchingPixelVariant =
          track.code !== 'und'
            ? selectBestStreamForAudioAndPixels(extraDiscoveredStreams, track.code, selectedPixelHeight)
            : null;
        const targetUrl = matchingPixelVariant?.streamUrl || track.streamUrl;
        const targetFormat = matchingPixelVariant?.format || track.format;
        const targetQuality = matchingPixelVariant?.qualityLabel || track.qualityLabel;

        if (stripRemuxStartParam(targetUrl) !== stripRemuxStartParam(activeStreamUrl)) {
          previousWorkingStreamRef.current = {
            streamUrl: activeStreamUrl,
            format: activeFormat,
            qualityLabel: activeQualityLabel,
          };
          if (isRemuxStreamUrl(targetUrl)) {
            const nextUrl = withRemuxStartSeconds(targetUrl, currentTime > 2 ? currentTime : 0);
            const startOffset = parseRemuxStartSeconds(nextUrl);
            remuxBaseOffsetRef.current = startOffset;
            setRemuxBaseOffset(startOffset);
            resumeAtRef.current = 0;
            setActiveStreamUrl(nextUrl);
          } else {
            remuxBaseOffsetRef.current = 0;
            setRemuxBaseOffset(0);
            resumeAtRef.current = currentTime;
            setActiveStreamUrl(targetUrl);
          }
          if (targetFormat) setActiveFormat(targetFormat);
          if (targetQuality) setActiveQualityLabel(targetQuality);
        }
      }
      if (track.code && track.code !== 'und') {
        onAudioLanguageChange?.(track.code);
      }
      showToast({ type: 'info', label: `Audio: ${track.label}` });
    },
    [
      activeFormat,
      activeQualityLabel,
      activeStreamUrl,
      currentTime,
      extraDiscoveredStreams,
      onAudioLanguageChange,
      selectedPixelHeight,
      showToast,
    ],
  );

  const handleLoadLocalSubtitleFile = useCallback(
    async (e: React.ChangeEvent<HTMLInputElement>) => {
      const file = e.target.files?.[0];
      e.target.value = '';
      if (!file) return;
      try {
        const raw = await file.text();
        const cues = parseVttCues(raw);
        if (cues.length === 0) {
          showToast({ type: 'info', label: 'No readable cues in subtitle file' });
          return;
        }
        const vtt = /^WEBVTT/i.test(raw.trim()) ? raw : srtToVtt(raw);
        const blobUrl = URL.createObjectURL(new Blob([vtt], { type: 'text/vtt' }));
        const code = `custom-${Date.now()}`;
        const label = file.name.replace(/\.(srt|vtt)$/i, '').slice(0, 28) || 'Custom Subtitles';
        setResolvedSubtitles((prev) => [
          ...prev,
          { trackKey: code, languageCode: code, label, url: blobUrl, cues },
        ]);
        setActiveSubtitle(code);
        showToast({ type: 'info', label: `Loaded ${cues.length} cues (${label})` });
      } catch {
        showToast({ type: 'info', label: 'Could not read subtitle file' });
      }
    },
    [showToast],
  );

  const handleFindSubtitles = useCallback(async () => {
    if (fetchingSubtitles) return;
    setFetchingSubtitles(true);
    try {
      const auth = await cinemaApi.authorizePlayback({
        contentType: session.contentType,
        contentId: session.contentId,
        preferredQuality: preferences.preferredQuality,
        preferredAudioLanguage: preferences.audioLanguage,
        action: 'stream',
        forceRefresh: true,
      });
      if (auth.availableStreams && auth.availableStreams.length > 0) {
        setExtraDiscoveredStreams(auth.availableStreams);
      }
      const loaded =
        auth.subtitles && auth.subtitles.length > 0
          ? await Promise.all(
              auth.subtitles
                .filter((sub) => isEnglishOrHindiCode(sub.languageCode))
                .map(async (sub) => {
                  try {
                    const resp = await fetch(sub.url);
                    if (!resp.ok) return { ...sub, cues: [] as SubtitleCue[] };
                    const raw = await resp.text();
                    const cues = parseVttCues(raw);
                    const vtt = /^WEBVTT/i.test(raw.trim()) ? raw : srtToVtt(raw);
                    const blobUrl = URL.createObjectURL(new Blob([vtt], { type: 'text/vtt' }));
                    return { ...sub, url: blobUrl, cues };
                  } catch {
                    return { ...sub, cues: [] as SubtitleCue[] };
                  }
                }),
            )
          : [];
      if (loaded.length > 0) {
        let firstNewKey: string | null = null;
        setResolvedSubtitles((prev) => {
          const merged = [...prev];
          for (const item of loaded) {
            if (!merged.some((m) => languageCodesMatch(m.languageCode, item.languageCode) && m.label === item.label)) {
              const withKey = assignSubtitleTrackKeys([...merged, item]);
              const added = withKey[withKey.length - 1];
              merged.push(added);
              if (!firstNewKey) firstNewKey = added.trackKey;
            }
          }
          return assignSubtitleTrackKeys(merged);
        });
        if (activeSubtitle === 'off' && firstNewKey) {
          setActiveSubtitle(firstNewKey);
        }
      }
      const dubCount = auth.availableStreams?.length ?? 0;
      if (loaded.length === 0 && dubCount <= (extraDiscoveredStreams?.length ?? 0)) {
        showToast({ type: 'info', label: 'No extra tracks found — load a local .SRT/.VTT file' });
      } else {
        showToast({
          type: 'info',
          label: `Synced ${loaded.length} sub${loaded.length === 1 ? '' : 's'} & ${dubCount} stream${dubCount === 1 ? '' : 's'}`,
        });
      }
    } catch {
      showToast({ type: 'info', label: 'Offline — load a local .SRT/.VTT file' });
    } finally {
      setFetchingSubtitles(false);
    }
  }, [
    activeSubtitle,
    extraDiscoveredStreams?.length,
    fetchingSubtitles,
    preferences.audioLanguage,
    preferences.preferredQuality,
    session.contentId,
    session.contentType,
    showToast,
  ]);

  // Full Netflix Keyboard Shortcuts
  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      const tag = (e.target as HTMLElement)?.tagName;
      if (tag === 'INPUT' || tag === 'SELECT' || tag === 'TEXTAREA') return;
      const vid = videoRef.current;
      if (!vid) return;
      wakeHud();

      switch (e.key.toLowerCase()) {
        case ' ':
        case 'k':
        case 'mediaplaypause':
          e.preventDefault();
          togglePlay();
          break;
        case 'arrowleft':
        case 'j':
        case 'mediatrackprevious':
        case 'mediarewind':
          e.preventDefault();
          seekBy(-10, 'left');
          break;
        case 'arrowright':
        case 'l':
        case 'mediatracknext':
        case 'mediafastforward':
          e.preventDefault();
          seekBy(10, 'right');
          break;
        case 'arrowup':
          e.preventDefault();
          adjustVolume(volume + 0.1);
          break;
        case 'arrowdown':
          e.preventDefault();
          adjustVolume(volume - 0.1);
          break;
        case 'm':
          e.preventDefault();
          toggleMute();
          break;
        case 'c':
          e.preventDefault();
          if (resolvedSubtitles.length > 0) {
            const nextSub = activeSubtitle === 'off' ? resolvedSubtitles[0] : null;
            const nextKey = nextSub ? nextSub.trackKey : 'off';
            setActiveSubtitle(nextKey);
            onSubtitleLanguageChange?.(nextSub ? nextSub.languageCode : 'off');
            showToast({
              type: 'info',
              label: nextKey === 'off' ? 'Subtitles: Off' : `Subtitles: ${nextSub?.label || nextKey}`,
            });
          }
          break;
        case 's':
          e.preventDefault();
          setActivePopover((prev) => (prev === 'speed' ? 'none' : 'speed'));
          break;
        case 'f':
          e.preventDefault();
          if (document.fullscreenElement) document.exitFullscreen().catch(() => {});
          else containerRef.current?.requestFullscreen?.().catch(() => {});
          break;
        case 'escape':
          if (activePopover !== 'none') {
            setActivePopover('none');
          } else if (isLocked) {
            setIsLocked(false);
          } else if (!document.fullscreenElement) {
            handleClose();
          }
          break;
      }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [
    activePopover,
    activeSubtitle,
    adjustVolume,
    handleClose,
    isLocked,
    onSubtitleLanguageChange,
    resolvedSubtitles,
    seekBy,
    showToast,
    toggleMute,
    togglePlay,
    volume,
    wakeHud,
  ]);

  useEffect(() => {
    const onPlayerBack = () => {
      if (activePopover !== 'none') {
        setActivePopover('none');
      } else if (isLocked) {
        setLockNoticeVisible(true);
        window.setTimeout(() => setLockNoticeVisible(false), 1800);
      } else {
        handleClose();
      }
    };
    window.addEventListener('cinema:player-back', onPlayerBack);
    return () => window.removeEventListener('cinema:player-back', onPlayerBack);
  }, [activePopover, isLocked, handleClose]);

  // Next-episode auto-play countdown
  useEffect(() => {
    if (nextCountdown === null) return;
    if (nextCountdown <= 0 && session.nextEpisode && onPlayNextEpisode) {
      onPlayNextEpisode(session.nextEpisode.id);
      return;
    }
    const id = window.setTimeout(() => setNextCountdown((c) => (c !== null ? c - 1 : null)), 1000);
    return () => window.clearTimeout(id);
  }, [nextCountdown, session.nextEpisode, onPlayNextEpisode]);

  const nearEndUpNext = Boolean(
    session.nextEpisode &&
      preferences.autoplayNext &&
      onPlayNextEpisode &&
      totalDuration >= 180 &&
      currentTime > 0 &&
      totalDuration - currentTime <= 15 &&
      nextCountdown === null,
  );

  // Scrubber helpers
  const computeTimeFromPointer = (clientX: number) => {
    const bar = progressBarRef.current;
    if (!bar || !totalDuration) return { time: 0, pct: 0 };
    const rect = bar.getBoundingClientRect();
    const ratio = Math.max(0, Math.min(1, (clientX - rect.left) / Math.max(1, rect.width)));
    return { time: ratio * totalDuration, pct: ratio * 100 };
  };

  const handleStageClick = (e: React.MouseEvent<HTMLDivElement>) => {
    if (activePopover !== 'none') {
      setActivePopover('none');
      return;
    }
    if (isLocked) {
      setLockNoticeVisible(true);
      window.setTimeout(() => setLockNoticeVisible(false), 1800);
      return;
    }

    const rect = e.currentTarget.getBoundingClientRect();
    const relX = (e.clientX - rect.left) / Math.max(1, rect.width);
    const side: 'left' | 'right' | 'center' = relX < 0.32 ? 'left' : relX > 0.68 ? 'right' : 'center';
    const now = Date.now();
    const isDoubleTap = now - lastTapRef.current.time < 320 && lastTapRef.current.side === side;

    if (isDoubleTap && side !== 'center') {
      lastTapRef.current = { time: 0, side: 'center' };
      seekBy(side === 'left' ? -10 : 10, side);
      return;
    }

    lastTapRef.current = { time: now, side };

    const isTouch = typeof window !== 'undefined' && window.matchMedia?.('(pointer: coarse)').matches;
    if (isTouch) {
      setHudVisible((v) => !v);
    } else {
      togglePlay();
    }
  };

  const handleTouchStart = (e: React.TouchEvent<HTMLDivElement>) => {
    wakeHud();
    if (isLocked) return;
    if (e.touches.length === 2) {
      const dx = e.touches[0].clientX - e.touches[1].clientX;
      const dy = e.touches[0].clientY - e.touches[1].clientY;
      touchGestureRef.current = {
        startX: 0,
        startY: 0,
        mode: 'pinch',
        startVal: fillScreen ? 1 : 0,
        pinchStartDist: Math.hypot(dx, dy),
      };
      return;
    }
    if (e.touches.length !== 1) return;
    const touch = e.touches[0];
    const width = e.currentTarget.clientWidth || window.innerWidth;
    const relX = touch.clientX / Math.max(1, width);
    if (relX < 0.28) {
      touchGestureRef.current = {
        startX: touch.clientX,
        startY: touch.clientY,
        mode: 'brightness',
        startVal: brightness,
      };
    } else if (relX > 0.72) {
      touchGestureRef.current = {
        startX: touch.clientX,
        startY: touch.clientY,
        mode: 'volume',
        startVal: volume,
      };
    } else {
      touchGestureRef.current = { startX: touch.clientX, startY: touch.clientY, mode: 'none', startVal: 1 };
    }
  };

  const handleTouchMove = (e: React.TouchEvent<HTMLDivElement>) => {
    if (isLocked) return;
    if (e.touches.length === 2 && touchGestureRef.current.mode === 'pinch') {
      const dx = e.touches[0].clientX - e.touches[1].clientX;
      const dy = e.touches[0].clientY - e.touches[1].clientY;
      const dist = Math.hypot(dx, dy);
      const startDist = touchGestureRef.current.pinchStartDist || dist;
      if (dist - startDist > 36 && !fillScreen) {
        setFillScreen(true);
        showToast({ type: 'info', label: 'Zoomed to Fill' });
      } else if (startDist - dist > 36 && fillScreen) {
        setFillScreen(false);
        showToast({ type: 'info', label: 'Original Fit' });
      }
      return;
    }
    if (e.touches.length !== 1 || touchGestureRef.current.mode === 'none') return;
    const touch = e.touches[0];
    const dy = touchGestureRef.current.startY - touch.clientY;
    if (Math.abs(dy) < 12) return;
    const delta = dy / 220;
    if (touchGestureRef.current.mode === 'brightness') {
      const next = Math.max(0.35, Math.min(1.25, touchGestureRef.current.startVal + delta));
      setBrightness(next);
      const pct = Math.round(((next - 0.35) / 0.9) * 100);
      showEdgeGaugeOverlay('left', 'brightness', pct);
      showToast({ type: 'brightness', label: `Brightness ${pct}%`, percent: pct });
    } else if (touchGestureRef.current.mode === 'volume') {
      const next = Math.max(0, Math.min(1, touchGestureRef.current.startVal + delta));
      setVolume(next);
      if (videoRef.current) {
        videoRef.current.volume = next;
        videoRef.current.muted = next === 0;
        setIsMuted(next === 0);
      }
      const pct = Math.round(next * 100);
      showEdgeGaugeOverlay('right', 'volume', pct);
      showToast({ type: 'volume', label: pct === 0 ? 'Muted' : `Volume ${pct}%`, percent: pct });
    }
  };

  const progressPct = totalDuration > 0 ? Math.min(100, (currentTime / totalDuration) * 100) : 0;
  const bufferedPct = totalDuration > 0 ? Math.min(100, (bufferedEnd / totalDuration) * 100) : 0;
  const introMarkerPct =
    session.contentType === 'episode' && totalDuration >= 300 ? Math.min(95, (90 / totalDuration) * 100) : null;
  const showSkipIntro =
    session.contentType === 'episode' &&
    !skipIntroDismissed &&
    totalDuration >= 300 &&
    currentTime >= 5 &&
    currentTime <= 85;

  const subFontClass =
    preferences.subtitleSize === 'small'
      ? 'text-sm sm:text-base'
      : preferences.subtitleSize === 'large'
        ? 'text-xl sm:text-3xl'
        : 'text-base sm:text-xl';

  const subStyleClass =
    subtitleStyle === 'yellow'
      ? 'text-[#facc15] [text-shadow:0_2px_6px_rgba(0,0,0,0.95),0_0_2px_rgba(0,0,0,1)]'
      : subtitleStyle === 'box'
        ? 'text-white bg-black/85 px-3 py-1 rounded'
        : 'text-white [text-shadow:0_2px_8px_rgba(0,0,0,0.95),0_0_3px_rgba(0,0,0,1)]';

  const activeAudioObj = audioTracks.find((a) => a.id === selectedAudioId) || audioTracks[0];
  const currentAudioCode =
    activeAudioObj?.code && activeAudioObj.code !== 'und'
      ? activeAudioObj.code
      : normalizeLanguageCode(session.audioLanguage, 'en');

  const availablePixelHeights = useMemo(() => {
    const matchingAudioNonMkv = extraDiscoveredStreams.filter(
      (v) => v.format !== 'mkv' && v.audioTracks.some((c) => languageCodesMatch(c, currentAudioCode)),
    );
    const matchingAudioAny = extraDiscoveredStreams.filter((v) =>
      v.audioTracks.some((c) => languageCodesMatch(c, currentAudioCode)),
    );
    const fallbackNonMkv = extraDiscoveredStreams.filter((v) => v.format !== 'mkv');
    const pool =
      matchingAudioNonMkv.length > 0
        ? matchingAudioNonMkv
        : matchingAudioAny.length > 0
          ? matchingAudioAny
          : fallbackNonMkv.length > 0
            ? fallbackNonMkv
            : extraDiscoveredStreams;

    const heights = new Set<number>();
    for (const v of pool) {
      const h = extractPixelHeight(v.qualityLabel, v.streamUrl);
      if (h > 0) heights.add(h);
    }
    return Array.from(heights).sort((a, b) => b - a);
  }, [extraDiscoveredStreams, currentAudioCode]);

  const activePixelHeight = useMemo(
    () => extractPixelHeight(activeQualityLabel, activeStreamUrl),
    [activeQualityLabel, activeStreamUrl],
  );

  const cleanPixelBadge = useMemo(() => {
    if (selectedHlsLevel >= 0 && hlsLevels[selectedHlsLevel]) {
      return hlsLevels[selectedHlsLevel].label;
    }
    if (hlsLevels.length > 1) return 'Auto';
    if (selectedPixelHeight > 0) return formatPixelTierLabel(selectedPixelHeight);
    if (activePixelHeight > 0) return formatPixelTierLabel(activePixelHeight);
    return activeQualityLabel || '720p HD';
  }, [selectedHlsLevel, hlsLevels, selectedPixelHeight, activePixelHeight, activeQualityLabel]);

  const cleanPixelCompact = useMemo(() => {
    if (selectedHlsLevel >= 0 && hlsLevels[selectedHlsLevel]) {
      const h = hlsLevels[selectedHlsLevel].height;
      return h ? (h >= 2160 ? '4K' : `${h}p`) : hlsLevels[selectedHlsLevel].label;
    }
    if (hlsLevels.length > 1) return 'Auto';
    if (selectedPixelHeight > 0) return selectedPixelHeight >= 2160 ? '4K' : `${selectedPixelHeight}p`;
    if (activePixelHeight > 0) return activePixelHeight >= 2160 ? '4K' : `${activePixelHeight}p`;
    return activeQualityLabel || 'HD';
  }, [selectedHlsLevel, hlsLevels, selectedPixelHeight, activePixelHeight, activeQualityLabel]);

  return (
    <div
      ref={containerRef}
      role="dialog"
      aria-modal="true"
      aria-label={`Playing ${session.title}`}
      onMouseMove={wakeHud}
      className="fixed inset-0 z-50 bg-black text-white select-none overflow-hidden"
    >
      <input
        ref={subFileInputRef}
        type="file"
        accept=".srt,.vtt,text/vtt,application/x-subrip"
        onChange={handleLoadLocalSubtitleFile}
        className="hidden"
      />

      {/* Video Element with Netflix Brightness & Aspect Zoom */}
      <div
        className="relative h-full w-full"
        style={{ filter: brightness !== 1 ? `brightness(${brightness})` : undefined }}
        onClick={handleStageClick}
        onTouchStart={handleTouchStart}
        onTouchMove={handleTouchMove}
      >
        <video
          ref={videoRef}
          className={`h-full w-full transition-transform duration-200 ${fillScreen ? 'object-cover' : 'object-contain'}`}
          playsInline
          preload="auto"
          crossOrigin={useCors ? 'anonymous' : undefined}
          onLoadedMetadata={(e) => {
            const vid = e.currentTarget as HTMLVideoElement & {
              audioTracks?: ArrayLike<{ language?: string; label?: string; enabled: boolean }>;
            };
            if (Number.isFinite(vid.duration) && vid.duration > 0) {
              setDuration(vid.duration);
            }
            if (
              !isRemuxStreamUrl(activeStreamUrl) &&
              resumeAtRef.current > 0 &&
              resumeAtRef.current < (vid.duration || Infinity)
            ) {
              vid.currentTime = resumeAtRef.current;
            }
            vid.playbackRate = playbackRate;
            vid.volume = volume;
            vid.muted = isMuted;
            if (vid.audioTracks && vid.audioTracks.length > 0) {
              const rawNativeList: AudioTrackOption[] = [];
              let preferredIdx = -1;
              let firstEnHiIdx = -1;
              for (let i = 0; i < vid.audioTracks.length; i += 1) {
                const nt = vid.audioTracks[i];
                const rawTag = (nt.language || nt.label || '').trim();
                const code = rawTag
                  ? normalizeLanguageCode(rawTag, i === 0 ? normalizeLanguageCode(session.audioLanguage, 'en') : '')
                  : i === 0
                    ? normalizeLanguageCode(session.audioLanguage, 'en')
                    : '';
                const normCode = code || 'und';
                if (normCode !== 'und' && !isEnglishOrHindiCode(normCode)) {
                  continue;
                }
                if (isEnglishOrHindiCode(normCode) && firstEnHiIdx < 0) {
                  firstEnHiIdx = i;
                }
                if (preferredIdx < 0 && normCode !== 'und' && languageCodesMatch(normCode, preferredAudioLangRef.current)) {
                  preferredIdx = i;
                }
                const label =
                  nt.label ||
                  (normCode === 'und'
                    ? `Audio Track ${i + 1}`
                    : `${getLanguageLabel(normCode)}${i === 0 ? ' [Original]' : ''}`);
                rawNativeList.push({
                  id: `native:${i}`,
                  index: i,
                  code: normCode,
                  label,
                  kind: 'native',
                });
              }
              const namedEnHi = rawNativeList.filter((t) => isEnglishOrHindiCode(t.code));
              const nativeList = namedEnHi.length > 0 ? namedEnHi : rawNativeList;
              setNativeAudioTracks(nativeList);
              const chosenIdx = preferredIdx >= 0 ? preferredIdx : firstEnHiIdx;
              if (vid.audioTracks.length > 1 && chosenIdx >= 0 && !manualAudioChoiceRef.current) {
                for (let i = 0; i < vid.audioTracks.length; i += 1) {
                  vid.audioTracks[i].enabled = i === chosenIdx;
                }
                setSelectedAudioId(`native:${chosenIdx}`);
              }
            }
            syncTextTracks();
            vid.play().catch(() => {});
          }}
          onCanPlay={() => setIsBuffering(false)}
          onWaiting={() => setIsBuffering(true)}
          onPlaying={() => {
            setIsBuffering(false);
            setIsPlaying(true);
            setPausedIdle(false);
            wakeHud();
          }}
          onProgress={(e) => {
            const vid = e.currentTarget;
            if (vid.buffered.length > 0) {
              setBufferedEnd(remuxBaseOffsetRef.current + vid.buffered.end(vid.buffered.length - 1));
            }
          }}
          onTimeUpdate={(e) => {
            if (!isScrubbingRef.current) {
              setCurrentTime(remuxBaseOffsetRef.current + e.currentTarget.currentTime);
            }
          }}
          onPlay={() => {
            setIsPlaying(true);
            setIsBuffering(false);
            setPausedIdle(false);
            wakeHud();
          }}
          onPause={() => {
            setIsPlaying(false);
            setHudVisible(true);
            persistProgress(false).catch(() => {});
          }}
          onEnded={() => {
            setIsPlaying(false);
            setIsBuffering(false);
            setHudVisible(true);
            persistProgress(true).catch(() => {});
            onPlaybackCompleted?.(session.contentType, session.contentId);
            if (session.nextEpisode && preferences.autoplayNext && onPlayNextEpisode) {
              setNextCountdown(5);
            }
          }}
          onError={() => {
            if (useCors) {
              if (videoRef.current && videoRef.current.currentTime > 1) {
                resumeAtRef.current = videoRef.current.currentTime;
              }
              setUseCors(false);
              return;
            }
            if (
              previousWorkingStreamRef.current &&
              stripRemuxStartParam(previousWorkingStreamRef.current.streamUrl) !== stripRemuxStartParam(activeStreamUrl)
            ) {
              const fallback = previousWorkingStreamRef.current;
              previousWorkingStreamRef.current = null;
              remuxBaseOffsetRef.current = 0;
              setRemuxBaseOffset(0);
              resumeAtRef.current = currentTime;
              setActiveStreamUrl(fallback.streamUrl);
              setActiveFormat(fallback.format);
              setActiveQualityLabel(fallback.qualityLabel);
              showToast({
                type: 'info',
                label: 'Browser cannot decode selected audio codec — restored compatible stream',
              });
              return;
            }
            if (retryCount < 2) {
              if (videoRef.current && videoRef.current.currentTime > 1) {
                resumeAtRef.current = videoRef.current.currentTime;
              }
              window.setTimeout(() => setRetryCount((c) => c + 1), 600);
              return;
            }
            setIsBuffering(false);
            setError('Unable to play this media stream. Check connectivity or retry.');
          }}
        >
          {resolvedSubtitles
            .filter((sub) => !sub.url.startsWith('hls-sub://'))
            .map((sub) => (
              <track
                key={`${sub.trackKey}:${sub.url}`}
                kind="subtitles"
                srcLang={sub.languageCode}
                label={sub.label}
                src={sub.url}
                default={sub.trackKey === activeSubtitle}
              />
            ))}
        </video>

        {/* Netflix Buffering Crimson Spinner */}
        {isBuffering && !error && (
          <div className="pointer-events-none absolute inset-0 flex items-center justify-center">
            <div className="h-14 w-14 rounded-full border-4 border-white/15 border-t-[#e50914] animate-spin" />
          </div>
        )}

        {/* Netflix Idle Pause Card Overlay */}
        {pausedIdle && !isLocked && !error && activePopover === 'none' && (
          <div
            onClick={(e) => {
              e.stopPropagation();
              togglePlay();
            }}
            className="absolute inset-0 z-10 flex flex-col justify-center bg-black/55 px-8 sm:px-16 transition-opacity duration-300 cursor-pointer"
          >
            <div className="max-w-xl space-y-2">
              <p className="text-xs font-semibold uppercase tracking-widest text-[#b3b3b3]">
                You&apos;re watching
              </p>
              <h2 className="font-display text-2xl sm:text-4xl font-extrabold text-white">
                {session.title}
              </h2>
              {session.subtitleText && (
                <p className="text-sm sm:text-base font-semibold text-zinc-200">{session.subtitleText}</p>
              )}
              {session.overview && (
                <p className="text-xs sm:text-sm text-zinc-300 line-clamp-3 leading-relaxed pt-1">
                  {session.overview}
                </p>
              )}
              <p className="text-[11px] text-zinc-400 pt-3">Paused · Click anywhere or press Space to resume</p>
            </div>
          </div>
        )}

        {/* Netflix Double-Tap Arc Seek Ripple */}
        {seekRipple && (
          <div
            className={`pointer-events-none absolute top-0 bottom-0 w-1/3 flex flex-col items-center justify-center gap-1.5 bg-white/10 backdrop-blur-[2px] ${
              seekRipple.side === 'left' ? 'left-0 rounded-r-full' : 'right-0 rounded-l-full'
            }`}
          >
            {seekRipple.side === 'left' ? (
              <RotateCcw className="h-8 w-8 text-white" />
            ) : (
              <RotateCw className="h-8 w-8 text-white" />
            )}
            <span className="text-sm font-bold tabular-nums">
              {seekRipple.side === 'left' ? `-${seekRipple.seconds} seconds` : `+${seekRipple.seconds} seconds`}
            </span>
          </div>
        )}

        {/* Netflix Mobile Vertical Edge Brightness / Volume Gauge */}
        {edgeGauge && (
          <div
            className={`pointer-events-none absolute top-1/2 -translate-y-1/2 flex flex-col items-center gap-2 rounded-full bg-black/75 border border-white/15 px-2.5 py-3 shadow-2xl ${
              edgeGauge.side === 'left' ? 'left-4 sm:left-8' : 'right-4 sm:right-8'
            }`}
          >
            <span className="text-[10px] font-bold tabular-nums">{edgeGauge.percent}%</span>
            <div className="relative h-28 w-1.5 rounded-full bg-white/25 overflow-hidden flex flex-col justify-end">
              <div
                className={`w-full rounded-full ${
                  edgeGauge.type === 'brightness' ? 'bg-amber-300' : 'bg-[#e50914]'
                }`}
                style={{ height: `${edgeGauge.percent}%` }}
              />
            </div>
            {edgeGauge.type === 'brightness' ? (
              <Sun className="h-4 w-4 text-amber-300" />
            ) : (
              <Volume2 className="h-4 w-4 text-white" />
            )}
          </div>
        )}

        {/* Edge Brightness / Volume / Action OSD Toast */}
        {osdToast && !edgeGauge && (
          <div className="pointer-events-none absolute top-20 left-1/2 -translate-x-1/2 flex items-center gap-3 rounded-lg bg-black/80 border border-white/15 px-4 py-2.5 text-xs font-semibold backdrop-blur-md shadow-xl">
            {osdToast.type === 'brightness' && <Sun className="h-4 w-4 text-amber-300" />}
            {osdToast.type === 'volume' && <Volume2 className="h-4 w-4 text-white" />}
            <span>{osdToast.label}</span>
            {typeof osdToast.percent === 'number' && (
              <div className="h-1.5 w-24 rounded-full bg-white/25 overflow-hidden">
                <div className="h-full bg-[#e50914]" style={{ width: `${osdToast.percent}%` }} />
              </div>
            )}
          </div>
        )}

        {/* Netflix Crisp Subtitle Overlay */}
        {activeOverlayCues.length > 0 && (
          <div
            aria-live="off"
            className={`pointer-events-none absolute inset-x-4 sm:inset-x-12 flex flex-col items-center text-center transition-all duration-200 ${
              hudVisible || !isPlaying ? 'bottom-32 sm:bottom-36' : 'bottom-8 sm:bottom-12'
            }`}
          >
            {activeOverlayCues.map((line, i) => (
              <span
                key={`${i}-${line}`}
                className={`max-w-3xl whitespace-pre-line font-semibold leading-snug tracking-wide ${subFontClass} ${subStyleClass}`}
              >
                {line}
              </span>
            ))}
          </div>
        )}
      </div>

      {/* Screen Lock Overlay (Mobile Netflix Signature) */}
      {isLocked && (
        <div className="pointer-events-none fixed inset-0 z-30 flex flex-col items-center justify-end pb-10">
          {lockNoticeVisible && (
            <p className="mb-3 rounded-md bg-black/80 px-4 py-2 text-xs font-semibold text-zinc-200 border border-white/15">
              Screen Locked · Tap Unlock below
            </p>
          )}
          <button
            type="button"
            onClick={() => {
              setIsLocked(false);
              wakeHud();
            }}
            className="pointer-events-auto inline-flex min-h-[44px] items-center gap-2 rounded-full bg-black/85 border border-white/30 px-5 py-2.5 text-xs font-semibold text-white hover:bg-white hover:text-black transition-colors shadow-2xl"
          >
            <Unlock className="h-4 w-4" />
            Unlock Controls
          </button>
        </div>
      )}

      {/* Center Netflix Transport Triad (Rewind 10s / Big Play-Pause / Forward 10s) */}
      {!isLocked && !error && !pausedIdle && activePopover === 'none' && (
        <div
          className={`pointer-events-none absolute inset-0 flex items-center justify-center gap-8 sm:gap-14 transition-opacity duration-200 ${
            hudVisible || !isPlaying ? 'opacity-100' : 'opacity-0'
          }`}
        >
          <button
            type="button"
            onClick={(e) => {
              e.stopPropagation();
              seekBy(-10, 'left');
            }}
            aria-label="Seek back 10 seconds"
            className="pointer-events-auto relative flex h-12 w-12 sm:h-14 sm:w-14 items-center justify-center rounded-full bg-black/45 border border-white/20 text-white hover:bg-white/20 transition"
          >
            <RotateCcw className="h-6 w-6 sm:h-7 sm:w-7" />
            <span className="absolute text-[9px] font-bold mt-0.5 tabular-nums">10</span>
          </button>

          <button
            type="button"
            onClick={(e) => {
              e.stopPropagation();
              togglePlay();
            }}
            aria-label={isPlaying ? 'Pause' : 'Play'}
            className="pointer-events-auto flex h-16 w-16 sm:h-20 sm:w-20 items-center justify-center rounded-full bg-black/60 border border-white/35 text-white hover:bg-white hover:text-black hover:scale-105 transition-all shadow-2xl"
          >
            {isPlaying ? (
              <Pause className="h-7 w-7 sm:h-9 sm:w-9 fill-current" />
            ) : (
              <Play className="h-7 w-7 sm:h-9 sm:w-9 fill-current ml-1" />
            )}
          </button>

          <button
            type="button"
            onClick={(e) => {
              e.stopPropagation();
              seekBy(10, 'right');
            }}
            aria-label="Seek forward 10 seconds"
            className="pointer-events-auto relative flex h-12 w-12 sm:h-14 sm:w-14 items-center justify-center rounded-full bg-black/45 border border-white/20 text-white hover:bg-white/20 transition"
          >
            <RotateCw className="h-6 w-6 sm:h-7 sm:w-7" />
            <span className="absolute text-[9px] font-bold mt-0.5 tabular-nums">10</span>
          </button>
        </div>
      )}

      {/* Netflix Top Navigation & Title Header */}
      {!isLocked && (
        <div
          className={`absolute top-0 left-0 right-0 flex items-center justify-between gap-4 px-4 sm:px-8 pt-safe py-4 sm:py-5 bg-gradient-to-b from-black/90 via-black/45 to-transparent transition-opacity duration-200 ${
            hudVisible || !isPlaying || activePopover !== 'none'
              ? 'opacity-100'
              : 'opacity-0 pointer-events-none'
          }`}
        >
          <div className="flex items-center gap-3 sm:gap-4 min-w-0">
            <button
              type="button"
              onClick={handleClose}
              aria-label="Close player"
              className="group/back inline-flex min-h-[44px] items-center gap-2 rounded-full bg-black/50 border border-white/15 px-3 text-white hover:bg-white/20 transition-colors shrink-0"
            >
              <ArrowLeft className="h-5 w-5" />
              <span className="hidden lg:inline text-xs font-semibold pr-1">Back to Browse</span>
            </button>
            <div className="min-w-0">
              <h2 className="font-display text-sm sm:text-lg font-bold text-white truncate">
                {session.title}
                {session.subtitleText ? ` — ${session.subtitleText}` : ''}
              </h2>
              <p className="text-[11px] sm:text-xs text-[#b3b3b3] truncate">
                {session.isOfflinePlayback ? 'Downloaded Offline' : cleanPixelBadge}
                {activeAudioObj ? ` · ${activeAudioObj.label}` : ''}
                {activeSubtitle !== 'off' && activeSubTrack ? ` · ${activeSubTrack.label} Subtitles` : ''}
              </p>
            </div>
          </div>

          <div className="flex items-center gap-2 shrink-0">
            <button
              type="button"
              onClick={() => {
                setFillScreen((f) => !f);
                showToast({ type: 'info', label: !fillScreen ? 'Zoom: Fill Screen' : 'Zoom: Original Fit' });
              }}
              aria-label="Toggle video fill mode"
              className="inline-flex min-h-[40px] items-center gap-1.5 rounded-md bg-black/50 border border-white/15 px-2.5 sm:px-3 py-1.5 text-xs text-zinc-200 hover:bg-white/20"
            >
              <Scan className="h-3.5 w-3.5" />
              <span className="hidden sm:inline">{fillScreen ? 'Fit' : 'Zoom'}</span>
            </button>
            <button
              type="button"
              onClick={() => {
                setActivePopover('none');
                setIsLocked(true);
              }}
              aria-label="Lock player controls"
              className="inline-flex min-h-[44px] min-w-[44px] sm:min-w-0 items-center justify-center gap-1.5 rounded-md bg-black/50 border border-white/15 px-2.5 sm:px-3 py-1.5 text-xs text-zinc-200 hover:bg-white/20"
            >
              <Lock className="h-4 w-4 sm:h-3.5 sm:w-3.5" />
              <span className="hidden sm:inline">Lock</span>
            </button>
          </div>
        </div>
      )}

      {/* Netflix Skip Intro Button */}
      {!isLocked && showSkipIntro && (
        <div className="absolute bottom-28 sm:bottom-32 right-4 sm:right-8 z-20 flex items-center gap-2">
          <button
            type="button"
            onClick={() => {
              seekToTime(90, true);
              setSkipIntroDismissed(true);
            }}
            className="rounded border border-white/80 bg-black/75 px-5 py-2.5 text-xs sm:text-sm font-bold text-white hover:bg-white hover:text-black transition-colors shadow-xl"
          >
            Skip Intro
          </button>
        </div>
      )}

      {/* Netflix Up Next Card */}
      {(nextCountdown !== null || nearEndUpNext) && session.nextEpisode && onPlayNextEpisode && (
        <div className="absolute bottom-28 sm:bottom-32 right-4 sm:right-8 z-20 w-72 sm:w-80 overflow-hidden rounded-lg border border-white/20 bg-[#181818]/95 shadow-2xl">
          {(session.nextEpisode.stillUrl || session.backdropUrl) && (
            <div className="relative h-28 w-full bg-black">
              <img
                src={
                  upgradeHdImageUrl(session.nextEpisode.stillUrl || session.backdropUrl) ||
                  session.nextEpisode.stillUrl ||
                  session.backdropUrl ||
                  ''
                }
                alt={session.nextEpisode.title}
                referrerPolicy="no-referrer"
                className="h-full w-full object-cover opacity-75"
              />
              <div className="absolute inset-0 bg-gradient-to-t from-[#181818] via-transparent to-transparent" />
            </div>
          )}
          <div className="p-4 space-y-2.5">
            <p className="text-[11px] font-semibold text-[#b3b3b3]">
              {nextCountdown !== null ? `Next Episode in ${nextCountdown}s` : 'Up Next'}
            </p>
            <p className="text-sm font-bold text-white truncate">{session.nextEpisode.title}</p>
            <div className="flex items-center gap-2 pt-1">
              <button
                type="button"
                onClick={() => onPlayNextEpisode(session.nextEpisode!.id)}
                className="inline-flex min-h-[38px] items-center gap-1.5 rounded bg-white px-4 py-1.5 text-xs font-bold text-black hover:bg-white/90"
              >
                <Play className="h-3.5 w-3.5 fill-current" />
                Play Next
              </button>
              <button
                type="button"
                onClick={() => setNextCountdown(null)}
                className="inline-flex min-h-[38px] items-center rounded bg-white/15 px-3.5 py-1.5 text-xs font-medium text-zinc-200 hover:bg-white/25"
              >
                Watch Credits
              </button>
            </div>
          </div>
        </div>
      )}

      {/* Stream Error Modal */}
      {error && (
        <div className="absolute inset-x-4 top-1/2 -translate-y-1/2 max-w-md mx-auto rounded-xl border border-[#e50914]/40 bg-[#181818]/95 p-6 text-center shadow-2xl z-30">
          <p className="text-sm font-medium text-zinc-100">{error}</p>
          <div className="mt-4 flex items-center justify-center gap-3">
            <button
              type="button"
              onClick={() => {
                setError(null);
                setRetryCount((c) => c + 1);
              }}
              className="rounded bg-[#e50914] px-5 py-2 text-xs font-bold text-white hover:bg-[#f40612]"
            >
              Retry Stream
            </button>
            <button
              type="button"
              onClick={handleClose}
              className="rounded bg-white/15 px-5 py-2 text-xs font-medium hover:bg-white/25"
            >
              Back to Browse
            </button>
          </div>
        </div>
      )}

      {/* Netflix Two-Column Audio & Subtitles Overlay Modal */}
      {!isLocked && activePopover === 'audioSubtitles' && (
        <div
          role="dialog"
          aria-label="Audio and Subtitles settings"
          className="absolute bottom-20 sm:bottom-24 right-3 sm:right-8 left-3 sm:left-auto sm:w-[560px] z-30 rounded-xl border border-white/15 bg-[#141414]/95 backdrop-blur-xl shadow-2xl p-4 sm:p-6 space-y-4 max-h-[calc(100vh-7rem)] overflow-y-auto"
          onClick={(e) => e.stopPropagation()}
        >
          <div className="flex items-center justify-between border-b border-white/10 pb-3">
            <h3 className="font-display text-base font-bold text-white">Audio & Subtitles</h3>
            <button
              type="button"
              onClick={() => setActivePopover('none')}
              aria-label="Close Audio and Subtitles"
              className="flex min-h-[40px] min-w-[40px] items-center justify-center rounded-full bg-white/10 hover:bg-white/20"
            >
              <X className="h-4 w-4" />
            </button>
          </div>

          <div className="grid grid-cols-1 sm:grid-cols-2 gap-5">
            {/* Left Column: Audio */}
            <div className="space-y-2">
              <p className="text-xs font-bold text-[#b3b3b3]">Audio</p>
              <div className="space-y-1 max-h-44 overflow-y-auto pr-1">
                {audioTracks.map((track) => {
                  const selected = selectedAudioId === track.id;
                  return (
                    <button
                      key={track.id}
                      type="button"
                      onClick={() => handleSelectAudioOption(track)}
                      className={`flex w-full min-h-[40px] items-center justify-between rounded-md px-3 py-2 text-left text-xs transition-colors ${
                        selected ? 'bg-white/15 text-white font-semibold' : 'text-zinc-300 hover:bg-white/10'
                      }`}
                    >
                      <span className="truncate">{track.label}</span>
                      {selected && <Check className="h-4 w-4 text-[#e50914] shrink-0 ml-2" />}
                    </button>
                  );
                })}
              </div>
            </div>

            {/* Right Column: Subtitles */}
            <div className="space-y-2">
              <div className="flex items-center justify-between gap-2">
                <p className="text-xs font-bold text-[#b3b3b3]">Subtitles</p>
                <div className="flex items-center gap-1.5">
                  <button
                    type="button"
                    disabled={fetchingSubtitles}
                    onClick={() => void handleFindSubtitles()}
                    className="inline-flex min-h-[32px] items-center gap-1 rounded px-2 py-1 text-[11px] font-medium text-zinc-200 bg-white/10 hover:bg-white/20 hover:text-white disabled:opacity-50 focus-visible:ring-2 focus-visible:ring-white focus-visible:outline-none"
                  >
                    {fetchingSubtitles ? 'Finding...' : 'Find'}
                  </button>
                  <button
                    type="button"
                    onClick={() => subFileInputRef.current?.click()}
                    className="inline-flex min-h-[32px] items-center gap-1 rounded px-2 py-1 text-[11px] font-medium text-zinc-200 bg-white/10 hover:bg-white/20 hover:text-white focus-visible:ring-2 focus-visible:ring-white focus-visible:outline-none"
                  >
                    <Plus className="h-3 w-3" />
                    Load .SRT/.VTT
                  </button>
                </div>
              </div>
              <div className="space-y-1 max-h-44 overflow-y-auto pr-1">
                <button
                  type="button"
                  onClick={() => {
                    setActiveSubtitle('off');
                    onSubtitleLanguageChange?.('off');
                    showToast({ type: 'info', label: 'Subtitles: Off' });
                  }}
                  className={`flex w-full min-h-[40px] items-center justify-between rounded-md px-3 py-2 text-left text-xs transition-colors ${
                    activeSubtitle === 'off'
                      ? 'bg-white/15 text-white font-semibold'
                      : 'text-zinc-300 hover:bg-white/10'
                  }`}
                >
                  <span>Off</span>
                  {activeSubtitle === 'off' && <Check className="h-4 w-4 text-[#e50914] shrink-0 ml-2" />}
                </button>
                {resolvedSubtitles.map((sub) => {
                  const selected = activeSubtitle === sub.trackKey;
                  return (
                    <button
                      key={sub.trackKey}
                      type="button"
                      onClick={() => {
                        setActiveSubtitle(sub.trackKey);
                        if (!sub.languageCode.startsWith('custom-')) {
                          onSubtitleLanguageChange?.(sub.languageCode);
                        }
                        showToast({ type: 'info', label: `Subtitles: ${sub.label}` });
                      }}
                      className={`flex w-full min-h-[40px] items-center justify-between rounded-md px-3 py-2 text-left text-xs transition-colors ${
                        selected ? 'bg-white/15 text-white font-semibold' : 'text-zinc-300 hover:bg-white/10'
                      }`}
                    >
                      <span className="truncate">{sub.label}</span>
                      {selected && <Check className="h-4 w-4 text-[#e50914] shrink-0 ml-2" />}
                    </button>
                  );
                })}
                {resolvedSubtitles.length === 0 && (
                  <p className="px-3 py-1.5 text-[11px] text-zinc-500">
                    No subtitle tracks included. Tap Find or Load .SRT/.VTT above.
                  </p>
                )}
              </div>
            </div>
          </div>

          {/* Subtitle Appearance & Sync Row */}
          {resolvedSubtitles.length > 0 && (
            <div className="border-t border-white/10 pt-3 flex flex-wrap items-center justify-between gap-3">
              <div className="flex items-center gap-1.5">
                <span className="text-[11px] text-[#b3b3b3] mr-1">Text Size</span>
                {(['small', 'medium', 'large'] as const).map((sz) => (
                  <button
                    key={sz}
                    type="button"
                    onClick={() => onSubtitleSizeChange?.(sz)}
                    className={`rounded px-2.5 py-1 text-[11px] font-semibold capitalize transition-colors ${
                      preferences.subtitleSize === sz
                        ? 'bg-white text-black'
                        : 'bg-white/10 text-zinc-300 hover:bg-white/20'
                    }`}
                  >
                    {sz}
                  </button>
                ))}
              </div>
              <div className="flex items-center gap-1.5">
                <span className="text-[11px] text-[#b3b3b3] mr-1">Style</span>
                {(
                  [
                    { id: 'classic', label: 'White' },
                    { id: 'yellow', label: 'Yellow' },
                    { id: 'box', label: 'Boxed' },
                  ] as const
                ).map((st) => (
                  <button
                    key={st.id}
                    type="button"
                    onClick={() => {
                      setSubtitleStyle(st.id);
                      try {
                        window.localStorage.setItem('cinema_subtitle_style_v1', st.id);
                      } catch {
                        // Ignore
                      }
                    }}
                    className={`rounded px-2.5 py-1 text-[11px] font-semibold transition-colors ${
                      subtitleStyle === st.id
                        ? 'bg-white text-black'
                        : 'bg-white/10 text-zinc-300 hover:bg-white/20'
                    }`}
                  >
                    {st.label}
                  </button>
                ))}
              </div>
              <div className="flex items-center gap-1.5">
                <span className="text-[11px] text-[#b3b3b3] mr-1">Sync</span>
                <button
                  type="button"
                  onClick={() => setSubtitleOffsetSeconds((o) => Math.max(-5, Number((o - 0.5).toFixed(1))))}
                  className="rounded bg-white/10 px-2 py-1 text-[11px] font-mono text-zinc-200 hover:bg-white/20"
                >
                  -0.5s
                </button>
                <button
                  type="button"
                  onClick={() => setSubtitleOffsetSeconds(0)}
                  className="rounded bg-white/10 px-2 py-1 text-[11px] font-mono text-white hover:bg-white/20"
                >
                  {subtitleOffsetSeconds > 0 ? `+${subtitleOffsetSeconds}s` : `${subtitleOffsetSeconds}s`}
                </button>
                <button
                  type="button"
                  onClick={() => setSubtitleOffsetSeconds((o) => Math.min(5, Number((o + 0.5).toFixed(1))))}
                  className="rounded bg-white/10 px-2 py-1 text-[11px] font-mono text-zinc-200 hover:bg-white/20"
                >
                  +0.5s
                </button>
              </div>
            </div>
          )}
        </div>
      )}

      {/* Netflix Horizontal Segmented Playback Speed Bar */}
      {!isLocked && activePopover === 'speed' && (
        <div
          role="dialog"
          aria-label="Playback Speed"
          className="absolute bottom-20 sm:bottom-24 right-3 sm:right-24 left-3 sm:left-auto sm:w-[440px] z-30 rounded-xl border border-white/15 bg-[#141414]/95 backdrop-blur-xl shadow-2xl p-4 sm:p-5 space-y-5 max-h-[calc(100vh-7rem)] overflow-y-auto"
          onClick={(e) => e.stopPropagation()}
        >
          <div className="flex items-center justify-between">
            <h3 className="font-display text-sm font-bold text-white">Playback Speed</h3>
            <button
              type="button"
              onClick={() => setActivePopover('none')}
              aria-label="Close Playback Speed"
              className="flex h-8 w-8 items-center justify-center rounded-full bg-white/10 hover:bg-white/20"
            >
              <X className="h-3.5 w-3.5" />
            </button>
          </div>
          <div className="relative pt-2 pb-1">
            <div className="absolute left-5 right-5 top-5 h-0.5 bg-white/25" />
            <div className="relative grid grid-cols-6 gap-1">
              {SPEEDS.map((sp) => {
                const active = playbackRate === sp.value;
                return (
                  <button
                    key={sp.value}
                    type="button"
                    onClick={() => {
                      setPlaybackRate(sp.value);
                      if (videoRef.current) videoRef.current.playbackRate = sp.value;
                      setActivePopover('none');
                    }}
                    className="flex flex-col items-center gap-2 group"
                  >
                    <span
                      className={`flex h-6 w-6 items-center justify-center rounded-full border-2 transition-transform ${
                        active
                          ? 'border-white bg-[#e50914] scale-110 shadow-lg'
                          : 'border-white/50 bg-[#141414] group-hover:border-white'
                      }`}
                    />
                    <span
                      className={`text-[11px] font-semibold ${
                        active ? 'text-white' : 'text-zinc-400 group-hover:text-zinc-200'
                      }`}
                    >
                      {sp.shortLabel}
                    </span>
                  </button>
                );
              })}
            </div>
          </div>
        </div>
      )}

      {/* Netflix Video Quality Popover */}
      {!isLocked && activePopover === 'quality' && (
        <div
          role="dialog"
          aria-label="Video Quality"
          className="absolute bottom-20 sm:bottom-24 right-3 sm:right-16 w-64 z-30 rounded-xl border border-white/15 bg-[#141414]/95 backdrop-blur-xl shadow-2xl p-4 space-y-2.5 max-h-[calc(100vh-7rem)] overflow-y-auto"
          onClick={(e) => e.stopPropagation()}
        >
          <div className="flex items-center justify-between border-b border-white/10 pb-2">
            <h3 className="font-display text-sm font-bold text-white">Video Quality</h3>
            <button
              type="button"
              onClick={() => setActivePopover('none')}
              aria-label="Close Video Quality"
              className="flex h-8 w-8 items-center justify-center rounded-full bg-white/10 hover:bg-white/20"
            >
              <X className="h-3.5 w-3.5" />
            </button>
          </div>
          {hlsLevels.length > 1 ? (
            <div className="space-y-1">
              <button
                type="button"
                onClick={() => {
                  setSelectedHlsLevel(-1);
                  setSelectedPixelHeight(-1);
                  if (hlsRef.current) hlsRef.current.currentLevel = -1;
                  onQualityPreferenceChange?.('auto');
                  setActivePopover('none');
                }}
                className={`flex w-full items-center justify-between rounded px-3 py-2 text-xs ${
                  selectedHlsLevel === -1 ? 'bg-white/15 text-white font-semibold' : 'text-zinc-300 hover:bg-white/10'
                }`}
              >
                <span>Auto (Recommended)</span>
                {selectedHlsLevel === -1 && <Check className="h-4 w-4 text-[#e50914]" />}
              </button>
              {hlsLevels.map((lvl) => (
                <button
                  key={lvl.index}
                  type="button"
                  onClick={() => {
                    setSelectedHlsLevel(lvl.index);
                    if (lvl.height) {
                      setSelectedPixelHeight(lvl.height);
                      onQualityPreferenceChange?.(`${lvl.height}p`);
                    }
                    if (hlsRef.current) hlsRef.current.currentLevel = lvl.index;
                    showToast({ type: 'info', label: `Quality: ${lvl.label}` });
                    setActivePopover('none');
                  }}
                  className={`flex w-full items-center justify-between rounded px-3 py-2 text-xs ${
                    selectedHlsLevel === lvl.index
                      ? 'bg-white/15 text-white font-semibold'
                      : 'text-zinc-300 hover:bg-white/10'
                  }`}
                >
                  <span>{lvl.label}</span>
                  {selectedHlsLevel === lvl.index && <Check className="h-4 w-4 text-[#e50914]" />}
                </button>
              ))}
            </div>
          ) : availablePixelHeights.length > 1 ? (
            <div className="space-y-1">
              <button
                type="button"
                onClick={() => {
                  setSelectedPixelHeight(-1);
                  onQualityPreferenceChange?.('auto');
                  const best = selectBestStreamForAudioAndPixels(extraDiscoveredStreams, currentAudioCode, -1);
                  if (best && stripRemuxStartParam(best.streamUrl) !== stripRemuxStartParam(activeStreamUrl)) {
                    switchStreamVariant({
                      streamUrl: best.streamUrl,
                      format: best.format,
                      qualityLabel: formatPixelTierLabel(
                        extractPixelHeight(best.qualityLabel, best.streamUrl) || 720,
                      ),
                    });
                  } else {
                    showToast({ type: 'info', label: 'Quality: Auto (Best Available)' });
                  }
                  setActivePopover('none');
                }}
                className={`flex w-full items-center justify-between rounded px-3 py-2 text-xs ${
                  selectedPixelHeight === -1 ? 'bg-white/15 text-white font-semibold' : 'text-zinc-300 hover:bg-white/10'
                }`}
              >
                <span>Auto (Best Available)</span>
                {selectedPixelHeight === -1 && <Check className="h-4 w-4 text-[#e50914] shrink-0 ml-2" />}
              </button>
              {availablePixelHeights.map((height) => {
                const selected = selectedPixelHeight === height;
                const tierLabel = formatPixelTierLabel(height);
                return (
                  <button
                    key={height}
                    type="button"
                    onClick={() => {
                      setSelectedPixelHeight(height);
                      onQualityPreferenceChange?.(`${height}p`);
                      const best = selectBestStreamForAudioAndPixels(
                        extraDiscoveredStreams,
                        currentAudioCode,
                        height,
                      );
                      if (best && stripRemuxStartParam(best.streamUrl) !== stripRemuxStartParam(activeStreamUrl)) {
                        switchStreamVariant({
                          streamUrl: best.streamUrl,
                          format: best.format,
                          qualityLabel: tierLabel,
                        });
                      } else {
                        setActiveQualityLabel(tierLabel);
                        showToast({ type: 'info', label: `Quality: ${tierLabel}` });
                      }
                      setActivePopover('none');
                    }}
                    className={`flex w-full items-center justify-between rounded px-3 py-2 text-xs ${
                      selected ? 'bg-white/15 text-white font-semibold' : 'text-zinc-300 hover:bg-white/10'
                    }`}
                  >
                    <span className="truncate">{tierLabel}</span>
                    {selected && <Check className="h-4 w-4 text-[#e50914] shrink-0 ml-2" />}
                  </button>
                );
              })}
            </div>
          ) : (
            <div className="flex items-center justify-between rounded bg-white/10 px-3 py-2 text-xs">
              <span>{formatPixelTierLabel(availablePixelHeights[0] || activePixelHeight || 720)}</span>
              <Check className="h-4 w-4 text-[#e50914]" />
            </div>
          )}
        </div>
      )}

      {/* Netflix In-Player Episodes Drawer (Series) */}
      {!isLocked && activePopover === 'episodes' && session.seriesContext && onPlayNextEpisode && (
        <div
          role="dialog"
          aria-label="Series Episodes"
          className="absolute bottom-24 right-4 sm:right-8 left-4 sm:left-auto sm:w-[480px] z-30 rounded-xl border border-white/15 bg-[#141414]/95 backdrop-blur-xl shadow-2xl p-5 space-y-4 max-h-[72vh] overflow-y-auto"
          onClick={(e) => e.stopPropagation()}
        >
          <div className="flex items-center justify-between border-b border-white/10 pb-3">
            <div>
              <h3 className="font-display text-base font-bold text-white">
                {session.seriesContext.seriesTitle}
              </h3>
              <p className="text-[11px] text-[#b3b3b3]">
                {session.seriesContext.seasons.length} Season
                {session.seriesContext.seasons.length === 1 ? '' : 's'}
              </p>
            </div>
            <button
              type="button"
              onClick={() => setActivePopover('none')}
              aria-label="Close Episodes"
              className="flex h-8 w-8 items-center justify-center rounded-full bg-white/10 hover:bg-white/20"
            >
              <X className="h-4 w-4" />
            </button>
          </div>

          {session.seriesContext.seasons.length > 1 && (
            <div className="flex items-center gap-1.5 overflow-x-auto scrollbar-hide pb-1">
              {session.seriesContext.seasons.map((sea, idx) => (
                <button
                  key={sea.id}
                  type="button"
                  onClick={() => setActiveSeasonIdx(idx)}
                  className={`rounded px-3 py-1.5 text-xs font-semibold whitespace-nowrap ${
                    activeSeasonIdx === idx ? 'bg-white text-black' : 'bg-white/10 text-zinc-300 hover:bg-white/20'
                  }`}
                >
                  Season {sea.seasonNumber}
                </button>
              ))}
            </div>
          )}

          <div className="space-y-2">
            {(session.seriesContext.seasons[activeSeasonIdx]?.episodes || []).map((ep) => {
              const isCurrent = ep.id === session.contentId;
              const epProg = progressMap?.get(`episode:${ep.id}`);
              const pct =
                epProg && epProg.durationSeconds > 0
                  ? Math.min(100, Math.round((epProg.positionSeconds / epProg.durationSeconds) * 100))
                  : 0;
              return (
                <button
                  key={ep.id}
                  type="button"
                  onClick={() => {
                    setActivePopover('none');
                    onPlayNextEpisode(ep.id);
                  }}
                  className={`flex w-full items-center gap-3 rounded-lg p-2.5 text-left transition-colors ${
                    isCurrent ? 'bg-white/15 border border-white/25' : 'bg-white/[0.04] hover:bg-white/10'
                  }`}
                >
                  <div className="relative h-14 w-24 shrink-0 overflow-hidden rounded bg-black">
                    {ep.stillUrl && (
                      <img
                        src={upgradeHdImageUrl(ep.stillUrl) || ep.stillUrl}
                        alt={ep.title}
                        referrerPolicy="no-referrer"
                        className="h-full w-full object-cover"
                      />
                    )}
                    {pct > 0 && (
                      <div className="absolute inset-x-0 bottom-0 h-1 bg-white/25">
                        <div className="h-full bg-[#e50914]" style={{ width: `${pct}%` }} />
                      </div>
                    )}
                  </div>
                  <div className="min-w-0 flex-1">
                    <div className="flex items-center gap-2">
                      <p className="text-xs font-bold text-white truncate">
                        {ep.episodeNumber}. {ep.title}
                      </p>
                      {isCurrent && (
                        <span className="text-[10px] font-bold text-[#e50914] shrink-0">Playing</span>
                      )}
                    </div>
                    <p className="text-[11px] text-[#b3b3b3] line-clamp-1 mt-0.5">{ep.overview}</p>
                    {ep.runtimeMinutes && (
                      <p className="text-[10px] text-zinc-500 mt-0.5 tabular-nums">{ep.runtimeMinutes}m</p>
                    )}
                  </div>
                </button>
              );
            })}
          </div>
        </div>
      )}

      {/* Netflix Bottom Scrubber + Transport Toolbar */}
      {!isLocked && (
        <div
          className={`absolute bottom-0 left-0 right-0 bg-gradient-to-t from-black/95 via-black/75 to-transparent px-4 sm:px-8 pb-safe pb-5 pt-12 space-y-3 transition-opacity duration-200 ${
            hudVisible || !isPlaying || activePopover !== 'none'
              ? 'opacity-100'
              : 'opacity-0 pointer-events-none'
          }`}
          onClick={(e) => e.stopPropagation()}
        >
          {/* Netflix Interactive Scrubber Bar with Intro Chapter Marker & Hover Timestamp */}
          <div className="flex items-center gap-3">
            <span className="text-xs font-mono tabular-nums text-zinc-200 w-12 shrink-0">
              {formatClock(currentTime)}
            </span>

            <div
              ref={progressBarRef}
              role="slider"
              aria-label="Seek video position"
              aria-valuemin={0}
              aria-valuemax={Math.round(totalDuration)}
              aria-valuenow={Math.round(currentTime)}
              tabIndex={0}
              onMouseMove={(e) => {
                const { time, pct } = computeTimeFromPointer(e.clientX);
                setHoverTime(time);
                setHoverPercent(pct);
                if (isScrubbingRef.current) {
                  scrubTargetRef.current = time;
                  seekToTime(time, false);
                }
              }}
              onMouseLeave={() => setHoverTime(null)}
              onMouseDown={(e) => {
                isScrubbingRef.current = true;
                const { time } = computeTimeFromPointer(e.clientX);
                scrubTargetRef.current = time;
                seekToTime(time, false);
                const onUp = () => {
                  isScrubbingRef.current = false;
                  if (scrubTargetRef.current !== null) {
                    seekToTime(scrubTargetRef.current, true);
                    scrubTargetRef.current = null;
                  }
                  window.removeEventListener('mouseup', onUp);
                };
                window.addEventListener('mouseup', onUp);
              }}
              onTouchStart={(e) => {
                if (e.touches.length !== 1) return;
                isScrubbingRef.current = true;
                const { time, pct } = computeTimeFromPointer(e.touches[0].clientX);
                setHoverTime(time);
                setHoverPercent(pct);
                scrubTargetRef.current = time;
                seekToTime(time, false);
              }}
              onTouchMove={(e) => {
                if (e.touches.length !== 1) return;
                const { time, pct } = computeTimeFromPointer(e.touches[0].clientX);
                setHoverTime(time);
                setHoverPercent(pct);
                scrubTargetRef.current = time;
                seekToTime(time, false);
              }}
              onTouchEnd={() => {
                isScrubbingRef.current = false;
                if (scrubTargetRef.current !== null) {
                  seekToTime(scrubTargetRef.current, true);
                  scrubTargetRef.current = null;
                }
                setHoverTime(null);
              }}
              className="group relative flex-1 py-2.5 cursor-pointer"
            >
              {hoverTime !== null && (
                <div
                  className="pointer-events-none absolute -top-9 -translate-x-1/2 rounded bg-[#181818] border border-white/20 px-2.5 py-1 text-[11px] font-mono tabular-nums text-white shadow-lg"
                  style={{ left: `${hoverPercent}%` }}
                >
                  {formatClock(hoverTime)}
                </div>
              )}
              <div className="relative h-1.5 group-hover:h-2 transition-all w-full rounded-full bg-white/25 overflow-hidden">
                <div
                  className="absolute inset-y-0 left-0 bg-white/40"
                  style={{ width: `${bufferedPct}%` }}
                />
                <div
                  className="absolute inset-y-0 left-0 bg-[#e50914]"
                  style={{ width: `${progressPct}%` }}
                />
                {introMarkerPct !== null && (
                  <div
                    title="Intro End"
                    className="absolute inset-y-0 w-0.5 bg-white/90"
                    style={{ left: `${introMarkerPct}%` }}
                  />
                )}
              </div>
              <div
                className="absolute top-1/2 -translate-y-1/2 -translate-x-1/2 h-3.5 w-3.5 group-hover:h-4 group-hover:w-4 rounded-full bg-[#e50914] ring-2 ring-white/80 shadow-md transition-transform"
                style={{ left: `${progressPct}%` }}
              />
            </div>

            <button
              type="button"
              onClick={() => setShowRemainingTime((r) => !r)}
              aria-label="Toggle remaining time"
              className="text-xs font-mono tabular-nums text-zinc-200 hover:text-white w-14 text-right shrink-0"
            >
              {showRemainingTime && totalDuration > 0
                ? `-${formatClock(Math.max(0, totalDuration - currentTime))}`
                : formatClock(totalDuration)}
            </button>
          </div>

          {/* Transport + Netflix Popover Controls */}
          <div className="flex items-center justify-between gap-2">
            {/* Left Cluster */}
            <div className="flex items-center gap-1 sm:gap-2 shrink-0">
              <button
                type="button"
                onClick={togglePlay}
                aria-label={isPlaying ? 'Pause' : 'Play'}
                className="flex min-h-[44px] min-w-[44px] items-center justify-center rounded-full text-white hover:bg-white/15 transition-colors"
              >
                {isPlaying ? <Pause className="h-5 w-5 fill-current" /> : <Play className="h-5 w-5 fill-current ml-0.5" />}
              </button>

              <button
                type="button"
                onClick={() => seekBy(-10, 'left')}
                aria-label="Seek back 10 seconds"
                className="hidden sm:flex relative min-h-[44px] min-w-[44px] items-center justify-center rounded-full text-white hover:bg-white/15 transition-colors"
              >
                <RotateCcw className="h-5 w-5" />
                <span className="absolute text-[8px] font-bold mt-0.5 tabular-nums">10</span>
              </button>

              <button
                type="button"
                onClick={() => seekBy(10, 'right')}
                aria-label="Seek forward 10 seconds"
                className="hidden sm:flex relative min-h-[44px] min-w-[44px] items-center justify-center rounded-full text-white hover:bg-white/15 transition-colors"
              >
                <RotateCw className="h-5 w-5" />
                <span className="absolute text-[8px] font-bold mt-0.5 tabular-nums">10</span>
              </button>

              <div className="group flex items-center gap-1.5">
                <button
                  type="button"
                  onClick={toggleMute}
                  aria-label={isMuted ? 'Unmute' : 'Mute'}
                  className="flex min-h-[44px] min-w-[44px] items-center justify-center rounded-full text-white hover:bg-white/15 transition-colors"
                >
                  {isMuted || volume === 0 ? (
                    <VolumeX className="h-5 w-5" />
                  ) : volume < 0.5 ? (
                    <Volume1 className="h-5 w-5" />
                  ) : (
                    <Volume2 className="h-5 w-5" />
                  )}
                </button>
                <input
                  type="range"
                  aria-label="Volume"
                  min={0}
                  max={1}
                  step={0.05}
                  value={isMuted ? 0 : volume}
                  onChange={(e) => adjustVolume(Number(e.target.value))}
                  className="hidden md:block w-16 lg:w-20 accent-[#e50914] cursor-pointer h-1"
                />
              </div>

              {/* Desktop Bottom Center Title (Netflix Desktop Signature) */}
              <div className="hidden lg:flex items-center gap-2 pl-3 min-w-0 max-w-md">
                <span className="text-sm font-bold text-white truncate">{session.title}</span>
                {session.subtitleText && (
                  <span className="text-xs text-[#b3b3b3] truncate">{session.subtitleText}</span>
                )}
              </div>
            </div>

            {/* Right Cluster: Next Episode Hover Card, Episodes, Audio & Subtitles, Speed, Quality, PiP, Fullscreen */}
            <div className="flex items-center gap-1 sm:gap-2 overflow-x-auto scrollbar-hide min-w-0">
              {session.nextEpisode && onPlayNextEpisode && (
                <div
                  className="relative"
                  onMouseEnter={() => setNextHoverPreview(true)}
                  onMouseLeave={() => setNextHoverPreview(false)}
                >
                  {nextHoverPreview && (
                    <div className="hidden md:block absolute bottom-14 right-0 w-72 overflow-hidden rounded-lg border border-white/15 bg-[#181818]/95 shadow-2xl z-40">
                      {(session.nextEpisode.stillUrl || session.backdropUrl) && (
                        <div className="h-24 w-full bg-black">
                          <img
                            src={
                              upgradeHdImageUrl(session.nextEpisode.stillUrl || session.backdropUrl) ||
                              session.nextEpisode.stillUrl ||
                              session.backdropUrl ||
                              ''
                            }
                            alt={session.nextEpisode.title}
                            referrerPolicy="no-referrer"
                            className="h-full w-full object-cover"
                          />
                        </div>
                      )}
                      <div className="p-3 space-y-1">
                        <p className="text-[10px] font-bold uppercase tracking-wider text-[#b3b3b3]">Next Episode</p>
                        <p className="text-xs font-bold text-white truncate">{session.nextEpisode.title}</p>
                        {session.nextEpisode.overview && (
                          <p className="text-[11px] text-zinc-400 line-clamp-2">{session.nextEpisode.overview}</p>
                        )}
                      </div>
                    </div>
                  )}
                  <button
                    type="button"
                    onClick={() => onPlayNextEpisode(session.nextEpisode!.id)}
                    aria-label="Play next episode"
                    className="inline-flex min-h-[44px] items-center gap-1.5 rounded-md px-2.5 py-1.5 text-xs font-semibold text-white hover:bg-white/15 whitespace-nowrap"
                  >
                    <SkipForward className="h-4 w-4 shrink-0" />
                    <span className="hidden sm:inline">Next Ep</span>
                  </button>
                </div>
              )}

              {session.seriesContext && session.seriesContext.seasons.length > 0 && onPlayNextEpisode && (
                <button
                  type="button"
                  onClick={() => setActivePopover((prev) => (prev === 'episodes' ? 'none' : 'episodes'))}
                  aria-label="Episodes"
                  className={`inline-flex min-h-[44px] items-center gap-1.5 rounded-md px-2.5 py-1.5 text-xs font-semibold transition-colors whitespace-nowrap ${
                    activePopover === 'episodes' ? 'bg-white text-black' : 'text-white hover:bg-white/15'
                  }`}
                >
                  <ListVideo className="h-4 w-4 shrink-0" />
                  <span className="hidden sm:inline">Episodes</span>
                </button>
              )}

              <button
                type="button"
                onClick={() =>
                  setActivePopover((prev) => (prev === 'audioSubtitles' ? 'none' : 'audioSubtitles'))
                }
                aria-label="Audio & Subtitles"
                className={`inline-flex min-h-[44px] items-center gap-1.5 rounded-md px-3 py-1.5 text-xs font-semibold transition-colors whitespace-nowrap ${
                  activePopover === 'audioSubtitles'
                    ? 'bg-white text-black'
                    : 'text-white hover:bg-white/15'
                }`}
              >
                <MessageSquareText className="h-4 w-4 shrink-0" />
                <span>Audio & Subtitles</span>
              </button>

              <button
                type="button"
                onClick={() => setActivePopover((prev) => (prev === 'speed' ? 'none' : 'speed'))}
                aria-label="Playback speed"
                className={`inline-flex min-h-[44px] items-center gap-1.5 rounded-md px-2.5 py-1.5 text-xs font-mono font-semibold transition-colors whitespace-nowrap ${
                  activePopover === 'speed' ? 'bg-white text-black' : 'text-white hover:bg-white/15'
                }`}
              >
                <Gauge className="h-4 w-4 shrink-0" />
                <span>{playbackRate}x</span>
              </button>

              <button
                type="button"
                onClick={() => setActivePopover((prev) => (prev === 'quality' ? 'none' : 'quality'))}
                aria-label="Video quality"
                className={`inline-flex min-h-[44px] items-center gap-1 rounded-md px-2.5 py-1.5 text-xs font-semibold transition-colors whitespace-nowrap ${
                  activePopover === 'quality' ? 'bg-white text-black' : 'text-white hover:bg-white/15'
                }`}
              >
                <SlidersHorizontal className="h-4 w-4 shrink-0" />
                <span className="hidden md:inline">
                  {cleanPixelCompact}
                </span>
              </button>

              <button
                type="button"
                onClick={async () => {
                  const vid = videoRef.current as (HTMLVideoElement & {
                    webkitShowPlaybackTargetPicker?: () => void;
                    remote?: { prompt?: () => Promise<void> };
                  }) | null;
                  if (vid?.webkitShowPlaybackTargetPicker) {
                    try {
                      vid.webkitShowPlaybackTargetPicker();
                      return;
                    } catch {
                      // Fall through to Remote Playback / copy link
                    }
                  }
                  if (vid?.remote?.prompt) {
                    try {
                      await vid.remote.prompt();
                      return;
                    } catch (err) {
                      if (err instanceof DOMException && err.name === 'NotAllowedError') return;
                    }
                  }
                  if (session.isOfflinePlayback || activeStreamUrl.startsWith('blob:')) {
                    showToast({ type: 'info', label: 'Offline copy plays locally. Stream online to Cast to TV.' });
                    return;
                  }
                  try {
                    await navigator.clipboard.writeText(activeStreamUrl);
                    showToast({ type: 'info', label: 'Stream link copied — open in TV or VLC Cast' });
                  } catch {
                    showToast({ type: 'info', label: 'Cast not supported in this browser' });
                  }
                }}
                aria-label="Cast or play on TV"
                title="Cast / Play on TV"
                className="flex min-h-[44px] min-w-[44px] items-center justify-center rounded-md text-white hover:bg-white/15 transition-colors"
              >
                <Cast className="h-4 w-4" />
              </button>

              {pipSupported && (
                <button
                  type="button"
                  onClick={() => {
                    if (!videoRef.current) return;
                    if (document.pictureInPictureElement) document.exitPictureInPicture().catch(() => {});
                    else videoRef.current.requestPictureInPicture().catch(() => {});
                  }}
                  aria-label="Picture in picture"
                  className="flex min-h-[44px] min-w-[44px] items-center justify-center rounded-md text-white hover:bg-white/15 transition-colors"
                >
                  <PictureInPicture2 className="h-4 w-4" />
                </button>
              )}

              <button
                type="button"
                onClick={() => {
                  if (document.fullscreenElement) {
                    document.exitFullscreen().catch(() => {});
                    setIsFullscreen(false);
                  } else {
                    containerRef.current?.requestFullscreen?.().catch(() => {});
                    setIsFullscreen(true);
                  }
                }}
                aria-label="Toggle fullscreen"
                className="flex min-h-[44px] min-w-[44px] items-center justify-center rounded-md text-white hover:bg-white/15 transition-colors"
              >
                {isFullscreen ? <Minimize className="h-4 w-4" /> : <Maximize className="h-4 w-4" />}
              </button>
            </div>
          </div>
        </div>
      )}
    </div>
  );
};
