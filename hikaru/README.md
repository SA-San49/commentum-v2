# Hikaru Commentum v2 Configuration & Operations

This repository is the independently maintained Hikaru copy of [commentum/commentum-v2](https://github.com/commentum/commentum-v2), configured for one-way upstream synchronization and isolated deployment to Hikaru's Supabase project.

## Target Infrastructure
- **Upstream source:** `commentum/commentum-v2` (`main`)
- **Hikaru repository:** `SA-San49/commentum-v2`
- **Sync direction:** `commentum/commentum-v2 -> SA-San49/commentum-v2` (one-way only; never pushes to upstream)
- **Supabase project:** `hikaru-commentum` (`zlozrvndksllbijznuho`)
- **Supabase URL:** `https://zlozrvndksllbijznuho.supabase.co`

## Global Application Ownership
- **Initial Global Owner:** Dashboard username `hikaru` (internal display label `Hikaru`), linked to `anilist` user `7681631` (`San121w`), role `owner`.
- **Ownership Scope:** Commentum `owner` governs only in-app Commentum moderation, announcements, staff accounts, and Commentum settings. It is independent of Supabase, GitHub, and OAuth provider account ownership.
- **Owner Recovery:** Requires both the dedicated `OWNER_RECOVERY_SECRET` (fails closed when unset; never falls back to `ADMIN_SECRET` or `SUPABASE_SERVICE_ROLE_KEY`) and live OAuth verification for the protected global owner (`anilist:7681631`) via `POST /functions/v1/announcements/auth/owner-recovery`. Initial owner setup requires the dedicated `DASHBOARD_SETUP_SECRET` + live OAuth for `anilist:7681631`. See `hikaru/DEPLOYMENT_AUDIT.md` for the full runbook.

## Supabase Project & Storage Isolation

- **Dedicated Project Only:** This repository targets **only** `hikaru-commentum` (`zlozrvndksllbijznuho`, `https://zlozrvndksllbijznuho.supabase.co`). It never references, configures, or touches Hikaru's separate app Supabase project.
- **Independent Databases & Storage Buckets:** Each Supabase project maintains its own completely independent PostgreSQL database and independent Storage buckets.
- **Zero Storage Buckets Created or Shared:** Commentum v2 does **not** create, configure, upload to, or share any Supabase Storage buckets in migrations or Edge Functions (customizations catalog assets reference external CDN URLs).
- **Disabled Legacy Upstream Workflows:** Upstream workflows (`Deployv2.yml`, `selfhosted.yml`, `sync-mappings.yml`, `Migrate.yml`, `Secrets.yml`) are explicitly disabled in-repo (`if: false`, `workflow_dispatch` only) and protected by `.gitattributes` (`merge=ours`) so merging PR #1 or syncing upstream cannot trigger unapproved deployments.

## CI & Deployment Safety
- **Automated CI (`.github/workflows/ci.yml`):** Runs `deno check`, `deno test`, SQL migration checks, and deployment-workflow safety checks on every PR with zero production secrets.
- **Manual Deployment (`.github/workflows/hikaru-deploy.yml`):** Manual `workflow_dispatch` only, locked to `zlozrvndksllbijznuho`, with separate `dry_run_migrations`, `run_migrations`, and `deploy_functions` toggles.
- **Upstream Workflows:** Keep upstream workflows (`Deployv2.yml`, `selfhosted.yml`, `sync-mappings.yml`, `Migrate.yml`, `Secrets.yml`) disabled in GitHub Actions UI before adding any `SUPABASE_*` secrets.
- **Required Pre-Deploy Step:** Always inspect remote migration state (`supabase migration list`) and run `hikaru-deploy.yml` with `dry_run_migrations: true` before enabling `run_migrations: true`.

See `hikaru/DEPLOYMENT_AUDIT.md` for the complete security, RLS, Edge Function, client compatibility, and operational checklist.
