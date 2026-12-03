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
  const hudTimerRef = useRef<number | null>(null);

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
  const [hudVisible, setHudVisible] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [retryCount, setRetryCount] = useState(0);
  const [useCors, setUseCors] = useState(session.subtitles.length > 0);
  const [nextCountdown, setNextCountdown] = useState<number | null>(null);
  const hlsRecoveredRef = useRef(0);
  const lastSavedRef = useRef<number>(0);

  const wakeHud = useCallback(() => {
    setHudVisible(true);
    if (hudTimerRef.current) window.clearTimeout(hudTimerRef.current);
    hudTimerRef.current = window.setTimeout(() => {
      if (videoRef.current && !videoRef.current.paused) {
        setHudVisible(false);
      }
    }, 3200);
  }, []);

  useEffect(() => {
    wakeHud();
    return () => {
      if (hudTimerRef.current) window.clearTimeout(hudTimerRef.current);
    };
  }, [wakeHud]);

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

  // Convert direct .srt subtitle URLs to browser-native WebVTT blob URLs when needed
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
      wakeHud();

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
  }, [onClose, wakeHud]);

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
    wakeHud();
    const vid = videoRef.current;
    if (!vid) return;
    vid.currentTime = Math.max(0, Math.min(vid.duration || 0, vid.currentTime + delta));
  };

  const togglePlay = () => {
    wakeHud();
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
      onMouseMove={wakeHud}
      onTouchStart={wakeHud}
      className="fixed inset-0 z-50 bg-black text-white select-none"
    >
      {/* Fullscreen Video Layer */}
      <video
        ref={videoRef}
        onClick={togglePlay}
        className="h-full w-full object-contain"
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
        onPlay={() => {
          setIsPlaying(true);
          wakeHud();
        }}
        onPause={() => {
          setIsPlaying(false);
          setHudVisible(true);
          persistProgress(false).catch(() => {});
        }}
        onEnded={() => {
          setIsPlaying(false);
          setHudVisible(true);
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

      {/* Top Overlay Bar */}
      <div
        className={`absolute top-0 left-0 right-0 flex items-center justify-between gap-4 px-5 py-4 bg-gradient-to-b from-black/90 via-black/45 to-transparent transition-opacity duration-200 ${
          hudVisible || !isPlaying ? 'opacity-100' : 'opacity-0 pointer-events-none'
        }`}
      >
        <div className="min-w-0">
          <h2 className="font-display text-base sm:text-lg font-bold truncate">{session.title}</h2>
          <p className="text-xs text-zinc-300 truncate">
            {session.isOfflinePlayback ? 'Playing Offline Copy' : session.format.toUpperCase()}
            {session.subtitleText ? ` · ${session.subtitleText}` : ''}
          </p>
        </div>
        <button
          type="button"
          onClick={handleClose}
          aria-label="Close player"
          className="flex h-10 w-10 items-center justify-center rounded-full bg-black/70 border border-white/20 hover:bg-white/20 transition-colors shrink-0"
        >
          <X className="h-5 w-5" />
        </button>
      </div>

      {error && (
        <div className="absolute inset-x-4 top-1/2 -translate-y-1/2 max-w-md mx-auto rounded-xl border border-[#e50914]/40 bg-[#181818]/95 p-5 text-center shadow-2xl">
          <p className="text-sm text-zinc-200">{error}</p>
          <div className="mt-4 flex items-center justify-center gap-2.5">
            <button
              type="button"
              onClick={() => {
                setError(null);
                setRetryCount((c) => c + 1);
              }}
              className="rounded-md bg-[#e50914] px-4 py-2 text-xs font-semibold text-white hover:bg-[#f40612]"
            >
              Retry Stream
            </button>
            <button
              type="button"
              onClick={handleClose}
              className="rounded-md bg-white/10 px-4 py-2 text-xs font-medium hover:bg-white/20"
            >
              Back to Browse
            </button>
          </div>
        </div>
      )}

      {nextCountdown !== null && session.nextEpisode && onPlayNextEpisode && (
        <div className="absolute bottom-24 right-6 rounded-lg border border-white/15 bg-[#181818]/95 p-4 shadow-2xl max-w-xs z-20">
          <p className="text-xs text-[#b3b3b3]">Next Episode in {nextCountdown}s</p>
          <p className="mt-1 text-sm font-semibold text-white truncate">{session.nextEpisode.title}</p>
          <div className="mt-3 flex items-center gap-2">
            <button
              type="button"
              onClick={() => onPlayNextEpisode(session.nextEpisode!.id)}
              className="inline-flex items-center gap-1.5 rounded-md bg-white px-3.5 py-1.5 text-xs font-bold text-black hover:bg-white/90"
            >
              <SkipForward className="h-3.5 w-3.5" />
              Play Now
            </button>
            <button
              type="button"
              onClick={() => setNextCountdown(null)}
              className="rounded-md bg-white/15 px-3 py-1.5 text-xs text-zinc-200 hover:bg-white/25"
            >
              Cancel
            </button>
          </div>
        </div>
      )}

      {/* Bottom Netflix HUD Controls */}
      <div
        className={`absolute bottom-0 left-0 right-0 bg-gradient-to-t from-black/95 via-black/75 to-transparent px-4 sm:px-6 pb-5 pt-10 space-y-3 transition-opacity duration-200 ${
          hudVisible || !isPlaying ? 'opacity-100' : 'opacity-0 pointer-events-none'
        }`}
      >
        {/* Scrubber */}
        <div className="flex items-center gap-3 text-xs font-mono tabular-nums text-zinc-200">
          <span>{formatClock(currentTime)}</span>
          <input
            type="range"
            aria-label="Seek video position"
            min={0}
            max={duration || 1}
            step={0.1}
            value={Math.min(currentTime, duration || 1)}
            onChange={(e) => {
              wakeHud();
              const val = Number(e.target.value);
              if (videoRef.current) videoRef.current.currentTime = val;
              setCurrentTime(val);
            }}
            className="flex-1 accent-[#e50914] cursor-pointer h-1.5"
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
              className="flex h-10 w-10 items-center justify-center rounded-full bg-white text-black hover:bg-white/90 transition-colors"
            >
              {isPlaying ? <Pause className="h-4 w-4" /> : <Play className="h-4 w-4 fill-current ml-0.5" />}
            </button>

            <button
              type="button"
              onClick={() => seekBy(-10)}
              aria-label="Seek back 10 seconds"
              className="inline-flex h-10 items-center gap-1 rounded-md bg-white/10 px-2.5 text-xs font-mono hover:bg-white/20"
            >
              <RotateCcw className="h-3.5 w-3.5" />
              10s
            </button>
            <button
              type="button"
              onClick={() => seekBy(10)}
              aria-label="Seek forward 10 seconds"
              className="inline-flex h-10 items-center gap-1 rounded-md bg-white/10 px-2.5 text-xs font-mono hover:bg-white/20"
            >
              10s
              <RotateCw className="h-3.5 w-3.5" />
            </button>

            <button
              type="button"
              onClick={() => {
                wakeHud();
                if (!videoRef.current) return;
                videoRef.current.muted = !videoRef.current.muted;
                setIsMuted(videoRef.current.muted);
              }}
              aria-label={isMuted ? 'Unmute' : 'Mute'}
              className="flex h-10 w-10 items-center justify-center rounded-md bg-white/10 hover:bg-white/20"
            >
              {isMuted ? <VolumeX className="h-4 w-4" /> : <Volume2 className="h-4 w-4" />}
            </button>
          </div>

          <div className="flex items-center gap-2 flex-wrap">
            <select
              aria-label="Playback speed"
              value={playbackRate}
              onChange={(e) => {
                wakeHud();
                const rate = Number(e.target.value);
                setPlaybackRate(rate);
                if (videoRef.current) videoRef.current.playbackRate = rate;
              }}
              className="rounded-md border border-white/20 bg-[#181818] px-2.5 py-2 text-xs font-mono text-white"
            >
              {SPEEDS.map((s) => (
                <option key={s} value={s}>
                  {s}x
                </option>
              ))}
            </select>

            {resolvedSubtitles.length > 0 && (
              <label className="inline-flex items-center gap-1.5 rounded-md border border-white/20 bg-[#181818] px-2.5 py-1.5 text-xs">
                <Subtitles className="h-3.5 w-3.5 text-[#e50914]" aria-hidden="true" />
                <select
                  aria-label="Subtitles"
                  value={activeSubtitle}
                  onChange={(e) => {
                    wakeHud();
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

            {hlsLevels.length > 1 && (
              <select
                aria-label="Video quality"
                value={selectedHlsLevel}
                onChange={(e) => {
                  const lvl = Number(e.target.value);
                  setSelectedHlsLevel(lvl);
                  if (hlsRef.current) hlsRef.current.currentLevel = lvl;
                }}
                className="rounded-md border border-white/20 bg-[#181818] px-2.5 py-2 text-xs text-white"
              >
                <option value={-1}>Quality: Auto</option>
                {hlsLevels.map((l) => (
                  <option key={l.index} value={l.index}>
                    {l.label}
                  </option>
                ))}
              </select>
            )}

            {audioTracks.length > 1 && (
              <select
                aria-label="Audio track"
                value={selectedAudioTrack}
                onChange={(e) => {
                  const idx = Number(e.target.value);
                  setSelectedAudioTrack(idx);
                  if (hlsRef.current) hlsRef.current.audioTrack = idx;
                }}
                className="rounded-md border border-white/20 bg-[#181818] px-2.5 py-2 text-xs text-white"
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
                className="inline-flex items-center gap-1.5 rounded-md bg-white/15 px-3 py-2 text-xs font-medium hover:bg-white/25 whitespace-nowrap"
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
                className="flex h-10 w-10 items-center justify-center rounded-md bg-white/10 hover:bg-white/20"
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
              className="flex h-10 w-10 items-center justify-center rounded-md bg-white/10 hover:bg-white/20"
            >
              {isFullscreen ? <Minimize className="h-4 w-4" /> : <Maximize className="h-4 w-4" />}
            </button>
          </div>
        </div>
      </div>
    </div>
  );
};
