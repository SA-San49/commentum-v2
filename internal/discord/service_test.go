package discord

import (
	"crypto/ed25519"
	"crypto/rand"
	"encoding/hex"
	"testing"
)

func TestVerifyRequestEd25519(t *testing.T) {
	pub, priv, err := ed25519.GenerateKey(rand.Reader)
	if err != nil {
		t.Fatalf("GenerateKey failed: %v", err)
	}

	svc := &Service{publicKey: pub}
	ts := "1700000000"
	body := []byte(`{"type":1}`)
	msg := append([]byte(ts), body...)
	sig := hex.EncodeToString(ed25519.Sign(priv, msg))

	if !svc.VerifyRequest(sig, ts, body) {
		t.Fatal("expected valid signature to pass")
	}
	if svc.VerifyRequest(sig, ts, []byte(`{"type":2}`)) {
		t.Fatal("expected tampered body to fail")
	}
}

func TestRequestActionRowButtons(t *testing.T) {
	rows := RequestActionRow(42)
	if len(rows) != 1 || len(rows[0].Components) != 2 {
		t.Fatalf("expected 1 action row with 2 buttons, got %+v", rows)
	}
	if rows[0].Components[0].CustomID != "req_approve:42" || rows[0].Components[1].CustomID != "req_reject:42" {
		t.Fatalf("unexpected custom_ids: %+v", rows[0].Components)
	}
}
