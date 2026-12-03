import React, { useEffect, useState } from 'react';
import { Download, HardDrive, Pause, Play, RefreshCw, Trash2 } from 'lucide-react';
import {
  exportOfflineToDevice,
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
  if (!bytes) return '0 B';
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  if (bytes < 1024 * 1024 * 1024) return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
  return `${(bytes / (1024 * 1024 * 1024)).toFixed(2)} GB`;
}

export const DownloadsView: React.FC<DownloadsViewProps> = ({
  entries,
  onPause,
  onResumeOrRetry,
  onDelete,
  onPlayOffline,
}) => {
  const [filter, setFilter] = useState<'all' | 'active' | 'completed' | 'failed'>('all');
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

  const filtered = entries.filter((item) => {
    if (filter === 'active') return ['downloading', 'queued', 'paused'].includes(item.status);
    if (filter === 'completed') return item.status === 'completed';
    if (filter === 'failed') return item.status === 'failed';
    return true;
  });

  const downloadedTotalBytes = entries
    .filter((e) => e.status === 'completed')
    .reduce((sum, e) => sum + (e.bytesDownloaded || e.totalBytes || 0), 0);

  const usedPct =
    quota.supported && quota.quotaBytes > 0 ? Math.min(100, Math.round((quota.usageBytes / quota.quotaBytes) * 100)) : 0;

  return (
    <section className="mx-auto max-w-[1440px] px-4 sm:px-6 lg:px-12 pt-6 space-y-6">
      <div className="flex flex-col sm:flex-row sm:items-end justify-between gap-4 border-b border-white/[0.08] pb-6">
        <div>
          <h1 className="font-display text-2xl sm:text-3xl font-bold tracking-tight text-white">Offline Downloads</h1>
          <p className="mt-1.5 text-sm text-[#b3b3b3]">
            Movies and episodes saved strictly on your mobile or computer storage for offline viewing.
          </p>
        </div>

        <div className="flex items-center gap-1 rounded-md bg-[#181818] p-1 border border-white/[0.08] self-start">
          {(['all', 'active', 'completed', 'failed'] as const).map((tab) => (
            <button
              key={tab}
              type="button"
              onClick={() => setFilter(tab)}
              className={`rounded px-3 py-1.5 text-xs font-medium capitalize transition-colors whitespace-nowrap ${
                filter === tab ? 'bg-white text-black font-semibold' : 'text-[#b3b3b3] hover:text-white'
              }`}
            >
              {tab}
            </button>
          ))}
        </div>
      </div>

      {/* Local Device Storage Meter */}
      <div className="rounded-lg border border-white/[0.08] bg-[#181818] p-5 flex flex-col sm:flex-row sm:items-center justify-between gap-4">
        <div className="flex items-center gap-3">
          <HardDrive className="h-5 w-5 text-zinc-400 shrink-0" aria-hidden="true" />
          <div>
            <p className="text-sm font-medium text-white">
              {quota.isNativeDevice ? 'Mobile Device Storage' : 'Device Storage (Local Computer / Phone)'}
            </p>
            <p className="text-xs text-[#b3b3b3] font-mono tabular-nums mt-0.5">
              {quota.supported
                ? `${formatBytes(downloadedTotalBytes)} saved by CINEMA · ${formatBytes(Math.max(0, quota.quotaBytes - quota.usageBytes))} free on device`
                : `${formatBytes(downloadedTotalBytes)} saved locally on this device`}
            </p>
          </div>
        </div>
        {quota.supported && (
          <div className="w-full sm:w-56 space-y-1">
            <div className="h-2 w-full overflow-hidden rounded-full bg-white/10">
              <div className="h-full bg-[#e50914]" style={{ width: `${usedPct}%` }} />
            </div>
            <p className="text-right text-xs font-mono text-zinc-500 tabular-nums">
              {formatBytes(quota.usageBytes)} / {formatBytes(quota.quotaBytes)} ({usedPct}%)
            </p>
          </div>
        )}
      </div>

      {filtered.length === 0 ? (
        <div className="rounded-xl border border-white/[0.08] bg-[#181818] p-12 text-center">
          <p className="text-base font-medium text-white">No offline items in this view</p>
          <p className="mt-1.5 text-sm text-[#b3b3b3]">
            Select any downloadable movie or episode to save it directly onto your device storage for offline playback.
          </p>
        </div>
      ) : (
        <div className="divide-y divide-white/[0.06] rounded-lg border border-white/[0.08] bg-[#181818]">
          {filtered.map((item) => {
            const pct =
              item.totalBytes > 0 ? Math.min(100, Math.round((item.bytesDownloaded / item.totalBytes) * 100)) : 0;
            return (
              <div key={item.assetId} className="p-4 sm:p-5 flex flex-col sm:flex-row sm:items-center justify-between gap-4">
                <div className="flex items-center gap-4 min-w-0">
                  {item.posterUrl && (
                    <img
                      src={item.posterUrl}
                      alt={item.title}
                      referrerPolicy="no-referrer"
                      className="h-16 w-12 rounded object-cover border border-white/10 shrink-0"
                    />
                  )}
                  <div className="min-w-0 space-y-1">
                    <h3 className="text-sm font-semibold text-white truncate">{item.title}</h3>
                    <div className="flex flex-wrap items-center gap-2 text-xs text-[#b3b3b3] font-mono tabular-nums">
                      <span className="capitalize text-zinc-200">{item.status}</span>
                      <span aria-hidden="true">·</span>
                      <span>{item.quality}</span>
                      <span aria-hidden="true">·</span>
                      <span>
                        {formatBytes(item.bytesDownloaded)}
                        {item.totalBytes > 0 ? ` / ${formatBytes(item.totalBytes)} (${pct}%)` : ''}
                      </span>
                      {item.status === 'downloading' && item.speedBytesPerSec > 0 && (
                        <>
                          <span aria-hidden="true">·</span>
                          <span>{formatBytes(item.speedBytesPerSec)}/s</span>
                        </>
                      )}
                      {item.etaSeconds !== null && item.status === 'downloading' && (
                        <>
                          <span aria-hidden="true">·</span>
                          <span>{item.etaSeconds}s left</span>
                        </>
                      )}
                    </div>
                    {item.status === 'downloading' && (
                      <div className="h-1.5 w-full max-w-xs overflow-hidden rounded-full bg-white/10">
                        <div className="h-full bg-[#e50914] transition-all" style={{ width: `${pct}%` }} />
                      </div>
                    )}
                    {item.errorMessage && <p className="text-xs text-[#e50914]">{item.errorMessage}</p>}
                  </div>
                </div>

                <div className="flex flex-wrap items-center gap-2 shrink-0">
                  {item.status === 'completed' && (
                    <>
                      <button
                        type="button"
                        onClick={() => onPlayOffline(item)}
                        className="inline-flex min-h-[40px] items-center gap-1.5 rounded-md bg-emerald-600 px-3.5 py-2 text-xs font-semibold text-white hover:bg-emerald-500 whitespace-nowrap"
                      >
                        <Play className="h-3.5 w-3.5 fill-current" />
                        Play Offline
                      </button>

                      {item.storageBackend !== 'android_media3' && (
                        <button
                          type="button"
                          onClick={() => exportOfflineToDevice(item.assetId)}
                          className="inline-flex min-h-[40px] items-center gap-1.5 rounded-md border border-white/15 bg-white/5 px-3 py-2 text-xs font-medium text-zinc-200 hover:bg-white/10 whitespace-nowrap"
                        >
                          <Download className="h-3.5 w-3.5" />
                          Save File
                        </button>
                      )}
                    </>
                  )}

                  {item.status === 'downloading' && (
                    <button
                      type="button"
                      onClick={() => onPause(item.assetId)}
                      className="inline-flex min-h-[40px] items-center gap-1.5 rounded-md border border-white/15 bg-white/5 px-3 py-2 text-xs font-medium text-zinc-200 hover:bg-white/10 whitespace-nowrap"
                    >
                      <Pause className="h-3.5 w-3.5" />
                      Pause
                    </button>
                  )}

                  {(item.status === 'paused' || item.status === 'failed') && (
                    <button
                      type="button"
                      onClick={() => onResumeOrRetry(item)}
                      className="inline-flex min-h-[40px] items-center gap-1.5 rounded-md border border-white/15 bg-white/5 px-3 py-2 text-xs font-medium text-zinc-200 hover:bg-white/10 whitespace-nowrap"
                    >
                      <RefreshCw className="h-3.5 w-3.5" />
                      {item.status === 'paused' ? 'Resume' : 'Retry'}
                    </button>
                  )}

                  <button
                    type="button"
                    onClick={() => onDelete(item.assetId)}
                    aria-label={`Delete ${item.title}`}
                    className="inline-flex min-h-[40px] items-center gap-1.5 rounded-md border border-white/15 bg-white/5 px-3 py-2 text-xs font-medium text-zinc-300 hover:text-[#e50914] hover:border-[#e50914]/40 whitespace-nowrap"
                  >
                    <Trash2 className="h-3.5 w-3.5" />
                    Delete
                  </button>
                </div>
              </div>
            );
          })}
        </div>
      )}
    </section>
  );
};
