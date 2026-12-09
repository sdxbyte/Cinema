import type { MediaFormat } from '../../../packages/shared/src/types.ts';
import type { CinemaDatabase } from '../../../packages/database/src/sqlite-store.ts';
import {
  agentReachExaSearch,
  agentReachJinaRead,
  discoverArchiveIdsFromText,
  runPythonAgentReachBridge,
} from './agent-reach.ts';
import {
  type ExtractedSubtitleTrack,
  extractArchiveSubtitleTracks,
  extractExplicitMetadataLanguages,
  extractLanguageHintFromOverview,
  extractYearFromText,
  getArchiveYearBounds,
  hasDisallowedForeignSpokenIndicators,
  isEnglishOrHindiCode,
  isEnglishOrHindiCompatible,
  matchArchiveVideoVariants,
  MIN_FEATURE_MOVIE_SECONDS,
  MIN_SERIES_EPISODE_SECONDS,
  MIN_SERIES_EPISODES,
  normalizeLanguageCode,
  parseAudioLanguagesFromText,
  STRICT_MOVIE_ONLY_EXCLUSION_RX,
  STRICT_NON_MOVIE_OR_SERIES_RX,
} from './language-utils.ts';
import { resolveHdArtwork, upgradeArtworkUrl } from './hd-artwork.ts';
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
    | 'PeerTube Cinema'
    | 'WikiFlix'
    | 'GitHub Public Domain Index'
    | 'Agent-Reach Exa'
    | 'Agent-Reach Jina'
    | 'Scrapling Spider'
    | 'Cinemata'
    | 'RetroFlix'
    | 'FMHY Archives';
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
  audioTracks?: string[];
  alternateAssets?: Array<{
    streamUrl: string;
    format: MediaFormat;
    qualityLabel: string;
    fileSizeBytes: number;
    durationSeconds: number;
    audioTracks: string[];
  }>;
  subtitleUrl: string | null;
  subtitles?: ExtractedSubtitleTrack[];
  attributionText: string;
}

export interface ScrapedSeriesCandidate {
  externalRef: string;
  sourceSite: 'Internet Archive TV' | 'Archive Movie Serials' | 'PeerTube Series' | 'FMHY Series';
  title: string;
  overview: string;
  firstAirYear: number | null;
  language: string;
  posterUrl: string | null;
  backdropUrl: string | null;
  rating: number | null;
  genres: string[];
  episodes: Array<{
    seasonNumber?: number;
    episodeNumber: number;
    title: string;
    overview: string;
    runtimeMinutes: number | null;
    streamUrl: string;
    format: MediaFormat;
    fileSizeBytes: number;
    durationSeconds: number;
    stillUrl: string | null;
    audioTracks?: string[];
    alternateAssets?: Array<{
      streamUrl: string;
      format: MediaFormat;
      qualityLabel: string;
      fileSizeBytes: number;
      durationSeconds: number;
      audioTracks: string[];
    }>;
    subtitles?: ExtractedSubtitleTrack[];
  }>;
}

export interface SourceDiagnostic {
  name: string;
  status: 'success' | 'degraded' | 'failed';
  count: number;
  error?: string;
}

export interface MultiScrapeResult {
  movies: ScrapedMovieCandidate[];
  series: ScrapedSeriesCandidate[];
  sourcesChecked: string[];
  sourceDetails: SourceDiagnostic[];
}

const ARCHIVE_LANGUAGE_EXPRESSIONS: Record<string, string> = {
  hi: '(language:Hindi OR language:hin OR language:hi)',
  en: '(language:English OR language:eng OR language:en)',
};

const MULTI_LANG_ROTATION = ['en', 'hi'];

function stripHtml(html: string): string {
  return html
    .replace(/<[^>]+>/g, ' ')
    .replace(/&amp;/g, '&')
    .replace(/&quot;/g, '"')
    .replace(/&#39;/g, "'")
    .replace(/\s+/g, ' ')
    .trim();
}

function inferGenres(text: string, fallback: string): string[] {
  const lower = text.toLowerCase();
  const out: string[] = [];
  if (/sci-?fi|science fiction|planet|mars|robot|galaxy|future/.test(lower)) out.push('Sci-Fi');
  if (/horror|zombie|vampire|ghost|haunted|monster|frankenstein|dracula/.test(lower)) out.push('Thriller');
  if (/animat|cartoon|anime/.test(lower)) out.push('Animation');
  if (/documentary film|feature documentary|history|biography/.test(lower)) out.push('Documentary');
  if (/comedy|chaplin|keaton|laurel|hardy/.test(lower)) out.push('Comedy');
  if (/noir|crime|detective|mystery|drama|romance|western|adventure/.test(lower)) out.push('Drama');
  if (out.length === 0) out.push(fallback);
  return Array.from(new Set(out)).slice(0, 3);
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
    const title = (meta.title || identifier).trim().slice(0, 180);
    const overview = (meta.overview || 'Public-domain or open-license feature film archived at Internet Archive.').trim();
    if (
      title.length < 2 ||
      /^\d{4}$/.test(title) ||
      STRICT_MOVIE_ONLY_EXCLUSION_RX.test(`${title} ${overview}`) ||
      STRICT_NON_MOVIE_OR_SERIES_RX.test(`${title} ${overview}`)
    ) {
      return null;
    }

    const [filesResp, metaResp] = await Promise.all([
      scraplingFetch(
        `https://archive.org/metadata/${encodeURIComponent(identifier)}/files`,
        { accept: 'application/json', timeoutMs: 4500, retries: 1 },
      ),
      scraplingFetch(
        `https://archive.org/metadata/${encodeURIComponent(identifier)}/metadata`,
        { accept: 'application/json', timeoutMs: 3500, retries: 0 },
      ).catch(() => null),
    ]);
    if (!filesResp.ok) return null;
    const filesJson = (await filesResp.json()) as {
      result?: Array<{ name: string; format?: string; size?: string; length?: string }>;
    };
    const files = filesJson.result || [];
    let rawMetaLang: unknown;
    let rawMetaSubject: unknown;
    let archiveMetaLang = '';
    if (metaResp && metaResp.ok) {
      try {
        const mj = (await metaResp.json()) as {
          result?: { language?: string | string[]; subject?: string | string[]; mediatype?: string; title?: string };
        };
        rawMetaLang = mj.result?.language;
        rawMetaSubject = mj.result?.subject;
        const explicitMetaLangs = extractExplicitMetadataLanguages(rawMetaLang);
        if (explicitMetaLangs.length > 0 && (explicitMetaLangs.some((c) => !isEnglishOrHindiCode(c)) || !explicitMetaLangs.some(isEnglishOrHindiCode))) {
          return null;
        }
        archiveMetaLang = explicitMetaLangs.find(isEnglishOrHindiCode) || '';
      } catch {
        // Ignore metadata JSON parse errors
      }
    }

    // Strict feature-film check: pick largest playable MP4 (or MKV fallback) >= 40 minutes (>= 2400s) and >= 15 MB
    const mp4Candidates = files
      .filter(
        (f) =>
          f.name.toLowerCase().endsWith('.mp4') &&
          !f.name.toLowerCase().includes('.ia.mp4') &&
          !/trailer|teaser|sample|preview/i.test(f.name),
      )
      .sort((a, b) => Number.parseInt(b.size || '0', 10) - Number.parseInt(a.size || '0', 10));

    const mkvCandidates = files
      .filter(
        (f) =>
          f.name.toLowerCase().endsWith('.mkv') &&
          !/trailer|teaser|sample|preview/i.test(f.name),
      )
      .sort((a, b) => Number.parseInt(b.size || '0', 10) - Number.parseInt(a.size || '0', 10));

    const primaryFile = mp4Candidates[0] || mkvCandidates[0];
    if (!primaryFile) return null;

    const sizeBytes = primaryFile.size ? Number.parseInt(primaryFile.size, 10) : 0;
    const lengthSec = primaryFile.length ? Number.parseFloat(primaryFile.length) : NaN;
    if (!Number.isFinite(lengthSec) || lengthSec < MIN_FEATURE_MOVIE_SECONDS) return null;
    if (sizeBytes > 0 && sizeBytes < 15_000_000) return null;

    const toArchiveUrl = (fileName: string) =>
      `https://archive.org/download/${encodeURIComponent(identifier)}/${fileName
        .split('/')
        .map(encodeURIComponent)
        .join('/')}`;

    const streamUrl = toArchiveUrl(primaryFile.name);
    if (!isSafeHttpUrl(streamUrl)) return null;
    const primaryFormat: MediaFormat = primaryFile.name.toLowerCase().endsWith('.mkv') ? 'mkv' : 'mp4';

    const overviewLang = extractLanguageHintFromOverview(overview);
    const resolvedLang = normalizeLanguageCode(archiveMetaLang || meta.language || overviewLang || '', '');
    const inferredAudioFromText = parseAudioLanguagesFromText(
      [archiveMetaLang || meta.language || overviewLang, title, primaryFile.name],
      resolvedLang,
    ).filter(isEnglishOrHindiCode);
    const effectiveLang = isEnglishOrHindiCode(resolvedLang)
      ? resolvedLang
      : inferredAudioFromText[0] || '';

    if (
      !isEnglishOrHindiCompatible({
        language: effectiveLang,
        audioTracks: inferredAudioFromText,
        title,
        overview,
        streamUrl,
        metadataLanguage: rawMetaLang ?? meta.language,
        subject: rawMetaSubject,
        fileNames: files.map((f) => f.name),
      })
    ) {
      return null;
    }

    const normLang = isEnglishOrHindiCode(effectiveLang) ? effectiveLang : 'en';
    const matchedVariants = matchArchiveVideoVariants(
      files,
      identifier,
      normLang,
      primaryFile.name,
      `${archiveMetaLang || meta.language || overviewLang || ''} ${title}`,
    );
    const detectedAudioTracks = Array.from(
      new Set([
        ...parseAudioLanguagesFromText([archiveMetaLang || meta.language, title, primaryFile.name], normLang).filter(isEnglishOrHindiCode),
        ...matchedVariants.variants.flatMap((v) => v.audioTracks.filter(isEnglishOrHindiCode)),
      ]),
    );
    if (detectedAudioTracks.length === 0) return null;

    const alternateAssets: NonNullable<ScrapedMovieCandidate['alternateAssets']> = matchedVariants.variants
      .filter((v) => v.url !== streamUrl && isSafeHttpUrl(v.url) && (v.fileSizeBytes === 0 || v.fileSizeBytes >= 15_000_000))
      .map((v) => ({
        streamUrl: v.url,
        format: v.format,
        qualityLabel: v.qualityLabel,
        fileSizeBytes: v.fileSizeBytes,
        durationSeconds: v.durationSeconds >= MIN_FEATURE_MOVIE_SECONDS ? v.durationSeconds : Math.round(lengthSec),
        audioTracks: v.audioTracks.filter(isEnglishOrHindiCode),
      }))
      .filter((v) => v.audioTracks.length > 0);

    const subtitles = extractArchiveSubtitleTracks(files, identifier, normLang);
    const preferredSub = subtitles.find((s) => s.languageCode === 'en') || subtitles[0] || null;

    const titleYear = extractYearFromText(title);
    const overviewFilmYear = /\b(?:is|was)\s+an?\s+(19[2-9]\d)\b/i.exec(overview)?.[1];
    const parsedYear =
      titleYear ?? (overviewFilmYear ? Number.parseInt(overviewFilmYear, 10) : extractYearFromText(meta.year, overview));

    const artwork = await resolveHdArtwork({
      title,
      year: parsedYear,
      mediaType: 'movie',
      identifier,
      archiveFiles: files,
      existingPosterUrl: meta.posterUrl,
    });

    return {
      externalRef: meta.externalRef || `ia-movie:${identifier}`,
      sourceSite: meta.sourceSite || 'Internet Archive',
      title,
      overview,
      releaseYear: parsedYear,
      runtimeMinutes: Math.max(40, Math.round(lengthSec / 60)),
      language: detectedAudioTracks.includes(normLang) ? normLang : detectedAudioTracks[0] || normLang,
      posterUrl: artwork.posterUrl,
      backdropUrl: artwork.backdropUrl,
      rating: 7.5,
      genres: meta.genres || inferGenres(`${title} ${overview}`, 'Drama'),
      streamUrl,
      format: primaryFormat,
      qualityLabel: /1080p|2160p|4k|bluray/i.test(primaryFile.name) ? '1080p' : '720p',
      fileSizeBytes: Number.isFinite(sizeBytes) ? sizeBytes : 0,
      durationSeconds: Math.round(lengthSec),
      audioTracks: detectedAudioTracks,
      alternateAssets,
      subtitleUrl: preferredSub && isSafeHttpUrl(preferredSub.url) ? preferredSub.url : null,
      subtitles,
      attributionText: meta.attributionText || 'Internet Archive (Public Domain Feature Film)',
    };
  } catch {
    return null;
  }
}

async function scrapeInternetArchiveMovies(
  query?: string,
  limit = 8,
  page = 1,
  language?: string,
  yearRange?: string,
): Promise<ScrapedMovieCandidate[]> {
  const cleanQ = query?.replace(/["()]/g, ' ').trim();
  const collections =
    '(collection:feature_films OR collection:independent_films OR collection:sci-fi_horror OR collection:film_noir OR collection:comedy_films OR collection:cultfilms OR (licenseurl:*creativecommons* AND (subject:"feature film" OR subject:"full movie" OR subject:"independent film")))';

  const targetLang = language && language !== 'all' ? normalizeLanguageCode(language, '') : '';
  if (targetLang && !isEnglishOrHindiCode(targetLang)) return [];
  const enHiOnlyFilter = `(${ARCHIVE_LANGUAGE_EXPRESSIONS.en} OR ${ARCHIVE_LANGUAGE_EXPRESSIONS.hi})`;
  const langFilter = targetLang && ARCHIVE_LANGUAGE_EXPRESSIONS[targetLang]
    ? ` AND ${ARCHIVE_LANGUAGE_EXPRESSIONS[targetLang]}`
    : !cleanQ && page % 2 === 0
      ? ` AND ${ARCHIVE_LANGUAGE_EXPRESSIONS[MULTI_LANG_ROTATION[(page - 1) % MULTI_LANG_ROTATION.length]]}`
      : ` AND ${enHiOnlyFilter}`;

  const effectiveYearRange =
    yearRange && yearRange !== 'all'
      ? yearRange
      : !cleanQ && page % 2 === 1
        ? page % 4 === 1
          ? '2020-2026'
          : '2000-2026'
        : undefined;
  const yearFilter = getArchiveYearBounds(effectiveYearRange);

  const qExpr = cleanQ
    ? `(${cleanQ}) AND ${collections} AND mediatype:movies${langFilter}${yearFilter}`
    : `${collections} AND mediatype:movies${langFilter}${yearFilter}`;

  const searchUrl =
    `https://archive.org/advancedsearch.php?q=${encodeURIComponent(qExpr)}` +
    `&fl[]=identifier,title,year,description,language&sort[]=downloads+desc&rows=${limit + 10}&page=${page}&output=json`;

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

  const docs = (data.response?.docs || []).slice(0, limit + 8);
  const resolved = await Promise.all(
    docs.map(async (doc) => {
      const explicitLangs = extractExplicitMetadataLanguages(doc.language);
      if (explicitLangs.some((code) => !isEnglishOrHindiCode(code))) return null;
      const rawDesc = Array.isArray(doc.description) ? doc.description.join(' ') : doc.description || '';
      const overview = stripHtml(rawDesc).slice(0, 600) || 'Public-domain or open-license feature film archived at Internet Archive.';
      const parsedYear = extractYearFromText(doc.title, doc.year, overview);
      const explicitMatch = explicitLangs.find(isEnglishOrHindiCode);
      return resolveArchiveIdentifierMovie(doc.identifier, {
        title: doc.title || doc.identifier,
        year: parsedYear,
        overview,
        language: explicitMatch || undefined,
      });
    }),
  );

  return resolved.filter((m): m is ScrapedMovieCandidate => m !== null).slice(0, limit);
}

async function scrapeInternetArchiveSeries(
  query?: string,
  limit = 5,
  page = 1,
  language?: string,
  yearRange?: string,
): Promise<ScrapedSeriesCandidate[]> {
  const cleanQ = query?.replace(/["()]/g, ' ').trim();
  const seriesCollections =
    '(collection:classic_tv OR collection:television OR collection:television_shows OR subject:"complete series" OR subject:"television series" OR subject:"tv series" OR subject:"web series" OR title:"Complete Series")';
  const targetLang = language && language !== 'all' ? normalizeLanguageCode(language, '') : '';
  if (targetLang && !isEnglishOrHindiCode(targetLang)) return [];
  const enHiSeriesFilter = `(${ARCHIVE_LANGUAGE_EXPRESSIONS.en} OR ${ARCHIVE_LANGUAGE_EXPRESSIONS.hi})`;
  const langFilter =
    targetLang && ARCHIVE_LANGUAGE_EXPRESSIONS[targetLang]
      ? ` AND ${ARCHIVE_LANGUAGE_EXPRESSIONS[targetLang]}`
      : !cleanQ && page % 2 === 0
        ? ` AND ${ARCHIVE_LANGUAGE_EXPRESSIONS[MULTI_LANG_ROTATION[(page - 1) % MULTI_LANG_ROTATION.length]]}`
        : ` AND ${enHiSeriesFilter}`;
  const effectiveYearRange =
    yearRange && yearRange !== 'all' ? yearRange : !cleanQ && page % 2 === 1 ? '2000-2026' : undefined;
  const yearFilter = getArchiveYearBounds(effectiveYearRange);

  const qExpr = cleanQ
    ? `(${cleanQ}) AND ${seriesCollections} AND mediatype:movies${langFilter}${yearFilter}`
    : `${seriesCollections} AND mediatype:movies${langFilter}${yearFilter}`;

  const searchUrl =
    `https://archive.org/advancedsearch.php?q=${encodeURIComponent(qExpr)}` +
    `&fl[]=identifier,title,year,description,language&sort[]=downloads+desc&rows=${limit + 12}&page=${page}&output=json`;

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

  const docs = (data.response?.docs || []).slice(0, limit + 10);
  const resolved = await Promise.all(
    docs.map(async (doc): Promise<ScrapedSeriesCandidate | null> => {
      try {
        const showTitle = (doc.title || doc.identifier).trim().slice(0, 180);
        const rawDesc = Array.isArray(doc.description) ? doc.description.join(' ') : doc.description || '';
        const overview = stripHtml(rawDesc).slice(0, 600) || 'Television & episodic series.';
        if (showTitle.length < 4 || /^\d{4}$/.test(showTitle) || STRICT_NON_MOVIE_OR_SERIES_RX.test(`${showTitle} ${overview}`)) {
          return null;
        }

        const docExplicitLangs = extractExplicitMetadataLanguages(doc.language);
        if (docExplicitLangs.some((code) => !isEnglishOrHindiCode(code))) return null;

        const [filesResp, metaResp] = await Promise.all([
          scraplingFetch(
            `https://archive.org/metadata/${encodeURIComponent(doc.identifier)}/files`,
            { accept: 'application/json', timeoutMs: 4500, retries: 1 },
          ),
          scraplingFetch(
            `https://archive.org/metadata/${encodeURIComponent(doc.identifier)}/metadata`,
            { accept: 'application/json', timeoutMs: 3500, retries: 0 },
          ).catch(() => null),
        ]);
        if (!filesResp.ok) return null;
        const filesJson = (await filesResp.json()) as {
          result?: Array<{ name: string; format?: string; size?: string; length?: string }>;
        };
        const allFiles = filesJson.result || [];
        let rawMetaLang: unknown = doc.language;
        let rawMetaSubject: unknown;
        if (metaResp && metaResp.ok) {
          try {
            const mj = (await metaResp.json()) as {
              result?: { language?: string | string[]; subject?: string | string[] };
            };
            if (mj.result?.language !== undefined) rawMetaLang = mj.result.language;
            rawMetaSubject = mj.result?.subject;
          } catch {
            // Ignore metadata parse errors
          }
        }
        const metaLangs = extractExplicitMetadataLanguages(rawMetaLang);
        if (metaLangs.some((code) => !isEnglishOrHindiCode(code))) return null;

        const mp4s = allFiles.filter(
          (f) =>
            f.name.toLowerCase().endsWith('.mp4') &&
            !f.name.toLowerCase().includes('.ia.mp4') &&
            !/trailer|teaser|sample|promo/i.test(f.name) &&
            (f.length ? Number.parseFloat(f.length) >= MIN_SERIES_EPISODE_SECONDS : true) &&
            (f.size ? Number.parseInt(f.size, 10) >= 5_000_000 : true),
        );

        // Reject feature-movie anthology packs disguised as series
        if (mp4s.length < MIN_SERIES_EPISODES) return null;

        const parsedSeriesYear = extractYearFromText(showTitle, doc.year, overview);
        const rawLang = metaLangs.find(isEnglishOrHindiCode) || docExplicitLangs.find(isEnglishOrHindiCode) || '';
        const normLang = normalizeLanguageCode(rawLang, '');
        if (
          !isEnglishOrHindiCompatible({
            language: normLang,
            title: showTitle,
            overview,
            metadataLanguage: rawMetaLang,
            subject: rawMetaSubject,
            fileNames: allFiles.map((f) => f.name),
          })
        ) {
          return null;
        }
        const artwork = await resolveHdArtwork({
          title: showTitle,
          year: parsedSeriesYear,
          mediaType: 'series',
          identifier: doc.identifier,
          archiveFiles: allFiles,
        });

        const seasonEpCounters = new Map<number, number>();
        const episodes = mp4s
          .slice(0, 24)
          .map((epFile) => {
            const streamUrl = `https://archive.org/download/${encodeURIComponent(doc.identifier)}/${epFile.name
              .split('/')
              .map(encodeURIComponent)
              .join('/')}`;
            const lengthSec = epFile.length ? Number.parseFloat(epFile.length) : NaN;
            if (!Number.isFinite(lengthSec) || lengthSec < MIN_SERIES_EPISODE_SECONDS) return null;
            const sizeBytes = epFile.size ? Number.parseInt(epFile.size, 10) : 0;
            const parsedSE = parseSeasonEpisodeFromName(epFile.name);
            const nextCount = (seasonEpCounters.get(parsedSE.seasonNumber) || 0) + 1;
            const episodeNumber = parsedSE.episodeNumber ?? nextCount;
            seasonEpCounters.set(parsedSE.seasonNumber, Math.max(nextCount, episodeNumber));

            const epMatched = matchArchiveVideoVariants(
              allFiles,
              doc.identifier,
              normLang,
              epFile.name,
              `${showTitle} ${rawLang}`,
            );
            const epAudioTracks = Array.from(
              new Set([
                ...parseAudioLanguagesFromText([rawLang, showTitle, epFile.name], normLang).filter(isEnglishOrHindiCode),
                ...epMatched.variants.flatMap((v) => v.audioTracks.filter(isEnglishOrHindiCode)),
              ]),
            );
            if (epAudioTracks.length === 0) return null;
            const alternateAssets = epMatched.variants
              .filter((v) => v.url !== streamUrl)
              .map((v) => ({
                streamUrl: v.url,
                format: v.format,
                qualityLabel: v.qualityLabel,
                fileSizeBytes: v.fileSizeBytes,
                durationSeconds: v.durationSeconds >= MIN_SERIES_EPISODE_SECONDS ? v.durationSeconds : Math.round(lengthSec),
                audioTracks: v.audioTracks.filter(isEnglishOrHindiCode),
              }))
              .filter((v) => v.audioTracks.length > 0);

            const cleanEpName = epFile.name
              .split('/')
              .pop()
              ?.replace(/\.mp4$/i, '')
              .replace(/[_-]+/g, ' ')
              .trim();
            const epSubtitles = extractArchiveSubtitleTracks(allFiles, doc.identifier, normLang, epFile.name);

            return {
              seasonNumber: parsedSE.seasonNumber,
              episodeNumber,
              title: cleanEpName || `Episode ${episodeNumber}`,
              overview,
              runtimeMinutes: Math.max(4, Math.round(lengthSec / 60)),
              streamUrl,
              format: 'mp4' as const,
              fileSizeBytes: Number.isFinite(sizeBytes) ? sizeBytes : 0,
              durationSeconds: Math.round(lengthSec),
              stillUrl: artwork.backdropUrl || artwork.posterUrl,
              audioTracks: epAudioTracks,
              alternateAssets,
              subtitles: epSubtitles,
            };
          })
          .filter((ep): ep is NonNullable<typeof ep> => ep !== null && isSafeHttpUrl(ep.streamUrl));

        // Ensure unique (seasonNumber, episodeNumber)
        const dedupedEps: typeof episodes = [];
        const seenSE = new Set<string>();
        for (const ep of episodes) {
          let num = ep.episodeNumber;
          while (seenSE.has(`${ep.seasonNumber}:${num}`)) num += 1;
          seenSE.add(`${ep.seasonNumber}:${num}`);
          dedupedEps.push({ ...ep, episodeNumber: num });
        }

        if (dedupedEps.length < MIN_SERIES_EPISODES) return null;

        return {
          externalRef: `ia-series:${doc.identifier}`,
          sourceSite: 'Internet Archive TV',
          title: showTitle,
          overview,
          firstAirYear: parsedSeriesYear && parsedSeriesYear >= 1920 ? parsedSeriesYear : null,
          language: normLang,
          posterUrl: artwork.posterUrl,
          backdropUrl: artwork.backdropUrl,
          rating: 7.8,
          genres: inferGenres(`${showTitle} ${overview}`, 'Drama'),
          episodes: dedupedEps,
        };
      } catch {
        return null;
      }
    }),
  );

  return resolved.filter((s): s is ScrapedSeriesCandidate => s !== null).slice(0, limit);
}

// WikiFlix (https://github.com/magnusmanske/wikistream) Toolforge API adapter (Multi-Language)
async function scrapeWikiFlix(
  query?: string,
  limit = 6,
  page = 1,
  language?: string,
): Promise<ScrapedMovieCandidate[]> {
  const sections = [
    { prop: '364', q: '1860', lang: 'en', genre: 'Drama' }, // English
    { prop: '364', q: '1568', lang: 'hi', genre: 'Drama' }, // Hindi
    { prop: '136', q: '157443', lang: 'en', genre: 'Comedy' }, // Comedy
    { prop: '136', q: '157394', lang: 'en', genre: 'Sci-Fi' }, // Sci-Fi/Fantasy
    { prop: '361', q: '823422', lang: 'en', genre: 'Drama' }, // National Film Registry
    { prop: '364', q: '1860', lang: 'en', genre: 'Thriller' }, // English Thriller/Noir fallback
    { prop: '364', q: '1568', lang: 'hi', genre: 'Drama' }, // Hindi repeat priority
  ];

  const normTarget = language && language !== 'all' ? normalizeLanguageCode(language, 'en') : null;
  const matchingSection = normTarget ? sections.find((s) => s.lang === normTarget) : null;
  const section = matchingSection || sections[(page - 1) % sections.length];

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

  const allEntries = (json.data?.entries || []).filter((e) => {
    const mins = e.minutes ? Number.parseInt(String(e.minutes), 10) : NaN;
    if (Number.isFinite(mins) && mins > 0 && mins < 40) return false;
    return e.files?.some((f) => (f.property === 724 || f.property === 10) && !f.is_trailer);
  });

  const offset = query ? 0 : (Math.floor((page - 1) / sections.length) * limit) % Math.max(1, allEntries.length);
  const candidates = allEntries.slice(offset, offset + limit + 5);

  const resolved = await Promise.all(
    candidates.map(async (entry): Promise<ScrapedMovieCandidate | null> => {
      try {
        const title = (entry.title || `Film Q${entry.q}`).slice(0, 180);
        if (STRICT_NON_MOVIE_OR_SERIES_RX.test(title)) return null;
        const yearNum = entry.year ? Number.parseInt(String(entry.year).slice(0, 4), 10) : NaN;
        const runtimeNum = entry.minutes ? Number.parseInt(String(entry.minutes), 10) : NaN;
        const posterUrl = entry.image
          ? `https://commons.wikimedia.org/wiki/Special:FilePath/${encodeURIComponent(entry.image)}?width=1280`
          : null;

        const iaFile = entry.files?.find((f) => f.property === 724 && f.key);
        if (iaFile) {
          return resolveArchiveIdentifierMovie(iaFile.key, {
            externalRef: `wikiflix:Q${entry.q}`,
            sourceSite: 'WikiFlix',
            title,
            year: Number.isFinite(yearNum) ? yearNum : null,
            language: query ? (normTarget && isEnglishOrHindiCode(normTarget) ? normTarget : undefined) : section.lang,
            posterUrl,
            overview: `WikiFlix (Wikidata Q${entry.q}) curated feature film.`,
            attributionText: 'WikiFlix / Internet Archive (Public Domain)',
            genres: inferGenres(title, section.genre),
          });
        }

        const commonsFile = entry.files?.find((f) => f.property === 10 && f.key);
        if (commonsFile && !query) {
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
          const durSec =
            typeof info.duration === 'number' && info.duration > 0
              ? Math.round(info.duration)
              : Number.isFinite(runtimeNum) && runtimeNum > 0
                ? runtimeNum * 60
                : 0;
          if (durSec < MIN_FEATURE_MOVIE_SECONDS) return null;
          const format: MediaFormat = lower.includes('.webm') ? 'webm' : 'mp4';
          const resolvedPoster = posterUrl || (isSafeHttpUrl(info.thumburl) ? info.thumburl : null);
          const overview = `WikiFlix (Wikidata Q${entry.q}) feature film streamed from Wikimedia Commons.`;
          if (!isEnglishOrHindiCompatible({ language: section.lang, title, overview, streamUrl: info.url })) {
            return null;
          }

          return {
            externalRef: `wikiflix:Q${entry.q}`,
            sourceSite: 'WikiFlix',
            title,
            overview,
            releaseYear: Number.isFinite(yearNum) ? yearNum : null,
            runtimeMinutes: Math.max(40, Math.round(durSec / 60)),
            language: section.lang,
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
            subtitles: [],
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
    parsed.sort((a, b) => (b.year ?? 0) - (a.year ?? 0));
    cachedGithubPdEntries = parsed;
    cachedGithubPdAt = Date.now();
  }

  const cleanQ = query?.trim().toLowerCase();
  const filtered = cleanQ
    ? cachedGithubPdEntries.filter((e) => e.title.toLowerCase().includes(cleanQ))
    : cachedGithubPdEntries;

  const start = ((page - 1) * limit) % Math.max(1, filtered.length);
  const slice = filtered.slice(start, start + limit + 3);

  const resolved = await Promise.all(
    slice.map((entry) =>
      resolveArchiveIdentifierMovie(entry.id, {
        externalRef: `gh-pd:${entry.id}`,
        sourceSite: 'GitHub Public Domain Index',
        title: entry.title,
        year: entry.year,
        overview: 'Curated public-domain feature film from Public Domain Free IMDb & Internet Archive.',
        attributionText: 'Public Domain Free IMDb / Internet Archive',
      }),
    ),
  );

  return resolved.filter((m): m is ScrapedMovieCandidate => m !== null).slice(0, limit);
}

// Strict Feature Films only from PeerTube (>= 40 min)
async function scrapePeerTubeCinema(
  query?: string,
  limit = 4,
  page = 1,
  language?: string,
): Promise<ScrapedMovieCandidate[]> {
  const defaultQueries = ['feature film full movie', 'science fiction feature film', 'classic cinema full movie'];
  const q = query?.trim() || defaultQueries[(page - 1) % defaultQueries.length];
  const start = (page - 1) * limit;
  const langParam = language && language !== 'all' ? `&languageOneOf[]=${encodeURIComponent(normalizeLanguageCode(language, 'en'))}` : '';
  const searchResp = await scraplingFetch(
    `https://sepiasearch.org/api/v1/search/videos?search=${encodeURIComponent(q)}&durationMin=${MIN_FEATURE_MOVIE_SECONDS}&nsfw=false&start=${start}&count=${limit + 3}${langParam}`,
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

  const videos = (searchJson.data || [])
    .filter((v) => v.account?.host && v.uuid && typeof v.duration === 'number' && v.duration >= MIN_FEATURE_MOVIE_SECONDS)
    .slice(0, limit + 1);

  const resolved = await Promise.all(
    videos.map(async (v): Promise<ScrapedMovieCandidate | null> => {
      try {
        const title = v.name.slice(0, 180);
        const overview = stripHtml(v.description || 'Open-license feature film from PeerTube cinema network.').slice(0, 600);
        if (STRICT_NON_MOVIE_OR_SERIES_RX.test(`${title} ${overview}`)) return null;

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
        const detectedLang = v.language?.id ? normalizeLanguageCode(v.language.id, '') : '';
        if (!isEnglishOrHindiCompatible({ language: detectedLang, title, overview, streamUrl: chosen })) {
          return null;
        }
        const posterUrl = isSafeHttpUrl(v.thumbnailUrl) ? v.thumbnailUrl : null;
        const yearNum = v.publishedAt ? Number.parseInt(v.publishedAt.slice(0, 4), 10) : NaN;
        const durSec = Math.round(v.duration!);

        return {
          externalRef: `peertube:${host}:${v.uuid}`,
          sourceSite: 'PeerTube Cinema',
          title,
          overview,
          releaseYear: Number.isFinite(yearNum) ? yearNum : null,
          runtimeMinutes: Math.max(40, Math.round(durSec / 60)),
          language: detectedLang,
          posterUrl,
          backdropUrl: posterUrl,
          rating: 7.5,
          genres: inferGenres(`${title} ${overview}`, 'Drama'),
          streamUrl: chosen,
          format,
          qualityLabel: '720p',
          fileSizeBytes: Number(detail.files?.[0]?.size || detail.streamingPlaylists?.[0]?.files?.[0]?.size || 0),
          durationSeconds: durSec,
          subtitleUrl: null,
          subtitles: [],
          attributionText: `PeerTube (${host}) Open Cinema`,
        };
      } catch {
        return null;
      }
    }),
  );

  return resolved.filter((m): m is ScrapedMovieCandidate => m !== null).slice(0, limit);
}

async function scrapeAgentReachExa(
  query?: string,
  limit = 6,
  page = 1,
  language?: string,
  yearRange?: string,
): Promise<ScrapedMovieCandidate[]> {
  const topics = [
    'site:archive.org/details creative commons english feature film 2015..2025',
    'site:archive.org/details "full movie" english OR hindi 2018 OR 2020 OR 2022 OR 2024',
    'site:archive.org/details hindi full movie 2014 OR 2018 OR 2020 OR 2024',
    'site:archive.org/details dual audio hindi english full movie mp4',
    'site:archive.org/details hindi classic cinema full movie',
  ];
  const langPrefix = language && language !== 'all' ? `${language} ` : '';
  const yearHint =
    yearRange === '2020-2026'
      ? ' 2020..2026'
      : yearRange === '2010-2019'
        ? ' 2010..2019'
        : yearRange === '2000-2009'
          ? ' 2000..2009'
          : yearRange === '2000-2026'
            ? ' 2000..2026'
            : '';
  const exaQuery = query?.trim()
    ? `site:archive.org/details ${langPrefix}${query.trim()}${yearHint} feature film`
    : `${topics[(page - 1) % topics.length]}${yearHint}`;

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
          overview: hit.text.replace(/\s+/g, ' ').trim().slice(0, 500) || 'Feature film discovered via Agent-Reach.',
        });
      }
    }
  }

  const resolved = await Promise.all(
    Array.from(candidateMap.entries())
      .slice(0, limit + 3)
      .map(([id, meta]) => {
        const overviewLang = extractLanguageHintFromOverview(meta.overview);
        if (hasDisallowedForeignSpokenIndicators({ title: meta.title, overview: meta.overview })) {
          return Promise.resolve(null);
        }
        return resolveArchiveIdentifierMovie(id, {
          externalRef: `ar-exa:${id}`,
          sourceSite: 'Agent-Reach Exa',
          title: meta.title,
          year: extractYearFromText(meta.title, meta.overview),
          overview: meta.overview,
          language: overviewLang && isEnglishOrHindiCode(overviewLang) ? overviewLang : undefined,
          attributionText: 'Agent-Reach Exa / Internet Archive',
        });
      }),
  );

  return resolved.filter((m): m is ScrapedMovieCandidate => m !== null).slice(0, limit);
}

async function scrapeAgentReachJina(query?: string, limit = 6, page = 1): Promise<ScrapedMovieCandidate[]> {
  if (query?.trim()) {
    const markdown = await agentReachJinaRead('https://www.openculture.com/freemoviesonline');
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
  ];
  const targetUrl = curatedUrls[(page - 1) % curatedUrls.length];
  const markdown = await agentReachJinaRead(targetUrl);
  if (!markdown) return [];

  const discovered = discoverArchiveIdsFromText(markdown);
  const start = ((page - 1) * limit) % Math.max(1, discovered.archiveIds.length);
  const idSlice = discovered.archiveIds.slice(start, start + limit + 3);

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
  return pyItems
    .filter(
      (item) =>
        !STRICT_NON_MOVIE_OR_SERIES_RX.test(`${item.title} ${item.overview}`) &&
        !STRICT_MOVIE_ONLY_EXCLUSION_RX.test(`${item.title} ${item.overview}`),
    )
    .map((item) => {
      const detectedLang =
        extractLanguageHintFromOverview(item.overview) ||
        parseAudioLanguagesFromText([item.title, item.overview, item.streamUrl], '')[0] ||
        '';
      if (!isEnglishOrHindiCompatible({ language: detectedLang, title: item.title, overview: item.overview, streamUrl: item.streamUrl })) {
        return null;
      }
      return {
        externalRef: item.externalRef,
        sourceSite: 'Agent-Reach Exa' as const,
        title: item.title,
        overview: item.overview,
        releaseYear: extractYearFromText(item.title, item.overview),
        runtimeMinutes: 80,
        language: detectedLang,
        posterUrl: item.posterUrl,
        backdropUrl: item.posterUrl,
        rating: 7.4,
        genres: inferGenres(item.title, 'Drama'),
        streamUrl: item.streamUrl,
        format: item.format,
        qualityLabel: '720p',
        fileSizeBytes: item.fileSizeBytes,
        durationSeconds: 4800,
        audioTracks: [detectedLang],
        subtitleUrl: null,
        subtitles: [],
        attributionText: 'Agent-Reach Python Channel',
      };
    })
    .filter((m): m is NonNullable<typeof m> => m !== null);
}

async function scrapeWithPythonScrapling(query?: string, page = 1): Promise<ScrapedMovieCandidate[]> {
  const pyItems = await runPythonScraplingBridge(query, page);
  return pyItems
    .filter(
      (item) =>
        !STRICT_NON_MOVIE_OR_SERIES_RX.test(`${item.title} ${item.overview}`) &&
        !STRICT_MOVIE_ONLY_EXCLUSION_RX.test(`${item.title} ${item.overview}`),
    )
    .map((item) => {
      const detectedLang =
        extractLanguageHintFromOverview(item.overview) ||
        parseAudioLanguagesFromText([item.title, item.overview, item.streamUrl], '')[0] ||
        '';
      if (!isEnglishOrHindiCompatible({ language: detectedLang, title: item.title, overview: item.overview, streamUrl: item.streamUrl })) {
        return null;
      }
      return {
        externalRef: item.externalRef,
        sourceSite: 'Scrapling Spider' as const,
        title: item.title,
        overview: item.overview,
        releaseYear: extractYearFromText(item.title, item.overview),
        runtimeMinutes: 80,
        language: detectedLang,
        posterUrl: item.posterUrl,
        backdropUrl: item.posterUrl,
        rating: 7.3,
        genres: inferGenres(item.title, 'Drama'),
        streamUrl: item.streamUrl,
        format: item.format,
        qualityLabel: '720p',
        fileSizeBytes: item.fileSizeBytes,
        durationSeconds: 4800,
        audioTracks: [detectedLang],
        subtitleUrl: null,
        subtitles: [],
        attributionText: 'Scrapling Open Media Spider',
      };
    })
    .filter((m): m is NonNullable<typeof m> => m !== null);
}

// Cinemata (https://cinemata.org) — Listed on FMHY Film Archives
async function scrapeCinemataMovies(
  query?: string,
  limit = 6,
  page = 1,
  language?: string,
): Promise<ScrapedMovieCandidate[]> {
  try {
    const startPage = Math.max(1, ((page - 1) * 2) + 1);
    const urls = query?.trim()
      ? [`https://cinemata.org/api/v1/search?q=${encodeURIComponent(query.trim())}&page=${page}`]
      : [
          `https://cinemata.org/api/v1/media?page=${startPage + 2}`,
          `https://cinemata.org/api/v1/media?page=${startPage + 3}`,
        ];

    const listResponses = await Promise.all(
      urls.map(async (u) => {
        const resp = await scraplingFetch(u, { accept: 'application/json', timeoutMs: 6000, retries: 1 });
        if (!resp.ok) return [];
        const json = (await resp.json()) as {
          results?: Array<{
            friendly_token: string;
            title?: string;
            duration?: number;
            thumbnail_url?: string | null;
            add_date?: string;
          }>;
        };
        return json.results || [];
      }),
    );

    const candidates = listResponses
      .flat()
      .filter(
        (r) =>
          r.friendly_token &&
          r.title &&
          typeof r.duration === 'number' &&
          r.duration >= MIN_FEATURE_MOVIE_SECONDS &&
          !STRICT_NON_MOVIE_OR_SERIES_RX.test(r.title),
      )
      .slice(0, limit + 3);

    const resolved = await Promise.all(
      candidates.map(async (c): Promise<ScrapedMovieCandidate | null> => {
        try {
          const detailResp = await scraplingFetch(
            `https://cinemata.org/api/v1/media/${encodeURIComponent(c.friendly_token)}`,
            { accept: 'application/json', timeoutMs: 4500, retries: 1 },
          );
          if (!detailResp.ok) return null;
          const detail = (await detailResp.json()) as {
            title?: string;
            description?: string;
            duration?: number;
            add_date?: string;
            media_language_info?: Array<{ title?: string }> | string;
            media_language?: Array<{ title?: string }> | string;
            media_country_info?: Array<{ title?: string }>;
            poster_url?: string | null;
            thumbnail_url?: string | null;
            hls_info?: { master_file?: string };
            encodings_info?: Record<string, { h264?: { url?: string; size?: string } }>;
          };

          const title = (detail.title || c.title || '').trim().slice(0, 180);
          const overview = stripHtml(detail.description || 'Feature film from Cinemata open cinema archive.').slice(0, 600);
          if (title.length < 3 || STRICT_NON_MOVIE_OR_SERIES_RX.test(`${title} ${overview}`)) return null;

          const toAbs = (p?: string | null) => {
            if (!p) return null;
            return p.startsWith('http') ? p : `https://cinemata.org${p.startsWith('/') ? '' : '/'}${p}`;
          };

          const mp4Url =
            toAbs(detail.encodings_info?.['1080']?.h264?.url) ||
            toAbs(detail.encodings_info?.['720']?.h264?.url) ||
            toAbs(detail.encodings_info?.['480']?.h264?.url);
          const hlsUrl = toAbs(detail.hls_info?.master_file);
          const streamUrl = mp4Url || hlsUrl;
          if (!isSafeHttpUrl(streamUrl)) return null;

          const metaLanguageRaw = detail.media_language_info ?? detail.media_language;
          const explicitLangs = extractExplicitMetadataLanguages(metaLanguageRaw);
          if (explicitLangs.some((code) => !isEnglishOrHindiCode(code))) return null;
          const normLang = explicitLangs.find(isEnglishOrHindiCode) || '';
          const countryNames = (detail.media_country_info || []).map((x) => x.title).filter(Boolean).join(' ');
          if (
            !isEnglishOrHindiCompatible({
              language: normLang,
              title,
              overview: `${overview} ${countryNames}`,
              streamUrl,
              metadataLanguage: metaLanguageRaw,
            })
          ) {
            return null;
          }
          if (language && language !== 'all' && normLang !== normalizeLanguageCode(language, '')) {
            return null;
          }

          const rawYear = extractYearFromText(title, detail.add_date);
          const thumb = toAbs(detail.poster_url) || toAbs(detail.thumbnail_url) || upgradeArtworkUrl(c.thumbnail_url);
          const hdArt = await resolveHdArtwork({
            title,
            year: rawYear,
            mediaType: 'movie',
            existingPosterUrl: thumb,
            existingBackdropUrl: thumb,
          });
          const durSec = Math.round(detail.duration || c.duration || MIN_FEATURE_MOVIE_SECONDS);

          return {
            externalRef: `cinemata:${c.friendly_token}`,
            sourceSite: 'Cinemata',
            title,
            overview,
            releaseYear: rawYear,
            runtimeMinutes: Math.max(40, Math.round(durSec / 60)),
            language: normLang,
            posterUrl: hdArt.posterUrl,
            backdropUrl: hdArt.backdropUrl,
            rating: 7.6,
            genres: inferGenres(`${title} ${overview}`, 'Documentary'),
            streamUrl,
            format: mp4Url ? 'mp4' : 'hls',
            qualityLabel: detail.encodings_info?.['1080']?.h264?.url ? '1080p' : '720p',
            fileSizeBytes: 0,
            durationSeconds: durSec,
            audioTracks: [normLang],
            subtitleUrl: null,
            subtitles: [],
            attributionText: 'Cinemata Open Cinema Archive (FMHY)',
          };
        } catch {
          return null;
        }
      }),
    );

    return resolved.filter((m): m is ScrapedMovieCandidate => m !== null).slice(0, limit);
  } catch {
    return [];
  }
}

// RetroFlix (https://retroflix.org) — Listed on FMHY Classics / Public Domain
async function scrapeRetroFlixArchives(
  query?: string,
  limit = 6,
  page = 1,
): Promise<ScrapedMovieCandidate[]> {
  try {
    const qParam = query?.trim() ? `&search=${encodeURIComponent(query.trim())}` : '';
    const resp = await scraplingFetch(
      `https://retroflix.org/wp-json/wp/v2/watch?per_page=18&page=${Math.max(1, page)}${qParam}`,
      { accept: 'application/json', timeoutMs: 6000, retries: 1 },
    );
    if (!resp.ok) return [];
    const posts = (await resp.json()) as Array<{
      link?: string;
      title?: { rendered?: string };
      excerpt?: { rendered?: string };
    }>;
    if (!Array.isArray(posts)) return [];

    const candidates = posts.slice(0, limit + 6);
    const resolved = await Promise.all(
      candidates.map(async (post): Promise<ScrapedMovieCandidate | null> => {
        if (!post.link || !isSafeHttpUrl(post.link)) return null;
        try {
          const pageResp = await scraplingFetch(post.link, { accept: 'text/html', timeoutMs: 4500, retries: 0 });
          if (!pageResp.ok) return null;
          const html = await pageResp.text();
          const discovered = discoverArchiveIdsFromText(html);
          const iaId = discovered.archiveIds[0];
          if (!iaId) return null;
          const cleanTitle = stripHtml(post.title?.rendered || iaId.replace(/[_-]+/g, ' '));
          const overview = stripHtml(post.excerpt?.rendered || '') || 'Classic public-domain film indexed on RetroFlix (FMHY).';
          return resolveArchiveIdentifierMovie(iaId, {
            externalRef: `retroflix:${iaId}`,
            sourceSite: 'RetroFlix',
            title: cleanTitle,
            year: extractYearFromText(cleanTitle, overview),
            overview,
            attributionText: 'RetroFlix / Internet Archive (FMHY)',
          });
        } catch {
          return null;
        }
      }),
    );

    return resolved.filter((m): m is ScrapedMovieCandidate => m !== null).slice(0, limit);
  } catch {
    return [];
  }
}

// FMHY Live Directory Crawler (https://raw.githubusercontent.com/fmhy/edit/main/docs/video.md + publicdomainmovie.net / cinetimes)
let cachedFmhyArchiveUrls: string[] | null = null;
let cachedFmhyFetchedAt = 0;

async function scrapeFmhyOpenArchives(query?: string, limit = 6, page = 1): Promise<ScrapedMovieCandidate[]> {
  try {
    if (!cachedFmhyArchiveUrls || Date.now() - cachedFmhyFetchedAt > 1000 * 60 * 30) {
      const mdResp = await scraplingFetch(
        'https://raw.githubusercontent.com/fmhy/edit/main/docs/video.md',
        { accept: 'text/plain', timeoutMs: 6000, retries: 1 },
      );
      if (mdResp.ok) {
        const md = await mdResp.text();
        const sectionStart = md.indexOf('## ▷ Classics / Public Domain');
        const sectionEnd = md.indexOf('# ► Live TV', sectionStart);
        const slice = sectionStart >= 0 ? md.slice(sectionStart, sectionEnd > sectionStart ? sectionEnd : sectionStart + 8000) : md;
        const urls = Array.from(new Set(slice.match(/https?:\/\/[^\s)]+/g) || [])).filter((u) =>
          /archive\.org|publicdomainmovie\.net|cinetimes\.org|retroflix\.org|cinemata\.org/i.test(u),
        );
        cachedFmhyArchiveUrls = urls;
        cachedFmhyFetchedAt = Date.now();
      }
    }

    const targets = [
      'https://publicdomainmovie.net/',
      'https://publicdomainmovie.net/feature_movies?page=' + Math.max(0, (page - 1) % 10),
      'https://cinetimes.org/en/',
      ...(cachedFmhyArchiveUrls || []).filter((u) => u.includes('archive.org/details/')),
    ];
    const pickedUrl = targets[(page - 1) % targets.length];
    if (!pickedUrl || !isSafeHttpUrl(pickedUrl)) return [];

    const pageResp = await scraplingFetch(pickedUrl, { accept: 'text/html', timeoutMs: 5500, retries: 1 });
    if (!pageResp.ok) return [];
    const html = await pageResp.text();
    const discovered = discoverArchiveIdsFromText(html);
    const ids = query?.trim()
      ? discovered.archiveIds.filter((id) => id.toLowerCase().includes(query.trim().toLowerCase()))
      : discovered.archiveIds;

    const sliceIds = ids.slice(0, limit + 4);
    const resolved = await Promise.all(
      sliceIds.map((id) =>
        resolveArchiveIdentifierMovie(id, {
          externalRef: `fmhy:${id}`,
          sourceSite: 'FMHY Archives',
          title: id.replace(/[_-]+/g, ' '),
          attributionText: 'FMHY Classics / Internet Archive',
        }),
      ),
    );
    return resolved.filter((m): m is ScrapedMovieCandidate => m !== null).slice(0, limit);
  } catch {
    return [];
  }
}

export async function scrapeMultiSiteCatalog(
  query?: string,
  limitPerSource = 8,
  page = 1,
  language?: string,
  yearRange?: string,
): Promise<MultiScrapeResult> {
  const safePage = Math.max(1, Math.min(30, page));
  const tasks = await Promise.allSettled([
    scrapeInternetArchiveMovies(query, limitPerSource, safePage, language, yearRange),
    scrapeInternetArchiveSeries(query, Math.max(5, Math.floor(limitPerSource * 0.75)), safePage, language, yearRange),
    scrapeWikiFlix(query, limitPerSource, safePage, language),
    scrapeGitHubPublicDomainIndex(query, Math.max(5, Math.floor(limitPerSource * 0.75)), safePage),
    scrapeCinemataMovies(query, limitPerSource, safePage, language),
    scrapeRetroFlixArchives(query, Math.max(4, Math.floor(limitPerSource * 0.6)), safePage),
    scrapeFmhyOpenArchives(query, Math.max(4, Math.floor(limitPerSource * 0.6)), safePage),
    scrapeAgentReachExa(query, limitPerSource, safePage, language, yearRange),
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
    'Cinemata',
    'RetroFlix',
    'FMHY Archives',
    'Agent-Reach Exa',
    'Agent-Reach Jina',
    'Agent-Reach Python',
    'Scrapling Spider',
  ];

  const sourceDiagnostics: SourceDiagnostic[] = [];
  tasks.forEach((res, idx) => {
    const label = sourceLabels[idx];
    if (res.status === 'rejected') {
      sourceDiagnostics.push({
        name: label,
        status: 'failed',
        count: 0,
        error: res.reason instanceof Error ? res.reason.message : 'Source request failed',
      });
      return;
    }
    const count = res.value.length;
    if (count === 0) {
      sourceDiagnostics.push({ name: label, status: 'degraded', count: 0 });
      return;
    }
    sourcesChecked.push(label);
    sourceDiagnostics.push({ name: label, status: 'success', count });
    if (idx === 1) {
      rawSeries.push(...(res.value as ScrapedSeriesCandidate[]));
    } else {
      rawMovies.push(...(res.value as ScrapedMovieCandidate[]));
    }
  });

  const uniqueMovies = new Map<string, ScrapedMovieCandidate>();
  const seenTitleLang = new Set<string>();
  for (const m of rawMovies) {
    if (m.durationSeconds < MIN_FEATURE_MOVIE_SECONDS) continue;
    if (
      STRICT_NON_MOVIE_OR_SERIES_RX.test(`${m.title} ${m.overview}`) ||
      STRICT_MOVIE_ONLY_EXCLUSION_RX.test(`${m.title} ${m.overview}`)
    ) {
      continue;
    }
    if (
      !isEnglishOrHindiCompatible({
        language: m.language,
        audioTracks: m.audioTracks,
        title: m.title,
        overview: m.overview,
        streamUrl: m.streamUrl,
      })
    ) {
      continue;
    }
    const baseKey = `${m.title.split(':')[0].toLowerCase().replace(/[^a-z0-9]+/g, '')}:${m.language}`;
    if (!uniqueMovies.has(m.externalRef) && !seenTitleLang.has(baseKey)) {
      uniqueMovies.set(m.externalRef, m);
      seenTitleLang.add(baseKey);
    }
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
        if (s.episodes.length < MIN_SERIES_EPISODES) return null;
        if (STRICT_NON_MOVIE_OR_SERIES_RX.test(`${s.title} ${s.overview}`)) return null;
        const firstEp = s.episodes[0];
        if (!firstEp) return null;
        const seriesAudio = Array.from(new Set(s.episodes.flatMap((e) => e.audioTracks || [])));
        if (
          !isEnglishOrHindiCompatible({
            language: s.language,
            audioTracks: seriesAudio,
            title: s.title,
            overview: s.overview,
            streamUrl: firstEp.streamUrl,
          })
        ) {
          return null;
        }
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

  return { movies: verifiedMovies, series: verifiedSeries, sourcesChecked, sourceDetails: sourceDiagnostics };
}

export async function syncScrapedCatalog(
  db: CinemaDatabase,
  query?: string,
  limitPerSource = 6,
  page = 1,
  language?: string,
  yearRange?: string,
  triggerType: 'scheduled' | 'manual' | 'search' = 'manual',
): Promise<{ addedMovies: number; addedSeries: number; sourcesChecked: string[] }> {
  try {
    const scraped = await scrapeMultiSiteCatalog(query, limitPerSource, page, language, yearRange);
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

    db.recordScrapeRun({
      triggerType,
      addedMovies,
      addedSeries,
      sourcesChecked: scraped.sourcesChecked,
      sourceDetails: scraped.sourceDetails,
    });

    return {
      addedMovies,
      addedSeries,
      sourcesChecked: scraped.sourcesChecked,
    };
  } catch (err) {
    db.recordScrapeRun({
      triggerType,
      addedMovies: 0,
      addedSeries: 0,
      sourcesChecked: [],
      errorMessage: err instanceof Error ? err.message : 'Scrape run failed',
    });
    throw err;
  }
}
