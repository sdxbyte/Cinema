# Changelog

## 1.0.29

- **15-Minute Independent Non-AI Scraping & English/Hindi Focus**: Updated background catalog discovery across server and standalone Android APK to auto-refresh every 15 minutes with zero AI calls/credits, prioritizing English and Hindi titles and retaining other languages only when English or Hindi audio/subtitles exist.
- **Audio, Subtitles & Video Player Fixes**: Eliminated stream reloads when switching audio tracks, preserved subtitle selections and Blob URLs across track toggles, added server `ffprobe` stream discovery, fixed multi-track `TrackGroup` enumeration and override clearing in `CinemaPlayerActivity.kt`, and improved mobile portrait/landscape HUD fit.
- **Netflix-Style Catalog, Details & Downloads UI**: Redesigned Hero billboard (`N` mark), `MediaPosterCard`, `DetailModal` (stacked CTAs, underlined tabs, season downloads, circular progress rings), `DownloadsView` (segmented device storage bar, stacked series folders, non-expiring APK storage), and dark edge-to-edge Android cutout theming.
- **Zero-Effort GitHub Auto-Updater & Persistence**: Added automatic startup/resume/15-minute GitHub release checking, background APK download + SHA-256/certificate verification, one-tap install prompting (with auto-retry after unknown-sources permission), and `CinemaStateBridge` state preservation across updates.

## 1.0.28

- **Netflix UI & Navigation**: Streamlined mobile bottom bar strictly to 5 tabs (`Home`, `Search`, `My List`, `Downloads`, `Profile`), added deterministic non-AI `"Recommended for You"` and `"Recently Added"` swimlanes, and built `ProfileView` with playback preferences, source health monitoring, and JSON library backup/restore.
- **High-Speed Internal Android Downloads**: Added `CinemaFastDownloader.kt` with 6-worker parallel HTTP Range chunking, `FileChannel` segment persistence, resume recovery without restarting completed segments, SHA-256 verification, internal `filesDir` storage, live ETA readout, and direct `file://` playback inside `CinemaPlayerActivity` / `CinemaDownloadService`.
- **Android-Native Polish**: Configured dark `#141414` edge-to-edge WebView surface, overscroll suppression, `adjustResize` keyboard handling, `onPause()` progress sync trigger (`cinema:app-pause`), ProGuard `@JavascriptInterface` preservation, and `IMPORTANCE_LOW` download notification channel.
- **Non-AI Automated Scraping & Schema Migrations**: Added versioned `schema_migrations` (`v1`–`v3`) with pre-upgrade `.bak-*` SQLite snapshots, `scrape_sources` & `scrape_runs` telemetry tables, `/api/scraper/status` & `/api/system/info`, and a 6-hour background catalog sync scheduler in `server.ts`.
- **GitHub In-App APK Updater**: Added `CinemaUpdater.kt`, scoped `FileProvider`, `REQUEST_INSTALL_PACKAGES`, SHA-256 + signing-certificate verification against public GitHub Releases (`sdxbyte/Cinema`), and dynamic CI versioning (`-PcinemaVersionCode` / `-PcinemaVersionName`) with `.apk.sha256` checksum release assets.

## 1.0.0

- **Database & Security**: Created 19-table PostgreSQL schema (`supabase/migrations/001_initial_schema.sql`), RLS isolation policies (`002_rls_policies.sql`), and `node:sqlite` local repository.
- **Invitation-Only Auth**: Implemented `scrypt` hashing, SHA-256 invitation token redemption with expiry/usage limits/revocation, account suspension, and global session revocation.
- **Ingestion & Metadata**: Added `PublicDomainAdapter`, `LicensedStreamAdapter`, `PersonalMediaAdapter`, `MetadataOnlyAdapter`, rights validator, and server-side TMDB proxy.
- **Web & PWA**: Built dark-first cinematic UI (Home, Movies, Series, Search, Downloads, Profile, Admin Console), HTML5/`hls.js` player, WebVTT subtitles, PiP, monotonic progress sync, and IndexedDB offline media downloads.
- **Android Bridge (`com.sdxbyte.cinema`)**: Authored Capacitor config, `CinemaMedia3Plugin.kt`, `CinemaPlayerActivity.kt`, and `CinemaDownloadService.kt`.
- **Admin Content CRUD**: Added full movie editing, series/season/episode management, per-title media source inspection/addition/deletion with rights expiration enforcement, and subtitle track attachment (`/api/admin/*` and `AdminDashboard`).
- **Android APK Project (`com.sdxbyte.cinema`)**: Added complete Gradle configuration (`settings.gradle`, `build.gradle`, `gradle.properties`, `app/build.gradle`, `proguard-rules.pro`, `AndroidManifest.xml`, `styles.xml`), Capacitor bridge (`CinemaMedia3Plugin.kt`), Media3 ExoPlayer (`CinemaPlayerActivity.kt`), and offline `DownloadService` (`CinemaDownloadService.kt`).
- **CI/CD & Documentation**: Added `.github/workflows/ci.yml` for web lint/unit/integration/security/Playwright E2E + Android debug APK CI builds, alongside `docs/API.md`, `docs/MIGRATIONS.md`, `docs/ANDROID_BUILD.md`, and `docs/DEPLOYMENT.md`.
- **Zero-Cost Ready**: Added keyless Internet Archive public-domain film & TVmaze TV discovery (`/api/admin/free-catalog/search`), Vercel serverless entry (`api/index.ts`), `Dockerfile`, `render.yaml`, and Gradle setup in `.github/workflows/ci.yml`.
- **Verification**: Verified via Vitest unit, integration, and security suites plus Playwright offline PWA end-to-end verification.
