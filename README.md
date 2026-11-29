# CINEMA

Private, invitation-only movie and television series discovery, catalogue management, streaming, and offline playback platform.

## Architecture

- **Web & PWA (`src/`, `vite.config.ts`)**: React 19, TypeScript, Tailwind CSS v4, `hls.js` adaptive playback, Service Worker (Workbox via `vite-plugin-pwa`), and IndexedDB offline media storage (`idb`).
- **Backend API (`server.ts`, `server/app.ts`)**: Express + Helmet + Zod validation, `scrypt` password hashing, HMAC-signed session tokens with `session_version` revocation, invitation-only onboarding, signed media URL authorization, and monotonic timestamp conflict resolution.
- **Database (`supabase/migrations/`, `packages/database/`)**: 19-table normalized PostgreSQL schema with Row Level Security (`supabase/migrations/001_initial_schema.sql`, `002_rls_policies.sql`) and a local `node:sqlite` store for isolated dev/testing when Supabase credentials are not yet configured.
- **Android Native (`apps/mobile/`)**: Capacitor configuration (`com.sdxbyte.cinema`) + Kotlin `CinemaMedia3Plugin`, `CinemaPlayerActivity` (ExoPlayer + MediaSession + PiP), and `CinemaDownloadService` (persistent Media3 background downloads).
- **Content Ingestion (`services/source-adapters/`, `services/ingestion/`, `services/metadata/`)**: Modular adapters (`public_domain`, `licensed`, `personal`, `metadata_only`), content rights validator, and rate-limited TMDB API proxy.

## Local Development

```bash
npm install
npm run dev
```

On first launch, open the application to claim the initial Administrator account (or configure `ADMIN_BOOTSTRAP_SECRET` in environment variables).

## Verification Commands

```bash
npm run lint
npm run build
npm test
npm run test:e2e
```
