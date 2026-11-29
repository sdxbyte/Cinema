# Changelog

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
