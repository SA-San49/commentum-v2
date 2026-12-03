package badges

import "strings"

const badgeCDNBase = "https://cdn.jsdelivr.net/gh/mezotv/discord-badges@main/assets/"

type Badge struct {
	ID          string `json:"id"`
	Name        string `json:"name"`
	Description string `json:"description"`
	IconURL     string `json:"icon_url"`
	Type        string `json:"type"`
	Color       string `json:"color"`
	Priority    int    `json:"priority"`
}

func Resolve(role, tier string, points int64) []Badge {
	out := make([]Badge, 0, 2)
	r := strings.ToLower(strings.TrimSpace(role))
	t := strings.ToLower(strings.TrimSpace(tier))

	switch r {
	case "owner":
		out = append(out, Badge{
			ID: "owner", Name: "Commentum Owner",
			Description: "Owner and creator of the Commentum community platform.",
			IconURL: badgeCDNBase + "server/crown.svg", Type: "svg", Color: "#FFD700", Priority: 1,
		})
	case "app_owner", "appowner":
		out = append(out, Badge{
			ID: "app_owner", Name: "App Creator",
			Description: "Creator and developer of the app.",
			IconURL: badgeCDNBase + "server/crown.svg", Type: "svg", Color: "#FFD700", Priority: 2,
		})
	case "super_admin", "superadmin":
		out = append(out, Badge{
			ID: "super_admin", Name: "Super Administrator",
			Description: "Super Administrator with system-wide management authority.",
			IconURL: badgeCDNBase + "discord-staff.svg", Type: "svg", Color: "#5865F2", Priority: 3,
		})
	case "admin":
		out = append(out, Badge{
			ID: "admin", Name: "Administrator",
			Description: "Community administrator overseeing moderation and policies.",
			IconURL: badgeCDNBase + "discord-staff.svg", Type: "svg", Color: "#ED4245", Priority: 4,
		})
	case "moderator":
		out = append(out, Badge{
			ID: "moderator", Name: "Moderator",
			Description: "Verified moderator keeping comments respectful and safe.",
			IconURL: badgeCDNBase + "discord-mod.svg", Type: "svg", Color: "#57F287", Priority: 5,
		})
	}

	switch {
	case t == "master" || t == "opal" || points >= 10000:
		out = append(out, Badge{
			ID: "tier_master", Name: "Opal (Master)",
			Description: "Grandmaster commenter with over 10,000 points.",
			IconURL: badgeCDNBase + "subscriptions/badges/opal.png", Type: "png", Color: "#9B59B6", Priority: 15,
		})
	case t == "elite" || t == "diamond" || points >= 5000:
		out = append(out, Badge{
			ID: "tier_elite", Name: "Diamond (Elite)",
			Description: "Elite top-tier commenter with over 5,000 points.",
			IconURL: badgeCDNBase + "subscriptions/badges/diamond.png", Type: "png", Color: "#B9F2FF", Priority: 16,
		})
	case t == "veteran" || t == "platinum" || points >= 1500:
		out = append(out, Badge{
			ID: "tier_veteran", Name: "Platinum (Veteran)",
			Description: "Veteran community member with over 1,500 points.",
			IconURL: badgeCDNBase + "subscriptions/badges/platinum.png", Type: "png", Color: "#E5E4E2", Priority: 17,
		})
	case t == "active" || t == "gold" || points >= 500:
		out = append(out, Badge{
			ID: "tier_active", Name: "Gold (Active)",
			Description: "Dedicated contributor with over 500 points.",
			IconURL: badgeCDNBase + "subscriptions/badges/gold.png", Type: "png", Color: "#FFD700", Priority: 18,
		})
	case t == "regular" || t == "silver" || points >= 100:
		out = append(out, Badge{
			ID: "tier_regular", Name: "Silver (Regular)",
			Description: "Active community participant with over 100 points.",
			IconURL: badgeCDNBase + "subscriptions/badges/silver.png", Type: "png", Color: "#C0C0C0", Priority: 19,
		})
	case t == "newcomer" || t == "bronze" || points > 0:
		out = append(out, Badge{
			ID: "tier_newcomer", Name: "Bronze (Newcomer)",
			Description: "Earned by community newcomers starting their journey.",
			IconURL: badgeCDNBase + "subscriptions/badges/bronze.png", Type: "png", Color: "#CD7F32", Priority: 20,
		})
	}

	return out
}
