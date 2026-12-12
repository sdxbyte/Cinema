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

  if (/\b(?:english|eng)\b/.test(cleaned) && !/\bsub(?:title|bed|s)?\b/.test(cleaned)) {
    return 'en';
  }
  if (/\b(?:hindi|hin)\b/.test(cleaned) && !/\bsub(?:title|bed|s)?\b/.test(cleaned)) {
    return 'hi';
  }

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

const SUBTITLE_CONTEXT_RX =
  /\b(?:(?:english|eng|hindi|hin|spanish|spa|french|fre|fra|german|ger|deu|japanese|jpn|korean|kor|tamil|tam|telugu|tel)\s+(?:sub(?:title)?s?|captions?|cc)|sub(?:title)?s?\s*[:=-]?\s*(?:english|eng|hindi|hin|spanish|spa|french|fre|fra|german|ger|deu|japanese|jpn|korean|kor|tamil|tam|telugu|tel))\b/gi;

function stripSubtitleContextFromAudioText(text: string): string {
  return text.replace(SUBTITLE_CONTEXT_RX, ' ');
}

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
          const sanitized = stripSubtitleContextFromAudioText(String(entry));
          const parsed = normalizeLanguageCode(sanitized, '');
          if (parsed) add(parsed);
          for (const [rx, code] of MULTI_LANG_KEYWORDS) {
            if (rx.test(sanitized)) add(code);
          }
        }
      }
      continue;
    }
    const raw = stripSubtitleContextFromAudioText(String(item).trim());
    if (!raw.trim()) continue;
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
    // Treat filename underscores/dots/hyphens and resolution/digit boundaries (1080pHindi) as word separators
    const spaced = raw
      .replace(/[_.+-]+/g, ' ')
      .replace(/\b(\d{3,4}[pi]|4k)([A-Za-z])/gi, '$1 $2')
      .replace(/(\d)([A-Za-z])/g, '$1 $2')
      .replace(/\b(?:hindi|hin)dub(?:bed)?\b/gi, 'hindi')
      .replace(/\b(?:english|eng)dub(?:bed)?\b/gi, 'english');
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
  const rawLeaf = (cleanName.split('/').pop() || cleanName).trim();
  const hasAsrNumericIdPrefix = /^[a-z]{2,3}[_-]?\d{3,}/i.test(rawLeaf);
  // Check trailing tokens first (e.g. movie.en.vtt, movie_spa.srt, movie-hindi.vtt)
  // Handle Hearing Impaired suffix: English_HI.srt / eng.hi.vtt -> 'en' (not Hindi)
  for (let i = tokens.length - 1; i >= 0; i -= 1) {
    const tok = tokens[i];
    if (
      tok === 'hi' &&
      i > 0 &&
      (tokens[i - 1] === 'en' || tokens[i - 1] === 'eng' || tokens[i - 1] === 'english')
    ) {
      return { languageCode: 'en', label: getLanguageLabel('en') };
    }
    // Avoid misclassifying archive ID prefixes like PA_682_7346.asr.srt as Punjabi ('pa')
    if (i === 0 && tok.length <= 3 && tokens.length > 1 && hasAsrNumericIdPrefix) {
      continue;
    }
    if (LANGUAGE_ALIASES[tok]) {
      const code = LANGUAGE_ALIASES[tok];
      return { languageCode: code, label: getLanguageLabel(code) };
    }
  }

  const normFallback = normalizeLanguageCode(fallbackLang, 'en');
  return { languageCode: normFallback, label: getLanguageLabel(normFallback) };
}

export function extractLanguageHintFromOverview(text?: string | null): string | null {
  if (!text) return null;
  const match = /\bLanguage\s*:\s*([A-Za-z-]{2,24})/i.exec(text);
  if (!match?.[1]) return null;
  const norm = normalizeLanguageCode(match[1], '');
  return norm || null;
}

function normalizeSubtitleBase(name: string): string {
  return name
    .replace(/\.(mp4|webm|mkv|vtt|srt)$/i, '')
    .replace(/[._\-\[\]()]+(?:en|eng|english|es|spa|spanish|fr|fre|fra|french|de|ger|deu|german|hi|hin|hindi|it|ita|italian|ja|jpn|japanese|ko|kor|korean|zh|chi|zho|chinese|pt|por|portuguese|ru|rus|russian|ar|ara|arabic|sv|swe|swedish|cc|sdh|sub|subs)$/i, '')
    .replace(/[^a-z0-9]+/gi, '')
    .toLowerCase();
}

export const FOCUS_LANGUAGES = ['en', 'hi'] as const;

const NON_LATIN_OR_DEVANAGARI_SCRIPT_RX =
  /[\u0400-\u04FF\u0600-\u06FF\u0980-\u09FF\u0A00-\u0D7F\u0E00-\u0E7F\u1100-\u11FF\u3040-\u30FF\u3400-\u4DBF\u4E00-\u9FFF\uAC00-\uD7AF]/;

const NON_EN_HI_PIRATE_HOST_RX =
  /(?:1tamilblasters|tamilblasters|5movierulz|movierulz|tamilmv|tamilyogi|isaimini|kuttymovies|avistaz\.to|sub\/dub)/i;

const FOREIGN_SPOKEN_TOKEN_RX =
  /\b(?:tamil|telugu|malayalam|kannada|bengali|bangla|marathi|gujarati|punjabi|bhojpuri|odia|oriya|assamese|tulu|konkani|tagalog|filipino|indonesian|bahasa|tausug|cebuano|japanese|korean|k-?drama|mandarin|cantonese|chinese|french|francais|français|spanish|espanol|español|castellano|german|deutsch|italian|italiano|turkish|türkçe|persian|farsi|russian|romanian|portuguese|finnish|swedish|norwegian|danish|dutch|polish|czech|hungarian|greek|hebrew|arabic|thai|vietnamese|ukrainian|silent\s+film|silent\s+movie|silent\s+era|legendado|english[- ]handwritten|english\s+soft\s+subbed|hard[- ]?coded\s+english\s+sub)\b/i;

const FOREIGN_STRUCTURED_CODE_RX =
  /(?:[\[(._-])(?:tam|tel|kan|mal|jpn|kor|chi|zho|fre|fra|spa|ger|deu|ita|tur|per|fas|rus|rum|ron|por|fin|dut|nld|vie|tha)(?=[\])._\-\s]|$)/i;

const FOREIGN_PROSE_INDICATOR_RX =
  /\b(?:spoken|audio|dialogue|dubbed|recorded|narrated|filmed|originally)\s+in\s+(?:tamil|telugu|malayalam|kannada|bengali|bangla|marathi|gujarati|punjabi|tagalog|filipino|indonesian|tausug|japanese|korean|mandarin|cantonese|chinese|french|spanish|castellano|german|deutsch|italian|turkish|persian|farsi|russian|romanian|portuguese|finnish|vietnamese|thai)\b|\bLanguage\s+(?:Tamil|Telugu|Malayalam|Kannada|Bengali|Marathi|Punjabi|Tagalog|Filipino|Indonesian|Japanese|Korean|Mandarin|Cantonese|Chinese|French|Spanish|German|Italian|Turkish|Persian|Farsi|Russian|Romanian|Portuguese|Finnish|Vietnamese|Thai)\b|\b(?:tamil|telugu|malayalam|kannada|bengali|bangla|tagalog|filipino|indonesian|tausug|japanese|korean|mandarin|cantonese|chinese|spanish|castellano|german|italian|turkish|persian|farsi|russian|romanian|portuguese|finnish|vietnamese|thai|silent)\s+(?:movie|series|drama|web\s*series|dialogue|speech|narration|audio|track|dub(?:bed)?)\b/i;

export function stripSubtitleLanguagePhrases(text: string): string {
  return text
    .replace(/\b(?:with|in)\s+(?:[a-z]+\s+){0,2}(?:soft\s+)?(?:subtitles?|subbed|subs?|captions?)\b/gi, ' ')
    .replace(
      /\b(?:french|spanish|german|portuguese|italian|arabic|russian|dutch|thai|vietnamese|indonesian|multi(?:ple)?)\s+(?:soft\s+)?(?:subtitles?|subbed|subs?|captions?)\b/gi,
      ' ',
    )
    .replace(/\b(?:hindi|english)\s+(?:subtitles?|subs?|captions?)\b/gi, ' ')
    .replace(/\b(?:e[\s._-]*subs?|embedded\s+subtitles?|subtitles?\s+included)\b/gi, ' ');
}

export function extractExplicitMetadataLanguages(raw: unknown): string[] {
  const rawValues: string[] = [];
  if (Array.isArray(raw)) {
    for (const entry of raw) {
      if (typeof entry === 'string') rawValues.push(entry);
      else if (entry && typeof entry === 'object' && typeof (entry as { title?: unknown }).title === 'string') {
        rawValues.push((entry as { title: string }).title);
      }
    }
  } else if (typeof raw === 'string') {
    const cleanedMeta = raw
      .replace(/\bwith\s+[a-z\s,]+(?:subtitles?|subs?|captions?)\b/gi, ' ')
      .replace(/\b(?:subtitles?|subs?|captions?)\b/gi, ' ');
    rawValues.push(...cleanedMeta.split(/[,;/|]+/));
  }

  const out: string[] = [];
  for (const val of rawValues) {
    const trimmed = val.trim();
    if (!trimmed) continue;
    if (/english[- ]handwritten|soft\s*subbed|silent|no\s+dialogue/i.test(trimmed)) {
      out.push('non-spoken');
      continue;
    }
    const norm = normalizeLanguageCode(trimmed, '');
    if (norm) {
      out.push(norm);
    } else if (/^[a-z]{2,}/i.test(trimmed)) {
      out.push(trimmed.toLowerCase());
    }
  }
  return Array.from(new Set(out));
}

export function hasDisallowedForeignSpokenIndicators(input: {
  title?: string | null;
  overview?: string | null;
  metadataLanguage?: unknown;
  subject?: unknown;
  streamUrl?: string | null;
  fileNames?: Array<string | null | undefined> | null;
}): boolean {
  const metaLangs = extractExplicitMetadataLanguages(input.metadataLanguage);
  if (metaLangs.length > 0) {
    if (!metaLangs.some((code) => code === 'en' || code === 'hi')) return true;
    if (metaLangs.some((code) => code !== 'en' && code !== 'hi')) return true;
  }

  const subjectStr = Array.isArray(input.subject)
    ? input.subject.map((s) => String(s || '')).join(' ')
    : typeof input.subject === 'string'
      ? input.subject
      : '';
  const filesStr = Array.isArray(input.fileNames)
    ? input.fileNames.filter(Boolean).join(' ')
    : '';
  let decodedUrlTail = '';
  if (input.streamUrl) {
    const cleanUrl = input.streamUrl.split('?')[0];
    const itemsMatch = /\/(?:download|items)\/(.+)$/i.exec(cleanUrl);
    const rawTail = itemsMatch?.[1] || cleanUrl.split('/').pop() || '';
    try {
      decodedUrlTail = decodeURIComponent(rawTail);
    } catch {
      decodedUrlTail = rawTail;
    }
  }
  const structuredText = [input.title || '', subjectStr, decodedUrlTail, filesStr].join(' ');
  const cleanedStructured = stripSubtitleLanguagePhrases(structuredText);

  if (
    NON_LATIN_OR_DEVANAGARI_SCRIPT_RX.test([input.title || '', subjectStr, filesStr].join(' ')) ||
    NON_EN_HI_PIRATE_HOST_RX.test(structuredText) ||
    FOREIGN_SPOKEN_TOKEN_RX.test(cleanedStructured) ||
    FOREIGN_STRUCTURED_CODE_RX.test(stripSubtitleLanguagePhrases([input.title || '', decodedUrlTail, filesStr].join(' ')))
  ) {
    return true;
  }

  const overviewRaw = input.overview || '';
  if (overviewRaw) {
    if (
      NON_LATIN_OR_DEVANAGARI_SCRIPT_RX.test(overviewRaw) ||
      NON_EN_HI_PIRATE_HOST_RX.test(overviewRaw) ||
      /\b(?:english[- ]handwritten|english\s+soft\s+subbed|hard[- ]?coded\s+english\s+sub|silent\s+film|silent\s+movie|silent\s+era)\b/i.test(
        overviewRaw,
      )
    ) {
      return true;
    }
    const langFieldMatch = /\bLanguage\s*:\s*([^\n.;|]+)/i.exec(overviewRaw);
    if (langFieldMatch?.[1]) {
      const overviewMetaLangs = extractExplicitMetadataLanguages(langFieldMatch[1]);
      if (overviewMetaLangs.some((code) => code !== 'en' && code !== 'hi')) {
        return true;
      }
    }
    const cleanedOverview = stripSubtitleLanguagePhrases(overviewRaw);
    if (FOREIGN_PROSE_INDICATOR_RX.test(cleanedOverview)) {
      return true;
    }
  }

  return false;
}

export function isEnglishOrHindiCode(raw?: string | null): boolean {
  if (!raw || typeof raw !== 'string') return false;
  const norm = normalizeLanguageCode(raw, '');
  return norm === 'en' || norm === 'hi';
}

// Strict spoken-audio-only check: subtitles alone NEVER make a non-English/non-Hindi film eligible.
export function isEnglishOrHindiCompatible(input: {
  language?: string | null;
  audioTracks?: Array<string | null | undefined> | null;
  subtitles?: Array<{ languageCode?: string | null }> | null;
  subtitleLanguages?: Array<string | null | undefined> | null;
  title?: string | null;
  overview?: string | null;
  metadataLanguage?: unknown;
  subject?: unknown;
  streamUrl?: string | null;
  fileNames?: Array<string | null | undefined> | null;
}): boolean {
  if (hasDisallowedForeignSpokenIndicators(input)) {
    return false;
  }

  const primaryNorm = input.language ? normalizeLanguageCode(input.language, '') : '';
  const validAudioTracks = Array.isArray(input.audioTracks)
    ? input.audioTracks.map((a) => normalizeLanguageCode(a, '')).filter(Boolean)
    : [];

  if (validAudioTracks.some((a) => a !== 'en' && a !== 'hi')) {
    return false;
  }

  if (primaryNorm && primaryNorm !== 'en' && primaryNorm !== 'hi') {
    return false;
  }

  if (primaryNorm === 'en' || primaryNorm === 'hi') {
    return true;
  }

  return validAudioTracks.some((a) => a === 'en' || a === 'hi');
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

  const videoFileCount = files.filter((f) => {
    const lower = f.name.toLowerCase();
    return (lower.endsWith('.mp4') || lower.endsWith('.mkv') || lower.endsWith('.webm')) && !lower.includes('.ia.mp4');
  }).length;
  const isStrictEpisodicSubIsolation = Boolean(epMatch) || videoFileCount > 2;
  const targetFiles =
    filtered.length > 0 ? filtered : videoFileName && isStrictEpisodicSubIsolation ? [] : subFiles;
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
    if (!isEnglishOrHindiCode(languageCode)) continue;
    if (byLang.has(languageCode)) continue;
    const url = `https://archive.org/download/${encodeURIComponent(identifier)}/${sf.name
      .split('/')
      .map(encodeURIComponent)
      .join('/')}`;
    byLang.set(languageCode, { languageCode, label, format, url });
    if (byLang.size >= 4) break;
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
      /\b(?:1080p|720p|480p|360p|2160p|4k|bluray|blu-ray|bdrip|web-dl|webdl|webrip|web|hdrip|dvdrip|x264|x265|h264|h265|hevc|aac|ac3|eac3|dts|dual[\s._-]*audio|multi[\s._-]*audio|dubbed|dub|audio|soundtrack|track|lang|language|subbed|subtitles?|esub|hc|hindi|english|spanish|french|german|japanese|korean|tamil|telugu|eng|hin|spa|fre|fra|ger|deu|jpn|kor)\b/gi,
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
      const hasNonFocusOnlyFileLang =
        fileExplicitLangs.length > 0 && !fileExplicitLangs.some((code) => isEnglishOrHindiCode(code));
      if (hasNonFocusOnlyFileLang) {
        return null;
      }
      const fileHasMultiIndicator = /dual[\s._-]*audio|multi[\s._-]*audio|multi[\s._-]*lang/i.test(f.name);
      const rawAudioTracks =
        format === 'mkv' || fileHasMultiIndicator || fileExplicitLangs.length === 0
          ? parseAudioLanguagesFromText([f.name, itemMetaText, fallbackLang], fallbackLang)
          : fileExplicitLangs;
      const audioTracks = rawAudioTracks.filter((code) => isEnglishOrHindiCode(code));
      if (audioTracks.length === 0) {
        return null;
      }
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
      const focusExplicitLangs = fileExplicitLangs.filter((code) => isEnglishOrHindiCode(code));
      const langHint =
        focusExplicitLangs.length >= 2
          ? focusExplicitLangs.slice(0, 3).map(getLanguageLabel).join(' + ')
          : focusExplicitLangs.length === 1
            ? getLanguageLabel(focusExplicitLangs[0])
            : format === 'mkv' && audioTracks.length > 1
              ? 'Dual Audio MKV'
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
    .filter((v): v is MatchedArchiveVideoVariant => v !== null)
    .sort((a, b) => {
      if (a.format !== b.format) return a.format === 'mp4' ? -1 : 1;
      const focusRank = (tracks: string[]) => {
        if (tracks.some((t) => t === 'en')) return 0;
        if (tracks.some((t) => t === 'hi')) return 1;
        return 2;
      };
      const rankDiff = focusRank(a.audioTracks) - focusRank(b.audioTracks);
      if (rankDiff !== 0) return rankDiff;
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
  /blank black|videoplay|iptv|whatsapp|hotgraph|doramas|paginas|peli-sagas|peliculas animadas|series animadas|en emision|animes ecchi|harlem shake|vaginal|frosted flakes|noticiario|regis and kelly|cnn live|wrc :|tele elx|pbs newshour|eyewitness news|kqed_|wjla_|wrc_|azt_|cnnw_|foxnews|msnbc|c-span|democracy now|telesur|\bkctv\b|copa america|copa américa|argentina vs brasil|\bnewscast\b|\bnewshour\b|political ad|bernie 2016|priorities usa|yiddish book center|\bnasa\b|white house|press briefing|making of|behind the scenes|\btrailer\b|\bteaser\b|with trailers|promo clip|travel guide|fireplace|music video|music mix|falling snow|ambience|gameplay|let'?s play|boomershooter|retrospective|mega-?cut|roleplay|creepypasta|\bwebinar\b|\bpodcast\b|\bsermon\b|\bpastor\b|baptist church|church ministries|sunday am|\blecture\b|unboxing|\bradio\b|test pattern|color bars|home movie|dvd iso|pal dvd|ntsc dvd|iso files|complete collection iso|mixed anime|bollywoodmovies|filmography|films of stanley kubrick|tv pack|blender today|graalvm|postgresql|openstreetmap|science café|extra history|vtuber|初配信|acsolar|corporate feature|desktop environments|eras tour|the voice spain|unus annus|real sex|night shift nurses|yakin byoutou|space virgins|child bride|sex madness|nudist|\bnsfw\b|\badult\b|girl camp|\*uncensored\*|starring movies|based movies|all animated movies|vhs and dvd capture|official soundtrack|film and analysis|\bduology\b|\btrilogy\b|double dare|hdhub4u|filmy-?4wap|ssmovieprovider|predvd|\bhdtc\b|lyrical video|thesimpletons|uploaded\.?\s*by\.?|audio bible|visual bible|venom mob|beyond the mat|police force|element ninjas|drunken master|a better tomorrow|hard boiled.*the killer|early john woo|tv show that brainwashed|david attenborough|\bshort film\b|\bdocumentary short\b|talkback session|storytelling workshop|online launch|news roundup|fiscal sanity|campaign finance|social media regulation|digital privacy|rule of law|nurturing minor cinemas|\biktv\s+\d+|annual meeting|tokenization|\bxmr\b|monerotopia|dormant btc|mazda cx-?5|free software|animated hamburger|scripted installation|dotfiles|arduino|selfpublishing|bcon\d+|quad9|hope xv|ask the eff|smbx|steam deck|world of warcraft|bee miner|hindi diwas film festival|full explanation|uprising festival|philipp kruse|exclusive interview|kickassreaction|japanese dub|\bepisode\s+\d+\s+reaction\b|reaction\s*\(ft\.|animation pipeline|schriften.*digital edition|spooky special|gawad\s+ccp|para\s+sa|alternatibong|\bpelikula\b|ika-\d+|engagemedia:\s*what\s+we\s+do|^\s*(?:resources|for watch|watchlist|likes)\s*$/i;

export const STRICT_MOVIE_ONLY_EXCLUSION_RX =
  /\b(?:complete\s+series|full\s+series|tv\s+series|television\s+series|web\s+television\s+series|web\s*series|k-?drama|drama\s+series|miniseries|mini-series|full\s+serial|\d+\s+episodes|ep(?:isode)?\s*\d+|season\s*\d+)\b/i;

export const MIN_FEATURE_MOVIE_SECONDS = 2400; // 40 minutes minimum for real movies
export const MIN_SERIES_EPISODE_SECONDS = 240; // 4 minutes minimum per episode
export const MIN_SERIES_EPISODES = 3;

export function extractPixelHeight(qualityLabel?: string | null, urlOrName?: string | null): number {
  const combined = `${qualityLabel || ''} ${urlOrName || ''}`.toLowerCase();
  if (/(?:\b4k\b|2160p|3840x2160)/i.test(combined)) return 2160;
  if (/(?:1080p|1920x1080|\bfhd\b|full\s*hd)/i.test(combined)) return 1080;
  if (/(?:720p|1280x720)/i.test(combined)) return 720;
  if (/(?:480p|854x480|720x480|\bsd\b)/i.test(combined)) return 480;
  if (/(?:360p|640x360)/i.test(combined)) return 360;
  if (/(?:240p)/i.test(combined)) return 240;
  return 0;
}

export function formatPixelTierLabel(height: number): string {
  if (height <= 0) return 'Auto (Best Available)';
  if (height >= 2160) return '4K (2160p)';
  if (height >= 1080) return '1080p Full HD';
  if (height >= 720) return '720p HD';
  if (height >= 480) return '480p SD';
  return `${height}p`;
}

export function parseQualityPreferenceToHeight(pref?: string | null): number {
  if (!pref) return -1;
  const cleaned = pref.trim().toLowerCase();
  if (!cleaned || cleaned === 'auto' || cleaned.startsWith('auto')) return -1;
  const h = extractPixelHeight(cleaned);
  return h > 0 ? h : -1;
}

export function selectBestStreamForAudioAndPixels<
  T extends {
    streamUrl: string;
    format: string;
    qualityLabel: string;
    fileSizeBytes: number;
    audioTracks: string[];
  },
>(variants: T[], targetAudioLang?: string | null, targetMaxHeight = -1): T | null {
  if (!Array.isArray(variants) || variants.length === 0) return null;
  const normTarget = targetAudioLang ? normalizeLanguageCode(targetAudioLang, '') : '';

  // Step 1: narrow to variants matching targetAudioLang if any exist; otherwise consider all variants
  const audioMatched = normTarget
    ? variants.filter((v) => v.audioTracks.some((code) => languageCodesMatch(code, normTarget)))
    : variants;
  const pool = audioMatched.length > 0 ? audioMatched : variants;

  // Prefer directly playable non-MKV formats unless MKV is the only option for that track
  const nonMkvPool = pool.filter((v) => v.format !== 'mkv');
  const playablePool = nonMkvPool.length > 0 ? nonMkvPool : pool;

  const scored = [...playablePool].sort((a, b) => {
    const hA = extractPixelHeight(a.qualityLabel, a.streamUrl) || 720;
    const hB = extractPixelHeight(b.qualityLabel, b.streamUrl) || 720;

    if (targetMaxHeight > 0) {
      // Exact match wins, then highest resolution <= targetMaxHeight, then closest above
      const aExact = hA === targetMaxHeight ? 0 : 1;
      const bExact = hB === targetMaxHeight ? 0 : 1;
      if (aExact !== bExact) return aExact - bExact;

      const aUnder = hA <= targetMaxHeight ? 0 : 1;
      const bUnder = hB <= targetMaxHeight ? 0 : 1;
      if (aUnder !== bUnder) return aUnder - bUnder;

      if (hA !== hB) {
        return aUnder === 0 ? hB - hA : hA - hB;
      }
    } else if (hA !== hB) {
      return hB - hA;
    }

    return (b.fileSizeBytes || 0) - (a.fileSizeBytes || 0);
  });

  return scored[0] || null;
}

