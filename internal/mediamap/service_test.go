package mediamap

import (
	"strings"
	"testing"
)

func TestParseMiniIndexAndSIMKLRedirect(t *testing.T) {
	sample := `[
		{"anilist_id": 21, "mal_id": 21, "simkl_id": 38910, "kitsu_id": 12},
		{"anilist_id": 1535, "mal_id": 1535}
	]`
	idx, err := parseMiniIndex(strings.NewReader(sample))
	if err != nil {
		t.Fatalf("parseMiniIndex failed: %v", err)
	}
	b, ok := idx.byMAL["21"]
	if !ok || b.AniList != "21" || b.SIMKL != "38910" {
		t.Fatalf("unexpected bundle for MAL 21: %+v (ok=%v)", b, ok)
	}
	if id := parseSIMKLRedirectLocation("https://simkl.com/anime/38910/one-piece"); id != "38910" {
		t.Fatalf("expected 38910 from redirect location, got %q", id)
	}
}
