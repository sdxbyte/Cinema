# CINEMA API Specification

All authenticated routes require `Authorization: Bearer <token>` and verify `profiles.status = 'active'` and matching `session_version`.

## Authentication & Invitations
- `GET /api/auth/bootstrap-status` — Returns `{ adminInitialized, bootstrapSecretRequired }`.
- `POST /api/auth/bootstrap-admin` — One-time initial admin claim (locks permanently once first admin exists).
- `POST /api/auth/login` — Verifies `scrypt` password hash and active account status; returns signed Bearer token.
- `POST /api/auth/register` — Always returns `403` (public self-registration disabled).
- `POST /api/auth/invitations/validate` — Rate-limited invitation token check.
- `POST /api/auth/invitations/redeem` — Atomically increments `current_uses`, creates `member` profile, and issues session token.
- `GET /api/auth/me` — Returns current user profile and playback/subtitle preferences.
- `POST /api/auth/sessions/revoke-all` — Increments `session_version` to invalidate all active tokens across Web & Android.
- `POST /api/auth/password-reset` — Updates password (`scrypt`) and invalidates previous sessions.

## Catalogue, Playback & Sync
- `GET /api/catalog/home` — Featured title, movies, series, continue watching, recently watched, watchlist, favorites.
- `GET /api/catalog/search` — Query by `q` (title/actor/year/genre), `type`, `genre`, `year`, `language`, `sort`.
- `GET /api/catalog/movies/:id` & `GET /api/catalog/series/:id` — Detailed metadata and availability.
- `POST /api/playback/authorize` — Validates `content_rights` + adapter health and returns short-lived signed stream/download URLs (blocks `metadata_only` with `403`).
- `POST /api/progress/sync` — Monotonic timestamp sync (`lastPlaybackAt` conflict check prevents stale offline overwrites).
- `POST /api/watchlist/toggle` & `POST /api/favorites/toggle` — Per-user saved states.
- `GET /api/downloads`, `POST /api/downloads/records`, `DELETE /api/downloads/:id` — Per-device download status tracking.
- `PATCH /api/preferences` — Playback quality, autoplay next, subtitle language/size, audio language.
- `POST /api/catalog/scrape` — Triggers non-AI multi-source public-domain discovery and persists newly discovered playable titles + HD artwork.
- `GET /api/scraper/status` — Returns scheduler interval (`360` minutes), `aiEnabled: false`, last run timestamp, per-source health telemetry, catalog counts, and applied SQLite `schema_migrations`.
- `GET /api/system/info` — Returns current backend service version, database migration history, and catalog totals.

## Administrator (`/api/admin/*`, `role = 'admin'`)
- `GET /api/admin/overview` — Real database stats, users, invitations, adapters, audit logs, movies, series.
- `POST /api/admin/invitations` & `PATCH /api/admin/invitations/:id/revoke` — Issue & revoke invite tokens.
- `PATCH /api/admin/users/:id/status` — Suspend or reactivate accounts.
- `POST /api/admin/movies`, `PATCH /api/admin/movies/:id`, `DELETE /api/admin/movies/:id` — Movie CRUD.
- `POST /api/admin/series`, `DELETE /api/admin/series/:id`, `POST /api/admin/series/:id/seasons`, `POST /api/admin/seasons/:id/episodes` — Series hierarchy management.
- `GET /api/admin/sources`, `POST /api/admin/sources`, `DELETE /api/admin/sources/:id`, `POST /api/admin/subtitles` — Authorized media sources, rights expiry, and subtitle tracks.
- `PATCH /api/admin/adapters/:id` & `POST /api/admin/sources/health-check` — Source adapter controls & health verification.
- `GET /api/admin/free-catalog/search` — Keyless, zero-cost Internet Archive public-domain film & TVmaze TV metadata search.
- `GET /api/admin/tmdb/search` — Optional rate-limited server-side TMDB search proxy.
