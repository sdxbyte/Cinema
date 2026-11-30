import type { AuthorizedPlaybackPayload, MediaFormat, MovieItem, SeriesItem } from '../../packages/shared/src/types.ts';
import { SCRAPED_SEED } from '../../packages/database/src/scraped-seed.ts';

interface StandaloneMediaEntry {
  streamUrl: string;
  format: MediaFormat;
  durationSeconds: number;
  fileSizeBytes: number;
  attributionText: string;
  subtitleUrl: string | null;
}

const standaloneMediaIndex = new Map<string, StandaloneMediaEntry>();
let cachedStandaloneCatalog: { movies: MovieItem[]; series: SeriesItem[]; fetchedAt: number } | null = null;

function hydrateBundledSeedCatalog(): { movies: MovieItem[]; series: SeriesItem[] } {
  const now = new Date().toISOString();
  const movies: MovieItem[] = SCRAPED_SEED.movies.map((m, idx) => {
    const id = m.externalRef;
    standaloneMediaIndex.set(`movie:${id}`, {
      streamUrl: m.streamUrl,
      format: m.format,
      durationSeconds: m.durationSeconds,
      fileSizeBytes: m.fileSizeBytes,
      attributionText: m.attributionText,
      subtitleUrl: m.subtitleUrl,
    });
    return {
      id,
      tmdbId: null,
      title: m.title,
      originalTitle: m.title,
      overview: m.overview,
      releaseYear: m.releaseYear,
      runtimeMinutes: m.runtimeMinutes,
      language: m.language || 'en',
      posterUrl: m.posterUrl,
      backdropUrl: m.backdropUrl,
      rating: m.rating,
      cast: [],
      genres: m.genres,
      categories: ['Public-Domain Classics'],
      isPublished: true,
      isFeatured: idx === 0,
      isTestFixture: false,
      createdAt: now,
      availability: {
        playable: true,
        downloadable: true,
        licenseType: 'public_domain',
        attributionText: m.attributionText,
        formats: [m.format],
        qualities: [m.qualityLabel || '720p'],
        maxFileSizeBytes: m.fileSizeBytes,
      },
    };
  });

  const series: SeriesItem[] = SCRAPED_SEED.series.map((s) => {
    const seriesId = s.externalRef;
    const seasonId = `${seriesId}:s1`;
    const episodes = s.episodes.map((ep) => {
      const epId = `${seriesId}:ep${ep.episodeNumber}`;
      standaloneMediaIndex.set(`episode:${epId}`, {
        streamUrl: ep.streamUrl,
        format: ep.format,
        durationSeconds: ep.durationSeconds,
        fileSizeBytes: ep.fileSizeBytes,
        attributionText: `${s.sourceSite} (Public Domain)`,
        subtitleUrl: null,
      });
      return {
        id: epId,
        seriesId,
        seasonId,
        seasonNumber: 1,
        episodeNumber: ep.episodeNumber,
        title: ep.title,
        overview: ep.overview,
        runtimeMinutes: ep.runtimeMinutes,
        stillUrl: ep.stillUrl,
        airDate: null,
        availability: {
          playable: true,
          downloadable: true,
          licenseType: 'public_domain' as const,
          attributionText: s.sourceSite,
          formats: [ep.format],
          qualities: ['720p'],
          maxFileSizeBytes: ep.fileSizeBytes,
        },
      };
    });

    return {
      id: seriesId,
      tmdbId: null,
      title: s.title,
      overview: s.overview,
      firstAirYear: s.firstAirYear,
      language: s.language || 'en',
      posterUrl: s.posterUrl,
      backdropUrl: s.backdropUrl,
      rating: s.rating,
      cast: [],
      genres: s.genres,
      categories: ['Series'],
      isPublished: true,
      isFeatured: false,
      isTestFixture: false,
      createdAt: now,
      seasons: [
        {
          id: seasonId,
          seriesId,
          seasonNumber: 1,
          title: 'Season 1',
          overview: s.overview,
          posterUrl: s.posterUrl,
          episodes,
        },
      ],
    };
  });

  return { movies, series };
}

const BUNDLED_SEED_CATALOG = hydrateBundledSeedCatalog();
cachedStandaloneCatalog = {
  movies: BUNDLED_SEED_CATALOG.movies,
  series: BUNDLED_SEED_CATALOG.series,
  fetchedAt: Date.now(),
};

const CLIENT_SPAM_TITLE_RX =
  /blank black|videoplay|iptv|whatsapp|hotgraph|doramas|paginas|peli-sagas|peliculas animadas|series animadas|en emision|animes ecchi|harlem shake|vaginal|frosted flakes|noticiario|regis and kelly|cnn live|wrc :|tele elx/i;

function stripHtml(text: string): string {
  return text.replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ').trim();
}

function toHttps(url: string): string {
  return url.startsWith('http://') ? `https://${url.slice(7)}` : url;
}

async function fetchArchiveMovies(query?: string, limit = 8, page = 1): Promise<MovieItem[]> {
  const cleanQ = query?.replace(/["()]/g, ' ').trim();
  const cols =
    '(collection:feature_films OR collection:sci-fi_horror OR collection:film_noir OR collection:comedy_films OR collection:animationandcartoons OR collection:silent_films OR collection:cultfilms OR collection:drive-in_theater OR collection:culturalfilms OR collection:fedflix)';
  const qExpr = cleanQ ? `(${cleanQ}) AND ${cols} AND mediatype:movies` : `${cols} AND mediatype:movies`;

  const resp = await fetch(
    `https://archive.org/advancedsearch.php?q=${encodeURIComponent(qExpr)}&fl[]=identifier,title,year,description,language&sort[]=downloads+desc&rows=${limit + 4}&page=${page}&output=json`,
    { signal: AbortSignal.timeout(5500) },
  );
  if (!resp.ok) return [];
  const data = (await resp.json()) as {
    response?: { docs?: Array<{ identifier: string; title?: string; year?: string | number; description?: string | string[]; language?: string | string[] }> };
  };
  const docs = (data.response?.docs || []).slice(0, limit + 2);
  const items = await Promise.all(
    docs.map(async (doc): Promise<MovieItem | null> => {
      try {
        const title = (doc.title || doc.identifier).slice(0, 180);
        if (CLIENT_SPAM_TITLE_RX.test(title)) return null;
        const filesRes = await fetch(`https://archive.org/metadata/${encodeURIComponent(doc.identifier)}/files`, {
          signal: AbortSignal.timeout(4000),
        });
        if (!filesRes.ok) return null;
        const filesJson = (await filesRes.json()) as { result?: Array<{ name: string; format?: string; size?: string; length?: string }> };
        const mp4 = (filesJson.result || []).find((f) => f.name.toLowerCase().endsWith('.mp4') && !f.name.toLowerCase().includes('.ia.mp4'));
        if (!mp4) return null;
        const sizeBytes = mp4.size ? Number.parseInt(mp4.size, 10) : 0;
        if (sizeBytes > 0 && sizeBytes < 2_500_000) return null;
        const id = `ia-movie:${doc.identifier}`;
        const streamUrl = `https://archive.org/download/${encodeURIComponent(doc.identifier)}/${mp4.name
          .split('/')
          .map(encodeURIComponent)
          .join('/')}`;
        const durSec = mp4.length ? Math.round(Number.parseFloat(mp4.length)) : 3600;
        const posterUrl = `https://archive.org/services/img/${encodeURIComponent(doc.identifier)}`;
        const rawDesc = Array.isArray(doc.description) ? doc.description.join(' ') : doc.description || '';
        const yearNum = doc.year ? Number.parseInt(String(doc.year).slice(0, 4), 10) : NaN;

        standaloneMediaIndex.set(`movie:${id}`, {
          streamUrl,
          format: 'mp4',
          durationSeconds: Number.isFinite(durSec) && durSec > 0 ? durSec : 3600,
          fileSizeBytes: Number.isFinite(sizeBytes) ? sizeBytes : 0,
          attributionText: 'Internet Archive (Public Domain)',
          subtitleUrl: null,
        });

        return {
          id,
          tmdbId: null,
          title,
          originalTitle: null,
          overview: stripHtml(rawDesc).slice(0, 500) || 'Public-domain feature film from Internet Archive.',
          releaseYear: Number.isFinite(yearNum) ? yearNum : null,
          runtimeMinutes: Number.isFinite(durSec) && durSec > 0 ? Math.max(1, Math.round(durSec / 60)) : null,
          language: String(Array.isArray(doc.language) ? doc.language[0] : doc.language || 'en').slice(0, 12),
          posterUrl,
          backdropUrl: posterUrl,
          rating: 7.4,
          cast: [],
          genres: ['Archive'],
          categories: ['Public-Domain Classics'],
          isPublished: true,
          isFeatured: false,
          isTestFixture: false,
          createdAt: new Date().toISOString(),
          availability: {
            playable: true,
            downloadable: true,
            licenseType: 'public_domain',
            attributionText: 'Internet Archive (Public Domain)',
            formats: ['mp4'],
            qualities: ['720p'],
            maxFileSizeBytes: Number.isFinite(sizeBytes) ? sizeBytes : 0,
          },
        };
      } catch {
        return null;
      }
    }),
  );
  return items.filter((m): m is MovieItem => m !== null).slice(0, limit);
}

async function fetchArchiveSeries(query?: string, limit = 5, page = 1): Promise<SeriesItem[]> {
  const cleanQ = query?.replace(/["()]/g, ' ').trim();
  const cols =
    '(collection:classic_tv OR collection:television OR collection:television_shows OR collection:classic_cartoons OR subject:"complete series")';
  const qExpr = cleanQ ? `(${cleanQ}) AND ${cols} AND mediatype:movies` : `${cols} AND mediatype:movies`;
  const resp = await fetch(
    `https://archive.org/advancedsearch.php?q=${encodeURIComponent(qExpr)}&fl[]=identifier,title,year,description,language&sort[]=downloads+desc&rows=${limit + 7}&page=${page}&output=json`,
    { signal: AbortSignal.timeout(5500) },
  );
  if (!resp.ok) return [];
  const data = (await resp.json()) as {
    response?: { docs?: Array<{ identifier: string; title?: string; year?: string | number; description?: string | string[]; language?: string | string[] }> };
  };
  const items = await Promise.all(
    (data.response?.docs || []).slice(0, limit + 5).map(async (doc): Promise<SeriesItem | null> => {
      try {
        const showTitle = (doc.title || doc.identifier).slice(0, 180);
        if (CLIENT_SPAM_TITLE_RX.test(showTitle) || showTitle.trim().length < 4) return null;
        const filesRes = await fetch(`https://archive.org/metadata/${encodeURIComponent(doc.identifier)}/files`, {
          signal: AbortSignal.timeout(4000),
        });
        if (!filesRes.ok) return null;
        const filesJson = (await filesRes.json()) as { result?: Array<{ name: string; size?: string; length?: string }> };
        const mp4s = (filesJson.result || [])
          .filter((f) => f.name.toLowerCase().endsWith('.mp4') && !f.name.toLowerCase().includes('.ia.mp4'))
          .slice(0, 16);
        if (mp4s.length < 2) return null;
        const seriesId = `ia-series:${doc.identifier}`;
        const seasonId = `${seriesId}:s1`;
        const posterUrl = `https://archive.org/services/img/${encodeURIComponent(doc.identifier)}`;
        const rawDesc = Array.isArray(doc.description) ? doc.description.join(' ') : doc.description || '';
        const yearNum = doc.year ? Number.parseInt(String(doc.year).slice(0, 4), 10) : NaN;

        const episodes = mp4s.map((f, idx) => {
          const epId = `${seriesId}:ep${idx + 1}`;
          const streamUrl = `https://archive.org/download/${encodeURIComponent(doc.identifier)}/${f.name
            .split('/')
            .map(encodeURIComponent)
            .join('/')}`;
          const sizeBytes = f.size ? Number.parseInt(f.size, 10) : 0;
          const durSec = f.length ? Math.round(Number.parseFloat(f.length)) : 1500;
          standaloneMediaIndex.set(`episode:${epId}`, {
            streamUrl,
            format: 'mp4',
            durationSeconds: Number.isFinite(durSec) && durSec > 0 ? durSec : 1500,
            fileSizeBytes: Number.isFinite(sizeBytes) ? sizeBytes : 0,
            attributionText: 'Internet Archive TV (Public Domain)',
            subtitleUrl: null,
          });
          return {
            id: epId,
            seriesId,
            seasonId,
            seasonNumber: 1,
            episodeNumber: idx + 1,
            title: f.name.split('/').pop()?.replace(/\.mp4$/i, '').replace(/[_-]+/g, ' ') || `Episode ${idx + 1}`,
            overview: stripHtml(rawDesc).slice(0, 300),
            runtimeMinutes: Number.isFinite(durSec) && durSec > 0 ? Math.max(1, Math.round(durSec / 60)) : 25,
            stillUrl: posterUrl,
            airDate: null,
            availability: {
              playable: true,
              downloadable: true,
              licenseType: 'public_domain' as const,
              attributionText: 'Internet Archive TV',
              formats: ['mp4' as const],
              qualities: ['720p'],
              maxFileSizeBytes: Number.isFinite(sizeBytes) ? sizeBytes : 0,
            },
          };
        });

        return {
          id: seriesId,
          tmdbId: null,
          title: (doc.title || doc.identifier).slice(0, 180),
          overview: stripHtml(rawDesc).slice(0, 500) || 'Classic television series.',
          firstAirYear: Number.isFinite(yearNum) ? yearNum : null,
          language: String(Array.isArray(doc.language) ? doc.language[0] : doc.language || 'en').slice(0, 12),
          posterUrl,
          backdropUrl: posterUrl,
          rating: 7.6,
          cast: [],
          genres: ['Classic TV'],
          categories: ['Series'],
          isPublished: true,
          isFeatured: false,
          isTestFixture: false,
          createdAt: new Date().toISOString(),
          seasons: [
            {
              id: seasonId,
              seriesId,
              seasonNumber: 1,
              title: 'Season 1',
              overview: '',
              posterUrl,
              episodes,
            },
          ],
        };
      } catch {
        return null;
      }
    }),
  );
  return items.filter((s): s is SeriesItem => s !== null).slice(0, limit);
}

async function fetchNasaMovies(query?: string, limit = 5, page = 1): Promise<MovieItem[]> {
  const topics = ['apollo documentary', 'earth from space', 'james webb', 'mars rover'];
  const q = query?.trim() || topics[(page - 1) % topics.length];
  const resp = await fetch(
    `https://images-api.nasa.gov/search?q=${encodeURIComponent(q)}&media_type=video&page=${page}&page_size=${limit + 1}`,
    { signal: AbortSignal.timeout(5000) },
  );
  if (!resp.ok) return [];
  const data = (await resp.json()) as {
    collection?: {
      items?: Array<{
        href: string;
        data?: Array<{ nasa_id: string; title?: string; description?: string; date_created?: string }>;
        links?: Array<{ href: string; render?: string }>;
      }>;
    };
  };
  const items = await Promise.all(
    (data.collection?.items || []).slice(0, limit).map(async (item): Promise<MovieItem | null> => {
      try {
        const meta = item.data?.[0];
        if (!meta?.nasa_id) return null;
        const assets = (await fetch(toHttps(item.href), { signal: AbortSignal.timeout(3500) }).then((r) => r.json())) as string[];
        const mp4 = assets.find((u) => u.endsWith('~medium.mp4')) || assets.find((u) => u.endsWith('.mp4'));
        if (!mp4) return null;
        const id = `nasa:${meta.nasa_id}`;
        const streamUrl = toHttps(mp4);
        const thumb = item.links?.find((l) => l.render === 'image')?.href || null;
        const posterUrl = thumb ? toHttps(thumb) : null;
        const yearNum = meta.date_created ? Number.parseInt(meta.date_created.slice(0, 4), 10) : NaN;

        standaloneMediaIndex.set(`movie:${id}`, {
          streamUrl,
          format: 'mp4',
          durationSeconds: 720,
          fileSizeBytes: 0,
          attributionText: 'NASA Video Archive (Public Domain)',
          subtitleUrl: null,
        });

        return {
          id,
          tmdbId: null,
          title: (meta.title || meta.nasa_id).slice(0, 180),
          originalTitle: null,
          overview: stripHtml(meta.description || 'NASA documentary footage.').slice(0, 500),
          releaseYear: Number.isFinite(yearNum) ? yearNum : null,
          runtimeMinutes: 12,
          language: 'en',
          posterUrl,
          backdropUrl: posterUrl,
          rating: 8.0,
          cast: [],
          genres: ['Documentary', 'Sci-Fi'],
          categories: ['Documentaries'],
          isPublished: true,
          isFeatured: false,
          isTestFixture: false,
          createdAt: new Date().toISOString(),
          availability: {
            playable: true,
            downloadable: true,
            licenseType: 'public_domain',
            attributionText: 'NASA Video Archive',
            formats: ['mp4'],
            qualities: ['720p'],
            maxFileSizeBytes: 0,
          },
        };
      } catch {
        return null;
      }
    }),
  );
  return items.filter((m): m is MovieItem => m !== null);
}

async function fetchWikimediaMovies(query?: string, limit = 4, page = 1): Promise<MovieItem[]> {
  const topics = ['filetype:video silent film', 'filetype:video documentary', 'filetype:video feature film'];
  const q = query?.trim() ? `filetype:video ${query.trim()}` : topics[(page - 1) % topics.length];
  const offset = (page - 1) * limit;
  const resp = await fetch(
    `https://commons.wikimedia.org/w/api.php?action=query&generator=search&gsrsearch=${encodeURIComponent(q)}&gsrnamespace=6&gsrlimit=${limit + 2}&gsroffset=${offset}&prop=videoinfo&viprop=url|mime|size|thumburl&iiurlwidth=640&format=json&origin=*`,
    { signal: AbortSignal.timeout(5000) },
  );
  if (!resp.ok) return [];
  const data = (await resp.json()) as {
    query?: {
      pages?: Record<
        string,
        { pageid: number; title: string; videoinfo?: Array<{ url?: string; size?: number; duration?: number; thumburl?: string }> }
      >;
    };
  };
  const out: MovieItem[] = [];
  for (const p of Object.values(data.query?.pages || {})) {
    const info = p.videoinfo?.[0];
    if (!info?.url) continue;
    const lower = info.url.toLowerCase();
    if (!lower.includes('.webm') && !lower.includes('.mp4')) continue;
    const format: MediaFormat = lower.includes('.webm') ? 'webm' : 'mp4';
    const id = `wikimedia:${p.pageid}`;
    const sizeBytes = Number(info.size || 0);
    const durSec = typeof info.duration === 'number' && info.duration > 0 ? Math.round(info.duration) : 300;
    const title = p.title.replace(/^File:/i, '').replace(/\.[a-z0-9]+$/i, '').replace(/_/g, ' ').trim().slice(0, 180);

    standaloneMediaIndex.set(`movie:${id}`, {
      streamUrl: info.url,
      format,
      durationSeconds: durSec,
      fileSizeBytes: sizeBytes,
      attributionText: 'Wikimedia Commons Open Film Archive',
      subtitleUrl: null,
    });

    out.push({
      id,
      tmdbId: null,
      title,
      originalTitle: null,
      overview: 'Public-domain / Creative Commons cinema archive video via Wikimedia Commons.',
      releaseYear: null,
      runtimeMinutes: Math.max(1, Math.round(durSec / 60)),
      language: 'en',
      posterUrl: info.thumburl || null,
      backdropUrl: info.thumburl || null,
      rating: 7.1,
      cast: [],
      genres: ['Drama'],
      categories: ['Public-Domain Classics'],
      isPublished: true,
      isFeatured: false,
      isTestFixture: false,
      createdAt: new Date().toISOString(),
      availability: {
        playable: true,
        downloadable: true,
        licenseType: 'public_domain',
        attributionText: 'Wikimedia Commons',
        formats: [format],
        qualities: ['720p'],
        maxFileSizeBytes: sizeBytes,
      },
    });
    if (out.length >= limit) break;
  }
  return out;
}

async function fetchWikiFlixMovies(query?: string, limit = 5, page = 1): Promise<MovieItem[]> {
  const sections = [
    { prop: '364', q: '1860' },
    { prop: '136', q: '130232' },
    { prop: '136', q: '157443' },
    { prop: '136', q: '93204' },
    { prop: '361', q: '823422' },
  ];
  const sec = sections[(page - 1) % sections.length];
  const url = query?.trim()
    ? `https://wikiflix.toolforge.org/api.php?action=search&q=${encodeURIComponent(query.trim())}`
    : `https://wikiflix.toolforge.org/api.php?action=get_section&property=${sec.prop}&q=${sec.q}`;
  const resp = await fetch(url, { signal: AbortSignal.timeout(5500) });
  if (!resp.ok) return [];
  const json = (await resp.json()) as {
    data?: {
      entries?: Array<{
        q: string;
        title?: string;
        year?: string | number;
        minutes?: string | number;
        image?: string;
        files?: Array<{ property: number; key: string; is_trailer?: number }>;
      }>;
    };
  };
  const entries = (json.data?.entries || []).filter((e) => e.files?.some((f) => f.property === 724 && !f.is_trailer));
  const slice = entries.slice(0, limit + 2);
  const items = await Promise.all(
    slice.map(async (entry): Promise<MovieItem | null> => {
      try {
        const ia = entry.files?.find((f) => f.property === 724 && f.key);
        if (!ia) return null;
        const filesRes = await fetch(`https://archive.org/metadata/${encodeURIComponent(ia.key)}/files`, {
          signal: AbortSignal.timeout(4000),
        });
        if (!filesRes.ok) return null;
        const filesJson = (await filesRes.json()) as { result?: Array<{ name: string; size?: string; length?: string }> };
        const mp4 = (filesJson.result || []).find((f) => f.name.toLowerCase().endsWith('.mp4') && !f.name.toLowerCase().includes('.ia.mp4'));
        if (!mp4) return null;
        const id = `wikiflix:Q${entry.q}`;
        const streamUrl = `https://archive.org/download/${encodeURIComponent(ia.key)}/${mp4.name.split('/').map(encodeURIComponent).join('/')}`;
        const sizeBytes = mp4.size ? Number.parseInt(mp4.size, 10) : 0;
        const durSec = mp4.length ? Math.round(Number.parseFloat(mp4.length)) : 3600;
        const posterUrl = entry.image
          ? `https://commons.wikimedia.org/wiki/Special:FilePath/${encodeURIComponent(entry.image)}?width=500`
          : `https://archive.org/services/img/${encodeURIComponent(ia.key)}`;
        const yearNum = entry.year ? Number.parseInt(String(entry.year).slice(0, 4), 10) : NaN;
        standaloneMediaIndex.set(`movie:${id}`, {
          streamUrl,
          format: 'mp4',
          durationSeconds: Number.isFinite(durSec) && durSec > 0 ? durSec : 3600,
          fileSizeBytes: Number.isFinite(sizeBytes) ? sizeBytes : 0,
          attributionText: 'WikiFlix / Internet Archive (Public Domain)',
          subtitleUrl: null,
        });
        return {
          id,
          tmdbId: null,
          title: (entry.title || ia.key).slice(0, 180),
          originalTitle: null,
          overview: `WikiFlix (Wikidata Q${entry.q}) curated public-domain cinema release.`,
          releaseYear: Number.isFinite(yearNum) ? yearNum : null,
          runtimeMinutes: Number.isFinite(durSec) && durSec > 0 ? Math.max(1, Math.round(durSec / 60)) : null,
          language: 'en',
          posterUrl,
          backdropUrl: posterUrl,
          rating: 7.7,
          cast: [],
          genres: ['Classic Cinema'],
          categories: ['WikiFlix'],
          isPublished: true,
          isFeatured: false,
          isTestFixture: false,
          createdAt: new Date().toISOString(),
          availability: {
            playable: true,
            downloadable: true,
            licenseType: 'public_domain',
            attributionText: 'WikiFlix',
            formats: ['mp4'],
            qualities: ['720p'],
            maxFileSizeBytes: Number.isFinite(sizeBytes) ? sizeBytes : 0,
          },
        };
      } catch {
        return null;
      }
    }),
  );
  return items.filter((m): m is MovieItem => m !== null).slice(0, limit);
}

async function fetchAgentReachExaMovies(query?: string, limit = 5, page = 1): Promise<MovieItem[]> {
  try {
    const topics = [
      'site:archive.org/details classic feature film full movie mp4',
      'site:archive.org/details sci-fi horror public domain full movie',
      'site:archive.org/details film noir mystery classic full movie',
      'site:archive.org/details classic comedy silent film full movie',
    ];
    const exaQ = query?.trim()
      ? `site:archive.org/details ${query.trim()} movie`
      : topics[(page - 1) % topics.length];
    const resp = await fetch('https://mcp.exa.ai/mcp', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Accept: 'application/json, text/event-stream',
      },
      body: JSON.stringify({
        jsonrpc: '2.0',
        id: 1,
        method: 'tools/call',
        params: { name: 'web_search_exa', arguments: { query: exaQ, numResults: limit + 3 } },
      }),
      signal: AbortSignal.timeout(5500),
    });
    if (!resp.ok) return [];
    const raw = await resp.text();
    const ids = Array.from(
      new Set(
        Array.from(raw.matchAll(/archive\.org\/details\/([a-zA-Z0-9._-]{3,120})/gi)).map((m) => m[1]),
      ),
    ).slice(0, limit + 2);

    const items = await Promise.all(
      ids.map(async (ident): Promise<MovieItem | null> => {
        try {
          const filesRes = await fetch(`https://archive.org/metadata/${encodeURIComponent(ident)}/files`, {
            signal: AbortSignal.timeout(3500),
          });
          if (!filesRes.ok) return null;
          const filesJson = (await filesRes.json()) as {
            result?: Array<{ name: string; size?: string; length?: string }>;
          };
          const mp4 = (filesJson.result || []).find(
            (f) => f.name.toLowerCase().endsWith('.mp4') && !f.name.toLowerCase().includes('.ia.mp4'),
          );
          if (!mp4) return null;
          const sizeBytes = mp4.size ? Number.parseInt(mp4.size, 10) : 0;
          if (sizeBytes > 0 && sizeBytes < 2_500_000) return null;
          const id = `ar-exa:${ident}`;
          const streamUrl = `https://archive.org/download/${encodeURIComponent(ident)}/${mp4.name
            .split('/')
            .map(encodeURIComponent)
            .join('/')}`;
          const durSec = mp4.length ? Math.round(Number.parseFloat(mp4.length)) : 3600;
          const posterUrl = `https://archive.org/services/img/${encodeURIComponent(ident)}`;
          standaloneMediaIndex.set(`movie:${id}`, {
            streamUrl,
            format: 'mp4',
            durationSeconds: Number.isFinite(durSec) && durSec > 0 ? durSec : 3600,
            fileSizeBytes: Number.isFinite(sizeBytes) ? sizeBytes : 0,
            attributionText: 'Agent-Reach Exa / Internet Archive',
            subtitleUrl: null,
          });
          return {
            id,
            tmdbId: null,
            title: ident.replace(/[_-]+/g, ' ').slice(0, 180),
            originalTitle: null,
            overview: 'Discovered via Agent-Reach semantic archive search.',
            releaseYear: null,
            runtimeMinutes: Number.isFinite(durSec) && durSec > 0 ? Math.max(1, Math.round(durSec / 60)) : null,
            language: 'en',
            posterUrl,
            backdropUrl: posterUrl,
            rating: 7.5,
            cast: [],
            genres: ['Classic Cinema'],
            categories: ['Agent-Reach Discovery'],
            isPublished: true,
            isFeatured: false,
            isTestFixture: false,
            createdAt: new Date().toISOString(),
            availability: {
              playable: true,
              downloadable: true,
              licenseType: 'public_domain',
              attributionText: 'Agent-Reach Exa',
              formats: ['mp4'],
              qualities: ['720p'],
              maxFileSizeBytes: Number.isFinite(sizeBytes) ? sizeBytes : 0,
            },
          };
        } catch {
          return null;
        }
      }),
    );
    return items.filter((m): m is MovieItem => m !== null).slice(0, limit);
  } catch {
    return [];
  }
}

async function fetchAgentReachJinaMovies(query?: string, limit = 5, page = 1): Promise<MovieItem[]> {
  try {
    const resp = await fetch('https://r.jina.ai/https://www.openculture.com/freemoviesonline', {
      headers: { Accept: 'text/plain' },
      signal: AbortSignal.timeout(5500),
    });
    if (!resp.ok) return [];
    const md = await resp.text();
    if (!md || md.toLowerCase().includes('requiring captcha') || md.toLowerCase().includes('just a moment')) {
      return [];
    }
    const allIds = Array.from(
      new Set(Array.from(md.matchAll(/archive\.org\/details\/([a-zA-Z0-9._-]{3,120})/gi)).map((m) => m[1])),
    );
    const filtered = query?.trim()
      ? allIds.filter((id) => id.toLowerCase().includes(query.trim().toLowerCase()))
      : allIds;
    const start = query?.trim() ? 0 : ((page - 1) * limit) % Math.max(1, filtered.length);
    const slice = filtered.slice(start, start + limit + 2);

    const items = await Promise.all(
      slice.map(async (ident): Promise<MovieItem | null> => {
        try {
          const filesRes = await fetch(`https://archive.org/metadata/${encodeURIComponent(ident)}/files`, {
            signal: AbortSignal.timeout(3500),
          });
          if (!filesRes.ok) return null;
          const filesJson = (await filesRes.json()) as {
            result?: Array<{ name: string; size?: string; length?: string }>;
          };
          const mp4 = (filesJson.result || []).find(
            (f) => f.name.toLowerCase().endsWith('.mp4') && !f.name.toLowerCase().includes('.ia.mp4'),
          );
          if (!mp4) return null;
          const sizeBytes = mp4.size ? Number.parseInt(mp4.size, 10) : 0;
          if (sizeBytes > 0 && sizeBytes < 2_500_000) return null;
          const id = `ar-jina:${ident}`;
          const streamUrl = `https://archive.org/download/${encodeURIComponent(ident)}/${mp4.name
            .split('/')
            .map(encodeURIComponent)
            .join('/')}`;
          const durSec = mp4.length ? Math.round(Number.parseFloat(mp4.length)) : 3600;
          const posterUrl = `https://archive.org/services/img/${encodeURIComponent(ident)}`;
          standaloneMediaIndex.set(`movie:${id}`, {
            streamUrl,
            format: 'mp4',
            durationSeconds: Number.isFinite(durSec) && durSec > 0 ? durSec : 3600,
            fileSizeBytes: Number.isFinite(sizeBytes) ? sizeBytes : 0,
            attributionText: 'Agent-Reach Jina / OpenCulture',
            subtitleUrl: null,
          });
          return {
            id,
            tmdbId: null,
            title: ident.replace(/[_-]+/g, ' ').slice(0, 180),
            originalTitle: null,
            overview: 'Curated open-culture feature discovered via Agent-Reach Jina Reader.',
            releaseYear: null,
            runtimeMinutes: Number.isFinite(durSec) && durSec > 0 ? Math.max(1, Math.round(durSec / 60)) : null,
            language: 'en',
            posterUrl,
            backdropUrl: posterUrl,
            rating: 7.6,
            cast: [],
            genres: ['Classic Cinema'],
            categories: ['Agent-Reach Discovery'],
            isPublished: true,
            isFeatured: false,
            isTestFixture: false,
            createdAt: new Date().toISOString(),
            availability: {
              playable: true,
              downloadable: true,
              licenseType: 'public_domain',
              attributionText: 'Agent-Reach Jina',
              formats: ['mp4'],
              qualities: ['720p'],
              maxFileSizeBytes: Number.isFinite(sizeBytes) ? sizeBytes : 0,
            },
          };
        } catch {
          return null;
        }
      }),
    );
    return items.filter((m): m is MovieItem => m !== null).slice(0, limit);
  } catch {
    return [];
  }
}

export async function scrapeStandaloneCatalog(
  query?: string,
  page = 1,
): Promise<{ movies: MovieItem[]; series: SeriesItem[] }> {
  if (!query && page === 1 && cachedStandaloneCatalog) {
    return { movies: cachedStandaloneCatalog.movies, series: cachedStandaloneCatalog.series };
  }

  const [iaMovies, wikiFlixMovies, nasaMovies, wikiMovies, exaMovies, jinaMovies, iaSeries] = await Promise.allSettled([
    fetchArchiveMovies(query, 8, page),
    fetchWikiFlixMovies(query, 5, page),
    fetchNasaMovies(query, 4, page),
    fetchWikimediaMovies(query, 4, page),
    fetchAgentReachExaMovies(query, 5, page),
    fetchAgentReachJinaMovies(query, 5, page),
    fetchArchiveSeries(query, 5, page),
  ]);

  const liveMovies = [
    ...(iaMovies.status === 'fulfilled' ? iaMovies.value : []),
    ...(wikiFlixMovies.status === 'fulfilled' ? wikiFlixMovies.value : []),
    ...(nasaMovies.status === 'fulfilled' ? nasaMovies.value : []),
    ...(wikiMovies.status === 'fulfilled' ? wikiMovies.value : []),
    ...(exaMovies.status === 'fulfilled' ? exaMovies.value : []),
    ...(jinaMovies.status === 'fulfilled' ? jinaMovies.value : []),
  ];
  const liveSeries = iaSeries.status === 'fulfilled' ? iaSeries.value : [];

  if (query) {
    const q = query.toLowerCase();
    const localMovies = BUNDLED_SEED_CATALOG.movies.filter(
      (m) => m.title.toLowerCase().includes(q) || m.overview.toLowerCase().includes(q),
    );
    const localSeries = BUNDLED_SEED_CATALOG.series.filter(
      (s) => s.title.toLowerCase().includes(q) || s.overview.toLowerCase().includes(q),
    );
    const mergedMovies = [...localMovies];
    for (const m of liveMovies) {
      if (!mergedMovies.some((x) => x.id === m.id)) mergedMovies.push(m);
    }
    const mergedSeries = [...localSeries];
    for (const s of liveSeries) {
      if (!mergedSeries.some((x) => x.id === s.id)) mergedSeries.push(s);
    }
    return { movies: mergedMovies, series: mergedSeries };
  }

  const prevMovies = cachedStandaloneCatalog?.movies || BUNDLED_SEED_CATALOG.movies;
  const prevSeries = cachedStandaloneCatalog?.series || BUNDLED_SEED_CATALOG.series;
  const mergedMovies = [...prevMovies];
  for (const m of liveMovies) {
    if (!mergedMovies.some((x) => x.id === m.id)) mergedMovies.push(m);
  }
  const mergedSeries = [...prevSeries];
  for (const s of liveSeries) {
    if (!mergedSeries.some((x) => x.id === s.id)) mergedSeries.push(s);
  }
  cachedStandaloneCatalog = { movies: mergedMovies, series: mergedSeries, fetchedAt: Date.now() };
  return { movies: mergedMovies, series: mergedSeries };
}

export function authorizeStandalonePlayback(
  contentType: 'movie' | 'episode',
  contentId: string,
): AuthorizedPlaybackPayload | null {
  const entry = standaloneMediaIndex.get(`${contentType}:${contentId}`);
  if (!entry) return null;
  return {
    assetId: `standalone-${contentId}`,
    streamUrl: entry.streamUrl,
    format: entry.format,
    qualityLabel: '720p',
    durationSeconds: entry.durationSeconds,
    fileSizeBytes: entry.fileSizeBytes,
    checksumSha256: null,
    audioTracks: ['en'],
    subtitles: entry.subtitleUrl
      ? [{ id: `sub-${contentId}`, languageCode: 'en', label: 'English', url: entry.subtitleUrl, isDefault: true }]
      : [],
    licenseType: 'public_domain',
    attributionText: entry.attributionText,
    expiresAt: new Date(Date.now() + 900_000).toISOString(),
  };
}
