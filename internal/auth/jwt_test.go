package auth

import (
	"testing"
	"time"
)

func TestJWTSignAndVerify(t *testing.T) {
	secret := []byte("super-secret-test-key-12345")
	now := time.Now()
	tok, err := SignJWT(secret, Claims{
		UserID:    42,
		ClientID:  7,
		SessionID: "sess-1",
		Role:      "moderator",
		IssuedAt:  now.Unix(),
		ExpiresAt: now.Add(time.Hour).Unix(),
	})
	if err != nil {
		t.Fatalf("SignJWT failed: %v", err)
	}

	claims, err := VerifyJWT(secret, tok)
	if err != nil {
		t.Fatalf("VerifyJWT failed: %v", err)
	}
	if claims.UserID != 42 || claims.ClientID != 7 || claims.Role != "moderator" {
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
}
