// Isolated Hikaru configuration for Commentum v2 Edge Functions.
// Protected by `.gitattributes` (`merge=ours`) during one-way upstream syncs.

export const HIKARU_APP_ID = 'hikaru'
export const HIKARU_APP_LABEL = 'Hikaru'

export const HIKARU_ALLOWED_APP_IDS = [
  'hikaru',
  'anymex',
  'shonenx',
  'animestream',
] as const

export const HIKARU_DEEP_LINK_SCHEME =
  (Deno.env.get('APP_DEEP_LINK_SCHEME') || 'hikaru').replace(/:\/\/.*$/, '')

// Optional HTTPS bounce URL for Discord link buttons (Discord rejects custom schemes).
// Leave empty unless a Hikaru redirect endpoint is configured via DISCORD_DEEP_LINK_REDIRECT_URL.
export const HIKARU_WEB_REDIRECT_BASE =
  (Deno.env.get('DISCORD_DEEP_LINK_REDIRECT_URL') || '').trim()

export function getHikaruHealthBaseUrl(): string {
  const explicit = (Deno.env.get('HEALTH_CHECK_BASE_URL') || '').trim().replace(/\/+$/, '')
  if (explicit) return explicit
  const supabaseUrl = (Deno.env.get('SUPABASE_URL') || '').trim().replace(/\/+$/, '')
  return supabaseUrl ? `${supabaseUrl}/functions/v1` : ''
}

export const HIKARU_BOT_ID = 'hikaru_bot'
export const HIKARU_BOT_NAME = 'Hikaru Bot'
export const HIKARU_BOT_AVATAR = (Deno.env.get('ANNOUNCEMENT_BOT_AVATAR_URL') || '').trim()
export const HIKARU_DEFAULT_STAFF_USERNAME = 'hikaru_owner'
export const HIKARU_SESSION_STORAGE_KEY = 'hikaru_session_token'
export const HIKARU_BACKUP_FILENAME = 'hikaru_commentum_db.csv'
export const HIKARU_USER_AGENT = 'Hikaru-Commentum/2.0'
