package config

import (
	"errors"
	"os"
	"strconv"
	"strings"
	"time"
)

type Config struct {
	Port                string
	DatabaseURL         string
	JWTSecret           []byte
	EncryptionKey       []byte
	JWTTTL              time.Duration
	RefreshTTL          time.Duration
	AniListClientID     string
	AniListClientSecret string
	MALClientID         string
	MALClientSecret     string
	SimklClientID       string
	SimklClientSecret   string
	OAuthRedirectURI    string
	FCMProjectID        string
	FCMClientEmail      string
	FCMPrivateKey       string
	FCMEnabled          bool
	DiscordBotToken         string
	DiscordClientID         string
	DiscordClientSecret     string
	DiscordPublicKey        string
	DiscordEnabled          bool
	DiscordMainGuildID      string
	DiscordClientsChannelID string
	BackupToken         string
	APIToken            string
	DantotsuEnabled     bool
	DantotsuAppAuth     string
	DantotsuModToken    string
	MediaAutoMapEnabled bool
	OwnerAniListIDs     []string
	OwnerMALIDs         []string
	OwnerSIMKLIDs       []string
	OwnerDiscordIDs     []string
}

func Load() (*Config, error) {
	port := getenv("PORT", "8090")
	dbURL := os.Getenv("DATABASE_URL")
	if dbURL == "" {
		return nil, errors.New("DATABASE_URL is required")
	}

	jwtSecret := os.Getenv("JWT_SECRET")
	if len(jwtSecret) < 16 {
		return nil, errors.New("JWT_SECRET must be at least 16 characters")
	}

	jwtMinutes := getenvInt("JWT_TTL_MINUTES", 10080)
	refreshDays := getenvInt("REFRESH_TTL_DAYS", 30)

	return &Config{
		Port:                port,
		DatabaseURL:         dbURL,
		JWTSecret:           []byte(jwtSecret),
		EncryptionKey:       []byte(os.Getenv("ENCRYPTION_MASTER_KEY")),
		JWTTTL:              time.Duration(jwtMinutes) * time.Minute,
		RefreshTTL:          time.Duration(refreshDays) * 24 * time.Hour,
		AniListClientID:     firstNonEmpty(os.Getenv("ANILIST_CLIENT_ID"), os.Getenv("AL_CLIENT_ID")),
		AniListClientSecret: firstNonEmpty(os.Getenv("ANILIST_CLIENT_SECRET"), os.Getenv("AL_CLIENT_SECRET")),
		MALClientID:         firstNonEmpty(os.Getenv("MYANIMELIST_CLIENT_ID"), os.Getenv("MAL_CLIENT_ID")),
		MALClientSecret:     os.Getenv("MAL_CLIENT_SECRET"),
		SimklClientID:       os.Getenv("SIMKL_CLIENT_ID"),
		SimklClientSecret:   os.Getenv("SIMKL_CLIENT_SECRET"),
		OAuthRedirectURI:    firstNonEmpty(os.Getenv("OAUTH_REDIRECT_URI"), os.Getenv("SITE_URL")),
		FCMProjectID:        os.Getenv("FCM_PROJECT_ID"),
		FCMClientEmail:      os.Getenv("FCM_CLIENT_EMAIL"),
		FCMPrivateKey:       os.Getenv("FCM_PRIVATE_KEY"),
		FCMEnabled:          getenv("FCM_ENABLED", "true") != "false" && os.Getenv("FCM_PROJECT_ID") != "" && os.Getenv("FCM_CLIENT_EMAIL") != "" && os.Getenv("FCM_PRIVATE_KEY") != "",
		DiscordBotToken:         os.Getenv("DISCORD_BOT_TOKEN"),
		DiscordClientID:         os.Getenv("DISCORD_CLIENT_ID"),
		DiscordClientSecret:     os.Getenv("DISCORD_CLIENT_SECRET"),
		DiscordPublicKey:        os.Getenv("DISCORD_PUBLIC_KEY"),
		DiscordEnabled:          getenv("DISCORD_ENABLED", "true") != "false" && (os.Getenv("DISCORD_PUBLIC_KEY") != "" || os.Getenv("DISCORD_BOT_TOKEN") != ""),
		DiscordMainGuildID:      getenv("DISCORD_MAIN_GUILD_ID", "1464286788272259219"),
		DiscordClientsChannelID: getenv("DISCORD_CLIENTS_CHANNEL_ID", "1578266498462388334"),
		BackupToken:         os.Getenv("BACKUP_TOKEN"),
		APIToken:            os.Getenv("API_TOKEN"),
		DantotsuEnabled:     getenv("DANTOTSU_SYNC_ENABLED", "true") != "false",
		DantotsuAppAuth:     getenv("DANTOTSU_APP_AUTH", "6*45Qp%W2RS@t38jkXoSKY588Ynj%n"),
		DantotsuModToken:    firstNonEmpty(os.Getenv("DANTOTSU_MOD_AL_TOKEN"), os.Getenv("DANTOTSU_AL_TOKEN")),
		MediaAutoMapEnabled: getenv("MEDIA_AUTO_MAP_ENABLED", "true") != "false",
		OwnerAniListIDs:     parseIDList(os.Getenv("OWNER_ANILIST_IDS"), os.Getenv("OWNER_ANILIST_ID"), os.Getenv("OWNER_AL_ID")),
		OwnerMALIDs:         parseIDList(os.Getenv("OWNER_MAL_IDS"), os.Getenv("OWNER_MAL_ID")),
		OwnerSIMKLIDs:       parseIDList(os.Getenv("OWNER_SIMKL_IDS"), os.Getenv("OWNER_SIMKL_ID")),
		OwnerDiscordIDs:     parseIDList(os.Getenv("OWNER_DISCORD_IDS"), os.Getenv("OWNER_DISCORD_ID")),
	}, nil
}

func parseIDList(vals ...string) []string {
	seen := make(map[string]struct{})
	var out []string
	for _, raw := range vals {
		for _, part := range strings.Split(raw, ",") {
			clean := strings.TrimSpace(part)
			if clean == "" {
				continue
			}
			if _, ok := seen[clean]; ok {
				continue
			}
			seen[clean] = struct{}{}
			out = append(out, clean)
		}
	}
	return out
}

func firstNonEmpty(vals ...string) string {
	for _, v := range vals {
		if v != "" {
			return v
		}
	}
	return ""
}

func getenv(key, fallback string) string {
	if v := os.Getenv(key); v != "" {
		return v
	}
	return fallback
}

func getenvInt(key string, fallback int) int {
	if v := os.Getenv(key); v != "" {
		if n, err := strconv.Atoi(v); err == nil && n > 0 {
			return n
		}
	}
	return fallback
}
