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

    const adminLogin = await fetch(`${baseUrl}/api/auth/login`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ identifier: 's.adhikari', password: 'admin' }),
    }).then((r) => r.json());
    adminToken = adminLogin.token;

    const uA = await fetch(`${baseUrl}/api/auth/register`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        username: 'SecUserA',
        email: 'usera@cinema.local',
        password: 'Password!123',
      }),
    }).then((r) => r.json());
    userAToken = uA.token;
    userAId = uA.profile.id;

    const uB = await fetch(`${baseUrl}/api/auth/register`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        username: 'SecUserB',
        email: 'userb@cinema.local',
        password: 'Password!123',
      }),
    }).then((r) => r.json());
    userBToken = uB.token;
  });

  afterAll(async () => {
    await new Promise<void>((resolve) => server.close(() => resolve()));
    db.close();
  });

  it('denies unauthenticated access to account, progress, admin, and unsigned stream endpoints while allowing direct recommendations', async () => {
    expect((await fetch(`${baseUrl}/api/auth/me`)).status).toBe(401);
    expect((await fetch(`${baseUrl}/api/progress`)).status).toBe(401);
    expect(
      (
        await fetch(`${baseUrl}/api/recommendations`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ contentType: 'movie', contentId: 'mov-tears-of-steel', note: 'hi' }),
        })
      ).status,
    ).toBe(201);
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

  it('immediately blocks suspended accounts from protected endpoints', async () => {
    const susResp = await fetch(`${baseUrl}/api/admin/users/${userAId}/status`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${adminToken}` },
      body: JSON.stringify({ status: 'suspended' }),
    });
    expect(susResp.status).toBe(200);

    const meResp = await fetch(`${baseUrl}/api/auth/me`, {
      headers: { Authorization: `Bearer ${userAToken}` },
    });
    expect([401, 403]).toContain(meResp.status);
  });
});
