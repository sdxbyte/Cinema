import { describe, expect, it } from 'vitest';
import {
  generateInvitationToken,
  hashInvitationToken,
  hashPassword,
  signMediaAccessToken,
  signSessionToken,
  verifyMediaAccessToken,
  verifyPassword,
  verifySessionToken,
} from '../../packages/auth/src/crypto.ts';
import { calculateProgressMetrics, resolveProgressConflict } from '../../packages/playback/src/sync.ts';
import { listAuthorizedAssets, selectAuthorizedSource } from '../../services/ingestion/src/validator.ts';
import {
  detectSubtitleLanguage,
  extractArchiveSubtitleTracks,
  extractExplicitMetadataLanguages,
  extractPixelHeight,
  formatPixelTierLabel,
  hasDisallowedForeignSpokenIndicators,
  isEnglishOrHindiCode,
  isEnglishOrHindiCompatible,
  languageCodesMatch,
  matchArchiveVideoVariants,
  normalizeLanguageCode,
  parseAudioLanguagesFromText,
  parseQualityPreferenceToHeight,
  prioritizeEnglishAndHindiSubtitles,
  selectBestStreamForAudioAndPixels,
  srtToVtt,
  toIso639_2,
} from '../../services/metadata/src/language-utils.ts';
import {
  cleanVttToText,
  discoverArchiveIdsFromText,
  isAntibotChallengePage,
  parseExaSearchText,
} from '../../services/metadata/src/agent-reach.ts';
import { extractVideoCandidatesFromHtml, isSafeHttpUrl } from '../../services/metadata/src/scrapling-engine.ts';
import {
  cleanArtworkTitle,
  extractArchiveHighResImages,
  isLowQualityThumbnailUrl,
  upgradeArtworkUrl,
} from '../../services/metadata/src/hd-artwork.ts';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { findActiveCues, parseVttCues } from '../../src/lib/subtitle-cues.ts';
import { computeDeterministicRecommendations } from '../../src/lib/recommendations.ts';
import {
  compareSemverVersions,
  evaluateAutoUpdateAction,
  isStagedVersionReady,
} from '../../src/lib/api.ts';
import {
  buildContentShareUrl,
  buildRecommendationShareUrl,
  DEFAULT_PUBLIC_WEB_URL,
  getDirectoryPathForState,
  getPublicShareOrigin,
  parseCinemaRoute,
} from '../../src/lib/routing.ts';
import {
  FIFTEEN_MINUTES_MS,
  hydratePersistentUserState,
  isCatalogCacheStale,
  readPersistentState,
  SIX_HOURS_MS,
  writePersistentState,
} from '../../src/lib/persistent-state.ts';
import {
  authorizeStandalonePlaybackAsync,
  scrapeStandaloneCatalog,
} from '../../src/lib/client-scraper.ts';
import {
  createHouseholdProfile,
  getScopedGuestKey,
  isKidsSafeMovie,
  isKidsSafeSeries,
} from '../../src/lib/profiles.ts';
import { CinemaDatabase } from '../../packages/database/src/sqlite-store.ts';
import { SCRAPED_SEED } from '../../packages/database/src/scraped-seed.ts';
import type { MediaSource, MovieItem, SourceAdapterConfig } from '../../packages/shared/src/types.ts';

describe('Auth & Media Cryptography', () => {
  it('hashes and verifies passwords with scrypt', async () => {
    const hash = await hashPassword('StrongArchivePass!99');
    expect(hash.startsWith('scrypt$')).toBe(true);
    expect(await verifyPassword('StrongArchivePass!99', hash)).toBe(true);
    expect(await verifyPassword('WrongPassword', hash)).toBe(false);
  });

  it('generates and hashes invitation tokens without storing plaintext', () => {
    const { rawToken, tokenHash } = generateInvitationToken();
    expect(rawToken.startsWith('cin_')).toBe(true);
    expect(tokenHash).toBe(hashInvitationToken(rawToken));
    expect(tokenHash).not.toBe(rawToken);
  });

  it('signs and verifies session and media access tokens', () => {
    const session = signSessionToken({ sub: 'u1', email: 'a@b.com', role: 'admin', sv: 1 }, 60);
    const decoded = verifySessionToken(session);
    expect(decoded?.sub).toBe('u1');
    expect(verifySessionToken(`${session}tampered`)).toBeNull();

    const media = signMediaAccessToken('asset-1', 'u1', 'stream', 60);
    const verifiedMedia = verifyMediaAccessToken(media.token);
    expect(verifiedMedia?.assetId).toBe('asset-1');
    expect(verifyMediaAccessToken(`${media.token}x`)).toBeNull();
  });
});

describe('Playback Timestamp Sync & Conflict Resolution', () => {
  it('rejects older offline timestamps from overwriting newer progress', () => {
    const existing = {
      positionSeconds: 180,
      durationSeconds: 600,
      completed: false,
      lastPlaybackAt: '2026-11-28T12:00:00.000Z',
    };
    const olderOfflineEvent = {
      userId: 'u1',
      contentType: 'movie' as const,
      contentId: 'm1',
      positionSeconds: 45,
      durationSeconds: 600,
      lastPlaybackAt: '2026-11-28T11:30:00.000Z',
    };
    const res = resolveProgressConflict(olderOfflineEvent, existing);
    expect(res.accepted).toBe(false);
    expect(res.reason).toBe('stale_rejected');
    expect(res.record.positionSeconds).toBe(180);
  });

  it('marks content completed at >= 92% progress and calculates remaining time', () => {
    const res = resolveProgressConflict(
      {
        userId: 'u1',
        contentType: 'movie',
        contentId: 'm1',
        positionSeconds: 93,
        durationSeconds: 100,
        lastPlaybackAt: '2026-11-28T12:05:00.000Z',
      },
      null,
    );
    expect(res.accepted).toBe(true);
    expect(res.record.completed).toBe(true);
    expect(calculateProgressMetrics(45, 100)).toEqual({ percent: 45, remainingSeconds: 55 });
  });
});

describe('Source Adapters & Content Rights Validator', () => {
  it('blocks metadata-only sources and falls back to healthy authorized sources', () => {
    const adapters = new Map<string, SourceAdapterConfig>([
      [
        'a-meta',
        {
          id: 'a-meta',
          name: 'Meta',
          adapterType: 'metadata_only',
          isEnabled: true,
          priority: 1,
          healthStatus: 'healthy',
          lastSyncAt: null,
          lastError: null,
        },
      ],
      [
        'a-pd',
        {
          id: 'a-pd',
          name: 'PD',
          adapterType: 'public_domain',
          isEnabled: true,
          priority: 2,
          healthStatus: 'healthy',
          lastSyncAt: null,
          lastError: null,
        },
      ],
    ]);

    const sources: MediaSource[] = [
      {
        id: 's1',
        adapterId: 'a-meta',
        contentType: 'movie',
        contentId: 'm1',
        externalRef: null,
        priority: 1,
        healthStatus: 'healthy',
        lastCheckedAt: null,
        lastError: null,
        rights: {
          id: 'r1',
          sourceId: 's1',
          licenseType: 'metadata_only',
          streamAllowed: false,
          downloadAllowed: false,
          allowedRegions: ['GLOBAL'],
          expiresAt: null,
          attributionText: null,
        },
        assets: [
          {
            id: 'as1',
            sourceId: 's1',
            storageKeyOrUrl: 'metadata://1',
            format: 'mp4',
            qualityLabel: '1080p',
            fileSizeBytes: 100,
            durationSeconds: 10,
            isDrmProtected: false,
            checksumSha256: null,
            audioTracks: ['en'],
          },
        ],
      },
      {
        id: 's2',
        adapterId: 'a-pd',
        contentType: 'movie',
        contentId: 'm1',
        externalRef: null,
        priority: 2,
        healthStatus: 'healthy',
        lastCheckedAt: null,
        lastError: null,
        rights: {
          id: 'r2',
          sourceId: 's2',
          licenseType: 'public_domain',
          streamAllowed: true,
          downloadAllowed: true,
          allowedRegions: ['GLOBAL'],
          expiresAt: null,
          attributionText: 'CC-BY',
        },
        assets: [
          {
            id: 'as2',
            sourceId: 's2',
            storageKeyOrUrl: 'local://fixtures/media/sample-feature.mp4',
            format: 'mp4',
            qualityLabel: '1080p',
            fileSizeBytes: 50000,
            durationSeconds: 6,
            isDrmProtected: false,
            checksumSha256: null,
            audioTracks: ['en'],
          },
        ],
      },
    ];

    const selected = selectAuthorizedSource(sources, adapters, 'stream');
    expect(selected.ok).toBe(true);
    expect(selected.selected?.asset.id).toBe('as2');
  });
});

describe('Scrapling Adaptive Media Extractor & SSRF Guardrails', () => {
  it('extracts mp4, webm, and m3u8 streams from OpenGraph/HTML and blocks internal SSRF URLs', () => {
    const html = `
      <html>
        <head>
          <meta property="og:title" content="Archive Classic" />
          <meta property="og:image" content="/posters/classic.jpg" />
          <meta property="og:video" content="https://cdn.example.org/videos/classic.mp4" />
        </head>
        <body>
          <video><source src="/streams/master.m3u8" /></video>
          <a href="http://127.0.0.1/secret.mp4">Internal</a>
        </body>
      </html>
    `;
    const extracted = extractVideoCandidatesFromHtml(html, 'https://archive.example.org/movie');
    expect(extracted.map((c) => c.streamUrl)).toEqual([
      'https://cdn.example.org/videos/classic.mp4',
      'https://archive.example.org/streams/master.m3u8',
    ]);
    expect(extracted[0].posterUrl).toBe('https://archive.example.org/posters/classic.jpg');
    expect(extracted[1].format).toBe('hls');
    expect(isSafeHttpUrl('http://169.254.169.254/latest')).toBe(false);
    expect(isSafeHttpUrl('https://archive.org/download/sample/film.mp4')).toBe(true);
  });
});

describe('Agent-Reach Semantic Discovery, Anti-Bot Guard & Subtitle Parser', () => {
  it('parses Exa MCP items and extracts Archive identifiers without unsafe URLs', () => {
    const raw = [
      'Title: Secret Agent (1936)',
      'URL: https://archive.org/details/Hitchcock_Secret_Agent',
      'Published: 1936-05-01',
      'Highlights:',
      'Classic Hitchcock thriller https://archive.org/details/Hitchcock_Secret_Agent and https://cdn.example.org/film.mp4',
      '---',
      'Title: Bad Local',
      'URL: http://127.0.0.1/private',
    ].join('\n');

    const items = parseExaSearchText(raw);
    expect(items).toHaveLength(1);
    expect(items[0].title).toBe('Secret Agent (1936)');

    const discovered = discoverArchiveIdsFromText(`${items[0].url}\n${items[0].text}`);
    expect(discovered.archiveIds).toEqual(['Hitchcock_Secret_Agent']);
    expect(discovered.directMediaUrls[0]).toEqual({ url: 'https://cdn.example.org/film.mp4', format: 'mp4' });
  });

  it('rejects Cloudflare/CAPTCHA interstitials and cleans WebVTT captions', () => {
    expect(isAntibotChallengePage('Title: Just a moment...\nWarning: This page is requiring CAPTCHA.')).toBe(true);
    expect(isAntibotChallengePage('Title: Public Domain Movies\nFeature Films Archive')).toBe(false);

    const vtt = [
      'WEBVTT',
      '',
      '00:00:01.000 --> 00:00:03.000',
      '<b>Hello</b> world',
      '',
      '00:00:03.500 --> 00:00:05.000',
      'Hello world',
    ].join('\n');
    expect(cleanVttToText(vtt)).toBe('Hello world');
  });
});

describe('HD Artwork Resolver & Quality Guards', () => {
  it('cleans edition/codec suffixes, detects low-res URLs, and upgrades CDN dimensions to HD', () => {
    expect(cleanArtworkTitle('Samurai Champloo - Complete Series (2004) [1080p BluRay]')).toBe('Samurai Champloo');
    expect(isLowQualityThumbnailUrl('https://archive.org/services/img/sample-film')).toBe(true);
    expect(isLowQualityThumbnailUrl('https://commons.wikimedia.org/wiki/Special:FilePath/Poster.jpg?width=500')).toBe(true);

    const upgradedWiki = upgradeArtworkUrl('https://commons.wikimedia.org/wiki/Special:FilePath/Poster.jpg?width=500');
    expect(upgradedWiki).toBe('https://commons.wikimedia.org/wiki/Special:FilePath/Poster.jpg?width=1280');
    expect(isLowQualityThumbnailUrl(upgradedWiki)).toBe(false);

    expect(
      upgradeArtworkUrl('https://m.media-amazon.com/images/M/MV5BTest@._V1_UX182_CR0,0,182,268_AL_.jpg'),
    ).toBe('https://m.media-amazon.com/images/M/MV5BTest@._V1_SX1000.jpg');

    const extracted = extractArchiveHighResImages(
      [
        { name: '__ia_thumb.jpg', size: '17639' },
        { name: 'cover-poster-hd.jpg', size: '1420000' },
        { name: 'film.thumbs/movie_000240.jpg', size: '68000' },
      ],
      'sample-id',
    );
    expect(extracted.coverUrl).toBe('https://archive.org/download/sample-id/cover-poster-hd.jpg');
    expect(extracted.frameBackdropUrl).toBe('https://archive.org/download/sample-id/film.thumbs/movie_000240.jpg');
  });

  it('parses SRT/WebVTT subtitle cues safely and matches active playback timestamps', () => {
    const rawSrt = [
      '1',
      '00:00:02,500 --> 00:00:05,200',
      '<i>First spoken line</i>',
      '',
      '2',
      '00:00:06,000 --> 00:00:09,000',
      'Second spoken line',
    ].join('\n');

    const cues = parseVttCues(rawSrt);
    expect(cues).toHaveLength(2);
    expect(cues[0]).toEqual({ start: 2.5, end: 5.2, text: 'First spoken line' });
    expect(findActiveCues(cues, 1.0)).toEqual([]);
    expect(findActiveCues(cues, 3.0)).toEqual(['First spoken line']);
    expect(findActiveCues(cues, 3.0, 1.0)).toEqual([]);
    expect(findActiveCues(cues, 7.5)).toEqual(['Second spoken line']);
    expect(findActiveCues(cues, 5.5, -1.0)).toEqual(['Second spoken line']);
  });

  it('parses dual-audio tracks safely without substring false positives and prioritizes MP4 over MKV for web stream', () => {
    expect(normalizeLanguageCode('hindoo', 'en')).toBe('en');
    expect(normalizeLanguageCode('hin', 'en')).toBe('hi');
    expect(toIso639_2('hi')).toBe('hin');
    expect(languageCodesMatch('hin', 'hi')).toBe(true);
    expect(languageCodesMatch('hi', 'en')).toBe(false);

    expect(
      parseAudioLanguagesFromText(['Haider (2014) Dual Audio [Hindi - English] 1080p.mkv', 'hin; eng'], 'en'),
    ).toEqual(['hi', 'en']);

    const adapters = new Map<string, SourceAdapterConfig>([
      [
        'a-pd',
        {
          id: 'a-pd',
          name: 'PD',
          adapterType: 'public_domain',
          isEnabled: true,
          priority: 1,
          healthStatus: 'healthy',
          lastSyncAt: null,
          lastError: null,
        },
      ],
    ]);

    const sources: MediaSource[] = [
      {
        id: 's-dual',
        adapterId: 'a-pd',
        contentType: 'movie',
        contentId: 'm-dual',
        externalRef: null,
        priority: 1,
        healthStatus: 'healthy',
        lastCheckedAt: null,
        lastError: null,
        rights: {
          id: 'r-dual',
          sourceId: 's-dual',
          licenseType: 'public_domain',
          streamAllowed: true,
          downloadAllowed: true,
          allowedRegions: ['GLOBAL'],
          expiresAt: null,
          attributionText: null,
        },
        assets: [
          {
            id: 'as-mkv',
            sourceId: 's-dual',
            storageKeyOrUrl: 'https://archive.org/download/sample/film.mkv',
            format: 'mkv',
            qualityLabel: '1080p',
            fileSizeBytes: 2_000_000_000,
            durationSeconds: 3600,
            isDrmProtected: false,
            checksumSha256: null,
            audioTracks: ['hi', 'en'],
          },
          {
            id: 'as-mp4',
            sourceId: 's-dual',
            storageKeyOrUrl: 'https://archive.org/download/sample/film.mp4',
            format: 'mp4',
            qualityLabel: '720p',
            fileSizeBytes: 800_000_000,
            durationSeconds: 3600,
            isDrmProtected: false,
            checksumSha256: null,
            audioTracks: ['hi'],
          },
        ],
      },
    ];

    const selected = selectAuthorizedSource(sources, adapters, 'stream');
    expect(selected.ok).toBe(true);
    expect(selected.selected?.asset.id).toBe('as-mp4');
    const allAssets = listAuthorizedAssets(sources, adapters, 'stream');
    expect(allAssets.map((a) => a.asset.format)).toEqual(['mkv', 'mp4']);
  });
});

describe('Deterministic Recommendations, SQLite Migrations & Semver Updater Helpers', () => {
  it('ranks deterministic recommendations without AI and excludes completed or watchlisted titles', () => {
    const baseAvailability = {
      playable: true,
      downloadable: true,
      licenseType: 'public_domain' as const,
      attributionText: null,
      formats: ['mp4' as const],
      qualities: ['1080p'],
      maxFileSizeBytes: 1000,
    };
    const makeMovie = (id: string, title: string, genres: string[], language: string, releaseYear: number, rating: number): MovieItem => ({
      id,
      tmdbId: null,
      title,
      originalTitle: null,
      overview: `${title} overview`,
      releaseYear,
      runtimeMinutes: 110,
      language,
      posterUrl: 'https://cdn.example.org/poster.jpg',
      backdropUrl: null,
      rating,
      cast: [],
      genres,
      categories: [],
      isPublished: true,
      isFeatured: false,
      isTestFixture: false,
      createdAt: '2026-01-01T00:00:00.000Z',
      availability: baseAvailability,
      subtitleLanguages: ['en'],
    });

    const mWatchlisted = makeMovie('m-watch', 'Liked Noir', ['Noir', 'Thriller'], 'en', 1955, 8.2);
    const mCompleted = makeMovie('m-done', 'Finished Noir', ['Noir'], 'en', 1958, 8.0);
    const mMatch = makeMovie('m-match', 'Shadow Thriller', ['Thriller', 'Noir'], 'hi', 2023, 8.1);
    const mOther = makeMovie('m-other', 'Light Comedy', ['Comedy'], 'fr', 2010, 7.0);

    const recs = computeDeterministicRecommendations({
      movies: [mWatchlisted, mCompleted, mMatch, mOther],
      series: [],
      progress: [
        {
          id: 'p1',
          userId: 'u1',
          contentType: 'movie',
          contentId: 'm-done',
          positionSeconds: 100,
          durationSeconds: 100,
          completed: true,
          lastPlaybackAt: '2026-11-28T10:00:00.000Z',
          lastSyncedAt: '2026-11-28T10:00:00.000Z',
        },
      ],
      watchlistKeys: new Set(['movie:m-watch']),
      favoriteKeys: new Set(['movie:m-watch']),
      preferredAudioLanguage: 'hi',
    });

    expect(recs.map((r) => r.item.id)).toEqual(['m-match', 'm-other']);
    expect(recs[0].reason).toMatch(/Matches/i);
  });

  it('tracks schema migrations, creates pre-upgrade SQLite backups, and records scrape telemetry', () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'cinema-db-test-'));
    const dbFile = path.join(tmpDir, 'cinema.sqlite');
    let db: CinemaDatabase | null = null;
    try {
      db = new CinemaDatabase(dbFile);
      const migrations = db.listSchemaMigrations();
      expect(migrations.map((m) => m.version)).toEqual([1, 2, 3, 4]);

      const backup = db.createDatabaseBackup('test-pre-upgrade');
      expect(backup.backupPath).toBeTruthy();
      expect(backup.sizeBytes).toBeGreaterThan(0);
      expect(fs.existsSync(backup.backupPath!)).toBe(true);

      db.recordScrapeRun({
        triggerType: 'scheduled',
        addedMovies: 3,
        addedSeries: 1,
        sourcesChecked: ['Internet Archive', 'WikiFlix'],
        sourceDetails: [
          { name: 'Internet Archive', status: 'success', count: 3 },
          { name: 'WikiFlix', status: 'degraded', count: 1, error: 'Rate limit' },
        ],
      });

      const status = db.getScraperStatus();
      expect(status.lastRunAt).toBeTruthy();
      expect(status.migrations).toHaveLength(4);
      const ia = status.sources.find((s) => s.name === 'Internet Archive');
      const wiki = status.sources.find((s) => s.name === 'WikiFlix');
      expect(ia?.lastStatus).toBe('success');
      expect(ia?.itemsAdded).toBe(3);
      expect(wiki?.lastStatus).toBe('degraded');
      expect(wiki?.lastError).toBe('Rate limit');
    } finally {
      db?.close();
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it('compares semantic version tags accurately for GitHub update checks', () => {
    expect(compareSemverVersions('v1.0.28', '1.0.27')).toBe(1);
    expect(compareSemverVersions('1.1.0', '1.0.99')).toBe(1);
    expect(compareSemverVersions('1.0.28', 'v1.0.28')).toBe(0);
    expect(compareSemverVersions('1.0.5', '1.0.12')).toBe(-1);
  });

  it('mirrors and re-hydrates persistent user state via CinemaStateBridge and evaluates 6-hour catalog staleness', () => {
    const nativeStore = new Map<string, string>([
      [
        'cinema_guest_watchlist_v1',
        JSON.stringify([{ contentType: 'movie', contentId: 'm1', createdAt: '2026-01-01T00:00:00.000Z' }]),
      ],
      ['cinema_audio_lang_v1', 'hi'],
    ]);
    const localMap = new Map<string, string>();
    const prevWindow = (globalThis as unknown as { window?: unknown }).window;

    (globalThis as unknown as { window: unknown }).window = {
      localStorage: {
        getItem: (k: string) => localMap.get(k) ?? null,
        setItem: (k: string, v: string) => {
          localMap.set(k, v);
        },
        removeItem: (k: string) => {
          localMap.delete(k);
        },
      },
      CinemaStateBridge: {
        getItem: (k: string) => nativeStore.get(k) ?? null,
        setItem: (k: string, v: string) => {
          nativeStore.set(k, v);
        },
        removeItem: (k: string) => {
          nativeStore.delete(k);
        },
      },
    };

    try {
      expect(hydratePersistentUserState()).toBe(2);
      expect(localMap.get('cinema_audio_lang_v1')).toBe('hi');
      expect(readPersistentState('cinema_guest_watchlist_v1')).toContain('m1');

      writePersistentState('cinema_subtitle_lang_v1', 'es');
      expect(localMap.get('cinema_subtitle_lang_v1')).toBe('es');
      expect(nativeStore.get('cinema_subtitle_lang_v1')).toBe('es');

      const now = Date.parse('2026-12-04T12:00:00.000Z');
      expect(isCatalogCacheStale('2026-12-04T11:30:00.000Z', SIX_HOURS_MS, now)).toBe(false);
      expect(isCatalogCacheStale('2026-12-04T05:00:00.000Z', SIX_HOURS_MS, now)).toBe(true);
      expect(isCatalogCacheStale(null, SIX_HOURS_MS, now)).toBe(true);
    } finally {
      if (prevWindow === undefined) {
        delete (globalThis as unknown as { window?: unknown }).window;
      } else {
        (globalThis as unknown as { window: unknown }).window = prevWindow;
      }
    }
  });

  it('auto-scrapes and adds new movies and multi-season series in standalone mode without AI', async () => {
    const prevFetch = globalThis.fetch;
    globalThis.fetch = (async (input: string | URL | Request) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
      if (url.includes('archive.org/advancedsearch.php') && url.includes('feature_films')) {
        return new Response(
          JSON.stringify({
            response: {
              docs: [
                {
                  identifier: 'auto_movie_test_2025',
                  title: 'Solaris Horizon (2025)',
                  year: 2025,
                  description: 'Independent open-license sci-fi feature film.',
                  language: 'en',
                },
              ],
            },
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } },
        );
      }
      if (url.includes('archive.org/advancedsearch.php') && url.includes('classic_tv')) {
        return new Response(
          JSON.stringify({
            response: {
              docs: [
                {
                  identifier: 'auto_series_test_2025',
                  title: 'Orbit Watch Complete Series',
                  year: 2024,
                  description: 'Open anthology sci-fi series.',
                  language: 'en',
                },
              ],
            },
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } },
        );
      }
      if (url.includes('archive.org/metadata/auto_movie_test_2025/files')) {
        return new Response(
          JSON.stringify({
            result: [{ name: 'solaris_horizon_1080p.mp4', size: '45000000', length: '5400' }],
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } },
        );
      }
      if (url.includes('archive.org/metadata/auto_series_test_2025/files')) {
        return new Response(
          JSON.stringify({
            result: [
              { name: 'Orbit_S01E01_Pilot.mp4', size: '25000000', length: '1800' },
              { name: 'Orbit_S01E02_Signal.mp4', size: '24000000', length: '1750' },
              { name: 'Orbit_S02E01_Return.mp4', size: '26000000', length: '1820' },
            ],
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } },
        );
      }
      return new Response(JSON.stringify({}), { status: 200, headers: { 'Content-Type': 'application/json' } });
    }) as typeof fetch;

    try {
      const result = await scrapeStandaloneCatalog(undefined, 1, undefined, undefined, { forceLive: true });
      const addedMovie = result.movies.find((m) => m.id === 'ia-movie:auto_movie_test_2025');
      const addedSeries = result.series.find((s) => s.id === 'ia-series:auto_series_test_2025');
      expect(addedMovie).toBeTruthy();
      expect(addedMovie?.releaseYear).toBe(2025);
      expect(addedSeries).toBeTruthy();
      expect(addedSeries?.seasons.length).toBe(2);
      expect(addedSeries?.seasons[0].episodes.length).toBe(2);
      expect(addedSeries?.seasons[1].episodes[0].id).toBe('ia-series:auto_series_test_2025:s2ep1');

      const movieAuth = await authorizeStandalonePlaybackAsync('movie', 'ia-movie:auto_movie_test_2025');
      expect(movieAuth?.streamUrl).toContain('auto_movie_test_2025/solaris_horizon_1080p.mp4');

      const epAuth = await authorizeStandalonePlaybackAsync('episode', 'ia-series:auto_series_test_2025:s2ep1');
      expect(epAuth?.streamUrl).toContain('auto_series_test_2025/Orbit_S02E01_Return.mp4');
    } finally {
      globalThis.fetch = prevFetch;
    }
  });

  it('persists newly scraped movies and series deterministically into SQLite without duplicates', () => {
    const db = new CinemaDatabase(':memory:');
    try {
      const mInsertedFirst = db.upsertScrapedMovie({
        externalRef: 'ia-movie:unit_test_film',
        sourceSite: 'Internet Archive',
        title: 'Unit Test Feature Film',
        overview: 'Public-domain drama film.',
        releaseYear: 2024,
        runtimeMinutes: 95,
        language: 'hi',
        posterUrl: 'https://archive.org/services/img/unit_test_film',
        backdropUrl: 'https://archive.org/services/img/unit_test_film',
        rating: 7.8,
        genres: ['Drama'],
        streamUrl: 'https://archive.org/download/unit_test_film/film.mp4',
        format: 'mp4',
        qualityLabel: '1080p',
        fileSizeBytes: 50_000_000,
        durationSeconds: 5700,
        subtitleUrl: null,
        attributionText: 'Internet Archive',
      });
      const mInsertedDup = db.upsertScrapedMovie({
        externalRef: 'ia-movie:unit_test_film',
        sourceSite: 'Internet Archive',
        title: 'Unit Test Feature Film',
        overview: 'Duplicate entry.',
        releaseYear: 2024,
        runtimeMinutes: 95,
        language: 'hi',
        posterUrl: null,
        backdropUrl: null,
        rating: 7.8,
        genres: ['Drama'],
        streamUrl: 'https://archive.org/download/unit_test_film/film.mp4',
        format: 'mp4',
        qualityLabel: '1080p',
        fileSizeBytes: 50_000_000,
        durationSeconds: 5700,
        subtitleUrl: null,
        attributionText: 'Internet Archive',
      });
      expect(mInsertedFirst).toBe(true);
      expect(mInsertedDup).toBe(false);

      const sInsertedFirst = db.upsertScrapedSeries({
        externalRef: 'ia-series:unit_test_show',
        sourceSite: 'Internet Archive TV',
        title: 'Unit Test Anthology Series',
        overview: 'Multi-episode public domain series.',
        firstAirYear: 2023,
        language: 'en',
        posterUrl: 'https://archive.org/services/img/unit_test_show',
        backdropUrl: null,
        rating: 8.0,
        genres: ['Sci-Fi'],
        episodes: [
          {
            seasonNumber: 1,
            episodeNumber: 1,
            title: 'Episode 1',
            overview: 'First episode.',
            runtimeMinutes: 30,
            streamUrl: 'https://archive.org/download/unit_test_show/ep1.mp4',
            format: 'mp4',
            fileSizeBytes: 25_000_000,
            durationSeconds: 1800,
            stillUrl: null,
          },
          {
            seasonNumber: 1,
            episodeNumber: 2,
            title: 'Episode 2',
            overview: 'Second episode.',
            runtimeMinutes: 30,
            streamUrl: 'https://archive.org/download/unit_test_show/ep2.mp4',
            format: 'mp4',
            fileSizeBytes: 26_000_000,
            durationSeconds: 1800,
            stillUrl: null,
          },
          {
            seasonNumber: 1,
            episodeNumber: 3,
            title: 'Episode 3',
            overview: 'Third episode.',
            runtimeMinutes: 30,
            streamUrl: 'https://archive.org/download/unit_test_show/ep3.mp4',
            format: 'mp4',
            fileSizeBytes: 27_000_000,
            durationSeconds: 1800,
            stillUrl: null,
          },
        ],
      });
      expect(sInsertedFirst).toBe(true);
      expect(db.listMovies(false).some((m) => m.title === 'Unit Test Feature Film')).toBe(true);
      const foundSeries = db.listSeries(false).find((s) => s.title === 'Unit Test Anthology Series');
      expect(foundSeries?.seasons[0]?.episodes.length).toBe(3);
    } finally {
      db.close();
    }
  });

  it('enforces strict spoken English and Hindi filtering, rejects non-En/Hi audio/rips, and verifies 100% of SCRAPED_SEED', () => {
    expect(isEnglishOrHindiCompatible({ language: 'en' })).toBe(true);
    expect(isEnglishOrHindiCompatible({ language: 'hi' })).toBe(true);
    expect(isEnglishOrHindiCompatible({ language: 'hi', audioTracks: ['hi', 'en'] })).toBe(true);

    // Subtitles or partial foreign audio tracks must NEVER admit a non-English/non-Hindi spoken film
    expect(isEnglishOrHindiCompatible({ language: 'fr', subtitleLanguages: ['en'] })).toBe(false);
    expect(isEnglishOrHindiCompatible({ language: 'ta', audioTracks: ['ta', 'hi'] })).toBe(false);
    expect(isEnglishOrHindiCompatible({ language: 'ja', audioTracks: ['hi'] })).toBe(false);
    expect(isEnglishOrHindiCompatible({ language: 'fr', subtitleLanguages: ['de'] })).toBe(false);
    expect(isEnglishOrHindiCompatible({ language: 'ru' })).toBe(false);
    expect(isEnglishOrHindiCompatible({ language: 'tl' })).toBe(false);
    expect(isEnglishOrHindiCompatible({ language: 'id' })).toBe(false);

    // Reject multi-language pirate rips, foreign soft-subbed streams, and silent films
    expect(
      isEnglishOrHindiCompatible({
        language: 'hi',
        title: 'Pushpa (2024)',
        streamUrl: 'https://archive.org/download/pack/1TamilBlasters_Movie_Hindi_Tamil_Telugu.mkv',
      }),
    ).toBe(false);
    expect(
      isEnglishOrHindiCompatible({
        language: 'hi',
        title: '5MovieRulz Action Feature',
        overview: 'Hindi Tam Tel audio rip',
      }),
    ).toBe(false);
    expect(
      isEnglishOrHindiCompatible({
        language: 'en',
        title: 'Tokyo Drift Doc',
        overview: 'Japanese dialogue with english soft subbed track.',
      }),
    ).toBe(false);
    expect(
      isEnglishOrHindiCompatible({
        language: 'en',
        title: 'Silent Classic (1925)',
        overview: 'A classic silent film with english-handwritten intertitles.',
      }),
    ).toBe(false);

    // Preserve English versions with French subtitles and US remakes referencing original foreign films
    expect(extractExplicitMetadataLanguages('English version with French subtitles')).toEqual(['en']);
    expect(
      hasDisallowedForeignSpokenIndicators({
        metadataLanguage: 'en',
        title: 'The Flying Deuces (1939)',
        overview: 'Laurel and Hardy remake after purchasing rights to the 1931 French film Les Deux Garnements.',
      }),
    ).toBe(false);
    expect(
      isEnglishOrHindiCompatible({
        language: 'en',
        title: 'The Flying Deuces (1939)',
        overview: 'Laurel and Hardy remake after purchasing rights to the 1931 French film Les Deux Garnements.',
      }),
    ).toBe(true);

    expect(normalizeLanguageCode('UK English', 'en')).toBe('en');
    expect(normalizeLanguageCode('Indian Hindi', 'en')).toBe('hi');

    // Every bundled seed movie and series must speak genuine English or Hindi only
    expect(SCRAPED_SEED.movies.length).toBeGreaterThanOrEqual(230);
    expect(SCRAPED_SEED.series.length).toBeGreaterThanOrEqual(50);
    expect(SCRAPED_SEED.series.some((s) => s.externalRef === 'ia-series:mahabharat-by-sree-bishawjit-das-abir-ab')).toBe(false);
    for (const movie of SCRAPED_SEED.movies) {
      expect(isSafeHttpUrl(movie.streamUrl)).toBe(true);
      expect(isEnglishOrHindiCode(movie.language)).toBe(true);
      expect(
        isEnglishOrHindiCompatible({
          language: movie.language,
          audioTracks: movie.audioTracks,
          title: movie.title,
          overview: movie.overview,
          streamUrl: movie.streamUrl,
        }),
      ).toBe(true);
      for (const track of movie.audioTracks || []) {
        expect(isEnglishOrHindiCode(track)).toBe(true);
      }
      for (const alt of movie.alternateAssets || []) {
        for (const track of alt.audioTracks) {
          expect(isEnglishOrHindiCode(track)).toBe(true);
        }
      }
      for (const sub of movie.subtitles || []) {
        expect(isEnglishOrHindiCode(sub.languageCode)).toBe(true);
      }
    }
    for (const series of SCRAPED_SEED.series) {
      expect(isEnglishOrHindiCode(series.language)).toBe(true);
      expect(series.episodes.length).toBeGreaterThanOrEqual(3);
      expect(
        isEnglishOrHindiCompatible({
          language: series.language,
          title: series.title,
          overview: series.overview,
          streamUrl: series.episodes[0]?.streamUrl,
        }),
      ).toBe(true);
      for (const ep of series.episodes) {
        for (const track of ep.audioTracks || []) {
          expect(isEnglishOrHindiCode(track)).toBe(true);
        }
        for (const alt of ep.alternateAssets || []) {
          for (const track of alt.audioTracks) {
            expect(isEnglishOrHindiCode(track)).toBe(true);
          }
        }
        for (const sub of ep.subtitles || []) {
          expect(isEnglishOrHindiCode(sub.languageCode)).toBe(true);
        }
      }
    }

    const ranked = prioritizeEnglishAndHindiSubtitles([
      { languageCode: 'fr', label: 'French', url: 'https://cdn.example.org/fr.srt' },
      { languageCode: 'hi', label: 'Hindi', url: 'https://cdn.example.org/hi.vtt' },
      { languageCode: 'en', label: 'English', url: 'https://cdn.example.org/en.srt' },
      { languageCode: 'en', label: 'English', url: 'https://cdn.example.org/en.vtt' },
    ]);
    expect(ranked[0].languageCode).toBe('en');
    expect(ranked[0].url).toContain('.vtt');
    expect(ranked[2].languageCode).toBe('hi');

    expect(FIFTEEN_MINUTES_MS).toBe(15 * 60 * 1000);
    const now = Date.parse('2026-12-04T12:00:00.000Z');
    expect(isCatalogCacheStale('2026-12-04T11:50:00.000Z', FIFTEEN_MINUTES_MS, now)).toBe(false);
    expect(isCatalogCacheStale('2026-12-04T11:44:00.000Z', FIFTEEN_MINUTES_MS, now)).toBe(true);
  });

  it('auto-downloads newer GitHub APKs and prompts install only when verified ready', () => {
    const baseCheck = {
      currentVersionName: '1.0.28',
      currentVersionCode: 28,
      latestVersion: '1.0.29',
      updateAvailable: true,
      releaseNotes: 'Auto update test',
      releaseUrl: 'https://github.com/sdxbyte/Cinema/releases/tag/v1.0.29',
      apkDownloadUrl: 'https://github.com/sdxbyte/Cinema/releases/download/v1.0.29/cinema-universal.apk',
      apkSizeBytes: 25_000_000,
    };

    expect(
      evaluateAutoUpdateAction(baseCheck, { status: 'idle', bytesDownloaded: 0, totalBytes: 0, percent: 0 }),
    ).toBe('start_download');

    expect(
      evaluateAutoUpdateAction(baseCheck, {
        status: 'downloading',
        bytesDownloaded: 5_000_000,
        totalBytes: 25_000_000,
        percent: 20,
      }),
    ).toBe('poll_progress');

    expect(
      evaluateAutoUpdateAction(baseCheck, {
        status: 'ready',
        bytesDownloaded: 25_000_000,
        totalBytes: 25_000_000,
        percent: 100,
        readyVersion: '1.0.29',
      }),
    ).toBe('prompt_install');

    // Supersedes older cached ready APK if an even newer GitHub release arrives
    expect(
      evaluateAutoUpdateAction(
        { ...baseCheck, latestVersion: '1.0.30' },
        {
          status: 'ready',
          bytesDownloaded: 25_000_000,
          totalBytes: 25_000_000,
          percent: 100,
          readyVersion: '1.0.29',
        },
      ),
    ).toBe('start_download');

    // Respects session dismissal until next release or next launch
    expect(
      evaluateAutoUpdateAction(
        baseCheck,
        {
          status: 'ready',
          bytesDownloaded: 25_000_000,
          totalBytes: 25_000_000,
          percent: 100,
          readyVersion: '1.0.29',
        },
        '1.0.29',
      ),
    ).toBe('none');

    // Prefers ~2MB OTA web bundle + in-place reload without APK download when native code didn't change
    const otaCheck = {
      ...baseCheck,
      latestVersion: '1.0.31',
      updateKind: 'ota_web' as const,
      webBundleDownloadUrl: 'https://github.com/sdxbyte/Cinema/releases/download/v1.0.31/cinema-web-bundle.zip',
      webBundleSizeBytes: 2_100_000,
    };
    expect(
      evaluateAutoUpdateAction(otaCheck, {
        status: 'idle',
        bytesDownloaded: 0,
        totalBytes: 0,
        percent: 0,
      }),
    ).toBe('start_ota_download');

    expect(
      evaluateAutoUpdateAction(otaCheck, {
        status: 'ota_ready',
        bytesDownloaded: 2_100_000,
        totalBytes: 2_100_000,
        percent: 100,
        readyVersion: '1.0.31',
        updateKind: 'ota_web',
      }),
    ).toBe('apply_ota_reload');

    // Supersedes older staged OTA bundle when a newer version is available
    expect(
      evaluateAutoUpdateAction(
        { ...otaCheck, latestVersion: '1.0.32' },
        {
          status: 'ota_ready',
          bytesDownloaded: 2_100_000,
          totalBytes: 2_100_000,
          percent: 100,
          readyVersion: '1.0.31',
          updateKind: 'ota_web',
        },
      ),
    ).toBe('start_ota_download');

    // Allows retry when an earlier APK download failed
    expect(
      evaluateAutoUpdateAction(baseCheck, {
        status: 'failed',
        bytesDownloaded: 0,
        totalBytes: 25_000_000,
        percent: 0,
        errorMessage: 'Network reset',
      }),
    ).toBe('start_download');
  });

  it('generates Vercel share links with clean directories and parses directory routes', () => {
    expect(getPublicShareOrigin({ currentOrigin: 'https://localhost', native: true })).toBe(
      DEFAULT_PUBLIC_WEB_URL,
    );
    expect(getPublicShareOrigin({ currentOrigin: 'http://localhost:3000', native: false })).toBe(
      DEFAULT_PUBLIC_WEB_URL,
    );
    expect(getPublicShareOrigin({ currentOrigin: 'capacitor://localhost', native: true })).toBe(
      DEFAULT_PUBLIC_WEB_URL,
    );
    expect(
      getPublicShareOrigin({ currentOrigin: 'https://cinema-black-zeta.vercel.app', native: false }),
    ).toBe('https://cinema-black-zeta.vercel.app');

    expect(
      buildContentShareUrl('movie', 'ia-movie:charade_1963', {
        currentOrigin: 'https://localhost',
        native: true,
      }),
    ).toBe('https://cinema-black-zeta.vercel.app/movies/ia-movie%3Acharade_1963');

    expect(
      buildRecommendationShareUrl('REC123', 'series', 'ia-series:show_1', {
        currentOrigin: 'https://localhost',
        native: true,
      }),
    ).toBe('https://cinema-black-zeta.vercel.app/share/REC123?watch=series%3Aia-series%3Ashow_1');

    expect(
      getDirectoryPathForState({ activeTab: 'movies', selectedMovieId: 'm-123' }),
    ).toBe('/movies/m-123');
    expect(getDirectoryPathForState({ activeTab: 'downloads' })).toBe('/downloads');
    expect(getDirectoryPathForState({ activeTab: 'home' })).toBe('/');

    expect(parseCinemaRoute('/movies/ia-movie%3Acharade_1963', '')).toEqual({
      tab: 'movies',
      watch: { contentType: 'movie', contentId: 'ia-movie:charade_1963' },
      recCode: undefined,
    });
    expect(parseCinemaRoute('/share/REC123', '?watch=series%3Ashow_1')).toEqual({
      tab: undefined,
      watch: { contentType: 'series', contentId: 'show_1' },
      recCode: 'REC123',
    });
    expect(parseCinemaRoute('/downloads', '')).toEqual({
      tab: 'downloads',
      watch: undefined,
      recCode: undefined,
    });
  });

  it('normalizes 1-digit hour and MM:SS SRT cues, matches episode-scoped Archive variants, and enriches standalone dubbed streams', async () => {
    const shortSrt = [
      '1',
      '0:01:02,500 --> 0:01:05,750',
      'One-digit hour line',
      '',
      '2',
      '02:10,250 --> 02:13,500',
      'Minute-second line',
    ].join('\n');
    const vtt = srtToVtt(shortSrt);
    expect(vtt).toContain('00:01:02.500 --> 00:01:05.750');
    expect(vtt).toContain('00:02:10.250 --> 00:02:13.500');
    expect(parseVttCues(vtt)).toHaveLength(2);

    // Prevent Episode 8 from attaching Episode 34 MKV while preserving dubbed variants for the same movie
    const epMatched = matchArchiveVideoVariants(
      [
        { name: 'Sonic Boom 08.mp4', size: '180000000', length: '660', height: '720' },
        { name: 'Sonic Boom 08.mkv', size: '350000000', length: '660', height: '1080' },
        { name: 'Sonic Boom 34.mkv', size: '360000000', length: '660', height: '1080' },
      ],
      'sonic_boom_pack',
      'en',
      'Sonic Boom 08.mp4',
      'Sonic Boom Dual Audio Hindi English',
    );
    expect(epMatched.variants.map((v) => v.name)).toEqual(['Sonic Boom 08.mp4', 'Sonic Boom 08.mkv']);

    const dubbedMovie = matchArchiveVideoVariants(
      [
        { name: 'Feature_English_720p.mp4', size: '700000000', length: '5400', height: '720' },
        { name: 'Feature_Hindi_Dubbed_1080p.mp4', size: '950000000', length: '5400', height: '1080' },
      ],
      'dubbed_feature_pack',
      'en',
      'Feature_English_720p.mp4',
      'Feature Film Hindi Dubbed and English',
    );
    expect(dubbedMovie.variants).toHaveLength(2);
    expect(dubbedMovie.variants.find((v) => v.name.includes('Hindi'))?.audioTracks).toEqual(['hi']);
    expect(dubbedMovie.variants.find((v) => v.name.includes('English'))?.audioTracks).toEqual(['en']);

    const prevFetch = globalThis.fetch;
    globalThis.fetch = (async (input: string | URL | Request) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
      if (url.includes('archive.org/advancedsearch.php') && url.includes('feature_films')) {
        return new Response(
          JSON.stringify({
            response: {
              docs: [
                {
                  identifier: 'dubbed_unit_film_2025',
                  title: 'Crimson Harbor (2025)',
                  year: 2025,
                  description: 'Available in English and Hindi Dubbed editions.',
                  language: 'en',
                },
              ],
            },
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } },
        );
      }
      if (url.includes('archive.org/metadata/dubbed_unit_film_2025/files')) {
        return new Response(
          JSON.stringify({
            result: [
              { name: 'Crimson_Harbor_English_720p.mp4', size: '700000000', length: '5400', height: '720' },
              { name: 'Crimson_Harbor_Hindi_Dubbed_1080p.mp4', size: '920000000', length: '5400', height: '1080' },
              { name: 'Crimson_Harbor_Hindi.srt', size: '45000' },
              { name: 'Crimson_Harbor_English.vtt', size: '42000' },
            ],
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } },
        );
      }
      return new Response(JSON.stringify({}), { status: 200, headers: { 'Content-Type': 'application/json' } });
    }) as typeof fetch;

    try {
      await scrapeStandaloneCatalog(undefined, 1, undefined, undefined, { forceLive: true });
      const hiAuth = await authorizeStandalonePlaybackAsync('movie', 'ia-movie:dubbed_unit_film_2025', {
        preferredAudioLanguage: 'hi',
        forceRefresh: true,
      });
      expect(hiAuth?.streamUrl).toContain('Crimson_Harbor_Hindi_Dubbed_1080p.mp4');
      expect(hiAuth?.audioTracks).toEqual(['hi']);
      expect(hiAuth?.availableStreams?.length).toBeGreaterThanOrEqual(2);
      expect(hiAuth?.subtitles.some((s) => s.languageCode === 'hi')).toBe(true);

      const enAuth = await authorizeStandalonePlaybackAsync('movie', 'ia-movie:dubbed_unit_film_2025', {
        preferredAudioLanguage: 'en',
      });
      expect(enAuth?.streamUrl).toContain('Crimson_Harbor_English_720p.mp4');
    } finally {
      globalThis.fetch = prevFetch;
    }
  });

  it('prevents subtitle tags from polluting audio detection, resolves English_HI correctly, preserves single-movie subtitles, and prioritizes fast downloads', () => {
    expect(parseAudioLanguagesFromText('Cinema Classic (English Subtitles).mp4', 'hi')).toEqual(['hi']);
    expect(parseAudioLanguagesFromText('Classic.1080pHindiDub.mp4', 'en')).toEqual(['hi']);

    expect(detectSubtitleLanguage('Movie_English_HI.srt').languageCode).toBe('en');
    expect(detectSubtitleLanguage('Movie.hin.vtt').languageCode).toBe('hi');

    const singleMovieSubs = extractArchiveSubtitleTracks(
      [
        { name: 'Feature_Film_720p.mp4' },
        { name: 'Hindi.srt' },
        { name: 'English.vtt' },
      ],
      'single_movie_sub_pack',
      'en',
      'Feature_Film_720p.mp4',
    );
    expect(singleMovieSubs.map((s) => s.languageCode)).toEqual(['en', 'hi']);

    const epSubs = extractArchiveSubtitleTracks(
      [
        { name: 'Series_Ep01.mp4' },
        { name: 'Series_Ep02.mp4' },
        { name: 'Series_Ep03.mp4' },
        { name: 'Series_Ep02.en.srt' },
      ],
      'series_ep_isolation',
      'en',
      'Series_Ep01.mp4',
    );
    expect(epSubs).toEqual([]);

    const splitVariants = matchArchiveVideoVariants(
      [
        { name: 'Horizon_English_720p.mp4', size: '720000000', length: '5400', height: '720' },
        { name: 'Horizon_Hindi_English_DualAudio_1080p.mkv', size: '2400000000', length: '5400', height: '1080' },
      ],
      'horizon_dual',
      'en',
      'Horizon_English_720p.mp4',
      'Horizon Dual Audio Hindi English',
    );
    const enVar = splitVariants.variants.find((v) => v.name.includes('English_720p'));
    expect(enVar?.audioTracks).toEqual(['en']);

    const adapters = new Map([
      [
        'a-pd',
        {
          id: 'a-pd',
          name: 'Open',
          adapterType: 'public_domain' as const,
          baseUrl: 'https://archive.org',
          isEnabled: true,
          priority: 1,
          healthStatus: 'healthy' as const,
          lastSyncAt: null,
          lastError: null,
        },
      ],
    ]);
    const dlSources = [
      {
        id: 's-dl',
        adapterId: 'a-pd',
        contentType: 'movie' as const,
        contentId: 'm-dl',
        externalRef: null,
        priority: 1,
        healthStatus: 'healthy' as const,
        lastCheckedAt: null,
        lastError: null,
        rights: {
          id: 'r-dl',
          sourceId: 's-dl',
          licenseType: 'public_domain' as const,
          streamAllowed: true,
          downloadAllowed: true,
          allowedRegions: ['GLOBAL'],
          expiresAt: null,
          attributionText: null,
        },
        assets: [
          {
            id: 'as-mkv-huge',
            sourceId: 's-dl',
            storageKeyOrUrl: 'https://archive.org/download/sample/film.mkv',
            format: 'mkv' as const,
            qualityLabel: 'Multi-Audio MKV · 1080p',
            fileSizeBytes: 3_200_000_000,
            durationSeconds: 5400,
            isDrmProtected: false,
            checksumSha256: null,
            audioTracks: ['hi', 'en'],
          },
          {
            id: 'as-mp4-720',
            sourceId: 's-dl',
            storageKeyOrUrl: 'https://archive.org/download/sample/film_hi_720p.mp4',
            format: 'mp4' as const,
            qualityLabel: 'Hindi · 720p',
            fileSizeBytes: 850_000_000,
            durationSeconds: 5400,
            isDrmProtected: false,
            checksumSha256: null,
            audioTracks: ['hi'],
          },
        ],
      },
    ];
    const autoDl = selectAuthorizedSource(dlSources, adapters, 'download', 'auto');
    expect(autoDl.ok).toBe(true);
    expect(autoDl.selected?.asset.id).toBe('as-mp4-720');
    const loose720 = selectAuthorizedSource(dlSources, adapters, 'download', '720p');
    expect(loose720.selected?.asset.id).toBe('as-mp4-720');
  });

  it('decouples Pixel resolution from Audio language selection like Netflix and prunes invalid non-En/Hi or non-feature items', () => {
    expect(extractPixelHeight('Hindi · 1080p', 'https://cdn.example.org/film_1080p.mp4')).toBe(1080);
    expect(extractPixelHeight('4K', '')).toBe(2160);
    expect(formatPixelTierLabel(1080)).toBe('1080p Full HD');
    expect(formatPixelTierLabel(480)).toBe('480p SD');
    expect(parseQualityPreferenceToHeight('auto')).toBe(-1);
    expect(parseQualityPreferenceToHeight('720p')).toBe(720);

    const variants = [
      {
        streamUrl: 'https://cdn.example.org/movie_en_1080p.mp4',
        format: 'mp4',
        qualityLabel: 'English · 1080p',
        fileSizeBytes: 1_500_000_000,
        audioTracks: ['en'],
      },
      {
        streamUrl: 'https://cdn.example.org/movie_en_480p.mp4',
        format: 'mp4',
        qualityLabel: 'English · 480p',
        fileSizeBytes: 450_000_000,
        audioTracks: ['en'],
      },
      {
        streamUrl: 'https://cdn.example.org/movie_hi_1080p.mp4',
        format: 'mp4',
        qualityLabel: 'Hindi · 1080p',
        fileSizeBytes: 1_600_000_000,
        audioTracks: ['hi'],
      },
      {
        streamUrl: 'https://cdn.example.org/movie_hi_480p.mp4',
        format: 'mp4',
        qualityLabel: 'Hindi · 480p',
        fileSizeBytes: 480_000_000,
        audioTracks: ['hi'],
      },
    ];

    // Changing Pixels preserves Hindi audio
    const hi1080 = selectBestStreamForAudioAndPixels(variants, 'hi', 1080);
    const hi480 = selectBestStreamForAudioAndPixels(variants, 'hi', 480);
    expect(hi1080?.streamUrl).toContain('movie_hi_1080p.mp4');
    expect(hi1080?.audioTracks).toEqual(['hi']);
    expect(hi480?.streamUrl).toContain('movie_hi_480p.mp4');
    expect(hi480?.audioTracks).toEqual(['hi']);

    // Switching Audio to English preserves 480p Pixel tier
    const en480 = selectBestStreamForAudioAndPixels(variants, 'en', 480);
    expect(en480?.streamUrl).toContain('movie_en_480p.mp4');
    expect(en480?.audioTracks).toEqual(['en']);

    // SQLite strict catalog pruning removes non-En/Hi & short/ISO records while keeping valid En/Hi features
    const db = new CinemaDatabase(':memory:');
    try {
      const actorId = db.getOrCreateGuestUserId();
      const badLang = db.createMovie(actorId, {
        title: 'Foreign Only Film',
        overview: 'No English or Hindi anywhere.',
        releaseYear: 2022,
        runtimeMinutes: 105,
        language: 'tl',
        isTestFixture: false,
      });
      const badShort = db.createMovie(actorId, {
        title: 'Quick 10m Clip',
        overview: 'Too short to be feature film.',
        releaseYear: 2024,
        runtimeMinutes: 10,
        language: 'en',
        isTestFixture: false,
      });

      const pruned = db.pruneInvalidCatalog();
      expect(pruned.removedMovies).toBeGreaterThanOrEqual(2);
      const remainingIds = new Set(db.listMovies(false).map((m) => m.id));
      expect(remainingIds.has(badLang.id)).toBe(false);
      expect(remainingIds.has(badShort.id)).toBe(false);
      // Haider (Hindi feature) remains
      expect(db.listMovies(false).some((m) => /Haider/i.test(m.title))).toBe(true);

      // Watch progress removal clears Continue Watching entry cleanly
      db.syncWatchProgress({
        userId: actorId,
        contentType: 'movie',
        contentId: 'movie-remove-test',
        positionSeconds: 420,
        durationSeconds: 3600,
        completed: false,
        lastPlaybackAt: new Date().toISOString(),
      });
      expect(db.getUserWatchProgress(actorId).some((p) => p.contentId === 'movie-remove-test')).toBe(true);
      expect(db.removeWatchProgress(actorId, 'movie', 'movie-remove-test')).toBe(true);
      expect(db.getUserWatchProgress(actorId).some((p) => p.contentId === 'movie-remove-test')).toBe(false);
    } finally {
      db.close();
    }
  });

  it('scopes guest library keys per household profile and enforces Kids Mode safety filters', () => {
    expect(getScopedGuestKey('cinema_guest_watchlist_v1', 'primary')).toBe('cinema_guest_watchlist_v1');
    expect(getScopedGuestKey('cinema_guest_watchlist_v1', 'kids')).toBe('cinema_guest_watchlist_v1__kids');

    expect(
      isKidsSafeMovie({
        title: 'Jungle Adventure',
        overview: 'Family animated expedition.',
        genres: ['Animation', 'Family'],
      }),
    ).toBe(true);
    expect(
      isKidsSafeMovie({
        title: 'Midnight Slasher',
        overview: 'A brutal serial killer stalks the city.',
        genres: ['Horror', 'Thriller'],
      }),
    ).toBe(false);
    expect(
      isKidsSafeSeries({
        title: 'Space Explorers',
        overview: 'Fun science adventure for everyone.',
        genres: ['Sci-Fi', 'Adventure'],
      }),
    ).toBe(true);

    const localMap = new Map<string, string>();
    const prevWindow = (globalThis as unknown as { window?: unknown }).window;
    (globalThis as unknown as { window: unknown }).window = {
      localStorage: {
        getItem: (k: string) => localMap.get(k) ?? null,
        setItem: (k: string, v: string) => localMap.set(k, v),
        removeItem: (k: string) => localMap.delete(k),
      },
    };
    try {
      const created = createHouseholdProfile('Aarav', false);
      expect(created.created.id).toBe('aarav');
      expect(created.profiles.some((p) => p.name === 'Aarav')).toBe(true);
    } finally {
      if (prevWindow === undefined) {
        delete (globalThis as unknown as { window?: unknown }).window;
      } else {
        (globalThis as unknown as { window: unknown }).window = prevWindow;
      }
    }
  });

  it('scrapes WikiFlix Wikimedia Commons (property 10), Wikimedia Commons Series, and Cinemata Series in standalone mode', async () => {
    const prevFetch = globalThis.fetch;
    globalThis.fetch = (async (input: string | URL | Request) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
      if (url.includes('wikiflix.toolforge.org/api.php?action=get_section')) {
        return new Response(
          JSON.stringify({
            data: {
              entries: [
                {
                  q: '999001',
                  title: 'Starlight Mystery',
                  year: 1951,
                  minutes: 72,
                  files: [{ property: 10, key: 'Starlight_Mystery_1951.webm' }],
                  image: 'Starlight_Poster.jpg',
                },
                {
                  q: '999002',
                  title: 'Tamil Foreign Clip',
                  year: 1960,
                  minutes: 80,
                  files: [{ property: 10, key: 'Foreign_Film.webm' }],
                },
              ],
            },
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } },
        );
      }
      if (url.includes('commons.wikimedia.org/w/api.php') && url.includes('Starlight_Mystery_1951')) {
        return new Response(
          JSON.stringify({
            query: {
              pages: {
                '101': {
                  title: 'File:Starlight_Mystery_1951.webm',
                  videoinfo: [{ url: 'https://upload.wikimedia.org/wikipedia/commons/a/ab/Starlight_Mystery_1951.webm', duration: 4320, size: 120000000 }],
                },
              },
            },
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } },
        );
      }
      if (url.includes('commons.wikimedia.org/w/api.php') && url.includes('Foreign_Film')) {
        return new Response(
          JSON.stringify({
            query: {
              pages: {
                '109': {
                  title: 'File:Foreign_Film.webm',
                  videoinfo: [{ url: 'https://upload.wikimedia.org/wikipedia/commons/a/ab/Tamil_Foreign_Film.webm', duration: 4800, size: 120000000 }],
                },
              },
            },
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } },
        );
      }
      if (url.includes('commons.wikimedia.org/w/api.php')) {
        return new Response(
          JSON.stringify({
            query: {
              pages: {
                '201': {
                  title: 'File:Betty_Boop_Ep1.webm',
                  videoinfo: [{ url: 'https://upload.wikimedia.org/wikipedia/commons/b/bc/Betty_Boop_Ep1.webm', duration: 420, size: 15000000 }],
                },
                '202': {
                  title: 'File:Betty_Boop_Ep2.webm',
                  videoinfo: [{ url: 'https://upload.wikimedia.org/wikipedia/commons/b/bc/Betty_Boop_Ep2.webm', duration: 430, size: 16000000 }],
                },
                '203': {
                  title: 'File:Betty_Boop_Ep3.webm',
                  videoinfo: [{ url: 'https://upload.wikimedia.org/wikipedia/commons/b/bc/Betty_Boop_Ep3.webm', duration: 440, size: 17000000 }],
                },
              },
            },
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } },
        );
      }
      if (url.includes('cinemata.org/api/v1/playlists?')) {
        return new Response(
          JSON.stringify({
            results: [
              {
                uid: 'cm-unit-pl',
                title: 'Open Documentary Series',
                description: 'English investigative documentary episodes.',
                media_count: 3,
                api_url: '/api/v1/playlists/cm-unit-pl',
                add_date: '2025-02-10T00:00:00Z',
              },
            ],
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } },
        );
      }
      if (url.includes('cinemata.org/api/v1/playlists/cm-unit-pl')) {
        return new Response(
          JSON.stringify({
            playlist_media: [
              { friendly_token: 'ep_tk_1', title: 'Part 1: Origins', duration: 600 },
              { friendly_token: 'ep_tk_2', title: 'Part 2: Horizon', duration: 620 },
              { friendly_token: 'ep_tk_3', title: 'Part 3: Future', duration: 640 },
            ],
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } },
        );
      }
      if (url.includes('cinemata.org/api/v1/media/ep_tk_')) {
        const tok = url.split('/').pop();
        return new Response(
          JSON.stringify({
            media_language: 'en',
            duration: 620,
            encodings_info: {
              '720': { h264: { url: `https://cinemata.org/media/encoded/${tok}_720.mp4` } },
            },
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } },
        );
      }
      return new Response(JSON.stringify({}), { status: 200, headers: { 'Content-Type': 'application/json' } });
    }) as typeof fetch;

    try {
      const res = await scrapeStandaloneCatalog(undefined, 1, 'en', undefined, { forceLive: true });
      expect(res.movies.some((m) => m.id === 'wikiflix:Q999001')).toBe(true);
      expect(res.movies.some((m) => m.id === 'wikiflix:Q999002')).toBe(false);
      expect(res.series.some((s) => s.id.startsWith('commons-series:'))).toBe(true);
      expect(res.series.some((s) => s.id === 'cinemata-series:cm-unit-pl')).toBe(true);
    } finally {
      globalThis.fetch = prevFetch;
    }
  });

  it('recognizes staged APK and OTA versions including generic "latest" fallback cleanly', () => {
    expect(isStagedVersionReady(null, '1.0.40')).toBe(true);
    expect(isStagedVersionReady(undefined, '1.0.40')).toBe(true);
    expect(isStagedVersionReady('latest', '1.0.40')).toBe(true);
    expect(isStagedVersionReady('1.0.40', '1.0.40')).toBe(true);
    expect(isStagedVersionReady('v1.0.41', '1.0.40')).toBe(true);
    expect(isStagedVersionReady('1.0.39', '1.0.40')).toBe(false);

    const check = {
      currentVersionName: '1.0.38',
      currentVersionCode: 38,
      latestVersion: '1.0.40',
      updateAvailable: true,
      updateKind: 'apk' as const,
      releaseNotes: '',
      releaseUrl: 'https://github.com/sdxbyte/Cinema/releases/latest',
      apkDownloadUrl: 'https://github.com/sdxbyte/Cinema/releases/download/v1.0.40/cinema-universal.apk',
      apkSizeBytes: 14_000_000,
    };

    expect(
      evaluateAutoUpdateAction(check, {
        status: 'ready',
        bytesDownloaded: 14_000_000,
        totalBytes: 14_000_000,
        percent: 100,
        readyVersion: 'latest',
        updateKind: 'apk',
      }),
    ).toBe('prompt_install');

    expect(
      evaluateAutoUpdateAction(
        check,
        {
          status: 'ready',
          bytesDownloaded: 14_000_000,
          totalBytes: 14_000_000,
          percent: 100,
          readyVersion: '1.0.40',
          updateKind: 'apk',
        },
        '1.0.40',
      ),
    ).toBe('none');
  });
});
