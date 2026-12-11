-- =====================================================================
-- HIKARU POST-MIGRATION HARDENING & CUSTOMIZATION (REVIEW ONLY)
-- =====================================================================
-- Stored under hikaru/sql/ (outside supabase/migrations/) so it is
-- NEVER auto-executed and NEVER overwritten during upstream sync.
--
-- Review and apply manually to hikaru-commentum (zlozrvndksllbijznuho)
-- ONLY after upstream schema migrations have been reviewed and approved.
-- =====================================================================

-- 1. Allow 'hikaru' as a valid announcements.app_id while keeping upstream values
ALTER TABLE public.announcements
  DROP CONSTRAINT IF EXISTS valid_app_id;

ALTER TABLE public.announcements
  ADD CONSTRAINT valid_app_id
  CHECK (app_id IN ('hikaru', 'anymex', 'shonenx', 'animestream'));

-- 2. Enable RLS on sensitive tables that lack RLS in upstream migrations
--    (service_role bypasses RLS; anon/authenticated have no policy = denied by default)
ALTER TABLE IF EXISTS public.dashboard_users ENABLE ROW LEVEL SECURITY;
ALTER TABLE IF EXISTS public.dashboard_sessions ENABLE ROW LEVEL SECURITY;
ALTER TABLE IF EXISTS public.user_points ENABLE ROW LEVEL SECURITY;
ALTER TABLE IF EXISTS public.user_point_spends ENABLE ROW LEVEL SECURITY;
ALTER TABLE IF EXISTS public.user_ad_rewards ENABLE ROW LEVEL SECURITY;
ALTER TABLE IF EXISTS public.dantotsu_id_mappings ENABLE ROW LEVEL SECURITY;
ALTER TABLE IF EXISTS public.dantotsu_media_cache ENABLE ROW LEVEL SECURITY;
ALTER TABLE IF EXISTS public.dantotsu_sync_meta ENABLE ROW LEVEL SECURITY;
ALTER TABLE IF EXISTS public.announcements ENABLE ROW LEVEL SECURITY;
ALTER TABLE IF EXISTS public.announcement_reads ENABLE ROW LEVEL SECURITY;
ALTER TABLE IF EXISTS public.announcement_views ENABLE ROW LEVEL SECURITY;

-- Restrict direct PostgREST access to staff credential/session tables
REVOKE ALL ON public.dashboard_users FROM anon, authenticated;
REVOKE ALL ON public.dashboard_sessions FROM anon, authenticated;

-- 3. Remove upstream hardcoded app_owner user ID ('5965508') if not a Hikaru owner
--    Replace '[]' with your own verified AniList/MAL owner user IDs in JSON array format.
UPDATE public.config
SET value = '[]'
WHERE key = 'app_owner_users' AND value = '["5965508"]';
