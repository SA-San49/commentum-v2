-- =====================================================================
-- MIGRATION 053: HIKARU RLS HARDENING, CONFIG ISOLATION & APP SUPPORT
-- =====================================================================
-- Additive migration that hardens database security without rewriting
-- upstream migration history:
--   1. Enables RLS and explicit policies on all tables lacking RLS.
--   2. Restricts config, server_configs, discord_users, and dashboard
--      tables so secrets, role lists, and password hashes/sessions are
--      never exposed via PostgREST anon/authenticated access.
--   3. Removes unsafe direct PostgREST INSERT policies on comments and
--      commentum_users (writes must pass through Edge Functions).
--   4. Revokes public EXECUTE on mutating points RPCs.
--   5. Adds 'hikaru' to announcements.valid_app_id and clears the
--      upstream hardcoded app_owner ID ('5965508').
-- =====================================================================

-- ---------------------------------------------------------------------
-- 1. STAFF AUTH & SESSION TABLES (CRITICAL: password hashes & tokens)
-- ---------------------------------------------------------------------
ALTER TABLE IF EXISTS public.dashboard_users ENABLE ROW LEVEL SECURITY;
ALTER TABLE IF EXISTS public.dashboard_sessions ENABLE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS "Service role full access on dashboard_users" ON public.dashboard_users;
CREATE POLICY "Service role full access on dashboard_users"
  ON public.dashboard_users
  FOR ALL
  TO service_role
  USING (true)
  WITH CHECK (true);

DROP POLICY IF EXISTS "Service role full access on dashboard_sessions" ON public.dashboard_sessions;
CREATE POLICY "Service role full access on dashboard_sessions"
  ON public.dashboard_sessions
  FOR ALL
  TO service_role
  USING (true)
  WITH CHECK (true);

REVOKE ALL ON public.dashboard_users FROM PUBLIC, anon, authenticated;
REVOKE ALL ON public.dashboard_sessions FROM PUBLIC, anon, authenticated;

-- ---------------------------------------------------------------------
-- 2. POINTS, SPENDS & AD REWARD TABLES
-- ---------------------------------------------------------------------
ALTER TABLE IF EXISTS public.user_points ENABLE ROW LEVEL SECURITY;
ALTER TABLE IF EXISTS public.user_point_spends ENABLE ROW LEVEL SECURITY;
ALTER TABLE IF EXISTS public.user_ad_rewards ENABLE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS "Public read user_points" ON public.user_points;
CREATE POLICY "Public read user_points"
  ON public.user_points
  FOR SELECT
  TO anon, authenticated
  USING (true);

DROP POLICY IF EXISTS "Service role full access on user_points" ON public.user_points;
CREATE POLICY "Service role full access on user_points"
  ON public.user_points
  FOR ALL
  TO service_role
  USING (true)
  WITH CHECK (true);

DROP POLICY IF EXISTS "Service role full access on user_point_spends" ON public.user_point_spends;
CREATE POLICY "Service role full access on user_point_spends"
  ON public.user_point_spends
  FOR ALL
  TO service_role
  USING (true)
  WITH CHECK (true);

DROP POLICY IF EXISTS "Service role full access on user_ad_rewards" ON public.user_ad_rewards;
CREATE POLICY "Service role full access on user_ad_rewards"
  ON public.user_ad_rewards
  FOR ALL
  TO service_role
  USING (true)
  WITH CHECK (true);

REVOKE INSERT, UPDATE, DELETE ON public.user_points FROM PUBLIC, anon, authenticated;
REVOKE ALL ON public.user_point_spends FROM PUBLIC, anon, authenticated;
REVOKE ALL ON public.user_ad_rewards FROM PUBLIC, anon, authenticated;

-- ---------------------------------------------------------------------
-- 3. DANTOTSU SYNC METADATA TABLES (INTERNAL TO EDGE FUNCTIONS)
-- ---------------------------------------------------------------------
ALTER TABLE IF EXISTS public.dantotsu_id_mappings ENABLE ROW LEVEL SECURITY;
ALTER TABLE IF EXISTS public.dantotsu_media_cache ENABLE ROW LEVEL SECURITY;
ALTER TABLE IF EXISTS public.dantotsu_sync_meta ENABLE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS "Service role full access on dantotsu_id_mappings" ON public.dantotsu_id_mappings;
CREATE POLICY "Service role full access on dantotsu_id_mappings"
  ON public.dantotsu_id_mappings
  FOR ALL
  TO service_role
  USING (true)
  WITH CHECK (true);

DROP POLICY IF EXISTS "Service role full access on dantotsu_media_cache" ON public.dantotsu_media_cache;
CREATE POLICY "Service role full access on dantotsu_media_cache"
  ON public.dantotsu_media_cache
  FOR ALL
  TO service_role
  USING (true)
  WITH CHECK (true);

DROP POLICY IF EXISTS "Service role full access on dantotsu_sync_meta" ON public.dantotsu_sync_meta;
CREATE POLICY "Service role full access on dantotsu_sync_meta"
  ON public.dantotsu_sync_meta
  FOR ALL
  TO service_role
  USING (true)
  WITH CHECK (true);

REVOKE ALL ON public.dantotsu_id_mappings FROM PUBLIC, anon, authenticated;
REVOKE ALL ON public.dantotsu_media_cache FROM PUBLIC, anon, authenticated;
REVOKE ALL ON public.dantotsu_sync_meta FROM PUBLIC, anon, authenticated;

-- ---------------------------------------------------------------------
-- 4. ANNOUNCEMENTS TABLES (PUBLISH-ONLY READS, EDGE-ONLY TRACKING)
-- ---------------------------------------------------------------------
ALTER TABLE IF EXISTS public.announcements ENABLE ROW LEVEL SECURITY;
ALTER TABLE IF EXISTS public.announcement_reads ENABLE ROW LEVEL SECURITY;
ALTER TABLE IF EXISTS public.announcement_views ENABLE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS "Public read published announcements" ON public.announcements;
CREATE POLICY "Public read published announcements"
  ON public.announcements
  FOR SELECT
  TO anon, authenticated
  USING (
    status = 'published'
    AND (expires_at IS NULL OR expires_at > NOW())
  );

DROP POLICY IF EXISTS "Service role full access on announcements" ON public.announcements;
CREATE POLICY "Service role full access on announcements"
  ON public.announcements
  FOR ALL
  TO service_role
  USING (true)
  WITH CHECK (true);

DROP POLICY IF EXISTS "Service role full access on announcement_reads" ON public.announcement_reads;
CREATE POLICY "Service role full access on announcement_reads"
  ON public.announcement_reads
  FOR ALL
  TO service_role
  USING (true)
  WITH CHECK (true);

DROP POLICY IF EXISTS "Service role full access on announcement_views" ON public.announcement_views;
CREATE POLICY "Service role full access on announcement_views"
  ON public.announcement_views
  FOR ALL
  TO service_role
  USING (true)
  WITH CHECK (true);

REVOKE INSERT, UPDATE, DELETE ON public.announcements FROM PUBLIC, anon, authenticated;
REVOKE ALL ON public.announcement_reads FROM PUBLIC, anon, authenticated;
REVOKE ALL ON public.announcement_views FROM PUBLIC, anon, authenticated;

-- ---------------------------------------------------------------------
-- 5. CONFIG & DISCORD / SERVER CONFIG ISOLATION (PREVENT SECRET LEAKS)
-- ---------------------------------------------------------------------
DROP POLICY IF EXISTS "Anyone can read config" ON public.config;
DROP POLICY IF EXISTS "Public read non-sensitive config" ON public.config;
DROP POLICY IF EXISTS "Service role full access on config" ON public.config;

CREATE POLICY "Public read non-sensitive config"
  ON public.config
  FOR SELECT
  TO anon, authenticated
  USING (
    key IN (
      'system_enabled',
      'voting_enabled',
      'reporting_enabled',
      'points_enabled',
      'announcements_enabled',
      'announcements_per_page',
      'decorations_enabled',
      'max_comment_length',
      'max_nesting_level',
      'comment_cooldown_seconds',
      'rate_limit_comments_per_hour',
      'rate_limit_comments_per_minute',
      'rate_limit_votes_per_hour',
      'rate_limit_votes_per_minute',
      'rate_limit_reports_per_hour',
      'rate_limit_reports_per_minute',
      'rate_limit_edits_per_hour',
      'rate_limit_deletes_per_hour',
      'rate_limit_translations_per_minute',
      'rate_limit_points_claims_per_minute',
      'rate_limit_points_claims_per_hour',
      'points_per_comment',
      'points_per_reply',
      'points_per_upvote',
      'points_per_downvote',
      'points_per_vote_cast',
      'points_per_pinned',
      'points_per_ad',
      'points_streak_7_days',
      'points_streak_30_days',
      'points_penalty_warning',
      'points_penalty_mod_delete',
      'points_penalty_ban'
    )
  );

CREATE POLICY "Service role full access on config"
  ON public.config
  FOR ALL
  TO service_role
  USING (true)
  WITH CHECK (true);

-- server_configs contains guild IDs, role IDs, and Discord channel IDs
DROP POLICY IF EXISTS "Anyone can read active server configs" ON public.server_configs;
DROP POLICY IF EXISTS "Super admins can manage server configs" ON public.server_configs;
DROP POLICY IF EXISTS "Service role full access on server_configs" ON public.server_configs;

CREATE POLICY "Service role full access on server_configs"
  ON public.server_configs
  FOR ALL
  TO service_role
  USING (true)
  WITH CHECK (true);

REVOKE ALL ON public.server_configs FROM PUBLIC, anon, authenticated;

-- discord_users & discord_notifications are managed exclusively by Edge Functions
DROP POLICY IF EXISTS "Anyone can read active discord users" ON public.discord_users;
DROP POLICY IF EXISTS "System can manage discord users" ON public.discord_users;
DROP POLICY IF EXISTS "Service role full access on discord_users" ON public.discord_users;

CREATE POLICY "Service role full access on discord_users"
  ON public.discord_users
  FOR ALL
  TO service_role
  USING (true)
  WITH CHECK (true);

DROP POLICY IF EXISTS "Service role full access on discord_notifications" ON public.discord_notifications;
CREATE POLICY "Service role full access on discord_notifications"
  ON public.discord_notifications
  FOR ALL
  TO service_role
  USING (true)
  WITH CHECK (true);

REVOKE ALL ON public.discord_users FROM PUBLIC, anon, authenticated;
REVOKE ALL ON public.discord_notifications FROM PUBLIC, anon, authenticated;

-- ---------------------------------------------------------------------
-- 6. BLOCK UNAUTHENTICATED DIRECT POSTGREST WRITES TO COMMENTS & USERS
-- ---------------------------------------------------------------------
DROP POLICY IF EXISTS "Anyone can insert comments" ON public.comments;
DROP POLICY IF EXISTS "Users can update own comments" ON public.comments;
DROP POLICY IF EXISTS "Users can delete own comments" ON public.comments;
DROP POLICY IF EXISTS "Service role full access on comments" ON public.comments;

CREATE POLICY "Service role full access on comments"
  ON public.comments
  FOR ALL
  TO service_role
  USING (true)
  WITH CHECK (true);

REVOKE INSERT, UPDATE, DELETE ON public.comments FROM PUBLIC, anon, authenticated;

DROP POLICY IF EXISTS "Anyone can insert commentum users" ON public.commentum_users;
DROP POLICY IF EXISTS "Admins can update commentum users" ON public.commentum_users;
DROP POLICY IF EXISTS "Admins can delete commentum users" ON public.commentum_users;
DROP POLICY IF EXISTS "Service role full access on commentum_users" ON public.commentum_users;

CREATE POLICY "Service role full access on commentum_users"
  ON public.commentum_users
  FOR ALL
  TO service_role
  USING (true)
  WITH CHECK (true);

REVOKE INSERT, UPDATE, DELETE ON public.commentum_users FROM PUBLIC, anon, authenticated;

-- Explicit service_role policies on RLS-enabled internal tables
DROP POLICY IF EXISTS "Service role full access on media_id_map" ON public.media_id_map;
CREATE POLICY "Service role full access on media_id_map"
  ON public.media_id_map
  FOR ALL
  TO service_role
  USING (true)
  WITH CHECK (true);

DROP POLICY IF EXISTS "Service role full access on rate_limits" ON public.rate_limits;
CREATE POLICY "Service role full access on rate_limits"
  ON public.rate_limits
  FOR ALL
  TO service_role
  USING (true)
  WITH CHECK (true);

-- ---------------------------------------------------------------------
-- 7. REVOKE PUBLIC EXECUTE ON MUTATING POINTS RPC FUNCTIONS
-- ---------------------------------------------------------------------
REVOKE ALL ON FUNCTION public.claim_ad_points(TEXT, TEXT, TEXT, INTEGER) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.claim_ad_points(TEXT, TEXT, TEXT, INTEGER) TO service_role;

REVOKE ALL ON FUNCTION public.spend_user_points(TEXT, TEXT, INTEGER) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.spend_user_points(TEXT, TEXT, INTEGER) TO service_role;

REVOKE ALL ON FUNCTION public.refresh_user_points(TEXT, TEXT) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.refresh_user_points(TEXT, TEXT) TO service_role;

REVOKE ALL ON FUNCTION public.refresh_all_user_points(TEXT) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.refresh_all_user_points(TEXT) TO service_role;

-- ---------------------------------------------------------------------
-- 8. HIKARU CUSTOMIZATION: APP_ID & CLEAR UPSTREAM OWNER SEED
-- ---------------------------------------------------------------------
ALTER TABLE public.announcements
  DROP CONSTRAINT IF EXISTS valid_app_id;

ALTER TABLE public.announcements
  ADD CONSTRAINT valid_app_id
  CHECK (app_id IN ('hikaru', 'anymex', 'shonenx', 'animestream'));

-- Clear upstream hardcoded app_owner ID ('5965508') from config & tables
UPDATE public.config
SET value = '[]'
WHERE key = 'app_owner_users'
  AND value = '["5965508"]';

UPDATE public.commentum_users
SET commentum_user_role = 'user'
WHERE commentum_user_id = '5965508'
  AND commentum_user_role = 'app_owner';

UPDATE public.comments
SET user_role = 'user'
WHERE user_id = '5965508'
  AND user_role = 'app_owner';

-- ---------------------------------------------------------------------
-- 9. ADDITIONAL TABLES HARDENING (TOKENS, ADJUSTMENTS, NOTIFICATIONS, CONFIG WRITES)
-- ---------------------------------------------------------------------
DROP POLICY IF EXISTS "Admins can update config" ON public.config;
DROP POLICY IF EXISTS "Admins can insert config" ON public.config;
DROP POLICY IF EXISTS "No one can delete config" ON public.config;
REVOKE INSERT, UPDATE, DELETE ON public.config FROM PUBLIC, anon, authenticated;

ALTER TABLE IF EXISTS public.user_point_adjustments ENABLE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS "Service role full access on user_point_adjustments" ON public.user_point_adjustments;
CREATE POLICY "Service role full access on user_point_adjustments"
  ON public.user_point_adjustments
  FOR ALL
  TO service_role
  USING (true)
  WITH CHECK (true);
REVOKE ALL ON public.user_point_adjustments FROM PUBLIC, anon, authenticated;

ALTER TABLE IF EXISTS public.dantotsu_mod_tokens ENABLE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS "Service role full access on dantotsu_mod_tokens" ON public.dantotsu_mod_tokens;
CREATE POLICY "Service role full access on dantotsu_mod_tokens"
  ON public.dantotsu_mod_tokens
  FOR ALL
  TO service_role
  USING (true)
  WITH CHECK (true);
REVOKE ALL ON public.dantotsu_mod_tokens FROM PUBLIC, anon, authenticated;

ALTER TABLE IF EXISTS public.fcm_tokens ENABLE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS "Service role full access on fcm_tokens" ON public.fcm_tokens;
CREATE POLICY "Service role full access on fcm_tokens"
  ON public.fcm_tokens
  FOR ALL
  TO service_role
  USING (true)
  WITH CHECK (true);
REVOKE ALL ON public.fcm_tokens FROM PUBLIC, anon, authenticated;

ALTER TABLE IF EXISTS public.notification_preferences ENABLE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS "Service role full access on notification_preferences" ON public.notification_preferences;
CREATE POLICY "Service role full access on notification_preferences"
  ON public.notification_preferences
  FOR ALL
  TO service_role
  USING (true)
  WITH CHECK (true);
REVOKE ALL ON public.notification_preferences FROM PUBLIC, anon, authenticated;

ALTER TABLE IF EXISTS public.notifications ENABLE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS "Service role full access on notifications" ON public.notifications;
CREATE POLICY "Service role full access on notifications"
  ON public.notifications
  FOR ALL
  TO service_role
  USING (true)
  WITH CHECK (true);
REVOKE ALL ON public.notifications FROM PUBLIC, anon, authenticated;
