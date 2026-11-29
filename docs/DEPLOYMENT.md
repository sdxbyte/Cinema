# Deployment Guide (Free-Tier & Production)

CINEMA runs with **$0 infrastructure cost** out of the box using built-in `node:sqlite`, Express, Vite PWA, and keyless Internet Archive / TVmaze catalog discovery, while also supporting Supabase PostgreSQL + Cloudflare R2 + TMDB for multi-region scale.

## 1. Zero-Cost Built-In Deployment (AI Studio / Render / Docker)
- **Already Live in AI Studio**: No extra database or API keys are required. Built-in `node:sqlite` (`data/cinema.db`) persists users, invitations, catalog records, progress, and download state automatically.
- **Render Free Tier**: Connect the GitHub repository on Render and use the included `render.yaml` Blueprint (auto-generates `ADMIN_BOOTSTRAP_SECRET` and `MEDIA_SIGNING_SECRET`).
- **Docker / Fly.io / Cloud Run**: Build and run using the included `Dockerfile` (serves frontend + `/api/*` on port `3000`).

## 2. Vercel Hobby (Free Tier) + Supabase Free Tier
1. Create free **Staging** and **Production** Supabase projects and disable public email self-signups.
2. Apply `supabase/migrations/001_initial_schema.sql` and `supabase/migrations/002_rls_policies.sql`.
3. Verify isolation using `supabase/policies/rls_verification.sql`.
4. Connect the GitHub repository to Vercel (`vercel.json` routes `/api/*` to `api/index.ts` and SPA routes to `dist/index.html`).

## 3. Free Keyless Metadata & Media Sources
- **Internet Archive & TVmaze (No API Key, $0)**: Available directly in the Admin Console (`Free Archive` for public-domain movies with MP4 streams and `Free TVmaze` for series metadata).
- **TMDB (Optional, Free API Key)**: Set `TMDB_API_KEY` on the backend to enable TMDB search alongside the free keyless sources.
- **Media Storage**: Store personal/licensed files on Cloudflare R2 (10 GB/month free tier) and set `MEDIA_CDN_BASE_URL` + `MEDIA_SIGNING_SECRET`.

## 4. Free Android APK Builds
- Push to `main` on GitHub and `.github/workflows/ci.yml` automatically runs lint, tests, Playwright E2E, and builds the unsigned debug APK artifact (`cinema-android-debug-apk`) for free on GitHub-hosted runners.
