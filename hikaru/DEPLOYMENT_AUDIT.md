# Hikaru Deployment Safety & Hardening Audit

- **Target Supabase Project**: `hikaru-commentum` (`zlozrvndksllbijznuho`)
- **Project URL**: `https://zlozrvndksllbijznuho.supabase.co`
- **Audit Scope**: `supabase/migrations/`, `supabase/functions/`, and `.github/workflows/`
- **Hardening Branch**: `hikaru/deployment-hardening`

---

## 1. Duplicate Migration Prefixes (Resolved)

Supabase CLI parses migration prefixes with `^([0-9]+)_(.*)\.sql$` and rejects/skips duplicate version keys. Four duplicate pairs were renamed using `git mv` while preserving exact execution order:

| Original Upstream Filename | Renamed Filename | Order Preserved |
|---|---|---|
| `025_expand_notification_preferences.sql` | `0250_expand_notification_preferences.sql` | `023` → `0250` → `0251` → `026` |
| `025_dantotsu_mod_tokens.sql` | `0251_dantotsu_mod_tokens.sql` | `0250` → `0251` → `026` |
| `031_drop_comments_media_type_check.sql` | `0310_drop_comments_media_type_check.sql` | `030` → `0310` → `0311` → `032` |
| `031_user_points_leaderboard_rank.sql` | `0311_user_points_leaderboard_rank.sql` | `0310` → `0311` → `032` |
| `033_sync_user_role_to_comments.sql` | `0330_sync_user_role_to_comments.sql` | `032` → `0330` → `0331` → `034` |
| `033_decorations_enabled_flag.sql` | `0331_decorations_enabled_flag.sql` | `0330` → `0331` → `034` |
| `035_customizations_catalog.sql` | `0350_customizations_catalog.sql` | `034` → `0350` → `0351` → `036` |
| `035_seed_customizations.sql` | `0351_seed_customizations.sql` | `0350` → `0351` → `036` |

> **Target DB check required before `db push`**: Because `SUPABASE_ACCESS_TOKEN` and `SUPABASE_DB_PASSWORD` are not yet configured in GitHub Secrets, the live `supabase_migrations.schema_migrations` table on `zlozrvndksllbijznuho` could not be queried. If `025`, `031`, `033`, or `035` were ever partially applied manually, reconcile them with `supabase migration list --linked` and `supabase migration repair` first.

---

## 2. Destructive / High-Impact Upstream SQL Operations (Preserved & Documented)

Upstream migrations retain their original behavior cleanly in sequence:
- `013_3_channel_system.sql`: drops `webhook_url` and `moderation_webhook_url` columns from `server_configs` / `discord_notifications`.
- `021_normalize_user_status.sql`: drops view `commentum_user_summary`, legacy sync functions (`CASCADE`), and `comments` columns (`user_banned`, `user_muted_until`, `user_shadow_banned`, `user_warnings`).
- `022_pg_cron_auto_expire.sql`: executes `CREATE EXTENSION IF NOT EXISTS pg_cron;` and schedules `cleanup-expired-moderation` every 5 minutes — confirm `pg_cron` is enabled in `hikaru-commentum`.
- `0351_seed_customizations.sql`, `036_cleanup_experimental_frames.sql`, `037_cleanup_featured_block_banners.sql`: `DELETE FROM public.customizations_catalog ...`.
- `041_cascade_announcement_notifications.sql`: deletes orphaned `announcement_published` rows from `notifications` and adds an `AFTER DELETE` cascade trigger.
- `051_rate_limits_table.sql`: opportunistic `DELETE FROM public.rate_limits` for windows older than 2 days.

---

## 3. Row Level Security & Database Hardening (`053_hikaru_rls_and_security_hardening.sql`)

Migration `053` applies additive database security without altering upstream migration files:
- **Credentials & Sessions Locked Down**: Enables RLS, adds `service_role`-only policies, and revokes `PUBLIC`, `anon`, `authenticated` access on `dashboard_users`, `dashboard_sessions`, and `dantotsu_mod_tokens`.
- **Internal Sync, Config & Analytics Isolation**: Restricts `dantotsu_id_mappings`, `dantotsu_media_cache`, `dantotsu_sync_meta`, `announcement_reads`, `announcement_views`, `server_configs`, `discord_users`, `discord_notifications`, `user_point_spends`, `user_ad_rewards`, `user_point_adjustments`, `fcm_tokens`, `notification_preferences`, and `notifications` to `service_role` only.
- **`config` Secret Protection**: Replaces permissive `Anyone can read config` with an explicit allowlist of non-sensitive feature/rate-limit/point config keys, hiding `discord_bot_token`, `fcm_server_key`, `owner_users`, `app_owner_users`, `super_admin_users`, `admin_users`, `moderator_users`, and `banned_keywords`; revokes all direct client writes on `config`.
- **`announcements` Read Control**: Enables RLS and restricts `anon`/`authenticated` `SELECT` strictly to `status = 'published' AND (expires_at IS NULL OR expires_at > NOW())`.
- **Direct PostgREST Writes Removed**: Drops permissive `INSERT`/`UPDATE`/`DELETE` policies on `comments` and `commentum_users` so mutations must go through authenticated Edge Functions; revokes public `EXECUTE` on mutating points RPCs (`claim_ad_points`, `spend_user_points`, `refresh_user_points`, `refresh_all_user_points`).
- **Intentional Public Read Exposure (`user_points`)**: Enables RLS on `user_points` with a `FOR SELECT` policy for `anon`/`authenticated` and `service_role`-only writes (`REVOKE INSERT, UPDATE, DELETE`). This public read access is intentional to support public leaderboards and profile point summaries. Exposed columns are strictly non-sensitive public activity stats (`user_id`, `client_type`, `total_points`, `tier`, `current_streak`, `longest_streak`, `last_activity_date`, `updated_at`); no credentials, session tokens, IP addresses, or private moderation data reside in `user_points`.
- **Edge Function Compatibility with `service_role` RLS**: All Supabase Edge Functions instantiate their Supabase client with `SUPABASE_SERVICE_ROLE_KEY`, so `service_role`-only policies continue to work seamlessly while direct PostgREST `anon`/`authenticated` access is locked down. Public comment reads (`"Anyone can read comments"`), published announcement reads (`"Public read published announcements"`), active customization reads, and allowlisted `config` reads remain functional.
- **Hikaru Support & Owner Reset**: Updates `announcements.valid_app_id` constraint to `('hikaru', 'anymex', 'shonenx', 'animestream')` and clears upstream owner seed `5965508` from `config.app_owner_users`, `commentum_users`, and `comments`.

---

## 4. Edge Function Authentication & Hikaru Customizations

### OAuth & Admin Authentication Hardening
- `shared/auth.ts`: includes `app_owner` in `verifyAdminAccess`; adds `extractAuthToken`, `constantTimeEqual`, and `isAuthorizedSecretRequest`.
- `comments/index.ts`: requires `verifyClientToken` on `create`, `edit`, `delete`, and `mod_delete` (binds `user_id` to verified OAuth ID and rejects mismatches with `403`; keeps `translate` accessible).
- `votes/index.ts`: requires `verifyClientToken` and binds voter `user_id` to verified OAuth ID (with rate limiting executed after token verification).
- `reports/index.ts`: requires `verifyClientToken` on `create` and binds `reporter_info` to verified OAuth ID.
- `points/index.ts`: keeps read endpoints public (`get_user_points`, `get_leaderboard`, `get_points_config`, `get_batch_user_points`); requires `verifyClientToken` for `claim_ad_points` and self-`refresh_user`, and staff/admin secret auth for cross-user `refresh_user` and `refresh_all`.
- `notifications/index.ts`: requires `verifyClientToken` on all notification token, preference, and history actions.
- `announcements/index.ts`: enforces `verifyClientToken` + `app_id` validation on `POST /announcements/:id/read`; protects `POST /announcements/:id/view` (`handleMarkViewed`) by validating `app_id`, allowing anonymous views with `user_id = null`, and requiring OAuth token verification + identity match whenever a `user_id` is supplied (and blocking view tracking on non-published/expired announcements); enforces admin verification for non-published announcement queries, `setup_key` (`DASHBOARD_SETUP_SECRET`, `ADMIN_SECRET`, or `SUPABASE_SERVICE_ROLE_KEY`) on `POST /announcements/auth/setup`, and constant-time key comparison.
- `dantotsu-sync/index.ts`: keeps `status` public and protects `resolve-media` with `DANTOTSU_SYNC_SECRET`, `ADMIN_SECRET`, or `SUPABASE_SERVICE_ROLE_KEY`.
- `moderation/index.ts` & `users/index.ts`: extract OAuth tokens via `extractAuthToken(req, reqBody)` (supporting both `Authorization: Bearer <token>` and JSON `access_token`), permit `authorization` in CORS headers, and preserve full provider OAuth verification and role/admin checks.

### Hikaru Branding & Config Isolation (`shared/hikaruConfig.ts`)
- `shared/hikaruConfig.ts`: defines `HIKARU_APP_ID = 'hikaru'`, `HIKARU_DEEP_LINK_SCHEME`, `getHikaruHealthBaseUrl()`, `HIKARU_WEB_REDIRECT_BASE`, `HIKARU_BOT_ID`, `HIKARU_BOT_NAME`, `HIKARU_BACKUP_FILENAME`, `HIKARU_USER_AGENT`.
- Replaced `http://anymex.duckdns.org:8000/functions/v1` in `health/index.ts` with `SUPABASE_URL` / `HEALTH_CHECK_BASE_URL`.
- Replaced `https://anymex.duckdns.org:8081/open` in `shared/discordNotifications.ts` with optional `DISCORD_DEEP_LINK_REDIRECT_URL` (omits Discord "View" button if unconfigured) and updated `anymex_only` status to `hikaru_only`.
- Replaced `anymex://` deep links in `shared/fcmNotifications.ts` with `hikaru://` (overrideable via `APP_DEEP_LINK_SCHEME`).
- Replaced upstream `Sheby` / `5724017` dashboard setup defaults in `announcements/index.ts` and `announcements/dashboard.ts`.
- Removed hardcoded upstream fallback `SIMKL_CLIENT_ID` in `shared/mediaMapping.ts`.
- Updated `notifications/index.ts`, `comments/index.ts`, `shared/dantotsuClient.ts`, `backup-table/index.ts`, and `dantotsu-sync/index.ts` for Hikaru.

### Deployment & Sync Workflow Security (`.github/workflows/`)
- `.github/workflows/hikaru-deploy.yml`: remains strictly manual (`workflow_dispatch` only), locked to project ref `zlozrvndksllbijznuho`, with separately selectable `deploy_functions`, `dry_run_migrations`, and `run_migrations` inputs. All `workflow_dispatch` inputs (including `confirm_target_ref`) are passed via `env:` and compared with quoted shell variables—zero `${{ inputs.* }}` expressions are interpolated inside `run:` scripts.
- `.github/workflows/upstream-sync.yml`: passes `inputs.dry_run` and step outputs through `env:` rather than interpolating them directly inside `run:` shell commands.

---

## 5. Edge Function Environment Variables & Secrets Checklist

| Variable | Required? | Where Used |
|---|---|---|
| `SUPABASE_URL`, `SUPABASE_SERVICE_ROLE_KEY` | Auto-injected | All Edge Functions |
| `ADMIN_SECRET` / `ANNOUNCEMENT_API_KEY` / `DASHBOARD_SETUP_SECRET` | Recommended | `announcements`, `points` (`refresh_all`) |
| `DANTOTSU_SYNC_SECRET` | Optional | `dantotsu-sync` (`resolve-media`) |
| `BACKUP_TOKEN` | Optional | `backup-table` CSV export |
| `SIMKL_CLIENT_ID` | Required for SIMKL auth/mapping | `shared/clientAuth.ts`, `shared/mediaMapping.ts` |
| `DISCORD_BOT_TOKEN`, `DISCORD_CLIENT_ID`, `DISCORD_PUBLIC_KEY`, `DISCORD_COMMAND_SYNC_ON_BOOT` | If Discord bot used | `discord`, `shared/discordNotifications.ts` |
| `DISCORD_DEEP_LINK_REDIRECT_URL` | Optional (`https://...`) | Discord "View" button in `shared/discordNotifications.ts` |
| `FCM_CLIENT_EMAIL`, `FCM_PRIVATE_KEY`, `FCM_PROJECT_ID` | If Android push used | `shared/fcmNotifications.ts` |
| `APP_DEEP_LINK_SCHEME` | Optional (default `hikaru`) | `shared/fcmNotifications.ts` |
| `DANTOTSU_AL_TOKEN`, `DANTOTSU_MOD_AL_TOKEN` | Optional | `shared/dantotsuClient.ts` |
