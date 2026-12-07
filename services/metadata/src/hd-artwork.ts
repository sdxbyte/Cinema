import { isSafeHttpUrl, scraplingFetch } from './scrapling-engine.ts';

export interface ArchiveFileEntry {
  name: string;
  format?: string;
  size?: string;
  length?: string;
}

export interface HdArtworkInput {
  title: string;
  year?: number | null;
  mediaType: 'movie' | 'series';
  identifier?: string;
  archiveFiles?: ArchiveFileEntry[];
  existingPosterUrl?: string | null;
  existingBackdropUrl?: string | null;
}

export interface HdArtworkResult {
  posterUrl: string | null;
  backdropUrl: string | null;
}

export function cleanArtworkTitle(rawTitle: string): string {
  return rawTitle
    .replace(/\[[^\]]*\]/g, ' ')
    .replace(/\(\s*(?:19|20)\d{2}[^)]*\)/g, ' ')
    .replace(/\((?:720p|1080p|480p|4k|bluray|blu-ray|hd|sd|full movie|english|hindi|french|spanish|japanese|russian|colorized|restored|complete series|\d+\s*episodes?)[^)]*\)/gi, ' ')
    .replace(/\b(?:the\s+)?complete\s+(?:series|collection|season\s*\d*).*$/i, ' ')
    .replace(/\b(?:full\s+series|full\s+serial|tv\s+series|nature\s+series|mini-?series)\b.*$/i, ' ')
    .replace(/\b(?:with\s+subtitles|english\s+subtitle|hard\s+subbed|multi-?audio|bonus\s+features).*$/i, ' ')
    .replace(/\b(?:720p|1080p|480p|2160p|4k|bluray|blu-ray|bdrip|dvdrip|hdrip|hdtv|x264|x265|hevc|full movie|free download|season\s*\d+|s\d{1,2})\b/gi, ' ')
    .replace(/:\s*(?:Free Download|Internet Archive).*$/i, '')
    .replace(/[^\p{L}\p{N}\s:'\-&!?]/gu, ' ')
    .replace(/\s+/g, ' ')
    .replace(/^[\s\-:]+|[\s\-:]+$/g, '')
    .trim();
}

function normalizeMatchText(text: string): string {
  return text
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .toLowerCase()
    .replace(/[^a-z0-9\s]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

function titleTokenSimilarity(a: string, b: string): number {
  const normA = normalizeMatchText(a);
  const normB = normalizeMatchText(b);
  if (!normA || !normB) return 0;
  if (normA === normB) return 1;
  const tokA = new Set(normA.split(' ').filter((t) => t.length > 1));
  const tokB = new Set(normB.split(' ').filter((t) => t.length > 1));
  if (tokA.size === 0 || tokB.size === 0) return 0;
  let overlap = 0;
  for (const t of tokA) {
    if (tokB.has(t)) overlap += 1;
  }
  return overlap / Math.max(tokA.size, tokB.size);
}

export function upgradeArtworkUrl(rawUrl: string | null | undefined): string | null {
  if (!rawUrl || !isSafeHttpUrl(rawUrl)) return null;
  let url = rawUrl;
  if (url.includes('commons.wikimedia.org/wiki/Special:FilePath/')) {
    url = url.replace(/([?&])width=\d+/i, '$1width=1280');
    if (!/[?&]width=/i.test(url)) {
      url += (url.includes('?') ? '&' : '?') + 'width=1280';
    }
  }
  if (url.includes('m.media-amazon.com/images/')) {
    url = url.replace(/\._V1_.*\.(jpe?g|png|webp)$/i, '._V1_SX1000.$1');
  }
  if (url.includes('static.tvmaze.com/uploads/images/medium_portrait/')) {
    url = url.replace('/medium_portrait/', '/original_untouched/');
  }
  if (url.includes('image.tmdb.org/t/p/w200') || url.includes('image.tmdb.org/t/p/w300') || url.includes('image.tmdb.org/t/p/w500')) {
    url = url.replace(/\/t\/p\/w\d+\//, '/t/p/original/');
  }
  return url;
}

export function extractArchiveHighResImages(
  files: ArchiveFileEntry[],
  identifier: string,
): { coverUrl: string | null; frameBackdropUrl: string | null } {
  const buildUrl = (fileName: string) =>
    `https://archive.org/download/${encodeURIComponent(identifier)}/${fileName
      .split('/')
      .map(encodeURIComponent)
      .join('/')}`;

  const coverCandidates = files
    .filter((f) => {
      const lower = f.name.toLowerCase();
      if (!/\.(jpe?g|png|webp)$/i.test(lower)) return false;
      if (lower.includes('__ia_thumb') || lower.includes('.thumbs/') || /thumb|contact|sprite|qrcode/i.test(lower)) {
        return false;
      }
      const size = Number.parseInt(f.size || '0', 10);
      return size >= 25_000 && size <= 12_000_000;
    })
    .sort((a, b) => Number.parseInt(b.size || '0', 10) - Number.parseInt(a.size || '0', 10));

  const thumbStills = files
    .filter((f) => {
      const lower = f.name.toLowerCase();
      if (!lower.includes('.thumbs/') || !/\.(jpe?g|png|webp)$/i.test(lower)) return false;
      if (lower.endsWith('_000001.jpg') || lower.endsWith('_000060.jpg')) return false;
      const size = Number.parseInt(f.size || '0', 10);
      return size >= 20_000;
    })
    .sort((a, b) => Number.parseInt(b.size || '0', 10) - Number.parseInt(a.size || '0', 10));

  const coverUrl = coverCandidates[0] ? buildUrl(coverCandidates[0].name) : null;
  const frameBackdropUrl = thumbStills[0] ? buildUrl(thumbStills[0].name) : null;

  return {
    coverUrl: isSafeHttpUrl(coverUrl) ? coverUrl : null,
    frameBackdropUrl: isSafeHttpUrl(frameBackdropUrl) ? frameBackdropUrl : null,
  };
}

export async function fetchImdbHdPoster(
  rawTitle: string,
  year: number | null | undefined,
  mediaType: 'movie' | 'series',
): Promise<string | null> {
  const cleanTitle = cleanArtworkTitle(rawTitle);
  if (cleanTitle.length < 2) return null;

  const queries = Array.from(
    new Set([
      cleanTitle,
      cleanTitle.split(':')[0].trim(),
    ].filter((q) => q.length >= 2)),
  );

  for (const q of queries) {
    try {
      const slug = q.toLowerCase().replace(/[^a-z0-9\s]/g, ' ').trim();
      const firstChar = /^[a-z0-9]/.test(slug) ? slug[0] : 'x';
      const url = `https://v3.sg.media-imdb.com/suggestion/${firstChar}/${encodeURIComponent(slug)}.json`;
      const resp = await scraplingFetch(url, { accept: 'application/json', timeoutMs: 2500, retries: 0 });
      if (!resp.ok) continue;
      const json = (await resp.json()) as {
        d?: Array<{
          l?: string;
          y?: number;
          qid?: string;
          q?: string;
          i?: { imageUrl?: string; width?: number; height?: number };
        }>;
      };

      const candidates = (json.d || []).filter((item) => item.i?.imageUrl && item.l);
      let best: { url: string; score: number } | null = null;

      for (const c of candidates) {
        const sim = titleTokenSimilarity(cleanTitle, c.l || '');
        if (sim < 0.65) continue;

        let score = sim * 10;
        const qid = (c.qid || '').toLowerCase();
        if (mediaType === 'series') {
          if (qid === 'tvseries' || qid === 'tvminiseries') score += 4;
          else if (qid === 'movie') score -= 3;
        } else {
          if (qid === 'movie' || qid === 'tvmovie') score += 4;
          else if (qid === 'tvseries' || qid === 'tvminiseries') score -= 2;
        }

        if (year && c.y) {
          const diff = Math.abs(c.y - year);
          if (diff === 0) score += 6;
          else if (diff <= 2) score += 3;
          else if (diff > 5) score -= 5;
        }

        if (c.i?.width && c.i.width >= 500) score += 1;

        if (!best || score > best.score) {
          const upgraded = upgradeArtworkUrl(c.i!.imageUrl!);
          if (upgraded) best = { url: upgraded, score };
        }
      }

      if (best && best.score >= 8) {
        return best.url;
      }
    } catch {
      // Try next query variant
    }
  }
  return null;
}

export async function fetchTvMazeHdPoster(rawTitle: string, year?: number | null): Promise<string | null> {
  const cleanTitle = cleanArtworkTitle(rawTitle);
  if (cleanTitle.length < 2) return null;
  try {
    const resp = await scraplingFetch(
      `https://api.tvmaze.com/search/shows?q=${encodeURIComponent(cleanTitle)}`,
      { accept: 'application/json', timeoutMs: 2500, retries: 0 },
    );
    if (!resp.ok) return null;
    const rows = (await resp.json()) as Array<{
      score?: number;
      show: {
        name: string;
        premiered?: string | null;
        image?: { original?: string; medium?: string } | null;
      };
    }>;

    for (const row of rows.slice(0, 5)) {
      const sim = titleTokenSimilarity(cleanTitle, row.show.name);
      if (sim < 0.65) continue;
      if (year && row.show.premiered) {
        const showYear = Number.parseInt(row.show.premiered.slice(0, 4), 10);
        if (Number.isFinite(showYear) && Math.abs(showYear - year) > 3) continue;
      }
      const img = upgradeArtworkUrl(row.show.image?.original || row.show.image?.medium || null);
      if (img) return img;
    }
    return null;
  } catch {
    return null;
  }
}

export async function fetchWikipediaHdArtwork(
  rawTitle: string,
  year: number | null | undefined,
  mediaType: 'movie' | 'series',
): Promise<string | null> {
  const cleanTitle = cleanArtworkTitle(rawTitle);
  if (cleanTitle.length < 2) return null;
  try {
    const suffix = year ? `${year} ${mediaType === 'series' ? 'TV series' : 'film'}` : mediaType === 'series' ? 'TV series' : 'film';
    const url =
      `https://en.wikipedia.org/w/api.php?action=query&generator=search` +
      `&gsrsearch=${encodeURIComponent(`${cleanTitle} ${suffix}`)}` +
      `&gsrlimit=3&prop=pageimages&piprop=original|thumbnail&pithumbsize=1280&format=json&origin=*`;
    const resp = await scraplingFetch(url, { accept: 'application/json', timeoutMs: 2500, retries: 0 });
    if (!resp.ok) return null;
    const json = (await resp.json()) as {
      query?: {
        pages?: Record<
          string,
          {
            title?: string;
            index?: number;
            original?: { source?: string; width?: number; height?: number };
            thumbnail?: { source?: string; width?: number; height?: number };
          }
        >;
      };
    };
    const pages = Object.values(json.query?.pages || {}).sort((a, b) => (a.index ?? 99) - (b.index ?? 99));
    for (const p of pages) {
      const pageSim = titleTokenSimilarity(cleanTitle, (p.title || '').replace(/\s*\([^)]*\)$/, ''));
      if (pageSim < 0.5) continue;
      const candidate = p.thumbnail?.source || p.original?.source || null;
      if (!candidate || /\.(svg|gif)$/i.test(candidate)) continue;
      if (/flag_of_|map_of_|logo|icon/i.test(candidate)) continue;
      const width = p.thumbnail?.width || p.original?.width || 0;
      if (width > 0 && width < 380) continue;
      if (isSafeHttpUrl(candidate)) return candidate;
    }
    return null;
  } catch {
    return null;
  }
}

export function isLowQualityThumbnailUrl(url: string | null | undefined): boolean {
  if (!url) return true;
  const lower = url.toLowerCase();
  if (lower.includes('archive.org/services/img/')) return true;
  if (lower.includes('__ia_thumb.jpg')) return true;
  if (/[?&]width=(?:[1-5]\d\d|\d{1,2})\b/i.test(lower)) return true;
  if (lower.includes('/medium_portrait/')) return true;
  if (/\/t\/p\/w(?:92|154|185|200|300|342|500)\//i.test(lower)) return true;
  return false;
}

const artworkResolutionCache = new Map<string, HdArtworkResult>();

export async function resolveHdArtwork(input: HdArtworkInput): Promise<HdArtworkResult> {
  const cacheKey = `${input.mediaType}:${cleanArtworkTitle(input.title).toLowerCase()}:${input.year ?? ''}:${input.identifier ?? ''}`;
  const cached = artworkResolutionCache.get(cacheKey);
  if (cached) return cached;

  const existingPoster = upgradeArtworkUrl(input.existingPosterUrl);
  const existingBackdrop = upgradeArtworkUrl(input.existingBackdropUrl);

  const archiveImages =
    input.identifier && input.archiveFiles && input.archiveFiles.length > 0
      ? extractArchiveHighResImages(input.archiveFiles, input.identifier)
      : { coverUrl: null, frameBackdropUrl: null };

  // Start with non-low-res existing/archive artwork
  let posterUrl: string | null =
    existingPoster && !isLowQualityThumbnailUrl(existingPoster)
      ? existingPoster
      : archiveImages.coverUrl;
  let backdropUrl: string | null =
    existingBackdrop && !isLowQualityThumbnailUrl(existingBackdrop)
      ? existingBackdrop
      : archiveImages.frameBackdropUrl;

  if (!posterUrl) {
    const [tvMazeRes, imdbRes, wikiRes] = await Promise.all([
      input.mediaType === 'series' ? fetchTvMazeHdPoster(input.title, input.year) : Promise.resolve(null),
      fetchImdbHdPoster(input.title, input.year, input.mediaType),
      fetchWikipediaHdArtwork(input.title, input.year, input.mediaType),
    ]);
    posterUrl = tvMazeRes || imdbRes || wikiRes;
  }

  if (!posterUrl) {
    posterUrl =
      archiveImages.frameBackdropUrl ||
      existingPoster ||
      (input.identifier ? `https://archive.org/services/img/${encodeURIComponent(input.identifier)}` : null);
  }

  if (!backdropUrl) {
    backdropUrl = archiveImages.frameBackdropUrl || archiveImages.coverUrl || posterUrl;
  }

  const result: HdArtworkResult = { posterUrl, backdropUrl };
  if (artworkResolutionCache.size > 800) {
    const firstKey = artworkResolutionCache.keys().next().value;
    if (firstKey) artworkResolutionCache.delete(firstKey);
  }
  artworkResolutionCache.set(cacheKey, result);
  return result;
}
