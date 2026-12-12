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
    | 'Internet Archive Hindi'
    | 'PeerTube Cinema'
    | 'WikiFlix'
    | 'Wikimedia Commons'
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
  sourceSite:
    | 'Internet Archive TV'
    | 'Internet Archive Hindi TV'
    | 'Archive Movie Serials'
    | 'Agent-Reach Exa Series'
    | 'PeerTube Series'
    | 'Wikimedia Commons Series'
    | 'Cinemata Series'
    | 'FMHY Series';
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
    '(collection:feature_films OR collection:independent_films OR collection:sci-fi_horror OR collection:film_noir OR collection:comedy_films OR collection:cultfilms OR collection:classic_cinema OR collection:drive_in_movies OR ((collection:opensource_movies OR collection:moviesandfilms OR licenseurl:*creativecommons*) AND (subject:"feature film" OR subject:"full movie" OR subject:"independent film")))';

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
  const noiseExclusion = ' -collection:tvarchive -collection:tvnews -title:"DT"';

  const qExpr = cleanQ
    ? `(${cleanQ}) AND ${collections} AND mediatype:movies${langFilter}${yearFilter}${noiseExclusion}`
    : `${collections} AND mediatype:movies${langFilter}${yearFilter}${noiseExclusion}`;

  const sortOrder = page % 3 === 0 ? 'publicdate+desc' : 'downloads+desc';
  const searchUrl =
    `https://archive.org/advancedsearch.php?q=${encodeURIComponent(qExpr)}` +
    `&fl[]=identifier,title,year,description,language&sort[]=${sortOrder}&rows=${limit + 16}&page=${page}&output=json`;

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

  const docs = (data.response?.docs || []).slice(0, limit + 14);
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

async function scrapeInternetArchiveHindiMovies(
  query?: string,
  limit = 6,
  page = 1,
  language?: string,
  yearRange?: string,
): Promise<ScrapedMovieCandidate[]> {
  const targetLang = language && language !== 'all' ? normalizeLanguageCode(language, '') : '';
  if (targetLang && targetLang !== 'hi') return [];
  const cleanQ = query?.replace(/["()]/g, ' ').trim();
  const pools = [
    '(collection:feature_films OR collection:moviesandfilms OR collection:opensource_movies OR collection:bollywood OR collection:hindicinema OR collection:indian_cinema)',
    '(subject:"hindi movie" OR subject:"hindi film" OR subject:"bollywood" OR subject:"hindi cinema" OR title:("Full Movie" OR "Hindi"))',
  ];
  const pool = pools[(page - 1) % pools.length];
  const yearFilter = getArchiveYearBounds(yearRange && yearRange !== 'all' ? yearRange : undefined);
  const qExpr = cleanQ
    ? `(${cleanQ}) AND ${pool} AND mediatype:movies AND ${ARCHIVE_LANGUAGE_EXPRESSIONS.hi}${yearFilter} -collection:tvarchive`
    : `${pool} AND mediatype:movies AND ${ARCHIVE_LANGUAGE_EXPRESSIONS.hi}${yearFilter} -collection:tvarchive`;

  const searchUrl =
    `https://archive.org/advancedsearch.php?q=${encodeURIComponent(qExpr)}` +
    `&fl[]=identifier,title,year,description,language&sort[]=downloads+desc&rows=${limit + 14}&page=${page}&output=json`;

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

  const docs = (data.response?.docs || []).slice(0, limit + 12);
  const resolved = await Promise.all(
    docs.map(async (doc) => {
      const explicitLangs = extractExplicitMetadataLanguages(doc.language);
      if (explicitLangs.some((code) => !isEnglishOrHindiCode(code))) return null;
      const rawDesc = Array.isArray(doc.description) ? doc.description.join(' ') : doc.description || '';
      const overview = stripHtml(rawDesc).slice(0, 600) || 'Hindi-language feature film archived at Internet Archive.';
      return resolveArchiveIdentifierMovie(doc.identifier, {
        externalRef: `ia-hi:${doc.identifier}`,
        sourceSite: 'Internet Archive Hindi',
        title: doc.title || doc.identifier,
        year: extractYearFromText(doc.title, doc.year, overview),
        overview,
        language: explicitLangs.find(isEnglishOrHindiCode) || 'hi',
        attributionText: 'Internet Archive (Hindi Cinema)',
      });
    }),
  );
  return resolved.filter((m): m is ScrapedMovieCandidate => m !== null).slice(0, limit);
}

async function resolveArchiveIdentifierSeries(
  identifier: string,
  meta: {
    title?: string;
    year?: number | null;
    overview?: string;
    language?: string;
    externalRef?: string;
    sourceSite?: ScrapedSeriesCandidate['sourceSite'];
    genres?: string[];
  },
): Promise<ScrapedSeriesCandidate | null> {
  try {
    const showTitle = (meta.title || identifier).trim().slice(0, 180);
    const overview = (meta.overview || 'Television & episodic series.').trim().slice(0, 600);
    if (showTitle.length < 3 || /^\d{4}$/.test(showTitle) || STRICT_NON_MOVIE_OR_SERIES_RX.test(`${showTitle} ${overview}`)) {
      return null;
    }

    const docExplicitLangs = meta.language ? extractExplicitMetadataLanguages(meta.language) : [];
    if (docExplicitLangs.some((code) => !isEnglishOrHindiCode(code))) return null;

    const [filesResp, metaResp] = await Promise.all([
      scraplingFetch(
        `https://archive.org/metadata/${encodeURIComponent(identifier)}/files`,
        { accept: 'application/json', timeoutMs: 5000, retries: 1 },
      ),
      scraplingFetch(
        `https://archive.org/metadata/${encodeURIComponent(identifier)}/metadata`,
        { accept: 'application/json', timeoutMs: 3500, retries: 0 },
      ).catch(() => null),
    ]);
    if (!filesResp.ok) return null;
    const filesJson = (await filesResp.json()) as {
      result?: Array<{ name: string; format?: string; size?: string; length?: string; height?: string }>;
    };
    const allFiles = filesJson.result || [];
    let rawMetaLang: unknown = meta.language;
    let rawMetaSubject: unknown;
    let metaTitle = showTitle;
    if (metaResp && metaResp.ok) {
      try {
        const mj = (await metaResp.json()) as {
          result?: { language?: string | string[]; subject?: string | string[]; title?: string };
        };
        if (mj.result?.language !== undefined) rawMetaLang = mj.result.language;
        rawMetaSubject = mj.result?.subject;
        if (!meta.title && mj.result?.title) {
          metaTitle = String(mj.result.title).trim().slice(0, 180) || showTitle;
        }
      } catch {
        // Ignore metadata parse errors
      }
    }
    const metaLangs = extractExplicitMetadataLanguages(rawMetaLang);
    if (metaLangs.some((code) => !isEnglishOrHindiCode(code))) return null;

    const playableFiles = allFiles
      .filter((f) => {
        if (typeof f.name !== 'string') return false;
        const lower = f.name.toLowerCase();
        if (!lower.endsWith('.mp4') && !lower.endsWith('.mkv') && !lower.endsWith('.webm')) return false;
        if (lower.includes('.ia.mp4') || /trailer|teaser|sample|promo/i.test(lower)) return false;
        const dur = f.length ? Number.parseFloat(f.length) : NaN;
        if (Number.isFinite(dur) && dur < MIN_SERIES_EPISODE_SECONDS) return false;
        const size = f.size ? Number.parseInt(f.size, 10) : 0;
        if (size > 0 && size < 4_000_000) return false;
        return true;
      })
      .sort((a, b) => {
        const aExt = a.name.toLowerCase().endsWith('.mp4') ? 0 : 1;
        const bExt = b.name.toLowerCase().endsWith('.mp4') ? 0 : 1;
        if (aExt !== bExt) return aExt - bExt;
        return a.name.localeCompare(b.name, undefined, { numeric: true });
      });

    if (playableFiles.length < MIN_SERIES_EPISODES) return null;

    const rawLang = metaLangs.find(isEnglishOrHindiCode) || docExplicitLangs.find(isEnglishOrHindiCode) || '';
    const normLang = normalizeLanguageCode(rawLang, '');
    if (
      !isEnglishOrHindiCompatible({
        language: normLang,
        title: metaTitle,
        overview,
        metadataLanguage: rawMetaLang,
        subject: rawMetaSubject,
        fileNames: allFiles.map((f) => f.name),
      })
    ) {
      return null;
    }

    const parsedSeriesYear = meta.year ?? extractYearFromText(metaTitle, overview);
    const artwork = await resolveHdArtwork({
      title: metaTitle,
      year: parsedSeriesYear,
      mediaType: 'series',
      identifier,
      archiveFiles: allFiles,
    });

    // Deduplicate same episode encoded in both MP4 and MKV so alternateAssets merge instead of creating duplicate episodes
    const groupedFiles = new Map<string, typeof playableFiles[number]>();
    const seasonEpCounters = new Map<number, number>();
    for (const f of playableFiles) {
      const parsedSE = parseSeasonEpisodeFromName(f.name);
      const stem = (f.name.split('/').pop() || f.name).replace(/\.(mp4|mkv|webm)$/i, '').toLowerCase();
      const key =
        parsedSE.episodeNumber !== null
          ? `s${parsedSE.seasonNumber}e${parsedSE.episodeNumber}`
          : `stem:${stem}`;
      if (!groupedFiles.has(key)) {
        groupedFiles.set(key, f);
      }
    }

    const uniqueEpFiles = Array.from(groupedFiles.values()).slice(0, 36);
    if (uniqueEpFiles.length < MIN_SERIES_EPISODES) return null;

    const episodes = uniqueEpFiles
      .map((epFile) => {
        const streamUrl = `https://archive.org/download/${encodeURIComponent(identifier)}/${epFile.name
          .split('/')
          .map(encodeURIComponent)
          .join('/')}`;
        const lengthSec = epFile.length ? Number.parseFloat(epFile.length) : 1320;
        if (!Number.isFinite(lengthSec) || lengthSec < MIN_SERIES_EPISODE_SECONDS) return null;
        const sizeBytes = epFile.size ? Number.parseInt(epFile.size, 10) : 0;
        const parsedSE = parseSeasonEpisodeFromName(epFile.name);
        const nextCount = (seasonEpCounters.get(parsedSE.seasonNumber) || 0) + 1;
        const episodeNumber = parsedSE.episodeNumber ?? nextCount;
        seasonEpCounters.set(parsedSE.seasonNumber, Math.max(nextCount, episodeNumber));

        const epMatched = matchArchiveVideoVariants(
          allFiles,
          identifier,
          normLang,
          epFile.name,
          `${metaTitle} ${rawLang}`,
        );
        const epAudioTracks = Array.from(
          new Set([
            ...parseAudioLanguagesFromText([rawLang, metaTitle, epFile.name], normLang).filter(isEnglishOrHindiCode),
            ...epMatched.variants.flatMap((v) => v.audioTracks.filter(isEnglishOrHindiCode)),
          ]),
        );
        if (epAudioTracks.length === 0) return null;

        const lowerName = epFile.name.toLowerCase();
        const epFormat: MediaFormat = lowerName.endsWith('.mkv')
          ? 'mkv'
          : lowerName.endsWith('.webm')
            ? 'webm'
            : 'mp4';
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
          ?.replace(/\.(mp4|mkv|webm)$/i, '')
          .replace(/[_-]+/g, ' ')
          .trim();
        const epSubtitles = extractArchiveSubtitleTracks(allFiles, identifier, normLang, epFile.name);

        return {
          seasonNumber: parsedSE.seasonNumber,
          episodeNumber,
          title: cleanEpName || `Episode ${episodeNumber}`,
          overview,
          runtimeMinutes: Math.max(4, Math.round(lengthSec / 60)),
          streamUrl,
          format: epFormat,
          fileSizeBytes: Number.isFinite(sizeBytes) ? sizeBytes : 0,
          durationSeconds: Math.round(lengthSec),
          stillUrl: artwork.backdropUrl || artwork.posterUrl,
          audioTracks: epAudioTracks,
          alternateAssets,
          subtitles: epSubtitles,
        };
      })
      .filter((ep): ep is NonNullable<typeof ep> => ep !== null && isSafeHttpUrl(ep.streamUrl));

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
      externalRef: meta.externalRef || `ia-series:${identifier}`,
      sourceSite: meta.sourceSite || 'Internet Archive TV',
      title: metaTitle,
      overview,
      firstAirYear: parsedSeriesYear && parsedSeriesYear >= 1920 ? parsedSeriesYear : null,
      language: normLang,
      posterUrl: artwork.posterUrl,
      backdropUrl: artwork.backdropUrl,
      rating: 7.8,
      genres: meta.genres || inferGenres(`${metaTitle} ${overview}`, 'Drama'),
      episodes: dedupedEps,
    };
  } catch {
    return null;
  }
}

async function scrapeInternetArchiveSeries(
  query?: string,
  limit = 6,
  page = 1,
  language?: string,
  yearRange?: string,
): Promise<ScrapedSeriesCandidate[]> {
  const cleanQ = query?.replace(/["()]/g, ' ').trim();
  const seriesPools = [
    '(collection:classic_tv OR collection:television_shows OR collection:more_classic_tv OR subject:"complete series" OR title:"Complete Series")',
    '(subject:"television series" OR subject:"tv series" OR subject:"web series" OR subject:"animated series" OR title:("Season 1" OR "Season 01" OR "All Episodes"))',
    '(collection:cartoons OR collection:television_shows OR subject:"sitcom" OR subject:"mini-series" OR subject:"crime drama")',
  ];
  const seriesCollections = seriesPools[(page - 1) % seriesPools.length];
  const targetLang = language && language !== 'all' ? normalizeLanguageCode(language, '') : '';
  if (targetLang && !isEnglishOrHindiCode(targetLang)) return [];
  const enHiSeriesFilter = `(${ARCHIVE_LANGUAGE_EXPRESSIONS.en} OR ${ARCHIVE_LANGUAGE_EXPRESSIONS.hi})`;
  const langFilter =
    targetLang && ARCHIVE_LANGUAGE_EXPRESSIONS[targetLang]
      ? ` AND ${ARCHIVE_LANGUAGE_EXPRESSIONS[targetLang]}`
      : ` AND ${enHiSeriesFilter}`;
  const effectiveYearRange =
    yearRange && yearRange !== 'all' ? yearRange : !cleanQ && page % 2 === 1 ? '2000-2026' : undefined;
  const yearFilter = getArchiveYearBounds(effectiveYearRange);
  const tvNoiseFilter = ' -collection:tvarchive -collection:tvnews -title:"DT" -title:"News"';

  const qExpr = cleanQ
    ? `(${cleanQ}) AND ${seriesCollections} AND mediatype:movies${langFilter}${yearFilter}${tvNoiseFilter}`
    : `${seriesCollections} AND mediatype:movies${langFilter}${yearFilter}${tvNoiseFilter}`;

  const sortOrder = page % 3 === 0 ? 'publicdate+desc' : 'downloads+desc';
  const searchUrl =
    `https://archive.org/advancedsearch.php?q=${encodeURIComponent(qExpr)}` +
    `&fl[]=identifier,title,year,description,language&sort[]=${sortOrder}&rows=${limit + 16}&page=${page}&output=json`;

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

  const docs = (data.response?.docs || []).slice(0, limit + 12);
  const resolved = await Promise.all(
    docs.map(async (doc) => {
      const explicitLangs = extractExplicitMetadataLanguages(doc.language);
      if (explicitLangs.some((code) => !isEnglishOrHindiCode(code))) return null;
      const rawDesc = Array.isArray(doc.description) ? doc.description.join(' ') : doc.description || '';
      const overview = stripHtml(rawDesc).slice(0, 600) || 'Television & episodic series.';
      return resolveArchiveIdentifierSeries(doc.identifier, {
        externalRef: `ia-series:${doc.identifier}`,
        sourceSite: 'Internet Archive TV',
        title: doc.title || doc.identifier,
        year: extractYearFromText(doc.title, doc.year, overview),
        overview,
        language: explicitLangs.find(isEnglishOrHindiCode) || undefined,
      });
    }),
  );

  return resolved.filter((s): s is ScrapedSeriesCandidate => s !== null).slice(0, limit);
}

async function scrapeInternetArchiveHindiSeries(
  query?: string,
  limit = 5,
  page = 1,
  language?: string,
  yearRange?: string,
): Promise<ScrapedSeriesCandidate[]> {
  const targetLang = language && language !== 'all' ? normalizeLanguageCode(language, '') : '';
  if (targetLang && targetLang !== 'hi') return [];
  const cleanQ = query?.replace(/["()]/g, ' ').trim();
  const hindiPools = [
    '(subject:"hindi tv" OR subject:"indian tv" OR subject:"doordarshan" OR subject:"hindi web series" OR subject:"hindi serial" OR title:("Season" OR "Episode" OR "All Episodes" OR "Complete Series"))',
    '(subject:"hindi dubbed" OR subject:"hindi" OR collection:television_shows OR collection:opensource_movies OR collection:moviesandfilms) AND title:("Season" OR "EP" OR "Episode" OR "S01" OR "Series")',
  ];
  const pool = hindiPools[(page - 1) % hindiPools.length];
  const yearFilter = getArchiveYearBounds(yearRange && yearRange !== 'all' ? yearRange : undefined);
  const qExpr = cleanQ
    ? `(${cleanQ}) AND ${pool} AND mediatype:movies AND ${ARCHIVE_LANGUAGE_EXPRESSIONS.hi}${yearFilter} -collection:tvarchive`
    : `${pool} AND mediatype:movies AND ${ARCHIVE_LANGUAGE_EXPRESSIONS.hi}${yearFilter} -collection:tvarchive`;

  const searchUrl =
    `https://archive.org/advancedsearch.php?q=${encodeURIComponent(qExpr)}` +
    `&fl[]=identifier,title,year,description,language&sort[]=downloads+desc&rows=${limit + 14}&page=${page}&output=json`;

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

  const docs = (data.response?.docs || []).slice(0, limit + 12);
  const resolved = await Promise.all(
    docs.map(async (doc) => {
      const explicitLangs = extractExplicitMetadataLanguages(doc.language);
      if (explicitLangs.some((code) => !isEnglishOrHindiCode(code))) return null;
      const rawDesc = Array.isArray(doc.description) ? doc.description.join(' ') : doc.description || '';
      const overview = stripHtml(rawDesc).slice(0, 600) || 'Hindi television & web series archived at Internet Archive.';
      return resolveArchiveIdentifierSeries(doc.identifier, {
        externalRef: `ia-hi-series:${doc.identifier}`,
        sourceSite: 'Internet Archive Hindi TV',
        title: doc.title || doc.identifier,
        year: extractYearFromText(doc.title, doc.year, overview),
        overview,
        language: explicitLangs.find(isEnglishOrHindiCode) || 'hi',
      });
    }),
  );
  return resolved.filter((s): s is ScrapedSeriesCandidate => s !== null).slice(0, limit);
}

async function scrapeArchiveMovieSerials(
  query?: string,
  limit = 4,
  page = 1,
  language?: string,
): Promise<ScrapedSeriesCandidate[]> {
  const targetLang = language && language !== 'all' ? normalizeLanguageCode(language, '') : '';
  if (targetLang && !isEnglishOrHindiCode(targetLang)) return [];
  const cleanQ = query?.replace(/["()]/g, ' ').trim();
  const langClause = targetLang && ARCHIVE_LANGUAGE_EXPRESSIONS[targetLang]
    ? ` AND ${ARCHIVE_LANGUAGE_EXPRESSIONS[targetLang]}`
    : ` AND (${ARCHIVE_LANGUAGE_EXPRESSIONS.en} OR ${ARCHIVE_LANGUAGE_EXPRESSIONS.hi})`;
  const serialPools = '(collection:serials OR collection:movie_serials OR collection:more_classic_tv OR subject:"chapter play" OR subject:"movie serial")';
  const qExpr = cleanQ
    ? `(${cleanQ}) AND ${serialPools} AND mediatype:movies${langClause} -collection:tvarchive`
    : `${serialPools} AND mediatype:movies${langClause} -collection:tvarchive`;

  const searchUrl =
    `https://archive.org/advancedsearch.php?q=${encodeURIComponent(qExpr)}` +
    `&fl[]=identifier,title,year,description,language&sort[]=downloads+desc&rows=${limit + 10}&page=${page}&output=json`;

  const resp = await scraplingFetch(searchUrl, { accept: 'application/json', timeoutMs: 6000 });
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
    docs.map((doc) => {
      const explicitLangs = extractExplicitMetadataLanguages(doc.language);
      if (explicitLangs.some((code) => !isEnglishOrHindiCode(code))) return Promise.resolve(null);
      const rawDesc = Array.isArray(doc.description) ? doc.description.join(' ') : doc.description || '';
      const overview = stripHtml(rawDesc).slice(0, 600) || 'Classic chapter serial archived at Internet Archive.';
      return resolveArchiveIdentifierSeries(doc.identifier, {
        externalRef: `ia-serial:${doc.identifier}`,
        sourceSite: 'Archive Movie Serials',
        title: doc.title || doc.identifier,
        year: extractYearFromText(doc.title, doc.year, overview),
        overview,
        language: explicitLangs.find(isEnglishOrHindiCode) || undefined,
      });
    }),
  );
  return resolved.filter((s): s is ScrapedSeriesCandidate => s !== null).slice(0, limit);
}

// WikiFlix (https://github.com/magnusmanske/wikistream) Toolforge API adapter (Paginated Multi-Genre & En/Hi)
async function scrapeWikiFlix(
  query?: string,
  limit = 8,
  page = 1,
  language?: string,
): Promise<ScrapedMovieCandidate[]> {
  const sections = [
    { prop: '364', q: '1860', lang: 'en', genre: 'Drama' }, // English
    { prop: '364', q: '1568', lang: 'hi', genre: 'Drama' }, // Hindi
    { prop: '136', q: '157443', lang: 'en', genre: 'Comedy' }, // Comedy
    { prop: '136', q: '157394', lang: 'en', genre: 'Sci-Fi' }, // Sci-Fi
    { prop: '136', q: '130231', lang: 'en', genre: 'Drama' }, // Drama
    { prop: '136', q: '200092', lang: 'en', genre: 'Thriller' }, // Horror
    { prop: '136', q: '188473', lang: 'en', genre: 'Action' }, // Action
    { prop: '136', q: '202866', lang: 'en', genre: 'Animation' }, // Animation
    { prop: '136', q: '1200678', lang: 'en', genre: 'Thriller' }, // Mystery
    { prop: '361', q: '823422', lang: 'en', genre: 'Drama' }, // National Film Registry
  ];

  const normTarget = language && language !== 'all' ? normalizeLanguageCode(language, 'en') : null;
  const matchingSection = normTarget ? sections.find((s) => s.lang === normTarget) : null;
  const section = matchingSection || sections[(page - 1) % sections.length];
  const sectionCycle = Math.floor((page - 1) / (matchingSection ? 1 : sections.length));
  const apiOffset = sectionCycle * 25;

  const url = query?.trim()
    ? `https://wikiflix.toolforge.org/api.php?action=search&q=${encodeURIComponent(query.trim())}`
    : `https://wikiflix.toolforge.org/api.php?action=get_section&property=${section.prop}&q=${section.q}&offset=${apiOffset}&limit=35`;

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

  const candidates = allEntries.slice(0, limit + 8);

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

// Wikimedia Commons open-license feature films (>= 40m WebM/MP4)
async function scrapeWikimediaCommonsMovies(
  query?: string,
  limit = 4,
  page = 1,
  language?: string,
): Promise<ScrapedMovieCandidate[]> {
  const normLang = language && language !== 'all' ? normalizeLanguageCode(language, '') : '';
  if (normLang && !isEnglishOrHindiCode(normLang)) return [];
  const defaultTerms = [
    'filetype:video "feature film" English',
    'filetype:video "public domain" film',
    'filetype:video "full movie"',
    'filetype:video "Charlie Chaplin" OR "Buster Keaton" feature',
  ];
  const q = query?.trim() ? `filetype:video ${query.trim()}` : defaultTerms[(page - 1) % defaultTerms.length];
  const offset = ((page - 1) * 12) % 60;
  try {
    const resp = await scraplingFetch(
      `https://commons.wikimedia.org/w/api.php?action=query&generator=search&gsrsearch=${encodeURIComponent(q)}&gsrnamespace=6&gsrlimit=12&gsroffset=${offset}&prop=videoinfo&viprop=url|size|duration|thumburl&iiurlwidth=800&format=json&origin=*`,
      { accept: 'application/json', timeoutMs: 5500, retries: 1 },
    );
    if (!resp.ok) return [];
    const data = (await resp.json()) as {
      query?: {
        pages?: Record<
          string,
          {
            pageid?: number;
            title?: string;
            videoinfo?: Array<{ url?: string; size?: number; duration?: number; thumburl?: string }>;
          }
        >;
      };
    };
    const pages = Object.values(data.query?.pages || {});
    const out: ScrapedMovieCandidate[] = [];
    for (const p of pages) {
      const info = p.videoinfo?.[0];
      if (!info?.url || !isSafeHttpUrl(info.url)) continue;
      const lower = info.url.toLowerCase();
      if (!lower.includes('.webm') && !lower.includes('.mp4')) continue;
      const durSec = typeof info.duration === 'number' ? Math.round(info.duration) : 0;
      if (durSec < MIN_FEATURE_MOVIE_SECONDS) continue;
      const title = (p.title || 'Commons Feature Film')
        .replace(/^File:/i, '')
        .replace(/\.(webm|mp4|ogv)$/i, '')
        .replace(/[_]+/g, ' ')
        .trim()
        .slice(0, 180);
      if (STRICT_NON_MOVIE_OR_SERIES_RX.test(title) || STRICT_MOVIE_ONLY_EXCLUSION_RX.test(title)) continue;
      const detectedLang = normLang || parseAudioLanguagesFromText([title, info.url], 'en').find(isEnglishOrHindiCode) || 'en';
      if (
        !isEnglishOrHindiCompatible({
          language: detectedLang,
          title,
          overview: `${title} feature film from Wikimedia Commons.`,
          streamUrl: info.url,
        })
      ) {
        continue;
      }
      const year = extractYearFromText(title);
      const art = await resolveHdArtwork({
        title,
        year,
        mediaType: 'movie',
        existingPosterUrl: isSafeHttpUrl(info.thumburl) ? info.thumburl : null,
      });
      out.push({
        externalRef: `commons:${p.pageid || encodeURIComponent(title)}`,
        sourceSite: 'Wikimedia Commons',
        title,
        overview: `${title} — public-domain / Creative Commons feature film hosted by Wikimedia Commons.`,
        releaseYear: year,
        runtimeMinutes: Math.max(40, Math.round(durSec / 60)),
        language: detectedLang,
        posterUrl: art.posterUrl,
        backdropUrl: art.backdropUrl || art.posterUrl,
        rating: 7.4,
        genres: inferGenres(title, 'Drama'),
        streamUrl: info.url,
        format: lower.includes('.webm') ? 'webm' : 'mp4',
        qualityLabel: '720p',
        fileSizeBytes: Number(info.size || 0),
        durationSeconds: durSec,
        audioTracks: [detectedLang],
        subtitleUrl: null,
        subtitles: [],
        attributionText: 'Wikimedia Commons (Public Domain / CC)',
      });
      if (out.length >= limit) break;
    }
    return out;
  } catch {
    return [];
  }
}

// Strict Feature Films only from PeerTube (>= 40 min)
async function scrapePeerTubeCinema(
  query?: string,
  limit = 5,
  page = 1,
  language?: string,
): Promise<ScrapedMovieCandidate[]> {
  const defaultQueries = [
    'feature film',
    'full movie',
    'science fiction film',
    'classic cinema',
    'independent film',
    'hindi full movie',
    'comedy feature film',
    'thriller movie',
  ];
  const q = query?.trim() || defaultQueries[(page - 1) % defaultQueries.length];
  const start = ((page - 1) * limit) % 60;
  const normLang = language && language !== 'all' ? normalizeLanguageCode(language, '') : '';
  if (normLang && !isEnglishOrHindiCode(normLang)) return [];
  const langParam = normLang
    ? `&languageOneOf[]=${encodeURIComponent(normLang)}`
    : '&languageOneOf[]=en&languageOneOf[]=hi';
  const searchResp = await scraplingFetch(
    `https://sepiasearch.org/api/v1/search/videos?search=${encodeURIComponent(q)}&durationMin=${MIN_FEATURE_MOVIE_SECONDS}&nsfw=false&start=${start}&count=${limit + 5}${langParam}`,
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

        const host = v.account!.host!.toLowerCase();
        if (host === 'video.hardlimit.com') return null;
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

async function scrapeAgentReachExaSeries(
  query?: string,
  limit = 5,
  page = 1,
  language?: string,
  yearRange?: string,
): Promise<ScrapedSeriesCandidate[]> {
  const topics = [
    'site:archive.org/details "complete series" english tv series',
    'site:archive.org/details "season 1" OR "all episodes" english series mp4',
    'site:archive.org/details hindi tv serial OR "hindi web series" OR doordarshan "episodes"',
    'site:archive.org/details "animated series" complete season english OR hindi',
    'site:archive.org/details "mini-series" OR "complete season" archive.org english',
  ];
  const normLang = language && language !== 'all' ? normalizeLanguageCode(language, '') : '';
  if (normLang && !isEnglishOrHindiCode(normLang)) return [];
  const langPrefix = normLang === 'hi' ? 'hindi ' : normLang === 'en' ? 'english ' : '';
  const yearHint =
    yearRange === '2020-2026'
      ? ' 2020..2026'
      : yearRange === '2010-2019'
        ? ' 2010..2019'
        : yearRange === '2000-2009'
          ? ' 2000..2009'
          : '';
  const exaQuery = query?.trim()
    ? `site:archive.org/details ${langPrefix}${query.trim()}${yearHint} "season" OR "episodes" OR "complete series"`
    : `${topics[(page - 1) % topics.length]}${yearHint}`;

  const hits = await agentReachExaSearch(exaQuery, limit + 5);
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
          overview: hit.text.replace(/\s+/g, ' ').trim().slice(0, 500) || 'Series discovered via Agent-Reach.',
        });
      }
    }
  }

  const resolved = await Promise.all(
    Array.from(candidateMap.entries())
      .slice(0, limit + 4)
      .map(([id, meta]) => {
        const overviewLang = extractLanguageHintFromOverview(meta.overview);
        if (hasDisallowedForeignSpokenIndicators({ title: meta.title, overview: meta.overview })) {
          return Promise.resolve(null);
        }
        return resolveArchiveIdentifierSeries(id, {
          externalRef: `ar-exa-series:${id}`,
          sourceSite: 'Agent-Reach Exa Series',
          title: meta.title,
          year: extractYearFromText(meta.title, meta.overview),
          overview: meta.overview,
          language: overviewLang && isEnglishOrHindiCode(overviewLang) ? overviewLang : undefined,
        });
      }),
  );

  return resolved.filter((s): s is ScrapedSeriesCandidate => s !== null).slice(0, limit);
}

async function scrapePeerTubeSeries(
  query?: string,
  limit = 3,
  page = 1,
  language?: string,
): Promise<ScrapedSeriesCandidate[]> {
  const normLang = language && language !== 'all' ? normalizeLanguageCode(language, '') : '';
  if (normLang && !isEnglishOrHindiCode(normLang)) return [];
  const queries = ['episode season 1', 'web series episode', 'episode 1 animated series'];
  const q = query?.trim() ? `${query.trim()} episode` : queries[(page - 1) % queries.length];
  const langParam = normLang
    ? `&languageOneOf[]=${encodeURIComponent(normLang)}`
    : '&languageOneOf[]=en&languageOneOf[]=hi';

  try {
    const resp = await scraplingFetch(
      `https://sepiasearch.org/api/v1/search/videos?search=${encodeURIComponent(q)}&durationMin=${MIN_SERIES_EPISODE_SECONDS}&nsfw=false&start=${((page - 1) * 10) % 40}&count=20${langParam}`,
      { accept: 'application/json', timeoutMs: 5500 },
    );
    if (!resp.ok) return [];
    const data = (await resp.json()) as {
      data?: Array<{
        uuid: string;
        name: string;
        description?: string | null;
        duration?: number;
        thumbnailUrl?: string;
        publishedAt?: string;
        language?: { id?: string } | null;
        account?: { host?: string; name?: string; displayName?: string };
        channel?: { name?: string; displayName?: string };
      }>;
    };

    // Group episodic videos from the same PeerTube channel/creator (>= 3 episodes)
    const buckets = new Map<string, NonNullable<typeof data.data>>();
    for (const v of data.data || []) {
      if (!v.account?.host || !v.uuid || typeof v.duration !== 'number' || v.duration < MIN_SERIES_EPISODE_SECONDS) continue;
      if (v.account.host.toLowerCase() === 'video.hardlimit.com') continue;
      if (STRICT_NON_MOVIE_OR_SERIES_RX.test(`${v.name} ${v.description || ''}`)) continue;
      if (hasDisallowedForeignSpokenIndicators({ title: v.name, overview: v.description || '' })) continue;
      const se = parseSeasonEpisodeFromName(v.name);
      if (se.episodeNumber === null) continue;
      const chKey = `${v.account.host}:${v.channel?.name || v.account.name || 'series'}`;
      const list = buckets.get(chKey) || [];
      list.push(v);
      buckets.set(chKey, list);
    }

    const out: ScrapedSeriesCandidate[] = [];
    for (const [chKey, vids] of buckets.entries()) {
      if (vids.length < MIN_SERIES_EPISODES) continue;
      const first = vids[0];
      const host = first.account!.host!;
      const showTitle = (first.channel?.displayName || first.account?.displayName || first.name.split(/[-:|]/)[0]).trim().slice(0, 180);
      const lang = first.language?.id ? normalizeLanguageCode(first.language.id, '') : 'en';
      if (!isEnglishOrHindiCode(lang)) continue;

      const episodes = (
        await Promise.all(
          vids.slice(0, 12).map(async (v, idx) => {
            try {
              const dResp = await scraplingFetch(`https://${host}/api/v1/videos/${encodeURIComponent(v.uuid)}`, {
                accept: 'application/json',
                timeoutMs: 3500,
                retries: 0,
              });
              if (!dResp.ok) return null;
              const detail = (await dResp.json()) as {
                streamingPlaylists?: Array<{ playlistUrl?: string; files?: Array<{ fileUrl?: string; size?: number }> }>;
                files?: Array<{ fileUrl?: string; size?: number }>;
              };
              const streamUrl =
                detail.files?.[0]?.fileUrl ||
                detail.streamingPlaylists?.[0]?.files?.[0]?.fileUrl ||
                detail.streamingPlaylists?.[0]?.playlistUrl ||
                null;
              if (!isSafeHttpUrl(streamUrl)) return null;
              const se = parseSeasonEpisodeFromName(v.name);
              const fmt: MediaFormat = streamUrl.includes('.m3u8') ? 'hls' : streamUrl.endsWith('.webm') ? 'webm' : 'mp4';
              const durSec = Math.round(v.duration || MIN_SERIES_EPISODE_SECONDS);
              return {
                seasonNumber: se.seasonNumber,
                episodeNumber: se.episodeNumber ?? idx + 1,
                title: v.name.slice(0, 160),
                overview: stripHtml(v.description || `${showTitle} episode`).slice(0, 400),
                runtimeMinutes: Math.max(4, Math.round(durSec / 60)),
                streamUrl,
                format: fmt,
                fileSizeBytes: Number(detail.files?.[0]?.size || detail.streamingPlaylists?.[0]?.files?.[0]?.size || 0),
                durationSeconds: durSec,
                stillUrl: isSafeHttpUrl(v.thumbnailUrl) ? v.thumbnailUrl : null,
                audioTracks: [lang],
                subtitles: [] as ExtractedSubtitleTrack[],
              };
            } catch {
              return null;
            }
          }),
        )
      ).filter((e): e is NonNullable<typeof e> => e !== null);

      if (episodes.length < MIN_SERIES_EPISODES) continue;
      if (!isEnglishOrHindiCompatible({ language: lang, title: showTitle, overview: first.description || '' })) continue;

      const deduped: typeof episodes = [];
      const seen = new Set<string>();
      for (const ep of episodes) {
        let num = ep.episodeNumber;
        while (seen.has(`${ep.seasonNumber}:${num}`)) num += 1;
        seen.add(`${ep.seasonNumber}:${num}`);
        deduped.push({ ...ep, episodeNumber: num });
      }

      const posterUrl = isSafeHttpUrl(first.thumbnailUrl) ? first.thumbnailUrl : null;
      const year = first.publishedAt ? Number.parseInt(first.publishedAt.slice(0, 4), 10) : NaN;
      out.push({
        externalRef: `peertube-series:${chKey}`,
        sourceSite: 'PeerTube Series',
        title: showTitle,
        overview: stripHtml(first.description || `Open-license series from ${host}.`).slice(0, 500),
        firstAirYear: Number.isFinite(year) ? year : null,
        language: lang,
        posterUrl,
        backdropUrl: posterUrl,
        rating: 7.5,
        genres: inferGenres(showTitle, 'Drama'),
        episodes: deduped,
      });
      if (out.length >= limit) break;
    }
    return out;
  } catch {
    return [];
  }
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

async function scrapeWikimediaCommonsSeries(
  query?: string,
  limit = 2,
  page = 1,
  language?: string,
): Promise<ScrapedSeriesCandidate[]> {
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
    { slug: 'superman-1941', title: 'Superman Classic Animated Series', q: 'filetype:video "Superman"', lang: 'en', genre: 'Animation', year: 1941 },
    { slug: 'hindi-heritage', title: 'Classic Hindi Heritage Chronicles', q: 'filetype:video Hindi documentary OR film', lang: 'hi', genre: 'Documentary', year: 1970 },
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
    const resp = await scraplingFetch(
      `https://commons.wikimedia.org/w/api.php?action=query&generator=search&gsrsearch=${encodeURIComponent(chosen.q)}&gsrnamespace=6&gsrlimit=24&prop=videoinfo&viprop=url|size|duration|thumburl&iiurlwidth=800&format=json&origin=*`,
      { accept: 'application/json', timeoutMs: 6000, retries: 1 },
    );
    if (!resp.ok) return [];
    const data = (await resp.json()) as {
      query?: {
        pages?: Record<
          string,
          {
            pageid?: number;
            title?: string;
            videoinfo?: Array<{ url?: string; size?: number; duration?: number; thumburl?: string }>;
          }
        >;
      };
    };

    const rawPages = Object.values(data.query?.pages || {});
    const episodes: ScrapedSeriesCandidate['episodes'] = [];
    for (const p of rawPages) {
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
      if (STRICT_NON_MOVIE_OR_SERIES_RX.test(epTitle) || hasDisallowedForeignSpokenIndicators({ title: epTitle })) {
        continue;
      }
      const cleanStreamUrl = info.url.split('?')[0];
      episodes.push({
        seasonNumber: 1,
        episodeNumber: episodes.length + 1,
        title: epTitle,
        overview: `${chosen.title}: ${epTitle}.`,
        runtimeMinutes: Math.max(4, Math.round(durSec / 60)),
        streamUrl: cleanStreamUrl,
        format: lower.includes('.webm') ? 'webm' : 'mp4',
        fileSizeBytes: Number(info.size || 0),
        durationSeconds: durSec,
        stillUrl: isSafeHttpUrl(info.thumburl) ? info.thumburl : null,
        audioTracks: [chosen.lang],
        subtitles: [],
      });
      if (episodes.length >= 20) break;
    }

    if (episodes.length < MIN_SERIES_EPISODES) return [];
    const hdArt = await resolveHdArtwork({
      title: chosen.title,
      year: chosen.year,
      mediaType: 'series',
      existingPosterUrl: episodes[0]?.stillUrl || null,
    });
    return [
      {
        externalRef: `commons-series:${chosen.slug}`,
        sourceSite: 'Wikimedia Commons Series' as const,
        title: chosen.title,
        overview: `${chosen.title} — verified public-domain episodic collection from Wikimedia Commons.`,
        firstAirYear: chosen.year,
        language: chosen.lang,
        posterUrl: hdArt.posterUrl,
        backdropUrl: hdArt.backdropUrl || hdArt.posterUrl,
        rating: 7.7,
        genres: [chosen.genre, 'Classic'],
        episodes,
      },
    ].slice(0, limit);
  } catch {
    return [];
  }
}

async function scrapeCinemataSeries(
  query?: string,
  limit = 3,
  page = 1,
  language?: string,
): Promise<ScrapedSeriesCandidate[]> {
  const targetLang = language && language !== 'all' ? normalizeLanguageCode(language, '') : '';
  if (targetLang && !isEnglishOrHindiCode(targetLang)) return [];
  try {
    const qParam = query?.trim() ? `&q=${encodeURIComponent(query.trim())}` : '';
    const listResp = await scraplingFetch(
      `https://cinemata.org/api/v1/playlists?page=${Math.max(1, page)}${qParam}`,
      { accept: 'application/json', timeoutMs: 5500, retries: 1 },
    );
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
    const multiPlaylists = (listJson.results || [])
      .filter((p) => (p.media_count || 0) >= MIN_SERIES_EPISODES && p.api_url)
      .slice(0, limit + 4);

    const out: ScrapedSeriesCandidate[] = [];
    for (const pl of multiPlaylists) {
      try {
        const plTitle = (pl.title || 'Cinemata Series').trim().slice(0, 180);
        const plOverview = stripHtml(pl.description || `Curated episodic playlist "${plTitle}" on Cinemata.`).slice(0, 500);
        if (STRICT_NON_MOVIE_OR_SERIES_RX.test(`${plTitle} ${plOverview}`)) continue;
        if (hasDisallowedForeignSpokenIndicators({ title: plTitle, overview: plOverview })) continue;

        const plUrl = pl.api_url!.startsWith('http') ? pl.api_url! : `https://cinemata.org${pl.api_url}`;
        if (!isSafeHttpUrl(plUrl)) continue;
        const detResp = await scraplingFetch(plUrl, { accept: 'application/json', timeoutMs: 4500, retries: 0 });
        if (!detResp.ok) continue;
        const det = (await detResp.json()) as {
          playlist_media?: Array<{
            friendly_token: string;
            title?: string;
            summary?: string;
            duration?: number;
            thumbnail_url?: string;
          }>;
        };
        const items = (det.playlist_media || [])
          .filter((m) => m.friendly_token && (m.duration || 0) >= MIN_SERIES_EPISODE_SECONDS)
          .slice(0, 16);
        if (items.length < MIN_SERIES_EPISODES) continue;

        const toAbs = (p?: string | null) => {
          if (!p) return null;
          return p.startsWith('http') ? p : `https://cinemata.org${p.startsWith('/') ? '' : '/'}${p}`;
        };

        const episodes: ScrapedSeriesCandidate['episodes'] = [];
        let detectedLang = targetLang || '';
        for (const item of items) {
          const epResp = await scraplingFetch(`https://cinemata.org/api/v1/media/${encodeURIComponent(item.friendly_token)}`, {
            accept: 'application/json',
            timeoutMs: 3500,
            retries: 0,
          }).catch(() => null);
          if (!epResp || !epResp.ok) continue;
          const epDetail = (await epResp.json()) as {
            media_language_info?: Array<{ title?: string }> | string;
            media_language?: Array<{ title?: string }> | string | null;
            media_country_info?: Array<{ title?: string }>;
            duration?: number;
            original_media_url?: string | null;
            encodings_info?: Record<string, Record<string, { url?: string; size?: string }>>;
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
          episodes.push({
            seasonNumber: 1,
            episodeNumber: episodes.length + 1,
            title: epTitle,
            overview: stripHtml(item.summary || `${plTitle} — ${epTitle}`).slice(0, 400),
            runtimeMinutes: Math.max(4, Math.round(durSec / 60)),
            streamUrl: mp4Url,
            format: 'mp4',
            fileSizeBytes: 0,
            durationSeconds: durSec,
            stillUrl: isSafeHttpUrl(toAbs(item.thumbnail_url)) ? toAbs(item.thumbnail_url) : null,
            audioTracks: [epLang],
            subtitles: [],
          });
        }

        if (episodes.length < MIN_SERIES_EPISODES) continue;
        const lang = detectedLang || 'en';
        const plThumb = toAbs(pl.thumbnail_url);
        const thumb = isSafeHttpUrl(plThumb) ? plThumb : episodes[0]?.stillUrl || null;
        const yr = pl.add_date ? Number.parseInt(pl.add_date.slice(0, 4), 10) : NaN;
        const hdArt = await resolveHdArtwork({
          title: plTitle,
          year: Number.isFinite(yr) ? yr : null,
          mediaType: 'series',
          existingPosterUrl: thumb,
        });
        out.push({
          externalRef: `cinemata-series:${pl.uid}`,
          sourceSite: 'Cinemata Series',
          title: plTitle,
          overview: plOverview,
          firstAirYear: Number.isFinite(yr) ? yr : null,
          language: lang,
          posterUrl: hdArt.posterUrl,
          backdropUrl: hdArt.backdropUrl || hdArt.posterUrl,
          rating: 7.5,
          genres: inferGenres(`${plTitle} ${plOverview}`, 'Documentary'),
          episodes,
        });
        if (out.length >= limit) break;
      } catch {
        // Continue to next playlist
      }
    }
    return out;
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
  const seriesLimit = Math.max(5, Math.floor(limitPerSource * 0.75));
  const adapters: Array<
    | { kind: 'movie'; label: string; run: () => Promise<ScrapedMovieCandidate[]> }
    | { kind: 'series'; label: string; run: () => Promise<ScrapedSeriesCandidate[]> }
  > = [
    { kind: 'movie', label: 'Internet Archive', run: () => scrapeInternetArchiveMovies(query, limitPerSource, safePage, language, yearRange) },
    { kind: 'movie', label: 'Internet Archive Hindi', run: () => scrapeInternetArchiveHindiMovies(query, Math.max(5, Math.floor(limitPerSource * 0.75)), safePage, language, yearRange) },
    { kind: 'series', label: 'Internet Archive TV', run: () => scrapeInternetArchiveSeries(query, seriesLimit, safePage, language, yearRange) },
    { kind: 'series', label: 'Internet Archive Hindi TV', run: () => scrapeInternetArchiveHindiSeries(query, Math.max(4, Math.floor(seriesLimit * 0.8)), safePage, language, yearRange) },
    { kind: 'series', label: 'Archive Movie Serials', run: () => scrapeArchiveMovieSerials(query, Math.max(4, Math.floor(seriesLimit * 0.6)), safePage, language) },
    { kind: 'series', label: 'Agent-Reach Exa Series', run: () => scrapeAgentReachExaSeries(query, Math.max(4, Math.floor(seriesLimit * 0.8)), safePage, language, yearRange) },
    { kind: 'series', label: 'PeerTube Series', run: () => scrapePeerTubeSeries(query, 3, safePage, language) },
    { kind: 'series', label: 'Wikimedia Commons Series', run: () => scrapeWikimediaCommonsSeries(query, 2, safePage, language) },
    { kind: 'series', label: 'Cinemata Series', run: () => scrapeCinemataSeries(query, 3, safePage, language) },
    { kind: 'movie', label: 'WikiFlix', run: () => scrapeWikiFlix(query, limitPerSource, safePage, language) },
    { kind: 'movie', label: 'Wikimedia Commons', run: () => scrapeWikimediaCommonsMovies(query, 4, safePage, language) },
    { kind: 'movie', label: 'GitHub Public Domain Index', run: () => scrapeGitHubPublicDomainIndex(query, Math.max(6, Math.floor(limitPerSource * 0.85)), safePage) },
    { kind: 'movie', label: 'Cinemata', run: () => scrapeCinemataMovies(query, limitPerSource, safePage, language) },
    { kind: 'movie', label: 'RetroFlix', run: () => scrapeRetroFlixArchives(query, Math.max(5, Math.floor(limitPerSource * 0.7)), safePage) },
    { kind: 'movie', label: 'FMHY Archives', run: () => scrapeFmhyOpenArchives(query, Math.max(5, Math.floor(limitPerSource * 0.7)), safePage) },
    { kind: 'movie', label: 'PeerTube Cinema', run: () => scrapePeerTubeCinema(query, 5, safePage, language) },
    { kind: 'movie', label: 'Agent-Reach Exa', run: () => scrapeAgentReachExa(query, limitPerSource, safePage, language, yearRange) },
    { kind: 'movie', label: 'Agent-Reach Jina', run: () => scrapeAgentReachJina(query, limitPerSource, safePage) },
    { kind: 'movie', label: 'Agent-Reach Python', run: () => scrapeAgentReachPython(query, safePage) },
    { kind: 'movie', label: 'Scrapling Spider', run: () => scrapeWithPythonScrapling(query, safePage) },
  ];

  const tasks = await Promise.allSettled(adapters.map((a) => a.run()));

  const rawMovies: ScrapedMovieCandidate[] = [];
  const rawSeries: ScrapedSeriesCandidate[] = [];
  const sourcesChecked: string[] = [];
  const sourceDiagnostics: SourceDiagnostic[] = [];

  tasks.forEach((res, idx) => {
    const adapter = adapters[idx];
    const label = adapter.label;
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
    if (adapter.kind === 'series') {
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

  const uniqueSeries = new Map<string, ScrapedSeriesCandidate>();
  const seenSeriesTitleLang = new Set<string>();
  for (const s of rawSeries) {
    if (s.episodes.length < MIN_SERIES_EPISODES) continue;
    if (STRICT_NON_MOVIE_OR_SERIES_RX.test(`${s.title} ${s.overview}`)) continue;
    const baseKey = `${s.title.split(':')[0].toLowerCase().replace(/[^a-z0-9]+/g, '')}:${s.language}`;
    if (!uniqueSeries.has(s.externalRef) && !seenSeriesTitleLang.has(baseKey)) {
      uniqueSeries.set(s.externalRef, s);
      seenSeriesTitleLang.add(baseKey);
    }
  }

  const verifiedSeries = (
    await Promise.all(
      Array.from(uniqueSeries.values()).map(async (s) => {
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
