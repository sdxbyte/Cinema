import fs from 'node:fs';
import path from 'node:path';
import {
  hasDisallowedForeignSpokenIndicators,
  isEnglishOrHindiCompatible,
  MIN_FEATURE_MOVIE_SECONDS,
  MIN_SERIES_EPISODE_SECONDS,
  MIN_SERIES_EPISODES,
  normalizeLanguageCode,
  STRICT_MOVIE_ONLY_EXCLUSION_RX,
  STRICT_NON_MOVIE_OR_SERIES_RX,
} from '../services/metadata/src/language-utils.ts';
import {
  isSafeHttpUrl,
  scrapeMultiSiteCatalog,
  type ScrapedMovieCandidate,
  type ScrapedSeriesCandidate,
} from '../services/metadata/src/multi-scraper.ts';
import { SCRAPED_SEED } from '../packages/database/src/scraped-seed.ts';

function normalizeTitleLangKey(title: string, language: string): string {
  const cleanTitle = title.split(':')[0].toLowerCase().replace(/[^a-z0-9]+/g, '');
  const lang = normalizeLanguageCode(language, 'en');
  return `${cleanTitle}:${lang}`;
}

const DEAD_OR_FOREIGN_EXCLUSION_RX = /video\.hardlimit\.com|naglalakbay|kites of sulu|analog revolution|^farzi\s*\[hindi\]|\bgawad\s+ccp\b|\bpara\s+sa\b|^\s*(?:resources|for watch)\s*$/i;

function validateMovieCandidate(m: ScrapedMovieCandidate): boolean {
  if (!isSafeHttpUrl(m.streamUrl)) return false;
  if (m.durationSeconds < MIN_FEATURE_MOVIE_SECONDS) return false;
  if (DEAD_OR_FOREIGN_EXCLUSION_RX.test(`${m.externalRef} ${m.title} ${m.streamUrl} ${m.posterUrl || ''}`)) {
    return false;
  }
  if (
    STRICT_NON_MOVIE_OR_SERIES_RX.test(`${m.title} ${m.overview}`) ||
    STRICT_MOVIE_ONLY_EXCLUSION_RX.test(`${m.title} ${m.overview}`)
  ) {
    return false;
  }
  return isEnglishOrHindiCompatible({
    language: m.language,
    audioTracks: m.audioTracks,
    title: m.title,
    overview: m.overview,
    streamUrl: m.streamUrl,
  });
}

function validateSeriesCandidate(s: ScrapedSeriesCandidate): boolean {
  if (!s.episodes || s.episodes.length < MIN_SERIES_EPISODES) return false;
  if (DEAD_OR_FOREIGN_EXCLUSION_RX.test(`${s.externalRef} ${s.title} ${s.posterUrl || ''}`)) return false;
  if (STRICT_NON_MOVIE_OR_SERIES_RX.test(s.title) || STRICT_NON_MOVIE_OR_SERIES_RX.test(`${s.title} ${s.overview}`)) {
    return false;
  }
  const validEps = s.episodes.filter(
    (ep) =>
      isSafeHttpUrl(ep.streamUrl) &&
      ep.durationSeconds >= MIN_SERIES_EPISODE_SECONDS &&
      !STRICT_NON_MOVIE_OR_SERIES_RX.test(`${ep.title} ${ep.overview}`) &&
      !hasDisallowedForeignSpokenIndicators({ title: ep.title, overview: ep.overview }),
  );
  if (validEps.length < MIN_SERIES_EPISODES) return false;
  const epAudio = Array.from(new Set(validEps.flatMap((ep) => ep.audioTracks || [])));
  return isEnglishOrHindiCompatible({
    language: s.language,
    audioTracks: epAudio,
    title: s.title,
    overview: s.overview,
    streamUrl: validEps[0].streamUrl,
  });
}

async function runExpansion() {
  const pruneOnly = process.argv.includes('--prune-only');
  const initialMovieCount = SCRAPED_SEED.movies.length;
  const initialSeriesCount = SCRAPED_SEED.series.length;

  const movieMap = new Map<string, ScrapedMovieCandidate>();
  const movieTitleKeys = new Set<string>();
  for (const m of SCRAPED_SEED.movies) {
    if (!validateMovieCandidate(m)) continue;
    const key = normalizeTitleLangKey(m.title, m.language);
    if (!movieMap.has(m.externalRef) && !movieTitleKeys.has(key)) {
      movieMap.set(m.externalRef, m);
      movieTitleKeys.add(key);
    }
  }

  const seriesMap = new Map<string, ScrapedSeriesCandidate>();
  const seriesTitleKeys = new Set<string>();
  for (const s of SCRAPED_SEED.series) {
    if (!validateSeriesCandidate(s)) continue;
    const key = normalizeTitleLangKey(s.title, s.language);
    if (!seriesMap.has(s.externalRef) && !seriesTitleKeys.has(key)) {
      seriesMap.set(s.externalRef, s);
      seriesTitleKeys.add(key);
    }
  }

  const outPath = path.resolve(process.cwd(), 'packages/database/src/scraped-seed.ts');

  const saveSeedSnapshot = () => {
    const finalMovies = Array.from(movieMap.values());
    const finalSeries = Array.from(seriesMap.values());
    const payload = { movies: finalMovies, series: finalSeries };
    const fileContent = [
      '// Strictly verified English & Hindi spoken Movies (>=40m) & Series (>=3 eps) with HD posters/backdrops across 2000-2026 & classics',
      'import type { ScrapedMovieCandidate, ScrapedSeriesCandidate } from "../../../services/metadata/src/multi-scraper.ts";',
      '',
      `export const SCRAPED_SEED: { movies: ScrapedMovieCandidate[]; series: ScrapedSeriesCandidate[] } = ${JSON.stringify(payload, null, 2)};`,
      '',
    ].join('\n');
    fs.writeFileSync(outPath, fileContent, 'utf8');
    return { finalMovies, finalSeries };
  };

  let newlyAddedMovies = 0;
  let newlyAddedSeries = 0;

  if (!pruneOnly) {
    const scrapeBatches: Array<{
      label: string;
      query?: string;
      limit: number;
      page: number;
      language?: string;
      yearRange?: string;
    }> = [
      { label: 'General Page 1', limit: 10, page: 1 },
      { label: 'General Page 2', limit: 10, page: 2 },
      { label: 'General Page 3', limit: 10, page: 3 },
      { label: 'General Page 4', limit: 10, page: 4 },
      { label: 'General Page 5', limit: 10, page: 5 },
      { label: 'General Page 6', limit: 10, page: 6 },
      { label: 'General Page 7', limit: 10, page: 7 },
      { label: 'General Page 8', limit: 10, page: 8 },
      { label: 'General Page 9', limit: 10, page: 9 },
      { label: 'General Page 10', limit: 10, page: 10 },
      { label: 'Hindi Movies & Series P1', limit: 10, page: 1, language: 'hi' },
      { label: 'Hindi Movies & Series P2', limit: 10, page: 2, language: 'hi' },
    ];

    for (let i = 0; i < scrapeBatches.length; i += 1) {
      const b = scrapeBatches[i];
      if (i > 0) {
        await new Promise((r) => setTimeout(r, 750));
      }
      console.log(`Running batch ${i + 1}/${scrapeBatches.length}: ${b.label}`);
    try {
      const result = await Promise.race([
        scrapeMultiSiteCatalog(b.query, b.limit, b.page, b.language, b.yearRange),
        new Promise<never>((_, reject) => setTimeout(() => reject(new Error('Batch timeout (35s)')), 35000)),
      ]);
      let addedM = 0;
      let addedS = 0;
      for (const m of result.movies) {
        if (!validateMovieCandidate(m)) continue;
        const tKey = normalizeTitleLangKey(m.title, m.language);
        if (!movieMap.has(m.externalRef) && !movieTitleKeys.has(tKey)) {
          movieMap.set(m.externalRef, m);
          movieTitleKeys.add(tKey);
          addedM += 1;
          newlyAddedMovies += 1;
        }
      }
      for (const s of result.series) {
        if (!validateSeriesCandidate(s)) continue;
        const tKey = normalizeTitleLangKey(s.title, s.language);
        if (!seriesMap.has(s.externalRef) && !seriesTitleKeys.has(tKey)) {
          seriesMap.set(s.externalRef, s);
          seriesTitleKeys.add(tKey);
          addedS += 1;
          newlyAddedSeries += 1;
        }
      }
      if (addedM > 0 || addedS > 0) {
        saveSeedSnapshot();
      }
      console.log(`  [ok] ${b.label}: +${addedM} movies, +${addedS} series (sources: ${result.sourcesChecked.join(', ')})`);
      } catch (err) {
        console.warn(`  [warn] ${b.label} failed:`, err instanceof Error ? err.message : err);
      }
    }
  }

  const { finalMovies, finalSeries } = saveSeedSnapshot();

  const enMovies = finalMovies.filter((m) => normalizeLanguageCode(m.language, 'en') === 'en').length;
  const hiMovies = finalMovies.filter((m) => normalizeLanguageCode(m.language, 'en') === 'hi').length;
  const enSeries = finalSeries.filter((s) => normalizeLanguageCode(s.language, 'en') === 'en').length;
  const hiSeries = finalSeries.filter((s) => normalizeLanguageCode(s.language, 'en') === 'hi').length;

  console.log('\n=== Seed Expansion Complete ===');
  console.log(`Movies: ${initialMovieCount} -> ${finalMovies.length} (+${newlyAddedMovies}) [en=${enMovies}, hi=${hiMovies}]`);
  console.log(`Series: ${initialSeriesCount} -> ${finalSeries.length} (+${newlyAddedSeries}) [en=${enSeries}, hi=${hiSeries}]`);
}

runExpansion().catch((err) => {
  console.error('Seed expansion error:', err);
  process.exit(1);
});
