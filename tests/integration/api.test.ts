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

  it('blocks public self-registration and supports one-time admin bootstrap', async () => {
    const regResp = await fetch(`${baseUrl}/api/auth/register`, { method: 'POST' });
    expect(regResp.status).toBe(403);

    const statusBefore = await fetch(`${baseUrl}/api/auth/bootstrap-status`).then((r) => r.json());
    expect(statusBefore.adminInitialized).toBe(false);

    const bootResp = await fetch(`${baseUrl}/api/auth/bootstrap-admin`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        email: 'admin@cinema.local',
        displayName: 'Lead Admin',
        password: 'AdminPassword!123',
      }),
    });
    expect(bootResp.status).toBe(201);
    const bootJson = await bootResp.json();
    adminToken = bootJson.token;
    expect(bootJson.profile.role).toBe('admin');

    // Verify login works with both email and displayName/username
    const usernameLogin = await fetch(`${baseUrl}/api/auth/login`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ email: 'Lead Admin', password: 'AdminPassword!123' }),
    });
    expect(usernameLogin.status).toBe(200);

    // Second bootstrap attempt must fail
    const secondBoot = await fetch(`${baseUrl}/api/auth/bootstrap-admin`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        email: 'attacker@cinema.local',
        displayName: 'Rogue',
        password: 'Password1234',
      }),
    });
    expect(secondBoot.status).toBe(409);
  });

  it('creates, validates, and redeems single-use invitations', async () => {
    const inviteResp = await fetch(`${baseUrl}/api/admin/invitations`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${adminToken}` },
      body: JSON.stringify({ label: 'Test Member', role: 'member', maxUses: 1, expiresInHours: 24 }),
    });
    expect(inviteResp.status).toBe(201);
    const { rawToken } = await inviteResp.json();

    const valResp = await fetch(`${baseUrl}/api/auth/invitations/validate`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ token: rawToken }),
    });
    expect(valResp.status).toBe(200);

    const redeemResp = await fetch(`${baseUrl}/api/auth/invitations/redeem`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        token: rawToken,
        email: 'member@cinema.local',
        displayName: 'Invited Member',
        password: 'MemberPassword!123',
      }),
    });
    expect(redeemResp.status).toBe(201);
    const redeemJson = await redeemResp.json();
    memberToken = redeemJson.token;
    expect(redeemJson.profile.role).toBe('member');

    // Reusing exhausted invitation fails
    const reuseResp = await fetch(`${baseUrl}/api/auth/invitations/redeem`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        token: rawToken,
        email: 'second@cinema.local',
        displayName: 'Second',
        password: 'MemberPassword!123',
      }),
    });
    expect(reuseResp.status).toBe(400);
  });

  it('authorizes playable movies with Range streaming and blocks metadata-only titles', async () => {
    const playResp = await fetch(`${baseUrl}/api/playback/authorize`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${memberToken}` },
      body: JSON.stringify({ contentType: 'movie', contentId: 'mov-tears-of-steel', action: 'stream' }),
    });
    expect(playResp.status).toBe(200);
    const authPayload = await playResp.json();
    expect(authPayload.streamUrl).toContain('/api/media-stream/');

    // Verify HTTP 206 Partial Content range streaming
    const streamResp = await fetch(`${baseUrl}${authPayload.streamUrl}`, {
      headers: { Range: 'bytes=0-1023' },
    });
    expect(streamResp.status).toBe(206);
    expect(streamResp.headers.get('content-range')).toMatch(/^bytes 0-1023\//);

    // Verify metadata-only record is denied playback
    const metaResp = await fetch(`${baseUrl}/api/playback/authorize`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${memberToken}` },
      body: JSON.stringify({ contentType: 'movie', contentId: 'mov-metadata-only-example', action: 'stream' }),
    });
    expect(metaResp.status).toBe(403);
  });

  it('syncs playback timestamps monotonically and revokes all sessions cleanly', async () => {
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

    // Revoke all sessions -> memberToken immediately rejected
    const revResp = await fetch(`${baseUrl}/api/auth/sessions/revoke-all`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${memberToken}` },
    });
    expect(revResp.status).toBe(200);

    const afterRevoke = await fetch(`${baseUrl}/api/catalog/home`, {
      headers: { Authorization: `Bearer ${memberToken}` },
    });
    expect(afterRevoke.status).toBe(401);
  });

  it('supports admin movie editing, series/season/episode creation, subtitles, and rights expiry enforcement', async () => {
    // 1. Create a series -> season -> playable episode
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

    // Verify playback authorization & 206 streaming on newly created episode
    const playEp = await fetch(`${baseUrl}/api/playback/authorize`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${adminToken}` },
      body: JSON.stringify({ contentType: 'episode', contentId: episode.id, action: 'stream' }),
    });
    expect(playEp.status).toBe(200);
    const epPayload = await playEp.json();
    const epStream = await fetch(`${baseUrl}${epPayload.streamUrl}`, { headers: { Range: 'bytes=0-255' } });
    expect(epStream.status).toBe(206);

    // 2. Create a movie with an expired license and verify playback is denied (403)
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

    // 3. Edit movie & attach a subtitle + valid source, then verify GET /api/admin/sources & detail
    const patchRes = await fetch(`${baseUrl}/api/admin/movies/${expiredMovie.id}`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${adminToken}` },
      body: JSON.stringify({ title: 'Renewed Film', isFeatured: false }),
    });
    expect(patchRes.status).toBe(200);
    const patched = await patchRes.json();
    expect(patched.movie.title).toBe('Renewed Film');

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

    const sourcesListRes = await fetch(
      `${baseUrl}/api/admin/sources?contentType=movie&contentId=${expiredMovie.id}`,
      { headers: { Authorization: `Bearer ${adminToken}` } },
    ).then((r) => r.json());
    expect(sourcesListRes.sources.length).toBe(1);
    expect(sourcesListRes.subtitles.length).toBe(1);

    const delSrcRes = await fetch(`${baseUrl}/api/admin/sources/${sourcesListRes.sources[0].id}`, {
      method: 'DELETE',
      headers: { Authorization: `Bearer ${adminToken}` },
    });
    expect(delSrcRes.status).toBe(200);

    // Clean up test series and movie
    expect((await fetch(`${baseUrl}/api/admin/series/${series.id}`, { method: 'DELETE', headers: { Authorization: `Bearer ${adminToken}` } })).status).toBe(200);
    expect((await fetch(`${baseUrl}/api/admin/movies/${expiredMovie.id}`, { method: 'DELETE', headers: { Authorization: `Bearer ${adminToken}` } })).status).toBe(200);
  });
});
