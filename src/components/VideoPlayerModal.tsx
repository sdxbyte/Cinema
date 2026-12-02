import React, { useCallback, useEffect, useRef, useState } from 'react';
import Hls from 'hls.js';
import {
  Maximize,
  Minimize,
  Pause,
  PictureInPicture2,
  Play,
  RotateCcw,
  RotateCw,
  SkipForward,
  Subtitles,
  Volume2,
  VolumeX,
  X,
} from 'lucide-react';
import type { MediaFormat, UserPreferences } from '../../packages/shared/src/types.ts';
import { srtToVtt } from '../../services/metadata/src/language-utils.ts';
import { cinemaApi } from '../lib/api.ts';

export interface PlayerSessionInput {
  contentType: 'movie' | 'episode';
  contentId: string;
  title: string;
  subtitleText?: string;
  streamUrl: string;
  format: MediaFormat;
  startPositionSeconds: number;
  subtitles: Array<{ languageCode: string; label: string; url: string; isDefault?: boolean }>;
  isOfflinePlayback?: boolean;
  attributionText?: string | null;
  nextEpisode?: {
    id: string;
    title: string;
  } | null;
}

interface VideoPlayerModalProps {
  session: PlayerSessionInput;
  preferences: UserPreferences;
  onClose: () => void;
  onProgressSynced?: () => void;
  onPlayNextEpisode?: (episodeId: string) => void;
  onSubtitleLanguageChange?: (languageCode: string) => void;
}

const SPEEDS = [0.5, 0.75, 1, 1.25, 1.5, 2];

function formatClock(sec: number): string {
  if (!Number.isFinite(sec) || sec < 0) return '0:00';
  const total = Math.floor(sec);
  const h = Math.floor(total / 3600);
  const m = Math.floor((total % 3600) / 60);
  const s = total % 60;
  if (h > 0) return `${h}:${String(m).padStart(2, '0')}:${String(s).padStart(2, '0')}`;
  return `${m}:${String(s).padStart(2, '0')}`;
}

export const VideoPlayerModal: React.FC<VideoPlayerModalProps> = ({
  session,
  preferences,
  onClose,
  onProgressSynced,
  onPlayNextEpisode,
  onSubtitleLanguageChange,
}) => {
  const containerRef = useRef<HTMLDivElement>(null);
  const videoRef = useRef<HTMLVideoElement>(null);
  const hlsRef = useRef<Hls | null>(null);

  const pickInitialSubtitle = useCallback(() => {
    if (session.subtitles.length === 0) return 'off';
    if (preferences.subtitleLanguage === 'off') return 'off';
    const prefMatch = session.subtitles.find((s) => s.languageCode === preferences.subtitleLanguage);
    if (prefMatch) return prefMatch.languageCode;
    return session.subtitles.find((s) => s.isDefault)?.languageCode || session.subtitles[0]?.languageCode || 'off';
  }, [session.subtitles, preferences.subtitleLanguage]);

  const [isPlaying, setIsPlaying] = useState(false);
  const [isMuted, setIsMuted] = useState(false);
  const [currentTime, setCurrentTime] = useState(session.startPositionSeconds || 0);
  const [duration, setDuration] = useState(0);
  const [playbackRate, setPlaybackRate] = useState(1);
  const [activeSubtitle, setActiveSubtitle] = useState<string>(pickInitialSubtitle);
  const [resolvedSubtitles, setResolvedSubtitles] = useState(session.subtitles);
  const [hlsLevels, setHlsLevels] = useState<Array<{ index: number; label: string }>>([]);
  const [selectedHlsLevel, setSelectedHlsLevel] = useState<number>(-1);
  const [audioTracks, setAudioTracks] = useState<Array<{ index: number; label: string }>>([]);
  const [selectedAudioTrack, setSelectedAudioTrack] = useState<number>(0);
  const [isFullscreen, setIsFullscreen] = useState(false);
  const [pipSupported, setPipSupported] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [retryCount, setRetryCount] = useState(0);
  const [useCors, setUseCors] = useState(session.subtitles.length > 0);
  const [nextCountdown, setNextCountdown] = useState<number | null>(null);
  const hlsRecoveredRef = useRef(0);

  const lastSavedRef = useRef<number>(0);

  const persistProgress = useCallback(
    async (explicitCompleted = false) => {
      const vid = videoRef.current;
      if (!vid) return;
      const pos = vid.currentTime || 0;
      const dur = Number.isFinite(vid.duration) ? vid.duration : duration;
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
    [session.contentType, session.contentId, duration, onProgressSynced],
  );

  // Initialize HTML5 / HLS video source
  useEffect(() => {
    const vid = videoRef.current;
    if (!vid) return;

    setPipSupported(Boolean(document.pictureInPictureEnabled && !vid.disablePictureInPicture));
    setError(null);
    setHlsLevels([]);
    setAudioTracks([]);
    hlsRecoveredRef.current = 0;

    if (hlsRef.current) {
      hlsRef.current.destroy();
      hlsRef.current = null;
    }

    if (session.format === 'hls' && !vid.canPlayType('application/vnd.apple.mpegurl')) {
      if (Hls.isSupported()) {
        const hls = new Hls({
          enableWorker: true,
          maxBufferLength: 30,
          fragLoadingMaxRetry: 4,
          manifestLoadingMaxRetry: 3,
          levelLoadingMaxRetry: 3,
        });
        hlsRef.current = hls;
        hls.loadSource(session.streamUrl);
        hls.attachMedia(vid);
        hls.on(Hls.Events.MANIFEST_PARSED, () => {
          const levels = hls.levels.map((lvl, idx) => ({
            index: idx,
            label: lvl.height ? `${lvl.height}p` : `Level ${idx + 1}`,
          }));
          setHlsLevels(levels);
          if (hls.audioTracks.length > 1) {
            setAudioTracks(hls.audioTracks.map((t, idx) => ({ index: idx, label: t.name || t.lang || `Track ${idx + 1}` })));
          }
          if (session.startPositionSeconds > 0) {
            vid.currentTime = session.startPositionSeconds;
          }
          vid.play().catch(() => {});
        });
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
      vid.src = session.streamUrl;
      vid.load();
    }

    return () => {
      if (hlsRef.current) {
        hlsRef.current.destroy();
        hlsRef.current = null;
      }
    };
  }, [session.streamUrl, session.format, session.startPositionSeconds, retryCount, useCors]);

  // Convert direct .srt subtitle URLs to browser-native WebVTT blob URLs when needed (e.g. standalone APK)
  useEffect(() => {
    setActiveSubtitle(pickInitialSubtitle());
    let active = true;
    const createdBlobUrls: string[] = [];

    Promise.all(
      session.subtitles.map(async (sub) => {
        if (sub.url.startsWith('blob:') || sub.url.includes('/api/subtitles/proxy')) {
          return sub;
        }
        try {
          const resp = await fetch(sub.url);
          if (!resp.ok) return sub;
          const raw = await resp.text();
          const vtt = srtToVtt(raw);
          const blobUrl = URL.createObjectURL(new Blob([vtt], { type: 'text/vtt' }));
          createdBlobUrls.push(blobUrl);
          return { ...sub, url: blobUrl };
        } catch {
          return sub;
        }
      }),
    ).then((updated) => {
      if (active) setResolvedSubtitles(updated);
    });

    return () => {
      active = false;
      for (const u of createdBlobUrls) URL.revokeObjectURL(u);
    };
  }, [session.contentId, session.subtitles, pickInitialSubtitle]);

  const syncTextTracks = useCallback(() => {
    const vid = videoRef.current;
    if (!vid) return;
    const tracks = vid.textTracks;
    for (let i = 0; i < tracks.length; i += 1) {
      const track = tracks[i];
      track.mode = track.language === activeSubtitle ? 'showing' : 'disabled';
    }
  }, [activeSubtitle]);

  // Apply subtitle textTracks selection
  useEffect(() => {
    syncTextTracks();
  }, [syncTextTracks, resolvedSubtitles]);

  // Periodic sync + background visibilitychange + unmount save
  useEffect(() => {
    const timer = window.setInterval(() => {
      const vid = videoRef.current;
      if (vid && !vid.paused && Math.abs(vid.currentTime - lastSavedRef.current) >= 4) {
        lastSavedRef.current = vid.currentTime;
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

  // Keyboard shortcuts
  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      const tag = (e.target as HTMLElement)?.tagName;
      if (tag === 'INPUT' || tag === 'SELECT') return;
      const vid = videoRef.current;
      if (!vid) return;

      switch (e.key.toLowerCase()) {
        case ' ':
        case 'k':
          e.preventDefault();
          if (vid.paused) vid.play().catch(() => {});
          else vid.pause();
          break;
        case 'arrowleft':
          e.preventDefault();
          vid.currentTime = Math.max(0, vid.currentTime - 10);
          break;
        case 'arrowright':
          e.preventDefault();
          vid.currentTime = Math.min(vid.duration || 0, vid.currentTime + 10);
          break;
        case 'j':
          e.preventDefault();
          vid.currentTime = Math.max(0, vid.currentTime - 30);
          break;
        case 'l':
          e.preventDefault();
          vid.currentTime = Math.min(vid.duration || 0, vid.currentTime + 30);
          break;
        case 'm':
          vid.muted = !vid.muted;
          setIsMuted(vid.muted);
          break;
        case 'f':
          e.preventDefault();
          if (document.fullscreenElement) document.exitFullscreen().catch(() => {});
          else containerRef.current?.requestFullscreen?.().catch(() => {});
          break;
        case 'escape':
          if (!document.fullscreenElement) onClose();
          break;
      }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [onClose]);

  // Next-episode countdown timer
  useEffect(() => {
    if (nextCountdown === null) return;
    if (nextCountdown <= 0 && session.nextEpisode && onPlayNextEpisode) {
      onPlayNextEpisode(session.nextEpisode.id);
      return;
    }
    const id = window.setTimeout(() => setNextCountdown((c) => (c !== null ? c - 1 : null)), 1000);
    return () => window.clearTimeout(id);
  }, [nextCountdown, session.nextEpisode, onPlayNextEpisode]);

  const seekBy = (delta: number) => {
    const vid = videoRef.current;
    if (!vid) return;
    vid.currentTime = Math.max(0, Math.min(vid.duration || 0, vid.currentTime + delta));
  };

  const togglePlay = () => {
    const vid = videoRef.current;
    if (!vid) return;
    if (vid.paused) vid.play().catch(() => {});
    else vid.pause();
  };

  const handleClose = async () => {
    await persistProgress(false).catch(() => {});
    onClose();
  };

  return (
    <div
      ref={containerRef}
      role="dialog"
      aria-modal="true"
      aria-label={`Playing ${session.title}`}
      className="fixed inset-0 z-50 flex flex-col bg-black text-white"
    >
      {/* Top Bar */}
      <div className="flex items-center justify-between gap-4 px-5 py-3.5 bg-gradient-to-b from-black/90 to-transparent z-10">
        <div className="min-w-0">
          <h2 className="font-display text-base font-semibold truncate">{session.title}</h2>
          <p className="text-xs text-zinc-400 truncate">
            {session.isOfflinePlayback ? 'Playing Offline Copy' : session.format.toUpperCase()}
            {session.subtitleText ? ` · ${session.subtitleText}` : ''}
          </p>
        </div>
        <button
          type="button"
          onClick={handleClose}
          aria-label="Close player"
          className="flex h-10 w-10 items-center justify-center rounded-lg bg-white/10 hover:bg-white/20 transition-colors shrink-0"
        >
          <X className="h-5 w-5" />
        </button>
      </div>

      {/* Video Surface */}
      <div className="relative flex-1 flex items-center justify-center overflow-hidden bg-black">
        <video
          ref={videoRef}
          className="max-h-full max-w-full w-full h-full object-contain"
          playsInline
          preload="auto"
          crossOrigin={useCors ? 'anonymous' : undefined}
          onLoadedMetadata={(e) => {
            const vid = e.currentTarget;
            setDuration(vid.duration || 0);
            if (session.startPositionSeconds > 0 && session.startPositionSeconds < (vid.duration || 0)) {
              vid.currentTime = session.startPositionSeconds;
            }
            vid.playbackRate = playbackRate;
            syncTextTracks();
            vid.play().catch(() => {});
          }}
          onTimeUpdate={(e) => setCurrentTime(e.currentTarget.currentTime)}
          onPlay={() => setIsPlaying(true)}
          onPause={() => {
            setIsPlaying(false);
            persistProgress(false).catch(() => {});
          }}
          onEnded={() => {
            setIsPlaying(false);
            persistProgress(true).catch(() => {});
            if (session.nextEpisode && preferences.autoplayNext && onPlayNextEpisode) {
              setNextCountdown(5);
            }
          }}
          onError={() => {
            if (useCors) {
              setUseCors(false);
              return;
            }
            if (retryCount < 2) {
              window.setTimeout(() => setRetryCount((c) => c + 1), 600);
              return;
            }
            setError('Unable to play this media stream. Verify connectivity or retry.');
          }}
        >
          {resolvedSubtitles.map((sub) => (
            <track
              key={`${sub.languageCode}:${sub.url}`}
              kind="subtitles"
              srcLang={sub.languageCode}
              label={sub.label}
              src={sub.url}
              default={sub.languageCode === activeSubtitle}
            />
          ))}
        </video>

        {error && (
          <div className="absolute inset-x-4 max-w-md mx-auto rounded-xl border border-rose-500/40 bg-black/90 p-5 text-center">
            <p className="text-sm text-rose-200">{error}</p>
            <div className="mt-4 flex items-center justify-center gap-2.5">
              <button
                type="button"
                onClick={() => {
                  setError(null);
                  setRetryCount((c) => c + 1);
                }}
                className="rounded-lg bg-rose-600 px-4 py-2 text-xs font-medium text-white hover:bg-rose-500"
              >
                Retry Stream
              </button>
              <button
                type="button"
                onClick={handleClose}
                className="rounded-lg bg-white/10 px-4 py-2 text-xs font-medium hover:bg-white/20"
              >
                Return to Catalogue
              </button>
            </div>
          </div>
        )}

        {nextCountdown !== null && session.nextEpisode && onPlayNextEpisode && (
          <div className="absolute bottom-8 right-6 rounded-xl border border-white/15 bg-[#111319]/95 p-4 shadow-2xl max-w-xs">
            <p className="text-xs text-zinc-400">Up Next in {nextCountdown}s</p>
            <p className="mt-1 text-sm font-semibold text-white truncate">{session.nextEpisode.title}</p>
            <div className="mt-3 flex items-center gap-2">
              <button
                type="button"
                onClick={() => onPlayNextEpisode(session.nextEpisode!.id)}
                className="inline-flex items-center gap-1.5 rounded-lg bg-rose-600 px-3 py-1.5 text-xs font-medium text-white hover:bg-rose-500"
              >
                <SkipForward className="h-3.5 w-3.5" />
                Play Now
              </button>
              <button
                type="button"
                onClick={() => setNextCountdown(null)}
                className="rounded-lg bg-white/10 px-3 py-1.5 text-xs text-zinc-300 hover:bg-white/20"
              >
                Cancel
              </button>
            </div>
          </div>
        )}
      </div>

      {/* Controls Bar */}
      <div className="bg-gradient-to-t from-black/95 via-black/85 to-transparent px-4 py-4 space-y-3 z-10">
        {/* Seek Scrubber */}
        <div className="flex items-center gap-3 text-xs font-mono tabular-nums text-zinc-300">
          <span>{formatClock(currentTime)}</span>
          <input
            type="range"
            aria-label="Seek video position"
            min={0}
            max={duration || 1}
            step={0.1}
            value={Math.min(currentTime, duration || 1)}
            onChange={(e) => {
              const val = Number(e.target.value);
              if (videoRef.current) videoRef.current.currentTime = val;
              setCurrentTime(val);
            }}
            className="flex-1 accent-rose-500 cursor-pointer h-1.5"
          />
          <span>{formatClock(duration)}</span>
        </div>

        {/* Transport & Options */}
        <div className="flex flex-wrap items-center justify-between gap-3">
          <div className="flex items-center gap-1.5">
            <button
              type="button"
              onClick={togglePlay}
              aria-label={isPlaying ? 'Pause' : 'Play'}
              className="flex h-10 w-10 items-center justify-center rounded-lg bg-rose-600 text-white hover:bg-rose-500 transition-colors"
            >
              {isPlaying ? <Pause className="h-4 w-4" /> : <Play className="h-4 w-4 fill-current" />}
            </button>

            <button
              type="button"
              onClick={() => seekBy(-30)}
              aria-label="Seek back 30 seconds"
              className="hidden sm:inline-flex items-center gap-1 rounded-lg bg-white/10 px-2.5 py-2 text-xs font-mono hover:bg-white/20"
            >
              <RotateCcw className="h-3.5 w-3.5" />
              30s
            </button>
            <button
              type="button"
              onClick={() => seekBy(-10)}
              aria-label="Seek back 10 seconds"
              className="inline-flex items-center gap-1 rounded-lg bg-white/10 px-2.5 py-2 text-xs font-mono hover:bg-white/20"
            >
              <RotateCcw className="h-3.5 w-3.5" />
              10s
            </button>
            <button
              type="button"
              onClick={() => seekBy(-5)}
              aria-label="Seek back 5 seconds"
              className="hidden md:inline-flex items-center gap-1 rounded-lg bg-white/10 px-2.5 py-2 text-xs font-mono hover:bg-white/20"
            >
              -5s
            </button>
            <button
              type="button"
              onClick={() => seekBy(5)}
              aria-label="Seek forward 5 seconds"
              className="hidden md:inline-flex items-center gap-1 rounded-lg bg-white/10 px-2.5 py-2 text-xs font-mono hover:bg-white/20"
            >
              +5s
            </button>
            <button
              type="button"
              onClick={() => seekBy(10)}
              aria-label="Seek forward 10 seconds"
              className="inline-flex items-center gap-1 rounded-lg bg-white/10 px-2.5 py-2 text-xs font-mono hover:bg-white/20"
            >
              10s
              <RotateCw className="h-3.5 w-3.5" />
            </button>
            <button
              type="button"
              onClick={() => seekBy(30)}
              aria-label="Seek forward 30 seconds"
              className="hidden sm:inline-flex items-center gap-1 rounded-lg bg-white/10 px-2.5 py-2 text-xs font-mono hover:bg-white/20"
            >
              30s
              <RotateCw className="h-3.5 w-3.5" />
            </button>

            <button
              type="button"
              onClick={() => {
                if (!videoRef.current) return;
                videoRef.current.muted = !videoRef.current.muted;
                setIsMuted(videoRef.current.muted);
              }}
              aria-label={isMuted ? 'Unmute' : 'Mute'}
              className="flex h-10 w-10 items-center justify-center rounded-lg bg-white/10 hover:bg-white/20"
            >
              {isMuted ? <VolumeX className="h-4 w-4" /> : <Volume2 className="h-4 w-4" />}
            </button>
          </div>

          <div className="flex items-center gap-2 flex-wrap">
            {/* Speed Selector */}
            <select
              aria-label="Playback speed"
              value={playbackRate}
              onChange={(e) => {
                const rate = Number(e.target.value);
                setPlaybackRate(rate);
                if (videoRef.current) videoRef.current.playbackRate = rate;
              }}
              className="rounded-lg border border-white/15 bg-[#111319] px-2.5 py-2 text-xs font-mono text-white"
            >
              {SPEEDS.map((s) => (
                <option key={s} value={s}>
                  {s}x
                </option>
              ))}
            </select>

            {/* Subtitles Selector (only shown when subtitle tracks exist) */}
            {resolvedSubtitles.length > 0 && (
              <label className="inline-flex items-center gap-1.5 rounded-lg border border-white/15 bg-[#111319] px-2.5 py-1.5 text-xs">
                <Subtitles className="h-3.5 w-3.5 text-zinc-400" aria-hidden="true" />
                <select
                  aria-label="Subtitles"
                  value={activeSubtitle}
                  onChange={(e) => {
                    const nextLang = e.target.value;
                    setActiveSubtitle(nextLang);
                    onSubtitleLanguageChange?.(nextLang);
                  }}
                  className="bg-transparent text-xs text-white focus:outline-none"
                >
                  <option value="off">Subtitles: Off</option>
                  {resolvedSubtitles.map((sub) => (
                    <option key={sub.languageCode} value={sub.languageCode}>
                      {sub.label}
                    </option>
                  ))}
                </select>
              </label>
            )}

            {/* HLS Adaptive Quality Selector (only shown when HLS provides multiple levels) */}
            {hlsLevels.length > 1 && (
              <select
                aria-label="Video quality"
                value={selectedHlsLevel}
                onChange={(e) => {
                  const lvl = Number(e.target.value);
                  setSelectedHlsLevel(lvl);
                  if (hlsRef.current) hlsRef.current.currentLevel = lvl;
                }}
                className="rounded-lg border border-white/15 bg-[#111319] px-2.5 py-2 text-xs text-white"
              >
                <option value={-1}>Quality: Auto</option>
                {hlsLevels.map((l) => (
                  <option key={l.index} value={l.index}>
                    {l.label}
                  </option>
                ))}
              </select>
            )}

            {/* Audio Track Selector (only shown when multiple audio tracks exist) */}
            {audioTracks.length > 1 && (
              <select
                aria-label="Audio track"
                value={selectedAudioTrack}
                onChange={(e) => {
                  const idx = Number(e.target.value);
                  setSelectedAudioTrack(idx);
                  if (hlsRef.current) hlsRef.current.audioTrack = idx;
                }}
                className="rounded-lg border border-white/15 bg-[#111319] px-2.5 py-2 text-xs text-white"
              >
                {audioTracks.map((a) => (
                  <option key={a.index} value={a.index}>
                    Audio: {a.label}
                  </option>
                ))}
              </select>
            )}

            {session.nextEpisode && onPlayNextEpisode && (
              <button
                type="button"
                onClick={() => onPlayNextEpisode(session.nextEpisode!.id)}
                className="inline-flex items-center gap-1.5 rounded-lg bg-white/10 px-3 py-2 text-xs font-medium hover:bg-white/20 whitespace-nowrap"
              >
                <SkipForward className="h-3.5 w-3.5" />
                Next Episode
              </button>
            )}

            {pipSupported && (
              <button
                type="button"
                onClick={() => {
                  if (!videoRef.current) return;
                  if (document.pictureInPictureElement) document.exitPictureInPicture().catch(() => {});
                  else videoRef.current.requestPictureInPicture().catch(() => {});
                }}
                aria-label="Picture in picture"
                className="flex h-10 w-10 items-center justify-center rounded-lg bg-white/10 hover:bg-white/20"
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
              className="flex h-10 w-10 items-center justify-center rounded-lg bg-white/10 hover:bg-white/20"
            >
              {isFullscreen ? <Minimize className="h-4 w-4" /> : <Maximize className="h-4 w-4" />}
            </button>
          </div>
        </div>
      </div>
    </div>
  );
};
