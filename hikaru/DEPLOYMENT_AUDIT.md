# Commentum v2 Deployment Safety Audit for Hikaru

Target Supabase Project: **`hikaru-commentum`** (`zlozrvndksllbijznuho`, `https://zlozrvndksllbijznuho.supabase.co`)

> **Status**: Audit completed prior to any migration or Edge Function deployment. Do **not** run migrations or deploy functions until the blockers below are resolved and approved.

---

## 1. GitHub Actions Workflow Review

| Workflow | Trigger | Target | Status on Fork |
|---|---|---|---|
| `.github/workflows/upstream-sync.yml` | Daily `04:00 UTC` + `workflow_dispatch` | Read-only `commentum/commentum-v2` → PR on `origin` | **Active** (safe, conflict-detecting, no force-push) |
| `.github/workflows/hikaru-deploy.yml` | Manual `workflow_dispatch` only | Verified `zlozrvndksllbijznuho` only | **Active** (manual only; both deploy & migrate default `false`) |
| `.github/workflows/Deployv2.yml` | Upstream `push` on `supabase/**` (auto-deploys functions) + `workflow_dispatch` (migrations) | Supabase Cloud via secrets | **Disabled** (replaced by manual-only `hikaru-deploy.yml`) |
| `.github/workflows/selfhosted.yml` | Upstream `push` on `supabase/**` | VPS via `SERVER_IP` / `SSH_PASSWORD` | **Disabled** |
| `.github/workflows/sync-mappings.yml` | Weekly Monday `03:00 UTC` cron | VPS via `SERVER_IP` / `SSH_PASSWORD` | **Disabled** |
| `.github/workflows/Migrate.yml` | `workflow_dispatch` | Cloud → VPS dump/restore | **Disabled** |
| `.github/workflows/Secrets.yml` | `workflow_dispatch` | Cloud secrets → VPS `.env` (prints secrets to logs!) | **Disabled** |

- **Does upstream `Deployv2.yml` auto-deploy functions on push?** Yes — pushing to `supabase/functions/**` or `supabase/migrations/**` on `main` auto-deploys all Edge Functions with `--no-verify-jwt`.
- **Do migrations require manual dispatch in `Deployv2.yml`?** Yes — `supabase db push` only runs when `inputs.run_migrations == 'true'`.
- **Hardcoded Supabase project refs**: None found in source code (only placeholder URLs in `README.md` and `docs/`).

---

## 2. SQL Migrations Inspection (53 files in `supabase/migrations/`)

### Critical Blocker: Duplicate Migration Version Prefixes
Supabase CLI (`supabase db push`) tracks migrations by numeric prefix. Upstream currently contains **4 duplicate prefixes** that can collide or fail on `supabase db push`:
- `025_dantotsu_mod_tokens.sql` and `025_expand_notification_preferences.sql`
- `031_drop_comments_media_type_check.sql` and `031_user_points_leaderboard_rank.sql`
- `033_decorations_enabled_flag.sql` and `033_sync_user_role_to_comments.sql`
- `035_customizations_catalog.sql` and `035_seed_customizations.sql`

### Destructive / Data-Mutating Operations Identified
- `007_commentum_user_integration.sql`: `DROP TABLE unique_users;`
- `008_channel_ids_for_bot_api.sql`: drops `webhook_url` and `moderation_webhook_url` columns from `server_configs` / `discord_notifications`.
- `021_normalize_user_status.sql`: drops view `commentum_user_summary`, legacy sync functions (`CASCADE`), and `comments` columns (`user_banned`, `user_muted_until`, `user_shadow_banned`, `user_warnings`).
- `035_seed_customizations.sql`, `036_cleanup_experimental_frames.sql`, `037_cleanup_featured_block_banners.sql`: `DELETE FROM public.customizations_catalog ...`
- `041_cascade_announcement_notifications.sql`: deletes orphaned `announcement_published` rows from `notifications` and adds an `AFTER DELETE` cascade trigger.
- `051_rate_limits_table.sql`: opportunistic `DELETE FROM public.rate_limits` for windows older than 2 days.

### Upstream-Specific Seeds & Extensions
- `022_pg_cron_auto_expire.sql`: executes `CREATE EXTENSION IF NOT EXISTS pg_cron;` and schedules `cleanup-expired-moderation` every 5 minutes — confirm `pg_cron` is enabled in `hikaru-commentum`.
- `028_two_owner_types_and_unmask.sql`: seeds `config.app_owner_users` with `["5965508"]` and elevates user `5965508` to `app_owner`.
- `011_announcements.sql`: constrains `announcements.app_id` to `('anymex', 'shonenx', 'animestream')` — does **not** include `'hikaru'`.

---

## 3. Row Level Security (RLS) & Authentication Findings

### Tables Created Without RLS Enabled
The following tables have **no** `ENABLE ROW LEVEL SECURITY` in upstream migrations:
- **High risk**: `dashboard_users` (staff password hashes/salts), `dashboard_sessions` (active session tokens)
- **Medium risk**: `user_points`, `user_point_spends`, `user_ad_rewards`, `announcements`, `announcement_reads`, `announcement_views`, `dantotsu_id_mappings`, `dantotsu_media_cache`, `dantotsu_sync_meta`

### Permissive RLS Policies on Enabled Tables
- `comments`: `FOR INSERT WITH CHECK (true)` (open insert if anon key is used directly via PostgREST).
- `commentum_users`: `FOR SELECT USING (true)` and `FOR INSERT WITH CHECK (true)`.
- `config`: `FOR SELECT USING (true)` (anyone with anon key can read config rows including role lists and `fcm_server_key` / `discord_bot_token` keys if populated in `config`).
- `server_configs`: `FOR SELECT USING (is_active = true)`.

### Edge Function Authentication
- All functions deploy with `--no-verify-jwt`.
- `moderation`, `reports`, `users`, and `comments` (`mod_delete`) verify OAuth tokens via `verifyClientToken` + `verifyAdminAccess`.
- `comments` (`create`, `edit`, `delete`) and `votes` accept client-supplied `user_info.user_id` without verifying an OAuth token — a caller can spoof another user's ID unless OAuth token verification is enforced.
- `backup-table` accepts `BACKUP_TOKEN` or `SUPABASE_SERVICE_ROLE_KEY`.
- `announcements` admin routes accept `ANNOUNCEMENT_API_KEY`, `ADMIN_SECRET`, `SUPABASE_SERVICE_ROLE_KEY`, or staff session tokens.

---

## 4. Edge Functions & Environment Variables (13 functions + `shared/`)

Functions: `announcements`, `backup-table`, `comments`, `customizations`, `dantotsu-sync`, `discord`, `health`, `media`, `moderation`, `notifications`, `ping`, `points`, `reports`, `users`, `votes`.

| Env Var | Scope / Usage |
|---|---|
| `SUPABASE_URL`, `SUPABASE_SERVICE_ROLE_KEY` | Auto-provided by Supabase to all Edge Functions |
| `ANNOUNCEMENT_API_KEY`, `ADMIN_SECRET` | `announcements` admin API |
| `BACKUP_TOKEN` | `backup-table` CSV export auth |
| `SIMKL_CLIENT_ID` | `shared/clientAuth.ts`, `shared/mediaMapping.ts` (note: `mediaMapping.ts` contains a hardcoded upstream fallback key) |
| `DISCORD_BOT_TOKEN`, `DISCORD_CLIENT_ID`, `DISCORD_PUBLIC_KEY`, `DISCORD_COMMAND_SYNC_ON_BOOT` | `discord` bot & `shared/discordNotifications.ts` |
| `FCM_CLIENT_EMAIL`, `FCM_PRIVATE_KEY`, `FCM_PROJECT_ID` | `shared/fcmNotifications.ts` push notifications |
| `DANTOTSU_AL_TOKEN`, `DANTOTSU_MOD_AL_TOKEN` | `shared/dantotsuClient.ts` optional cross-sync |

### Hardcoded Upstream App References to Customize for Hikaru
- `supabase/functions/health/index.ts`: `http://anymex.duckdns.org:8000/functions/v1`
- `supabase/functions/shared/discordNotifications.ts`: `https://anymex.duckdns.org:8081/open` and `anymex://` deep links
- `supabase/functions/shared/fcmNotifications.ts`: `anymex://` deep links
- `supabase/functions/announcements/index.ts`: `validAppIds = ['anymex', 'shonenx', 'animestream']`
- `supabase/functions/notifications/index.ts`: filters `client_type.eq.anymex`
- `supabase/functions/backup-table/index.ts`: download filename `anymex_global_db.csv`

See `hikaru/sql/hikaru_post_migration_hardening.sql` for a review-only SQL hardening template (not yet executed).
