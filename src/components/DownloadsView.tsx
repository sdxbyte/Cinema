import React, { useEffect, useMemo, useState } from 'react';
import {
  CheckCircle2,
  ChevronDown,
  ChevronRight,
  HardDrive,
  Pause,
  Play,
  RefreshCw,
  Trash2,
} from 'lucide-react';
import { getLanguageLabel } from '../../services/metadata/src/language-utils.ts';
import {
  getStorageQuotaEstimate,
  type OfflineDownloadEntry,
} from '../lib/offline-downloads.ts';

interface DownloadsViewProps {
  entries: OfflineDownloadEntry[];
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

export const DownloadsView: React.FC<DownloadsViewProps> = ({
  entries,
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
  const usedPct =
    quota.supported && quota.quotaBytes > 0
      ? Math.min(100, Math.max(effectiveUsedBytes > 0 ? 1 : 0, Math.round((effectiveUsedBytes / quota.quotaBytes) * 100)))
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
    const sizeLabel = item.totalBytes > 0 ? formatBytes(item.totalBytes) : formatBytes(item.bytesDownloaded);

    return (
      <div
        key={item.assetId}
        className={`flex flex-col sm:flex-row sm:items-center justify-between gap-3.5 ${
          compact ? 'px-4 py-3 bg-[#141414]/60' : 'p-4 sm:p-5'
        }`}
      >
        <div className="flex items-center gap-3.5 min-w-0">
          {!compact && (
            <button
              type="button"
              disabled={item.status !== 'completed'}
              onClick={() => item.status === 'completed' && onPlayOffline(item)}
              aria-label={item.status === 'completed' ? `Play ${displayTitle || item.title}` : displayTitle || item.title}
              className="relative h-16 w-24 rounded-md overflow-hidden border border-white/10 bg-[#141414] shrink-0 group disabled:cursor-default"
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
                  <span className="flex h-8 w-8 items-center justify-center rounded-full border border-white/80 bg-black/60 text-white">
                    <Play className="h-3.5 w-3.5 fill-current ml-0.5" />
                  </span>
                </span>
              )}
            </button>
          )}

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
              {sizeLabel !== '0 B' && (
                <>
                  <span aria-hidden="true">·</span>
                  <span className="font-mono">{sizeLabel}</span>
                </>
              )}
            </div>

            {isActive && (
              <div className="pt-1 flex items-center gap-2 max-w-xs">
                <div className="h-1 flex-1 overflow-hidden rounded-full bg-white/15">
                  <div className="h-full bg-[#e50914] transition-all" style={{ width: `${Math.max(4, pct)}%` }} />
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

        <div className="flex items-center gap-2 shrink-0">
          {item.status === 'completed' && (
            <button
              type="button"
              onClick={() => onPlayOffline(item)}
              className="inline-flex min-h-[44px] items-center gap-1.5 rounded-md bg-white px-4 py-2 text-xs font-bold text-black hover:bg-white/90 whitespace-nowrap active:scale-95 transition-transform"
            >
              <Play className="h-3.5 w-3.5 fill-current" />
              Play Offline
            </button>
          )}

          {isActive && (
            <button
              type="button"
              onClick={() => onPause(item.assetId)}
              className="inline-flex min-h-[44px] items-center gap-1.5 rounded-md border border-white/15 bg-white/5 px-3.5 py-2 text-xs font-medium text-zinc-200 hover:bg-white/10 whitespace-nowrap"
            >
              <Pause className="h-3.5 w-3.5" />
              Pause
            </button>
          )}

          {(item.status === 'paused' || item.status === 'failed') && (
            <button
              type="button"
              onClick={() => onResumeOrRetry(item)}
              className="inline-flex min-h-[44px] items-center gap-1.5 rounded-md border border-white/15 bg-white/5 px-3.5 py-2 text-xs font-medium text-zinc-200 hover:bg-white/10 whitespace-nowrap"
            >
              <RefreshCw className="h-3.5 w-3.5" />
              {item.status === 'paused' ? 'Resume' : 'Retry'}
            </button>
          )}

          <button
            type="button"
            onClick={() => onDelete(item.assetId)}
            aria-label={`Delete ${displayTitle || item.title}`}
            className="inline-flex min-h-[44px] min-w-[44px] items-center justify-center rounded-md border border-white/15 bg-white/5 px-3 py-2 text-xs font-medium text-zinc-300 hover:text-[#e50914] hover:border-[#e50914]/40 whitespace-nowrap"
          >
            <Trash2 className="h-4 w-4" />
          </button>
        </div>
      </div>
    );
  };

  return (
    <section className="mx-auto max-w-[1440px] px-4 sm:px-6 lg:px-12 pt-5 space-y-5">
      <div className="flex flex-col sm:flex-row sm:items-end justify-between gap-3 border-b border-white/[0.08] pb-5">
        <div>
          <h1 className="font-display text-2xl sm:text-3xl font-bold tracking-tight text-white">Downloads</h1>
          <p className="mt-1 text-xs sm:text-sm text-[#b3b3b3]">
            Saved privately inside CINEMA until you delete them. Watch anytime offline with subtitles and audio.
          </p>
        </div>

        <div className="flex items-center gap-1 rounded-md bg-[#181818] p-1 border border-white/[0.08] self-start">
          {([
            { id: 'all', label: 'All' },
            { id: 'active', label: 'Downloading' },
            { id: 'completed', label: 'Downloaded' },
          ] as const).map((tab) => (
            <button
              key={tab.id}
              type="button"
              onClick={() => setFilter(tab.id)}
              className={`rounded px-3 min-h-[36px] text-xs font-medium transition-colors whitespace-nowrap ${
                filter === tab.id ? 'bg-white text-black font-semibold' : 'text-[#b3b3b3] hover:text-white'
              }`}
            >
              {tab.label}
            </button>
          ))}
        </div>
      </div>

      {/* Netflix App Internal Storage Meter */}
      <div className="rounded-lg border border-white/[0.08] bg-[#181818] p-4 sm:p-5 space-y-2.5">
        <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-2">
          <div className="flex items-center gap-2.5">
            <HardDrive className="h-4 w-4 text-[#e50914] shrink-0" aria-hidden="true" />
            <span className="text-sm font-semibold text-white">
              {quota.isNativeDevice ? 'App Internal Storage' : 'In-App Storage'}
            </span>
          </div>
          <p className="text-xs text-[#b3b3b3] font-mono tabular-nums">
            <span className="text-white font-semibold">{formatBytes(effectiveUsedBytes)}</span> used by CINEMA
            {quota.supported ? ` · ${formatBytes(freeBytes)} free` : ''}
          </p>
        </div>

        {quota.supported && (
          <div className="h-1.5 w-full overflow-hidden rounded-full bg-white/10">
            <div className="h-full bg-[#e50914] transition-all" style={{ width: `${usedPct}%` }} />
          </div>
        )}
      </div>

      {filtered.length === 0 ? (
        <div className="rounded-xl border border-white/[0.08] bg-[#181818] p-10 sm:p-12 text-center space-y-2">
          <p className="text-base font-semibold text-white">
            {filter === 'active'
              ? 'No active downloads'
              : filter === 'completed'
                ? 'No downloaded titles yet'
                : 'Movies and episodes you download appear here'}
          </p>
          <p className="text-xs sm:text-sm text-[#b3b3b3] max-w-md mx-auto">
            Downloads live privately inside the app with zero expiration and never clutter your phone or device folders.
          </p>
        </div>
      ) : (
        <div className="space-y-3">
          {/* Netflix Series Groups */}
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
                  className="w-full p-4 flex items-center justify-between gap-3 text-left hover:bg-white/[0.03] transition-colors min-h-[72px]"
                >
                  <div className="flex items-center gap-3.5 min-w-0">
                    <div className="relative h-14 w-20 shrink-0">
                      <div className="absolute -top-1 left-1 right-1 h-full rounded bg-white/15" />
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
                          ? ` (${completedCount} ready)`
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
