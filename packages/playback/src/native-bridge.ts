import { Capacitor, registerPlugin } from '@capacitor/core';

export interface NativeMediaPlayOptions {
  contentType: 'movie' | 'episode';
  contentId: string;
  title: string;
  streamUrl: string;
  format: string;
  startPositionSeconds: number;
  subtitles: Array<{ languageCode: string; label: string; url: string }>;
  offlineLocalUri?: string;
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
}

export interface CinemaMedia3Plugin {
  playMedia(options: NativeMediaPlayOptions): Promise<{ lastPositionSeconds: number; completed: boolean }>;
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
      localUri?: string;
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
