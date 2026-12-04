package handlers

import (
	"context"
	"errors"
	"math"
	"net/http"
	"strconv"
	"strings"
	"time"
	"unicode"

	"commentum/internal/dantotsu"
	"commentum/internal/db"
	"commentum/internal/discord"
	"commentum/internal/mediamap"
	"commentum/internal/middleware"
	"commentum/internal/notify"
	"commentum/internal/translate"

	"github.com/jackc/pgx/v5/pgxpool"
)

type CommentsHandler struct {
	pool       *pgxpool.Pool
	settings   *db.SettingsStore
	translator *translate.Translator
	notifier   *notify.Service
	discordSvc *discord.Service
	dan        *dantotsu.Service
	mapper     *mediamap.Service
}

func NewCommentsHandler(pool *pgxpool.Pool, settings *db.SettingsStore, translator *translate.Translator, notifier *notify.Service, discordSvc *discord.Service, dan *dantotsu.Service, mapper *mediamap.Service) *CommentsHandler {
	return &CommentsHandler{pool: pool, settings: settings, translator: translator, notifier: notifier, discordSvc: discordSvc, dan: dan, mapper: mapper}
}

type createCommentRequest struct {
	Tracker  string   `json:"tracker"`
	Provider string   `json:"provider"`
	MediaID  string   `json:"media_id"`
	Scope    string   `json:"scope"`
	ParentID *int64   `json:"parent_id"`
	Content  string   `json:"content"`
	Tag      *int     `json:"tag"`
	Labels   []string `json:"labels"`
}

func (h *CommentsHandler) Create(w http.ResponseWriter, r *http.Request) {
	user, ok := middleware.UserFromContext(r.Context())
	if !ok {
		writeError(w, http.StatusUnauthorized, "unauthorized")
		return
	}
	client, ok := middleware.ClientFromContext(r.Context())
	if !ok {
		writeError(w, http.StatusUnauthorized, "missing client context")
		return
	}
	if rejectIfRestricted(w, user) {
		return
	}

	cfg := h.settings.Get(r.Context())
	if !cfg.SystemEnabled {
		writeError(w, http.StatusServiceUnavailable, "comment system is currently disabled")
		return
	}

	var req createCommentRequest
	if err := decodeJSON(r, &req); err != nil {
		writeError(w, http.StatusBadRequest, "invalid JSON payload: "+err.Error())
		return
	}

	rawTracker := req.Tracker
	if strings.TrimSpace(rawTracker) == "" {
		rawTracker = req.Provider
	}
	provider, ok := db.NormalizeMediaProvider(rawTracker)
	if !ok {
		writeError(w, http.StatusBadRequest, db.ErrUnsupportedMediaProvider.Error())
		return
	}

	req.MediaID = strings.TrimSpace(req.MediaID)
	if req.MediaID == "" {
		writeError(w, http.StatusBadRequest, "media_id is required")
		return
	}
	if req.ParentID != nil && *req.ParentID <= 0 {
		writeError(w, http.StatusBadRequest, "parent_id must be a positive integer")
		return
	}
	if req.Tag != nil && *req.Tag < 0 {
		writeError(w, http.StatusBadRequest, "tag must be a non-negative integer")
		return
	}
	if isBlankContent(req.Content) || len(req.Content) > 10000 {
		writeError(w, http.StatusBadRequest, "content must be non-empty and at most 10000 characters")
		return
	}
	if containsBannedKeyword(req.Content, cfg.BannedKeywords) {
		writeError(w, http.StatusBadRequest, "comment contains prohibited content")
		return
	}

	labels := normalizeLabels(req.Labels)

	if h.mapper != nil {
		mapCtx, cancel := context.WithTimeout(r.Context(), 4*time.Second)
		_, _, _ = h.mapper.ResolveAndSync(mapCtx, provider, req.MediaID, strings.TrimSpace(req.Scope), false)
		cancel()
	}

	comment, err := db.CreateComment(r.Context(), h.pool, db.CreateCommentParams{
		User:       user,
		ClientID:   client.ID,
		Provider:   provider,
		ExternalID: req.MediaID,
		Scope:      strings.TrimSpace(req.Scope),
		ParentID:   req.ParentID,
		Content:    req.Content,
		Tag:        req.Tag,
		Labels:     labels,
		Settings:   cfg,
	})
	if err != nil {
		var rlErr *db.RateLimitError
		switch {
		case errors.As(err, &rlErr):
			w.Header().Set("Retry-After", strconv.Itoa(rlErr.RetryAfter))
			writeJSON(w, http.StatusTooManyRequests, map[string]any{
				"success":     false,
				"error":       rlErr.Message,
				"retry_after": rlErr.RetryAfter,
			})
		case errors.Is(err, db.ErrParentNotFound):
			writeError(w, http.StatusNotFound, err.Error())
		case errors.Is(err, db.ErrThreadLocked):
			writeError(w, http.StatusForbidden, err.Error())
		case errors.Is(err, db.ErrMaxDepth):
			writeError(w, http.StatusBadRequest, err.Error())
		default:
			writeError(w, http.StatusInternalServerError, "failed to create comment")
		}
		return
	}

	// Background auto-translation to English without blocking the response
	go func(cid int64, text string) {
		ctx, cancel := context.WithTimeout(context.Background(), 12*time.Second)
		defer cancel()
		res := h.translator.Translate(ctx, text, "en")
		if res.OriginalLanguage != "" {
			_ = db.UpdateCommentTranslation(ctx, h.pool, cid, res)
		}
	}(comment.ID, comment.Content)

	if h.notifier != nil {
		h.dispatchCommentNotifications(user, client.ID, comment)
	}
	if h.discordSvc != nil {
		h.discordSvc.DispatchClientAsync("comment_created", client.ID, discord.Embed{
			Title:       "New Comment",
			Description: notify.Preview(comment.Content, 300),
			Color:       0x57F287,
			Fields: []discord.EmbedField{
				{Name: "Author", Value: user.Username, Inline: true},
				{Name: "Client", Value: client.Name, Inline: true},
				{Name: "Media", Value: provider + ":" + req.MediaID, Inline: true},
			},
		})
	}
	if h.dan != nil {
		h.dan.PushCommentAsync(user.ID, comment.ID, comment.MediaID, comment.ParentID, comment.Content, comment.Tag, comment.Labels)
	}

	writeJSON(w, http.StatusCreated, map[string]any{
		"success": true,
		"comment": comment,
	})
}

type editCommentRequest struct {
	Content string   `json:"content"`
	Tag     *int     `json:"tag"`
	TagSet  bool     `json:"-"`
	Labels  []string `json:"labels"`
}

func (h *CommentsHandler) Edit(w http.ResponseWriter, r *http.Request) {
	user, ok := middleware.UserFromContext(r.Context())
	if !ok {
		writeError(w, http.StatusUnauthorized, "unauthorized")
		return
	}
	if rejectIfRestricted(w, user) {
		return
	}

	commentID, err := parsePositiveID(r.PathValue("id"))
	if err != nil {
		writeError(w, http.StatusBadRequest, "invalid comment id")
		return
	}

	var req editCommentRequest
	if err := decodeJSON(r, &req); err != nil {
		writeError(w, http.StatusBadRequest, "invalid JSON payload: "+err.Error())
		return
	}
	if isBlankContent(req.Content) || len(req.Content) > 10000 {
		writeError(w, http.StatusBadRequest, "content must be non-empty and at most 10000 characters")
		return
	}
	if req.Tag != nil && *req.Tag < 0 {
		writeError(w, http.StatusBadRequest, "tag must be a non-negative integer")
		return
	}

	cfg := h.settings.Get(r.Context())
	if containsBannedKeyword(req.Content, cfg.BannedKeywords) {
		writeError(w, http.StatusBadRequest, "comment contains prohibited content")
		return
	}

	updated, err := db.EditComment(r.Context(), h.pool, db.EditCommentParams{
		CommentID:   commentID,
		UserID:      user.ID,
		Content:     req.Content,
		Tag:         req.Tag,
		TagSet:      req.Tag != nil,
		Labels:      normalizeLabels(req.Labels),
		LabelsSet:   req.Labels != nil,
		Decorations: cfg.DecorationsEnabled,
	})
	if err != nil {
		switch {
		case errors.Is(err, db.ErrCommentNotFound):
			writeError(w, http.StatusNotFound, err.Error())
		case errors.Is(err, db.ErrCommentDeleted):
			writeError(w, http.StatusBadRequest, err.Error())
		case errors.Is(err, db.ErrThreadLocked), errors.Is(err, db.ErrForbidden):
			writeError(w, http.StatusForbidden, err.Error())
		default:
			writeError(w, http.StatusInternalServerError, "failed to edit comment")
		}
		return
	}

	go func(cid int64, text string) {
		ctx, cancel := context.WithTimeout(context.Background(), 12*time.Second)
		defer cancel()
		res := h.translator.Translate(ctx, text, "en")
		if res.OriginalLanguage != "" {
			_ = db.UpdateCommentTranslation(ctx, h.pool, cid, res)
		}
	}(updated.ID, updated.Content)

	if h.dan != nil {
		h.dan.PushEditAsync(user.ID, updated.ID, updated.Content, updated.Labels)
	}

	writeJSON(w, http.StatusOK, map[string]any{
		"success": true,
		"comment": updated,
	})
}

func (h *CommentsHandler) Edits(w http.ResponseWriter, r *http.Request) {
	commentID, err := parsePositiveID(r.PathValue("id"))
	if err != nil {
		writeError(w, http.StatusBadRequest, "invalid comment id")
		return
	}

	edits, err := db.GetCommentEdits(r.Context(), h.pool, commentID)
	if err != nil {
		switch {
		case errors.Is(err, db.ErrCommentNotFound):
			writeError(w, http.StatusNotFound, err.Error())
		case errors.Is(err, db.ErrCommentDeleted):
			writeError(w, http.StatusBadRequest, err.Error())
		default:
			writeError(w, http.StatusInternalServerError, "failed to load edit history")
		}
		return
	}

	writeJSON(w, http.StatusOK, map[string]any{
		"success":    true,
		"comment_id": commentID,
		"edits":      edits,
	})
}

type deleteCommentRequest struct {
	Reason string `json:"reason"`
}

func (h *CommentsHandler) Delete(w http.ResponseWriter, r *http.Request) {
	user, ok := middleware.UserFromContext(r.Context())
	if !ok {
		writeError(w, http.StatusUnauthorized, "unauthorized")
		return
	}

	commentID, err := parsePositiveID(r.PathValue("id"))
	if err != nil {
		writeError(w, http.StatusBadRequest, "invalid comment id")
		return
	}

	var req deleteCommentRequest
	if r.ContentLength > 0 {
		if err := decodeJSON(r, &req); err != nil {
			writeError(w, http.StatusBadRequest, "invalid JSON payload: "+err.Error())
			return
		}
	}

	deleted, err := db.DeleteComment(r.Context(), h.pool, commentID, user, req.Reason)
	if err != nil {
		switch {
		case errors.Is(err, db.ErrCommentNotFound):
			writeError(w, http.StatusNotFound, err.Error())
		case errors.Is(err, db.ErrCommentDeleted):
			writeError(w, http.StatusBadRequest, err.Error())
		case errors.Is(err, db.ErrForbidden):
			writeError(w, http.StatusForbidden, err.Error())
		default:
			writeError(w, http.StatusInternalServerError, "failed to delete comment")
		}
		return
	}

	if deleted.ModerationAction != nil && *deleted.ModerationAction == "mod_delete" && h.notifier != nil && deleted.AuthorUserID() != user.ID {
		cid := deleted.ID
		mid := deleted.MediaID
		uid := user.ID
		msg := user.Username + " deleted your comment."
		if strings.TrimSpace(req.Reason) != "" {
			msg += " Reason: " + strings.TrimSpace(req.Reason)
		}
		h.notifier.DispatchAsync(notify.Event{
			Type:         "comment_deleted",
			TargetUserID: deleted.AuthorUserID(),
			ActorID:      &uid,
			ActorName:    user.Username,
			CommentID:    &cid,
			MediaID:      &mid,
			Title:        "Comment Deleted",
			Body:         msg,
		})
	}

	if h.discordSvc != nil {
		h.discordSvc.DispatchClientAsync("comment_deleted", deleted.ClientID, discord.Embed{
			Title:       "Comment Deleted",
			Description: "Comment #" + strconv.FormatInt(deleted.ID, 10) + " deleted by " + user.Username,
			Color:       0xED4245,
		})
	}
	if h.dan != nil {
		isMod := deleted.ModerationAction != nil && *deleted.ModerationAction == "mod_delete"
		h.dan.PushDeleteAsync(user.ID, deleted.ID, isMod)
	}

	writeJSON(w, http.StatusOK, map[string]any{
		"success": true,
		"comment": deleted,
	})
}

type translateRequest struct {
	TargetLanguage string `json:"target_language"`
}

func (h *CommentsHandler) Translate(w http.ResponseWriter, r *http.Request) {
	user, ok := middleware.UserFromContext(r.Context())
	if !ok {
		writeError(w, http.StatusUnauthorized, "unauthorized")
		return
	}
	if rejectIfRestricted(w, user) {
		return
	}

	commentID, err := parsePositiveID(r.PathValue("id"))
	if err != nil {
		writeError(w, http.StatusBadRequest, "invalid comment id")
		return
	}

	targetLang := "en"
	if r.ContentLength > 0 {
		var req translateRequest
		if err := decodeJSON(r, &req); err != nil {
			writeError(w, http.StatusBadRequest, "invalid JSON payload: "+err.Error())
			return
		}
		if strings.TrimSpace(req.TargetLanguage) != "" {
			targetLang = strings.ToLower(strings.TrimSpace(req.TargetLanguage))
		}
	}

	comment, err := db.GetCommentByID(r.Context(), h.pool, commentID, &user.ID, true)
	if err != nil {
		if errors.Is(err, db.ErrCommentNotFound) {
			writeError(w, http.StatusNotFound, err.Error())
			return
		}
		writeError(w, http.StatusInternalServerError, "failed to load comment")
		return
	}
	if comment.Deleted {
		writeError(w, http.StatusBadRequest, "cannot translate deleted comment")
		return
	}

	if targetLang == "en" && comment.OriginalLanguage != nil && *comment.OriginalLanguage == "en" {
		writeJSON(w, http.StatusOK, map[string]any{
			"success":            true,
			"comment_id":         comment.ID,
			"original_language":  "en",
			"language_name":      "English",
			"translated_content": nil,
			"is_already_target":  db.BoolFlag(true),
		})
		return
	}

	if targetLang == "en" && comment.TranslatedContent != nil {
		writeJSON(w, http.StatusOK, map[string]any{
			"success":            true,
			"comment_id":         comment.ID,
			"content":            comment.Content,
			"translated_content": comment.TranslatedContent,
			"original_language":  comment.OriginalLanguage,
			"language_name":      comment.LanguageName,
			"translated_at":      comment.TranslatedAt,
			"cached":             db.BoolFlag(true),
		})
		return
	}

	res := h.translator.Translate(r.Context(), comment.Content, targetLang)
	if res.TranslatedContent == "" && !res.IsAlreadyEnglish {
		writeError(w, http.StatusServiceUnavailable, "translation unavailable")
		return
	}

	if targetLang == "en" && res.TranslatedContent != "" {
		go func(cid int64, tr translate.Result) {
			ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
			defer cancel()
			_ = db.UpdateCommentTranslation(ctx, h.pool, cid, tr)
		}(comment.ID, res)
	}

	writeJSON(w, http.StatusOK, map[string]any{
		"success":            true,
		"comment_id":         comment.ID,
		"content":            comment.Content,
		"translated_content": res.TranslatedContent,
		"original_language":  res.OriginalLanguage,
		"language_name":      res.LanguageName,
		"cached":             db.BoolFlag(false),
	})
}

type voteRequest struct {
	Vote string `json:"vote"`
}

func (h *CommentsHandler) Vote(w http.ResponseWriter, r *http.Request) {
	user, ok := middleware.UserFromContext(r.Context())
	if !ok {
		writeError(w, http.StatusUnauthorized, "unauthorized")
		return
	}
	if rejectIfRestricted(w, user) {
		return
	}

	cfg := h.settings.Get(r.Context())
	if !cfg.VotingEnabled {
		writeError(w, http.StatusServiceUnavailable, "voting system is disabled")
		return
	}

	commentID, err := parsePositiveID(r.PathValue("id"))
	if err != nil {
		writeError(w, http.StatusBadRequest, "invalid comment id")
		return
	}

	var req voteRequest
	if err := decodeJSON(r, &req); err != nil {
		writeError(w, http.StatusBadRequest, "invalid JSON payload: "+err.Error())
		return
	}

	var desired int
	switch strings.ToLower(strings.TrimSpace(req.Vote)) {
	case "upvote", "up":
		desired = 1
	case "downvote", "down":
		desired = -1
	case "remove", "none", "":
		desired = 0
	default:
		writeError(w, http.StatusBadRequest, "vote must be upvote, downvote, or remove")
		return
	}

	res, err := db.CastVote(r.Context(), h.pool, commentID, user.ID, desired)
	if err != nil {
		switch {
		case errors.Is(err, db.ErrCommentNotFound):
			writeError(w, http.StatusNotFound, err.Error())
		case errors.Is(err, db.ErrCommentDeleted):
			writeError(w, http.StatusBadRequest, err.Error())
		default:
			writeError(w, http.StatusInternalServerError, "failed to cast vote")
		}
		return
	}

	if h.notifier != nil && desired != 0 {
		if target, err := db.GetCommentByID(r.Context(), h.pool, commentID, &user.ID, false); err == nil && target.AuthorUserID() != user.ID {
			uid := user.ID
			cid := target.ID
			mid := target.MediaID
			evType := "vote_cast"
			title := "New Vote"
			verb := "upvoted"
			if res.UserVote == nil {
				evType = "vote_removed"
				title = "Vote Removed"
				verb = "removed their vote on"
			} else if *res.UserVote == -1 {
				verb = "downvoted"
			}
			h.notifier.DispatchAsync(notify.Event{
				Type:         evType,
				TargetUserID: target.AuthorUserID(),
				ActorID:      &uid,
				ActorName:    user.Username,
				CommentID:    &cid,
				MediaID:      &mid,
				Title:        title,
				Body:         user.Username + " " + verb + " your comment.",
				Metadata:     map[string]any{"vote_score": res.VoteScore},
			})
		}
	}

	if h.dan != nil {
		h.dan.PushVoteAsync(user.ID, commentID, desired)
	}

	writeJSON(w, http.StatusOK, map[string]any{
		"success":    true,
		"upvotes":    res.Upvotes,
		"downvotes":  res.Downvotes,
		"vote_score": res.VoteScore,
		"user_vote":  res.UserVote,
	})
}

// Replies returns paginated direct replies for a parent comment (lazy-loaded on demand),
// syncing Dantotsu replies via /comments/parent/{parentId}/{page} when enabled.
func (h *CommentsHandler) Replies(w http.ResponseWriter, r *http.Request) {
	commentID, err := parsePositiveID(r.PathValue("id"))
	if err != nil {
		writeError(w, http.StatusBadRequest, "invalid comment id")
		return
	}

	sort := strings.ToLower(strings.TrimSpace(r.URL.Query().Get("sort")))
	if sort == "" {
		sort = "oldest"
	}
	switch sort {
	case "oldest", "newest", "highest_rated", "lowest_rated", "controversial", "top":
	default:
		writeError(w, http.StatusBadRequest, "invalid sort (expected newest, oldest, highest_rated, lowest_rated, or controversial)")
		return
	}

	page, limit := parsePagination(r, 20, 100)
	var viewerID *int64
	if user, ok := middleware.UserFromContext(r.Context()); ok {
		viewerID = &user.ID
	}

	cfg := h.settings.Get(r.Context())
	res, err := db.GetCommentReplies(r.Context(), h.pool, commentID, viewerID, cfg.DecorationsEnabled, sort, page, limit)
	if err != nil {
		if errors.Is(err, db.ErrCommentNotFound) {
			writeError(w, http.StatusNotFound, err.Error())
			return
		}
		writeError(w, http.StatusInternalServerError, "failed to load replies")
		return
	}

	if h.dan != nil && h.dan.Enabled() {
		fetchedSoFar := (page-1)*limit + len(res.Replies)
		needsInitialSync := len(res.Replies) < limit && res.TotalReplies > fetchedSoFar
		if needsInitialSync || (res.TotalReplies == 0 && page == 1) {
			syncCtx, cancel := context.WithTimeout(r.Context(), 3*time.Second)
			h.dan.SyncCommentReplies(syncCtx, commentID, page)
			cancel()
			if refreshed, rerr := db.GetCommentReplies(r.Context(), h.pool, commentID, viewerID, cfg.DecorationsEnabled, sort, page, limit); rerr == nil {
				res = refreshed
			}
		} else {
			go func(cid int64, p int) {
				syncCtx, cancel := context.WithTimeout(context.Background(), 15*time.Second)
				defer cancel()
				h.dan.SyncCommentReplies(syncCtx, cid, p)
			}(commentID, page)
		}
	}

	totalPages := int(math.Max(1, math.Ceil(float64(res.TotalReplies)/float64(limit))))
	writeJSON(w, http.StatusOK, map[string]any{
		"success":   true,
		"parent_id": res.ParentID,
		"replies":   res.Replies,
		"pagination": map[string]any{
			"page":          page,
			"limit":         limit,
			"total_replies": res.TotalReplies,
			"total_pages":   totalPages,
		},
	})
}

func (h *CommentsHandler) dispatchCommentNotifications(actor *db.UserProfile, clientID int64, c *db.Comment) {
	go func() {
		ctx, cancel := context.WithTimeout(context.Background(), 10*time.Second)
		defer cancel()

		preview := notify.Preview(c.Content, 80)
		actorID := actor.ID
		cid := c.ID
		mid := c.MediaID
		notified := map[int64]bool{actor.ID: true}

		if c.ParentID != nil {
			if parent, err := db.GetCommentByID(ctx, h.pool, *c.ParentID, nil, false); err == nil && !notified[parent.AuthorUserID()] {
				notified[parent.AuthorUserID()] = true
				_ = h.notifier.Dispatch(ctx, notify.Event{
					Type:         "comment_reply",
					TargetUserID: parent.AuthorUserID(),
					ClientID:     &clientID,
					ActorID:      &actorID,
					ActorName:    actor.Username,
					CommentID:    &cid,
					MediaID:      &mid,
					Title:        "New Reply",
					Body:         actor.Username + ` replied: "` + preview + `"`,
				})
			}
		} else {
			if recentIDs, err := db.FindRecentCommenterIDs(ctx, h.pool, c.MediaID, actor.ID, 20); err == nil {
				for _, tid := range recentIDs {
					if notified[tid] {
						continue
					}
					notified[tid] = true
					_ = h.notifier.Dispatch(ctx, notify.Event{
						Type:         "comment_created",
						TargetUserID: tid,
						ClientID:     &clientID,
						ActorID:      &actorID,
						ActorName:    actor.Username,
						CommentID:    &cid,
						MediaID:      &mid,
						Title:        "New Comment",
						Body:         actor.Username + ` commented: "` + preview + `"`,
					})
				}
			}
		}

		if mentions := notify.ExtractMentions(c.Content); len(mentions) > 0 {
			if mentionedIDs, err := db.FindUserIDsByUsernames(ctx, h.pool, mentions, actor.ID); err == nil {
				for _, tid := range mentionedIDs {
					if notified[tid] {
						continue
					}
					notified[tid] = true
					_ = h.notifier.Dispatch(ctx, notify.Event{
						Type:         "user_mentioned",
						TargetUserID: tid,
						ClientID:     &clientID,
						ActorID:      &actorID,
						ActorName:    actor.Username,
						CommentID:    &cid,
						MediaID:      &mid,
						Title:        "You Were Mentioned",
						Body:         actor.Username + ` mentioned you: "` + preview + `"`,
					})
				}
			}
		}
	}()
}

func rejectIfRestricted(w http.ResponseWriter, u *db.UserProfile) bool {
	if u.Restrictions.Banned {
		writeJSON(w, http.StatusForbidden, map[string]any{
			"success": false,
			"error":   "user is banned",
			"until":   u.Restrictions.BannedUntil,
		})
		return true
	}
	if u.Restrictions.Muted {
		writeJSON(w, http.StatusForbidden, map[string]any{
			"success": false,
			"error":   "user is muted",
			"until":   u.Restrictions.MutedUntil,
		})
		return true
	}
	return false
}

func parsePositiveID(raw string) (int64, error) {
	id, err := strconv.ParseInt(strings.TrimSpace(raw), 10, 64)
	if err != nil || id <= 0 {
		return 0, errors.New("invalid id")
	}
	return id, nil
}

func isBlankContent(s string) bool {
	if s == "" {
		return true
	}
	for _, r := range s {
		if unicode.IsSpace(r) || unicode.IsControl(r) {
			continue
		}
		switch r {
		case '\u200B', '\u200C', '\u200D', '\uFEFF', '\u2800', '\u3164', '\u115F', '\u1160', '\uFFA0', '\u034F', '\u180E':
			continue
		default:
			return false
		}
	}
	return true
}

func containsBannedKeyword(content string, keywords []string) bool {
	if len(keywords) == 0 {
		return false
	}
	lower := strings.ToLower(content)
	for _, kw := range keywords {
		if kw != "" && strings.Contains(lower, strings.ToLower(kw)) {
			return true
		}
	}
	return false
}

func normalizeLabels(raw []string) []string {
	if len(raw) == 0 {
		return []string{}
	}
	seen := make(map[string]struct{}, len(raw))
	out := make([]string, 0, len(raw))
	for _, item := range raw {
		clean := strings.ToLower(strings.TrimSpace(item))
		if clean == "" || len(clean) > 32 {
			continue
		}
		if _, exists := seen[clean]; exists {
			continue
		}
		seen[clean] = struct{}{}
		out = append(out, clean)
	}
	return out
}
