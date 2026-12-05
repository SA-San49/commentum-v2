package handlers

import (
	"errors"
	"net/http"
	"regexp"
	"strings"

	"commentum/internal/auth"
	"commentum/internal/db"
	"commentum/internal/discord"
	"commentum/internal/middleware"
	"commentum/internal/providers"

	"github.com/jackc/pgx/v5/pgxpool"
)

var slugPattern = regexp.MustCompile(`^[a-z0-9][a-z0-9-]{1,48}[a-z0-9]$`)

var validPlatforms = map[string]bool{
	"android": true,
	"ios":     true,
	"desktop": true,
	"web":     true,
	"bot":     true,
	"server":  true,
	"other":   true,
}

type ClientsHandler struct {
	pool       *pgxpool.Pool
	verifier   *providers.Verifier
	jwtSecret  []byte
	discordSvc *discord.Service
}

func NewClientsHandler(pool *pgxpool.Pool, verifier *providers.Verifier, jwtSecret []byte, discordSvc *discord.Service) *ClientsHandler {
	return &ClientsHandler{pool: pool, verifier: verifier, jwtSecret: jwtSecret, discordSvc: discordSvc}
}

type createClientRequest struct {
	Name           string                 `json:"name"`
	Slug           string                 `json:"slug"`
	Description    string                 `json:"description"`
	WebsiteURL     string                 `json:"website_url"`
	IconURL        string                 `json:"icon_url"`
	Platform       string                 `json:"platform"`
	AllowedOrigins []string               `json:"allowed_origins"`
	Tracker        string                 `json:"tracker"`
	Provider       string                 `json:"provider"`
	AccessToken    string                 `json:"access_token"`
	Tokens         []providers.TokenInput `json:"tokens"`
}

// Create registers a new developer client after verifying the developer via JWT or provider token(s).
func (h *ClientsHandler) Create(w http.ResponseWriter, r *http.Request) {
	var req createClientRequest
	if err := decodeJSON(r, &req); err != nil {
		writeError(w, http.StatusBadRequest, "invalid JSON payload: "+err.Error())
		return
	}

	req.Name = strings.TrimSpace(req.Name)
	if len(req.Name) < 2 || len(req.Name) > 80 {
		writeError(w, http.StatusBadRequest, "name must be between 2 and 80 characters")
		return
	}

	platform := strings.ToLower(strings.TrimSpace(req.Platform))
	if platform == "" {
		platform = "other"
	}
	if !validPlatforms[platform] {
		writeError(w, http.StatusBadRequest, "invalid platform (expected android, ios, desktop, web, bot, server, or other)")
		return
	}

	slug := strings.ToLower(strings.TrimSpace(req.Slug))
	if slug == "" {
		slug = generateSlug(req.Name)
	}
	if !slugPattern.MatchString(slug) {
		writeError(w, http.StatusBadRequest, "slug must be 3-50 lowercase alphanumeric characters or hyphens")
		return
	}

	owner, err := h.resolveDeveloper(r, req)
	if err != nil {
		switch {
		case errors.Is(err, providers.ErrUnsupportedProvider):
			writeError(w, http.StatusBadRequest, err.Error())
		case errors.Is(err, providers.ErrInvalidProviderAuth), errors.Is(err, auth.ErrInvalidToken), errors.Is(err, auth.ErrExpiredToken):
			writeError(w, http.StatusUnauthorized, err.Error())
		case errors.Is(err, db.ErrProviderConflict):
			writeError(w, http.StatusConflict, err.Error())
		default:
			writeError(w, http.StatusUnauthorized, err.Error())
		}
		return
	}
	if owner.Restrictions.Banned {
		writeError(w, http.StatusForbidden, "banned users cannot register clients")
		return
	}

	rawSecret, err := auth.GeneratePrefixedToken("cmts_", 24)
	if err != nil {
		writeError(w, http.StatusInternalServerError, "failed to generate client_secret")
		return
	}

	client, err := db.CreateClient(r.Context(), h.pool, db.CreateClientParams{
		OwnerUserID:    owner.ID,
		Name:           req.Name,
		Slug:           slug,
		Description:    strings.TrimSpace(req.Description),
		WebsiteURL:     strings.TrimSpace(req.WebsiteURL),
		IconURL:        strings.TrimSpace(req.IconURL),
		Platform:       platform,
		SecretHash:     auth.HashToken(rawSecret),
		SecretPrefix:   rawSecret[:12],
		AllowedOrigins: req.AllowedOrigins,
	})
	if err != nil {
		if errors.Is(err, db.ErrClientSlugExists) {
			writeError(w, http.StatusConflict, "client slug already exists")
			return
		}
		writeError(w, http.StatusInternalServerError, "failed to create client")
		return
	}

	writeJSON(w, http.StatusCreated, map[string]any{
		"success":       true,
		"client":        client,
		"client_secret": rawSecret,
		"owner":         owner,
		"note":          "Store client_secret securely now; it will not be shown again.",
	})
}

func (h *ClientsHandler) List(w http.ResponseWriter, r *http.Request) {
	user, ok := middleware.UserFromContext(r.Context())
	if !ok {
		writeError(w, http.StatusUnauthorized, "unauthorized")
		return
	}

	clients, err := db.ListClientsByOwner(r.Context(), h.pool, user.ID)
	if err != nil {
		writeError(w, http.StatusInternalServerError, "failed to list clients")
		return
	}

	writeJSON(w, http.StatusOK, map[string]any{
		"success": true,
		"clients": clients,
	})
}

type updateClientRequest struct {
	Name           *string  `json:"name"`
	Description    *string  `json:"description"`
	WebsiteURL     *string  `json:"website_url"`
	IconURL        *string  `json:"icon_url"`
	Platform       *string  `json:"platform"`
	AllowedOrigins []string `json:"allowed_origins"`
}

func (h *ClientsHandler) Update(w http.ResponseWriter, r *http.Request) {
	user, ok := middleware.UserFromContext(r.Context())
	if !ok {
		writeError(w, http.StatusUnauthorized, "unauthorized")
		return
	}

	clientID, err := parsePositiveID(r.PathValue("id"))
	if err != nil {
		writeError(w, http.StatusBadRequest, "invalid client id")
		return
	}
	existing, err := db.GetClientByID(r.Context(), h.pool, clientID)
	if err != nil {
		if errors.Is(err, db.ErrClientNotFound) {
			writeError(w, http.StatusNotFound, "client not found")
			return
		}
		writeError(w, http.StatusInternalServerError, "failed to fetch client")
		return
	}
	if !canManageClient(user, existing) {
		writeError(w, http.StatusForbidden, "you do not own this client")
		return
	}
	if user.Restrictions.Banned {
		writeError(w, http.StatusForbidden, "banned accounts cannot manage developer clients")
		return
	}

	var req updateClientRequest
	if err := decodeJSON(r, &req); err != nil {
		writeError(w, http.StatusBadRequest, "invalid JSON payload: "+err.Error())
		return
	}

	if req.Name != nil {
		trimmed := strings.TrimSpace(*req.Name)
		if len(trimmed) < 2 || len(trimmed) > 80 {
			writeError(w, http.StatusBadRequest, "name must be between 2 and 80 characters")
			return
		}
		req.Name = &trimmed
	}
	if req.Platform != nil {
		p := strings.ToLower(strings.TrimSpace(*req.Platform))
		if !validPlatforms[p] {
			writeError(w, http.StatusBadRequest, "invalid platform")
			return
		}
		req.Platform = &p
	}

	updated, err := db.UpdateClient(r.Context(), h.pool, clientID, db.UpdateClientParams{
		Name:           req.Name,
		Description:    req.Description,
		WebsiteURL:     req.WebsiteURL,
		IconURL:        req.IconURL,
		Platform:       req.Platform,
		AllowedOrigins: req.AllowedOrigins,
	})
	if err != nil {
		writeError(w, http.StatusInternalServerError, "failed to update client")
		return
	}

	writeJSON(w, http.StatusOK, map[string]any{
		"success": true,
		"client":  updated,
	})
}

func (h *ClientsHandler) RotateAPIToken(w http.ResponseWriter, r *http.Request) {
	user, ok := middleware.UserFromContext(r.Context())
	if !ok {
		writeError(w, http.StatusUnauthorized, "unauthorized")
		return
	}

	clientID, err := parsePositiveID(r.PathValue("id"))
	if err != nil {
		writeError(w, http.StatusBadRequest, "invalid client id")
		return
	}
	existing, err := db.GetClientByID(r.Context(), h.pool, clientID)
	if err != nil {
		if errors.Is(err, db.ErrClientNotFound) {
			writeError(w, http.StatusNotFound, "client not found")
			return
		}
		writeError(w, http.StatusInternalServerError, "failed to fetch client")
		return
	}
	if !canManageClient(user, existing) {
		writeError(w, http.StatusForbidden, "you do not own this app")
		return
	}
	if user.Restrictions.Banned {
		writeError(w, http.StatusForbidden, "banned accounts cannot manage developer clients")
		return
	}

	newToken, err := auth.GeneratePrefixedToken("cmt_", 24)
	if err != nil {
		writeError(w, http.StatusInternalServerError, "failed to generate api_token")
		return
	}
	updated, err := db.RotateClientAPIToken(r.Context(), h.pool, clientID, newToken)
	if err != nil {
		writeError(w, http.StatusInternalServerError, "failed to rotate api_token")
		return
	}

	writeJSON(w, http.StatusOK, map[string]any{
		"success":   true,
		"app":       updated,
		"api_token": newToken,
		"note":      "Use this token in the X-Api-Token header. Keep it private.",
	})
}

type setupDiscordRequest struct {
	GuildID string `json:"guild_id"`
}

func (h *ClientsHandler) SetupDiscord(w http.ResponseWriter, r *http.Request) {
	user, ok := middleware.UserFromContext(r.Context())
	if !ok {
		writeError(w, http.StatusUnauthorized, "unauthorized")
		return
	}

	clientID, err := parsePositiveID(r.PathValue("id"))
	if err != nil {
		writeError(w, http.StatusBadRequest, "invalid client id")
		return
	}
	existing, err := db.GetClientByID(r.Context(), h.pool, clientID)
	if err != nil {
		if errors.Is(err, db.ErrClientNotFound) {
			writeError(w, http.StatusNotFound, "client not found")
			return
		}
		writeError(w, http.StatusInternalServerError, "failed to fetch client")
		return
	}
	if !canManageClient(user, existing) {
		writeError(w, http.StatusForbidden, "you do not own this app")
		return
	}
	if user.Restrictions.Banned {
		writeError(w, http.StatusForbidden, "banned accounts cannot manage developer clients")
		return
	}

	var req setupDiscordRequest
	if err := decodeJSON(r, &req); err != nil {
		writeError(w, http.StatusBadRequest, "invalid JSON payload: "+err.Error())
		return
	}
	req.GuildID = strings.TrimSpace(req.GuildID)
	if req.GuildID == "" {
		writeError(w, http.StatusBadRequest, "guild_id is required")
		return
	}
	if h.discordSvc == nil {
		writeError(w, http.StatusServiceUnavailable, "Discord integration is not configured")
		return
	}

	setup, err := h.discordSvc.SetupServerForApp(r.Context(), req.GuildID, existing.Name, &existing.ID)
	if err != nil {
		writeError(w, http.StatusBadGateway, err.Error())
		return
	}

	writeJSON(w, http.StatusOK, map[string]any{
		"success": true,
		"setup":   setup,
	})
}

func (h *ClientsHandler) RotateSecret(w http.ResponseWriter, r *http.Request) {
	user, ok := middleware.UserFromContext(r.Context())
	if !ok {
		writeError(w, http.StatusUnauthorized, "unauthorized")
		return
	}

	clientID, err := parsePositiveID(r.PathValue("id"))
	if err != nil {
		writeError(w, http.StatusBadRequest, "invalid client id")
		return
	}
	existing, err := db.GetClientByID(r.Context(), h.pool, clientID)
	if err != nil {
		if errors.Is(err, db.ErrClientNotFound) {
			writeError(w, http.StatusNotFound, "client not found")
			return
		}
		writeError(w, http.StatusInternalServerError, "failed to fetch client")
		return
	}
	if !canManageClient(user, existing) {
		writeError(w, http.StatusForbidden, "you do not own this client")
		return
	}
	if user.Restrictions.Banned {
		writeError(w, http.StatusForbidden, "banned accounts cannot manage developer clients")
		return
	}

	rawSecret, err := auth.GeneratePrefixedToken("cmts_", 24)
	if err != nil {
		writeError(w, http.StatusInternalServerError, "failed to generate secret")
		return
	}

	updated, err := db.RotateClientSecret(r.Context(), h.pool, clientID, auth.HashToken(rawSecret), rawSecret[:12])
	if err != nil {
		writeError(w, http.StatusInternalServerError, "failed to rotate secret")
		return
	}

	writeJSON(w, http.StatusOK, map[string]any{
		"success":       true,
		"client":        updated,
		"client_secret": rawSecret,
		"note":          "Store client_secret securely now; it will not be shown again.",
	})
}

func (h *ClientsHandler) Delete(w http.ResponseWriter, r *http.Request) {
	user, ok := middleware.UserFromContext(r.Context())
	if !ok {
		writeError(w, http.StatusUnauthorized, "unauthorized")
		return
	}

	clientID, err := parsePositiveID(r.PathValue("id"))
	if err != nil {
		writeError(w, http.StatusBadRequest, "invalid client id")
		return
	}

	existing, err := db.GetClientByID(r.Context(), h.pool, clientID)
	if err != nil {
		if errors.Is(err, db.ErrClientNotFound) {
			writeError(w, http.StatusNotFound, "client not found")
			return
		}
		writeError(w, http.StatusInternalServerError, "failed to fetch client")
		return
	}
	if existing.Slug == db.DevPortalSlug || existing.Slug == db.DantotsuSyncSlug {
		writeError(w, http.StatusForbidden, "system clients cannot be deleted")
		return
	}
	if !canManageClient(user, existing) {
		writeError(w, http.StatusForbidden, "you do not own this client")
		return
	}
	if user.Restrictions.Banned {
		writeError(w, http.StatusForbidden, "banned accounts cannot manage developer clients")
		return
	}

	if err := db.DeleteClient(r.Context(), h.pool, clientID); err != nil {
		writeError(w, http.StatusInternalServerError, "failed to delete client")
		return
	}

	writeJSON(w, http.StatusOK, map[string]any{
		"success":   true,
		"client_id": clientID,
		"deleted":   1,
	})
}

func (h *ClientsHandler) resolveDeveloper(r *http.Request, req createClientRequest) (*db.UserProfile, error) {
	if rawAuth := r.Header.Get("Authorization"); strings.HasPrefix(rawAuth, "Bearer ") {
		token := strings.TrimSpace(strings.TrimPrefix(rawAuth, "Bearer "))
		claims, err := auth.VerifyJWT(h.jwtSecret, token)
		if err != nil {
			return nil, err
		}
		return db.GetUserProfile(r.Context(), h.pool, claims.UserID)
	}

	rawTracker := req.Tracker
	if strings.TrimSpace(rawTracker) == "" {
		rawTracker = req.Provider
	}
	inputs := collectTokenInputs(rawTracker, req.AccessToken, req.Tokens)
	if len(inputs) == 0 {
		return nil, errors.New("developer authentication required: send Authorization Bearer token or tracker token(s)")
	}

	verified, err := h.verifier.VerifyAll(r.Context(), inputs)
	if err != nil {
		return nil, err
	}
	return db.ResolveAndSyncUser(r.Context(), h.pool, verified)
}

func canManageClient(user *db.UserProfile, client *db.Client) bool {
	if user.ID == client.OwnerUserID {
		return true
	}
	return user.Role == "owner" || user.Role == "super_admin"
}

func generateSlug(name string) string {
	var b strings.Builder
	lastDash := false
	for _, r := range strings.ToLower(name) {
		if (r >= 'a' && r <= 'z') || (r >= '0' && r <= '9') {
			b.WriteRune(r)
			lastDash = false
		} else if !lastDash && b.Len() > 0 {
			b.WriteByte('-')
			lastDash = true
		}
		if b.Len() >= 36 {
			break
		}
	}
	base := strings.Trim(b.String(), "-")
	if len(base) < 2 {
		base = "app"
	}
	suffix, err := auth.GeneratePrefixedToken("", 3)
	if err != nil {
		return base + "-cli"
	}
	return base + "-" + suffix
}
