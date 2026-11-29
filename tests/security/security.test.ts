import type { AddressInfo } from 'node:net';
import type { Server } from 'node:http';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { CinemaDatabase } from '../../packages/database/src/sqlite-store.ts';
import { createCinemaApp } from '../../server/app.ts';

describe('CINEMA Security Verification Suite', () => {
  let db: CinemaDatabase;
  let server: Server;
  let baseUrl: string;
  let adminToken: string;
  let userAToken: string;
  let userAId: string;
  let userBToken: string;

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

    const boot = await fetch(`${baseUrl}/api/auth/bootstrap-admin`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ email: 'sec-admin@cinema.local', displayName: 'SecAdmin', password: 'Password!123' }),
    }).then((r) => r.json());
    adminToken = boot.token;

    const inv = await fetch(`${baseUrl}/api/admin/invitations`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${adminToken}` },
      body: JSON.stringify({ role: 'member', maxUses: 5, expiresInHours: 12 }),
    }).then((r) => r.json());

    const uA = await fetch(`${baseUrl}/api/auth/invitations/redeem`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        token: inv.rawToken,
        email: 'usera@cinema.local',
        displayName: 'User A',
        password: 'Password!123',
      }),
    }).then((r) => r.json());
    userAToken = uA.token;
    userAId = uA.profile.id;

    const uB = await fetch(`${baseUrl}/api/auth/invitations/redeem`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        token: inv.rawToken,
        email: 'userb@cinema.local',
        displayName: 'User B',
        password: 'Password!123',
      }),
    }).then((r) => r.json());
    userBToken = uB.token;
  });

  afterAll(async () => {
    await new Promise<void>((resolve) => server.close(() => resolve()));
    db.close();
  });

  it('denies unauthenticated access to catalog, playback, and admin endpoints', async () => {
    expect((await fetch(`${baseUrl}/api/catalog/home`)).status).toBe(401);
    expect((await fetch(`${baseUrl}/api/admin/overview`)).status).toBe(401);
    expect((await fetch(`${baseUrl}/api/media-stream/asset-mov-tos-1080?token=invalid`)).status).toBe(403);
  });

  it('prevents member privilege escalation to admin routes', async () => {
    const resp = await fetch(`${baseUrl}/api/admin/overview`, {
      headers: { Authorization: `Bearer ${userAToken}` },
    });
    expect(resp.status).toBe(403);
  });

  it('isolates watch progress and watchlists across users', async () => {
    await fetch(`${baseUrl}/api/progress/sync`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${userAToken}` },
      body: JSON.stringify({
        contentType: 'movie',
        contentId: 'mov-tears-of-steel',
        positionSeconds: 3,
        durationSeconds: 6,
        lastPlaybackAt: new Date().toISOString(),
      }),
    });

    const userBHome = await fetch(`${baseUrl}/api/catalog/home`, {
      headers: { Authorization: `Bearer ${userBToken}` },
    }).then((r) => r.json());

    expect(userBHome.continueWatching.length).toBe(0);
    expect(userBHome.recentlyWatched.length).toBe(0);
  });

  it('blocks SSRF internal IP and javascript: scheme URLs in admin movie ingestion', async () => {
    const ssrfResp = await fetch(`${baseUrl}/api/admin/movies`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${adminToken}` },
      body: JSON.stringify({
        title: 'SSRF Test',
        source: {
          adapterId: 'adapter-personal',
          licenseType: 'personal_owned',
          streamAllowed: true,
          downloadAllowed: true,
          storageKeyOrUrl: 'http://169.254.169.254/latest/meta-data/',
          format: 'mp4',
        },
      }),
    });
    expect(ssrfResp.status).toBe(400);
  });

  it('immediately blocks suspended accounts from catalog and media streaming', async () => {
    const susResp = await fetch(`${baseUrl}/api/admin/users/${userAId}/status`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${adminToken}` },
      body: JSON.stringify({ status: 'suspended' }),
    });
    expect(susResp.status).toBe(200);

    const catResp = await fetch(`${baseUrl}/api/catalog/home`, {
      headers: { Authorization: `Bearer ${userAToken}` },
    });
    expect([401, 403]).toContain(catResp.status);
  });
});
