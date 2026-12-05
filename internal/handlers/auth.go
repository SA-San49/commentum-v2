package handlers

import (
	"errors"
	"net/http"
	"strings"
	"time"

	"commentum/internal/auth"
	"commentum/internal/config"
	"commentum/internal/dantotsu"
	"commentum/internal/db"
	"commentum/internal/discord"
	"commentum/internal/middleware"
	"commentum/internal/providers"
	"github.com/jackc/pgx/v5/pgxpool"
)

type AuthHandler struct {
	pool       *pgxpool.Pool
	verifier   *providers.Verifier
	oauth      *providers.OAuthService
	discordSvc *discord.Service
	cfg        *config.Config
	dan        *dantotsu.Service
}

func NewAuthHandler(pool *pgxpool.Pool, verifier *providers.Verifier, oauth *providers.OAuthService, discordSvc *discord.Service, cfg *config.Config, dan *dantotsu.Service) *AuthHandler {
	return &AuthHandler{pool: pool, verifier: verifier, oauth: oauth, discordSvc: discordSvc, cfg: cfg, dan: dan}
}

type loginRequest struct {
	Tracker     string                 `json:"tracker"`
	Provider    string                 `json:"provider"`
	AccessToken string                 `json:"access_token"`
	Tokens      []providers.TokenInput `json:"tokens"`
}

// Login verifies one or more tracker tokens, syncs the unified user record,
// and returns a Commentum JWT + refresh token + full user profile.
func (h *AuthHandler) Login(w http.ResponseWriter, r *http.Request) {
	client, ok := middleware.ClientFromContext(r.Context())
	if !ok {
		writeError(w, http.StatusUnauthorized, "missing client context")
		return
	}

	var req loginRequest
	if err := decodeJSON(r, &req); err != nil {
		writeError(w, http.StatusBadRequest, "invalid JSON payload: "+err.Error())
		return
	}

	rawTracker := req.Tracker
	if strings.TrimSpace(rawTracker) == "" {
		rawTracker = req.Provider
	}
	inputs := collectTokenInputs(rawTracker, req.AccessToken, req.Tokens)
	if len(inputs) == 0 {
		writeError(w, http.StatusBadRequest, "provide tracker + access_token or tokens[]")
		return
	}

	verified, err := h.verifier.VerifyAll(r.Context(), inputs)
	if err != nil {
		if errors.Is(err, providers.ErrUnsupportedProvider) {
			writeError(w, http.StatusBadRequest, err.Error())
			return
		}
		writeError(w, http.StatusUnauthorized, err.Error())
		return
	}

	user, err := db.ResolveAndSyncUser(r.Context(), h.pool, verified)
	if err != nil {
		if errors.Is(err, db.ErrProviderConflict) || errors.Is(err, db.ErrProviderAlreadyUsed) {
			writeError(w, http.StatusConflict, err.Error())
			return
		}
		writeError(w, http.StatusInternalServerError, "failed to authenticate user")
		return
	}

	encKey := auth.DeriveEncryptionKey(h.cfg.EncryptionKey, h.cfg.JWTSecret)
	for _, in := range inputs {
		rawTok := strings.TrimSpace(in.AccessToken)
		if rawTok == "" {
			continue
		}
		rawTracker := in.Tracker
		if strings.TrimSpace(rawTracker) == "" {
			rawTracker = in.Provider
		}
		if norm, ok := providers.NormalizeProvider(rawTracker); ok {
			if enc, err := auth.EncryptSecret(encKey, rawTok); err == nil {
				_ = db.SaveTrackerToken(r.Context(), h.pool, user.ID, norm, enc)
			}
			if h.dan != nil && norm == "anilist" {
				h.dan.AuthenticateAsync(user.ID, rawTok)
			}
		}
	}

	h.issueSessionResponse(w, r, user, client.ID)
}

type refreshRequest struct {
	RefreshToken string `json:"refresh_token"`
}

func (h *AuthHandler) Refresh(w http.ResponseWriter, r *http.Request) {
	client, ok := middleware.ClientFromContext(r.Context())
	if !ok {
		writeError(w, http.StatusUnauthorized, "missing client context")
		return
	}

	var req refreshRequest
	if err := decodeJSON(r, &req); err != nil {
		writeError(w, http.StatusBadRequest, "invalid JSON payload: "+err.Error())
		return
	}
	req.RefreshToken = strings.TrimSpace(req.RefreshToken)
	if req.RefreshToken == "" {
		writeError(w, http.StatusBadRequest, "refresh_token is required")
		return
	}

	newRefresh, err := auth.GenerateShortToken("cmtr_", 24)
	if err != nil {
		writeError(w, http.StatusInternalServerError, "failed to generate refresh token")
		return
	}

	session, err := db.RotateSession(
		r.Context(),
		h.pool,
		client.ID,
		auth.HashToken(req.RefreshToken),
		auth.HashToken(newRefresh),
		time.Now().Add(h.cfg.RefreshTTL),
	)
	if err != nil {
		writeError(w, http.StatusUnauthorized, "invalid or expired refresh token")
		return
	}

	user, err := db.GetUserProfile(r.Context(), h.pool, session.UserID)
	if err != nil {
		writeError(w, http.StatusUnauthorized, "user not found")
		return
	}
	if user.Restrictions.Banned {
		writeError(w, http.StatusForbidden, "account banned")
		return
	}

	now := time.Now()
	jwtToken, err := auth.SignJWT(h.cfg.JWTSecret, auth.Claims{
		UserID:     user.ID,
		ClientID:   client.ID,
		SessionNum: session.SessionNum,
		ExpiresAt:  now.Add(h.cfg.JWTTTL).Unix(),
	})
	if err != nil {
		writeError(w, http.StatusInternalServerError, "failed to sign token")
		return
	}

	writeJSON(w, http.StatusOK, map[string]any{
		"success":       true,
		"token_type":    "Bearer",
		"access_token":  jwtToken,
		"refresh_token": newRefresh,
		"expires_in":    int(h.cfg.JWTTTL.Seconds()),
		"user":          user,
	})
}

func (h *AuthHandler) Logout(w http.ResponseWriter, r *http.Request) {
	claims, ok := middleware.ClaimsFromContext(r.Context())
	if !ok {
		writeError(w, http.StatusUnauthorized, "unauthorized")
		return
	}
	if claims.SessionNum > 0 {
		if err := db.RevokeSessionByNum(r.Context(), h.pool, claims.SessionNum, claims.UserID); err != nil {
			writeError(w, http.StatusInternalServerError, "failed to revoke session")
			return
		}
	}
	writeJSON(w, http.StatusOK, map[string]any{
		"success": true,
		"message": "logged out",
	})
}

func (h *AuthHandler) Me(w http.ResponseWriter, r *http.Request) {
	user, ok := middleware.UserFromContext(r.Context())
	if !ok {
		writeError(w, http.StatusUnauthorized, "unauthorized")
		return
	}
	writeJSON(w, http.StatusOK, map[string]any{
		"success": true,
		"user":    user,
	})
}

type linkRequest struct {
	Tracker     string `json:"tracker"`
	Provider    string `json:"provider"`
	AccessToken string `json:"access_token"`
}

func (h *AuthHandler) Link(w http.ResponseWriter, r *http.Request) {
	user, ok := middleware.UserFromContext(r.Context())
	if !ok {
		writeError(w, http.StatusUnauthorized, "unauthorized")
		return
	}
	if user.Restrictions.Banned {
		writeError(w, http.StatusForbidden, "banned accounts cannot modify linked accounts")
		return
	}

	var req linkRequest
	if err := decodeJSON(r, &req); err != nil {
		writeError(w, http.StatusBadRequest, "invalid JSON payload: "+err.Error())
		return
	}

	rawTracker := req.Tracker
	if strings.TrimSpace(rawTracker) == "" {
		rawTracker = req.Provider
	}
	verified, err := h.verifier.Verify(r.Context(), rawTracker, req.AccessToken)
	if err != nil {
		if errors.Is(err, providers.ErrUnsupportedProvider) {
			writeError(w, http.StatusBadRequest, err.Error())
			return
		}
		writeError(w, http.StatusUnauthorized, err.Error())
		return
	}

	updated, err := db.LinkProvider(r.Context(), h.pool, user.ID, *verified)
	if err != nil {
		if errors.Is(err, db.ErrProviderAlreadyUsed) {
			writeError(w, http.StatusConflict, err.Error())
			return
		}
		writeError(w, http.StatusInternalServerError, "failed to link tracker")
		return
	}

	if rawTok := strings.TrimSpace(req.AccessToken); rawTok != "" {
		encKey := auth.DeriveEncryptionKey(h.cfg.EncryptionKey, h.cfg.JWTSecret)
		if enc, err := auth.EncryptSecret(encKey, rawTok); err == nil {
			_ = db.SaveTrackerToken(r.Context(), h.pool, user.ID, verified.Provider, enc)
		}
		if h.dan != nil && verified.Provider == "anilist" {
			h.dan.AuthenticateAsync(user.ID, rawTok)
		}
	}

	writeJSON(w, http.StatusOK, map[string]any{
		"success": true,
		"user":    updated,
	})
}

type linkDiscordRequest struct {
	DiscordUserID string `json:"discord_user_id"`
	Username      string `json:"username"`
	AvatarURL     string `json:"avatar_url"`
	AccessToken   string `json:"access_token"`
}

// LinkDiscord links a Discord account via app-submitted discord_user_id (enriched via Bot API) or Discord OAuth access_token.
func (h *AuthHandler) LinkDiscord(w http.ResponseWriter, r *http.Request) {
	user, ok := middleware.UserFromContext(r.Context())
	if !ok {
		writeError(w, http.StatusUnauthorized, "unauthorized")
		return
	}
	if user.Restrictions.Banned {
		writeError(w, http.StatusForbidden, "banned accounts cannot modify linked accounts")
		return
	}
	var req linkDiscordRequest
	if err := decodeJSON(r, &req); err != nil {
		writeError(w, http.StatusBadRequest, "invalid JSON payload: "+err.Error())
		return
	}

	did := strings.TrimSpace(req.DiscordUserID)
	dname := strings.TrimSpace(req.Username)
	davatar := strings.TrimSpace(req.AvatarURL)

	if strings.TrimSpace(req.AccessToken) != "" && h.oauth != nil {
		me, err := h.oauth.FetchDiscordMe(r.Context(), req.AccessToken)
		if err != nil {
			writeError(w, http.StatusUnauthorized, err.Error())
			return
		}
		did = me.ID
		if me.GlobalName != "" {
			dname = me.GlobalName
		} else {
			dname = me.Username
		}
		davatar = me.AvatarURL
	}
	if did == "" {
		writeError(w, http.StatusBadRequest, "discord_user_id or access_token is required")
		return
	}
	if h.discordSvc != nil && h.discordSvc.BotConfigured() {
		if info, err := h.discordSvc.LookupUser(r.Context(), did); err == nil {
			if info.Username != "" {
				dname = info.Username
			}
			if info.AvatarURL != "" {
				davatar = info.AvatarURL
			}
		}
	}

	updated, err := db.LinkDiscordAccount(r.Context(), h.pool, user.ID, did, dname, davatar)
	if err != nil {
		if errors.Is(err, db.ErrDiscordAlreadyLinked) {
			writeError(w, http.StatusConflict, err.Error())
			return
		}
		writeError(w, http.StatusInternalServerError, "failed to link discord")
		return
	}
	writeJSON(w, http.StatusOK, map[string]any{"success": true, "user": updated})
}

func (h *AuthHandler) UnlinkDiscord(w http.ResponseWriter, r *http.Request) {
	user, ok := middleware.UserFromContext(r.Context())
	if !ok {
		writeError(w, http.StatusUnauthorized, "unauthorized")
		return
	}
	if user.Restrictions.Banned {
		writeError(w, http.StatusForbidden, "banned accounts cannot modify linked accounts")
		return
	}
	updated, err := db.UnlinkDiscordAccount(r.Context(), h.pool, user.ID)
	if err != nil {
		if errors.Is(err, db.ErrDiscordNotLinked) {
			writeError(w, http.StatusNotFound, err.Error())
			return
		}
		writeError(w, http.StatusInternalServerError, "failed to unlink discord")
		return
	}
	writeJSON(w, http.StatusOK, map[string]any{"success": true, "user": updated})
}

func (h *AuthHandler) OAuthURL(w http.ResponseWriter, r *http.Request) {
	if h.oauth == nil {
		writeError(w, http.StatusServiceUnavailable, "oauth is not configured")
		return
	}
	rawProvider := r.PathValue("provider")
	norm, ok := providers.NormalizeOAuthProvider(rawProvider)
	if !ok {
		writeError(w, http.StatusBadRequest, "unsupported oauth provider (expected anilist, mal, simkl, or discord)")
		return
	}
	redirectURI := strings.TrimSpace(r.URL.Query().Get("redirect_uri"))
	if redirectURI == "" && strings.TrimSpace(h.cfg.OAuthRedirectURI) == "" && r.Host != "" {
		scheme := "https"
		if strings.HasPrefix(r.Host, "localhost") || strings.HasPrefix(r.Host, "127.0.0.1") {
			scheme = "http"
		}
		if xf := strings.TrimSpace(r.Header.Get("X-Forwarded-Proto")); xf != "" {
			scheme = xf
		}
		redirectURI = scheme + "://" + r.Host + "/auth/callback/" + norm
	}

	res, err := h.oauth.BuildAuthorizeURL(norm, redirectURI)
	if err != nil {
		if errors.Is(err, providers.ErrOAuthNotConfigured) {
			writeError(w, http.StatusServiceUnavailable, err.Error())
			return
		}
		writeError(w, http.StatusBadRequest, err.Error())
		return
	}
	writeJSON(w, http.StatusOK, map[string]any{
		"success":      true,
		"tracker":      res.Provider,
		"auth_url":     res.AuthURL,
		"state":        res.State,
		"redirect_uri": res.RedirectURI,
	})
}

func (h *AuthHandler) OAuthCallback(w http.ResponseWriter, r *http.Request) {
	if h.oauth == nil {
		writeError(w, http.StatusServiceUnavailable, "oauth is not configured")
		return
	}
	client, ok := middleware.ClientFromContext(r.Context())
	if !ok {
		writeError(w, http.StatusUnauthorized, "missing client context")
		return
	}

	rawProvider := r.PathValue("provider")
	var req oauthCallbackRequest
	if r.Method == http.MethodGet {
		q := r.URL.Query()
		req.Code = q.Get("code")
		req.State = q.Get("state")
		req.RedirectURI = q.Get("redirect_uri")
	} else {
		if err := decodeJSON(r, &req); err != nil {
			writeError(w, http.StatusBadRequest, "invalid JSON payload: "+err.Error())
			return
		}
	}

	provider, accessToken, err := h.oauth.ExchangeCode(r.Context(), rawProvider, req.Code, req.State, req.RedirectURI)
	if err != nil {
		switch {
		case errors.Is(err, providers.ErrOAuthNotConfigured):
			writeError(w, http.StatusServiceUnavailable, err.Error())
		case errors.Is(err, providers.ErrOAuthExchange):
			writeError(w, http.StatusUnauthorized, err.Error())
		default:
			writeError(w, http.StatusBadRequest, err.Error())
		}
		return
	}

	existingUser, hasSession := middleware.UserFromContext(r.Context())

	if provider == "discord" {
		me, err := h.oauth.FetchDiscordMe(r.Context(), accessToken)
		if err != nil {
			writeError(w, http.StatusUnauthorized, err.Error())
			return
		}
		dname := me.Username
		if dname == "" {
			dname = me.GlobalName
		}
		davatar := me.AvatarURL
		if h.discordSvc != nil && h.discordSvc.BotConfigured() {
			if enriched, lerr := h.discordSvc.LookupUser(r.Context(), me.ID); lerr == nil {
				if enriched.Username != "" {
					dname = enriched.Username
				}
				if enriched.AvatarURL != "" {
					davatar = enriched.AvatarURL
				}
			}
		}
		if hasSession {
			updated, err := db.LinkDiscordAccount(r.Context(), h.pool, existingUser.ID, me.ID, dname, davatar)
			if err != nil {
				if errors.Is(err, db.ErrDiscordAlreadyLinked) {
					writeError(w, http.StatusConflict, err.Error())
					return
				}
				writeError(w, http.StatusInternalServerError, "failed to link discord")
				return
			}
			writeJSON(w, http.StatusOK, map[string]any{"success": true, "linked": 1, "user": updated})
			return
		}
		user, err := db.FindUserByDiscordID(r.Context(), h.pool, me.ID)
		if err != nil {
			if errors.Is(err, db.ErrDiscordNotLinked) {
				writeJSON(w, http.StatusNotFound, map[string]any{
					"success": false,
					"code":    "discord_not_linked",
					"error":   "This Discord account is not linked to any Commentum user yet. Sign in with AniList, MAL, or SIMKL first, then connect Discord from your profile.",
					"discord": map[string]any{
						"discord_user_id": me.ID,
						"username":        dname,
						"avatar_url":      davatar,
					},
				})
				return
			}
			writeError(w, http.StatusInternalServerError, "failed to look up discord account")
			return
		}
		h.issueSessionResponse(w, r, user, client.ID)
		return
	}

	verified, err := h.verifier.Verify(r.Context(), provider, accessToken)
	if err != nil {
		writeError(w, http.StatusUnauthorized, err.Error())
		return
	}
	if hasSession {
		updated, err := db.LinkProvider(r.Context(), h.pool, existingUser.ID, *verified)
		if err != nil {
			if errors.Is(err, db.ErrProviderAlreadyUsed) {
				writeError(w, http.StatusConflict, err.Error())
				return
			}
			writeError(w, http.StatusInternalServerError, "failed to link tracker")
			return
		}
		encKey := auth.DeriveEncryptionKey(h.cfg.EncryptionKey, h.cfg.JWTSecret)
		if enc, err := auth.EncryptSecret(encKey, accessToken); err == nil {
			_ = db.SaveTrackerToken(r.Context(), h.pool, existingUser.ID, verified.Provider, enc)
		}
		writeJSON(w, http.StatusOK, map[string]any{"success": true, "linked": 1, "user": updated})
		return
	}

	user, err := db.ResolveAndSyncUser(r.Context(), h.pool, []providers.VerifiedAccount{*verified})
	if err != nil {
		writeError(w, http.StatusInternalServerError, "failed to authenticate user")
		return
	}
	encKey := auth.DeriveEncryptionKey(h.cfg.EncryptionKey, h.cfg.JWTSecret)
	if enc, err := auth.EncryptSecret(encKey, accessToken); err == nil {
		_ = db.SaveTrackerToken(r.Context(), h.pool, user.ID, verified.Provider, enc)
	}
	if h.dan != nil && verified.Provider == "anilist" {
		h.dan.AuthenticateAsync(user.ID, accessToken)
	}
	h.issueSessionResponse(w, r, user, client.ID)
}

func (h *AuthHandler) Unlink(w http.ResponseWriter, r *http.Request) {
	user, ok := middleware.UserFromContext(r.Context())
	if !ok {
		writeError(w, http.StatusUnauthorized, "unauthorized")
		return
	}
	if user.Restrictions.Banned {
		writeError(w, http.StatusForbidden, "banned accounts cannot modify linked accounts")
		return
	}

	rawTracker := r.PathValue("tracker")
	if strings.TrimSpace(rawTracker) == "" {
		rawTracker = r.PathValue("provider")
	}
	tracker, ok := providers.NormalizeProvider(rawTracker)
	if !ok {
		writeError(w, http.StatusBadRequest, providers.ErrUnsupportedProvider.Error())
		return
	}

	updated, err := db.UnlinkProvider(r.Context(), h.pool, user.ID, tracker)
	if err != nil {
		switch {
		case errors.Is(err, db.ErrProviderNotLinked):
			writeError(w, http.StatusNotFound, err.Error())
		case errors.Is(err, db.ErrCannotUnlinkPrimary):
			writeError(w, http.StatusBadRequest, err.Error())
		default:
			writeError(w, http.StatusInternalServerError, "failed to unlink tracker")
		}
		return
	}

	writeJSON(w, http.StatusOK, map[string]any{
		"success": true,
		"user":    updated,
	})
}

func (h *AuthHandler) issueSessionResponse(w http.ResponseWriter, r *http.Request, user *db.UserProfile, clientID int64) {
	rawRefresh, err := auth.GenerateShortToken("cmtr_", 24)
	if err != nil {
		writeError(w, http.StatusInternalServerError, "failed to generate refresh token")
		return
	}

	now := time.Now()
	session, err := db.CreateSession(
		r.Context(),
		h.pool,
		user.ID,
		clientID,
		auth.HashToken(rawRefresh),
		now.Add(h.cfg.RefreshTTL),
	)
	if err != nil {
		writeError(w, http.StatusInternalServerError, "failed to create session")
		return
	}

	jwtToken, err := auth.SignJWT(h.cfg.JWTSecret, auth.Claims{
		UserID:     user.ID,
		ClientID:   clientID,
		SessionNum: session.SessionNum,
		ExpiresAt:  now.Add(h.cfg.JWTTTL).Unix(),
	})
	if err != nil {
		writeError(w, http.StatusInternalServerError, "failed to sign token")
		return
	}

	writeJSON(w, http.StatusOK, map[string]any{
		"success":       true,
		"token_type":    "Bearer",
		"access_token":  jwtToken,
		"refresh_token": rawRefresh,
		"expires_in":    int(h.cfg.JWTTTL.Seconds()),
		"user":          user,
	})
}

func collectTokenInputs(singleTracker, singleToken string, batch []providers.TokenInput) []providers.TokenInput {
	var inputs []providers.TokenInput
	if strings.TrimSpace(singleToken) != "" {
		inputs = append(inputs, providers.TokenInput{
			Tracker:     singleTracker,
			AccessToken: singleToken,
		})
	} else if len(batch) == 0 && strings.TrimSpace(singleTracker) != "" {
		inputs = append(inputs, providers.TokenInput{
			Tracker:     singleTracker,
			AccessToken: singleToken,
		})
	}
	inputs = append(inputs, batch...)
	return inputs
}
