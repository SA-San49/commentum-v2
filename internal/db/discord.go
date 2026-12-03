package db

import (
	"context"
	"errors"
	"time"

	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgxpool"
)

var ErrDiscordNotLinked = errors.New("discord account is not linked to a Commentum user")

type DiscordServerConfig struct {
	GuildID               string    `json:"guild_id"`
	GuildName             *string   `json:"guild_name,omitempty"`
	ClientID              *int64    `json:"client_id,omitempty"`
	UserActivityChannelID *string   `json:"user_activity_channel_id,omitempty"`
	UpdatesChannelID      *string   `json:"updates_channel_id,omitempty"`
	ModerationChannelID   *string   `json:"moderation_channel_id,omitempty"`
	Enabled               bool      `json:"enabled"`
	NotificationTypes     []string  `json:"notification_types"`
	UpdatedAt             time.Time `json:"updated_at"`
}

func LinkDiscordUser(ctx context.Context, pool *pgxpool.Pool, discordUserID, discordUsername, discordAvatar, provider, providerUserID string) (*UserProfile, error) {
	var userID int64
	err := pool.QueryRow(
		ctx,
		`SELECT user_id FROM user_providers WHERE provider = $1 AND provider_user_id = $2`,
		provider, providerUserID,
	).Scan(&userID)
	if err != nil {
		if errors.Is(err, pgx.ErrNoRows) {
			return nil, ErrUserNotFound
		}
		return nil, err
	}

	_, err = pool.Exec(
		ctx,
		`INSERT INTO discord_links (discord_user_id, user_id, discord_username, discord_avatar)
		 VALUES ($1, $2, $3, NULLIF($4, ''))
		 ON CONFLICT (discord_user_id) DO UPDATE
		 SET user_id = EXCLUDED.user_id,
		     discord_username = EXCLUDED.discord_username,
		     discord_avatar = COALESCE(EXCLUDED.discord_avatar, discord_links.discord_avatar)`,
		discordUserID, userID, discordUsername, discordAvatar,
	)
	if err != nil {
		return nil, err
	}
	return GetUserProfile(ctx, pool, userID)
}

func FindUserByDiscordID(ctx context.Context, pool *pgxpool.Pool, discordUserID string) (*UserProfile, error) {
	var userID int64
	err := pool.QueryRow(ctx, `SELECT user_id FROM discord_links WHERE discord_user_id = $1`, discordUserID).Scan(&userID)
	if err != nil {
		if errors.Is(err, pgx.ErrNoRows) {
			return nil, ErrDiscordNotLinked
		}
		return nil, err
	}
	return GetUserProfile(ctx, pool, userID)
}

func ListEnabledDiscordServers(ctx context.Context, pool *pgxpool.Pool) ([]DiscordServerConfig, error) {
	rows, err := pool.Query(
		ctx,
		`SELECT guild_id, guild_name, client_id, user_activity_channel_id, updates_channel_id, moderation_channel_id, enabled, notification_types, updated_at
		 FROM discord_server_configs
		 WHERE enabled = TRUE`,
	)
	if err != nil {
		return nil, err
	}
	defer rows.Close()

	var list []DiscordServerConfig
	for rows.Next() {
		var s DiscordServerConfig
		if err := rows.Scan(
			&s.GuildID, &s.GuildName, &s.ClientID,
			&s.UserActivityChannelID, &s.UpdatesChannelID, &s.ModerationChannelID,
			&s.Enabled, &s.NotificationTypes, &s.UpdatedAt,
		); err != nil {
			return nil, err
		}
		list = append(list, s)
	}
	return list, rows.Err()
}

func UpsertDiscordServerConfig(ctx context.Context, pool *pgxpool.Pool, guildID, guildName string, activityCh, updatesCh, modCh *string, enabled *bool, types []string) (*DiscordServerConfig, error) {
	var s DiscordServerConfig
	err := pool.QueryRow(
		ctx,
		`INSERT INTO discord_server_configs (guild_id, guild_name, user_activity_channel_id, updates_channel_id, moderation_channel_id)
		 VALUES ($1, NULLIF($2, ''), $3, $4, $5)
		 ON CONFLICT (guild_id) DO UPDATE
		 SET guild_name               = COALESCE(NULLIF($2, ''), discord_server_configs.guild_name),
		     user_activity_channel_id = COALESCE($3, discord_server_configs.user_activity_channel_id),
		     updates_channel_id       = COALESCE($4, discord_server_configs.updates_channel_id),
		     moderation_channel_id    = COALESCE($5, discord_server_configs.moderation_channel_id),
		     enabled                  = COALESCE($6, discord_server_configs.enabled),
		     notification_types       = COALESCE($7, discord_server_configs.notification_types)
		 RETURNING guild_id, guild_name, client_id, user_activity_channel_id, updates_channel_id, moderation_channel_id, enabled, notification_types, updated_at`,
		guildID, guildName, activityCh, updatesCh, modCh, enabled, types,
	).Scan(
		&s.GuildID, &s.GuildName, &s.ClientID,
		&s.UserActivityChannelID, &s.UpdatesChannelID, &s.ModerationChannelID,
		&s.Enabled, &s.NotificationTypes, &s.UpdatedAt,
	)
	if err != nil {
		return nil, err
	}
	return &s, nil
}
