export interface ExtractedSubtitleTrack {
  languageCode: string;
  label: string;
  format: 'vtt' | 'srt';
  url: string;
}

const LANGUAGE_DISPLAY_NAMES: Record<string, string> = {
  en: 'English',
  hi: 'Hindi',
  es: 'Spanish',
  fr: 'French',
  de: 'German',
  it: 'Italian',
  ja: 'Japanese',
  ko: 'Korean',
  zh: 'Chinese',
  pt: 'Portuguese',
  ru: 'Russian',
  ar: 'Arabic',
  sv: 'Swedish',
  bn: 'Bengali',
  ta: 'Tamil',
  te: 'Telugu',
  ml: 'Malayalam',
  mr: 'Marathi',
  pa: 'Punjabi',
  ur: 'Urdu',
  nl: 'Dutch',
  pl: 'Polish',
  tr: 'Turkish',
  uk: 'Ukrainian',
  fa: 'Persian',
  da: 'Danish',
  fi: 'Finnish',
  no: 'Norwegian',
  cs: 'Czech',
  el: 'Greek',
  he: 'Hebrew',
  th: 'Thai',
  vi: 'Vietnamese',
  id: 'Indonesian',
  hu: 'Hungarian',
  ro: 'Romanian',
  ka: 'Georgian',
};

const LANGUAGE_ALIASES: Record<string, string> = {
  en: 'en',
  eng: 'en',
  english: 'en',
  'en-us': 'en',
  'en-gb': 'en',
  hi: 'hi',
  hin: 'hi',
  hindi: 'hi',
  es: 'es',
  spa: 'es',
  spanish: 'es',
  espanol: 'es',
  castellano: 'es',
  fr: 'fr',
  fre: 'fr',
  fra: 'fr',
  french: 'fr',
  francais: 'fr',
  de: 'de',
  ger: 'de',
  deu: 'de',
  german: 'de',
  deutsch: 'de',
  it: 'it',
  ita: 'it',
  italian: 'it',
  italiano: 'it',
  ja: 'ja',
  jpn: 'ja',
  jap: 'ja',
  japanese: 'ja',
  ko: 'ko',
  kor: 'ko',
  korean: 'ko',
  zh: 'zh',
  chi: 'zh',
  zho: 'zh',
  chinese: 'zh',
  mandarin: 'zh',
  cantonese: 'zh',
  pt: 'pt',
  por: 'pt',
  portuguese: 'pt',
  portugues: 'pt',
  ru: 'ru',
  rus: 'ru',
  russian: 'ru',
  ar: 'ar',
  ara: 'ar',
  arabic: 'ar',
  sv: 'sv',
  swe: 'sv',
  swedish: 'sv',
  svenska: 'sv',
  bn: 'bn',
  ben: 'bn',
  bengali: 'bn',
  bangla: 'bn',
  ta: 'ta',
  tam: 'ta',
  tamil: 'ta',
  te: 'te',
  tel: 'te',
  telugu: 'te',
  ml: 'ml',
  mal: 'ml',
  malayalam: 'ml',
  mr: 'mr',
  mar: 'mr',
  marathi: 'mr',
  pa: 'pa',
  pan: 'pa',
  punjabi: 'pa',
  ur: 'ur',
  urd: 'ur',
  urdu: 'ur',
  nl: 'nl',
  dut: 'nl',
  nld: 'nl',
  dutch: 'nl',
  nederlands: 'nl',
  pl: 'pl',
  pol: 'pl',
  polish: 'pl',
  tr: 'tr',
  tur: 'tr',
  turkish: 'tr',
  uk: 'uk',
  ukr: 'uk',
  ukrainian: 'uk',
  fa: 'fa',
  per: 'fa',
  fas: 'fa',
  persian: 'fa',
  farsi: 'fa',
  da: 'da',
  dan: 'da',
  danish: 'da',
  fi: 'fi',
  fin: 'fi',
  finnish: 'fi',
  no: 'no',
  nor: 'no',
  norwegian: 'no',
  cs: 'cs',
  cze: 'cs',
  ces: 'cs',
  czech: 'cs',
  el: 'el',
  gre: 'el',
  ell: 'el',
  greek: 'el',
  he: 'he',
  heb: 'he',
  hebrew: 'he',
  th: 'th',
  tha: 'th',
  thai: 'th',
  vi: 'vi',
  vie: 'vi',
  vietnamese: 'vi',
  id: 'id',
  ind: 'id',
  indonesian: 'id',
  hu: 'hu',
  hun: 'hu',
  hungarian: 'hu',
  ro: 'ro',
  rum: 'ro',
  ron: 'ro',
  romanian: 'ro',
  ka: 'ka',
  geo: 'ka',
  kat: 'ka',
  georgian: 'ka',
};

const ISO1_TO_ISO2: Record<string, string> = {
  en: 'eng',
  hi: 'hin',
  es: 'spa',
  fr: 'fra',
  de: 'deu',
  it: 'ita',
  ja: 'jpn',
  ko: 'kor',
  zh: 'zho',
  pt: 'por',
  ru: 'rus',
  ar: 'ara',
  sv: 'swe',
  bn: 'ben',
  ta: 'tam',
  te: 'tel',
  ml: 'mal',
  mr: 'mar',
  pa: 'pan',
  ur: 'urd',
  nl: 'nld',
  pl: 'pol',
  tr: 'tur',
  uk: 'ukr',
  fa: 'fas',
  da: 'dan',
  fi: 'fin',
  no: 'nor',
  cs: 'ces',
  el: 'ell',
  he: 'heb',
  th: 'tha',
  vi: 'vie',
  id: 'ind',
  hu: 'hun',
  ro: 'ron',
  ka: 'kat',
};

export function normalizeLanguageCode(raw?: string | null, fallback = 'en'): string {
  if (!raw || typeof raw !== 'string') return fallback;
  const cleaned = raw
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .toLowerCase()
    .replace(/\(.*$/g, '')
    .replace(/[\/,;:|]+.*$/g, '')
    .trim();

  if (!cleaned || cleaned === 'und' || cleaned === 'zxx' || cleaned === 'silent' || cleaned === 'unknown') {
    return fallback;
  }

  if (LANGUAGE_ALIASES[cleaned]) return LANGUAGE_ALIASES[cleaned];

  const base = cleaned.split(/[-_\s]+/)[0];
  if (base && LANGUAGE_ALIASES[base]) return LANGUAGE_ALIASES[base];

  const tokens = cleaned.split(/[^a-z]+/).filter(Boolean);
  for (const tok of tokens) {
    if (LANGUAGE_ALIASES[tok]) return LANGUAGE_ALIASES[tok];
  }

  return /^[a-z]{2}$/.test(base) ? base : fallback;
}

export function toIso639_1(raw?: string | null, fallback = 'en'): string {
  return normalizeLanguageCode(raw, fallback);
}

export function toIso639_2(raw?: string | null, fallback = 'eng'): string {
  const iso1 = normalizeLanguageCode(raw, '');
  if (!iso1) return fallback;
  return ISO1_TO_ISO2[iso1] || fallback;
}

export function languageCodesMatch(a?: string | null, b?: string | null): boolean {
  if (!a || !b) return false;
  return normalizeLanguageCode(a, '') === normalizeLanguageCode(b, '');
}

const MULTI_LANG_KEYWORDS: Array<[RegExp, string]> = [
  [/\b(?:hindi|hin)\b/i, 'hi'],
  [/\b(?:english|eng)\b/i, 'en'],
  [/\b(?:spanish|espanol|spa|castellano)\b/i, 'es'],
  [/\b(?:french|francais|fra|fre)\b/i, 'fr'],
  [/\b(?:german|deutsch|deu|ger)\b/i, 'de'],
  [/\b(?:japanese|jpn|jap)\b/i, 'ja'],
  [/\b(?:korean|kor)\b/i, 'ko'],
  [/\b(?:chinese|mandarin|cantonese|zho|chi)\b/i, 'zh'],
  [/\b(?:tamil|tam)\b/i, 'ta'],
  [/\b(?:telugu|tel)\b/i, 'te'],
  [/\b(?:malayalam|mal)\b/i, 'ml'],
  [/\b(?:marathi|mar)\b/i, 'mr'],
  [/\b(?:bengali|bangla|ben)\b/i, 'bn'],
  [/\b(?:punjabi|pan)\b/i, 'pa'],
  [/\b(?:urdu|urd)\b/i, 'ur'],
  [/\b(?:italian|italiano|ita)\b/i, 'it'],
  [/\b(?:portuguese|portugues|por)\b/i, 'pt'],
  [/\b(?:russian|rus)\b/i, 'ru'],
  [/\b(?:arabic|ara)\b/i, 'ar'],
  [/\b(?:turkish|tur)\b/i, 'tr'],
];

export function parseAudioLanguagesFromText(
  inputs: Array<string | string[] | null | undefined> | string,
  fallbackLang = 'en',
): string[] {
  const list = Array.isArray(inputs) ? inputs : [inputs];
  const found: string[] = [];
  const add = (code: string) => {
    if (code && !found.includes(code)) found.push(code);
  };

  for (const item of list) {
    if (!item) continue;
    if (Array.isArray(item)) {
      for (const entry of item) {
        if (entry) {
          const parsed = normalizeLanguageCode(String(entry), '');
          if (parsed) add(parsed);
          for (const [rx, code] of MULTI_LANG_KEYWORDS) {
            if (rx.test(String(entry))) add(code);
          }
        }
      }
      continue;
    }
    const raw = String(item).trim();
    if (LANGUAGE_ALIASES[raw.toLowerCase()]) {
      add(LANGUAGE_ALIASES[raw.toLowerCase()]);
    }
    // Split structured metadata lists like "Hindi; English" or "hin, eng"
    const segments = raw.split(/[\/,;:|{}()[\]]+/).map((s) => s.trim()).filter(Boolean);
    if (segments.length > 1) {
      for (const seg of segments) {
        if (LANGUAGE_ALIASES[seg.toLowerCase()]) add(LANGUAGE_ALIASES[seg.toLowerCase()]);
      }
    }
    // Treat filename underscores/dots/hyphens as word separators so _Hindi_ or .eng. match \b boundaries
    const spaced = raw.replace(/[_.+-]+/g, ' ');
    for (const [rx, code] of MULTI_LANG_KEYWORDS) {
      if (rx.test(spaced)) add(code);
    }
  }

  if (found.length === 0 && fallbackLang) {
    add(normalizeLanguageCode(fallbackLang, fallbackLang));
  }
  return found;
}

export function getLanguageLabel(code: string): string {
  const norm = normalizeLanguageCode(code, code.toLowerCase());
  return LANGUAGE_DISPLAY_NAMES[norm] || norm.toUpperCase();
}

export function detectSubtitleLanguage(
  filename: string,
  fallbackLang = 'en',
): { languageCode: string; label: string } {
  const cleanName = filename
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .toLowerCase()
    .replace(/\.(vtt|srt)$/i, '');

  const tokens = cleanName.split(/[^a-z]+/).filter(Boolean);
  // Check trailing tokens first (e.g. movie.en.vtt, movie_spa.srt, movie-hindi.vtt)
  for (let i = tokens.length - 1; i >= 0; i -= 1) {
    const tok = tokens[i];
    if (LANGUAGE_ALIASES[tok]) {
      const code = LANGUAGE_ALIASES[tok];
      return { languageCode: code, label: getLanguageLabel(code) };
    }
  }

  const normFallback = normalizeLanguageCode(fallbackLang, 'en');
  return { languageCode: normFallback, label: getLanguageLabel(normFallback) };
}

function normalizeSubtitleBase(name: string): string {
  return name
    .replace(/\.(mp4|webm|mkv|vtt|srt)$/i, '')
    .replace(/[._\-\[\]()]+(?:en|eng|english|es|spa|spanish|fr|fre|fra|french|de|ger|deu|german|hi|hin|hindi|it|ita|italian|ja|jpn|japanese|ko|kor|korean|zh|chi|zho|chinese|pt|por|portuguese|ru|rus|russian|ar|ara|arabic|sv|swe|swedish|cc|sdh|sub|subs)$/i, '')
    .replace(/[^a-z0-9]+/gi, '')
    .toLowerCase();
}

export const FOCUS_LANGUAGES = ['en', 'hi'] as const;

export function isEnglishOrHindiCode(raw?: string | null): boolean {
  if (!raw || typeof raw !== 'string') return false;
  const norm = normalizeLanguageCode(raw, '');
  return norm === 'en' || norm === 'hi';
}

export function isEnglishOrHindiCompatible(input: {
  language?: string | null;
  audioTracks?: Array<string | null | undefined> | null;
  subtitles?: Array<{ languageCode?: string | null }> | null;
  subtitleLanguages?: Array<string | null | undefined> | null;
}): boolean {
  if (isEnglishOrHindiCode(input.language)) return true;
  if (Array.isArray(input.audioTracks) && input.audioTracks.some((a) => isEnglishOrHindiCode(a))) {
    return true;
  }
  if (Array.isArray(input.subtitles) && input.subtitles.some((s) => isEnglishOrHindiCode(s?.languageCode))) {
    return true;
  }
  if (
    Array.isArray(input.subtitleLanguages) &&
    input.subtitleLanguages.some((s) => isEnglishOrHindiCode(s))
  ) {
    return true;
  }
  return false;
}

export function prioritizeEnglishAndHindiSubtitles<
  T extends { languageCode: string; format?: string; url?: string },
>(tracks: T[]): T[] {
  const rank = (code: string) => {
    const norm = normalizeLanguageCode(code, '');
    if (norm === 'en') return 0;
    if (norm === 'hi') return 1;
    return 2;
  };
  const formatRank = (track: T) => {
    if (track.format === 'vtt' || track.url?.toLowerCase().split('?')[0].endsWith('.vtt')) {
      return 0;
    }
    return 1;
  };
  return [...tracks].sort(
    (a, b) => rank(a.languageCode) - rank(b.languageCode) || formatRank(a) - formatRank(b),
  );
}

export function extractArchiveSubtitleTracks(
  files: Array<{ name: string; format?: string }>,
  identifier: string,
  fallbackLang = 'en',
  videoFileName?: string,
): ExtractedSubtitleTrack[] {
  const subFiles = files.filter((f) => {
    const lower = f.name.toLowerCase();
    return lower.endsWith('.vtt') || lower.endsWith('.srt');
  });
  if (subFiles.length === 0) return [];

  const videoBase = videoFileName ? normalizeSubtitleBase(videoFileName.split('/').pop() || '') : '';
  const epMatch = videoFileName ? /(?:s\d+e\d+|e\d+|ep\s*\d+|\b\d{2,3}\b)/i.exec(videoFileName) : null;

  const filtered = videoFileName
    ? subFiles.filter((f) => {
        const subLeaf = f.name.split('/').pop() || '';
        const subBase = normalizeSubtitleBase(subLeaf);
        if (videoBase && (subBase === videoBase || subBase.startsWith(videoBase) || videoBase.startsWith(subBase))) {
          return true;
        }
        if (epMatch) {
          return subLeaf.toLowerCase().includes(epMatch[0].toLowerCase().replace(/\s+/g, ''));
        }
        return false;
      })
    : subFiles;

  const targetFiles = filtered.length > 0 ? filtered : videoFileName ? [] : subFiles;
  if (targetFiles.length === 0) return [];

  // Prioritize English & Hindi tracks first, and prefer .vtt over .srt per language
  const byLang = new Map<string, ExtractedSubtitleTrack>();
  const sorted = [...targetFiles].sort((a, b) => {
    const langA = detectSubtitleLanguage(a.name, fallbackLang).languageCode;
    const langB = detectSubtitleLanguage(b.name, fallbackLang).languageCode;
    const rank = (c: string) => (c === 'en' ? 0 : c === 'hi' ? 1 : 2);
    const rankDiff = rank(langA) - rank(langB);
    if (rankDiff !== 0) return rankDiff;
    const aIsVtt = a.name.toLowerCase().endsWith('.vtt') ? 0 : 1;
    const bIsVtt = b.name.toLowerCase().endsWith('.vtt') ? 0 : 1;
    return aIsVtt - bIsVtt;
  });

  for (const sf of sorted) {
    const format = sf.name.toLowerCase().endsWith('.vtt') ? 'vtt' : 'srt';
    const { languageCode, label } = detectSubtitleLanguage(sf.name, fallbackLang);
    if (byLang.has(languageCode)) continue;
    const url = `https://archive.org/download/${encodeURIComponent(identifier)}/${sf.name
      .split('/')
      .map(encodeURIComponent)
      .join('/')}`;
    byLang.set(languageCode, { languageCode, label, format, url });
    if (byLang.size >= 10) break;
  }

  return prioritizeEnglishAndHindiSubtitles(Array.from(byLang.values()));
}

export interface MatchedArchiveVideoVariant {
  url: string;
  name: string;
  format: 'mp4' | 'mkv';
  qualityLabel: string;
  fileSizeBytes: number;
  durationSeconds: number;
  audioTracks: string[];
}

export interface MatchedArchiveVideoResult {
  mkvFile?: MatchedArchiveVideoVariant;
  variants: MatchedArchiveVideoVariant[];
}

function extractVideoEpisodeSignature(fileName: string): { season: number; episode: number } | null {
  const leaf = (fileName.split('/').pop() || fileName).replace(/\.(mp4|mkv|webm|srt|vtt)$/i, '');
  const sxe = /(?:^|[^a-zA-Z0-9])S(\d{1,2})\s*[Ex_-]?(\d{1,3})(?=$|[^a-zA-Z0-9])/i.exec(leaf);
  if (sxe) {
    return {
      season: Math.max(1, Number.parseInt(sxe[1], 10)),
      episode: Number.parseInt(sxe[2], 10),
    };
  }
  const epOnly = /(?:^|[^a-zA-Z0-9])(?:Ep(?:isode)?|Part|Chapter|E)\s*0*(\d{1,3})(?=$|[^a-zA-Z0-9])/i.exec(leaf);
  if (epOnly) {
    return { season: 1, episode: Number.parseInt(epOnly[1], 10) };
  }
  const trailingNum = /(?:^|[\s._-])0*(\d{1,3})(?=$|[\s._\-\[\]()]+(?:1080p|720p|480p|2160p|dual|multi|hindi|english|eng|hin|dub|dubbed|x264|x265|hevc|aac|bluray|\(|\[|$))/i.exec(
    leaf,
  );
  if (trailingNum) {
    const num = Number.parseInt(trailingNum[1], 10);
    if (num >= 1 && num <= 299 && num !== 264 && num !== 265) {
      return { season: 1, episode: num };
    }
  }
  return null;
}

function normalizeVideoMatchBase(name: string): string {
  const leaf = name.split('/').pop() || name;
  return leaf
    .replace(/\.(mp4|webm|mkv)$/i, '')
    .replace(
      /\b(?:1080p|720p|480p|360p|2160p|4k|bluray|blu-ray|bdrip|web-dl|webdl|webrip|hdrip|dvdrip|x264|x265|h264|h265|hevc|aac|ac3|eac3|dts|dual[\s._-]*audio|multi[\s._-]*audio|dubbed|dub|hindi|english|spanish|french|german|japanese|korean|tamil|telugu|eng|hin|spa|fre|fra|ger|deu|jpn|kor)\b/gi,
      ' ',
    )
    .replace(/[^a-z0-9]+/gi, '')
    .toLowerCase();
}

export function matchArchiveVideoVariants(
  files: Array<{ name: string; format?: string; size?: string | number; length?: string | number; height?: string | number }>,
  identifier: string,
  fallbackLang = 'en',
  primaryVideoFileName?: string,
  itemMetaText?: string,
): MatchedArchiveVideoResult {
  const playableFiles = files.filter((f) => {
    if (typeof f.name !== 'string') return false;
    const lower = f.name.toLowerCase();
    if (!lower.endsWith('.mp4') && !lower.endsWith('.mkv')) return false;
    if (lower.includes('.ia.mp4')) return false;
    if (/trailer|teaser|sample|preview|promo/i.test(lower)) return false;
    const size = Number(f.size || 0);
    if (size > 0 && size < 5_000_000) return false;
    return true;
  });

  if (playableFiles.length === 0) {
    return { variants: [] };
  }

  const decodedPrimaryLeaf = primaryVideoFileName
    ? (() => {
        const rawLeaf = primaryVideoFileName.split('/').pop()?.split('?')[0] || primaryVideoFileName;
        try {
          return decodeURIComponent(rawLeaf);
        } catch {
          return rawLeaf;
        }
      })()
    : '';
  const primarySE = decodedPrimaryLeaf ? extractVideoEpisodeSignature(decodedPrimaryLeaf) : null;
  const primaryBase = decodedPrimaryLeaf ? normalizeVideoMatchBase(decodedPrimaryLeaf) : '';

  const mkvTotalCount = playableFiles.filter((f) => f.name.toLowerCase().endsWith('.mkv')).length;
  const mp4TotalCount = playableFiles.filter((f) => f.name.toLowerCase().endsWith('.mp4')).length;
  const isEpisodicCollection = Boolean(primarySE) || mkvTotalCount > 3 || mp4TotalCount > 3;

  const matchedFiles = decodedPrimaryLeaf
    ? playableFiles.filter((f) => {
        const candLeaf = f.name.split('/').pop() || f.name;
        if (candLeaf.toLowerCase() === decodedPrimaryLeaf.toLowerCase()) return true;
        if (candLeaf.replace(/\.(mp4|mkv)$/i, '').toLowerCase() === decodedPrimaryLeaf.replace(/\.(mp4|mkv)$/i, '').toLowerCase()) {
          return true;
        }
        const candSE = extractVideoEpisodeSignature(candLeaf);
        if (primarySE) {
          if (candSE) {
            return candSE.season === primarySE.season && candSE.episode === primarySE.episode;
          }
          return false;
        }
        if (candSE && isEpisodicCollection) {
          return false;
        }
        const candBase = normalizeVideoMatchBase(candLeaf);
        if (primaryBase && candBase && (candBase === primaryBase || candBase.includes(primaryBase) || primaryBase.includes(candBase))) {
          return true;
        }
        return !isEpisodicCollection;
      })
    : playableFiles;

  const targetPool = matchedFiles.length > 0 ? matchedFiles : !primarySE && !isEpisodicCollection ? playableFiles : [];

  const variants: MatchedArchiveVideoVariant[] = targetPool
    .map((f) => {
      const lower = f.name.toLowerCase();
      const format: 'mp4' | 'mkv' = lower.endsWith('.mkv') ? 'mkv' : 'mp4';
      const url = `https://archive.org/download/${encodeURIComponent(identifier)}/${f.name
        .split('/')
        .map(encodeURIComponent)
        .join('/')}`;
      const fileExplicitLangs = parseAudioLanguagesFromText([f.name], '');
      const hasMultiIndicator = /dual[\s._-]*audio|multi[\s._-]*audio|multi[\s._-]*lang/i.test(
        `${f.name} ${itemMetaText || ''}`,
      );
      const audioTracks =
        format === 'mkv' || hasMultiIndicator || fileExplicitLangs.length === 0
          ? parseAudioLanguagesFromText([f.name, itemMetaText, fallbackLang], fallbackLang)
          : fileExplicitLangs;
      const heightNum = Number(f.height || 0);
      const resLabel =
        heightNum >= 2160 || /2160p|4k/i.test(f.name)
          ? '4K'
          : heightNum >= 1080 || /1080p/i.test(f.name)
            ? '1080p'
            : heightNum >= 720 || /720p/i.test(f.name)
              ? '720p'
              : heightNum >= 480 || /480p/i.test(f.name)
                ? '480p'
                : '720p';
      const langHint =
        fileExplicitLangs.length === 1
          ? getLanguageLabel(fileExplicitLangs[0])
          : format === 'mkv' && audioTracks.length > 1
            ? 'Multi-Audio MKV'
            : '';
      const qualityLabel = langHint ? `${langHint} · ${resLabel}` : format === 'mkv' ? `${resLabel} MKV` : resLabel;
      return {
        url,
        name: f.name,
        format,
        qualityLabel,
        fileSizeBytes: Math.max(0, Number(f.size || 0) || 0),
        durationSeconds: Math.max(0, Math.round(Number(f.length || 0) || 0)),
        audioTracks,
      };
    })
    .sort((a, b) => {
      if (a.format !== b.format) return a.format === 'mp4' ? -1 : 1;
      return b.fileSizeBytes - a.fileSizeBytes;
    });

  const mkvFile = variants.find((v) => v.format === 'mkv');
  return { mkvFile, variants };
}

export function srtToVtt(raw: string): string {
  const cleaned = raw.replace(/^\uFEFF/, '').replace(/\r\n?/g, '\n').trim();
  if (!cleaned) return 'WEBVTT\n\n';
  if (/^WEBVTT/i.test(cleaned)) return cleaned;

  const blocks = cleaned.split(/\n{2,}/);
  const outBlocks: string[] = ['WEBVTT'];

  for (const block of blocks) {
    const lines = block.split('\n').map((l) => l.trimEnd());
    if (lines.length === 0) continue;

    // Strip numeric sequence index if line 0 is digits and line 1 is timestamp
    let startIdx = 0;
    if (/^\d+$/.test(lines[0].trim()) && lines[1]?.includes('-->')) {
      startIdx = 1;
    }

    const timingLine = lines[startIdx];
    if (!timingLine || !timingLine.includes('-->')) continue;

    const normalizedTiming = timingLine
      .replace(/(\d{1,2}):(\d{2}:\d{2})[,.](\d{3})/g, (_m, h: string, rest: string, ms: string) => `${h.padStart(2, '0')}:${rest}.${ms}`)
      .replace(/(^|\s)(\d{1,2}:\d{2})[,.](\d{3})/g, (_m, prefix: string, mmss: string, ms: string) => `${prefix}00:${mmss}.${ms}`);
    const textLines = lines.slice(startIdx + 1);
    if (textLines.length === 0) continue;
    outBlocks.push(`${normalizedTiming}\n${textLines.join('\n')}`);
  }

  return `${outBlocks.join('\n\n')}\n`;
}

export type CatalogYearRange = 'all' | '2000-2026' | '2020-2026' | '2010-2019' | '2000-2009' | 'classic';

export function extractYearFromText(...inputs: Array<string | number | null | undefined>): number | null {
  for (const input of inputs) {
    if (input === null || input === undefined) continue;
    if (typeof input === 'number') {
      if (Number.isInteger(input) && input >= 1888 && input <= 2026) return input;
      continue;
    }
    const str = String(input);
    const bracketMatches = Array.from(str.matchAll(/[([]\s*((?:19|20)\d{2})(?:\s*[-–]\s*((?:19|20)\d{2}))?\b/g));
    for (const match of bracketMatches) {
      const y = Number.parseInt(match[2] || match[1], 10);
      if (y >= 1888 && y <= 2026) return y;
    }
    const looseMatches = Array.from(str.matchAll(/\b(19\d{2}|20[0-2]\d)\b/g));
    for (const match of looseMatches) {
      const y = Number.parseInt(match[1], 10);
      if (y >= 1888 && y <= 2026) return y;
    }
  }
  return null;
}

export function getArchiveYearBounds(yearRange?: string): string {
  switch (yearRange) {
    case '2020-2026':
      return ' AND year:[2020 TO 2026]';
    case '2010-2019':
      return ' AND year:[2010 TO 2019]';
    case '2000-2009':
      return ' AND year:[2000 TO 2009]';
    case '2000-2026':
      return ' AND year:[2000 TO 2026]';
    case 'classic':
      return ' AND year:[1888 TO 1999]';
    default:
      return '';
  }
}

export function matchesYearRange(year: number | null | undefined, yearRange?: string): boolean {
  if (!yearRange || yearRange === 'all') return true;
  if (typeof year !== 'number' || !Number.isFinite(year)) return false;
  switch (yearRange) {
    case '2000-2026':
      return year >= 2000 && year <= 2026;
    case '2020-2026':
      return year >= 2020 && year <= 2026;
    case '2010-2019':
      return year >= 2010 && year <= 2019;
    case '2000-2009':
      return year >= 2000 && year <= 2009;
    case 'classic':
      return year < 2000;
    default:
      return true;
  }
}

export const STRICT_NON_MOVIE_OR_SERIES_RX =
  /blank black|videoplay|iptv|whatsapp|hotgraph|doramas|paginas|peli-sagas|peliculas animadas|series animadas|en emision|animes ecchi|harlem shake|vaginal|frosted flakes|noticiario|regis and kelly|cnn live|wrc :|tele elx|pbs newshour|eyewitness news|kqed_|wjla_|wrc_|azt_|cnnw_|foxnews|msnbc|c-span|democracy now|telesur|\bkctv\b|copa america|copa américa|argentina vs brasil|\bnewscast\b|\bnewshour\b|political ad|bernie 2016|priorities usa|yiddish book center|\bnasa\b|white house|press briefing|making of|behind the scenes|\btrailer\b|\bteaser\b|with trailers|promo clip|travel guide|fireplace|music video|music mix|falling snow|ambience|gameplay|let'?s play|boomershooter|retrospective|mega-?cut|roleplay|creepypasta|\bwebinar\b|\bpodcast\b|\bsermon\b|\bpastor\b|baptist church|sunday am|\blecture\b|unboxing|\bradio\b|test pattern|color bars|home movie|dvd iso|pal dvd|ntsc dvd|filmography|films of stanley kubrick|tv pack|blender today|graalvm|postgresql|openstreetmap|science café|extra history|vtuber|初配信|acsolar|corporate feature|desktop environments|eras tour|the voice spain|unus annus|real sex|night shift nurses|yakin byoutou|space virgins|child bride|sex madness|nudist|\bnsfw\b|\badult\b|girl camp|\*uncensored\*|starring movies|based movies|all animated movies|vhs and dvd capture|official soundtrack|film and analysis|\bduology\b|\btrilogy\b|double dare|hdhub4u|filmy-?4wap|ssmovieprovider|predvd|\bhdtc\b|webrip|web-dl|lyrical video|thesimpletons|uploaded\.?\s*by\.?|audio bible|venom mob|beyond the mat|police force|element ninjas|drunken master|a better tomorrow|hard boiled.*the killer|early john woo|tv show that brainwashed|david attenborough/i;

export const MIN_FEATURE_MOVIE_SECONDS = 2400; // 40 minutes minimum for real movies
export const MIN_SERIES_EPISODE_SECONDS = 240; // 4 minutes minimum per episode
export const MIN_SERIES_EPISODES = 3;
