import fs from 'node:fs';
import path from 'node:path';
import zlib from 'node:zlib';
import express, { type NextFunction, type Request, type Response } from 'express';
import helmet from 'helmet';
import { z } from 'zod';
import {
  signMediaAccessToken,
  signSessionToken,
  verifyMediaAccessToken,
  verifySessionToken,
} from '../packages/auth/src/crypto.ts';
import { CinemaDatabase } from '../packages/database/src/sqlite-store.ts';
import { isSupabaseConfigured } from '../packages/database/src/supabase-adapter.ts';
import type { AuthorizedPlaybackPayload, UserProfile } from '../packages/shared/src/types.ts';
import { listAuthorizedAssets, selectAuthorizedSource } from '../services/ingestion/src/validator.ts';
import { searchFreePublicDomainMovies, searchFreeTvMetadata } from '../services/metadata/src/free-sources.ts';
import {
  isEnglishOrHindiCode,
  isEnglishOrHindiCompatible,
  languageCodesMatch,
  normalizeLanguageCode,
  srtToVtt,
} from '../services/metadata/src/language-utils.ts';
import { syncScrapedCatalog } from '../services/metadata/src/multi-scraper.ts';
import { isTmdbConfigured, searchTmdbMetadata } from '../services/metadata/src/tmdb.ts';
import {
  extractArchiveIdentifierFromUrl,
  extractSubtitleTrackAsVtt,
  fetchArchiveFilesMetadata,
  hasFfmpegBinaries,
  isAllowedRemoteMediaHost,
  probeRemoteStreams,
  spawnRemuxStream,
} from './media-probe.ts';

interface AuthenticatedRequest extends Request {
  user?: UserProfile;
}

const FIXTURES_ROOT = path.resolve(process.cwd(), 'fixtures/media');

function isValidMediaOrAssetRef(val: string): boolean {
  if (
    val.startsWith('/src/assets/') ||
    val.startsWith('local://fixtures/media/') ||
    val.startsWith('metadata://')
  ) {
    return true;
  }
  try {
    const parsed = new URL(val);
    if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') return false;
    const host = parsed.hostname.toLowerCase();
    if (
      host === 'localhost' ||
      host === '127.0.0.1' ||
      host === '169.254.169.254' ||
      host.startsWith('10.') ||
      host.startsWith('192.168.')
    ) {
      return false;
    }
    return true;
  } catch {
    return false;
  }
}

function createRateLimiter(windowMs: number, maxRequests: number) {
  const buckets = new Map<string, { count: number; resetAt: number }>();
  return (req: Request, res: Response, next: NextFunction) => {
    const ip = req.ip || req.socket.remoteAddress || 'unknown';
    const now = Date.now();
    const existing = buckets.get(ip);
    if (!existing || existing.resetAt <= now) {
      buckets.set(ip, { count: 1, resetAt: now + windowMs });
      return next();
    }
    if (existing.count >= maxRequests) {
      return res.status(429).json({ error: 'Too many requests. Please wait before retrying.' });
    }
    existing.count += 1;
    return next();
  };
}

function resolveSafeFixturePath(storageKey: string): string | null {
  if (!storageKey.startsWith('local://fixtures/media/')) return null;
  const rel = storageKey.replace('local://fixtures/media/', '');
  const resolved = path.resolve(FIXTURES_ROOT, rel);
  if (!resolved.startsWith(FIXTURES_ROOT + path.sep)) return null;
  if (!fs.existsSync(resolved)) return null;
  return resolved;
}

function buildSignedRemoteUrl(storageKeyOrUrl: string, token: string, expiresAt: string): string {
  const sep = storageKeyOrUrl.includes('?') ? '&' : '?';
  return `${storageKeyOrUrl}${sep}sig=${encodeURIComponent(token)}&exp=${encodeURIComponent(expiresAt)}`;
}

export function createCinemaApp(db: CinemaDatabase) {
  const app = express();
  app.set('trust proxy', 1);

  app.use(
    helmet({
      contentSecurityPolicy: false,
      crossOriginEmbedderPolicy: false,
      frameguard: false,
    }),
  );

  app.use((req, res, next) => {
    const origin = req.headers.origin;
    const hostOrigin = req.headers.host ? `${req.protocol}://${req.headers.host}` : '';
    const allowlist = new Set(
      [
        hostOrigin,
        'http://localhost:3000',
        'https://localhost',
        'http://localhost',
        'capacitor://localhost',
      ].filter(Boolean),
    );

    if (origin && (allowlist.has(origin) || origin.endsWith('.vercel.app'))) {
      res.setHeader('Access-Control-Allow-Origin', origin);
      res.setHeader('Vary', 'Origin');
      res.setHeader('Access-Control-Allow-Credentials', 'true');
      res.setHeader('Access-Control-Allow-Headers', 'Content-Type, Authorization, X-Requested-With');
      res.setHeader('Access-Control-Allow-Methods', 'GET, POST, PATCH, DELETE, OPTIONS');
    }
    if (req.method === 'OPTIONS') {
      return res.status(204).end();
    }
    next();
  });

  app.use(express.json({ limit: '1mb' }));

  // Lightweight native gzip compression for JSON API payloads (> 2 KB)
  app.use((req, res, next) => {
    const acceptEnc = String(req.headers['accept-encoding'] || '');
    if (
      !acceptEnc.includes('gzip') ||
      req.path.startsWith('/api/media/') ||
      req.path.startsWith('/api/media-stream/') ||
      req.path.startsWith('/api/subtitles/')
    ) {
      return next();
    }
    const origJson = res.json.bind(res);
    res.json = ((body: unknown) => {
      try {
        const serialized = JSON.stringify(body);
        if (serialized && serialized.length >= 2048 && !res.headersSent) {
          const gz = zlib.gzipSync(Buffer.from(serialized, 'utf8'));
          res.setHeader('Content-Type', 'application/json; charset=utf-8');
          res.setHeader('Content-Encoding', 'gzip');
          res.setHeader('Vary', 'Accept-Encoding');
          return res.send(gz);
        }
      } catch {
        // Fallback to standard JSON response
      }
      return origJson(body);
    }) as typeof res.json;
    return next();
  });

  // Lightweight native gzip compression for JSON API payloads (> 2 KB)
  app.use((req, res, next) => {
    const acceptEnc = String(req.headers['accept-encoding'] || '');
    if (
      !acceptEnc.includes('gzip') ||
      req.path.startsWith('/api/media/') ||
      req.path.startsWith('/api/media-stream/') ||
      req.path.startsWith('/api/subtitles/')
    ) {
      return next();
    }
    const origJson = res.json.bind(res);
    res.json = ((body: unknown) => {
      try {
        const serialized = JSON.stringify(body);
        if (serialized && serialized.length >= 2048 && !res.headersSent) {
          const gz = zlib.gzipSync(Buffer.from(serialized, 'utf8'));
          res.setHeader('Content-Type', 'application/json; charset=utf-8');
          res.setHeader('Content-Encoding', 'gzip');
          res.setHeader('Vary', 'Accept-Encoding');
          return res.send(gz);
        }
      } catch {
        // Fallback to standard JSON response
      }
      return origJson(body);
    }) as typeof res.json;
    return next();
  });

  const authRateLimit = createRateLimiter(60_000, 30);
  const scrapeRateLimit = createRateLimiter(60_000, 20);
  let activeScrapePromise: Promise<unknown> | null = null;

  const resolveOptionalUser = (req: AuthenticatedRequest): UserProfile | undefined => {
    const authHeader = req.headers.authorization;
    const token = authHeader?.startsWith('Bearer ') ? authHeader.slice(7).trim() : null;
    if (!token) return undefined;
    const payload = verifySessionToken(token);
    if (!payload) return undefined;
    const profile = db.getProfileById(payload.sub);
    if (!profile || profile.status !== 'active' || profile.sessionVersion !== payload.sv) {
      return undefined;
    }
    req.user = profile;
    return profile;
  };

  const requireAuth = (req: AuthenticatedRequest, res: Response, next: NextFunction) => {
    const authHeader = req.headers.authorization;
    const token = authHeader?.startsWith('Bearer ') ? authHeader.slice(7).trim() : null;
    if (!token) {
      return res.status(401).json({ error: 'Authentication required.' });
    }
    const payload = verifySessionToken(token);
    if (!payload) {
      return res.status(401).json({ error: 'Invalid or expired session.' });
    }
    const profile = db.getProfileById(payload.sub);
    if (!profile) {
      return res.status(401).json({ error: 'Account not found.' });
    }
    if (profile.status !== 'active') {
      return res.status(403).json({ error: 'Account is suspended.' });
    }
    if (profile.sessionVersion !== payload.sv) {
      return res.status(401).json({ error: 'Session has been revoked.' });
    }
    req.user = profile;
    next();
  };

  const requireAdmin = (req: AuthenticatedRequest, res: Response, next: NextFunction) => {
    if (!req.user || req.user.role !== 'admin') {
      return res.status(403).json({ error: 'Administrator privileges required.' });
    }
    next();
  };

  // ---------------- VERIFIED ANDROID APP LINKS & HEALTH ----------------
  app.get('/.well-known/assetlinks.json', (_req, res) => {
    const rawFingerprints = (
      process.env.CINEMA_ANDROID_CERT_SHA256 ||
      '46:AE:30:F8:88:2A:4F:C2:95:31:6F:84:AD:BC:70:C3:4B:4A:A4:CA:74:DF:D6:B8:86:FE:BA:17:6A:C2:A3:D7'
    )
      .split(',')
      .map((s) => s.trim().toUpperCase())
      .filter(Boolean);

    res.setHeader('Content-Type', 'application/json; charset=utf-8');
    res.setHeader('Cache-Control', 'public, max-age=300');
    res.json([
      {
        relation: ['delegate_permission/common.handle_all_urls'],
        target: {
          namespace: 'android_app',
          package_name: 'com.sdxbyte.cinema',
          sha256_cert_fingerprints: rawFingerprints,
        },
      },
      {
        relation: ['delegate_permission/common.handle_all_urls'],
        target: {
          namespace: 'android_app',
          package_name: 'com.sdxbyte.cinema.debug',
          sha256_cert_fingerprints: rawFingerprints,
        },
      },
    ]);
  });

  app.get('/api/health', (_req, res) => {
    res.json({
      ok: true,
      service: 'cinema-api',
      supabaseConfigured: isSupabaseConfigured(),
      tmdbConfigured: isTmdbConfigured(),
    });
  });

  app.get('/api/system/info', (_req, res) => {
    const migrations = db.listSchemaMigrations();
    res.json({
      service: 'cinema',
      githubRepo: 'sdxbyte/Cinema',
      schemaVersion: migrations.length > 0 ? migrations[migrations.length - 1].version : 1,
      migrationsCount: migrations.length,
      aiEnabled: false,
    });
  });

  app.get('/api/scraper/status', (_req, res) => {
    res.json({
      scheduledIntervalMinutes: 15,
      aiEnabled: false,
      ...db.getScraperStatus(),
    });
  });

  // ---------------- AUTH & INVITATION ROUTES ----------------
  app.get('/api/auth/bootstrap-status', (_req, res) => {
    res.json({
      adminInitialized: db.hasAnyAdmin(),
      bootstrapSecretRequired: false,
    });
  });

  app.post('/api/auth/bootstrap-admin', authRateLimit, async (req, res) => {
    const schema = z.object({
      email: z.string().email().max(200),
      displayName: z.string().min(2).max(80),
      password: z.string().min(8).max(128),
      bootstrapSecret: z.string().optional(),
    });
    const parsed = schema.safeParse(req.body);
    if (!parsed.success) {
      return res.status(400).json({ error: 'Invalid registration details.', issues: parsed.error.issues });
    }
    try {
      const profile = await db.bootstrapAdmin(parsed.data.email, parsed.data.displayName, parsed.data.password);
      const token = signSessionToken({
        sub: profile.id,
        email: profile.email,
        role: profile.role,
        sv: profile.sessionVersion,
      });
      res.status(201).json({ token, profile });
    } catch (err) {
      res.status(409).json({ error: err instanceof Error ? err.message : 'Unable to initialize administrator.' });
    }
  });

  app.post('/api/auth/login', authRateLimit, async (req, res) => {
    const schema = z.object({
      email: z.string().trim().min(1).max(200).optional(),
      identifier: z.string().trim().min(1).max(200).optional(),
      password: z.string().min(1).max(128),
    });
    const parsed = schema.safeParse(req.body);
    const loginId = parsed.success ? parsed.data.identifier || parsed.data.email || '' : '';
    if (!parsed.success || !loginId) {
      return res.status(400).json({ error: 'Valid username/email and password are required.' });
    }
    const { profile, reason } = await db.authenticateUser(loginId, parsed.data.password);
    if (!profile) {
      return res.status(401).json({ error: reason || 'Invalid credentials.' });
    }
    const token = signSessionToken({
      sub: profile.id,
      email: profile.email,
      role: profile.role,
      sv: profile.sessionVersion,
    });
    res.json({ token, profile });
  });

  // Open member self-registration (always creates role='member', never admin)
  app.post('/api/auth/register', authRateLimit, async (req, res) => {
    const schema = z.object({
      username: z.string().trim().min(2).max(60),
      email: z.string().trim().email().max(200).optional().or(z.literal('')),
      password: z.string().min(6).max(128),
    });
    const parsed = schema.safeParse(req.body);
    if (!parsed.success) {
      return res.status(400).json({
        error: 'Username (min 2 chars) and password (min 6 chars) are required.',
      });
    }
    try {
      const profile = await db.registerMember(
        parsed.data.username,
        parsed.data.password,
        parsed.data.email || undefined,
      );
      const token = signSessionToken({
        sub: profile.id,
        email: profile.email,
        role: profile.role,
        sv: profile.sessionVersion,
      });
      res.status(201).json({ token, profile });
    } catch (err) {
      res.status(409).json({ error: err instanceof Error ? err.message : 'Unable to create account.' });
    }
  });

  app.post('/api/auth/invitations/validate', authRateLimit, (req, res) => {
    const schema = z.object({ token: z.string().min(8).max(200) });
    const parsed = schema.safeParse(req.body);
    if (!parsed.success) {
      return res.status(400).json({ valid: false, reason: 'Invalid token format.' });
    }
    const result = db.validateInvitationToken(parsed.data.token);
    if (!result.valid || !result.invitation) {
      return res.status(404).json({ valid: false, reason: result.reason });
    }
    res.json({
      valid: true,
      role: result.invitation.role,
      expiresAt: result.invitation.expiresAt,
      label: result.invitation.label,
    });
  });

  app.post('/api/auth/invitations/redeem', authRateLimit, async (req, res) => {
    const schema = z.object({
      token: z.string().min(8).max(200),
      email: z.string().email().max(200),
      displayName: z.string().min(2).max(80),
      password: z.string().min(8).max(128),
    });
    const parsed = schema.safeParse(req.body);
    if (!parsed.success) {
      return res.status(400).json({ error: 'Invalid input. Password must be at least 8 characters.' });
    }
    try {
      const profile = await db.redeemInvitation(
        parsed.data.token,
        parsed.data.email,
        parsed.data.displayName,
        parsed.data.password,
      );
      const sessionToken = signSessionToken({
        sub: profile.id,
        email: profile.email,
        role: profile.role,
        sv: profile.sessionVersion,
      });
      res.status(201).json({ token: sessionToken, profile });
    } catch (err) {
      res.status(400).json({ error: err instanceof Error ? err.message : 'Unable to redeem invitation.' });
    }
  });

  app.get('/api/auth/me', requireAuth, (req: AuthenticatedRequest, res) => {
    const preferences = db.getUserPreferences(req.user!.id);
    res.json({ profile: req.user, preferences });
  });

  app.post('/api/auth/sessions/revoke-all', requireAuth, (req: AuthenticatedRequest, res) => {
    const newVersion = db.incrementSessionVersion(req.user!.id);
    res.json({ ok: true, sessionVersion: newVersion });
  });

  app.post('/api/auth/password-reset', requireAuth, async (req: AuthenticatedRequest, res) => {
    const schema = z.object({ newPassword: z.string().min(8).max(128) });
    const parsed = schema.safeParse(req.body);
    if (!parsed.success) {
      return res.status(400).json({ error: 'Password must be at least 8 characters.' });
    }
    await db.resetPassword(req.user!.id, parsed.data.newPassword);
    const updated = db.getProfileById(req.user!.id)!;
    const token = signSessionToken({
      sub: updated.id,
      email: updated.email,
      role: updated.role,
      sv: updated.sessionVersion,
    });
    res.json({ ok: true, token });
  });

  // ---------------- CATALOGUE, MULTI-SITE SCRAPER & DISCOVERY ----------------
  app.get('/api/catalog/home', async (req: AuthenticatedRequest, res) => {
    const user = resolveOptionalUser(req);

    // On live web/Vercel cold starts (non-test), populate multi-site scraped catalog if empty
    if (!db.hasScrapedContent() && process.env.NODE_ENV !== 'test' && !process.env.VITEST) {
      if (!activeScrapePromise) {
        activeScrapePromise = syncScrapedCatalog(db, undefined, 6, 1, undefined, undefined, 'scheduled').finally(() => {
          activeScrapePromise = null;
        });
      }
      await Promise.race([
        activeScrapePromise,
        new Promise((resolve) => setTimeout(resolve, 4500)),
      ]).catch(() => {});
    }

    const movies = db.listMovies(false);
    const series = db.listSeries(false);
    const progress = user ? db.getUserWatchProgress(user.id) : [];
    const watchlist = user ? db.getWatchlist(user.id) : [];
    const favorites = user ? db.getFavorites(user.id) : [];
    const recommendations = db.listRecommendations(16);

    const featured =
      movies.find((m) => m.isFeatured && !m.isTestFixture && m.availability.playable) ||
      movies.find((m) => !m.isTestFixture && m.availability.playable) ||
      movies.find((m) => m.isFeatured) ||
      movies[0] ||
      null;
    const continueWatching = progress
      .filter((p) => !p.completed && p.positionSeconds > 0)
      .slice(0, 12);

    res.json({
      featured,
      movies,
      series,
      continueWatching,
      recentlyWatched: progress.slice(0, 12),
      watchlist,
      favorites,
      recommendations,
    });
  });

  app.post('/api/catalog/scrape', scrapeRateLimit, async (req, res) => {
    const q = typeof req.body?.query === 'string' ? req.body.query.trim() : undefined;
    const language = typeof req.body?.language === 'string' ? req.body.language.trim() : undefined;
    const yearRange = typeof req.body?.yearRange === 'string' ? req.body.yearRange.trim() : undefined;
    const page = typeof req.body?.page === 'number' && Number.isFinite(req.body.page) ? Math.max(1, Math.round(req.body.page)) : 1;
    try {
      const summary = await syncScrapedCatalog(
        db,
        q || undefined,
        6,
        page,
        language || undefined,
        yearRange || undefined,
        'manual',
      );
      res.json({ ok: true, page, ...summary });
    } catch (err) {
      res.status(502).json({
        ok: false,
        error: err instanceof Error ? err.message : 'Unable to scrape open media sources.',
      });
    }
  });

  app.get('/api/catalog/search', async (req, res) => {
    const q = typeof req.query.q === 'string' ? req.query.q : '';
    const type: 'all' | 'movie' | 'series' =
      req.query.type === 'movie' || req.query.type === 'series' || req.query.type === 'all'
        ? req.query.type
        : 'all';
    const genre = typeof req.query.genre === 'string' && req.query.genre !== 'all' ? req.query.genre : undefined;
    const year = typeof req.query.year === 'string' && req.query.year ? Number.parseInt(req.query.year, 10) : undefined;
    const yearRange = typeof req.query.yearRange === 'string' && req.query.yearRange !== 'all' ? req.query.yearRange : undefined;
    const language =
      typeof req.query.language === 'string' && req.query.language !== 'all' ? req.query.language : undefined;
    const sort: 'relevance' | 'year_desc' | 'rating_desc' | 'title_asc' =
      req.query.sort === 'year_desc' || req.query.sort === 'rating_desc' || req.query.sort === 'title_asc'
        ? req.query.sort
        : 'relevance';

    const resolvedRange =
      yearRange ||
      (Number.isFinite(year) && year! >= 2020
        ? '2020-2026'
        : Number.isFinite(year) && year! >= 2010
          ? '2010-2019'
          : Number.isFinite(year) && year! >= 2000
            ? '2000-2009'
            : undefined);

    const queryParams = {
      q,
      type,
      genre,
      year: Number.isFinite(year) ? year : undefined,
      yearRange: yearRange || undefined,
      language,
      sort,
    };

    const initialResults = db.searchCatalog(queryParams);
    const totalLocal = initialResults.movies.length + initialResults.series.length;

    // Trigger live multi-site scraping for sparse queries without slowing down fast local searches
    if ((q.trim().length >= 2 || language || resolvedRange) && process.env.NODE_ENV !== 'test' && !process.env.VITEST) {
      if (totalLocal < 3) {
        await Promise.race([
          syncScrapedCatalog(db, q.trim() || undefined, 4, 1, language, resolvedRange, 'search'),
          new Promise((resolve) => setTimeout(resolve, 2800)),
        ]).catch(() => {});
        return res.json(db.searchCatalog(queryParams));
      } else if (!activeScrapePromise) {
        activeScrapePromise = syncScrapedCatalog(
          db,
          q.trim() || undefined,
          4,
          1,
          language,
          resolvedRange,
          'search',
        ).finally(() => {
          activeScrapePromise = null;
        });
      }
    }

    res.json(initialResults);
  });

  app.get('/api/catalog/movies/:id', (req: AuthenticatedRequest, res) => {
    const user = resolveOptionalUser(req);
    const movie = db.getMovieById(String(req.params.id));
    if (!movie || (!movie.isPublished && user?.role !== 'admin')) {
      return res.status(404).json({ error: 'Movie not found.' });
    }
    if (
      !movie.isTestFixture &&
      !isEnglishOrHindiCompatible({
        language: movie.language,
        title: movie.title,
        overview: movie.overview,
      })
    ) {
      return res.status(404).json({ error: 'Movie not found.' });
    }
    const subtitles = db
      .getSubtitlesForContent('movie', movie.id)
      .filter((sub) => isEnglishOrHindiCode(sub.languageCode));
    res.json({ movie, subtitles });
  });

  app.get('/api/catalog/series/:id', (req: AuthenticatedRequest, res) => {
    const user = resolveOptionalUser(req);
    const series = db.getSeriesById(String(req.params.id));
    if (!series || (!series.isPublished && user?.role !== 'admin')) {
      return res.status(404).json({ error: 'Series not found.' });
    }
    if (
      !series.isTestFixture &&
      !isEnglishOrHindiCompatible({
        language: series.language,
        title: series.title,
        overview: series.overview,
      })
    ) {
      return res.status(404).json({ error: 'Series not found.' });
    }
    res.json({ series });
  });

  // ---------------- RECOMMENDATIONS ----------------
  app.get('/api/recommendations', (_req, res) => {
    res.json({ recommendations: db.listRecommendations(20) });
  });

  app.get('/api/recommendations/:shareCode', (req, res) => {
    const rec = db.getRecommendationByShareCode(String(req.params.shareCode));
    if (!rec) return res.status(404).json({ error: 'Shared recommendation not found.' });
    res.json({ recommendation: rec });
  });

  app.post('/api/recommendations', (req: AuthenticatedRequest, res) => {
    const user = resolveOptionalUser(req);
    const schema = z.object({
      contentType: z.enum(['movie', 'series']),
      contentId: z.string().min(1),
      note: z.string().trim().min(1).max(400),
      authorName: z.string().trim().min(1).max(60).optional(),
    });
    const parsed = schema.safeParse(req.body);
    if (!parsed.success) {
      return res.status(400).json({ error: 'Please include a recommendation note.' });
    }
    const target =
      parsed.data.contentType === 'movie'
        ? db.getMovieById(parsed.data.contentId)
        : db.getSeriesById(parsed.data.contentId);
    if (!target) {
      return res.status(404).json({ error: 'Title not found.' });
    }
    const recommendation = db.createRecommendation({
      userId: user?.id || db.getOrCreateGuestUserId(),
      authorName: user?.displayName || parsed.data.authorName || 'Viewer',
      contentType: parsed.data.contentType,
      contentId: parsed.data.contentId,
      title: target.title,
      posterUrl: target.posterUrl,
      note: parsed.data.note,
    });
    res.status(201).json({ recommendation });
  });

  // ---------------- PLAYBACK & DOWNLOAD AUTHORIZATION ----------------
  app.post('/api/playback/authorize', async (req: AuthenticatedRequest, res) => {
    const user = resolveOptionalUser(req);
    const actorId = user?.id || 'guest';

    const schema = z.object({
      contentType: z.enum(['movie', 'episode']),
      contentId: z.string().min(1),
      preferredQuality: z.string().optional(),
      preferredAudioLanguage: z.string().optional(),
      forceRefresh: z.boolean().optional(),
      action: z.enum(['stream', 'download']).default('stream'),
    });
    const parsed = schema.safeParse(req.body);
    if (!parsed.success) {
      return res.status(400).json({ error: 'Invalid playback authorization request.' });
    }

    const { contentType, contentId, preferredQuality, preferredAudioLanguage, forceRefresh, action } = parsed.data;
    const isTestEnv = Boolean(process.env.VITEST || process.env.NODE_ENV === 'test');
    const movieRecord = contentType === 'movie' ? db.getMovieById(contentId) : null;
    const epRecord = contentType === 'episode' ? db.getEpisodeById(contentId) : null;
    const seriesRecord = epRecord ? db.getSeriesById(epRecord.seriesId) : null;
    const contentLang = movieRecord?.language || seriesRecord?.language || 'en';
    const rawTargetAudioLang = normalizeLanguageCode(preferredAudioLanguage || contentLang, contentLang);
    const targetAudioLang = isEnglishOrHindiCode(rawTargetAudioLang) ? rawTargetAudioLang : 'en';

    let sources = db.getSourcesForContent(contentType, contentId);
    const allAssetTracks = sources.flatMap((s) => s.assets.flatMap((a) => a.audioTracks || []));
    const firstStreamUrl = sources[0]?.assets[0]?.storageKeyOrUrl;
    const metaTitle = movieRecord?.title || (seriesRecord ? `${seriesRecord.title} ${epRecord?.title || ''}` : '');
    const metaOverview = movieRecord?.overview || epRecord?.overview || seriesRecord?.overview || '';
    const isFixtureContent = Boolean(movieRecord?.isTestFixture || seriesRecord?.isTestFixture);

    if (
      (movieRecord || seriesRecord) &&
      !isFixtureContent &&
      !isEnglishOrHindiCompatible({
        language: contentLang,
        audioTracks: allAssetTracks,
        title: metaTitle,
        overview: metaOverview,
        streamUrl: firstStreamUrl,
      })
    ) {
      return res.status(403).json({
        error: 'Only English and Hindi spoken titles are permitted.',
      });
    }
    const adaptersById = new Map(db.listAdapters().map((a) => [a.id, a]));
    let selection = selectAuthorizedSource(sources, adaptersById, action, preferredQuality);

    if (!selection.ok || !selection.selected) {
      return res.status(403).json({
        error: selection.errors[0] || 'Playback not authorized for this title.',
        reasons: selection.errors,
      });
    }

    // Best-effort discovery of companion Archive.org .mkv (multi-audio), dubbed MP4 variants & subtitle files
    if (!isTestEnv) {
      const existingAssets = sources.flatMap((s) => s.assets);
      const hasMkvAlready = existingAssets.some((a) => a.format === 'mkv');
      const existingSubs = db.getSubtitlesForContent(contentType, contentId);
      const alreadyHasRequestedDownloadAudio =
        action === 'download' &&
        existingAssets.some(
          (a) =>
            a.format !== 'mkv' &&
            a.audioTracks.some((lang) => languageCodesMatch(lang, targetAudioLang)),
        );
      if (
        !alreadyHasRequestedDownloadAudio &&
        (forceRefresh || !hasMkvAlready || existingSubs.length === 0 || existingAssets.length <= 1)
      ) {
        const archiveAsset = existingAssets.find((a) => extractArchiveIdentifierFromUrl(a.storageKeyOrUrl));
        const archiveId = archiveAsset ? extractArchiveIdentifierFromUrl(archiveAsset.storageKeyOrUrl) : null;
        if (archiveId) {
          const videoLeaf = archiveAsset?.storageKeyOrUrl.split('/').pop()?.split('?')[0];
          const discovered = await fetchArchiveFilesMetadata(archiveId, contentLang, videoLeaf).catch(() => null);
          if (discovered) {
            let changed = false;
            const targetSource = sources[0];
            if (targetSource) {
              for (const variant of discovered.alternateVariants) {
                const added = db.addAssetToSourceIfMissing(targetSource.id, {
                  storageKeyOrUrl: variant.url,
                  format: variant.format,
                  qualityLabel: variant.qualityLabel,
                  fileSizeBytes: variant.fileSizeBytes,
                  durationSeconds: variant.durationSeconds || archiveAsset?.durationSeconds || 0,
                  audioTracks: variant.audioTracks,
                });
                if (added) changed = true;
              }
            }
            if (discovered.subtitleTracks.length > 0 && (forceRefresh || existingSubs.length === 0)) {
              db.addSubtitlesIfMissing(
                contentType,
                contentId,
                discovered.subtitleTracks.map((t) => ({
                  languageCode: t.languageCode,
                  label: t.label,
                  format: t.format,
                  urlOrKey: t.url,
                })),
              );
            }
            if (changed) {
              sources = db.getSourcesForContent(contentType, contentId);
              const refreshed = selectAuthorizedSource(sources, adaptersById, action, preferredQuality);
              if (refreshed.ok && refreshed.selected) {
                selection = refreshed;
              }
            }
          }
        }
      }
    }

    if (!selection.selected) {
      res.status(403).json({ error: 'No authorized media source available for this title.' });
      return;
    }

    const eligibleAssets = listAuthorizedAssets(sources, adaptersById, action).filter((item) => {
      if (item.asset.audioTracks.length === 0) return true;
      return item.asset.audioTracks.some((lang) => isEnglishOrHindiCode(lang));
    });
    const preferredAssetMatch = preferredAudioLanguage
      ? eligibleAssets.find(
          (item) =>
            item.asset.format !== 'mkv' &&
            item.asset.audioTracks.some((lang) => languageCodesMatch(lang, targetAudioLang)),
        ) ||
        (action === 'download'
          ? eligibleAssets.find((item) =>
              item.asset.audioTracks.some((lang) => languageCodesMatch(lang, targetAudioLang)),
            )
          : undefined)
      : undefined;

    const { source } = selection.selected;
    const asset = preferredAssetMatch ? preferredAssetMatch.asset : selection.selected.asset;
    const { token, expiresAt } = signMediaAccessToken(asset.id, actorId, action, 900);
    const isLocalFixture = asset.storageKeyOrUrl.startsWith('local://fixtures/media/');
    const safeFallbackLang = isEnglishOrHindiCode(contentLang) ? normalizeLanguageCode(contentLang, 'en') : 'en';
    const sanitizeAssetTracks = (tracks: string[]) => {
      const cleaned = Array.from(
        new Set(tracks.map((t) => normalizeLanguageCode(t, '')).filter((t) => isEnglishOrHindiCode(t))),
      );
      return cleaned.length > 0 ? cleaned : [safeFallbackLang];
    };
    let primaryAssetId = asset.id;
    let primaryStreamUrl = isLocalFixture
      ? `/api/media-stream/${encodeURIComponent(asset.id)}?token=${encodeURIComponent(token)}`
      : buildSignedRemoteUrl(asset.storageKeyOrUrl, token, expiresAt);
    let primaryFormat = asset.format;
    let primaryQualityLabel = asset.qualityLabel;
    let primaryDurationSeconds = asset.durationSeconds;
    let primaryFileSizeBytes = asset.fileSizeBytes;
    let primaryAudioTracks = sanitizeAssetTracks(asset.audioTracks);

    const availableStreams: NonNullable<AuthorizedPlaybackPayload['availableStreams']> = eligibleAssets.map((item) => {
      const signed = signMediaAccessToken(item.asset.id, actorId, action, 900);
      const localFix = item.asset.storageKeyOrUrl.startsWith('local://fixtures/media/');
      return {
        assetId: item.asset.id,
        qualityLabel: item.asset.qualityLabel,
        streamUrl: localFix
          ? `/api/media-stream/${encodeURIComponent(item.asset.id)}?token=${encodeURIComponent(signed.token)}`
          : buildSignedRemoteUrl(item.asset.storageKeyOrUrl, signed.token, signed.expiresAt),
        format: item.asset.format,
        fileSizeBytes: item.asset.fileSizeBytes,
        audioTracks: sanitizeAssetTracks(item.asset.audioTracks),
      };
    });

    const subtitles: AuthorizedPlaybackPayload['subtitles'] = db
      .getSubtitlesForContent(contentType, contentId)
      .filter((sub) => isEnglishOrHindiCode(sub.languageCode))
      .sort((a, b) => {
        const rank = (code: string) => {
          const n = normalizeLanguageCode(code, '');
          if (n === 'en') return 0;
          if (n === 'hi') return 1;
          return 2;
        };
        return (
          rank(a.languageCode) - rank(b.languageCode) ||
          Number(b.isDefault) - Number(a.isDefault) ||
          a.label.localeCompare(b.label)
        );
      })
      .map((sub) => ({
        id: sub.id,
        languageCode: sub.languageCode,
        label: sub.label,
        isDefault: sub.isDefault,
        url: sub.urlOrKey.startsWith('local://fixtures/media/')
          ? `/api/subtitles/${encodeURIComponent(sub.id)}?token=${encodeURIComponent(token)}`
          : `/api/subtitles/proxy?url=${encodeURIComponent(sub.urlOrKey)}`,
      }));

    // Real ffprobe/ffmpeg inspection for dual-audio MKV/MP4 stream accuracy during streaming (skip on download to prevent delay)
    if (!isTestEnv && action === 'stream' && hasFfmpegBinaries()) {
      const mkvAsset = eligibleAssets.find(
        (x) => x.asset.format === 'mkv' && isAllowedRemoteMediaHost(x.asset.storageKeyOrUrl),
      )?.asset;
      const probeTarget =
        mkvAsset ||
        (isAllowedRemoteMediaHost(asset.storageKeyOrUrl) ? asset : null);

      if (probeTarget) {
        const probe = await Promise.race([
          probeRemoteStreams(probeTarget.storageKeyOrUrl, contentLang).catch(() => null),
          new Promise<null>((resolve) => setTimeout(() => resolve(null), 3500)),
        ]);
        if (probe && probe.audioStreams.length > 0) {
          const focusAudioStreams = probe.audioStreams.filter((s) => isEnglishOrHindiCode(s.languageCode));
          const detectedLangs = Array.from(
            new Set((focusAudioStreams.length > 0 ? focusAudioStreams : probe.audioStreams).map((s) => s.languageCode)),
          ).filter(isEnglishOrHindiCode);
          if (detectedLangs.length > 0) {
            db.updateAssetAudioTracks(probeTarget.id, detectedLangs);
            if (probeTarget.id === primaryAssetId) {
              primaryAudioTracks = detectedLangs;
            }

            const matchingTargetEntry = availableStreams.find((s) => s.assetId === probeTarget.id);
            if (matchingTargetEntry) {
              matchingTargetEntry.audioTracks = detectedLangs;
            }
          }

          const probeSigned = signMediaAccessToken(probeTarget.id, actorId, action, 900);
          const needsRemuxVariants =
            action === 'stream' && (probeTarget.format === 'mkv' || probe.audioStreams.length > 1);

          if (needsRemuxVariants && focusAudioStreams.length > 0) {
            const remuxVariants = focusAudioStreams.map((streamInfo) => ({
              assetId: probeTarget.id,
              qualityLabel: `${streamInfo.label} · ${probeTarget.qualityLabel}`,
              streamUrl: `/api/media/remux?assetId=${encodeURIComponent(probeTarget.id)}&audioStream=${streamInfo.index}&token=${encodeURIComponent(probeSigned.token)}`,
              format: 'mp4' as const,
              fileSizeBytes: probeTarget.fileSizeBytes,
              audioTracks: [streamInfo.languageCode],
              isRemux: true,
              audioStreamIndex: streamInfo.index,
            }));

            // Put playable remux language tracks first so web & selector display all audio tracks clearly
            availableStreams.unshift(...remuxVariants);

            const preferredAudioStream =
              remuxVariants.find((v) => languageCodesMatch(v.audioTracks[0], targetAudioLang)) ||
              (probeTarget.format === 'mkv' ? remuxVariants[0] : undefined);

            if (preferredAudioStream) {
              const streamMatchesPreferred =
                probeTarget.format === 'mkv' ||
                probe.audioStreams.length > 1 ||
                !languageCodesMatch(probe.audioStreams[0]?.languageCode, targetAudioLang);

              if (streamMatchesPreferred) {
                primaryAssetId = probeTarget.id;
                primaryStreamUrl = preferredAudioStream.streamUrl;
                primaryFormat = 'mp4';
                primaryQualityLabel = preferredAudioStream.qualityLabel;
                primaryDurationSeconds = probeTarget.durationSeconds || asset.durationSeconds;
                primaryFileSizeBytes = probeTarget.fileSizeBytes || asset.fileSizeBytes;
                primaryAudioTracks = preferredAudioStream.audioTracks;
              }
            }
          }

          if (probe.subtitleStreams.length > 0) {
            const existingSubLangs = new Set(subtitles.map((s) => s.languageCode));
            for (const subStream of probe.subtitleStreams) {
              if (!isEnglishOrHindiCode(subStream.languageCode)) continue;
              const subUrl = `/api/subtitles/mkv?assetId=${encodeURIComponent(probeTarget.id)}&streamIndex=${subStream.index}&token=${encodeURIComponent(probeSigned.token)}`;
              if (!existingSubLangs.has(subStream.languageCode)) {
                existingSubLangs.add(subStream.languageCode);
                subtitles.push({
                  id: `mkv-sub-${probeTarget.id}-${subStream.index}`,
                  languageCode: subStream.languageCode,
                  label: subStream.label,
                  isDefault: subtitles.length === 0 && subStream.languageCode === 'en',
                  url: subUrl,
                });
              }
            }
          }
        }
      }
    }

    const payload: AuthorizedPlaybackPayload = {
      assetId: primaryAssetId,
      streamUrl: primaryStreamUrl,
      format: primaryFormat,
      qualityLabel: primaryQualityLabel,
      durationSeconds: primaryDurationSeconds,
      fileSizeBytes: primaryFileSizeBytes,
      checksumSha256: asset.checksumSha256,
      audioTracks: primaryAudioTracks,
      availableStreams,
      subtitles,
      licenseType: source.rights.licenseType,
      attributionText: source.rights.attributionText,
      expiresAt,
    };

    if (user) {
      db.logActivity(user.id, `media.authorize_${action}`, contentType, contentId, {
        assetId: primaryAssetId,
        format: primaryFormat,
      });
    }

    res.json(payload);
  });

  // Range-supporting local test-fixture streaming endpoint (requires valid signed media token)
  // Remote licensed/CDN media is NEVER proxied here; authorize returns direct signed CDN URLs.
  app.get('/api/media-stream/:assetId', (req, res) => {
    const token = typeof req.query.token === 'string' ? req.query.token : '';
    const payload = verifyMediaAccessToken(token);
    if (!payload || payload.assetId !== String(req.params.assetId)) {
      return res.status(403).json({ error: 'Invalid or expired media authorization token.' });
    }
    if (payload.userId !== 'guest') {
      const profile = db.getProfileById(payload.userId);
      if (!profile || profile.status !== 'active') {
        return res.status(403).json({ error: 'Account inactive.' });
      }
    }
    const asset = db.getAssetById(payload.assetId);
    if (!asset) {
      return res.status(404).json({ error: 'Media asset not found.' });
    }
    const filePath = resolveSafeFixturePath(asset.storageKeyOrUrl);
    if (!filePath) {
      return res.status(404).json({ error: 'Local media fixture not available.' });
    }

    const stat = fs.statSync(filePath);
    const total = stat.size;
    const contentType = asset.format === 'webm' ? 'video/webm' : 'video/mp4';
    const range = req.headers.range;

    if (range) {
      const match = /^bytes=(\d+)-(\d*)$/.exec(range);
      if (!match) {
        return res.status(416).setHeader('Content-Range', `bytes */${total}`).end();
      }
      const start = Number.parseInt(match[1], 10);
      const end = match[2] ? Math.min(Number.parseInt(match[2], 10), total - 1) : total - 1;
      if (start >= total || start > end) {
        return res.status(416).setHeader('Content-Range', `bytes */${total}`).end();
      }
      res.writeHead(206, {
        'Content-Range': `bytes ${start}-${end}/${total}`,
        'Accept-Ranges': 'bytes',
        'Content-Length': end - start + 1,
        'Content-Type': contentType,
        'Cache-Control': 'private, no-store',
      });
      return fs.createReadStream(filePath, { start, end }).pipe(res);
    }

    res.writeHead(200, {
      'Content-Length': total,
      'Accept-Ranges': 'bytes',
      'Content-Type': contentType,
      'Cache-Control': 'private, no-store',
    });
    return fs.createReadStream(filePath).pipe(res);
  });

  app.get('/api/media/remux', (req, res) => {
    const token = typeof req.query.token === 'string' ? req.query.token : '';
    const assetId = typeof req.query.assetId === 'string' ? req.query.assetId.trim() : '';
    const rawAudioStream = typeof req.query.audioStream === 'string' ? req.query.audioStream : '0';
    const rawStart = typeof req.query.start === 'string' ? req.query.start : '0';

    const payload = verifyMediaAccessToken(token);
    if (!payload || !assetId || payload.assetId !== assetId) {
      return res.status(403).json({ error: 'Invalid or expired media remux token.' });
    }
    if (payload.userId !== 'guest') {
      const profile = db.getProfileById(payload.userId);
      if (!profile || profile.status !== 'active') {
        return res.status(403).json({ error: 'Account inactive.' });
      }
    }

    const audioStream = Number.parseInt(rawAudioStream, 10);
    if (!Number.isInteger(audioStream) || audioStream < 0 || audioStream > 64) {
      return res.status(400).json({ error: 'Invalid audio stream index.' });
    }
    const startSeconds = Number.parseFloat(rawStart);
    if (!Number.isFinite(startSeconds) || startSeconds < 0 || startSeconds > 43200) {
      return res.status(400).json({ error: 'Invalid seek offset.' });
    }

    const asset = db.getAssetById(assetId);
    if (!asset || !isAllowedRemoteMediaHost(asset.storageKeyOrUrl)) {
      return res.status(403).json({ error: 'Media asset unavailable for remux.' });
    }
    if (!hasFfmpegBinaries()) {
      return res.status(503).json({ error: 'Remux transcoding unavailable on this server runtime.' });
    }

    const proc = spawnRemuxStream(asset.storageKeyOrUrl, audioStream, startSeconds);
    if (!proc || !proc.stdout) {
      return res.status(500).json({ error: 'Unable to start audio stream remux.' });
    }

    res.status(200);
    res.setHeader('Content-Type', 'video/mp4');
    res.setHeader('Cache-Control', 'private, no-store');
    res.setHeader('X-Content-Type-Options', 'nosniff');

    let ended = false;
    const cleanup = () => {
      if (ended) return;
      ended = true;
      try {
        proc.kill('SIGKILL');
      } catch {
        // ignore already exited child
      }
    };

    req.on('close', cleanup);
    res.on('close', cleanup);
    proc.on('error', () => {
      cleanup();
      if (!res.headersSent) {
        res.status(502).json({ error: 'Remux stream failed.' });
      } else {
        res.end();
      }
    });
    proc.stdout.pipe(res);
  });

  app.get('/api/subtitles/mkv', async (req, res) => {
    const token = typeof req.query.token === 'string' ? req.query.token : '';
    const assetId = typeof req.query.assetId === 'string' ? req.query.assetId.trim() : '';
    const rawStreamIndex = typeof req.query.streamIndex === 'string' ? req.query.streamIndex : '';

    const payload = verifyMediaAccessToken(token);
    if (!payload || !assetId || payload.assetId !== assetId) {
      return res.status(403).json({ error: 'Invalid or expired subtitle authorization token.' });
    }

    const streamIndex = Number.parseInt(rawStreamIndex, 10);
    if (!Number.isInteger(streamIndex) || streamIndex < 0 || streamIndex > 64) {
      return res.status(400).json({ error: 'Invalid subtitle stream index.' });
    }

    const asset = db.getAssetById(assetId);
    if (!asset || !isAllowedRemoteMediaHost(asset.storageKeyOrUrl)) {
      return res.status(403).json({ error: 'Subtitle extraction unavailable for this asset.' });
    }

    const vtt = await extractSubtitleTrackAsVtt(asset.storageKeyOrUrl, streamIndex);
    if (!vtt) {
      return res.status(404).json({ error: 'Embedded subtitle track unavailable.' });
    }

    res.setHeader('Content-Type', 'text/vtt; charset=utf-8');
    res.setHeader('Cache-Control', 'private, max-age=3600');
    return res.send(vtt);
  });

  app.get('/api/subtitles/proxy', async (req, res) => {
    const rawUrl = typeof req.query.url === 'string' ? req.query.url.trim() : '';
    if (!rawUrl || !isValidMediaOrAssetRef(rawUrl)) {
      return res.status(400).json({ error: 'Invalid subtitle URL.' });
    }
    let parsedUrl: URL;
    try {
      parsedUrl = new URL(rawUrl);
    } catch {
      return res.status(400).json({ error: 'Malformed subtitle URL.' });
    }
    if (!isAllowedRemoteMediaHost(parsedUrl.toString())) {
      return res.status(403).json({ error: 'Subtitle host not in allowlist.' });
    }
    try {
      const upstream = await fetch(parsedUrl.toString(), {
        headers: { 'User-Agent': 'Mozilla/5.0 (compatible; CINEMA-Subtitles/1.0)' },
        signal: AbortSignal.timeout(5000),
      });
      if (!upstream.ok) {
        return res.status(502).json({ error: 'Subtitle upstream unavailable.' });
      }
      const text = await upstream.text();
      if (text.length > 2_000_000) {
        return res.status(413).json({ error: 'Subtitle file too large.' });
      }
      const vtt = parsedUrl.pathname.toLowerCase().endsWith('.vtt') && /^WEBVTT/i.test(text.trim()) ? text : srtToVtt(text);
      res.setHeader('Content-Type', 'text/vtt; charset=utf-8');
      res.setHeader('Cache-Control', 'public, max-age=86400');
      return res.send(vtt);
    } catch {
      return res.status(502).json({ error: 'Failed to load subtitle track.' });
    }
  });

  app.get('/api/subtitles/:subtitleId', (req, res) => {
    const token = typeof req.query.token === 'string' ? req.query.token : '';
    const payload = verifyMediaAccessToken(token);
    if (!payload) {
      return res.status(403).json({ error: 'Invalid or expired subtitle authorization token.' });
    }
    const subId = String(req.params.subtitleId);
    const movies = db.listMovies(true);
    const series = db.listSeries(true);
    let foundUrl: string | null = null;
    for (const m of movies) {
      const match = db.getSubtitlesForContent('movie', m.id).find((s) => s.id === subId);
      if (match) {
        foundUrl = match.urlOrKey;
        break;
      }
    }
    if (!foundUrl) {
      for (const s of series) {
        for (const sea of s.seasons) {
          for (const ep of sea.episodes) {
            const match = db.getSubtitlesForContent('episode', ep.id).find((sub) => sub.id === subId);
            if (match) {
              foundUrl = match.urlOrKey;
              break;
            }
          }
        }
      }
    }
    if (!foundUrl) return res.status(404).json({ error: 'Subtitle not found.' });
    const filePath = resolveSafeFixturePath(foundUrl);
    if (!filePath) return res.status(404).json({ error: 'Subtitle file unavailable.' });
    res.setHeader('Content-Type', 'text/vtt; charset=utf-8');
    return fs.createReadStream(filePath).pipe(res);
  });

  // ---------------- USER SYNC: PROGRESS, WATCHLIST, DOWNLOADS, PREFERENCES ----------------
  app.post('/api/progress/sync', requireAuth, (req: AuthenticatedRequest, res) => {
    const schema = z.object({
      contentType: z.enum(['movie', 'episode']),
      contentId: z.string().min(1),
      positionSeconds: z.number().min(0),
      durationSeconds: z.number().min(0),
      completed: z.boolean().optional(),
      lastPlaybackAt: z.string().datetime(),
    });
    const parsed = schema.safeParse(req.body);
    if (!parsed.success) {
      return res.status(400).json({ error: 'Invalid progress sync payload.' });
    }
    const result = db.syncWatchProgress({
      userId: req.user!.id,
      ...parsed.data,
    });
    res.json(result);
  });

  app.get('/api/progress', requireAuth, (req: AuthenticatedRequest, res) => {
    res.json({ progress: db.getUserWatchProgress(req.user!.id) });
  });

  app.delete('/api/progress/:contentType/:contentId', requireAuth, (req: AuthenticatedRequest, res) => {
    const typeParsed = z.enum(['movie', 'episode']).safeParse(req.params.contentType);
    const contentId = String(req.params.contentId || '').trim();
    if (!typeParsed.success || !contentId) {
      return res.status(400).json({ error: 'Invalid contentType or contentId.' });
    }
    const removed = db.removeWatchProgress(req.user!.id, typeParsed.data, contentId);
    return res.json({ removed });
  });

  app.post('/api/watchlist/toggle', requireAuth, (req: AuthenticatedRequest, res) => {
    const schema = z.object({
      contentType: z.enum(['movie', 'series']),
      contentId: z.string().min(1),
    });
    const parsed = schema.safeParse(req.body);
    if (!parsed.success) return res.status(400).json({ error: 'Invalid watchlist payload.' });
    const result = db.toggleWatchlist(req.user!.id, parsed.data.contentType, parsed.data.contentId);
    res.json(result);
  });

  app.post('/api/favorites/toggle', requireAuth, (req: AuthenticatedRequest, res) => {
    const schema = z.object({
      contentType: z.enum(['movie', 'series']),
      contentId: z.string().min(1),
    });
    const parsed = schema.safeParse(req.body);
    if (!parsed.success) return res.status(400).json({ error: 'Invalid favorite payload.' });
    const result = db.toggleFavorite(req.user!.id, parsed.data.contentType, parsed.data.contentId);
    res.json(result);
  });

  app.get('/api/downloads', requireAuth, (req: AuthenticatedRequest, res) => {
    res.json({ downloads: db.listDownloadsForUser(req.user!.id) });
  });

  app.post('/api/downloads/records', requireAuth, (req: AuthenticatedRequest, res) => {
    const schema = z.object({
      assetId: z.string().min(1),
      contentType: z.enum(['movie', 'episode']),
      contentId: z.string().min(1),
      deviceId: z.string().min(1).max(128),
      platform: z.enum(['android', 'web_pwa']),
      status: z.enum(['queued', 'downloading', 'paused', 'completed', 'failed', 'deleted']),
      quality: z.string().min(1).max(32),
      bytesDownloaded: z.number().min(0),
      totalBytes: z.number().min(0),
      errorMessage: z.string().max(500).nullable().optional(),
    });
    const parsed = schema.safeParse(req.body);
    if (!parsed.success) return res.status(400).json({ error: 'Invalid download state payload.' });
    const record = db.upsertDownloadRecord({
      userId: req.user!.id,
      ...parsed.data,
    });
    res.json({ download: record });
  });

  app.delete('/api/downloads/:id', requireAuth, (req: AuthenticatedRequest, res) => {
    const deleted = db.deleteDownloadRecord(req.user!.id, String(req.params.id));
    if (!deleted) return res.status(404).json({ error: 'Download record not found.' });
    res.json({ ok: true });
  });

  app.patch('/api/preferences', requireAuth, (req: AuthenticatedRequest, res) => {
    const schema = z.object({
      preferredQuality: z.string().max(32).optional(),
      autoplayNext: z.boolean().optional(),
      subtitleLanguage: z.string().max(16).optional(),
      subtitleSize: z.enum(['small', 'medium', 'large']).optional(),
      audioLanguage: z.string().max(16).optional(),
    });
    const parsed = schema.safeParse(req.body);
    if (!parsed.success) return res.status(400).json({ error: 'Invalid preferences.' });
    const preferences = db.updateUserPreferences(req.user!.id, parsed.data);
    res.json({ preferences });
  });

  // ---------------- ADMIN MANAGEMENT ROUTES ----------------
  app.get('/api/admin/overview', requireAuth, requireAdmin, (_req, res) => {
    res.json({
      stats: db.getAdminStats(),
      users: db.listProfiles(),
      invitations: db.listInvitations(),
      adapters: db.listAdapters(),
      logs: db.listActivityLogs(40),
      movies: db.listMovies(true),
      series: db.listSeries(true),
      tmdbConfigured: isTmdbConfigured(),
    });
  });

  app.post('/api/admin/invitations', requireAuth, requireAdmin, (req: AuthenticatedRequest, res) => {
    const schema = z.object({
      label: z.string().max(100).optional(),
      role: z.enum(['admin', 'member']).default('member'),
      maxUses: z.number().int().min(1).max(100).default(1),
      expiresInHours: z.number().int().min(1).max(720).default(72),
    });
    const parsed = schema.safeParse(req.body);
    if (!parsed.success) return res.status(400).json({ error: 'Invalid invitation parameters.' });
    const { invitation, rawToken } = db.createInvitation(req.user!.id, parsed.data);
    res.status(201).json({ invitation, rawToken });
  });

  app.patch('/api/admin/invitations/:id/revoke', requireAuth, requireAdmin, (req: AuthenticatedRequest, res) => {
    const updated = db.revokeInvitation(req.user!.id, String(req.params.id));
    if (!updated) return res.status(404).json({ error: 'Invitation not found.' });
    res.json({ invitation: updated });
  });

  app.patch('/api/admin/users/:id/status', requireAuth, requireAdmin, (req: AuthenticatedRequest, res) => {
    const schema = z.object({ status: z.enum(['active', 'suspended']) });
    const parsed = schema.safeParse(req.body);
    if (!parsed.success) return res.status(400).json({ error: 'Invalid status.' });
    if (String(req.params.id) === req.user!.id && parsed.data.status === 'suspended') {
      return res.status(400).json({ error: 'Cannot suspend your own active administrator account.' });
    }
    const updated = db.updateUserStatus(req.user!.id, String(req.params.id), parsed.data.status);
    if (!updated) return res.status(404).json({ error: 'User not found.' });
    res.json({ user: updated });
  });

  app.post('/api/admin/movies', requireAuth, requireAdmin, (req: AuthenticatedRequest, res) => {
    const schema = z.object({
      title: z.string().min(1).max(200),
      overview: z.string().max(2000).default(''),
      releaseYear: z.number().int().min(1888).max(2100).nullable().optional(),
      runtimeMinutes: z.number().int().min(1).max(1200).nullable().optional(),
      language: z.string().max(12).default('en'),
      posterUrl: z.string().max(500).refine((v) => !v || isValidMediaOrAssetRef(v), 'Unsafe poster URL').nullable().optional(),
      backdropUrl: z.string().max(500).refine((v) => !v || isValidMediaOrAssetRef(v), 'Unsafe backdrop URL').nullable().optional(),
      rating: z.number().min(0).max(10).nullable().optional(),
      tmdbId: z.number().int().nullable().optional(),
      genres: z.array(z.string().max(40)).optional(),
      isFeatured: z.boolean().optional(),
      source: z
        .object({
          adapterId: z.string().min(1),
          licenseType: z.enum(['public_domain', 'licensed', 'personal_owned', 'metadata_only']),
          streamAllowed: z.boolean(),
          downloadAllowed: z.boolean(),
          storageKeyOrUrl: z.string().min(1).max(1000).refine(isValidMediaOrAssetRef, 'Unsafe media URL'),
          format: z.enum(['mp4', 'webm', 'hls', 'dash', 'mkv']),
          qualityLabel: z.string().max(24).default('1080p'),
          fileSizeBytes: z.number().min(0).optional(),
          durationSeconds: z.number().min(0).optional(),
          attributionText: z.string().max(300).nullable().optional(),
          expiresAt: z.string().datetime().nullable().optional(),
        })
        .optional(),
    });
    const parsed = schema.safeParse(req.body);
    if (!parsed.success) {
      return res.status(400).json({ error: 'Invalid movie payload.', issues: parsed.error.issues });
    }
    const movie = db.createMovie(req.user!.id, parsed.data);
    res.status(201).json({ movie });
  });

  app.patch('/api/admin/movies/:id', requireAuth, requireAdmin, (req: AuthenticatedRequest, res) => {
    const schema = z.object({
      title: z.string().min(1).max(200).optional(),
      overview: z.string().max(2000).optional(),
      releaseYear: z.number().int().min(1888).max(2100).nullable().optional(),
      runtimeMinutes: z.number().int().min(1).max(1200).nullable().optional(),
      language: z.string().max(12).optional(),
      posterUrl: z.string().max(500).refine((v) => !v || isValidMediaOrAssetRef(v), 'Unsafe poster URL').nullable().optional(),
      backdropUrl: z.string().max(500).refine((v) => !v || isValidMediaOrAssetRef(v), 'Unsafe backdrop URL').nullable().optional(),
      isPublished: z.boolean().optional(),
      isFeatured: z.boolean().optional(),
    });
    const parsed = schema.safeParse(req.body);
    if (!parsed.success) return res.status(400).json({ error: 'Invalid movie update payload.' });
    const movie = db.updateMovie(req.user!.id, String(req.params.id), parsed.data);
    if (!movie) return res.status(404).json({ error: 'Movie not found.' });
    res.json({ movie });
  });

  app.delete('/api/admin/movies/:id', requireAuth, requireAdmin, (req: AuthenticatedRequest, res) => {
    const ok = db.deleteMovie(req.user!.id, String(req.params.id));
    if (!ok) return res.status(404).json({ error: 'Movie not found.' });
    res.json({ ok: true });
  });

  app.post('/api/admin/series', requireAuth, requireAdmin, (req: AuthenticatedRequest, res) => {
    const schema = z.object({
      title: z.string().min(1).max(200),
      overview: z.string().max(2000).default(''),
      firstAirYear: z.number().int().min(1920).max(2100).nullable().optional(),
      language: z.string().max(12).default('en'),
      posterUrl: z.string().max(500).refine((v) => !v || isValidMediaOrAssetRef(v), 'Unsafe poster URL').nullable().optional(),
      backdropUrl: z.string().max(500).refine((v) => !v || isValidMediaOrAssetRef(v), 'Unsafe backdrop URL').nullable().optional(),
      rating: z.number().min(0).max(10).nullable().optional(),
      tmdbId: z.number().int().nullable().optional(),
      genres: z.array(z.string().max(40)).optional(),
      isFeatured: z.boolean().optional(),
    });
    const parsed = schema.safeParse(req.body);
    if (!parsed.success) return res.status(400).json({ error: 'Invalid series payload.' });
    const series = db.createSeries(req.user!.id, parsed.data);
    res.status(201).json({ series });
  });

  app.delete('/api/admin/series/:id', requireAuth, requireAdmin, (req: AuthenticatedRequest, res) => {
    const ok = db.deleteSeries(req.user!.id, String(req.params.id));
    if (!ok) return res.status(404).json({ error: 'Series not found.' });
    res.json({ ok: true });
  });

  app.post('/api/admin/series/:id/seasons', requireAuth, requireAdmin, (req: AuthenticatedRequest, res) => {
    const schema = z.object({
      seasonNumber: z.number().int().min(0).max(100),
      title: z.string().min(1).max(200),
      overview: z.string().max(2000).optional(),
    });
    const parsed = schema.safeParse(req.body);
    if (!parsed.success) return res.status(400).json({ error: 'Invalid season payload.' });
    try {
      const season = db.addSeason(req.user!.id, String(req.params.id), parsed.data);
      res.status(201).json({ season });
    } catch (err) {
      res.status(400).json({ error: err instanceof Error ? err.message : 'Unable to add season.' });
    }
  });

  app.post('/api/admin/seasons/:id/episodes', requireAuth, requireAdmin, (req: AuthenticatedRequest, res) => {
    const schema = z.object({
      episodeNumber: z.number().int().min(0).max(1000),
      title: z.string().min(1).max(200),
      overview: z.string().max(2000).optional(),
      runtimeMinutes: z.number().int().min(1).max(600).nullable().optional(),
      source: z
        .object({
          adapterId: z.string().min(1),
          licenseType: z.enum(['public_domain', 'licensed', 'personal_owned', 'metadata_only']),
          streamAllowed: z.boolean(),
          downloadAllowed: z.boolean(),
          storageKeyOrUrl: z.string().min(1).max(1000).refine(isValidMediaOrAssetRef, 'Unsafe media URL'),
          format: z.enum(['mp4', 'webm', 'hls', 'dash', 'mkv']),
          qualityLabel: z.string().max(24).default('1080p'),
          fileSizeBytes: z.number().min(0).optional(),
          durationSeconds: z.number().min(0).optional(),
          expiresAt: z.string().datetime().nullable().optional(),
        })
        .optional(),
    });
    const parsed = schema.safeParse(req.body);
    if (!parsed.success) return res.status(400).json({ error: 'Invalid episode payload.' });
    try {
      const episode = db.addEpisode(req.user!.id, String(req.params.id), parsed.data);
      res.status(201).json({ episode });
    } catch (err) {
      res.status(400).json({ error: err instanceof Error ? err.message : 'Unable to add episode.' });
    }
  });

  app.get('/api/admin/sources', requireAuth, requireAdmin, (req, res) => {
    const contentType = req.query.contentType === 'episode' ? 'episode' : req.query.contentType === 'movie' ? 'movie' : null;
    const contentId = typeof req.query.contentId === 'string' ? req.query.contentId.trim() : '';
    if (!contentType || !contentId) {
      return res.status(400).json({ error: 'contentType and contentId are required.' });
    }
    const sources = db.getSourcesForContent(contentType, contentId);
    const subtitles = db.getSubtitlesForContent(contentType, contentId);
    res.json({ sources, subtitles });
  });

  app.post('/api/admin/sources', requireAuth, requireAdmin, (req: AuthenticatedRequest, res) => {
    const schema = z.object({
      contentType: z.enum(['movie', 'episode']),
      contentId: z.string().min(1),
      adapterId: z.string().min(1),
      licenseType: z.enum(['public_domain', 'licensed', 'personal_owned', 'metadata_only']),
      streamAllowed: z.boolean(),
      downloadAllowed: z.boolean(),
      storageKeyOrUrl: z.string().min(1).max(1000).refine(isValidMediaOrAssetRef, 'Unsafe media URL'),
      format: z.enum(['mp4', 'webm', 'hls', 'dash', 'mkv']),
      qualityLabel: z.string().max(24).default('1080p'),
      fileSizeBytes: z.number().min(0).optional(),
      durationSeconds: z.number().min(0).optional(),
      expiresAt: z.string().datetime().nullable().optional(),
      attributionText: z.string().max(300).nullable().optional(),
    });
    const parsed = schema.safeParse(req.body);
    if (!parsed.success) return res.status(400).json({ error: 'Invalid media source payload.' });
    const source = db.addMediaSource(req.user!.id, parsed.data);
    res.status(201).json({ source });
  });

  app.delete('/api/admin/sources/:id', requireAuth, requireAdmin, (req: AuthenticatedRequest, res) => {
    const ok = db.deleteMediaSource(req.user!.id, String(req.params.id));
    if (!ok) return res.status(404).json({ error: 'Media source not found.' });
    res.json({ ok: true });
  });

  app.post('/api/admin/subtitles', requireAuth, requireAdmin, (req: AuthenticatedRequest, res) => {
    const schema = z.object({
      contentType: z.enum(['movie', 'episode']),
      contentId: z.string().min(1),
      languageCode: z.string().min(2).max(12),
      label: z.string().min(1).max(60),
      format: z.enum(['vtt', 'srt']),
      urlOrKey: z.string().min(1).max(1000).refine(isValidMediaOrAssetRef, 'Unsafe subtitle URL'),
      isDefault: z.boolean().optional(),
    });
    const parsed = schema.safeParse(req.body);
    if (!parsed.success) return res.status(400).json({ error: 'Invalid subtitle payload.' });
    if (!isEnglishOrHindiCode(parsed.data.languageCode)) {
      return res.status(400).json({ error: 'Only English and Hindi subtitles are permitted.' });
    }
    const subtitle = db.addSubtitle(req.user!.id, parsed.data);
    res.status(201).json({ subtitle });
  });

  app.patch('/api/admin/adapters/:id', requireAuth, requireAdmin, (req: AuthenticatedRequest, res) => {
    const schema = z.object({ isEnabled: z.boolean() });
    const parsed = schema.safeParse(req.body);
    if (!parsed.success) return res.status(400).json({ error: 'Invalid adapter update.' });
    const adapter = db.toggleAdapter(req.user!.id, String(req.params.id), parsed.data.isEnabled);
    if (!adapter) return res.status(404).json({ error: 'Adapter not found.' });
    res.json({ adapter });
  });

  app.post('/api/admin/sources/health-check', requireAuth, requireAdmin, (req: AuthenticatedRequest, res) => {
    const result = db.runSourceHealthCheck(req.user!.id);
    res.json(result);
  });

  app.get('/api/admin/tmdb/search', requireAuth, requireAdmin, async (req, res) => {
    const q = typeof req.query.q === 'string' ? req.query.q.trim() : '';
    const type = req.query.type === 'tv' ? 'tv' : 'movie';
    if (!q) return res.status(400).json({ error: 'Query parameter q is required.' });
    const result = await searchTmdbMetadata(q, type);
    res.json(result);
  });

  app.get('/api/admin/free-catalog/search', requireAuth, requireAdmin, async (req, res) => {
    const q = typeof req.query.q === 'string' ? req.query.q.trim() : '';
    const type = req.query.type === 'tv' ? 'tv' : 'movie';
    if (!q) return res.status(400).json({ error: 'Query parameter q is required.' });
    try {
      const result = type === 'tv' ? await searchFreeTvMetadata(q) : await searchFreePublicDomainMovies(q);
      res.json(result);
    } catch (err) {
      res.status(502).json({
        results: [],
        attribution: '',
        error: err instanceof Error ? err.message : 'Free catalog lookup failed.',
      });
    }
  });

  return app;
}
