package auth

import (
	"testing"
	"time"
)

func TestJWTSignAndVerify(t *testing.T) {
	secret := []byte("super-secret-test-key-12345")
	now := time.Now()
	tok, err := SignJWT(secret, Claims{
		UserID:     42,
		ClientID:   7,
		SessionNum: 99,
		ExpiresAt:  now.Add(7 * 24 * time.Hour).Unix(),
	})
	if err != nil {
		t.Fatalf("SignJWT failed: %v", err)
	}
	if len(tok) >= 130 {
		t.Fatalf("expected compact JWT (<130 chars), got %d chars (%s)", len(tok), tok)
	}

	claims, err := VerifyJWT(secret, tok)
	if err != nil {
		t.Fatalf("VerifyJWT failed: %v", err)
	}
	if claims.UserID != 42 || claims.ClientID != 7 || claims.SessionNum != 99 {
		t.Fatalf("unexpected claims: %+v", claims)
	}

	if _, err := VerifyJWT([]byte("wrong-secret-key-12345"), tok); err == nil {
		t.Fatal("expected error for wrong secret")
	}

	expired, _ := SignJWT(secret, Claims{
		UserID:    42,
		ClientID:  7,
		ExpiresAt: now.Add(-time.Minute).Unix(),
	})
	if _, err := VerifyJWT(secret, expired); err != ErrExpiredToken {
		t.Fatalf("expected ErrExpiredToken, got %v", err)
	}
}

func TestTokenHashVerification(t *testing.T) {
	raw, err := GeneratePrefixedToken("cmts_", 16)
	if err != nil {
		t.Fatalf("GeneratePrefixedToken failed: %v", err)
	}
	h := HashToken(raw)
	if !VerifyHash(raw, h) {
		t.Fatal("expected VerifyHash to succeed")
	}
	if VerifyHash(raw+"x", h) {
		t.Fatal("expected VerifyHash to reject modified token")
	}

	key := DeriveEncryptionKey(nil, []byte("jwt-secret"))
	enc, err := EncryptSecret(key, "secret-token-value")
	if err != nil {
		t.Fatalf("EncryptSecret failed: %v", err)
	}
	dec, err := DecryptSecret(key, enc)
	if err != nil || dec != "secret-token-value" {
		t.Fatalf("DecryptSecret failed: %v %q", err, dec)
	}
}
