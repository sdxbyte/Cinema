-- CINEMA — Initial PostgreSQL Schema (19 Core Tables + Join Relations)
-- Target: Supabase PostgreSQL 15+

CREATE EXTENSION IF NOT EXISTS "pgcrypto";
CREATE EXTENSION IF NOT EXISTS "pg_trgm";

-- Helper trigger for updated_at timestamps
CREATE OR REPLACE FUNCTION public.set_updated_at()
RETURNS TRIGGER AS $$
BEGIN
  NEW.updated_at = NOW();
  RETURN NEW;
END;
$$ LANGUAGE plpgsql;

-- 1. profiles (linked to auth.users)
CREATE TABLE public.profiles (
  id UUID PRIMARY KEY REFERENCES auth.users(id) ON DELETE CASCADE,
  email TEXT NOT NULL UNIQUE,
  display_name TEXT NOT NULL,
  role TEXT NOT NULL DEFAULT 'member' CHECK (role IN ('admin', 'member')),
  status TEXT NOT NULL DEFAULT 'active' CHECK (status IN ('active', 'suspended')),
  session_version INTEGER NOT NULL DEFAULT 1,
  invited_by UUID REFERENCES public.profiles(id) ON DELETE SET NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE TRIGGER trg_profiles_updated_at
  BEFORE UPDATE ON public.profiles
  FOR EACH ROW EXECUTE FUNCTION public.set_updated_at();

-- 2. invitations (never store plaintext token; store SHA-256 HMAC hash)
CREATE TABLE public.invitations (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  token_hash TEXT NOT NULL UNIQUE,
  label TEXT,
  role TEXT NOT NULL DEFAULT 'member' CHECK (role IN ('admin', 'member')),
  created_by UUID NOT NULL REFERENCES public.profiles(id) ON DELETE CASCADE,
  expires_at TIMESTAMPTZ NOT NULL,
  max_uses INTEGER NOT NULL DEFAULT 1 CHECK (max_uses > 0 AND max_uses <= 100),
  current_uses INTEGER NOT NULL DEFAULT 0 CHECK (current_uses >= 0),
  revoked_at TIMESTAMPTZ,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX idx_invitations_expires_at ON public.invitations(expires_at);

-- 3. movies
CREATE TABLE public.movies (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  tmdb_id INTEGER UNIQUE,
  title TEXT NOT NULL,
  original_title TEXT,
  overview TEXT NOT NULL DEFAULT '',
  release_year INTEGER CHECK (release_year BETWEEN 1888 AND 2100),
  runtime_minutes INTEGER CHECK (runtime_minutes >= 0),
  language TEXT NOT NULL DEFAULT 'en',
  poster_url TEXT,
  backdrop_url TEXT,
  rating NUMERIC(3, 1) CHECK (rating >= 0 AND rating <= 10),
  cast_json JSONB NOT NULL DEFAULT '[]'::jsonb,
  is_published BOOLEAN NOT NULL DEFAULT TRUE,
  is_featured BOOLEAN NOT NULL DEFAULT FALSE,
  is_test_fixture BOOLEAN NOT NULL DEFAULT FALSE,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX idx_movies_title_trgm ON public.movies USING gin (title gin_trgm_ops);
CREATE INDEX idx_movies_year ON public.movies(release_year);
CREATE INDEX idx_movies_published ON public.movies(is_published);

CREATE TRIGGER trg_movies_updated_at
  BEFORE UPDATE ON public.movies
  FOR EACH ROW EXECUTE FUNCTION public.set_updated_at();

-- 4. series
CREATE TABLE public.series (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  tmdb_id INTEGER UNIQUE,
  title TEXT NOT NULL,
  overview TEXT NOT NULL DEFAULT '',
  first_air_year INTEGER CHECK (first_air_year BETWEEN 1920 AND 2100),
  language TEXT NOT NULL DEFAULT 'en',
  poster_url TEXT,
  backdrop_url TEXT,
  rating NUMERIC(3, 1) CHECK (rating >= 0 AND rating <= 10),
  cast_json JSONB NOT NULL DEFAULT '[]'::jsonb,
  is_published BOOLEAN NOT NULL DEFAULT TRUE,
  is_featured BOOLEAN NOT NULL DEFAULT FALSE,
  is_test_fixture BOOLEAN NOT NULL DEFAULT FALSE,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX idx_series_title_trgm ON public.series USING gin (title gin_trgm_ops);
CREATE INDEX idx_series_year ON public.series(first_air_year);

CREATE TRIGGER trg_series_updated_at
  BEFORE UPDATE ON public.series
  FOR EACH ROW EXECUTE FUNCTION public.set_updated_at();

-- 5. seasons
CREATE TABLE public.seasons (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  series_id UUID NOT NULL REFERENCES public.series(id) ON DELETE CASCADE,
  season_number INTEGER NOT NULL CHECK (season_number >= 0),
  title TEXT NOT NULL,
  overview TEXT NOT NULL DEFAULT '',
  poster_url TEXT,
  air_date DATE,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  UNIQUE (series_id, season_number)
);

-- 6. episodes
CREATE TABLE public.episodes (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  series_id UUID NOT NULL REFERENCES public.series(id) ON DELETE CASCADE,
  season_id UUID NOT NULL REFERENCES public.seasons(id) ON DELETE CASCADE,
  episode_number INTEGER NOT NULL CHECK (episode_number >= 0),
  title TEXT NOT NULL,
  overview TEXT NOT NULL DEFAULT '',
  runtime_minutes INTEGER CHECK (runtime_minutes >= 0),
  still_url TEXT,
  air_date DATE,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  UNIQUE (season_id, episode_number)
);

CREATE INDEX idx_episodes_series ON public.episodes(series_id);

CREATE TRIGGER trg_episodes_updated_at
  BEFORE UPDATE ON public.episodes
  FOR EACH ROW EXECUTE FUNCTION public.set_updated_at();

-- 7. genres
CREATE TABLE public.genres (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  slug TEXT NOT NULL UNIQUE,
  name TEXT NOT NULL UNIQUE
);

-- 8. categories
CREATE TABLE public.categories (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  slug TEXT NOT NULL UNIQUE,
  name TEXT NOT NULL,
  sort_order INTEGER NOT NULL DEFAULT 0
);

-- Content taxonomy join tables
CREATE TABLE public.content_genres (
  content_type TEXT NOT NULL CHECK (content_type IN ('movie', 'series')),
  content_id UUID NOT NULL,
  genre_id UUID NOT NULL REFERENCES public.genres(id) ON DELETE CASCADE,
  PRIMARY KEY (content_type, content_id, genre_id)
);

CREATE TABLE public.content_categories (
  content_type TEXT NOT NULL CHECK (content_type IN ('movie', 'series')),
  content_id UUID NOT NULL,
  category_id UUID NOT NULL REFERENCES public.categories(id) ON DELETE CASCADE,
  PRIMARY KEY (content_type, content_id, category_id)
);

-- 9. source_adapters
CREATE TABLE public.source_adapters (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  name TEXT NOT NULL UNIQUE,
  adapter_type TEXT NOT NULL CHECK (adapter_type IN ('public_domain', 'licensed', 'personal', 'metadata_only')),
  is_enabled BOOLEAN NOT NULL DEFAULT TRUE,
  priority INTEGER NOT NULL DEFAULT 100,
  health_status TEXT NOT NULL DEFAULT 'healthy' CHECK (health_status IN ('healthy', 'degraded', 'unavailable')),
  last_sync_at TIMESTAMPTZ,
  last_error TEXT,
  config_meta JSONB NOT NULL DEFAULT '{}'::jsonb,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE TRIGGER trg_source_adapters_updated_at
  BEFORE UPDATE ON public.source_adapters
  FOR EACH ROW EXECUTE FUNCTION public.set_updated_at();

-- 10. media_sources
CREATE TABLE public.media_sources (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  adapter_id UUID NOT NULL REFERENCES public.source_adapters(id) ON DELETE RESTRICT,
  content_type TEXT NOT NULL CHECK (content_type IN ('movie', 'episode')),
  content_id UUID NOT NULL,
  external_ref TEXT,
  priority INTEGER NOT NULL DEFAULT 100,
  health_status TEXT NOT NULL DEFAULT 'healthy' CHECK (health_status IN ('healthy', 'degraded', 'unavailable')),
  last_checked_at TIMESTAMPTZ,
  last_error TEXT,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX idx_media_sources_content ON public.media_sources(content_type, content_id);

CREATE TRIGGER trg_media_sources_updated_at
  BEFORE UPDATE ON public.media_sources
  FOR EACH ROW EXECUTE FUNCTION public.set_updated_at();

-- 11. media_assets
CREATE TABLE public.media_assets (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  source_id UUID NOT NULL REFERENCES public.media_sources(id) ON DELETE CASCADE,
  storage_key_or_url TEXT NOT NULL,
  format TEXT NOT NULL CHECK (format IN ('mp4', 'webm', 'hls', 'dash', 'mkv')),
  quality_label TEXT NOT NULL DEFAULT '1080p',
  file_size_bytes BIGINT NOT NULL DEFAULT 0 CHECK (file_size_bytes >= 0),
  duration_seconds INTEGER NOT NULL DEFAULT 0 CHECK (duration_seconds >= 0),
  is_drm_protected BOOLEAN NOT NULL DEFAULT FALSE,
  checksum_sha256 TEXT,
  audio_tracks_json JSONB NOT NULL DEFAULT '[]'::jsonb,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

-- 12. subtitles
CREATE TABLE public.subtitles (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  content_type TEXT NOT NULL CHECK (content_type IN ('movie', 'episode')),
  content_id UUID NOT NULL,
  language_code TEXT NOT NULL,
  label TEXT NOT NULL,
  format TEXT NOT NULL CHECK (format IN ('vtt', 'srt')),
  url_or_key TEXT NOT NULL,
  is_default BOOLEAN NOT NULL DEFAULT FALSE,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX idx_subtitles_content ON public.subtitles(content_type, content_id);

-- 13. content_rights
CREATE TABLE public.content_rights (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  source_id UUID NOT NULL UNIQUE REFERENCES public.media_sources(id) ON DELETE CASCADE,
  license_type TEXT NOT NULL CHECK (license_type IN ('public_domain', 'licensed', 'personal_owned', 'metadata_only')),
  stream_allowed BOOLEAN NOT NULL DEFAULT FALSE,
  download_allowed BOOLEAN NOT NULL DEFAULT FALSE,
  allowed_regions TEXT[] NOT NULL DEFAULT ARRAY['GLOBAL']::TEXT[],
  expires_at TIMESTAMPTZ,
  attribution_text TEXT,
  verified_by UUID REFERENCES public.profiles(id) ON DELETE SET NULL,
  verified_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

-- 14. watch_progress
CREATE TABLE public.watch_progress (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id UUID NOT NULL REFERENCES public.profiles(id) ON DELETE CASCADE,
  content_type TEXT NOT NULL CHECK (content_type IN ('movie', 'episode')),
  content_id UUID NOT NULL,
  position_seconds DOUBLE PRECISION NOT NULL DEFAULT 0 CHECK (position_seconds >= 0),
  duration_seconds DOUBLE PRECISION NOT NULL DEFAULT 0 CHECK (duration_seconds >= 0),
  completed BOOLEAN NOT NULL DEFAULT FALSE,
  last_playback_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  last_synced_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  UNIQUE (user_id, content_type, content_id)
);

CREATE INDEX idx_watch_progress_user_recent ON public.watch_progress(user_id, last_playback_at DESC);

-- 15. watchlists
CREATE TABLE public.watchlists (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id UUID NOT NULL REFERENCES public.profiles(id) ON DELETE CASCADE,
  content_type TEXT NOT NULL CHECK (content_type IN ('movie', 'series')),
  content_id UUID NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  UNIQUE (user_id, content_type, content_id)
);

-- 16. favorites
CREATE TABLE public.favorites (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id UUID NOT NULL REFERENCES public.profiles(id) ON DELETE CASCADE,
  content_type TEXT NOT NULL CHECK (content_type IN ('movie', 'series')),
  content_id UUID NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  UNIQUE (user_id, content_type, content_id)
);

-- 17. downloads
CREATE TABLE public.downloads (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id UUID NOT NULL REFERENCES public.profiles(id) ON DELETE CASCADE,
  asset_id UUID NOT NULL REFERENCES public.media_assets(id) ON DELETE CASCADE,
  content_type TEXT NOT NULL CHECK (content_type IN ('movie', 'episode')),
  content_id UUID NOT NULL,
  device_id TEXT NOT NULL,
  platform TEXT NOT NULL CHECK (platform IN ('android', 'web_pwa')),
  status TEXT NOT NULL CHECK (status IN ('queued', 'downloading', 'paused', 'completed', 'failed', 'deleted')),
  quality TEXT NOT NULL,
  bytes_downloaded BIGINT NOT NULL DEFAULT 0 CHECK (bytes_downloaded >= 0),
  total_bytes BIGINT NOT NULL DEFAULT 0 CHECK (total_bytes >= 0),
  error_message TEXT,
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  UNIQUE (user_id, asset_id, device_id)
);

CREATE INDEX idx_downloads_user_status ON public.downloads(user_id, status);

-- 18. user_preferences
CREATE TABLE public.user_preferences (
  user_id UUID PRIMARY KEY REFERENCES public.profiles(id) ON DELETE CASCADE,
  preferred_quality TEXT NOT NULL DEFAULT 'auto',
  autoplay_next BOOLEAN NOT NULL DEFAULT TRUE,
  subtitle_language TEXT NOT NULL DEFAULT 'off',
  subtitle_size TEXT NOT NULL DEFAULT 'medium' CHECK (subtitle_size IN ('small', 'medium', 'large')),
  audio_language TEXT NOT NULL DEFAULT 'en',
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

-- 19. activity_logs
CREATE TABLE public.activity_logs (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  actor_id UUID REFERENCES public.profiles(id) ON DELETE SET NULL,
  action TEXT NOT NULL,
  target_type TEXT NOT NULL,
  target_id TEXT,
  metadata JSONB NOT NULL DEFAULT '{}'::jsonb,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX idx_activity_logs_created_at ON public.activity_logs(created_at DESC);
