import { Capacitor, registerPlugin } from '@capacitor/core';

export interface NativeMediaPlayOptions {
  contentType: 'movie' | 'episode';
  contentId: string;
  title: string;
  subtitleText?: string;
  streamUrl: string;
  cacheKey?: string;
  format: string;
  qualityLabel?: string;
  audioLanguage?: string;
  audioTracks?: string[];
  availableStreams?: Array<{
    assetId: string;
    qualityLabel: string;
    streamUrl: string;
    format: string;
    fileSizeBytes: number;
    audioTracks: string[];
  }>;
  preferredSubtitleLanguage?: string;
  preferredSubtitleSize?: 'small' | 'medium' | 'large';
  preferredQuality?: string;
  startPositionSeconds: number;
  subtitles: Array<{ languageCode: string; label: string; url: string; isDefault?: boolean }>;
  offlineLocalUri?: string;
  nextEpisode?: { id: string; title: string; overview?: string; stillUrl?: string | null } | null;
  episodes?: Array<{
    id: string;
    seasonNumber: number;
    episodeNumber: number;
    title: string;
    runtimeMinutes?: number | null;
    streamUrl?: string;
  }>;
}

export interface NativeDownloadRequest {
  assetId: string;
  contentType: 'movie' | 'episode';
  contentId: string;
  title: string;
  posterUrl?: string | null;
  downloadUrl: string;
  format: string;
  quality: string;
  totalBytes: number;
  checksumSha256?: string | null;
  audioTracks?: string[];
  seriesId?: string;
  seriesTitle?: string;
  seasonNumber?: number;
  episodeNumber?: number;
  wifiOnly?: boolean;
  extraAudioStreams?: Array<{
    languageCode: string;
    label?: string;
    downloadUrl: string;
    format: string;
    qualityLabel?: string;
    totalBytes?: number;
  }>;
  subtitles?: Array<{ languageCode: string; label: string; url: string }>;
}

export interface GitHubUpdateCheck {
  currentVersionName: string;
  currentVersionCode: number;
  latestVersion: string;
  updateAvailable: boolean;
  updateKind?: 'ota_web' | 'apk';
  releaseNotes: string;
  releaseUrl: string;
  apkDownloadUrl?: string;
  apkSizeBytes: number;
  expectedSha256?: string;
  webBundleDownloadUrl?: string;
  webBundleSizeBytes?: number;
  webBundleSha256?: string;
  publishedAt?: string;
}

export interface GitHubUpdateProgress {
  status: 'idle' | 'downloading' | 'verifying' | 'ready' | 'ota_ready' | 'failed';
  bytesDownloaded: number;
  totalBytes: number;
  percent: number;
  errorMessage?: string;
  readyVersion?: string;
  updateKind?: 'ota_web' | 'apk';
  signatureMismatch?: boolean;
}

export interface CinemaMedia3Plugin {
  playMedia(
    options: NativeMediaPlayOptions,
  ): Promise<{
    lastPositionSeconds: number;
    completed: boolean;
    selectedEpisodeId?: string;
    selectedAudioLanguage?: string;
    selectedSubtitleLanguage?: string;
    selectedSubtitleSize?: 'small' | 'medium' | 'large';
    selectedQualityPreference?: string;
  }>;
  enqueueDownload(options: NativeDownloadRequest): Promise<{ queued: boolean }>;
  pauseDownload(options: { assetId: string }): Promise<void>;
  resumeDownload(options: { assetId: string }): Promise<void>;
  removeDownload(options: { assetId: string }): Promise<void>;
  getDownloads(): Promise<{
    items: Array<{
      assetId: string;
      title?: string;
      format?: 'mp4' | 'hls' | 'dash' | 'webm' | 'mkv';
      contentType?: 'movie' | 'episode';
      contentId?: string;
      posterUrl?: string;
      quality?: string;
      audioTracks?: string[];
      seriesId?: string;
      seriesTitle?: string;
      seasonNumber?: number;
      episodeNumber?: number;
      status: 'queued' | 'downloading' | 'paused' | 'completed' | 'failed';
      bytesDownloaded: number;
      totalBytes: number;
      percentDownloaded?: number;
      speedBytesPerSec?: number;
      etaSeconds?: number;
      supportsParallelSegments?: boolean;
      errorMessage?: string;
      localUri?: string;
      cacheKey?: string;
      extraAudioStreams?: Array<{
        languageCode: string;
        label?: string;
        localUri: string;
        format: string;
        qualityLabel?: string;
        fileSizeBytes?: number;
      }>;
      subtitles?: Array<{ languageCode: string; label: string; url: string }>;
    }>;
  }>;
  getStorageInfo(): Promise<{ availableBytes: number; usedBytes: number }>;
  getAppVersion(): Promise<{
    versionName: string;
    versionCode: number;
    packageId: string;
    signingCertSha256Prefix?: string;
    otaActive?: boolean;
    nativeHash?: string;
  }>;
  checkGitHubUpdate(): Promise<GitHubUpdateCheck>;
  downloadGitHubUpdate(options: {
    apkDownloadUrl: string;
    expectedSha256?: string | null;
    targetVersion?: string;
    expectedSizeBytes?: number;
  }): Promise<{ started: boolean }>;
  downloadOtaWebBundle(options: {
    webBundleDownloadUrl: string;
    expectedSha256?: string | null;
    targetVersion: string;
    expectedSizeBytes?: number;
  }): Promise<{ started: boolean }>;
  getGitHubUpdateProgress(): Promise<GitHubUpdateProgress>;
  applyOtaUpdate(): Promise<{ applied: boolean }>;
  installGitHubUpdate(): Promise<{ started: boolean; reason: string }>;
}

const CinemaMedia3 = registerPlugin<CinemaMedia3Plugin>('CinemaMedia3');

export function isNativeAndroid(): boolean {
  return Capacitor.isNativePlatform() && Capacitor.getPlatform() === 'android';
}

export function getNativeMedia3Bridge(): CinemaMedia3Plugin | null {
  if (!isNativeAndroid()) return null;
  return CinemaMedia3;
}
