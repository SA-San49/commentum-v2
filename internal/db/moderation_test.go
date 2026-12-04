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
