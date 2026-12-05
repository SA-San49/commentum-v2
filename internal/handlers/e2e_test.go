package handlers

import (
	"bytes"
	"context"
	"crypto/ed25519"
	"crypto/rand"
	"encoding/hex"
	"encoding/json"
	"fmt"
	"io"
	"net/http"
	"net/http/httptest"
	"os"
	"strconv"
	"strings"
	"testing"
	"time"

	"commentum/docs"
	"commentum/internal/auth"
	"commentum/internal/config"
	"commentum/internal/db"
	"commentum/internal/discord"
	"commentum/internal/mediamap"
	"commentum/internal/middleware"
	"commentum/internal/notify"
	"commentum/internal/providers"
	"commentum/internal/translate"

	"github.com/jackc/pgx/v5/pgxpool"
)

type seededUser struct {
	ID        int64
	Username  string
	Role      string
	DiscordID string
	JWT       string
	Refresh   string
	Session   int64
}

type e2eEnv struct {
	t               *testing.T
	ctx             context.Context
	cancel          context.CancelFunc
	pool            *pgxpool.Pool
	srv             *httptest.Server
	jwtSecret       []byte
	defaultClient   *db.Client
	defaultAPIToken string
	discordPriv     ed25519.PrivateKey
	usersByKey      map[string]*seededUser
	appA            *db.Client
	appB            *db.Client
	appAToken       string
	appBToken       string
}

func (e *e2eEnv) close() {
	e.srv.Close()
	e.pool.Close()
	e.cancel()
}

func (e *e2eEnv) doReq(method, path, jwtTok, apiTok string, body any) (int, []byte) {
	e.t.Helper()
	var rd io.Reader
	if body != nil {
		b, _ := json.Marshal(body)
		rd = bytes.NewReader(b)
	}
	req, err := http.NewRequest(method, e.srv.URL+path, rd)
	if err != nil {
		e.t.Fatalf("new req %s %s: %v", method, path, err)
	}
	req.Header.Set("Content-Type", "application/json")
	if apiTok != "" {
		req.Header.Set("X-Api-Token", apiTok)
	}
	if jwtTok != "" {
		req.Header.Set("Authorization", "Bearer "+jwtTok)
	}
	resp, err := http.DefaultClient.Do(req)
	if err != nil {
		e.t.Fatalf("do req %s %s: %v", method, path, err)
	}
	defer resp.Body.Close()
	raw, _ := io.ReadAll(resp.Body)
	return resp.StatusCode, raw
}

func (e *e2eEnv) mintSessionFor(uID int64, clientID int64) (string, string, int64) {
	refreshTok, _ := auth.GenerateShortToken("cmtr_", 24)
	sess, serr := db.CreateSession(e.ctx, e.pool, uID, clientID, auth.HashToken(refreshTok), time.Now().Add(24*time.Hour))
	if serr != nil {
		e.t.Fatalf("CreateSession user %d: %v", uID, serr)
	}
	tok, terr := auth.SignJWT(e.jwtSecret, auth.Claims{
		UserID:     uID,
		ClientID:   clientID,
		SessionNum: sess.SessionNum,
		ExpiresAt:  time.Now().Add(time.Hour).Unix(),
	})
	if terr != nil {
		e.t.Fatalf("SignJWT user %d: %v", uID, terr)
	}
	return tok, refreshTok, sess.SessionNum
}

func newE2EEnv(t *testing.T) *e2eEnv {
	t.Helper()
	dbURL := strings.TrimSpace(os.Getenv("COMMENTUM_E2E_DB"))
	if dbURL == "" {
		t.Skip("COMMENTUM_E2E_DB not set; skipping live PostgreSQL E2E & security suite")
	}

	ctx, cancel := context.WithTimeout(context.Background(), 15*time.Minute)
	pool, err := db.Connect(ctx, dbURL)
	if err != nil {
		cancel()
		t.Fatalf("connect test DB: %v", err)
	}

	_, err = pool.Exec(ctx, `
		TRUNCATE TABLE
			moderation_logs, reports, comment_edits, comment_votes, comments,
			announcement_reads, announcement_views, announcements,
			notifications, notification_preferences, fcm_tokens,
			user_point_adjustments, user_point_rewards, user_points,
			user_customization_watchlist, user_unlocked_customizations, customizations_catalog,
			access_requests, discord_server_configs, discord_links,
			user_sessions, clients, user_providers, users,
			media_providers, media
		CASCADE;
	`)
	if err != nil {
		pool.Close()
		cancel()
		t.Fatalf("truncate test DB: %v", err)
	}

	jwtSecret := []byte("e2e-test-jwt-secret-0123456789abcdef0123456789abcdef")
	defaultAPIToken := "cmt_e2e_portal_default_token_123456"
	backupToken := "bkp_e2e_backup_token_1234567890"

	defaultClient, err := db.EnsureDefaultClient(ctx, pool, defaultAPIToken)
	if err != nil {
		pool.Close()
		cancel()
		t.Fatalf("EnsureDefaultClient: %v", err)
	}

	discordPub, discordPriv, err := ed25519.GenerateKey(rand.Reader)
	if err != nil {
		pool.Close()
		cancel()
		t.Fatalf("ed25519 keygen: %v", err)
	}

	cfg := &config.Config{
		Port:                "0",
		DatabaseURL:         dbURL,
		JWTSecret:           jwtSecret,
		EncryptionKey:       []byte("e2e-test-enc-key-0123456789abcdef"),
		JWTTTL:              60 * time.Minute,
		RefreshTTL:          7 * 24 * time.Hour,
		APIToken:            defaultAPIToken,
		AniListClientID:     "e2e_al_id",
		MALClientID:         "e2e_mal_id",
		SimklClientID:       "e2e_simkl_id",
		DiscordEnabled:      true,
		DiscordPublicKey:    hex.EncodeToString(discordPub),
		DiscordBotToken:     "",
		DiscordClientID:     "1464283126510387488",
		BackupToken:         backupToken,
		MediaAutoMapEnabled: false,
	}

	settings := db.NewSettingsStore(pool)
	verifier := providers.NewVerifier("")
	oauthSvc := providers.NewOAuthService(providers.OAuthConfig{
		StateSecret:     jwtSecret,
		AniListClientID: cfg.AniListClientID,
		MALClientID:     cfg.MALClientID,
		SimklClientID:   cfg.SimklClientID,
		DiscordClientID: cfg.DiscordClientID,
	})
	rateLimiter := middleware.NewClientRateLimiter()
	translator := translate.New()
	notifier := notify.NewService(pool, cfg)
	discordSvc := discord.NewService(pool, cfg)
	mapper := mediamap.NewService(pool, false)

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

	healthH := NewHealthHandler(pool)
	authH := NewAuthHandler(pool, verifier, oauthSvc, discordSvc, cfg, nil)
	mediaH := NewMediaHandler(pool, settings, nil, mapper)
	commentsH := NewCommentsHandler(pool, settings, translator, notifier, discordSvc, nil, mapper)
	reportsH := NewReportsHandler(pool, settings, notifier, discordSvc, nil)
	modH := NewModerationHandler(pool, settings, notifier, discordSvc)
	usersH := NewUsersHandler(pool, settings, notifier, discordSvc)
	customH := NewCustomizationsHandler(pool, settings)
	pointsH := NewPointsHandler(pool, settings)
	notifsH := NewNotificationsHandler(pool)
	annH := NewAnnouncementsHandler(pool, notifier, discordSvc)
	clientsH := NewClientsHandler(pool, verifier, cfg.JWTSecret, discordSvc)
	reqH := NewRequestsHandler(pool, cfg, verifier, discordSvc, notifier)
	opsH := NewOpsHandler(pool, settings, cfg, nil)
	discordH := NewDiscordHandler(pool, settings, cfg, verifier, discordSvc, notifier)

	mux := http.NewServeMux()
	mux.HandleFunc("GET /health", healthH.Health)
	mux.HandleFunc("GET /openapi.json", func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Content-Type", "application/json")
		w.WriteHeader(http.StatusOK)
		_, _ = w.Write(docs.OpenAPISpec)
	})
	mux.Handle("POST /v1/auth/refresh", chain(authH.Refresh, requireClient))
	mux.Handle("POST /v1/auth/logout", chain(authH.Logout, requireClient, requireAuth))
	mux.Handle("GET /v1/auth/me", chain(authH.Me, requireClient, requireAuth))
	mux.Handle("DELETE /v1/auth/link/{tracker}", chain(authH.Unlink, requireClient, requireAuth))
	mux.Handle("POST /v1/auth/link/discord", chain(authH.LinkDiscord, requireClient, requireAuth))
	mux.Handle("DELETE /v1/auth/link/discord", chain(authH.UnlinkDiscord, requireClient, requireAuth))
	mux.Handle("GET /v1/oauth/{provider}/url", chain(authH.OAuthURL, requireClient))

	mux.Handle("GET /v1/media/{tracker}/{media_id}/resolve", chain(mediaH.Resolve, requireClient))
	mux.Handle("GET /v1/media/{tracker}/{media_id}/comments", chain(mediaH.GetComments, requireClient, optionalAuth))
	mux.Handle("POST /v1/comments", chain(commentsH.Create, requireClient, requireAuth))
	mux.Handle("PATCH /v1/comments/{id}", chain(commentsH.Edit, requireClient, requireAuth))
	mux.Handle("GET /v1/comments/{id}/edits", chain(commentsH.Edits, requireClient, optionalAuth))
	mux.Handle("GET /v1/comments/{id}/replies", chain(commentsH.Replies, requireClient, optionalAuth))
	mux.Handle("POST /v1/comments/{id}/translate", chain(commentsH.Translate, requireClient, requireAuth))
	mux.Handle("DELETE /v1/comments/{id}", chain(commentsH.Delete, requireClient, requireAuth))
	mux.Handle("PUT /v1/comments/{id}/vote", chain(commentsH.Vote, requireClient, requireAuth))

	mux.Handle("POST /v1/comments/{id}/report", chain(reportsH.Create, requireClient, requireAuth))
	mux.Handle("GET /v1/reports", chain(reportsH.Queue, requireClient, requireAuth, requireMod))
	mux.Handle("POST /v1/reports/{id}/resolve", chain(reportsH.Resolve, requireClient, requireAuth, requireMod))
	mux.Handle("POST /v1/comments/{id}/pin", chain(modH.Pin, requireClient, requireAuth, requireMod))
	mux.Handle("DELETE /v1/comments/{id}/pin", chain(modH.Unpin, requireClient, requireAuth, requireMod))
	mux.Handle("POST /v1/comments/{id}/lock", chain(modH.Lock, requireClient, requireAuth, requireMod))
	mux.Handle("DELETE /v1/comments/{id}/lock", chain(modH.Unlock, requireClient, requireAuth, requireMod))
	mux.Handle("GET /v1/moderation/comments", chain(modH.ListComments, requireClient, requireAuth, requireMod))
	mux.Handle("GET /v1/moderation/logs", chain(modH.Logs, requireClient, requireAuth, requireMod))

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

	mux.Handle("GET /v1/notifications/types", chain(notifsH.Types, requireClient))
	mux.Handle("GET /v1/notifications/unread", chain(notifsH.Unread, requireClient, requireAuth))
	mux.Handle("GET /v1/notifications", chain(notifsH.List, requireClient, requireAuth))
	mux.Handle("POST /v1/notifications/{id}/read", chain(notifsH.MarkRead, requireClient, requireAuth))
	mux.Handle("POST /v1/notifications/read-all", chain(notifsH.MarkAllRead, requireClient, requireAuth))
	mux.Handle("GET /v1/notifications/preferences", chain(notifsH.GetPreferences, requireClient, requireAuth))
	mux.Handle("PATCH /v1/notifications/preferences", chain(notifsH.UpdatePreferences, requireClient, requireAuth))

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

	mux.Handle("POST /v1/requests/app", chain(reqH.SubmitApp, requireClient, optionalAuthOrTracker))
	mux.Handle("POST /v1/requests/role", chain(reqH.SubmitRole, requireClient, optionalAuthOrTracker))
	mux.Handle("GET /v1/requests/me", chain(reqH.ListMine, requireClient, requireAuthOrTracker))
	mux.Handle("GET /v1/developer/apps", chain(clientsH.List, requireClient, requireAuthOrTracker))
	mux.Handle("PATCH /v1/developer/apps/{id}", chain(clientsH.Update, requireClient, requireAuthOrTracker))
	mux.Handle("POST /v1/developer/apps/{id}/rotate-token", chain(clientsH.RotateAPIToken, requireClient, requireAuthOrTracker))

	mux.HandleFunc("POST /v1/discord/interactions", discordH.Interactions)

	mux.Handle("GET /v1/ops/stats", chain(opsH.Stats, requireClient))
	mux.Handle("GET /v1/ops/requests", chain(reqH.ListAdmin, requireClient, requireAuth, requireAdmin))
	mux.Handle("POST /v1/ops/requests/{id}/approve", chain(reqH.Approve, requireClient, requireAuth, requireAdmin))
	mux.Handle("POST /v1/ops/requests/{id}/reject", chain(reqH.Reject, requireClient, requireAuth, requireAdmin))
	mux.Handle("GET /v1/ops/apps", chain(opsH.ListApps, requireAuth, requireAdmin))
	mux.Handle("POST /v1/ops/apps", chain(opsH.CreateApp, requireAuth, requireAdmin))
	mux.Handle("PATCH /v1/ops/apps/{id}", chain(opsH.UpdateApp, requireAuth, requireAdmin))
	mux.Handle("POST /v1/ops/apps/{id}/rotate-token", chain(opsH.RotateAppToken, requireAuth, requireAdmin))
	mux.Handle("GET /v1/ops/discord", chain(opsH.ListDiscordServers, requireClient, requireAuth, requireAdmin))
	mux.Handle("PATCH /v1/ops/discord/{guild_id}", chain(opsH.UpdateDiscordServer, requireClient, requireAuth, requireAdmin))
	mux.Handle("GET /v1/ops/settings", chain(opsH.GetSettings, requireClient, requireAuth, requireSuperAdmin))
	mux.Handle("PATCH /v1/ops/settings", chain(opsH.UpdateSettings, requireClient, requireAuth, requireSuperAdmin))
	mux.Handle("POST /v1/ops/media-mappings", chain(opsH.UpsertMediaMappings, requireClient, requireAuth, requireAdmin))
	mux.HandleFunc("GET /v1/ops/backup/comments", opsH.BackupCommentsCSV)

	env := &e2eEnv{
		t:               t,
		ctx:             ctx,
		cancel:          cancel,
		pool:            pool,
		srv:             httptest.NewServer(middleware.CORS(mux)),
		jwtSecret:       jwtSecret,
		defaultClient:   defaultClient,
		defaultAPIToken: defaultAPIToken,
		discordPriv:     discordPriv,
		usersByKey:      make(map[string]*seededUser),
		appAToken:       "cmt_e2e_app_a_secret_token_999",
		appBToken:       "cmt_e2e_app_b_secret_token_888",
	}

	roles := []string{"user", "app_owner", "moderator", "admin", "super_admin", "owner"}
	idx := 100
	for _, role := range roles {
		for n := 1; n <= 2; n++ {
			idx++
			key := fmt.Sprintf("%s_%d", role, n)
			uname := fmt.Sprintf("test_%s_%d", role, n)
			discID := fmt.Sprintf("90000000000000%03d", idx)
			var uid int64
			err := pool.QueryRow(ctx, `
				INSERT INTO users (username, avatar_url, primary_provider, role)
				VALUES ($1, $2, 'anilist', $3)
				RETURNING id
			`, uname, "https://example.com/avatar.png", role).Scan(&uid)
			if err != nil {
				env.close()
				t.Fatalf("insert user %s: %v", key, err)
			}
			_, err = pool.Exec(ctx, `
				INSERT INTO user_providers (user_id, provider, provider_user_id, provider_username, is_primary)
				VALUES ($1, 'anilist', $2, $3, TRUE)
			`, uid, strconv.Itoa(idx), uname)
			if err != nil {
				env.close()
				t.Fatalf("insert primary provider %s: %v", key, err)
			}
			if _, err := pool.Exec(ctx, `
				INSERT INTO discord_links (discord_user_id, user_id, discord_username, discord_avatar)
				VALUES ($1, $2, $3, 'https://example.com/d.png')
			`, discID, uid, uname+"_disc"); err != nil {
				env.close()
				t.Fatalf("link discord %s: %v", key, err)
			}
			tok, ref, snum := env.mintSessionFor(uid, defaultClient.ID)
			env.usersByKey[key] = &seededUser{
				ID: uid, Username: uname, Role: role, DiscordID: discID,
				JWT: tok, Refresh: ref, Session: snum,
			}
		}
	}

	user1 := env.usersByKey["user_1"]
	appOwner1 := env.usersByKey["app_owner_1"]
	appOwner2 := env.usersByKey["app_owner_2"]

	if _, err := pool.Exec(ctx, `
		INSERT INTO user_providers (user_id, provider, provider_user_id, provider_username, is_primary)
		VALUES ($1, 'mal', '888001', 'user1_mal', FALSE)
	`, user1.ID); err != nil {
		env.close()
		t.Fatalf("insert secondary MAL: %v", err)
	}

	if _, err := pool.Exec(ctx, `
		INSERT INTO customizations_catalog (id, type, title, category, url, points_required, is_active, display_order) VALUES
		('dec_free_1', 'decoration', 'Cherry Halo', 'Seasonal', 'https://cdn.example.com/dec1.png', 0, TRUE, 1),
		('ban_paid_1', 'banner', 'Neon City', 'Cyber', 'https://cdn.example.com/ban1.png', 50, TRUE, 2),
		('np_free_1', 'nameplate', 'Ocean Wave', 'Nature', 'https://cdn.example.com/np1.png', 0, TRUE, 3),
		('eff_free_1', 'effect', 'Sakura Petals', 'Motion', 'https://cdn.example.com/eff1.webm', 0, TRUE, 4)
	`); err != nil {
		env.close()
		t.Fatalf("seed customizations: %v", err)
	}

	appA, err := db.CreateAppByAdmin(ctx, pool, db.CreateAppParams{
		OwnerUserID: &appOwner1.ID, Name: "Alpha App", Slug: "alpha-app",
		Platform: "android", APIToken: env.appAToken, RateLimitRPM: 500,
	})
	if err != nil {
		env.close()
		t.Fatalf("create appA: %v", err)
	}
	appB, err := db.CreateAppByAdmin(ctx, pool, db.CreateAppParams{
		OwnerUserID: &appOwner2.ID, Name: "Beta App", Slug: "beta-app",
		Platform: "web", APIToken: env.appBToken, RateLimitRPM: 500,
	})
	if err != nil {
		env.close()
		t.Fatalf("create appB: %v", err)
	}
	env.appA = appA
	env.appB = appB
	if _, err := db.SaveDiscordGuildAppSetup(ctx, pool, "999001", "Test Guild", &appA.ID, "777001", "777002", "777003", "777004"); err != nil {
		env.close()
		t.Fatalf("SaveDiscordGuildAppSetup: %v", err)
	}
	return env
}

func TestE2E_AllRolesFeaturesAndSecurity(t *testing.T) {
	env := newE2EEnv(t)
	defer env.close()

	_ = env.ctx
	pool := env.pool
	srv := env.srv
	jwtSecret := env.jwtSecret
	defaultClient := env.defaultClient
	defaultAPIToken := env.defaultAPIToken
	discordPriv := env.discordPriv
	usersByKey := env.usersByKey
	appA := env.appA
	appB := env.appB
	appAToken := env.appAToken
	appBToken := env.appBToken
	doReq := env.doReq
	mintSessionFor := env.mintSessionFor

	user1 := usersByKey["user_1"]
	user2 := usersByKey["user_2"]
	appOwner1 := usersByKey["app_owner_1"]
	appOwner2 := usersByKey["app_owner_2"]
	mod1 := usersByKey["moderator_1"]
	admin1 := usersByKey["admin_1"]
	super1 := usersByKey["super_admin_1"]
	owner1 := usersByKey["owner_1"]
	_ = pool

	// 2. Verify Health & OpenAPI Spec
	if code, _ := doReq("GET", "/health", "", "", nil); code != 200 {
		t.Fatalf("health expected 200, got %d", code)
	}
	if code, body := doReq("GET", "/openapi.json", "", "", nil); code != 200 || !json.Valid(body) {
		t.Fatalf("openapi.json invalid status=%d", code)
	}

	// 3. Verify Auth & Direct JWTs across ALL 12 users (every role)
	for key, su := range usersByKey {
		code, body := doReq("GET", "/v1/auth/me", su.JWT, defaultAPIToken, nil)
		if code != 200 {
			t.Fatalf("%s /v1/auth/me expected 200, got %d: %s", key, code, string(body))
		}
		var meResp struct {
			Success bool           `json:"success"`
			User    db.UserProfile `json:"user"`
		}
		if err := json.Unmarshal(body, &meResp); err != nil {
			t.Fatalf("%s unmarshal me: %v", key, err)
		}
		if !meResp.Success || meResp.User.ID != su.ID {
			t.Fatalf("%s profile mismatch: %+v", key, meResp)
		}
		if meResp.User.RoleFlags != db.ResolveRoleFlags(su.Role) {
			t.Fatalf("%s role flags mismatch: got %+v expected %+v", key, meResp.User.RoleFlags, db.ResolveRoleFlags(su.Role))
		}
	}

	// Verify Unlink primary (anilist) fails 400 while secondary (mal) succeeds 200
	if code, _ := doReq("DELETE", "/v1/auth/link/anilist", user1.JWT, defaultAPIToken, nil); code != 400 {
		t.Fatalf("expected 400 unlinking primary tracker, got %d", code)
	}
	if code, _ := doReq("DELETE", "/v1/auth/link/mal", user1.JWT, defaultAPIToken, nil); code != 200 {
		t.Fatalf("expected 200 unlinking secondary tracker, got %d", code)
	}
	// Verify Discord unlink + re-link
	if code, _ := doReq("DELETE", "/v1/auth/link/discord", user1.JWT, defaultAPIToken, nil); code != 200 {
		t.Fatalf("unlink discord expected 200, got %d", code)
	}
	if code, _ := doReq("POST", "/v1/auth/link/discord", user1.JWT, defaultAPIToken, map[string]any{
		"discord_user_id": user1.DiscordID,
		"username":        user1.Username + "_disc",
	}); code != 200 {
		t.Fatalf("relink discord expected 200, got %d", code)
	}

	// 4. Security: Forged JWT, Wrong Secret, Expired JWT, Client Replay
	badSigJWT := user1.JWT[:len(user1.JWT)-4] + "xxxx"
	if code, _ := doReq("GET", "/v1/auth/me", badSigJWT, defaultAPIToken, nil); code != 401 {
		t.Fatalf("tampered JWT must be rejected 401, got %d", code)
	}
	wrongSecretTok, _ := auth.SignJWT([]byte("wrong-secret-key-wrong-secret-key"), auth.Claims{
		UserID: owner1.ID, ClientID: defaultClient.ID, SessionNum: owner1.Session, ExpiresAt: time.Now().Add(time.Hour).Unix(),
	})
	if code, _ := doReq("GET", "/v1/auth/me", wrongSecretTok, defaultAPIToken, nil); code != 401 {
		t.Fatalf("wrong-secret JWT must be rejected 401, got %d", code)
	}
	expiredTok, _ := auth.SignJWT(jwtSecret, auth.Claims{
		UserID: user1.ID, ClientID: defaultClient.ID, SessionNum: user1.Session, ExpiresAt: time.Now().Add(-time.Minute).Unix(),
	})
	if code, _ := doReq("GET", "/v1/auth/me", expiredTok, defaultAPIToken, nil); code != 401 {
		t.Fatalf("expired JWT must be rejected 401, got %d", code)
	}
	// Cross-client JWT replay prevention
	if code, _ := doReq("GET", "/v1/auth/me", user1.JWT, appAToken, nil); code != 401 {
		t.Fatalf("cross-client JWT replay must be rejected 401, got %d", code)
	}

	// 5. Functional Flow: Comments, Replies, Edits, Votes, Reports, Moderation, Search, Filters
	code, cRaw := doReq("POST", "/v1/comments", user1.JWT, defaultAPIToken, map[string]any{
		"tracker":  "anilist",
		"media_id": "21",
		"content":  "One Piece is peak!",
		"labels":   []string{"discussion"},
	})
	if code != 201 {
		t.Fatalf("create comment expected 201, got %d: %s", code, string(cRaw))
	}
	var cResp struct {
		Comment db.Comment `json:"comment"`
	}
	_ = json.Unmarshal(cRaw, &cResp)
	commentID := cResp.Comment.ID

	// Reply by user2
	code, rRaw := doReq("POST", "/v1/comments", user2.JWT, defaultAPIToken, map[string]any{
		"tracker":   "anilist",
		"media_id":  "21",
		"parent_id": commentID,
		"content":   "Totally agree @"+user1.Username,
	})
	if code != 201 {
		t.Fatalf("create reply expected 201, got %d: %s", code, string(rRaw))
	}
	var rResp struct {
		Comment db.Comment `json:"comment"`
	}
	_ = json.Unmarshal(rRaw, &rResp)
	replyID := rResp.Comment.ID

	// Edit comment + verify edit history
	if code, _ := doReq("PATCH", fmt.Sprintf("/v1/comments/%d", commentID), user1.JWT, defaultAPIToken, map[string]any{
		"content": "One Piece is absolute peak!",
	}); code != 200 {
		t.Fatalf("edit own comment failed: %d", code)
	}
	// Security: user2 CANNOT edit/delete user1's comment
	if code, _ := doReq("PATCH", fmt.Sprintf("/v1/comments/%d", commentID), user2.JWT, defaultAPIToken, map[string]any{
		"content": "hacked",
	}); code != 403 {
		t.Fatalf("other user edit must fail 403, got %d", code)
	}
	if code, _ := doReq("DELETE", fmt.Sprintf("/v1/comments/%d", commentID), user2.JWT, defaultAPIToken, nil); code != 403 {
		t.Fatalf("other user delete must fail 403, got %d", code)
	}

	// Vote
	if code, _ := doReq("PUT", fmt.Sprintf("/v1/comments/%d/vote", commentID), user2.JWT, defaultAPIToken, map[string]any{
		"vote": "upvote",
	}); code != 200 {
		t.Fatalf("vote failed: %d", code)
	}

	// Report: self-report forbidden, user2 report succeeds
	if code, _ := doReq("POST", fmt.Sprintf("/v1/comments/%d/report", commentID), user1.JWT, defaultAPIToken, map[string]any{
		"reason": "spam",
	}); code != 403 {
		t.Fatalf("self-report must fail 403, got %d", code)
	}
	code, repRaw := doReq("POST", fmt.Sprintf("/v1/comments/%d/report", commentID), user2.JWT, defaultAPIToken, map[string]any{
		"reason": "spoiler", "notes": "check this",
	})
	if code != 201 {
		t.Fatalf("report create expected 201, got %d: %s", code, string(repRaw))
	}
	var repCreated struct {
		Report struct {
			ID int64 `json:"id"`
		} `json:"report"`
	}
	_ = json.Unmarshal(repRaw, &repCreated)

	// Moderation: Pin / Lock / Resolve Report / Delete Reply
	if code, _ := doReq("POST", fmt.Sprintf("/v1/comments/%d/pin", commentID), mod1.JWT, defaultAPIToken, map[string]any{"reason": "good"}); code != 200 {
		t.Fatalf("pin expected 200, got %d", code)
	}
	if code, _ := doReq("POST", fmt.Sprintf("/v1/comments/%d/lock", commentID), mod1.JWT, defaultAPIToken, map[string]any{"reason": "locked"}); code != 200 {
		t.Fatalf("lock expected 200, got %d", code)
	}
	if code, body := doReq("POST", fmt.Sprintf("/v1/reports/%d/resolve", repCreated.Report.ID), mod1.JWT, defaultAPIToken, map[string]any{
		"resolution": "dismissed", "review_notes": "looks fine",
	}); code != 200 {
		t.Fatalf("resolve report expected 200, got %d: %s", code, string(body))
	}
	if code, _ := doReq("DELETE", fmt.Sprintf("/v1/comments/%d/lock", commentID), mod1.JWT, defaultAPIToken, map[string]any{"reason": "reopened"}); code != 200 {
		t.Fatalf("unlock expected 200, got %d", code)
	}

	// Mod soft-deletes replyID -> verify guest /v1/users/{id}/comments?include_deleted=true hides it!
	if code, _ := doReq("DELETE", fmt.Sprintf("/v1/comments/%d", replyID), mod1.JWT, defaultAPIToken, map[string]any{"reason": "cleanup"}); code != 200 {
		t.Fatalf("mod delete reply expected 200, got %d", code)
	}
	_, guestUserComments := doReq("GET", fmt.Sprintf("/v1/users/%d/comments?include_deleted=true", user2.ID), "", defaultAPIToken, nil)
	if strings.Contains(string(guestUserComments), "Totally agree") {
		t.Fatalf("LEAK: unauthenticated /v1/users/{id}/comments?include_deleted=true leaked deleted comment!")
	}

	// Verify /v1/moderation/comments search & deleted filters work
	_, modCommRaw := doReq("GET", "/v1/moderation/comments?search=peak&deleted=false", mod1.JWT, defaultAPIToken, nil)
	if !strings.Contains(string(modCommRaw), "absolute peak") {
		t.Fatalf("moderation comments search did not return matching comment: %s", string(modCommRaw))
	}

	// 6. Customizations (Unlock + Equip + Unequip "" + Batch) & Points (Claim + Adjust + Leaderboard)
	if code, _ := doReq("POST", "/v1/customizations/dec_free_1/unlock", user1.JWT, defaultAPIToken, nil); code != 200 {
		t.Fatalf("unlock free decoration failed: %d", code)
	}
	// Insufficient points for 50pt banner (user1 has ~15-25 pts right now)
	if code, _ := doReq("POST", "/v1/customizations/ban_paid_1/unlock", user1.JWT, defaultAPIToken, nil); code != 400 {
		t.Fatalf("expected 400 insufficient points for paid banner, got %d", code)
	}
	// Admin adjusts +100 pts -> now unlock succeeds!
	if code, _ := doReq("POST", fmt.Sprintf("/v1/users/%d/points/adjust", user1.ID), admin1.JWT, defaultAPIToken, map[string]any{
		"points": 100, "reason": "reward",
	}); code != 200 {
		t.Fatalf("adjust points failed: %d", code)
	}
	if code, _ := doReq("POST", "/v1/customizations/ban_paid_1/unlock", user1.JWT, defaultAPIToken, nil); code != 200 {
		t.Fatalf("unlock paid banner after adjust failed: %d", code)
	}
	// Equip & Unequip ("")
	if code, _ := doReq("PATCH", "/v1/users/me/customizations", user1.JWT, defaultAPIToken, map[string]any{
		"avatar_decoration": "https://cdn.example.com/dec1.png",
		"banner_theme":      "https://cdn.example.com/ban1.png",
	}); code != 200 {
		t.Fatalf("equip customization failed: %d", code)
	}
	code, clearRaw := doReq("PATCH", "/v1/users/me/customizations", user1.JWT, defaultAPIToken, map[string]any{
		"avatar_decoration": "",
	})
	if code != 200 || strings.Contains(string(clearRaw), "dec1.png") {
		t.Fatalf("expected empty string to clear avatar_decoration, got code=%d body=%s", code, string(clearRaw))
	}
	// Points Claim + idempotency check
	if code, _ := doReq("POST", "/v1/points/claim", user1.JWT, defaultAPIToken, map[string]any{"ref_id": "ad_1", "mode": "earn", "points": 10}); code != 200 {
		t.Fatalf("claim points failed: %d", code)
	}
	if code, _ := doReq("POST", "/v1/points/claim", user1.JWT, defaultAPIToken, map[string]any{"ref_id": "ad_1", "mode": "earn", "points": 10}); code != 400 {
		t.Fatalf("duplicate claim ref_id must fail 400, got %d", code)
	}
	if code, _ := doReq("GET", "/v1/points/leaderboard", "", defaultAPIToken, nil); code != 200 {
		t.Fatalf("leaderboard failed: %d", code)
	}

	// 7. Notifications & Preferences
	// Wait briefly for async notification dispatch from reply/vote/mod actions
	time.Sleep(300 * time.Millisecond)
	code, notifRaw := doReq("GET", "/v1/notifications", user1.JWT, defaultAPIToken, nil)
	if code != 200 || !strings.Contains(string(notifRaw), "available_types") {
		t.Fatalf("notifications list failed: %d %s", code, string(notifRaw))
	}
	if code, _ := doReq("GET", "/v1/notifications/preferences", user1.JWT, defaultAPIToken, nil); code != 200 {
		t.Fatalf("notifications prefs failed: %d", code)
	}
	if code, _ := doReq("PATCH", "/v1/notifications/preferences", user1.JWT, defaultAPIToken, map[string]any{"notify_on_vote": 0}); code != 200 {
		t.Fatalf("update notification prefs failed: %d", code)
	}

	// 8. Announcements & App Isolation Security
	// appOwner1 creates app-scoped announcement using appAToken (need session minted for appA client!)
	appOwner1AppAJWT, _, _ := mintSessionFor(appOwner1.ID, appA.ID)
	appOwner2AppBJWT, _, _ := mintSessionFor(appOwner2.ID, appB.ID)

	code, annRaw := doReq("POST", "/v1/announcements", appOwner1AppAJWT, appAToken, map[string]any{
		"title": "Alpha 1.0", "short_description": "Release", "full_content": "Details", "category": "release", "publish": 1,
	})
	if code != 201 {
		t.Fatalf("app announcement create failed: %d %s", code, string(annRaw))
	}
	var annResp struct {
		Announcement db.Announcement `json:"announcement"`
	}
	_ = json.Unmarshal(annRaw, &annResp)

	// Security: appOwner2 CANNOT delete or read analytics on appOwner1's announcement, nor create global announcements!
	if code, _ := doReq("DELETE", fmt.Sprintf("/v1/announcements/%d", annResp.Announcement.ID), appOwner2AppBJWT, appBToken, nil); code != 403 {
		t.Fatalf("appOwner2 must not delete appOwner1 announcement, got %d", code)
	}
	if code, _ := doReq("POST", "/v1/announcements", appOwner1AppAJWT, appAToken, map[string]any{
		"global": 1, "title": "Rogue Global", "short_description": "X", "full_content": "Y",
	}); code != 403 {
		t.Fatalf("appOwner must not create global announcement, got %d", code)
	}
	// Owner creates + publishes global announcement
	if code, _ := doReq("POST", "/v1/announcements", owner1.JWT, defaultAPIToken, map[string]any{
		"global": 1, "title": "Portal Update", "short_description": "Live", "full_content": "Full body", "publish": 1,
	}); code != 201 {
		t.Fatalf("owner global announcement failed: %d", code)
	}

	// 9. Developer Token Isolation & Ops Security Checks
	// appOwner2's /v1/developer/apps must NOT leak appA's token
	code, dev2Apps := doReq("GET", "/v1/developer/apps", appOwner2.JWT, defaultAPIToken, nil)
	if code != 200 || strings.Contains(string(dev2Apps), appAToken) || !strings.Contains(string(dev2Apps), appBToken) {
		t.Fatalf("developer token leak/isolation failure: %s", string(dev2Apps))
	}
	if code, _ := doReq("PATCH", fmt.Sprintf("/v1/developer/apps/%d", appA.ID), appOwner2.JWT, defaultAPIToken, map[string]any{"name": "Hijacked"}); code != 403 {
		t.Fatalf("appOwner2 editing appA must fail 403, got %d", code)
	}
	if code, _ := doReq("POST", fmt.Sprintf("/v1/developer/apps/%d/rotate-token", appA.ID), appOwner2.JWT, defaultAPIToken, nil); code != 403 {
		t.Fatalf("appOwner2 rotating appA token must fail 403, got %d", code)
	}

	// Security: Admin CANNOT modify/rotate system client (commentum-portal) or owner-owned app!
	if code, _ := doReq("POST", fmt.Sprintf("/v1/ops/apps/%d/rotate-token", defaultClient.ID), admin1.JWT, defaultAPIToken, nil); code != 403 {
		t.Fatalf("admin rotating default system client token must fail 403, got %d", code)
	}
	// SuperAdmin CAN modify ops settings; Admin CANNOT!
	if code, _ := doReq("GET", "/v1/ops/settings", admin1.JWT, defaultAPIToken, nil); code != 403 {
		t.Fatalf("admin reading /v1/ops/settings must fail 403, got %d", code)
	}
	if code, _ := doReq("GET", "/v1/ops/settings", super1.JWT, defaultAPIToken, nil); code != 200 {
		t.Fatalf("super_admin reading /v1/ops/settings expected 200, got %d", code)
	}
	// Verify CSV backup authorized by super_admin Bearer AND X-Backup-Token, rejected without
	if code, _ := doReq("GET", "/v1/ops/backup/comments", admin1.JWT, "", nil); code != 401 {
		t.Fatalf("admin CSV backup must fail 401, got %d", code)
	}
	if code, csvRaw := doReq("GET", "/v1/ops/backup/comments", super1.JWT, "", nil); code != 200 || !strings.Contains(string(csvRaw), "media_id,user_id") {
		t.Fatalf("super_admin CSV backup failed: %d", code)
	}

	// 10. RBAC & Hierarchy + Leak Audit across Public Endpoints
	for _, nonStaff := range []*seededUser{user1, appOwner1} {
		for _, ep := range []struct{ m, p string }{
			{"GET", "/v1/reports"},
			{"GET", "/v1/moderation/comments"},
			{"GET", "/v1/moderation/logs"},
			{"GET", "/v1/users"},
			{"GET", "/v1/ops/requests"},
			{"GET", "/v1/ops/apps"},
		} {
			if code, _ := doReq(ep.m, ep.p, nonStaff.JWT, defaultAPIToken, nil); code != 403 {
				t.Fatalf("RBAC BREACH: role=%s hit %s %s got %d", nonStaff.Role, ep.m, ep.p, code)
			}
		}
	}
	// Moderator hierarchy checks
	if code, _ := doReq("POST", fmt.Sprintf("/v1/users/%d/warn", admin1.ID), mod1.JWT, defaultAPIToken, map[string]any{"reason": "test"}); code != 403 {
		t.Fatalf("mod warning admin must fail 403, got %d", code)
	}
	if code, _ := doReq("POST", fmt.Sprintf("/v1/users/%d/ban", user2.ID), mod1.JWT, defaultAPIToken, map[string]any{"reason": "test"}); code != 403 {
		t.Fatalf("mod calling ban must fail 403, got %d", code)
	}
	// Admin hierarchy checks: cannot assign super_admin/owner or ban owner
	if code, _ := doReq("PATCH", fmt.Sprintf("/v1/users/%d/role", user2.ID), admin1.JWT, defaultAPIToken, map[string]any{"role": "super_admin"}); code != 403 {
		t.Fatalf("admin promoting to super_admin must fail 403, got %d", code)
	}
	if code, _ := doReq("PATCH", fmt.Sprintf("/v1/users/%d/role", user2.ID), admin1.JWT, defaultAPIToken, map[string]any{"role": "owner"}); code != 400 {
		t.Fatalf("promoting to owner must fail 400, got %d", code)
	}
	if code, _ := doReq("POST", fmt.Sprintf("/v1/users/%d/ban", owner1.ID), admin1.JWT, defaultAPIToken, map[string]any{"reason": "coupe"}); code != 403 {
		t.Fatalf("admin banning owner must fail 403, got %d", code)
	}

	// Ban user2 -> verify banned enforcement across ALL mutating endpoints + session revocation!
	if code, _ := doReq("POST", fmt.Sprintf("/v1/users/%d/ban", user2.ID), admin1.JWT, defaultAPIToken, map[string]any{"reason": "banned test"}); code != 200 {
		t.Fatalf("admin ban user2 expected 200, got %d", code)
	}
	// Because BanUser revokes sessions, existing JWT should now return 401
	if code, _ := doReq("GET", "/v1/auth/me", user2.JWT, defaultAPIToken, nil); code != 401 {
		t.Fatalf("banned user's revoked session must fail 401, got %d", code)
	}
	// Even with a fresh un-sessioned JWT, mutating endpoints MUST reject 403!
	bannedToken, _ := auth.SignJWT(jwtSecret, auth.Claims{UserID: user2.ID, ClientID: defaultClient.ID, ExpiresAt: time.Now().Add(time.Hour).Unix()})
	for _, ep := range []struct {
		m, p string
		body any
	}{
		{"POST", "/v1/comments", map[string]any{"tracker": "anilist", "media_id": "21", "content": "hi"}},
		{"PATCH", "/v1/users/me/customizations", map[string]any{"banner_theme": "x"}},
		{"DELETE", "/v1/auth/link/discord", nil},
		{"POST", "/v1/requests/role", map[string]any{"requested_role": "moderator", "reason": "x"}},
	} {
		if code, _ := doReq(ep.m, ep.p, bannedToken, defaultAPIToken, ep.body); code != 403 {
			t.Fatalf("banned user must be rejected 403 on %s %s, got %d", ep.m, ep.p, code)
		}
	}
	// Security: Admin CANNOT unban someone banned higher, and Moderator CANNOT unban!
	if code, _ := doReq("DELETE", fmt.Sprintf("/v1/users/%d/ban", user2.ID), mod1.JWT, defaultAPIToken, nil); code != 403 {
		t.Fatalf("mod calling unban must fail 403, got %d", code)
	}
	if code, _ := doReq("DELETE", fmt.Sprintf("/v1/users/%d/ban", user2.ID), admin1.JWT, defaultAPIToken, nil); code != 200 {
		t.Fatalf("admin unban user2 expected 200, got %d", code)
	}

	// Verify Public /v1/users/{id}, /v1/users/search, and /v1/media/{tracker}/{id}/comments DO NOT leak sensitive fields!
	for _, pubPath := range []string{
		fmt.Sprintf("/v1/users/%d", user2.ID),
		"/v1/users/search?q=test_",
		"/v1/media/anilist/21/comments",
	} {
		code, raw := doReq("GET", pubPath, "", defaultAPIToken, nil)
		if code != 200 {
			t.Fatalf("public %s expected 200, got %d", pubPath, code)
		}
		s := string(raw)
		for _, secretKey := range []string{`"api_token"`, `"secret_hash"`, `"banned_reason"`, `"muted_reason"`, `"media_id":`, `"client_id":`, `"role":`} {
			if strings.Contains(s, secretKey) {
				t.Fatalf("PUBLIC LEAK on %s: contains %s in %s", pubPath, secretKey, s)
			}
		}
	}

	// 11. Access Requests Workflow (Submit App & Role + Approve + Reject)
	code, reqAppRaw := doReq("POST", "/v1/requests/app", user1.JWT, defaultAPIToken, map[string]any{
		"name": "Gamma Reader", "platform": "web", "reason": "E2E test client",
	})
	if code != 201 {
		t.Fatalf("submit app request failed: %d %s", code, string(reqAppRaw))
	}
	var reqAppResp struct {
		Request db.AccessRequest `json:"request"`
	}
	_ = json.Unmarshal(reqAppRaw, &reqAppResp)
	code, appApproveRaw := doReq("POST", fmt.Sprintf("/v1/ops/requests/%d/approve", reqAppResp.Request.ID), admin1.JWT, defaultAPIToken, map[string]any{
		"notes": "looks good",
	})
	if code != 200 || !strings.Contains(string(appApproveRaw), "api_token") {
		t.Fatalf("approve app request failed: %d %s", code, string(appApproveRaw))
	}

	// 12. Discord Interactions End-to-End (Ed25519 signature + PING + Autocomplete + All Slash Commands!)
	callDiscord := func(payload any) (int, map[string]any) {
		raw, _ := json.Marshal(payload)
		ts := strconv.FormatInt(time.Now().Unix(), 10)
		msg := append([]byte(ts), raw...)
		sig := hex.EncodeToString(ed25519.Sign(discordPriv, msg))

		req, _ := http.NewRequest("POST", srv.URL+"/v1/discord/interactions", bytes.NewReader(raw))
		req.Header.Set("Content-Type", "application/json")
		req.Header.Set("X-Signature-Ed25519", sig)
		req.Header.Set("X-Signature-Timestamp", ts)
		resp, err := http.DefaultClient.Do(req)
		if err != nil {
			t.Fatalf("discord post error: %v", err)
		}
		defer resp.Body.Close()
		b, _ := io.ReadAll(resp.Body)
		var out map[string]any
		_ = json.Unmarshal(b, &out)
		return resp.StatusCode, out
	}

	// Invalid signature -> 401
	badReq, _ := http.NewRequest("POST", srv.URL+"/v1/discord/interactions", strings.NewReader(`{"type":1}`))
	badReq.Header.Set("X-Signature-Ed25519", "deadbeef")
	badReq.Header.Set("X-Signature-Timestamp", "123")
	if bResp, _ := http.DefaultClient.Do(badReq); bResp.StatusCode != 401 {
		t.Fatalf("invalid discord signature expected 401, got %d", bResp.StatusCode)
	}

	// Type 1 PING
	if code, out := callDiscord(map[string]any{"type": 1}); code != 200 || out["type"] != float64(1) {
		t.Fatalf("discord PING failed: %d %+v", code, out)
	}
	// Type 4 Autocomplete
	if code, out := callDiscord(map[string]any{
		"type": 4,
		"data": map[string]any{
			"name":    "user",
			"options": []any{map[string]any{"name": "user_id", "type": 4, "value": "test_owner", "focused": true}},
		},
	}); code != 200 || out["type"] != float64(8) {
		t.Fatalf("discord autocomplete failed: %d %+v", code, out)
	}

	// Test slash commands across roles (public, user, dev, mod, admin, super_admin)
	slashCmd := func(name string, actorDiscordID string, options ...map[string]any) map[string]any {
		code, out := callDiscord(map[string]any{
			"type":     2,
			"guild_id": "999001",
			"member": map[string]any{
				"roles":       []string{},
				"permissions": "0",
				"user":        map[string]any{"id": actorDiscordID, "username": "tester"},
			},
			"data": map[string]any{
				"name":    name,
				"options": options,
			},
		})
		if code != 200 {
			t.Fatalf("discord /%s HTTP %d", name, code)
		}
		return out
	}

	for _, cmdName := range []string{"help", "stats", "leaderboard", "announcements", "customizations"} {
		out := slashCmd(cmdName, user1.DiscordID)
		if out["type"] != float64(4) {
			t.Fatalf("discord /%s bad response: %+v", cmdName, out)
		}
	}
	slashCmd("user", user1.DiscordID, map[string]any{"name": "user_id", "value": user1.ID})
	slashCmd("comment", user1.DiscordID, map[string]any{"name": "comment_id", "value": commentID})
	slashCmd("mypoints", user1.DiscordID)
	slashCmd("points_check", user1.DiscordID, map[string]any{"name": "user_id", "value": user1.ID})
	slashCmd("myapp", appOwner1.DiscordID, map[string]any{"name": "rotate_token", "value": false})
	slashCmd("queue", mod1.DiscordID)
	slashCmd("search_comments", mod1.DiscordID, map[string]any{"name": "query", "value": "peak"})
	slashCmd("modlog", mod1.DiscordID, map[string]any{"name": "user_id", "value": user2.ID})
	slashCmd("audit", mod1.DiscordID, map[string]any{"name": "limit", "value": 5})
	slashCmd("bans", mod1.DiscordID, map[string]any{"name": "type", "value": "banned"})
	slashCmd("sync_status", mod1.DiscordID)
	slashCmd("requests", admin1.DiscordID)
	slashCmd("purge", admin1.DiscordID, map[string]any{"name": "user_id", "value": user2.ID}, map[string]any{"name": "reason", "value": "dry-run"}, map[string]any{"name": "confirm", "value": false})
	slashCmd("notifications", super1.DiscordID, map[string]any{"name": "action", "value": "status"})
	slashCmd("sysconfig", super1.DiscordID, map[string]any{"name": "action", "value": "view"})
}

func TestE2E_RemainingEndpoints(t *testing.T) {
	env := newE2EEnv(t)
	defer env.close()

	doReq := env.doReq
	tok := env.defaultAPIToken
	user1 := env.usersByKey["user_1"]
	user2 := env.usersByKey["user_2"]
	appOwner1 := env.usersByKey["app_owner_1"]
	appOwner2 := env.usersByKey["app_owner_2"]
	mod1 := env.usersByKey["moderator_1"]
	admin1 := env.usersByKey["admin_1"]
	super1 := env.usersByKey["super_admin_1"]

	// 1. Media Mappings & Cross-Tracker Resolve
	if code, body := doReq("POST", "/v1/ops/media-mappings", admin1.JWT, tok, map[string]any{
		"mappings": []map[string]any{
			{"canonical_key": "anime:21", "tracker": "anilist", "external_id": "21"},
			{"canonical_key": "anime:21", "tracker": "mal", "external_id": "21"},
			{"canonical_key": "anime:21", "tracker": "simkl", "external_id": "555"},
		},
	}); code != 200 {
		t.Fatalf("upsert media mappings expected 200, got %d: %s", code, string(body))
	}
	if code, body := doReq("GET", "/v1/media/simkl/555/resolve", "", tok, nil); code != 200 || !strings.Contains(string(body), `"anilist":"21"`) {
		t.Fatalf("media resolve expected anilist:21, got %d: %s", code, string(body))
	}

	// 2. Comments: Edits history, Replies pagination, Translate, Unpin, Downvote & Remove
	_, rootRaw := doReq("POST", "/v1/comments", user1.JWT, tok, map[string]any{
		"tracker": "anilist", "media_id": "21", "content": "Initial comment text",
	})
	var rootResp struct {
		Comment db.Comment `json:"comment"`
	}
	_ = json.Unmarshal(rootRaw, &rootResp)
	rootID := rootResp.Comment.ID

	// Edit twice -> check /edits
	doReq("PATCH", fmt.Sprintf("/v1/comments/%d", rootID), user1.JWT, tok, map[string]any{"content": "Second version text"})
	doReq("PATCH", fmt.Sprintf("/v1/comments/%d", rootID), user1.JWT, tok, map[string]any{"content": "Third version text"})
	if code, body := doReq("GET", fmt.Sprintf("/v1/comments/%d/edits", rootID), "", tok, nil); code != 200 || !strings.Contains(string(body), "Initial comment text") || !strings.Contains(string(body), "Second version text") {
		t.Fatalf("GET /edits expected prior versions, got %d: %s", code, string(body))
	}

	// Create 2 replies -> check /replies
	doReq("POST", "/v1/comments", user2.JWT, tok, map[string]any{"tracker": "mal", "media_id": "21", "parent_id": rootID, "content": "Reply one"})
	doReq("POST", "/v1/comments", user1.JWT, tok, map[string]any{"tracker": "simkl", "media_id": "555", "parent_id": rootID, "content": "Reply two"})
	if code, body := doReq("GET", fmt.Sprintf("/v1/comments/%d/replies?sort=oldest&page=1&limit=10", rootID), "", tok, nil); code != 200 || !strings.Contains(string(body), "Reply one") || !strings.Contains(string(body), "Reply two") {
		t.Fatalf("GET /replies expected both cross-tracker replies, got %d: %s", code, string(body))
	}

	// Translate endpoint (non-English -> 200 or 503 if outbound translate blocked)
	if code, _ := doReq("POST", fmt.Sprintf("/v1/comments/%d/translate", rootID), user2.JWT, tok, map[string]any{"target_language": "es"}); code != 200 && code != 503 {
		t.Fatalf("POST /translate unexpected status %d", code)
	}

	// Pin + Unpin
	if code, _ := doReq("POST", fmt.Sprintf("/v1/comments/%d/pin", rootID), mod1.JWT, tok, map[string]any{"reason": "pin"}); code != 200 {
		t.Fatalf("pin expected 200, got %d", code)
	}
	if code, body := doReq("DELETE", fmt.Sprintf("/v1/comments/%d/pin", rootID), mod1.JWT, tok, map[string]any{"reason": "unpin"}); code != 200 || !strings.Contains(string(body), `"pinned":0`) {
		t.Fatalf("DELETE /pin expected pinned=0, got %d: %s", code, string(body))
	}

	// Downvote & Remove vote
	if code, body := doReq("PUT", fmt.Sprintf("/v1/comments/%d/vote", rootID), user2.JWT, tok, map[string]any{"vote": "downvote"}); code != 200 || !strings.Contains(string(body), `"vote_score":-1`) {
		t.Fatalf("downvote expected -1, got %d: %s", code, string(body))
	}
	if code, body := doReq("PUT", fmt.Sprintf("/v1/comments/%d/vote", rootID), user2.JWT, tok, map[string]any{"vote": "remove"}); code != 200 || !strings.Contains(string(body), `"vote_score":0`) {
		t.Fatalf("remove vote expected 0, got %d: %s", code, string(body))
	}

	// 3. Reports Queue + Moderation Logs + Users Directory + Warn/Unwarn + Mute/Unmute
	doReq("POST", fmt.Sprintf("/v1/comments/%d/report", rootID), user2.JWT, tok, map[string]any{"reason": "other", "notes": "queue test"})
	if code, body := doReq("GET", "/v1/reports?status=pending", mod1.JWT, tok, nil); code != 200 || !strings.Contains(string(body), "queue test") {
		t.Fatalf("GET /reports expected pending report, got %d: %s", code, string(body))
	}

	// Warn & Unwarn
	if code, body := doReq("POST", fmt.Sprintf("/v1/users/%d/warn", user2.ID), mod1.JWT, tok, map[string]any{"reason": "first warn"}); code != 200 || !strings.Contains(string(body), `"warnings_count":1`) {
		t.Fatalf("POST /warn expected warnings_count=1, got %d: %s", code, string(body))
	}
	if code, body := doReq("POST", fmt.Sprintf("/v1/users/%d/unwarn", user2.ID), mod1.JWT, tok, map[string]any{"reason": "clear warn"}); code != 200 || !strings.Contains(string(body), `"warnings_count":0`) {
		t.Fatalf("POST /unwarn expected warnings_count=0, got %d: %s", code, string(body))
	}

	// Mute -> blocked 403 -> Unmute -> allowed 201
	if code, body := doReq("POST", fmt.Sprintf("/v1/users/%d/mute", user2.ID), mod1.JWT, tok, map[string]any{"duration_hours": 12, "reason": "chill"}); code != 200 || !strings.Contains(string(body), `"muted":1`) {
		t.Fatalf("POST /mute expected muted=1, got %d: %s", code, string(body))
	}
	if code, body := doReq("GET", "/v1/users?q=test_user_2&role=user&muted=true", mod1.JWT, tok, nil); code != 200 || !strings.Contains(string(body), user2.Username) {
		t.Fatalf("GET /v1/users?muted=true expected user2, got %d: %s", code, string(body))
	}
	if code, _ := doReq("POST", "/v1/comments", user2.JWT, tok, map[string]any{"tracker": "anilist", "media_id": "21", "content": "muted post"}); code != 403 {
		t.Fatalf("muted user creating comment must fail 403, got %d", code)
	}
	if code, body := doReq("DELETE", fmt.Sprintf("/v1/users/%d/mute", user2.ID), mod1.JWT, tok, map[string]any{"reason": "done"}); code != 200 || !strings.Contains(string(body), `"muted":0`) {
		t.Fatalf("DELETE /mute expected muted=0, got %d: %s", code, string(body))
	}
	if code, _ := doReq("POST", "/v1/comments", user2.JWT, tok, map[string]any{"tracker": "anilist", "media_id": "21", "content": "unmuted post"}); code != 201 {
		t.Fatalf("unmuted user creating comment expected 201, got %d", code)
	}

	// Check moderation logs contains warn/unwarn/mute/unmute/pin/unpin
	if code, body := doReq("GET", fmt.Sprintf("/v1/moderation/logs?user_id=%d", user2.ID), mod1.JWT, tok, nil); code != 200 || !strings.Contains(string(body), `"action":"mute"`) {
		t.Fatalf("GET /v1/moderation/logs expected mute entry, got %d: %s", code, string(body))
	}

	// 4. Points Config/User/Refresh/Batch & Customizations Catalog/Batch
	if code, body := doReq("GET", "/v1/points/config", "", tok, nil); code != 200 || !strings.Contains(string(body), "per_comment") {
		t.Fatalf("GET /v1/points/config failed: %d: %s", code, string(body))
	}
	if code, body := doReq("POST", fmt.Sprintf("/v1/users/%d/points/refresh", user1.ID), mod1.JWT, tok, nil); code != 200 || !strings.Contains(string(body), "display_points") {
		t.Fatalf("POST /points/refresh failed: %d: %s", code, string(body))
	}
	if code, body := doReq("GET", fmt.Sprintf("/v1/users/%d/points", user1.ID), user1.JWT, tok, nil); code != 200 || !strings.Contains(string(body), "tier") {
		t.Fatalf("GET /users/{id}/points failed: %d: %s", code, string(body))
	}
	if code, body := doReq("POST", "/v1/users/points/batch", "", tok, map[string]any{"user_ids": []int64{user1.ID, user2.ID}}); code != 200 || !strings.Contains(string(body), "users") {
		t.Fatalf("POST /users/points/batch failed: %d: %s", code, string(body))
	}
	if code, body := doReq("GET", "/v1/customizations?type=decoration&category=Seasonal&search=Cherry", "", tok, nil); code != 200 || !strings.Contains(string(body), "Cherry Halo") {
		t.Fatalf("GET /v1/customizations filtered failed: %d: %s", code, string(body))
	}
	if code, body := doReq("POST", "/v1/users/customizations/batch", "", tok, map[string]any{"user_ids": []int64{user1.ID, user2.ID}}); code != 200 || !strings.Contains(string(body), "users") {
		t.Fatalf("POST /users/customizations/batch failed: %d: %s", code, string(body))
	}

	// 4b. Customization Watchlist (by type), Owned Library, Auto-remove on Unlock, & /auth/me IDs
	if code, body := doReq("POST", "/v1/customizations/ban_paid_1/watchlist", user1.JWT, tok, nil); code != 200 || !strings.Contains(string(body), `"watchlisted":true`) {
		t.Fatalf("POST /customizations/ban_paid_1/watchlist failed: %d: %s", code, string(body))
	}
	if code, body := doReq("POST", "/v1/customizations/dec_free_1/watchlist", user1.JWT, tok, nil); code != 200 || !strings.Contains(string(body), `"decoration"`) {
		t.Fatalf("POST /customizations/dec_free_1/watchlist failed: %d: %s", code, string(body))
	}
	if code, body := doReq("GET", "/v1/customizations/watchlist?type=banner", user1.JWT, tok, nil); code != 200 || !strings.Contains(string(body), "ban_paid_1") || strings.Contains(string(body), "dec_free_1") {
		t.Fatalf("GET /customizations/watchlist?type=banner mismatch: %d: %s", code, string(body))
	}
	if code, body := doReq("GET", "/v1/customizations/library", user1.JWT, tok, nil); code != 200 || !strings.Contains(string(body), "ban_paid_1") {
		t.Fatalf("GET /customizations/library failed: %d: %s", code, string(body))
	}
	if code, _ := doReq("DELETE", "/v1/customizations/dec_free_1/watchlist", user1.JWT, tok, nil); code != 200 {
		t.Fatalf("DELETE /customizations/dec_free_1/watchlist failed: %d", code)
	}
	// Unlocking a watchlisted item auto-removes it from watchlist and places it in owned
	_, _ = doReq("POST", fmt.Sprintf("/v1/users/%d/points/adjust", user1.ID), admin1.JWT, tok, map[string]any{"points": 100, "reason": "watchlist buy"})
	if code, _ := doReq("POST", "/v1/customizations/ban_paid_1/unlock", user1.JWT, tok, nil); code != 200 {
		t.Fatalf("unlock watchlisted ban_paid_1 failed: %d", code)
	}
	if code, body := doReq("GET", "/v1/customizations/watchlist", user1.JWT, tok, nil); code != 200 || strings.Contains(string(body), "ban_paid_1") {
		t.Fatalf("expected ban_paid_1 auto-removed from watchlist after unlock, got %d: %s", code, string(body))
	}
	if code, body := doReq("GET", "/v1/customizations/owned?type=banner", user1.JWT, tok, nil); code != 200 || !strings.Contains(string(body), "ban_paid_1") {
		t.Fatalf("expected ban_paid_1 in GET /customizations/owned?type=banner, got %d: %s", code, string(body))
	}
	if code, _ := doReq("POST", "/v1/customizations/ban_paid_1/watchlist", user1.JWT, tok, nil); code != 400 {
		t.Fatalf("expected 400 adding already unlocked item to watchlist, got %d", code)
	}
	if code, body := doReq("GET", "/v1/auth/me", user1.JWT, tok, nil); code != 200 || !strings.Contains(string(body), `"unlocked_customizations":["ban_paid_1"]`) {
		t.Fatalf("expected GET /auth/me to contain unlocked_customizations, got %d: %s", code, string(body))
	}

	// 5. Notifications Types, Unread, Mark Read, Mark All Read
	if code, body := doReq("GET", "/v1/notifications/types", "", tok, nil); code != 200 || !strings.Contains(string(body), "comment_reply") {
		t.Fatalf("GET /notifications/types failed: %d: %s", code, string(body))
	}
	time.Sleep(300 * time.Millisecond)
	if code, _ := doReq("GET", "/v1/notifications/unread", user1.JWT, tok, nil); code != 200 {
		t.Fatalf("GET /notifications/unread expected 200, got %d", code)
	}
	_, listNotifRaw := doReq("GET", "/v1/notifications", user1.JWT, tok, nil)
	var listNotif struct {
		Notifications []struct {
			ID int64 `json:"id"`
		} `json:"notifications"`
	}
	_ = json.Unmarshal(listNotifRaw, &listNotif)
	if len(listNotif.Notifications) > 0 {
		if code, _ := doReq("POST", fmt.Sprintf("/v1/notifications/%d/read", listNotif.Notifications[0].ID), user1.JWT, tok, nil); code != 200 {
			t.Fatalf("POST /notifications/{id}/read expected 200, got %d", code)
		}
	}
	if code, _ := doReq("POST", "/v1/notifications/read-all", user1.JWT, tok, nil); code != 200 {
		t.Fatalf("POST /notifications/read-all expected 200, got %d", code)
	}

	// 6. Announcements Full Lifecycle (Draft -> Patch -> Publish -> List -> Get -> View -> Read -> UnreadCount -> Analytics -> Archive)
	app1JWT, _, _ := env.mintSessionFor(appOwner1.ID, env.appA.ID)
	app2JWT, _, _ := env.mintSessionFor(appOwner2.ID, env.appB.ID)
	code, draftRaw := doReq("POST", "/v1/announcements", app1JWT, env.appAToken, map[string]any{
		"title": "Draft Notice", "short_description": "Soon", "full_content": "Body v1", "category": "update", "publish": 0,
	})
	if code != 201 {
		t.Fatalf("draft announcement create expected 201, got %d: %s", code, string(draftRaw))
	}
	var draftResp struct {
		Announcement db.Announcement `json:"announcement"`
	}
	_ = json.Unmarshal(draftRaw, &draftResp)
	annID := draftResp.Announcement.ID

	// Cross-app PATCH blocked
	if code, _ := doReq("PATCH", fmt.Sprintf("/v1/announcements/%d", annID), app2JWT, env.appBToken, map[string]any{"title": "Stolen"}); code != 403 {
		t.Fatalf("cross-app announcement PATCH must fail 403, got %d", code)
	}
	if code, _ := doReq("PATCH", fmt.Sprintf("/v1/announcements/%d", annID), app1JWT, env.appAToken, map[string]any{"title": "Updated Notice"}); code != 200 {
		t.Fatalf("PATCH announcement expected 200, got %d", code)
	}
	if code, _ := doReq("POST", fmt.Sprintf("/v1/announcements/%d/publish", annID), app1JWT, env.appAToken, nil); code != 200 {
		t.Fatalf("POST /publish expected 200, got %d", code)
	}
	user1AppAJWT, _, _ := env.mintSessionFor(user1.ID, env.appA.ID)
	if code, body := doReq("GET", "/v1/announcements?status=published&category=update", user1AppAJWT, env.appAToken, nil); code != 200 || !strings.Contains(string(body), "Updated Notice") {
		t.Fatalf("GET /announcements expected published update, got %d: %s", code, string(body))
	}
	if code, _ := doReq("GET", fmt.Sprintf("/v1/announcements/%d", annID), user1AppAJWT, env.appAToken, nil); code != 200 {
		t.Fatalf("GET /announcements/{id} expected 200, got %d", code)
	}
	if code, _ := doReq("GET", "/v1/announcements/unread-count", user1AppAJWT, env.appAToken, nil); code != 200 {
		t.Fatalf("GET /announcements/unread-count expected 200, got %d", code)
	}
	if code, _ := doReq("POST", fmt.Sprintf("/v1/announcements/%d/view", annID), user1AppAJWT, env.appAToken, nil); code != 200 {
		t.Fatalf("POST /announcements/{id}/view expected 200, got %d", code)
	}
	if code, _ := doReq("POST", fmt.Sprintf("/v1/announcements/%d/read", annID), user1AppAJWT, env.appAToken, nil); code != 200 {
		t.Fatalf("POST /announcements/{id}/read expected 200, got %d", code)
	}
	if code, body := doReq("GET", fmt.Sprintf("/v1/announcements/%d/analytics", annID), app1JWT, env.appAToken, nil); code != 200 || !strings.Contains(string(body), "read_count") {
		t.Fatalf("GET /announcements/{id}/analytics expected 200, got %d: %s", code, string(body))
	}
	if code, _ := doReq("POST", fmt.Sprintf("/v1/announcements/%d/archive", annID), app1JWT, env.appAToken, nil); code != 200 {
		t.Fatalf("POST /announcements/{id}/archive expected 200, got %d", code)
	}

	// 7. Auth OAuth URL, Refresh (with replay check), & Logout (with session revocation check)
	for _, prov := range []string{"anilist", "mal", "simkl", "discord"} {
		if code, body := doReq("GET", "/v1/oauth/"+prov+"/url", "", tok, nil); code != 200 || !strings.Contains(string(body), "auth_url") {
			t.Fatalf("GET /v1/oauth/%s/url expected 200 with auth_url, got %d: %s", prov, code, string(body))
		}
	}
	code, refRaw := doReq("POST", "/v1/auth/refresh", "", tok, map[string]any{"refresh_token": user2.Refresh})
	if code != 200 || !strings.Contains(string(refRaw), "access_token") {
		t.Fatalf("POST /v1/auth/refresh expected 200, got %d: %s", code, string(refRaw))
	}
	// Old refresh token replay must fail 401
	if code, _ := doReq("POST", "/v1/auth/refresh", "", tok, map[string]any{"refresh_token": user2.Refresh}); code != 401 {
		t.Fatalf("replaying rotated refresh_token must fail 401, got %d", code)
	}
	var refResp struct {
		AccessToken string `json:"access_token"`
	}
	_ = json.Unmarshal(refRaw, &refResp)
	if code, _ := doReq("POST", "/v1/auth/logout", refResp.AccessToken, tok, nil); code != 200 {
		t.Fatalf("POST /v1/auth/logout expected 200, got %d", code)
	}
	if code, _ := doReq("GET", "/v1/auth/me", refResp.AccessToken, tok, nil); code != 401 {
		t.Fatalf("logged-out JWT must fail 401, got %d", code)
	}

	// 8. Role Request + Me + Admin List + Reject, plus Ops Stats, Apps CRUD, Discord Config, & Settings Patch
	code, roleReqRaw := doReq("POST", "/v1/requests/role", user1.JWT, tok, map[string]any{
		"requested_role": "moderator", "reason": "Help out", "experience": "2 years",
	})
	if code != 201 {
		t.Fatalf("POST /v1/requests/role expected 201, got %d: %s", code, string(roleReqRaw))
	}
	var roleReqResp struct {
		Request db.AccessRequest `json:"request"`
	}
	_ = json.Unmarshal(roleReqRaw, &roleReqResp)
	if code, body := doReq("GET", "/v1/requests/me", user1.JWT, tok, nil); code != 200 || !strings.Contains(string(body), "Help out") {
		t.Fatalf("GET /v1/requests/me failed: %d: %s", code, string(body))
	}
	if code, body := doReq("GET", "/v1/ops/requests?status=pending&type=role_access", admin1.JWT, tok, nil); code != 200 || !strings.Contains(string(body), "Help out") {
		t.Fatalf("GET /v1/ops/requests failed: %d: %s", code, string(body))
	}
	if code, _ := doReq("POST", fmt.Sprintf("/v1/ops/requests/%d/reject", roleReqResp.Request.ID), admin1.JWT, tok, map[string]any{"notes": "not yet"}); code != 200 {
		t.Fatalf("POST /ops/requests/{id}/reject failed: %d", code)
	}

	if code, body := doReq("GET", "/v1/ops/stats", "", tok, nil); code != 200 || !strings.Contains(string(body), "total_users") {
		t.Fatalf("GET /v1/ops/stats failed: %d: %s", code, string(body))
	}
	if code, body := doReq("GET", "/v1/ops/apps", admin1.JWT, "", nil); code != 200 || !strings.Contains(string(body), "api_token") {
		t.Fatalf("GET /v1/ops/apps failed: %d: %s", code, string(body))
	}
	code, createdAppRaw := doReq("POST", "/v1/ops/apps", admin1.JWT, "", map[string]any{
		"name": "Delta Client", "platform": "desktop", "website_url": "https://example.org", "rate_limit_rpm": 250,
	})
	if code != 201 || !strings.Contains(string(createdAppRaw), "api_token") {
		t.Fatalf("POST /v1/ops/apps expected 201, got %d: %s", code, string(createdAppRaw))
	}
	var createdAppResp struct {
		App db.Client `json:"app"`
	}
	_ = json.Unmarshal(createdAppRaw, &createdAppResp)
	if code, body := doReq("PATCH", fmt.Sprintf("/v1/ops/apps/%d", createdAppResp.App.ID), admin1.JWT, "", map[string]any{
		"name": "Delta Client Pro", "rate_limit_rpm": 600,
	}); code != 200 || !strings.Contains(string(body), "Delta Client Pro") {
		t.Fatalf("PATCH /v1/ops/apps/{id} failed: %d: %s", code, string(body))
	}

	if code, body := doReq("GET", "/v1/ops/discord", admin1.JWT, tok, nil); code != 200 || !strings.Contains(string(body), "999001") {
		t.Fatalf("GET /v1/ops/discord failed: %d: %s", code, string(body))
	}
	if code, _ := doReq("PATCH", "/v1/ops/discord/999001", admin1.JWT, tok, map[string]any{
		"enabled": 0, "notification_types": []string{"comment_created", "report_filed"},
	}); code != 200 {
		t.Fatalf("PATCH /v1/ops/discord/999001 expected 200, got %d", code)
	}
	if code, _ := doReq("PATCH", "/v1/ops/settings", super1.JWT, tok, map[string]any{"max_nesting_level": 8}); code != 200 {
		t.Fatalf("PATCH /v1/ops/settings expected 200, got %d", code)
	}
	_, _ = doReq("PATCH", "/v1/ops/settings", super1.JWT, tok, map[string]any{"max_nesting_level": 5})
}
