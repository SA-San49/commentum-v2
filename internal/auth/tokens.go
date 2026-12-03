package auth

import (
	"crypto/rand"
	"crypto/sha256"
	"crypto/subtle"
	"encoding/hex"
	"fmt"
)

// GeneratePrefixedToken generates a cryptographically random hex token with the given prefix.
func GeneratePrefixedToken(prefix string, numBytes int) (string, error) {
	b := make([]byte, numBytes)
	if _, err := rand.Read(b); err != nil {
		return "", fmt.Errorf("rand read: %w", err)
	}
	return prefix + hex.EncodeToString(b), nil
}

// HashToken returns the lowercase hex SHA-256 digest of a token or secret.
func HashToken(raw string) string {
	sum := sha256.Sum256([]byte(raw))
	return hex.EncodeToString(sum[:])
}

// VerifyHash compares a raw secret against a stored SHA-256 hex digest in constant time.
func VerifyHash(raw, expectedHash string) bool {
	actual := HashToken(raw)
	if len(actual) != len(expectedHash) {
		return false
	}
	return subtle.ConstantTimeCompare([]byte(actual), []byte(expectedHash)) == 1
}
