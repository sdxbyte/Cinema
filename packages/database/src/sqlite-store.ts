import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import {
  generateInvitationToken,
  hashInvitationToken,
  hashPassword,
  hashPasswordSync,
  verifyPassword,
} from '../../auth/src/crypto.ts';
import type {
  ScrapedMovieCandidate,
  ScrapedSeriesCandidate,
} from '../../../services/metadata/src/multi-scraper.ts';
import {
  getLanguageLabel,
  isEnglishOrHindiCode,
  isEnglishOrHindiCompatible,
  matchesYearRange,
  MIN_FEATURE_MOVIE_SECONDS,
  MIN_SERIES_EPISODE_SECONDS,
  MIN_SERIES_EPISODES,
  normalizeLanguageCode,
  parseAudioLanguagesFromText,
  STRICT_MOVIE_ONLY_EXCLUSION_RX,
  STRICT_NON_MOVIE_OR_SERIES_RX,
} from '../../../services/metadata/src/language-utils.ts';
import { resolveProgressConflict, type IncomingProgressEvent } from '../../playback/src/sync.ts';
import type {
  ActivityLogEntry,
  AdapterType,
  CastMember,
  DownloadRecord,
  DownloadStatus,
  EpisodeItem,
  InvitationRecord,
  LicenseType,
  MediaAsset,
  MediaFormat,
  MediaSource,
  MovieItem,
  PlatformType,
  RecommendationRecord,
  SchemaMigrationRecord,
  ScrapeSourceHealth,
  SeasonItem,
  SeriesItem,
  SourceAdapterConfig,
  SubtitleTrack,
  UserPreferences,
  UserProfile,
  UserRole,
  UserStatus,
  WatchProgressRecord,
} from '../../shared/src/types.ts';
import {
  SAMPLE_ADAPTERS,
  SAMPLE_CATEGORIES,
  SAMPLE_GENRES,
  SAMPLE_MOVIES,
  SAMPLE_SERIES,
} from '../../../supabase/seed/fixtures.ts';
import { SCRAPED_SEED } from './scraped-seed.ts';

interface ProfileRow {
  id: string;
  email: string;
  display_name: string;
  password_hash: string;
  role: UserRole;
  status: UserStatus;
  session_version: number;
  invited_by: string | null;
  created_at: string;
  updated_at: string;
}

export class CinemaDatabase {
  private readonly db: DatabaseSync;
  private readonly dbPath: string;

  constructor(dbPath = path.resolve(process.cwd(), 'data/cinema.sqlite')) {
    this.dbPath = dbPath;
    if (dbPath !== ':memory:') {
      fs.mkdirSync(path.dirname(dbPath), { recursive: true });
    }
    this.db = new DatabaseSync(dbPath);
    this.db.exec('PRAGMA foreign_keys = ON;');
    this.db.exec('PRAGMA journal_mode = WAL;');
    this.initSchema();
    this.runSchemaMigrations();
    this.seedFixturesIfEmpty();
    this.ensurePermanentAdmin();
    this.backfillDualAudioAssets();
    if (!process.env.VITEST && process.env.NODE_ENV !== 'test') {
      this.pruneInvalidCatalog();
    }
  }

  close(): void {
    this.db.close();
  }

  private initSchema(): void {
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS profiles (
        id TEXT PRIMARY KEY,
        email TEXT NOT NULL UNIQUE,
        display_name TEXT NOT NULL,
        password_hash TEXT NOT NULL,
        role TEXT NOT NULL DEFAULT 'member' CHECK (role IN ('admin', 'member')),
        status TEXT NOT NULL DEFAULT 'active' CHECK (status IN ('active', 'suspended')),
        session_version INTEGER NOT NULL DEFAULT 1,
        invited_by TEXT REFERENCES profiles(id) ON DELETE SET NULL,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS invitations (
        id TEXT PRIMARY KEY,
        token_hash TEXT NOT NULL UNIQUE,
        label TEXT,
        role TEXT NOT NULL DEFAULT 'member' CHECK (role IN ('admin', 'member')),
        created_by TEXT NOT NULL REFERENCES profiles(id) ON DELETE CASCADE,
        expires_at TEXT NOT NULL,
        max_uses INTEGER NOT NULL DEFAULT 1,
        current_uses INTEGER NOT NULL DEFAULT 0,
        revoked_at TEXT,
        created_at TEXT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS movies (
        id TEXT PRIMARY KEY,
        tmdb_id INTEGER UNIQUE,
        title TEXT NOT NULL,
        original_title TEXT,
        overview TEXT NOT NULL DEFAULT '',
        release_year INTEGER,
        runtime_minutes INTEGER,
        language TEXT NOT NULL DEFAULT 'en',
        poster_url TEXT,
        backdrop_url TEXT,
        rating REAL,
        cast_json TEXT NOT NULL DEFAULT '[]',
        is_published INTEGER NOT NULL DEFAULT 1,
        is_featured INTEGER NOT NULL DEFAULT 0,
        is_test_fixture INTEGER NOT NULL DEFAULT 0,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS series (
        id TEXT PRIMARY KEY,
        tmdb_id INTEGER UNIQUE,
        title TEXT NOT NULL,
        overview TEXT NOT NULL DEFAULT '',
        first_air_year INTEGER,
        language TEXT NOT NULL DEFAULT 'en',
        poster_url TEXT,
        backdrop_url TEXT,
        rating REAL,
        cast_json TEXT NOT NULL DEFAULT '[]',
        is_published INTEGER NOT NULL DEFAULT 1,
        is_featured INTEGER NOT NULL DEFAULT 0,
        is_test_fixture INTEGER NOT NULL DEFAULT 0,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS seasons (
        id TEXT PRIMARY KEY,
        series_id TEXT NOT NULL REFERENCES series(id) ON DELETE CASCADE,
        season_number INTEGER NOT NULL,
        title TEXT NOT NULL,
        overview TEXT NOT NULL DEFAULT '',
        poster_url TEXT,
        air_date TEXT,
        created_at TEXT NOT NULL,
        UNIQUE (series_id, season_number)
      );

      CREATE TABLE IF NOT EXISTS episodes (
        id TEXT PRIMARY KEY,
        series_id TEXT NOT NULL REFERENCES series(id) ON DELETE CASCADE,
        season_id TEXT NOT NULL REFERENCES seasons(id) ON DELETE CASCADE,
        episode_number INTEGER NOT NULL,
        title TEXT NOT NULL,
        overview TEXT NOT NULL DEFAULT '',
        runtime_minutes INTEGER,
        still_url TEXT,
        air_date TEXT,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL,
        UNIQUE (season_id, episode_number)
      );

      CREATE TABLE IF NOT EXISTS genres (
        id TEXT PRIMARY KEY,
        slug TEXT NOT NULL UNIQUE,
        name TEXT NOT NULL UNIQUE
      );

      CREATE TABLE IF NOT EXISTS categories (
        id TEXT PRIMARY KEY,
        slug TEXT NOT NULL UNIQUE,
        name TEXT NOT NULL,
        sort_order INTEGER NOT NULL DEFAULT 0
      );

      CREATE TABLE IF NOT EXISTS content_genres (
        content_type TEXT NOT NULL CHECK (content_type IN ('movie', 'series')),
        content_id TEXT NOT NULL,
        genre_id TEXT NOT NULL REFERENCES genres(id) ON DELETE CASCADE,
        PRIMARY KEY (content_type, content_id, genre_id)
      );

      CREATE TABLE IF NOT EXISTS content_categories (
        content_type TEXT NOT NULL CHECK (content_type IN ('movie', 'series')),
        content_id TEXT NOT NULL,
        category_id TEXT NOT NULL REFERENCES categories(id) ON DELETE CASCADE,
        PRIMARY KEY (content_type, content_id, category_id)
      );

      CREATE TABLE IF NOT EXISTS source_adapters (
        id TEXT PRIMARY KEY,
        name TEXT NOT NULL UNIQUE,
        adapter_type TEXT NOT NULL CHECK (adapter_type IN ('public_domain', 'licensed', 'personal', 'metadata_only')),
        is_enabled INTEGER NOT NULL DEFAULT 1,
        priority INTEGER NOT NULL DEFAULT 100,
        health_status TEXT NOT NULL DEFAULT 'healthy' CHECK (health_status IN ('healthy', 'degraded', 'unavailable')),
        last_sync_at TEXT,
        last_error TEXT,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS media_sources (
        id TEXT PRIMARY KEY,
        adapter_id TEXT NOT NULL REFERENCES source_adapters(id) ON DELETE RESTRICT,
        content_type TEXT NOT NULL CHECK (content_type IN ('movie', 'episode')),
        content_id TEXT NOT NULL,
        external_ref TEXT,
        priority INTEGER NOT NULL DEFAULT 100,
        health_status TEXT NOT NULL DEFAULT 'healthy' CHECK (health_status IN ('healthy', 'degraded', 'unavailable')),
        last_checked_at TEXT,
        last_error TEXT,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS media_assets (
        id TEXT PRIMARY KEY,
        source_id TEXT NOT NULL REFERENCES media_sources(id) ON DELETE CASCADE,
        storage_key_or_url TEXT NOT NULL,
        format TEXT NOT NULL CHECK (format IN ('mp4', 'webm', 'hls', 'dash', 'mkv')),
        quality_label TEXT NOT NULL DEFAULT '1080p',
        file_size_bytes INTEGER NOT NULL DEFAULT 0,
        duration_seconds INTEGER NOT NULL DEFAULT 0,
        is_drm_protected INTEGER NOT NULL DEFAULT 0,
        checksum_sha256 TEXT,
        audio_tracks_json TEXT NOT NULL DEFAULT '["en"]',
        created_at TEXT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS subtitles (
        id TEXT PRIMARY KEY,
        content_type TEXT NOT NULL CHECK (content_type IN ('movie', 'episode')),
        content_id TEXT NOT NULL,
        language_code TEXT NOT NULL,
        label TEXT NOT NULL,
        format TEXT NOT NULL CHECK (format IN ('vtt', 'srt')),
        url_or_key TEXT NOT NULL,
        is_default INTEGER NOT NULL DEFAULT 0,
        created_at TEXT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS content_rights (
        id TEXT PRIMARY KEY,
        source_id TEXT NOT NULL UNIQUE REFERENCES media_sources(id) ON DELETE CASCADE,
        license_type TEXT NOT NULL CHECK (license_type IN ('public_domain', 'licensed', 'personal_owned', 'metadata_only')),
        stream_allowed INTEGER NOT NULL DEFAULT 0,
        download_allowed INTEGER NOT NULL DEFAULT 0,
        allowed_regions_json TEXT NOT NULL DEFAULT '["GLOBAL"]',
        expires_at TEXT,
        attribution_text TEXT,
        verified_at TEXT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS watch_progress (
        id TEXT PRIMARY KEY,
        user_id TEXT NOT NULL REFERENCES profiles(id) ON DELETE CASCADE,
        content_type TEXT NOT NULL CHECK (content_type IN ('movie', 'episode')),
        content_id TEXT NOT NULL,
        position_seconds REAL NOT NULL DEFAULT 0,
        duration_seconds REAL NOT NULL DEFAULT 0,
        completed INTEGER NOT NULL DEFAULT 0,
        last_playback_at TEXT NOT NULL,
        last_synced_at TEXT NOT NULL,
        UNIQUE (user_id, content_type, content_id)
      );

      CREATE TABLE IF NOT EXISTS watchlists (
        id TEXT PRIMARY KEY,
        user_id TEXT NOT NULL REFERENCES profiles(id) ON DELETE CASCADE,
        content_type TEXT NOT NULL CHECK (content_type IN ('movie', 'series')),
        content_id TEXT NOT NULL,
        created_at TEXT NOT NULL,
        UNIQUE (user_id, content_type, content_id)
      );

      CREATE TABLE IF NOT EXISTS favorites (
        id TEXT PRIMARY KEY,
        user_id TEXT NOT NULL REFERENCES profiles(id) ON DELETE CASCADE,
        content_type TEXT NOT NULL CHECK (content_type IN ('movie', 'series')),
        content_id TEXT NOT NULL,
        created_at TEXT NOT NULL,
        UNIQUE (user_id, content_type, content_id)
      );

      CREATE TABLE IF NOT EXISTS downloads (
        id TEXT PRIMARY KEY,
        user_id TEXT NOT NULL REFERENCES profiles(id) ON DELETE CASCADE,
        asset_id TEXT NOT NULL REFERENCES media_assets(id) ON DELETE CASCADE,
        content_type TEXT NOT NULL CHECK (content_type IN ('movie', 'episode')),
        content_id TEXT NOT NULL,
        device_id TEXT NOT NULL,
        platform TEXT NOT NULL CHECK (platform IN ('android', 'web_pwa')),
        status TEXT NOT NULL CHECK (status IN ('queued', 'downloading', 'paused', 'completed', 'failed', 'deleted')),
        quality TEXT NOT NULL,
        bytes_downloaded INTEGER NOT NULL DEFAULT 0,
        total_bytes INTEGER NOT NULL DEFAULT 0,
        error_message TEXT,
        updated_at TEXT NOT NULL,
        UNIQUE (user_id, asset_id, device_id)
      );

      CREATE TABLE IF NOT EXISTS user_preferences (
        user_id TEXT PRIMARY KEY REFERENCES profiles(id) ON DELETE CASCADE,
        preferred_quality TEXT NOT NULL DEFAULT 'auto',
        autoplay_next INTEGER NOT NULL DEFAULT 1,
        subtitle_language TEXT NOT NULL DEFAULT 'en',
        subtitle_size TEXT NOT NULL DEFAULT 'medium' CHECK (subtitle_size IN ('small', 'medium', 'large')),
        audio_language TEXT NOT NULL DEFAULT 'en',
        updated_at TEXT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS activity_logs (
        id TEXT PRIMARY KEY,
        actor_id TEXT REFERENCES profiles(id) ON DELETE SET NULL,
        action TEXT NOT NULL,
        target_type TEXT NOT NULL,
        target_id TEXT,
        metadata_json TEXT NOT NULL DEFAULT '{}',
        created_at TEXT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS recommendations (
        id TEXT PRIMARY KEY,
        user_id TEXT NOT NULL REFERENCES profiles(id) ON DELETE CASCADE,
        author_name TEXT NOT NULL,
        content_type TEXT NOT NULL CHECK (content_type IN ('movie', 'series')),
        content_id TEXT NOT NULL,
        title TEXT NOT NULL,
        poster_url TEXT,
        note TEXT NOT NULL DEFAULT '',
        share_code TEXT NOT NULL UNIQUE,
        created_at TEXT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS catalog_meta (
        key TEXT PRIMARY KEY,
        value TEXT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS schema_migrations (
        version INTEGER PRIMARY KEY,
        name TEXT NOT NULL,
        applied_at TEXT NOT NULL
      );

      CREATE INDEX IF NOT EXISTS idx_watch_progress_user ON watch_progress(user_id, last_playback_at DESC);
      CREATE INDEX IF NOT EXISTS idx_media_sources_content ON media_sources(content_type, content_id);
      CREATE INDEX IF NOT EXISTS idx_media_sources_extref ON media_sources(external_ref);
      CREATE INDEX IF NOT EXISTS idx_subtitles_content ON subtitles(content_type, content_id);
      CREATE INDEX IF NOT EXISTS idx_downloads_user ON downloads(user_id, status);
      CREATE INDEX IF NOT EXISTS idx_recommendations_code ON recommendations(share_code);
    `);
  }

  createDatabaseBackup(tag = 'manual'): { backupPath: string | null; sizeBytes: number } {
    if (this.dbPath === ':memory:' || !fs.existsSync(this.dbPath)) {
      return { backupPath: null, sizeBytes: 0 };
    }
    try {
      const dir = path.dirname(this.dbPath);
      const base = path.basename(this.dbPath);
      const safeTag = tag.replace(/[^a-zA-Z0-9._-]/g, '_').slice(0, 32);
      const backupPath = path.join(dir, `${base}.bak-${safeTag}-${Date.now()}`);
      try {
        this.db.exec('PRAGMA wal_checkpoint(PASSIVE);');
      } catch {
        // Ignore checkpoint failures on read-only handles
      }
      fs.copyFileSync(this.dbPath, backupPath);
      const sizeBytes = fs.statSync(backupPath).size;

      // Retain only 3 most recent backups to keep storage clean
      const backups = fs
        .readdirSync(dir)
        .filter((f) => f.startsWith(`${base}.bak-`))
        .map((f) => ({ name: f, full: path.join(dir, f), mtime: fs.statSync(path.join(dir, f)).mtimeMs }))
        .sort((a, b) => b.mtime - a.mtime);
      for (const old of backups.slice(3)) {
        fs.rmSync(old.full, { force: true });
      }
      return { backupPath, sizeBytes };
    } catch {
      return { backupPath: null, sizeBytes: 0 };
    }
  }

  private runSchemaMigrations(): void {
    const appliedRows = this.db
      .prepare('SELECT version FROM schema_migrations')
      .all() as Array<{ version: number }>;
    const applied = new Set(appliedRows.map((r) => Number(r.version)));

    const migrations: Array<{ version: number; name: string; up: () => void }> = [
      {
        version: 1,
        name: 'baseline_core_schema',
        up: () => {
          // Baseline schema already created cleanly via initSchema()
        },
      },
      {
        version: 2,
        name: 'scrape_sources_and_runs',
        up: () => {
          this.db.exec(`
            CREATE TABLE IF NOT EXISTS scrape_sources (
              id TEXT PRIMARY KEY,
              name TEXT NOT NULL,
              enabled INTEGER NOT NULL DEFAULT 1,
              interval_minutes INTEGER NOT NULL DEFAULT 360,
              last_run_at TEXT,
              last_status TEXT NOT NULL DEFAULT 'idle' CHECK (last_status IN ('idle', 'success', 'degraded', 'failed')),
              last_error TEXT,
              items_added INTEGER NOT NULL DEFAULT 0,
              total_runs INTEGER NOT NULL DEFAULT 0,
              updated_at TEXT NOT NULL
            );

            CREATE TABLE IF NOT EXISTS scrape_runs (
              id TEXT PRIMARY KEY,
              started_at TEXT NOT NULL,
              finished_at TEXT,
              trigger_type TEXT NOT NULL CHECK (trigger_type IN ('scheduled', 'manual', 'search')),
              added_movies INTEGER NOT NULL DEFAULT 0,
              added_series INTEGER NOT NULL DEFAULT 0,
              sources_checked_json TEXT NOT NULL DEFAULT '[]',
              status TEXT NOT NULL CHECK (status IN ('success', 'partial', 'failed')),
              error_message TEXT
            );
          `);
          const now = new Date().toISOString();
          const defaultSources = [
            'Internet Archive',
            'Internet Archive TV',
            'WikiFlix',
            'GitHub Public Domain Index',
            'Cinemata',
            'RetroFlix',
            'FMHY Archives',
            'Agent-Reach Exa',
            'Agent-Reach Jina',
            'Scrapling Spider',
          ];
          const insertSource = this.db.prepare(`
            INSERT OR IGNORE INTO scrape_sources (id, name, enabled, interval_minutes, last_run_at, last_status, items_added, total_runs, updated_at)
            VALUES (?, ?, 1, 360, NULL, 'idle', 0, 0, ?)
          `);
          for (const name of defaultSources) {
            const id = name.toLowerCase().replace(/[^a-z0-9]+/g, '-');
            insertSource.run(id, name, now);
          }
        },
      },
      {
        version: 3,
        name: 'catalog_and_download_indexes',
        up: () => {
          this.db.exec(`
            CREATE INDEX IF NOT EXISTS idx_downloads_content ON downloads(content_type, content_id);
            CREATE INDEX IF NOT EXISTS idx_movies_created ON movies(created_at DESC);
            CREATE INDEX IF NOT EXISTS idx_series_created ON series(created_at DESC);
          `);
        },
      },
      {
        version: 4,
        name: 'scrape_interval_15m',
        up: () => {
          this.db.exec(`
            UPDATE scrape_sources
            SET interval_minutes = 15, updated_at = '${new Date().toISOString()}'
            WHERE interval_minutes > 15;
          `);
        },
      },
    ];

    const pending = migrations.filter((m) => !applied.has(m.version));
    if (pending.length === 0) return;

    // Pre-migration safeguard snapshot whenever upgrading an existing non-empty DB
    if (applied.size > 0) {
      this.createDatabaseBackup(`v${Math.max(...Array.from(applied))}`);
    }

    const insertMig = this.db.prepare(
      'INSERT OR REPLACE INTO schema_migrations (version, name, applied_at) VALUES (?, ?, ?)',
    );
    for (const mig of pending) {
      this.db.exec('BEGIN IMMEDIATE');
      try {
        mig.up();
        insertMig.run(mig.version, mig.name, new Date().toISOString());
        this.db.exec('COMMIT');
      } catch (err) {
        this.db.exec('ROLLBACK');
        throw err;
      }
    }
  }

  private seedFixturesIfEmpty(): void {
    const isTestEnv = Boolean(process.env.VITEST || process.env.NODE_ENV === 'test');
    const targetSeedVersion = isTestEnv ? 'test-v1' : 'strict-en-hi-spoken-only-v11';
    const verRow = this.db
      .prepare('SELECT value FROM catalog_meta WHERE key = ?')
      .get('seed_version') as { value: string } | undefined;

    if (verRow?.value !== targetSeedVersion && !isTestEnv) {
      // Purge any legacy non-movie items (NASA clips, shorts, old test fixtures) for a clean start
      this.db.exec('BEGIN IMMEDIATE');
      try {
        this.db.exec(`
          DELETE FROM subtitles;
          DELETE FROM media_assets;
          DELETE FROM content_rights;
          DELETE FROM media_sources;
          DELETE FROM episodes;
          DELETE FROM seasons;
          DELETE FROM content_genres;
          DELETE FROM content_categories;
          DELETE FROM movies;
          DELETE FROM series;
        `);
        this.db
          .prepare('INSERT OR REPLACE INTO catalog_meta (key, value) VALUES (?, ?)')
          .run('seed_version', targetSeedVersion);
        this.db.exec('COMMIT');
      } catch {
        this.db.exec('ROLLBACK');
      }
    }

    const countRow = this.db.prepare('SELECT COUNT(*) as c FROM movies').get() as { c: number };
    if (countRow.c > 0) return;

    const now = new Date().toISOString();

    const insertGenre = this.db.prepare('INSERT OR IGNORE INTO genres (id, slug, name) VALUES (?, ?, ?)');
    for (const g of SAMPLE_GENRES) insertGenre.run(g.id, g.slug, g.name);

    const insertCat = this.db.prepare(
      'INSERT OR IGNORE INTO categories (id, slug, name, sort_order) VALUES (?, ?, ?, ?)',
    );
    for (const c of SAMPLE_CATEGORIES) insertCat.run(c.id, c.slug, c.name, c.sortOrder);

    const insertAdapter = this.db.prepare(`
      INSERT OR IGNORE INTO source_adapters (id, name, adapter_type, is_enabled, priority, health_status, last_sync_at, created_at, updated_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
    `);
    for (const a of SAMPLE_ADAPTERS) {
      insertAdapter.run(a.id, a.name, a.adapterType, a.isEnabled ? 1 : 0, a.priority, a.healthStatus, now, now, now);
    }

    const insertMovie = this.db.prepare(`
      INSERT INTO movies (id, tmdb_id, title, original_title, overview, release_year, runtime_minutes, language, poster_url, backdrop_url, rating, cast_json, is_published, is_featured, is_test_fixture, created_at, updated_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 1, ?, ?, ?, ?)
    `);
    const insertCg = this.db.prepare(
      'INSERT OR IGNORE INTO content_genres (content_type, content_id, genre_id) VALUES (?, ?, ?)',
    );
    const insertCc = this.db.prepare(
      'INSERT OR IGNORE INTO content_categories (content_type, content_id, category_id) VALUES (?, ?, ?)',
    );
    const insertSource = this.db.prepare(`
      INSERT INTO media_sources (id, adapter_id, content_type, content_id, external_ref, priority, health_status, last_checked_at, created_at, updated_at)
      VALUES (?, ?, ?, ?, ?, 10, 'healthy', ?, ?, ?)
    `);
    const insertRights = this.db.prepare(`
      INSERT INTO content_rights (id, source_id, license_type, stream_allowed, download_allowed, allowed_regions_json, expires_at, attribution_text, verified_at)
      VALUES (?, ?, ?, ?, ?, '["GLOBAL"]', NULL, ?, ?)
    `);
    const insertAsset = this.db.prepare(`
      INSERT INTO media_assets (id, source_id, storage_key_or_url, format, quality_label, file_size_bytes, duration_seconds, is_drm_protected, checksum_sha256, audio_tracks_json, created_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, 0, NULL, '["en"]', ?)
    `);
    const insertSub = this.db.prepare(`
      INSERT INTO subtitles (id, content_type, content_id, language_code, label, format, url_or_key, is_default, created_at)
      VALUES (?, ?, ?, ?, ?, 'vtt', ?, ?, ?)
    `);

    if (isTestEnv) {
      for (const m of SAMPLE_MOVIES) {
      insertMovie.run(
        m.id,
        m.tmdbId,
        m.title,
        m.originalTitle,
        m.overview,
        m.releaseYear,
        m.runtimeMinutes,
        m.language,
        m.posterUrl,
        m.backdropUrl,
        m.rating,
        JSON.stringify(m.cast),
        m.isFeatured ? 1 : 0,
        m.isTestFixture ? 1 : 0,
        now,
        now,
      );
      for (const gId of m.genres) insertCg.run('movie', m.id, gId);
      for (const cId of m.categories) insertCc.run('movie', m.id, cId);

      insertSource.run(m.source.id, m.source.adapterId, 'movie', m.id, `fixture:${m.id}`, now, now, now);
      insertRights.run(
        `rights-${m.source.id}`,
        m.source.id,
        m.source.licenseType,
        m.source.streamAllowed ? 1 : 0,
        m.source.downloadAllowed ? 1 : 0,
        m.source.attributionText,
        now,
      );
      insertAsset.run(
        m.source.assetId,
        m.source.id,
        m.source.storageKeyOrUrl,
        m.source.format,
        m.source.qualityLabel,
        m.source.fileSizeBytes,
        m.source.durationSeconds,
        now,
      );

      if (m.source.streamAllowed) {
        insertSub.run(`sub-${m.id}-en`, 'movie', m.id, 'en', 'English', 'local://fixtures/media/sample-en.vtt', 1, now);
        insertSub.run(`sub-${m.id}-es`, 'movie', m.id, 'es', 'Español', 'local://fixtures/media/sample-es.vtt', 0, now);
      }
    }
    }

    const insertSeries = this.db.prepare(`
      INSERT INTO series (id, tmdb_id, title, overview, first_air_year, language, poster_url, backdrop_url, rating, cast_json, is_published, is_featured, is_test_fixture, created_at, updated_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 1, ?, ?, ?, ?)
    `);
    const insertSeason = this.db.prepare(`
      INSERT INTO seasons (id, series_id, season_number, title, overview, poster_url, air_date, created_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?)
    `);
    const insertEpisode = this.db.prepare(`
      INSERT INTO episodes (id, series_id, season_id, episode_number, title, overview, runtime_minutes, still_url, air_date, created_at, updated_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `);

    if (isTestEnv) {
      for (const s of SAMPLE_SERIES) {
        this.insertSampleSeriesRow(s, insertSeries, insertCg, insertCc, insertSeason, insertEpisode, insertSource, insertRights, insertAsset, insertSub, now);
      }
    }

    // Populate pre-scraped verified feature movies and series immediately on fresh DB startup
    this.db.exec('BEGIN IMMEDIATE');
    try {
      const featuredWithSubs2020 = SCRAPED_SEED.movies.findIndex(
        (m) => (m.releaseYear || 0) >= 2020 && ((m.subtitles?.length || 0) > 0 || Boolean(m.subtitleUrl)),
      );
      const featuredWithSubsModern = SCRAPED_SEED.movies.findIndex(
        (m) => (m.releaseYear || 0) >= 2000 && ((m.subtitles?.length || 0) > 0 || Boolean(m.subtitleUrl)),
      );
      const featuredWithAnySubs = SCRAPED_SEED.movies.findIndex(
        (m) => (m.subtitles?.length || 0) > 0 || Boolean(m.subtitleUrl),
      );
      const featuredIndex =
        featuredWithSubs2020 >= 0
          ? featuredWithSubs2020
          : featuredWithSubsModern >= 0
            ? featuredWithSubsModern
            : featuredWithAnySubs >= 0
              ? featuredWithAnySubs
              : 0;
      for (let i = 0; i < SCRAPED_SEED.movies.length; i += 1) {
        this.insertScrapedMovieTx(SCRAPED_SEED.movies[i], i === featuredIndex);
      }
      for (const s of SCRAPED_SEED.series) {
        this.insertScrapedSeriesTx(s);
      }
      this.db
        .prepare('INSERT OR REPLACE INTO catalog_meta (key, value) VALUES (?, ?)')
        .run('seed_version', targetSeedVersion);
      this.db.exec('COMMIT');
    } catch {
      this.db.exec('ROLLBACK');
    }
  }

  private insertSampleSeriesRow(
    s: (typeof SAMPLE_SERIES)[number],
    insertSeries: ReturnType<DatabaseSync['prepare']>,
    insertCg: ReturnType<DatabaseSync['prepare']>,
    insertCc: ReturnType<DatabaseSync['prepare']>,
    insertSeason: ReturnType<DatabaseSync['prepare']>,
    insertEpisode: ReturnType<DatabaseSync['prepare']>,
    insertSource: ReturnType<DatabaseSync['prepare']>,
    insertRights: ReturnType<DatabaseSync['prepare']>,
    insertAsset: ReturnType<DatabaseSync['prepare']>,
    insertSub: ReturnType<DatabaseSync['prepare']>,
    now: string,
  ): void {
    insertSeries.run(
      s.id,
      s.tmdbId,
      s.title,
      s.overview,
      s.firstAirYear,
      s.language,
      s.posterUrl,
      s.backdropUrl,
      s.rating,
      JSON.stringify(s.cast),
      s.isFeatured ? 1 : 0,
      s.isTestFixture ? 1 : 0,
      now,
      now,
    );
    for (const gId of s.genres) insertCg.run('series', s.id, gId);
    for (const cId of s.categories) insertCc.run('series', s.id, cId);

    for (const sea of s.seasons) {
      insertSeason.run(sea.id, s.id, sea.seasonNumber, sea.title, sea.overview, s.posterUrl, '2023-10-01', now);
      for (const ep of sea.episodes) {
        insertEpisode.run(
          ep.id,
          s.id,
          sea.id,
          ep.episodeNumber,
          ep.title,
          ep.overview,
          ep.runtimeMinutes,
          ep.stillUrl,
          ep.airDate,
          now,
          now,
        );
        insertSource.run(ep.sourceId, 'adapter-pd', 'episode', ep.id, `fixture:${ep.id}`, now, now, now);
        insertRights.run(
          `rights-${ep.sourceId}`,
          ep.sourceId,
          'public_domain',
          1,
          1,
          'Open Anthology CC-BY (Test Fixture Stream)',
          now,
        );
        insertAsset.run(
          ep.assetId,
          ep.sourceId,
          ep.storageKeyOrUrl,
          'mp4',
          '1080p',
          ep.fileSizeBytes,
          ep.durationSeconds,
          now,
        );
        insertSub.run(`sub-${ep.id}-en`, 'episode', ep.id, 'en', 'English', 'local://fixtures/media/sample-en.vtt', 1, now);
      }
    }
  }

  // ---------------- AUTH & PROFILES ----------------

  ensurePermanentAdmin(): void {
    const username = 's.adhikari';
    const email = 's.adhikari8107@gmail.com';
    const password = 'admin';
    const now = new Date().toISOString();

    const existing = this.db
      .prepare('SELECT * FROM profiles WHERE LOWER(display_name) = ? OR LOWER(email) = ? LIMIT 1')
      .get(username.toLowerCase(), email) as ProfileRow | undefined;

    if (!existing) {
      const id = crypto.randomUUID();
      const passwordHash = hashPasswordSync(password);
      this.db
        .prepare(
          `INSERT INTO profiles (id, email, display_name, password_hash, role, status, session_version, invited_by, created_at, updated_at)
           VALUES (?, ?, ?, ?, 'admin', 'active', 1, NULL, ?, ?)`,
        )
        .run(id, email, username, passwordHash, now, now);
      this.db
        .prepare(
          `INSERT OR IGNORE INTO user_preferences (user_id, preferred_quality, autoplay_next, subtitle_language, subtitle_size, audio_language, updated_at)
           VALUES (?, 'auto', 1, 'en', 'medium', 'en', ?)`,
        )
        .run(id, now);
      return;
    }

    const expectedKey = existing.password_hash.split('$');
    let passwordMatches = false;
    if (expectedKey.length === 3 && expectedKey[0] === 'scrypt') {
      const derived = crypto.scryptSync(password, expectedKey[1], 64, { N: 16384, r: 8, p: 1 });
      const stored = Buffer.from(expectedKey[2], 'hex');
      passwordMatches = stored.length === derived.length && crypto.timingSafeEqual(stored, derived);
    }

    if (
      existing.display_name !== username ||
      existing.role !== 'admin' ||
      existing.status !== 'active' ||
      !passwordMatches
    ) {
      const newHash = passwordMatches ? existing.password_hash : hashPasswordSync(password);
      this.db
        .prepare(
          `UPDATE profiles
           SET display_name = ?, role = 'admin', status = 'active', password_hash = ?, updated_at = ?
           WHERE id = ?`,
        )
        .run(username, newHash, now, existing.id);
    }
  }

  hasAnyAdmin(): boolean {
    const row = this.db.prepare(`SELECT COUNT(*) as c FROM profiles WHERE role = 'admin'`).get() as { c: number };
    return row.c > 0;
  }

  async bootstrapAdmin(email: string, displayName: string, password: string): Promise<UserProfile> {
    if (this.hasAnyAdmin()) {
      throw new Error('Administrator account already initialized.');
    }
    const id = crypto.randomUUID();
    const now = new Date().toISOString();
    const passwordHash = await hashPassword(password);

    this.db.exec('BEGIN IMMEDIATE');
    try {
      const check = this.db.prepare(`SELECT COUNT(*) as c FROM profiles WHERE role = 'admin'`).get() as { c: number };
      if (check.c > 0) {
        throw new Error('Administrator account already initialized.');
      }
      this.db
        .prepare(
          `INSERT INTO profiles (id, email, display_name, password_hash, role, status, session_version, invited_by, created_at, updated_at)
           VALUES (?, ?, ?, ?, 'admin', 'active', 1, NULL, ?, ?)`,
        )
        .run(id, email.toLowerCase().trim(), displayName.trim(), passwordHash, now, now);

      this.db
        .prepare(
          `INSERT INTO user_preferences (user_id, preferred_quality, autoplay_next, subtitle_language, subtitle_size, audio_language, updated_at)
           VALUES (?, 'auto', 1, 'en', 'medium', 'en', ?)`,
        )
        .run(id, now);

      this.logActivity(id, 'admin.bootstrap', 'profile', id, { email: email.toLowerCase().trim() });
      this.db.exec('COMMIT');
    } catch (err) {
      this.db.exec('ROLLBACK');
      throw err;
    }

    return this.getProfileById(id)!;
  }

  async registerMember(username: string, password: string, email?: string): Promise<UserProfile> {
    const cleanName = username.trim();
    const cleanEmail = (email?.trim() || `${cleanName.toLowerCase().replace(/[^a-z0-9._-]/g, '_')}@member.cinema.local`).toLowerCase();
    const passwordHash = await hashPassword(password);
    const now = new Date().toISOString();
    const userId = crypto.randomUUID();

    this.db.exec('BEGIN IMMEDIATE');
    try {
      const dupName = this.db
        .prepare('SELECT id FROM profiles WHERE LOWER(display_name) = ? OR LOWER(email) = ?')
        .get(cleanName.toLowerCase(), cleanEmail);
      if (dupName) {
        throw new Error('An account with that username or email already exists.');
      }

      this.db
        .prepare(
          `INSERT INTO profiles (id, email, display_name, password_hash, role, status, session_version, invited_by, created_at, updated_at)
           VALUES (?, ?, ?, ?, 'member', 'active', 1, NULL, ?, ?)`,
        )
        .run(userId, cleanEmail, cleanName, passwordHash, now, now);

      this.db
        .prepare(
          `INSERT INTO user_preferences (user_id, preferred_quality, autoplay_next, subtitle_language, subtitle_size, audio_language, updated_at)
           VALUES (?, 'auto', 1, 'en', 'medium', 'en', ?)`,
        )
        .run(userId, now);

      this.logActivity(userId, 'auth.register', 'profile', userId, { username: cleanName });
      this.db.exec('COMMIT');
    } catch (err) {
      this.db.exec('ROLLBACK');
      throw err;
    }

    return this.getProfileById(userId)!;
  }

  async authenticateUser(identifier: string, password: string): Promise<{ profile: UserProfile | null; reason?: string }> {
    const normalized = identifier.toLowerCase().trim();
    let row = this.db
      .prepare('SELECT * FROM profiles WHERE LOWER(email) = ?')
      .get(normalized) as ProfileRow | undefined;

    if (!row) {
      const byName = this.db
        .prepare('SELECT * FROM profiles WHERE LOWER(display_name) = ?')
        .all(normalized) as unknown as ProfileRow[];
      if (byName.length === 1) {
        row = byName[0];
      }
    }

    if (!row) {
      return { profile: null, reason: 'Invalid username/email or password.' };
    }
    const valid = await verifyPassword(password, row.password_hash);
    if (!valid) {
      return { profile: null, reason: 'Invalid username/email or password.' };
    }
    if (row.status === 'suspended') {
      return { profile: null, reason: 'Account is suspended.' };
    }

    this.logActivity(row.id, 'auth.login', 'profile', row.id, {});
    return { profile: this.mapProfile(row) };
  }

  getProfileById(id: string): UserProfile | null {
    const row = this.db.prepare('SELECT * FROM profiles WHERE id = ?').get(id) as ProfileRow | undefined;
    return row ? this.mapProfile(row) : null;
  }

  listProfiles(): UserProfile[] {
    const rows = this.db.prepare('SELECT * FROM profiles ORDER BY created_at DESC').all() as unknown as ProfileRow[];
    return rows.map((r) => this.mapProfile(r));
  }

  incrementSessionVersion(userId: string): number {
    const now = new Date().toISOString();
    this.db
      .prepare('UPDATE profiles SET session_version = session_version + 1, updated_at = ? WHERE id = ?')
      .run(now, userId);
    const updated = this.getProfileById(userId);
    this.logActivity(userId, 'auth.revoke_all_sessions', 'profile', userId, {});
    return updated?.sessionVersion ?? 1;
  }

  updateUserStatus(actorId: string, targetUserId: string, status: UserStatus): UserProfile | null {
    const now = new Date().toISOString();
    this.db
      .prepare(
        'UPDATE profiles SET status = ?, session_version = session_version + 1, updated_at = ? WHERE id = ?',
      )
      .run(status, now, targetUserId);
    this.logActivity(actorId, `admin.user_${status}`, 'profile', targetUserId, {});
    return this.getProfileById(targetUserId);
  }

  async resetPassword(userId: string, newPassword: string): Promise<void> {
    const hash = await hashPassword(newPassword);
    const now = new Date().toISOString();
    this.db
      .prepare('UPDATE profiles SET password_hash = ?, session_version = session_version + 1, updated_at = ? WHERE id = ?')
      .run(hash, now, userId);
    this.logActivity(userId, 'auth.password_reset', 'profile', userId, {});
  }

  // ---------------- INVITATIONS ----------------

  createInvitation(
    createdBy: string,
    opts: { label?: string; role?: UserRole; maxUses?: number; expiresInHours?: number },
  ): { invitation: InvitationRecord; rawToken: string } {
    const { rawToken, tokenHash } = generateInvitationToken();
    const id = crypto.randomUUID();
    const now = new Date();
    const expiresAt = new Date(now.getTime() + (opts.expiresInHours ?? 72) * 3600 * 1000).toISOString();
    const role: UserRole = opts.role === 'admin' ? 'admin' : 'member';
    const maxUses = Math.max(1, Math.min(100, opts.maxUses ?? 1));

    this.db
      .prepare(
        `INSERT INTO invitations (id, token_hash, label, role, created_by, expires_at, max_uses, current_uses, revoked_at, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, 0, NULL, ?)`,
      )
      .run(id, tokenHash, opts.label?.trim() || null, role, createdBy, expiresAt, maxUses, now.toISOString());

    this.logActivity(createdBy, 'admin.invitation_create', 'invitation', id, { maxUses, role, expiresAt });

    const record = this.db.prepare('SELECT * FROM invitations WHERE id = ?').get(id) as Record<string, unknown>;
    return { invitation: this.mapInvitation(record), rawToken };
  }

  validateInvitationToken(rawToken: string): { valid: boolean; invitation?: InvitationRecord; reason?: string } {
    const tokenHash = hashInvitationToken(rawToken);
    const row = this.db.prepare('SELECT * FROM invitations WHERE token_hash = ?').get(tokenHash) as
      | Record<string, unknown>
      | undefined;
    if (!row) {
      return { valid: false, reason: 'Invalid invitation token.' };
    }
    const inv = this.mapInvitation(row);
    if (inv.revokedAt) {
      return { valid: false, reason: 'This invitation has been revoked.' };
    }
    if (Date.parse(inv.expiresAt) <= Date.now()) {
      return { valid: false, reason: 'This invitation has expired.' };
    }
    if (inv.currentUses >= inv.maxUses) {
      return { valid: false, reason: 'This invitation has reached its usage limit.' };
    }
    return { valid: true, invitation: inv };
  }

  async redeemInvitation(
    rawToken: string,
    email: string,
    displayName: string,
    password: string,
  ): Promise<UserProfile> {
    const normalizedEmail = email.toLowerCase().trim();
    const passwordHash = await hashPassword(password);
    const tokenHash = hashInvitationToken(rawToken);
    const now = new Date().toISOString();
    const userId = crypto.randomUUID();

    this.db.exec('BEGIN IMMEDIATE');
    try {
      const row = this.db.prepare('SELECT * FROM invitations WHERE token_hash = ?').get(tokenHash) as
        | Record<string, unknown>
        | undefined;
      if (!row) throw new Error('Invalid invitation token.');
      const inv = this.mapInvitation(row);
      if (inv.revokedAt) throw new Error('This invitation has been revoked.');
      if (Date.parse(inv.expiresAt) <= Date.now()) throw new Error('This invitation has expired.');
      if (inv.currentUses >= inv.maxUses) throw new Error('Invitation usage limit reached.');

      const existing = this.db.prepare('SELECT id FROM profiles WHERE email = ?').get(normalizedEmail);
      if (existing) throw new Error('An account with this email already exists.');

      const updateRes = this.db
        .prepare(
          'UPDATE invitations SET current_uses = current_uses + 1 WHERE id = ? AND current_uses < max_uses AND revoked_at IS NULL',
        )
        .run(inv.id);
      if (updateRes.changes === 0) throw new Error('Invitation could not be redeemed.');

      this.db
        .prepare(
          `INSERT INTO profiles (id, email, display_name, password_hash, role, status, session_version, invited_by, created_at, updated_at)
           VALUES (?, ?, ?, ?, ?, 'active', 1, ?, ?, ?)`,
        )
        .run(userId, normalizedEmail, displayName.trim(), passwordHash, inv.role, inv.createdBy, now, now);

      this.db
        .prepare(
          `INSERT INTO user_preferences (user_id, preferred_quality, autoplay_next, subtitle_language, subtitle_size, audio_language, updated_at)
           VALUES (?, 'auto', 1, 'en', 'medium', 'en', ?)`,
        )
        .run(userId, now);

      this.logActivity(userId, 'auth.invitation_redeemed', 'invitation', inv.id, { email: normalizedEmail });
      this.db.exec('COMMIT');
    } catch (err) {
      this.db.exec('ROLLBACK');
      throw err;
    }

    return this.getProfileById(userId)!;
  }

  listInvitations(): InvitationRecord[] {
    const rows = this.db.prepare('SELECT * FROM invitations ORDER BY created_at DESC').all() as Array<
      Record<string, unknown>
    >;
    return rows.map((r) => this.mapInvitation(r));
  }

  revokeInvitation(actorId: string, invitationId: string): InvitationRecord | null {
    const now = new Date().toISOString();
    this.db.prepare('UPDATE invitations SET revoked_at = ? WHERE id = ?').run(now, invitationId);
    this.logActivity(actorId, 'admin.invitation_revoke', 'invitation', invitationId, {});
    const row = this.db.prepare('SELECT * FROM invitations WHERE id = ?').get(invitationId) as
      | Record<string, unknown>
      | undefined;
    return row ? this.mapInvitation(row) : null;
  }

  // ---------------- CATALOGUE & SOURCES ----------------

  private getAvailability(contentType: 'movie' | 'episode', contentId: string) {
    const sources = this.getSourcesForContent(contentType, contentId);
    const adapters = new Map(this.listAdapters().map((a) => [a.id, a]));
    let playable = false;
    let downloadable = false;
    let licenseType: LicenseType | null = null;
    let attributionText: string | null = null;
    const formats = new Set<MediaFormat>();
    const qualities = new Set<string>();
    let maxFileSizeBytes = 0;

    for (const s of sources) {
      const adapter = adapters.get(s.adapterId);
      if (!adapter || !adapter.isEnabled || s.healthStatus === 'unavailable') continue;
      const expired = s.rights.expiresAt ? Date.parse(s.rights.expiresAt) <= Date.now() : false;
      if (!licenseType) {
        licenseType = s.rights.licenseType;
        attributionText = s.rights.attributionText;
      }
      if (!expired && s.rights.streamAllowed && s.rights.licenseType !== 'metadata_only') {
        playable = true;
        licenseType = s.rights.licenseType;
        attributionText = s.rights.attributionText;
        for (const a of s.assets) {
          formats.add(a.format);
          qualities.add(a.qualityLabel);
          if (a.fileSizeBytes > maxFileSizeBytes) maxFileSizeBytes = a.fileSizeBytes;
        }
        if (s.rights.downloadAllowed && s.assets.some((a) => !a.isDrmProtected)) {
          downloadable = true;
        }
      }
    }

    return {
      playable,
      downloadable,
      licenseType,
      attributionText,
      formats: Array.from(formats),
      qualities: Array.from(qualities),
      maxFileSizeBytes,
    };
  }

  listMovies(includeUnpublished = false): MovieItem[] {
    const rows = (
      includeUnpublished
        ? this.db
            .prepare(
              'SELECT * FROM movies ORDER BY is_test_fixture ASC, is_featured DESC, COALESCE(release_year, 0) DESC, created_at DESC',
            )
            .all()
        : this.db
            .prepare(
              'SELECT * FROM movies WHERE is_published = 1 ORDER BY is_test_fixture ASC, is_featured DESC, COALESCE(release_year, 0) DESC, created_at DESC',
            )
            .all()
    ) as Array<Record<string, unknown>>;
    return rows.map((r) => this.mapMovie(r));
  }

  getMovieById(id: string): MovieItem | null {
    const row = this.db.prepare('SELECT * FROM movies WHERE id = ?').get(id) as Record<string, unknown> | undefined;
    return row ? this.mapMovie(row) : null;
  }

  listSeries(includeUnpublished = false): SeriesItem[] {
    const rows = (
      includeUnpublished
        ? this.db
            .prepare(
              'SELECT * FROM series ORDER BY is_test_fixture ASC, is_featured DESC, COALESCE(first_air_year, 0) DESC, created_at DESC',
            )
            .all()
        : this.db
            .prepare(
              'SELECT * FROM series WHERE is_published = 1 ORDER BY is_test_fixture ASC, is_featured DESC, COALESCE(first_air_year, 0) DESC, created_at DESC',
            )
            .all()
    ) as Array<Record<string, unknown>>;
    return rows.map((r) => this.mapSeries(r));
  }

  getSeriesById(id: string): SeriesItem | null {
    const row = this.db.prepare('SELECT * FROM series WHERE id = ?').get(id) as Record<string, unknown> | undefined;
    return row ? this.mapSeries(row) : null;
  }

  hasScrapedContent(): boolean {
    const row = this.db.prepare('SELECT COUNT(*) as c FROM movies WHERE is_test_fixture = 0').get() as { c: number };
    return row.c > 0;
  }

  private insertScrapedMovieTx(m: ScrapedMovieCandidate, isFeatured = false): boolean {
    if (m.durationSeconds < MIN_FEATURE_MOVIE_SECONDS) return false;
    if (
      STRICT_NON_MOVIE_OR_SERIES_RX.test(`${m.title} ${m.overview}`) ||
      STRICT_MOVIE_ONLY_EXCLUSION_RX.test(`${m.title} ${m.overview}`)
    ) {
      return false;
    }
    const candidateAudio = Array.from(
      new Set([
        ...(m.audioTracks || []),
        ...(m.alternateAssets || []).flatMap((a) => a.audioTracks || []),
      ]),
    ).map((a) => normalizeLanguageCode(a, '')).filter(isEnglishOrHindiCode);
    if (
      !isEnglishOrHindiCompatible({
        language: m.language,
        audioTracks: candidateAudio,
        title: m.title,
        overview: m.overview,
        streamUrl: m.streamUrl,
      })
    ) {
      return false;
    }
    const existingSource = this.db
      .prepare('SELECT id FROM media_sources WHERE external_ref = ? LIMIT 1')
      .get(m.externalRef) as { id: string } | undefined;
    if (existingSource) return false;

    const id = crypto.randomUUID();
    const sourceId = crypto.randomUUID();
    const assetId = crypto.randomUUID();
    const now = new Date().toISOString();
    const normLang = normalizeLanguageCode(m.language, 'en');

    this.db
      .prepare(
        `INSERT INTO movies (id, tmdb_id, title, original_title, overview, release_year, runtime_minutes, language, poster_url, backdrop_url, rating, cast_json, is_published, is_featured, is_test_fixture, created_at, updated_at)
         VALUES (?, NULL, ?, ?, ?, ?, ?, ?, ?, ?, ?, '[]', 1, ?, 0, ?, ?)`,
      )
      .run(
        id,
        m.title,
        m.title,
        m.overview,
        m.releaseYear,
        m.runtimeMinutes,
        normLang,
        m.posterUrl,
        m.backdropUrl,
        m.rating,
        isFeatured ? 1 : 0,
        now,
        now,
      );

    for (const genreName of m.genres) {
      const slug = genreName.toLowerCase().replace(/[^a-z0-9]+/g, '-');
      const gRow = this.db.prepare('SELECT id FROM genres WHERE slug = ?').get(slug) as { id: string } | undefined;
      const genreId = gRow?.id || `genre-${slug}`;
      if (!gRow) {
        this.db.prepare('INSERT OR IGNORE INTO genres (id, slug, name) VALUES (?, ?, ?)').run(genreId, slug, genreName);
      }
      this.db
        .prepare('INSERT OR IGNORE INTO content_genres (content_type, content_id, genre_id) VALUES (?, ?, ?)')
        .run('movie', id, genreId);
    }

    this.db
      .prepare(
        `INSERT INTO media_sources (id, adapter_id, content_type, content_id, external_ref, priority, health_status, last_checked_at, created_at, updated_at)
         VALUES (?, 'adapter-pd', 'movie', ?, ?, 5, 'healthy', ?, ?, ?)`,
      )
      .run(sourceId, id, m.externalRef, now, now, now);

    this.db
      .prepare(
        `INSERT INTO content_rights (id, source_id, license_type, stream_allowed, download_allowed, allowed_regions_json, expires_at, attribution_text, verified_at)
         VALUES (?, ?, 'public_domain', 1, 1, '["GLOBAL"]', NULL, ?, ?)`,
      )
      .run(crypto.randomUUID(), sourceId, m.attributionText, now);

    const primaryAudioTracksRaw = (m.audioTracks && m.audioTracks.length > 0 ? m.audioTracks : [normLang])
      .map((a) => normalizeLanguageCode(a, ''))
      .filter(isEnglishOrHindiCode);
    const primaryAudioTracks = primaryAudioTracksRaw.length > 0 ? primaryAudioTracksRaw : [normLang];
    const insertAssetStmt = this.db.prepare(
      `INSERT INTO media_assets (id, source_id, storage_key_or_url, format, quality_label, file_size_bytes, duration_seconds, is_drm_protected, audio_tracks_json, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, 0, ?, ?)`,
    );
    insertAssetStmt.run(
      assetId,
      sourceId,
      m.streamUrl,
      m.format,
      m.qualityLabel,
      m.fileSizeBytes,
      m.durationSeconds,
      JSON.stringify(primaryAudioTracks),
      now,
    );

    for (const alt of m.alternateAssets || []) {
      if (!alt.streamUrl || alt.streamUrl === m.streamUrl) continue;
      const altAudio = (alt.audioTracks || [])
        .map((a) => normalizeLanguageCode(a, ''))
        .filter(isEnglishOrHindiCode);
      if (alt.audioTracks && alt.audioTracks.length > 0 && altAudio.length === 0) continue;
      insertAssetStmt.run(
        crypto.randomUUID(),
        sourceId,
        alt.streamUrl,
        alt.format,
        alt.qualityLabel,
        alt.fileSizeBytes,
        alt.durationSeconds,
        JSON.stringify(altAudio.length > 0 ? altAudio : primaryAudioTracks),
        now,
      );
    }

    const subs = (
      m.subtitles && m.subtitles.length > 0
        ? m.subtitles
        : m.subtitleUrl
          ? [
              {
                languageCode: 'en',
                label: getLanguageLabel('en'),
                format: (m.subtitleUrl.toLowerCase().endsWith('.srt') ? 'srt' : 'vtt') as 'vtt' | 'srt',
                url: m.subtitleUrl,
              },
            ]
          : []
    ).filter((sub) => isEnglishOrHindiCode(sub.languageCode));

    subs.forEach((sub, idx) => {
      const code = normalizeLanguageCode(sub.languageCode, 'en');
      this.db
        .prepare(
          `INSERT INTO subtitles (id, content_type, content_id, language_code, label, format, url_or_key, is_default, created_at)
           VALUES (?, 'movie', ?, ?, ?, ?, ?, ?, ?)`,
        )
        .run(
          crypto.randomUUID(),
          id,
          code,
          sub.label || getLanguageLabel(code),
          sub.format === 'srt' ? 'srt' : 'vtt',
          sub.url,
          idx === 0 ? 1 : 0,
          now,
        );
    });

    return true;
  }

  upsertScrapedMovie(m: ScrapedMovieCandidate): boolean {
    this.db.exec('BEGIN IMMEDIATE');
    try {
      const inserted = this.insertScrapedMovieTx(m, false);
      this.db.exec('COMMIT');
      return inserted;
    } catch {
      this.db.exec('ROLLBACK');
      return false;
    }
  }

  private insertScrapedSeriesTx(s: ScrapedSeriesCandidate): boolean {
    const validEpisodes = s.episodes.filter((ep) => ep.durationSeconds >= MIN_SERIES_EPISODE_SECONDS);
    if (validEpisodes.length < MIN_SERIES_EPISODES) return false;
    if (STRICT_NON_MOVIE_OR_SERIES_RX.test(`${s.title} ${s.overview}`)) return false;
    const seriesAudio = Array.from(
      new Set(
        validEpisodes.flatMap((ep) => [
          ...(ep.audioTracks || []),
          ...(ep.alternateAssets || []).flatMap((a) => a.audioTracks || []),
        ]),
      ),
    ).map((a) => normalizeLanguageCode(a, '')).filter(isEnglishOrHindiCode);
    if (
      !isEnglishOrHindiCompatible({
        language: s.language,
        audioTracks: seriesAudio,
        title: s.title,
        overview: s.overview,
        streamUrl: validEpisodes[0]?.streamUrl,
      })
    ) {
      return false;
    }
    const existingSource = this.db
      .prepare('SELECT id FROM media_sources WHERE external_ref LIKE ? LIMIT 1')
      .get(`${s.externalRef}:%`) as { id: string } | undefined;
    if (existingSource) return false;

    const seriesId = crypto.randomUUID();
    const now = new Date().toISOString();
    const normLang = normalizeLanguageCode(s.language, 'en');

    this.db
      .prepare(
        `INSERT INTO series (id, tmdb_id, title, overview, first_air_year, language, poster_url, backdrop_url, rating, cast_json, is_published, is_featured, is_test_fixture, created_at, updated_at)
         VALUES (?, NULL, ?, ?, ?, ?, ?, ?, ?, '[]', 1, 0, 0, ?, ?)`,
      )
      .run(seriesId, s.title, s.overview, s.firstAirYear, normLang, s.posterUrl, s.backdropUrl, s.rating, now, now);

    for (const genreName of s.genres) {
      const slug = genreName.toLowerCase().replace(/[^a-z0-9]+/g, '-');
      const gRow = this.db.prepare('SELECT id FROM genres WHERE slug = ?').get(slug) as { id: string } | undefined;
      const genreId = gRow?.id || `genre-${slug}`;
      if (!gRow) {
        this.db.prepare('INSERT OR IGNORE INTO genres (id, slug, name) VALUES (?, ?, ?)').run(genreId, slug, genreName);
      }
      this.db
        .prepare('INSERT OR IGNORE INTO content_genres (content_type, content_id, genre_id) VALUES (?, ?, ?)')
        .run('series', seriesId, genreId);
    }

    const seasonMap = new Map<number, string>();
    const getOrCreateSeasonId = (seasonNum: number): string => {
      const existing = seasonMap.get(seasonNum);
      if (existing) return existing;
      const newSeasonId = crypto.randomUUID();
      this.db
        .prepare(
          `INSERT INTO seasons (id, series_id, season_number, title, overview, poster_url, air_date, created_at)
           VALUES (?, ?, ?, ?, ?, ?, NULL, ?)`,
        )
        .run(newSeasonId, seriesId, seasonNum, `Season ${seasonNum}`, s.overview, s.posterUrl, now);
      seasonMap.set(seasonNum, newSeasonId);
      return newSeasonId;
    };

    for (const ep of validEpisodes) {
      const seasonNum = ep.seasonNumber ?? 1;
      const seasonId = getOrCreateSeasonId(seasonNum);
      const epId = crypto.randomUUID();
      const sourceId = crypto.randomUUID();
      const assetId = crypto.randomUUID();
      this.db
        .prepare(
          `INSERT INTO episodes (id, series_id, season_id, episode_number, title, overview, runtime_minutes, still_url, air_date, created_at, updated_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, NULL, ?, ?)`,
        )
        .run(epId, seriesId, seasonId, ep.episodeNumber, ep.title, ep.overview, ep.runtimeMinutes, ep.stillUrl, now, now);

      this.db
        .prepare(
          `INSERT INTO media_sources (id, adapter_id, content_type, content_id, external_ref, priority, health_status, last_checked_at, created_at, updated_at)
           VALUES (?, 'adapter-pd', 'episode', ?, ?, 5, 'healthy', ?, ?, ?)`,
        )
        .run(sourceId, epId, `${s.externalRef}:s${seasonNum}ep${ep.episodeNumber}`, now, now, now);

      this.db
        .prepare(
          `INSERT INTO content_rights (id, source_id, license_type, stream_allowed, download_allowed, allowed_regions_json, expires_at, attribution_text, verified_at)
           VALUES (?, ?, 'public_domain', 1, 1, '["GLOBAL"]', NULL, ?, ?)`,
        )
        .run(crypto.randomUUID(), sourceId, `${s.sourceSite} (Public Domain)`, now);

      const epAudioTracksRaw = (ep.audioTracks && ep.audioTracks.length > 0 ? ep.audioTracks : [normLang])
        .map((a) => normalizeLanguageCode(a, ''))
        .filter(isEnglishOrHindiCode);
      const epAudioTracks = epAudioTracksRaw.length > 0 ? epAudioTracksRaw : [normLang];
      const insertEpAsset = this.db.prepare(
        `INSERT INTO media_assets (id, source_id, storage_key_or_url, format, quality_label, file_size_bytes, duration_seconds, is_drm_protected, audio_tracks_json, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, 0, ?, ?)`,
      );
      insertEpAsset.run(
        assetId,
        sourceId,
        ep.streamUrl,
        ep.format,
        '720p',
        ep.fileSizeBytes,
        ep.durationSeconds,
        JSON.stringify(epAudioTracks),
        now,
      );

      for (const alt of ep.alternateAssets || []) {
        if (!alt.streamUrl || alt.streamUrl === ep.streamUrl) continue;
        const altEpAudio = (alt.audioTracks || [])
          .map((a) => normalizeLanguageCode(a, ''))
          .filter(isEnglishOrHindiCode);
        if (alt.audioTracks && alt.audioTracks.length > 0 && altEpAudio.length === 0) continue;
        insertEpAsset.run(
          crypto.randomUUID(),
          sourceId,
          alt.streamUrl,
          alt.format,
          alt.qualityLabel || '720p',
          alt.fileSizeBytes,
          alt.durationSeconds,
          JSON.stringify(altEpAudio.length > 0 ? altEpAudio : epAudioTracks),
          now,
        );
      }

      (ep.subtitles || [])
        .filter((sub) => isEnglishOrHindiCode(sub.languageCode))
        .forEach((sub, idx) => {
          const code = normalizeLanguageCode(sub.languageCode, normLang);
          this.db
            .prepare(
              `INSERT INTO subtitles (id, content_type, content_id, language_code, label, format, url_or_key, is_default, created_at)
               VALUES (?, 'episode', ?, ?, ?, ?, ?, ?, ?)`,
            )
            .run(
              crypto.randomUUID(),
              epId,
              code,
              sub.label || getLanguageLabel(code),
              sub.format === 'srt' ? 'srt' : 'vtt',
              sub.url,
              idx === 0 ? 1 : 0,
              now,
            );
        });
    }

    return true;
  }

  upsertScrapedSeries(s: ScrapedSeriesCandidate): boolean {
    this.db.exec('BEGIN IMMEDIATE');
    try {
      const inserted = this.insertScrapedSeriesTx(s);
      this.db.exec('COMMIT');
      return inserted;
    } catch {
      this.db.exec('ROLLBACK');
      return false;
    }
  }

  pruneInvalidCatalog(): { removedMovies: number; removedSeries: number } {
    let removedMovies = 0;
    let removedSeries = 0;
    const movieRows = this.db
      .prepare('SELECT id, title, overview, runtime_minutes, language FROM movies WHERE is_test_fixture = 0')
      .all() as Array<{ id: string; title: string; overview: string; runtime_minutes: number | null; language: string }>;

    const badMovieIds: string[] = [];
    for (const m of movieRows) {
      const txt = `${m.title} ${m.overview || ''}`;
      if (
        (m.runtime_minutes !== null && m.runtime_minutes < 40) ||
        STRICT_NON_MOVIE_OR_SERIES_RX.test(txt) ||
        STRICT_MOVIE_ONLY_EXCLUSION_RX.test(txt)
      ) {
        badMovieIds.push(m.id);
        continue;
      }
      const assetRows = this.db
        .prepare(
          `SELECT ma.storage_key_or_url, ma.audio_tracks_json FROM media_assets ma
           JOIN media_sources ms ON ms.id = ma.source_id
           WHERE ms.content_type = 'movie' AND ms.content_id = ?`,
        )
        .all(m.id) as Array<{ storage_key_or_url: string; audio_tracks_json: string | null }>;
      const audioTracks = assetRows.flatMap((r) => {
        try {
          return JSON.parse(String(r.audio_tracks_json || '[]')) as string[];
        } catch {
          return [];
        }
      });
      if (
        !isEnglishOrHindiCompatible({
          language: m.language,
          audioTracks,
          title: m.title,
          overview: m.overview,
          streamUrl: assetRows[0]?.storage_key_or_url,
        })
      ) {
        badMovieIds.push(m.id);
      }
    }

    const seriesRows = this.db
      .prepare('SELECT id, title, overview, language FROM series WHERE is_test_fixture = 0')
      .all() as Array<{ id: string; title: string; overview: string; language: string }>;

    const badSeriesIds: string[] = [];
    for (const s of seriesRows) {
      const txt = `${s.title} ${s.overview || ''}`;
      const epRows = this.db
        .prepare('SELECT id FROM episodes WHERE series_id = ?')
        .all(s.id) as Array<{ id: string }>;
      if (epRows.length < MIN_SERIES_EPISODES || STRICT_NON_MOVIE_OR_SERIES_RX.test(txt)) {
        badSeriesIds.push(s.id);
        continue;
      }
      const audioTracks: string[] = [];
      let firstEpUrl: string | undefined;
      for (const ep of epRows) {
        const assets = this.db
          .prepare(
            `SELECT ma.storage_key_or_url, ma.audio_tracks_json FROM media_assets ma
             JOIN media_sources ms ON ms.id = ma.source_id
             WHERE ms.content_type = 'episode' AND ms.content_id = ?`,
          )
          .all(ep.id) as Array<{ storage_key_or_url: string; audio_tracks_json: string | null }>;
        for (const a of assets) {
          if (!firstEpUrl && a.storage_key_or_url) firstEpUrl = a.storage_key_or_url;
          try {
            audioTracks.push(...(JSON.parse(String(a.audio_tracks_json || '[]')) as string[]));
          } catch {
            // ignore
          }
        }
      }
      if (
        !isEnglishOrHindiCompatible({
          language: s.language,
          audioTracks,
          title: s.title,
          overview: s.overview,
          streamUrl: firstEpUrl,
        })
      ) {
        badSeriesIds.push(s.id);
      }
    }

    if (badMovieIds.length === 0 && badSeriesIds.length === 0) {
      return { removedMovies: 0, removedSeries: 0 };
    }

    this.db.exec('BEGIN IMMEDIATE');
    try {
      for (const mId of badMovieIds) {
        this.db.prepare("DELETE FROM subtitles WHERE content_type = 'movie' AND content_id = ?").run(mId);
        const sources = this.db
          .prepare("SELECT id FROM media_sources WHERE content_type = 'movie' AND content_id = ?")
          .all(mId) as Array<{ id: string }>;
        for (const src of sources) {
          this.db.prepare('DELETE FROM media_assets WHERE source_id = ?').run(src.id);
          this.db.prepare('DELETE FROM content_rights WHERE source_id = ?').run(src.id);
        }
        this.db.prepare("DELETE FROM media_sources WHERE content_type = 'movie' AND content_id = ?").run(mId);
        this.db.prepare("DELETE FROM content_genres WHERE content_type = 'movie' AND content_id = ?").run(mId);
        this.db.prepare("DELETE FROM content_categories WHERE content_type = 'movie' AND content_id = ?").run(mId);
        this.db.prepare("DELETE FROM watchlists WHERE content_type = 'movie' AND content_id = ?").run(mId);
        this.db.prepare('DELETE FROM movies WHERE id = ?').run(mId);
        removedMovies += 1;
      }

      for (const sId of badSeriesIds) {
        const eps = this.db.prepare('SELECT id FROM episodes WHERE series_id = ?').all(sId) as Array<{ id: string }>;
        for (const ep of eps) {
          this.db.prepare("DELETE FROM subtitles WHERE content_type = 'episode' AND content_id = ?").run(ep.id);
          const sources = this.db
            .prepare("SELECT id FROM media_sources WHERE content_type = 'episode' AND content_id = ?")
            .all(ep.id) as Array<{ id: string }>;
          for (const src of sources) {
            this.db.prepare('DELETE FROM media_assets WHERE source_id = ?').run(src.id);
            this.db.prepare('DELETE FROM content_rights WHERE source_id = ?').run(src.id);
          }
          this.db.prepare("DELETE FROM media_sources WHERE content_type = 'episode' AND content_id = ?").run(ep.id);
        }
        this.db.prepare('DELETE FROM episodes WHERE series_id = ?').run(sId);
        this.db.prepare('DELETE FROM seasons WHERE series_id = ?').run(sId);
        this.db.prepare("DELETE FROM content_genres WHERE content_type = 'series' AND content_id = ?").run(sId);
        this.db.prepare("DELETE FROM content_categories WHERE content_type = 'series' AND content_id = ?").run(sId);
        this.db.prepare("DELETE FROM watchlists WHERE content_type = 'series' AND content_id = ?").run(sId);
        this.db.prepare('DELETE FROM series WHERE id = ?').run(sId);
        removedSeries += 1;
      }

      this.db.exec('COMMIT');
    } catch (err) {
      this.db.exec('ROLLBACK');
      throw err;
    }

    return { removedMovies, removedSeries };
  }

  getEpisodeById(id: string): EpisodeItem | null {
    const row = this.db
      .prepare(
        `SELECT e.*, se.season_number
         FROM episodes e
         JOIN seasons se ON se.id = e.season_id
         WHERE e.id = ?`,
      )
      .get(id) as Record<string, unknown> | undefined;
    return row ? this.mapEpisode(row) : null;
  }

  searchCatalog(params: {
    q?: string;
    type?: 'all' | 'movie' | 'series';
    genre?: string;
    year?: number;
    yearRange?: string;
    language?: string;
    sort?: 'relevance' | 'year_desc' | 'rating_desc' | 'title_asc';
  }): { movies: MovieItem[]; series: SeriesItem[] } {
    const q = (params.q || '').trim().toLowerCase();
    const type = params.type || 'all';
    let movies = type === 'series' ? [] : this.listMovies(false);
    let series = type === 'movie' ? [] : this.listSeries(false);

    const matchesQuery = (
      title: string,
      overview: string,
      cast: CastMember[],
      year: number | null,
      lang: string,
      genres: string[],
    ) => {
      if (params.genre && !genres.some((g) => g.toLowerCase() === params.genre!.toLowerCase())) return false;
      if (params.year && year !== params.year) return false;
      if (params.yearRange && !matchesYearRange(year, params.yearRange)) return false;
      if (params.language && lang.toLowerCase() !== params.language.toLowerCase()) return false;
      if (!q) return true;
      const inTitle = title.toLowerCase().includes(q);
      const inOverview = overview.toLowerCase().includes(q);
      const inCast = cast.some((c) => c.name.toLowerCase().includes(q) || c.character.toLowerCase().includes(q));
      const inYear = year ? String(year) === q : false;
      const inGenre = genres.some((g) => g.toLowerCase().includes(q));
      return inTitle || inOverview || inCast || inYear || inGenre;
    };

    movies = movies.filter((m) =>
      matchesQuery(m.title, m.overview, m.cast, m.releaseYear, m.language, m.genres),
    );
    series = series.filter((s) =>
      matchesQuery(s.title, s.overview, s.cast, s.firstAirYear, s.language, s.genres),
    );

    const sortFn = params.sort || 'relevance';
    if (sortFn === 'year_desc') {
      movies.sort((a, b) => (b.releaseYear || 0) - (a.releaseYear || 0));
      series.sort((a, b) => (b.firstAirYear || 0) - (a.firstAirYear || 0));
    } else if (sortFn === 'rating_desc') {
      movies.sort((a, b) => (b.rating || 0) - (a.rating || 0));
      series.sort((a, b) => (b.rating || 0) - (a.rating || 0));
    } else if (sortFn === 'title_asc') {
      movies.sort((a, b) => a.title.localeCompare(b.title));
      series.sort((a, b) => a.title.localeCompare(b.title));
    }

    return { movies, series };
  }

  getSourcesForContent(contentType: 'movie' | 'episode', contentId: string): MediaSource[] {
    const sourceRows = this.db
      .prepare('SELECT * FROM media_sources WHERE content_type = ? AND content_id = ? ORDER BY priority ASC')
      .all(contentType, contentId) as Array<Record<string, unknown>>;

    return sourceRows.map((sr) => {
      const sourceId = String(sr.id);
      const rightsRow = this.db.prepare('SELECT * FROM content_rights WHERE source_id = ?').get(sourceId) as
        | Record<string, unknown>
        | undefined;
      const assetRows = this.db
        .prepare('SELECT * FROM media_assets WHERE source_id = ? ORDER BY file_size_bytes DESC')
        .all(sourceId) as Array<Record<string, unknown>>;

      const assets: MediaAsset[] = assetRows.map((ar) => ({
        id: String(ar.id),
        sourceId,
        storageKeyOrUrl: String(ar.storage_key_or_url),
        format: ar.format as MediaFormat,
        qualityLabel: String(ar.quality_label),
        fileSizeBytes: Number(ar.file_size_bytes),
        durationSeconds: Number(ar.duration_seconds),
        isDrmProtected: Boolean(ar.is_drm_protected),
        checksumSha256: ar.checksum_sha256 ? String(ar.checksum_sha256) : null,
        audioTracks: JSON.parse(String(ar.audio_tracks_json || '["en"]')) as string[],
      }));

      return {
        id: sourceId,
        adapterId: String(sr.adapter_id),
        contentType,
        contentId,
        externalRef: sr.external_ref ? String(sr.external_ref) : null,
        priority: Number(sr.priority),
        healthStatus: sr.health_status as MediaSource['healthStatus'],
        lastCheckedAt: sr.last_checked_at ? String(sr.last_checked_at) : null,
        lastError: sr.last_error ? String(sr.last_error) : null,
        rights: rightsRow
          ? {
              id: String(rightsRow.id),
              sourceId,
              licenseType: rightsRow.license_type as LicenseType,
              streamAllowed: Boolean(rightsRow.stream_allowed),
              downloadAllowed: Boolean(rightsRow.download_allowed),
              allowedRegions: JSON.parse(String(rightsRow.allowed_regions_json || '["GLOBAL"]')) as string[],
              expiresAt: rightsRow.expires_at ? String(rightsRow.expires_at) : null,
              attributionText: rightsRow.attribution_text ? String(rightsRow.attribution_text) : null,
            }
          : {
              id: `missing-${sourceId}`,
              sourceId,
              licenseType: 'metadata_only',
              streamAllowed: false,
              downloadAllowed: false,
              allowedRegions: ['GLOBAL'],
              expiresAt: null,
              attributionText: null,
            },
        assets,
      };
    });
  }

  getAssetById(assetId: string): MediaAsset | null {
    const ar = this.db.prepare('SELECT * FROM media_assets WHERE id = ?').get(assetId) as
      | Record<string, unknown>
      | undefined;
    if (!ar) return null;
    return {
      id: String(ar.id),
      sourceId: String(ar.source_id),
      storageKeyOrUrl: String(ar.storage_key_or_url),
      format: ar.format as MediaFormat,
      qualityLabel: String(ar.quality_label),
      fileSizeBytes: Number(ar.file_size_bytes),
      durationSeconds: Number(ar.duration_seconds),
      isDrmProtected: Boolean(ar.is_drm_protected),
      checksumSha256: ar.checksum_sha256 ? String(ar.checksum_sha256) : null,
      audioTracks: JSON.parse(String(ar.audio_tracks_json || '["en"]')) as string[],
    };
  }

  getSubtitlesForContent(contentType: 'movie' | 'episode', contentId: string): SubtitleTrack[] {
    const rows = this.db
      .prepare('SELECT * FROM subtitles WHERE content_type = ? AND content_id = ?')
      .all(contentType, contentId) as Array<Record<string, unknown>>;
    return rows.map((r) => ({
      id: String(r.id),
      contentType,
      contentId,
      languageCode: String(r.language_code),
      label: String(r.label),
      format: r.format as 'vtt' | 'srt',
      urlOrKey: String(r.url_or_key),
      isDefault: Boolean(r.is_default),
    }));
  }

  private backfillDualAudioAssets(): void {
    const verRow = this.db
      .prepare('SELECT value FROM catalog_meta WHERE key = ?')
      .get('dual_audio_backfill_v4') as { value: string } | undefined;
    if (verRow?.value === 'done') return;

    this.db.exec('BEGIN IMMEDIATE');
    try {
      const movieAssets = this.db
        .prepare(
          `SELECT ma.id as asset_id, ma.storage_key_or_url, m.title, m.language
           FROM media_assets ma
           JOIN media_sources ms ON ms.id = ma.source_id
           JOIN movies m ON ms.content_type = 'movie' AND ms.content_id = m.id`,
        )
        .all() as Array<{ asset_id: string; storage_key_or_url: string; title: string; language: string }>;

      const updateAudioStmt = this.db.prepare('UPDATE media_assets SET audio_tracks_json = ? WHERE id = ?');
      for (const row of movieAssets) {
        const lang = normalizeLanguageCode(row.language, 'en');
        const detected = parseAudioLanguagesFromText([lang, row.title, row.storage_key_or_url], lang).filter(isEnglishOrHindiCode);
        updateAudioStmt.run(JSON.stringify(detected.length > 0 ? detected : [isEnglishOrHindiCode(lang) ? lang : 'en']), row.asset_id);
      }

      const epAssets = this.db
        .prepare(
          `SELECT ma.id as asset_id, ma.storage_key_or_url, e.title as ep_title, s.title as series_title, s.language
           FROM media_assets ma
           JOIN media_sources ms ON ms.id = ma.source_id
           JOIN episodes e ON ms.content_type = 'episode' AND ms.content_id = e.id
           JOIN series s ON e.series_id = s.id`,
        )
        .all() as Array<{
          asset_id: string;
          storage_key_or_url: string;
          ep_title: string;
          series_title: string;
          language: string;
        }>;

      for (const row of epAssets) {
        const lang = normalizeLanguageCode(row.language, 'en');
        const detected = parseAudioLanguagesFromText(
          [lang, row.series_title, row.ep_title, row.storage_key_or_url],
          lang,
        ).filter(isEnglishOrHindiCode);
        updateAudioStmt.run(JSON.stringify(detected.length > 0 ? detected : [isEnglishOrHindiCode(lang) ? lang : 'en']), row.asset_id);
      }

      this.db
        .prepare('INSERT OR REPLACE INTO catalog_meta (key, value) VALUES (?, ?)')
        .run('dual_audio_backfill_v4', 'done');
      this.db.exec('COMMIT');
    } catch {
      this.db.exec('ROLLBACK');
    }
  }

  addAssetToSourceIfMissing(
    sourceId: string,
    asset: {
      storageKeyOrUrl: string;
      format: MediaFormat;
      qualityLabel: string;
      fileSizeBytes: number;
      durationSeconds: number;
      audioTracks: string[];
    },
  ): MediaAsset | null {
    const existing = this.db
      .prepare('SELECT id FROM media_assets WHERE source_id = ? AND storage_key_or_url = ? LIMIT 1')
      .get(sourceId, asset.storageKeyOrUrl) as { id: string } | undefined;
    if (existing) {
      return this.getAssetById(existing.id);
    }
    const id = crypto.randomUUID();
    const now = new Date().toISOString();
    const tracks = asset.audioTracks.length > 0 ? asset.audioTracks : ['en'];
    this.db
      .prepare(
        `INSERT INTO media_assets (id, source_id, storage_key_or_url, format, quality_label, file_size_bytes, duration_seconds, is_drm_protected, audio_tracks_json, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, 0, ?, ?)`,
      )
      .run(
        id,
        sourceId,
        asset.storageKeyOrUrl,
        asset.format,
        asset.qualityLabel || 'HD',
        Math.max(0, Math.round(asset.fileSizeBytes || 0)),
        Math.max(0, Math.round(asset.durationSeconds || 0)),
        JSON.stringify(tracks),
        now,
      );
    return this.getAssetById(id);
  }

  updateAssetAudioTracks(assetId: string, audioTracks: string[]): void {
    const cleaned = Array.from(new Set(audioTracks.map((a) => normalizeLanguageCode(a, '')).filter(isEnglishOrHindiCode)));
    if (cleaned.length === 0) return;
    this.db
      .prepare('UPDATE media_assets SET audio_tracks_json = ? WHERE id = ?')
      .run(JSON.stringify(cleaned), assetId);
  }

  updateContentLanguage(contentType: 'movie' | 'series', contentId: string, language: string): void {
    const norm = normalizeLanguageCode(language, 'en');
    if (contentType === 'movie') {
      this.db
        .prepare('UPDATE movies SET language = ?, updated_at = ? WHERE id = ?')
        .run(norm, new Date().toISOString(), contentId);
    } else {
      this.db
        .prepare('UPDATE series SET language = ?, updated_at = ? WHERE id = ?')
        .run(norm, new Date().toISOString(), contentId);
    }
  }

  addSubtitlesIfMissing(
    contentType: 'movie' | 'episode',
    contentId: string,
    tracks: Array<{ languageCode: string; label: string; format: 'vtt' | 'srt'; urlOrKey: string }>,
  ): void {
    const focusTracks = tracks.filter((t) => isEnglishOrHindiCode(t.languageCode));
    if (focusTracks.length === 0) return;
    const existing = this.getSubtitlesForContent(contentType, contentId);
    const existingUrls = new Set(existing.map((s) => s.urlOrKey));
    const hasDefault = existing.some((s) => s.isDefault);
    const now = new Date().toISOString();
    const stmt = this.db.prepare(
      `INSERT INTO subtitles (id, content_type, content_id, language_code, label, format, url_or_key, is_default, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    );
    let assignedDefault = hasDefault;
    for (const track of focusTracks) {
      if (!track.urlOrKey || existingUrls.has(track.urlOrKey)) continue;
      existingUrls.add(track.urlOrKey);
      const code = normalizeLanguageCode(track.languageCode, 'en');
      const isDef = !assignedDefault ? 1 : 0;
      assignedDefault = true;
      stmt.run(
        crypto.randomUUID(),
        contentType,
        contentId,
        code,
        track.label || getLanguageLabel(code),
        track.format === 'srt' ? 'srt' : 'vtt',
        track.urlOrKey,
        isDef,
        now,
      );
    }
  }

  // ---------------- ADMIN CONTENT CRUD ----------------

  createMovie(
    actorId: string,
    input: {
      title: string;
      overview: string;
      releaseYear?: number | null;
      runtimeMinutes?: number | null;
      language?: string;
      posterUrl?: string | null;
      backdropUrl?: string | null;
      rating?: number | null;
      tmdbId?: number | null;
      genres?: string[];
      isFeatured?: boolean;
      isTestFixture?: boolean;
      source?: {
        adapterId: string;
        licenseType: LicenseType;
        streamAllowed: boolean;
        downloadAllowed: boolean;
        storageKeyOrUrl: string;
        format: MediaFormat;
        qualityLabel: string;
        fileSizeBytes?: number;
        durationSeconds?: number;
        attributionText?: string | null;
        expiresAt?: string | null;
      };
    },
  ): MovieItem {
    const id = crypto.randomUUID();
    const now = new Date().toISOString();

    this.db.exec('BEGIN IMMEDIATE');
    try {
      this.db
        .prepare(
          `INSERT INTO movies (id, tmdb_id, title, original_title, overview, release_year, runtime_minutes, language, poster_url, backdrop_url, rating, cast_json, is_published, is_featured, is_test_fixture, created_at, updated_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, '[]', 1, ?, ?, ?, ?)`,
        )
        .run(
          id,
          input.tmdbId ?? null,
          input.title.trim(),
          input.title.trim(),
          input.overview.trim(),
          input.releaseYear ?? null,
          input.runtimeMinutes ?? null,
          input.language || 'en',
          input.posterUrl || null,
          input.backdropUrl || null,
          input.rating ?? null,
          input.isFeatured ? 1 : 0,
          input.isTestFixture ? 1 : 0,
          now,
          now,
        );

      for (const genreName of input.genres || []) {
        const slug = genreName.toLowerCase().replace(/[^a-z0-9]+/g, '-');
        const gRow = this.db.prepare('SELECT id FROM genres WHERE slug = ?').get(slug) as { id: string } | undefined;
        const genreId = gRow?.id || `genre-${slug}`;
        if (!gRow) {
          this.db.prepare('INSERT OR IGNORE INTO genres (id, slug, name) VALUES (?, ?, ?)').run(genreId, slug, genreName);
        }
        this.db
          .prepare('INSERT OR IGNORE INTO content_genres (content_type, content_id, genre_id) VALUES (?, ?, ?)')
          .run('movie', id, genreId);
      }

      if (input.source) {
        const sourceId = crypto.randomUUID();
        const assetId = crypto.randomUUID();
        this.db
          .prepare(
            `INSERT INTO media_sources (id, adapter_id, content_type, content_id, external_ref, priority, health_status, last_checked_at, created_at, updated_at)
             VALUES (?, ?, 'movie', ?, ?, 10, 'healthy', ?, ?, ?)`,
          )
          .run(sourceId, input.source.adapterId, id, input.source.storageKeyOrUrl, now, now, now);

        this.db
          .prepare(
            `INSERT INTO content_rights (id, source_id, license_type, stream_allowed, download_allowed, allowed_regions_json, expires_at, attribution_text, verified_at)
             VALUES (?, ?, ?, ?, ?, '["GLOBAL"]', ?, ?, ?)`,
          )
          .run(
            crypto.randomUUID(),
            sourceId,
            input.source.licenseType,
            input.source.streamAllowed ? 1 : 0,
            input.source.downloadAllowed ? 1 : 0,
            input.source.expiresAt ?? null,
            input.source.attributionText ?? null,
            now,
          );

        this.db
          .prepare(
            `INSERT INTO media_assets (id, source_id, storage_key_or_url, format, quality_label, file_size_bytes, duration_seconds, is_drm_protected, audio_tracks_json, created_at)
             VALUES (?, ?, ?, ?, ?, ?, ?, 0, '["en"]', ?)`,
          )
          .run(
            assetId,
            sourceId,
            input.source.storageKeyOrUrl,
            input.source.format,
            input.source.qualityLabel,
            input.source.fileSizeBytes ?? 0,
            input.source.durationSeconds ?? 0,
            now,
          );
      }

      this.logActivity(actorId, 'admin.movie_create', 'movie', id, { title: input.title });
      this.db.exec('COMMIT');
    } catch (err) {
      this.db.exec('ROLLBACK');
      throw err;
    }

    return this.getMovieById(id)!;
  }

  deleteMovie(actorId: string, movieId: string): boolean {
    const res = this.db.prepare('DELETE FROM movies WHERE id = ?').run(movieId);
    if (res.changes > 0) {
      this.logActivity(actorId, 'admin.movie_delete', 'movie', movieId, {});
      return true;
    }
    return false;
  }

  updateMovie(
    actorId: string,
    movieId: string,
    patch: {
      title?: string;
      overview?: string;
      releaseYear?: number | null;
      runtimeMinutes?: number | null;
      language?: string;
      posterUrl?: string | null;
      backdropUrl?: string | null;
      isPublished?: boolean;
      isFeatured?: boolean;
    },
  ): MovieItem | null {
    const existing = this.getMovieById(movieId);
    if (!existing) return null;
    const now = new Date().toISOString();
    this.db
      .prepare(
        `UPDATE movies
         SET title = ?, overview = ?, release_year = ?, runtime_minutes = ?, language = ?,
             poster_url = ?, backdrop_url = ?, is_published = ?, is_featured = ?, updated_at = ?
         WHERE id = ?`,
      )
      .run(
        patch.title?.trim() ?? existing.title,
        patch.overview?.trim() ?? existing.overview,
        patch.releaseYear !== undefined ? patch.releaseYear : existing.releaseYear,
        patch.runtimeMinutes !== undefined ? patch.runtimeMinutes : existing.runtimeMinutes,
        patch.language ?? existing.language,
        patch.posterUrl !== undefined ? patch.posterUrl : existing.posterUrl,
        patch.backdropUrl !== undefined ? patch.backdropUrl : existing.backdropUrl,
        patch.isPublished !== undefined ? (patch.isPublished ? 1 : 0) : existing.isPublished ? 1 : 0,
        patch.isFeatured !== undefined ? (patch.isFeatured ? 1 : 0) : existing.isFeatured ? 1 : 0,
        now,
        movieId,
      );
    this.logActivity(actorId, 'admin.movie_update', 'movie', movieId, { title: patch.title ?? existing.title });
    return this.getMovieById(movieId);
  }

  createSeries(
    actorId: string,
    input: {
      title: string;
      overview: string;
      firstAirYear?: number | null;
      language?: string;
      posterUrl?: string | null;
      backdropUrl?: string | null;
      rating?: number | null;
      tmdbId?: number | null;
      genres?: string[];
      isFeatured?: boolean;
    },
  ): SeriesItem {
    const id = crypto.randomUUID();
    const now = new Date().toISOString();
    this.db.exec('BEGIN IMMEDIATE');
    try {
      this.db
        .prepare(
          `INSERT INTO series (id, tmdb_id, title, overview, first_air_year, language, poster_url, backdrop_url, rating, cast_json, is_published, is_featured, is_test_fixture, created_at, updated_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, '[]', 1, ?, 0, ?, ?)`,
        )
        .run(
          id,
          input.tmdbId ?? null,
          input.title.trim(),
          input.overview.trim(),
          input.firstAirYear ?? null,
          input.language || 'en',
          input.posterUrl || null,
          input.backdropUrl || null,
          input.rating ?? null,
          input.isFeatured ? 1 : 0,
          now,
          now,
        );

      for (const genreName of input.genres || []) {
        const slug = genreName.toLowerCase().replace(/[^a-z0-9]+/g, '-');
        const gRow = this.db.prepare('SELECT id FROM genres WHERE slug = ?').get(slug) as { id: string } | undefined;
        const genreId = gRow?.id || `genre-${slug}`;
        if (!gRow) {
          this.db.prepare('INSERT OR IGNORE INTO genres (id, slug, name) VALUES (?, ?, ?)').run(genreId, slug, genreName);
        }
        this.db
          .prepare('INSERT OR IGNORE INTO content_genres (content_type, content_id, genre_id) VALUES (?, ?, ?)')
          .run('series', id, genreId);
      }

      this.logActivity(actorId, 'admin.series_create', 'series', id, { title: input.title });
      this.db.exec('COMMIT');
    } catch (err) {
      this.db.exec('ROLLBACK');
      throw err;
    }
    return this.getSeriesById(id)!;
  }

  addSeason(
    actorId: string,
    seriesId: string,
    input: { seasonNumber: number; title: string; overview?: string },
  ): SeasonItem {
    const id = crypto.randomUUID();
    const now = new Date().toISOString();
    this.db
      .prepare(
        `INSERT INTO seasons (id, series_id, season_number, title, overview, poster_url, air_date, created_at)
         VALUES (?, ?, ?, ?, ?, NULL, NULL, ?)`,
      )
      .run(id, seriesId, input.seasonNumber, input.title.trim(), (input.overview || '').trim(), now);
    this.logActivity(actorId, 'admin.season_create', 'season', id, { seriesId, seasonNumber: input.seasonNumber });
    const ser = this.getSeriesById(seriesId)!;
    return ser.seasons.find((s) => s.id === id)!;
  }

  addEpisode(
    actorId: string,
    seasonId: string,
    input: {
      episodeNumber: number;
      title: string;
      overview?: string;
      runtimeMinutes?: number | null;
      source?: {
        adapterId: string;
        licenseType: LicenseType;
        streamAllowed: boolean;
        downloadAllowed: boolean;
        storageKeyOrUrl: string;
        format: MediaFormat;
        qualityLabel: string;
        fileSizeBytes?: number;
        durationSeconds?: number;
        expiresAt?: string | null;
      };
    },
  ): EpisodeItem {
    const seasonRow = this.db.prepare('SELECT series_id FROM seasons WHERE id = ?').get(seasonId) as
      | { series_id: string }
      | undefined;
    if (!seasonRow) throw new Error('Season not found.');

    const id = crypto.randomUUID();
    const now = new Date().toISOString();
    this.db.exec('BEGIN IMMEDIATE');
    try {
      this.db
        .prepare(
          `INSERT INTO episodes (id, series_id, season_id, episode_number, title, overview, runtime_minutes, still_url, air_date, created_at, updated_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, NULL, NULL, ?, ?)`,
        )
        .run(
          id,
          seasonRow.series_id,
          seasonId,
          input.episodeNumber,
          input.title.trim(),
          (input.overview || '').trim(),
          input.runtimeMinutes ?? null,
          now,
          now,
        );

      if (input.source) {
        const sourceId = crypto.randomUUID();
        this.db
          .prepare(
            `INSERT INTO media_sources (id, adapter_id, content_type, content_id, external_ref, priority, health_status, last_checked_at, created_at, updated_at)
             VALUES (?, ?, 'episode', ?, ?, 10, 'healthy', ?, ?, ?)`,
          )
          .run(sourceId, input.source.adapterId, id, input.source.storageKeyOrUrl, now, now, now);

        this.db
          .prepare(
            `INSERT INTO content_rights (id, source_id, license_type, stream_allowed, download_allowed, allowed_regions_json, expires_at, attribution_text, verified_at)
             VALUES (?, ?, ?, ?, ?, '["GLOBAL"]', ?, NULL, ?)`,
          )
          .run(
            crypto.randomUUID(),
            sourceId,
            input.source.licenseType,
            input.source.streamAllowed ? 1 : 0,
            input.source.downloadAllowed ? 1 : 0,
            input.source.expiresAt ?? null,
            now,
          );

        this.db
          .prepare(
            `INSERT INTO media_assets (id, source_id, storage_key_or_url, format, quality_label, file_size_bytes, duration_seconds, is_drm_protected, audio_tracks_json, created_at)
             VALUES (?, ?, ?, ?, ?, ?, ?, 0, '["en"]', ?)`,
          )
          .run(
            crypto.randomUUID(),
            sourceId,
            input.source.storageKeyOrUrl,
            input.source.format,
            input.source.qualityLabel,
            input.source.fileSizeBytes ?? 0,
            input.source.durationSeconds ?? 0,
            now,
          );
      }
      this.logActivity(actorId, 'admin.episode_create', 'episode', id, { title: input.title });
      this.db.exec('COMMIT');
    } catch (err) {
      this.db.exec('ROLLBACK');
      throw err;
    }

    return this.getEpisodeById(id)!;
  }

  deleteSeries(actorId: string, seriesId: string): boolean {
    const res = this.db.prepare('DELETE FROM series WHERE id = ?').run(seriesId);
    if (res.changes > 0) {
      this.logActivity(actorId, 'admin.series_delete', 'series', seriesId, {});
      return true;
    }
    return false;
  }

  addMediaSource(
    actorId: string,
    input: {
      contentType: 'movie' | 'episode';
      contentId: string;
      adapterId: string;
      licenseType: LicenseType;
      streamAllowed: boolean;
      downloadAllowed: boolean;
      storageKeyOrUrl: string;
      format: MediaFormat;
      qualityLabel: string;
      fileSizeBytes?: number;
      durationSeconds?: number;
      expiresAt?: string | null;
      attributionText?: string | null;
    },
  ): MediaSource {
    const sourceId = crypto.randomUUID();
    const now = new Date().toISOString();
    this.db.exec('BEGIN IMMEDIATE');
    try {
      this.db
        .prepare(
          `INSERT INTO media_sources (id, adapter_id, content_type, content_id, external_ref, priority, health_status, last_checked_at, created_at, updated_at)
           VALUES (?, ?, ?, ?, ?, 20, 'healthy', ?, ?, ?)`,
        )
        .run(sourceId, input.adapterId, input.contentType, input.contentId, input.storageKeyOrUrl, now, now, now);

      this.db
        .prepare(
          `INSERT INTO content_rights (id, source_id, license_type, stream_allowed, download_allowed, allowed_regions_json, expires_at, attribution_text, verified_at)
           VALUES (?, ?, ?, ?, ?, '["GLOBAL"]', ?, ?, ?)`,
        )
        .run(
          crypto.randomUUID(),
          sourceId,
          input.licenseType,
          input.streamAllowed ? 1 : 0,
          input.downloadAllowed ? 1 : 0,
          input.expiresAt ?? null,
          input.attributionText ?? null,
          now,
        );

      this.db
        .prepare(
          `INSERT INTO media_assets (id, source_id, storage_key_or_url, format, quality_label, file_size_bytes, duration_seconds, is_drm_protected, audio_tracks_json, created_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, 0, '["en"]', ?)`,
        )
        .run(
          crypto.randomUUID(),
          sourceId,
          input.storageKeyOrUrl,
          input.format,
          input.qualityLabel,
          input.fileSizeBytes ?? 0,
          input.durationSeconds ?? 0,
          now,
        );

      this.logActivity(actorId, 'admin.source_add', input.contentType, input.contentId, { sourceId });
      this.db.exec('COMMIT');
    } catch (err) {
      this.db.exec('ROLLBACK');
      throw err;
    }

    return this.getSourcesForContent(input.contentType, input.contentId).find((s) => s.id === sourceId)!;
  }

  deleteMediaSource(actorId: string, sourceId: string): boolean {
    const res = this.db.prepare('DELETE FROM media_sources WHERE id = ?').run(sourceId);
    if (res.changes > 0) {
      this.logActivity(actorId, 'admin.source_delete', 'media_source', sourceId, {});
      return true;
    }
    return false;
  }

  addSubtitle(
    actorId: string,
    input: {
      contentType: 'movie' | 'episode';
      contentId: string;
      languageCode: string;
      label: string;
      format: 'vtt' | 'srt';
      urlOrKey: string;
      isDefault?: boolean;
    },
  ): SubtitleTrack {
    const id = crypto.randomUUID();
    const now = new Date().toISOString();
    this.db
      .prepare(
        `INSERT INTO subtitles (id, content_type, content_id, language_code, label, format, url_or_key, is_default, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        id,
        input.contentType,
        input.contentId,
        input.languageCode,
        input.label,
        input.format,
        input.urlOrKey,
        input.isDefault ? 1 : 0,
        now,
      );
    this.logActivity(actorId, 'admin.subtitle_add', input.contentType, input.contentId, {
      languageCode: input.languageCode,
    });
    return this.getSubtitlesForContent(input.contentType, input.contentId).find((s) => s.id === id)!;
  }

  // ---------------- WATCH PROGRESS, WATCHLIST & FAVORITES ----------------

  syncWatchProgress(event: IncomingProgressEvent) {
    const existingRow = this.db
      .prepare('SELECT * FROM watch_progress WHERE user_id = ? AND content_type = ? AND content_id = ?')
      .get(event.userId, event.contentType, event.contentId) as Record<string, unknown> | undefined;

    const existing = existingRow
      ? {
          positionSeconds: Number(existingRow.position_seconds),
          durationSeconds: Number(existingRow.duration_seconds),
          completed: Boolean(existingRow.completed),
          lastPlaybackAt: String(existingRow.last_playback_at),
        }
      : null;

    const resolution = resolveProgressConflict(event, existing);
    const now = new Date().toISOString();

    if (resolution.accepted) {
      if (existingRow) {
        this.db
          .prepare(
            `UPDATE watch_progress
             SET position_seconds = ?, duration_seconds = ?, completed = ?, last_playback_at = ?, last_synced_at = ?
             WHERE id = ?`,
          )
          .run(
            resolution.record.positionSeconds,
            resolution.record.durationSeconds,
            resolution.record.completed ? 1 : 0,
            resolution.record.lastPlaybackAt,
            now,
            String(existingRow.id),
          );
      } else {
        this.db
          .prepare(
            `INSERT INTO watch_progress (id, user_id, content_type, content_id, position_seconds, duration_seconds, completed, last_playback_at, last_synced_at)
             VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
          )
          .run(
            crypto.randomUUID(),
            event.userId,
            event.contentType,
            event.contentId,
            resolution.record.positionSeconds,
            resolution.record.durationSeconds,
            resolution.record.completed ? 1 : 0,
            resolution.record.lastPlaybackAt,
            now,
          );
      }
    }

    const finalRow = this.db
      .prepare('SELECT * FROM watch_progress WHERE user_id = ? AND content_type = ? AND content_id = ?')
      .get(event.userId, event.contentType, event.contentId) as Record<string, unknown>;

    return {
      accepted: resolution.accepted,
      reason: resolution.reason,
      progress: this.mapProgress(finalRow),
    };
  }

  getUserWatchProgress(userId: string): WatchProgressRecord[] {
    const rows = this.db
      .prepare('SELECT * FROM watch_progress WHERE user_id = ? ORDER BY last_playback_at DESC')
      .all(userId) as Array<Record<string, unknown>>;
    return rows.map((r) => this.mapProgress(r));
  }

  removeWatchProgress(userId: string, contentType: 'movie' | 'episode', contentId: string): boolean {
    const result = this.db
      .prepare('DELETE FROM watch_progress WHERE user_id = ? AND content_type = ? AND content_id = ?')
      .run(userId, contentType, contentId);
    return result.changes > 0;
  }

  getWatchlist(userId: string): Array<{ contentType: 'movie' | 'series'; contentId: string; createdAt: string }> {
    const rows = this.db
      .prepare('SELECT content_type, content_id, created_at FROM watchlists WHERE user_id = ? ORDER BY created_at DESC')
      .all(userId) as Array<Record<string, unknown>>;
    return rows.map((r) => ({
      contentType: r.content_type as 'movie' | 'series',
      contentId: String(r.content_id),
      createdAt: String(r.created_at),
    }));
  }

  toggleWatchlist(userId: string, contentType: 'movie' | 'series', contentId: string): { saved: boolean } {
    const existing = this.db
      .prepare('SELECT id FROM watchlists WHERE user_id = ? AND content_type = ? AND content_id = ?')
      .get(userId, contentType, contentId) as { id: string } | undefined;
    if (existing) {
      this.db.prepare('DELETE FROM watchlists WHERE id = ?').run(existing.id);
      return { saved: false };
    }
    this.db
      .prepare('INSERT INTO watchlists (id, user_id, content_type, content_id, created_at) VALUES (?, ?, ?, ?, ?)')
      .run(crypto.randomUUID(), userId, contentType, contentId, new Date().toISOString());
    return { saved: true };
  }

  getFavorites(userId: string): Array<{ contentType: 'movie' | 'series'; contentId: string; createdAt: string }> {
    const rows = this.db
      .prepare('SELECT content_type, content_id, created_at FROM favorites WHERE user_id = ? ORDER BY created_at DESC')
      .all(userId) as Array<Record<string, unknown>>;
    return rows.map((r) => ({
      contentType: r.content_type as 'movie' | 'series',
      contentId: String(r.content_id),
      createdAt: String(r.created_at),
    }));
  }

  toggleFavorite(userId: string, contentType: 'movie' | 'series', contentId: string): { favorited: boolean } {
    const existing = this.db
      .prepare('SELECT id FROM favorites WHERE user_id = ? AND content_type = ? AND content_id = ?')
      .get(userId, contentType, contentId) as { id: string } | undefined;
    if (existing) {
      this.db.prepare('DELETE FROM favorites WHERE id = ?').run(existing.id);
      return { favorited: false };
    }
    this.db
      .prepare('INSERT INTO favorites (id, user_id, content_type, content_id, created_at) VALUES (?, ?, ?, ?, ?)')
      .run(crypto.randomUUID(), userId, contentType, contentId, new Date().toISOString());
    return { favorited: true };
  }

  // ---------------- RECOMMENDATIONS ----------------

  getOrCreateGuestUserId(): string {
    const existing = this.db
      .prepare('SELECT id FROM profiles WHERE id = ?')
      .get('usr-guest') as { id: string } | undefined;
    if (existing) return existing.id;
    const now = new Date().toISOString();
    this.db
      .prepare(
        `INSERT INTO profiles (id, email, display_name, password_hash, role, status, session_version, created_at, updated_at)
         VALUES (?, ?, ?, ?, 'member', 'active', 1, ?, ?)`,
      )
      .run('usr-guest', 'guest@cinema.local', 'Viewer', 'locked-guest-account', now, now);
    return 'usr-guest';
  }

  createRecommendation(input: {
    userId: string;
    authorName: string;
    contentType: 'movie' | 'series';
    contentId: string;
    title: string;
    posterUrl: string | null;
    note: string;
  }): RecommendationRecord {
    const id = crypto.randomUUID();
    const shareCode = `rec_${crypto.randomBytes(6).toString('base64url')}`;
    const now = new Date().toISOString();
    this.db
      .prepare(
        `INSERT INTO recommendations (id, user_id, author_name, content_type, content_id, title, poster_url, note, share_code, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        id,
        input.userId,
        input.authorName,
        input.contentType,
        input.contentId,
        input.title,
        input.posterUrl,
        input.note.trim(),
        shareCode,
        now,
      );
    return this.getRecommendationByShareCode(shareCode)!;
  }

  listRecommendations(limit = 20): RecommendationRecord[] {
    const rows = this.db
      .prepare('SELECT * FROM recommendations ORDER BY created_at DESC LIMIT ?')
      .all(limit) as Array<Record<string, unknown>>;
    return rows.map((r) => this.mapRecommendation(r));
  }

  getRecommendationByShareCode(shareCode: string): RecommendationRecord | null {
    const row = this.db.prepare('SELECT * FROM recommendations WHERE share_code = ?').get(shareCode) as
      | Record<string, unknown>
      | undefined;
    return row ? this.mapRecommendation(row) : null;
  }

  // ---------------- DOWNLOADS & PREFERENCES ----------------

  upsertDownloadRecord(input: {
    userId: string;
    assetId: string;
    contentType: 'movie' | 'episode';
    contentId: string;
    deviceId: string;
    platform: PlatformType;
    status: DownloadStatus;
    quality: string;
    bytesDownloaded: number;
    totalBytes: number;
    errorMessage?: string | null;
  }): DownloadRecord {
    const now = new Date().toISOString();
    const existing = this.db
      .prepare('SELECT id FROM downloads WHERE user_id = ? AND asset_id = ? AND device_id = ?')
      .get(input.userId, input.assetId, input.deviceId) as { id: string } | undefined;

    if (existing) {
      this.db
        .prepare(
          `UPDATE downloads
           SET status = ?, quality = ?, bytes_downloaded = ?, total_bytes = ?, error_message = ?, updated_at = ?
           WHERE id = ?`,
        )
        .run(
          input.status,
          input.quality,
          input.bytesDownloaded,
          input.totalBytes,
          input.errorMessage ?? null,
          now,
          existing.id,
        );
    } else {
      this.db
        .prepare(
          `INSERT INTO downloads (id, user_id, asset_id, content_type, content_id, device_id, platform, status, quality, bytes_downloaded, total_bytes, error_message, updated_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        )
        .run(
          crypto.randomUUID(),
          input.userId,
          input.assetId,
          input.contentType,
          input.contentId,
          input.deviceId,
          input.platform,
          input.status,
          input.quality,
          input.bytesDownloaded,
          input.totalBytes,
          input.errorMessage ?? null,
          now,
        );
    }

    return this.listDownloadsForUser(input.userId).find(
      (d) => d.assetId === input.assetId && d.deviceId === input.deviceId,
    )!;
  }

  listDownloadsForUser(userId: string): DownloadRecord[] {
    const rows = this.db
      .prepare('SELECT * FROM downloads WHERE user_id = ? AND status != ? ORDER BY updated_at DESC')
      .all(userId, 'deleted') as Array<Record<string, unknown>>;

    return rows.map((r) => {
      const cType = r.content_type as 'movie' | 'episode';
      const cId = String(r.content_id);
      let title = 'Untitled';
      let posterUrl: string | null = null;
      if (cType === 'movie') {
        const m = this.getMovieById(cId);
        if (m) {
          title = m.title;
          posterUrl = m.posterUrl;
        }
      } else {
        const ep = this.getEpisodeById(cId);
        if (ep) {
          const ser = this.getSeriesById(ep.seriesId);
          title = `${ser?.title || 'Series'} · S${ep.seasonNumber}E${ep.episodeNumber} — ${ep.title}`;
          posterUrl = ser?.posterUrl || ep.stillUrl;
        }
      }

      return {
        id: String(r.id),
        userId: String(r.user_id),
        assetId: String(r.asset_id),
        contentType: cType,
        contentId: cId,
        title,
        posterUrl,
        deviceId: String(r.device_id),
        platform: r.platform as PlatformType,
        status: r.status as DownloadStatus,
        quality: String(r.quality),
        bytesDownloaded: Number(r.bytes_downloaded),
        totalBytes: Number(r.total_bytes),
        errorMessage: r.error_message ? String(r.error_message) : null,
        updatedAt: String(r.updated_at),
      };
    });
  }

  deleteDownloadRecord(userId: string, downloadId: string): boolean {
    const res = this.db.prepare('DELETE FROM downloads WHERE id = ? AND user_id = ?').run(downloadId, userId);
    return res.changes > 0;
  }

  getUserPreferences(userId: string): UserPreferences {
    const row = this.db.prepare('SELECT * FROM user_preferences WHERE user_id = ?').get(userId) as
      | Record<string, unknown>
      | undefined;
    if (!row) {
      return {
        userId,
        preferredQuality: 'auto',
        autoplayNext: true,
        subtitleLanguage: 'en',
        subtitleSize: 'medium',
        audioLanguage: 'en',
      };
    }
    return {
      userId,
      preferredQuality: String(row.preferred_quality),
      autoplayNext: Boolean(row.autoplay_next),
      subtitleLanguage: String(row.subtitle_language),
      subtitleSize: row.subtitle_size as UserPreferences['subtitleSize'],
      audioLanguage: String(row.audio_language),
    };
  }

  updateUserPreferences(userId: string, patch: Partial<Omit<UserPreferences, 'userId'>>): UserPreferences {
    const current = this.getUserPreferences(userId);
    const merged: UserPreferences = {
      userId,
      preferredQuality: patch.preferredQuality ?? current.preferredQuality,
      autoplayNext: patch.autoplayNext ?? current.autoplayNext,
      subtitleLanguage: patch.subtitleLanguage ?? current.subtitleLanguage,
      subtitleSize: patch.subtitleSize ?? current.subtitleSize,
      audioLanguage: patch.audioLanguage ?? current.audioLanguage,
    };
    const now = new Date().toISOString();
    this.db
      .prepare(
        `INSERT INTO user_preferences (user_id, preferred_quality, autoplay_next, subtitle_language, subtitle_size, audio_language, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT(user_id) DO UPDATE SET
           preferred_quality = excluded.preferred_quality,
           autoplay_next = excluded.autoplay_next,
           subtitle_language = excluded.subtitle_language,
           subtitle_size = excluded.subtitle_size,
           audio_language = excluded.audio_language,
           updated_at = excluded.updated_at`,
      )
      .run(
        userId,
        merged.preferredQuality,
        merged.autoplayNext ? 1 : 0,
        merged.subtitleLanguage,
        merged.subtitleSize,
        merged.audioLanguage,
        now,
      );
    return merged;
  }

  // ---------------- ADAPTERS, LOGS & ADMIN STATS ----------------

  listAdapters(): SourceAdapterConfig[] {
    const rows = this.db
      .prepare('SELECT * FROM source_adapters ORDER BY priority ASC')
      .all() as Array<Record<string, unknown>>;
    return rows.map((r) => ({
      id: String(r.id),
      name: String(r.name),
      adapterType: r.adapter_type as AdapterType,
      isEnabled: Boolean(r.is_enabled),
      priority: Number(r.priority),
      healthStatus: r.health_status as SourceAdapterConfig['healthStatus'],
      lastSyncAt: r.last_sync_at ? String(r.last_sync_at) : null,
      lastError: r.last_error ? String(r.last_error) : null,
    }));
  }

  toggleAdapter(actorId: string, adapterId: string, isEnabled: boolean): SourceAdapterConfig | null {
    const now = new Date().toISOString();
    this.db
      .prepare('UPDATE source_adapters SET is_enabled = ?, updated_at = ? WHERE id = ?')
      .run(isEnabled ? 1 : 0, now, adapterId);
    this.logActivity(actorId, 'admin.adapter_toggle', 'source_adapter', adapterId, { isEnabled });
    return this.listAdapters().find((a) => a.id === adapterId) || null;
  }

  runSourceHealthCheck(actorId: string): { checkedSources: number; healthy: number; unavailable: number } {
    const now = new Date().toISOString();
    const sources = this.db.prepare('SELECT * FROM media_sources').all() as Array<Record<string, unknown>>;
    let healthy = 0;
    let unavailable = 0;

    for (const s of sources) {
      const assets = this.db
        .prepare('SELECT id FROM media_assets WHERE source_id = ?')
        .all(String(s.id)) as Array<{ id: string }>;
      const status = assets.length > 0 ? 'healthy' : 'unavailable';
      if (status === 'healthy') healthy += 1;
      else unavailable += 1;
      this.db
        .prepare('UPDATE media_sources SET health_status = ?, last_checked_at = ?, updated_at = ? WHERE id = ?')
        .run(status, now, now, String(s.id));
    }

    this.db.prepare('UPDATE source_adapters SET last_sync_at = ?, updated_at = ?').run(now, now);
    this.logActivity(actorId, 'admin.source_health_check', 'source_adapter', null, {
      checkedSources: sources.length,
      healthy,
      unavailable,
    });

    return { checkedSources: sources.length, healthy, unavailable };
  }

  getAdminStats() {
    const totalUsers = (this.db.prepare('SELECT COUNT(*) as c FROM profiles').get() as { c: number }).c;
    const activeUsers = (
      this.db.prepare("SELECT COUNT(*) as c FROM profiles WHERE status = 'active'").get() as { c: number }
    ).c;
    const totalMovies = (this.db.prepare('SELECT COUNT(*) as c FROM movies').get() as { c: number }).c;
    const totalSeries = (this.db.prepare('SELECT COUNT(*) as c FROM series').get() as { c: number }).c;
    const totalEpisodes = (this.db.prepare('SELECT COUNT(*) as c FROM episodes').get() as { c: number }).c;
    const availableSources = (
      this.db.prepare("SELECT COUNT(*) as c FROM media_sources WHERE health_status = 'healthy'").get() as { c: number }
    ).c;
    const failedSources = (
      this.db.prepare("SELECT COUNT(*) as c FROM media_sources WHERE health_status != 'healthy'").get() as { c: number }
    ).c;
    const totalDownloads = (
      this.db.prepare("SELECT COUNT(*) as c FROM downloads WHERE status = 'completed'").get() as { c: number }
    ).c;
    const storageBytes = (
      this.db.prepare('SELECT COALESCE(SUM(file_size_bytes), 0) as s FROM media_assets').get() as { s: number }
    ).s;

    return {
      totalUsers,
      activeUsers,
      totalMovies,
      totalSeries,
      totalEpisodes,
      availableSources,
      failedSources,
      totalDownloads,
      storageBytes,
    };
  }

  logActivity(
    actorId: string | null,
    action: string,
    targetType: string,
    targetId: string | null,
    metadata: Record<string, unknown>,
  ): void {
    this.db
      .prepare(
        `INSERT INTO activity_logs (id, actor_id, action, target_type, target_id, metadata_json, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(crypto.randomUUID(), actorId, action, targetType, targetId, JSON.stringify(metadata), new Date().toISOString());
  }

  listActivityLogs(limit = 50): ActivityLogEntry[] {
    const rows = this.db
      .prepare(
        `SELECT l.*, p.email as actor_email
         FROM activity_logs l
         LEFT JOIN profiles p ON p.id = l.actor_id
         ORDER BY l.created_at DESC
         LIMIT ?`,
      )
      .all(limit) as Array<Record<string, unknown>>;

    return rows.map((r) => ({
      id: String(r.id),
      actorId: r.actor_id ? String(r.actor_id) : null,
      actorEmail: r.actor_email ? String(r.actor_email) : null,
      action: String(r.action),
      targetType: String(r.target_type),
      targetId: r.target_id ? String(r.target_id) : null,
      metadata: JSON.parse(String(r.metadata_json || '{}')) as Record<string, unknown>,
      createdAt: String(r.created_at),
    }));
  }

  listSchemaMigrations(): SchemaMigrationRecord[] {
    const rows = this.db
      .prepare('SELECT version, name, applied_at FROM schema_migrations ORDER BY version ASC')
      .all() as Array<{ version: number; name: string; applied_at: string }>;
    return rows.map((r) => ({
      version: Number(r.version),
      name: String(r.name),
      appliedAt: String(r.applied_at),
    }));
  }

  listScrapeSources(): ScrapeSourceHealth[] {
    const rows = this.db
      .prepare('SELECT * FROM scrape_sources ORDER BY name ASC')
      .all() as Array<Record<string, unknown>>;
    return rows.map((r) => ({
      id: String(r.id),
      name: String(r.name),
      enabled: Boolean(r.enabled),
      intervalMinutes: Number(r.interval_minutes),
      lastRunAt: r.last_run_at ? String(r.last_run_at) : null,
      lastStatus: (r.last_status as ScrapeSourceHealth['lastStatus']) || 'idle',
      lastError: r.last_error ? String(r.last_error) : null,
      itemsAdded: Number(r.items_added || 0),
      totalRuns: Number(r.total_runs || 0),
    }));
  }

  recordScrapeRun(entry: {
    triggerType: 'scheduled' | 'manual' | 'search';
    addedMovies: number;
    addedSeries: number;
    sourcesChecked: string[];
    sourceDetails?: Array<{ name: string; status: 'success' | 'degraded' | 'failed'; count: number; error?: string }>;
    errorMessage?: string | null;
  }): void {
    const now = new Date().toISOString();
    const runStatus = entry.errorMessage
      ? 'failed'
      : entry.sourcesChecked.length > 0
        ? 'success'
        : 'partial';

    this.db
      .prepare(
        `INSERT INTO scrape_runs (id, started_at, finished_at, trigger_type, added_movies, added_series, sources_checked_json, status, error_message)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        crypto.randomUUID(),
        now,
        now,
        entry.triggerType,
        entry.addedMovies,
        entry.addedSeries,
        JSON.stringify(entry.sourcesChecked),
        runStatus,
        entry.errorMessage ?? null,
      );

    const details =
      entry.sourceDetails && entry.sourceDetails.length > 0
        ? entry.sourceDetails
        : entry.sourcesChecked.map((name) => ({
            name,
            status: 'success' as const,
            count: Math.max(0, entry.addedMovies + entry.addedSeries),
            error: undefined,
          }));

    const upsertSource = this.db.prepare(`
      INSERT INTO scrape_sources (id, name, enabled, interval_minutes, last_run_at, last_status, last_error, items_added, total_runs, updated_at)
      VALUES (?, ?, 1, 15, ?, ?, ?, ?, 1, ?)
      ON CONFLICT(id) DO UPDATE SET
        last_run_at = excluded.last_run_at,
        last_status = excluded.last_status,
        last_error = excluded.last_error,
        items_added = scrape_sources.items_added + excluded.items_added,
        total_runs = scrape_sources.total_runs + 1,
        updated_at = excluded.updated_at
    `);

    for (const d of details) {
      const id = d.name.toLowerCase().replace(/[^a-z0-9]+/g, '-');
      upsertSource.run(id, d.name, now, d.status, d.error ?? null, d.count, now);
    }
  }

  getScraperStatus() {
    const sources = this.listScrapeSources();
    const lastRunRow = this.db
      .prepare('SELECT finished_at FROM scrape_runs ORDER BY finished_at DESC LIMIT 1')
      .get() as { finished_at: string | null } | undefined;
    const totalMovies = (this.db.prepare('SELECT COUNT(*) as c FROM movies').get() as { c: number }).c;
    const totalSeries = (this.db.prepare('SELECT COUNT(*) as c FROM series').get() as { c: number }).c;
    return {
      lastRunAt: lastRunRow?.finished_at ? String(lastRunRow.finished_at) : null,
      sources,
      totalMovies,
      totalSeries,
      migrations: this.listSchemaMigrations(),
    };
  }

  // ---------------- MAPPERS ----------------

  private mapProfile(row: ProfileRow): UserProfile {
    return {
      id: row.id,
      email: row.email,
      displayName: row.display_name,
      role: row.role,
      status: row.status,
      sessionVersion: row.session_version,
      invitedBy: row.invited_by,
      createdAt: row.created_at,
      updatedAt: row.updated_at,
    };
  }

  private mapInvitation(row: Record<string, unknown>): InvitationRecord {
    return {
      id: String(row.id),
      label: row.label ? String(row.label) : null,
      role: row.role as UserRole,
      createdBy: String(row.created_by),
      expiresAt: String(row.expires_at),
      maxUses: Number(row.max_uses),
      currentUses: Number(row.current_uses),
      revokedAt: row.revoked_at ? String(row.revoked_at) : null,
      createdAt: String(row.created_at),
    };
  }

  private getTaxonomyNames(
    kind: 'genres' | 'categories',
    contentType: 'movie' | 'series',
    contentId: string,
  ): string[] {
    const sql =
      kind === 'genres'
        ? 'SELECT t.name FROM genres t JOIN content_genres j ON j.genre_id = t.id WHERE j.content_type = ? AND j.content_id = ?'
        : 'SELECT t.name FROM categories t JOIN content_categories j ON j.category_id = t.id WHERE j.content_type = ? AND j.content_id = ?';
    const rows = this.db.prepare(sql).all(contentType, contentId) as Array<{ name: string }>;
    return rows.map((r) => r.name);
  }

  private getSubtitleLanguageCodes(contentType: 'movie' | 'episode', contentId: string): string[] {
    const rows = this.db
      .prepare('SELECT DISTINCT language_code FROM subtitles WHERE content_type = ? AND content_id = ?')
      .all(contentType, contentId) as Array<{ language_code: string }>;
    return rows.map((r) => normalizeLanguageCode(r.language_code, '')).filter(isEnglishOrHindiCode);
  }

  private mapMovie(row: Record<string, unknown>): MovieItem {
    const id = String(row.id);
    return {
      id,
      tmdbId: row.tmdb_id !== null && row.tmdb_id !== undefined ? Number(row.tmdb_id) : null,
      title: String(row.title),
      originalTitle: row.original_title ? String(row.original_title) : null,
      overview: String(row.overview || ''),
      releaseYear: row.release_year !== null && row.release_year !== undefined ? Number(row.release_year) : null,
      runtimeMinutes:
        row.runtime_minutes !== null && row.runtime_minutes !== undefined ? Number(row.runtime_minutes) : null,
      language: normalizeLanguageCode(String(row.language || 'en'), 'en'),
      posterUrl: row.poster_url ? String(row.poster_url) : null,
      backdropUrl: row.backdrop_url ? String(row.backdrop_url) : null,
      rating: row.rating !== null && row.rating !== undefined ? Number(row.rating) : null,
      cast: JSON.parse(String(row.cast_json || '[]')) as CastMember[],
      genres: this.getTaxonomyNames('genres', 'movie', id),
      categories: this.getTaxonomyNames('categories', 'movie', id),
      isPublished: Boolean(row.is_published),
      isFeatured: Boolean(row.is_featured),
      isTestFixture: Boolean(row.is_test_fixture),
      createdAt: String(row.created_at),
      availability: this.getAvailability('movie', id),
      subtitleLanguages: this.getSubtitleLanguageCodes('movie', id),
    };
  }

  private mapEpisode(row: Record<string, unknown>): EpisodeItem {
    const id = String(row.id);
    return {
      id,
      seriesId: String(row.series_id),
      seasonId: String(row.season_id),
      seasonNumber: Number(row.season_number ?? 1),
      episodeNumber: Number(row.episode_number),
      title: String(row.title),
      overview: String(row.overview || ''),
      runtimeMinutes:
        row.runtime_minutes !== null && row.runtime_minutes !== undefined ? Number(row.runtime_minutes) : null,
      stillUrl: row.still_url ? String(row.still_url) : null,
      airDate: row.air_date ? String(row.air_date) : null,
      availability: this.getAvailability('episode', id),
      subtitleLanguages: this.getSubtitleLanguageCodes('episode', id),
    };
  }

  private mapSeries(row: Record<string, unknown>): SeriesItem {
    const id = String(row.id);
    const seasonRows = this.db
      .prepare('SELECT * FROM seasons WHERE series_id = ? ORDER BY season_number ASC')
      .all(id) as Array<Record<string, unknown>>;

    const seasons: SeasonItem[] = seasonRows.map((sr) => {
      const seasonId = String(sr.id);
      const epRows = this.db
        .prepare(
          `SELECT e.*, se.season_number
           FROM episodes e
           JOIN seasons se ON se.id = e.season_id
           WHERE e.season_id = ?
           ORDER BY e.episode_number ASC`,
        )
        .all(seasonId) as Array<Record<string, unknown>>;

      return {
        id: seasonId,
        seriesId: id,
        seasonNumber: Number(sr.season_number),
        title: String(sr.title),
        overview: String(sr.overview || ''),
        posterUrl: sr.poster_url ? String(sr.poster_url) : null,
        episodes: epRows.map((er) => this.mapEpisode(er)),
      };
    });

    return {
      id,
      tmdbId: row.tmdb_id !== null && row.tmdb_id !== undefined ? Number(row.tmdb_id) : null,
      title: String(row.title),
      overview: String(row.overview || ''),
      firstAirYear:
        row.first_air_year !== null && row.first_air_year !== undefined ? Number(row.first_air_year) : null,
      language: normalizeLanguageCode(String(row.language || 'en'), 'en'),
      posterUrl: row.poster_url ? String(row.poster_url) : null,
      backdropUrl: row.backdrop_url ? String(row.backdrop_url) : null,
      rating: row.rating !== null && row.rating !== undefined ? Number(row.rating) : null,
      cast: JSON.parse(String(row.cast_json || '[]')) as CastMember[],
      genres: this.getTaxonomyNames('genres', 'series', id),
      categories: this.getTaxonomyNames('categories', 'series', id),
      isPublished: Boolean(row.is_published),
      isFeatured: Boolean(row.is_featured),
      isTestFixture: Boolean(row.is_test_fixture),
      createdAt: String(row.created_at),
      seasons,
    };
  }

  private mapProgress(row: Record<string, unknown>): WatchProgressRecord {
    return {
      id: String(row.id),
      userId: String(row.user_id),
      contentType: row.content_type as 'movie' | 'episode',
      contentId: String(row.content_id),
      positionSeconds: Number(row.position_seconds),
      durationSeconds: Number(row.duration_seconds),
      completed: Boolean(row.completed),
      lastPlaybackAt: String(row.last_playback_at),
      lastSyncedAt: String(row.last_synced_at),
    };
  }

  private mapRecommendation(row: Record<string, unknown>): RecommendationRecord {
    return {
      id: String(row.id),
      userId: String(row.user_id),
      authorName: String(row.author_name),
      contentType: row.content_type as 'movie' | 'series',
      contentId: String(row.content_id),
      title: String(row.title),
      posterUrl: row.poster_url ? String(row.poster_url) : null,
      note: String(row.note || ''),
      shareCode: String(row.share_code),
      createdAt: String(row.created_at),
    };
  }
}
