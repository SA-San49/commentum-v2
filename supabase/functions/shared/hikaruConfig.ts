// Isolated Hikaru configuration for Commentum v2 Edge Functions.
// Protected by `.gitattributes` (`merge=ours`) during one-way upstream syncs.

function getRuntimeEnv(key: string): string {
  try {
    // @ts-ignore: Deno runtime global in Supabase Edge Functions
    if (typeof Deno !== 'undefined' && Deno?.env?.get) {
      // @ts-ignore
      return Deno.env.get(key) || ''
    }
  } catch (_) {}
  try {
    const proc = (globalThis as any)?.process
    if (proc?.env && typeof proc.env[key] === 'string') {
      return proc.env[key]
    }
  } catch (_) {}
  return ''
}

export const HIKARU_APP_ID = 'hikaru'
export const HIKARU_APP_LABEL = 'Hikaru'

export const HIKARU_ALLOWED_APP_IDS = [
  'hikaru',
  'anymex',
  'shonenx',
  'animestream',
] as const

export type HikaruAllowedAppId = typeof HIKARU_ALLOWED_APP_IDS[number]

export function isAllowedAppId(appId: unknown): appId is HikaruAllowedAppId {
  return typeof appId === 'string' &&
    (HIKARU_ALLOWED_APP_IDS as readonly string[]).includes(appId)
}

export const HIKARU_DEEP_LINK_SCHEME =
  (getRuntimeEnv('APP_DEEP_LINK_SCHEME') || 'hikaru').replace(/:\/\/.*$/, '')

// Optional HTTPS bounce URL for Discord link buttons (Discord rejects custom schemes).
// Leave empty unless a Hikaru redirect endpoint is configured via DISCORD_DEEP_LINK_REDIRECT_URL.
export const HIKARU_WEB_REDIRECT_BASE =
  getRuntimeEnv('DISCORD_DEEP_LINK_REDIRECT_URL').trim()

export function getHikaruHealthBaseUrl(): string {
  const explicit = getRuntimeEnv('HEALTH_CHECK_BASE_URL').trim().replace(/\/+$/, '')
  if (explicit) return explicit
  const supabaseUrl = getRuntimeEnv('SUPABASE_URL').trim().replace(/\/+$/, '')
  return supabaseUrl ? `${supabaseUrl}/functions/v1` : ''
}

// Initial Global Owner bootstrap metadata for Hikaru's Commentum deployment.
// Display name is an internal account-profile label and is NEVER treated as verified provider identity.
export const HIKARU_INITIAL_OWNER = {
  username: 'hikaru',
  displayName: 'Hikaru',
  role: 'owner' as const,
  linkedProvider: 'anilist' as const,
  linkedProviderUserId: '7681631',
  linkedProviderUsername: 'San121w',
} as const

// Strictly provider-qualified protected global owner identities (provider:user_id).
// Bare numeric IDs are never trusted; identities are strictly qualified as anilist:<user_id>.
export const HIKARU_PROTECTED_OWNER_IDENTITIES = [
  `${HIKARU_INITIAL_OWNER.linkedProvider}:${HIKARU_INITIAL_OWNER.linkedProviderUserId}`,
] as const

export const HIKARU_BOT_ID = 'hikaru_bot'
export const HIKARU_BOT_NAME = 'Hikaru Bot'
export const HIKARU_BOT_AVATAR = getRuntimeEnv('ANNOUNCEMENT_BOT_AVATAR_URL').trim()
export const HIKARU_DEFAULT_STAFF_USERNAME = HIKARU_INITIAL_OWNER.username
export const HIKARU_SESSION_STORAGE_KEY = 'hikaru_session_token'
export const HIKARU_BACKUP_FILENAME = 'hikaru_commentum_db.csv'
export const HIKARU_USER_AGENT = 'Hikaru-Commentum/2.0'
