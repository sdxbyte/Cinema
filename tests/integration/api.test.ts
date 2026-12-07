import type { AddressInfo } from 'node:net';
import type { Server } from 'node:http';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { CinemaDatabase } from '../../packages/database/src/sqlite-store.ts';
import { createCinemaApp } from '../../server/app.ts';

describe('CINEMA API Integration Suite', () => {
  let db: CinemaDatabase;
  let server: Server;
  let baseUrl: string;
  let adminToken: string;
  let memberToken: string;

  beforeAll(async () => {
    db = new CinemaDatabase(':memory:');
    const app = createCinemaApp(db);
    await new Promise<void>((resolve) => {
      server = app.listen(0, '127.0.0.1', () => {
        const addr = server.address() as AddressInfo;
        baseUrl = `http://127.0.0.1:${addr.port}`;
        resolve();
      });
    });
  });

  afterAll(async () => {
    await new Promise<void>((resolve) => server.close(() => resolve()));
    db.close();
  });

  it('authenticates permanent admin s.adhikari / admin on fresh DB and supports simple member registration', async () => {
    const adminLogin = await fetch(`${baseUrl}/api/auth/login`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ identifier: 's.adhikari', password: 'admin' }),
    });
    expect(adminLogin.status).toBe(200);
    const adminJson = await adminLogin.json();
    adminToken = adminJson.token;
    expect(adminJson.profile.role).toBe('admin');
    expect(adminJson.profile.displayName).toBe('s.adhikari');

    // Simple optional member self-registration
    const regResp = await fetch(`${baseUrl}/api/auth/register`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        username: 'ViewerOne',
        email: 'viewer1@example.com',
        password: 'ViewerPassword!123',
        role: 'admin', // Must be ignored — always created as 'member'
      }),
    });
    expect(regResp.status).toBe(201);
    const regJson = await regResp.json();
    memberToken = regJson.token;
    expect(regJson.profile.role).toBe('member');

    // Verify login works with username as well as email
    const loginResp = await fetch(`${baseUrl}/api/auth/login`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ email: 'ViewerOne', password: 'ViewerPassword!123' }),
    });
    expect(loginResp.status).toBe(200);
  });

  it('allows immediate unauthenticated browse & Range streaming and blocks metadata-only titles', async () => {
    const homeResp = await fetch(`${baseUrl}/api/catalog/home`);
    expect(homeResp.status).toBe(200);
    const homeJson = await homeResp.json();
    expect(homeJson.movies.length).toBeGreaterThan(0);

    const playResp = await fetch(`${baseUrl}/api/playback/authorize`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ contentType: 'movie', contentId: 'mov-tears-of-steel', action: 'stream' }),
    });
    expect(playResp.status).toBe(200);
    const authPayload = await playResp.json();
    expect(authPayload.streamUrl).toContain('/api/media-stream/');

    // Verify HTTP 206 Partial Content range streaming without requiring login
    const streamResp = await fetch(`${baseUrl}${authPayload.streamUrl}`, {
      headers: { Range: 'bytes=0-1023' },
    });
    expect(streamResp.status).toBe(206);
    expect(streamResp.headers.get('content-range')).toMatch(/^bytes 0-1023\//);

    // Verify metadata-only record is denied playback
    const metaResp = await fetch(`${baseUrl}/api/playback/authorize`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ contentType: 'movie', contentId: 'mov-metadata-only-example', action: 'stream' }),
    });
    expect(metaResp.status).toBe(403);
  });

  it('supports shareable recommendations, monotonic watch sync, and session revocation', async () => {
    const recResp = await fetch(`${baseUrl}/api/recommendations`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${memberToken}` },
      body: JSON.stringify({
        contentType: 'movie',
        contentId: 'mov-tears-of-steel',
        note: 'Great sci-fi short!',
      }),
    });
    expect(recResp.status).toBe(201);
    const { recommendation } = await recResp.json();
    expect(recommendation.shareCode).toBeTruthy();

    const lookupResp = await fetch(`${baseUrl}/api/recommendations/${recommendation.shareCode}`);
    expect(lookupResp.status).toBe(200);
    const lookupJson = await lookupResp.json();
    expect(lookupJson.recommendation.note).toBe('Great sci-fi short!');

    const newer = await fetch(`${baseUrl}/api/progress/sync`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${memberToken}` },
      body: JSON.stringify({
        contentType: 'movie',
        contentId: 'mov-tears-of-steel',
        positionSeconds: 4.5,
        durationSeconds: 6,
        lastPlaybackAt: '2026-11-28T10:00:00.000Z',
      }),
    }).then((r) => r.json());
    expect(newer.accepted).toBe(true);

    const stale = await fetch(`${baseUrl}/api/progress/sync`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${memberToken}` },
      body: JSON.stringify({
        contentType: 'movie',
        contentId: 'mov-tears-of-steel',
        positionSeconds: 1.0,
        durationSeconds: 6,
        lastPlaybackAt: '2026-11-28T09:00:00.000Z',
      }),
    }).then((r) => r.json());
    expect(stale.accepted).toBe(false);
    expect(stale.progress.positionSeconds).toBe(4.5);

    // Revoke all sessions -> memberToken immediately rejected on authenticated routes
    const revResp = await fetch(`${baseUrl}/api/auth/sessions/revoke-all`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${memberToken}` },
    });
    expect(revResp.status).toBe(200);

    const afterRevoke = await fetch(`${baseUrl}/api/auth/me`, {
      headers: { Authorization: `Bearer ${memberToken}` },
    });
    expect(afterRevoke.status).toBe(401);
  });

  it('supports backend admin series/season/episode management, subtitles, and rights expiry enforcement', async () => {
    const seriesRes = await fetch(`${baseUrl}/api/admin/series`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${adminToken}` },
      body: JSON.stringify({
        title: 'Archive Documentary',
        overview: 'Private test series created during integration suite.',
        firstAirYear: 2025,
        genres: ['Documentary'],
      }),
    });
    expect(seriesRes.status).toBe(201);
    const { series } = await seriesRes.json();

    const seasonRes = await fetch(`${baseUrl}/api/admin/series/${series.id}/seasons`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${adminToken}` },
      body: JSON.stringify({ seasonNumber: 1, title: 'Season 1' }),
    });
    expect(seasonRes.status).toBe(201);
    const { season } = await seasonRes.json();

    const epRes = await fetch(`${baseUrl}/api/admin/seasons/${season.id}/episodes`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${adminToken}` },
      body: JSON.stringify({
        episodeNumber: 1,
        title: 'Episode 1: Pilot',
        runtimeMinutes: 25,
        source: {
          adapterId: 'adapter-personal',
          licenseType: 'personal_owned',
          streamAllowed: true,
          downloadAllowed: true,
          storageKeyOrUrl: 'local://fixtures/media/sample-episode-1.mp4',
          format: 'mp4',
          qualityLabel: '1080p',
        },
      }),
    });
    expect(epRes.status).toBe(201);
    const { episode } = await epRes.json();

    const playEp = await fetch(`${baseUrl}/api/playback/authorize`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${adminToken}` },
      body: JSON.stringify({ contentType: 'episode', contentId: episode.id, action: 'stream' }),
    });
    expect(playEp.status).toBe(200);
    const epPayload = await playEp.json();
    const epStream = await fetch(`${baseUrl}${epPayload.streamUrl}`, { headers: { Range: 'bytes=0-255' } });
    expect(epStream.status).toBe(206);

    const expiredMovieRes = await fetch(`${baseUrl}/api/admin/movies`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${adminToken}` },
      body: JSON.stringify({
        title: 'Expired License Film',
        overview: 'Rights expired in the past.',
        releaseYear: 2024,
        source: {
          adapterId: 'adapter-licensed',
          licenseType: 'licensed',
          streamAllowed: true,
          downloadAllowed: false,
          storageKeyOrUrl: 'https://cdn.example.com/expired.mp4',
          format: 'mp4',
          qualityLabel: '1080p',
          expiresAt: '2020-01-01T00:00:00.000Z',
        },
      }),
    });
    expect(expiredMovieRes.status).toBe(201);
    const { movie: expiredMovie } = await expiredMovieRes.json();

    const deniedRes = await fetch(`${baseUrl}/api/playback/authorize`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${adminToken}` },
      body: JSON.stringify({ contentType: 'movie', contentId: expiredMovie.id, action: 'stream' }),
    });
    expect(deniedRes.status).toBe(403);

    const subRes = await fetch(`${baseUrl}/api/admin/subtitles`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${adminToken}` },
      body: JSON.stringify({
        contentType: 'movie',
        contentId: expiredMovie.id,
        languageCode: 'en',
        label: 'English',
        format: 'vtt',
        urlOrKey: 'local://fixtures/media/sample-en.vtt',
        isDefault: true,
      }),
    });
    expect(subRes.status).toBe(201);

    expect(
      (
        await fetch(`${baseUrl}/api/admin/series/${series.id}`, {
          method: 'DELETE',
          headers: { Authorization: `Bearer ${adminToken}` },
        })
      ).status,
    ).toBe(200);
    expect(
      (
        await fetch(`${baseUrl}/api/admin/movies/${expiredMovie.id}`, {
          method: 'DELETE',
          headers: { Authorization: `Bearer ${adminToken}` },
        })
      ).status,
    ).toBe(200);
  });

  it('serves verified Android App Links Digital Asset Links at /.well-known/assetlinks.json', async () => {
    const res = await fetch(`${baseUrl}/.well-known/assetlinks.json`);
    expect(res.status).toBe(200);
    expect(res.headers.get('content-type')).toContain('application/json');
    const payload = await res.json();
    expect(Array.isArray(payload)).toBe(true);
    const packages = payload.map((entry: { target?: { package_name?: string } }) => entry.target?.package_name);
    expect(packages).toContain('com.sdxbyte.cinema');
    expect(packages).toContain('com.sdxbyte.cinema.debug');
    expect(payload[0].relation).toContain('delegate_permission/common.handle_all_urls');
    expect(payload[0].target.sha256_cert_fingerprints.length).toBeGreaterThan(0);
  });

  it('selects matching dubbed audio variant and returns all availableStreams on /api/playback/authorize', async () => {
    const createRes = await fetch(`${baseUrl}/api/admin/movies`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${adminToken}` },
      body: JSON.stringify({
        title: 'Multi-Dub Integration Feature',
        overview: 'Feature with separate English and Hindi audio streams.',
        releaseYear: 2025,
        language: 'en',
        source: {
          adapterId: 'adapter-licensed',
          licenseType: 'licensed',
          streamAllowed: true,
          downloadAllowed: true,
          storageKeyOrUrl: 'local://fixtures/media/sample-feature.mp4',
          format: 'mp4',
          qualityLabel: 'English · 720p',
          audioTracks: ['en'],
        },
      }),
    });
    expect(createRes.status).toBe(201);
    const { movie } = await createRes.json();
    const sources = db.getSourcesForContent('movie', movie.id);
    expect(sources.length).toBeGreaterThan(0);

    const hindiAsset = db.addAssetToSourceIfMissing(sources[0].id, {
      storageKeyOrUrl: 'local://fixtures/media/sample-episode-1.mp4',
      format: 'mp4',
      qualityLabel: 'Hindi · 1080p',
      fileSizeBytes: 500_000_000,
      durationSeconds: 3600,
      audioTracks: ['hi'],
    });
    expect(hindiAsset).toBeTruthy();

    const hiAuthRes = await fetch(`${baseUrl}/api/playback/authorize`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${adminToken}` },
      body: JSON.stringify({
        contentType: 'movie',
        contentId: movie.id,
        preferredAudioLanguage: 'hi',
        action: 'stream',
      }),
    });
    expect(hiAuthRes.status).toBe(200);
    const hiAuth = await hiAuthRes.json();
    expect(hiAuth.assetId).toBe(hindiAsset!.id);
    expect(hiAuth.audioTracks).toEqual(['hi']);
    expect(hiAuth.availableStreams.length).toBe(2);

    const enAuthRes = await fetch(`${baseUrl}/api/playback/authorize`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${adminToken}` },
      body: JSON.stringify({
        contentType: 'movie',
        contentId: movie.id,
        preferredAudioLanguage: 'en',
        action: 'stream',
      }),
    });
    expect(enAuthRes.status).toBe(200);
    const enAuth = await enAuthRes.json();
    expect(enAuth.assetId).not.toBe(hindiAsset!.id);
    expect(enAuth.audioTracks).toEqual(['en']);

    const oversizedMkv = db.addAssetToSourceIfMissing(sources[0].id, {
      storageKeyOrUrl: 'https://archive.org/download/sample/multi-dub.mkv',
      format: 'mkv',
      qualityLabel: 'Multi-Audio MKV · 1080p',
      fileSizeBytes: 2_800_000_000,
      durationSeconds: 3600,
      audioTracks: ['hi', 'en'],
    });
    expect(oversizedMkv).toBeTruthy();

    const hiDlRes = await fetch(`${baseUrl}/api/playback/authorize`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${adminToken}` },
      body: JSON.stringify({
        contentType: 'movie',
        contentId: movie.id,
        preferredQuality: 'auto',
        preferredAudioLanguage: 'hi',
        action: 'download',
      }),
    });
    expect(hiDlRes.status).toBe(200);
    const hiDl = await hiDlRes.json();
    expect(hiDl.assetId).toBe(hindiAsset!.id);
    expect(hiDl.format).toBe('mp4');
    expect(hiDl.availableStreams.some((s: { format: string }) => s.format === 'mkv')).toBe(true);

    expect(
      (
        await fetch(`${baseUrl}/api/admin/movies/${movie.id}`, {
          method: 'DELETE',
          headers: { Authorization: `Bearer ${adminToken}` },
        })
      ).status,
    ).toBe(200);
  });
});
