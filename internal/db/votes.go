package db

import (
	"context"
	"errors"

	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgxpool"
)

type VoteResult struct {
	Upvotes   int  `json:"upvotes"`
	Downvotes int  `json:"downvotes"`
	VoteScore int  `json:"vote_score"`
	UserVote  *int `json:"user_vote"`
}

// CastVote atomically applies upvote (1), downvote (-1), or remove (0).
// Repeating the same vote toggles it off cleanly.
func CastVote(ctx context.Context, pool *pgxpool.Pool, commentID, userID int64, desired int) (*VoteResult, error) {
	tx, err := pool.Begin(ctx)
	if err != nil {
		return nil, err
	}
	defer tx.Rollback(ctx)

	var deleted bool
	err = tx.QueryRow(
		ctx,
		`SELECT deleted_at IS NOT NULL FROM comments WHERE id = $1 FOR UPDATE`,
		commentID,
	).Scan(&deleted)
	if err != nil {
		if errors.Is(err, pgx.ErrNoRows) {
			return nil, ErrCommentNotFound
		}
		return nil, err
	}
	if deleted {
		return nil, ErrCommentDeleted
	}

	var current int
	err = tx.QueryRow(
		ctx,
		`SELECT vote FROM comment_votes WHERE comment_id = $1 AND user_id = $2`,
		commentID, userID,
	).Scan(&current)
	if err != nil && !errors.Is(err, pgx.ErrNoRows) {
		return nil, err
	}

	target := desired
	if desired != 0 && current == desired {
		target = 0 // toggle off
	}

	upDelta := 0
	downDelta := 0
	switch current {
	case 1:
		upDelta--
	case -1:
		downDelta--
	}
	switch target {
	case 1:
		upDelta++
	case -1:
		downDelta++
	}

	if target == 0 {
		if current != 0 {
			if _, err := tx.Exec(ctx, `DELETE FROM comment_votes WHERE comment_id = $1 AND user_id = $2`, commentID, userID); err != nil {
				return nil, err
			}
		}
	} else {
		_, err = tx.Exec(
			ctx,
			`INSERT INTO comment_votes (comment_id, user_id, vote)
			 VALUES ($1, $2, $3)
			 ON CONFLICT (comment_id, user_id) DO UPDATE SET vote = EXCLUDED.vote`,
			commentID, userID, target,
		)
		if err != nil {
			return nil, err
		}
	}

	var res VoteResult
	err = tx.QueryRow(
		ctx,
		`UPDATE comments
		 SET upvotes = GREATEST(0, upvotes + $2),
		     downvotes = GREATEST(0, downvotes + $3)
		 WHERE id = $1
		 RETURNING upvotes, downvotes, vote_score`,
		commentID, upDelta, downDelta,
	).Scan(&res.Upvotes, &res.Downvotes, &res.VoteScore)
	if err != nil {
		return nil, err
	}

	if err := tx.Commit(ctx); err != nil {
		return nil, err
	}

	if target != 0 {
		res.UserVote = &target
	}
	return &res, nil
}
