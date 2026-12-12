import React, { useEffect, useRef, useState } from 'react';
import {
  Check,
  CheckCircle2,
  Download,
  ExternalLink,
  HardDrive,
  Plus,
  RefreshCw,
  Share2,
  ShieldCheck,
  Smartphone,
  Trash2,
  Upload,
  User,
  Users,
} from 'lucide-react';
import {
  getNativeMedia3Bridge,
  type GitHubUpdateCheck,
  type GitHubUpdateProgress,
} from '../../packages/playback/src/native-bridge.ts';
import type {
  SchemaMigrationRecord,
  ScrapeSourceHealth,
  UserPreferences,
} from '../../packages/shared/src/types.ts';
import { getLanguageLabel } from '../../services/metadata/src/language-utils.ts';
import { cinemaApi, isStagedVersionReady } from '../lib/api.ts';
import type { HouseholdProfile } from '../lib/profiles.ts';
import { exportCinemaLibraryBackup, restoreCinemaLibraryBackup } from '../lib/recommendations.ts';
import { getPublicShareOrigin } from '../lib/routing.ts';

interface ProfileViewProps {
  preferences: UserPreferences;
  watchlistCount: number;
  favoritesCount: number;
  downloadsCount: number;
  watchedCount: number;
  catalogCounts: { movies: number; series: number };
  scraping: boolean;
  profiles?: HouseholdProfile[];
  activeProfile?: HouseholdProfile;
  onSelectProfile?: (profileId: string) => void;
  onCreateProfile?: (name: string, isKids: boolean) => void;
  onToggleProfileKids?: (profileId: string) => void;
  onDeleteProfile?: (profileId: string) => void;
  onUpdatePreferences: (patch: Partial<Omit<UserPreferences, 'userId'>>) => void;
  onSyncCatalog: () => void;
  onOpenDownloads: () => void;
  onOpenMyList: () => void;
  onBackupRestored: () => void;
}

const LANGUAGE_CHOICES = ['en', 'hi'];
const SUBTITLE_CHOICES = ['off', 'en', 'hi'];
const QUALITY_CHOICES = [
  { value: 'auto', label: 'Auto (Best)' },
  { value: '1080p', label: '1080p Full HD' },
  { value: '720p', label: '720p HD' },
];

function formatBytesShort(bytes: number): string {
  if (!bytes || bytes <= 0) return '';
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(0)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

export const ProfileView: React.FC<ProfileViewProps> = ({
  preferences,
  watchlistCount,
  favoritesCount,
  downloadsCount,
  watchedCount,
  catalogCounts,
  scraping,
  profiles = [],
  activeProfile,
  onSelectProfile,
  onCreateProfile,
  onToggleProfileKids,
  onDeleteProfile,
  onUpdatePreferences,
  onSyncCatalog,
  onOpenDownloads,
  onOpenMyList,
  onBackupRestored,
}) => {
  const nativeBridge = getNativeMedia3Bridge();
  const fileInputRef = useRef<HTMLInputElement>(null);
  const autoInstallOnReadyRef = useRef(false);

  const [appVersion, setAppVersion] = useState<{
    versionName: string;
    versionCode: number;
    otaActive?: boolean;
  }>({
    versionName: '1.0.0',
    versionCode: 1,
  });
  const [checkingUpdate, setCheckingUpdate] = useState(false);
  const [installingApk, setInstallingApk] = useState(false);
  const [updateCheck, setUpdateCheck] = useState<GitHubUpdateCheck | null>(null);
  const [updateProgress, setUpdateProgress] = useState<GitHubUpdateProgress | null>(null);
  const [updateError, setUpdateError] = useState<string | null>(null);
  const [backupNotice, setBackupNotice] = useState<string | null>(null);
  const [newProfileName, setNewProfileName] = useState('');
  const [newProfileKids, setNewProfileKids] = useState(false);

  const [scraperStatus, setScraperStatus] = useState<{
    scheduledIntervalMinutes: number;
    lastRunAt: string | null;
    sources: ScrapeSourceHealth[];
    migrations: SchemaMigrationRecord[];
  } | null>(null);
  const [showSources, setShowSources] = useState(false);

  useEffect(() => {
    if (nativeBridge) {
      nativeBridge
        .getAppVersion()
        .then((info) =>
          setAppVersion({
            versionName: info.versionName,
            versionCode: info.versionCode,
            otaActive: Boolean(info.otaActive),
          }),
        )
        .catch(() => {});
      nativeBridge
        .getGitHubUpdateProgress()
        .then((prog) => {
          if (prog.status !== 'idle') setUpdateProgress(prog);
        })
        .catch(() => {});
    }
    cinemaApi.getScraperStatus().then((st) => {
      if (st) {
        setScraperStatus({
          scheduledIntervalMinutes: st.scheduledIntervalMinutes,
          lastRunAt: st.lastRunAt,
          sources: st.sources,
          migrations: st.migrations,
        });
      }
    });
  }, [nativeBridge, scraping]);

  useEffect(() => {
    const onInstallResult = (ev: Event) => {
      const detail = (ev as CustomEvent<{ ok?: boolean; message?: string }>).detail;
      if (detail && detail.ok === false && detail.message) {
        setUpdateError(detail.message);
      }
    };
    const onAppResume = () => {
      if (!nativeBridge) return;
      nativeBridge
        .getGitHubUpdateProgress()
        .then((prog) => {
          if (prog.status !== 'idle') setUpdateProgress(prog);
        })
        .catch(() => {});
    };
    window.addEventListener('cinema:install-result', onInstallResult);
    window.addEventListener('cinema:app-resume', onAppResume);
    return () => {
      window.removeEventListener('cinema:install-result', onInstallResult);
      window.removeEventListener('cinema:app-resume', onAppResume);
    };
  }, [nativeBridge]);

  const handleCheckUpdates = async () => {
    setCheckingUpdate(true);
    setUpdateError(null);
    try {
      if (nativeBridge) {
        const res = await nativeBridge.checkGitHubUpdate();
        setUpdateCheck(res);
      } else {
        const res = await cinemaApi.checkPublicGitHubRelease(appVersion.versionName);
        setUpdateCheck(res);
      }
    } catch (err) {
      setUpdateError(err instanceof Error ? err.message : 'Unable to check GitHub updates.');
    } finally {
      setCheckingUpdate(false);
    }
  };

  const handleInstallApk = async () => {
    if (!nativeBridge || installingApk) return;
    setUpdateError(null);
    setInstallingApk(true);
    try {
      const res = await nativeBridge.installGitHubUpdate();
      if (res.started) {
        setBackupNotice(
          'Android installer opened. If no prompt appeared on your device, tap Open APK in Browser below.',
        );
      } else if (res.reason === 'permission_required') {
        setBackupNotice(
          'Allow "Install unknown apps" for CINEMA in Android Settings, then return to install automatically.',
        );
      } else if (res.reason === 'no_apk_downloaded') {
        setUpdateError('No downloaded APK found. Tap Download & Install APK to fetch from GitHub.');
      } else {
        setUpdateError(`Installer did not launch (${res.reason || 'unknown'}). Use Open APK in Browser below.`);
      }
    } catch (err) {
      setUpdateError(err instanceof Error ? err.message : 'APK installation could not be launched.');
    } finally {
      setInstallingApk(false);
    }
  };

  useEffect(() => {
    if (!nativeBridge) return;
    if (!updateProgress || (updateProgress.status !== 'downloading' && updateProgress.status !== 'verifying')) {
      return;
    }
    const timer = window.setInterval(() => {
      nativeBridge
        .getGitHubUpdateProgress()
        .then((prog) => {
          setUpdateProgress(prog);
          if (prog.status === 'ready' && autoInstallOnReadyRef.current) {
            autoInstallOnReadyRef.current = false;
            void handleInstallApk();
          } else if (prog.status === 'failed') {
            autoInstallOnReadyRef.current = false;
          }
        })
        .catch(() => {});
    }, 350);
    return () => window.clearInterval(timer);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [nativeBridge, updateProgress]);

  const handleDownloadApk = async (forceApk = false) => {
    if (!nativeBridge) return;
    setUpdateError(null);
    try {
      if (!forceApk && updateCheck?.updateKind === 'ota_web' && updateCheck.webBundleDownloadUrl) {
        autoInstallOnReadyRef.current = false;
        await nativeBridge.downloadOtaWebBundle({
          webBundleDownloadUrl: updateCheck.webBundleDownloadUrl,
          expectedSha256: updateCheck.webBundleSha256 || null,
          targetVersion: updateCheck.latestVersion,
          expectedSizeBytes: updateCheck.webBundleSizeBytes || 0,
        });
        setUpdateProgress({
          status: 'downloading',
          bytesDownloaded: 0,
          totalBytes: updateCheck.webBundleSizeBytes || 0,
          percent: 0,
          updateKind: 'ota_web',
        });
        return;
      }
      if (!updateCheck?.apkDownloadUrl) return;
      autoInstallOnReadyRef.current = true;
      await nativeBridge.downloadGitHubUpdate({
        apkDownloadUrl: updateCheck.apkDownloadUrl,
        expectedSha256: updateCheck.expectedSha256 || null,
        targetVersion: updateCheck.latestVersion,
        expectedSizeBytes: updateCheck.apkSizeBytes || 0,
      });
      setUpdateProgress({
        status: 'downloading',
        bytesDownloaded: 0,
        totalBytes: updateCheck.apkSizeBytes || 0,
        percent: 0,
        updateKind: 'apk',
      });
    } catch (err) {
      autoInstallOnReadyRef.current = false;
      setUpdateError(err instanceof Error ? err.message : 'Failed to start update download.');
    }
  };

  const handleApplyOtaUpdate = async () => {
    if (!nativeBridge) return;
    setUpdateError(null);
    try {
      await nativeBridge.applyOtaUpdate();
    } catch (err) {
      setUpdateError(err instanceof Error ? err.message : 'Unable to reload into live update.');
    }
  };

  const handleExportBackup = () => {
    try {
      const payload = exportCinemaLibraryBackup();
      const blob = new Blob([JSON.stringify(payload, null, 2)], { type: 'application/json' });
      const url = URL.createObjectURL(blob);
      const a = document.createElement('a');
      a.href = url;
      a.download = `cinema-library-backup-${new Date().toISOString().slice(0, 10)}.json`;
      document.body.appendChild(a);
      a.click();
      document.body.removeChild(a);
      URL.revokeObjectURL(url);
      setBackupNotice('Exported My List, Favorites, Watch Progress, and Playback Preferences.');
    } catch {
      setBackupNotice('Unable to export library backup on this device.');
    }
  };

  const handleImportBackup = async (e: React.ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files?.[0];
    e.target.value = '';
    if (!file) return;
    try {
      const text = await file.text();
      const res = restoreCinemaLibraryBackup(text);
      setBackupNotice(`Restored ${res.restoredItems} library records and saved preferences.`);
      onBackupRestored();
    } catch (err) {
      setBackupNotice(err instanceof Error ? err.message : 'Invalid CINEMA backup JSON file.');
    }
  };

  return (
    <section className="mx-auto max-w-[1440px] px-4 sm:px-6 lg:px-12 pt-5 pb-10 space-y-6">
      {/* Netflix-Inspired Profile Banner */}
      <div className="rounded-xl border border-white/[0.08] bg-[#181818] p-5 sm:p-6 flex flex-col sm:flex-row sm:items-center justify-between gap-4">
        <div className="flex items-center gap-4">
          <div className="flex h-14 w-14 shrink-0 items-center justify-center rounded-lg bg-gradient-to-br from-[#e50914] to-[#831010] shadow-lg">
            <User className="h-7 w-7 text-white" aria-hidden="true" />
          </div>
          <div>
            <h1 className="font-display text-xl sm:text-2xl font-bold tracking-tight text-white">
              CINEMA Viewer
            </h1>
            <p className="text-xs text-[#b3b3b3] mt-0.5 tabular-nums">
              {nativeBridge ? 'Android Native App' : 'Web & PWA'} · v{appVersion.versionName}
              {nativeBridge ? ` (${appVersion.versionCode})` : ''}
              {appVersion.otaActive ? ' · Live OTA' : ''} · {catalogCounts.movies} Movies · {catalogCounts.series} Series
            </p>
          </div>
        </div>

        <div className="flex flex-wrap items-center gap-2">
          <button
            type="button"
            onClick={onOpenMyList}
            className="min-h-[42px] rounded-md border border-white/15 bg-white/5 px-3.5 py-2 text-xs font-medium text-white hover:bg-white/10 tabular-nums"
          >
            My List ({watchlistCount + favoritesCount})
          </button>
          <button
            type="button"
            onClick={onOpenDownloads}
            className="min-h-[42px] rounded-md border border-white/15 bg-white/5 px-3.5 py-2 text-xs font-medium text-white hover:bg-white/10 tabular-nums"
          >
            Downloads ({downloadsCount})
          </button>
          <button
            type="button"
            onClick={async () => {
              const url = getPublicShareOrigin();
              try {
                if (typeof navigator !== 'undefined' && navigator.share) {
                  await navigator.share({
                    title: 'CINEMA — Movies & Series',
                    text: 'Watch movies and series on CINEMA',
                    url,
                  });
                  return;
                }
                if (typeof navigator !== 'undefined' && navigator.clipboard) {
                  await navigator.clipboard.writeText(url);
                  setBackupNotice(`Website link copied: ${url}`);
                  return;
                }
              } catch {
                // Ignore cancelled share sheet
              }
              setBackupNotice(`Website link: ${url}`);
            }}
            className="inline-flex min-h-[42px] items-center gap-1.5 rounded-md border border-white/15 bg-white/5 px-3.5 py-2 text-xs font-medium text-white hover:bg-white/10"
          >
            <Share2 className="h-3.5 w-3.5" aria-hidden="true" />
            Share Link
          </button>
          <span className="text-xs text-[#b3b3b3] px-2 tabular-nums">{watchedCount} Watched</span>
        </div>
      </div>

      {backupNotice && (
        <div
          role="status"
          className="flex items-center justify-between gap-3 rounded-lg border border-white/15 bg-[#181818] px-4 py-3 text-xs text-zinc-200"
        >
          <span>{backupNotice}</span>
          <button type="button" onClick={() => setBackupNotice(null)} className="text-[#b3b3b3] hover:text-white">
            Dismiss
          </button>
        </div>
      )}

      {profiles.length > 0 && activeProfile && onSelectProfile && (
        <div className="rounded-xl border border-white/[0.08] bg-[#181818] p-5 space-y-4">
          <div className="flex flex-wrap items-center justify-between gap-3">
            <div className="flex items-center gap-2.5">
              <Users className="h-5 w-5 text-[#e50914]" aria-hidden="true" />
              <div>
                <h2 className="font-display text-base font-bold text-white">Household Profiles</h2>
                <p className="text-xs text-[#b3b3b3]">
                  Separate Watchlist, Continue Watching, and optional Kids Mode filtering per viewer.
                </p>
              </div>
            </div>
            {activeProfile.isKids && (
              <span className="rounded-md bg-blue-500/20 border border-blue-400/30 px-2.5 py-1 text-[11px] font-semibold text-blue-300">
                Kids Mode Active
              </span>
            )}
          </div>

          <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-3 gap-2.5">
            {profiles.map((prof) => {
              const isActive = prof.id === activeProfile.id;
              return (
                <div
                  key={prof.id}
                  className={`flex items-center justify-between gap-2 rounded-lg border px-3 py-2.5 transition-colors ${
                    isActive
                      ? 'border-white/50 bg-white/10'
                      : 'border-white/[0.08] bg-[#141414] hover:border-white/25'
                  }`}
                >
                  <button
                    type="button"
                    onClick={() => onSelectProfile(prof.id)}
                    className="flex min-w-0 flex-1 items-center gap-2.5 text-left"
                  >
                    <span
                      className="flex h-8 w-8 shrink-0 items-center justify-center rounded-md text-xs font-bold text-white"
                      style={{ backgroundColor: prof.color }}
                    >
                      {prof.name.slice(0, 1).toUpperCase()}
                    </span>
                    <div className="min-w-0">
                      <p className="text-xs font-semibold text-white truncate flex items-center gap-1.5">
                        {prof.name}
                        {isActive && <Check className="h-3.5 w-3.5 text-emerald-400 shrink-0" />}
                      </p>
                      <p className="text-[11px] text-[#b3b3b3]">
                        {prof.isKids ? 'Kids Safe Filter' : 'All Titles'}
                      </p>
                    </div>
                  </button>
                  <div className="flex items-center gap-1 shrink-0">
                    {onToggleProfileKids && (
                      <button
                        type="button"
                        onClick={() => onToggleProfileKids(prof.id)}
                        className={`rounded px-2 py-1 text-[10px] font-semibold transition-colors ${
                          prof.isKids
                            ? 'bg-blue-500/25 text-blue-200 hover:bg-blue-500/35'
                            : 'bg-white/5 text-zinc-400 hover:text-white'
                        }`}
                      >
                        Kids
                      </button>
                    )}
                    {onDeleteProfile && prof.id !== 'primary' && (
                      <button
                        type="button"
                        onClick={() => onDeleteProfile(prof.id)}
                        aria-label={`Delete ${prof.name} profile`}
                        className="rounded p-1.5 text-zinc-400 hover:text-[#e50914]"
                      >
                        <Trash2 className="h-3.5 w-3.5" />
                      </button>
                    )}
                  </div>
                </div>
              );
            })}
          </div>

          {onCreateProfile && (
            <form
              onSubmit={(e) => {
                e.preventDefault();
                if (!newProfileName.trim()) return;
                onCreateProfile(newProfileName.trim(), newProfileKids);
                setNewProfileName('');
                setNewProfileKids(false);
              }}
              className="flex flex-wrap items-center gap-2 pt-1 border-t border-white/[0.06]"
            >
              <input
                type="text"
                value={newProfileName}
                onChange={(e) => setNewProfileName(e.target.value)}
                placeholder="New profile name (e.g. Family)"
                maxLength={24}
                className="min-h-[38px] flex-1 min-w-[180px] rounded-md border border-white/15 bg-[#141414] px-3 text-xs text-white placeholder:text-zinc-500"
              />
              <label className="inline-flex items-center gap-1.5 text-xs text-zinc-300 px-2 cursor-pointer">
                <input
                  type="checkbox"
                  checked={newProfileKids}
                  onChange={(e) => setNewProfileKids(e.target.checked)}
                  className="h-3.5 w-3.5 accent-[#e50914]"
                />
                Kids Mode
              </label>
              <button
                type="submit"
                disabled={!newProfileName.trim()}
                className="inline-flex min-h-[38px] items-center gap-1 rounded-md bg-white px-3.5 py-1.5 text-xs font-bold text-black hover:bg-white/90 disabled:opacity-40"
              >
                <Plus className="h-3.5 w-3.5" />
                Add Profile
              </button>
            </form>
          )}
        </div>
      )}

      <div className="grid grid-cols-1 lg:grid-cols-2 gap-5">
        {/* 1. GitHub Releases App Updater */}
        <div className="rounded-xl border border-white/[0.08] bg-[#181818] p-5 space-y-4">
          <div className="flex items-center justify-between gap-3">
            <div className="flex items-center gap-2.5">
              <Smartphone className="h-5 w-5 text-[#e50914]" aria-hidden="true" />
              <div>
                <h2 className="font-display text-base font-bold text-white">App Updates</h2>
                <p className="text-xs text-[#b3b3b3]">
                  Reloads new pushes automatically inside the same APK (no re-download needed)
                </p>
              </div>
            </div>
            <button
              type="button"
              disabled={checkingUpdate}
              onClick={handleCheckUpdates}
              className="inline-flex min-h-[42px] items-center gap-1.5 rounded-md bg-white px-4 py-2 text-xs font-bold text-black hover:bg-white/90 disabled:opacity-50 whitespace-nowrap"
            >
              <RefreshCw className={`h-3.5 w-3.5 ${checkingUpdate ? 'animate-spin' : ''}`} />
              {checkingUpdate ? 'Checking...' : 'Check for Updates'}
            </button>
          </div>

          {updateError && <p className="text-xs text-[#e50914]">{updateError}</p>}

          {nativeBridge && !updateCheck && updateProgress?.status === 'ready' && (
            <div className="rounded-lg border border-emerald-500/30 bg-emerald-500/10 p-4 flex flex-wrap items-center justify-between gap-3">
              <div className="space-y-0.5">
                <p className="text-xs font-bold text-emerald-300 tabular-nums">
                  Verified Update Ready{updateProgress.readyVersion ? ` (v${updateProgress.readyVersion})` : ''}
                </p>
                <p className="text-[11px] text-zinc-300">
                  Signature and SHA-256 verified on device. Ready to install cleanly.
                </p>
              </div>
              <div className="flex flex-wrap items-center gap-2">
                <button
                  type="button"
                  disabled={installingApk}
                  onClick={handleInstallApk}
                  className="inline-flex min-h-[42px] items-center gap-1.5 rounded-md bg-emerald-500 px-4 py-2 text-xs font-bold text-black hover:bg-emerald-400 disabled:opacity-60"
                >
                  <ShieldCheck className="h-4 w-4" />
                  {installingApk ? 'Opening Installer...' : 'Install Verified Update'}
                </button>
                <a
                  href="https://github.com/sdxbyte/Cinema/releases/latest/download/cinema-universal.apk"
                  target="_blank"
                  rel="noopener noreferrer"
                  className="inline-flex min-h-[42px] items-center gap-1.5 rounded-md border border-white/15 bg-white/5 px-3 py-2 text-xs font-medium text-zinc-200 hover:bg-white/10"
                >
                  <ExternalLink className="h-3.5 w-3.5" />
                  Open APK in Browser
                </a>
              </div>
            </div>
          )}

          {updateCheck && (
            <div className="rounded-lg border border-white/10 bg-[#141414] p-4 space-y-3">
              <div className="flex flex-wrap items-center justify-between gap-2">
                <div className="flex items-center gap-2">
                  {updateCheck.updateAvailable ? (
                    <span className="text-xs font-bold text-[#e50914] tabular-nums">
                      Update Available: v{updateCheck.latestVersion}
                    </span>
                  ) : (
                    <span className="inline-flex items-center gap-1.5 text-xs font-semibold text-emerald-400 tabular-nums">
                      <CheckCircle2 className="h-4 w-4" />
                      Up to date (v{updateCheck.latestVersion})
                    </span>
                  )}
                </div>
                {updateCheck.updateKind === 'ota_web' && (updateCheck.webBundleSizeBytes || 0) > 0 ? (
                  <span className="text-[11px] font-mono text-[#b3b3b3] tabular-nums">
                    Live Update · {formatBytesShort(updateCheck.webBundleSizeBytes || 0)}
                  </span>
                ) : (
                  updateCheck.apkSizeBytes > 0 && (
                    <span className="text-[11px] font-mono text-[#b3b3b3] tabular-nums">
                      {formatBytesShort(updateCheck.apkSizeBytes)}
                    </span>
                  )
                )}
              </div>

              {updateCheck.releaseNotes && (
                <p className="text-xs text-zinc-300 line-clamp-3 leading-relaxed whitespace-pre-line">
                  {updateCheck.releaseNotes}
                </p>
              )}

              {nativeBridge && updateProgress && (updateProgress.status === 'downloading' || updateProgress.status === 'verifying') && (
                <div className="space-y-1.5">
                  <div className="flex items-center justify-between text-xs text-zinc-200 tabular-nums">
                    <span>
                      {updateProgress.status === 'verifying'
                        ? 'Verifying SHA-256 checksum...'
                        : updateProgress.updateKind === 'ota_web'
                          ? `Syncing live update ${updateProgress.percent}%`
                          : `Downloading APK ${updateProgress.percent}%`}
                    </span>
                    <span className="font-mono text-[#b3b3b3]">
                      {formatBytesShort(updateProgress.bytesDownloaded)}
                    </span>
                  </div>
                  <div className="h-1.5 w-full overflow-hidden rounded-full bg-white/15">
                    <div
                      className="h-full bg-[#e50914] transition-all"
                      style={{ width: `${Math.max(5, updateProgress.percent)}%` }}
                    />
                  </div>
                </div>
              )}

              {updateProgress?.errorMessage && (
                <p className="text-xs text-[#e50914]">{updateProgress.errorMessage}</p>
              )}

              {updateProgress?.status === 'ready' && updateProgress.signatureMismatch && (
                <p className="text-xs text-amber-300 bg-amber-500/10 border border-amber-500/30 rounded-lg px-3 py-2">
                  This GitHub APK uses a different signing key than your older install. Tap Install; if Android says app not installed, uninstall the older build once and install this APK.
                </p>
              )}

              <div className="flex flex-wrap items-center gap-2.5 pt-1">
                {nativeBridge ? (() => {
                  const isReadyForLatest =
                    updateProgress?.status === 'ready' &&
                    isStagedVersionReady(updateProgress.readyVersion, updateCheck.latestVersion);
                  const isOtaReadyForLatest =
                    updateProgress?.status === 'ota_ready' &&
                    isStagedVersionReady(updateProgress.readyVersion, updateCheck.latestVersion);
                  const isBusy =
                    updateProgress?.status === 'downloading' || updateProgress?.status === 'verifying';

                  return (
                    <>
                      {isOtaReadyForLatest && (
                        <button
                          type="button"
                          onClick={handleApplyOtaUpdate}
                          className="inline-flex min-h-[42px] items-center gap-1.5 rounded-md bg-emerald-500 px-4 py-2 text-xs font-bold text-black hover:bg-emerald-400"
                        >
                          <RefreshCw className="h-4 w-4" />
                          Reload to v{updateCheck.latestVersion}
                        </button>
                      )}
                      {isReadyForLatest && (
                        <>
                          <button
                            type="button"
                            disabled={installingApk}
                            onClick={handleInstallApk}
                            className="inline-flex min-h-[42px] items-center gap-1.5 rounded-md bg-emerald-500 px-4 py-2 text-xs font-bold text-black hover:bg-emerald-400 disabled:opacity-60"
                          >
                            <ShieldCheck className="h-4 w-4" />
                            {installingApk ? 'Opening Installer...' : 'Install Verified APK'}
                          </button>
                          {updateCheck.apkDownloadUrl && (
                            <a
                              href={updateCheck.apkDownloadUrl}
                              target="_blank"
                              rel="noopener noreferrer"
                              className="inline-flex min-h-[42px] items-center gap-1.5 rounded-md border border-white/15 bg-white/5 px-3.5 py-2 text-xs font-medium text-zinc-200 hover:bg-white/10"
                            >
                              <ExternalLink className="h-3.5 w-3.5" />
                              Open APK in Browser
                            </a>
                          )}
                        </>
                      )}
                      {updateCheck.updateAvailable &&
                        updateCheck.updateKind === 'ota_web' &&
                        updateCheck.webBundleDownloadUrl &&
                        !isOtaReadyForLatest && (
                          <button
                            type="button"
                            disabled={isBusy}
                            onClick={() => handleDownloadApk(false)}
                            className="inline-flex min-h-[42px] items-center gap-1.5 rounded-md bg-[#e50914] px-4 py-2 text-xs font-bold text-white hover:bg-[#f40612] disabled:opacity-50"
                          >
                            <Download className="h-4 w-4" />
                            Sync & Reload Update
                          </button>
                        )}
                      {updateCheck.updateAvailable &&
                        updateCheck.apkDownloadUrl &&
                        !isReadyForLatest && (
                          <button
                            type="button"
                            disabled={isBusy}
                            onClick={() => handleDownloadApk(true)}
                            className={`inline-flex min-h-[42px] items-center gap-1.5 rounded-md px-4 py-2 text-xs font-bold disabled:opacity-50 ${
                              updateCheck.updateKind === 'ota_web'
                                ? 'border border-white/15 bg-white/10 text-white hover:bg-white/20'
                                : 'bg-[#e50914] text-white hover:bg-[#f40612]'
                            }`}
                          >
                            <Download className="h-4 w-4" />
                            {updateProgress?.status === 'failed'
                              ? 'Retry APK Download'
                              : 'Download & Install APK'}
                          </button>
                        )}
                    </>
                  );
                })() : (
                  updateCheck.apkDownloadUrl && (
                    <a
                      href={updateCheck.apkDownloadUrl}
                      rel="noopener noreferrer"
                      className="inline-flex min-h-[42px] items-center gap-1.5 rounded-md bg-[#e50914] px-4 py-2 text-xs font-bold text-white hover:bg-[#f40612]"
                    >
                      <Download className="h-4 w-4" />
                      Download Android APK
                    </a>
                  )
                )}

                <a
                  href={updateCheck.releaseUrl}
                  target="_blank"
                  rel="noopener noreferrer"
                  className="inline-flex min-h-[42px] items-center gap-1.5 rounded-md border border-white/15 bg-white/5 px-3.5 py-2 text-xs font-medium text-zinc-200 hover:bg-white/10"
                >
                  <ExternalLink className="h-3.5 w-3.5" />
                  Release Notes
                </a>
              </div>
            </div>
          )}
        </div>

        {/* 2. Playback & Language Preferences */}
        <div className="rounded-xl border border-white/[0.08] bg-[#181818] p-5 space-y-4">
          <h2 className="font-display text-base font-bold text-white">Playback & Subtitles</h2>

          <div className="grid grid-cols-1 sm:grid-cols-2 gap-3.5">
            <label className="space-y-1.5 block">
              <span className="text-xs font-medium text-[#b3b3b3]">Preferred Video Quality</span>
              <select
                value={preferences.preferredQuality}
                onChange={(e) => onUpdatePreferences({ preferredQuality: e.target.value })}
                className="w-full min-h-[42px] rounded-md border border-white/15 bg-[#141414] px-3 text-xs font-medium text-white"
              >
                {QUALITY_CHOICES.map((q) => (
                  <option key={q.value} value={q.value}>
                    {q.label}
                  </option>
                ))}
              </select>
            </label>

            <label className="space-y-1.5 block">
              <span className="text-xs font-medium text-[#b3b3b3]">Preferred Audio Language</span>
              <select
                value={preferences.audioLanguage}
                onChange={(e) => onUpdatePreferences({ audioLanguage: e.target.value })}
                className="w-full min-h-[42px] rounded-md border border-white/15 bg-[#141414] px-3 text-xs font-medium text-white"
              >
                {LANGUAGE_CHOICES.map((code) => (
                  <option key={code} value={code}>
                    {getLanguageLabel(code)}
                  </option>
                ))}
              </select>
            </label>

            <label className="space-y-1.5 block">
              <span className="text-xs font-medium text-[#b3b3b3]">Default Subtitles</span>
              <select
                value={preferences.subtitleLanguage}
                onChange={(e) => onUpdatePreferences({ subtitleLanguage: e.target.value })}
                className="w-full min-h-[42px] rounded-md border border-white/15 bg-[#141414] px-3 text-xs font-medium text-white"
              >
                {SUBTITLE_CHOICES.map((code) => (
                  <option key={code} value={code}>
                    {code === 'off' ? 'Off' : getLanguageLabel(code)}
                  </option>
                ))}
              </select>
            </label>

            <label className="space-y-1.5 block">
              <span className="text-xs font-medium text-[#b3b3b3]">Subtitle Size</span>
              <select
                value={preferences.subtitleSize}
                onChange={(e) =>
                  onUpdatePreferences({ subtitleSize: e.target.value as 'small' | 'medium' | 'large' })
                }
                className="w-full min-h-[42px] rounded-md border border-white/15 bg-[#141414] px-3 text-xs font-medium text-white"
              >
                <option value="small">Small</option>
                <option value="medium">Medium</option>
                <option value="large">Large</option>
              </select>
            </label>

            <label className="space-y-1.5 block">
              <span className="text-xs font-medium text-[#b3b3b3]">Download Quality</span>
              <select
                value={preferences.downloadQuality || 'standard'}
                onChange={(e) =>
                  onUpdatePreferences({ downloadQuality: e.target.value as 'standard' | 'high' })
                }
                className="w-full min-h-[42px] rounded-md border border-white/15 bg-[#141414] px-3 text-xs font-medium text-white"
              >
                <option value="standard">Standard (Fast 720p)</option>
                <option value="high">High (1080p Full HD)</option>
              </select>
            </label>

            <label className="space-y-1.5 block">
              <span className="text-xs font-medium text-[#b3b3b3]">Offline Audio Languages</span>
              <select
                value={preferences.downloadAudioMode || 'both'}
                onChange={(e) =>
                  onUpdatePreferences({ downloadAudioMode: e.target.value as 'both' | 'en' | 'hi' })
                }
                className="w-full min-h-[42px] rounded-md border border-white/15 bg-[#141414] px-3 text-xs font-medium text-white"
              >
                <option value="both">English + Hindi (Both)</option>
                <option value="en">English Only</option>
                <option value="hi">Hindi Only</option>
              </select>
            </label>
          </div>

          <div className="space-y-2.5 pt-1 border-t border-white/[0.06]">
            <label className="flex items-center justify-between gap-3 cursor-pointer">
              <span className="text-xs text-zinc-200">Autoplay next episode automatically</span>
              <input
                type="checkbox"
                checked={preferences.autoplayNext}
                onChange={(e) => onUpdatePreferences({ autoplayNext: e.target.checked })}
                className="h-4 w-4 accent-[#e50914]"
              />
            </label>
            <label className="flex items-center justify-between gap-3 cursor-pointer">
              <span className="text-xs text-zinc-200">Smart Downloads (delete watched &amp; queue next episode)</span>
              <input
                type="checkbox"
                checked={preferences.smartDownloads ?? true}
                onChange={(e) => onUpdatePreferences({ smartDownloads: e.target.checked })}
                className="h-4 w-4 accent-[#e50914]"
              />
            </label>
            <label className="flex items-center justify-between gap-3 cursor-pointer">
              <span className="text-xs text-zinc-200">Download episodes over Wi-Fi only</span>
              <input
                type="checkbox"
                checked={preferences.wifiOnlyDownloads ?? true}
                onChange={(e) => onUpdatePreferences({ wifiOnlyDownloads: e.target.checked })}
                className="h-4 w-4 accent-[#e50914]"
              />
            </label>
          </div>
        </div>

        {/* 3. Automated Catalog Sync & Source Health (Non-AI) */}
        <div className="rounded-xl border border-white/[0.08] bg-[#181818] p-5 space-y-4">
          <div className="flex items-center justify-between gap-3">
            <div>
              <h2 className="font-display text-base font-bold text-white">Catalog Sync & Sources</h2>
              <p className="text-xs text-[#b3b3b3]">
                Independent non-AI scraper{' '}
                {scraperStatus?.scheduledIntervalMinutes && scraperStatus.scheduledIntervalMinutes >= 60
                  ? `every ${Math.round(scraperStatus.scheduledIntervalMinutes / 60)}h`
                  : `every ${scraperStatus?.scheduledIntervalMinutes || 15} min`}{' '}
                · English &amp; Hindi priority
              </p>
            </div>
            <button
              type="button"
              disabled={scraping}
              onClick={onSyncCatalog}
              className="inline-flex min-h-[42px] items-center gap-1.5 rounded-md border border-white/15 bg-white/5 px-3.5 py-2 text-xs font-semibold text-white hover:bg-white/10 disabled:opacity-50"
            >
              <RefreshCw className={`h-3.5 w-3.5 ${scraping ? 'animate-spin' : ''}`} />
              {scraping ? 'Syncing...' : 'Sync Catalog'}
            </button>
          </div>

          {scraperStatus && (
            <div className="space-y-2.5">
              <div className="flex items-center justify-between text-xs text-[#b3b3b3] tabular-nums">
                <span>
                  Last sync:{' '}
                  {scraperStatus.lastRunAt ? new Date(scraperStatus.lastRunAt).toLocaleString() : 'Automatic startup'}
                </span>
                <button
                  type="button"
                  onClick={() => setShowSources((s) => !s)}
                  className="text-white hover:underline font-medium"
                >
                  {showSources ? 'Hide sources' : `${scraperStatus.sources.length} sources`}
                </button>
              </div>

              {showSources && (
                <div className="divide-y divide-white/[0.06] rounded-lg border border-white/[0.08] bg-[#141414]">
                  {scraperStatus.sources.map((src) => (
                    <div key={src.id} className="flex items-center justify-between gap-2 px-3.5 py-2 text-xs">
                      <span className="text-zinc-200 truncate">{src.name}</span>
                      <span
                        className={`font-medium shrink-0 ${
                          src.lastStatus === 'success'
                            ? 'text-emerald-400'
                            : src.lastStatus === 'failed'
                              ? 'text-[#e50914]'
                              : 'text-zinc-400'
                        }`}
                      >
                        {src.lastStatus === 'idle' ? 'Ready' : src.lastStatus}
                      </span>
                    </div>
                  ))}
                </div>
              )}
            </div>
          )}
        </div>

        {/* 4. Data Persistence & Backup */}
        <div className="rounded-xl border border-white/[0.08] bg-[#181818] p-5 space-y-4">
          <div className="flex items-center gap-2.5">
            <HardDrive className="h-5 w-5 text-[#e50914]" aria-hidden="true" />
            <div>
              <h2 className="font-display text-base font-bold text-white">Library Backup & Recovery</h2>
              <p className="text-xs text-[#b3b3b3]">
                Preserve My List, Favorites, watch progress, and preferences across updates or devices.
              </p>
            </div>
          </div>

          <div className="flex flex-wrap items-center gap-2.5">
            <button
              type="button"
              onClick={handleExportBackup}
              className="inline-flex min-h-[42px] items-center gap-1.5 rounded-md border border-white/15 bg-white/5 px-4 py-2 text-xs font-semibold text-white hover:bg-white/10"
            >
              <Download className="h-3.5 w-3.5" />
              Export Backup
            </button>
            <button
              type="button"
              onClick={() => fileInputRef.current?.click()}
              className="inline-flex min-h-[42px] items-center gap-1.5 rounded-md border border-white/15 bg-white/5 px-4 py-2 text-xs font-semibold text-white hover:bg-white/10"
            >
              <Upload className="h-3.5 w-3.5" />
              Restore Backup
            </button>
            <input
              ref={fileInputRef}
              type="file"
              accept="application/json,.json"
              onChange={handleImportBackup}
              className="hidden"
            />
          </div>
        </div>
      </div>
    </section>
  );
};
