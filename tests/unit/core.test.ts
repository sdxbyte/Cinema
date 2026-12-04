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
  languageCodesMatch,
  normalizeLanguageCode,
  parseAudioLanguagesFromText,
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
import { findActiveCues, parseVttCues } from '../../src/lib/subtitle-cues.ts';
import type { MediaSource, SourceAdapterConfig } from '../../packages/shared/src/types.ts';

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
