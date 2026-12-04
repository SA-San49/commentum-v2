package mediamap

import (
	"bytes"
	"context"
	"encoding/json"
	"io"
	"log"
	"net/http"
	"regexp"
	"strconv"
	"strings"
	"sync"
	"time"

	"commentum/internal/db"

	"github.com/jackc/pgx/v5/pgxpool"
)

const (
	animeIndexURL    = "https://raw.githubusercontent.com/Fribb/anime-lists/master/anime-list-mini.json"
	mangaIndexURL    = "https://raw.githubusercontent.com/itsmechinmoy/dartotsu_manga_mapper/main/manga-list-mini.json"
	aniZipBaseURL    = "https://api.ani.zip/mappings"
	simklRedirectURL = "https://api.simkl.com/redirect"
	anilistGQLURL    = "https://graphql.anilist.co"
	indexRefreshTTL  = 24 * time.Hour
	negativeCacheTTL = 15 * time.Minute
)

var simklPathIDRe = regexp.MustCompile(`/(?:anime|tv|movies)/(\d+)`)

type MediaBundle struct {
	AniList string `json:"anilist,omitempty"`
	MAL     string `json:"mal,omitempty"`
	SIMKL   string `json:"simkl,omitempty"`
	Kitsu   string `json:"kitsu,omitempty"`
	IMDB    string `json:"imdb,omitempty"`
}

func (b MediaBundle) ProviderMap() map[string]string {
	out := make(map[string]string)
	if b.AniList != "" {
		out["anilist"] = b.AniList
	}
	if b.MAL != "" {
		out["mal"] = b.MAL
	}
	if b.SIMKL != "" {
		out["simkl"] = b.SIMKL
	}
	return out
}

func (b MediaBundle) Merge(other MediaBundle) MediaBundle {
	if b.AniList == "" {
		b.AniList = other.AniList
	}
	if b.MAL == "" {
		b.MAL = other.MAL
	}
	if b.SIMKL == "" {
		b.SIMKL = other.SIMKL
	}
	if b.Kitsu == "" {
		b.Kitsu = other.Kitsu
	}
	if b.IMDB == "" {
		b.IMDB = other.IMDB
	}
	return b
}

type mediaIndex struct {
	byAniList map[string]MediaBundle
	byMAL     map[string]MediaBundle
	bySIMKL   map[string]MediaBundle
	loadedAt  time.Time
}

type Service struct {
	pool        *pgxpool.Pool
	client      *http.Client
	noRedirHTTP *http.Client
	enabled     bool

	mu          sync.RWMutex
	animeIdx    mediaIndex
	mangaIdx    mediaIndex
	loadingAnim bool
	loadingMnga bool
	negCache    map[string]time.Time
}

func NewService(pool *pgxpool.Pool, enabled bool) *Service {
	return &Service{
		pool:        pool,
		enabled:     enabled,
		client:      &http.Client{Timeout: 8 * time.Second},
		noRedirHTTP: &http.Client{Timeout: 6 * time.Second, CheckRedirect: func(*http.Request, []*http.Request) error { return http.ErrUseLastResponse }},
		negCache:    make(map[string]time.Time),
	}
}

func (s *Service) Enabled() bool { return s != nil && s.enabled }

// WarmAsync preloads the anime and manga ID indexes in the background without blocking boot.
func (s *Service) WarmAsync() {
	if !s.Enabled() {
		return
	}
	go func() {
		ctx, cancel := context.WithTimeout(context.Background(), 45*time.Second)
		defer cancel()
		_ = s.ensureIndex(ctx, true)
		_ = s.ensureIndex(ctx, false)
	}()
}

// ResolveAndSync resolves cross-tracker media IDs (AniList / MAL / SIMKL) using PostgreSQL cache,
// in-memory anime/manga ID indexes, AniZip, AniList GraphQL, and SIMKL redirect,
// then links them onto one canonical media row in PostgreSQL.
func (s *Service) ResolveAndSync(ctx context.Context, provider, externalID, scope string, createIfSingle bool) (*int64, map[string]string, error) {
	provider = strings.ToLower(strings.TrimSpace(provider))
	externalID = strings.TrimSpace(externalID)
	scope = strings.TrimSpace(scope)

	var existingID int64
	var existingIDs map[string]string
	if id, err := db.FindMediaID(ctx, s.pool, provider, externalID, scope); err == nil && id > 0 {
		existingID = id
		if ids, lerr := db.GetMediaExternalIDs(ctx, s.pool, id); lerr == nil {
			existingIDs = ids
		}
	}

	// Fast path: already resolved with AniList + sibling IDs
	if existingID > 0 && existingIDs["anilist"] != "" && (len(existingIDs) >= 2 || !s.Enabled()) {
		return &existingID, existingIDs, nil
	}
	if !s.Enabled() || provider == "other" {
		if existingID > 0 {
			return &existingID, existingIDs, nil
		}
		if createIfSingle {
			id, err := db.ResolveOrCreateMedia(ctx, s.pool, provider, externalID, scope)
			if err != nil {
				return nil, nil, err
			}
			ids, _ := db.GetMediaExternalIDs(ctx, s.pool, id)
			return &id, ids, nil
		}
		return nil, map[string]string{provider: externalID}, nil
	}

	negKey := provider + "|" + externalID + "|" + scope
	s.mu.RLock()
	negUntil := s.negCache[negKey]
	s.mu.RUnlock()
	if time.Now().Before(negUntil) {
		if existingID > 0 {
			return &existingID, existingIDs, nil
		}
		return nil, map[string]string{provider: externalID}, nil
	}

	isAnime := !strings.Contains(strings.ToLower(scope), "manga") && !strings.Contains(strings.ToLower(scope), "novel")
	bundle := s.LookupBundle(ctx, provider, externalID, isAnime)
	// Merge any IDs we already had in PostgreSQL
	bundle = bundle.Merge(MediaBundle{
		AniList: existingIDs["anilist"],
		MAL:     existingIDs["mal"],
		SIMKL:   existingIDs["simkl"],
	})

	pm := bundle.ProviderMap()
	if len(pm) <= 1 {
		s.mu.Lock()
		s.negCache[negKey] = time.Now().Add(negativeCacheTTL)
		s.mu.Unlock()
		if existingID > 0 {
			return &existingID, existingIDs, nil
		}
		if createIfSingle {
			id, err := db.ResolveOrCreateMedia(ctx, s.pool, provider, externalID, scope)
			if err != nil {
				return nil, nil, err
			}
			ids, _ := db.GetMediaExternalIDs(ctx, s.pool, id)
			return &id, ids, nil
		}
		return nil, map[string]string{provider: externalID}, nil
	}

	mediaID, mergedIDs, err := db.UpsertCrossMappedBundle(ctx, s.pool, pm, scope)
	if err != nil {
		if existingID > 0 {
			return &existingID, existingIDs, nil
		}
		return nil, pm, err
	}
	return &mediaID, mergedIDs, nil
}

// LookupBundle resolves AniList/MAL/SIMKL IDs via mini index -> AniZip -> AniList GraphQL -> SIMKL redirect.
func (s *Service) LookupBundle(ctx context.Context, provider, externalID string, isAnime bool) MediaBundle {
	var b MediaBundle
	switch provider {
	case "anilist":
		b.AniList = externalID
	case "mal":
		b.MAL = externalID
	case "simkl":
		b.SIMKL = externalID
	default:
		return b
	}

	// 1. In-memory anime/manga mapping index
	_ = s.ensureIndex(ctx, isAnime)
	s.mu.RLock()
	idx := &s.animeIdx
	if !isAnime {
		idx = &s.mangaIdx
	}
	switch provider {
	case "anilist":
		if found, ok := idx.byAniList[externalID]; ok {
			b = b.Merge(found)
		}
	case "mal":
		if found, ok := idx.byMAL[externalID]; ok {
			b = b.Merge(found)
		}
	case "simkl":
		if found, ok := idx.bySIMKL[externalID]; ok {
			b = b.Merge(found)
		}
	}
	s.mu.RUnlock()

	// 2. AniZip remote lookup (for anime when AniList/MAL/SIMKL is still incomplete)
	if isAnime && (b.AniList == "" || b.MAL == "" || b.SIMKL == "") {
		if az, err := s.fetchAniZip(ctx, b); err == nil {
			b = b.Merge(az)
		}
	}

	// 3. AniList GraphQL fallback (MAL -> AniList)
	if b.AniList == "" && b.MAL != "" {
		if alID, err := s.fetchAniListIDByMAL(ctx, b.MAL, isAnime); err == nil && alID != "" {
			b.AniList = alID
		}
	}

	// 4. SIMKL redirect fallback
	if isAnime && b.SIMKL == "" && (b.AniList != "" || b.MAL != "") {
		if simklID, err := s.fetchSIMKLRedirect(ctx, b.AniList, b.MAL); err == nil && simklID != "" {
			b.SIMKL = simklID
		}
	}

	return b
}

func (s *Service) ensureIndex(ctx context.Context, isAnime bool) error {
	s.mu.RLock()
	idx := s.animeIdx
	loading := s.loadingAnim
	if !isAnime {
		idx = s.mangaIdx
		loading = s.loadingMnga
	}
	fresh := !idx.loadedAt.IsZero() && time.Since(idx.loadedAt) < indexRefreshTTL
	s.mu.RUnlock()
	if fresh || loading {
		return nil
	}

	s.mu.Lock()
	if isAnime {
		if s.loadingAnim {
			s.mu.Unlock()
			return nil
		}
		s.loadingAnim = true
	} else {
		if s.loadingMnga {
			s.mu.Unlock()
			return nil
		}
		s.loadingMnga = true
	}
	s.mu.Unlock()

	defer func() {
		s.mu.Lock()
		if isAnime {
			s.loadingAnim = false
		} else {
			s.loadingMnga = false
		}
		s.mu.Unlock()
	}()

	srcURL := animeIndexURL
	if !isAnime {
		srcURL = mangaIndexURL
	}
	req, err := http.NewRequestWithContext(ctx, http.MethodGet, srcURL, nil)
	if err != nil {
		return err
	}
	resp, err := s.client.Do(req)
	if err != nil {
		return err
	}
	defer resp.Body.Close()
	if resp.StatusCode != http.StatusOK {
		io.Copy(io.Discard, resp.Body)
		return nil
	}

	parsed, err := parseMiniIndex(resp.Body)
	if err != nil {
		log.Printf("[mediamap] parse index (%v) error: %v", isAnime, err)
		return err
	}

	s.mu.Lock()
	if isAnime {
		s.animeIdx = parsed
	} else {
		s.mangaIdx = parsed
	}
	s.mu.Unlock()
	return nil
}

type rawMiniItem struct {
	AniList any `json:"anilist_id"`
	MAL     any `json:"mal_id"`
	SIMKL   any `json:"simkl_id"`
	Kitsu   any `json:"kitsu_id"`
	IMDB    any `json:"imdb_id"`
}

func parseMiniIndex(r io.Reader) (mediaIndex, error) {
	var rows []rawMiniItem
	if err := json.NewDecoder(r).Decode(&rows); err != nil {
		return mediaIndex{}, err
	}
	idx := mediaIndex{
		byAniList: make(map[string]MediaBundle, len(rows)),
		byMAL:     make(map[string]MediaBundle, len(rows)),
		bySIMKL:   make(map[string]MediaBundle, len(rows)/4),
		loadedAt:  time.Now(),
	}
	for _, row := range rows {
		b := MediaBundle{
			AniList: numStr(row.AniList),
			MAL:     numStr(row.MAL),
			SIMKL:   numStr(row.SIMKL),
			Kitsu:   numStr(row.Kitsu),
			IMDB:    strVal(row.IMDB),
		}
		if b.AniList != "" {
			idx.byAniList[b.AniList] = b
		}
		if b.MAL != "" {
			idx.byMAL[b.MAL] = b
		}
		if b.SIMKL != "" {
			idx.bySIMKL[b.SIMKL] = b
		}
	}
	return idx, nil
}

func (s *Service) fetchAniZip(ctx context.Context, known MediaBundle) (MediaBundle, error) {
	queryParam := ""
	switch {
	case known.AniList != "":
		queryParam = "anilist_id=" + known.AniList
	case known.MAL != "":
		queryParam = "mal_id=" + known.MAL
	case known.SIMKL != "":
		queryParam = "simkl_id=" + known.SIMKL
	default:
		return MediaBundle{}, nil
	}

	req, err := http.NewRequestWithContext(ctx, http.MethodGet, aniZipBaseURL+"?"+queryParam, nil)
	if err != nil {
		return MediaBundle{}, err
	}
	resp, err := s.client.Do(req)
	if err != nil {
		return MediaBundle{}, err
	}
	defer resp.Body.Close()
	if resp.StatusCode != http.StatusOK {
		io.Copy(io.Discard, resp.Body)
		return MediaBundle{}, nil
	}

	var payload struct {
		Mappings struct {
			AniList any    `json:"anilist_id"`
			MAL     any    `json:"mal_id"`
			SIMKL   any    `json:"simkl_id"`
			Kitsu   any    `json:"kitsu_id"`
			IMDB    string `json:"imdb_id"`
		} `json:"mappings"`
	}
	if err := json.NewDecoder(resp.Body).Decode(&payload); err != nil {
		return MediaBundle{}, err
	}
	return MediaBundle{
		AniList: numStr(payload.Mappings.AniList),
		MAL:     numStr(payload.Mappings.MAL),
		SIMKL:   numStr(payload.Mappings.SIMKL),
		Kitsu:   numStr(payload.Mappings.Kitsu),
		IMDB:    strings.TrimSpace(payload.Mappings.IMDB),
	}, nil
}

func (s *Service) fetchAniListIDByMAL(ctx context.Context, malID string, isAnime bool) (string, error) {
	idNum, err := strconv.Atoi(malID)
	if err != nil || idNum <= 0 {
		return "", nil
	}
	mediaType := "ANIME"
	if !isAnime {
		mediaType = "MANGA"
	}
	body, _ := json.Marshal(map[string]any{
		"query":     `query ($idMal: Int, $type: MediaType) { Media(idMal: $idMal, type: $type) { id } }`,
		"variables": map[string]any{"idMal": idNum, "type": mediaType},
	})
	req, err := http.NewRequestWithContext(ctx, http.MethodPost, anilistGQLURL, bytes.NewReader(body))
	if err != nil {
		return "", err
	}
	req.Header.Set("Content-Type", "application/json")
	resp, err := s.client.Do(req)
	if err != nil {
		return "", err
	}
	defer resp.Body.Close()
	if resp.StatusCode != http.StatusOK {
		io.Copy(io.Discard, resp.Body)
		return "", nil
	}
	var out struct {
		Data struct {
			Media struct {
				ID int64 `json:"id"`
			} `json:"Media"`
		} `json:"data"`
	}
	if err := json.NewDecoder(resp.Body).Decode(&out); err != nil || out.Data.Media.ID <= 0 {
		return "", err
	}
	return strconv.FormatInt(out.Data.Media.ID, 10), nil
}

func (s *Service) fetchSIMKLRedirect(ctx context.Context, anilistID, malID string) (string, error) {
	u := simklRedirectURL + "?to=simkl&"
	switch {
	case malID != "":
		u += "mal=" + malID
	case anilistID != "":
		u += "anilist=" + anilistID
	default:
		return "", nil
	}
	req, err := http.NewRequestWithContext(ctx, http.MethodGet, u, nil)
	if err != nil {
		return "", err
	}
	resp, err := s.noRedirHTTP.Do(req)
	if err != nil {
		return "", err
	}
	resp.Body.Close()
	return parseSIMKLRedirectLocation(resp.Header.Get("Location")), nil
}

func parseSIMKLRedirectLocation(loc string) string {
	m := simklPathIDRe.FindStringSubmatch(strings.TrimSpace(loc))
	if len(m) < 2 {
		return ""
	}
	return m[1]
}

func numStr(v any) string {
	switch t := v.(type) {
	case float64:
		if t > 0 {
			return strconv.FormatInt(int64(t), 10)
		}
	case int64:
		if t > 0 {
			return strconv.FormatInt(t, 10)
		}
	case int:
		if t > 0 {
			return strconv.Itoa(t)
		}
	case string:
		t = strings.TrimSpace(t)
		if _, err := strconv.Atoi(t); err == nil && t != "0" {
			return t
		}
	}
	return ""
}

func strVal(v any) string {
	if s, ok := v.(string); ok {
		return strings.TrimSpace(s)
	}
	return ""
}
