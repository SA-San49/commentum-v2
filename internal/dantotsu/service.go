package dantotsu

import (
	"bytes"
	"context"
	"encoding/json"
	"fmt"
	"io"
	"log"
	"net/http"
	"net/url"
	"strconv"
	"strings"
	"sync"
	"time"

	"commentum/internal/config"
	"commentum/internal/db"

	"github.com/jackc/pgx/v5/pgxpool"
)

const (
	apiBase           = "https://api.dantotsu.app"
	danTokenFreshness = 5 * 24 * time.Hour // Proactively refresh before Dantotsu's 7-day JWT expiry
)

type AuthResult struct {
	AuthToken string
	UserID    string
	Username  string
	IsMod     bool
	IsAdmin   bool
}

type danComment struct {
	CommentID         int64  `json:"comment_id"`
	UserID            any    `json:"user_id"`
	Username          string `json:"username"`
	ProfilePictureURL string `json:"profile_picture_url"`
	Content           string `json:"content"`
	Tag               *int   `json:"tag"`
	ParentCommentID   *int64 `json:"parent_comment_id"`
	ReplyCount        int    `json:"reply_count"`
	Upvotes           int    `json:"upvotes"`
	Downvotes         int    `json:"downvotes"`
	Deleted           bool   `json:"deleted"`
	IsMod             bool   `json:"is_mod"`
	IsAdmin           bool   `json:"is_admin"`
	Timestamp         string `json:"timestamp"`
}

type cachedAuth struct {
	res       AuthResult
	expiresAt time.Time
}

type Service struct {
	pool       *pgxpool.Pool
	httpClient *http.Client
	enabled    bool
	appAuth    string
	modALToken string

	mu            sync.Mutex
	rateLimitedTo time.Time
	tokenCache    map[string]cachedAuth
	mediaCooldown map[string]time.Time
}

func NewService(pool *pgxpool.Pool, cfg *config.Config) *Service {
	return &Service{
		pool:          pool,
		httpClient:    &http.Client{Timeout: 15 * time.Second},
		enabled:       cfg.DantotsuEnabled,
		appAuth:       cfg.DantotsuAppAuth,
		modALToken:    cfg.DantotsuModToken,
		tokenCache:    make(map[string]cachedAuth),
		mediaCooldown: make(map[string]time.Time),
	}
}

func (s *Service) Enabled() bool { return s != nil && s.enabled && s.appAuth != "" }

func (s *Service) IsRateLimited() bool {
	s.mu.Lock()
	defer s.mu.Unlock()
	return time.Now().Before(s.rateLimitedTo)
}

func (s *Service) AuthenticateAsync(userID int64, anilistToken string) {
	if !s.Enabled() || anilistToken == "" {
		return
	}
	go func() {
		ctx, cancel := context.WithTimeout(context.Background(), 15*time.Second)
		defer cancel()
		_, _ = s.Authenticate(ctx, &userID, anilistToken)
	}()
}

func (s *Service) Authenticate(ctx context.Context, userID *int64, anilistToken string) (*AuthResult, error) {
	if !s.Enabled() || anilistToken == "" {
		return nil, nil
	}

	s.mu.Lock()
	if c, ok := s.tokenCache[anilistToken]; ok && time.Now().Before(c.expiresAt) {
		res := c.res
		s.mu.Unlock()
		return &res, nil
	}
	s.mu.Unlock()

	bodyBytes, _ := json.Marshal(map[string]string{"token": anilistToken})
	resp, err := s.doRequest(ctx, http.MethodPost, apiBase+"/authenticate", map[string]string{
		"Content-Type": "application/json",
	}, bytes.NewReader(bodyBytes), true)
	if err != nil {
		return nil, err
	}
	defer resp.Body.Close()
	if resp.StatusCode >= 300 {
		io.Copy(io.Discard, resp.Body)
		return nil, fmt.Errorf("dantotsu auth HTTP %d", resp.StatusCode)
	}

	var authResp struct {
		AuthToken string `json:"authToken"`
		User      struct {
			ID       any    `json:"id"`
			UserID   any    `json:"user_id"`
			Username string `json:"username"`
			IsMod    any    `json:"is_mod"`
			IsAdmin  any    `json:"is_admin"`
		} `json:"user"`
	}
	if err := json.NewDecoder(resp.Body).Decode(&authResp); err != nil || authResp.AuthToken == "" {
		return nil, fmt.Errorf("invalid dantotsu auth response")
	}

	uid := firstNonEmptyStr(anyToString(authResp.User.UserID), anyToString(authResp.User.ID))
	isMod := truthy(authResp.User.IsMod)
	isAdmin := truthy(authResp.User.IsAdmin)

	// /user returns authoritative mod/admin flags
	if uResp, err := s.doRequest(ctx, http.MethodGet, apiBase+"/user", map[string]string{
		"Authorization": authResp.AuthToken,
	}, nil, true); err == nil {
		if uResp.StatusCode == http.StatusOK {
			var uBody struct {
				User struct {
					IsMod   any `json:"is_mod"`
					IsAdmin any `json:"is_admin"`
				} `json:"user"`
			}
			if json.NewDecoder(uResp.Body).Decode(&uBody) == nil {
				isMod = isMod || truthy(uBody.User.IsMod)
				isAdmin = isAdmin || truthy(uBody.User.IsAdmin)
			}
		}
		uResp.Body.Close()
	}

	res := AuthResult{
		AuthToken: authResp.AuthToken,
		UserID:    uid,
		Username:  authResp.User.Username,
		IsMod:     isMod || isAdmin,
		IsAdmin:   isAdmin,
	}

	s.mu.Lock()
	s.tokenCache[anilistToken] = cachedAuth{res: res, expiresAt: time.Now().Add(12 * time.Hour)}
	s.mu.Unlock()

	if uid != "" {
		_ = db.UpsertDantotsuToken(ctx, s.pool, db.DantotsuTokenRecord{
			AniListUserID:     uid,
			UserID:            userID,
			Username:          res.Username,
			AniListToken:      anilistToken,
			DantotsuAuthToken: res.AuthToken,
			IsMod:             res.IsMod,
			IsAdmin:           res.IsAdmin,
		})
	}
	return &res, nil
}

func (s *Service) invalidateCache(anilistToken string) {
	if anilistToken == "" {
		return
	}
	s.mu.Lock()
	delete(s.tokenCache, anilistToken)
	s.mu.Unlock()
}

func (s *Service) resolveUserAuth(ctx context.Context, userID int64, forceRefresh bool) *AuthResult {
	if rec, err := db.GetDantotsuTokenByUserID(ctx, s.pool, userID); err == nil {
		if forceRefresh {
			s.invalidateCache(rec.AniListToken)
		} else if rec.DantotsuAuthToken != "" && time.Since(rec.LastVerifiedAt) < danTokenFreshness {
			return &AuthResult{
				AuthToken: rec.DantotsuAuthToken,
				UserID:    rec.AniListUserID,
				Username:  rec.Username,
				IsMod:     rec.IsMod,
				IsAdmin:   rec.IsAdmin,
			}
		}
		if rec.AniListToken != "" {
			if fresh, err := s.Authenticate(ctx, &userID, rec.AniListToken); err == nil && fresh != nil {
				return fresh
			}
		}
		if !forceRefresh && rec.DantotsuAuthToken != "" {
			return &AuthResult{
				AuthToken: rec.DantotsuAuthToken,
				UserID:    rec.AniListUserID,
				Username:  rec.Username,
				IsMod:     rec.IsMod,
				IsAdmin:   rec.IsAdmin,
			}
		}
	}
	return nil
}

func (s *Service) resolveModAuth(ctx context.Context, forceRefresh bool) *AuthResult {
	if rec, err := db.GetDantotsuModToken(ctx, s.pool); err == nil {
		if forceRefresh {
			s.invalidateCache(rec.AniListToken)
		} else if rec.DantotsuAuthToken != "" && time.Since(rec.LastVerifiedAt) < danTokenFreshness {
			return &AuthResult{
				AuthToken: rec.DantotsuAuthToken,
				UserID:    rec.AniListUserID,
				Username:  rec.Username,
				IsMod:     rec.IsMod,
				IsAdmin:   rec.IsAdmin,
			}
		}
		if rec.AniListToken != "" {
			if fresh, err := s.Authenticate(ctx, rec.UserID, rec.AniListToken); err == nil && fresh != nil {
				return fresh
			}
		}
		if !forceRefresh && rec.DantotsuAuthToken != "" {
			return &AuthResult{
				AuthToken: rec.DantotsuAuthToken,
				UserID:    rec.AniListUserID,
				Username:  rec.Username,
				IsMod:     rec.IsMod,
				IsAdmin:   rec.IsAdmin,
			}
		}
	}
	if s.modALToken != "" {
		if forceRefresh {
			s.invalidateCache(s.modALToken)
		}
		if res, err := s.Authenticate(ctx, nil, s.modALToken); err == nil {
			return res
		}
	}
	return nil
}

func (s *Service) doWithRetry(ctx context.Context, resolveFn func(force bool) *AuthResult, method, rawURL string, extraHeaders map[string]string, bodyBytes []byte, respectCooldown bool) (*http.Response, error) {
	auth := resolveFn(false)
	if auth == nil {
		return nil, fmt.Errorf("missing dantotsu auth")
	}

	makeBody := func() io.Reader {
		if bodyBytes == nil {
			return nil
		}
		return bytes.NewReader(bodyBytes)
	}
	makeHeaders := func(tok string) map[string]string {
		h := map[string]string{"Authorization": tok}
		for k, v := range extraHeaders {
			h[k] = v
		}
		return h
	}

	resp, err := s.doRequest(ctx, method, rawURL, makeHeaders(auth.AuthToken), makeBody(), respectCooldown)
	if err != nil {
		return nil, err
	}
	if resp.StatusCode == http.StatusUnauthorized {
		io.Copy(io.Discard, resp.Body)
		resp.Body.Close()
		if refreshed := resolveFn(true); refreshed != nil && refreshed.AuthToken != "" && refreshed.AuthToken != auth.AuthToken {
			return s.doRequest(ctx, method, rawURL, makeHeaders(refreshed.AuthToken), makeBody(), respectCooldown)
		}
		return nil, fmt.Errorf("dantotsu token expired (401)")
	}
	return resp, nil
}

func (s *Service) PushCommentAsync(userID, commentID, mediaID int64, parentID *int64, content string, tag *int, labels []string) {
	if !s.Enabled() {
		return
	}
	go func() {
		ctx, cancel := context.WithTimeout(context.Background(), 20*time.Second)
		defer cancel()

		auth := s.resolveUserAuth(ctx, userID, false)
		if auth == nil {
			return
		}
		alMediaID, err := db.GetAniListIDForMedia(ctx, s.pool, mediaID)
		if err != nil {
			return
		}

		var danParentID int64
		if parentID != nil {
			if m, err := db.GetDantotsuMappingByCommentID(ctx, s.pool, *parentID); err == nil {
				danParentID = m.DantotsuCommentID
			}
		}

		danContent := content
		for _, lbl := range labels {
			if strings.EqualFold(lbl, "spoiler") {
				danContent = "||" + content + "||"
				break
			}
		}

		form := url.Values{}
		form.Set("user_id", auth.UserID)
		form.Set("media_id", strconv.FormatInt(alMediaID, 10))
		form.Set("content", danContent)
		if tag != nil {
			form.Set("tag", strconv.Itoa(*tag))
		}
		if danParentID > 0 {
			form.Set("parent_comment_id", strconv.FormatInt(danParentID, 10))
		}

		resp, err := s.doWithRetry(ctx, func(force bool) *AuthResult {
			return s.resolveUserAuth(ctx, userID, force)
		}, http.MethodPost, apiBase+"/comments", map[string]string{
			"Content-Type": "application/x-www-form-urlencoded",
		}, []byte(form.Encode()), false)
		if err != nil {
			return
		}
		defer resp.Body.Close()
		if resp.StatusCode >= 300 {
			io.Copy(io.Discard, resp.Body)
			return
		}

		var res struct {
			ID        any `json:"id"`
			CommentID any `json:"comment_id"`
		}
		if json.NewDecoder(resp.Body).Decode(&res) == nil {
			if danID, err := strconv.ParseInt(firstNonEmptyStr(anyToString(res.ID), anyToString(res.CommentID)), 10, 64); err == nil && danID > 0 {
				_ = db.UpsertDantotsuMapping(ctx, s.pool, danID, commentID, alMediaID, "commentum", 0)
			}
		}
	}()
}

func (s *Service) PushEditAsync(userID, commentID int64, content string, labels []string) {
	if !s.Enabled() {
		return
	}
	go func() {
		ctx, cancel := context.WithTimeout(context.Background(), 20*time.Second)
		defer cancel()

		m, err := db.GetDantotsuMappingByCommentID(ctx, s.pool, commentID)
		if err != nil {
			return
		}
		danContent := content
		for _, lbl := range labels {
			if strings.EqualFold(lbl, "spoiler") {
				danContent = "||" + content + "||"
				break
			}
		}
		form := url.Values{}
		form.Set("content", danContent)
		resp, err := s.doWithRetry(ctx, func(force bool) *AuthResult {
			if a := s.resolveUserAuth(ctx, userID, force); a != nil {
				return a
			}
			return s.resolveModAuth(ctx, force)
		}, http.MethodPut, fmt.Sprintf("%s/comments/%d", apiBase, m.DantotsuCommentID), map[string]string{
			"Content-Type": "application/x-www-form-urlencoded",
		}, []byte(form.Encode()), true)
		if err == nil {
			io.Copy(io.Discard, resp.Body)
			resp.Body.Close()
		}
	}()
}

func (s *Service) PushDeleteAsync(userID, commentID int64, isMod bool) {
	if !s.Enabled() {
		return
	}
	go func() {
		ctx, cancel := context.WithTimeout(context.Background(), 20*time.Second)
		defer cancel()

		m, err := db.GetDantotsuMappingByCommentID(ctx, s.pool, commentID)
		if err != nil {
			return
		}
		resp, err := s.doWithRetry(ctx, func(force bool) *AuthResult {
			if isMod {
				if a := s.resolveModAuth(ctx, force); a != nil {
					return a
				}
			}
			if a := s.resolveUserAuth(ctx, userID, force); a != nil {
				return a
			}
			return s.resolveModAuth(ctx, force)
		}, http.MethodDelete, fmt.Sprintf("%s/comments/%d", apiBase, m.DantotsuCommentID), nil, nil, true)
		if err == nil {
			io.Copy(io.Discard, resp.Body)
			resp.Body.Close()
		}
	}()
}

func (s *Service) PushVoteAsync(userID, commentID int64, voteType int) {
	if !s.Enabled() {
		return
	}
	go func() {
		ctx, cancel := context.WithTimeout(context.Background(), 15*time.Second)
		defer cancel()

		m, err := db.GetDantotsuMappingByCommentID(ctx, s.pool, commentID)
		if err != nil {
			return
		}
		resp, err := s.doWithRetry(ctx, func(force bool) *AuthResult {
			if a := s.resolveUserAuth(ctx, userID, force); a != nil {
				return a
			}
			return s.resolveModAuth(ctx, force)
		}, http.MethodPost, fmt.Sprintf("%s/comments/vote/%d/%d", apiBase, m.DantotsuCommentID, voteType), nil, nil, true)
		if err == nil {
			io.Copy(io.Discard, resp.Body)
			resp.Body.Close()
		}
	}()
}

func (s *Service) PushReportAsync(userID, commentID int64, authorName, reporterName, reportedID string) {
	if !s.Enabled() {
		return
	}
	go func() {
		ctx, cancel := context.WithTimeout(context.Background(), 20*time.Second)
		defer cancel()

		m, err := db.GetDantotsuMappingByCommentID(ctx, s.pool, commentID)
		if err != nil {
			return
		}

		form := url.Values{}
		form.Set("username", authorName)
		form.Set("mediaName", fmt.Sprintf("AniList #%d", m.AniListMediaID))
		form.Set("reporter", reporterName)
		form.Set("reportedId", reportedID)

		resp, err := s.doWithRetry(ctx, func(force bool) *AuthResult {
			if a := s.resolveUserAuth(ctx, userID, force); a != nil {
				return a
			}
			return s.resolveModAuth(ctx, force)
		}, http.MethodPost, fmt.Sprintf("%s/report/%d", apiBase, m.DantotsuCommentID), map[string]string{
			"Content-Type": "application/x-www-form-urlencoded",
		}, []byte(form.Encode()), false)
		if err == nil {
			io.Copy(io.Discard, resp.Body)
			resp.Body.Close()
		}
	}()
}

// SyncMedia pulls top-level comments for a media item from Dantotsu (and replies via Dantotsu's
// separate /comments/parent/{id}/{page} endpoint).
func (s *Service) SyncMedia(ctx context.Context, mediaID int64, requestedPage int) {
	if !s.Enabled() || s.IsRateLimited() {
		return
	}
	if requestedPage < 1 {
		requestedPage = 1
	}

	key := fmt.Sprintf("%d:%d", mediaID, requestedPage)
	s.mu.Lock()
	if last, ok := s.mediaCooldown[key]; ok && time.Since(last) < time.Minute {
		s.mu.Unlock()
		return
	}
	s.mediaCooldown[key] = time.Now()
	if len(s.mediaCooldown) > 2000 {
		for k, t := range s.mediaCooldown {
			if time.Since(t) >= time.Minute {
				delete(s.mediaCooldown, k)
			}
		}
	}
	s.mu.Unlock()

	alMediaID, err := db.GetAniListIDForMedia(ctx, s.pool, mediaID)
	if err != nil {
		return
	}
	auth := s.resolveModAuth(ctx, false)
	if auth == nil {
		return
	}
	clientID, err := db.EnsureDantotsuClientRow(ctx, s.pool)
	if err != nil {
		return
	}

	maxPages := requestedPage
	for page := requestedPage; page <= maxPages && page <= requestedPage+2; page++ {
		if ctx.Err() != nil {
			return
		}
		danComments, totalPages, err := s.fetchCommentsPage(ctx, alMediaID, page)
		if err != nil || len(danComments) == 0 {
			break
		}
		if totalPages > maxPages {
			maxPages = totalPages
		}

		unmappedCount := s.ingestBatch(ctx, mediaID, alMediaID, clientID, nil, 0, danComments)
		if unmappedCount == 0 && page == 1 {
			break
		}
	}
}

// SyncCommentReplies pulls direct replies for one mapped comment on demand via
// Dantotsu's /comments/parent/{parentCommentId}/{page} endpoint.
func (s *Service) SyncCommentReplies(ctx context.Context, commentID int64, page int) {
	if !s.Enabled() || s.IsRateLimited() {
		return
	}
	if page < 1 {
		page = 1
	}

	key := fmt.Sprintf("r:%d:%d", commentID, page)
	s.mu.Lock()
	if last, ok := s.mediaCooldown[key]; ok && time.Since(last) < 30*time.Second {
		s.mu.Unlock()
		return
	}
	s.mediaCooldown[key] = time.Now()
	s.mu.Unlock()

	m, err := db.GetDantotsuMappingByCommentID(ctx, s.pool, commentID)
	if err != nil {
		return
	}
	c, err := db.GetCommentByID(ctx, s.pool, commentID, nil, false)
	if err != nil {
		return
	}
	auth := s.resolveModAuth(ctx, false)
	if auth == nil {
		return
	}
	clientID, err := db.EnsureDantotsuClientRow(ctx, s.pool)
	if err != nil {
		return
	}

	replies, _, err := s.fetchRepliesPage(ctx, m.DantotsuCommentID, page)
	if err != nil || len(replies) == 0 {
		return
	}
	pid := c.ID
	s.ingestBatch(ctx, c.MediaID, m.AniListMediaID, clientID, &pid, c.Depth+1, replies)
}

func (s *Service) ingestBatch(ctx context.Context, mediaID, alMediaID, clientID int64, parentComID *int64, depth int, rows []danComment) int {
	danIDs := make([]int64, 0, len(rows))
	for _, r := range rows {
		if r.CommentID > 0 {
			danIDs = append(danIDs, r.CommentID)
		}
	}
	existingMap, _ := db.GetDantotsuMappingsMap(ctx, s.pool, danIDs)

	unmapped := 0
	for _, r := range rows {
		if r.CommentID <= 0 {
			continue
		}
		if existing, ok := existingMap[r.CommentID]; ok {
			_ = db.ReconcileDantotsuComment(ctx, s.pool, existing.CommentID, r.Deleted, r.Content, r.Upvotes, r.Downvotes, r.ReplyCount, existing.Origin)
			continue
		}

		unmapped++
		alUID := anyToString(r.UserID)
		if alUID == "" {
			continue
		}
		uid, err := db.EnsureAniListShadowUser(ctx, s.pool, alUID, r.Username, r.ProfilePictureURL, r.IsMod || r.IsAdmin)
		if err != nil {
			continue
		}

		pid := parentComID
		if pid == nil && r.ParentCommentID != nil && *r.ParentCommentID > 0 {
			if m, ok := existingMap[*r.ParentCommentID]; ok {
				p := m.CommentID
				pid = &p
			}
		}

		createdAt, _ := time.Parse(time.RFC3339, r.Timestamp)
		comID, err := db.IngestDantotsuComment(ctx, s.pool, mediaID, uid, clientID, pid, depth, r.Content, r.Tag, r.Deleted, r.Upvotes, r.Downvotes, createdAt)
		if err != nil {
			log.Printf("[dantotsu] ingest comment %d failed: %v", r.CommentID, err)
			continue
		}
		_ = db.UpsertDantotsuMapping(ctx, s.pool, r.CommentID, comID, alMediaID, "dantotsu", r.ReplyCount)
		existingMap[r.CommentID] = db.DantotsuMapping{
			DantotsuCommentID:  r.CommentID,
			CommentID:          comID,
			AniListMediaID:     alMediaID,
			Origin:             "dantotsu",
			DantotsuReplyCount: r.ReplyCount,
		}
	}

	return unmapped
}

func (s *Service) fetchCommentsPage(ctx context.Context, alMediaID int64, page int) ([]danComment, int, error) {
	endpoint := fmt.Sprintf("%s/comments/%d/%d", apiBase, alMediaID, page)
	resp, err := s.doWithRetry(ctx, func(force bool) *AuthResult {
		return s.resolveModAuth(ctx, force)
	}, http.MethodGet, endpoint, nil, nil, true)
	if err != nil {
		return nil, 0, err
	}
	defer resp.Body.Close()
	if resp.StatusCode >= 300 {
		io.Copy(io.Discard, resp.Body)
		return nil, 0, fmt.Errorf("HTTP %d", resp.StatusCode)
	}
	var body struct {
		Comments   []danComment `json:"comments"`
		TotalPages int          `json:"totalPages"`
	}
	if err := json.NewDecoder(resp.Body).Decode(&body); err != nil {
		return nil, 0, err
	}
	return body.Comments, body.TotalPages, nil
}

func (s *Service) fetchRepliesPage(ctx context.Context, danParentID int64, page int) ([]danComment, int, error) {
	endpoint := fmt.Sprintf("%s/comments/parent/%d/%d", apiBase, danParentID, page)
	resp, err := s.doWithRetry(ctx, func(force bool) *AuthResult {
		return s.resolveModAuth(ctx, force)
	}, http.MethodGet, endpoint, nil, nil, true)
	if err != nil {
		return nil, 0, err
	}
	defer resp.Body.Close()
	if resp.StatusCode >= 300 {
		io.Copy(io.Discard, resp.Body)
		return nil, 0, fmt.Errorf("HTTP %d", resp.StatusCode)
	}
	var body struct {
		Comments   []danComment `json:"comments"`
		TotalPages int          `json:"totalPages"`
	}
	if err := json.NewDecoder(resp.Body).Decode(&body); err != nil {
		return nil, 0, err
	}
	return body.Comments, body.TotalPages, nil
}

func (s *Service) doRequest(ctx context.Context, method, rawURL string, headers map[string]string, body io.Reader, respectCooldown bool) (*http.Response, error) {
	if respectCooldown && s.IsRateLimited() {
		return nil, fmt.Errorf("dantotsu rate-limited")
	}
	req, err := http.NewRequestWithContext(ctx, method, rawURL, body)
	if err != nil {
		return nil, err
	}
	req.Header.Set("appauth", s.appAuth)
	for k, v := range headers {
		req.Header.Set(k, v)
	}
	resp, err := s.httpClient.Do(req)
	if err != nil {
		return nil, err
	}
	if resp.StatusCode == http.StatusTooManyRequests {
		cool := time.Minute
		if ra, err := strconv.Atoi(resp.Header.Get("Retry-After")); err == nil && ra > 0 {
			cool = time.Duration(ra) * time.Second
			if cool > 5*time.Minute {
				cool = 5 * time.Minute
			}
		}
		s.mu.Lock()
		s.rateLimitedTo = time.Now().Add(cool)
		s.mu.Unlock()
	}
	return resp, nil
}

func anyToString(v any) string {
	switch x := v.(type) {
	case nil:
		return ""
	case string:
		return strings.TrimSpace(x)
	case float64:
		return strconv.FormatInt(int64(x), 10)
	case int64:
		return strconv.FormatInt(x, 10)
	case int:
		return strconv.Itoa(x)
	default:
		return strings.TrimSpace(fmt.Sprintf("%v", v))
	}
}

func firstNonEmptyStr(vals ...string) string {
	for _, v := range vals {
		if v != "" {
			return v
		}
	}
	return ""
}

func truthy(v any) bool {
	switch x := v.(type) {
	case bool:
		return x
	case float64:
		return x != 0
	case int:
		return x != 0
	case string:
		return x == "1" || strings.EqualFold(x, "true")
	default:
		return false
	}
}
