package auth

import (
	"crypto/hmac"
	"crypto/sha256"
	"crypto/subtle"
	"encoding/base64"
	"encoding/json"
	"errors"
	"strings"
	"time"
)

var (
	ErrInvalidToken = errors.New("invalid token")
	ErrExpiredToken = errors.New("token expired")
)

type Claims struct {
	UserID     int64 `json:"u"`
	ClientID   int64 `json:"c"`
	SessionNum int64 `json:"s,omitempty"`
	ExpiresAt  int64 `json:"e"`
}

var jwtHeaderB64 = base64.RawURLEncoding.EncodeToString([]byte(`{"alg":"HS256"}`))

// SignJWT creates a compact HS256-signed JWT for the given claims.
func SignJWT(secret []byte, claims Claims) (string, error) {
	if claims.ExpiresAt == 0 {
		claims.ExpiresAt = time.Now().Add(7 * 24 * time.Hour).Unix()
	}
	payloadBytes, err := json.Marshal(claims)
	if err != nil {
		return "", err
	}

	signingInput := jwtHeaderB64 + "." + base64.RawURLEncoding.EncodeToString(payloadBytes)
	sig := computeHMAC(secret, signingInput)
	return signingInput + "." + base64.RawURLEncoding.EncodeToString(sig), nil
}

// VerifyJWT validates signature and expiration of an HS256 JWT.
func VerifyJWT(secret []byte, token string) (*Claims, error) {
	parts := strings.Split(token, ".")
	if len(parts) != 3 {
		return nil, ErrInvalidToken
	}

	signingInput := parts[0] + "." + parts[1]
	gotSig, err := base64.RawURLEncoding.DecodeString(parts[2])
	if err != nil {
		return nil, ErrInvalidToken
	}

	wantSig := computeHMAC(secret, signingInput)
	if len(gotSig) != len(wantSig) || subtle.ConstantTimeCompare(gotSig, wantSig) != 1 {
		return nil, ErrInvalidToken
	}

	payloadBytes, err := base64.RawURLEncoding.DecodeString(parts[1])
	if err != nil {
		return nil, ErrInvalidToken
	}

	var claims Claims
	if err := json.Unmarshal(payloadBytes, &claims); err != nil {
		return nil, ErrInvalidToken
	}

	if claims.UserID <= 0 || claims.ExpiresAt <= time.Now().Unix() {
		return nil, ErrExpiredToken
	}

	return &claims, nil
}

func computeHMAC(secret []byte, data string) []byte {
	mac := hmac.New(sha256.New, secret)
	mac.Write([]byte(data))
	return mac.Sum(nil)
}
