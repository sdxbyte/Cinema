import type { MediaFormat } from '../../../packages/shared/src/types.ts';
import type { CinemaDatabase } from '../../../packages/database/src/sqlite-store.ts';
import {
  agentReachExaSearch,
  agentReachJinaRead,
  discoverArchiveIdsFromText,
  runPythonAgentReachBridge,
} from './agent-reach.ts';
import {
  isSafeHttpUrl,
  runPythonScraplingBridge,
  scraplingFetch,
  verifyStreamStability,
} from './scrapling-engine.ts';

export { isSafeHttpUrl };

export interface ScrapedMovieCandidate {
  externalRef: string;
  sourceSite:
    | 'Internet Archive'
    | 'NASA Archive'
    | 'PeerTube Cinema'
    | 'Wikimedia Commons'
    | 'WikiFlix'
    | 'GitHub Public Domain Index'
    | 'Agent-Reach Exa'
    | 'Agent-Reach Jina'
    | 'Scrapling Spider';
  title: string;
  overview: string;
  releaseYear: number | null;
  runtimeMinutes: number | null;
  language: string;
  posterUrl: string | null;
  backdropUrl: string | null;
  rating: number | null;
  genres: string[];
  streamUrl: string;
  format: MediaFormat;
  qualityLabel: string;
  fileSizeBytes: number;
  durationSeconds: number;
  subtitleUrl: string | null;
  attributionText: string;
}

export interface ScrapedSeriesCandidate {
  externalRef: string;
  sourceSite: 'Internet Archive TV' | 'Archive Movie Serials' | 'PeerTube Series';
  title: string;
  overview: string;
  firstAirYear: number | null;
  language: string;
  posterUrl: string | null;
  backdropUrl: string | null;
  rating: number | null;
  genres: string[];
  episodes: Array<{
    episodeNumber: number;
    title: string;
    overview: string;
    runtimeMinutes: number | null;
    streamUrl: string;
    format: MediaFormat;
    fileSizeBytes: number;
    durationSeconds: number;
    stillUrl: string | null;
  }>;
}

export interface MultiScrapeResult {
  movies: ScrapedMovieCandidate[];
  series: ScrapedSeriesCandidate[];
  sourcesChecked: string[];
}

const SPAM_TITLE_RX =
  /blank black|videoplay|iptv|whatsapp|hotgraph|doramas|paginas|peli-sagas|peliculas animadas|series animadas|en emision|animes ecchi|harlem shake|vaginal|frosted flakes|noticiario|regis and kelly|cnn live|wrc :|tele elx/i;

function stripHtml(html: string): string {
  return html
    .replace(/<[^>]+>/g, ' ')
    .replace(/&amp;/g, '&')
    .replace(/&quot;/g, '"')
    .replace(/&#39;/g, "'")
    .replace(/\s+/g, ' ')
    .trim();
}

function toHttpsUrl(rawUrl: string): string {
  return rawUrl.startsWith('http://') ? `https://${rawUrl.slice(7)}` : rawUrl;
}

function inferGenres(text: string, fallback: string): string[] {
  const lower = text.toLowerCase();
  const out: string[] = [];
  if (/sci-?fi|science fiction|space|planet|mars|moon|robot|galaxy|future/.test(lower)) out.push('Sci-Fi');
  if (/horror|zombie|vampire|ghost|haunted|monster|night/.test(lower)) out.push('Thriller');
  if (/animat|cartoon|bunny|dragon|blender|popeye|betty boop|superman/.test(lower)) out.push('Animation');
  if (/documentary|apollo|nasa|earth|history|science/.test(lower)) out.push('Documentary');
  if (/comedy|chaplin|keaton|laurel|hardy/.test(lower)) out.push('Comedy');
  if (/noir|crime|detective|mystery|drama/.test(lower)) out.push('Drama');
  if (out.length === 0) out.push(fallback);
  return Array.from(new Set(out)).slice(0, 3);
}

async function resolveArchiveIdentifierMovie(
  identifier: string,
  meta: {
    title?: string;
    year?: number | null;
    overview?: string;
    language?: string;
    posterUrl?: string | null;
    externalRef?: string;
    sourceSite?: ScrapedMovieCandidate['sourceSite'];
    attributionText?: string;
    genres?: string[];
  },
): Promise<ScrapedMovieCandidate | null> {
  try {
    const filesResp = await scraplingFetch(
      `https://archive.org/metadata/${encodeURIComponent(identifier)}/files`,
      { accept: 'application/json', timeoutMs: 4500, retries: 1 },
    );
    if (!filesResp.ok) return null;
    const filesJson = (await filesResp.json()) as {
      result?: Array<{ name: string; format?: string; size?: string; length?: string }>;
    };
    const files = filesJson.result || [];
    const mp4 =
      files.find(
        (f) =>
          f.name.toLowerCase().endsWith('.mp4') &&
          !f.name.toLowerCase().includes('.ia.mp4') &&
          (!f.format || f.format.toLowerCase().includes('mpeg4') || f.format.toLowerCase().includes('h.264')),
      ) || files.find((f) => f.name.toLowerCase().endsWith('.mp4'));
    if (!mp4) return null;

    const sizeBytes = mp4.size ? Number.parseInt(mp4.size, 10) : 0;
    if (sizeBytes > 0 && sizeBytes < 2_500_000) return null;

    const streamUrl = `https://archive.org/download/${encodeURIComponent(identifier)}/${mp4.name
      .split('/')
      .map(encodeURIComponent)
      .join('/')}`;
    if (!isSafeHttpUrl(streamUrl)) return null;

    const vtt = files.find((f) => f.name.toLowerCase().endsWith('.vtt'));
    const subtitleUrl = vtt
      ? `https://archive.org/download/${encodeURIComponent(identifier)}/${vtt.name
          .split('/')
          .map(encodeURIComponent)
          .join('/')}`
      : null;

    const lengthSec = mp4.length ? Number.parseFloat(mp4.length) : NaN;
    const posterUrl = meta.posterUrl || `https://archive.org/services/img/${encodeURIComponent(identifier)}`;
    const title = (meta.title || identifier).slice(0, 180);
    if (SPAM_TITLE_RX.test(title)) return null;

    const overview = meta.overview || 'Public-domain film archived at Internet Archive.';

    return {
      externalRef: meta.externalRef || `ia-movie:${identifier}`,
      sourceSite: meta.sourceSite || 'Internet Archive',
      title,
      overview,
      releaseYear: meta.year ?? null,
      runtimeMinutes: Number.isFinite(lengthSec) && lengthSec > 0 ? Math.max(1, Math.round(lengthSec / 60)) : null,
      language: (meta.language || 'en').slice(0, 12) || 'en',
      posterUrl,
      backdropUrl: posterUrl,
      rating: 7.5,
      genres: meta.genres || inferGenres(`${title} ${overview}`, 'Drama'),
      streamUrl,
      format: 'mp4',
      qualityLabel: '720p',
      fileSizeBytes: Number.isFinite(sizeBytes) ? sizeBytes : 0,
      durationSeconds: Number.isFinite(lengthSec) && lengthSec > 0 ? Math.round(lengthSec) : 3600,
      subtitleUrl: isSafeHttpUrl(subtitleUrl) ? subtitleUrl : null,
      attributionText: meta.attributionText || 'Internet Archive (Public Domain / Open License)',
    };
  } catch {
    return null;
  }
}

async function scrapeInternetArchiveMovies(query?: string, limit = 8, page = 1): Promise<ScrapedMovieCandidate[]> {
  const cleanQ = query?.replace(/["()]/g, ' ').trim();
  const collections =
    '(collection:feature_films OR collection:sci-fi_horror OR collection:film_noir OR collection:comedy_films OR collection:animationandcartoons OR collection:silent_films OR collection:cultfilms OR collection:drive-in_theater OR collection:culturalfilms OR collection:fedflix)';
  const qExpr = cleanQ ? `(${cleanQ}) AND ${collections} AND mediatype:movies` : `${collections} AND mediatype:movies`;

  const searchUrl =
    `https://archive.org/advancedsearch.php?q=${encodeURIComponent(qExpr)}` +
    `&fl[]=identifier,title,year,description,language&sort[]=downloads+desc&rows=${limit + 5}&page=${page}&output=json`;

  const resp = await scraplingFetch(searchUrl, { accept: 'application/json', timeoutMs: 6500 });
  if (!resp.ok) return [];

  const data = (await resp.json()) as {
    response?: {
      docs?: Array<{
        identifier: string;
        title?: string;
        year?: string | number;
        description?: string | string[];
        language?: string | string[];
      }>;
    };
  };

  const docs = (data.response?.docs || []).slice(0, limit + 3);
  const resolved = await Promise.all(
    docs.map(async (doc) => {
      const yearNum = doc.year ? Number.parseInt(String(doc.year).slice(0, 4), 10) : NaN;
      const rawDesc = Array.isArray(doc.description) ? doc.description.join(' ') : doc.description || '';
      const overview = stripHtml(rawDesc).slice(0, 600) || 'Public-domain film archived at Internet Archive.';
      const rawLang = Array.isArray(doc.language) ? doc.language[0] : doc.language || 'en';
      return resolveArchiveIdentifierMovie(doc.identifier, {
        title: doc.title || doc.identifier,
        year: Number.isFinite(yearNum) && yearNum >= 1888 ? yearNum : null,
        overview,
        language: String(rawLang),
      });
    }),
  );

  return resolved.filter((m): m is ScrapedMovieCandidate => m !== null).slice(0, limit);
}

async function scrapeInternetArchiveSeries(query?: string, limit = 5, page = 1): Promise<ScrapedSeriesCandidate[]> {
  const cleanQ = query?.replace(/["()]/g, ' ').trim();
  const seriesCollections =
    '(collection:classic_tv OR collection:television OR collection:television_shows OR collection:classic_cartoons OR subject:"complete series" OR subject:"television series")';
  const qExpr = cleanQ ? `(${cleanQ}) AND ${seriesCollections} AND mediatype:movies` : `${seriesCollections} AND mediatype:movies`;

  const searchUrl =
    `https://archive.org/advancedsearch.php?q=${encodeURIComponent(qExpr)}` +
    `&fl[]=identifier,title,year,description,language&sort[]=downloads+desc&rows=${limit + 8}&page=${page}&output=json`;

  const resp = await scraplingFetch(searchUrl, { accept: 'application/json', timeoutMs: 6500 });
  if (!resp.ok) return [];

  const data = (await resp.json()) as {
    response?: {
      docs?: Array<{
        identifier: string;
        title?: string;
        year?: string | number;
        description?: string | string[];
        language?: string | string[];
      }>;
    };
  };

  const docs = (data.response?.docs || []).slice(0, limit + 6);
  const resolved = await Promise.all(
    docs.map(async (doc): Promise<ScrapedSeriesCandidate | null> => {
      try {
        const showTitle = (doc.title || doc.identifier).slice(0, 180);
        if (SPAM_TITLE_RX.test(showTitle) || showTitle.trim().length < 4) return null;

        const filesResp = await scraplingFetch(
          `https://archive.org/metadata/${encodeURIComponent(doc.identifier)}/files`,
          { accept: 'application/json', timeoutMs: 4500, retries: 1 },
        );
        if (!filesResp.ok) return null;
        const filesJson = (await filesResp.json()) as {
          result?: Array<{ name: string; format?: string; size?: string; length?: string }>;
        };
        const mp4s = (filesJson.result || []).filter(
          (f) => f.name.toLowerCase().endsWith('.mp4') && !f.name.toLowerCase().includes('.ia.mp4'),
        );
        // Require multi-episode collections so single clips don't masquerade as series
        if (mp4s.length < 2) return null;

        const yearNum = doc.year ? Number.parseInt(String(doc.year).slice(0, 4), 10) : NaN;
        const rawDesc = Array.isArray(doc.description) ? doc.description.join(' ') : doc.description || '';
        const overview = stripHtml(rawDesc).slice(0, 600) || 'Classic public-domain television & cartoon series.';
        const rawLang = Array.isArray(doc.language) ? doc.language[0] : doc.language || 'en';
        const posterUrl = `https://archive.org/services/img/${encodeURIComponent(doc.identifier)}`;

        const episodes = mp4s
          .slice(0, 16)
          .map((epFile, idx) => {
            const streamUrl = `https://archive.org/download/${encodeURIComponent(doc.identifier)}/${epFile.name
              .split('/')
              .map(encodeURIComponent)
              .join('/')}`;
            const lengthSec = epFile.length ? Number.parseFloat(epFile.length) : NaN;
            const sizeBytes = epFile.size ? Number.parseInt(epFile.size, 10) : 0;
            const cleanEpName = epFile.name
              .split('/')
              .pop()
              ?.replace(/\.mp4$/i, '')
              .replace(/[_-]+/g, ' ')
              .trim();
            return {
              episodeNumber: idx + 1,
              title: cleanEpName || `Episode ${idx + 1}`,
              overview,
              runtimeMinutes: Number.isFinite(lengthSec) && lengthSec > 0 ? Math.max(1, Math.round(lengthSec / 60)) : 25,
              streamUrl,
              format: 'mp4' as const,
              fileSizeBytes: Number.isFinite(sizeBytes) ? sizeBytes : 0,
              durationSeconds: Number.isFinite(lengthSec) && lengthSec > 0 ? Math.round(lengthSec) : 1500,
              stillUrl: posterUrl,
            };
          })
          .filter((ep) => isSafeHttpUrl(ep.streamUrl));

        if (episodes.length < 2) return null;

        return {
          externalRef: `ia-series:${doc.identifier}`,
          sourceSite: 'Internet Archive TV',
          title: showTitle,
          overview,
          firstAirYear: Number.isFinite(yearNum) && yearNum >= 1920 ? yearNum : null,
          language: String(rawLang).slice(0, 12) || 'en',
          posterUrl,
          backdropUrl: posterUrl,
          rating: 7.7,
          genres: inferGenres(`${showTitle} ${overview}`, 'Drama'),
          episodes,
        };
      } catch {
        return null;
      }
    }),
  );

  return resolved.filter((s): s is ScrapedSeriesCandidate => s !== null).slice(0, limit);
}

// WikiFlix (https://github.com/magnusmanske/wikistream) Toolforge API adapter
async function scrapeWikiFlix(query?: string, limit = 6, page = 1): Promise<ScrapedMovieCandidate[]> {
  const sections = [
    { prop: '364', q: '1860', genre: 'Drama' }, // English
    { prop: '136', q: '130232', genre: 'Drama' }, // Drama film
    { prop: '136', q: '157443', genre: 'Comedy' }, // Comedy film
    { prop: '136', q: '93204', genre: 'Documentary' }, // Documentary
    { prop: '31', q: '17517379', genre: 'Animation' }, // Animated short film
    { prop: '136', q: '157394', genre: 'Sci-Fi' }, // Fantasy/Sci-Fi
    { prop: '361', q: '823422', genre: 'Drama' }, // National Film Registry
  ];

  const section = sections[(page - 1) % sections.length];
  const url = query?.trim()
    ? `https://wikiflix.toolforge.org/api.php?action=search&q=${encodeURIComponent(query.trim())}`
    : `https://wikiflix.toolforge.org/api.php?action=get_section&property=${section.prop}&q=${section.q}`;

  const resp = await scraplingFetch(url, { accept: 'application/json', timeoutMs: 6500 });
  if (!resp.ok) return [];

  type WikiFlixEntry = {
    q: string;
    title?: string;
    year?: string | number;
    minutes?: string | number;
    image?: string;
    files?: Array<{ property: number; key: string; is_trailer?: number; minutes?: number | null }>;
  };

  const json = (await resp.json()) as {
    status?: string;
    data?: {
      entries?: WikiFlixEntry[];
    };
  };

  const allEntries = (json.data?.entries || []).filter((e) =>
    e.files?.some((f) => (f.property === 724 || f.property === 10) && !f.is_trailer),
  );
  const offset = query ? 0 : (Math.floor((page - 1) / sections.length) * limit) % Math.max(1, allEntries.length);
  const candidates = allEntries.slice(offset, offset + limit + 3);

  const resolved = await Promise.all(
    candidates.map(async (entry): Promise<ScrapedMovieCandidate | null> => {
      try {
        const title = (entry.title || `Film Q${entry.q}`).slice(0, 180);
        if (SPAM_TITLE_RX.test(title)) return null;
        const yearNum = entry.year ? Number.parseInt(String(entry.year).slice(0, 4), 10) : NaN;
        const runtimeNum = entry.minutes ? Number.parseInt(String(entry.minutes), 10) : NaN;
        const posterUrl = entry.image
          ? `https://commons.wikimedia.org/wiki/Special:FilePath/${encodeURIComponent(entry.image)}?width=500`
          : null;

        const iaFile = entry.files?.find((f) => f.property === 724 && f.key);
        if (iaFile) {
          return resolveArchiveIdentifierMovie(iaFile.key, {
            externalRef: `wikiflix:Q${entry.q}`,
            sourceSite: 'WikiFlix',
            title,
            year: Number.isFinite(yearNum) ? yearNum : null,
            posterUrl,
            overview: `WikiFlix (Wikidata Q${entry.q}) curated public-domain cinema release.`,
            attributionText: 'WikiFlix / Internet Archive (Public Domain)',
            genres: inferGenres(title, section.genre),
          });
        }

        const commonsFile = entry.files?.find((f) => f.property === 10 && f.key);
        if (commonsFile) {
          const cResp = await scraplingFetch(
            `https://commons.wikimedia.org/w/api.php?action=query&titles=${encodeURIComponent(
              `File:${commonsFile.key}`,
            )}&prop=videoinfo&viprop=url|size|thumburl&iiurlwidth=640&format=json&origin=*`,
            { accept: 'application/json', timeoutMs: 4500, retries: 1 },
          );
          if (!cResp.ok) return null;
          const cData = (await cResp.json()) as {
            query?: {
              pages?: Record<string, { videoinfo?: Array<{ url?: string; size?: number; duration?: number; thumburl?: string }> }>;
            };
          };
          const pageObj = Object.values(cData.query?.pages || {})[0];
          const info = pageObj?.videoinfo?.[0];
          if (!info?.url || !isSafeHttpUrl(info.url)) return null;
          const lower = info.url.toLowerCase();
          if (!lower.includes('.webm') && !lower.includes('.mp4')) return null;
          const format: MediaFormat = lower.includes('.webm') ? 'webm' : 'mp4';
          const durSec =
            typeof info.duration === 'number' && info.duration > 0
              ? Math.round(info.duration)
              : Number.isFinite(runtimeNum) && runtimeNum > 0
                ? runtimeNum * 60
                : 3600;
          const resolvedPoster = posterUrl || (isSafeHttpUrl(info.thumburl) ? info.thumburl : null);

          return {
            externalRef: `wikiflix:Q${entry.q}`,
            sourceSite: 'WikiFlix',
            title,
            overview: `WikiFlix (Wikidata Q${entry.q}) public-domain film streamed from Wikimedia Commons.`,
            releaseYear: Number.isFinite(yearNum) ? yearNum : null,
            runtimeMinutes: Number.isFinite(runtimeNum) && runtimeNum > 0 ? runtimeNum : Math.max(1, Math.round(durSec / 60)),
            language: 'en',
            posterUrl: resolvedPoster,
            backdropUrl: resolvedPoster,
            rating: 7.7,
            genres: inferGenres(title, section.genre),
            streamUrl: info.url,
            format,
            qualityLabel: '720p',
            fileSizeBytes: Number(info.size || 0),
            durationSeconds: durSec,
            subtitleUrl: null,
            attributionText: 'WikiFlix / Wikimedia Commons (Public Domain)',
          };
        }

        return null;
      } catch {
        return null;
      }
    }),
  );

  return resolved.filter((m): m is ScrapedMovieCandidate => m !== null).slice(0, limit);
}

// GitHub petterreinholdtsen/public-domain-free-imdb Wikidata-Archive.org index (2,377 curated films)
let cachedGithubPdEntries: Array<{ id: string; title: string; year: number | null }> | null = null;
let cachedGithubPdAt = 0;

async function scrapeGitHubPublicDomainIndex(query?: string, limit = 5, page = 1): Promise<ScrapedMovieCandidate[]> {
  if (!cachedGithubPdEntries || Date.now() - cachedGithubPdAt > 1000 * 60 * 30) {
    const resp = await scraplingFetch(
      'https://raw.githubusercontent.com/petterreinholdtsen/public-domain-free-imdb/master/free-movies-archive-org-wikidata.json',
      { accept: 'application/json', timeoutMs: 7000 },
    );
    if (!resp.ok) return [];
    const raw = (await resp.json()) as Record<string, { freenessurl?: string; title?: string; year?: string }>;
    const parsed: Array<{ id: string; title: string; year: number | null }> = [];
    for (const item of Object.values(raw)) {
      const m = item.freenessurl?.match(/archive\.org\/details\/([^/?#]+)/i);
      if (!m || !item.title) continue;
      const y = item.year ? Number.parseInt(item.year.slice(0, 4), 10) : NaN;
      parsed.push({
        id: decodeURIComponent(m[1]),
        title: item.title,
        year: Number.isFinite(y) ? y : null,
      });
    }
    // Prefer sound-era classics (1925+) first, then silents
    parsed.sort((a, b) => (b.year ?? 0) - (a.year ?? 0));
    cachedGithubPdEntries = parsed;
    cachedGithubPdAt = Date.now();
  }

  const cleanQ = query?.trim().toLowerCase();
  const filtered = cleanQ
    ? cachedGithubPdEntries.filter((e) => e.title.toLowerCase().includes(cleanQ))
    : cachedGithubPdEntries;

  const start = ((page - 1) * limit) % Math.max(1, filtered.length);
  const slice = filtered.slice(start, start + limit + 2);

  const resolved = await Promise.all(
    slice.map((entry) =>
      resolveArchiveIdentifierMovie(entry.id, {
        externalRef: `gh-pd:${entry.id}`,
        sourceSite: 'GitHub Public Domain Index',
        title: entry.title,
        year: entry.year,
        overview: 'Curated public-domain feature from Public Domain Free IMDb & Internet Archive.',
        attributionText: 'Public Domain Free IMDb / Internet Archive',
      }),
    ),
  );

  return resolved.filter((m): m is ScrapedMovieCandidate => m !== null).slice(0, limit);
}

async function scrapeNasaVideos(query?: string, limit = 5, page = 1): Promise<ScrapedMovieCandidate[]> {
  const defaultTopics = ['apollo documentary', 'earth from space', 'james webb', 'mars rover', 'artemis', 'hubble'];
  const q = query?.trim() || defaultTopics[(page - 1) % defaultTopics.length];
  const resp = await scraplingFetch(
    `https://images-api.nasa.gov/search?q=${encodeURIComponent(q)}&media_type=video&page=${page}&page_size=${limit + 2}`,
    { accept: 'application/json', timeoutMs: 5500 },
  );
  if (!resp.ok) return [];

  const data = (await resp.json()) as {
    collection?: {
      items?: Array<{
        href: string;
        data?: Array<{
          nasa_id: string;
          title?: string;
          description?: string;
          date_created?: string;
        }>;
        links?: Array<{ href: string; rel?: string; render?: string }>;
      }>;
    };
  };

  const items = (data.collection?.items || []).slice(0, limit + 1);
  const resolved = await Promise.all(
    items.map(async (item): Promise<ScrapedMovieCandidate | null> => {
      try {
        const meta = item.data?.[0];
        if (!meta?.nasa_id || !isSafeHttpUrl(item.href)) return null;
        const assetResp = await scraplingFetch(toHttpsUrl(item.href), {
          accept: 'application/json',
          timeoutMs: 3500,
          retries: 1,
        });
        if (!assetResp.ok) return null;
        const assets = (await assetResp.json()) as string[];
        const mp4Raw =
          assets.find((u) => u.endsWith('~medium.mp4')) ||
          assets.find((u) => u.endsWith('~mobile.mp4')) ||
          assets.find((u) => u.endsWith('.mp4'));
        if (!mp4Raw) return null;

        const streamUrl = toHttpsUrl(mp4Raw);
        if (!isSafeHttpUrl(streamUrl)) return null;

        const thumbRaw = item.links?.find((l) => l.render === 'image')?.href || null;
        const posterUrl = thumbRaw && isSafeHttpUrl(thumbRaw) ? toHttpsUrl(thumbRaw) : null;
        const yearNum = meta.date_created ? Number.parseInt(meta.date_created.slice(0, 4), 10) : NaN;
        const title = (meta.title || meta.nasa_id).slice(0, 180);
        const overview = stripHtml(meta.description || 'NASA public-domain documentary footage.').slice(0, 600);

        return {
          externalRef: `nasa:${meta.nasa_id}`,
          sourceSite: 'NASA Archive',
          title,
          overview,
          releaseYear: Number.isFinite(yearNum) ? yearNum : null,
          runtimeMinutes: 12,
          language: 'en',
          posterUrl,
          backdropUrl: posterUrl,
          rating: 8.0,
          genres: ['Documentary', 'Sci-Fi'],
          streamUrl,
          format: 'mp4',
          qualityLabel: '720p',
          fileSizeBytes: 0,
          durationSeconds: 720,
          subtitleUrl: null,
          attributionText: 'NASA Image & Video Library (Public Domain)',
        };
      } catch {
        return null;
      }
    }),
  );

  return resolved.filter((m): m is ScrapedMovieCandidate => m !== null).slice(0, limit);
}

async function scrapePeerTubeCinema(query?: string, limit = 5, page = 1): Promise<ScrapedMovieCandidate[]> {
  const defaultQueries = ['blender open movie', 'short film', 'science fiction film', 'documentary film', 'animated short'];
  const q = query?.trim() || defaultQueries[(page - 1) % defaultQueries.length];
  const start = (page - 1) * limit;
  const searchResp = await scraplingFetch(
    `https://sepiasearch.org/api/v1/search/videos?search=${encodeURIComponent(q)}&nsfw=false&start=${start}&count=${limit + 3}`,
    { accept: 'application/json', timeoutMs: 5500 },
  );
  if (!searchResp.ok) return [];

  const searchJson = (await searchResp.json()) as {
    data?: Array<{
      uuid: string;
      name: string;
      description?: string | null;
      duration?: number;
      thumbnailUrl?: string;
      publishedAt?: string;
      language?: { id?: string } | null;
      account?: { host?: string };
    }>;
  };

  const videos = (searchJson.data || []).filter((v) => v.account?.host && v.uuid).slice(0, limit + 1);
  const resolved = await Promise.all(
    videos.map(async (v): Promise<ScrapedMovieCandidate | null> => {
      try {
        const host = v.account!.host!;
        const detailUrl = `https://${host}/api/v1/videos/${encodeURIComponent(v.uuid)}`;
        if (!isSafeHttpUrl(detailUrl)) return null;
        const detailResp = await scraplingFetch(detailUrl, {
          accept: 'application/json',
          timeoutMs: 4000,
          retries: 1,
        });
        if (!detailResp.ok) return null;
        const detail = (await detailResp.json()) as {
          streamingPlaylists?: Array<{ playlistUrl?: string; files?: Array<{ fileUrl?: string; size?: number }> }>;
          files?: Array<{ fileUrl?: string; size?: number }>;
        };

        const directMp4 =
          detail.files?.[0]?.fileUrl ||
          detail.streamingPlaylists?.[0]?.files?.[0]?.fileUrl ||
          null;
        const hlsUrl = detail.streamingPlaylists?.[0]?.playlistUrl || null;
        const chosen = directMp4 || hlsUrl;
        if (!isSafeHttpUrl(chosen)) return null;

        const format: MediaFormat = chosen.includes('.m3u8') ? 'hls' : chosen.endsWith('.webm') ? 'webm' : 'mp4';
        const posterUrl = isSafeHttpUrl(v.thumbnailUrl) ? v.thumbnailUrl : null;
        const yearNum = v.publishedAt ? Number.parseInt(v.publishedAt.slice(0, 4), 10) : NaN;
        const durSec = typeof v.duration === 'number' && v.duration > 0 ? Math.round(v.duration) : 600;
        const title = v.name.slice(0, 180);
        if (SPAM_TITLE_RX.test(title)) return null;
        const overview = stripHtml(v.description || 'Open-license film aggregated from PeerTube cinema network.').slice(0, 600);

        return {
          externalRef: `peertube:${host}:${v.uuid}`,
          sourceSite: 'PeerTube Cinema',
          title,
          overview,
          releaseYear: Number.isFinite(yearNum) ? yearNum : null,
          runtimeMinutes: Math.max(1, Math.round(durSec / 60)),
          language: (v.language?.id || 'en').slice(0, 12),
          posterUrl,
          backdropUrl: posterUrl,
          rating: 7.5,
          genres: inferGenres(`${title} ${overview}`, 'Animation'),
          streamUrl: chosen,
          format,
          qualityLabel: '720p',
          fileSizeBytes: Number(detail.files?.[0]?.size || detail.streamingPlaylists?.[0]?.files?.[0]?.size || 0),
          durationSeconds: durSec,
          subtitleUrl: null,
          attributionText: `PeerTube (${host}) Open Stream`,
        };
      } catch {
        return null;
      }
    }),
  );

  return resolved.filter((m): m is ScrapedMovieCandidate => m !== null).slice(0, limit);
}

async function scrapeWikimediaFilms(query?: string, limit = 5, page = 1): Promise<ScrapedMovieCandidate[]> {
  const categories = [
    'Category:Videos_of_films_in_the_public_domain',
    'Category:Silent_films',
    'Category:Animated_short_films',
  ];
  const url = query?.trim()
    ? `https://commons.wikimedia.org/w/api.php?action=query&generator=search&gsrsearch=${encodeURIComponent(
        `filetype:video ${query.trim()}`,
      )}&gsrnamespace=6&gsrlimit=${limit + 3}&gsroffset=${(page - 1) * limit}&prop=videoinfo&viprop=url|mime|size|thumburl&iiurlwidth=640&format=json&origin=*`
    : `https://commons.wikimedia.org/w/api.php?action=query&generator=categorymembers&gcmtitle=${encodeURIComponent(
        categories[(page - 1) % categories.length],
      )}&gcmnamespace=6&gcmlimit=${limit + 6}&prop=videoinfo&viprop=url|mime|size|thumburl&iiurlwidth=640&format=json&origin=*`;

  const resp = await scraplingFetch(url, {
    accept: 'application/json',
    timeoutMs: 5500,
  });
  if (!resp.ok) return [];

  const data = (await resp.json()) as {
    query?: {
      pages?: Record<
        string,
        {
          pageid: number;
          title: string;
          videoinfo?: Array<{
            url?: string;
            mime?: string;
            size?: number;
            duration?: number;
            thumburl?: string;
          }>;
        }
      >;
    };
  };

  const pages = Object.values(data.query?.pages || {});
  const out: ScrapedMovieCandidate[] = [];
  for (const p of pages) {
    const info = p.videoinfo?.[0];
    if (!info?.url || !isSafeHttpUrl(info.url)) continue;
    const lowerUrl = info.url.toLowerCase();
    if (!lowerUrl.includes('.webm') && !lowerUrl.includes('.mp4')) continue;
    const sizeBytes = Number(info.size || 0);
    if (sizeBytes > 0 && sizeBytes < 3_000_000) continue;
    const format: MediaFormat = lowerUrl.includes('.webm') ? 'webm' : 'mp4';
    const cleanTitle = p.title.replace(/^File:/i, '').replace(/\.[a-z0-9]+$/i, '').replace(/_/g, ' ').trim();
    if (SPAM_TITLE_RX.test(cleanTitle)) continue;
    const durSec = typeof info.duration === 'number' && info.duration > 0 ? Math.round(info.duration) : 600;
    const posterUrl = isSafeHttpUrl(info.thumburl) ? info.thumburl : null;

    out.push({
      externalRef: `wikimedia:${p.pageid}`,
      sourceSite: 'Wikimedia Commons',
      title: cleanTitle.slice(0, 180),
      overview: 'Public-domain / Creative Commons cinema archive video via Wikimedia Commons.',
      releaseYear: null,
      runtimeMinutes: Math.max(1, Math.round(durSec / 60)),
      language: 'en',
      posterUrl,
      backdropUrl: posterUrl,
      rating: 7.2,
      genres: inferGenres(cleanTitle, 'Drama'),
      streamUrl: info.url,
      format,
      qualityLabel: '720p',
      fileSizeBytes: sizeBytes,
      durationSeconds: durSec,
      subtitleUrl: null,
      attributionText: 'Wikimedia Commons Open Film Archive',
    });
    if (out.length >= limit) break;
  }
  return out;
}

async function scrapeWithPythonScrapling(query?: string, page = 1): Promise<ScrapedMovieCandidate[]> {
  const pyItems = await runPythonScraplingBridge(query, page);
  return pyItems.map((item) => ({
    externalRef: item.externalRef,
    sourceSite: 'Scrapling Spider',
    title: item.title,
    overview: item.overview,
    releaseYear: null,
    runtimeMinutes: null,
    language: 'en',
    posterUrl: item.posterUrl,
    backdropUrl: item.posterUrl,
    rating: 7.3,
    genres: inferGenres(item.title, 'Drama'),
    streamUrl: item.streamUrl,
    format: item.format,
    qualityLabel: '720p',
    fileSizeBytes: item.fileSizeBytes,
    durationSeconds: 3600,
    subtitleUrl: null,
    attributionText: 'Scrapling Open Media Spider',
  }));
}

async function scrapeAgentReachExa(query?: string, limit = 6, page = 1): Promise<ScrapedMovieCandidate[]> {
  const topics = [
    'site:archive.org/details classic feature film full movie mp4',
    'site:archive.org/details sci-fi horror public domain full movie',
    'site:archive.org/details film noir mystery classic full movie',
    'site:archive.org/details charlie chaplin buster keaton full movie',
    'site:archive.org/details classic documentary full movie',
    'site:archive.org/details classic animation cartoon collection',
  ];
  const exaQuery = query?.trim()
    ? `site:archive.org/details ${query.trim()} movie`
    : topics[(page - 1) % topics.length];

  const hits = await agentReachExaSearch(exaQuery, limit + 4);
  if (hits.length === 0) return [];

  const candidateMap = new Map<string, { title: string; overview: string }>();
  for (const hit of hits) {
    const discovered = discoverArchiveIdsFromText(`${hit.url}\n${hit.text}`);
    for (const id of discovered.archiveIds) {
      if (!candidateMap.has(id)) {
        const cleanTitle = hit.title
          .replace(/\s*:\s*Free Download.*$/i, '')
          .replace(/\s*:\s*Internet Archive$/i, '')
          .trim();
        candidateMap.set(id, {
          title: cleanTitle || id,
          overview: hit.text.replace(/\s+/g, ' ').trim().slice(0, 500) || 'Discovered via Agent-Reach Exa semantic search.',
        });
      }
    }
  }

  const resolved = await Promise.all(
    Array.from(candidateMap.entries())
      .slice(0, limit + 2)
      .map(([id, meta]) =>
        resolveArchiveIdentifierMovie(id, {
          externalRef: `ar-exa:${id}`,
          sourceSite: 'Agent-Reach Exa',
          title: meta.title,
          overview: meta.overview,
          attributionText: 'Agent-Reach Exa / Internet Archive (Public Domain)',
        }),
      ),
  );

  return resolved.filter((m): m is ScrapedMovieCandidate => m !== null).slice(0, limit);
}

async function scrapeAgentReachJina(query?: string, limit = 6, page = 1): Promise<ScrapedMovieCandidate[]> {
  if (query?.trim()) {
    // When searching for a topic, Jina Reader inspects Wikimedia / OpenCulture or Exa targets
    const searchUrl = `https://www.openculture.com/freemoviesonline`;
    const markdown = await agentReachJinaRead(searchUrl);
    if (!markdown) return [];
    const discovered = discoverArchiveIdsFromText(markdown);
    const qLower = query.trim().toLowerCase();
    const matchingIds = discovered.archiveIds.filter((id) => id.toLowerCase().includes(qLower)).slice(0, limit);
    const resolved = await Promise.all(
      matchingIds.map((id) =>
        resolveArchiveIdentifierMovie(id, {
          externalRef: `ar-jina:${id}`,
          sourceSite: 'Agent-Reach Jina',
          title: id.replace(/[_-]+/g, ' '),
          attributionText: 'Agent-Reach Jina / OpenCulture Archive',
        }),
      ),
    );
    return resolved.filter((m): m is ScrapedMovieCandidate => m !== null).slice(0, limit);
  }

  const curatedUrls = [
    'https://www.openculture.com/freemoviesonline',
    'https://publicdomainmovie.net/feature_movies',
    'https://publicdomainmovie.net/science_fiction_and_horror',
    'https://publicdomainmovie.net/comedy_movies',
    'https://publicdomainmovie.net/drama_and_romance',
    'https://publicdomainmovie.net/cartoons',
  ];
  const targetUrl = curatedUrls[(page - 1) % curatedUrls.length];
  const markdown = await agentReachJinaRead(targetUrl);
  if (!markdown) return [];

  const discovered = discoverArchiveIdsFromText(markdown);
  const start = ((page - 1) * limit) % Math.max(1, discovered.archiveIds.length);
  const idSlice = discovered.archiveIds.slice(start, start + limit + 2);

  const resolved = await Promise.all(
    idSlice.map((id) =>
      resolveArchiveIdentifierMovie(id, {
        externalRef: `ar-jina:${id}`,
        sourceSite: 'Agent-Reach Jina',
        title: id.replace(/[_-]+/g, ' '),
        attributionText: 'Agent-Reach Jina Reader / Public Domain Film Directory',
      }),
    ),
  );

  return resolved.filter((m): m is ScrapedMovieCandidate => m !== null).slice(0, limit);
}

async function scrapeAgentReachPython(query?: string, page = 1): Promise<ScrapedMovieCandidate[]> {
  const pyItems = await runPythonAgentReachBridge(query, page);
  return pyItems.map((item) => ({
    externalRef: item.externalRef,
    sourceSite: 'Agent-Reach Exa',
    title: item.title,
    overview: item.overview,
    releaseYear: null,
    runtimeMinutes: null,
    language: 'en',
    posterUrl: item.posterUrl,
    backdropUrl: item.posterUrl,
    rating: 7.4,
    genres: inferGenres(item.title, 'Drama'),
    streamUrl: item.streamUrl,
    format: item.format,
    qualityLabel: '720p',
    fileSizeBytes: item.fileSizeBytes,
    durationSeconds: 3600,
    subtitleUrl: null,
    attributionText: 'Agent-Reach Python Channel',
  }));
}

export async function scrapeMultiSiteCatalog(
  query?: string,
  limitPerSource = 6,
  page = 1,
): Promise<MultiScrapeResult> {
  const safePage = Math.max(1, Math.min(30, page));
  const tasks = await Promise.allSettled([
    scrapeInternetArchiveMovies(query, limitPerSource, safePage),
    scrapeInternetArchiveSeries(query, Math.max(4, Math.floor(limitPerSource * 0.7)), safePage),
    scrapeWikiFlix(query, limitPerSource, safePage),
    scrapeGitHubPublicDomainIndex(query, Math.max(4, Math.floor(limitPerSource * 0.7)), safePage),
    scrapeNasaVideos(query, Math.max(3, Math.floor(limitPerSource * 0.6)), safePage),
    scrapePeerTubeCinema(query, Math.max(3, Math.floor(limitPerSource * 0.7)), safePage),
    scrapeWikimediaFilms(query, Math.max(4, Math.floor(limitPerSource * 0.7)), safePage),
    scrapeAgentReachExa(query, limitPerSource, safePage),
    scrapeAgentReachJina(query, limitPerSource, safePage),
    scrapeAgentReachPython(query, safePage),
    scrapeWithPythonScrapling(query, safePage),
  ]);

  const rawMovies: ScrapedMovieCandidate[] = [];
  const rawSeries: ScrapedSeriesCandidate[] = [];
  const sourcesChecked: string[] = [];

  const sourceLabels = [
    'Internet Archive',
    'Internet Archive TV',
    'WikiFlix',
    'GitHub Public Domain Index',
    'NASA Archive',
    'PeerTube Cinema',
    'Wikimedia Commons',
    'Agent-Reach Exa',
    'Agent-Reach Jina',
    'Agent-Reach Python',
    'Scrapling Spider',
  ];

  tasks.forEach((res, idx) => {
    if (res.status !== 'fulfilled' || res.value.length === 0) return;
    sourcesChecked.push(sourceLabels[idx]);
    if (idx === 1) {
      rawSeries.push(...(res.value as ScrapedSeriesCandidate[]));
    } else {
      rawMovies.push(...(res.value as ScrapedMovieCandidate[]));
    }
  });

  // Deduplicate by externalRef before probing stream stability
  const uniqueMovies = new Map<string, ScrapedMovieCandidate>();
  for (const m of rawMovies) {
    if (!uniqueMovies.has(m.externalRef)) uniqueMovies.set(m.externalRef, m);
  }

  const verifiedMovies = (
    await Promise.all(
      Array.from(uniqueMovies.values()).map(async (m) => {
        const probe = await verifyStreamStability(m.streamUrl);
        if (!probe.healthy) return null;
        return {
          ...m,
          streamUrl: probe.finalUrl,
          fileSizeBytes: m.fileSizeBytes > 0 ? m.fileSizeBytes : probe.contentLength,
        };
      }),
    )
  ).filter((m): m is ScrapedMovieCandidate => m !== null);

  const verifiedSeries = (
    await Promise.all(
      rawSeries.map(async (s) => {
        const firstEp = s.episodes[0];
        if (!firstEp) return null;
        const probe = await verifyStreamStability(firstEp.streamUrl);
        if (!probe.healthy) return null;
        return {
          ...s,
          episodes: s.episodes.map((ep, idx) =>
            idx === 0
              ? {
                  ...ep,
                  streamUrl: probe.finalUrl,
                  fileSizeBytes: ep.fileSizeBytes > 0 ? ep.fileSizeBytes : probe.contentLength,
                }
              : ep,
          ),
        };
      }),
    )
  ).filter((s): s is ScrapedSeriesCandidate => s !== null);

  return { movies: verifiedMovies, series: verifiedSeries, sourcesChecked };
}

export async function syncScrapedCatalog(
  db: CinemaDatabase,
  query?: string,
  limitPerSource = 6,
  page = 1,
): Promise<{ addedMovies: number; addedSeries: number; sourcesChecked: string[] }> {
  const scraped = await scrapeMultiSiteCatalog(query, limitPerSource, page);
  let addedMovies = 0;
  let addedSeries = 0;

  for (const m of scraped.movies) {
    const created = db.upsertScrapedMovie(m);
    if (created) addedMovies += 1;
  }
  for (const s of scraped.series) {
    const created = db.upsertScrapedSeries(s);
    if (created) addedSeries += 1;
  }

  return {
    addedMovies,
    addedSeries,
    sourcesChecked: scraped.sourcesChecked,
  };
}
