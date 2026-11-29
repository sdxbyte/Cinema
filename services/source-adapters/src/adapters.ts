import type { AdapterType, ContentRights, MediaAsset, MediaSource } from '../../../packages/shared/src/types.ts';

export interface AdapterValidationResult {
  allowed: boolean;
  reason?: string;
}

export interface SourceAdapter {
  readonly adapterType: AdapterType;
  validateStreamRights(rights: ContentRights, asset: MediaAsset, region?: string): AdapterValidationResult;
  validateDownloadRights(rights: ContentRights, asset: MediaAsset, region?: string): AdapterValidationResult;
  checkSourceHealth(source: MediaSource): Promise<{ healthy: boolean; error?: string }>;
}

function checkExpiryAndRegion(rights: ContentRights, region = 'GLOBAL'): AdapterValidationResult {
  if (rights.expiresAt) {
    const exp = Date.parse(rights.expiresAt);
    if (Number.isFinite(exp) && exp <= Date.now()) {
      return { allowed: false, reason: 'Content rights have expired.' };
    }
  }
  if (
    rights.allowedRegions.length > 0 &&
    !rights.allowedRegions.includes('GLOBAL') &&
    !rights.allowedRegions.includes(region)
  ) {
    return { allowed: false, reason: `Content not authorized for region ${region}.` };
  }
  return { allowed: true };
}

function isSafeStorageRef(ref: string): boolean {
  if (ref.startsWith('local://') || ref.startsWith('/')) return true;
  try {
    const u = new URL(ref);
    return u.protocol === 'https:' || u.protocol === 'http:';
  } catch {
    return false;
  }
}

export class PublicDomainAdapter implements SourceAdapter {
  readonly adapterType = 'public_domain' as const;

  validateStreamRights(rights: ContentRights, asset: MediaAsset, region = 'GLOBAL'): AdapterValidationResult {
    if (rights.licenseType !== 'public_domain') {
      return { allowed: false, reason: 'Mismatched license type for PublicDomainAdapter.' };
    }
    if (!rights.streamAllowed) {
      return { allowed: false, reason: 'Streaming is disabled on this public-domain record.' };
    }
    if (!isSafeStorageRef(asset.storageKeyOrUrl)) {
      return { allowed: false, reason: 'Invalid media asset reference.' };
    }
    return checkExpiryAndRegion(rights, region);
  }

  validateDownloadRights(rights: ContentRights, asset: MediaAsset, region = 'GLOBAL'): AdapterValidationResult {
    const base = this.validateStreamRights(rights, asset, region);
    if (!base.allowed) return base;
    if (!rights.downloadAllowed) {
      return { allowed: false, reason: 'Offline downloads are disabled for this source.' };
    }
    return { allowed: true };
  }

  async checkSourceHealth(source: MediaSource): Promise<{ healthy: boolean; error?: string }> {
    if (source.assets.length === 0) {
      return { healthy: false, error: 'No media assets attached to source.' };
    }
    return { healthy: source.healthStatus !== 'unavailable' };
  }
}

export class LicensedStreamAdapter implements SourceAdapter {
  readonly adapterType = 'licensed' as const;

  validateStreamRights(rights: ContentRights, asset: MediaAsset, region = 'GLOBAL'): AdapterValidationResult {
    if (rights.licenseType !== 'licensed') {
      return { allowed: false, reason: 'Mismatched license type for LicensedStreamAdapter.' };
    }
    if (!rights.streamAllowed) {
      return { allowed: false, reason: 'Licensed stream permission is disabled.' };
    }
    if (!isSafeStorageRef(asset.storageKeyOrUrl)) {
      return { allowed: false, reason: 'Invalid licensed asset URL or key.' };
    }
    return checkExpiryAndRegion(rights, region);
  }

  validateDownloadRights(rights: ContentRights, asset: MediaAsset, region = 'GLOBAL'): AdapterValidationResult {
    const base = this.validateStreamRights(rights, asset, region);
    if (!base.allowed) return base;
    if (asset.isDrmProtected) {
      return { allowed: false, reason: 'DRM-protected licensed media requires provider offline license workflow.' };
    }
    if (!rights.downloadAllowed) {
      return { allowed: false, reason: 'License does not permit offline downloads.' };
    }
    return { allowed: true };
  }

  async checkSourceHealth(source: MediaSource): Promise<{ healthy: boolean; error?: string }> {
    if (source.assets.length === 0) {
      return { healthy: false, error: 'No licensed media assets attached.' };
    }
    return { healthy: source.healthStatus !== 'unavailable' };
  }
}

export class PersonalMediaAdapter implements SourceAdapter {
  readonly adapterType = 'personal' as const;

  validateStreamRights(rights: ContentRights, asset: MediaAsset, region = 'GLOBAL'): AdapterValidationResult {
    if (rights.licenseType !== 'personal_owned') {
      return { allowed: false, reason: 'Mismatched license type for PersonalMediaAdapter.' };
    }
    if (!rights.streamAllowed) {
      return { allowed: false, reason: 'Streaming disabled for personal asset.' };
    }
    if (!isSafeStorageRef(asset.storageKeyOrUrl)) {
      return { allowed: false, reason: 'Invalid personal media asset path.' };
    }
    return checkExpiryAndRegion(rights, region);
  }

  validateDownloadRights(rights: ContentRights, asset: MediaAsset, region = 'GLOBAL'): AdapterValidationResult {
    const base = this.validateStreamRights(rights, asset, region);
    if (!base.allowed) return base;
    if (!rights.downloadAllowed) {
      return { allowed: false, reason: 'Downloads disabled for this personal media source.' };
    }
    return { allowed: true };
  }

  async checkSourceHealth(source: MediaSource): Promise<{ healthy: boolean; error?: string }> {
    if (source.assets.length === 0) {
      return { healthy: false, error: 'No personal media files linked.' };
    }
    return { healthy: source.healthStatus !== 'unavailable' };
  }
}

export class MetadataOnlyAdapter implements SourceAdapter {
  readonly adapterType = 'metadata_only' as const;

  validateStreamRights(): AdapterValidationResult {
    return { allowed: false, reason: 'Metadata-only catalogue entry; no authorized playback source attached.' };
  }

  validateDownloadRights(): AdapterValidationResult {
    return { allowed: false, reason: 'Metadata-only catalogue entry; offline downloads are unavailable.' };
  }

  async checkSourceHealth(): Promise<{ healthy: boolean; error?: string }> {
    return { healthy: true };
  }
}

const ADAPTER_REGISTRY: Record<AdapterType, SourceAdapter> = {
  public_domain: new PublicDomainAdapter(),
  licensed: new LicensedStreamAdapter(),
  personal: new PersonalMediaAdapter(),
  metadata_only: new MetadataOnlyAdapter(),
};

export function getSourceAdapter(type: AdapterType): SourceAdapter {
  return ADAPTER_REGISTRY[type];
}
