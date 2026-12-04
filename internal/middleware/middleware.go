package middleware

import (
	"context"
	"encoding/json"
	"log"
	"net/http"
	"strings"
	"sync"
	"time"

	"commentum/internal/auth"
	"commentum/internal/config"
	"commentum/internal/db"
	"commentum/internal/providers"
	"github.com/jackc/pgx/v5/pgxpool"
)

type ctxKey int

const (
	ctxClient ctxKey = iota
	ctxUser
	ctxClaims
)

func ClientFromContext(ctx context.Context) (*db.Client, bool) {
	c, ok := ctx.Value(ctxClient).(*db.Client)
	return c, ok && c != nil
}

func UserFromContext(ctx context.Context) (*db.UserProfile, bool) {
	u, ok := ctx.Value(ctxUser).(*db.UserProfile)
	return u, ok && u != nil
}

func ClaimsFromContext(ctx context.Context) (*auth.Claims, bool) {
	c, ok := ctx.Value(ctxClaims).(*auth.Claims)
	return c, ok && c != nil
}

// ClientRateLimiter tracks per-client per-minute request counts in memory.
type ClientRateLimiter struct {
	mu      sync.Mutex
	windows map[int64]rateWindow
}

type rateWindow struct {
	count   int
	resetAt time.Time
}

func NewClientRateLimiter() *ClientRateLimiter {
	rl := &ClientRateLimiter{windows: make(map[int64]rateWindow)}
	go rl.cleanupLoop()
	return rl
}

func (rl *ClientRateLimiter) Allow(clientID int64, limitRPM int) bool {
	if limitRPM <= 0 {
		return true
	}
	now := time.Now()
	rl.mu.Lock()
	defer rl.mu.Unlock()

	w, exists := rl.windows[clientID]
	if !exists || now.After(w.resetAt) {
		rl.windows[clientID] = rateWindow{count: 1, resetAt: now.Add(time.Minute)}
		return true
	}
	if w.count >= limitRPM {
		return false
	}
	w.count++
	rl.windows[clientID] = w
	return true
}

func (rl *ClientRateLimiter) cleanupLoop() {
	ticker := time.NewTicker(5 * time.Minute)
	for range ticker.C {
		now := time.Now()
		rl.mu.Lock()
		for k, w := range rl.windows {
			if now.After(w.resetAt) {
				delete(rl.windows, k)
			}
		}
		rl.mu.Unlock()
	}
}

func CORS(next http.Handler) http.Handler {
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Access-Control-Allow-Origin", "*")
		w.Header().Set("Access-Control-Allow-Headers", "Content-Type, Authorization, X-Api-Token")
		w.Header().Set("Access-Control-Allow-Methods", "GET, POST, PUT, PATCH, DELETE, OPTIONS")

		if r.Method == http.MethodOptions {
			w.WriteHeader(http.StatusNoContent)
			return
		}
		next.ServeHTTP(w, r)
	})
}

type statusRecorder struct {
	http.ResponseWriter
	status int
}

func (sr *statusRecorder) WriteHeader(code int) {
	sr.status = code
	sr.ResponseWriter.WriteHeader(code)
}

func Logger(next http.Handler) http.Handler {
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		start := time.Now()
		rec := &statusRecorder{ResponseWriter: w, status: http.StatusOK}
		next.ServeHTTP(rec, r)
		log.Printf("%s %s %d (%s)", r.Method, r.URL.Path, rec.status, time.Since(start).Round(time.Millisecond))
	})
}

// RequireClient validates X-Api-Token (string token, or falls back to apiToken when omitted),
// verifies the client is active, and applies per-client rate limiting.
func RequireClient(pool *pgxpool.Pool, rl *ClientRateLimiter, apiToken string) func(http.Handler) http.Handler {
	apiToken = strings.TrimSpace(apiToken)
	return func(next http.Handler) http.Handler {
		return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			token := strings.TrimSpace(r.Header.Get("X-Api-Token"))
			if token == "" {
				token = apiToken
			}
			if token == "" {
				writeJSONError(w, http.StatusUnauthorized, "X-Api-Token header is required")
				return
			}
			client, err := db.GetClientByAPIToken(r.Context(), pool, token)
			if err != nil {
				writeJSONError(w, http.StatusUnauthorized, "invalid api_token")
				return
			}
			if client.Status != "active" {
				writeJSONError(w, http.StatusForbidden, "client is "+client.Status)
				return
			}
			if rl != nil && !rl.Allow(client.ID, client.RateLimitRPM) {
				writeJSONError(w, http.StatusTooManyRequests, "client rate limit exceeded")
				return
			}

			ctx := context.WithValue(r.Context(), ctxClient, client)
			next.ServeHTTP(w, r.WithContext(ctx))
		})
	}
}

// RequireAuth validates the Bearer Commentum JWT and loads the unified user from PostgreSQL.
func RequireAuth(pool *pgxpool.Pool, jwtSecret []byte) func(http.Handler) http.Handler {
	return func(next http.Handler) http.Handler {
		return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			rawAuth := r.Header.Get("Authorization")
			if !strings.HasPrefix(rawAuth, "Bearer ") {
				writeJSONError(w, http.StatusUnauthorized, "missing Bearer token")
				return
			}
			token := strings.TrimSpace(strings.TrimPrefix(rawAuth, "Bearer "))

			claims, err := auth.VerifyJWT(jwtSecret, token)
			if err != nil {
				writeJSONError(w, http.StatusUnauthorized, err.Error())
				return
			}

			// If this route is scoped to a client app, prevent cross-client token replay.
			if client, ok := ClientFromContext(r.Context()); ok && claims.ClientID > 0 && claims.ClientID != client.ID {
				writeJSONError(w, http.StatusUnauthorized, "token was not issued for this client")
				return
			}

			if claims.SessionNum > 0 {
				active, err := db.IsSessionNumActive(r.Context(), pool, claims.SessionNum)
				if err != nil || !active {
					writeJSONError(w, http.StatusUnauthorized, "session revoked or expired")
					return
				}
			}

			user, err := db.GetUserProfile(r.Context(), pool, claims.UserID)
			if err != nil {
				writeJSONError(w, http.StatusUnauthorized, "user not found")
				return
			}

			ctx := context.WithValue(r.Context(), ctxClaims, claims)
			ctx = context.WithValue(ctx, ctxUser, user)
			next.ServeHTTP(w, r.WithContext(ctx))
		})
	}
}

// OptionalAuth behaves like RequireAuth when Authorization is provided, and passes through for guests.
func OptionalAuth(pool *pgxpool.Pool, jwtSecret []byte) func(http.Handler) http.Handler {
	strict := RequireAuth(pool, jwtSecret)
	return func(next http.Handler) http.Handler {
		return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			if strings.TrimSpace(r.Header.Get("Authorization")) == "" {
				next.ServeHTTP(w, r)
				return
			}
			strict(next).ServeHTTP(w, r)
		})
	}
}

// AuthenticateTrackerToken verifies a raw tracker token (anilist/mal/simkl), syncs the unified user,
// and silently stores the encrypted tracker token at rest.
func AuthenticateTrackerToken(ctx context.Context, pool *pgxpool.Pool, verifier *providers.Verifier, cfg *config.Config, rawTracker, rawToken string) (*db.UserProfile, error) {
	if verifier == nil {
		return nil, providers.ErrInvalidProviderAuth
	}
	accounts, err := verifier.VerifyAll(ctx, []providers.TokenInput{{
		Tracker:     strings.TrimSpace(rawTracker),
		AccessToken: strings.TrimSpace(rawToken),
	}})
	if err != nil {
		return nil, err
	}
	acct := accounts[0]
	user, err := db.ResolveAndSyncUser(ctx, pool, accounts)
	if err != nil {
		return nil, err
	}
	if cfg != nil {
		encKey := auth.DeriveEncryptionKey(cfg.EncryptionKey, cfg.JWTSecret)
		if enc, err := auth.EncryptSecret(encKey, strings.TrimSpace(rawToken)); err == nil {
			_ = db.SaveTrackerToken(ctx, pool, user.ID, acct.Provider, enc)
		}
	}
	return user, nil
}

// RequireAuthOrTracker accepts either Authorization: Bearer <JWT> OR X-Tracker + X-Tracker-Token headers.
func RequireAuthOrTracker(pool *pgxpool.Pool, verifier *providers.Verifier, cfg *config.Config) func(http.Handler) http.Handler {
	strict := RequireAuth(pool, cfg.JWTSecret)
	return func(next http.Handler) http.Handler {
		return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			if strings.HasPrefix(r.Header.Get("Authorization"), "Bearer ") {
				strict(next).ServeHTTP(w, r)
				return
			}
			tracker := strings.TrimSpace(r.Header.Get("X-Tracker"))
			tok := strings.TrimSpace(r.Header.Get("X-Tracker-Token"))
			if tracker != "" && tok != "" {
				user, err := AuthenticateTrackerToken(r.Context(), pool, verifier, cfg, tracker, tok)
				if err != nil {
					writeJSONError(w, http.StatusUnauthorized, err.Error())
					return
				}
				ctx := context.WithValue(r.Context(), ctxUser, user)
				next.ServeHTTP(w, r.WithContext(ctx))
				return
			}
			writeJSONError(w, http.StatusUnauthorized, "missing Bearer token or X-Tracker + X-Tracker-Token headers")
		})
	}
}

// OptionalAuthOrTracker authenticates via Bearer JWT or X-Tracker/X-Tracker-Token headers when present,
// allowing form endpoints to inspect body tracker tokens if headers were omitted.
func OptionalAuthOrTracker(pool *pgxpool.Pool, verifier *providers.Verifier, cfg *config.Config) func(http.Handler) http.Handler {
	authOrTracker := RequireAuthOrTracker(pool, verifier, cfg)
	return func(next http.Handler) http.Handler {
		return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			hasBearer := strings.TrimSpace(r.Header.Get("Authorization")) != ""
			hasTrackerHdr := strings.TrimSpace(r.Header.Get("X-Tracker")) != "" && strings.TrimSpace(r.Header.Get("X-Tracker-Token")) != ""
			if !hasBearer && !hasTrackerHdr {
				next.ServeHTTP(w, r)
				return
			}
			authOrTracker(next).ServeHTTP(w, r)
		})
	}
}

// RequireMinRole enforces a minimum staff role on top of RequireAuth.
func RequireMinRole(minRole string) func(http.Handler) http.Handler {
	minRank := db.RoleRank(minRole)
	return func(next http.Handler) http.Handler {
		return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			user, ok := UserFromContext(r.Context())
			if !ok {
				writeJSONError(w, http.StatusUnauthorized, "unauthorized")
				return
			}
			if db.RoleRank(user.Role) < minRank {
				writeJSONError(w, http.StatusForbidden, "insufficient permissions")
				return
			}
			next.ServeHTTP(w, r)
		})
	}
}

func writeJSONError(w http.ResponseWriter, status int, msg string) {
	w.Header().Set("Content-Type", "application/json")
	w.WriteHeader(status)
	_ = json.NewEncoder(w).Encode(map[string]any{
		"success": false,
		"error":   msg,
	})
}
