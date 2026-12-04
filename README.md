# CINEMA

Netflix-inspired movie and television series discovery, streaming, high-speed offline downloads, and automated public-domain catalog platform across Web/PWA and Android (`com.sdxbyte.cinema`).

## Architecture

- **Web & PWA (`src/`, `vite.config.ts`)**: React 19, TypeScript, Tailwind CSS v4, Netflix-style dark UI with 5-tab mobile navigation (`Home | Search | My List | Downloads | Profile`), deterministic recommendations (`src/lib/recommendations.ts`, zero AI), `hls.js` adaptive playback, WebVTT/SRT subtitle cues, Workbox Service Worker, and IndexedDB offline storage.
- **Backend API & Scheduler (`server.ts`, `server/app.ts`)**: Express + Helmet + Zod validation, signed media URL authorization, monotonic timestamp conflict resolution, and an automated 6-hour non-AI background catalog scraper with per-source health telemetry (`/api/scraper/status`, `/api/system/info`).
- **Database (`supabase/migrations/`, `packages/database/`)**: 19-table normalized PostgreSQL schema with Row Level Security plus a `node:sqlite` repository featuring versioned `schema_migrations` (`v1`–`v3`), pre-migration `.bak-*` snapshots, and `scrape_sources` / `scrape_runs` tables.
- **Android Native (`apps/mobile/`)**: Capacitor (`com.sdxbyte.cinema`) + Kotlin `CinemaMedia3Plugin`, `CinemaPlayerActivity` (ExoPlayer + MediaSession + PiP + multi-track audio/subtitles), `CinemaFastDownloader` (6-worker parallel HTTP Range engine + SHA-256 verification + `filesDir` internal storage), `CinemaDownloadService` (Media3 HLS/DASH offline cache), and `CinemaUpdater` (GitHub Releases APK verification + `FileProvider` install).
- **Content Ingestion (`services/source-adapters/`, `services/ingestion/`, `services/metadata/`)**: Modular adapters, rights validator, keyless multi-source scraper (`Internet Archive`, `WikiFlix`, `GitHub`, `Cinemata`, `RetroFlix`, `FMHY`), and HD artwork resolver (zero external LLM/AI usage).

## Local Development

```bash
npm install
npm run dev
```

## Verification Commands

```bash
npm run lint
npm run build
npm test
npm run test:e2e
```
