package db

import (
	"context"
	"errors"
	"time"

	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgxpool"
)

var (
	ErrDiscordNotLinked     = errors.New("discord account is not linked to a Commentum user")
	ErrDiscordAlreadyLinked = errors.New("discord account is already linked to another user")
)

type DiscordServerConfig struct {
	GuildID               string    `json:"guild_id"`
	GuildName             *string   `json:"guild_name,omitempty"`
	ClientID              *int64    `json:"client_id,omitempty"`
	ModRoleID             *string   `json:"mod_role_id,omitempty"`
	UserActivityChannelID *string   `json:"user_activity_channel_id,omitempty"`
	UpdatesChannelID      *string   `json:"updates_channel_id,omitempty"`
	ModerationChannelID   *string   `json:"moderation_channel_id,omitempty"`
	ClientsChannelID      *string   `json:"clients_channel_id,omitempty"`
	RoleRequestsChannelID *string   `json:"role_requests_channel_id,omitempty"`
	Enabled               BoolFlag  `json:"enabled"`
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

// LinkDiscordAccount links or updates a verified Discord account for a specific Commentum user.
func LinkDiscordAccount(ctx context.Context, pool *pgxpool.Pool, userID int64, discordUserID, discordUsername, discordAvatar string) (*UserProfile, error) {
	tx, err := pool.Begin(ctx)
	if err != nil {
		return nil, err
	}
	defer tx.Rollback(ctx)

	var existingOwner int64
	err = tx.QueryRow(ctx, `SELECT user_id FROM discord_links WHERE discord_user_id = $1`, discordUserID).Scan(&existingOwner)
	if err == nil && existingOwner != userID {
		return nil, ErrDiscordAlreadyLinked
	}
	if err != nil && !errors.Is(err, pgx.ErrNoRows) {
		return nil, err
	}

	if _, err := tx.Exec(ctx, `DELETE FROM discord_links WHERE user_id = $1 AND discord_user_id <> $2`, userID, discordUserID); err != nil {
		return nil, err
	}
	if discordUsername == "" {
		discordUsername = "discord_" + discordUserID
	}
	if _, err := tx.Exec(
		ctx,
		`INSERT INTO discord_links (discord_user_id, user_id, discord_username, discord_avatar)
		 VALUES ($1, $2, $3, NULLIF($4, ''))
		 ON CONFLICT (discord_user_id) DO UPDATE
		 SET discord_username = EXCLUDED.discord_username,
		     discord_avatar = COALESCE(EXCLUDED.discord_avatar, discord_links.discord_avatar)`,
		discordUserID, userID, discordUsername, discordAvatar,
	); err != nil {
		return nil, err
	}

	if err := tx.Commit(ctx); err != nil {
		return nil, err
	}
	return GetUserProfile(ctx, pool, userID)
}

func UnlinkDiscordAccount(ctx context.Context, pool *pgxpool.Pool, userID int64) (*UserProfile, error) {
	res, err := pool.Exec(ctx, `DELETE FROM discord_links WHERE user_id = $1`, userID)
	if err != nil {
		return nil, err
	}
	if res.RowsAffected() == 0 {
		return nil, ErrDiscordNotLinked
	}
	return GetUserProfile(ctx, pool, userID)
}

func FindDiscordIDByUserID(ctx context.Context, pool *pgxpool.Pool, userID int64) (string, error) {
	var discordID string
	err := pool.QueryRow(ctx, `SELECT discord_user_id FROM discord_links WHERE user_id = $1`, userID).Scan(&discordID)
	if err != nil {
		return "", err
	}
	return discordID, nil
}

func ListEnabledDiscordServers(ctx context.Context, pool *pgxpool.Pool) ([]DiscordServerConfig, error) {
	return listDiscordServersQuery(ctx, pool, `WHERE enabled = TRUE ORDER BY client_id NULLS FIRST, guild_id ASC`)
}

func ListAllDiscordServers(ctx context.Context, pool *pgxpool.Pool) ([]DiscordServerConfig, error) {
	return listDiscordServersQuery(ctx, pool, `ORDER BY client_id NULLS FIRST, updated_at DESC`)
}

func listDiscordServersQuery(ctx context.Context, pool *pgxpool.Pool, suffix string) ([]DiscordServerConfig, error) {
	rows, err := pool.Query(
		ctx,
		`SELECT guild_id, guild_name, client_id, mod_role_id, user_activity_channel_id, updates_channel_id,
		        moderation_channel_id, clients_channel_id, role_requests_channel_id, enabled, notification_types, updated_at
		 FROM discord_server_configs `+suffix,
	)
	if err != nil {
		return nil, err
	}
	defer rows.Close()

	list := make([]DiscordServerConfig, 0)
	for rows.Next() {
		var s DiscordServerConfig
		if err := rows.Scan(
			&s.GuildID, &s.GuildName, &s.ClientID, &s.ModRoleID,
			&s.UserActivityChannelID, &s.UpdatesChannelID, &s.ModerationChannelID,
			&s.ClientsChannelID, &s.RoleRequestsChannelID,
			&s.Enabled, &s.NotificationTypes, &s.UpdatedAt,
		); err != nil {
			return nil, err
		}
		list = append(list, s)
	}
	return list, rows.Err()
}

func GetDiscordServerByGuildID(ctx context.Context, pool *pgxpool.Pool, guildID string) (*DiscordServerConfig, error) {
	var s DiscordServerConfig
	err := pool.QueryRow(
		ctx,
		`SELECT guild_id, guild_name, client_id, mod_role_id, user_activity_channel_id, updates_channel_id,
		        moderation_channel_id, clients_channel_id, role_requests_channel_id, enabled, notification_types, updated_at
		 FROM discord_server_configs
		 WHERE guild_id = $1`,
		guildID,
	).Scan(
		&s.GuildID, &s.GuildName, &s.ClientID, &s.ModRoleID,
		&s.UserActivityChannelID, &s.UpdatesChannelID, &s.ModerationChannelID,
		&s.ClientsChannelID, &s.RoleRequestsChannelID,
		&s.Enabled, &s.NotificationTypes, &s.UpdatedAt,
	)
	if err != nil {
		if errors.Is(err, pgx.ErrNoRows) {
			return nil, nil
		}
		return nil, err
	}
	return &s, nil
}

// GetRequestChannel returns the main guild ID and target Discord channel ID for app or role requests.
func GetRequestChannel(ctx context.Context, pool *pgxpool.Pool, mainGuildID, defaultClientsCh, reqType string) (string, string) {
	var clientsCh, roleCh *string
	_ = pool.QueryRow(
		ctx,
		`SELECT clients_channel_id, role_requests_channel_id
		 FROM discord_server_configs
		 WHERE guild_id = $1 AND enabled = TRUE`,
		mainGuildID,
	).Scan(&clientsCh, &roleCh)

	if reqType == "role_access" && roleCh != nil && *roleCh != "" {
		return mainGuildID, *roleCh
	}
	if clientsCh != nil && *clientsCh != "" {
		return mainGuildID, *clientsCh
	}
	return mainGuildID, defaultClientsCh
}

func UpsertDiscordServerConfig(ctx context.Context, pool *pgxpool.Pool, guildID, guildName string, activityCh, updatesCh, modCh, clientsCh, roleReqCh *string, enabled *bool, types []string) (*DiscordServerConfig, error) {
	var s DiscordServerConfig
	err := pool.QueryRow(
		ctx,
		`INSERT INTO discord_server_configs
		 (guild_id, guild_name, user_activity_channel_id, updates_channel_id, moderation_channel_id, clients_channel_id, role_requests_channel_id)
		 VALUES ($1, NULLIF($2, ''), $3, $4, $5, $6, $7)
		 ON CONFLICT (guild_id) DO UPDATE
		 SET guild_name               = COALESCE(NULLIF($2, ''), discord_server_configs.guild_name),
		     user_activity_channel_id = COALESCE($3, discord_server_configs.user_activity_channel_id),
		     updates_channel_id       = COALESCE($4, discord_server_configs.updates_channel_id),
		     moderation_channel_id    = COALESCE($5, discord_server_configs.moderation_channel_id),
		     clients_channel_id       = COALESCE($6, discord_server_configs.clients_channel_id),
		     role_requests_channel_id = COALESCE($7, discord_server_configs.role_requests_channel_id),
		     enabled                  = COALESCE($8, discord_server_configs.enabled),
		     notification_types       = COALESCE($9, discord_server_configs.notification_types)
		 RETURNING guild_id, guild_name, client_id, mod_role_id, user_activity_channel_id, updates_channel_id,
		           moderation_channel_id, clients_channel_id, role_requests_channel_id, enabled, notification_types, updated_at`,
		guildID, guildName, activityCh, updatesCh, modCh, clientsCh, roleReqCh, enabled, types,
	).Scan(
		&s.GuildID, &s.GuildName, &s.ClientID, &s.ModRoleID,
		&s.UserActivityChannelID, &s.UpdatesChannelID, &s.ModerationChannelID,
		&s.ClientsChannelID, &s.RoleRequestsChannelID,
		&s.Enabled, &s.NotificationTypes, &s.UpdatedAt,
	)
	if err != nil {
		return nil, err
	}
	return &s, nil
}

// SaveDiscordGuildAppSetup binds a Discord server to an approved app client_id, its auto-created Commentum Mod role, and 3 log channels.
func SaveDiscordGuildAppSetup(ctx context.Context, pool *pgxpool.Pool, guildID, guildName string, clientID *int64, modRoleID, activityCh, updatesCh, modCh string) (*DiscordServerConfig, error) {
	var s DiscordServerConfig
	err := pool.QueryRow(
		ctx,
		`INSERT INTO discord_server_configs
		 (guild_id, guild_name, client_id, mod_role_id, user_activity_channel_id, updates_channel_id, moderation_channel_id, enabled)
		 VALUES ($1, NULLIF($2, ''), $3, NULLIF($4, ''), NULLIF($5, ''), NULLIF($6, ''), NULLIF($7, ''), TRUE)
		 ON CONFLICT (guild_id) DO UPDATE
		 SET guild_name               = COALESCE(NULLIF($2, ''), discord_server_configs.guild_name),
		     client_id                = COALESCE($3, discord_server_configs.client_id),
		     mod_role_id              = COALESCE(NULLIF($4, ''), discord_server_configs.mod_role_id),
		     user_activity_channel_id = COALESCE(NULLIF($5, ''), discord_server_configs.user_activity_channel_id),
		     updates_channel_id       = COALESCE(NULLIF($6, ''), discord_server_configs.updates_channel_id),
		     moderation_channel_id    = COALESCE(NULLIF($7, ''), discord_server_configs.moderation_channel_id),
		     enabled                  = TRUE
		 RETURNING guild_id, guild_name, client_id, mod_role_id, user_activity_channel_id, updates_channel_id,
		           moderation_channel_id, clients_channel_id, role_requests_channel_id, enabled, notification_types, updated_at`,
		guildID, guildName, clientID, modRoleID, activityCh, updatesCh, modCh,
	).Scan(
		&s.GuildID, &s.GuildName, &s.ClientID, &s.ModRoleID,
		&s.UserActivityChannelID, &s.UpdatesChannelID, &s.ModerationChannelID,
		&s.ClientsChannelID, &s.RoleRequestsChannelID,
		&s.Enabled, &s.NotificationTypes, &s.UpdatedAt,
	)
	if err != nil {
		return nil, err
	}
	return &s, nil
}
