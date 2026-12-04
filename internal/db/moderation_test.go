package db

import (
	"encoding/json"
	"strings"
	"testing"
)

func TestAppOwnerRoleIsNonStaff(t *testing.T) {
	if RoleRank("app_owner") != 0 {
		t.Fatalf("expected app_owner rank 0, got %d", RoleRank("app_owner"))
	}
	if CanModerate("app_owner", "user") {
		t.Fatal("app_owner must not be able to moderate users")
	}
	if !CanModerate("moderator", "app_owner") {
		t.Fatal("moderator should outrank app_owner")
	}
	if IsStaffRole("app_owner") {
		t.Fatal("app_owner must not be treated as a staff role")
	}
}

func TestExternalMediaIDsJSONHidesInternalIDs(t *testing.T) {
	mid := int64(1)
	ext := map[string]string{"anilist": "21", "mal": "21"}

	c := Comment{
		ID:             1,
		MediaID:        mid,
		ClientID:       1,
		SourceProvider: "anilist",
		MediaIDs:       ext,
		Content:        "hello",
	}
	res := MediaCommentsResult{
		MediaID:  &mid,
		Tracker:  "anilist",
		MediaIDs: ext,
		Comments: []*Comment{&c},
	}
	rep := ReportQueueItem{
		MediaID:  mid,
		MediaIDs: ext,
	}
	notif := Notification{
		ID:       1,
		MediaID:  &mid,
		MediaIDs: ext,
	}

	for name, val := range map[string]any{
		"comment":      c,
		"media_result": res,
		"report":       rep,
		"notification": notif,
	} {
		raw, err := json.Marshal(val)
		if err != nil {
			t.Fatalf("marshal %s: %v", name, err)
		}
		s := string(raw)
		if strings.Contains(s, `"media_id"`) {
			t.Fatalf("%s unexpectedly leaked internal media_id: %s", name, s)
		}
		if strings.Contains(s, `"client_id"`) {
			t.Fatalf("%s unexpectedly leaked internal client_id: %s", name, s)
		}
		if !strings.Contains(s, `"media_ids"`) || !strings.Contains(s, `"anilist":"21"`) {
			t.Fatalf("%s missing external media_ids map: %s", name, s)
		}
	}
}

func TestIntegerRoleAndBoolFlagsJSON(t *testing.T) {
	c := Comment{
		ID:             1,
		SourceProvider: "anilist",
		MediaIDs:       map[string]string{"anilist": "21"},
		Pinned:         BoolFlag(true),
		Locked:         BoolFlag(false),
		Edited:         BoolFlag(true),
		Deleted:        BoolFlag(false),
		Author: &CommentAuthor{
			ID:        1,
			Username:  "moduser",
			Role:      "moderator",
			RoleFlags: ResolveRoleFlags("moderator"),
		},
	}

	raw, err := json.Marshal(c)
	if err != nil {
		t.Fatalf("marshal comment: %v", err)
	}
	s := string(raw)
	if strings.Contains(s, `"role"`) {
		t.Fatalf("expected role text omitted, got %s", s)
	}
	if strings.Contains(s, `true`) || strings.Contains(s, `false`) {
		t.Fatalf("expected 0/1 flags instead of booleans, got %s", s)
	}
	for _, want := range []string{`"pinned":1`, `"locked":0`, `"edited":1`, `"deleted":0`, `"is_mod":1`, `"is_admin":0`, `"is_owner":0`} {
		if !strings.Contains(s, want) {
			t.Fatalf("expected %s in %s", want, s)
		}
	}

	var decoded struct {
		Pinned BoolFlag `json:"pinned"`
		Locked BoolFlag `json:"locked"`
	}
	if err := json.Unmarshal([]byte(`{"pinned":1,"locked":false}`), &decoded); err != nil {
		t.Fatalf("unmarshal mixed 0/1 and bool: %v", err)
	}
	if !decoded.Pinned || decoded.Locked {
		t.Fatalf("unexpected decoded flags: %+v", decoded)
	}
}

func TestCanReviewAccessRequestHierarchy(t *testing.T) {
	if !CanReviewAccessRequest("admin", "client_app", "") {
		t.Fatal("admin should review client_app requests")
	}
	if CanReviewAccessRequest("moderator", "client_app", "") {
		t.Fatal("moderator must not review client_app requests")
	}
	if !CanReviewAccessRequest("admin", "role_access", "moderator") {
		t.Fatal("admin should review moderator requests")
	}
	if CanReviewAccessRequest("admin", "role_access", "admin") {
		t.Fatal("admin must not approve admin requests")
	}
	if !CanReviewAccessRequest("super_admin", "role_access", "admin") {
		t.Fatal("super_admin should review admin requests")
	}
	if CanReviewAccessRequest("super_admin", "role_access", "super_admin") {
		t.Fatal("super_admin must not approve super_admin requests")
	}
	if !CanReviewAccessRequest("owner", "role_access", "super_admin") {
		t.Fatal("owner should review super_admin requests")
	}
}

func TestMatchesOwnerIdentity(t *testing.T) {
	cfg := OwnerIdentityConfig{
		AniListIDs: []string{"5724017"},
		MALIDs:     []string{"13598844"},
		SIMKLIDs:   []string{"5081635"},
		DiscordIDs: []string{"612532963938271232"},
	}
	uAL := &UserProfile{LinkedAccounts: map[string]LinkedProvider{"anilist": {ProviderUserID: "5724017"}}}
	if !MatchesOwnerIdentity(uAL, cfg) {
		t.Fatal("expected AniList ID 5724017 to match owner config")
	}
	uDC := &UserProfile{Discord: &DiscordLinkInfo{DiscordUserID: "612532963938271232"}}
	if !MatchesOwnerIdentity(uDC, cfg) {
		t.Fatal("expected Discord ID to match owner config")
	}
	uOther := &UserProfile{LinkedAccounts: map[string]LinkedProvider{"anilist": {ProviderUserID: "999999"}}}
	if MatchesOwnerIdentity(uOther, cfg) {
		t.Fatal("did not expect non-owner ID to match owner config")
	}
}
