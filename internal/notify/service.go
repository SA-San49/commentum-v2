package notify

import (
	"bytes"
	"context"
	"crypto"
	"crypto/rand"
	"crypto/rsa"
	"crypto/sha256"
	"crypto/x509"
	"encoding/base64"
	"encoding/json"
	"encoding/pem"
	"fmt"
	"io"
	"log"
	"net/http"
	"net/url"
	"regexp"
	"strings"
	"sync"
	"time"

	"commentum/internal/config"
	"commentum/internal/db"

	"github.com/jackc/pgx/v5/pgxpool"
)

type TypeMeta struct {
	Type       string `json:"type"`
	Category   string `json:"category"`
	Preference string `json:"preference"`
	ForceSend  bool   `json:"force_send"`
}

var AllTypes = []TypeMeta{
	{Type: "comment_created", Category: "comments", Preference: "notify_on_recent_comment"},
	{Type: "comment_reply", Category: "comments", Preference: "notify_on_reply"},
	{Type: "user_mentioned", Category: "comments", Preference: "notify_on_mention"},
	{Type: "comment_deleted", Category: "moderation", Preference: "notify_on_comment_delete"},
	{Type: "comment_pinned", Category: "moderation", Preference: "notify_on_mod_action"},
	{Type: "comment_unpinned", Category: "moderation", Preference: "notify_on_mod_action"},
	{Type: "comment_locked", Category: "moderation", Preference: "notify_on_mod_action"},
	{Type: "comment_unlocked", Category: "moderation", Preference: "notify_on_mod_action"},
	{Type: "vote_cast", Category: "votes", Preference: "notify_on_vote"},
	{Type: "vote_removed", Category: "votes", Preference: "notify_on_vote"},
	{Type: "report_filed", Category: "reports", Preference: "notify_on_mod_action"},
	{Type: "report_resolved", Category: "reports", Preference: "notify_on_mod_action"},
	{Type: "report_dismissed", Category: "reports", Preference: "notify_on_mod_action"},
	{Type: "user_warned", Category: "moderation", Preference: "notify_on_mod_action", ForceSend: true},
	{Type: "user_unwarned", Category: "moderation", Preference: "notify_on_mod_action", ForceSend: true},
	{Type: "user_muted", Category: "moderation", Preference: "notify_on_mod_action", ForceSend: true},
	{Type: "user_unmuted", Category: "moderation", Preference: "notify_on_mod_action", ForceSend: true},
	{Type: "user_banned", Category: "moderation", Preference: "notify_on_mod_action", ForceSend: true},
	{Type: "user_unbanned", Category: "moderation", Preference: "notify_on_mod_action", ForceSend: true},
	{Type: "announcement_published", Category: "announcements", Preference: "notify_on_announcement"},
	{Type: "access_request_approved", Category: "requests", Preference: "notify_on_mod_action", ForceSend: true},
	{Type: "access_request_rejected", Category: "requests", Preference: "notify_on_mod_action", ForceSend: true},
}

var validTypeMap = func() map[string]TypeMeta {
	m := make(map[string]TypeMeta, len(AllTypes))
	for _, t := range AllTypes {
		m[t.Type] = t
	}
	return m
}()

func IsValidType(t string) bool {
	_, ok := validTypeMap[t]
	return ok
}

type Event struct {
	Type         string
	TargetUserID int64
	ClientID     *int64
	ActorID      *int64
	ActorName    string
	CommentID    *int64
	MediaID      *int64
	Title        string
	Body         string
	Metadata     map[string]any
}

type Service struct {
	pool        *pgxpool.Pool
	httpClient  *http.Client
	projectID   string
	clientEmail string
	privateKey  *rsa.PrivateKey

	tokenMu     sync.Mutex
	accessToken string
	tokenExpiry time.Time
}

func NewService(pool *pgxpool.Pool, cfg *config.Config) *Service {
	s := &Service{
		pool:       pool,
		httpClient: &http.Client{Timeout: 10 * time.Second},
	}
	if !cfg.FCMEnabled {
		return s
	}
	s.projectID = strings.TrimSpace(cfg.FCMProjectID)
	s.clientEmail = strings.TrimSpace(cfg.FCMClientEmail)
	if rawKey := strings.TrimSpace(cfg.FCMPrivateKey); rawKey != "" {
		normalized := strings.ReplaceAll(rawKey, `\n`, "\n")
		if pk, err := parseRSAPrivateKey(normalized); err == nil {
			s.privateKey = pk
		} else {
			log.Printf("[FCM] disabled: invalid FCM_PRIVATE_KEY (%v)", err)
		}
	}
	return s
}

func (s *Service) FCMEnabled() bool {
	return s.projectID != "" && s.clientEmail != "" && s.privateKey != nil
}

// DispatchAsync saves the in-app notification and sends FCM pushes in the background.
func (s *Service) DispatchAsync(ev Event) {
	go func() {
		ctx, cancel := context.WithTimeout(context.Background(), 15*time.Second)
		defer cancel()
		if err := s.Dispatch(ctx, ev); err != nil {
			log.Printf("[notify] dispatch %s to user %d failed: %v", ev.Type, ev.TargetUserID, err)
		}
	}()
}

func (s *Service) Dispatch(ctx context.Context, ev Event) error {
	if ev.ActorID != nil && *ev.ActorID == ev.TargetUserID {
		return nil
	}
	prefs, err := db.GetNotificationPreferences(ctx, s.pool, ev.TargetUserID)
	if err != nil {
		return err
	}
	if !shouldNotify(ev.Type, prefs) {
		return nil
	}

	metaBytes, _ := json.Marshal(ev.Metadata)
	notifID, err := db.InsertNotification(ctx, s.pool, db.InsertNotificationParams{
		UserID:    ev.TargetUserID,
		ClientID:  ev.ClientID,
		Type:      ev.Type,
		Title:     ev.Title,
		Body:      ev.Body,
		ActorID:   ev.ActorID,
		CommentID: ev.CommentID,
		MediaID:   ev.MediaID,
		Metadata:  metaBytes,
	})
	if err != nil {
		return err
	}

	if !s.FCMEnabled() {
		return nil
	}
	tokens, err := db.ListActiveFCMTokenStrings(ctx, s.pool, ev.TargetUserID)
	if err != nil || len(tokens) == 0 {
		return err
	}

	dataPayload := map[string]string{
		"notification_id": fmt.Sprintf("%d", notifID),
		"type":            ev.Type,
	}
	if ev.CommentID != nil {
		dataPayload["comment_id"] = fmt.Sprintf("%d", *ev.CommentID)
	}
	if ev.MediaID != nil {
		if extIDs, merr := db.GetMediaExternalIDs(ctx, s.pool, *ev.MediaID); merr == nil && len(extIDs) > 0 {
			if encoded, jerr := json.Marshal(extIDs); jerr == nil {
				dataPayload["media_ids"] = string(encoded)
			}
			for tracker, extID := range extIDs {
				dataPayload[tracker+"_media_id"] = extID
			}
		}
	}

	for _, tok := range tokens {
		_ = s.sendFCMMessage(ctx, tok, ev.Title, ev.Body, dataPayload)
	}
	return nil
}

func shouldNotify(eventType string, p db.NotificationPreferences) bool {
	meta, ok := validTypeMap[eventType]
	if ok && meta.ForceSend {
		return true
	}
	switch meta.Preference {
	case "notify_on_reply":
		return bool(p.NotifyOnReply)
	case "notify_on_vote":
		return bool(p.NotifyOnVote)
	case "notify_on_mention":
		return bool(p.NotifyOnMention)
	case "notify_on_announcement":
		return bool(p.NotifyOnAnnouncement)
	case "notify_on_recent_comment":
		return bool(p.NotifyOnRecentComment)
	case "notify_on_comment_delete":
		return bool(p.NotifyOnCommentDelete)
	case "notify_on_mod_action":
		return bool(p.NotifyOnModAction)
	default:
		return true
	}
}

func (s *Service) sendFCMMessage(ctx context.Context, deviceToken, title, body string, data map[string]string) error {
	accessToken, err := s.getAccessToken(ctx)
	if err != nil {
		return err
	}

	payload := map[string]any{
		"message": map[string]any{
			"token": deviceToken,
			"notification": map[string]string{
				"title": title,
				"body":  body,
			},
			"data": data,
		},
	}
	raw, _ := json.Marshal(payload)

	endpoint := fmt.Sprintf("https://fcm.googleapis.com/v1/projects/%s/messages:send", url.PathEscape(s.projectID))
	req, err := http.NewRequestWithContext(ctx, http.MethodPost, endpoint, bytes.NewReader(raw))
	if err != nil {
		return err
	}
	req.Header.Set("Content-Type", "application/json")
	req.Header.Set("Authorization", "Bearer "+accessToken)

	resp, err := s.httpClient.Do(req)
	if err != nil {
		return err
	}
	defer resp.Body.Close()
	io.Copy(io.Discard, resp.Body)

	if resp.StatusCode == http.StatusNotFound || resp.StatusCode == http.StatusGone {
		_ = db.DeactivateFCMToken(ctx, s.pool, deviceToken)
	}
	return nil
}

func (s *Service) getAccessToken(ctx context.Context) (string, error) {
	s.tokenMu.Lock()
	if s.accessToken != "" && time.Now().Add(5*time.Minute).Before(s.tokenExpiry) {
		tok := s.accessToken
		s.tokenMu.Unlock()
		return tok, nil
	}
	s.tokenMu.Unlock()

	now := time.Now()
	headerB64 := base64.RawURLEncoding.EncodeToString([]byte(`{"alg":"RS256","typ":"JWT"}`))
	claimsBytes, _ := json.Marshal(map[string]any{
		"iss":   s.clientEmail,
		"scope": "https://www.googleapis.com/auth/firebase.messaging",
		"aud":   "https://oauth2.googleapis.com/token",
		"iat":   now.Unix(),
		"exp":   now.Add(time.Hour).Unix(),
	})
	signingInput := headerB64 + "." + base64.RawURLEncoding.EncodeToString(claimsBytes)

	digest := sha256.Sum256([]byte(signingInput))
	sig, err := rsa.SignPKCS1v15(rand.Reader, s.privateKey, crypto.SHA256, digest[:])
	if err != nil {
		return "", err
	}
	assertion := signingInput + "." + base64.RawURLEncoding.EncodeToString(sig)

	form := url.Values{}
	form.Set("grant_type", "urn:ietf:params:oauth:grant-type:jwt-bearer")
	form.Set("assertion", assertion)

	req, err := http.NewRequestWithContext(ctx, http.MethodPost, "https://oauth2.googleapis.com/token", strings.NewReader(form.Encode()))
	if err != nil {
		return "", err
	}
	req.Header.Set("Content-Type", "application/x-www-form-urlencoded")

	resp, err := s.httpClient.Do(req)
	if err != nil {
		return "", err
	}
	defer resp.Body.Close()
	if resp.StatusCode != http.StatusOK {
		return "", fmt.Errorf("oauth2 token status %d", resp.StatusCode)
	}

	var tokResp struct {
		AccessToken string `json:"access_token"`
		ExpiresIn   int    `json:"expires_in"`
	}
	if err := json.NewDecoder(resp.Body).Decode(&tokResp); err != nil || tokResp.AccessToken == "" {
		return "", fmt.Errorf("invalid oauth2 token response")
	}

	s.tokenMu.Lock()
	s.accessToken = tokResp.AccessToken
	s.tokenExpiry = now.Add(time.Duration(tokResp.ExpiresIn) * time.Second)
	s.tokenMu.Unlock()
	return tokResp.AccessToken, nil
}

func parseRSAPrivateKey(pemStr string) (*rsa.PrivateKey, error) {
	block, _ := pem.Decode([]byte(pemStr))
	if block == nil {
		return nil, fmt.Errorf("no PEM block found")
	}
	if key, err := x509.ParsePKCS8PrivateKey(block.Bytes); err == nil {
		if rsaKey, ok := key.(*rsa.PrivateKey); ok {
			return rsaKey, nil
		}
		return nil, fmt.Errorf("not an RSA key")
	}
	return x509.ParsePKCS1PrivateKey(block.Bytes)
}

var mentionRe = regexp.MustCompile(`@([A-Za-z0-9_.-]{2,32})`)

func ExtractMentions(content string) []string {
	matches := mentionRe.FindAllStringSubmatch(content, 20)
	seen := make(map[string]struct{}, len(matches))
	out := make([]string, 0, len(matches))
	for _, m := range matches {
		if len(m) < 2 {
			continue
		}
		name := strings.ToLower(m[1])
		if _, ok := seen[name]; !ok {
			seen[name] = struct{}{}
			out = append(out, name)
		}
	}
	return out
}

func Preview(content string, maxLen int) string {
	clean := strings.Join(strings.Fields(content), " ")
	runes := []rune(clean)
	if len(runes) <= maxLen {
		return clean
	}
	return string(runes[:maxLen]) + "..."
}
