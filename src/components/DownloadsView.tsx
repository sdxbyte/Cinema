import React, { useEffect, useMemo, useState } from 'react';
import {
  CheckCircle2,
  ChevronDown,
  ChevronRight,
  HardDrive,
  Pause,
  Play,
  RefreshCw,
  Sparkles,
  Square,
  Trash2,
  Wifi,
} from 'lucide-react';
import { getLanguageLabel } from '../../services/metadata/src/language-utils.ts';
import {
  getStorageQuotaEstimate,
  type OfflineDownloadEntry,
} from '../lib/offline-downloads.ts';

interface DownloadsViewProps {
  entries: OfflineDownloadEntry[];
  smartDownloads?: boolean;
  wifiOnlyDownloads?: boolean;
  downloadQuality?: 'standard' | 'high';
  downloadAudioMode?: 'both' | 'en' | 'hi';
  onToggleSmartDownloads?: (enabled: boolean) => void;
  onToggleWifiOnly?: (enabled: boolean) => void;
  onChangeDownloadQuality?: (quality: 'standard' | 'high') => void;
  onChangeDownloadAudioMode?: (mode: 'both' | 'en' | 'hi') => void;
  onPause: (assetId: string) => void;
  onResumeOrRetry: (entry: OfflineDownloadEntry) => void;
  onDelete: (assetId: string) => void;
  onPlayOffline: (entry: OfflineDownloadEntry) => void;
}

function formatBytes(bytes: number): string {
  if (!bytes || bytes <= 0) return '0 B';
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  if (bytes < 1024 * 1024 * 1024) return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
  return `${(bytes / (1024 * 1024 * 1024)).toFixed(2)} GB`;
}

function deriveSeriesGroupKey(entry: OfflineDownloadEntry): { key: string; title: string } {
  if (entry.seriesId && entry.seriesTitle) {
    return { key: entry.seriesId, title: entry.seriesTitle };
  }
  const splitIdx = entry.title.indexOf(' · S');
  const title = splitIdx > 0 ? entry.title.slice(0, splitIdx).trim() : entry.title;
  return { key: `series:${title.toLowerCase()}`, title };
}

function formatEpisodeRowTitle(entry: OfflineDownloadEntry, seriesTitle: string): string {
  const prefix = `${seriesTitle} · `;
  if (entry.title.startsWith(prefix)) {
    return entry.title.slice(prefix.length);
  }
  return entry.title;
}

function formatAudioSummary(audioTracks?: string[]): string | null {
  if (!audioTracks || audioTracks.length === 0) return null;
  const labels = Array.from(new Set(audioTracks.map((c) => getLanguageLabel(c))));
  return labels.length > 1 ? `${labels.slice(0, 2).join(' + ')} Audio` : labels[0];
}

const CircularRingProgress: React.FC<{ percent: number }> = ({ percent }) => {
  const radius = 14;
  const circumference = 2 * Math.PI * radius;
  const clamped = Math.max(4, Math.min(100, percent));
  const dashOffset = circumference - (clamped / 100) * circumference;

  return (
    <span className="relative inline-flex h-9 w-9 items-center justify-center shrink-0">
      <svg className="h-9 w-9 -rotate-90" viewBox="0 0 36 36" aria-hidden="true">
        <circle
          cx="18"
          cy="18"
          r={radius}
          fill="none"
          stroke="rgba(255,255,255,0.16)"
          strokeWidth="2.5"
        />
        <circle
          cx="18"
          cy="18"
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

export const DownloadsView: React.FC<DownloadsViewProps> = ({
  entries,
  smartDownloads = true,
  wifiOnlyDownloads = true,
  downloadQuality = 'standard',
  downloadAudioMode = 'both',
  onToggleSmartDownloads,
  onToggleWifiOnly,
  onChangeDownloadQuality,
  onChangeDownloadAudioMode,
  onPause,
  onResumeOrRetry,
  onDelete,
  onPlayOffline,
}) => {
  const [filter, setFilter] = useState<'all' | 'active' | 'completed'>('all');
  const [expandedSeries, setExpandedSeries] = useState<Record<string, boolean>>({});
  const [quota, setQuota] = useState<{
    usageBytes: number;
    quotaBytes: number;
    supported: boolean;
    isNativeDevice: boolean;
  }>({
    usageBytes: 0,
    quotaBytes: 0,
    supported: false,
    isNativeDevice: false,
  });

  useEffect(() => {
    getStorageQuotaEstimate().then(setQuota).catch(() => {});
  }, [entries]);

  const filtered = useMemo(
    () =>
      entries.filter((item) => {
        if (filter === 'active') return ['downloading', 'queued', 'paused', 'failed'].includes(item.status);
        if (filter === 'completed') return item.status === 'completed';
        return true;
      }),
    [entries, filter],
  );

  const groupedList = useMemo(() => {
    const movies: OfflineDownloadEntry[] = [];
    const seriesMap = new Map<
      string,
      {
        key: string;
        seriesTitle: string;
        posterUrl: string | null;
        episodes: OfflineDownloadEntry[];
        totalBytes: number;
      }
    >();

    for (const item of filtered) {
      if (item.contentType === 'episode') {
        const { key, title } = deriveSeriesGroupKey(item);
        const existing = seriesMap.get(key) || {
          key,
          seriesTitle: title,
          posterUrl: item.posterUrl,
          episodes: [],
          totalBytes: 0,
        };
        existing.episodes.push(item);
        existing.totalBytes += item.totalBytes || item.bytesDownloaded || 0;
        if (!existing.posterUrl && item.posterUrl) existing.posterUrl = item.posterUrl;
        seriesMap.set(key, existing);
      } else {
        movies.push(item);
      }
    }

    for (const group of seriesMap.values()) {
      group.episodes.sort((a, b) => {
        const sa = a.seasonNumber ?? 0;
        const sb = b.seasonNumber ?? 0;
        if (sa !== sb) return sa - sb;
        return (a.episodeNumber ?? 0) - (b.episodeNumber ?? 0);
      });
    }

    return {
      seriesGroups: Array.from(seriesMap.values()),
      movies,
    };
  }, [filtered]);

  const downloadedTotalBytes = entries
    .filter((e) => e.status === 'completed' || e.bytesDownloaded > 0)
    .reduce((sum, e) => sum + (e.bytesDownloaded || e.totalBytes || 0), 0);

  const effectiveUsedBytes = quota.isNativeDevice ? quota.usageBytes : downloadedTotalBytes;
  const freeBytes = quota.supported ? Math.max(0, quota.quotaBytes - quota.usageBytes) : 0;
  const cinemaPct =
    quota.supported && quota.quotaBytes > 0
      ? Math.min(90, Math.max(downloadedTotalBytes > 0 ? 2 : 0, Math.round((downloadedTotalBytes / quota.quotaBytes) * 100)))
      : downloadedTotalBytes > 0
        ? 8
        : 0;
  const otherUsedBytes = Math.max(0, effectiveUsedBytes - downloadedTotalBytes);
  const otherPct =
    quota.supported && quota.quotaBytes > 0
      ? Math.min(100 - cinemaPct, Math.round((otherUsedBytes / quota.quotaBytes) * 100))
      : 0;

  const toggleSeriesGroup = (key: string) => {
    setExpandedSeries((prev) => ({ ...prev, [key]: !(prev[key] ?? true) }));
  };

  const renderSingleRow = (item: OfflineDownloadEntry, displayTitle?: string, compact = false) => {
    const pct =
      item.totalBytes > 0
        ? Math.min(100, Math.round((item.bytesDownloaded / item.totalBytes) * 100))
        : item.status === 'completed'
          ? 100
          : 0;
    const isActive = item.status === 'downloading' || item.status === 'queued';
    const audioSummary = formatAudioSummary(item.audioTracks);
    const subtitleSummary =
      item.subtitles && item.subtitles.length > 0
        ? `${item.subtitles.length} Sub${item.subtitles.length === 1 ? '' : 's'}`
        : null;
    const sizeLabel = item.totalBytes > 0 ? formatBytes(item.totalBytes) : formatBytes(item.bytesDownloaded);

    return (
      <div
        key={item.assetId}
        className={`flex items-center justify-between gap-3 ${
          compact ? 'px-4 py-3 bg-[#141414]/65' : 'px-4 py-3.5 sm:px-5'
        }`}
      >
        <div className="flex items-center gap-3.5 min-w-0 flex-1">
          <button
            type="button"
            disabled={item.status !== 'completed'}
            onClick={() => item.status === 'completed' && onPlayOffline(item)}
            aria-label={
              item.status === 'completed'
                ? `Play ${displayTitle || item.title}`
                : displayTitle || item.title
            }
            className={`relative ${
              compact ? 'h-14 w-24' : 'h-16 w-28'
            } rounded overflow-hidden border border-white/10 bg-[#141414] shrink-0 group disabled:cursor-default`}
          >
            {item.posterUrl ? (
              <img
                src={item.posterUrl}
                alt={displayTitle || item.title}
                referrerPolicy="no-referrer"
                className="h-full w-full object-cover"
              />
            ) : (
              <div className="h-full w-full bg-zinc-900" />
            )}
            {item.status === 'completed' && (
              <span className="absolute inset-0 flex items-center justify-center bg-black/40 group-hover:bg-black/25 transition-colors">
                <span className="flex h-8 w-8 items-center justify-center rounded-full border border-white/85 bg-black/65 text-white">
                  <Play className="h-3.5 w-3.5 fill-current ml-0.5" />
                </span>
              </span>
            )}
          </button>

          <div className="min-w-0 flex-1 space-y-1">
            <h3 className="text-sm font-semibold text-white truncate">{displayTitle || item.title}</h3>
            <div className="flex flex-wrap items-center gap-1.5 text-xs text-[#b3b3b3] tabular-nums">
              {item.status === 'completed' ? (
                <span className="inline-flex items-center gap-1 text-emerald-400 font-medium">
                  <CheckCircle2 className="h-3.5 w-3.5 shrink-0" aria-hidden="true" />
                  Saved
                </span>
              ) : (
                <span className="capitalize text-white font-medium">
                  {item.status === 'queued' ? 'Waiting' : item.status} {pct > 0 ? `${pct}%` : ''}
                </span>
              )}
              {item.quality && (
                <>
                  <span aria-hidden="true">·</span>
                  <span>{item.quality}</span>
                </>
              )}
              {audioSummary && (
                <>
                  <span aria-hidden="true">·</span>
                  <span>{audioSummary}</span>
                </>
              )}
              {subtitleSummary && (
                <>
                  <span aria-hidden="true">·</span>
                  <span>{subtitleSummary}</span>
                </>
              )}
              {sizeLabel !== '0 B' && (
                <>
                  <span aria-hidden="true">·</span>
                  <span className="font-mono">{sizeLabel}</span>
                </>
              )}
            </div>

            {isActive && (
              <div className="pt-0.5 flex items-center gap-2 max-w-xs">
                <div className="h-1 flex-1 overflow-hidden rounded-full bg-white/15">
                  <div
                    className="h-full bg-[#e50914] transition-all"
                    style={{ width: `${Math.max(4, pct)}%` }}
                  />
                </div>
                {item.speedBytesPerSec > 0 && (
                  <span className="text-[11px] font-mono text-zinc-400 tabular-nums shrink-0">
                    {formatBytes(item.speedBytesPerSec)}/s
                    {item.etaSeconds && item.etaSeconds > 0
                      ? ` · ${item.etaSeconds >= 60 ? `${Math.ceil(item.etaSeconds / 60)}m` : `${item.etaSeconds}s`}`
                      : ''}
                  </span>
                )}
              </div>
            )}

            {item.errorMessage && <p className="text-xs text-[#e50914]">{item.errorMessage}</p>}
          </div>
        </div>

        <div className="flex items-center gap-1.5 shrink-0">
          {item.status === 'completed' && (
            <button
              type="button"
              onClick={() => onPlayOffline(item)}
              className="hidden sm:inline-flex min-h-[44px] items-center gap-1.5 rounded bg-white px-4 py-2 text-xs font-bold text-black hover:bg-white/90 whitespace-nowrap active:scale-95 transition-transform"
            >
              <Play className="h-3.5 w-3.5 fill-current" />
              Play Offline
            </button>
          )}

          {isActive && (
            <button
              type="button"
              onClick={() => onPause(item.assetId)}
              aria-label={`Pause ${displayTitle || item.title}`}
              className="inline-flex min-h-[44px] min-w-[44px] items-center justify-center rounded-full text-zinc-200 hover:bg-white/10"
            >
              <CircularRingProgress percent={pct} />
            </button>
          )}

          {isActive && (
            <button
              type="button"
              onClick={() => onPause(item.assetId)}
              className="hidden sm:inline-flex min-h-[44px] items-center gap-1.5 rounded border border-white/15 bg-white/5 px-3 py-2 text-xs font-medium text-zinc-200 hover:bg-white/10 whitespace-nowrap"
            >
              <Pause className="h-3.5 w-3.5" />
              Pause
            </button>
          )}

          {(item.status === 'paused' || item.status === 'failed') && (
            <button
              type="button"
              onClick={() => onResumeOrRetry(item)}
              className="inline-flex min-h-[44px] items-center gap-1.5 rounded border border-white/15 bg-white/5 px-3.5 py-2 text-xs font-medium text-white hover:bg-white/10 whitespace-nowrap"
            >
              <RefreshCw className="h-3.5 w-3.5" />
              {item.status === 'paused' ? 'Resume' : 'Retry'}
            </button>
          )}

          <button
            type="button"
            onClick={() => onDelete(item.assetId)}
            aria-label={`Delete ${displayTitle || item.title}`}
            className="inline-flex min-h-[44px] min-w-[44px] items-center justify-center rounded-full text-zinc-400 hover:text-[#e50914] hover:bg-white/10 whitespace-nowrap"
          >
            <Trash2 className="h-4 w-4" />
          </button>
        </div>
      </div>
    );
  };

  return (
    <section className="mx-auto max-w-[1440px] px-4 sm:px-6 lg:px-12 pt-4 pb-8 space-y-5">
      <div className="flex flex-col sm:flex-row sm:items-end justify-between gap-3 border-b border-white/[0.08] pb-4">
        <div>
          <h1 className="font-display text-2xl sm:text-3xl font-bold tracking-tight text-white">
            Downloads
          </h1>
          <p className="mt-1 text-xs sm:text-sm text-[#b3b3b3]">
            Stored privately inside CINEMA APK · Never expires until you delete.
          </p>
        </div>

        <div className="flex items-center gap-4 border-b border-white/[0.06] self-start">
          {([
            { id: 'all', label: 'All' },
            { id: 'active', label: 'Downloading' },
            { id: 'completed', label: 'Downloaded' },
          ] as const).map((tab) => (
            <button
              key={tab.id}
              type="button"
              onClick={() => setFilter(tab.id)}
              className={`min-h-[40px] px-1 text-xs font-semibold transition-colors whitespace-nowrap border-b-2 ${
                filter === tab.id
                  ? 'border-[#e50914] text-white'
                  : 'border-transparent text-[#b3b3b3] hover:text-white'
              }`}
            >
              {tab.label}
            </button>
          ))}
        </div>
      </div>

      {/* Netflix App Internal Storage Meter */}
      <div className="rounded-lg border border-white/[0.08] bg-[#181818] p-4 space-y-2.5">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <div className="flex items-center gap-2">
            <HardDrive className="h-4 w-4 text-[#e50914] shrink-0" aria-hidden="true" />
            <span className="text-sm font-semibold text-white">
              {quota.isNativeDevice ? 'Device App Storage' : 'In-App Storage'}
            </span>
          </div>
          <div className="flex flex-wrap items-center gap-3 text-[11px] font-mono tabular-nums text-[#b3b3b3]">
            <span className="inline-flex items-center gap-1.5">
              <span className="h-2 w-2 rounded-sm bg-[#e50914]" aria-hidden="true" />
              CINEMA: <strong className="text-white">{formatBytes(downloadedTotalBytes)}</strong>
            </span>
            {quota.supported && (
              <span>
                Free: <strong className="text-white">{formatBytes(freeBytes)}</strong>
              </span>
            )}
          </div>
        </div>

        <div className="h-2 w-full overflow-hidden rounded-full bg-[#2b2b30] flex">
          {cinemaPct > 0 && (
            <div className="h-full bg-[#e50914] transition-all" style={{ width: `${cinemaPct}%` }} />
          )}
          {otherPct > 0 && (
            <div className="h-full bg-zinc-500 transition-all" style={{ width: `${otherPct}%` }} />
          )}
        </div>
      </div>

      {/* Netflix Smart Downloads & Offline Audio/Quality Controls */}
      {(onToggleSmartDownloads || onChangeDownloadQuality || onChangeDownloadAudioMode) && (
        <div className="rounded-lg border border-white/[0.08] bg-[#181818] p-4 space-y-3.5">
          {onToggleSmartDownloads && (
            <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-3">
              <div className="flex items-start gap-3">
                <div className="flex h-9 w-9 shrink-0 items-center justify-center rounded-lg bg-[#e50914]/15 border border-[#e50914]/35 text-[#e50914]">
                  <Sparkles className="h-4 w-4" aria-hidden="true" />
                </div>
                <div>
                  <p className="text-sm font-semibold text-white">Smart Downloads</p>
                  <p className="text-xs text-[#b3b3b3]">
                    Deletes finished episodes and queues the next episode automatically{wifiOnlyDownloads ? ' on Wi-Fi' : ''}.
                  </p>
                </div>
              </div>

              <div className="flex flex-wrap items-center gap-3 shrink-0">
                {onToggleWifiOnly && (
                  <button
                    type="button"
                    role="switch"
                    aria-checked={wifiOnlyDownloads}
                    onClick={() => onToggleWifiOnly(!wifiOnlyDownloads)}
                    className={`inline-flex min-h-[38px] items-center gap-1.5 rounded-md border px-3 py-1.5 text-xs font-medium transition-colors ${
                      wifiOnlyDownloads
                        ? 'border-white/30 bg-white/10 text-white'
                        : 'border-white/10 bg-[#141414] text-zinc-400 hover:text-white'
                    }`}
                  >
                    <Wifi className="h-3.5 w-3.5" aria-hidden="true" />
                    Wi-Fi Only: {wifiOnlyDownloads ? 'On' : 'Off'}
                  </button>
                )}
                <button
                  type="button"
                  role="switch"
                  aria-checked={smartDownloads}
                  onClick={() => onToggleSmartDownloads(!smartDownloads)}
                  className={`min-h-[38px] rounded-md px-3.5 py-1.5 text-xs font-bold transition-colors ${
                    smartDownloads
                      ? 'bg-[#e50914] text-white hover:bg-[#f40612]'
                      : 'bg-white/10 text-zinc-300 hover:bg-white/20'
                  }`}
                >
                  {smartDownloads ? 'On' : 'Off'}
                </button>
              </div>
            </div>
          )}

          {(onChangeDownloadQuality || onChangeDownloadAudioMode) && (
            <div className="grid grid-cols-1 sm:grid-cols-2 gap-3 pt-3 border-t border-white/[0.06]">
              {onChangeDownloadQuality && (
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <span className="text-xs font-medium text-[#b3b3b3]">Download Quality</span>
                  <div className="inline-flex rounded-md border border-white/10 bg-[#141414] p-0.5">
                    {(
                      [
                        { id: 'standard', label: 'Standard (Fast 720p)' },
                        { id: 'high', label: 'High (1080p)' },
                      ] as const
                    ).map((opt) => (
                      <button
                        key={opt.id}
                        type="button"
                        onClick={() => onChangeDownloadQuality(opt.id)}
                        className={`min-h-[34px] rounded px-2.5 py-1 text-xs font-semibold transition-colors ${
                          downloadQuality === opt.id
                            ? 'bg-white text-black'
                            : 'text-zinc-300 hover:text-white'
                        }`}
                      >
                        {opt.label}
                      </button>
                    ))}
                  </div>
                </div>
              )}

              {onChangeDownloadAudioMode && (
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <span className="text-xs font-medium text-[#b3b3b3]">Offline Audio</span>
                  <div className="inline-flex rounded-md border border-white/10 bg-[#141414] p-0.5">
                    {(
                      [
                        { id: 'both', label: 'English + Hindi' },
                        { id: 'en', label: 'English' },
                        { id: 'hi', label: 'Hindi' },
                      ] as const
                    ).map((opt) => (
                      <button
                        key={opt.id}
                        type="button"
                        onClick={() => onChangeDownloadAudioMode(opt.id)}
                        className={`min-h-[34px] rounded px-2.5 py-1 text-xs font-semibold transition-colors ${
                          downloadAudioMode === opt.id
                            ? 'bg-white text-black'
                            : 'text-zinc-300 hover:text-white'
                        }`}
                      >
                        {opt.label}
                      </button>
                    ))}
                  </div>
                </div>
              )}
            </div>
          )}
        </div>
      )}

      {filtered.length === 0 ? (
        <div className="rounded-xl border border-white/[0.08] bg-[#181818] p-10 sm:p-12 text-center space-y-2">
          <p className="text-base font-semibold text-white">
            {filter === 'active'
              ? 'No active downloads'
              : filter === 'completed'
                ? 'No downloaded titles yet'
                : 'Movies and series you download appear here'}
          </p>
          <p className="text-xs sm:text-sm text-[#b3b3b3] max-w-md mx-auto">
            One-tap downloads stay privately inside CINEMA with audio tracks and subtitles ready offline.
          </p>
        </div>
      ) : (
        <div className="space-y-3">
          {/* Netflix Stacked Series Folders */}
          {groupedList.seriesGroups.map((group) => {
            const expanded = expandedSeries[group.key] ?? true;
            const completedCount = group.episodes.filter((e) => e.status === 'completed').length;
            return (
              <div
                key={group.key}
                className="overflow-hidden rounded-lg border border-white/[0.08] bg-[#181818]"
              >
                <button
                  type="button"
                  onClick={() => toggleSeriesGroup(group.key)}
                  aria-expanded={expanded}
                  className="w-full p-4 flex items-center justify-between gap-3 text-left hover:bg-white/[0.03] transition-colors min-h-[76px]"
                >
                  <div className="flex items-center gap-3.5 min-w-0">
                    {/* Netflix Multi-Episode Stacked Folder Thumbnail */}
                    <div className="relative h-14 w-24 shrink-0 mt-1">
                      <div className="absolute -top-1.5 left-2 right-2 h-full rounded bg-white/10" />
                      <div className="absolute -top-0.5 left-1 right-1 h-full rounded bg-white/20" />
                      {group.posterUrl ? (
                        <img
                          src={group.posterUrl}
                          alt={group.seriesTitle}
                          referrerPolicy="no-referrer"
                          className="relative h-full w-full rounded object-cover border border-white/15"
                        />
                      ) : (
                        <div className="relative h-full w-full rounded bg-zinc-900 border border-white/15" />
                      )}
                    </div>
                    <div className="min-w-0 space-y-1">
                      <h2 className="text-sm font-bold text-white truncate">{group.seriesTitle}</h2>
                      <p className="text-xs text-[#b3b3b3] tabular-nums">
                        {group.episodes.length} Episode{group.episodes.length === 1 ? '' : 's'}
                        {completedCount > 0 && completedCount < group.episodes.length
                          ? ` (${completedCount} saved)`
                          : ''}
                        {group.totalBytes > 0 ? ` · ${formatBytes(group.totalBytes)}` : ''}
                      </p>
                    </div>
                  </div>
                  {expanded ? (
                    <ChevronDown className="h-5 w-5 text-zinc-400 shrink-0" aria-hidden="true" />
                  ) : (
                    <ChevronRight className="h-5 w-5 text-zinc-400 shrink-0" aria-hidden="true" />
                  )}
                </button>

                {expanded && (
                  <div className="divide-y divide-white/[0.06] border-t border-white/[0.06]">
                    {group.episodes.map((ep) =>
                      renderSingleRow(ep, formatEpisodeRowTitle(ep, group.seriesTitle), true),
                    )}
                  </div>
                )}
              </div>
            );
          })}

          {/* Standalone Movie Downloads */}
          {groupedList.movies.length > 0 && (
            <div className="divide-y divide-white/[0.06] rounded-lg border border-white/[0.08] bg-[#181818]">
              {groupedList.movies.map((item) => renderSingleRow(item))}
            </div>
          )}
        </div>
      )}
    </section>
  );
};
