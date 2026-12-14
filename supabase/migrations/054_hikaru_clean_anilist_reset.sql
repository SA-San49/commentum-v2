-- =====================================================================
-- MIGRATION 054: HIKARU CLEAN ANILIST-ONLY RESET & DANTOTSU REMOVAL
-- Target: hikaru-commentum (zlozrvndksllbijznuho)
--
-- Destructive clean reset to remove all legacy Dantotsu-imported comments,
-- users, tokens, sync metadata, and MAL/Simkl identity support while
-- preserving:
--   1. Protected Global Owner: anilist:7681631 (role = 'owner')
--   2. Core Commentum schema, RLS hardening (053), config, and
--      customizations_catalog
--   3. AniList-only authentication & identity enforcement
-- =====================================================================

-- ---------------------------------------------------------------------
-- 1. DELETE ALL LEGACY / IMPORTED COMMENTS FROM OTHER USERS FIRST
--    (Must run BEFORE wiping user_points & commentum_users because
--     trigger_comment_points_delete recalculates user_points on DELETE.)
-- ---------------------------------------------------------------------
DELETE FROM public.comments
WHERE NOT (
  LOWER(TRIM(COALESCE(client_type, ''))) = 'anilist'
  AND TRIM(COALESCE(user_id, '')) = '7681631'
);

-- ---------------------------------------------------------------------
-- 2. REMOVE ALL NON-OWNER USERS & USER-SCOPED AUXILIARY DATA
--    Protected owner anilist:7681631 is preserved (and guarded by
--    trg_protect_global_owner_user from migration 053).
-- ---------------------------------------------------------------------
DELETE FROM public.user_points
WHERE NOT (
  LOWER(TRIM(COALESCE(client_type, ''))) = 'anilist'
  AND TRIM(COALESCE(user_id, '')) = '7681631'
);

DELETE FROM public.user_ad_rewards
WHERE NOT (
  LOWER(TRIM(COALESCE(client_type, ''))) = 'anilist'
  AND TRIM(COALESCE(user_id, '')) = '7681631'
);

DELETE FROM public.user_point_spends
WHERE NOT (
  LOWER(TRIM(COALESCE(client_type, ''))) = 'anilist'
  AND TRIM(COALESCE(user_id, '')) = '7681631'
);

DELETE FROM public.user_point_adjustments
WHERE NOT (
  LOWER(TRIM(COALESCE(client_type, ''))) = 'anilist'
  AND TRIM(COALESCE(user_id, '')) = '7681631'
);

DELETE FROM public.notifications
WHERE NOT (
  LOWER(TRIM(COALESCE(client_type, ''))) = 'anilist'
  AND TRIM(COALESCE(user_id, '')) = '7681631'
);

DELETE FROM public.notification_preferences
WHERE NOT (
  LOWER(TRIM(COALESCE(client_type, ''))) = 'anilist'
  AND TRIM(COALESCE(user_id, '')) = '7681631'
);

DELETE FROM public.fcm_tokens
WHERE NOT (
  LOWER(TRIM(COALESCE(client_type, ''))) = 'anilist'
  AND TRIM(COALESCE(user_id, '')) = '7681631'
);

DELETE FROM public.announcement_reads
WHERE TRIM(COALESCE(user_id, '')) <> '7681631';

DELETE FROM public.announcement_views
WHERE TRIM(COALESCE(user_id, '')) <> '7681631' OR user_id IS NULL;

DELETE FROM public.discord_users
WHERE NOT (
  LOWER(TRIM(COALESCE(platform_type, ''))) = 'anilist'
  AND TRIM(COALESCE(platform_user_id, '')) = '7681631'
);

DELETE FROM public.discord_notifications;
DELETE FROM public.rate_limits;

DELETE FROM public.commentum_users
WHERE NOT (
  LOWER(TRIM(COALESCE(commentum_client_type, ''))) = 'anilist'
  AND TRIM(COALESCE(commentum_user_id, '')) = '7681631'
);

-- ---------------------------------------------------------------------
-- 3. DROP DANTOTSU & CROSS-TRACKER DATABASE OBJECTS
--    Verified zero external dependents remain after Edge Function removal.
-- ---------------------------------------------------------------------
DROP TRIGGER IF EXISTS update_dantotsu_sync_meta_updated_at ON public.dantotsu_sync_meta;
DROP TABLE IF EXISTS public.dantotsu_id_mappings CASCADE;
DROP TABLE IF EXISTS public.dantotsu_media_cache CASCADE;
DROP TABLE IF EXISTS public.dantotsu_sync_meta CASCADE;
DROP TABLE IF EXISTS public.dantotsu_mod_tokens CASCADE;
DROP FUNCTION IF EXISTS public.update_dantotsu_sync_meta_updated_at();
DROP TABLE IF EXISTS public.media_id_map CASCADE;

-- ---------------------------------------------------------------------
-- 4. PRESERVE & NORMALIZE PROTECTED GLOBAL OWNER (anilist:7681631)
-- ---------------------------------------------------------------------
UPDATE public.commentum_users
SET commentum_client_type = 'anilist',
    commentum_user_role = 'owner',
    commentum_user_banned = FALSE,
    commentum_user_banned_at = NULL,
    commentum_user_banned_by = NULL,
    commentum_user_banned_reason = NULL,
    commentum_user_banned_until = NULL,
    commentum_user_shadow_banned = FALSE,
    commentum_user_shadow_banned_at = NULL,
    commentum_user_shadow_banned_by = NULL,
    commentum_user_shadow_banned_reason = NULL,
    commentum_user_shadow_banned_until = NULL,
    commentum_user_muted = FALSE,
    commentum_user_muted_until = NULL,
    commentum_user_muted_by = NULL,
    commentum_user_muted_reason = NULL,
    linked_mal_id = NULL,
    linked_mal_username = NULL,
    linked_simkl_id = NULL,
    linked_simkl_username = NULL,
    updated_at = NOW()
WHERE LOWER(TRIM(commentum_client_type)) = 'anilist'
  AND TRIM(commentum_user_id) = '7681631';

INSERT INTO public.commentum_users (
  commentum_client_type,
  commentum_user_id,
  commentum_username,
  commentum_user_role
)
SELECT 'anilist', '7681631', 'San121w', 'owner'
WHERE NOT EXISTS (
  SELECT 1
  FROM public.commentum_users
  WHERE commentum_client_type = 'anilist'
    AND commentum_user_id = '7681631'
);

-- Keep config role lists strictly AniList-only and guarantee owner_users contains anilist:7681631
UPDATE public.config
SET value = '["anilist:7681631"]',
    updated_at = NOW()
WHERE key = 'owner_users';

UPDATE public.config
SET value = COALESCE(
      (
        SELECT jsonb_agg(e)
        FROM jsonb_array_elements_text(public.config.value::jsonb) AS t(e)
        WHERE e ~ '^anilist:[A-Za-z0-9_-]+$'
      ),
      '[]'::jsonb
    )::text,
    updated_at = NOW()
WHERE key IN ('app_owner_users', 'super_admin_users', 'admin_users', 'moderator_users')
  AND value IS NOT NULL
  AND btrim(value) LIKE '[%';

-- ---------------------------------------------------------------------
-- 5. ENFORCE ANILIST-ONLY IDENTITY IN SQL CONSTRAINTS & FUNCTIONS
-- ---------------------------------------------------------------------
ALTER TABLE public.comments
  DROP CONSTRAINT IF EXISTS comments_anilist_only_check;
ALTER TABLE public.comments
  ADD CONSTRAINT comments_anilist_only_check
  CHECK (client_type = 'anilist');

ALTER TABLE public.commentum_users
  DROP CONSTRAINT IF EXISTS commentum_users_commentum_client_type_check;
ALTER TABLE public.commentum_users
  DROP CONSTRAINT IF EXISTS commentum_users_anilist_only_check;
ALTER TABLE public.commentum_users
  ADD CONSTRAINT commentum_users_anilist_only_check
  CHECK (commentum_client_type = 'anilist');

ALTER TABLE public.discord_users
  DROP CONSTRAINT IF EXISTS discord_users_platform_type_check;
ALTER TABLE public.discord_users
  DROP CONSTRAINT IF EXISTS discord_users_anilist_only_check;
ALTER TABLE public.discord_users
  ADD CONSTRAINT discord_users_anilist_only_check
  CHECK (platform_type = 'anilist');

CREATE OR REPLACE FUNCTION public.protect_global_owner_config()
RETURNS TRIGGER
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_parsed JSONB;
  v_entry TEXT;
BEGIN
  IF (TG_OP = 'DELETE' AND OLD.key = 'owner_users') THEN
    PERFORM pg_advisory_xact_lock(hashtext('hikaru_protect_global_owner_config'));
    RAISE EXCEPTION 'Cannot delete owner_users config entry';
  END IF;

  IF (TG_OP IN ('INSERT', 'UPDATE') AND NEW.key = 'owner_users') THEN
    PERFORM pg_advisory_xact_lock(hashtext('hikaru_protect_global_owner_config'));
    BEGIN
      v_parsed := NEW.value::jsonb;
    EXCEPTION WHEN OTHERS THEN
      RAISE EXCEPTION 'owner_users must be a valid JSON array of provider-qualified IDs';
    END;
    IF jsonb_typeof(v_parsed) <> 'array' OR jsonb_array_length(v_parsed) = 0 THEN
      RAISE EXCEPTION 'owner_users cannot be empty';
    END IF;
    FOR v_entry IN SELECT jsonb_array_elements_text(v_parsed) LOOP
      IF v_entry !~ '^anilist:[A-Za-z0-9_-]+$' THEN
        RAISE EXCEPTION 'owner_users entries must be AniList-qualified (anilist:user_id), got: %', v_entry;
      END IF;
    END LOOP;
    IF NOT (v_parsed @> '["anilist:7681631"]'::jsonb) THEN
      RAISE EXCEPTION 'Cannot remove protected global owner anilist:7681631 from owner_users';
    END IF;
  END IF;

  RETURN COALESCE(NEW, OLD);
END;
$$;

CREATE OR REPLACE FUNCTION public.get_user_role(
  p_client_type TEXT,
  p_user_id TEXT
)
RETURNS TEXT
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_norm TEXT;
  v_uid TEXT;
  v_identity TEXT;
  v_best_rank INTEGER := 0;
  v_best_role TEXT := 'user';
  v_row_role TEXT;
  v_row_rank INTEGER;
  v_cfg_key TEXT;
  v_cfg_val TEXT;
  v_cfg_role TEXT;
  v_cfg_rank INTEGER;
  v_parsed JSONB;
BEGIN
  v_norm := LOWER(TRIM(COALESCE(p_client_type, '')));
  v_uid := TRIM(COALESCE(p_user_id, ''));

  -- AniList-only fail-closed check
  IF v_norm <> 'anilist' OR v_uid = '' THEN
    RETURN 'user';
  END IF;

  v_identity := 'anilist:' || v_uid;

  -- Protected global owner is strictly bound to anilist:7681631
  IF v_identity = 'anilist:7681631' THEN
    RETURN 'owner';
  END IF;

  FOR v_row_role IN
    SELECT LOWER(TRIM(COALESCE(commentum_user_role, 'user')))
    FROM public.commentum_users
    WHERE commentum_user_id = v_uid
      AND commentum_client_type = 'anilist'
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
      v_best_role := v_row_role;
    END IF;
  END LOOP;

  FOR v_cfg_key, v_cfg_role, v_cfg_rank IN
    VALUES
      ('owner_users', 'owner', 5),
      ('app_owner_users', 'app_owner', 4),
      ('super_admin_users', 'super_admin', 3),
      ('admin_users', 'admin', 2),
      ('moderator_users', 'moderator', 1)
  LOOP
    IF v_cfg_rank <= v_best_rank THEN
      CONTINUE;
    END IF;
    SELECT value INTO v_cfg_val FROM public.config WHERE key = v_cfg_key LIMIT 1;
    IF v_cfg_val IS NULL THEN
      CONTINUE;
    END IF;
    BEGIN
      v_parsed := v_cfg_val::jsonb;
    EXCEPTION WHEN OTHERS THEN
      CONTINUE;
    END;
    IF jsonb_typeof(v_parsed) = 'array' AND (v_parsed @> to_jsonb(ARRAY[v_identity])) THEN
      v_best_rank := v_cfg_rank;
      v_best_role := v_cfg_role;
    END IF;
  END LOOP;

  RETURN v_best_role;
END;
$$;

-- Refresh owner points cleanly & log audit event
DO $$
BEGIN
  PERFORM public.refresh_user_points('anilist', '7681631');
EXCEPTION WHEN OTHERS THEN
  RAISE NOTICE 'refresh_user_points skipped for owner: %', SQLERRM;
END;
$$;

INSERT INTO public.ownership_audit_log (
  event_type,
  actor_id,
  actor_role,
  target_id,
  target_role,
  reason,
  metadata
)
VALUES (
  'clean_anilist_reset',
  'anilist:7681631',
  'owner',
  'anilist:7681631',
  'owner',
  'Destructive reset removing legacy Dantotsu comments/users/objects and MAL/Simkl identity support',
  jsonb_build_object('migration', '054_hikaru_clean_anilist_reset', 'provider', 'anilist')
);
