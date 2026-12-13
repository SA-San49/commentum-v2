import { serve } from 'https://deno.land/std@0.168.0/http/server.ts'
import { createClient } from 'https://esm.sh/@supabase/supabase-js@2.39.7/denonext/supabase-js.mjs'
import { validateUserInfo, validateMediaInfo, UserInfo, MediaInfo } from '../shared/clientAPIs.ts'
import { verifyAdminAccess, getUserRole, getDisplayRole, extractAuthToken, canModerate, resolveEffectiveTargetRole, isSameProviderIdentity } from '../shared/auth.ts'
import { verifyClientToken } from '../shared/clientAuth.ts'
import { queueDiscordNotification } from '../shared/discordNotifications.ts'
import { queueFcmNotification } from '../shared/fcmNotifications.ts'
import { parseMentions } from '../shared/mentionUtils.ts'
import { getConfig, getConfigs, getUserRoleFromConfig } from '../shared/configCache.ts'
import { translateText, getLanguageName } from '../shared/translate.ts'
import { resolveMediaById, isUnknownMediaTitle } from '../shared/mediaResolver.ts'
import {
  danAuthenticate,
  getDanModAuth,
  danPostComment,
  danEditComment,
  danDeleteComment,
  toDantotsuTag,
} from '../shared/dantotsuClient.ts'
import { resolveAnilistMediaId } from '../shared/mediaMapping.ts'
import { checkRateLimits, rateLimitedResponse } from '../shared/rateLimit.ts'
import { HIKARU_APP_ID } from '../shared/hikaruConfig.ts'
import { getActiveRestriction, restrictionResponse } from '../shared/restrictions.ts'

const corsHeaders = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Headers': 'authorization, x-client-info, apikey, content-type',
}

const FIELDS_TO_STRIP = [
  'ip_address',
  'user_agent',
  'reports',
  'report_status',
  'reported',
  'report_count',
  'moderated_by',
  'moderation_reason',
  'moderation_action',
  'moderated_at',
  'deleted_by',
]

function stripSensitiveFields(obj: any): any {
  if (!obj) return obj
  const stripped: any = {}
  for (const [key, value] of Object.entries(obj)) {
    if (!FIELDS_TO_STRIP.includes(key)) {
      stripped[key] = value
    }
  }
  return stripped
}

serve(async (req) => {
  if (req.method === 'OPTIONS') {
    return new Response('ok', { headers: corsHeaders })
  }

  try {
    const supabase: any = createClient(
      Deno.env.get('SUPABASE_URL')!,
      Deno.env.get('SUPABASE_SERVICE_ROLE_KEY')!
    )

    const reqBody = await req.json()
    const { action, client_type, content, comment_id, parent_id, token, tag, user_info, media_info, access_token, target_language, anilist_token } = reqBody
    const userAuthToken = extractAuthToken(req, reqBody)

    switch (action) {
      case 'create':
        if (!client_type || !content || !media_info) {
          return new Response(
            JSON.stringify({ error: 'client_type, content, and media_info are required for create action' }),
            { status: 400, headers: { ...corsHeaders, 'Content-Type': 'application/json' } }
          )
        }
        break

      case 'edit':
        if (!comment_id || !content) {
          return new Response(
            JSON.stringify({ error: 'comment_id and content are required for edit action' }),
            { status: 400, headers: { ...corsHeaders, 'Content-Type': 'application/json' } }
          )
        }
        break

      case 'delete':
        if (!comment_id) {
          return new Response(
            JSON.stringify({ error: 'comment_id is required for delete action' }),
            { status: 400, headers: { ...corsHeaders, 'Content-Type': 'application/json' } }
          )
        }
        break

      case 'mod_delete':
        // Mod delete - for deleting other users' comments, requires token auth
        if (!comment_id || !client_type || !userAuthToken) {
          return new Response(
            JSON.stringify({ error: 'comment_id, client_type, and access_token are required for mod_delete action' }),
            { status: 400, headers: { ...corsHeaders, 'Content-Type': 'application/json' } }
          )
        }
        break

      case 'translate':
        // On-demand translation — translate a comment to the target language
        if (!comment_id) {
          return new Response(
            JSON.stringify({ error: 'comment_id is required for translate action' }),
            { status: 400, headers: { ...corsHeaders, 'Content-Type': 'application/json' } }
          )
        }
        break
        
      default:
        return new Response(
          JSON.stringify({ error: 'Invalid action. Must be create, edit, delete, mod_delete, or translate' }),
          { status: 400, headers: { ...corsHeaders, 'Content-Type': 'application/json' } }
        )
    }

    if (comment_id && (!Number.isInteger(comment_id) || comment_id <= 0)) {
      return new Response(
        JSON.stringify({ error: 'comment_id must be a positive integer' }),
        { status: 400, headers: { ...corsHeaders, 'Content-Type': 'application/json' } }
      )
    }

    if (parent_id && (!Number.isInteger(parent_id) || parent_id <= 0)) {
      return new Response(
        JSON.stringify({ error: 'parent_id must be a positive integer' }),
        { status: 400, headers: { ...corsHeaders, 'Content-Type': 'application/json' } }
      )
    }

    if (content !== undefined && content !== null && typeof content !== 'string') {
      return new Response(
        JSON.stringify({ error: 'Content must be a string' }),
        { status: 400, headers: { ...corsHeaders, 'Content-Type': 'application/json' } }
      )
    }

    if (content && (content.length < 1 || content.length > 10000)) {
      return new Response(
        JSON.stringify({ error: 'Content must be between 1 and 10000 characters' }),
        { status: 400, headers: { ...corsHeaders, 'Content-Type': 'application/json' } }
      )
    }

    // Reject blank / invisible-only comments (create and edit)
    if ((action === 'create' || action === 'edit') && isBlankContent(content)) {
      return new Response(
        JSON.stringify({ error: 'Comment cannot be empty' }),
        { status: 400, headers: { ...corsHeaders, 'Content-Type': 'application/json' } }
      )
    }

    if (tag !== undefined) {
      if (typeof tag !== 'string' && typeof tag !== 'number') {
        return new Response(
          JSON.stringify({ error: 'Tag must be a string or number (episode identifier)' }),
          { status: 400, headers: { ...corsHeaders, 'Content-Type': 'application/json' } }
        )
      }
      
      if (typeof tag === 'number' && tag < 0) {
        return new Response(
          JSON.stringify({ error: 'Tag number must be non-negative' }),
          { status: 400, headers: { ...corsHeaders, 'Content-Type': 'application/json' } }
        )
      }
      
      if (typeof tag === 'string' && tag.trim().length === 0) {
        return new Response(
          JSON.stringify({ error: 'Tag string cannot be empty' }),
          { status: 400, headers: { ...corsHeaders, 'Content-Type': 'application/json' } }
        )
      }
    }

    // Get all needed configs in ONE query (cached)
    const configs = await getConfigs(supabase, ['system_enabled', 'max_nesting_level', 'banned_keywords', 'rate_limit_comments_per_hour', 'rate_limit_comments_per_minute', 'comment_cooldown_seconds', 'rate_limit_edits_per_hour', 'rate_limit_deletes_per_hour', 'rate_limit_translations_per_minute'])

    if (configs.system_enabled === false) {
      return new Response(
        JSON.stringify({ error: 'Comment system is disabled' }),
        { status: 503, headers: { ...corsHeaders, 'Content-Type': 'application/json' } }
      )
    }

    let userInfo: UserInfo | null = null
    let mediaInfo: MediaInfo | null = null
    let verifiedUserFromToken = null
    let effectiveClientType = client_type

    if (action === 'create' || action === 'edit' || action === 'delete' || action === 'mod_delete') {
      if (!userAuthToken) {
        return new Response(
          JSON.stringify({ error: 'Authentication required: provide access_token (or Authorization Bearer token)' }),
          { status: 401, headers: { ...corsHeaders, 'Content-Type': 'application/json' } }
        )
      }

      if (!effectiveClientType && (action === 'edit' || action === 'delete')) {
        const { data: targetComment } = await supabase
          .from('comments')
          .select('client_type')
          .eq('id', comment_id)
          .single()
        effectiveClientType = targetComment?.client_type || user_info?.client_type
      }

      if (!effectiveClientType) {
        return new Response(
          JSON.stringify({ error: 'client_type is required for OAuth verification' }),
          { status: 400, headers: { ...corsHeaders, 'Content-Type': 'application/json' } }
        )
      }

      verifiedUserFromToken = await verifyClientToken(effectiveClientType, userAuthToken)
      if (!verifiedUserFromToken) {
        return new Response(
          JSON.stringify({ error: 'Invalid or expired access token' }),
          { status: 401, headers: { ...corsHeaders, 'Content-Type': 'application/json' } }
        )
      }

      if (user_info?.user_id && String(user_info.user_id) !== verifiedUserFromToken.provider_user_id) {
        return new Response(
          JSON.stringify({ error: 'user_info.user_id does not match authenticated OAuth user' }),
          { status: 403, headers: { ...corsHeaders, 'Content-Type': 'application/json' } }
        )
      }

      userInfo = {
        user_id: verifiedUserFromToken.provider_user_id,
        username: verifiedUserFromToken.username,
        avatar: verifiedUserFromToken.avatar_url || user_info?.avatar
      }

      if (action === 'create') {
        if (!validateMediaInfo(media_info)) {
          return new Response(
            JSON.stringify({ error: 'Invalid media_info format. Required: media_id, type (any string), title (1-200 chars), optional: year, poster' }),
            { status: 400, headers: { ...corsHeaders, 'Content-Type': 'application/json' } }
          )
        }
        mediaInfo = media_info
      }
    }

    const user_id = userInfo?.user_id || req.headers.get('x-forwarded-for')?.split(',')[0]?.trim() || 'anonymous'
    const media_id = mediaInfo?.media_id
    if (action === 'create' && !media_id) {
      return new Response(
        JSON.stringify({ error: 'media_info.media_id is required for create action' }),
        { status: 400, headers: { ...corsHeaders, 'Content-Type': 'application/json' } }
      )
    }

    let userRole = 'user'
    if (action === 'delete') {
      const { data: comment } = await supabase
        .from('comments')
        .select('user_id, user_role, client_type')
        .eq('id', comment_id)
        .single()
      if (!comment) {
        return new Response(
          JSON.stringify({ error: 'Comment not found' }),
          { status: 404, headers: { ...corsHeaders, 'Content-Type': 'application/json' } }
        )
      }
      if (!isSameProviderIdentity(comment.client_type, comment.user_id, effectiveClientType, user_id)) {
        return new Response(
          JSON.stringify({ error: 'You can only delete your own comments. Use mod_delete for moderation.' }),
          { status: 403, headers: { ...corsHeaders, 'Content-Type': 'application/json' } }
        )
      }
      userRole = await getUserRole(supabase, effectiveClientType, user_id)
    } else if (action === 'mod_delete') {
      const adminVerification = await verifyAdminAccess(supabase, effectiveClientType, user_id)
      if (!adminVerification.valid) {
        return new Response(
          JSON.stringify({ error: adminVerification.reason || 'Insufficient permissions' }),
          { status: 403, headers: { ...corsHeaders, 'Content-Type': 'application/json' } }
        )
      }
      userRole = adminVerification.role || 'user'
    } else if (action !== 'translate') {
      userRole = await getUserRole(supabase, effectiveClientType, user_id)
    }

    if (action !== 'mod_delete' && action !== 'translate') {
      const restriction = await getActiveRestriction(supabase, user_id, effectiveClientType)
      if (restriction) return restrictionResponse(restriction, corsHeaders)
    }

    // Rate limit edit / delete / translate per user (staff exempt for delete/edit)
    if (action === 'edit' || action === 'delete' || action === 'translate') {
      const isStaff = userRole && userRole !== 'user'
      const rules = action === 'translate'
        ? [{ key: `translate:min:${user_id}`, limit: Number(configs.rate_limit_translations_per_minute ?? 15), windowSec: 60 }]
        : isStaff
          ? []
          : action === 'edit'
            ? [{ key: `edit:hr:${effectiveClientType}:${user_id}`, limit: Number(configs.rate_limit_edits_per_hour ?? 30), windowSec: 3600 }]
            : [{ key: `delete:hr:${effectiveClientType}:${user_id}`, limit: Number(configs.rate_limit_deletes_per_hour ?? 30), windowSec: 3600 }]
      const rl = await checkRateLimits(supabase, rules)
      if (!rl.allowed) {
        return rateLimitedResponse(`Too many ${action} requests. Try again in ${rl.retryAfter}s.`, rl.retryAfter, corsHeaders)
      }
    }
    const userAnilistToken = anilist_token || (effectiveClientType === 'anilist' ? userAuthToken : null)

    switch (action) {
      case 'create':
        return await handleCreateComment(supabase, {
          client_type: effectiveClientType,
          user_id,
          media_id,
          content,
          parent_id,
          tag,
          userInfo,
          mediaInfo,
          userRole,
          req,
          configs,
          token: userAuthToken,
          anilistToken: userAnilistToken
        })

      case 'edit':
        return await handleEditComment(supabase, {
          client_type: effectiveClientType,
          comment_id,
          user_id,
          content,
          userRole,
          req,
          token: userAuthToken,
          anilistToken: userAnilistToken
        })

      case 'delete':
        return await handleDeleteComment(supabase, {
          client_type: effectiveClientType,
          comment_id,
          user_id,
          userRole,
          req,
          token: userAuthToken,
          anilistToken: userAnilistToken
        })

      case 'mod_delete':
        return await handleModDeleteComment(supabase, {
          comment_id,
          user_id,
          userRole,
          req,
          verifiedUserFromToken,
          token: userAuthToken,
          anilistToken: userAnilistToken
        })

      case 'translate':
        return await handleTranslateComment(supabase, {
          comment_id,
          target_language: target_language || 'en'
        })

      default:
        return new Response(
          JSON.stringify({ error: 'Invalid action' }),
          { status: 400, headers: { ...corsHeaders, 'Content-Type': 'application/json' } }
        )
    }

  } catch (error) {
    console.error('Comments API error:', error)
    return new Response(
      JSON.stringify({ error: 'Internal server error' }),
      { status: 500, headers: { ...corsHeaders, 'Content-Type': 'application/json' } }
    )
  }
})

// True when content is empty or only whitespace / invisible characters
// (zero-width chars, Braille blank U+2800, Hangul fillers, format chars, ...).
const BLANK_CONTENT_RE = /^[\p{Z}\p{Cc}\p{Cf}\u2800\u3164\u115F\u1160\uFFA0\u034F\u180E]*$/u
function isBlankContent(content: unknown): boolean {
  return typeof content !== 'string' || BLANK_CONTENT_RE.test(content)
}

const normalizeForCompare = (c: string) => c.replace(/\s+/g, ' ').trim().toLowerCase()

function tooManyRequests(message: string, retryAfterSec: number) {
  return new Response(
    JSON.stringify({ error: message, retry_after: retryAfterSec }),
    {
      status: 429,
      headers: { ...corsHeaders, 'Content-Type': 'application/json', 'Retry-After': String(retryAfterSec) },
    }
  )
}

async function handleCreateComment(supabase: any, params: any) {
  let { client_type, user_id, media_id, content, parent_id, tag, userInfo, mediaInfo, userRole, req, configs, token, anilistToken } = params

  // Never persist 'Unknown Media' when the media id can resolve the title:
  // check the media cache, then AniList (cached for future comments).
  if (mediaInfo && isUnknownMediaTitle(mediaInfo.title)) {
    const midNum = parseInt(String(mediaInfo.media_id), 10)
    if (!isNaN(midNum)) {
      const resolved = await resolveMediaById(supabase, midNum, mediaInfo.type)
      if (resolved) {
        mediaInfo = {
          ...mediaInfo,
          title: resolved.media_title,
          year: mediaInfo.year ?? resolved.media_year,
          poster: mediaInfo.poster ?? resolved.media_poster,
        }
      }
    }
  }

  if (parent_id) {
    const { data: parentComment } = await supabase
      .from('comments')
      .select('locked, media_id, media_type')
      .eq('id', parent_id)
      .single()

    if (!parentComment) {
      return new Response(
        JSON.stringify({ error: 'Parent comment not found' }),
        { status: 404, headers: { ...corsHeaders, 'Content-Type': 'application/json' } }
      )
    }

    if (parentComment.locked) {
      return new Response(
        JSON.stringify({ error: 'Comment thread is locked' }),
        { status: 403, headers: { ...corsHeaders, 'Content-Type': 'application/json' } }
      )
    }

    // Check if any ancestor in the chain is locked
    const ancestorLocked = await isAncestorLocked(supabase, parent_id)
    if (ancestorLocked) {
      return new Response(
        JSON.stringify({ error: 'Comment thread is locked' }),
        { status: 403, headers: { ...corsHeaders, 'Content-Type': 'application/json' } }
      )
    }

    const nestingLevel = await getNestingLevel(supabase, parent_id)
    const maxNesting = configs.max_nesting_level ?? 10
    
    if (nestingLevel >= maxNesting) {
      return new Response(
        JSON.stringify({ error: 'Maximum nesting level exceeded' }),
        { status: 400, headers: { ...corsHeaders, 'Content-Type': 'application/json' } }
      )
    }
  }

  // Use cached banned_keywords from configs
  const bannedKeywords = configs.banned_keywords ?? []
  const hasBannedKeyword = bannedKeywords.some((keyword: string) => 
    content.toLowerCase().includes(keyword.toLowerCase())
  )

  if (hasBannedKeyword) {
    return new Response(
      JSON.stringify({ error: 'Comment contains prohibited content' }),
      { status: 400, headers: { ...corsHeaders, 'Content-Type': 'application/json' } }
    )
  }

  // ---- Anti-spam: hourly limit, cooldown between comments, duplicate guard ----
  // Staff (moderator and above) are exempt. Deleted comments still count, so
  // posting-then-deleting can't be used to dodge the limit.
  if (userRole === 'user') {
    const hourlyLimit = Number(configs.rate_limit_comments_per_hour ?? 20)
    const minuteLimit = Number(configs.rate_limit_comments_per_minute ?? 5)
    const cooldownSec = Number(configs.comment_cooldown_seconds ?? 5)
    const now = Date.now()
    const { data: recent } = await supabase
      .from('comments')
      .select('created_at, content')
      .eq('user_id', user_id)
      .eq('client_type', client_type)
      .gte('created_at', new Date(now - 3_600_000).toISOString())
      .order('created_at', { ascending: false })
      .limit(Math.max(hourlyLimit, minuteLimit, 1))

    if (recent && recent.length > 0) {
      const lastAgeSec = (now - new Date(recent[0].created_at).getTime()) / 1000
      if (cooldownSec > 0 && lastAgeSec < cooldownSec) {
        return tooManyRequests(
          `You're commenting too fast. Try again in ${Math.ceil(cooldownSec - lastAgeSec)}s.`,
          Math.ceil(cooldownSec - lastAgeSec)
        )
      }

      const norm = normalizeForCompare(content)
      const dup = recent.find((r: any) =>
        now - new Date(r.created_at).getTime() < 600_000 && normalizeForCompare(r.content || '') === norm)
      if (dup) {
        return tooManyRequests(
          'You already posted this comment recently.',
          Math.max(1, Math.ceil(600 - (now - new Date(dup.created_at).getTime()) / 1000))
        )
      }

      // Burst limit: max N comments in any rolling 60 seconds
      if (minuteLimit > 0 && recent.length >= minuteLimit) {
        const nthAgeSec = (now - new Date(recent[minuteLimit - 1].created_at).getTime()) / 1000
        if (nthAgeSec < 60) {
          const wait = Math.max(1, Math.ceil(60 - nthAgeSec))
          return tooManyRequests(`Slow down - max ${minuteLimit} comments per minute. Try again in ${wait}s.`, wait)
        }
      }

      if (hourlyLimit > 0 && recent.length >= hourlyLimit) {
        const oldestSec = (now - new Date(recent[recent.length - 1].created_at).getTime()) / 1000
        return tooManyRequests(
          `Comment limit reached (${hourlyLimit} per hour). Try again later.`,
          Math.max(1, Math.ceil(3600 - oldestSec))
        )
      }
    }
  }

  // Auto-translate comment content in the background (non-blocking)
  // Translation runs in parallel with DB insert to avoid delaying the response
  const translationPromise = translateText(content, 'en')

  const { data: comment, error } = await supabase
    .from('comments')
    .insert({
      client_type,
      user_id: userInfo.user_id,
      media_id: mediaInfo.media_id,
      content,
      parent_id,
      tags: tag !== undefined ? JSON.stringify([tag]) : null,
      username: userInfo.username,
      user_avatar: userInfo.avatar,
      avatar_decoration: userInfo.avatar_decoration || null,
      banner_url: userInfo.banner_url || null,
      user_role: userRole,
      media_type: mediaInfo.type,
      media_title: mediaInfo.title,
      media_year: mediaInfo.year,
      media_poster: mediaInfo.poster,
      ip_address: req.headers.get('x-forwarded-for') || req.headers.get('x-real-ip'),
      user_agent: req.headers.get('user-agent')
    })
    .select(`
      id, client_type, user_id, media_id, content, username, user_avatar, avatar_decoration, banner_url, user_role,
      media_type, media_title, media_year, media_poster, parent_id, created_at, updated_at,
      deleted, pinned, locked, edited, edit_count, upvotes, downvotes, vote_score,
      reported, report_count, tags,
      translated_content, original_language, translated_at
    `)
    .single()

  if (error) throw error

  // Wait for translation result and save to DB (non-blocking for the user, but we do it before response)
  const translation = await translationPromise
  if (translation.originalLanguage) {
    const updateFields: Record<string, any> = {
      original_language: translation.originalLanguage
    }
    if (translation.translatedContent) {
      updateFields.translated_content = translation.translatedContent
      updateFields.translated_at = new Date().toISOString()
    }
    // Save translation to DB in background (fire and forget)
    supabase
      .from('comments')
      .update(updateFields)
      .eq('id', comment.id)
      .then(() => {
        console.log(`[Translate] Saved translation for comment ${comment.id}: ${translation.originalLanguage} → en`)
      })

    // Attach translation data to response immediately
    comment.translated_content = translation.translatedContent || null
    comment.original_language = translation.originalLanguage
    comment.translated_at = translation.translatedContent ? new Date().toISOString() : null
  }

  let createdNotificationSent = false
  const sendCreatedNotification = (danId?: number | null) => {
    if (createdNotificationSent) return // never notify twice for one comment
    createdNotificationSent = true
    queueDiscordNotification({
      type: 'comment_created',
      comment: {
        id: comment.id,
        username: comment.username,
        user_id: comment.user_id,
        content: comment.content,
        client_type: comment.client_type,
        media_id: comment.media_id,
        media_type: comment.media_type,
        parent_id: comment.parent_id,
        translated_content: comment.translated_content || null,
        original_language: comment.original_language || null
      },
      user: userInfo,
      media: {
        id: mediaInfo.media_id,
        title: mediaInfo.title,
        year: mediaInfo.year,
        poster: mediaInfo.poster,
        type: mediaInfo.type,
        client_type: comment.client_type
      },
      dantotsuSync: danId ? {
        status: 'synced',
        dantotsuCommentId: danId
      } : {
        status: `${HIKARU_APP_ID}_only`
      }
    })
  }

  // Queue FCM Push Notification - NON-BLOCKING
  if (parent_id) {
    // Reply: notify the parent comment author
    const { data: parentComment } = await supabase
      .from('comments')
      .select('user_id, username')
      .eq('id', parent_id)
      .single()

    if (parentComment && parentComment.user_id !== userInfo.user_id) {
      queueFcmNotification({
        type: 'comment_reply',
        targetUserId: parentComment.user_id,
        targetClientType: comment.client_type,
        comment: {
          id: comment.id,
          user_id: comment.user_id,
          username: comment.username,
          content: comment.content,
          client_type: comment.client_type,
          media_id: comment.media_id,
          media_type: comment.media_type,
          media_title: comment.media_title,
          parent_id: comment.parent_id,
        },
        actor: {
          id: userInfo.user_id,
          username: userInfo.username,
          avatar: userInfo.avatar,
        },
        media: {
          id: mediaInfo.media_id,
          title: mediaInfo.title,
          type: mediaInfo.type,
          client_type: comment.client_type,
        },
      })
    }
  } else {
    // New top-level comment: notify anyone who commented on this media recently
    const { data: recentCommenters } = await supabase
      .from('comments')
      .select('user_id')
      .eq('client_type', comment.comment_type)
      .eq('media_id', comment.media_id)
      .neq('user_id', userInfo.user_id)
      .eq('deleted', false)
      .order('created_at', { ascending: false })
      .limit(20)

    if (recentCommenters && recentCommenters.length > 0) {
      const notifiedUserIds = new Set<string>()
      for (const recentUser of recentCommenters) {
        if (!notifiedUserIds.has(recentUser.user_id)) {
          notifiedUserIds.add(recentUser.user_id)
          queueFcmNotification({
            type: 'comment_created',
            targetUserId: recentUser.user_id,
            targetClientType: comment.client_type,
            comment: {
              id: comment.id,
              user_id: comment.user_id,
              username: comment.username,
              content: comment.content,
              client_type: comment.client_type,
              media_id: comment.media_id,
              media_type: comment.media_type,
              media_title: comment.media_title,
            },
            actor: {
              id: userInfo.user_id,
              username: userInfo.username,
              avatar: userInfo.avatar,
            },
            media: {
              id: mediaInfo.media_id,
              title: mediaInfo.title,
              type: mediaInfo.type,
              client_type: comment.client_type,
            },
          })
        }
      }
    }

    // Queue FCM Mention Notifications - NON-BLOCKING
    const mentionedUsernames = parseMentions(content)
    console.log(`[MENTIONS] Parsed mentions from content: ${JSON.stringify(mentionedUsernames)}`)
    if (mentionedUsernames.length > 0) {
      const usernameFilters = mentionedUsernames.map(u => `commentum_username.ilike.%${u}%`).join(',')
      console.log(`[MENTIONS] Querying users with filter: ${usernameFilters}`)
      const { data: mentionedUsers, error: mentionError } = await supabase
        .from('commentum_users')
        .select('commentum_user_id, commentum_client_type')
        .eq('commentum_client_type', comment.client_type)
        .or(usernameFilters)
        .limit(20)

      if (mentionError) {
        console.error(`[MENTIONS] DB error finding mentioned users:`, mentionError)
      }
      console.log(`[MENTIONS] Found ${mentionedUsers?.length || 0} matching users, author id: ${userInfo.user_id}`)

      if (mentionedUsers && mentionedUsers.length > 0) {
        for (const mentionedUser of mentionedUsers) {
          if (mentionedUser.commentum_user_id === userInfo.user_id) continue

          console.log(`[MENTIONS] Queueing FCM notification for user ${mentionedUser.commentum_user_id}`)
          queueFcmNotification({
            type: 'user_mentioned',
            targetUserId: mentionedUser.commentum_user_id,
            targetClientType: comment.client_type,
            comment: {
              id: comment.id,
              user_id: comment.user_id,
              username: comment.username,
              content: comment.content,
              client_type: comment.client_type,
              media_id: comment.media_id,
              media_type: comment.media_type,
              media_title: comment.media_title,
            },
            actor: {
              id: userInfo.user_id,
              username: userInfo.username,
              avatar: userInfo.avatar,
            },
            media: {
              id: mediaInfo.media_id,
              title: mediaInfo.title,
              type: mediaInfo.type,
              client_type: comment.client_type,
            },
          })
        }
      }
    }
  }

  // Queue Dantotsu 2-way sync in background - NON-BLOCKING
  // Push to Dantotsu if user has AniList credentials (either direct AniList user, or anilistToken from MAL/SIMKL)
  const danToken = anilistToken || (client_type === 'anilist' ? token : null)
  if (danToken) {
    const danPromise = (async () => {
      let syncedDanId: number | null = null
      // Dantotsu calls now use longer timeouts + retries; never let a slow
      // Dantotsu hold the "new comment" notification back for more than 20s.
      // (sendCreatedNotification is once-only, so finally{} won't double-send.)
      const notifyTimer = setTimeout(() => sendCreatedNotification(null), 20_000)
      try {
        const auth = await danAuthenticate(danToken, supabase)
        if (!auth) {
          console.warn(`[DantotsuSync] Skipped comment ${comment.id}: Dantotsu authentication failed (token invalid/expired or Dantotsu unreachable)`)
          return // finally{} below sends the notification
        }

        let danParentId: number | null = null
        if (parent_id) {
          const { data: parentMap } = await supabase
            .from('dantotsu_id_mappings')
            .select('dantotsu_comment_id')
            .eq('commentum_id', parent_id)
            .maybeSingle()
          if (parentMap?.dantotsu_comment_id) {
            danParentId = parentMap.dantotsu_comment_id
          } else {
            console.warn(`[DantotsuSync] Reply ${comment.id}: parent ${parent_id} has no Dantotsu mapping - it will be posted as a top-level comment on Dantotsu`)
          }
        }

        // Dantotsu's tag is just the episode/chapter number. AnymeX sends
        // things like "Episode 5" / "Chapter 5" / "episode:5" / 5 — extract
        // the number; 'Spoiler' / 'General' / anything else stays null there.
        const parsedTag = toDantotsuTag(tag)

        let targetMediaId: number | null = null
        if (client_type === 'anilist') {
          const parsed = parseInt(String(media_id), 10)
          if (!isNaN(parsed)) targetMediaId = parsed
        } else {
          targetMediaId = await resolveAnilistMediaId(supabase, client_type, media_id, mediaInfo?.type)
        }
        if (!targetMediaId) {
          console.warn(`[DantotsuSync] Skipped comment ${comment.id}: could not resolve AniList media ID for ${client_type} ${media_id}`)
          return // finally{} below sends the notification
        }

        // Dantotsu marks spoilers with ||text|| (their clients render it as
        // tap-to-reveal) — wrap so our spoiler-tagged comments stay gated there.
        const danContent = typeof tag === 'string' && tag.trim().toLowerCase() === 'spoiler'
          ? `||${content}||`
          : content

        const danCommentId = await danPostComment({
          authToken: auth.authToken,
          userId: auth.userId,
          mediaId: targetMediaId,
          content: danContent,
          tag: parsedTag,
          parentCommentId: danParentId,
        })

        if (danCommentId) {
          syncedDanId = danCommentId
          await supabase.from('dantotsu_id_mappings').upsert({
            dantotsu_comment_id: danCommentId,
            commentum_id: comment.id,
            media_id: targetMediaId,
            origin: HIKARU_APP_ID,
          }, { onConflict: 'dantotsu_comment_id' })
          console.log(`[DantotsuSync] Comment ${comment.id} mapped to Dantotsu ${danCommentId} (media ${targetMediaId})`)
        } else {
          console.warn(`[DantotsuSync] Comment ${comment.id} was NOT posted to Dantotsu (media ${targetMediaId}, tag ${parsedTag}) - see [danPostComment] log above`)
        }
      } catch (err) {
        console.error('[DantotsuSync] Error syncing new comment to Dantotsu:', err)
      } finally {
        clearTimeout(notifyTimer)
        sendCreatedNotification(syncedDanId)
      }
    })()
    // @ts-ignore
    if (typeof EdgeRuntime !== 'undefined' && EdgeRuntime.waitUntil) {
      // @ts-ignore
      EdgeRuntime.waitUntil(danPromise)
    }
  } else {
    console.log(`[DantotsuSync] Skipped comment ${comment.id}: no AniList token (client_type=${client_type}; non-anilist clients must send anilist_token)`)
    sendCreatedNotification(null)
  }

  return new Response(
    JSON.stringify({ success: true, comment: stripSensitiveFields(comment) }),
    { status: 201, headers: { ...corsHeaders, 'Content-Type': 'application/json' } }
  )
}

async function handleEditComment(supabase: any, params: any) {
  const { client_type, comment_id, user_id, content, userRole, req, token, anilistToken } = params

  const { data: comment } = await supabase
    .from('comments')
    .select('*')
    .eq('id', comment_id)
    .single()

  if (!comment) {
    return new Response(
      JSON.stringify({ error: 'Comment not found' }),
      { status: 404, headers: { ...corsHeaders, 'Content-Type': 'application/json' } }
    )
  }

  if (comment.deleted) {
    return new Response(
      JSON.stringify({ error: 'Cannot edit deleted comment' }),
      { status: 400, headers: { ...corsHeaders, 'Content-Type': 'application/json' } }
    )
  }

  if (comment.locked) {
    return new Response(
      JSON.stringify({ error: 'Comment thread is locked' }),
      { status: 403, headers: { ...corsHeaders, 'Content-Type': 'application/json' } }
    )
  }

  if (!isSameProviderIdentity(comment.client_type, comment.user_id, client_type, user_id)) {
    return new Response(
      JSON.stringify({ error: 'You can only edit your own comments' }),
      { status: 403, headers: { ...corsHeaders, 'Content-Type': 'application/json' } }
    )
  }

  const editHistory = comment.edit_history ? JSON.parse(comment.edit_history) : []
  editHistory.push({
    oldContent: comment.content,
    newContent: content,
    editedAt: new Date().toISOString(),
    editedBy: user_id
  })

  // Re-translate the edited content in the background
  const translationPromise = translateText(content, 'en')

  const { data: updatedComment, error } = await supabase
    .from('comments')
    .update({
      content,
      edited: true,
      edited_at: new Date().toISOString(),
      edit_count: comment.edit_count + 1,
      edit_history: JSON.stringify(editHistory)
    })
    .eq('id', comment_id)
    .select()
    .single()

  if (error) throw error

  // Update translation for the edited content
  const translation = await translationPromise
  if (translation.originalLanguage) {
    const updateFields: Record<string, any> = {
      original_language: translation.originalLanguage
    }
    if (translation.translatedContent) {
      updateFields.translated_content = translation.translatedContent
      updateFields.translated_at = new Date().toISOString()
    } else {
      // Already English — clear previous translation
      updateFields.translated_content = null
      updateFields.translated_at = null
    }
    supabase
      .from('comments')
      .update(updateFields)
      .eq('id', comment_id)
      .then(() => {
        console.log(`[Translate] Updated translation for edited comment ${comment_id}: ${translation.originalLanguage} → en`)
      })

    updatedComment.translated_content = translation.translatedContent || null
    updatedComment.original_language = translation.originalLanguage
    updatedComment.translated_at = translation.translatedContent ? new Date().toISOString() : null
  }

  // Queue Discord notification in background - NON-BLOCKING
  queueDiscordNotification({
    type: 'comment_updated',
    comment: {
      id: updatedComment.id,
      username: updatedComment.username,
      user_id: updatedComment.user_id,
      content: updatedComment.content,
      client_type: updatedComment.client_type,
      media_id: updatedComment.media_id,
      media_type: updatedComment.media_type,
      translated_content: updatedComment.translated_content || null,
      original_language: updatedComment.original_language || null
    },
    user: {
      id: updatedComment.user_id,
      username: updatedComment.username,
      avatar: updatedComment.user_avatar
    },
    media: {
      id: updatedComment.media_id,
      title: updatedComment.media_title,
      type: updatedComment.media_type,
      year: updatedComment.media_year,
      poster: updatedComment.media_poster,
      client_type: updatedComment.client_type
    }
  })

  // No FCM notification for self-edits — user already knows they edited their own comment

  // Queue Dantotsu 2-way edit sync in background - NON-BLOCKING
  const danEditPromise = (async () => {
    try {
      const { data: mapping } = await supabase
        .from('dantotsu_id_mappings')
        .select('dantotsu_comment_id')
        .eq('commentum_id', comment_id)
        .maybeSingle()

        if (mapping?.dantotsu_comment_id) {
          const danToken = anilistToken || token
          let auth = danToken ? await danAuthenticate(danToken, supabase) : null
          if (!auth) auth = await getDanModAuth(supabase)
          if (auth) {
            // Keep the ||spoiler|| wrap on Dantotsu when editing a spoiler comment
            let danContent = content
            try {
              const storedTags = comment.tags ? JSON.parse(comment.tags) : []
              if (Array.isArray(storedTags) && storedTags.some((t: any) => String(t).toLowerCase() === 'spoiler')) {
                danContent = `||${content}||`
              }
            } catch (_) { /* keep raw content */ }
            const success = await danEditComment({
              authToken: auth.authToken,
              danCommentId: mapping.dantotsu_comment_id,
              content: danContent,
            })
            console.log(`[DantotsuSync] Edited comment ${comment_id} on Dantotsu (${mapping.dantotsu_comment_id}): ${success}`)
          }
        }
    } catch (err) {
      console.error('[DantotsuSync] Error syncing edit to Dantotsu:', err)
    }
  })()
  // @ts-ignore
  if (typeof EdgeRuntime !== 'undefined' && EdgeRuntime.waitUntil) {
    // @ts-ignore
    EdgeRuntime.waitUntil(danEditPromise)
  }

  return new Response(
    JSON.stringify({ success: true, comment: stripSensitiveFields(updatedComment) }),
    { status: 200, headers: { ...corsHeaders, 'Content-Type': 'application/json' } }
  )
}

// Original delete - for own comments only
async function handleDeleteComment(supabase: any, params: any) {
  const { client_type, comment_id, user_id, userRole, req, token, anilistToken } = params

  const { data: comment } = await supabase
    .from('comments')
    .select('*')
    .eq('id', comment_id)
    .single()

  if (!comment) {
    return new Response(
      JSON.stringify({ error: 'Comment not found' }),
      { status: 404, headers: { ...corsHeaders, 'Content-Type': 'application/json' } }
    )
  }

  if (comment.deleted) {
    return new Response(
      JSON.stringify({ error: 'Comment already deleted' }),
      { status: 400, headers: { ...corsHeaders, 'Content-Type': 'application/json' } }
    )
  }

  if (!isSameProviderIdentity(comment.client_type, comment.user_id, client_type, user_id)) {
    return new Response(
      JSON.stringify({ error: 'You can only delete your own comments. Use mod_delete for moderation.' }),
      { status: 403, headers: { ...corsHeaders, 'Content-Type': 'application/json' } }
    )
  }

  const { data: deletedComment, error } = await supabase
    .from('comments')
    .update({
      deleted: true,
      deleted_at: new Date().toISOString(),
      deleted_by: user_id
    })
    .eq('id', comment_id)
    .select()
    .single()

  if (error) throw error

  // Queue Discord notification in background - NON-BLOCKING
  queueDiscordNotification({
    type: 'comment_deleted',
    comment: {
      id: deletedComment.id,
      username: deletedComment.username,
      user_id: deletedComment.user_id,
      content: comment.content,
      client_type: deletedComment.client_type,
      media_id: deletedComment.media_id,
      media_type: deletedComment.media_type,
      media_title: deletedComment.media_title
    },
    moderator: {
      id: deletedComment.user_id,
      username: deletedComment.username
    },
    user: {
      id: deletedComment.user_id,
      username: deletedComment.username,
      avatar: deletedComment.user_avatar
    },
    media: {
      id: deletedComment.media_id,
      title: deletedComment.media_title,
      type: deletedComment.media_type,
      year: deletedComment.media_year,
      poster: deletedComment.media_poster,
      client_type: deletedComment.client_type
    },
    reason: 'Self-deleted by author'
  })

  // No FCM notification for self-deletes — user already knows they deleted their own comment

  // Queue Dantotsu 2-way delete sync in background - NON-BLOCKING
  const danDeletePromise = (async () => {
    try {
      const { data: mapping } = await supabase
        .from('dantotsu_id_mappings')
        .select('dantotsu_comment_id')
        .eq('commentum_id', comment_id)
        .maybeSingle()

      if (mapping?.dantotsu_comment_id) {
        const danToken = anilistToken || token
        let auth = danToken ? await danAuthenticate(danToken, supabase) : null
        if (!auth) auth = await getDanModAuth(supabase)
        if (auth) {
          const success = await danDeleteComment({
            authToken: auth.authToken,
            danCommentId: mapping.dantotsu_comment_id,
          })
          console.log(`[DantotsuSync] Deleted comment ${comment_id} on Dantotsu (${mapping.dantotsu_comment_id}): ${success}`)
        }
      }
    } catch (err) {
      console.error('[DantotsuSync] Error syncing delete to Dantotsu:', err)
    }
  })()
  // @ts-ignore
  if (typeof EdgeRuntime !== 'undefined' && EdgeRuntime.waitUntil) {
    // @ts-ignore
    EdgeRuntime.waitUntil(danDeletePromise)
  }

  return new Response(
    JSON.stringify({ success: true, comment: stripSensitiveFields(deletedComment) }),
    { status: 200, headers: { ...corsHeaders, 'Content-Type': 'application/json' } }
  )
}

// Mod delete - for moderators to delete other users' comments
async function handleModDeleteComment(supabase: any, params: any) {
  const { comment_id, user_id, userRole, req, verifiedUserFromToken, token, anilistToken } = params

  const { data: comment } = await supabase
    .from('comments')
    .select('*')
    .eq('id', comment_id)
    .single()

  if (!comment) {
    return new Response(
      JSON.stringify({ error: 'Comment not found' }),
      { status: 404, headers: { ...corsHeaders, 'Content-Type': 'application/json' } }
    )
  }

  if (comment.deleted) {
    return new Response(
      JSON.stringify({ error: 'Comment already deleted' }),
      { status: 400, headers: { ...corsHeaders, 'Content-Type': 'application/json' } }
    )
  }

  if (!isSameProviderIdentity(comment.client_type, comment.user_id, verifiedUserFromToken?.provider, user_id)) {
    const targetRole = await resolveEffectiveTargetRole(supabase, comment.client_type, comment.user_id, comment.user_role)
    if (!canModerate(userRole, targetRole)) {
      return new Response(
        JSON.stringify({ error: 'Cannot delete a comment authored by a user with equal or higher role' }),
        { status: 403, headers: { ...corsHeaders, 'Content-Type': 'application/json' } }
      )
    }
  }

  const { data: deletedComment, error } = await supabase
    .from('comments')
    .update({
      deleted: true,
      deleted_at: new Date().toISOString(),
      deleted_by: user_id,
      moderated: true,
      moderated_at: new Date().toISOString(),
      moderated_by: user_id,
      moderation_action: 'mod_delete'
    })
    .eq('id', comment_id)
    .select()
    .single()

  if (error) throw error

  // Queue Discord notification in background - NON-BLOCKING
  queueDiscordNotification({
    type: 'comment_deleted',
    comment: {
      id: deletedComment.id,
      username: deletedComment.username,
      user_id: deletedComment.user_id,
      content: comment.content,
      client_type: deletedComment.client_type,
      media_id: deletedComment.media_id,
      media_type: deletedComment.media_type
    },
    moderator: {
      id: user_id,
      username: verifiedUserFromToken?.username || `Moderator ${user_id}`
    },
    user: {
      id: deletedComment.user_id,
      username: deletedComment.username,
      avatar: deletedComment.user_avatar
    },
    media: {
      id: deletedComment.media_id,
      title: deletedComment.media_title,
      type: deletedComment.media_type,
      year: deletedComment.media_year,
      poster: deletedComment.media_poster,
      client_type: deletedComment.client_type
    }
  })

  // FCM: Notify the comment author their comment was mod-deleted
  if (deletedComment.user_id !== user_id) {
    queueFcmNotification({
      type: 'comment_deleted',
      targetUserId: deletedComment.user_id,
      targetClientType: deletedComment.client_type,
      comment: {
        id: deletedComment.id,
        user_id: deletedComment.user_id,
        username: deletedComment.username,
        content: comment.content,
        client_type: deletedComment.client_type,
        media_id: deletedComment.media_id,
        media_type: deletedComment.media_type,
        media_title: deletedComment.media_title,
      },
      moderator: {
        id: user_id,
        username: verifiedUserFromToken?.username || `Moderator ${user_id}`,
      },
      media: {
        id: deletedComment.media_id,
        title: deletedComment.media_title,
        type: deletedComment.media_type,
        client_type: deletedComment.client_type,
      },
    })
  }

  // Queue Dantotsu 2-way mod-delete sync in background - NON-BLOCKING
  // Uses moderator credentials so mod deletes on AnymeX reflect on Dantotsu
  const danModDeletePromise = (async () => {
    try {
      const { data: mapping } = await supabase
        .from('dantotsu_id_mappings')
        .select('dantotsu_comment_id')
        .eq('commentum_id', comment_id)
        .maybeSingle()

      if (mapping?.dantotsu_comment_id) {
        // Moderator auth: try mod token or caller's token if caller is Dantotsu mod
        let auth = await getDanModAuth(supabase)
        if (!auth) {
          const danToken = anilistToken || token
          if (danToken) auth = await danAuthenticate(danToken, supabase)
        }
        if (auth) {
          const success = await danDeleteComment({
            authToken: auth.authToken,
            danCommentId: mapping.dantotsu_comment_id,
          })
          console.log(`[DantotsuSync] Mod-deleted comment ${comment_id} on Dantotsu (${mapping.dantotsu_comment_id}): ${success}`)
        }
      }
    } catch (err) {
      console.error('[DantotsuSync] Error syncing mod delete to Dantotsu:', err)
    }
  })()
  // @ts-ignore
  if (typeof EdgeRuntime !== 'undefined' && EdgeRuntime.waitUntil) {
    // @ts-ignore
    EdgeRuntime.waitUntil(danModDeletePromise)
  }

  return new Response(
    JSON.stringify({ 
      success: true, 
      comment: stripSensitiveFields(deletedComment),
      moderator: {
        id: user_id,
        username: verifiedUserFromToken?.username,
        role: userRole
      }
    }),
    { status: 200, headers: { ...corsHeaders, 'Content-Type': 'application/json' } }
  )
}

// Walk up the ancestor chain to check if any ancestor is locked
// Note: the direct parent's locked status is already checked before calling this,
// so we start from the grandparent and walk upward
async function isAncestorLocked(supabase: any, parentId: number): Promise<boolean> {
  // Get the direct parent's parent_id to start walking from the grandparent
  const { data: directParent } = await supabase
    .from('comments')
    .select('parent_id')
    .eq('id', parentId)
    .single()

  if (!directParent || !directParent.parent_id) return false

  let currentId: number | null = directParent.parent_id
  let depth = 0

  while (currentId && depth < 10) {
    const { data: ancestor } = await supabase
      .from('comments')
      .select('parent_id, locked')
      .eq('id', currentId)
      .single()

    if (!ancestor) break
    if (ancestor.locked) return true
    currentId = ancestor.parent_id
    depth++
  }

  return false
}

// Optimized: Get nesting level with recursive CTE (single query instead of loop)
async function getNestingLevel(supabase: any, parentId: number) {
  // Use a recursive query to get all ancestors in ONE query
  const { data } = await supabase.rpc('get_comment_depth', { comment_id: parentId })
  
  if (data !== null) {
    return data
  }
  
  // Fallback: simple loop if RPC not available (up to 10 queries)
  let level = 0
  let currentId = parentId

  while (currentId && level < 10) {
    const { data: parent } = await supabase
      .from('comments')
      .select('parent_id')
      .eq('id', currentId)
      .single()

    if (!parent || !parent.parent_id) break
    currentId = parent.parent_id
    level++
  }

  return level
}

// On-demand translation — translate a comment's content to the target language
// If translation already exists in DB, return it instantly. Otherwise, translate live.
async function handleTranslateComment(supabase: any, params: any) {
  const { comment_id, target_language } = params

  // Fetch the comment
  const { data: comment } = await supabase
    .from('comments')
    .select('id, content, translated_content, original_language, translated_at, deleted')
    .eq('id', comment_id)
    .single()

  if (!comment) {
    return new Response(
      JSON.stringify({ error: 'Comment not found' }),
      { status: 404, headers: { ...corsHeaders, 'Content-Type': 'application/json' } }
    )
  }

  if (comment.deleted) {
    return new Response(
      JSON.stringify({ error: 'Cannot translate deleted comment' }),
      { status: 400, headers: { ...corsHeaders, 'Content-Type': 'application/json' } }
    )
  }

  // If already English, no translation needed
  if (comment.original_language === 'en') {
    return new Response(
      JSON.stringify({
        success: true,
        comment_id: comment.id,
        original_language: 'en',
        translated_content: null,
        language_name: 'English',
        is_already_target: true,
        message: 'Comment is already in the target language'
      }),
      { status: 200, headers: { ...corsHeaders, 'Content-Type': 'application/json' } }
    )
  }

  // If target is 'en' and we already have a cached translation, return instantly
  if (target_language === 'en' && comment.translated_content) {
    return new Response(
      JSON.stringify({
        success: true,
        comment_id: comment.id,
        content: comment.content,
        translated_content: comment.translated_content,
        original_language: comment.original_language,
        language_name: getLanguageName(comment.original_language),
        translated_at: comment.translated_at,
        cached: true
      }),
      { status: 200, headers: { ...corsHeaders, 'Content-Type': 'application/json' } }
    )
  }

  // No cached translation — translate live now
  const translation = await translateText(comment.content, target_language)

  if (!translation.translatedContent && !translation.isAlreadyEnglish) {
    return new Response(
      JSON.stringify({
        success: false,
        comment_id: comment.id,
        content: comment.content,
        translated_content: null,
        original_language: translation.originalLanguage || comment.original_language,
        language_name: translation.languageName || (comment.original_language ? getLanguageName(comment.original_language) : null),
        error: 'Translation failed — could not translate the comment at this time'
      }),
      { status: 503, headers: { ...corsHeaders, 'Content-Type': 'application/json' } }
    )
  }

  // Save the translation to DB for future instant retrieval (only for 'en' target)
  if (target_language === 'en' && translation.translatedContent) {
    const updateFields: Record<string, any> = {
      translated_content: translation.translatedContent,
      original_language: translation.originalLanguage || comment.original_language,
      translated_at: new Date().toISOString()
    }
    supabase
      .from('comments')
      .update(updateFields)
      .eq('id', comment_id)
      .then(() => {
        console.log(`[Translate] On-demand: Saved translation for comment ${comment_id}: ${translation.originalLanguage} → ${target_language}`)
      })
  }

  return new Response(
    JSON.stringify({
      success: true,
      comment_id: comment.id,
      content: comment.content,
      translated_content: translation.translatedContent || comment.content,
      original_language: translation.originalLanguage || comment.original_language,
      language_name: translation.languageName || (comment.original_language ? getLanguageName(comment.original_language) : null),
      translated_at: translation.translatedContent ? new Date().toISOString() : null,
      cached: false
    }),
    { status: 200, headers: { ...corsHeaders, 'Content-Type': 'application/json' } }
  )
}
