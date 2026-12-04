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
  downloadUrl: string;
  format: string;
  quality: string;
  totalBytes: number;
  subtitles?: Array<{ languageCode: string; label: string; url: string }>;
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
  }>;
  enqueueDownload(options: NativeDownloadRequest): Promise<{ queued: boolean }>;
  pauseDownload(options: { assetId: string }): Promise<void>;
  resumeDownload(options: { assetId: string }): Promise<void>;
  removeDownload(options: { assetId: string }): Promise<void>;
  getDownloads(): Promise<{
    items: Array<{
      assetId: string;
      title?: string;
      status: 'queued' | 'downloading' | 'paused' | 'completed' | 'failed';
      bytesDownloaded: number;
      totalBytes: number;
      percentDownloaded?: number;
      localUri?: string;
      cacheKey?: string;
      subtitles?: Array<{ languageCode: string; label: string; url: string }>;
    }>;
  }>;
  getStorageInfo(): Promise<{ availableBytes: number; usedBytes: number }>;
}

const CinemaMedia3 = registerPlugin<CinemaMedia3Plugin>('CinemaMedia3');

export function isNativeAndroid(): boolean {
  return Capacitor.isNativePlatform() && Capacitor.getPlatform() === 'android';
}

export function getNativeMedia3Bridge(): CinemaMedia3Plugin | null {
  if (!isNativeAndroid()) return null;
  return CinemaMedia3;
}
