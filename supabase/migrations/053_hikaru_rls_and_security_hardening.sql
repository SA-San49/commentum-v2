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

-- Column-level restriction: RLS controls rows, NOT columns.
-- Revoke broad table-level SELECT on user_points and grant ONLY explicitly approved
-- public leaderboard/profile columns (excluding points_spent, points_bonus, and any
-- future internal/penalty columns).
REVOKE ALL ON public.user_points FROM PUBLIC, anon, authenticated;
GRANT SELECT (
  user_id,
  client_type,
  total_points,
  real_points,
  tier,
  current_streak,
  longest_streak,
  last_activity_date,
  updated_at
) ON public.user_points TO anon, authenticated;
GRANT ALL ON public.user_points TO service_role;

-- Dedicated public read view exposing only approved non-sensitive columns
-- using security_invoker so caller RLS and column grants remain enforced.
CREATE OR REPLACE VIEW public.public_user_points
WITH (security_invoker = true) AS
SELECT
  user_id,
  client_type,
  total_points,
  real_points,
  tier,
  current_streak,
  longest_streak,
  last_activity_date,
  updated_at
FROM public.user_points;

REVOKE ALL ON public.public_user_points FROM PUBLIC, anon, authenticated;
GRANT SELECT ON public.public_user_points TO anon, authenticated, service_role;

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

DROP POLICY IF EXISTS "System can manage discord notifications" ON public.discord_notifications;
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

-- Protect private moderation, reporter, and network metadata columns on public.comments.
-- Revoke broad table-level SELECT and grant ONLY explicitly approved public columns to
-- anon/authenticated. Edge Functions use service_role and retain full access.
REVOKE ALL ON public.comments FROM PUBLIC, anon, authenticated;
GRANT SELECT (
  id,
  created_at,
  updated_at,
  client_type,
  user_id,
  media_id,
  content,
  username,
  user_avatar,
  user_role,
  media_type,
  media_title,
  media_year,
  media_poster,
  parent_id,
  deleted,
  pinned,
  pinned_at,
  locked,
  locked_at,
  edited,
  edited_at,
  edit_count,
  upvotes,
  downvotes,
  vote_score,
  tags,
  translated_content,
  original_language,
  translated_at,
  avatar_decoration,
  banner_url
) ON public.comments TO anon, authenticated;
GRANT ALL ON public.comments TO service_role;

-- commentum_users contains private moderator notes, shadow-ban flags, warning reasons,
-- and IP metadata. Restrict direct PostgREST access to service_role (Edge Functions only).
DROP POLICY IF EXISTS "Anyone can read commentum users" ON public.commentum_users;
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

REVOKE ALL ON public.commentum_users FROM PUBLIC, anon, authenticated;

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

REVOKE ALL ON public.media_id_map FROM PUBLIC, anon, authenticated;
REVOKE ALL ON public.rate_limits FROM PUBLIC, anon, authenticated;

-- ---------------------------------------------------------------------
-- 7. REVOKE PUBLIC EXECUTE & LOCK search_path ON MUTATING SECURITY DEFINER RPCS
-- ---------------------------------------------------------------------
-- Points mutation RPCs
REVOKE ALL ON FUNCTION public.claim_ad_points(TEXT, TEXT, TEXT, INTEGER) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.claim_ad_points(TEXT, TEXT, TEXT, INTEGER) TO service_role;
ALTER FUNCTION public.claim_ad_points(TEXT, TEXT, TEXT, INTEGER) SET search_path = public;

REVOKE ALL ON FUNCTION public.spend_user_points(TEXT, TEXT, INTEGER) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.spend_user_points(TEXT, TEXT, INTEGER) TO service_role;
ALTER FUNCTION public.spend_user_points(TEXT, TEXT, INTEGER) SET search_path = public;

REVOKE ALL ON FUNCTION public.spend_points_once(TEXT, TEXT, TEXT, INTEGER) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.spend_points_once(TEXT, TEXT, TEXT, INTEGER) TO service_role;
ALTER FUNCTION public.spend_points_once(TEXT, TEXT, TEXT, INTEGER) SET search_path = public;

REVOKE ALL ON FUNCTION public.refresh_user_points(TEXT, TEXT) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.refresh_user_points(TEXT, TEXT) TO service_role;
ALTER FUNCTION public.refresh_user_points(TEXT, TEXT) SET search_path = public;

REVOKE ALL ON FUNCTION public.refresh_all_user_points(TEXT) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.refresh_all_user_points(TEXT) TO service_role;
ALTER FUNCTION public.refresh_all_user_points(TEXT) SET search_path = public;

REVOKE ALL ON FUNCTION public.adjust_user_points(TEXT, TEXT, BIGINT, TEXT, TEXT) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.adjust_user_points(TEXT, TEXT, BIGINT, TEXT, TEXT) TO service_role;
ALTER FUNCTION public.adjust_user_points(TEXT, TEXT, BIGINT, TEXT, TEXT) SET search_path = public;

-- Private points/moderation/user-state RPCs & views that expose penalty breakdown,
-- warning/ban/shadow-ban flags, or raw commentum_users rows (IP addresses, mod notes).
-- Revoke public EXECUTE/SELECT so PostgREST callers cannot bypass Edge Function auth.
REVOKE ALL ON FUNCTION public.get_user_points(TEXT, TEXT) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.get_user_points(TEXT, TEXT) TO service_role;
ALTER FUNCTION public.get_user_points(TEXT, TEXT) SET search_path = public;

REVOKE ALL ON FUNCTION public.get_user_points_base(TEXT, TEXT) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.get_user_points_base(TEXT, TEXT) TO service_role;
ALTER FUNCTION public.get_user_points_base(TEXT, TEXT) SET search_path = public;

REVOKE ALL ON FUNCTION public.get_unified_user_record(TEXT, TEXT) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.get_unified_user_record(TEXT, TEXT) TO service_role;
ALTER FUNCTION public.get_unified_user_record(TEXT, TEXT) SET search_path = public;

REVOKE ALL ON FUNCTION public.is_user_in_role(TEXT, TEXT) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.is_user_in_role(TEXT, TEXT) TO service_role;
ALTER FUNCTION public.is_user_in_role(TEXT, TEXT) SET search_path = public;

-- Restrict commentum_user_summary view (exposes ban/shadow-ban/mute/warnings/risk_score)
REVOKE ALL ON public.commentum_user_summary FROM PUBLIC, anon, authenticated;
GRANT SELECT ON public.commentum_user_summary TO service_role;
ALTER VIEW public.commentum_user_summary SET (security_invoker = true);

-- get_user_points_cached() is SECURITY DEFINER and calls refresh_user_points() on cache miss;
-- restrict it to service_role so anonymous PostgREST callers cannot trigger write-amplification refreshes.
REVOKE ALL ON FUNCTION public.get_user_points_cached(TEXT, TEXT) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.get_user_points_cached(TEXT, TEXT) TO service_role;
ALTER FUNCTION public.get_user_points_cached(TEXT, TEXT) SET search_path = public;

-- Lock search_path on remaining public read-only points/leaderboard helpers
ALTER FUNCTION public.get_batch_user_points(TEXT, TEXT[]) SET search_path = public;
ALTER FUNCTION public.get_batch_user_points_cached(TEXT, TEXT[]) SET search_path = public;
ALTER FUNCTION public.get_points_leaderboard(TEXT, INTEGER, INTEGER) SET search_path = public;
ALTER FUNCTION public.get_points_config() SET search_path = public;
ALTER FUNCTION public.get_role_bonus(TEXT) SET search_path = public;

-- Privacy-safe public points RPC: preserves public tier/points/streaks/positive breakdown
-- while stripping all private moderation, downvote, warning, spend, and adjustment fields.
CREATE OR REPLACE FUNCTION public.get_public_user_points(
  p_client_type TEXT,
  p_user_id TEXT
)
RETURNS JSONB
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_raw JSONB;
  v_clean_breakdown JSONB;
  v_clean_stats JSONB;
  v_result JSONB;
BEGIN
  v_raw := public.get_user_points(p_client_type, p_user_id);
  IF v_raw IS NULL THEN
    RETURN NULL;
  END IF;

  v_result := v_raw - 'points_spent' - 'points_bonus' - 'adjustments';

  IF v_raw ? 'breakdown' AND jsonb_typeof(v_raw->'breakdown') = 'object' THEN
    v_clean_breakdown := (v_raw->'breakdown')
      - 'from_downvotes_received'
      - 'penalty_warnings'
      - 'penalty_mod_deletes'
      - 'penalty_ban'
      - 'adjustments'
      - 'points_spent'
      - 'from_ads';
    v_result := jsonb_set(v_result, '{breakdown}', v_clean_breakdown, true);
  END IF;

  IF v_raw ? 'stats' AND jsonb_typeof(v_raw->'stats') = 'object' THEN
    v_clean_stats := (v_raw->'stats')
      - 'warnings'
      - 'downvotes_from_others';
    v_result := jsonb_set(v_result, '{stats}', v_clean_stats, true);
  END IF;

  RETURN v_result;
END;
$$;

REVOKE ALL ON FUNCTION public.get_public_user_points(TEXT, TEXT) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.get_public_user_points(TEXT, TEXT) TO anon, authenticated, service_role;

-- Moderation & user-state mutation RPCs (previously callable directly via PostgREST by anon!)
REVOKE ALL ON FUNCTION public.add_user_warning(TEXT, TEXT, TEXT, TEXT) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.add_user_warning(TEXT, TEXT, TEXT, TEXT) TO service_role;
ALTER FUNCTION public.add_user_warning(TEXT, TEXT, TEXT, TEXT) SET search_path = public;

REVOKE ALL ON FUNCTION public.ban_commentum_user(TEXT, TEXT, TEXT, TEXT, BOOLEAN, INTEGER) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.ban_commentum_user(TEXT, TEXT, TEXT, TEXT, BOOLEAN, INTEGER) TO service_role;
ALTER FUNCTION public.ban_commentum_user(TEXT, TEXT, TEXT, TEXT, BOOLEAN, INTEGER) SET search_path = public;

REVOKE ALL ON FUNCTION public.mute_commentum_user(TEXT, TEXT, INTEGER, TEXT, TEXT) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.mute_commentum_user(TEXT, TEXT, INTEGER, TEXT, TEXT) TO service_role;
ALTER FUNCTION public.mute_commentum_user(TEXT, TEXT, INTEGER, TEXT, TEXT) SET search_path = public;

REVOKE ALL ON FUNCTION public.unwarn_commentum_user(TEXT, TEXT, TEXT, TEXT) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.unwarn_commentum_user(TEXT, TEXT, TEXT, TEXT) TO service_role;
ALTER FUNCTION public.unwarn_commentum_user(TEXT, TEXT, TEXT, TEXT) SET search_path = public;

REVOKE ALL ON FUNCTION public.cleanup_expired_moderation() FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.cleanup_expired_moderation() TO service_role;
ALTER FUNCTION public.cleanup_expired_moderation() SET search_path = public;

REVOKE ALL ON FUNCTION public.get_or_create_commentum_user(TEXT, TEXT, TEXT, TEXT, TEXT) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.get_or_create_commentum_user(TEXT, TEXT, TEXT, TEXT, TEXT) TO service_role;
ALTER FUNCTION public.get_or_create_commentum_user(TEXT, TEXT, TEXT, TEXT, TEXT) SET search_path = public;

REVOKE ALL ON FUNCTION public.update_user_comment_activity(TEXT, TEXT, INTEGER) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.update_user_comment_activity(TEXT, TEXT, INTEGER) TO service_role;
ALTER FUNCTION public.update_user_comment_activity(TEXT, TEXT, INTEGER) SET search_path = public;

REVOKE ALL ON FUNCTION public.update_user_vote_activity(TEXT, TEXT) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.update_user_vote_activity(TEXT, TEXT) TO service_role;
ALTER FUNCTION public.update_user_vote_activity(TEXT, TEXT) SET search_path = public;

REVOKE ALL ON FUNCTION public.batch_sync_existing_comments_to_users() FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.batch_sync_existing_comments_to_users() TO service_role;
ALTER FUNCTION public.batch_sync_existing_comments_to_users() SET search_path = public;

REVOKE ALL ON FUNCTION public.check_rate_limit(TEXT, INTEGER, INTEGER) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.check_rate_limit(TEXT, INTEGER, INTEGER) TO service_role;
ALTER FUNCTION public.check_rate_limit(TEXT, INTEGER, INTEGER) SET search_path = public;

-- Private moderation-status & admin statistics RPCs (service_role only)
REVOKE ALL ON FUNCTION public.check_user_restrictions(TEXT, TEXT) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.check_user_restrictions(TEXT, TEXT) TO service_role;
ALTER FUNCTION public.check_user_restrictions(TEXT, TEXT) SET search_path = public;

REVOKE ALL ON FUNCTION public.get_user_statistics(TEXT, INTEGER) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.get_user_statistics(TEXT, INTEGER) TO service_role;
ALTER FUNCTION public.get_user_statistics(TEXT, INTEGER) SET search_path = public;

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


-- ---------------------------------------------------------------------
-- 10. OWNERSHIP AUDIT LOG, INITIAL GLOBAL OWNER SEED, & OWNER PROTECTION
-- ---------------------------------------------------------------------
-- Audit trail for privileged role changes, staff lifecycle, and owner recovery
CREATE TABLE IF NOT EXISTS public.ownership_audit_log (
  id BIGSERIAL PRIMARY KEY,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  event_type TEXT NOT NULL,
  actor_id TEXT,
  actor_role TEXT,
  target_id TEXT,
  target_role TEXT,
  previous_role TEXT,
  new_role TEXT,
  reason TEXT,
  metadata JSONB NOT NULL DEFAULT '{}'::jsonb
);

CREATE INDEX IF NOT EXISTS idx_ownership_audit_log_created_at
  ON public.ownership_audit_log(created_at DESC);

ALTER TABLE public.ownership_audit_log ENABLE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS "Service role full access on ownership_audit_log" ON public.ownership_audit_log;
CREATE POLICY "Service role full access on ownership_audit_log"
  ON public.ownership_audit_log
  FOR ALL
  TO service_role
  USING (true)
  WITH CHECK (true);

REVOKE ALL ON public.ownership_audit_log FROM PUBLIC, anon, authenticated;
REVOKE ALL ON SEQUENCE public.ownership_audit_log_id_seq FROM PUBLIC, anon, authenticated;
GRANT ALL ON public.ownership_audit_log TO service_role;
GRANT USAGE, SELECT ON SEQUENCE public.ownership_audit_log_id_seq TO service_role;

-- Allow app_owner alongside owner/super_admin/admin/moderator in dashboard_users
ALTER TABLE public.dashboard_users
  DROP CONSTRAINT IF EXISTS valid_dashboard_role;

ALTER TABLE public.dashboard_users
  ADD CONSTRAINT valid_dashboard_role
  CHECK (role IN ('owner', 'app_owner', 'super_admin', 'admin', 'moderator'));

-- Non-destructively ensure initial Hikaru global owner (strictly provider-qualified
-- "anilist:7681631") is present in config.owner_users, migrating any bare "7681631"
-- entry to "anilist:7681631" so numeric IDs can never collide across providers.
INSERT INTO public.config (key, value)
VALUES (
  'owner_users',
  '["anilist:7681631"]'
)
ON CONFLICT (key) DO UPDATE
SET value = (
  CASE
    WHEN public.config.value IS NULL OR btrim(public.config.value) = '' THEN '["anilist:7681631"]'
    ELSE (
      SELECT COALESCE(
        jsonb_agg(DISTINCT elem),
        '["anilist:7681631"]'::jsonb
      )::text
      FROM (
        SELECT CASE WHEN e = '7681631' THEN 'anilist:7681631' ELSE e END AS elem
        FROM jsonb_array_elements_text(public.config.value::jsonb) AS t(e)
        WHERE e = '7681631' OR e ~ '^(anilist|mal|simkl):[A-Za-z0-9_-]+$'
        UNION
        SELECT 'anilist:7681631' AS elem
      ) normalized_owners
    )
  END
),
updated_at = NOW();

-- If the global owner already has a row in commentum_users for AniList 7681631,
-- ensure their role is 'owner' and no punitive flags are set.
UPDATE public.commentum_users
SET commentum_user_role = 'owner',
    commentum_user_banned = false,
    commentum_user_banned_until = NULL,
    commentum_user_shadow_banned = false,
    commentum_user_shadow_banned_until = NULL,
    commentum_user_muted = false,
    commentum_user_muted_until = NULL,
    updated_at = NOW()
WHERE commentum_client_type = 'anilist'
  AND commentum_user_id = '7681631';

-- Trigger 1: Prevent deleting, deactivating, or demoting the last active dashboard owner
CREATE OR REPLACE FUNCTION public.protect_last_dashboard_owner()
RETURNS TRIGGER
LANGUAGE plpgsql
SET search_path = public
AS $$
DECLARE
  v_remaining_owners INTEGER;
BEGIN
  IF TG_OP = 'DELETE' THEN
    IF OLD.role = 'owner' AND COALESCE(OLD.is_active, true) THEN
      -- Serialize concurrent owner mutations across transactions under READ COMMITTED
      PERFORM pg_advisory_xact_lock(hashtext('hikaru_protect_dashboard_owners'));
      SELECT COUNT(*) INTO v_remaining_owners
      FROM (
        SELECT 1
        FROM public.dashboard_users
        WHERE role = 'owner'
          AND COALESCE(is_active, true) = true
          AND id <> OLD.id
        FOR UPDATE
      ) AS remaining_active_owners;
      IF v_remaining_owners = 0 THEN
        RAISE EXCEPTION 'Cannot delete the last active global owner account';
      END IF;
    END IF;
    RETURN OLD;
  END IF;

  IF TG_OP = 'UPDATE' THEN
    IF OLD.role = 'owner' AND COALESCE(OLD.is_active, true)
       AND (NEW.role <> 'owner' OR NOT COALESCE(NEW.is_active, true)) THEN
      -- Serialize concurrent owner mutations across transactions under READ COMMITTED
      PERFORM pg_advisory_xact_lock(hashtext('hikaru_protect_dashboard_owners'));
      SELECT COUNT(*) INTO v_remaining_owners
      FROM (
        SELECT 1
        FROM public.dashboard_users
        WHERE role = 'owner'
          AND COALESCE(is_active, true) = true
          AND id <> OLD.id
        FOR UPDATE
      ) AS remaining_active_owners;
      IF v_remaining_owners = 0 THEN
        RAISE EXCEPTION 'Cannot demote or deactivate the last active global owner account';
      END IF;
    END IF;
    RETURN NEW;
  END IF;

  RETURN NEW;
END;
$$;

DROP TRIGGER IF EXISTS trg_protect_last_dashboard_owner ON public.dashboard_users;
CREATE TRIGGER trg_protect_last_dashboard_owner
  BEFORE UPDATE OR DELETE ON public.dashboard_users
  FOR EACH ROW
  EXECUTE FUNCTION public.protect_last_dashboard_owner();

-- Trigger 2: Protect config.owner_users from deletion, emptying, unqualified IDs,
-- or removing protected global owner anilist:7681631
CREATE OR REPLACE FUNCTION public.protect_global_owner_config()
RETURNS TRIGGER
LANGUAGE plpgsql
SET search_path = public
AS $$
DECLARE
  v_parsed JSONB;
  v_entry TEXT;
BEGIN
  IF TG_OP = 'DELETE' THEN
    IF OLD.key = 'owner_users' THEN
      PERFORM pg_advisory_xact_lock(hashtext('hikaru_protect_global_owner_config'));
      RAISE EXCEPTION 'Cannot delete owner_users configuration';
    END IF;
    RETURN OLD;
  END IF;

  IF (TG_OP = 'INSERT' OR TG_OP = 'UPDATE') AND NEW.key = 'owner_users' THEN
    PERFORM pg_advisory_xact_lock(hashtext('hikaru_protect_global_owner_config'));
    BEGIN
      v_parsed := NEW.value::jsonb;
    EXCEPTION WHEN OTHERS THEN
      RAISE EXCEPTION 'owner_users must be a valid JSON array';
    END;
    IF jsonb_typeof(v_parsed) <> 'array' OR jsonb_array_length(v_parsed) = 0 THEN
      RAISE EXCEPTION 'owner_users must be a non-empty JSON array';
    END IF;
    FOR v_entry IN SELECT jsonb_array_elements_text(v_parsed) LOOP
      IF v_entry !~ '^(anilist|mal|simkl):[A-Za-z0-9_-]+$' THEN
        RAISE EXCEPTION 'owner_users entries must be provider-qualified (provider:user_id), got: %', v_entry;
      END IF;
    END LOOP;
    IF NOT (v_parsed @> '["anilist:7681631"]'::jsonb) THEN
      RAISE EXCEPTION 'Cannot remove protected global owner anilist:7681631 from owner_users';
    END IF;
  END IF;

  RETURN NEW;
END;
$$;

-- Provider-aware get_user_role(): resolves role strictly for (normalized_provider, user_id).
-- Never matches bare numeric IDs across providers (prevents MAL/SIMKL ID collision with AniList).
CREATE OR REPLACE FUNCTION public.get_user_role(
  p_client_type TEXT,
  p_user_id TEXT
)
RETURNS TEXT
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_norm TEXT;
  v_uid TEXT;
  v_identity TEXT;
  v_best_rank INTEGER := 0;
  v_row_role TEXT;
  v_row_rank INTEGER;
  v_cfg_val TEXT;
  v_cfg_json JSONB;
  v_role_name TEXT;
  v_cfg_key TEXT;
  v_rank INTEGER;
BEGIN
  v_norm := LOWER(TRIM(COALESCE(p_client_type, '')));
  IF v_norm = 'myanimelist' THEN
    v_norm := 'mal';
  END IF;
  v_uid := TRIM(COALESCE(p_user_id, ''));

  -- Fail closed on missing/unknown provider or blank user_id
  IF v_norm NOT IN ('anilist', 'mal', 'simkl') OR v_uid = '' THEN
    RETURN 'user';
  END IF;

  v_identity := v_norm || ':' || v_uid;

  -- Protected global owner is strictly bound to anilist:7681631
  IF v_identity = 'anilist:7681631' THEN
    RETURN 'owner';
  END IF;

  -- 1. Provider-scoped lookup in commentum_users
  FOR v_row_role IN
    SELECT LOWER(COALESCE(commentum_user_role, 'user'))
    FROM public.commentum_users
    WHERE commentum_user_id = v_uid
      AND (
        commentum_client_type = v_norm
        OR (v_norm = 'mal' AND commentum_client_type = 'myanimelist')
      )
  LOOP
    v_row_rank := CASE v_row_role
      WHEN 'owner' THEN 5
      WHEN 'app_owner' THEN 4
      WHEN 'super_admin' THEN 3
      WHEN 'admin' THEN 2
      WHEN 'moderator' THEN 1
      ELSE 0
    END;
    IF v_row_rank > v_best_rank THEN
      v_best_rank := v_row_rank;
    END IF;
  END LOOP;

  -- 2. Provider-qualified config lookup (strictly matches "provider:user_id" only)
  FOR v_cfg_key, v_role_name, v_rank IN
    VALUES
      ('owner_users', 'owner', 5),
      ('app_owner_users', 'app_owner', 4),
      ('super_admin_users', 'super_admin', 3),
      ('admin_users', 'admin', 2),
      ('moderator_users', 'moderator', 1)
  LOOP
    IF v_rank <= v_best_rank THEN
      CONTINUE;
    END IF;
    SELECT value INTO v_cfg_val FROM public.config WHERE key = v_cfg_key;
    IF v_cfg_val IS NOT NULL AND btrim(v_cfg_val) <> '' THEN
      BEGIN
        v_cfg_json := v_cfg_val::jsonb;
        IF jsonb_typeof(v_cfg_json) = 'array' AND (v_cfg_json @> to_jsonb(ARRAY[v_identity])) THEN
          v_best_rank := v_rank;
        END IF;
      EXCEPTION WHEN OTHERS THEN
        NULL;
      END;
    END IF;
  END LOOP;

  RETURN CASE v_best_rank
    WHEN 5 THEN 'owner'
    WHEN 4 THEN 'app_owner'
    WHEN 3 THEN 'super_admin'
    WHEN 2 THEN 'admin'
    WHEN 1 THEN 'moderator'
    ELSE 'user'
  END;
END;
$$;

REVOKE ALL ON FUNCTION public.get_user_role(TEXT, TEXT) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.get_user_role(TEXT, TEXT) TO anon, authenticated, service_role;

DROP TRIGGER IF EXISTS trg_protect_global_owner_config ON public.config;
CREATE TRIGGER trg_protect_global_owner_config
  BEFORE INSERT OR UPDATE OR DELETE ON public.config
  FOR EACH ROW
  EXECUTE FUNCTION public.protect_global_owner_config();

-- Trigger 3: Protect initial global owner row (anilist:7681631) in commentum_users from demotion/moderation/deletion
CREATE OR REPLACE FUNCTION public.protect_global_owner_user()
RETURNS TRIGGER
LANGUAGE plpgsql
SET search_path = public
AS $$
BEGIN
  IF TG_OP = 'DELETE' THEN
    IF LOWER(TRIM(COALESCE(OLD.commentum_client_type, ''))) = 'anilist'
       AND TRIM(COALESCE(OLD.commentum_user_id, '')) = '7681631' THEN
      PERFORM pg_advisory_xact_lock(hashtext('hikaru_protect_global_owner_user'));
      RAISE EXCEPTION 'Cannot delete protected global owner user record';
    END IF;
    RETURN OLD;
  END IF;

  IF TG_OP = 'UPDATE'
     AND LOWER(TRIM(COALESCE(OLD.commentum_client_type, ''))) = 'anilist'
     AND TRIM(COALESCE(OLD.commentum_user_id, '')) = '7681631' THEN
    PERFORM pg_advisory_xact_lock(hashtext('hikaru_protect_global_owner_user'));
    IF LOWER(TRIM(COALESCE(NEW.commentum_client_type, ''))) IS DISTINCT FROM 'anilist'
       OR TRIM(COALESCE(NEW.commentum_user_id, '')) IS DISTINCT FROM '7681631' THEN
      RAISE EXCEPTION 'Cannot reassign provider or user_id of protected global owner user record';
    END IF;
    IF LOWER(TRIM(COALESCE(NEW.commentum_user_role, ''))) IS DISTINCT FROM 'owner' THEN
      RAISE EXCEPTION 'Cannot demote protected global owner user record';
    END IF;
    IF COALESCE(NEW.commentum_user_banned, false)
       OR COALESCE(NEW.commentum_user_shadow_banned, false)
       OR COALESCE(NEW.commentum_user_muted, false) THEN
      RAISE EXCEPTION 'Cannot ban, shadow-ban, or mute protected global owner user record';
    END IF;
  END IF;

  RETURN NEW;
END;
$$;

DROP TRIGGER IF EXISTS trg_protect_global_owner_user ON public.commentum_users;
CREATE TRIGGER trg_protect_global_owner_user
  BEFORE UPDATE OR DELETE ON public.commentum_users
  FOR EACH ROW
  EXECUTE FUNCTION public.protect_global_owner_user();
