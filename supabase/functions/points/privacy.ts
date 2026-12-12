// Privacy sanitization helpers for public user points responses.
// Private moderation/penalty/spend/adjustment fields MUST only be returned
// to an OAuth-verified owner of the account or verified staff.

export const PRIVATE_USER_POINTS_TOP_LEVEL_FIELDS = [
  'points_spent',
  'points_bonus',
  'adjustments',
] as const

export const PRIVATE_USER_POINTS_BREAKDOWN_FIELDS = [
  'from_downvotes_received',
  'penalty_warnings',
  'penalty_mod_deletes',
  'penalty_ban',
  'adjustments',
  'points_spent',
  'from_ads',
] as const

export const PRIVATE_USER_POINTS_STATS_FIELDS = [
  'warnings',
  'downvotes_from_others',
] as const

export const APPROVED_PUBLIC_USER_POINTS_COLUMNS = [
  'user_id',
  'client_type',
  'total_points',
  'real_points',
  'tier',
  'current_streak',
  'longest_streak',
  'last_activity_date',
  'updated_at',
] as const

/**
 * Strip private moderation, penalty, spend, and manual adjustment fields from
 * get_user_points payloads before returning them to public/unauthenticated callers.
 */
export function sanitizePublicUserPointsData(data: Record<string, any> | null | undefined): Record<string, any> {
  if (!data || typeof data !== 'object') return {}
  const sanitized: Record<string, any> = { ...data }

  for (const key of PRIVATE_USER_POINTS_TOP_LEVEL_FIELDS) {
    delete sanitized[key]
  }

  if (sanitized.breakdown && typeof sanitized.breakdown === 'object') {
    const breakdown: Record<string, any> = { ...sanitized.breakdown }
    for (const key of PRIVATE_USER_POINTS_BREAKDOWN_FIELDS) {
      delete breakdown[key]
    }
    sanitized.breakdown = breakdown
  }

  if (sanitized.stats && typeof sanitized.stats === 'object') {
    const stats: Record<string, any> = { ...sanitized.stats }
    for (const key of PRIVATE_USER_POINTS_STATS_FIELDS) {
      delete stats[key]
    }
    sanitized.stats = stats
  }

  return sanitized
}
