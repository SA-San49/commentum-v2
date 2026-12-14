// Resolves a numeric AniList media id to { type, title, year, poster }
// via AniList GraphQL with in-memory caching so comments never persist
// with 'Unknown Media' when the AniList ID can be resolved.
import { HIKARU_USER_AGENT } from './hikaruConfig.ts'

export interface ResolvedMedia {
  media_type: string
  media_title: string
  media_year: number | null
  media_poster: string | null
}

export function isUnknownMediaTitle(title?: string | null): boolean {
  return !title || title === 'Unknown Media' || title === 'Unknown'
}

const ANILIST_GRAPHQL = 'https://graphql.anilist.co'
const resolveCache = new Map<string, ResolvedMedia>()
const resolveCooldown = new Map<string, number>()
const RESOLVE_COOLDOWN_MS = 60_000

function anilistTypeHint(hint?: string | null): 'ANIME' | 'MANGA' | null {
  if (!hint) return null
  const h = hint.toLowerCase()
  if (h === 'anime') return 'ANIME'
  if (h === 'manga') return 'MANGA'
  return null
}

export async function resolveMediaById(
  _db: any,
  mediaId: number,
  mediaTypeHint?: string | null
): Promise<ResolvedMedia | null> {
  if (!Number.isInteger(mediaId) || mediaId <= 0) return null

  const typeVar = anilistTypeHint(mediaTypeHint)
  const cacheKey = `${typeVar || 'ANY'}:${mediaId}`
  const cached = resolveCache.get(cacheKey)
  if (cached && !isUnknownMediaTitle(cached.media_title)) {
    return cached
  }

  const lastAttempt = resolveCooldown.get(cacheKey)
  if (lastAttempt && Date.now() - lastAttempt < RESOLVE_COOLDOWN_MS) return null
  resolveCooldown.set(cacheKey, Date.now())

  try {
    const query = `query ($id: Int${typeVar ? ', $type: MediaType' : ''}) {
      Media(id: $id${typeVar ? ', type: $type' : ''}) {
        type
        title { romaji english userPreferred }
        coverImage { large }
        startDate { year }
      }
    }`

    const res = await fetch(ANILIST_GRAPHQL, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'Accept': 'application/json',
        'User-Agent': HIKARU_USER_AGENT,
      },
      body: JSON.stringify({
        query,
        variables: { id: mediaId, ...(typeVar ? { type: typeVar } : {}) },
      }),
      signal: AbortSignal.timeout(8000),
    })

    if (!res.ok) {
      console.warn(`[mediaResolver] AniList HTTP ${res.status} for media ${mediaId}`)
      return null
    }

    const json = await res.json()
    const m = json?.data?.Media
    const title = m?.title?.userPreferred || m?.title?.english || m?.title?.romaji
    if (!m || !title) return null

    const resolved: ResolvedMedia = {
      media_type: typeof m.type === 'string' ? m.type.toLowerCase() : 'anime',
      media_title: String(title).slice(0, 200),
      media_year: m.startDate?.year ?? null,
      media_poster: m.coverImage?.large ?? null,
    }

    if (resolveCache.size > 1000) resolveCache.clear()
    resolveCache.set(cacheKey, resolved)
    return resolved
  } catch (err) {
    console.warn(`[mediaResolver] AniList fetch failed for media ${mediaId}:`, err)
    return null
  }
}
