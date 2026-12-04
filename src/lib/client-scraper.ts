import type { AuthorizedPlaybackPayload, MediaFormat, MovieItem, SeriesItem } from '../../packages/shared/src/types.ts';
import { SCRAPED_SEED } from '../../packages/database/src/scraped-seed.ts';
import {
  type ExtractedSubtitleTrack,
  extractArchiveSubtitleTracks,
  extractYearFromText,
  getArchiveYearBounds,
  matchesYearRange,
  MIN_FEATURE_MOVIE_SECONDS,
  MIN_SERIES_EPISODE_SECONDS,
  MIN_SERIES_EPISODES,
  normalizeLanguageCode,
  parseAudioLanguagesFromText,
  STRICT_NON_MOVIE_OR_SERIES_RX,
} from '../../services/metadata/src/language-utils.ts';

interface StandaloneMediaEntry {
  streamUrl: string;
  format: MediaFormat;
  durationSeconds: number;
  fileSizeBytes: number;
  attributionText: string;
  audioTracks: string[];
  subtitles: ExtractedSubtitleTrack[];
}

const standaloneMediaIndex = new Map<string, StandaloneMediaEntry>();
let cachedStandaloneCatalog: { movies: MovieItem[]; series: SeriesItem[]; fetchedAt: number } | null = null;

function hydrateBundledSeedCatalog(): { movies: MovieItem[]; series: SeriesItem[] } {
  const now = new Date().toISOString();
  const featuredIndex = Math.max(
    0,
    SCRAPED_SEED.movies.findIndex(
      (m) => (m.releaseYear || 0) >= 2020 && ((m.subtitles?.length || 0) > 0 || Boolean(m.subtitleUrl)),
    ),
  );
  const movies: MovieItem[] = SCRAPED_SEED.movies.map((m, idx) => {
    const id = m.externalRef;
    const subs: ExtractedSubtitleTrack[] =
      m.subtitles && m.subtitles.length > 0
        ? m.subtitles
        : m.subtitleUrl
          ? [{ languageCode: 'en', label: 'English', format: m.subtitleUrl.endsWith('.srt') ? 'srt' : 'vtt', url: m.subtitleUrl }]
          : [];
    const detectedAudio = parseAudioLanguagesFromText(
      [m.language, m.title, m.streamUrl],
      normalizeLanguageCode(m.language, 'en'),
    );
    standaloneMediaIndex.set(`movie:${id}`, {
      streamUrl: m.streamUrl,
      format: m.format,
      durationSeconds: m.durationSeconds,
      fileSizeBytes: m.fileSizeBytes,
      attributionText: m.attributionText,
      audioTracks: detectedAudio,
      subtitles: subs,
    });
    return {
      id,
      tmdbId: null,
      title: m.title,
      originalTitle: m.title,
      overview: m.overview,
      releaseYear: m.releaseYear,
      runtimeMinutes: m.runtimeMinutes,
      language: normalizeLanguageCode(m.language, 'en'),
      posterUrl: m.posterUrl,
      backdropUrl: m.backdropUrl,
      rating: m.rating,
      cast: [],
      genres: m.genres,
      categories: ['Movies'],
      isPublished: true,
      isFeatured: idx === featuredIndex,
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
      subtitleLanguages: subs.map((s) => s.languageCode),
    };
  });

  const series: SeriesItem[] = SCRAPED_SEED.series.map((s) => {
    const seriesId = s.externalRef;
    const seasonGroups = new Map<number, typeof s.episodes>();
    for (const ep of s.episodes) {
      const seaNum = ep.seasonNumber ?? 1;
      const list = seasonGroups.get(seaNum) || [];
      list.push(ep);
      seasonGroups.set(seaNum, list);
    }

    const seasons = Array.from(seasonGroups.entries())
      .sort((a, b) => a[0] - b[0])
      .map(([seaNum, eps]) => {
        const seasonId = `${seriesId}:s${seaNum}`;
        return {
          id: seasonId,
          seriesId,
          seasonNumber: seaNum,
          title: `Season ${seaNum}`,
          overview: s.overview,
          posterUrl: s.posterUrl,
          episodes: eps.map((ep) => {
            const epId = `${seriesId}:s${seaNum}ep${ep.episodeNumber}`;
            standaloneMediaIndex.set(`episode:${epId}`, {
              streamUrl: ep.streamUrl,
              format: ep.format,
              durationSeconds: ep.durationSeconds,
              fileSizeBytes: ep.fileSizeBytes,
              attributionText: `${s.sourceSite} (Public Domain)`,
              audioTracks: [normalizeLanguageCode(s.language, 'en')],
              subtitles: ep.subtitles || [],
            });
            return {
              id: epId,
              seriesId,
              seasonId,
              seasonNumber: seaNum,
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
              subtitleLanguages: (ep.subtitles || []).map((sub) => sub.languageCode),
            };
          }),
        };
      });

    return {
      id: seriesId,
      tmdbId: null,
      title: s.title,
      overview: s.overview,
      firstAirYear: s.firstAirYear,
      language: normalizeLanguageCode(s.language, 'en'),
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
      seasons,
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

const ARCHIVE_LANG_QUERIES: Record<string, string> = {
  hi: '(language:Hindi OR language:hin OR language:hi)',
  es: '(language:Spanish OR language:spa OR language:es)',
  fr: '(language:French OR language:fre OR language:fra OR language:fr)',
  de: '(language:German OR language:ger OR language:deu OR language:de)',
  it: '(language:Italian OR language:ita OR language:it)',
  ja: '(language:Japanese OR language:jpn OR language:ja)',
  ko: '(language:Korean OR language:kor OR language:ko)',
  zh: '(language:Chinese OR language:chi OR language:zho OR language:zh)',
  ru: '(language:Russian OR language:rus OR language:ru)',
  pt: '(language:Portuguese OR language:por OR language:pt)',
  en: '(language:English OR language:eng OR language:en)',
};

function stripHtml(text: string): string {
  return text.replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ').trim();
}

async function fetchArchiveMovies(
  query?: string,
  limit = 8,
  page = 1,
  language?: string,
  yearRange?: string,
): Promise<MovieItem[]> {
  const cleanQ = query?.replace(/["()]/g, ' ').trim();
  const cols =
    '(collection:feature_films OR collection:independent_films OR collection:sci-fi_horror OR collection:film_noir OR collection:comedy_films OR collection:cultfilms OR (licenseurl:*creativecommons* AND (subject:"feature film" OR subject:"full movie")))';
  const normTarget = language && language !== 'all' ? normalizeLanguageCode(language, '') : '';
  const langClause = normTarget && ARCHIVE_LANG_QUERIES[normTarget] ? ` AND ${ARCHIVE_LANG_QUERIES[normTarget]}` : '';
  const yearClause = getArchiveYearBounds(yearRange && yearRange !== 'all' ? yearRange : !cleanQ && page % 2 === 1 ? '2000-2026' : undefined);
  const qExpr = cleanQ
    ? `(${cleanQ}) AND ${cols} AND mediatype:movies${langClause}${yearClause}`
    : `${cols} AND mediatype:movies${langClause}${yearClause}`;

  const resp = await fetch(
    `https://archive.org/advancedsearch.php?q=${encodeURIComponent(qExpr)}&fl[]=identifier,title,year,description,language&sort[]=downloads+desc&rows=${limit + 8}&page=${page}&output=json`,
    { signal: AbortSignal.timeout(5500) },
  );
  if (!resp.ok) return [];
  const data = (await resp.json()) as {
    response?: { docs?: Array<{ identifier: string; title?: string; year?: string | number; description?: string | string[]; language?: string | string[] }> };
  };
  const docs = (data.response?.docs || []).slice(0, limit + 6);
  const items = await Promise.all(
    docs.map(async (doc): Promise<MovieItem | null> => {
      try {
        const title = (doc.title || doc.identifier).trim().slice(0, 180);
        const rawDesc = Array.isArray(doc.description) ? doc.description.join(' ') : doc.description || '';
        const overview = stripHtml(rawDesc).slice(0, 500) || 'Public-domain or open-license feature film from Internet Archive.';
        if (
          /^\d{4}$/.test(title) ||
          /\bcomplete\s+series\b|\bfull\s+series\b|\bep(?:isode)?\s*\d+\b/i.test(title) ||
          STRICT_NON_MOVIE_OR_SERIES_RX.test(`${title} ${overview}`)
        ) {
          return null;
        }

        const filesRes = await fetch(`https://archive.org/metadata/${encodeURIComponent(doc.identifier)}/files`, {
          signal: AbortSignal.timeout(4000),
        });
        if (!filesRes.ok) return null;
        const filesJson = (await filesRes.json()) as { result?: Array<{ name: string; format?: string; size?: string; length?: string }> };
        const files = filesJson.result || [];
        const mp4 = files
          .filter(
            (f) =>
              f.name.toLowerCase().endsWith('.mp4') &&
              !f.name.toLowerCase().includes('.ia.mp4') &&
              !/trailer|teaser|sample|preview/i.test(f.name),
          )
          .sort((a, b) => Number.parseInt(b.size || '0', 10) - Number.parseInt(a.size || '0', 10))[0];
        if (!mp4) return null;

        const sizeBytes = mp4.size ? Number.parseInt(mp4.size, 10) : 0;
        const durSec = mp4.length ? Math.round(Number.parseFloat(mp4.length)) : 0;
        if (!Number.isFinite(durSec) || durSec < MIN_FEATURE_MOVIE_SECONDS) return null;
        if (sizeBytes > 0 && sizeBytes < 15_000_000) return null;

        const id = `ia-movie:${doc.identifier}`;
        const streamUrl = `https://archive.org/download/${encodeURIComponent(doc.identifier)}/${mp4.name
          .split('/')
          .map(encodeURIComponent)
          .join('/')}`;
        const posterUrl = `https://archive.org/services/img/${encodeURIComponent(doc.identifier)}`;
        const parsedYear = extractYearFromText(title, doc.year, overview);
        const lang = normalizeLanguageCode(
          String(Array.isArray(doc.language) ? doc.language[0] : doc.language || normTarget || 'en'),
          normTarget || 'en',
        );
        const subtitles = extractArchiveSubtitleTracks(files, doc.identifier, lang);

        standaloneMediaIndex.set(`movie:${id}`, {
          streamUrl,
          format: 'mp4',
          durationSeconds: durSec,
          fileSizeBytes: Number.isFinite(sizeBytes) ? sizeBytes : 0,
          attributionText: 'Internet Archive (Open Cinema)',
          audioTracks: parseAudioLanguagesFromText([doc.language, title, mp4.name], lang),
          subtitles,
        });

        return {
          id,
          tmdbId: null,
          title,
          originalTitle: null,
          overview,
          releaseYear: parsedYear,
          runtimeMinutes: Math.max(40, Math.round(durSec / 60)),
          language: lang,
          posterUrl,
          backdropUrl: posterUrl,
          rating: 7.4,
          cast: [],
          genres: ['Drama'],
          categories: ['Movies'],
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
          subtitleLanguages: subtitles.map((s) => s.languageCode),
        };
      } catch {
        return null;
      }
    }),
  );
  return items.filter((m): m is MovieItem => m !== null).slice(0, limit);
}

async function fetchArchiveSeries(
  query?: string,
  limit = 5,
  page = 1,
  language?: string,
  yearRange?: string,
): Promise<SeriesItem[]> {
  const cleanQ = query?.replace(/["()]/g, ' ').trim();
  const cols =
    '(collection:classic_tv OR collection:television OR collection:television_shows OR subject:"complete series" OR subject:"television series" OR subject:"web series" OR title:"Complete Series")';
  const normTarget = language && language !== 'all' ? normalizeLanguageCode(language, '') : '';
  const langClause = normTarget && ARCHIVE_LANG_QUERIES[normTarget] ? ` AND ${ARCHIVE_LANG_QUERIES[normTarget]}` : '';
  const yearClause = getArchiveYearBounds(yearRange && yearRange !== 'all' ? yearRange : !cleanQ && page % 2 === 1 ? '2000-2026' : undefined);
  const qExpr = cleanQ
    ? `(${cleanQ}) AND ${cols} AND mediatype:movies${langClause}${yearClause}`
    : `${cols} AND mediatype:movies${langClause}${yearClause}`;

  const resp = await fetch(
    `https://archive.org/advancedsearch.php?q=${encodeURIComponent(qExpr)}&fl[]=identifier,title,year,description,language&sort[]=downloads+desc&rows=${limit + 10}&page=${page}&output=json`,
    { signal: AbortSignal.timeout(5500) },
  );
  if (!resp.ok) return [];
  const data = (await resp.json()) as {
    response?: { docs?: Array<{ identifier: string; title?: string; year?: string | number; description?: string | string[]; language?: string | string[] }> };
  };
  const items = await Promise.all(
    (data.response?.docs || []).slice(0, limit + 8).map(async (doc): Promise<SeriesItem | null> => {
      try {
        const showTitle = (doc.title || doc.identifier).trim().slice(0, 180);
        const rawDesc = Array.isArray(doc.description) ? doc.description.join(' ') : doc.description || '';
        const overview = stripHtml(rawDesc).slice(0, 500) || 'Television & episodic series.';
        if (showTitle.length < 4 || /^\d{4}$/.test(showTitle) || STRICT_NON_MOVIE_OR_SERIES_RX.test(`${showTitle} ${overview}`)) return null;

        const filesRes = await fetch(`https://archive.org/metadata/${encodeURIComponent(doc.identifier)}/files`, {
          signal: AbortSignal.timeout(4000),
        });
        if (!filesRes.ok) return null;
        const filesJson = (await filesRes.json()) as { result?: Array<{ name: string; size?: string; length?: string }> };
        const allFiles = filesJson.result || [];
        const mp4s = allFiles
          .filter(
            (f) =>
              f.name.toLowerCase().endsWith('.mp4') &&
              !f.name.toLowerCase().includes('.ia.mp4') &&
              !/trailer|teaser|sample|promo/i.test(f.name) &&
              (f.length ? Number.parseFloat(f.length) >= MIN_SERIES_EPISODE_SECONDS : true),
          )
          .slice(0, 20);
        if (mp4s.length < MIN_SERIES_EPISODES) return null;

        const seriesId = `ia-series:${doc.identifier}`;
        const seasonId = `${seriesId}:s1`;
        const posterUrl = `https://archive.org/services/img/${encodeURIComponent(doc.identifier)}`;
        const parsedSeriesYear = extractYearFromText(showTitle, doc.year, overview);
        const lang = normalizeLanguageCode(
          String(Array.isArray(doc.language) ? doc.language[0] : doc.language || normTarget || 'en'),
          normTarget || 'en',
        );

        const episodes = mp4s
          .map((f, idx) => {
            const durSec = f.length ? Math.round(Number.parseFloat(f.length)) : 0;
            if (!Number.isFinite(durSec) || durSec < MIN_SERIES_EPISODE_SECONDS) return null;
            const epId = `${seriesId}:ep${idx + 1}`;
            const streamUrl = `https://archive.org/download/${encodeURIComponent(doc.identifier)}/${f.name
              .split('/')
              .map(encodeURIComponent)
              .join('/')}`;
            const sizeBytes = f.size ? Number.parseInt(f.size, 10) : 0;
            const epSubtitles = extractArchiveSubtitleTracks(allFiles, doc.identifier, lang, f.name);
            standaloneMediaIndex.set(`episode:${epId}`, {
              streamUrl,
              format: 'mp4',
              durationSeconds: durSec,
              fileSizeBytes: Number.isFinite(sizeBytes) ? sizeBytes : 0,
              attributionText: 'Internet Archive TV (Public Domain)',
              audioTracks: parseAudioLanguagesFromText([doc.language, showTitle, f.name], lang),
              subtitles: epSubtitles,
            });
            return {
              id: epId,
              seriesId,
              seasonId,
              seasonNumber: 1,
              episodeNumber: idx + 1,
              title: f.name.split('/').pop()?.replace(/\.mp4$/i, '').replace(/[_-]+/g, ' ') || `Episode ${idx + 1}`,
              overview,
              runtimeMinutes: Math.max(4, Math.round(durSec / 60)),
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
              subtitleLanguages: epSubtitles.map((sub) => sub.languageCode),
            };
          })
          .filter((ep): ep is NonNullable<typeof ep> => ep !== null);

        if (episodes.length < MIN_SERIES_EPISODES) return null;

        return {
          id: seriesId,
          tmdbId: null,
          title: showTitle,
          overview,
          firstAirYear: parsedSeriesYear && parsedSeriesYear >= 1920 ? parsedSeriesYear : null,
          language: lang,
          posterUrl,
          backdropUrl: posterUrl,
          rating: 7.6,
          cast: [],
          genres: ['Drama'],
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

async function fetchWikiFlixMovies(query?: string, limit = 5, page = 1, language?: string): Promise<MovieItem[]> {
  const sections = [
    { prop: '364', q: '1860', lang: 'en' },
    { prop: '364', q: '1568', lang: 'hi' },
    { prop: '364', q: '1321', lang: 'es' },
    { prop: '364', q: '150', lang: 'fr' },
    { prop: '364', q: '188', lang: 'de' },
    { prop: '364', q: '5287', lang: 'ja' },
    { prop: '364', q: '652', lang: 'it' },
    { prop: '364', q: '7737', lang: 'ru' },
    { prop: '361', q: '823422', lang: 'en' },
  ];
  const normTarget = language && language !== 'all' ? normalizeLanguageCode(language, 'en') : null;
  const sec = (normTarget && sections.find((s) => s.lang === normTarget)) || sections[(page - 1) % sections.length];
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
  const entries = (json.data?.entries || []).filter((e) => {
    const mins = e.minutes ? Number.parseInt(String(e.minutes), 10) : NaN;
    if (Number.isFinite(mins) && mins > 0 && mins < 40) return false;
    return e.files?.some((f) => f.property === 724 && !f.is_trailer);
  });
  const slice = entries.slice(0, limit + 4);
  const items = await Promise.all(
    slice.map(async (entry): Promise<MovieItem | null> => {
      try {
        const title = (entry.title || `Film Q${entry.q}`).slice(0, 180);
        if (STRICT_NON_MOVIE_OR_SERIES_RX.test(title)) return null;
        const ia = entry.files?.find((f) => f.property === 724 && f.key);
        if (!ia) return null;
        const filesRes = await fetch(`https://archive.org/metadata/${encodeURIComponent(ia.key)}/files`, {
          signal: AbortSignal.timeout(4000),
        });
        if (!filesRes.ok) return null;
        const filesJson = (await filesRes.json()) as { result?: Array<{ name: string; size?: string; length?: string }> };
        const files = filesJson.result || [];
        const mp4 = files
          .filter((f) => f.name.toLowerCase().endsWith('.mp4') && !f.name.toLowerCase().includes('.ia.mp4'))
          .sort((a, b) => Number.parseInt(b.size || '0', 10) - Number.parseInt(a.size || '0', 10))[0];
        if (!mp4) return null;
        const durSec = mp4.length ? Math.round(Number.parseFloat(mp4.length)) : 0;
        if (!Number.isFinite(durSec) || durSec < MIN_FEATURE_MOVIE_SECONDS) return null;
        const sizeBytes = mp4.size ? Number.parseInt(mp4.size, 10) : 0;
        const id = `wikiflix:Q${entry.q}`;
        const streamUrl = `https://archive.org/download/${encodeURIComponent(ia.key)}/${mp4.name.split('/').map(encodeURIComponent).join('/')}`;
        const posterUrl = entry.image
          ? `https://commons.wikimedia.org/wiki/Special:FilePath/${encodeURIComponent(entry.image)}?width=500`
          : `https://archive.org/services/img/${encodeURIComponent(ia.key)}`;
        const yearNum = entry.year ? Number.parseInt(String(entry.year).slice(0, 4), 10) : NaN;
        const lang = query ? 'en' : sec.lang;
        const subtitles = extractArchiveSubtitleTracks(files, ia.key, lang);

        standaloneMediaIndex.set(`movie:${id}`, {
          streamUrl,
          format: 'mp4',
          durationSeconds: durSec,
          fileSizeBytes: Number.isFinite(sizeBytes) ? sizeBytes : 0,
          attributionText: 'WikiFlix / Internet Archive (Public Domain)',
          audioTracks: parseAudioLanguagesFromText([title, mp4.name], lang),
          subtitles,
        });
        return {
          id,
          tmdbId: null,
          title,
          originalTitle: null,
          overview: `WikiFlix (Wikidata Q${entry.q}) curated feature film.`,
          releaseYear: Number.isFinite(yearNum) ? yearNum : null,
          runtimeMinutes: Math.max(40, Math.round(durSec / 60)),
          language: lang,
          posterUrl,
          backdropUrl: posterUrl,
          rating: 7.7,
          cast: [],
          genres: ['Drama'],
          categories: ['Movies'],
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

async function fetchAgentReachExaMovies(
  query?: string,
  limit = 5,
  page = 1,
  language?: string,
  yearRange?: string,
): Promise<MovieItem[]> {
  try {
    const topics = [
      'site:archive.org/details creative commons feature film 2015..2025',
      'site:archive.org/details "full movie" 2018 OR 2020 OR 2022 OR 2024',
      'site:archive.org/details hindi french spanish classic feature film 2000..2025',
    ];
    const langHint = language && language !== 'all' ? `${language} ` : '';
    const yearHint =
      yearRange === '2020-2026'
        ? ' 2020..2026'
        : yearRange === '2010-2019'
          ? ' 2010..2019'
          : yearRange === '2000-2009'
            ? ' 2000..2009'
            : '';
    const exaQ = query?.trim()
      ? `site:archive.org/details ${langHint}${query.trim()}${yearHint} feature film`
      : `${topics[(page - 1) % topics.length]}${yearHint}`;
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
        params: { name: 'web_search_exa', arguments: { query: exaQ, numResults: limit + 4 } },
      }),
      signal: AbortSignal.timeout(5500),
    });
    if (!resp.ok) return [];
    const raw = await resp.text();
    const ids = Array.from(
      new Set(Array.from(raw.matchAll(/archive\.org\/details\/([a-zA-Z0-9._-]{3,120})/gi)).map((m) => m[1])),
    ).slice(0, limit + 3);

    const items = await Promise.all(
      ids.map(async (ident): Promise<MovieItem | null> => {
        try {
          if (STRICT_NON_MOVIE_OR_SERIES_RX.test(ident)) return null;
          const filesRes = await fetch(`https://archive.org/metadata/${encodeURIComponent(ident)}/files`, {
            signal: AbortSignal.timeout(3500),
          });
          if (!filesRes.ok) return null;
          const filesJson = (await filesRes.json()) as {
            result?: Array<{ name: string; size?: string; length?: string }>;
          };
          const files = filesJson.result || [];
          const mp4 = files
            .filter((f) => f.name.toLowerCase().endsWith('.mp4') && !f.name.toLowerCase().includes('.ia.mp4'))
            .sort((a, b) => Number.parseInt(b.size || '0', 10) - Number.parseInt(a.size || '0', 10))[0];
          if (!mp4) return null;
          const sizeBytes = mp4.size ? Number.parseInt(mp4.size, 10) : 0;
          const durSec = mp4.length ? Math.round(Number.parseFloat(mp4.length)) : 0;
          if (!Number.isFinite(durSec) || durSec < MIN_FEATURE_MOVIE_SECONDS) return null;
          if (sizeBytes > 0 && sizeBytes < 15_000_000) return null;

          const lang = language && language !== 'all' ? normalizeLanguageCode(language, 'en') : 'en';
          const subtitles = extractArchiveSubtitleTracks(files, ident, lang);
          const id = `ar-exa:${ident}`;
          const streamUrl = `https://archive.org/download/${encodeURIComponent(ident)}/${mp4.name
            .split('/')
            .map(encodeURIComponent)
            .join('/')}`;
          const posterUrl = `https://archive.org/services/img/${encodeURIComponent(ident)}`;
          const cleanTitle = ident.replace(/[_-]+/g, ' ').slice(0, 180);
          standaloneMediaIndex.set(`movie:${id}`, {
            streamUrl,
            format: 'mp4',
            durationSeconds: durSec,
            fileSizeBytes: Number.isFinite(sizeBytes) ? sizeBytes : 0,
            attributionText: 'Agent-Reach Exa / Internet Archive',
            audioTracks: parseAudioLanguagesFromText([cleanTitle, mp4.name], lang),
            subtitles,
          });
          return {
            id,
            tmdbId: null,
            title: cleanTitle,
            originalTitle: null,
            overview: 'Feature film discovered via Agent-Reach semantic archive search.',
            releaseYear: extractYearFromText(cleanTitle),
            runtimeMinutes: Math.max(40, Math.round(durSec / 60)),
            language: lang,
            posterUrl,
            backdropUrl: posterUrl,
            rating: 7.5,
            cast: [],
            genres: ['Drama'],
            categories: ['Movies'],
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
            subtitleLanguages: subtitles.map((s) => s.languageCode),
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
  language?: string,
  yearRange?: string,
): Promise<{ movies: MovieItem[]; series: SeriesItem[] }> {
  const normLang = language && language !== 'all' ? normalizeLanguageCode(language, '') : '';
  if (!query && !normLang && (!yearRange || yearRange === 'all') && page === 1 && cachedStandaloneCatalog) {
    return { movies: cachedStandaloneCatalog.movies, series: cachedStandaloneCatalog.series };
  }

  const [iaMovies, wikiFlixMovies, exaMovies, iaSeries] = await Promise.allSettled([
    fetchArchiveMovies(query, 8, page, normLang || undefined, yearRange),
    fetchWikiFlixMovies(query, 5, page, normLang || undefined),
    fetchAgentReachExaMovies(query, 5, page, normLang || undefined, yearRange),
    fetchArchiveSeries(query, 5, page, normLang || undefined, yearRange),
  ]);

  const liveMovies = [
    ...(iaMovies.status === 'fulfilled' ? iaMovies.value : []),
    ...(wikiFlixMovies.status === 'fulfilled' ? wikiFlixMovies.value : []),
    ...(exaMovies.status === 'fulfilled' ? exaMovies.value : []),
  ];
  const liveSeries = iaSeries.status === 'fulfilled' ? iaSeries.value : [];

  if (query || normLang || (yearRange && yearRange !== 'all')) {
    const q = (query || '').toLowerCase();
    const localMovies = BUNDLED_SEED_CATALOG.movies.filter((m) => {
      if (normLang && m.language.toLowerCase() !== normLang) return false;
      if (yearRange && yearRange !== 'all' && !matchesYearRange(m.releaseYear, yearRange)) return false;
      if (!q) return true;
      return m.title.toLowerCase().includes(q) || m.overview.toLowerCase().includes(q);
    });
    const localSeries = BUNDLED_SEED_CATALOG.series.filter((s) => {
      if (normLang && s.language.toLowerCase() !== normLang) return false;
      if (yearRange && yearRange !== 'all' && !matchesYearRange(s.firstAirYear, yearRange)) return false;
      if (!q) return true;
      return s.title.toLowerCase().includes(q) || s.overview.toLowerCase().includes(q);
    });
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
    audioTracks: entry.audioTracks.length > 0 ? entry.audioTracks : ['en'],
    subtitles: entry.subtitles.map((sub, idx) => ({
      id: `sub-${contentId}-${sub.languageCode}`,
      languageCode: sub.languageCode,
      label: sub.label,
      url: sub.url,
      isDefault: idx === 0,
    })),
    licenseType: 'public_domain',
    attributionText: entry.attributionText,
    expiresAt: new Date(Date.now() + 900_000).toISOString(),
  };
}
