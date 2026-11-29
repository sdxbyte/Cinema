-- CINEMA — Row Level Security (RLS) Policies
-- Zero public access. Active user isolation + strict server/admin verification.

CREATE OR REPLACE FUNCTION public.is_active_user()
RETURNS BOOLEAN AS $$
  SELECT EXISTS (
    SELECT 1 FROM public.profiles
    WHERE id = auth.uid() AND status = 'active'
  );
$$ LANGUAGE sql SECURITY DEFINER STABLE;

CREATE OR REPLACE FUNCTION public.is_active_admin()
RETURNS BOOLEAN AS $$
  SELECT EXISTS (
    SELECT 1 FROM public.profiles
    WHERE id = auth.uid() AND role = 'admin' AND status = 'active'
  );
$$ LANGUAGE sql SECURITY DEFINER STABLE;

-- Enable RLS on all tables
ALTER TABLE public.profiles ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.invitations ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.movies ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.series ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.seasons ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.episodes ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.genres ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.categories ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.content_genres ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.content_categories ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.source_adapters ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.media_sources ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.media_assets ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.subtitles ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.content_rights ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.watch_progress ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.watchlists ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.favorites ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.downloads ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.user_preferences ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.activity_logs ENABLE ROW LEVEL SECURITY;

-- PROFILES: users read self; cannot escalate role or status; admins manage all
CREATE POLICY profiles_select_own ON public.profiles
  FOR SELECT USING (auth.uid() = id OR public.is_active_admin());

CREATE POLICY profiles_update_own_safe ON public.profiles
  FOR UPDATE USING (auth.uid() = id AND status = 'active')
  WITH CHECK (
    auth.uid() = id
    AND role = (SELECT role FROM public.profiles WHERE id = auth.uid())
    AND status = (SELECT status FROM public.profiles WHERE id = auth.uid())
  );

CREATE POLICY profiles_admin_all ON public.profiles
  FOR ALL USING (public.is_active_admin());

-- INVITATIONS: admin-only (redemption runs server-side via service_role)
CREATE POLICY invitations_admin_all ON public.invitations
  FOR ALL USING (public.is_active_admin());

-- CATALOGUE TABLES: active authenticated users can read published items; admin writes
CREATE POLICY movies_active_read ON public.movies
  FOR SELECT USING (public.is_active_user() AND (is_published = TRUE OR public.is_active_admin()));
CREATE POLICY movies_admin_write ON public.movies
  FOR ALL USING (public.is_active_admin());

CREATE POLICY series_active_read ON public.series
  FOR SELECT USING (public.is_active_user() AND (is_published = TRUE OR public.is_active_admin()));
CREATE POLICY series_admin_write ON public.series
  FOR ALL USING (public.is_active_admin());

CREATE POLICY seasons_active_read ON public.seasons
  FOR SELECT USING (public.is_active_user());
CREATE POLICY seasons_admin_write ON public.seasons
  FOR ALL USING (public.is_active_admin());

CREATE POLICY episodes_active_read ON public.episodes
  FOR SELECT USING (public.is_active_user());
CREATE POLICY episodes_admin_write ON public.episodes
  FOR ALL USING (public.is_active_admin());

CREATE POLICY genres_active_read ON public.genres
  FOR SELECT USING (public.is_active_user());
CREATE POLICY genres_admin_write ON public.genres
  FOR ALL USING (public.is_active_admin());

CREATE POLICY categories_active_read ON public.categories
  FOR SELECT USING (public.is_active_user());
CREATE POLICY categories_admin_write ON public.categories
  FOR ALL USING (public.is_active_admin());

CREATE POLICY content_genres_active_read ON public.content_genres
  FOR SELECT USING (public.is_active_user());
CREATE POLICY content_genres_admin_write ON public.content_genres
  FOR ALL USING (public.is_active_admin());

CREATE POLICY content_categories_active_read ON public.content_categories
  FOR SELECT USING (public.is_active_user());
CREATE POLICY content_categories_admin_write ON public.content_categories
  FOR ALL USING (public.is_active_admin());

CREATE POLICY subtitles_active_read ON public.subtitles
  FOR SELECT USING (public.is_active_user());
CREATE POLICY subtitles_admin_write ON public.subtitles
  FOR ALL USING (public.is_active_admin());

-- SOURCE ADAPTERS, MEDIA SOURCES, ASSETS & RIGHTS: admin-only direct access
-- Playback URLs are authorized and signed exclusively by backend API
CREATE POLICY source_adapters_admin_only ON public.source_adapters
  FOR ALL USING (public.is_active_admin());

CREATE POLICY media_sources_admin_only ON public.media_sources
  FOR ALL USING (public.is_active_admin());

CREATE POLICY media_assets_admin_only ON public.media_assets
  FOR ALL USING (public.is_active_admin());

CREATE POLICY content_rights_admin_only ON public.content_rights
  FOR ALL USING (public.is_active_admin());

-- PER-USER PRIVATE DATA ISOLATION
CREATE POLICY watch_progress_user_isolation ON public.watch_progress
  FOR ALL USING (public.is_active_user() AND auth.uid() = user_id)
  WITH CHECK (public.is_active_user() AND auth.uid() = user_id);

CREATE POLICY watchlists_user_isolation ON public.watchlists
  FOR ALL USING (public.is_active_user() AND auth.uid() = user_id)
  WITH CHECK (public.is_active_user() AND auth.uid() = user_id);

CREATE POLICY favorites_user_isolation ON public.favorites
  FOR ALL USING (public.is_active_user() AND auth.uid() = user_id)
  WITH CHECK (public.is_active_user() AND auth.uid() = user_id);

CREATE POLICY downloads_user_isolation ON public.downloads
  FOR ALL USING (public.is_active_user() AND auth.uid() = user_id)
  WITH CHECK (public.is_active_user() AND auth.uid() = user_id);

CREATE POLICY user_preferences_user_isolation ON public.user_preferences
  FOR ALL USING (public.is_active_user() AND auth.uid() = user_id)
  WITH CHECK (public.is_active_user() AND auth.uid() = user_id);

-- ACTIVITY LOGS: admin read only
CREATE POLICY activity_logs_admin_read ON public.activity_logs
  FOR SELECT USING (public.is_active_admin());
