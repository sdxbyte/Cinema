# Database Migrations & RLS Verification

## SQLite Local Repository (`packages/database/src/sqlite-store.ts`)
CINEMA runs automatic versioned schema migrations (`schema_migrations` table) cleanly on startup without destructive resets:
- **Migration `v1` (`baseline_core_schema`)**: Establishes baseline core tables (`profiles`, `movies`, `series`, `seasons`, `episodes`, `media_sources`, `media_assets`, `subtitles`, `watch_progress`, `watchlists`, `favorites`, `downloads`, `user_preferences`, etc.).
- **Migration `v2` (`scrape_sources_and_runs`)**: Adds `scrape_sources` (default public-domain/archive sources, 360-minute interval, per-source health) and `scrape_runs` execution history.
- **Migration `v3` (`catalog_and_download_indexes`)**: Creates indexes on `downloads(content_type, content_id)`, `movies(created_at DESC)`, and `series(created_at DESC)`.
- **Pre-Upgrade Safeguard Backups**: Before applying pending migrations to an existing SQLite database, `createDatabaseBackup()` checkpoints WAL and copies a `.bak-<version>-<timestamp>` snapshot (retaining the 3 most recent backups).

## PostgreSQL / Supabase Migration Order
1. `supabase/migrations/001_initial_schema.sql`: Creates all 19 core tables plus taxonomy join tables, indexes, and `updated_at` triggers.
2. `supabase/migrations/002_rls_policies.sql`: Enables Row Level Security across all tables, restricts private tables (`watch_progress`, `watchlists`, `favorites`, `downloads`, `user_preferences`) to `auth.uid() = user_id` for active users, prevents self-role/status escalation, and restricts `invitations`, `source_adapters`, `media_sources`, `media_assets`, `content_rights`, and `activity_logs` to verified administrators.
3. `supabase/policies/rls_verification.sql`: Post-migration verification queries to confirm RLS is active and `anon` has zero access.

## Applying to Supabase
Using Supabase CLI or SQL Editor (Staging first, then Production after approval):
```bash
supabase db push
```
Or paste `001_initial_schema.sql` followed by `002_rls_policies.sql` into the Supabase SQL Editor and run `rls_verification.sql`.
