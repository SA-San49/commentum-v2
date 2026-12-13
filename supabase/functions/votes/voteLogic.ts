import { formatProviderIdentity, normalizeProvider } from '../shared/auth.ts'

export type VoteDirection = 'upvote' | 'downvote'
export type VoteActionType = VoteDirection | 'remove'

export interface ApplyProviderVoteParams {
  rawUserVotes: string | Record<string, unknown> | null | undefined
  upvotes: number | null | undefined
  downvotes: number | null | undefined
  voterProvider: string
  voterUserId: string
  commentClientType: string | null | undefined
  voteType: VoteActionType
}

export interface ApplyProviderVoteResult {
  qualifiedKey: string
  userVotes: Record<string, VoteDirection>
  currentVote: VoteDirection | null
  nextVote: VoteDirection | null
  upvotes: number
  downvotes: number
  voteScore: number
  migratedLegacyKey: boolean
}

function isVoteDirection(value: unknown): value is VoteDirection {
  return value === 'upvote' || value === 'downvote'
}

export function parseUserVotesMap(
  rawUserVotes: string | Record<string, unknown> | null | undefined
): Record<string, VoteDirection> {
  if (!rawUserVotes) return {}
  let parsed: unknown = rawUserVotes
  if (typeof rawUserVotes === 'string') {
    try {
      parsed = JSON.parse(rawUserVotes)
    } catch {
      return {}
    }
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    return {}
  }
  const clean: Record<string, VoteDirection> = {}
  for (const [k, v] of Object.entries(parsed as Record<string, unknown>)) {
    if (isVoteDirection(v)) {
      clean[k] = v
    }
  }
  return clean
}

/**
 * Applies a provider-scoped vote transition onto a comment's user_votes map.
 *
 * Keys are stored strictly as "<normalized_provider>:<user_id>" (e.g. "anilist:123",
 * "mal:123", "simkl:123") so identical numeric IDs across different OAuth providers
 * never collide or overwrite one another.
 *
 * Legacy compatibility: if a pre-hardening bare key ("<user_id>") exists in user_votes,
 * it is ONLY matched and migrated when the voter's normalized provider matches the
 * comment's normalized client_type. Another provider with the same numeric ID cannot
 * read, modify, or remove that legacy bare entry.
 */
export function applyProviderVote(params: ApplyProviderVoteParams): ApplyProviderVoteResult {
  const normalizedVoterProvider = normalizeProvider(params.voterProvider)
  const bareUserId = String(params.voterUserId ?? '').trim()
  const qualifiedKey = formatProviderIdentity(normalizedVoterProvider, bareUserId)
  if (!normalizedVoterProvider || !bareUserId || !qualifiedKey) {
    throw new Error('Valid provider and user_id are required to apply a vote')
  }

  const userVotes = parseUserVotesMap(params.rawUserVotes)
  const normalizedCommentProvider = normalizeProvider(params.commentClientType)

  let currentVote: VoteDirection | null = null
  let migratedLegacyKey = false

  if (isVoteDirection(userVotes[qualifiedKey])) {
    currentVote = userVotes[qualifiedKey]
  } else if (
    normalizedCommentProvider &&
    normalizedCommentProvider === normalizedVoterProvider &&
    isVoteDirection(userVotes[bareUserId])
  ) {
    // Safe same-provider migration of a pre-hardening bare vote key
    currentVote = userVotes[bareUserId]
    delete userVotes[bareUserId]
    migratedLegacyKey = true
  }

  let newUpvotes = Math.max(0, Number(params.upvotes) || 0)
  let newDownvotes = Math.max(0, Number(params.downvotes) || 0)

  if (params.voteType === 'upvote') {
    if (currentVote === 'upvote') {
      delete userVotes[qualifiedKey]
      newUpvotes = Math.max(0, newUpvotes - 1)
    } else if (currentVote === 'downvote') {
      userVotes[qualifiedKey] = 'upvote'
      newDownvotes = Math.max(0, newDownvotes - 1)
      newUpvotes += 1
    } else {
      userVotes[qualifiedKey] = 'upvote'
      newUpvotes += 1
    }
  } else if (params.voteType === 'downvote') {
    if (currentVote === 'downvote') {
      delete userVotes[qualifiedKey]
      newDownvotes = Math.max(0, newDownvotes - 1)
    } else if (currentVote === 'upvote') {
      userVotes[qualifiedKey] = 'downvote'
      newUpvotes = Math.max(0, newUpvotes - 1)
      newDownvotes += 1
    } else {
      userVotes[qualifiedKey] = 'downvote'
      newDownvotes += 1
    }
  } else if (params.voteType === 'remove') {
    if (currentVote === 'upvote') {
      newUpvotes = Math.max(0, newUpvotes - 1)
    } else if (currentVote === 'downvote') {
      newDownvotes = Math.max(0, newDownvotes - 1)
    }
    delete userVotes[qualifiedKey]
  }

  const nextVote: VoteDirection | null = userVotes[qualifiedKey] ?? null
  const voteScore = newUpvotes - newDownvotes

  return {
    qualifiedKey,
    userVotes,
    currentVote,
    nextVote,
    upvotes: newUpvotes,
    downvotes: newDownvotes,
    voteScore,
    migratedLegacyKey,
  }
}
