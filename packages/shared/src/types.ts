export type UserRole = 'admin' | 'member';
export type UserStatus = 'active' | 'suspended';
export type MediaFormat = 'mp4' | 'webm' | 'hls' | 'dash' | 'mkv';
export type LicenseType = 'public_domain' | 'licensed' | 'personal_owned' | 'metadata_only';
export type AdapterType = 'public_domain' | 'licensed' | 'personal' | 'metadata_only';
export type HealthStatus = 'healthy' | 'degraded' | 'unavailable';
export type DownloadStatus = 'queued' | 'downloading' | 'paused' | 'completed' | 'failed' | 'deleted';
export type PlatformType = 'android' | 'web_pwa';

export interface UserProfile {
  id: string;
  email: string;
  displayName: string;
  role: UserRole;
  status: UserStatus;
  sessionVersion: number;
  invitedBy: string | null;
  createdAt: string;
  updatedAt: string;
}

export interface InvitationRecord {
  id: string;
  label: string | null;
  role: UserRole;
  createdBy: string;
  expiresAt: string;
  maxUses: number;
  currentUses: number;
  revokedAt: string | null;
  createdAt: string;
}

export interface CastMember {
  name: string;
  character: string;
}

export interface MediaAsset {
  id: string;
  sourceId: string;
  storageKeyOrUrl: string;
  format: MediaFormat;
  qualityLabel: string;
  fileSizeBytes: number;
  durationSeconds: number;
  isDrmProtected: boolean;
  checksumSha256: string | null;
  audioTracks: string[];
}

export interface ContentRights {
  id: string;
  sourceId: string;
  licenseType: LicenseType;
  streamAllowed: boolean;
  downloadAllowed: boolean;
  allowedRegions: string[];
  expiresAt: string | null;
  attributionText: string | null;
}

export interface MediaSource {
  id: string;
  adapterId: string;
  contentType: 'movie' | 'episode';
  contentId: string;
  externalRef: string | null;
  priority: number;
  healthStatus: HealthStatus;
  lastCheckedAt: string | null;
  lastError: string | null;
  rights: ContentRights;
  assets: MediaAsset[];
}

export interface SubtitleTrack {
  id: string;
  contentType: 'movie' | 'episode';
  contentId: string;
  languageCode: string;
  label: string;
  format: 'vtt' | 'srt';
  urlOrKey: string;
  isDefault: boolean;
}

export interface MovieItem {
  id: string;
  tmdbId: number | null;
  title: string;
  originalTitle: string | null;
  overview: string;
  releaseYear: number | null;
  runtimeMinutes: number | null;
  language: string;
  posterUrl: string | null;
  backdropUrl: string | null;
  rating: number | null;
  cast: CastMember[];
  genres: string[];
  categories: string[];
  isPublished: boolean;
  isFeatured: boolean;
  isTestFixture: boolean;
  createdAt: string;
  availability: {
    playable: boolean;
    downloadable: boolean;
    licenseType: LicenseType | null;
    attributionText: string | null;
    formats: MediaFormat[];
    qualities: string[];
    maxFileSizeBytes: number;
  };
  subtitleLanguages?: string[];
}

export interface EpisodeItem {
  id: string;
  seriesId: string;
  seasonId: string;
  seasonNumber: number;
  episodeNumber: number;
  title: string;
  overview: string;
  runtimeMinutes: number | null;
  stillUrl: string | null;
  airDate: string | null;
  availability: {
    playable: boolean;
    downloadable: boolean;
    licenseType: LicenseType | null;
    attributionText: string | null;
    formats: MediaFormat[];
    qualities: string[];
    maxFileSizeBytes: number;
  };
  subtitleLanguages?: string[];
}

export interface SeasonItem {
  id: string;
  seriesId: string;
  seasonNumber: number;
  title: string;
  overview: string;
  posterUrl: string | null;
  episodes: EpisodeItem[];
}

export interface SeriesItem {
  id: string;
  tmdbId: number | null;
  title: string;
  overview: string;
  firstAirYear: number | null;
  language: string;
  posterUrl: string | null;
  backdropUrl: string | null;
  rating: number | null;
  cast: CastMember[];
  genres: string[];
  categories: string[];
  isPublished: boolean;
  isFeatured: boolean;
  isTestFixture: boolean;
  createdAt: string;
  seasons: SeasonItem[];
}

export interface WatchProgressRecord {
  id: string;
  userId: string;
  contentType: 'movie' | 'episode';
  contentId: string;
  positionSeconds: number;
  durationSeconds: number;
  completed: boolean;
  lastPlaybackAt: string;
  lastSyncedAt: string;
}

export interface UserPreferences {
  userId: string;
  preferredQuality: string;
  autoplayNext: boolean;
  subtitleLanguage: string;
  subtitleSize: 'small' | 'medium' | 'large';
  audioLanguage: string;
  smartDownloads?: boolean;
  wifiOnlyDownloads?: boolean;
  downloadQuality?: 'standard' | 'high';
  downloadAudioMode?: 'both' | 'en' | 'hi';
}

export interface DownloadRecord {
  id: string;
  userId: string;
  assetId: string;
  contentType: 'movie' | 'episode';
  contentId: string;
  title: string;
  posterUrl: string | null;
  deviceId: string;
  platform: PlatformType;
  status: DownloadStatus;
  quality: string;
  bytesDownloaded: number;
  totalBytes: number;
  errorMessage: string | null;
  updatedAt: string;
}

export interface SourceAdapterConfig {
  id: string;
  name: string;
  adapterType: AdapterType;
  isEnabled: boolean;
  priority: number;
  healthStatus: HealthStatus;
  lastSyncAt: string | null;
  lastError: string | null;
}

export interface ActivityLogEntry {
  id: string;
  actorId: string | null;
  actorEmail: string | null;
  action: string;
  targetType: string;
  targetId: string | null;
  metadata: Record<string, unknown>;
  createdAt: string;
}

export interface AuthorizedPlaybackPayload {
  assetId: string;
  streamUrl: string;
  format: MediaFormat;
  qualityLabel: string;
  durationSeconds: number;
  fileSizeBytes: number;
  checksumSha256: string | null;
  audioTracks: string[];
  availableStreams?: Array<{
    assetId: string;
    qualityLabel: string;
    streamUrl: string;
    format: MediaFormat;
    fileSizeBytes: number;
    audioTracks: string[];
    isRemux?: boolean;
    audioStreamIndex?: number;
  }>;
  subtitles: Array<{
    id: string;
    languageCode: string;
    label: string;
    url: string;
    isDefault: boolean;
  }>;
  licenseType: LicenseType;
  attributionText: string | null;
  expiresAt: string;
}

export interface RecommendationRecord {
  id: string;
  userId: string;
  authorName: string;
  contentType: 'movie' | 'series';
  contentId: string;
  title: string;
  posterUrl: string | null;
  note: string;
  shareCode: string;
  createdAt: string;
}

export interface ScrapeSourceHealth {
  id: string;
  name: string;
  enabled: boolean;
  intervalMinutes: number;
  lastRunAt: string | null;
  lastStatus: 'idle' | 'success' | 'degraded' | 'failed';
  lastError: string | null;
  itemsAdded: number;
  totalRuns: number;
}

export interface SchemaMigrationRecord {
  version: number;
  name: string;
  appliedAt: string;
}

