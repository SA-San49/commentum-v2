# Hikaru Commentum v2 — Independent Security, Ownership & Deployment Audit

**Target Supabase Project:** `hikaru-commentum` (`zlozrvndksllbijznuho`)  
**Project URL:** `https://zlozrvndksllbijznuho.supabase.co`  
**Audit Branch:** `hikaru/deployment-hardening` (PR #1 → `main`)  
**Readiness Status:** `READY FOR HUMAN REVIEW` (all repository security, migration safety, concurrency, voting identity, upstream-sync, workflow isolation, and live Deno CI checks completed; remote Supabase migration state and GitHub Actions Secrets still require operator verification before production deployment)

---

## 1. Global Ownership & Authority Model

### Application Ownership vs. Infrastructure Ownership
Commentum v2 application ownership is strictly limited to in-app moderation, announcements, staff accounts, and Commentum configuration. It is **completely separate** from external infrastructure ownership:
- **Supabase Project Ownership (`hikaru-commentum`):** Controlled by your Supabase organization/account and `SUPABASE_ACCESS_TOKEN` / `SUPABASE_DB_PASSWORD`.
- **GitHub Repository Ownership (`SA-San49/commentum-v2`):** Controlled by your GitHub account, branch protection, and GitHub Actions Secrets.
- **OAuth Provider Account Ownership:** Controlled by your AniList, MyAnimeList, and SIMKL accounts.

### Initial Hikaru Global Owner Identity
- **Dashboard Username:** `hikaru`
- **Display Name:** `Hikaru` *(internal dashboard/UI profile label only — never used as a substitute for verified provider identity or public comment usernames)*
- **Linked Provider:** `anilist`
- **Linked Provider User ID:** `7681631`
- **Linked Provider Username:** `San121w`
- **Global Role:** `owner`

### Role Hierarchy & Escalation Boundaries
```
owner (Global Owner) > super_admin / app_owner > admin > moderator > user
```
- **Global `owner`** has full authority across dashboard staff management, Commentum configuration, and moderation of non-owner accounts.
- **`app_owner` is NOT equivalent to global `owner`:** `app_owner` never gains global `owner` privileges, cannot assign `owner`/`super_admin`/`app_owner`, cannot modify `owner_users` or sensitive config keys, and cannot moderate or alter global `owner` accounts.
- **Escalation & Self-Promotion Blocked:** `moderator`, `admin`, `super_admin`, and `app_owner` cannot promote themselves or others to `owner`, `super_admin`, or `app_owner`, and cannot modify, deactivate, demote, or delete equal-or-higher roles.
- **Global Owner Protection (Defense in Depth):**
  - Application & SQL layer (`shared/auth.ts`, `shared/configCache.ts`, SQL `get_user_role`): all owner and role resolution is strictly provider-aware (`provider:user_id`), binding protected global ownership exclusively to `anilist:7681631` (never bare numeric IDs across AniList/MAL/SIMKL). `canModerate()` blocks ordinary moderation against global `owner` from ALL roles, and `resolveEffectiveTargetRole(supabase, provider, userId, rowRole)` always enforces provider-scoped checks.
  - Dashboard & API layer (`announcements/router.ts`, `users/index.ts`, `discord/handlers/management.ts`): Prevents demoting, deactivating, unlinking, or deleting the last active global `owner`; immediately revokes active sessions on deactivation, demotion, password reset, or deletion; records privileged changes in `public.ownership_audit_log`.
  - Database layer (`053_hikaru_rls_and_security_hardening.sql`): Triggers `trg_protect_last_dashboard_owner`, `trg_protect_global_owner_config`, and `trg_protect_global_owner_user` enforce last-owner and protected-owner invariants at PostgreSQL level, serialized across concurrent `READ COMMITTED` transactions using `pg_advisory_xact_lock(...)` and `FOR UPDATE` row locking.

### Authenticated Owner Recovery Runbook
If the dashboard owner password is lost or the owner account is accidentally locked out, **no silent ownership transfer is allowed**. Recovery requires **two independent proofs**:
1. **Dedicated server-side secret:** `x-recovery-key` header (or `recovery_key` JSON field) matching `OWNER_RECOVERY_SECRET` ONLY (verified with constant-time comparison; fails closed with `503` when unset and never falls back to `ADMIN_SECRET` or `SUPABASE_SERVICE_ROLE_KEY`).
2. **Live OAuth proof:** Valid OAuth token (`client_type` + `Authorization: Bearer <token>` or `access_token`) verified live with the provider, matching an existing registered global owner or the protected initial owner (`anilist:7681631`).

Endpoint:
```http
POST https://zlozrvndksllbijznuho.supabase.co/functions/v1/announcements/auth/owner-recovery
Content-Type: application/json
x-recovery-key: <OWNER_RECOVERY_SECRET>
Authorization: Bearer <LIVE_ANILIST_OAUTH_TOKEN>

{
  "client_type": "anilist",
  "new_password": "<NEW_STRONG_PASSWORD_MIN_8_CHARS>"
}
```
On success, recovery:
- Reactivates/restores the global `owner` account (`hikaru`) with the new password hash.
- Revokes all prior dashboard sessions for that account.
- Synchronizes `owner` role across `config.owner_users` and `commentum_users`.
- Writes an `owner_recovery_completed` entry to `public.ownership_audit_log`.

---

## 2. Migration Sequence, Renames & Remote Verification Warning

### Duplicate Prefix Resolution
Four upstream duplicate version prefixes were resolved by renaming the 8 colliding files (preserving exact execution order):
- `025_expand_notification_preferences.sql` → `0250_expand_notification_preferences.sql`
- `025_dantotsu_mod_tokens.sql` → `0251_dantotsu_mod_tokens.sql`
- `031_drop_comments_media_type_check.sql` → `0310_drop_comments_media_type_check.sql`
- `031_user_points_leaderboard_rank.sql` → `0311_user_points_leaderboard_rank.sql`
- `033_sync_user_role_to_comments.sql` → `0330_sync_user_role_to_comments.sql`
- `033_decorations_enabled_flag.sql` → `0331_decorations_enabled_flag.sql`
- `035_customizations_catalog.sql` → `0350_customizations_catalog.sql` *(added `DROP POLICY IF EXISTS` before both `CREATE POLICY` statements for safe idempotency)*
- `035_seed_customizations.sql` → `0351_seed_customizations.sql` *(removed unconditional `DELETE FROM public.customizations_catalog WHERE type = 'frame';` so re-running cannot wipe custom frames; seed inserts remain idempotent via `ON CONFLICT (id) DO UPDATE`)*

### Remote Migration State Warning (Unverified)
Because Supabase credentials (`SUPABASE_ACCESS_TOKEN`, `SUPABASE_PROJECT_REFV2`, `SUPABASE_DB_PASSWORD`) are not configured in this environment, **remote `supabase_migrations.schema_migrations` on `zlozrvndksllbijznuho` has NOT been inspected**.
- **If `hikaru-commentum` is a fresh database:** All migrations (`001` through `053`) apply cleanly in order.
- **If any old `025`/`031`/`033`/`035` versions were already applied remotely:** Supabase CLI will see `0250`/`0251`/`0310`/`0311`/`0330`/`0331`/`0350`/`0351` as new versions. All 8 renamed files have been audited and made non-destructively idempotent (including `0350`'s `DROP POLICY IF EXISTS` fix and removing `0351`'s unconditional `DELETE FROM public.customizations_catalog WHERE type = 'frame'`).
- **Safe Migration-History Strategy (Required Before `run_migrations: true`):**
  1. Inspect remote `supabase_migrations.schema_migrations` via `supabase migration list --linked`.
  2. If legacy `025`, `031`, `033`, or `035` versions are already recorded on `zlozrvndksllbijznuho` and their schema objects are already present, reconcile history explicitly with `supabase migration repair --status applied <version>` (for the corresponding renamed versions) rather than blindly re-executing historical seed/DDL scripts.
  3. Run `hikaru-deploy.yml` with `dry_run_migrations: true` first. **Note:** `supabase db push --dry-run` only previews pending migration filenames/SQL execution — it does **not** prove data safety against an already-populated database.
  4. Never claim remote migration compatibility without verifying the live `schema_migrations` table first.

### Destructive / Maintenance Operations in Upstream Migrations
- `021_normalize_user_status.sql`: drops legacy views/columns (`user_banned`, `user_muted_until`, `user_shadow_banned`, `user_warnings` on `comments`) after normalizing to `commentum_users`.
- `022_pg_cron_auto_expire.sql`: runs `CREATE EXTENSION IF NOT EXISTS pg_cron;` — confirm `pg_cron` is available in `hikaru-commentum`.
- `0351`, `036`, `037`: seed/cleanup rows in `public.customizations_catalog`.
- `041_cascade_announcement_notifications.sql`: removes orphaned `announcement_published` notification rows.
- `051_rate_limits_table.sql`: prunes expired `rate_limits` buckets older than 2 days.

---

## 3. Database Security & RLS Hardening (`053_hikaru_rls_and_security_hardening.sql`)

- **Credentials, Sessions & Moderation Private Data Locked Down (`service_role` only):** `dashboard_users`, `dashboard_sessions`, `dantotsu_mod_tokens`, `commentum_users` *(dropped permissive `"Anyone can read commentum users"` that exposed `commentum_user_notes`, `commentum_user_shadow_banned`, and IP metadata)*, `ownership_audit_log`.
- **Internal Sync, Analytics & Discord Tables Locked Down (`service_role` only):** `dantotsu_id_mappings`, `dantotsu_media_cache`, `dantotsu_sync_meta`, `announcement_reads`, `announcement_views`, `server_configs`, `discord_users`, `discord_notifications` *(dropped lingering `"System can manage discord notifications"` policy from migration `002`)*, `user_point_spends`, `user_ad_rewards`, `user_point_adjustments`, `fcm_tokens`, `notification_preferences`, `notifications`, `media_id_map`, `rate_limits`.
- **Mutating & Private `SECURITY DEFINER` RPCs Revoked from `PUBLIC, anon, authenticated` & `search_path = public` Locked (18 RPCs):**
  - Points: `claim_ad_points`, `spend_user_points`, `spend_points_once`, `refresh_user_points`, `refresh_all_user_points`, `adjust_user_points`.
  - Moderation & User Activity: `add_user_warning`, `ban_commentum_user`, `mute_commentum_user`, `unwarn_commentum_user`, `cleanup_expired_moderation`, `get_or_create_commentum_user`, `update_user_comment_activity`, `update_user_vote_activity`, `batch_sync_existing_comments_to_users`, `check_rate_limit`, `check_user_restrictions`, `get_user_statistics`.
- **`config` Allowlist Protection:** Drops `"Anyone can read config"` and replaces it with an explicit public allowlist of non-sensitive feature/rate-limit/points keys; hides secrets, webhooks, and role lists; revokes direct writes.
- **Intended Public Reads Preserved:**
  - `comments`: broad table-level `SELECT` is revoked from `PUBLIC`, `anon`, and `authenticated`; column-level `GRANT SELECT` exposes ONLY approved public comment columns (excluding `ip_address`, `user_agent`, `reports`, `report_status`, `reported`, `report_count`, `moderated*`, `deleted_by`, `deleted_at`, and `edit_history`). Direct grants on internal tables `rate_limits` and `media_id_map` are also revoked from `PUBLIC`, `anon`, and `authenticated`.
  - `announcements`: strictly `status = 'published' AND (expires_at IS NULL OR expires_at > NOW())`.
  - `customizations_catalog`: active catalog entries (`is_active = true`).
  - `user_points`: broad table-level `SELECT` is revoked from `PUBLIC`, `anon`, and `authenticated`; column-level `GRANT SELECT` and `public.public_user_points` (`security_invoker = true`) expose ONLY approved public columns (`user_id`, `client_type`, `total_points`, `real_points`, `tier`, `current_streak`, `longest_streak`, `last_activity_date`, `updated_at`). Private RPCs/views (`get_user_points`, `get_user_points_base`, `get_unified_user_record`, `commentum_user_summary`, `is_user_in_role`) are restricted to `service_role`, while `public.get_public_user_points` and `points/privacy.ts` strip all private penalty/moderation/spend/adjustment fields.
- **Owner & Audit Hardening:** Creates `public.ownership_audit_log`, allows `app_owner` in `dashboard_users.valid_dashboard_role`, clears upstream hardcoded owner `5965508`, non-destructively ensures `7681631` is in `config.owner_users` and `owner` on `('anilist','7681631')`, and installs 3 owner-protection triggers.

---

## 4. Edge Function Security & Correctness Fixes

- **`announcements/router.ts` & `staffAuth.ts` & `dashboard.ts`:**
  - `handleListAnnouncements`, `handleGetAnnouncement`, `handleGetUnreadCount`: never trust unauthenticated `user_id`; require live OAuth verification (`verifyClientToken`) + identity match before returning personalized `is_read` or `unread_count`; enforce `app_id` validation (`HIKARU_ALLOWED_APP_IDS`) and cross-app isolation (`.eq('id', announcementId).eq('app_id', appId)`); preserve anonymous public listing and staff-only access to drafts/expired announcements.
  - `handleMarkRead` & `handleMarkViewed`: enforce `app_id` isolation and published+non-expired checks; preserve anonymous views (`user_id = null`) while requiring verified OAuth when `user_id` is supplied.
  - Staff auth & dashboard security: `verifyAdmin()` completely rejects `SUPABASE_SERVICE_ROLE_KEY` via all headers/body fields and strictly scopes `ANNOUNCEMENT_API_KEY` / `ADMIN_SECRET` to `role: 'admin'` (never `'owner'`, so `/announcements/staff` requires a verified Owner session or live Owner OAuth); `GET /announcements/auth/me` omits the raw session token; `handleUpdateStaff` revokes the previous linked identity's Commentum role if `linked_user_id`/`linked_client_type` is changed or unlinked; `getSession` enforces `is_active !== false` and immediately revokes sessions of deactivated staff; deactivation, demotion, password change, and deletion revoke existing sessions; `dashboard.ts` saves rotated `data.token` on password change, escapes all dynamic HTML/URLs (preventing stored XSS from reader profiles, staff fields, and announcements), forbids `iframe`/`onclick` in DOMPurify, and uses delegated `data-*` listeners instead of inline `onclick` string interpolation; `handleArchiveAnnouncement` blocks `moderator`; added audited two-factor `POST /announcements/auth/owner-recovery`.
- **`discord/handlers/management.ts` & `mod.ts` & `moderation.ts` & `points.ts`:**
  - `mod.ts`: added missing staff authorization + `canModerate` + `resolveEffectiveTargetRole` guards on `handleModalSubmit` (`modal_delete`, `modal_warn`, `modal_mute`, `modal_ban`, `modal_del_warn`, `modal_del_ban`).
  - `management.ts`: fixed `/promote` and `/demote` to enforce `canAssignRole(...).allowed` (blocking promotion to `owner`, self-promotion, and `super_admin`/`app_owner` escalation), checked `resolveEffectiveTargetRole` on bans/shadowbans, redacted sensitive keys on `/config view`, restricted role lists and webhook updates on `/config update` strictly to global `owner`, blocked editing `dashboard_staff_users`/`dashboard_active_sessions`, added `app_owner_users` to `removeFromAllRoles`, and logged privileged actions to `ownership_audit_log`.
- **`users/index.ts`:** Rewrote `handleRoleChange` with strict `canAssignRole(...).allowed`, self-change block, protected-owner guard, and audit logging; scoped `delete_comment_id` and `delete_all_comments` in warn/ban/mute handlers to `(user_id, client_type)` so moderators cannot delete another user's or another provider's comments; rejected unknown `customization_id` values with `404` in `handleUnlockCustomization`; stripped private moderation fields (`commentum_user_notes`, `shadow_banned`, `warnings`) from `handleGetUserInfo` for non-staff; eliminated raw PostgREST `.or()` string interpolation in `findUnifiedUser`; returned `403` for non-staff.
- **`moderation/index.ts`:** Fixed `ReferenceError: duration is not defined` in `handleBanUser`; added provider-aware `resolveModerationTargets` (accepts `target_client_type` and fails closed with `400` if omitted and `target_user_id` spans multiple providers); enforced `resolveEffectiveTargetRole` and `app_owner` support across warn, unwarn, ban, mute, and unmute; returned `403` for non-staff.
- **`points/index.ts`:** Stopped trusting unauthenticated `requester_user_id` to expose private penalty breakdown (`from_downvotes_received`, `penalty_warnings`, `penalty_mod_deletes`, `penalty_ban`) — requires verified OAuth as self or staff while keeping public points reads intact; enforced a strict server-side cap (`max_points_per_ad_claim` / `points_per_ad`) on client-supplied `claim_ad_points` awards; stripped raw error details from 500s.
- **`media/index.ts`, `comments/index.ts` & `reports/index.ts`:** Stripped private `reports`, `report_status`, `moderated_by`, `moderation_reason`, `moderation_action`, `moderated_at`, and `deleted_by` fields from public `media` and `comments` responses (returning `reports: []` and nulling `user_id`/`edit_history` on deleted comments); enforced `canModerate` + `resolveEffectiveTargetRole` on `mod_delete` and report `delete_comment`; added `extractAuthToken` to report `resolve`/`get_queue`; returned `403` for non-staff.
- **`customizations/index.ts`, `backup-table/index.ts`, `dantotsu-sync/index.ts`:** Sanitized `searchParam` regex before `.or()`, switched `backup-table` to `constantTimeEqual`, removed internal `error.message` leaks from 500 responses.

---

## 5. Android Client Compatibility Impact

- **No breaking changes** to anonymous public comment reading, anonymous announcement listing/viewing, public points/leaderboard reads, or OAuth-authenticated comment/vote/report/notification/points writes.
- **Required client headers for personalized announcement & private points reads:**
  - `GET /announcements?app_id=hikaru&user_id=<id>&client_type=<provider>` (and `GET /announcements/:id` with `user_id`, and `GET /announcements/unread-count`): clients requesting personalized read status or unread count **must** send `Authorization: Bearer <provider_oauth_token>` (or `x-access-token`) matching the supplied `user_id` and `client_type`. Anonymous callers simply omit `user_id`.
  - `POST /points` (`action: "get_user_points"`): anonymous callers receive public points and positive breakdown; callers wanting their own private penalty breakdown must include `Authorization: Bearer <token>` (or `access_token`) + `client_type`.
- **Public comment usernames:** Unchanged — comments continue to display each user's verified OAuth provider username (`San121w`, etc.). The display name `Hikaru` is strictly an internal dashboard profile label.

---

## 6. Workflows, CI & Environment Secrets Checklist

- **`.github/workflows/ci.yml` (NEW):** Runs automatically on PRs and pushes with **zero production secrets**: `deno check` on core security/ownership/privacy/router/test modules, `deno cache` on all Edge Function entrypoints, `deno test` on `supabase/functions/_tests/`, SQL migration uniqueness & hardening checks, and `hikaru-deploy.yml` isolation, mutual-exclusion, and injection checks.
- **`.github/workflows/hikaru-deploy.yml`:** Strictly manual (`workflow_dispatch` only), locked to `zlozrvndksllbijznuho`, declares explicit `permissions: contents: read` and `concurrency:`, passes all inputs through `env:` (zero shell injection), and strictly enforces mutual exclusion between `dry_run_migrations` and `run_migrations` in both the pre-flight shell guard and step `if:` conditions.
- **Upstream Workflows MUST Stay Disabled:** Confirm `Deployv2.yml`, `selfhosted.yml`, `sync-mappings.yml`, `Migrate.yml`, and `Secrets.yml` remain **disabled** in GitHub Actions UI before configuring any `SUPABASE_*` repository secrets.

### Required Edge Function & Actions Secrets
| Secret / Variable | Scope | Purpose |
|---|---|---|
| `SUPABASE_ACCESS_TOKEN`, `SUPABASE_PROJECT_REFV2`, `SUPABASE_DB_PASSWORD` | GitHub Actions Secrets | Manual deployment via `hikaru-deploy.yml` (`SUPABASE_PROJECT_REFV2` must equal `zlozrvndksllbijznuho`) |
| `SUPABASE_URL`, `SUPABASE_SERVICE_ROLE_KEY` | Supabase Edge Functions | Auto-injected by Supabase |
| `DASHBOARD_SETUP_SECRET` | Supabase Edge Function Secret (Required for initial setup) | Dedicated secret for `POST /announcements/auth/setup` (fails closed when unset; never falls back to `ADMIN_SECRET` or service-role key) |
| `OWNER_RECOVERY_SECRET` | Supabase Edge Function Secret (Required for recovery) | Dedicated secret for `POST /announcements/auth/owner-recovery` (fails closed when unset; never falls back to `ADMIN_SECRET` or service-role key) |
| `ADMIN_SECRET` / `ANNOUNCEMENT_API_KEY` | Supabase Edge Function Secrets (Recommended) | Scoped to `role: 'admin'` for automated announcements and internal maintenance refresh (never grants `owner` or `/announcements/staff` access) |
| `SIMKL_CLIENT_ID` | Supabase Edge Function Secret (Optional) | Required only if SIMKL OAuth login/mapping is enabled |
| `DISCORD_PUBLIC_KEY`, `DISCORD_BOT_TOKEN`, `DISCORD_DEEP_LINK_REDIRECT_URL` | Supabase Edge Function Secrets (Optional) | Discord bot verification and optional redirect button |
| `DANTOTSU_SYNC_SECRET`, `BACKUP_TOKEN` | Supabase Edge Function Secrets (Optional) | Protected internal endpoints |


---

## Supabase Project & Storage Isolation

- **Target Project Exclusivity:** Every deployment workflow, health check fallback, and Hikaru configuration targets **only** `hikaru-commentum` (`zlozrvndksllbijznuho`, `https://zlozrvndksllbijznuho.supabase.co`).
- **Independent Databases & Storage Buckets:** Hikaru's main Android app Supabase project and `hikaru-commentum` are completely separate Supabase projects. Each project has its own independent PostgreSQL database and its own independent Supabase Storage buckets.
- **No Storage Bucket Provisioning or Cross-Project Sharing:** This Commentum v2 repository contains **zero** Supabase Storage bucket creation, upload, or cross-project storage code (the customizations catalog references external CDN URLs).
- **Upstream Auto-Deploy Prevention:** Upstream workflows (`Deployv2.yml`, `selfhosted.yml`, `sync-mappings.yml`, `Migrate.yml`, `Secrets.yml`) are explicitly disabled (`workflow_dispatch` only, `if: false`) and protected by `.gitattributes` (`merge=ours`) + `git config merge.ours.driver true` in `upstream-sync.yml`.
- **Provider-Qualified Voting & Rate Limits:** `votes/index.ts` (via `votes/voteLogic.ts`) stores `user_votes` entries and rate limits under canonical `provider:user_id` keys (`anilist:<id>`, `mal:<id>`, `simkl:<id>`) with safe same-provider legacy bare-key migration, preventing cross-provider vote collisions and hijacking.
- **Edge Function `--no-verify-jwt` Justification:** All 15 Edge Functions are deployed with `--no-verify-jwt` because Commentum v2 authenticates clients via third-party OAuth tokens (AniList, MAL, SIMKL), Discord Ed25519 request signatures (`discord`), dashboard session tokens (`announcements`), or dedicated shared secrets (`backup-table`, `dantotsu-sync`, `announcements` setup/recovery), while public read/health endpoints (`media`, `customizations`, `health`, `ping`, public `points`/`announcements`/`comments` reads) do not require a Supabase Auth JWT.
