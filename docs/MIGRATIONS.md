# Database Migrations & RLS Verification

## Migration Order
1. `supabase/migrations/001_initial_schema.sql`: Creates all 19 core tables (`profiles`, `invitations`, `movies`, `series`, `seasons`, `episodes`, `genres`, `categories`, `source_adapters`, `media_sources`, `media_assets`, `subtitles`, `content_rights`, `watch_progress`, `watchlists`, `favorites`, `downloads`, `user_preferences`, `activity_logs`) plus taxonomy join tables, indexes, and `updated_at` triggers.
2. `supabase/migrations/002_rls_policies.sql`: Enables Row Level Security across all tables, restricts private tables (`watch_progress`, `watchlists`, `favorites`, `downloads`, `user_preferences`) to `auth.uid() = user_id` for active users, prevents self-role/status escalation, and restricts `invitations`, `source_adapters`, `media_sources`, `media_assets`, `content_rights`, and `activity_logs` to verified administrators.
3. `supabase/policies/rls_verification.sql`: Post-migration verification queries to confirm RLS is active and `anon` has zero access.

## Applying to Supabase
Using Supabase CLI or SQL Editor (Staging first, then Production after approval):
```bash
supabase db push
```
Or paste `001_initial_schema.sql` followed by `002_rls_policies.sql` into the Supabase SQL Editor and run `rls_verification.sql`.
