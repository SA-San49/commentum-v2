package providers

import (
	"bytes"
	"context"
	"crypto/hmac"
	"crypto/rand"
	"crypto/sha256"
	"crypto/subtle"
	"encoding/base64"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net/http"
	"net/url"
	"strings"
	"time"
)

var (
	ErrOAuthNotConfigured = errors.New("oauth credentials are not configured for this provider")
	ErrInvalidOAuthState  = errors.New("invalid or expired oauth state")
	ErrOAuthExchange      = errors.New("failed to exchange oauth authorization code")
)

type OAuthConfig struct {
	AniListClientID     string
	AniListClientSecret string
	MALClientID         string
	MALClientSecret     string
	SimklClientID       string
	SimklClientSecret   string
	DiscordClientID     string
	DiscordClientSecret string
	DefaultRedirectURI  string
	StateSecret         []byte
}

// NormalizeOAuthProvider accepts anilist, mal, simkl, or discord for web OAuth flows.
func NormalizeOAuthProvider(p string) (string, bool) {
	if strings.EqualFold(strings.TrimSpace(p), "discord") {
		return "discord", true
	}
	return NormalizeProvider(p)
}

type OAuthService struct {
	cfg    OAuthConfig
	client *http.Client
}

func NewOAuthService(cfg OAuthConfig) *OAuthService {
	return &OAuthService{
		cfg:    cfg,
		client: &http.Client{Timeout: 12 * time.Second},
	}
}

type OAuthStatePayload struct {
	Provider     string `json:"p"`
	RedirectURI  string `json:"r"`
	CodeVerifier string `json:"v,omitempty"`
	Exp          int64  `json:"exp"`
}

type AuthorizeResult struct {
	Provider    string `json:"tracker"`
	AuthURL     string `json:"auth_url"`
	State       string `json:"state"`
	RedirectURI string `json:"redirect_uri"`
}

func (s *OAuthService) BuildAuthorizeURL(rawProvider, redirectURI string) (*AuthorizeResult, error) {
	provider, ok := NormalizeOAuthProvider(rawProvider)
	if !ok {
		return nil, ErrUnsupportedProvider
	}

	redir := strings.TrimSpace(redirectURI)
	if redir == "" {
		redir = strings.TrimSpace(s.cfg.DefaultRedirectURI)
	}
	redir = strings.ReplaceAll(redir, "{provider}", provider)
	if redir == "" {
		return nil, errors.New("redirect_uri is required (or set OAUTH_REDIRECT_URI)")
	}

	var verifier string
	if provider == "mal" {
		b := make([]byte, 32)
		if _, err := rand.Read(b); err != nil {
			return nil, err
		}
		verifier = base64.RawURLEncoding.EncodeToString(b)
	}

	state, err := s.signState(OAuthStatePayload{
		Provider:     provider,
		RedirectURI:  redir,
		CodeVerifier: verifier,
		Exp:          time.Now().Add(15 * time.Minute).Unix(),
	})
	if err != nil {
		return nil, err
	}

	var authURL string
	switch provider {
	case "anilist":
		if s.cfg.AniListClientID == "" {
			return nil, ErrOAuthNotConfigured
		}
		q := url.Values{}
		q.Set("client_id", s.cfg.AniListClientID)
		q.Set("redirect_uri", redir)
		q.Set("response_type", "code")
		q.Set("state", state)
		authURL = "https://anilist.co/api/v2/oauth/authorize?" + q.Encode()

	case "mal":
		if s.cfg.MALClientID == "" {
			return nil, ErrOAuthNotConfigured
		}
		// MAL supports plain PKCE code_challenge == code_verifier (43-128 chars)
		q := url.Values{}
		q.Set("response_type", "code")
		q.Set("client_id", s.cfg.MALClientID)
		q.Set("redirect_uri", redir)
		q.Set("code_challenge", verifier)
		q.Set("code_challenge_method", "plain")
		q.Set("state", state)
		authURL = "https://myanimelist.net/v1/oauth2/authorize?" + q.Encode()

	case "simkl":
		if s.cfg.SimklClientID == "" {
			return nil, ErrOAuthNotConfigured
		}
		q := url.Values{}
		q.Set("response_type", "code")
		q.Set("client_id", s.cfg.SimklClientID)
		q.Set("redirect_uri", redir)
		q.Set("state", state)
		authURL = "https://simkl.com/oauth/authorize?" + q.Encode()

	case "discord":
		if s.cfg.DiscordClientID == "" {
			return nil, ErrOAuthNotConfigured
		}
		q := url.Values{}
		q.Set("response_type", "code")
		q.Set("client_id", s.cfg.DiscordClientID)
		q.Set("redirect_uri", redir)
		q.Set("scope", "identify")
		q.Set("state", state)
		authURL = "https://discord.com/oauth2/authorize?" + q.Encode()
	}

	return &AuthorizeResult{
		Provider:    provider,
		AuthURL:     authURL,
		State:       state,
		RedirectURI: redir,
	}, nil
}

func (s *OAuthService) ExchangeCode(ctx context.Context, rawProvider, code, rawState, redirectOverride string) (string, string, error) {
	provider, ok := NormalizeOAuthProvider(rawProvider)
	if !ok {
		return "", "", ErrUnsupportedProvider
	}
	code = strings.TrimSpace(code)
	if code == "" {
		return "", "", errors.New("authorization code is required")
	}

	var st OAuthStatePayload
	if strings.TrimSpace(rawState) != "" {
		parsed, err := s.verifyState(rawState)
		if err != nil {
			return "", "", err
		}
		if parsed.Provider != provider {
			return "", "", ErrInvalidOAuthState
		}
		st = *parsed
	}

	redir := strings.TrimSpace(redirectOverride)
	if redir == "" {
		redir = st.RedirectURI
	}
	if redir == "" {
		redir = strings.TrimSpace(s.cfg.DefaultRedirectURI)
	}
	if redir == "" {
		return "", "", errors.New("redirect_uri is required")
	}

	switch provider {
	case "anilist":
		if s.cfg.AniListClientID == "" || s.cfg.AniListClientSecret == "" {
			return "", "", ErrOAuthNotConfigured
		}
		tok, err := s.exchangeJSON(ctx, "https://anilist.co/api/v2/oauth/token", map[string]string{
			"grant_type":    "authorization_code",
			"client_id":     s.cfg.AniListClientID,
			"client_secret": s.cfg.AniListClientSecret,
			"redirect_uri":  redir,
			"code":          code,
		})
		return provider, tok, err

	case "mal":
		if s.cfg.MALClientID == "" || s.cfg.MALClientSecret == "" {
			return "", "", ErrOAuthNotConfigured
		}
		if st.CodeVerifier == "" {
			return "", "", errors.New("valid state with PKCE code_verifier is required for MAL")
		}
		tok, err := s.exchangeForm(ctx, "https://myanimelist.net/v1/oauth2/token", url.Values{
			"grant_type":    {"authorization_code"},
			"client_id":     {s.cfg.MALClientID},
			"client_secret": {s.cfg.MALClientSecret},
			"redirect_uri":  {redir},
			"code":          {code},
			"code_verifier": {st.CodeVerifier},
		})
		return provider, tok, err

	case "simkl":
		if s.cfg.SimklClientID == "" || s.cfg.SimklClientSecret == "" {
			return "", "", ErrOAuthNotConfigured
		}
		tok, err := s.exchangeJSON(ctx, "https://api.simkl.com/oauth/token", map[string]string{
			"grant_type":    "authorization_code",
			"client_id":     s.cfg.SimklClientID,
			"client_secret": s.cfg.SimklClientSecret,
			"redirect_uri":  redir,
			"code":          code,
		})
		return provider, tok, err

	case "discord":
		if s.cfg.DiscordClientID == "" || s.cfg.DiscordClientSecret == "" {
			return "", "", ErrOAuthNotConfigured
		}
		tok, err := s.exchangeForm(ctx, "https://discord.com/api/v10/oauth2/token", url.Values{
			"grant_type":    {"authorization_code"},
			"client_id":     {s.cfg.DiscordClientID},
			"client_secret": {s.cfg.DiscordClientSecret},
			"redirect_uri":  {redir},
			"code":          {code},
		})
		return provider, tok, err

	default:
		return "", "", ErrUnsupportedProvider
	}
}

type DiscordOAuthUser struct {
	ID         string
	Username   string
	GlobalName string
	AvatarURL  string
}

// FetchDiscordMe verifies a user-level Discord OAuth access token via Discord's /users/@me endpoint.
func (s *OAuthService) FetchDiscordMe(ctx context.Context, accessToken string) (*DiscordOAuthUser, error) {
	req, err := http.NewRequestWithContext(ctx, http.MethodGet, "https://discord.com/api/v10/users/@me", nil)
	if err != nil {
		return nil, err
	}
	req.Header.Set("Authorization", "Bearer "+strings.TrimSpace(accessToken))
	req.Header.Set("Accept", "application/json")
	resp, err := s.client.Do(req)
	if err != nil {
		return nil, err
	}
	defer resp.Body.Close()
	if resp.StatusCode >= 300 {
		return nil, ErrInvalidProviderAuth
	}
	var raw struct {
		ID         string `json:"id"`
		Username   string `json:"username"`
		GlobalName string `json:"global_name"`
		Avatar     string `json:"avatar"`
	}
	if err := json.NewDecoder(resp.Body).Decode(&raw); err != nil || raw.ID == "" {
		return nil, ErrInvalidProviderAuth
	}
	avatarURL := ""
	if raw.Avatar != "" {
		ext := "png"
		if strings.HasPrefix(raw.Avatar, "a_") {
			ext = "gif"
		}
		avatarURL = fmt.Sprintf("https://cdn.discordapp.com/avatars/%s/%s.%s", raw.ID, raw.Avatar, ext)
	}
	return &DiscordOAuthUser{
		ID:         raw.ID,
		Username:   raw.Username,
		GlobalName: raw.GlobalName,
		AvatarURL:  avatarURL,
	}, nil
}

func (s *OAuthService) exchangeJSON(ctx context.Context, endpoint string, body map[string]string) (string, error) {
	raw, _ := json.Marshal(body)
	req, err := http.NewRequestWithContext(ctx, http.MethodPost, endpoint, bytes.NewReader(raw))
	if err != nil {
		return "", err
	}
	req.Header.Set("Content-Type", "application/json")
	req.Header.Set("Accept", "application/json")
	return s.parseTokenResp(req)
}

func (s *OAuthService) exchangeForm(ctx context.Context, endpoint string, form url.Values) (string, error) {
	req, err := http.NewRequestWithContext(ctx, http.MethodPost, endpoint, strings.NewReader(form.Encode()))
	if err != nil {
		return "", err
	}
	req.Header.Set("Content-Type", "application/x-www-form-urlencoded")
	req.Header.Set("Accept", "application/json")
	return s.parseTokenResp(req)
}

func (s *OAuthService) parseTokenResp(req *http.Request) (string, error) {
	resp, err := s.client.Do(req)
	if err != nil {
		return "", fmt.Errorf("%w: %v", ErrOAuthExchange, err)
	}
	defer resp.Body.Close()
	raw, _ := io.ReadAll(io.LimitReader(resp.Body, 16384))
	if resp.StatusCode >= 300 {
		return "", fmt.Errorf("%w (HTTP %d)", ErrOAuthExchange, resp.StatusCode)
	}
	var parsed struct {
		AccessToken string `json:"access_token"`
	}
	if err := json.Unmarshal(raw, &parsed); err != nil || strings.TrimSpace(parsed.AccessToken) == "" {
		return "", ErrOAuthExchange
	}
	return parsed.AccessToken, nil
}

func (s *OAuthService) signState(p OAuthStatePayload) (string, error) {
	raw, err := json.Marshal(p)
	if err != nil {
		return "", err
	}
	enc := base64.RawURLEncoding.EncodeToString(raw)
	mac := hmac.New(sha256.New, s.cfg.StateSecret)
	mac.Write([]byte(enc))
	sig := base64.RawURLEncoding.EncodeToString(mac.Sum(nil))
	return enc + "." + sig, nil
}

func (s *OAuthService) verifyState(token string) (*OAuthStatePayload, error) {
	parts := strings.Split(strings.TrimSpace(token), ".")
	if len(parts) != 2 {
		return nil, ErrInvalidOAuthState
	}
	mac := hmac.New(sha256.New, s.cfg.StateSecret)
	mac.Write([]byte(parts[0]))
	expectedSig := base64.RawURLEncoding.EncodeToString(mac.Sum(nil))
	if subtle.ConstantTimeCompare([]byte(parts[1]), []byte(expectedSig)) != 1 {
		return nil, ErrInvalidOAuthState
	}
	raw, err := base64.RawURLEncoding.DecodeString(parts[0])
	if err != nil {
		return nil, ErrInvalidOAuthState
	}
	var p OAuthStatePayload
	if err := json.Unmarshal(raw, &p); err != nil {
		return nil, ErrInvalidOAuthState
	}
	if time.Now().Unix() > p.Exp {
		return nil, ErrInvalidOAuthState
	}
	return &p, nil
}
