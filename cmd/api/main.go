package main

import (
	"context"
	"errors"
	"log"
	"net/http"
	"os"
	"os/signal"
	"syscall"
	"time"

	"commentum/docs"
	"commentum/internal/config"
	"commentum/internal/dantotsu"
	"commentum/internal/db"
	"commentum/internal/discord"
	"commentum/internal/handlers"
	"commentum/internal/mediamap"
	"commentum/internal/middleware"
	"commentum/internal/notify"
	"commentum/internal/providers"
	"commentum/internal/translate"
)

func main() {
	cfg, err := config.Load()
	if err != nil {
		log.Fatalf("config error: %v", err)
	}

	ctx, cancel := context.WithTimeout(context.Background(), 10*time.Second)
	defer cancel()

	pool, err := db.Connect(ctx, cfg.DatabaseURL)
	if err != nil {
		log.Fatalf("database connection failed: %v", err)
	}
	defer pool.Close()

	defaultClient, err := db.EnsureDefaultClient(ctx, pool, cfg.APIToken)
	if err != nil {
		log.Fatalf("default client setup failed: %v", err)
	}
	log.Printf("api client ready (name=%s)", defaultClient.Name)

	ownerCfg := db.OwnerIdentityConfig{
		AniListIDs: cfg.OwnerAniListIDs,
		MALIDs:     cfg.OwnerMALIDs,
		SIMKLIDs:   cfg.OwnerSIMKLIDs,
		DiscordIDs: cfg.OwnerDiscordIDs,
	}
	if promoted, oerr := db.EnsureOwnerRolesFromEnv(ctx, pool, ownerCfg); oerr != nil {
		log.Printf("[owner-env] warning: failed to sync owner roles: %v", oerr)
	} else if promoted > 0 {
		log.Printf("[owner-env] promoted %d user(s) to owner from env", promoted)
	}

	verifier := providers.NewVerifier(cfg.SimklClientID)
	oauthSvc := providers.NewOAuthService(providers.OAuthConfig{
		StateSecret:         cfg.JWTSecret,
		AniListClientID:     cfg.AniListClientID,
		AniListClientSecret: cfg.AniListClientSecret,
		MALClientID:         cfg.MALClientID,
		MALClientSecret:     cfg.MALClientSecret,
		SimklClientID:       cfg.SimklClientID,
		SimklClientSecret:   cfg.SimklClientSecret,
		DiscordClientID:     cfg.DiscordClientID,
		DiscordClientSecret: cfg.DiscordClientSecret,
		DefaultRedirectURI:  cfg.OAuthRedirectURI,
	})
	rateLimiter := middleware.NewClientRateLimiter()
	settings := db.NewSettingsStore(pool)
	translator := translate.New()
	notifier := notify.NewService(pool, cfg)
	discordSvc := discord.NewService(pool, cfg)
	danSvc := dantotsu.NewService(pool, cfg)
	mediaMapper := mediamap.NewService(pool, cfg.MediaAutoMapEnabled)
	mediaMapper.WarmAsync()

	requireClient := middleware.RequireClient(pool, rateLimiter, defaultClient.APIToken)
	requireAuth := middleware.RequireAuth(pool, cfg.JWTSecret)
	optionalAuth := middleware.OptionalAuth(pool, cfg.JWTSecret)
	requireAuthOrTracker := middleware.RequireAuthOrTracker(pool, verifier, cfg)
	optionalAuthOrTracker := middleware.OptionalAuthOrTracker(pool, verifier, cfg)
	requireMod := middleware.RequireMinRole("moderator")
	requireAdmin := middleware.RequireMinRole("admin")
	requireSuperAdmin := middleware.RequireMinRole("super_admin")

	chain := func(h http.HandlerFunc, mws ...func(http.Handler) http.Handler) http.Handler {
		var wrapped http.Handler = h
		for i := len(mws) - 1; i >= 0; i-- {
			wrapped = mws[i](wrapped)
		}
		return wrapped
	}

	healthH := handlers.NewHealthHandler(pool)
	authH := handlers.NewAuthHandler(pool, verifier, oauthSvc, discordSvc, cfg, danSvc)
	mediaH := handlers.NewMediaHandler(pool, settings, danSvc, mediaMapper)
	commentsH := handlers.NewCommentsHandler(pool, settings, translator, notifier, discordSvc, danSvc, mediaMapper)
	reportsH := handlers.NewReportsHandler(pool, settings, notifier, discordSvc, danSvc)
	modH := handlers.NewModerationHandler(pool, settings, notifier, discordSvc)
	usersH := handlers.NewUsersHandler(pool, settings, notifier, discordSvc)
	customH := handlers.NewCustomizationsHandler(pool, settings)
	pointsH := handlers.NewPointsHandler(pool, settings)
	notifsH := handlers.NewNotificationsHandler(pool)
	annH := handlers.NewAnnouncementsHandler(pool, notifier, discordSvc)
	clientsH := handlers.NewClientsHandler(pool, verifier, cfg.JWTSecret, discordSvc)
	reqH := handlers.NewRequestsHandler(pool, cfg, verifier, discordSvc, notifier)
	opsH := handlers.NewOpsHandler(pool, settings, cfg, danSvc)

	mux := http.NewServeMux()
	mux.HandleFunc("GET /health", healthH.Health)
	mux.HandleFunc("GET /openapi.json", func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Content-Type", "application/json")
		w.WriteHeader(http.StatusOK)
		_, _ = w.Write(docs.OpenAPISpec)
	})
	mux.HandleFunc("GET /docs", func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Content-Type", "text/html; charset=utf-8")
		w.WriteHeader(http.StatusOK)
		_, _ = w.Write([]byte(`<!doctype html>
<html lang="en">
  <head>
    <title>Commentum API Reference</title>
    <meta charset="utf-8" />
    <meta name="viewport" content="width=device-width, initial-scale=1" />
    <style>body { margin: 0; background: #0f0f13; }</style>
  </head>
  <body>
    <div id="app"></div>
    <script src="https://cdn.jsdelivr.net/npm/@scalar/api-reference"></script>
    <script>
      Scalar.createApiReference('#app', {
        url: '/openapi.json',
        theme: 'dark',
        persistAuth: true,
        authentication: {
          preferredSecurityScheme: 'BearerAuth'
        }
      })
    </script>
  </body>
</html>`))
	})

	// Unified User Auth, Website OAuth & Linked Providers
	mux.Handle("GET /v1/oauth/{provider}/url", chain(authH.OAuthURL, requireClient))
	mux.Handle("POST /v1/oauth/{provider}/callback", chain(authH.OAuthCallback, requireClient, optionalAuth))
	mux.Handle("POST /v1/auth/login", chain(authH.Login, requireClient))
	mux.Handle("POST /v1/auth/refresh", chain(authH.Refresh, requireClient))
	mux.Handle("POST /v1/auth/logout", chain(authH.Logout, requireClient, requireAuth))
	mux.Handle("GET /v1/auth/me", chain(authH.Me, requireClient, requireAuth))
	mux.Handle("POST /v1/auth/link", chain(authH.Link, requireClient, requireAuth))
	mux.Handle("DELETE /v1/auth/link/{tracker}", chain(authH.Unlink, requireClient, requireAuth))
	mux.Handle("POST /v1/auth/link/discord", chain(authH.LinkDiscord, requireClient, requireAuth))
	mux.Handle("DELETE /v1/auth/link/discord", chain(authH.UnlinkDiscord, requireClient, requireAuth))

	// Media Threads, Cross-Tracker Resolve, Comments, Edit History, Translation & Votes
	mux.Handle("GET /v1/media/{tracker}/{media_id}/resolve", chain(mediaH.Resolve, requireClient))
	mux.Handle("GET /v1/media/{tracker}/{media_id}/comments", chain(mediaH.GetComments, requireClient, optionalAuth))
	mux.Handle("POST /v1/comments", chain(commentsH.Create, requireClient, requireAuth))
	mux.Handle("PATCH /v1/comments/{id}", chain(commentsH.Edit, requireClient, requireAuth))
	mux.Handle("GET /v1/comments/{id}/edits", chain(commentsH.Edits, requireClient, optionalAuth))
	mux.Handle("GET /v1/comments/{id}/replies", chain(commentsH.Replies, requireClient, optionalAuth))
	mux.Handle("DELETE /v1/comments/{id}", chain(commentsH.Delete, requireClient, requireAuth))
	mux.Handle("POST /v1/comments/{id}/translate", chain(commentsH.Translate, requireClient, requireAuth))
	mux.Handle("PUT /v1/comments/{id}/vote", chain(commentsH.Vote, requireClient, requireAuth))

	// Reports & Comment Thread Moderation
	mux.Handle("POST /v1/comments/{id}/report", chain(reportsH.Create, requireClient, requireAuth))
	mux.Handle("GET /v1/reports", chain(reportsH.Queue, requireClient, requireAuth, requireMod))
	mux.Handle("POST /v1/reports/{id}/resolve", chain(reportsH.Resolve, requireClient, requireAuth, requireMod))
	mux.Handle("POST /v1/comments/{id}/pin", chain(modH.Pin, requireClient, requireAuth, requireMod))
	mux.Handle("DELETE /v1/comments/{id}/pin", chain(modH.Unpin, requireClient, requireAuth, requireMod))
	mux.Handle("POST /v1/comments/{id}/lock", chain(modH.Lock, requireClient, requireAuth, requireMod))
	mux.Handle("DELETE /v1/comments/{id}/lock", chain(modH.Unlock, requireClient, requireAuth, requireMod))
	mux.Handle("GET /v1/moderation/comments", chain(modH.ListComments, requireClient, requireAuth, requireMod))
	mux.Handle("GET /v1/moderation/logs", chain(modH.Logs, requireClient, requireAuth, requireMod))

	// Users & Staff User Moderation
	mux.Handle("GET /v1/users/search", chain(usersH.SearchPublic, requireClient))
	mux.Handle("GET /v1/users", chain(usersH.ListAdmin, requireClient, requireAuth, requireMod))
	mux.Handle("GET /v1/users/{id}", chain(usersH.Profile, requireClient, optionalAuth))
	mux.Handle("GET /v1/users/{id}/comments", chain(usersH.Comments, requireClient, optionalAuth))
	mux.Handle("POST /v1/users/{id}/warn", chain(usersH.Warn, requireClient, requireAuth, requireMod))
	mux.Handle("POST /v1/users/{id}/unwarn", chain(usersH.Unwarn, requireClient, requireAuth, requireMod))
	mux.Handle("POST /v1/users/{id}/mute", chain(usersH.Mute, requireClient, requireAuth, requireMod))
	mux.Handle("DELETE /v1/users/{id}/mute", chain(usersH.Unmute, requireClient, requireAuth, requireMod))
	mux.Handle("POST /v1/users/{id}/ban", chain(usersH.Ban, requireClient, requireAuth, requireAdmin))
	mux.Handle("DELETE /v1/users/{id}/ban", chain(usersH.Unban, requireClient, requireAuth, requireAdmin))
	mux.Handle("PATCH /v1/users/{id}/role", chain(usersH.ChangeRole, requireClient, requireAuth, requireAdmin))

	// Customizations & Points
	mux.Handle("GET /v1/customizations", chain(customH.Catalog, requireClient, optionalAuth))
	mux.Handle("GET /v1/customizations/library", chain(customH.Library, requireClient, requireAuth))
	mux.Handle("GET /v1/customizations/owned", chain(customH.Owned, requireClient, requireAuth))
	mux.Handle("GET /v1/customizations/watchlist", chain(customH.Watchlist, requireClient, requireAuth))
	mux.Handle("POST /v1/customizations/{id}/watchlist", chain(customH.AddWatchlist, requireClient, requireAuth))
	mux.Handle("DELETE /v1/customizations/{id}/watchlist", chain(customH.RemoveWatchlist, requireClient, requireAuth))
	mux.Handle("PATCH /v1/users/me/customizations", chain(customH.UpdateMine, requireClient, requireAuth))
	mux.Handle("POST /v1/customizations/{id}/unlock", chain(customH.Unlock, requireClient, requireAuth))
	mux.Handle("POST /v1/users/customizations/batch", chain(customH.Batch, requireClient))
	mux.Handle("GET /v1/points/config", chain(pointsH.Config, requireClient))
	mux.Handle("GET /v1/points/leaderboard", chain(pointsH.Leaderboard, requireClient))
	mux.Handle("GET /v1/users/{id}/points", chain(pointsH.UserPoints, requireClient, optionalAuth))
	mux.Handle("POST /v1/users/points/batch", chain(pointsH.Batch, requireClient))
	mux.Handle("POST /v1/points/claim", chain(pointsH.Claim, requireClient, requireAuth))
	mux.Handle("POST /v1/users/{id}/points/adjust", chain(pointsH.Adjust, requireClient, requireAuth, requireAdmin))
	mux.Handle("POST /v1/users/{id}/points/refresh", chain(pointsH.Refresh, requireClient, requireAuth, requireMod))

	// Notifications (REST API + Unread Counts + Preferences; FCM Device Tokens disabled when FCM is off)
	mux.Handle("GET /v1/notifications/types", chain(notifsH.Types, requireClient))
	mux.Handle("GET /v1/notifications/unread", chain(notifsH.Unread, requireClient, requireAuth))
	mux.Handle("GET /v1/notifications", chain(notifsH.List, requireClient, requireAuth))
	mux.Handle("POST /v1/notifications/{id}/read", chain(notifsH.MarkRead, requireClient, requireAuth))
	mux.Handle("POST /v1/notifications/read-all", chain(notifsH.MarkAllRead, requireClient, requireAuth))
	mux.Handle("GET /v1/notifications/preferences", chain(notifsH.GetPreferences, requireClient, requireAuth))
	mux.Handle("PATCH /v1/notifications/preferences", chain(notifsH.UpdatePreferences, requireClient, requireAuth))
	if cfg.FCMEnabled {
		mux.Handle("GET /v1/notifications/devices", chain(notifsH.ListDevices, requireClient, requireAuth))
		mux.Handle("POST /v1/notifications/devices", chain(notifsH.RegisterDevice, requireClient, requireAuth))
		mux.Handle("DELETE /v1/notifications/devices", chain(notifsH.UnregisterDevice, requireClient, requireAuth))
	}

	// Announcements
	mux.Handle("GET /v1/announcements/unread-count", chain(annH.UnreadCount, requireClient, requireAuth))
	mux.Handle("GET /v1/announcements", chain(annH.List, requireClient, optionalAuth))
	mux.Handle("GET /v1/announcements/{id}", chain(annH.Get, requireClient, optionalAuth))
	mux.Handle("POST /v1/announcements/{id}/view", chain(annH.MarkViewed, requireClient, optionalAuth))
	mux.Handle("POST /v1/announcements/{id}/read", chain(annH.MarkRead, requireClient, requireAuth))
	mux.Handle("POST /v1/announcements", chain(annH.Create, requireClient, requireAuth))
	mux.Handle("PATCH /v1/announcements/{id}", chain(annH.Update, requireClient, requireAuth))
	mux.Handle("DELETE /v1/announcements/{id}", chain(annH.Delete, requireClient, requireAuth))
	mux.Handle("POST /v1/announcements/{id}/publish", chain(annH.Publish, requireClient, requireAuth))
	mux.Handle("POST /v1/announcements/{id}/archive", chain(annH.Archive, requireClient, requireAuth))
	mux.Handle("GET /v1/announcements/{id}/analytics", chain(annH.Analytics, requireClient, requireAuth))

	// Access Requests (accepts Bearer JWT, X-Tracker/X-Tracker-Token headers, or tracker+access_token in form body) + Dev Apps
	mux.Handle("POST /v1/requests/app", chain(reqH.SubmitApp, requireClient, optionalAuthOrTracker))
	mux.Handle("POST /v1/requests/role", chain(reqH.SubmitRole, requireClient, optionalAuthOrTracker))
	mux.Handle("GET /v1/requests/me", chain(reqH.ListMine, requireClient, requireAuthOrTracker))
	mux.Handle("GET /v1/developer/apps", chain(clientsH.List, requireClient, requireAuthOrTracker))
	mux.Handle("PATCH /v1/developer/apps/{id}", chain(clientsH.Update, requireClient, requireAuthOrTracker))
	mux.Handle("POST /v1/developer/apps/{id}/rotate-token", chain(clientsH.RotateAPIToken, requireClient, requireAuthOrTracker))
	mux.Handle("POST /v1/developer/apps/{id}/discord-setup", chain(clientsH.SetupDiscord, requireClient, requireAuthOrTracker))

	// Discord Bot & Channel Integration (disabled unless DISCORD_ENABLED=true and keys configured)
	if cfg.DiscordEnabled {
		discordH := handlers.NewDiscordHandler(pool, settings, cfg, verifier, discordSvc, notifier)
		mux.HandleFunc("POST /v1/discord/interactions", discordH.Interactions)
		mux.Handle("POST /v1/discord/sync-commands", chain(discordH.SyncCommands, requireClient, requireAuth, requireSuperAdmin))
	}

	// System Ops (Stats, Apps, Access Requests, Runtime Settings, Media Cross-Mappings Sync, CSV Backup)
	mux.Handle("GET /v1/ops/stats", chain(opsH.Stats, requireClient))
	mux.Handle("GET /v1/ops/requests", chain(reqH.ListAdmin, requireClient, requireAuth, requireAdmin))
	mux.Handle("POST /v1/ops/requests/{id}/approve", chain(reqH.Approve, requireClient, requireAuth, requireAdmin))
	mux.Handle("POST /v1/ops/requests/{id}/reject", chain(reqH.Reject, requireClient, requireAuth, requireAdmin))
	mux.Handle("GET /v1/ops/apps", chain(opsH.ListApps, requireAuth, requireAdmin))
	mux.Handle("POST /v1/ops/apps", chain(opsH.CreateApp, requireAuth, requireAdmin))
	mux.Handle("PATCH /v1/ops/apps/{id}", chain(opsH.UpdateApp, requireAuth, requireAdmin))
	mux.Handle("POST /v1/ops/apps/{id}/rotate-token", chain(opsH.RotateAppToken, requireAuth, requireAdmin))
	if cfg.DantotsuEnabled {
		mux.Handle("GET /v1/ops/dantotsu/status", chain(opsH.DantotsuStatus, requireClient, requireAuth, requireAdmin))
	}
	mux.Handle("GET /v1/ops/discord", chain(opsH.ListDiscordServers, requireClient, requireAuth, requireAdmin))
	mux.Handle("PATCH /v1/ops/discord/{guild_id}", chain(opsH.UpdateDiscordServer, requireClient, requireAuth, requireAdmin))
	mux.Handle("GET /v1/ops/settings", chain(opsH.GetSettings, requireClient, requireAuth, requireSuperAdmin))
	mux.Handle("PATCH /v1/ops/settings", chain(opsH.UpdateSettings, requireClient, requireAuth, requireSuperAdmin))
	mux.Handle("POST /v1/ops/media-mappings", chain(opsH.UpsertMediaMappings, requireClient, requireAuth, requireAdmin))
	mux.HandleFunc("GET /v1/ops/backup/comments", opsH.BackupCommentsCSV)

	srv := &http.Server{
		Addr:              ":" + cfg.Port,
		Handler:           middleware.CORS(middleware.Logger(mux)),
		ReadHeaderTimeout: 5 * time.Second,
		ReadTimeout:       15 * time.Second,
		WriteTimeout:      15 * time.Second,
		IdleTimeout:       60 * time.Second,
	}

	go func() {
		log.Printf("commentum listening on :%s", cfg.Port)
		if err := srv.ListenAndServe(); err != nil && !errors.Is(err, http.ErrServerClosed) {
			log.Fatalf("server error: %v", err)
		}
	}()

	stop := make(chan os.Signal, 1)
	signal.Notify(stop, syscall.SIGINT, syscall.SIGTERM)
	<-stop

	shutdownCtx, shutdownCancel := context.WithTimeout(context.Background(), 10*time.Second)
	defer shutdownCancel()
	if err := srv.Shutdown(shutdownCtx); err != nil {
		log.Printf("shutdown error: %v", err)
	}
}
