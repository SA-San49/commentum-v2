# Commentum

Cross-provider comments, votes, moderation, points, profile customizations, in-app notifications, and announcements API for anime and manga apps (AniList, MyAnimeList, and SIMKL).

## Features

- **Unified Cross-Provider Identity**: Link AniList, MyAnimeList, and SIMKL under one user profile while mapping media IDs across providers.
- **Threaded Comments & Reactions**: Nested replies with lazy loading, spoiler/episode/chapter tags, edit history, upvote/downvote scoring, and on-demand translation.
- **Moderation & Safety**: Comment reporting queue, pin/lock controls, warnings, timed or permanent mutes/bans, role hierarchy, and audit logs.
- **Points & Customizations**: Server-driven points progression, claimable rewards, leaderboard, and unlockable avatar decorations, banners, and nameplates.
- **Notifications & Announcements**: In-app notification inbox, unread counts, user preferences, and announcements.
- **Simple `X-Api-Token` Access**: Uses a string `api_token` (`cmt_...`). When `API_TOKEN` is set, requests without `X-Api-Token` automatically work using that token; Discord, FCM push, and Dantotsu sync stay disabled unless enabled in `.env`.

## Direct Hosting (Zero Docker — ~17 MB Binary)

Commentum compiles to a single static binary with **no Docker or runtime overhead**.

### 1. Build the Linux binary

```bash
CGO_ENABLED=0 GOOS=linux GOARCH=amd64 go build -trimpath -ldflags="-s -w" -o commentum ./cmd/api
```

### 2. Create a fresh PostgreSQL database & apply migrations

```bash
createdb commentum
for f in migrations/*.sql; do psql "$DATABASE_URL" -v ON_ERROR_STOP=1 -f "$f"; done
```

### 3. Configure `.env`

```bash
cp .env.example .env
# Set DATABASE_URL, JWT_SECRET (16+ chars), and API_TOKEN (cmt_...)
```

### 4. Run with systemd + Caddy (Automatic HTTPS)

Install [`deploy/commentum.service`](deploy/commentum.service) to `/etc/systemd/system/commentum.service`:

```bash
sudo systemctl daemon-reload
sudo systemctl enable --now commentum
```

Use [`Caddyfile`](Caddyfile) for automatic HTTPS (`commentum.duckdns.org` -> `127.0.0.1:8090`):

```caddyfile
commentum.duckdns.org {
	encode gzip
	reverse_proxy 127.0.0.1:8090
}
```

> If your VPS already runs Caddy/Nginx on ports `80`/`443` for another service, add that `reverse_proxy 127.0.0.1:8090` block to your existing Caddy/Nginx config instead of running a second proxy.

### Automated GitHub Actions Deploy (`v3` branch)

Pushing to branch `v3` (or triggering manually) runs [`.github/workflows/deploy.yml`](.github/workflows/deploy.yml), which tests/builds the static Linux binary, sets up an isolated PostgreSQL cluster on `127.0.0.1:5433` (separate from v2), applies `migrations/*.sql`, restarts `commentum.service` on `:8090`, and configures `commentum.duckdns.org` in Caddy for HTTPS.

Verify:
- Health check: `http://localhost:8090/health`
- Interactive API docs: `http://localhost:8090/docs`
- OpenAPI spec: `http://localhost:8090/openapi.json`

## Authentication

1. **API Token (`X-Api-Token`)**:
   - String token (`cmt_...`, stored in `clients.api_token`).
   - Passing `X-Api-Token` is **optional** when `API_TOKEN` is configured in `.env`: requests without `X-Api-Token` automatically use `API_TOKEN`.
2. **User Sessions (`Bearer` JWT)**:
   - Apps authenticate users client-side against AniList, MAL, or SIMKL and send the tracker token(s) to `POST /v1/auth/login`.
   - Commentum returns a short-lived `access_token` (JWT) + rotating `refresh_token`.
   - Protected routes use `Authorization: Bearer <access_token>`; refresh via `POST /v1/auth/refresh`.

## Key Environment Variables

| Variable | Default | Purpose |
| --- | --- | --- |
| `PORT` | `8090` | HTTP listen port |
| `DOMAIN` | `commentum.duckdns.org` | Domain for automatic HTTPS in [`Caddyfile`](Caddyfile) |
| `DATABASE_URL` | *(required)* | PostgreSQL connection string |
| `JWT_SECRET` | *(required)* | HS256 signing secret (16+ chars) |
| `API_TOKEN` | auto-generated `cmt_...` | Public `X-Api-Token` string used when requests omit the `X-Api-Token` header |
| `ANILIST_CLIENT_ID` / `AL_CLIENT_SECRET` | `""` | AniList client config |
| `MYANIMELIST_CLIENT_ID` / `MAL_CLIENT_SECRET` | `""` | MyAnimeList client config |
| `SIMKL_CLIENT_ID` / `SIMKL_CLIENT_SECRET` | `""` | SIMKL client config |
| `DISCORD_ENABLED` | `true` (when keys set) | Enable/disable Discord interactions & sync routes |
| `FCM_ENABLED` | `true` (when keys set) | Enable/disable Firebase Cloud Messaging push & `/v1/notifications/devices` |
| `DANTOTSU_SYNC_ENABLED` | `true` | Enable/disable 2-way Dantotsu comment sync |
| `BACKUP_TOKEN` | `""` | Static `X-Backup-Token` for `GET /v1/ops/backup/comments` |

## Database Migrations

Schema files live in [`migrations/`](migrations) and run in order:
- `001_users_and_clients.sql` — Unified users, linked tracker accounts, clients, sessions
- `002_comments_and_votes.sql` — Media mappings, nested comments, edit history, votes, system settings
- `003_reports_and_moderation.sql` — Reports, moderation logs, badges
- `004_points_and_customizations.sql` — Points, rewards, catalog, unlocked cosmetics
- `005_notifications.sql` — In-app notifications, preferences, device tokens
- `006_announcements.sql` — Announcements, views, reads
- `007_discord_and_ops.sql` — Optional Discord links & server configs
- `008_dantotsu_sync.sql` — Optional 2-way Dantotsu mappings & token cache
- `009_default_client.sql` — Nullable public client owner & `api_token` support
