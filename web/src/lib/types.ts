export type BoolFlag = 0 | 1;

export interface LinkedTracker {
  tracker_user_id: string;
  username: string;
  avatar_url?: string | null;
  banner_url?: string | null;
  is_primary: BoolFlag;
  linked_at: string;
}

export interface DiscordLinkInfo {
  discord_user_id: string;
  username: string;
  avatar_url?: string | null;
  linked_at: string;
}

export interface Restrictions {
  banned: BoolFlag;
  banned_until?: string | null;
  banned_reason?: string | null;
  muted: BoolFlag;
  muted_until?: string | null;
  muted_reason?: string | null;
  warnings_count: number;
}

export interface Customizations {
  avatar_decoration?: string | null;
  banner_theme?: string | null;
  nameplate_theme?: string | null;
  profile_effect_url?: string | null;
}

export interface UserProfile {
  id: number;
  username: string;
  avatar_url?: string | null;
  banner_url?: string | null;
  primary_tracker: "anilist" | "mal" | "simkl";
  is_mod: BoolFlag;
  is_admin: BoolFlag;
  is_super_admin: BoolFlag;
  is_owner: BoolFlag;
  is_app_owner: BoolFlag;
  restrictions: Restrictions;
  customizations: Customizations;
  unlocked_customizations?: string[];
  watchlist_customizations?: string[];
  linked_accounts: Record<string, LinkedTracker>;
  discord?: DiscordLinkInfo | null;
  created_at: string;
  updated_at: string;
}

export interface AuthSessionResponse {
  success: boolean;
  token_type: string;
  access_token: string;
  refresh_token: string;
  expires_in: number;
  user: UserProfile;
}

export interface ClientApp {
  id: number;
  owner_user_id: number;
  name: string;
  slug: string;
  description?: string | null;
  website_url?: string | null;
  icon_url?: string | null;
  platform: string;
  status: string;
  rate_limit_rpm: number;
  allowed_origins: string[];
  token_preview?: string;
  api_token?: string;
  comment_count?: number;
  active_session_count?: number;
  owner?: {
    id: number;
    username: string;
    avatar_url?: string | null;
    primary_tracker: string;
  };
  created_at: string;
  updated_at: string;
}

export interface AccessRequest {
  id: number;
  user_id: number;
  username: string;
  avatar_url?: string | null;
  is_mod: BoolFlag;
  is_admin: BoolFlag;
  is_super_admin: BoolFlag;
  is_owner: BoolFlag;
  is_app_owner: BoolFlag;
  request_type: "client_app" | "role_access";
  status: "pending" | "approved" | "rejected";
  app_name?: string | null;
  app_slug?: string | null;
  app_description?: string | null;
  app_website_url?: string | null;
  app_platform?: string | null;
  expected_rpm: number;
  requested_role?: string | null;
  reason: string;
  experience?: string | null;
  contact?: string | null;
  discord_server_id?: string | null;
  created_client_id?: number | null;
  reviewed_by?: number | null;
  reviewer_username?: string | null;
  reviewed_at?: string | null;
  review_notes?: string | null;
  created_at: string;
  updated_at: string;
}

export interface CommentItem {
  id: number;
  tracker: string;
  media_ids?: Record<string, string>;
  parent_id?: number | null;
  depth: number;
  content: string;
  tag?: number | null;
  labels: string[];
  pinned: BoolFlag;
  locked: BoolFlag;
  edited: BoolFlag;
  deleted: BoolFlag;
  moderation_action?: string | null;
  upvotes: number;
  downvotes: number;
  vote_score: number;
  reply_count?: number;
  created_at: string;
  author?: {
    id: number;
    username: string;
    avatar_url?: string | null;
    is_mod: BoolFlag;
    is_admin: BoolFlag;
    is_super_admin: BoolFlag;
    is_owner: BoolFlag;
    is_app_owner: BoolFlag;
  };
}

export interface ReportItem {
  id: number;
  comment_id: number;
  reporter_id: number;
  reporter_username?: string;
  reason: string;
  notes?: string | null;
  status: string;
  reviewed_by?: number | null;
  review_notes?: string | null;
  created_at: string;
  comment_content?: string;
  comment_deleted?: BoolFlag;
  author_id?: number;
  author_username?: string;
}

export interface ModLogItem {
  id: number;
  moderator_id: number;
  moderator_username?: string;
  target_user_id?: number | null;
  target_username?: string | null;
  target_comment_id?: number | null;
  action: string;
  reason?: string | null;
  created_at: string;
}

export interface DiscordServerConfig {
  guild_id: string;
  guild_name?: string | null;
  client_id?: number | null;
  mod_role_id?: string | null;
  user_activity_channel_id?: string | null;
  updates_channel_id?: string | null;
  moderation_channel_id?: string | null;
  clients_channel_id?: string | null;
  role_requests_channel_id?: string | null;
  enabled: BoolFlag;
  notification_types: string[];
  updated_at: string;
}

export interface SystemStats {
  total_users: number;
  total_clients: number;
  total_comments: number;
  pending_reports: number;
  total_votes: number;
  banned_users: number;
  muted_users: number;
}

export interface DantotsuStatus {
  enabled: boolean;
  rate_limited: boolean;
  mapped_comments: number;
  cached_tokens: number;
}

export interface CustomizationItem {
  id: string;
  type: "decoration" | "banner" | "nameplate" | "effect" | string;
  title: string;
  category: string;
  url: string;
  description?: string | null;
  points_required: number;
  display_order: number;
}

export interface PointsBadge {
  id: string;
  name: string;
  description?: string;
  icon_url?: string;
  color?: string;
}

export interface PointsSummary {
  user_id: number;
  points: number;
  real_points: number;
  total_points: number;
  display_points: string;
  is_infinite: BoolFlag;
  tier: string;
  streak: number;
  longest_streak: number;
  rank?: number | null;
  bonus_tag?: { text: string; color?: string; label?: string };
  badges?: PointsBadge[];
  breakdown?: {
    from_comments?: number;
    from_replies?: number;
    from_upvotes_received?: number;
    from_votes_cast?: number;
    from_pinned?: number;
    from_streak?: number;
    from_ads?: number;
    adjustments?: number;
    points_spent?: number;
  };
}

export interface LeaderboardEntry {
  rank: number;
  user_id: number;
  username: string;
  avatar_url?: string | null;
  points?: number;
  total_points?: number;
  real_points?: number;
  display_points: string;
  is_infinite: BoolFlag;
  tier: string;
  is_mod: BoolFlag;
  is_admin: BoolFlag;
  is_super_admin: BoolFlag;
  is_owner: BoolFlag;
  customizations?: Customizations;
  badges?: PointsBadge[];
}

export interface NotificationItem {
  id: number;
  type: string;
  title: string;
  body?: string | null;
  is_read: BoolFlag;
  created_at: string;
}

export interface NotificationPreferences {
  notify_on_reply: boolean | BoolFlag;
  notify_on_vote: boolean | BoolFlag;
  notify_on_mention: boolean | BoolFlag;
  notify_on_announcement: boolean | BoolFlag;
  notify_on_recent_comment: boolean | BoolFlag;
  notify_on_comment_delete: boolean | BoolFlag;
  notify_on_mod_action: boolean | BoolFlag;
}

export interface AnnouncementItem {
  id: number;
  title: string;
  short_description: string;
  full_content?: string;
  category: string;
  priority: number;
  status: string;
  pinned: BoolFlag;
  featured: BoolFlag;
  view_count?: number;
  is_read?: BoolFlag;
  created_at: string;
  published_at?: string | null;
}

export function roleLabel(user?: UserProfile | null): string {
  if (!user) return "Guest";
  if (user.is_owner === 1) return "Owner";
  if (user.is_super_admin === 1) return "Super Admin";
  if (user.is_admin === 1) return "Admin";
  if (user.is_mod === 1) return "Moderator";
  if (user.is_app_owner === 1) return "Developer";
  return "User";
}
