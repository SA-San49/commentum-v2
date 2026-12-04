package main

import (
	"context"
	"encoding/json"
	"flag"
	"fmt"
	"log"
	"os"
	"regexp"
	"strconv"
	"strings"
	"time"

	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgxpool"
)

var (
	digitRe     = regexp.MustCompile(`\d+`)
	epChShortRe = regexp.MustCompile(`^(?:ep|ch|e|c)\s*[:#-]?\s*(\d+)$`)
)

func normalizeProvider(p string) string {
	switch strings.ToLower(strings.TrimSpace(p)) {
	case "anilist":
		return "anilist"
	case "mal", "myanimelist":
		return "mal"
	case "simkl":
		return "simkl"
	default:
		return "other"
	}
}

func normalizeUserProvider(p string) string {
	switch normalizeProvider(p) {
	case "mal":
		return "mal"
	case "simkl":
		return "simkl"
	default:
		return "anilist"
	}
}

func roleRank(role string) int {
	switch strings.ToLower(strings.TrimSpace(role)) {
	case "owner":
		return 6
	case "app_owner":
		return 5
	case "super_admin":
		return 4
	case "admin":
		return 3
	case "moderator":
		return 2
	default:
		return 1
	}
}

func validRole(role string) string {
	switch strings.ToLower(strings.TrimSpace(role)) {
	case "owner", "app_owner", "super_admin", "admin", "moderator", "user":
		return strings.ToLower(strings.TrimSpace(role))
	default:
		return "user"
	}
}

func validReportReason(r string) string {
	switch strings.ToLower(strings.TrimSpace(r)) {
	case "spam", "offensive", "harassment", "spoiler", "nsfw", "off_topic", "other":
		return strings.ToLower(strings.TrimSpace(r))
	default:
		return "other"
	}
}

func validReportStatus(s string) string {
	switch strings.ToLower(strings.TrimSpace(s)) {
	case "pending", "resolved", "dismissed":
		return strings.ToLower(strings.TrimSpace(s))
	case "reviewed":
		return "resolved"
	default:
		return "pending"
	}
}

func nonEmptyPtr(s *string) *string {
	if s == nil {
		return nil
	}
	t := strings.TrimSpace(*s)
	if t == "" {
		return nil
	}
	return &t
}

func strKey(provider, extID string) string {
	return normalizeProvider(provider) + "|" + strings.TrimSpace(extID)
}

func parseV2Tags(raw *string) (*int, []string) {
	if raw == nil {
		return nil, []string{}
	}
	s := strings.TrimSpace(*raw)
	if s == "" || s == "[]" || s == "{}" {
		return nil, []string{}
	}

	var parsed []string
	if strings.HasPrefix(s, "[") {
		if err := json.Unmarshal([]byte(s), &parsed); err != nil {
			parsed = []string{s}
		}
	} else {
		parsed = []string{s}
	}

	// Flatten any comma-separated tag items (e.g. "Spoiler, Episode:3")
	var items []string
	for _, p := range parsed {
		for _, part := range strings.Split(p, ",") {
			if t := strings.TrimSpace(part); t != "" {
				items = append(items, t)
			}
		}
	}

	var tagNum *int
	labelSet := make(map[string]struct{})
	labels := make([]string, 0)
	addLabel := func(lbl string) {
		clean := strings.ReplaceAll(strings.ToLower(strings.TrimSpace(lbl)), " ", "_")
		if clean == "" || clean == "." || clean == "[]" || clean == "{}" {
			return
		}
		if len(clean) > 40 {
			clean = clean[:40]
		}
		if _, seen := labelSet[clean]; !seen {
			labelSet[clean] = struct{}{}
			labels = append(labels, clean)
		}
	}

	for _, t := range items {
		low := strings.ToLower(t)
		hasSpoiler := strings.Contains(low, "spoiler")
		if hasSpoiler {
			addLabel("spoiler")
		}

		// Handle "Spoiler E20", "12 episode", "On episode 4", "Chapter 1157", "episode:6", "ep 5", "ch12", or pure digits
		cleanNoSpoiler := strings.TrimSpace(strings.ReplaceAll(low, "spoiler", ""))
		isEpOrCh := strings.Contains(low, "episode") || strings.Contains(low, "chapter") ||
			strings.HasPrefix(low, "ep:") || strings.HasPrefix(low, "ep ") ||
			strings.HasPrefix(low, "ch:") || strings.HasPrefix(low, "ch ") ||
			epChShortRe.MatchString(cleanNoSpoiler) ||
			(digitRe.MatchString(low) && !strings.ContainsAny(low, "abcdefghijklmnopqrstuvwxyz"))

		if isEpOrCh {
			if m := digitRe.FindString(cleanNoSpoiler); m != "" {
				if n, err := strconv.Atoi(m); err == nil && n >= 0 && tagNum == nil {
					tagNum = &n
					continue
				}
			}
			if m := digitRe.FindString(low); m != "" {
				if n, err := strconv.Atoi(m); err == nil && n >= 0 && tagNum == nil {
					tagNum = &n
					continue
				}
			}
		}

		if !hasSpoiler {
			addLabel(low)
		}
	}
	return tagNum, labels
}

type legacyUserRow struct {
	id                 int
	createdAt          time.Time
	updatedAt          time.Time
	provider           string
	providerUserID     string
	username           string
	avatar             *string
	role               string
	banned             bool
	bannedAt           *time.Time
	bannedReason       *string
	bannedUntil        *time.Time
	muted              bool
	mutedUntil         *time.Time
	mutedReason        *string
	warnings           int
	avatarDecoration   *string
	bannerURL          *string
	bannerTheme        *string
	nameplateTheme     *string
	profileEffectURL   *string
	linkedAniListID    *string
	linkedAniListName  *string
	linkedMALID        *string
	linkedMALName      *string
	linkedSIMKLID      *string
	linkedSIMKLName    *string
	unlockedCustom     []string
}

type legacyCommentRow struct {
	id                int64
	createdAt         time.Time
	updatedAt         time.Time
	provider          string
	extUserID         string
	extMediaID        string
	mediaType         string
	content           string
	parentID          *int64
	deleted           bool
	deletedAt         *time.Time
	pinned            bool
	pinnedAt          *time.Time
	locked            bool
	lockedAt          *time.Time
	editedAt          *time.Time
	editCount         int
	editHistoryRaw    *string
	upvotes           int
	downvotes         int
	userVotesRaw      *string
	reportsRaw        *string
	tagsRaw           *string
	moderationReason  *string
	moderationAction  *string
	moderatedAt       *time.Time
	translatedContent *string
	originalLanguage  *string
	translatedAt      *time.Time
}

func main() {
	srcURL := flag.String("src", "postgres://postgres@127.0.0.1:5433/commentum_v2_backup?sslmode=disable", "Source v2 database URL")
	dstURL := flag.String("dst", "postgres://postgres@127.0.0.1:5433/commentum_v3?sslmode=disable", "Destination v3 database URL")
	apiToken := flag.String("api-token", os.Getenv("API_TOKEN"), "Default client API token to assign to client #1")
	reset := flag.Bool("reset", true, "Truncate destination v3 tables before migrating")
	testSafe := flag.Bool("test-safe", true, "Keep outbound Dantotsu/Discord/push disabled in destination DB")
	flag.Parse()

	ctx, cancel := context.WithTimeout(context.Background(), 10*time.Minute)
	defer cancel()

	src, err := pgxpool.New(ctx, *srcURL)
	if err != nil {
		log.Fatalf("connect src: %v", err)
	}
	defer src.Close()

	dst, err := pgxpool.New(ctx, *dstURL)
	if err != nil {
		log.Fatalf("connect dst: %v", err)
	}
	defer dst.Close()

	if *reset {
		log.Println("[1/9] Resetting destination v3 data tables...")
		_, err := dst.Exec(ctx, `
			TRUNCATE TABLE
				announcement_views, announcement_reads, announcements,
				fcm_tokens, notification_preferences, notifications,
				user_point_adjustments, user_point_rewards, user_points,
				user_unlocked_customizations, customizations_catalog,
				discord_server_configs, discord_links,
				moderation_logs, reports,
				dantotsu_id_mappings, dantotsu_tokens,
				comment_votes, comment_edits, comments,
				media_providers, media,
				user_sessions, clients, user_providers, users
			RESTART IDENTITY CASCADE
		`)
		if err != nil {
			log.Fatalf("truncate dst: %v", err)
		}
	}

	log.Println("[2/9] Migrating commentum_users -> unified users & user_providers...")
	keyToUserID, ownerUserID, legacyUnlocked, err := migrateUsers(ctx, src, dst)
	if err != nil {
		log.Fatalf("migrate users: %v", err)
	}
	log.Printf("    unified users ready: %d provider keys mapped (owner user_id=%d)", len(keyToUserID), ownerUserID)

	clientMap, err := ensureLegacyClients(ctx, src, dst, ownerUserID, *apiToken)
	if err != nil {
		log.Fatalf("ensure legacy clients: %v", err)
	}

	log.Println("[3/9] Migrating customizations_catalog & user unlocks...")
	if err := migrateCustomizations(ctx, src, dst, legacyUnlocked); err != nil {
		log.Fatalf("migrate customizations: %v", err)
	}

	log.Println("[4/9] Migrating media_id_map & media identities -> media & media_providers...")
	mediaMap, alMediaIDs, err := migrateMedia(ctx, src, dst)
	if err != nil {
		log.Fatalf("migrate media: %v", err)
	}
	log.Printf("    media keys mapped: %d", len(mediaMap))

	log.Println("[5/9] Migrating comments, comment_edits, comment_votes & reports...")
	danSet, err := loadDantotsuOriginSet(ctx, src)
	if err != nil {
		log.Fatalf("load dantotsu origins: %v", err)
	}
	migratedCommentIDs, err := migrateComments(ctx, src, dst, keyToUserID, mediaMap, danSet, clientMap)
	if err != nil {
		log.Fatalf("migrate comments: %v", err)
	}
	log.Printf("    comments migrated: %d", len(migratedCommentIDs))

	log.Println("[6/9] Migrating dantotsu_id_mappings & dantotsu_mod_tokens...")
	if err := migrateDantotsu(ctx, src, dst, keyToUserID, migratedCommentIDs, alMediaIDs); err != nil {
		log.Fatalf("migrate dantotsu: %v", err)
	}

	log.Println("[7/9] Migrating user_points, rewards & adjustments...")
	if err := migratePoints(ctx, src, dst, keyToUserID); err != nil {
		log.Fatalf("migrate points: %v", err)
	}

	log.Println("[8/9] Migrating announcements, notifications, preferences & fcm_tokens...")
	if err := migrateComms(ctx, src, dst, keyToUserID, mediaMap, migratedCommentIDs, clientMap); err != nil {
		log.Fatalf("migrate comms: %v", err)
	}

	log.Println("[9/9] Migrating Discord configs & runtime system_settings...")
	if err := migrateDiscordAndSettings(ctx, src, dst, keyToUserID, *testSafe); err != nil {
		log.Fatalf("migrate discord & settings: %v", err)
	}

	if err := applyEnvOwnerRoles(ctx, dst); err != nil {
		log.Printf("warning: failed to apply env owner roles: %v", err)
	}

	log.Println("Migration complete!")
}

func migrateUsers(ctx context.Context, src, dst *pgxpool.Pool) (map[string]int64, int64, map[int64][]string, error) {
	rows, err := src.Query(ctx, `
		SELECT id, COALESCE(created_at, NOW()), COALESCE(updated_at, NOW()),
		       commentum_client_type, commentum_user_id, commentum_username, commentum_user_avatar,
		       COALESCE(commentum_user_role, 'user'),
		       COALESCE(commentum_user_banned, false), commentum_user_banned_at, commentum_user_banned_reason, commentum_user_banned_until,
		       COALESCE(commentum_user_muted, false), commentum_user_muted_until, commentum_user_muted_reason,
		       COALESCE(commentum_user_warnings, 0),
		       avatar_decoration, banner_url, banner_theme, nameplate_theme, profile_effect_url,
		       linked_anilist_id, linked_anilist_username,
		       linked_mal_id, linked_mal_username,
		       linked_simkl_id, linked_simkl_username,
		       COALESCE(unlocked_customizations, '{}'::text[])
		FROM commentum_users
		ORDER BY id ASC
	`)
	if err != nil {
		return nil, 0, nil, err
	}
	defer rows.Close()

	var all []legacyUserRow
	for rows.Next() {
		var r legacyUserRow
		if err := rows.Scan(
			&r.id, &r.createdAt, &r.updatedAt,
			&r.provider, &r.providerUserID, &r.username, &r.avatar, &r.role,
			&r.banned, &r.bannedAt, &r.bannedReason, &r.bannedUntil,
			&r.muted, &r.mutedUntil, &r.mutedReason, &r.warnings,
			&r.avatarDecoration, &r.bannerURL, &r.bannerTheme, &r.nameplateTheme, &r.profileEffectURL,
			&r.linkedAniListID, &r.linkedAniListName,
			&r.linkedMALID, &r.linkedMALName,
			&r.linkedSIMKLID, &r.linkedSIMKLName,
			&r.unlockedCustom,
		); err != nil {
			return nil, 0, nil, err
		}
		r.provider = normalizeUserProvider(r.provider)
		r.providerUserID = strings.TrimSpace(r.providerUserID)
		all = append(all, r)
	}
	if err := rows.Err(); err != nil {
		return nil, 0, nil, err
	}

	// Union-Find over provider account keys ("provider|provider_user_id")
	parent := make(map[string]string, len(all)*2)
	var find func(string) string
	find = func(x string) string {
		if p, ok := parent[x]; !ok {
			parent[x] = x
			return x
		} else if p != x {
			parent[x] = find(p)
			return parent[x]
		}
		return x
	}
	union := func(a, b string) {
		ra, rb := find(a), find(b)
		if ra != rb {
			parent[rb] = ra
		}
	}

	for _, r := range all {
		k := r.provider + "|" + r.providerUserID
		find(k)
		if r.linkedAniListID != nil && strings.TrimSpace(*r.linkedAniListID) != "" {
			union(k, "anilist|"+strings.TrimSpace(*r.linkedAniListID))
		}
		if r.linkedMALID != nil && strings.TrimSpace(*r.linkedMALID) != "" {
			union(k, "mal|"+strings.TrimSpace(*r.linkedMALID))
		}
		if r.linkedSIMKLID != nil && strings.TrimSpace(*r.linkedSIMKLID) != "" {
			union(k, "simkl|"+strings.TrimSpace(*r.linkedSIMKLID))
		}
	}

	type provInfo struct {
		provider string
		uid      string
		username string
		avatar   *string
		banner   *string
		isMain   bool
		linkedAt time.Time
	}
	type mergedGroup struct {
		rows      []legacyUserRow
		providers map[string]provInfo // provider -> info
		extKeys   []string
	}

	groups := make(map[string]*mergedGroup)
	var groupOrder []string

	for _, r := range all {
		k := r.provider + "|" + r.providerUserID
		root := find(k)
		g, ok := groups[root]
		if !ok {
			g = &mergedGroup{providers: make(map[string]provInfo)}
			groups[root] = g
			groupOrder = append(groupOrder, root)
		}
		g.rows = append(g.rows, r)
		g.extKeys = append(g.extKeys, k)

		if _, exists := g.providers[r.provider]; !exists {
			g.providers[r.provider] = provInfo{
				provider: r.provider,
				uid:      r.providerUserID,
				username: r.username,
				avatar:   nonEmptyPtr(r.avatar),
				banner:   nonEmptyPtr(r.bannerURL),
				isMain:   len(g.providers) == 0,
				linkedAt: r.createdAt,
			}
		}
		addLinked := func(prov string, idPtr, namePtr *string) {
			if idPtr == nil || strings.TrimSpace(*idPtr) == "" {
				return
			}
			id := strings.TrimSpace(*idPtr)
			g.extKeys = append(g.extKeys, prov+"|"+id)
			if _, exists := g.providers[prov]; !exists {
				uname := id
				if namePtr != nil && strings.TrimSpace(*namePtr) != "" {
					uname = strings.TrimSpace(*namePtr)
				}
				g.providers[prov] = provInfo{
					provider: prov,
					uid:      id,
					username: uname,
					linkedAt: r.createdAt,
				}
			}
		}
		addLinked("anilist", r.linkedAniListID, r.linkedAniListName)
		addLinked("mal", r.linkedMALID, r.linkedMALName)
		addLinked("simkl", r.linkedSIMKLID, r.linkedSIMKLName)
	}

	keyToUserID := make(map[string]int64, len(all)*2)
	unlockedByUser := make(map[int64][]string)
	var ownerUserID int64
	bestOwnerRank := -1

	tx, err := dst.Begin(ctx)
	if err != nil {
		return nil, 0, nil, err
	}
	defer tx.Rollback(ctx)

	seenProvAccount := make(map[string]struct{}, len(all)*2)

	for _, root := range groupOrder {
		g := groups[root]
		best := g.rows[0]
		earliest := best.createdAt
		latest := best.updatedAt
		maxWarnings := best.warnings
		var bannedAt, bannedUntil, mutedUntil *time.Time
		var bannedReason, mutedReason *string

		for _, r := range g.rows {
			if roleRank(r.role) > roleRank(best.role) {
				best.role = r.role
			}
			if r.updatedAt.After(latest) {
				latest = r.updatedAt
				if strings.TrimSpace(r.username) != "" {
					best.username = r.username
				}
				if p := nonEmptyPtr(r.avatar); p != nil {
					best.avatar = p
				}
				if p := nonEmptyPtr(r.bannerURL); p != nil {
					best.bannerURL = p
				}
			}
			if r.createdAt.Before(earliest) {
				earliest = r.createdAt
			}
			if r.warnings > maxWarnings {
				maxWarnings = r.warnings
			}
			if r.avatarDecoration != nil && best.avatarDecoration == nil {
				best.avatarDecoration = nonEmptyPtr(r.avatarDecoration)
			}
			if r.bannerTheme != nil && best.bannerTheme == nil {
				best.bannerTheme = nonEmptyPtr(r.bannerTheme)
			}
			if r.nameplateTheme != nil && best.nameplateTheme == nil {
				best.nameplateTheme = nonEmptyPtr(r.nameplateTheme)
			}
			if r.profileEffectURL != nil && best.profileEffectURL == nil {
				best.profileEffectURL = nonEmptyPtr(r.profileEffectURL)
			}
			if r.banned {
				if r.bannedAt != nil {
					bannedAt = r.bannedAt
				} else if bannedAt == nil {
					t := r.updatedAt
					bannedAt = &t
				}
				bannedUntil = r.bannedUntil
				bannedReason = nonEmptyPtr(r.bannedReason)
			}
			if r.muted && (r.mutedUntil == nil || r.mutedUntil.After(time.Now())) {
				mutedUntil = r.mutedUntil
				mutedReason = nonEmptyPtr(r.mutedReason)
			}
		}

		uname := strings.TrimSpace(best.username)
		if uname == "" {
			uname = best.provider + "_" + best.providerUserID
		}
		if len(uname) > 64 {
			uname = uname[:64]
		}
		role := validRole(best.role)

		var mutedAt *time.Time
		if mutedUntil != nil || mutedReason != nil {
			mutedAt = &latest
		}

		var newUserID int64
		err := tx.QueryRow(ctx, `
			INSERT INTO users
			 (username, avatar_url, banner_url, primary_provider, role,
			  banned_at, banned_until, banned_reason,
			  muted_at, muted_until, muted_reason, warnings_count,
			  avatar_decoration, banner_theme, nameplate_theme, profile_effect_url,
			  last_seen_at, created_at, updated_at)
			VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15, $16, $17, $18, $17)
			RETURNING id`,
			uname, nonEmptyPtr(best.avatar), nonEmptyPtr(best.bannerURL), best.provider, role,
			bannedAt, bannedUntil, bannedReason,
			mutedAt, mutedUntil, mutedReason, maxWarnings,
			nonEmptyPtr(best.avatarDecoration), nonEmptyPtr(best.bannerTheme),
			nonEmptyPtr(best.nameplateTheme), nonEmptyPtr(best.profileEffectURL),
			latest, earliest,
		).Scan(&newUserID)
		if err != nil {
			return nil, 0, nil, fmt.Errorf("insert user %q: %w", uname, err)
		}

		if roleRank(role) > bestOwnerRank {
			bestOwnerRank = roleRank(role)
			ownerUserID = newUserID
		}

		for _, ek := range g.extKeys {
			keyToUserID[ek] = newUserID
		}
		for _, r := range g.rows {
			if len(r.unlockedCustom) > 0 {
				unlockedByUser[newUserID] = append(unlockedByUser[newUserID], r.unlockedCustom...)
			}
		}

		primaryInserted := false
		for _, provOrder := range []string{best.provider, "anilist", "mal", "simkl"} {
			p, ok := g.providers[provOrder]
			if !ok {
				continue
			}
			acctKey := p.provider + "|" + p.uid
			if _, used := seenProvAccount[acctKey]; used {
				continue
			}
			seenProvAccount[acctKey] = struct{}{}
			isPrim := !primaryInserted
			primaryInserted = true
			if p.username == "" {
				p.username = uname
			}
			_, err := tx.Exec(ctx, `
				INSERT INTO user_providers
				 (user_id, provider, provider_user_id, provider_username, provider_avatar_url, provider_banner_url, is_primary, linked_at)
				VALUES ($1, $2, $3, $4, $5, $6, $7, $8)
				ON CONFLICT DO NOTHING`,
				newUserID, p.provider, p.uid, p.username, p.avatar, p.banner, isPrim, p.linkedAt,
			)
			if err != nil {
				return nil, 0, nil, fmt.Errorf("insert user_provider %s: %w", acctKey, err)
			}
		}
	}

	if err := tx.Commit(ctx); err != nil {
		return nil, 0, nil, err
	}
	return keyToUserID, ownerUserID, unlockedByUser, nil
}

func ensureLegacyClients(ctx context.Context, src, dst *pgxpool.Pool, ownerID int64, apiToken string) (map[string]int64, error) {
	defaultTok := strings.TrimSpace(apiToken)
	var tokArg any
	if defaultTok != "" {
		tokArg = defaultTok
	}

	_, err := dst.Exec(ctx, `
		INSERT INTO clients (id, owner_user_id, name, slug, description, website_url, platform, secret_hash, secret_prefix, api_token, status)
		OVERRIDING SYSTEM VALUE
		VALUES (1, $1, 'Commentum', 'default', 'Primary Commentum API client', 'https://commentum.duckdns.org', 'other', 'default-system-client', 'cmt_def', $2, 'active')
		ON CONFLICT (slug) DO UPDATE SET api_token = COALESCE($2, clients.api_token)`,
		ownerID, tokArg,
	)
	if err != nil {
		return nil, err
	}
	if _, err := dst.Exec(ctx, `SELECT setval(pg_get_serial_sequence('clients', 'id'), COALESCE((SELECT MAX(id) FROM clients), 1))`); err != nil {
		return nil, err
	}

	// Only create app rows for distinct app_ids referenced in v2 announcements (e.g. anymex), no extra dummy clients.
	aRows, err := src.Query(ctx, `SELECT DISTINCT LOWER(TRIM(app_id)) FROM announcements WHERE app_id IS NOT NULL AND TRIM(app_id) <> ''`)
	if err == nil {
		defer aRows.Close()
		for aRows.Next() {
			var slug string
			if aRows.Scan(&slug) != nil || slug == "" || slug == "default" {
				continue
			}
			displayName := strings.ToUpper(slug[:1]) + slug[1:]
			if slug == "anymex" {
				displayName = "AnymeX"
			}
			_, err := dst.Exec(ctx, `
				INSERT INTO clients (owner_user_id, name, slug, description, platform, secret_hash, secret_prefix, status)
				VALUES ($1, $2, $3, 'Migrated app from Commentum v2', 'android', 'migrated-client', 'cmt_mig', 'active')
				ON CONFLICT (slug) DO NOTHING`,
				ownerID, displayName, slug,
			)
			if err != nil {
				return nil, err
			}
		}
	}

	if _, err := dst.Exec(ctx, `SELECT setval(pg_get_serial_sequence('clients', 'id'), COALESCE((SELECT MAX(id) FROM clients), 1))`); err != nil {
		return nil, err
	}
	rows, err := dst.Query(ctx, `SELECT slug, id FROM clients`)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	out := make(map[string]int64)
	for rows.Next() {
		var slug string
		var id int64
		if err := rows.Scan(&slug, &id); err != nil {
			return nil, err
		}
		out[slug] = id
	}
	return out, rows.Err()
}

func applyEnvOwnerRoles(ctx context.Context, dst *pgxpool.Pool) error {
	split := func(vals ...string) []string {
		var out []string
		for _, v := range vals {
			for _, part := range strings.Split(v, ",") {
				if p := strings.TrimSpace(part); p != "" {
					out = append(out, p)
				}
			}
		}
		return out
	}
	for prov, ids := range map[string][]string{
		"anilist": split(os.Getenv("OWNER_ANILIST_IDS"), os.Getenv("OWNER_ANILIST_ID"), os.Getenv("OWNER_AL_ID")),
		"mal":     split(os.Getenv("OWNER_MAL_IDS"), os.Getenv("OWNER_MAL_ID")),
		"simkl":   split(os.Getenv("OWNER_SIMKL_IDS"), os.Getenv("OWNER_SIMKL_ID")),
	} {
		if len(ids) > 0 {
			if _, err := dst.Exec(ctx, `UPDATE users SET role = 'owner' WHERE id IN (SELECT user_id FROM user_providers WHERE provider = $1 AND provider_user_id = ANY($2))`, prov, ids); err != nil {
				return err
			}
		}
	}
	if dids := split(os.Getenv("OWNER_DISCORD_IDS"), os.Getenv("OWNER_DISCORD_ID")); len(dids) > 0 {
		if _, err := dst.Exec(ctx, `UPDATE users SET role = 'owner' WHERE id IN (SELECT user_id FROM discord_links WHERE discord_user_id = ANY($1))`, dids); err != nil {
			return err
		}
	}
	return nil
}

func migrateCustomizations(ctx context.Context, src, dst *pgxpool.Pool, unlocked map[int64][]string) error {
	rows, err := src.Query(ctx, `
		SELECT id, type, title, category, url, asset_id, description, metadata, points_required, is_active, display_order, created_at
		FROM customizations_catalog
	`)
	if err != nil {
		return err
	}
	defer rows.Close()

	validCatalog := make(map[string]struct{})
	var batch pgx.Batch
	for rows.Next() {
		var (
			id, typ, title, cat, url string
			assetID, desc            *string
			meta                     []byte
			pts, order               int
			active                   bool
			created                  time.Time
		)
		if err := rows.Scan(&id, &typ, &title, &cat, &url, &assetID, &desc, &meta, &pts, &active, &order, &created); err != nil {
			return err
		}
		validCatalog[id] = struct{}{}
		batch.Queue(`
			INSERT INTO customizations_catalog (id, type, title, category, url, asset_id, description, metadata, points_required, is_active, display_order, created_at)
			VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12)
			ON CONFLICT (id) DO NOTHING`,
			id, typ, title, cat, url, assetID, desc, meta, pts, active, order, created,
		)
	}
	if err := rows.Err(); err != nil {
		return err
	}
	if err := dst.SendBatch(ctx, &batch).Close(); err != nil {
		return err
	}

	var uBatch pgx.Batch
	for uid, items := range unlocked {
		for _, cid := range items {
			if _, ok := validCatalog[cid]; !ok {
				continue
			}
			uBatch.Queue(`
				INSERT INTO user_unlocked_customizations (user_id, customization_id)
				VALUES ($1, $2) ON CONFLICT DO NOTHING`, uid, cid)
		}
	}
	return dst.SendBatch(ctx, &uBatch).Close()
}

func migrateMedia(ctx context.Context, src, dst *pgxpool.Pool) (map[string]int64, map[int64]int64, error) {
	mediaMap := make(map[string]int64) // "provider|extID" -> media_id
	alMediaIDs := make(map[int64]int64)
	usedProviderScope := make(map[string]int64) // "provider|extID|scope" -> media_id

	canonicalToMediaID := make(map[string]int64)
	var nextMediaID int64

	type mediaInsert struct {
		id  int64
		key *string
	}
	type provInsert struct {
		mediaID  int64
		provider string
		extID    string
		scope    string
	}
	var mediaRows []mediaInsert
	var provRows []provInsert

	ensureMedia := func(canonical *string) int64 {
		if canonical != nil {
			if id, ok := canonicalToMediaID[*canonical]; ok {
				return id
			}
		}
		nextMediaID++
		id := nextMediaID
		if canonical != nil {
			canonicalToMediaID[*canonical] = id
		}
		mediaRows = append(mediaRows, mediaInsert{id: id, key: canonical})
		return id
	}

	linkProvider := func(mediaID int64, prov, extID, mtype string) {
		p := normalizeProvider(prov)
		e := strings.TrimSpace(extID)
		if e == "" {
			return
		}
		scope := ""
		if existingMID, clash := usedProviderScope[p+"|"+e+"|"]; clash && existingMID != mediaID {
			scope = strings.ToLower(strings.TrimSpace(mtype))
			if scope == "" {
				scope = fmt.Sprintf("m%d", mediaID)
			}
			if _, clash2 := usedProviderScope[p+"|"+e+"|"+scope]; clash2 {
				scope = fmt.Sprintf("%s-%d", scope, mediaID)
			}
		}
		if _, exists := usedProviderScope[p+"|"+e+"|"+scope]; !exists {
			usedProviderScope[p+"|"+e+"|"+scope] = mediaID
			provRows = append(provRows, provInsert{mediaID: mediaID, provider: p, extID: e, scope: scope})
		}
		k := p + "|" + e
		if _, exists := mediaMap[k]; !exists {
			mediaMap[k] = mediaID
		}
		if p == "anilist" {
			if alNum, perr := strconv.ParseInt(e, 10, 64); perr == nil && alNum > 0 {
				alMediaIDs[mediaID] = alNum
			}
		}
	}

	// 1. All rows from media_id_map
	rows, err := src.Query(ctx, `SELECT client_type, media_id, map_key, media_type FROM media_id_map ORDER BY map_key, client_type`)
	if err != nil {
		return nil, nil, err
	}
	for rows.Next() {
		var ctype, extID, mapKey, mtype string
		if err := rows.Scan(&ctype, &extID, &mapKey, &mtype); err != nil {
			rows.Close()
			return nil, nil, err
		}
		mk := strings.TrimSpace(mapKey)
		mid := ensureMedia(&mk)
		linkProvider(mid, ctype, extID, mtype)
	}
	rows.Close()
	if err := rows.Err(); err != nil {
		return nil, nil, err
	}

	// 2. Any media referenced directly in comments or dantotsu_id_mappings not yet in media_id_map
	cRows, err := src.Query(ctx, `SELECT DISTINCT client_type, media_id, media_type FROM comments`)
	if err != nil {
		return nil, nil, err
	}
	for cRows.Next() {
		var ctype, extID, mtype string
		if err := cRows.Scan(&ctype, &extID, &mtype); err != nil {
			cRows.Close()
			return nil, nil, err
		}
		k := strKey(ctype, extID)
		if _, ok := mediaMap[k]; !ok {
			mid := ensureMedia(nil)
			linkProvider(mid, ctype, extID, mtype)
		}
	}
	cRows.Close()

	dRows, err := src.Query(ctx, `SELECT DISTINCT media_id FROM dantotsu_id_mappings`)
	if err != nil {
		return nil, nil, err
	}
	for dRows.Next() {
		var alID int64
		if err := dRows.Scan(&alID); err != nil {
			dRows.Close()
			return nil, nil, err
		}
		k := fmt.Sprintf("anilist|%d", alID)
		if _, ok := mediaMap[k]; !ok {
			mid := ensureMedia(nil)
			linkProvider(mid, "anilist", strconv.FormatInt(alID, 10), "anime")
		}
	}
	dRows.Close()

	// Flush in fast batches of 1,000
	const bSize = 1000
	var b pgx.Batch
	flush := func() error {
		if b.Len() == 0 {
			return nil
		}
		err := dst.SendBatch(ctx, &b).Close()
		b = pgx.Batch{}
		return err
	}

	for _, m := range mediaRows {
		b.Queue(`INSERT INTO media (id, canonical_key) OVERRIDING SYSTEM VALUE VALUES ($1, $2)`, m.id, m.key)
		if b.Len() >= bSize {
			if err := flush(); err != nil {
				return nil, nil, err
			}
		}
	}
	if err := flush(); err != nil {
		return nil, nil, err
	}

	for _, p := range provRows {
		b.Queue(`INSERT INTO media_providers (media_id, provider, external_id, scope) VALUES ($1, $2, $3, $4) ON CONFLICT DO NOTHING`, p.mediaID, p.provider, p.extID, p.scope)
		if b.Len() >= bSize {
			if err := flush(); err != nil {
				return nil, nil, err
			}
		}
	}
	if err := flush(); err != nil {
		return nil, nil, err
	}

	if _, err := dst.Exec(ctx, `SELECT setval(pg_get_serial_sequence('media', 'id'), COALESCE((SELECT MAX(id) FROM media), 1))`); err != nil {
		return nil, nil, err
	}

	return mediaMap, alMediaIDs, nil
}

func loadDantotsuOriginSet(ctx context.Context, src *pgxpool.Pool) (map[int64]string, error) {
	rows, err := src.Query(ctx, `SELECT commentum_id, COALESCE(origin, 'dantotsu') FROM dantotsu_id_mappings`)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	out := make(map[int64]string)
	for rows.Next() {
		var cid int64
		var origin string
		if err := rows.Scan(&cid, &origin); err != nil {
			return nil, err
		}
		out[cid] = origin
	}
	return out, rows.Err()
}

func migrateComments(ctx context.Context, src, dst *pgxpool.Pool, keyToUserID map[string]int64, mediaMap map[string]int64, danSet map[int64]string, clientMap map[string]int64) (map[int64]int64, error) {
	rows, err := src.Query(ctx, `
		SELECT id, COALESCE(created_at, NOW()), COALESCE(updated_at, NOW()),
		       client_type, user_id, media_id, media_type, content, parent_id,
		       COALESCE(deleted, false), deleted_at,
		       COALESCE(pinned, false), pinned_at,
		       COALESCE(locked, false), locked_at,
		       edited_at, COALESCE(edit_count, 0), edit_history,
		       COALESCE(upvotes, 0), COALESCE(downvotes, 0),
		       user_votes, reports, tags,
		       moderation_reason, moderation_action, moderated_at,
		       translated_content, original_language, translated_at
		FROM comments
		ORDER BY id ASC
	`)
	if err != nil {
		return nil, err
	}
	defer rows.Close()

	all := make([]legacyCommentRow, 0, 35000)
	byID := make(map[int64]legacyCommentRow, 35000)
	for rows.Next() {
		var c legacyCommentRow
		if err := rows.Scan(
			&c.id, &c.createdAt, &c.updatedAt,
			&c.provider, &c.extUserID, &c.extMediaID, &c.mediaType, &c.content, &c.parentID,
			&c.deleted, &c.deletedAt, &c.pinned, &c.pinnedAt, &c.locked, &c.lockedAt,
			&c.editedAt, &c.editCount, &c.editHistoryRaw, &c.upvotes, &c.downvotes,
			&c.userVotesRaw, &c.reportsRaw, &c.tagsRaw,
			&c.moderationReason, &c.moderationAction, &c.moderatedAt,
			&c.translatedContent, &c.originalLanguage, &c.translatedAt,
		); err != nil {
			return nil, err
		}
		all = append(all, c)
		byID[c.id] = c
	}
	if err := rows.Err(); err != nil {
		return nil, err
	}

	// Compute topological depth so parents always insert before children
	depths := make(map[int64]int, len(all))
	var getDepth func(int64) int
	getDepth = func(id int64) int {
		if d, ok := depths[id]; ok {
			return d
		}
		c, ok := byID[id]
		if !ok || c.parentID == nil {
			depths[id] = 0
			return 0
		}
		d := getDepth(*c.parentID) + 1
		depths[id] = d
		return d
	}
	for _, c := range all {
		getDepth(c.id)
	}

	// Sort by depth ascending, then id ascending
	maxDepth := 0
	for _, d := range depths {
		if d > maxDepth {
			maxDepth = d
		}
	}

	resolveUID := func(provHint, rawUID string) (int64, bool) {
		rawUID = strings.TrimSpace(rawUID)
		if rawUID == "" {
			return 0, false
		}
		if uid, ok := keyToUserID[normalizeUserProvider(provHint)+"|"+rawUID]; ok {
			return uid, true
		}
		for _, p := range []string{"anilist", "mal", "simkl"} {
			if uid, ok := keyToUserID[p+"|"+rawUID]; ok {
				return uid, true
			}
		}
		return 0, false
	}

	migratedIDs := make(map[int64]int64, len(all)) // commentID -> author UserID

	const batchSize = 500
	for d := 0; d <= maxDepth; d++ {
		var batch pgx.Batch
		flush := func() error {
			if batch.Len() == 0 {
				return nil
			}
			br := dst.SendBatch(ctx, &batch)
			err := br.Close()
			batch = pgx.Batch{}
			return err
		}

		for _, c := range all {
			if depths[c.id] != d {
				continue
			}
			uid, ok := resolveUID(c.provider, c.extUserID)
			if !ok {
				continue
			}
			mid, ok := mediaMap[strKey(c.provider, c.extMediaID)]
			if !ok {
				continue
			}
			if c.parentID != nil {
				if _, pOK := migratedIDs[*c.parentID]; !pOK {
					continue
				}
			}

			clientID := appIDToClientID("", clientMap)
			_ = danSet
			delAt := c.deletedAt
			if c.deleted && delAt == nil {
				t := c.updatedAt
				delAt = &t
			}
			content := c.content
			if len(content) == 0 {
				content = " "
			} else if len(content) > 10000 {
				content = content[:10000]
			}
			tagNum, labels := parseV2Tags(c.tagsRaw)
			if c.upvotes < 0 {
				c.upvotes = 0
			}
			if c.downvotes < 0 {
				c.downvotes = 0
			}

			batch.Queue(`
				INSERT INTO comments
				 (id, media_id, user_id, client_id, source_provider, parent_id, depth,
				  content, tag, labels, pinned, pinned_at, locked, locked_at,
				  edited_at, edit_count, deleted_at, moderation_action, moderation_reason, moderated_at,
				  upvotes, downvotes, original_language, translated_content, translated_at, created_at, updated_at)
				OVERRIDING SYSTEM VALUE
				VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17,$18,$19,$20,$21,$22,$23,$24,$25,$26,$27)`,
				c.id, mid, uid, clientID, normalizeProvider(c.provider), c.parentID, d,
				content, tagNum, labels, c.pinned, c.pinnedAt, c.locked, c.lockedAt,
				c.editedAt, max(0, c.editCount), delAt, nonEmptyPtr(c.moderationAction), nonEmptyPtr(c.moderationReason), c.moderatedAt,
				c.upvotes, c.downvotes, nonEmptyPtr(c.originalLanguage), nonEmptyPtr(c.translatedContent), c.translatedAt, c.createdAt, c.updatedAt,
			)
			migratedIDs[c.id] = uid
			if batch.Len() >= batchSize {
				if err := flush(); err != nil {
					return nil, err
				}
			}
		}
		if err := flush(); err != nil {
			return nil, err
		}
	}

	if _, err := dst.Exec(ctx, `SELECT setval(pg_get_serial_sequence('comments', 'id'), COALESCE((SELECT MAX(id) FROM comments), 1))`); err != nil {
		return nil, err
	}

	// Migrate edit_history, user_votes, and reports in batches
	var subBatch pgx.Batch
	flushSub := func() error {
		if subBatch.Len() == 0 {
			return nil
		}
		err := dst.SendBatch(ctx, &subBatch).Close()
		subBatch = pgx.Batch{}
		return err
	}

	for _, c := range all {
		authorUID, ok := migratedIDs[c.id]
		if !ok {
			continue
		}

		// Edits
		if c.editHistoryRaw != nil && strings.HasPrefix(strings.TrimSpace(*c.editHistoryRaw), "[") {
			var edits []struct {
				OldContent string `json:"oldContent"`
				NewContent string `json:"newContent"`
				EditedAt   string `json:"editedAt"`
				EditedBy   string `json:"editedBy"`
			}
			if json.Unmarshal([]byte(*c.editHistoryRaw), &edits) == nil {
				for _, ed := range edits {
					editor := authorUID
					if u, found := resolveUID(c.provider, ed.EditedBy); found {
						editor = u
					}
					ts, err := time.Parse(time.RFC3339, ed.EditedAt)
					if err != nil {
						ts = c.updatedAt
					}
					subBatch.Queue(`
						INSERT INTO comment_edits (comment_id, edited_by, old_content, new_content, created_at)
						VALUES ($1, $2, $3, $4, $5)`,
						c.id, editor, ed.OldContent, ed.NewContent, ts,
					)
				}
			}
		}

		// Votes
		if c.userVotesRaw != nil && strings.HasPrefix(strings.TrimSpace(*c.userVotesRaw), "{") {
			var votes map[string]string
			if json.Unmarshal([]byte(*c.userVotesRaw), &votes) == nil {
				for voterKey, dir := range votes {
					var val int16
					switch strings.ToLower(dir) {
					case "upvote", "up", "1":
						val = 1
					case "downvote", "down", "-1":
						val = -1
					default:
						continue
					}
					voterUID, found := resolveUID(c.provider, voterKey)
					if !found {
						continue
					}
					subBatch.Queue(`
						INSERT INTO comment_votes (comment_id, user_id, vote, created_at, updated_at)
						VALUES ($1, $2, $3, $4, $4)
						ON CONFLICT DO NOTHING`,
						c.id, voterUID, val, c.updatedAt,
					)
				}
			}
		}

		// Reports
		if c.reportsRaw != nil && strings.HasPrefix(strings.TrimSpace(*c.reportsRaw), "[") {
			var reps []struct {
				ReporterID  string `json:"reporter_id"`
				Reason      string `json:"reason"`
				Notes       string `json:"notes"`
				Status      string `json:"status"`
				ReviewedBy  string `json:"reviewed_by"`
				ReviewedAt  string `json:"reviewed_at"`
				ReviewNotes string `json:"review_notes"`
				CreatedAt   string `json:"created_at"`
			}
			if json.Unmarshal([]byte(*c.reportsRaw), &reps) == nil {
				for _, rp := range reps {
					repUID, found := resolveUID(c.provider, rp.ReporterID)
					if !found {
						continue
					}
					var revBy *int64
					if u, found := resolveUID(c.provider, rp.ReviewedBy); found {
						revBy = &u
					}
					var revAt *time.Time
					if t, err := time.Parse(time.RFC3339, rp.ReviewedAt); err == nil {
						revAt = &t
					}
					created, err := time.Parse(time.RFC3339, rp.CreatedAt)
					if err != nil {
						created = c.createdAt
					}
					subBatch.Queue(`
						INSERT INTO reports (comment_id, reporter_id, reason, notes, status, reviewed_by, reviewed_at, review_notes, created_at)
						VALUES ($1, $2, $3, NULLIF($4, ''), $5, $6, $7, NULLIF($8, ''), $9)
						ON CONFLICT DO NOTHING`,
						c.id, repUID, validReportReason(rp.Reason), rp.Notes, validReportStatus(rp.Status), revBy, revAt, rp.ReviewNotes, created,
					)
				}
			}
		}

		if subBatch.Len() >= batchSize {
			if err := flushSub(); err != nil {
				return nil, err
			}
		}
	}
	if err := flushSub(); err != nil {
		return nil, err
	}

	return migratedIDs, nil
}

func migrateDantotsu(ctx context.Context, src, dst *pgxpool.Pool, keyToUserID map[string]int64, migratedComments map[int64]int64, _ map[int64]int64) error {
	rows, err := src.Query(ctx, `SELECT dantotsu_comment_id, commentum_id, media_id, COALESCE(origin, 'dantotsu'), COALESCE(synced_at, NOW()) FROM dantotsu_id_mappings`)
	if err != nil {
		return err
	}
	var batch pgx.Batch
	for rows.Next() {
		var danID, comID, alMediaID int64
		var origin string
		var syncedAt time.Time
		if err := rows.Scan(&danID, &comID, &alMediaID, &origin, &syncedAt); err != nil {
			rows.Close()
			return err
		}
		if _, ok := migratedComments[comID]; !ok {
			continue
		}
		if origin != "commentum" {
			origin = "dantotsu"
		}
		batch.Queue(`
			INSERT INTO dantotsu_id_mappings (dantotsu_comment_id, comment_id, anilist_media_id, origin, created_at)
			VALUES ($1, $2, $3, $4, $5)
			ON CONFLICT DO NOTHING`,
			danID, comID, alMediaID, origin, syncedAt,
		)
		if batch.Len() >= 500 {
			if err := dst.SendBatch(ctx, &batch).Close(); err != nil {
				rows.Close()
				return err
			}
			batch = pgx.Batch{}
		}
	}
	rows.Close()
	if batch.Len() > 0 {
		if err := dst.SendBatch(ctx, &batch).Close(); err != nil {
			return err
		}
	}

	// Sync child counts into dantotsu_reply_count cleanly
	_, _ = dst.Exec(ctx, `
		UPDATE dantotsu_id_mappings dm
		SET dantotsu_reply_count = sub.cnt
		FROM (
			SELECT parent_id, COUNT(*)::int AS cnt
			FROM comments
			WHERE parent_id IS NOT NULL AND deleted_at IS NULL
			GROUP BY parent_id
		) sub
		WHERE dm.comment_id = sub.parent_id
	`)

	tRows, err := src.Query(ctx, `SELECT user_id, COALESCE(username, ''), anilist_token, dantotsu_auth_token, COALESCE(is_mod, true), COALESCE(is_admin, false), COALESCE(last_verified_at, NOW()), COALESCE(updated_at, NOW()) FROM dantotsu_mod_tokens`)
	if err != nil {
		return err
	}
	defer tRows.Close()
	for tRows.Next() {
		var alUID, uname, alTok, danTok string
		var isMod, isAdmin bool
		var verifiedAt, updatedAt time.Time
		if err := tRows.Scan(&alUID, &uname, &alTok, &danTok, &isMod, &isAdmin, &verifiedAt, &updatedAt); err != nil {
			return err
		}
		var uidPtr *int64
		if uid, ok := keyToUserID["anilist|"+strings.TrimSpace(alUID)]; ok {
			uidPtr = &uid
		}
		if _, err := dst.Exec(ctx, `
			INSERT INTO dantotsu_tokens (anilist_user_id, user_id, username, anilist_token, dantotsu_auth_token, is_mod, is_admin, last_verified_at, updated_at)
			VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9)
			ON CONFLICT (anilist_user_id) DO NOTHING`,
			alUID, uidPtr, uname, alTok, danTok, isMod, isAdmin, verifiedAt, updatedAt,
		); err != nil {
			return err
		}
	}
	return tRows.Err()
}

func migratePoints(ctx context.Context, src, dst *pgxpool.Pool, keyToUserID map[string]int64) error {
	rows, err := src.Query(ctx, `
		SELECT user_id, client_type, total_points, tier, current_streak, longest_streak, real_points, points_spent, points_bonus, updated_at
		FROM user_points
	`)
	if err != nil {
		return err
	}
	type aggPts struct {
		real, total, spent, bonus int64
		tier                      string
		streak, longest           int
		updatedAt                 time.Time
	}
	byUID := make(map[int64]*aggPts)
	for rows.Next() {
		var rawUID, ctype, tier string
		var total, real, spent, bonus int64
		var streak, longest int
		var updated time.Time
		if err := rows.Scan(&rawUID, &ctype, &total, &tier, &streak, &longest, &real, &spent, &bonus, &updated); err != nil {
			rows.Close()
			return err
		}
		uid, ok := keyToUserID[normalizeUserProvider(ctype)+"|"+strings.TrimSpace(rawUID)]
		if !ok {
			continue
		}
		cur, exists := byUID[uid]
		if !exists {
			byUID[uid] = &aggPts{real: real, total: total, spent: max(int64(0), spent), bonus: max(int64(0), bonus), tier: tier, streak: max(0, streak), longest: max(0, longest), updatedAt: updated}
		} else {
			if real > cur.real {
				cur.real = real
				cur.tier = tier
			}
			if total > cur.total {
				cur.total = total
			}
			cur.spent += max(int64(0), spent)
			cur.bonus += max(int64(0), bonus)
			cur.streak = max(cur.streak, streak)
			cur.longest = max(cur.longest, longest)
		}
	}
	rows.Close()

	var batch pgx.Batch
	for uid, p := range byUID {
		batch.Queue(`
			INSERT INTO user_points (user_id, real_points, total_points, points_spent, points_bonus, tier, streak_days, longest_streak, updated_at)
			VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9)
			ON CONFLICT (user_id) DO NOTHING`,
			uid, p.real, p.total, p.spent, p.bonus, p.tier, p.streak, p.longest, p.updatedAt,
		)
		if batch.Len() >= 500 {
			if err := dst.SendBatch(ctx, &batch).Close(); err != nil {
				return err
			}
			batch = pgx.Batch{}
		}
	}
	if batch.Len() > 0 {
		if err := dst.SendBatch(ctx, &batch).Close(); err != nil {
			return err
		}
	}

	// Ad rewards & spends -> user_point_rewards
	rRows, err := src.Query(ctx, `SELECT user_id, client_type, ad_id, points, created_at FROM user_ad_rewards`)
	if err == nil {
		for rRows.Next() {
			var rawUID, ctype, ref string
			var pts int
			var created time.Time
			if rRows.Scan(&rawUID, &ctype, &ref, &pts, &created) == nil && pts > 0 {
				if uid, ok := keyToUserID[normalizeUserProvider(ctype)+"|"+strings.TrimSpace(rawUID)]; ok {
					_, _ = dst.Exec(ctx, `INSERT INTO user_point_rewards (user_id, ref_id, kind, points, created_at) VALUES ($1,$2,'earn',$3,$4) ON CONFLICT DO NOTHING`, uid, ref, pts, created)
				}
			}
		}
		rRows.Close()
	}

	sRows, err := src.Query(ctx, `SELECT user_id, client_type, ref_id, points, created_at FROM user_point_spends`)
	if err == nil {
		for sRows.Next() {
			var rawUID, ctype, ref string
			var pts int
			var created time.Time
			if sRows.Scan(&rawUID, &ctype, &ref, &pts, &created) == nil && pts > 0 {
				if uid, ok := keyToUserID[normalizeUserProvider(ctype)+"|"+strings.TrimSpace(rawUID)]; ok {
					_, _ = dst.Exec(ctx, `INSERT INTO user_point_rewards (user_id, ref_id, kind, points, created_at) VALUES ($1,$2,'spend',$3,$4) ON CONFLICT DO NOTHING`, uid, ref, pts, created)
				}
			}
		}
		sRows.Close()
	}

	aRows, err := src.Query(ctx, `SELECT user_id, client_type, points, reason, created_at FROM user_point_adjustments`)
	if err == nil {
		for aRows.Next() {
			var rawUID, ctype, reason string
			var pts int64
			var created time.Time
			if aRows.Scan(&rawUID, &ctype, &reason, &pts, &created) == nil && pts != 0 {
				if uid, ok := keyToUserID[normalizeUserProvider(ctype)+"|"+strings.TrimSpace(rawUID)]; ok {
					_, _ = dst.Exec(ctx, `INSERT INTO user_point_adjustments (user_id, points, reason, created_at) VALUES ($1,$2,$3,$4)`, uid, pts, reason, created)
				}
			}
		}
		aRows.Close()
	}

	return nil
}

func appIDToClientID(appID string, clientMap map[string]int64) int64 {
	slug := strings.ToLower(strings.TrimSpace(appID))
	if id, ok := clientMap[slug]; ok {
		return id
	}
	if id, ok := clientMap["default"]; ok {
		return id
	}
	return 1
}

func migrateComms(ctx context.Context, src, dst *pgxpool.Pool, keyToUserID map[string]int64, _ map[string]int64, migratedComments map[int64]int64, clientMap map[string]int64) error {
	resolveAnyUID := func(raw string) *int64 {
		raw = strings.TrimSpace(raw)
		if raw == "" {
			return nil
		}
		for _, p := range []string{"anilist", "mal", "simkl"} {
			if uid, ok := keyToUserID[p+"|"+raw]; ok {
				return &uid
			}
		}
		return nil
	}

	// Announcements
	aRows, err := src.Query(ctx, `
		SELECT id, app_id, title, short_description, full_content, COALESCE(category, 'general'),
		       COALESCE(priority, 0), COALESCE(target_roles, '{}'), COALESCE(status, 'draft'),
		       COALESCE(pinned, false), COALESCE(featured, false), published_at, expires_at,
		       COALESCE(view_count, 0), COALESCE(created_at, NOW()), COALESCE(updated_at, NOW())
		FROM announcements ORDER BY id ASC
	`)
	if err != nil {
		return err
	}
	annIDs := make(map[int64]struct{})
	for aRows.Next() {
		var id int64
		var appID, title, shortDesc, fullContent, cat, status string
		var priority, viewCount int
		var roles []string
		var pinned, featured bool
		var pubAt, expAt *time.Time
		var createdAt, updatedAt time.Time
		if err := aRows.Scan(&id, &appID, &title, &shortDesc, &fullContent, &cat, &priority, &roles, &status, &pinned, &featured, &pubAt, &expAt, &viewCount, &createdAt, &updatedAt); err != nil {
			aRows.Close()
			return err
		}
		cid := appIDToClientID(appID, clientMap)
		_, err = dst.Exec(ctx, `
			INSERT INTO announcements
			 (id, client_id, title, short_description, full_content, category, priority, target_roles, status, pinned, featured, published_at, expires_at, view_count, created_at, updated_at)
			OVERRIDING SYSTEM VALUE
			VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16)`,
			id, cid, title, shortDesc, fullContent, cat, priority, roles, status, pinned, featured, pubAt, expAt, max(0, viewCount), createdAt, updatedAt,
		)
		if err != nil {
			aRows.Close()
			return err
		}
		annIDs[id] = struct{}{}
	}
	aRows.Close()
	_, _ = dst.Exec(ctx, `SELECT setval(pg_get_serial_sequence('announcements', 'id'), COALESCE((SELECT MAX(id) FROM announcements), 1))`)

	// Announcement reads
	arRows, err := src.Query(ctx, `SELECT announcement_id, user_id, COALESCE(read_at, NOW()) FROM announcement_reads WHERE announcement_id IS NOT NULL`)
	if err == nil {
		var b pgx.Batch
		for arRows.Next() {
			var aid int64
			var rawUID string
			var readAt time.Time
			if arRows.Scan(&aid, &rawUID, &readAt) == nil {
				if _, ok := annIDs[aid]; !ok {
					continue
				}
				if uid := resolveAnyUID(rawUID); uid != nil {
					b.Queue(`INSERT INTO announcement_reads (announcement_id, user_id, read_at) VALUES ($1,$2,$3) ON CONFLICT DO NOTHING`, aid, *uid, readAt)
					if b.Len() >= 500 {
						_ = dst.SendBatch(ctx, &b).Close()
						b = pgx.Batch{}
					}
				}
			}
		}
		arRows.Close()
		if b.Len() > 0 {
			_ = dst.SendBatch(ctx, &b).Close()
		}
	}

	// Notification preferences
	npRows, err := src.Query(ctx, `
		SELECT client_type, user_id, COALESCE(notify_on_reply,true), COALESCE(notify_on_vote,true),
		       COALESCE(notify_on_mention,true), COALESCE(notify_on_announcement,true),
		       COALESCE(notify_on_recent_comment,true), COALESCE(notify_on_comment_delete,false),
		       COALESCE(notify_on_mod_action,true), COALESCE(updated_at, NOW())
		FROM notification_preferences
	`)
	if err == nil {
		for npRows.Next() {
			var ctype, rawUID string
			var r, v, m, a, rc, d, mod bool
			var updated time.Time
			if npRows.Scan(&ctype, &rawUID, &r, &v, &m, &a, &rc, &d, &mod, &updated) == nil {
				if uid, ok := keyToUserID[normalizeUserProvider(ctype)+"|"+strings.TrimSpace(rawUID)]; ok {
					_, _ = dst.Exec(ctx, `
						INSERT INTO notification_preferences
						 (user_id, notify_on_reply, notify_on_vote, notify_on_mention, notify_on_announcement, notify_on_recent_comment, notify_on_comment_delete, notify_on_mod_action, updated_at)
						VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9)
						ON CONFLICT (user_id) DO NOTHING`,
						uid, r, v, m, a, rc, d, mod, updated,
					)
				}
			}
		}
		npRows.Close()
	}

	// FCM tokens
	fRows, err := src.Query(ctx, `
		SELECT client_type, user_id, fcm_token, COALESCE(platform, 'android'), device_info, app_version, COALESCE(is_active, true), COALESCE(last_used_at, NOW()), COALESCE(created_at, NOW())
		FROM fcm_tokens
	`)
	if err == nil {
		var b pgx.Batch
		for fRows.Next() {
			var ctype, rawUID, tok, platform string
			var devInfo, appVer *string
			var active bool
			var lastUsed, created time.Time
			if fRows.Scan(&ctype, &rawUID, &tok, &platform, &devInfo, &appVer, &active, &lastUsed, &created) == nil {
				uid, ok := keyToUserID[normalizeUserProvider(ctype)+"|"+strings.TrimSpace(rawUID)]
				if !ok || strings.TrimSpace(tok) == "" {
					continue
				}
				var devJSON []byte
				if devInfo != nil && strings.HasPrefix(strings.TrimSpace(*devInfo), "{") {
					devJSON = []byte(*devInfo)
				}
				b.Queue(`
					INSERT INTO fcm_tokens (user_id, client_id, fcm_token, platform, device_info, app_version, is_active, last_used_at, created_at)
					VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9)
					ON CONFLICT (user_id, fcm_token) DO NOTHING`,
					uid, appIDToClientID("", clientMap), tok, platform, devJSON, appVer, active, lastUsed, created,
				)
				if b.Len() >= 500 {
					_ = dst.SendBatch(ctx, &b).Close()
					b = pgx.Batch{}
				}
			}
		}
		fRows.Close()
		if b.Len() > 0 {
			_ = dst.SendBatch(ctx, &b).Close()
		}
	}

	// Notifications
	nRows, err := src.Query(ctx, `
		SELECT client_type, user_id, type, title, body, comment_id, actor_id, metadata, COALESCE(is_read, false), read_at, COALESCE(created_at, NOW())
		FROM notifications
	`)
	if err == nil {
		var b pgx.Batch
		for nRows.Next() {
			var ctype, rawUID, ntype, title, body string
			var rawCID, rawActor *string
			var meta []byte
			var isRead bool
			var readAt *time.Time
			var created time.Time
			if nRows.Scan(&ctype, &rawUID, &ntype, &title, &body, &rawCID, &rawActor, &meta, &isRead, &readAt, &created) == nil {
				uid, ok := keyToUserID[normalizeUserProvider(ctype)+"|"+strings.TrimSpace(rawUID)]
				if !ok {
					if p := resolveAnyUID(rawUID); p != nil {
						uid = *p
					} else {
						continue
					}
				}
				var comIDPtr *int64
				if rawCID != nil {
					if parsed, perr := strconv.ParseInt(strings.TrimSpace(*rawCID), 10, 64); perr == nil {
						if _, exists := migratedComments[parsed]; exists {
							comIDPtr = &parsed
						}
					}
				}
				var actorPtr *int64
				if rawActor != nil {
					actorPtr = resolveAnyUID(*rawActor)
				}
				if len(meta) == 0 {
					meta = []byte("{}")
				}
				b.Queue(`
					INSERT INTO notifications (user_id, client_id, type, title, body, actor_id, comment_id, metadata, is_read, read_at, created_at)
					VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11)`,
					uid, appIDToClientID("", clientMap), ntype, title, body, actorPtr, comIDPtr, meta, isRead, readAt, created,
				)
				if b.Len() >= 500 {
					_ = dst.SendBatch(ctx, &b).Close()
					b = pgx.Batch{}
				}
			}
		}
		nRows.Close()
		if b.Len() > 0 {
			_ = dst.SendBatch(ctx, &b).Close()
		}
	}

	return nil
}

func migrateDiscordAndSettings(ctx context.Context, src, dst *pgxpool.Pool, keyToUserID map[string]int64, testSafe bool) error {
	dRows, err := src.Query(ctx, `SELECT discord_user_id, discord_username, discord_avatar, platform_user_id, platform_type, COALESCE(created_at, NOW()), COALESCE(updated_at, NOW()) FROM discord_users`)
	if err == nil {
		for dRows.Next() {
			var did, dname, puid, ptype string
			var dav *string
			var created, updated time.Time
			if dRows.Scan(&did, &dname, &dav, &puid, &ptype, &created, &updated) == nil {
				if uid, ok := keyToUserID[normalizeUserProvider(ptype)+"|"+strings.TrimSpace(puid)]; ok {
					_, _ = dst.Exec(ctx, `
						INSERT INTO discord_links (discord_user_id, user_id, discord_username, discord_avatar, created_at, updated_at)
						VALUES ($1,$2,$3,$4,$5,$6) ON CONFLICT DO NOTHING`,
						did, uid, dname, dav, created, updated,
					)
				}
			}
		}
		dRows.Close()
	}

	scRows, err := src.Query(ctx, `SELECT guild_id, server_name, user_activity_channel_id, updates_channel_id, moderation_channel_id, COALESCE(is_active, true) FROM server_configs`)
	if err == nil {
		for scRows.Next() {
			var gid, sname string
			var ua, up, mod *string
			var active bool
			if scRows.Scan(&gid, &sname, &ua, &up, &mod, &active) == nil {
				if testSafe {
					active = false
				}
				_, _ = dst.Exec(ctx, `
					INSERT INTO discord_server_configs (guild_id, guild_name, user_activity_channel_id, updates_channel_id, moderation_channel_id, enabled)
					VALUES ($1,$2,$3,$4,$5,$6)
					ON CONFLICT (guild_id) DO UPDATE SET
						guild_name = COALESCE(NULLIF(EXCLUDED.guild_name, ''), discord_server_configs.guild_name),
						user_activity_channel_id = COALESCE(EXCLUDED.user_activity_channel_id, discord_server_configs.user_activity_channel_id),
						updates_channel_id = COALESCE(EXCLUDED.updates_channel_id, discord_server_configs.updates_channel_id),
						moderation_channel_id = COALESCE(EXCLUDED.moderation_channel_id, discord_server_configs.moderation_channel_id),
						enabled = EXCLUDED.enabled`,
					gid, sname, ua, up, mod, active,
				)
			}
		}
		scRows.Close()
	}

	allowedKeys := map[string]bool{
		"system_enabled": true, "voting_enabled": true, "decorations_enabled": true,
		"reporting_enabled": true, "max_nesting_level": true, "banned_keywords": true,
		"comment_cooldown_seconds": true, "rate_limit_comments_per_minute": true,
		"rate_limit_comments_per_hour": true, "rate_limit_reports_per_minute": true,
		"rate_limit_reports_per_hour": true, "points_enabled": true,
		"points_per_comment": true, "points_per_reply": true,
		"points_per_upvote_received": true, "points_per_downvote_received": true,
		"points_per_vote_cast": true, "points_per_pinned": true,
		"points_streak_7_day_bonus": true, "points_streak_30_day_bonus": true,
		"points_penalty_warning": true, "points_penalty_mod_delete": true,
		"points_penalty_ban": true, "points_per_ad": true,
	}

	cfgRows, err := src.Query(ctx, `SELECT key, value FROM config`)
	if err == nil {
		for cfgRows.Next() {
			var k, v string
			if cfgRows.Scan(&k, &v) == nil && allowedKeys[k] {
				v = strings.TrimSpace(v)
				if v == "" {
					continue
				}
				var rawJSON json.RawMessage
				if json.Valid([]byte(v)) {
					rawJSON = json.RawMessage(v)
				} else {
					b, _ := json.Marshal(v)
					rawJSON = b
				}
				_, _ = dst.Exec(ctx, `
					INSERT INTO system_settings (key, value) VALUES ($1, $2)
					ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value`,
					k, rawJSON,
				)
			}
		}
		cfgRows.Close()
	}

	if testSafe {
		_, _ = dst.Exec(ctx, `
			INSERT INTO system_settings (key, value) VALUES
				('dantotsu_sync_enabled', 'false'::jsonb),
				('discord_notifications_enabled', 'false'::jsonb)
			ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value
		`)
	} else {
		_, _ = dst.Exec(ctx, `
			INSERT INTO system_settings (key, value) VALUES
				('dantotsu_sync_enabled', 'true'::jsonb),
				('discord_notifications_enabled', 'true'::jsonb)
			ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value
		`)
	}
	return nil
}
