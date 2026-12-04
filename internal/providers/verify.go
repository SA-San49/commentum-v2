package providers

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net/http"
	"strconv"
	"strings"
	"sync"
	"time"
)

var (
	ErrUnsupportedProvider = errors.New("unsupported tracker (expected anilist, mal, or simkl)")
	ErrInvalidProviderAuth = errors.New("invalid or expired tracker access token")
)

type VerifiedAccount struct {
	Provider       string `json:"tracker"`
	ProviderUserID string `json:"tracker_user_id"`
	Username       string `json:"username"`
	AvatarURL      string `json:"avatar_url,omitempty"`
	BannerURL      string `json:"banner_url,omitempty"`
}

type TokenInput struct {
	Tracker     string `json:"tracker"`
	Provider    string `json:"provider,omitempty"`
	AccessToken string `json:"access_token"`
}

type Verifier struct {
	client        *http.Client
	simklClientID string
}

func NewVerifier(simklClientID string) *Verifier {
	return &Verifier{
		client:        &http.Client{Timeout: 8 * time.Second},
		simklClientID: simklClientID,
	}
}

// NormalizeProvider maps aliases (e.g. "myanimelist") to canonical provider names.
func NormalizeProvider(p string) (string, bool) {
	switch strings.ToLower(strings.TrimSpace(p)) {
	case "anilist":
		return "anilist", true
	case "mal", "myanimelist":
		return "mal", true
	case "simkl":
		return "simkl", true
	default:
		return "", false
	}
}

// VerifyAll validates one or more provider tokens concurrently.
// Fails if any token is invalid or if duplicate providers are supplied.
func (v *Verifier) VerifyAll(ctx context.Context, inputs []TokenInput) ([]VerifiedAccount, error) {
	if len(inputs) == 0 {
		return nil, errors.New("at least one provider token is required")
	}

	seen := make(map[string]struct{}, len(inputs))
	normalized := make([]TokenInput, len(inputs))
	for i, in := range inputs {
		raw := in.Tracker
		if strings.TrimSpace(raw) == "" {
			raw = in.Provider
		}
		p, ok := NormalizeProvider(raw)
		if !ok {
			return nil, ErrUnsupportedProvider
		}
		if strings.TrimSpace(in.AccessToken) == "" {
			return nil, ErrInvalidProviderAuth
		}
		if _, dup := seen[p]; dup {
			return nil, fmt.Errorf("duplicate tracker in request: %s", p)
		}
		seen[p] = struct{}{}
		normalized[i] = TokenInput{Tracker: p, Provider: p, AccessToken: strings.TrimSpace(in.AccessToken)}
	}

	results := make([]VerifiedAccount, len(normalized))
	errs := make([]error, len(normalized))
	var wg sync.WaitGroup

	for i, in := range normalized {
		wg.Add(1)
		go func(idx int, item TokenInput) {
			defer wg.Done()
			acct, err := v.Verify(ctx, item.Provider, item.AccessToken)
			if err != nil {
				errs[idx] = err
				return
			}
			results[idx] = *acct
		}(i, in)
	}
	wg.Wait()

	for _, err := range errs {
		if err != nil {
			return nil, err
		}
	}
	return results, nil
}

// Verify validates a single provider access token against AniList, MAL, or SIMKL.
func (v *Verifier) Verify(ctx context.Context, provider, accessToken string) (*VerifiedAccount, error) {
	p, ok := NormalizeProvider(provider)
	if !ok {
		return nil, ErrUnsupportedProvider
	}
	if strings.TrimSpace(accessToken) == "" {
		return nil, ErrInvalidProviderAuth
	}

	switch p {
	case "anilist":
		return v.verifyAniList(ctx, accessToken)
	case "mal":
		return v.verifyMAL(ctx, accessToken)
	case "simkl":
		return v.verifySIMKL(ctx, accessToken)
	default:
		return nil, ErrUnsupportedProvider
	}
}

func (v *Verifier) verifyAniList(ctx context.Context, token string) (*VerifiedAccount, error) {
	payload, _ := json.Marshal(map[string]string{
		"query": "query { Viewer { id name avatar { large } bannerImage } }",
	})
	req, err := http.NewRequestWithContext(ctx, http.MethodPost, "https://graphql.anilist.co", bytes.NewReader(payload))
	if err != nil {
		return nil, err
	}
	req.Header.Set("Content-Type", "application/json")
	req.Header.Set("Authorization", "Bearer "+token)

	resp, err := v.client.Do(req)
	if err != nil {
		return nil, fmt.Errorf("anilist request failed: %w", err)
	}
	defer resp.Body.Close()

	if resp.StatusCode != http.StatusOK {
		io.Copy(io.Discard, resp.Body)
		return nil, ErrInvalidProviderAuth
	}

	var parsed struct {
		Data struct {
			Viewer *struct {
				ID          int64  `json:"id"`
				Name        string `json:"name"`
				BannerImage string `json:"bannerImage"`
				Avatar      struct {
					Large string `json:"large"`
				} `json:"avatar"`
			} `json:"Viewer"`
		} `json:"data"`
	}
	if err := json.NewDecoder(resp.Body).Decode(&parsed); err != nil || parsed.Data.Viewer == nil || parsed.Data.Viewer.ID == 0 {
		return nil, ErrInvalidProviderAuth
	}

	viewer := parsed.Data.Viewer
	return &VerifiedAccount{
		Provider:       "anilist",
		ProviderUserID: strconv.FormatInt(viewer.ID, 10),
		Username:       viewer.Name,
		AvatarURL:      viewer.Avatar.Large,
		BannerURL:      viewer.BannerImage,
	}, nil
}

func (v *Verifier) verifyMAL(ctx context.Context, token string) (*VerifiedAccount, error) {
	req, err := http.NewRequestWithContext(ctx, http.MethodGet, "https://api.myanimelist.net/v2/users/@me?fields=picture", nil)
	if err != nil {
		return nil, err
	}
	req.Header.Set("Authorization", "Bearer "+token)

	resp, err := v.client.Do(req)
	if err != nil {
		return nil, fmt.Errorf("mal request failed: %w", err)
	}
	defer resp.Body.Close()

	if resp.StatusCode != http.StatusOK {
		io.Copy(io.Discard, resp.Body)
		return nil, ErrInvalidProviderAuth
	}

	var parsed struct {
		ID      int64  `json:"id"`
		Name    string `json:"name"`
		Picture string `json:"picture"`
	}
	if err := json.NewDecoder(resp.Body).Decode(&parsed); err != nil || parsed.ID == 0 {
		return nil, ErrInvalidProviderAuth
	}

	return &VerifiedAccount{
		Provider:       "mal",
		ProviderUserID: strconv.FormatInt(parsed.ID, 10),
		Username:       parsed.Name,
		AvatarURL:      parsed.Picture,
	}, nil
}

func (v *Verifier) verifySIMKL(ctx context.Context, token string) (*VerifiedAccount, error) {
	if v.simklClientID == "" {
		return nil, errors.New("SIMKL_CLIENT_ID is not configured on server")
	}
	req, err := http.NewRequestWithContext(ctx, http.MethodGet, "https://api.simkl.com/users/settings", nil)
	if err != nil {
		return nil, err
	}
	req.Header.Set("Authorization", "Bearer "+token)
	req.Header.Set("simkl-api-key", v.simklClientID)

	resp, err := v.client.Do(req)
	if err != nil {
		return nil, fmt.Errorf("simkl request failed: %w", err)
	}
	defer resp.Body.Close()

	if resp.StatusCode != http.StatusOK {
		io.Copy(io.Discard, resp.Body)
		return nil, ErrInvalidProviderAuth
	}

	var parsed struct {
		Account *struct {
			ID     json.Number `json:"id"`
			Avatar string      `json:"avatar"`
		} `json:"account"`
		User *struct {
			Name string `json:"name"`
		} `json:"user"`
	}
	if err := json.NewDecoder(resp.Body).Decode(&parsed); err != nil || parsed.Account == nil || parsed.Account.ID == "" {
		return nil, ErrInvalidProviderAuth
	}

	username := ""
	if parsed.User != nil {
		username = parsed.User.Name
	}
	if username == "" {
		username = "simkl_" + parsed.Account.ID.String()
	}

	return &VerifiedAccount{
		Provider:       "simkl",
		ProviderUserID: parsed.Account.ID.String(),
		Username:       username,
		AvatarURL:      parsed.Account.Avatar,
	}, nil
}
