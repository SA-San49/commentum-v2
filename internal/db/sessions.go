package db

import (
	"context"
	"errors"
	"time"

	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgxpool"
)

var (
	ErrSessionInvalid = errors.New("invalid or expired session")
)

type Session struct {
	ID        string
	UserID    int64
	ClientID  int64
	ExpiresAt time.Time
}

func CreateSession(ctx context.Context, pool *pgxpool.Pool, userID, clientID int64, refreshHash string, expiresAt time.Time) (*Session, error) {
	var s Session
	err := pool.QueryRow(
		ctx,
		`INSERT INTO user_sessions (user_id, client_id, refresh_token_hash, expires_at, last_used_at)
		 VALUES ($1, $2, $3, $4, NOW())
		 RETURNING id::text, user_id, client_id, expires_at`,
		userID, clientID, refreshHash, expiresAt,
	).Scan(&s.ID, &s.UserID, &s.ClientID, &s.ExpiresAt)
	if err != nil {
		return nil, err
	}
	return &s, nil
}

func RotateSession(ctx context.Context, pool *pgxpool.Pool, clientID int64, oldHash, newHash string, newExpiresAt time.Time) (*Session, error) {
	var s Session
	err := pool.QueryRow(
		ctx,
		`UPDATE user_sessions
		 SET refresh_token_hash = $3,
		     expires_at         = $4,
		     last_used_at       = NOW()
		 WHERE refresh_token_hash = $1
		   AND client_id = $2
		   AND revoked_at IS NULL
		   AND expires_at > NOW()
		 RETURNING id::text, user_id, client_id, expires_at`,
		oldHash, clientID, newHash, newExpiresAt,
	).Scan(&s.ID, &s.UserID, &s.ClientID, &s.ExpiresAt)
	if err != nil {
		if errors.Is(err, pgx.ErrNoRows) {
			return nil, ErrSessionInvalid
		}
		return nil, err
	}
	return &s, nil
}

func RevokeSession(ctx context.Context, pool *pgxpool.Pool, sessionID string, userID int64) error {
	_, err := pool.Exec(
		ctx,
		`UPDATE user_sessions SET revoked_at = NOW() WHERE id = $1::uuid AND user_id = $2 AND revoked_at IS NULL`,
		sessionID, userID,
	)
	return err
}

func IsSessionActive(ctx context.Context, pool *pgxpool.Pool, sessionID string) (bool, error) {
	if sessionID == "" {
		return true, nil
	}
	var active bool
	err := pool.QueryRow(
		ctx,
		`SELECT EXISTS(
			SELECT 1 FROM user_sessions
			WHERE id = $1::uuid AND revoked_at IS NULL AND expires_at > NOW()
		)`,
		sessionID,
	).Scan(&active)
	return active, err
}
