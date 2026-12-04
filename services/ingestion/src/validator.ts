import type { MediaAsset, MediaSource, SourceAdapterConfig } from '../../../packages/shared/src/types.ts';
import { getSourceAdapter } from '../../source-adapters/src/adapters.ts';

export interface SelectedAuthorizedAsset {
  source: MediaSource;
  asset: MediaAsset;
  adapter: SourceAdapterConfig;
}

export interface SourceSelectionResult {
  ok: boolean;
  selected?: SelectedAuthorizedAsset;
  errors: string[];
}

export function selectAuthorizedSource(
  sources: MediaSource[],
  adaptersById: Map<string, SourceAdapterConfig>,
  action: 'stream' | 'download',
  preferredQuality?: string,
  region = 'GLOBAL',
): SourceSelectionResult {
  const errors: string[] = [];

  const orderedSources = [...sources].sort((a, b) => a.priority - b.priority);

  for (const source of orderedSources) {
    const adapterConfig = adaptersById.get(source.adapterId);
    if (!adapterConfig || !adapterConfig.isEnabled) {
      errors.push(`Source ${source.id} adapter disabled.`);
      continue;
    }
    if (source.healthStatus === 'unavailable' || adapterConfig.healthStatus === 'unavailable') {
      errors.push(`Source ${source.id} is currently unavailable.`);
      continue;
    }

    const adapter = getSourceAdapter(adapterConfig.adapterType);
    const FORMAT_WEB_PRIORITY: Record<string, number> = {
      hls: 0,
      mp4: 1,
      webm: 2,
      dash: 3,
      mkv: 4,
    };
    const orderedAssets = [...source.assets].sort((a, b) => {
      if (action === 'stream') {
        const fmtDiff = (FORMAT_WEB_PRIORITY[a.format] ?? 5) - (FORMAT_WEB_PRIORITY[b.format] ?? 5);
        if (fmtDiff !== 0) return fmtDiff;
      }
      if (preferredQuality && a.qualityLabel === preferredQuality && b.qualityLabel !== preferredQuality) {
        return -1;
      }
      if (preferredQuality && b.qualityLabel === preferredQuality && a.qualityLabel !== preferredQuality) {
        return 1;
      }
      return b.fileSizeBytes - a.fileSizeBytes;
    });

    for (const asset of orderedAssets) {
      const check =
        action === 'stream'
          ? adapter.validateStreamRights(source.rights, asset, region)
          : adapter.validateDownloadRights(source.rights, asset, region);

      if (check.allowed) {
        return {
          ok: true,
          selected: { source, asset, adapter: adapterConfig },
          errors,
        };
      }
      if (check.reason) errors.push(check.reason);
    }
  }

  return {
    ok: false,
    errors: errors.length > 0 ? errors : ['No authorized media source available for this title.'],
  };
}

export function listAuthorizedAssets(
  sources: MediaSource[],
  adaptersById: Map<string, SourceAdapterConfig>,
  action: 'stream' | 'download',
  region = 'GLOBAL',
): SelectedAuthorizedAsset[] {
  const results: SelectedAuthorizedAsset[] = [];
  const orderedSources = [...sources].sort((a, b) => a.priority - b.priority);
  for (const source of orderedSources) {
    const adapterConfig = adaptersById.get(source.adapterId);
    if (!adapterConfig || !adapterConfig.isEnabled) continue;
    if (source.healthStatus === 'unavailable' || adapterConfig.healthStatus === 'unavailable') continue;
    const adapter = getSourceAdapter(adapterConfig.adapterType);
    const orderedAssets = [...source.assets].sort((a, b) => b.fileSizeBytes - a.fileSizeBytes);
    for (const asset of orderedAssets) {
      const check =
        action === 'stream'
          ? adapter.validateStreamRights(source.rights, asset, region)
          : adapter.validateDownloadRights(source.rights, asset, region);
      if (check.allowed) {
        results.push({ source, asset, adapter: adapterConfig });
      }
    }
  }
  return results;
}
