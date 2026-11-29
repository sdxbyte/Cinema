-- Verification queries to run against Supabase SQL Editor after applying migrations
-- 1. Confirm RLS is enabled on all public tables
SELECT tablename, rowsecurity
FROM pg_tables
WHERE schemaname = 'public'
ORDER BY tablename;

-- 2. Confirm anonymous role has zero direct access to sensitive tables
SET LOCAL ROLE anon;
SELECT count(*) AS should_fail_or_zero FROM public.movies;
RESET ROLE;
