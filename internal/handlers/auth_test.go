package handlers

import (
	"testing"

	"commentum/internal/providers"
)

func TestCollectTokenInputsIgnoresEmptySingleTokenWhenBatchProvided(t *testing.T) {
	batch := []providers.TokenInput{{Tracker: "anilist", AccessToken: "real-token"}}
	got := collectTokenInputs("anilist", "", batch)
	if len(got) != 1 || got[0].AccessToken != "real-token" {
		t.Fatalf("expected only batch token, got %+v", got)
	}
}
