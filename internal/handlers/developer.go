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
	"commentum/internal/middleware"
	"commentum/internal/providers"

	"github.com/jackc/pgx/v5/pgxpool"
)

type DeveloperHandler struct {
	pool     *pgxpool.Pool
	verifier *providers.Verifier
	oauth    *providers.OAuthService
	cfg      *config.Config
	dan      *dantotsu.Service
}

func NewDeveloperHandler(pool *pgxpool.Pool, verifier *providers.Verifier, oauth *providers.OAuthService, cfg *config.Config, dan *dantotsu.Service) *DeveloperHandler {
	return &DeveloperHandler{pool: pool, verifier: verifier, oauth: oauth, cfg: cfg, dan: dan}
}

// OAuthURL generates a provider OAuth2 authorization URL + signed PKCE state for the developer website.
func (h *DeveloperHandler) OAuthURL(w http.ResponseWriter, r *http.Request) {
	provider := r.PathValue("provider")
	redirectURI := strings.TrimSpace(r.URL.Query().Get("redirect_uri"))
	if redirectURI == "" && strings.TrimSpace(h.cfg.OAuthRedirectURI) == "" && r.Host != "" {
		scheme := "http"
		if r.TLS != nil || strings.EqualFold(r.Header.Get("X-Forwarded-Proto"), "https") {
			scheme = "https"
		}
		if norm, ok := providers.NormalizeProvider(provider); ok {
			redirectURI = scheme + "://" + r.Host + "/v1/oauth/" + norm + "/callback"
		}
	}

	res, err := h.oauth.BuildAuthorizeURL(provider, redirectURI)
	if err != nil {
		switch {
		case errors.Is(err, providers.ErrUnsupportedProvider):
			writeError(w, http.StatusBadRequest, err.Error())
		case errors.Is(err, providers.ErrOAuthNotConfigured):
			writeError(w, http.StatusServiceUnavailable, err.Error())
		default:
			writeError(w, http.StatusBadRequest, err.Error())
		}
		return
	}

	writeJSON(w, http.StatusOK, map[string]any{
		"success":      true,
		"provider":     res.Provider,
		"auth_url":     res.AuthURL,
		"state":        res.State,
		"redirect_uri": res.RedirectURI,
	})
}

type oauthCallbackRequest struct {
	Code        string `json:"code"`
	State       string `json:"state"`
	RedirectURI string `json:"redirect_uri"`
}

// OAuthCallback exchanges an OAuth authorization code for a provider token, logs the developer in,
// and returns a portal JWT + user profile + owned clients. Supports both GET query and POST JSON.
func (h *DeveloperHandler) OAuthCallback(w http.ResponseWriter, r *http.Request) {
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
		case errors.Is(err, providers.ErrUnsupportedProvider), errors.Is(err, providers.ErrInvalidOAuthState):
			writeError(w, http.StatusBadRequest, err.Error())
		case errors.Is(err, providers.ErrOAuthNotConfigured):
			writeError(w, http.StatusServiceUnavailable, err.Error())
		case errors.Is(err, providers.ErrOAuthExchange):
			writeError(w, http.StatusUnauthorized, err.Error())
		default:
			writeError(w, http.StatusBadRequest, err.Error())
		}
		return
	}

	h.finishDeveloperLogin(w, r, []providers.TokenInput{{Provider: provider, AccessToken: accessToken}})
}

// Login authenticates a developer directly with provider token(s) without requiring X-Client-Id first.
func (h *DeveloperHandler) Login(w http.ResponseWriter, r *http.Request) {
	var req loginRequest
	if err := decodeJSON(r, &req); err != nil {
		writeError(w, http.StatusBadRequest, "invalid JSON payload: "+err.Error())
		return
	}

	inputs := collectTokenInputs(req.Provider, req.AccessToken, req.Tokens)
	if len(inputs) == 0 {
		writeError(w, http.StatusBadRequest, "provide provider + access_token or tokens[]")
		return
	}

	h.finishDeveloperLogin(w, r, inputs)
}

func (h *DeveloperHandler) finishDeveloperLogin(w http.ResponseWriter, r *http.Request, inputs []providers.TokenInput) {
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
		writeError(w, http.StatusInternalServerError, "failed to authenticate developer")
		return
	}

	defClient, err := db.EnsureDefaultClient(r.Context(), h.pool, h.cfg.APIToken)
	if err != nil {
		writeError(w, http.StatusInternalServerError, "failed to prepare default client")
		return
	}
	clientID := defClient.ID

	if h.dan != nil {
		for _, in := range inputs {
			if norm, ok := providers.NormalizeProvider(in.Provider); ok && norm == "anilist" && strings.TrimSpace(in.AccessToken) != "" {
				h.dan.AuthenticateAsync(user.ID, strings.TrimSpace(in.AccessToken))
				break
			}
		}
	}

	rawRefresh, err := auth.GeneratePrefixedToken("cmtr_", 32)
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
		UserID:    user.ID,
		ClientID:  clientID,
		SessionID: session.ID,
		Role:      user.Role,
		IssuedAt:  now.Unix(),
		ExpiresAt: now.Add(h.cfg.JWTTTL).Unix(),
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

func (h *DeveloperHandler) Refresh(w http.ResponseWriter, r *http.Request) {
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

	newRefresh, err := auth.GeneratePrefixedToken("cmtr_", 32)
	if err != nil {
		writeError(w, http.StatusInternalServerError, "failed to generate refresh token")
		return
	}

	portalClientID, err := db.EnsureDevPortalClient(r.Context(), h.pool, 1)
	if err != nil {
		writeError(w, http.StatusInternalServerError, "failed to resolve developer portal client")
		return
	}

	session, err := db.RotateSession(
		r.Context(),
		h.pool,
		portalClientID,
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

	now := time.Now()
	jwtToken, err := auth.SignJWT(h.cfg.JWTSecret, auth.Claims{
		UserID:    user.ID,
		ClientID:  portalClientID,
		SessionID: session.ID,
		Role:      user.Role,
		IssuedAt:  now.Unix(),
		ExpiresAt: now.Add(h.cfg.JWTTTL).Unix(),
	})
	if err != nil {
		writeError(w, http.StatusInternalServerError, "failed to sign token")
		return
	}

	clients, err := db.ListClientsByOwner(r.Context(), h.pool, user.ID)
	if err != nil {
		clients = []db.Client{}
	}

	writeJSON(w, http.StatusOK, map[string]any{
		"success":       true,
		"token_type":    "Bearer",
		"access_token":  jwtToken,
		"refresh_token": newRefresh,
		"expires_in":    int(h.cfg.JWTTTL.Seconds()),
		"user":          user,
		"clients":       clients,
	})
}

// Me returns the authenticated developer's profile + owned clients for portal reloads.
func (h *DeveloperHandler) Me(w http.ResponseWriter, r *http.Request) {
	user, ok := middleware.UserFromContext(r.Context())
	if !ok {
		writeError(w, http.StatusUnauthorized, "unauthorized")
		return
	}

	clients, err := db.ListClientsByOwner(r.Context(), h.pool, user.ID)
	if err != nil {
		writeError(w, http.StatusInternalServerError, "failed to load developer clients")
		return
	}

	writeJSON(w, http.StatusOK, map[string]any{
		"success": true,
		"user":    user,
		"clients": clients,
	})
}
