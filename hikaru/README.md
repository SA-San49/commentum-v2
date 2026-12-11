# Hikaru — Commentum v2 Customization & Sync Guide

This repository is an independently maintained fork of [commentum/commentum-v2](https://github.com/commentum/commentum-v2) for **Hikaru** (Android anime application). Upstream project structure, commit history, and attribution (MIT License as declared in upstream `README.md`) are preserved.

## 1. One-Way Upstream Synchronization

Synchronization runs strictly in one direction:

```
commentum/commentum-v2 (upstream, read-only)  --->  this repository (origin)
```

### Automated / Manual GitHub Actions Sync
- Workflow: `.github/workflows/upstream-sync.yml`
- Schedule: Daily at `04:00 UTC` + manual `workflow_dispatch` (supports `dry_run: true`).
- Safety guarantees:
  - Explicitly disables pushes to `upstream` (`git remote set-url --push upstream DISABLED`).
  - Tests `git merge --no-commit --no-ff upstream/main` on a new branch before pushing anything.
  - **Conflict handling**: If any conflict is detected, aborts the merge, never force-pushes, and opens a GitHub Issue listing the conflicting files.
  - **Clean merge**: Opens a Pull Request into `main` summarizing changed SQL migrations and Edge Functions so nothing overwrites custom work or deploys silently.

### Local Git Remote Configuration
If you clone this repository locally, run:
```bash
git remote add upstream https://github.com/commentum/commentum-v2.git
git remote set-url --push upstream DISABLED
git remote -v
```

## 2. Supabase Deployment Isolation

- **Project Name**: `hikaru-commentum`
- **Project Ref**: `zlozrvndksllbijznuho`
- **Project URL**: `https://zlozrvndksllbijznuho.supabase.co`

Configure the following **GitHub Actions Secrets** in **Settings → Secrets and variables → Actions**:
- `SUPABASE_ACCESS_TOKEN`
- `SUPABASE_PROJECT_REFV2` (must be `zlozrvndksllbijznuho`)
- `SUPABASE_DB_PASSWORD`

Upstream self-hosted and auto-deploy workflows (`Deployv2.yml`, `selfhosted.yml`, `sync-mappings.yml`, `Migrate.yml`, `Secrets.yml`) are disabled in GitHub Actions so they cannot accidentally run or target another environment. Use `.github/workflows/hikaru-deploy.yml` (manual `workflow_dispatch` only, guarded by `zlozrvndksllbijznuho` target confirmation, with separate `dry_run_migrations`, `run_migrations`, and `deploy_functions` flags) only after reviewing `hikaru/DEPLOYMENT_AUDIT.md`.

> **Note**: Separate Supabase projects do **not** share databases or storage automatically.

## 3. Keeping Hikaru Customizations Isolated & Hardened

Hikaru-specific config and documentation are isolated and protected in `.gitattributes` (`merge=ours`):
- `hikaru/**` — Hikaru config, deployment audit, and documentation
- `supabase/functions/shared/hikaruConfig.ts` — centralized Hikaru app ID (`hikaru`), deep-link scheme (`hikaru://`), health check base URL, announcement bot branding, and Discord redirect helper
- `supabase/migrations/053_hikaru_rls_and_security_hardening.sql` — additive RLS, secret isolation, RPC revocation, and Hikaru `app_id` / owner cleanup
- `.github/workflows/upstream-sync.yml` & `.github/workflows/hikaru-deploy.yml`

See `hikaru/DEPLOYMENT_AUDIT.md` for full details on migration prefix resolutions (`0250`..`0351`), OAuth/secret enforcement, potentially breaking API changes for older unauthenticated clients, and manual Supabase dashboard prerequisites.
