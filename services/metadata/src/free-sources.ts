import {
  extractExplicitMetadataLanguages,
  isEnglishOrHindiCode,
  isEnglishOrHindiCompatible,
} from './language-utils.ts';

export interface FreeCatalogSearchResult {
  externalId: string;
  source: 'internet_archive' | 'tvmaze';
  mediaType: 'movie' | 'tv';
  title: string;
  overview: string;
  releaseYear: number | null;
  runtimeMinutes: number | null;
  language: string;
  posterUrl: string | null;
  streamUrl: string | null;
  fileSizeBytes: number;
  rating: number | null;
  licenseType: 'public_domain' | 'metadata_only';
  attribution: string;
}

function stripHtml(html: string): string {
  return html.replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ').trim();
}

export async function searchFreePublicDomainMovies(query: string): Promise<{
  results: FreeCatalogSearchResult[];
  attribution: string;
}> {
  const attribution = 'Public domain films sourced from Internet Archive (archive.org).';
  const cleanQ = query.replace(/["()]/g, ' ').trim();
  if (!cleanQ) return { results: [], attribution };

  const enHiFilter =
    '((language:eng OR language:en OR language:english) OR (language:hin OR language:hi OR language:hindi))';
  const searchUrl =
    `https://archive.org/advancedsearch.php?q=${encodeURIComponent(`(${cleanQ}) AND collection:feature_films AND mediatype:movies AND ${enHiFilter}`)}` +
    `&fl[]=identifier,title,year,description,language,subject&rows=8&output=json`;

  const resp = await fetch(searchUrl, {
    headers: { Accept: 'application/json' },
    signal: AbortSignal.timeout(7000),
  });
  if (!resp.ok) {
    throw new Error(`Internet Archive returned status ${resp.status}.`);
  }

  const data = (await resp.json()) as {
    response?: {
      docs?: Array<{
        identifier: string;
        title?: string;
        year?: string | number;
        description?: string | string[];
        language?: string | string[];
        subject?: string | string[];
      }>;
    };
  };

  const docs = data.response?.docs || [];
  const resolved = await Promise.all(
    docs.map(async (doc): Promise<FreeCatalogSearchResult | null> => {
      try {
        const docExplicitLangs = extractExplicitMetadataLanguages(doc.language);
        if (docExplicitLangs.some((code) => !isEnglishOrHindiCode(code))) return null;

        const [filesResp, metaResp] = await Promise.all([
          fetch(
            `https://archive.org/metadata/${encodeURIComponent(doc.identifier)}/files`,
            { headers: { Accept: 'application/json' }, signal: AbortSignal.timeout(5000) },
          ),
          fetch(
            `https://archive.org/metadata/${encodeURIComponent(doc.identifier)}/metadata`,
            { headers: { Accept: 'application/json' }, signal: AbortSignal.timeout(4000) },
          ).catch(() => null),
        ]);
        if (!filesResp.ok) return null;
        const filesJson = (await filesResp.json()) as {
          result?: Array<{
            name: string;
            format?: string;
            size?: string;
            length?: string;
          }>;
        };

        let rawMetaLang: unknown = doc.language;
        let rawMetaSubject: unknown = doc.subject;
        if (metaResp && metaResp.ok) {
          try {
            const metaJson = (await metaResp.json()) as {
              result?: { language?: string | string[]; subject?: string | string[] };
            };
            if (metaJson.result?.language !== undefined) rawMetaLang = metaJson.result.language;
            if (metaJson.result?.subject !== undefined) rawMetaSubject = metaJson.result.subject;
          } catch {
            // Optional metadata parse fallback
          }
        }
        const metaLangs = extractExplicitMetadataLanguages(rawMetaLang);
        if (metaLangs.some((code) => !isEnglishOrHindiCode(code))) return null;
        const resolvedLang = metaLangs.find(isEnglishOrHindiCode) || docExplicitLangs.find(isEnglishOrHindiCode) || '';
        if (!resolvedLang) return null;

        const files = filesJson.result || [];
        const mp4 = files.find(
          (f) => f.name.toLowerCase().endsWith('.mp4') && (!f.format || f.format.toLowerCase().includes('mpeg4')),
        );
        if (!mp4) return null;

        const yearNum = doc.year ? Number.parseInt(String(doc.year).slice(0, 4), 10) : NaN;
        const rawDesc = Array.isArray(doc.description) ? doc.description.join(' ') : doc.description || '';
        const title = doc.title || doc.identifier;
        const overview = stripHtml(rawDesc).slice(0, 800);
        const streamUrl = `https://archive.org/download/${encodeURIComponent(doc.identifier)}/${mp4.name
          .split('/')
          .map(encodeURIComponent)
          .join('/')}`;

        if (
          !isEnglishOrHindiCompatible({
            language: resolvedLang,
            title,
            overview,
            metadataLanguage: rawMetaLang,
            subject: rawMetaSubject,
            streamUrl,
            fileNames: files.map((f) => f.name),
          })
        ) {
          return null;
        }

        const lengthSec = mp4.length ? Number.parseFloat(mp4.length) : NaN;
        const sizeBytes = mp4.size ? Number.parseInt(mp4.size, 10) : 0;

        return {
          externalId: doc.identifier,
          source: 'internet_archive',
          mediaType: 'movie',
          title,
          overview,
          releaseYear: Number.isFinite(yearNum) ? yearNum : null,
          runtimeMinutes: Number.isFinite(lengthSec) ? Math.max(1, Math.round(lengthSec / 60)) : null,
          language: resolvedLang,
          posterUrl: `https://archive.org/services/img/${encodeURIComponent(doc.identifier)}`,
          streamUrl,
          fileSizeBytes: Number.isFinite(sizeBytes) ? sizeBytes : 0,
          rating: null,
          licenseType: 'public_domain',
          attribution,
        };
      } catch {
        return null;
      }
    }),
  );

  return {
    results: resolved.filter((r): r is FreeCatalogSearchResult => r !== null),
    attribution,
  };
}

export async function searchFreeTvMetadata(query: string): Promise<{
  results: FreeCatalogSearchResult[];
  attribution: string;
}> {
  const attribution = 'TV series metadata provided by TVmaze (CC BY-SA).';
  const cleanQ = query.trim();
  if (!cleanQ) return { results: [], attribution };

  const resp = await fetch(`https://api.tvmaze.com/search/shows?q=${encodeURIComponent(cleanQ)}`, {
    headers: { Accept: 'application/json' },
    signal: AbortSignal.timeout(7000),
  });
  if (!resp.ok) {
    throw new Error(`TVmaze returned status ${resp.status}.`);
  }

  const rows = (await resp.json()) as Array<{
    show: {
      id: number;
      name: string;
      summary?: string | null;
      premiered?: string | null;
      language?: string | null;
      averageRuntime?: number | null;
      image?: { original?: string; medium?: string } | null;
      rating?: { average?: number | null } | null;
    };
  }>;

  const results: FreeCatalogSearchResult[] = rows
    .slice(0, 12)
    .map(({ show }): FreeCatalogSearchResult | null => {
      const explicitLangs = extractExplicitMetadataLanguages(show.language);
      if (explicitLangs.length === 0 || explicitLangs.some((c) => !isEnglishOrHindiCode(c))) {
        return null;
      }
      const lang = explicitLangs.find(isEnglishOrHindiCode)!;
      const overview = show.summary ? stripHtml(show.summary).slice(0, 800) : '';
      if (
        !isEnglishOrHindiCompatible({
          language: lang,
          title: show.name,
          overview,
          metadataLanguage: show.language,
        })
      ) {
        return null;
      }
      const yearNum = show.premiered ? Number.parseInt(show.premiered.slice(0, 4), 10) : NaN;
      return {
        externalId: String(show.id),
        source: 'tvmaze',
        mediaType: 'tv',
        title: show.name,
        overview,
        releaseYear: Number.isFinite(yearNum) ? yearNum : null,
        runtimeMinutes: show.averageRuntime ?? null,
        language: lang,
        posterUrl: show.image?.original || show.image?.medium || null,
        streamUrl: null,
        fileSizeBytes: 0,
        rating: typeof show.rating?.average === 'number' ? Number(show.rating.average.toFixed(1)) : null,
        licenseType: 'metadata_only',
        attribution,
      };
    })
    .filter((r): r is FreeCatalogSearchResult => r !== null)
    .slice(0, 8);

  return { results, attribution };
}
