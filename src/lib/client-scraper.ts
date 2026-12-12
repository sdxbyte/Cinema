import type { AuthorizedPlaybackPayload, MediaFormat, MovieItem, SeriesItem } from '../../packages/shared/src/types.ts';
import type { SCRAPED_SEED as ScrapedSeedType } from '../../packages/database/src/scraped-seed.ts';
import {
  type ExtractedSubtitleTrack,
  extractArchiveSubtitleTracks,
  extractExplicitMetadataLanguages,
  extractLanguageHintFromOverview,
  extractYearFromText,
  getArchiveYearBounds,
  isEnglishOrHindiCode,
  isEnglishOrHindiCompatible,
  languageCodesMatch,
  matchArchiveVideoVariants,
  matchesYearRange,
  MIN_FEATURE_MOVIE_SECONDS,
  MIN_SERIES_EPISODE_SECONDS,
  MIN_SERIES_EPISODES,
  normalizeLanguageCode,
  parseAudioLanguagesFromText,
  prioritizeEnglishAndHindiSubtitles,
  STRICT_MOVIE_ONLY_EXCLUSION_RX,
  STRICT_NON_MOVIE_OR_SERIES_RX,
} from '../../services/metadata/src/language-utils.ts';
import { loadCatalogCache, saveCatalogCache } from './offline-downloads.ts';

export interface StandaloneMediaEntry {
  streamUrl: string;
  format: MediaFormat;
  qualityLabel?: string;
  durationSeconds: number;
  fileSizeBytes: number;
  attributionText: string;
  audioTracks: string[];
  availableStreams?: AuthorizedPlaybackPayload['availableStreams'];
  subtitles: ExtractedSubtitleTrack[];
  enrichedArchive?: boolean;
}

function buildStandaloneStreamsList(
  contentId: string,
  primary: {
    streamUrl: string;
    format: MediaFormat;
    qualityLabel?: string;
    fileSizeBytes: number;
    audioTracks: string[];
  },
  alternates: Array<{
    streamUrl: string;
    format: MediaFormat;
    qualityLabel?: string;
    fileSizeBytes: number;
    audioTracks: string[];
  }> = [],
): NonNullable<AuthorizedPlaybackPayload['availableStreams']> {
  const result: NonNullable<AuthorizedPlaybackPayload['availableStreams']> = [];
  const seenUrls = new Set<string>();
  const addVariant = (
    v: {
      streamUrl: string;
      format: MediaFormat;
      qualityLabel?: string;
      fileSizeBytes: number;
      audioTracks: string[];
    },
    idx: number,
  ) => {
    if (!v.streamUrl || seenUrls.has(v.streamUrl)) return;
    seenUrls.add(v.streamUrl);
    result.push({
      assetId: idx === 0 ? `standalone-${contentId}` : `standalone-${contentId}-alt-${idx}`,
      qualityLabel: v.qualityLabel || (v.format === 'mkv' ? 'Original MKV' : '720p'),
      streamUrl: v.streamUrl,
      format: v.format,
      fileSizeBytes: v.fileSizeBytes,
      audioTracks: v.audioTracks.length > 0 ? v.audioTracks : ['en'],
    });
  };
  addVariant(primary, 0);
  alternates.forEach((alt, i) => addVariant(alt, i + 1));
  return result;
}

export interface StandaloneScrapeResult {
  movies: MovieItem[];
  series: SeriesItem[];
  addedMovies: number;
  addedSeries: number;
  sourcesChecked: string[];
  sourceCounts: {
    internetArchiveMovies: number;
    internetArchiveSeries: number;
    wikiFlix: number;
    agentReachExa: number;
  };
}

const STANDALONE_MEDIA_INDEX_CACHE_KEY = 'standalone_media_index_v3';
const standaloneMediaIndex = new Map<string, StandaloneMediaEntry>();
let standaloneIndexHydrated = false;
let hasCompletedLiveHomeScrape = false;
let cachedStandaloneCatalog: { movies: MovieItem[]; series: SeriesItem[]; fetchedAt: number } | null = null;

export function isStrictEnHiCatalogMovie(m: MovieItem, audioTracks?: string[] | null): boolean {
  const txt = `${m.title} ${m.overview || ''} ${m.id}`;
  if (typeof m.runtimeMinutes === 'number' && m.runtimeMinutes > 0 && m.runtimeMinutes < 40) return false;
  if (STRICT_NON_MOVIE_OR_SERIES_RX.test(txt) || STRICT_MOVIE_ONLY_EXCLUSION_RX.test(txt)) return false;
  const entry = standaloneMediaIndex.get(`movie:${m.id}`);
  return isEnglishOrHindiCompatible({
    language: m.language,
    audioTracks: audioTracks ?? entry?.audioTracks,
    title: m.title,
    overview: m.overview,
    streamUrl: entry?.streamUrl,
  });
}

export function isStrictEnHiCatalogSeries(s: SeriesItem): boolean {
  const txt = `${s.title} ${s.overview || ''} ${s.id}`;
  if (STRICT_NON_MOVIE_OR_SERIES_RX.test(txt)) return false;
  const eps = s.seasons.flatMap((sea) => sea.episodes);
  if (eps.length < MIN_SERIES_EPISODES) return false;
  const epAudio = eps.flatMap((ep) => standaloneMediaIndex.get(`episode:${ep.id}`)?.audioTracks || []);
  const firstEpStream = eps[0] ? standaloneMediaIndex.get(`episode:${eps[0].id}`)?.streamUrl : undefined;
  return isEnglishOrHindiCompatible({
    language: s.language,
    audioTracks: epAudio,
    title: s.title,
    overview: s.overview,
    streamUrl: firstEpStream,
  });
}

function hydrateBundledSeedCatalogFromData(
  seedData: typeof ScrapedSeedType,
): { movies: MovieItem[]; series: SeriesItem[] } {
  const now = new Date().toISOString();
  const featuredIndex = Math.max(
    0,
    seedData.movies.findIndex(
      (m) => (m.releaseYear || 0) >= 2020 && ((m.subtitles?.length || 0) > 0 || Boolean(m.subtitleUrl)),
    ),
  );
  const movies: MovieItem[] = seedData.movies.map((m, idx) => {
    const id = m.externalRef;
    const rawSubs: ExtractedSubtitleTrack[] =
      m.subtitles && m.subtitles.length > 0
        ? m.subtitles
        : m.subtitleUrl
          ? [{ languageCode: 'en', label: 'English', format: m.subtitleUrl.endsWith('.srt') ? 'srt' : 'vtt', url: m.subtitleUrl }]
          : [];
    const subs = prioritizeEnglishAndHindiSubtitles(rawSubs.filter((s) => isEnglishOrHindiCode(s.languageCode)));
    const primaryAudio = (
      m.audioTracks && m.audioTracks.length > 0
        ? m.audioTracks
        : parseAudioLanguagesFromText(
            [m.language, m.title, m.streamUrl],
            normalizeLanguageCode(m.language, 'en'),
          )
    ).filter(isEnglishOrHindiCode);
    const availableStreams = buildStandaloneStreamsList(
      id,
      {
        streamUrl: m.streamUrl,
        format: m.format,
        qualityLabel: m.qualityLabel || '720p',
        fileSizeBytes: m.fileSizeBytes,
        audioTracks: primaryAudio,
      },
      (m.alternateAssets || []).map((a) => ({
        ...a,
        audioTracks: a.audioTracks.filter(isEnglishOrHindiCode),
      })),
    );
    const detectedAudio = Array.from(
      new Set([...primaryAudio, ...availableStreams.flatMap((s) => s.audioTracks)]),
    ).filter(isEnglishOrHindiCode);
    standaloneMediaIndex.set(`movie:${id}`, {
      streamUrl: m.streamUrl,
      format: m.format,
      qualityLabel: m.qualityLabel || '720p',
      durationSeconds: m.durationSeconds,
      fileSizeBytes: m.fileSizeBytes,
      attributionText: m.attributionText,
      audioTracks: detectedAudio,
      availableStreams,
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
        formats: Array.from(new Set(availableStreams.map((s) => s.format))),
        qualities: [m.qualityLabel || '720p'],
        maxFileSizeBytes: m.fileSizeBytes,
      },
      subtitleLanguages: subs.map((s) => s.languageCode),
    };
  });

  const series: SeriesItem[] = seedData.series.map((s) => {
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
            const epPrimaryAudio = (
              ep.audioTracks && ep.audioTracks.length > 0
                ? ep.audioTracks
                : [normalizeLanguageCode(s.language, 'en')]
            ).filter(isEnglishOrHindiCode);
            const epStreams = buildStandaloneStreamsList(
              epId,
              {
                streamUrl: ep.streamUrl,
                format: ep.format,
                qualityLabel: '720p',
                fileSizeBytes: ep.fileSizeBytes,
                audioTracks: epPrimaryAudio,
              },
              (ep.alternateAssets || []).map((a) => ({
                ...a,
                audioTracks: a.audioTracks.filter(isEnglishOrHindiCode),
              })),
            );
            const mergedEpAudio = Array.from(
              new Set([...epPrimaryAudio, ...epStreams.flatMap((st) => st.audioTracks)]),
            ).filter(isEnglishOrHindiCode);
            const epSubs = prioritizeEnglishAndHindiSubtitles(
              (ep.subtitles || []).filter((sub) => isEnglishOrHindiCode(sub.languageCode)),
            );
            standaloneMediaIndex.set(`episode:${epId}`, {
              streamUrl: ep.streamUrl,
              format: ep.format,
              qualityLabel: '720p',
              durationSeconds: ep.durationSeconds,
              fileSizeBytes: ep.fileSizeBytes,
              attributionText: `${s.sourceSite} (Public Domain)`,
              audioTracks: mergedEpAudio,
              availableStreams: epStreams,
              subtitles: epSubs,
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

let bundledSeedCatalogCache: { movies: MovieItem[]; series: SeriesItem[] } | null = null;
let bundledSeedCatalogPromise: Promise<{ movies: MovieItem[]; series: SeriesItem[] }> | null = null;

export async function getBundledSeedCatalog(): Promise<{ movies: MovieItem[]; series: SeriesItem[] }> {
  if (bundledSeedCatalogCache) {
    return bundledSeedCatalogCache;
  }
  if (!bundledSeedCatalogPromise) {
    bundledSeedCatalogPromise = import('../../packages/database/src/scraped-seed.ts').then((mod) => {
      const hydrated = hydrateBundledSeedCatalogFromData(mod.SCRAPED_SEED);
      bundledSeedCatalogCache = hydrated;
      if (!cachedStandaloneCatalog || (cachedStandaloneCatalog.movies.length === 0 && cachedStandaloneCatalog.series.length === 0)) {
        cachedStandaloneCatalog = {
          movies: hydrated.movies,
          series: hydrated.series,
          fetchedAt: cachedStandaloneCatalog?.fetchedAt || 0,
        };
      }
      return hydrated;
    });
  }
  return bundledSeedCatalogPromise;
}

export async function hydrateStandaloneMediaIndex(cachedCatalog?: {
  movies?: MovieItem[];
  series?: SeriesItem[];
}): Promise<number> {
  if (cachedCatalog && (cachedCatalog.movies?.length || cachedCatalog.series?.length)) {
    const prevMovies = cachedStandaloneCatalog?.movies || [];
    const prevSeries = cachedStandaloneCatalog?.series || [];
    const mergedMovies = [...prevMovies];
    for (const m of cachedCatalog.movies || []) {
      if (!isStrictEnHiCatalogMovie(m)) continue;
      if (!mergedMovies.some((x) => x.id === m.id)) mergedMovies.push(m);
    }
    const mergedSeries = [...prevSeries];
    for (const s of cachedCatalog.series || []) {
      if (!isStrictEnHiCatalogSeries(s)) continue;
      if (!mergedSeries.some((x) => x.id === s.id)) mergedSeries.push(s);
    }
    cachedStandaloneCatalog = {
      movies: mergedMovies,
      series: mergedSeries,
      fetchedAt: cachedStandaloneCatalog?.fetchedAt || Date.now(),
    };
  }

  if (standaloneIndexHydrated || typeof indexedDB === 'undefined') {
    return 0;
  }
  standaloneIndexHydrated = true;
  try {
    const saved = await loadCatalogCache<Array<[string, StandaloneMediaEntry]>>(STANDALONE_MEDIA_INDEX_CACHE_KEY);
    if (!Array.isArray(saved)) return 0;
    let restored = 0;
    for (const pair of saved) {
      if (Array.isArray(pair) && typeof pair[0] === 'string' && pair[1]?.streamUrl) {
        if (!standaloneMediaIndex.has(pair[0])) {
          standaloneMediaIndex.set(pair[0], pair[1]);
          restored += 1;
        }
      }
    }
    return restored;
  } catch {
    return 0;
  }
}

async function persistStandaloneMediaIndex(): Promise<void> {
  if (typeof indexedDB === 'undefined') return;
  try {
    const entries = Array.from(standaloneMediaIndex.entries()).slice(-800);
    await saveCatalogCache(STANDALONE_MEDIA_INDEX_CACHE_KEY, entries);
  } catch {
    // Ignore storage quota errors
  }
}

function parseSeasonEpisodeFromName(name: string): { seasonNumber: number; episodeNumber: number | null } {
  const sxe = /(?:^|[^a-zA-Z0-9])S(\d{1,2})\s*[Ex_-]?(\d{1,3})(?=$|[^a-zA-Z0-9])/i.exec(name);
  if (sxe) {
    return {
      seasonNumber: Math.max(1, Number.parseInt(sxe[1], 10)),
      episodeNumber: Number.parseInt(sxe[2], 10),
    };
  }
  const epOnly = /(?:^|[^a-zA-Z0-9])(?:Ep(?:isode)?|Part|Chapter|E)\s*0*(\d{1,3})(?=$|[^a-zA-Z0-9])/i.exec(name);
  if (epOnly) {
    return { seasonNumber: 1, episodeNumber: Number.parseInt(epOnly[1], 10) };
  }
  return { seasonNumber: 1, episodeNumber: null };
}

const ARCHIVE_LANG_QUERIES: Record<string, string> = {
  hi: '(language:Hindi OR language:hin OR language:hi)',
  en: '(language:English OR language:eng OR language:en)',
};

function stripHtml(text: string): string {
  return text.replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ').trim();
}

function isSafeHttpUrl(rawUrl: string | null | undefined): rawUrl is string {
  if (!rawUrl) return false;
  try {
    const u = new URL(rawUrl);
    if (u.protocol !== 'https:' && u.protocol !== 'http:') return false;
    const host = u.hostname.toLowerCase();
    if (
      host === 'localhost' ||
      host === '127.0.0.1' ||
      host === '::1' ||
      host === '169.254.169.254' ||
      host.startsWith('10.') ||
      host.startsWith('192.168.') ||
      /^172\.(1[6-9]|2\d|3[0-1])\./.test(host)
    ) {
      return false;
    }
    return true;
  } catch {
    return false;
  }
}

function normalizeClientTitleKey(title: string, lang: string): string {
  return `${title.split(':')[0].toLowerCase().replace(/[^a-z0-9]+/g, '')}:${lang}`;
}

async function fetchArchiveMovies(
  query?: string,
  limit = 10,
  page = 1,
  language?: string,
  yearRange?: string,
): Promise<MovieItem[]> {
  const cleanQ = query?.replace(/["()]/g, ' ').trim();
  const cols =
    '(collection:feature_films OR collection:classic_cinema OR collection:drive_in_movies OR collection:opensource_movies OR collection:moviesandfilms OR collection:independent_films OR collection:sci-fi_horror OR collection:film_noir OR collection:comedy_films OR collection:cultfilms OR (licenseurl:*creativecommons* AND (subject:"feature film" OR subject:"full movie")))';
  const exclusions = '-collection:tvarchive -collection:tvnews -title:"DT"';
  const normTarget = language && language !== 'all' ? normalizeLanguageCode(language, '') : '';
  if (normTarget && !isEnglishOrHindiCode(normTarget)) return [];
  const enHiOnlyFilter = `(${ARCHIVE_LANG_QUERIES.en} OR ${ARCHIVE_LANG_QUERIES.hi})`;
  const langClause =
    normTarget && ARCHIVE_LANG_QUERIES[normTarget]
      ? ` AND ${ARCHIVE_LANG_QUERIES[normTarget]}`
      : !cleanQ && page % 2 === 0
        ? ` AND ${ARCHIVE_LANG_QUERIES.hi}`
        : ` AND ${enHiOnlyFilter}`;
  const yearClause = getArchiveYearBounds(yearRange && yearRange !== 'all' ? yearRange : !cleanQ && page % 2 === 1 ? '2000-2026' : undefined);
  const qExpr = cleanQ
    ? `(${cleanQ}) AND ${cols} AND ${exclusions} AND mediatype:movies${langClause}${yearClause}`
    : `${cols} AND ${exclusions} AND mediatype:movies${langClause}${yearClause}`;

  const resp = await fetch(
    `https://archive.org/advancedsearch.php?q=${encodeURIComponent(qExpr)}&fl[]=identifier,title,year,description,language&sort[]=downloads+desc&rows=${limit + 12}&page=${page}&output=json`,
    { signal: AbortSignal.timeout(5500) },
  );
  if (!resp.ok) return [];
  const data = (await resp.json()) as {
    response?: { docs?: Array<{ identifier: string; title?: string; year?: string | number; description?: string | string[]; language?: string | string[] }> };
  };
  const docs = (data.response?.docs || []).slice(0, limit + 10);
  const items = await Promise.all(
    docs.map(async (doc): Promise<MovieItem | null> => {
      try {
        const docExplicitLangs = extractExplicitMetadataLanguages(doc.language);
        if (docExplicitLangs.some((code) => !isEnglishOrHindiCode(code))) return null;

        const title = (doc.title || doc.identifier).trim().slice(0, 180);
        const rawDesc = Array.isArray(doc.description) ? doc.description.join(' ') : doc.description || '';
        const overview = stripHtml(rawDesc).slice(0, 500) || 'Public-domain or open-license feature film from Internet Archive.';
        if (
          /^\d{4}$/.test(title) ||
          STRICT_MOVIE_ONLY_EXCLUSION_RX.test(`${title} ${overview}`) ||
          STRICT_NON_MOVIE_OR_SERIES_RX.test(`${title} ${overview}`)
        ) {
          return null;
        }

        const [filesRes, metaRes] = await Promise.all([
          fetch(`https://archive.org/metadata/${encodeURIComponent(doc.identifier)}/files`, {
            signal: AbortSignal.timeout(4000),
          }),
          fetch(`https://archive.org/metadata/${encodeURIComponent(doc.identifier)}/metadata`, {
            signal: AbortSignal.timeout(3000),
          }).catch(() => null),
        ]);
        if (!filesRes.ok) return null;
        const filesJson = (await filesRes.json()) as { result?: Array<{ name: string; format?: string; size?: string; length?: string }> };
        const files = filesJson.result || [];

        let rawMetaLang: unknown = doc.language;
        let rawMetaSubject: unknown;
        if (metaRes && metaRes.ok) {
          try {
            const mj = (await metaRes.json()) as { result?: { language?: string | string[]; subject?: string | string[] } };
            if (mj.result?.language !== undefined) rawMetaLang = mj.result.language;
            rawMetaSubject = mj.result?.subject;
          } catch {
            // Optional metadata parse fallback
          }
        }
        const metaLangs = extractExplicitMetadataLanguages(rawMetaLang);
        if (metaLangs.some((code) => !isEnglishOrHindiCode(code))) return null;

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
        const lang =
          metaLangs.find(isEnglishOrHindiCode) ||
          docExplicitLangs.find(isEnglishOrHindiCode) ||
          (extractLanguageHintFromOverview(overview) && isEnglishOrHindiCode(extractLanguageHintFromOverview(overview))
            ? extractLanguageHintFromOverview(overview)!
            : '');
        const matchedVariants = matchArchiveVideoVariants(files, doc.identifier, lang || 'en', mp4.name, `${doc.language || ''} ${title}`);
        const matchedPrimary = matchedVariants.variants.find((v) => v.url === streamUrl);
        const baseAudio = parseAudioLanguagesFromText([rawMetaLang as string, title, mp4.name], lang).filter(isEnglishOrHindiCode);
        const primaryStreamAudio = matchedPrimary ? matchedPrimary.audioTracks.filter(isEnglishOrHindiCode) : baseAudio;
        const mergedAudio = Array.from(
          new Set([...primaryStreamAudio, ...matchedVariants.variants.flatMap((v) => v.audioTracks)]),
        ).filter(isEnglishOrHindiCode);
        const effectiveLang = lang || mergedAudio[0] || '';

        if (
          !isEnglishOrHindiCompatible({
            language: effectiveLang,
            audioTracks: mergedAudio,
            title,
            overview,
            streamUrl,
            metadataLanguage: rawMetaLang,
            subject: rawMetaSubject,
            fileNames: files.map((f) => f.name),
          })
        ) {
          return null;
        }

        const primaryQualityLabel = matchedPrimary?.qualityLabel || '720p';
        const availableStreams = buildStandaloneStreamsList(
          id,
          {
            streamUrl,
            format: 'mp4',
            qualityLabel: primaryQualityLabel,
            fileSizeBytes: Number.isFinite(sizeBytes) ? sizeBytes : 0,
            audioTracks: primaryStreamAudio,
          },
          matchedVariants.variants.map((v) => ({
            streamUrl: v.url,
            format: v.format,
            qualityLabel: v.qualityLabel,
            fileSizeBytes: v.fileSizeBytes,
            audioTracks: v.audioTracks.filter(isEnglishOrHindiCode),
          })),
        );
        const subtitles = extractArchiveSubtitleTracks(files, doc.identifier, effectiveLang);

        standaloneMediaIndex.set(`movie:${id}`, {
          streamUrl,
          format: 'mp4',
          qualityLabel: primaryQualityLabel,
          durationSeconds: durSec,
          fileSizeBytes: Number.isFinite(sizeBytes) ? sizeBytes : 0,
          attributionText: 'Internet Archive (Open Cinema)',
          audioTracks: mergedAudio,
          availableStreams,
          subtitles,
          enrichedArchive: true,
        });

        return {
          id,
          tmdbId: null,
          title,
          originalTitle: null,
          overview,
          releaseYear: parsedYear,
          runtimeMinutes: Math.max(40, Math.round(durSec / 60)),
          language: effectiveLang,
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
            formats: Array.from(new Set(availableStreams.map((s) => s.format))),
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

async function fetchArchiveHindiMovies(
  query?: string,
  limit = 8,
  page = 1,
  language?: string,
  yearRange?: string,
): Promise<MovieItem[]> {
  const normTarget = language && language !== 'all' ? normalizeLanguageCode(language, '') : '';
  if (normTarget && normTarget !== 'hi') return [];
  const cleanQ = query?.replace(/["()]/g, ' ').trim();
  const cols =
    '(collection:feature_films OR collection:moviesandfilms OR collection:opensource_movies OR collection:bollywood OR collection:hindicinema OR collection:indian_cinema OR subject:"hindi movie" OR subject:"hindi film")';
  const exclusions = '-collection:tvarchive -collection:tvnews -title:"DT"';
  const yearClause = yearRange && yearRange !== 'all' ? getArchiveYearBounds(yearRange) : '';
  const qExpr = cleanQ
    ? `(${cleanQ}) AND ${cols} AND ${exclusions} AND mediatype:movies AND ${ARCHIVE_LANG_QUERIES.hi}${yearClause}`
    : `${cols} AND ${exclusions} AND mediatype:movies AND ${ARCHIVE_LANG_QUERIES.hi}${yearClause}`;

  const resp = await fetch(
    `https://archive.org/advancedsearch.php?q=${encodeURIComponent(qExpr)}&fl[]=identifier,title,year,description,language&sort[]=downloads+desc&rows=${limit + 10}&page=${page}&output=json`,
    { signal: AbortSignal.timeout(5500) },
  );
  if (!resp.ok) return [];
  const data = (await resp.json()) as {
    response?: { docs?: Array<{ identifier: string; title?: string; year?: string | number; description?: string | string[]; language?: string | string[] }> };
  };
  const docs = (data.response?.docs || []).slice(0, limit + 8);
  const items = await Promise.all(
    docs.map(async (doc): Promise<MovieItem | null> => {
      try {
        const docExplicitLangs = extractExplicitMetadataLanguages(doc.language);
        if (docExplicitLangs.some((code) => !isEnglishOrHindiCode(code))) return null;

        const title = (doc.title || doc.identifier).trim().slice(0, 180);
        const rawDesc = Array.isArray(doc.description) ? doc.description.join(' ') : doc.description || '';
        const overview = stripHtml(rawDesc).slice(0, 500) || 'Hindi feature film from Internet Archive.';
        if (
          /^\d{4}$/.test(title) ||
          STRICT_MOVIE_ONLY_EXCLUSION_RX.test(`${title} ${overview}`) ||
          STRICT_NON_MOVIE_OR_SERIES_RX.test(`${title} ${overview}`)
        ) {
          return null;
        }

        const [filesRes, metaRes] = await Promise.all([
          fetch(`https://archive.org/metadata/${encodeURIComponent(doc.identifier)}/files`, {
            signal: AbortSignal.timeout(4000),
          }),
          fetch(`https://archive.org/metadata/${encodeURIComponent(doc.identifier)}/metadata`, {
            signal: AbortSignal.timeout(3000),
          }).catch(() => null),
        ]);
        if (!filesRes.ok) return null;
        const filesJson = (await filesRes.json()) as { result?: Array<{ name: string; format?: string; size?: string; length?: string }> };
        const files = filesJson.result || [];

        let rawMetaLang: unknown = doc.language;
        let rawMetaSubject: unknown;
        if (metaRes && metaRes.ok) {
          try {
            const mj = (await metaRes.json()) as { result?: { language?: string | string[]; subject?: string | string[] } };
            if (mj.result?.language !== undefined) rawMetaLang = mj.result.language;
            rawMetaSubject = mj.result?.subject;
          } catch {
            // Optional metadata parse fallback
          }
        }
        const metaLangs = extractExplicitMetadataLanguages(rawMetaLang);
        if (metaLangs.some((code) => !isEnglishOrHindiCode(code))) return null;

        const videoFile = files
          .filter(
            (f) =>
              /\.(mp4|mkv|webm)$/i.test(f.name) &&
              !f.name.toLowerCase().includes('.ia.mp4') &&
              !/trailer|teaser|sample|preview/i.test(f.name),
          )
          .sort((a, b) => {
            const aMp4 = a.name.toLowerCase().endsWith('.mp4') ? 1 : 0;
            const bMp4 = b.name.toLowerCase().endsWith('.mp4') ? 1 : 0;
            if (aMp4 !== bMp4) return bMp4 - aMp4;
            return Number.parseInt(b.size || '0', 10) - Number.parseInt(a.size || '0', 10);
          })[0];
        if (!videoFile) return null;

        const sizeBytes = videoFile.size ? Number.parseInt(videoFile.size, 10) : 0;
        const durSec = videoFile.length ? Math.round(Number.parseFloat(videoFile.length)) : 0;
        if (!Number.isFinite(durSec) || durSec < MIN_FEATURE_MOVIE_SECONDS) return null;
        if (sizeBytes > 0 && sizeBytes < 15_000_000) return null;

        const fmt: MediaFormat = videoFile.name.toLowerCase().endsWith('.mkv')
          ? 'mkv'
          : videoFile.name.toLowerCase().endsWith('.webm')
            ? 'webm'
            : 'mp4';
        const id = `ia-hi-movie:${doc.identifier}`;
        const streamUrl = `https://archive.org/download/${encodeURIComponent(doc.identifier)}/${videoFile.name
          .split('/')
          .map(encodeURIComponent)
          .join('/')}`;
        if (!isSafeHttpUrl(streamUrl)) return null;
        const posterUrl = `https://archive.org/services/img/${encodeURIComponent(doc.identifier)}`;
        const parsedYear = extractYearFromText(title, doc.year, overview);
        const lang = metaLangs.find((c) => c === 'hi') || docExplicitLangs.find((c) => c === 'hi') || 'hi';
        const matchedVariants = matchArchiveVideoVariants(files, doc.identifier, lang, videoFile.name, `${doc.language || ''} ${title}`);
        const matchedPrimary = matchedVariants.variants.find((v) => v.url === streamUrl);
        const baseAudio = parseAudioLanguagesFromText([rawMetaLang as string, title, videoFile.name], lang).filter(isEnglishOrHindiCode);
        const primaryStreamAudio = matchedPrimary ? matchedPrimary.audioTracks.filter(isEnglishOrHindiCode) : baseAudio;
        const mergedAudio = Array.from(
          new Set([...primaryStreamAudio, ...matchedVariants.variants.flatMap((v) => v.audioTracks)]),
        ).filter(isEnglishOrHindiCode);

        if (
          !isEnglishOrHindiCompatible({
            language: lang,
            audioTracks: mergedAudio,
            title,
            overview,
            streamUrl,
            metadataLanguage: rawMetaLang,
            subject: rawMetaSubject,
            fileNames: files.map((f) => f.name),
          })
        ) {
          return null;
        }

        const primaryQualityLabel = matchedPrimary?.qualityLabel || (fmt === 'mkv' ? 'Original MKV' : '720p');
        const availableStreams = buildStandaloneStreamsList(
          id,
          {
            streamUrl,
            format: fmt,
            qualityLabel: primaryQualityLabel,
            fileSizeBytes: Number.isFinite(sizeBytes) ? sizeBytes : 0,
            audioTracks: primaryStreamAudio,
          },
          matchedVariants.variants.map((v) => ({
            streamUrl: v.url,
            format: v.format,
            qualityLabel: v.qualityLabel,
            fileSizeBytes: v.fileSizeBytes,
            audioTracks: v.audioTracks.filter(isEnglishOrHindiCode),
          })),
        );
        const subtitles = extractArchiveSubtitleTracks(files, doc.identifier, lang);

        standaloneMediaIndex.set(`movie:${id}`, {
          streamUrl,
          format: fmt,
          qualityLabel: primaryQualityLabel,
          durationSeconds: durSec,
          fileSizeBytes: Number.isFinite(sizeBytes) ? sizeBytes : 0,
          attributionText: 'Internet Archive Hindi (Open Cinema)',
          audioTracks: mergedAudio,
          availableStreams,
          subtitles,
          enrichedArchive: true,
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
            attributionText: 'Internet Archive Hindi',
            formats: Array.from(new Set(availableStreams.map((s) => s.format))),
            qualities: [primaryQualityLabel],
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

async function resolveClientArchiveSeries(
  identifier: string,
  meta: {
    externalRef: string;
    attributionLabel: string;
    title: string;
    year?: number | string | null;
    overview?: string;
    language?: string | string[];
  },
): Promise<SeriesItem | null> {
  try {
    const docExplicitLangs = extractExplicitMetadataLanguages(meta.language);
    if (docExplicitLangs.some((code) => !isEnglishOrHindiCode(code))) return null;

    const showTitle = meta.title.trim().slice(0, 180);
    const overview = stripHtml(meta.overview || '').slice(0, 500) || 'Television & episodic series.';
    if (showTitle.length < 4 || /^\d{4}$/.test(showTitle) || STRICT_NON_MOVIE_OR_SERIES_RX.test(`${showTitle} ${overview}`)) {
      return null;
    }

    const [filesRes, metaRes] = await Promise.all([
      fetch(`https://archive.org/metadata/${encodeURIComponent(identifier)}/files`, {
        signal: AbortSignal.timeout(4500),
      }),
      fetch(`https://archive.org/metadata/${encodeURIComponent(identifier)}/metadata`, {
        signal: AbortSignal.timeout(3000),
      }).catch(() => null),
    ]);
    if (!filesRes.ok) return null;
    const filesJson = (await filesRes.json()) as {
      result?: Array<{ name: string; size?: string; length?: string; height?: string }>;
    };
    const allFiles = filesJson.result || [];

    let rawMetaLang: unknown = meta.language;
    let rawMetaSubject: unknown;
    let metaTitle = showTitle;
    let metaDesc = overview;
    if (metaRes && metaRes.ok) {
      try {
        const mj = (await metaRes.json()) as {
          result?: { title?: string; description?: string | string[]; language?: string | string[]; subject?: string | string[] };
        };
        if (mj.result?.language !== undefined) rawMetaLang = mj.result.language;
        rawMetaSubject = mj.result?.subject;
        if (mj.result?.title) metaTitle = String(mj.result.title).trim().slice(0, 180);
        if (mj.result?.description) {
          const d = Array.isArray(mj.result.description) ? mj.result.description.join(' ') : mj.result.description;
          metaDesc = stripHtml(d).slice(0, 500) || overview;
        }
      } catch {
        // Optional metadata parse fallback
      }
    }
    const metaLangs = extractExplicitMetadataLanguages(rawMetaLang);
    if (metaLangs.some((code) => !isEnglishOrHindiCode(code))) return null;

    const candidateVideos = allFiles
      .filter(
        (f) =>
          /\.(mp4|mkv|webm)$/i.test(f.name) &&
          !f.name.toLowerCase().includes('.ia.mp4') &&
          !/trailer|teaser|sample|promo/i.test(f.name) &&
          (f.length ? Number.parseFloat(f.length) >= MIN_SERIES_EPISODE_SECONDS : true),
      )
      .sort((a, b) => {
        const aMp4 = a.name.toLowerCase().endsWith('.mp4') ? 1 : 0;
        const bMp4 = b.name.toLowerCase().endsWith('.mp4') ? 1 : 0;
        if (aMp4 !== bMp4) return bMp4 - aMp4;
        return a.name.localeCompare(b.name);
      });

    if (candidateVideos.length < MIN_SERIES_EPISODES) return null;

    const lang =
      metaLangs.find(isEnglishOrHindiCode) ||
      docExplicitLangs.find(isEnglishOrHindiCode) ||
      (extractLanguageHintFromOverview(metaDesc) && isEnglishOrHindiCode(extractLanguageHintFromOverview(metaDesc))
        ? extractLanguageHintFromOverview(metaDesc)!
        : '') ||
      parseAudioLanguagesFromText([metaTitle, metaDesc], '')[0] ||
      '';

    if (
      !isEnglishOrHindiCompatible({
        language: lang,
        title: metaTitle,
        overview: metaDesc,
        metadataLanguage: rawMetaLang,
        subject: rawMetaSubject,
        fileNames: allFiles.map((f) => f.name),
      })
    ) {
      return null;
    }

    const posterUrl = `https://archive.org/services/img/${encodeURIComponent(identifier)}`;
    const parsedSeriesYear = extractYearFromText(metaTitle, meta.year, metaDesc);

    const groupedBySlot = new Map<string, Array<(typeof candidateVideos)[number]>>();
    let fallbackEpCounter = 0;
    for (const f of candidateVideos) {
      const durSec = f.length ? Number.parseFloat(f.length) : 0;
      if (!Number.isFinite(durSec) || durSec < MIN_SERIES_EPISODE_SECONDS) continue;
      const se = parseSeasonEpisodeFromName(f.name);
      const seaNum = se.seasonNumber;
      const epNum = se.episodeNumber ?? ++fallbackEpCounter;
      const slotKey = `${seaNum}:${epNum}`;
      const list = groupedBySlot.get(slotKey) || [];
      list.push(f);
      groupedBySlot.set(slotKey, list);
    }

    const rawEpisodes = Array.from(groupedBySlot.entries())
      .slice(0, 36)
      .map(([slotKey, slotFiles]) => {
        const [seaStr, epStr] = slotKey.split(':');
        const seaNum = Number.parseInt(seaStr, 10);
        const epNum = Number.parseInt(epStr, 10);
        const primary = slotFiles[0];
        const durSec = primary.length ? Number.parseFloat(primary.length) : 0;
        const seasonId = `${meta.externalRef}:s${seaNum}`;
        const epId = `${meta.externalRef}:s${seaNum}ep${epNum}`;
        const streamUrl = `https://archive.org/download/${encodeURIComponent(identifier)}/${primary.name
          .split('/')
          .map(encodeURIComponent)
          .join('/')}`;
        if (!isSafeHttpUrl(streamUrl)) return null;
        const primaryFmt: MediaFormat = primary.name.toLowerCase().endsWith('.mkv')
          ? 'mkv'
          : primary.name.toLowerCase().endsWith('.webm')
            ? 'webm'
            : 'mp4';
        const sizeBytes = primary.size ? Number.parseInt(primary.size, 10) : 0;
        const epSubtitles = extractArchiveSubtitleTracks(allFiles, identifier, lang, primary.name);
        const epMatched = matchArchiveVideoVariants(allFiles, identifier, lang, primary.name, `${rawMetaLang || ''} ${metaTitle}`);
        const epBaseAudio = parseAudioLanguagesFromText([String(rawMetaLang || ''), metaTitle, primary.name], lang).filter(isEnglishOrHindiCode);
        const altVariants = [
          ...slotFiles.slice(1).map((alt) => {
            const altUrl = `https://archive.org/download/${encodeURIComponent(identifier)}/${alt.name
              .split('/')
              .map(encodeURIComponent)
              .join('/')}`;
            const altFmt: MediaFormat = alt.name.toLowerCase().endsWith('.mkv')
              ? 'mkv'
              : alt.name.toLowerCase().endsWith('.webm')
                ? 'webm'
                : 'mp4';
            return {
              streamUrl: altUrl,
              format: altFmt,
              qualityLabel: altFmt === 'mkv' ? 'Original MKV' : '720p',
              fileSizeBytes: alt.size ? Number.parseInt(alt.size, 10) : 0,
              audioTracks: epBaseAudio.length > 0 ? epBaseAudio : ['en'],
            };
          }),
          ...epMatched.variants.map((v) => ({
            streamUrl: v.url,
            format: v.format,
            qualityLabel: v.qualityLabel,
            fileSizeBytes: v.fileSizeBytes,
            audioTracks: v.audioTracks.filter(isEnglishOrHindiCode),
          })),
        ].filter((v) => isSafeHttpUrl(v.streamUrl));

        const primaryQual = primaryFmt === 'mkv' ? 'Original MKV' : '720p';
        const epStreams = buildStandaloneStreamsList(
          epId,
          {
            streamUrl,
            format: primaryFmt,
            qualityLabel: primaryQual,
            fileSizeBytes: Number.isFinite(sizeBytes) ? sizeBytes : 0,
            audioTracks: epBaseAudio,
          },
          altVariants,
        );
        const epAudio = Array.from(new Set([...epBaseAudio, ...epStreams.flatMap((st) => st.audioTracks)])).filter(isEnglishOrHindiCode);
        if (epAudio.length === 0) return null;
        standaloneMediaIndex.set(`episode:${epId}`, {
          streamUrl,
          format: primaryFmt,
          qualityLabel: primaryQual,
          durationSeconds: durSec,
          fileSizeBytes: Number.isFinite(sizeBytes) ? sizeBytes : 0,
          attributionText: meta.attributionLabel,
          audioTracks: epAudio,
          availableStreams: epStreams,
          subtitles: epSubtitles,
          enrichedArchive: true,
        });
        return {
          id: epId,
          seriesId: meta.externalRef,
          seasonId,
          seasonNumber: seaNum,
          episodeNumber: epNum,
          title:
            primary.name
              .split('/')
              .pop()
              ?.replace(/\.(mp4|mkv|webm)$/i, '')
              .replace(/[_-]+/g, ' ') || `Episode ${epNum}`,
          overview: metaDesc,
          runtimeMinutes: Math.max(4, Math.round(durSec / 60)),
          stillUrl: posterUrl,
          airDate: null,
          availability: {
            playable: true,
            downloadable: true,
            licenseType: 'public_domain' as const,
            attributionText: meta.attributionLabel,
            formats: Array.from(new Set(epStreams.map((st) => st.format))),
            qualities: [primaryQual],
            maxFileSizeBytes: Number.isFinite(sizeBytes) ? sizeBytes : 0,
          },
          subtitleLanguages: epSubtitles.map((sub) => sub.languageCode),
        };
      })
      .filter((ep): ep is NonNullable<typeof ep> => ep !== null);

    if (rawEpisodes.length < MIN_SERIES_EPISODES) return null;

    const seasonMap = new Map<number, typeof rawEpisodes>();
    for (const ep of rawEpisodes) {
      const list = seasonMap.get(ep.seasonNumber) || [];
      list.push(ep);
      seasonMap.set(ep.seasonNumber, list);
    }
    const seasons = Array.from(seasonMap.entries())
      .sort((a, b) => a[0] - b[0])
      .map(([seaNum, eps]) => ({
        id: `${meta.externalRef}:s${seaNum}`,
        seriesId: meta.externalRef,
        seasonNumber: seaNum,
        title: `Season ${seaNum}`,
        overview: '',
        posterUrl,
        episodes: eps.sort((a, b) => a.episodeNumber - b.episodeNumber),
      }));

    return {
      id: meta.externalRef,
      tmdbId: null,
      title: metaTitle,
      overview: metaDesc,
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
      seasons,
    };
  } catch {
    return null;
  }
}

async function fetchArchiveSeries(
  query?: string,
  limit = 7,
  page = 1,
  language?: string,
  yearRange?: string,
): Promise<SeriesItem[]> {
  const cleanQ = query?.replace(/["()]/g, ' ').trim();
  const seriesPools = [
    '(collection:classic_tv OR collection:television OR collection:television_shows OR collection:tv_series)',
    '(subject:"complete series" OR subject:"television series" OR subject:"web series" OR subject:"tv series" OR title:"Complete Series" OR title:"Season 1")',
    '(collection:animationandcartoons OR subject:"animated series" OR subject:"miniseries" OR subject:"serial")',
  ];
  const cols = seriesPools[(page - 1) % seriesPools.length];
  const exclusions = '-collection:tvarchive -collection:tvnews -title:"DT"';
  const normTarget = language && language !== 'all' ? normalizeLanguageCode(language, '') : '';
  if (normTarget && !isEnglishOrHindiCode(normTarget)) return [];
  const enHiOnlyFilter = `(${ARCHIVE_LANG_QUERIES.en} OR ${ARCHIVE_LANG_QUERIES.hi})`;
  const langClause =
    normTarget && ARCHIVE_LANG_QUERIES[normTarget]
      ? ` AND ${ARCHIVE_LANG_QUERIES[normTarget]}`
      : !cleanQ && page % 2 === 0
        ? ` AND ${ARCHIVE_LANG_QUERIES.hi}`
        : ` AND ${enHiOnlyFilter}`;
  const yearClause = getArchiveYearBounds(yearRange && yearRange !== 'all' ? yearRange : !cleanQ && page % 2 === 1 ? '2000-2026' : undefined);
  const qExpr = cleanQ
    ? `(${cleanQ}) AND ${cols} AND ${exclusions} AND mediatype:movies${langClause}${yearClause}`
    : `${cols} AND ${exclusions} AND mediatype:movies${langClause}${yearClause}`;

  const resp = await fetch(
    `https://archive.org/advancedsearch.php?q=${encodeURIComponent(qExpr)}&fl[]=identifier,title,year,description,language&sort[]=downloads+desc&rows=${limit + 14}&page=${page}&output=json`,
    { signal: AbortSignal.timeout(5500) },
  );
  if (!resp.ok) return [];
  const data = (await resp.json()) as {
    response?: { docs?: Array<{ identifier: string; title?: string; year?: string | number; description?: string | string[]; language?: string | string[] }> };
  };
  const items = await Promise.all(
    (data.response?.docs || []).slice(0, limit + 12).map((doc) =>
      resolveClientArchiveSeries(doc.identifier, {
        externalRef: `ia-series:${doc.identifier}`,
        attributionLabel: 'Internet Archive TV (Public Domain)',
        title: doc.title || doc.identifier,
        year: doc.year,
        overview: Array.isArray(doc.description) ? doc.description.join(' ') : doc.description,
        language: doc.language,
      }),
    ),
  );
  return items.filter((s): s is SeriesItem => s !== null).slice(0, limit);
}

async function fetchArchiveHindiSeries(
  query?: string,
  limit = 6,
  page = 1,
  language?: string,
  yearRange?: string,
): Promise<SeriesItem[]> {
  const normTarget = language && language !== 'all' ? normalizeLanguageCode(language, '') : '';
  if (normTarget && normTarget !== 'hi') return [];
  const cleanQ = query?.replace(/["()]/g, ' ').trim();
  const cols =
    '(collection:television OR collection:classic_tv OR subject:"hindi tv" OR subject:"indian tv" OR subject:"doordarshan" OR subject:"hindi web series" OR subject:"hindi series")';
  const exclusions = '-collection:tvarchive -collection:tvnews -title:"DT"';
  const yearClause = yearRange && yearRange !== 'all' ? getArchiveYearBounds(yearRange) : '';
  const qExpr = cleanQ
    ? `(${cleanQ}) AND ${cols} AND ${exclusions} AND mediatype:movies AND ${ARCHIVE_LANG_QUERIES.hi}${yearClause}`
    : `${cols} AND ${exclusions} AND mediatype:movies AND ${ARCHIVE_LANG_QUERIES.hi}${yearClause}`;

  const resp = await fetch(
    `https://archive.org/advancedsearch.php?q=${encodeURIComponent(qExpr)}&fl[]=identifier,title,year,description,language&sort[]=downloads+desc&rows=${limit + 12}&page=${page}&output=json`,
    { signal: AbortSignal.timeout(5500) },
  );
  if (!resp.ok) return [];
  const data = (await resp.json()) as {
    response?: { docs?: Array<{ identifier: string; title?: string; year?: string | number; description?: string | string[]; language?: string | string[] }> };
  };
  const items = await Promise.all(
    (data.response?.docs || []).slice(0, limit + 10).map((doc) =>
      resolveClientArchiveSeries(doc.identifier, {
        externalRef: `ia-hi-series:${doc.identifier}`,
        attributionLabel: 'Internet Archive Hindi TV',
        title: doc.title || doc.identifier,
        year: doc.year,
        overview: Array.isArray(doc.description) ? doc.description.join(' ') : doc.description,
        language: doc.language || 'hi',
      }),
    ),
  );
  return items.filter((s): s is SeriesItem => s !== null).slice(0, limit);
}

async function fetchWikiFlixMovies(query?: string, limit = 8, page = 1, language?: string): Promise<MovieItem[]> {
  const sections = [
    { prop: '364', q: '1860', lang: 'en' },
    { prop: '364', q: '1568', lang: 'hi' },
    { prop: '136', q: '157443', lang: 'en' },
    { prop: '136', q: '157394', lang: 'en' },
    { prop: '136', q: '471839', lang: 'en' },
    { prop: '136', q: '185867', lang: 'en' },
    { prop: '136', q: '130232', lang: 'en' },
    { prop: '136', q: '202866', lang: 'en' },
    { prop: '361', q: '823422', lang: 'en' },
    { prop: '364', q: '1568', lang: 'hi' },
  ];
  const normTarget = language && language !== 'all' ? normalizeLanguageCode(language, 'en') : null;
  const matchingSections = normTarget ? sections.filter((s) => s.lang === normTarget) : sections;
  const pool = matchingSections.length > 0 ? matchingSections : sections;
  const sec = pool[(page - 1) % pool.length];
  const offset = (Math.floor((page - 1) / pool.length) * 35) % 140;
  const url = query?.trim()
    ? `https://wikiflix.toolforge.org/api.php?action=search&q=${encodeURIComponent(query.trim())}`
    : `https://wikiflix.toolforge.org/api.php?action=get_section&property=${sec.prop}&q=${sec.q}&offset=${offset}&limit=35`;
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
    return e.files?.some((f) => (f.property === 724 || f.property === 10) && !f.is_trailer);
  });
  const slice = entries.slice(0, limit + 6);
  const items = await Promise.all(
    slice.map(async (entry): Promise<MovieItem | null> => {
      try {
        const title = (entry.title || `Film Q${entry.q}`).slice(0, 180);
        if (STRICT_NON_MOVIE_OR_SERIES_RX.test(title)) return null;
        const ia = entry.files?.find((f) => f.property === 724 && f.key);
        const commons = !ia ? entry.files?.find((f) => f.property === 10 && f.key && !f.is_trailer) : undefined;
        if (!ia && commons) {
          const commonsRes = await fetch(
            `https://commons.wikimedia.org/w/api.php?action=query&titles=${encodeURIComponent(`File:${commons.key}`)}&prop=videoinfo&viprop=url|size|duration|thumburl&iiurlwidth=800&format=json&origin=*`,
            { signal: AbortSignal.timeout(4000) },
          );
          if (!commonsRes.ok) return null;
          const cJson = (await commonsRes.json()) as {
            query?: { pages?: Record<string, { videoinfo?: Array<{ url?: string; size?: number; duration?: number; thumburl?: string }> }> };
          };
          const info = Object.values(cJson.query?.pages || {})[0]?.videoinfo?.[0];
          if (!info?.url || !isSafeHttpUrl(info.url)) return null;
          const lowerUrl = info.url.toLowerCase();
          if (!lowerUrl.includes('.webm') && !lowerUrl.includes('.mp4')) return null;
          const cDur = typeof info.duration === 'number' ? Math.round(info.duration) : 0;
          if (cDur < MIN_FEATURE_MOVIE_SECONDS) return null;
          const cFmt: MediaFormat = lowerUrl.includes('.webm') ? 'webm' : 'mp4';
          const cStream = info.url.split('?')[0];
          const cPoster = entry.image
            ? `https://commons.wikimedia.org/wiki/Special:FilePath/${encodeURIComponent(entry.image)}?width=500`
            : isSafeHttpUrl(info.thumburl)
              ? info.thumburl
              : null;
          const cYear = entry.year ? Number.parseInt(String(entry.year).slice(0, 4), 10) : NaN;
          const cLang = sec.lang;
          const cOverview = `WikiFlix (Wikidata Q${entry.q}) feature film on Wikimedia Commons.`;
          if (!isEnglishOrHindiCompatible({ language: cLang, title, overview: cOverview, streamUrl: cStream })) {
            return null;
          }
          const cid = `wikiflix:Q${entry.q}`;
          const cSize = Number(info.size || 0);
          standaloneMediaIndex.set(`movie:${cid}`, {
            streamUrl: cStream,
            format: cFmt,
            qualityLabel: '720p',
            durationSeconds: cDur,
            fileSizeBytes: cSize,
            attributionText: 'WikiFlix / Wikimedia Commons (Public Domain)',
            audioTracks: [cLang],
            subtitles: [],
            enrichedArchive: true,
          });
          return {
            id: cid,
            tmdbId: null,
            title,
            originalTitle: null,
            overview: cOverview,
            releaseYear: Number.isFinite(cYear) ? cYear : null,
            runtimeMinutes: Math.max(40, Math.round(cDur / 60)),
            language: cLang,
            posterUrl: cPoster,
            backdropUrl: cPoster,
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
              attributionText: 'WikiFlix / Wikimedia',
              formats: [cFmt],
              qualities: ['720p'],
              maxFileSizeBytes: cSize,
            },
            subtitleLanguages: [],
          };
        }
        if (!ia) return null;
        const [filesRes, metaRes] = await Promise.all([
          fetch(`https://archive.org/metadata/${encodeURIComponent(ia.key)}/files`, {
            signal: AbortSignal.timeout(4000),
          }),
          fetch(`https://archive.org/metadata/${encodeURIComponent(ia.key)}/metadata`, {
            signal: AbortSignal.timeout(3000),
          }).catch(() => null),
        ]);
        if (!filesRes.ok) return null;
        const filesJson = (await filesRes.json()) as { result?: Array<{ name: string; size?: string; length?: string }> };
        const files = filesJson.result || [];

        let rawMetaLang: unknown;
        let rawMetaSubject: unknown;
        if (metaRes && metaRes.ok) {
          try {
            const mj = (await metaRes.json()) as { result?: { language?: string | string[]; subject?: string | string[] } };
            rawMetaLang = mj.result?.language;
            rawMetaSubject = mj.result?.subject;
          } catch {
            // Optional metadata
          }
        }
        const metaLangs = extractExplicitMetadataLanguages(rawMetaLang);
        if (metaLangs.some((code) => !isEnglishOrHindiCode(code))) return null;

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
        const lang = query ? metaLangs.find(isEnglishOrHindiCode) || '' : metaLangs.find(isEnglishOrHindiCode) || sec.lang;
        const overview = `WikiFlix (Wikidata Q${entry.q}) curated feature film.`;
        const matchedVariants = matchArchiveVideoVariants(files, ia.key, lang || 'en', mp4.name, title);
        const matchedPrimary = matchedVariants.variants.find((v) => v.url === streamUrl);
        const baseAudio = parseAudioLanguagesFromText([title, mp4.name], lang).filter(isEnglishOrHindiCode);
        const primaryStreamAudio = matchedPrimary ? matchedPrimary.audioTracks.filter(isEnglishOrHindiCode) : baseAudio;
        const mergedAudio = Array.from(new Set([...primaryStreamAudio, ...matchedVariants.variants.flatMap((v) => v.audioTracks)])).filter(isEnglishOrHindiCode);
        if (
          !isEnglishOrHindiCompatible({
            language: lang,
            audioTracks: mergedAudio,
            title,
            overview,
            streamUrl,
            metadataLanguage: rawMetaLang,
            subject: rawMetaSubject,
            fileNames: files.map((f) => f.name),
          })
        ) {
          return null;
        }
        const subtitles = extractArchiveSubtitleTracks(files, ia.key, lang);
        const primaryQualityLabel = matchedPrimary?.qualityLabel || '720p';
        const availableStreams = buildStandaloneStreamsList(
          id,
          {
            streamUrl,
            format: 'mp4',
            qualityLabel: primaryQualityLabel,
            fileSizeBytes: Number.isFinite(sizeBytes) ? sizeBytes : 0,
            audioTracks: primaryStreamAudio,
          },
          matchedVariants.variants.map((v) => ({
            streamUrl: v.url,
            format: v.format,
            qualityLabel: v.qualityLabel,
            fileSizeBytes: v.fileSizeBytes,
            audioTracks: v.audioTracks.filter(isEnglishOrHindiCode),
          })),
        );

        standaloneMediaIndex.set(`movie:${id}`, {
          streamUrl,
          format: 'mp4',
          qualityLabel: primaryQualityLabel,
          durationSeconds: durSec,
          fileSizeBytes: Number.isFinite(sizeBytes) ? sizeBytes : 0,
          attributionText: 'WikiFlix / Internet Archive (Public Domain)',
          audioTracks: mergedAudio,
          availableStreams,
          subtitles,
          enrichedArchive: true,
        });
        return {
          id,
          tmdbId: null,
          title,
          originalTitle: null,
          overview,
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

async function fetchCinemataMovies(query?: string, limit = 6, page = 1, language?: string): Promise<MovieItem[]> {
  const normTarget = language && language !== 'all' ? normalizeLanguageCode(language, '') : '';
  if (normTarget && !isEnglishOrHindiCode(normTarget)) return [];
  try {
    const searchParam = query?.trim() ? `&q=${encodeURIComponent(query.trim())}` : '';
    const resp = await fetch(`https://cinemata.org/api/v1/media?page=${page}${searchParam}`, {
      signal: AbortSignal.timeout(5500),
    });
    if (!resp.ok) return [];
    const data = (await resp.json()) as {
      results?: Array<{
        friendly_token: string;
        title?: string;
        description?: string;
        duration?: number;
        add_date?: string;
        thumbnail_url?: string;
        media_language?: string;
      }>;
    };
    const candidates = (data.results || [])
      .filter((r) => typeof r.duration === 'number' && r.duration >= MIN_FEATURE_MOVIE_SECONDS)
      .slice(0, limit + 4);

    const items = await Promise.all(
      candidates.map(async (r): Promise<MovieItem | null> => {
        try {
          const title = (r.title || '').trim().slice(0, 180);
          const overview = stripHtml(r.description || '').slice(0, 500) || 'Open-cinema feature film on Cinemata.';
          if (!title || STRICT_NON_MOVIE_OR_SERIES_RX.test(`${title} ${overview}`)) return null;
          const dResp = await fetch(`https://cinemata.org/api/v1/media/${encodeURIComponent(r.friendly_token)}`, {
            signal: AbortSignal.timeout(4000),
          });
          if (!dResp.ok) return null;
          const detail = (await dResp.json()) as {
            encodings_info?: Record<string, Record<string, { url?: string; size?: string }>>;
            original_media_url?: string;
            poster_url?: string;
            thumbnail_url?: string;
            media_language_info?: Array<{ title?: string }> | string;
            media_language?: Array<{ title?: string }> | string;
            media_country_info?: Array<{ title?: string }>;
          };
          const toAbs = (p?: string | null) => {
            if (!p) return null;
            return p.startsWith('http') ? p : `https://cinemata.org${p.startsWith('/') ? '' : '/'}${p}`;
          };
          const encodings = detail.encodings_info ? Object.values(detail.encodings_info) : [];
          let bestUrl = '';
          for (const resMap of encodings) {
            const absU = toAbs(resMap?.h264?.url);
            if (isSafeHttpUrl(absU)) {
              bestUrl = absU;
            }
          }
          const absOrig = toAbs(detail.original_media_url);
          if (!bestUrl && isSafeHttpUrl(absOrig) && absOrig.endsWith('.mp4')) {
            bestUrl = absOrig;
          }
          if (!isSafeHttpUrl(bestUrl)) return null;

          const metaLanguageRaw = detail.media_language_info ?? detail.media_language ?? r.media_language;
          const explicitLangs = extractExplicitMetadataLanguages(metaLanguageRaw);
          if (explicitLangs.some((code) => !isEnglishOrHindiCode(code))) return null;
          const lang = explicitLangs.find(isEnglishOrHindiCode) || '';
          if (!lang) return null;
          if (normTarget && lang !== normTarget) return null;
          const countryNames = (detail.media_country_info || []).map((x) => x.title).filter(Boolean).join(' ');
          if (
            !isEnglishOrHindiCompatible({
              language: lang,
              title,
              overview: `${overview} ${countryNames}`,
              streamUrl: bestUrl,
              metadataLanguage: metaLanguageRaw,
            })
          ) {
            return null;
          }

          const id = `cinemata:${r.friendly_token}`;
          const candidatePoster = toAbs(detail.poster_url) || toAbs(r.thumbnail_url) || toAbs(detail.thumbnail_url);
          const poster = isSafeHttpUrl(candidatePoster) ? candidatePoster : null;
          const durSec = Math.round(r.duration || MIN_FEATURE_MOVIE_SECONDS);
          const year = r.add_date ? Number.parseInt(r.add_date.slice(0, 4), 10) : NaN;

          standaloneMediaIndex.set(`movie:${id}`, {
            streamUrl: bestUrl,
            format: 'mp4',
            qualityLabel: '720p',
            durationSeconds: durSec,
            fileSizeBytes: 0,
            attributionText: 'Cinemata (Open Cinema)',
            audioTracks: [lang],
            subtitles: [],
            enrichedArchive: true,
          });
          return {
            id,
            tmdbId: null,
            title,
            originalTitle: null,
            overview,
            releaseYear: Number.isFinite(year) ? year : null,
            runtimeMinutes: Math.max(40, Math.round(durSec / 60)),
            language: lang,
            posterUrl: poster,
            backdropUrl: poster,
            rating: 7.4,
            cast: [],
            genres: ['Documentary'],
            categories: ['Movies'],
            isPublished: true,
            isFeatured: false,
            isTestFixture: false,
            createdAt: new Date().toISOString(),
            availability: {
              playable: true,
              downloadable: true,
              licenseType: 'public_domain',
              attributionText: 'Cinemata',
              formats: ['mp4'],
              qualities: ['720p'],
              maxFileSizeBytes: 0,
            },
            subtitleLanguages: [],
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

async function fetchAgentReachExaMovies(
  query?: string,
  limit = 5,
  page = 1,
  language?: string,
  yearRange?: string,
): Promise<MovieItem[]> {
  try {
    const topics = [
      'site:archive.org/details creative commons english feature film 2015..2025',
      'site:archive.org/details "full movie" hindi OR english 2018 OR 2020 OR 2022 OR 2024',
      'site:archive.org/details hindi dual audio english movie mp4 2000..2025',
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
          if (
            STRICT_NON_MOVIE_OR_SERIES_RX.test(ident) ||
            STRICT_MOVIE_ONLY_EXCLUSION_RX.test(ident)
          ) {
            return null;
          }
          const [filesRes, metaRes] = await Promise.all([
            fetch(`https://archive.org/metadata/${encodeURIComponent(ident)}/files`, {
              signal: AbortSignal.timeout(3500),
            }),
            fetch(`https://archive.org/metadata/${encodeURIComponent(ident)}/metadata`, {
              signal: AbortSignal.timeout(2500),
            }).catch(() => null),
          ]);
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

          let rawMetaLang: unknown;
          let rawMetaSubject: unknown;
          let archiveMetaLang = '';
          if (metaRes && metaRes.ok) {
            try {
              const mj = (await metaRes.json()) as { result?: { language?: string | string[]; subject?: string | string[]; description?: string } };
              rawMetaLang = mj.result?.language;
              rawMetaSubject = mj.result?.subject;
              const explicitMeta = extractExplicitMetadataLanguages(rawMetaLang);
              if (explicitMeta.some((code) => !isEnglishOrHindiCode(code))) return null;
              archiveMetaLang = explicitMeta.find(isEnglishOrHindiCode) || '';
            } catch {
              // Optional metadata enrichment
            }
          }

          const cleanTitle = ident.replace(/[_-]+/g, ' ').slice(0, 180);
          const overviewHint = extractLanguageHintFromOverview(cleanTitle);
          const lang =
            archiveMetaLang ||
            (overviewHint && isEnglishOrHindiCode(overviewHint) ? overviewHint : '') ||
            parseAudioLanguagesFromText([cleanTitle, mp4.name], '').find(isEnglishOrHindiCode) ||
            '';
          const id = `ar-exa:${ident}`;
          const streamUrl = `https://archive.org/download/${encodeURIComponent(ident)}/${mp4.name
            .split('/')
            .map(encodeURIComponent)
            .join('/')}`;
          const posterUrl = `https://archive.org/services/img/${encodeURIComponent(ident)}`;
          const overview = 'Feature film discovered via Agent-Reach semantic archive search.';
          const matchedVariants = matchArchiveVideoVariants(files, ident, lang || 'en', mp4.name, cleanTitle);
          const baseAudio = parseAudioLanguagesFromText([cleanTitle, mp4.name], lang).filter(isEnglishOrHindiCode);
          const mergedAudio = Array.from(new Set([...baseAudio, ...matchedVariants.variants.flatMap((v) => v.audioTracks)])).filter(isEnglishOrHindiCode);

          if (
            !isEnglishOrHindiCompatible({
              language: lang,
              audioTracks: mergedAudio,
              title: cleanTitle,
              overview,
              streamUrl,
              metadataLanguage: rawMetaLang,
              subject: rawMetaSubject,
              fileNames: files.map((f) => f.name),
            })
          ) {
            return null;
          }

          const subtitles = extractArchiveSubtitleTracks(files, ident, lang);
          const availableStreams = buildStandaloneStreamsList(
            id,
            {
              streamUrl,
              format: 'mp4',
              qualityLabel: '720p',
              fileSizeBytes: Number.isFinite(sizeBytes) ? sizeBytes : 0,
              audioTracks: baseAudio,
            },
            matchedVariants.variants.map((v) => ({
              streamUrl: v.url,
              format: v.format,
              qualityLabel: v.qualityLabel,
              fileSizeBytes: v.fileSizeBytes,
              audioTracks: v.audioTracks.filter(isEnglishOrHindiCode),
            })),
          );
          standaloneMediaIndex.set(`movie:${id}`, {
            streamUrl,
            format: 'mp4',
            qualityLabel: '720p',
            durationSeconds: durSec,
            fileSizeBytes: Number.isFinite(sizeBytes) ? sizeBytes : 0,
            attributionText: 'Agent-Reach Exa / Internet Archive',
            audioTracks: mergedAudio,
            availableStreams,
            subtitles,
            enrichedArchive: true,
          });
          return {
            id,
            tmdbId: null,
            title: cleanTitle,
            originalTitle: null,
            overview,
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

async function fetchAgentReachExaSeries(
  query?: string,
  limit = 5,
  page = 1,
  language?: string,
  yearRange?: string,
): Promise<SeriesItem[]> {
  try {
    const topics = [
      'site:archive.org/details "Complete Series" OR "Season 1" OR "S01" english tv series',
      'site:archive.org/details hindi series OR "doordarshan" OR "hindi web series" episodes',
      'site:archive.org/details animated series complete season episodes english mp4',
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
      ? `site:archive.org/details ${langHint}${query.trim()}${yearHint} series season episodes`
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
    ).slice(0, limit + 4);

    const items = await Promise.all(
      ids.map((ident) =>
        resolveClientArchiveSeries(ident, {
          externalRef: `ar-exa-series:${ident}`,
          attributionLabel: 'Agent-Reach Exa Series / Internet Archive',
          title: ident.replace(/[_-]+/g, ' '),
        }),
      ),
    );
    return items.filter((s): s is SeriesItem => s !== null).slice(0, limit);
  } catch {
    return [];
  }
}

async function fetchWikimediaCommonsSeries(
  query?: string,
  limit = 2,
  page = 1,
  language?: string,
): Promise<SeriesItem[]> {
  const normLang = language && language !== 'all' ? normalizeLanguageCode(language, '') : '';
  if (normLang && !isEnglishOrHindiCode(normLang)) return [];
  const seriesPools = [
    { slug: 'betty-boop', title: 'Betty Boop Animated Series', q: 'filetype:video "Betty Boop"', lang: 'en', genre: 'Animation', year: 1930 },
    { slug: 'popeye', title: 'Popeye the Sailor Classic Series', q: 'filetype:video "Popeye"', lang: 'en', genre: 'Animation', year: 1933 },
    { slug: 'sherlock-holmes', title: 'Sherlock Holmes Classic Series', q: 'filetype:video "Sherlock Holmes"', lang: 'en', genre: 'Mystery', year: 1954 },
    { slug: 'charlie-chaplin', title: 'Charlie Chaplin Complete Collection', q: 'filetype:video "Charlie Chaplin"', lang: 'en', genre: 'Comedy', year: 1916 },
    { slug: 'laurel-hardy', title: 'Laurel and Hardy Classic Shorts & Series', q: 'filetype:video "Laurel and Hardy"', lang: 'en', genre: 'Comedy', year: 1929 },
    { slug: 'buster-keaton', title: 'Buster Keaton Classic Series', q: 'filetype:video "Buster Keaton"', lang: 'en', genre: 'Comedy', year: 1922 },
    { slug: 'looney-tunes', title: 'Looney Tunes Golden Vault', q: 'filetype:video "Looney Tunes" OR "Merrie Melodies"', lang: 'en', genre: 'Animation', year: 1940 },
    { slug: 'three-stooges', title: 'The Three Stooges Classic Series', q: 'filetype:video "Three Stooges"', lang: 'en', genre: 'Comedy', year: 1934 },
  ];
  const pool = normLang ? seriesPools.filter((p) => p.lang === normLang) : seriesPools;
  if (pool.length === 0) return [];
  const chosen = query?.trim()
    ? {
        slug: query.trim().toLowerCase().replace(/[^a-z0-9]+/g, '-').slice(0, 40),
        title: `${query.trim()} Video Series`,
        q: `filetype:video ${query.trim()}`,
        lang: normLang || 'en',
        genre: 'Drama',
        year: 1950,
      }
    : pool[(page - 1) % pool.length];

  try {
    const resp = await fetch(
      `https://commons.wikimedia.org/w/api.php?action=query&generator=search&gsrsearch=${encodeURIComponent(chosen.q)}&gsrnamespace=6&gsrlimit=24&prop=videoinfo&viprop=url|size|duration|thumburl&iiurlwidth=800&format=json&origin=*`,
      { signal: AbortSignal.timeout(5500) },
    );
    if (!resp.ok) return [];
    const data = (await resp.json()) as {
      query?: {
        pages?: Record<
          string,
          { title?: string; videoinfo?: Array<{ url?: string; size?: number; duration?: number; thumburl?: string }> }
        >;
      };
    };
    const seriesId = `commons-series:${chosen.slug}`;
    const seasonId = `${seriesId}:s1`;
    const episodes: SeriesItem['seasons'][0]['episodes'] = [];
    for (const p of Object.values(data.query?.pages || {})) {
      const info = p.videoinfo?.[0];
      if (!info?.url || !isSafeHttpUrl(info.url)) continue;
      const lower = info.url.toLowerCase();
      if (!lower.includes('.webm') && !lower.includes('.mp4')) continue;
      const durSec = typeof info.duration === 'number' ? Math.round(info.duration) : 0;
      if (durSec < MIN_SERIES_EPISODE_SECONDS) continue;

      const epTitle = (p.title || `Episode ${episodes.length + 1}`)
        .replace(/^File:/i, '')
        .replace(/\.(webm|mp4|ogv)$/i, '')
        .replace(/[_]+/g, ' ')
        .trim()
        .slice(0, 160);
      if (STRICT_NON_MOVIE_OR_SERIES_RX.test(epTitle)) continue;
      const epNum = episodes.length + 1;
      const epId = `${seriesId}:s1ep${epNum}`;
      const streamUrl = info.url.split('?')[0];
      const fmt: MediaFormat = lower.includes('.webm') ? 'webm' : 'mp4';
      const sizeBytes = Number(info.size || 0);
      const stillUrl = isSafeHttpUrl(info.thumburl) ? info.thumburl : null;
      standaloneMediaIndex.set(`episode:${epId}`, {
        streamUrl,
        format: fmt,
        qualityLabel: '720p',
        durationSeconds: durSec,
        fileSizeBytes: sizeBytes,
        attributionText: 'Wikimedia Commons (Public Domain)',
        audioTracks: [chosen.lang],
        subtitles: [],
        enrichedArchive: true,
      });
      episodes.push({
        id: epId,
        seriesId,
        seasonId,
        seasonNumber: 1,
        episodeNumber: epNum,
        title: epTitle,
        overview: `${chosen.title}: ${epTitle}.`,
        runtimeMinutes: Math.max(4, Math.round(durSec / 60)),
        stillUrl,
        airDate: null,
        availability: {
          playable: true,
          downloadable: true,
          licenseType: 'public_domain',
          attributionText: 'Wikimedia Commons',
          formats: [fmt],
          qualities: ['720p'],
          maxFileSizeBytes: sizeBytes,
        },
        subtitleLanguages: [],
      });
      if (episodes.length >= 20) break;
    }

    if (episodes.length < MIN_SERIES_EPISODES) return [];
    const posterUrl = episodes[0]?.stillUrl || null;
    return [
      {
        id: seriesId,
        tmdbId: null,
        title: chosen.title,
        overview: `${chosen.title} — public-domain episodic series hosted by Wikimedia Commons.`,
        firstAirYear: chosen.year,
        language: chosen.lang,
        posterUrl,
        backdropUrl: posterUrl,
        rating: 7.7,
        cast: [],
        genres: [chosen.genre, 'Classic'],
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
      },
    ].slice(0, limit);
  } catch {
    return [];
  }
}

async function fetchCinemataSeries(
  query?: string,
  limit = 3,
  page = 1,
  language?: string,
): Promise<SeriesItem[]> {
  const targetLang = language && language !== 'all' ? normalizeLanguageCode(language, '') : '';
  if (targetLang && !isEnglishOrHindiCode(targetLang)) return [];
  try {
    const qParam = query?.trim() ? `&q=${encodeURIComponent(query.trim())}` : '';
    const listResp = await fetch(`https://cinemata.org/api/v1/playlists?page=${Math.max(1, page)}${qParam}`, {
      signal: AbortSignal.timeout(5000),
    });
    if (!listResp.ok) return [];
    const listJson = (await listResp.json()) as {
      results?: Array<{
        uid: string;
        title?: string;
        description?: string;
        media_count?: number;
        api_url?: string;
        thumbnail_url?: string;
        add_date?: string;
      }>;
    };
    const multi = (listJson.results || [])
      .filter((p) => (p.media_count || 0) >= MIN_SERIES_EPISODES && p.api_url)
      .slice(0, limit + 3);
    const out: SeriesItem[] = [];
    for (const pl of multi) {
      try {
        const plTitle = (pl.title || 'Cinemata Series').trim().slice(0, 180);
        const plOverview = stripHtml(pl.description || `Curated series "${plTitle}" on Cinemata.`).slice(0, 500);
        if (STRICT_NON_MOVIE_OR_SERIES_RX.test(`${plTitle} ${plOverview}`)) continue;
        const plUrl = pl.api_url!.startsWith('http') ? pl.api_url! : `https://cinemata.org${pl.api_url}`;
        if (!isSafeHttpUrl(plUrl)) continue;
        const detResp = await fetch(plUrl, { signal: AbortSignal.timeout(4000) });
        if (!detResp.ok) continue;
        const det = (await detResp.json()) as {
          playlist_media?: Array<{ friendly_token: string; title?: string; summary?: string; duration?: number; thumbnail_url?: string }>;
        };
        const items = (det.playlist_media || []).filter((m) => m.friendly_token && (m.duration || 0) >= MIN_SERIES_EPISODE_SECONDS).slice(0, 14);
        if (items.length < MIN_SERIES_EPISODES) continue;

        const toAbs = (p?: string | null) => {
          if (!p) return null;
          return p.startsWith('http') ? p : `https://cinemata.org${p.startsWith('/') ? '' : '/'}${p}`;
        };
        const seriesId = `cinemata-series:${pl.uid}`;
        const seasonId = `${seriesId}:s1`;
        const episodes: SeriesItem['seasons'][0]['episodes'] = [];
        let detectedLang = targetLang || '';
        for (const item of items) {
          const epResp = await fetch(`https://cinemata.org/api/v1/media/${encodeURIComponent(item.friendly_token)}`, {
            signal: AbortSignal.timeout(3500),
          }).catch(() => null);
          if (!epResp || !epResp.ok) continue;
          const epDetail = (await epResp.json()) as {
            media_language_info?: Array<{ title?: string }> | string;
            media_language?: Array<{ title?: string }> | string | null;
            media_country_info?: Array<{ title?: string }>;
            duration?: number;
            original_media_url?: string | null;
            encodings_info?: Record<string, Record<string, { url?: string }>>;
          };
          const metaLangRaw = epDetail.media_language_info ?? epDetail.media_language;
          const explicitLangs = extractExplicitMetadataLanguages(metaLangRaw);
          if (explicitLangs.some((code) => !isEnglishOrHindiCode(code))) continue;
          const epLang = explicitLangs.find(isEnglishOrHindiCode) || '';
          if (!epLang) continue;
          if (targetLang && epLang !== targetLang) continue;
          if (!detectedLang) detectedLang = epLang;
          const mp4Url =
            toAbs(epDetail.encodings_info?.['720']?.h264?.url) ||
            toAbs(epDetail.encodings_info?.['480']?.h264?.url) ||
            toAbs(epDetail.encodings_info?.['1080']?.h264?.url) ||
            toAbs(epDetail.encodings_info?.['360']?.h264?.url) ||
            (epDetail.original_media_url && /\.mp4($|\?)/i.test(epDetail.original_media_url)
              ? toAbs(epDetail.original_media_url)
              : null);
          if (!isSafeHttpUrl(mp4Url)) continue;

          const durSec = Math.round(epDetail.duration || item.duration || MIN_SERIES_EPISODE_SECONDS);
          const epTitle = (item.title || `Episode ${episodes.length + 1}`).trim().slice(0, 160);
          const countryNames = (epDetail.media_country_info || []).map((x) => x.title).filter(Boolean).join(' ');
          if (
            !isEnglishOrHindiCompatible({
              language: epLang,
              title: epTitle,
              overview: `${item.summary || ''} ${countryNames}`,
              streamUrl: mp4Url,
              metadataLanguage: metaLangRaw,
            })
          ) {
            continue;
          }
          const epNum = episodes.length + 1;
          const epId = `${seriesId}:s1ep${epNum}`;
          const itemThumb = toAbs(item.thumbnail_url);
          const stillUrl = isSafeHttpUrl(itemThumb) ? itemThumb : null;
          standaloneMediaIndex.set(`episode:${epId}`, {
            streamUrl: mp4Url,
            format: 'mp4',
            qualityLabel: '720p',
            durationSeconds: durSec,
            fileSizeBytes: 0,
            attributionText: 'Cinemata (Open Cinema)',
            audioTracks: [epLang],
            subtitles: [],
            enrichedArchive: true,
          });
          episodes.push({
            id: epId,
            seriesId,
            seasonId,
            seasonNumber: 1,
            episodeNumber: epNum,
            title: epTitle,
            overview: stripHtml(item.summary || `${plTitle} — ${epTitle}`).slice(0, 400),
            runtimeMinutes: Math.max(4, Math.round(durSec / 60)),
            stillUrl,
            airDate: null,
            availability: {
              playable: true,
              downloadable: true,
              licenseType: 'public_domain',
              attributionText: 'Cinemata',
              formats: ['mp4'],
              qualities: ['720p'],
              maxFileSizeBytes: 0,
            },
            subtitleLanguages: [],
          });
        }
        if (episodes.length < MIN_SERIES_EPISODES) continue;
        const lang = detectedLang || 'en';
        const plThumb = toAbs(pl.thumbnail_url);
        const posterUrl = isSafeHttpUrl(plThumb) ? plThumb : episodes[0]?.stillUrl || null;
        const yr = pl.add_date ? Number.parseInt(pl.add_date.slice(0, 4), 10) : NaN;
        out.push({
          id: seriesId,
          tmdbId: null,
          title: plTitle,
          overview: plOverview,
          firstAirYear: Number.isFinite(yr) ? yr : null,
          language: lang,
          posterUrl,
          backdropUrl: posterUrl,
          rating: 7.5,
          cast: [],
          genres: ['Documentary'],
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
        });
        if (out.length >= limit) break;
      } catch {
        // Next playlist
      }
    }
    return out;
  } catch {
    return [];
  }
}

export async function scrapeStandaloneCatalog(
  query?: string,
  page = 1,
  language?: string,
  yearRange?: string,
  options?: { forceLive?: boolean },
): Promise<StandaloneScrapeResult> {
  await hydrateStandaloneMediaIndex();

  const normLang = language && language !== 'all' ? normalizeLanguageCode(language, '') : '';
  if (
    !options?.forceLive &&
    !query &&
    !normLang &&
    (!yearRange || yearRange === 'all') &&
    page === 1 &&
    hasCompletedLiveHomeScrape &&
    cachedStandaloneCatalog
  ) {
    return {
      movies: cachedStandaloneCatalog.movies,
      series: cachedStandaloneCatalog.series,
      addedMovies: 0,
      addedSeries: 0,
      sourcesChecked: [
        'Internet Archive',
        'Internet Archive Hindi',
        'Internet Archive TV',
        'Internet Archive Hindi TV',
        'WikiFlix',
        'Wikimedia Commons Series',
        'Cinemata',
        'Cinemata Series',
        'Agent-Reach Exa',
        'Agent-Reach Exa Series',
      ],
      sourceCounts: {
        internetArchiveMovies: 0,
        internetArchiveSeries: 0,
        wikiFlix: 0,
        agentReachExa: 0,
      },
    };
  }

  const [
    iaMovies,
    iaHiMovies,
    wikiFlixMovies,
    cinemataMovies,
    exaMovies,
    iaSeries,
    iaHiSeries,
    exaSeries,
    commonsSeries,
    cinemataSeries,
  ] = await Promise.allSettled([
    fetchArchiveMovies(query, 10, page, normLang || undefined, yearRange),
    fetchArchiveHindiMovies(query, 6, page, normLang || undefined, yearRange),
    fetchWikiFlixMovies(query, 8, page, normLang || undefined),
    fetchCinemataMovies(query, 6, page, normLang || undefined),
    fetchAgentReachExaMovies(query, 6, page, normLang || undefined, yearRange),
    fetchArchiveSeries(query, 7, page, normLang || undefined, yearRange),
    fetchArchiveHindiSeries(query, 5, page, normLang || undefined, yearRange),
    fetchAgentReachExaSeries(query, 5, page, normLang || undefined, yearRange),
    fetchWikimediaCommonsSeries(query, 2, page, normLang || undefined),
    fetchCinemataSeries(query, 3, page, normLang || undefined),
  ]);

  const iaMoviesList = iaMovies.status === 'fulfilled' ? iaMovies.value : [];
  const iaHiMoviesList = iaHiMovies.status === 'fulfilled' ? iaHiMovies.value : [];
  const wikiFlixList = wikiFlixMovies.status === 'fulfilled' ? wikiFlixMovies.value : [];
  const cinemataList = cinemataMovies.status === 'fulfilled' ? cinemataMovies.value : [];
  const exaMoviesList = exaMovies.status === 'fulfilled' ? exaMovies.value : [];
  const iaSeriesList = iaSeries.status === 'fulfilled' ? iaSeries.value : [];
  const iaHiSeriesList = iaHiSeries.status === 'fulfilled' ? iaHiSeries.value : [];
  const exaSeriesList = exaSeries.status === 'fulfilled' ? exaSeries.value : [];
  const commonsSeriesList = commonsSeries.status === 'fulfilled' ? commonsSeries.value : [];
  const cinemataSeriesList = cinemataSeries.status === 'fulfilled' ? cinemataSeries.value : [];

  const rawLiveMovies = [...iaMoviesList, ...iaHiMoviesList, ...wikiFlixList, ...cinemataList, ...exaMoviesList];
  const liveMovies = rawLiveMovies.filter((m) => isStrictEnHiCatalogMovie(m));
  const rawLiveSeries = [...iaSeriesList, ...iaHiSeriesList, ...exaSeriesList, ...commonsSeriesList, ...cinemataSeriesList];
  const liveSeries = rawLiveSeries.filter((s) => isStrictEnHiCatalogSeries(s));

  const sourcesChecked: string[] = [];
  if (iaMovies.status === 'fulfilled') sourcesChecked.push('Internet Archive');
  if (iaHiMovies.status === 'fulfilled' && iaHiMoviesList.length > 0) sourcesChecked.push('Internet Archive Hindi');
  if (iaSeries.status === 'fulfilled') sourcesChecked.push('Internet Archive TV');
  if (iaHiSeries.status === 'fulfilled' && iaHiSeriesList.length > 0) sourcesChecked.push('Internet Archive Hindi TV');
  if (commonsSeries.status === 'fulfilled' && commonsSeriesList.length > 0) sourcesChecked.push('Wikimedia Commons Series');
  if (cinemataSeries.status === 'fulfilled' && cinemataSeriesList.length > 0) sourcesChecked.push('Cinemata Series');
  if (wikiFlixMovies.status === 'fulfilled') sourcesChecked.push('WikiFlix');
  if (cinemataMovies.status === 'fulfilled' && cinemataList.length > 0) sourcesChecked.push('Cinemata');
  if (exaMovies.status === 'fulfilled') sourcesChecked.push('Agent-Reach Exa');
  if (exaSeries.status === 'fulfilled' && exaSeriesList.length > 0) sourcesChecked.push('Agent-Reach Exa Series');

  const sourceCounts = {
    internetArchiveMovies: iaMoviesList.length + iaHiMoviesList.length,
    internetArchiveSeries: iaSeriesList.length + iaHiSeriesList.length + commonsSeriesList.length + cinemataSeriesList.length,
    wikiFlix: wikiFlixList.length + cinemataList.length,
    agentReachExa: exaMoviesList.length + exaSeriesList.length,
  };

  // Always fold newly discovered items into cachedStandaloneCatalog so they remain browsable across tabs
  const seedFallback = cachedStandaloneCatalog ? null : await getBundledSeedCatalog().catch(() => null);
  const baseMovies = cachedStandaloneCatalog?.movies || seedFallback?.movies || [];
  const baseSeries = cachedStandaloneCatalog?.series || seedFallback?.series || [];
  const seenMovieKeys = new Set(baseMovies.map((m) => normalizeClientTitleKey(m.title, m.language)));
  const allMovies = [...baseMovies];
  let addedMovies = 0;
  for (const m of liveMovies) {
    const tKey = normalizeClientTitleKey(m.title, m.language);
    if (!allMovies.some((x) => x.id === m.id) && !seenMovieKeys.has(tKey)) {
      allMovies.push(m);
      seenMovieKeys.add(tKey);
      addedMovies += 1;
    }
  }
  const seenSeriesKeys = new Set(baseSeries.map((s) => normalizeClientTitleKey(s.title, s.language)));
  const allSeries = [...baseSeries];
  let addedSeries = 0;
  for (const s of liveSeries) {
    const tKey = normalizeClientTitleKey(s.title, s.language);
    if (!allSeries.some((x) => x.id === s.id) && !seenSeriesKeys.has(tKey)) {
      allSeries.push(s);
      seenSeriesKeys.add(tKey);
      addedSeries += 1;
    }
  }
  cachedStandaloneCatalog = { movies: allMovies, series: allSeries, fetchedAt: Date.now() };
  if (!query && !normLang && (!yearRange || yearRange === 'all')) {
    hasCompletedLiveHomeScrape = true;
  }

  await persistStandaloneMediaIndex();

  if (query || normLang || (yearRange && yearRange !== 'all')) {
    const q = (query || '').toLowerCase();
    const localMovies = allMovies.filter((m) => {
      if (normLang && m.language.toLowerCase() !== normLang) return false;
      if (yearRange && yearRange !== 'all' && !matchesYearRange(m.releaseYear, yearRange)) return false;
      if (!q) return true;
      return m.title.toLowerCase().includes(q) || m.overview.toLowerCase().includes(q);
    });
    const localSeries = allSeries.filter((s) => {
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
    return {
      movies: mergedMovies,
      series: mergedSeries,
      addedMovies,
      addedSeries,
      sourcesChecked,
      sourceCounts,
    };
  }

  return {
    movies: allMovies,
    series: allSeries,
    addedMovies,
    addedSeries,
    sourcesChecked,
    sourceCounts,
  };
}

function extractArchiveIdFromMediaUrl(urlStr: string): string | null {
  try {
    const parsed = new URL(urlStr);
    const host = parsed.hostname.toLowerCase();
    if (host !== 'archive.org' && !host.endsWith('.archive.org')) return null;
    const match = /^\/(?:download|\d+\/items)\/([^/]+)\//i.exec(parsed.pathname);
    return match ? decodeURIComponent(match[1]) : null;
  } catch {
    return null;
  }
}

function buildStandalonePlaybackPayload(
  contentId: string,
  entry: StandaloneMediaEntry,
  preferredAudioLanguage?: string,
): AuthorizedPlaybackPayload {
  const availableStreams =
    entry.availableStreams && entry.availableStreams.length > 0
      ? entry.availableStreams
      : buildStandaloneStreamsList(contentId, {
          streamUrl: entry.streamUrl,
          format: entry.format,
          qualityLabel: entry.qualityLabel || '720p',
          fileSizeBytes: entry.fileSizeBytes,
          audioTracks: entry.audioTracks,
        });

  const preferredVariant =
    preferredAudioLanguage
      ? availableStreams.find(
          (st) =>
            st.format !== 'mkv' &&
            st.audioTracks.some((lang) => languageCodesMatch(lang, preferredAudioLanguage)),
        ) ||
        availableStreams.find((st) => st.audioTracks.some((lang) => languageCodesMatch(lang, preferredAudioLanguage)))
      : undefined;

  const primaryStream = preferredVariant || {
    assetId: `standalone-${contentId}`,
    streamUrl: entry.streamUrl,
    format: entry.format,
    qualityLabel: entry.qualityLabel || '720p',
    fileSizeBytes: entry.fileSizeBytes,
    audioTracks: entry.audioTracks.length > 0 ? entry.audioTracks : ['en'],
  };

  return {
    assetId: primaryStream.assetId,
    streamUrl: primaryStream.streamUrl,
    format: primaryStream.format,
    qualityLabel: primaryStream.qualityLabel,
    durationSeconds: entry.durationSeconds,
    fileSizeBytes: primaryStream.fileSizeBytes,
    checksumSha256: null,
    audioTracks:
      primaryStream.audioTracks.length > 0
        ? primaryStream.audioTracks
        : entry.audioTracks.length > 0
          ? entry.audioTracks
          : ['en'],
    availableStreams,
    subtitles: entry.subtitles.map((sub, idx) => ({
      id: `sub-${contentId}-${sub.languageCode}-${idx}`,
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

export function authorizeStandalonePlayback(
  contentType: 'movie' | 'episode',
  contentId: string,
  preferredAudioLanguage?: string,
): AuthorizedPlaybackPayload | null {
  const entry = standaloneMediaIndex.get(`${contentType}:${contentId}`);
  if (!entry) return null;
  return buildStandalonePlaybackPayload(contentId, entry, preferredAudioLanguage);
}

export async function authorizeStandalonePlaybackAsync(
  contentType: 'movie' | 'episode',
  contentId: string,
  options?: { preferredAudioLanguage?: string; forceRefresh?: boolean },
): Promise<AuthorizedPlaybackPayload | null> {
  let entry = standaloneMediaIndex.get(`${contentType}:${contentId}`);
  if (!entry) {
    await hydrateStandaloneMediaIndex();
    entry = standaloneMediaIndex.get(`${contentType}:${contentId}`);
  }
  if (!entry) {
    await getBundledSeedCatalog().catch(() => null);
    entry = standaloneMediaIndex.get(`${contentType}:${contentId}`);
  }
  if (!entry) return null;

  const archiveId = extractArchiveIdFromMediaUrl(entry.streamUrl);
  const needsEnrichment =
    Boolean(archiveId) &&
    (typeof navigator === 'undefined' || navigator.onLine !== false) &&
    (options?.forceRefresh ||
      !entry.enrichedArchive ||
      (entry.availableStreams?.length || 0) <= 1 ||
      entry.subtitles.length === 0);

  if (archiveId && needsEnrichment) {
    try {
      const filesRes = await fetch(`https://archive.org/metadata/${encodeURIComponent(archiveId)}/files`, {
        signal: AbortSignal.timeout(4000),
      });
      if (filesRes.ok) {
        const filesJson = (await filesRes.json()) as {
          result?: Array<{ name: string; format?: string; size?: string; length?: string; height?: string }>;
        };
        const files = Array.isArray(filesJson.result) ? filesJson.result : [];
        if (files.length > 0) {
          const currentEntry = entry;
          const videoLeaf = currentEntry.streamUrl.split('/').pop()?.split('?')[0];
          const fallbackLang = currentEntry.audioTracks[0] || 'en';
          const matched = matchArchiveVideoVariants(files, archiveId, fallbackLang, videoLeaf, archiveId);
          const matchedPrimary = matched.variants.find((v) => v.url === currentEntry.streamUrl);
          const discoveredSubs = extractArchiveSubtitleTracks(files, archiveId, fallbackLang, videoLeaf);

          const mergedStreams = buildStandaloneStreamsList(
            contentId,
            {
              streamUrl: currentEntry.streamUrl,
              format: currentEntry.format,
              qualityLabel: matchedPrimary?.qualityLabel || currentEntry.qualityLabel || '720p',
              fileSizeBytes: currentEntry.fileSizeBytes,
              audioTracks:
                matchedPrimary?.audioTracks ||
                currentEntry.availableStreams?.find((s) => s.streamUrl === currentEntry.streamUrl)?.audioTracks ||
                currentEntry.audioTracks,
            },
            [
              ...matched.variants.map((v) => ({
                streamUrl: v.url,
                format: v.format,
                qualityLabel: v.qualityLabel,
                fileSizeBytes: v.fileSizeBytes,
                audioTracks: v.audioTracks,
              })),
              ...(entry.availableStreams || []),
            ],
          );

          const mergedSubs = entry.subtitles.filter((sub) => isEnglishOrHindiCode(sub.languageCode));
          for (const sub of discoveredSubs) {
            if (isEnglishOrHindiCode(sub.languageCode) && !mergedSubs.some((existing) => existing.url === sub.url)) {
              mergedSubs.push(sub);
            }
          }

          const mergedAudio = Array.from(
            new Set([...entry.audioTracks, ...mergedStreams.flatMap((st) => st.audioTracks)]),
          ).filter(isEnglishOrHindiCode);

          entry = {
            ...entry,
            audioTracks: mergedAudio.length > 0 ? mergedAudio : ['en'],
            availableStreams: mergedStreams,
            subtitles: prioritizeEnglishAndHindiSubtitles(mergedSubs),
            enrichedArchive: true,
          };
          standaloneMediaIndex.set(`${contentType}:${contentId}`, entry);
          await persistStandaloneMediaIndex();
        }
      }
    } catch {
      // Non-fatal: continue with cached entry
    }
  }

  return buildStandalonePlaybackPayload(contentId, entry, options?.preferredAudioLanguage);
}
