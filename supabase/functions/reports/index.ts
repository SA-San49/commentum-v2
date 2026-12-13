import { serve } from 'https://deno.land/std@0.168.0/http/server.ts'
import { createClient } from 'https://esm.sh/@supabase/supabase-js@2.39.7/denonext/supabase-js.mjs'
import { verifyAdminAccess, getDisplayRole, extractAuthToken, canModerate, resolveEffectiveTargetRole, isSameProviderIdentity } from '../shared/auth.ts'
import { verifyClientToken } from '../shared/clientAuth.ts'
import { queueDiscordNotification } from '../shared/discordNotifications.ts'
import { queueFcmNotification } from '../shared/fcmNotifications.ts'
import { getConfigs } from '../shared/configCache.ts'
import { checkRateLimits, rateLimitedResponse } from '../shared/rateLimit.ts'
import { getActiveRestriction, restrictionResponse } from '../shared/restrictions.ts'
import {
  danAuthenticate,
  getDanModAuth,
  danReportComment,
  danDeleteComment,
} from '../shared/dantotsuClient.ts'

const corsHeaders = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Headers': 'authorization, x-client-info, apikey, content-type',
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
    const { action, comment_id, reporter_info, reason, notes, client_type, access_token, resolution, review_notes, delete_comment, token, anilist_token } = reqBody
    switch (action) {
      case 'create': {
        const authToken = extractAuthToken(req, reqBody)
        const reporterClientType = client_type || reporter_info?.client_type
        if (!authToken || !reporterClientType) {
          return new Response(
            JSON.stringify({ error: 'client_type and access_token are required to file a report' }),
            { status: 401, headers: { ...corsHeaders, 'Content-Type': 'application/json' } }
          )
        }
        const verifiedReporter = await verifyClientToken(reporterClientType, authToken)
        if (!verifiedReporter) {
          return new Response(
            JSON.stringify({ error: 'Invalid or expired access token' }),
            { status: 401, headers: { ...corsHeaders, 'Content-Type': 'application/json' } }
          )
        }
        if (reporter_info?.user_id && String(reporter_info.user_id) !== verifiedReporter.provider_user_id) {
          return new Response(
            JSON.stringify({ error: 'reporter_info.user_id does not match authenticated OAuth user' }),
            { status: 403, headers: { ...corsHeaders, 'Content-Type': 'application/json' } }
          )
        }
        const verifiedReporterInfo = {
          user_id: verifiedReporter.provider_user_id,
          username: verifiedReporter.username,
          avatar: verifiedReporter.avatar_url || reporter_info?.avatar,
          client_type: reporterClientType,
        }
        const restriction = await getActiveRestriction(supabase, verifiedReporter.provider_user_id, reporterClientType)
        if (restriction) return restrictionResponse(restriction, corsHeaders)
        return await handleCreateReport(supabase, { comment_id, reporter_info: verifiedReporterInfo, reason, notes, token: anilist_token || authToken })
      }
      
      case 'resolve': {
        const resolveToken = extractAuthToken(req, reqBody)
        // Resolve requires admin authentication via client token
        if (!client_type || !resolveToken) {
          return new Response(
            JSON.stringify({ error: 'client_type and access_token (or Authorization Bearer token) are required to resolve reports' }),
            { status: 401, headers: { ...corsHeaders, 'Content-Type': 'application/json' } }
          )
        }

        // Verify the client token with the provider API
        const verifiedUser = await verifyClientToken(client_type, resolveToken)
        if (!verifiedUser) {
          return new Response(
            JSON.stringify({ error: 'Invalid or expired access token' }),
            { status: 401, headers: { ...corsHeaders, 'Content-Type': 'application/json' } }
          )
        }

        const moderator_id = verifiedUser.provider_user_id

        // Validate comment_id (must be integer)
        if (!Number.isInteger(comment_id) || comment_id <= 0) {
          return new Response(
            JSON.stringify({ error: 'comment_id must be a positive integer' }),
            { status: 400, headers: { ...corsHeaders, 'Content-Type': 'application/json' } }
          )
        }

        const adminVerification = await verifyAdminAccess(supabase, verifiedUser.provider, moderator_id)
        if (!adminVerification.valid) {
          return new Response(
            JSON.stringify({ error: adminVerification.reason || 'Insufficient permissions' }),
            { status: 403, headers: { ...corsHeaders, 'Content-Type': 'application/json' } }
          )
        }

        return await handleResolveReport(supabase, { comment_id, reporter_info, moderator_id, resolution, review_notes, delete_comment, verifiedUser, moderatorRole: adminVerification.role })
      }
      
      case 'get_queue': {
        const queueToken = extractAuthToken(req, reqBody)
        // Get queue requires admin authentication via client token
        if (!client_type || !queueToken) {
          return new Response(
            JSON.stringify({ error: 'client_type and access_token (or Authorization Bearer token) are required to view reports queue' }),
            { status: 401, headers: { ...corsHeaders, 'Content-Type': 'application/json' } }
          )
        }

        // Verify the client token with the provider API
        const queueVerifiedUser = await verifyClientToken(client_type, queueToken)
        if (!queueVerifiedUser) {
          return new Response(
            JSON.stringify({ error: 'Invalid or expired access token' }),
            { status: 401, headers: { ...corsHeaders, 'Content-Type': 'application/json' } }
          )
        }

        const queueModeratorId = queueVerifiedUser.provider_user_id

        const queueAdminVerification = await verifyAdminAccess(supabase, queueVerifiedUser.provider, queueModeratorId)
        if (!queueAdminVerification.valid) {
          return new Response(
            JSON.stringify({ error: queueAdminVerification.reason || 'Insufficient permissions' }),
            { status: 403, headers: { ...corsHeaders, 'Content-Type': 'application/json' } }
          )
        }

        return await handleGetReportsQueue(supabase, { queueModeratorId, verifiedUser: queueVerifiedUser, moderatorRole: queueAdminVerification.role })
      }
      
      default:
        return new Response(
          JSON.stringify({ error: 'Invalid action' }),
          { status: 400, headers: { ...corsHeaders, 'Content-Type': 'application/json' } }
        )
    }

  } catch (error) {
    console.error('Reports API error:', error)
    return new Response(
      JSON.stringify({ error: 'Internal server error' }),
      { status: 500, headers: { ...corsHeaders, 'Content-Type': 'application/json' } }
    )
  }
})

async function handleCreateReport(supabase: any, params: any) {
  const { comment_id, reporter_info, reason, notes, token } = params

  // Validate required fields
  if (!comment_id || !reporter_info || !reason) {
    return new Response(
      JSON.stringify({ error: 'comment_id, reporter_info, and reason are required' }),
      { status: 400, headers: { ...corsHeaders, 'Content-Type': 'application/json' } }
    )
  }

  // Extract reporter_id from reporter_info
  const reporter_id = reporter_info?.user_id
  if (!reporter_id) {
    return new Response(
      JSON.stringify({ error: 'reporter_info.user_id is required' }),
      { status: 400, headers: { ...corsHeaders, 'Content-Type': 'application/json' } }
    )
  }

  // Rate limit reports per user (per minute + per hour)
  {
    const cfg = await getConfigs(supabase, ['rate_limit_reports_per_minute', 'rate_limit_reports_per_hour'])
    const reporterScope = `${String(reporter_info?.client_type || 'unknown').toLowerCase()}:${reporter_id}`
    const rl = await checkRateLimits(supabase, [
      { key: `report:min:${reporterScope}`, limit: Number(cfg.rate_limit_reports_per_minute ?? 3), windowSec: 60 },
      { key: `report:hr:${reporterScope}`, limit: Number(cfg.rate_limit_reports_per_hour ?? 10), windowSec: 3600 },
    ])
    if (!rl.allowed) {
      return rateLimitedResponse(`Too many reports. Try again in ${rl.retryAfter}s.`, rl.retryAfter, corsHeaders)
    }
  }

  // Validate comment_id (must be integer)
  if (!Number.isInteger(comment_id) || comment_id <= 0) {
    return new Response(
      JSON.stringify({ error: 'comment_id must be a positive integer' }),
      { status: 400, headers: { ...corsHeaders, 'Content-Type': 'application/json' } }
    )
  }

  // Validate reason
  const validReasons = ['spam', 'offensive', 'harassment', 'spoiler', 'nsfw', 'off_topic', 'other']
  if (!validReasons.includes(reason)) {
    return new Response(
      JSON.stringify({ error: 'Invalid reason' }),
      { status: 400, headers: { ...corsHeaders, 'Content-Type': 'application/json' } }
    )
  }

  // Check if reporting is enabled
  const { data: reportingConfig } = await supabase
    .from('config')
    .select('value')
    .eq('key', 'reporting_enabled')
    .single()

  if (reportingConfig && JSON.parse(reportingConfig.value) === false) {
    return new Response(
      JSON.stringify({ error: 'Reporting system is disabled' }),
      { status: 503, headers: { ...corsHeaders, 'Content-Type': 'application/json' } }
    )
  }

  // Get comment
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
      JSON.stringify({ error: 'Cannot report deleted comment' }),
      { status: 400, headers: { ...corsHeaders, 'Content-Type': 'application/json' } }
    )
  }

  // Prevent self-reporting
  if (comment.user_id === reporter_id) {
    return new Response(
      JSON.stringify({ error: 'Cannot report your own comment' }),
      { status: 403, headers: { ...corsHeaders, 'Content-Type': 'application/json' } }
    )
  }

  // Parse existing reports
  const existingReports = comment.reports ? JSON.parse(comment.reports) : []

  // Check if user already reported this comment
  const existingReport = existingReports.find((r: any) => r.reporter_id === reporter_id)
  if (existingReport) {
    return new Response(
      JSON.stringify({ error: 'You have already reported this comment' }),
      { status: 400, headers: { ...corsHeaders, 'Content-Type': 'application/json' } }
    )
  }

  // Create new report
  const newReport = {
    id: `report-${Date.now()}-${Math.random().toString(36).substr(2, 9)}`,
    reporter_id,
    reason,
    notes: notes || '',
    created_at: new Date().toISOString(),
    status: 'pending'
  }

  existingReports.push(newReport)

  // Update comment with new report
  const { data: updatedComment, error } = await supabase
    .from('comments')
    .update({
      reported: true,
      report_count: comment.report_count + 1,
      reports: JSON.stringify(existingReports),
      report_status: 'pending'
    })
    .eq('id', comment_id)
    .select()
    .single()

  if (error) throw error

  // Get reporter username and avatar from commentum_users table
  const { data: reporterUser } = await supabase
    .from('commentum_users')
    .select('commentum_username, commentum_avatar')
    .eq('commentum_client_type', comment.client_type || 'anilist')
    .eq('commentum_user_id', reporter_id)
    .single()

  const reporterUsername = reporterUser?.commentum_username || reporter_info?.username || reporter_id
  const reporterAvatar = reporterUser?.commentum_avatar || reporter_info?.avatar || null

  // Queue Discord notification for new report in background - NON-BLOCKING
  queueDiscordNotification({
    type: 'report_filed',
    comment: {
      id: comment.id,
      username: comment.username,
      user_id: comment.user_id,
      content: comment.content,
      client_type: comment.client_type,
      media_id: comment.media_id,
      media_type: comment.media_type
    },
    user: {
      id: reporter_id,
      username: reporterUsername
    },
    media: {
      id: comment.media_id,
      title: comment.media_title,
      type: comment.media_type,
      year: comment.media_year,
      poster: comment.media_poster,
      client_type: comment.client_type
    },
    reportReason: reason,
    notes: notes || ''
  })

  // FCM: Notify the comment author someone reported their comment
  if (comment.user_id !== reporter_id) {
    queueFcmNotification({
      type: 'report_filed',
      targetUserId: comment.user_id,
      targetClientType: comment.client_type || 'anilist',
      comment: {
        id: comment.id,
        username: comment.username,
        content: comment.content,
        client_type: comment.client_type,
        media_id: comment.media_id,
        media_type: comment.media_type,
        media_title: comment.media_title,
      },
      actor: { id: reporter_id, username: reporterUsername, avatar: reporterAvatar },
      media: {
        id: comment.media_id,
        title: comment.media_title,
        type: comment.media_type,
        client_type: comment.client_type,
      },
      reportReason: reason,
    })
  }

  // Queue Dantotsu 2-way report sync in background - NON-BLOCKING
  const danReportPromise = (async () => {
    try {
      const { data: mapping } = await supabase
        .from('dantotsu_id_mappings')
        .select('dantotsu_comment_id')
        .eq('commentum_id', comment_id)
        .maybeSingle()

      if (mapping?.dantotsu_comment_id) {
        let auth = token ? await danAuthenticate(token, supabase) : null
        if (!auth) auth = await getDanModAuth(supabase)
        if (auth) {
          const success = await danReportComment({
            authToken: auth.authToken,
            danCommentId: mapping.dantotsu_comment_id,
            username: comment.username || 'unknown',
            mediaTitle: comment.media_title || 'Unknown Media',
            reporter: reporterUsername || 'unknown',
            reportedId: String(comment.user_id),
          })
          console.log(`[DantotsuSync] Reported comment ${comment_id} on Dantotsu (${mapping.dantotsu_comment_id}): ${success}`)
        }
      }
    } catch (err) {
      console.error('[DantotsuSync] Error syncing report to Dantotsu:', err)
    }
  })()
  // @ts-ignore
  if (typeof EdgeRuntime !== 'undefined' && EdgeRuntime.waitUntil) {
    // @ts-ignore
    EdgeRuntime.waitUntil(danReportPromise)
  }

  return new Response(
    JSON.stringify({
      success: true,
      report: newReport,
      reportCount: updatedComment.report_count
    }),
    { status: 201, headers: { ...corsHeaders, 'Content-Type': 'application/json' } }
  )
}

async function handleResolveReport(supabase: any, params: any) {
  const { comment_id, reporter_info, moderator_id, resolution, review_notes, delete_comment, verifiedUser, moderatorRole } = params

  // Validate required fields
  if (!comment_id || !moderator_id || !resolution) {
    return new Response(
      JSON.stringify({ error: 'comment_id, moderator_id, and resolution are required' }),
      { status: 400, headers: { ...corsHeaders, 'Content-Type': 'application/json' } }
    )
  }

  // Extract reporter_id from reporter_info if provided
  const reporter_id = reporter_info?.user_id ? String(reporter_info.user_id) : null

  // Validate resolution
  if (!['resolved', 'dismissed'].includes(resolution)) {
    return new Response(
      JSON.stringify({ error: 'Invalid resolution' }),
      { status: 400, headers: { ...corsHeaders, 'Content-Type': 'application/json' } }
    )
  }

  // Get comment with full data for notification
  const { data: fullComment } = await supabase
    .from('comments')
    .select('*')
    .eq('id', comment_id)
    .single()

  if (!fullComment) {
    return new Response(
      JSON.stringify({ error: 'Comment not found' }),
      { status: 404, headers: { ...corsHeaders, 'Content-Type': 'application/json' } }
    )
  }

  if (delete_comment && !isSameProviderIdentity(fullComment.client_type, fullComment.user_id, verifiedUser?.provider, moderator_id)) {
    const authorRole = await resolveEffectiveTargetRole(supabase, fullComment.client_type, fullComment.user_id, fullComment.user_role)
    if (!canModerate(moderatorRole, authorRole)) {
      return new Response(
        JSON.stringify({ error: 'Cannot delete a comment authored by a user with equal or higher role' }),
        { status: 403, headers: { ...corsHeaders, 'Content-Type': 'application/json' } }
      )
    }
  }

  const reports = JSON.parse(fullComment.reports || '[]')
  let reportIndex = -1

  if (reporter_id) {
    reportIndex = reports.findIndex((r: any) => String(r.reporter_id) === reporter_id)
  }

  if (reportIndex === -1) {
    // Fall back to first pending report
    reportIndex = reports.findIndex((r: any) => r.status === 'pending')
  }

  if (reportIndex === -1 && reports.length > 0) {
    reportIndex = 0
  }

  if (reportIndex !== -1) {
    // Update matched report
    reports[reportIndex] = {
      ...reports[reportIndex],
      status: resolution,
      reviewed_by: moderator_id,
      reviewed_at: new Date().toISOString(),
      review_notes: review_notes || ''
    }
  } else {
    // If no report found in array, add a report entry so status is recorded
    reports.push({
      reporter_id: reporter_id || 'manual',
      reason: 'moderation_action',
      status: resolution,
      reviewed_by: moderator_id,
      reviewed_at: new Date().toISOString(),
      review_notes: review_notes || ''
    })
    reportIndex = reports.length - 1
  }

  // If deleting comment or resolving, resolve all pending reports on this comment
  if (delete_comment) {
    for (let i = 0; i < reports.length; i++) {
      if (reports[i].status === 'pending') {
        reports[i].status = resolution
        reports[i].reviewed_by = moderator_id
        reports[i].reviewed_at = new Date().toISOString()
        reports[i].review_notes = review_notes || 'Resolved upon comment deletion'
      }
    }
  }

  // Check if all reports are resolved
  const allResolved = reports.every((r: any) => r.status !== 'pending')
  const newReportStatus = allResolved ? resolution : 'pending'

  // Update comment
  const updatePayload: any = {
    reports: JSON.stringify(reports),
    report_status: newReportStatus,
    moderated: true,
    moderated_at: new Date().toISOString(),
    moderated_by: moderator_id,
    moderation_reason: `Report ${resolution}: ${review_notes || 'No notes provided'}`,
    moderation_action: delete_comment ? 'mod_delete' : `resolve_report_${resolution}`
  }

  if (delete_comment) {
    updatePayload.deleted = true
    updatePayload.deleted_at = new Date().toISOString()
    updatePayload.deleted_by = moderator_id
  }

  const { data: updatedComment, error } = await supabase
    .from('comments')
    .update(updatePayload)
    .eq('id', comment_id)
    .select()
    .single()

  if (error) throw error

  // If report resolution deleted the comment, sync delete to Dantotsu - NON-BLOCKING
  if (delete_comment) {
    (async () => {
      try {
        const { data: mapping } = await supabase
          .from('dantotsu_id_mappings')
          .select('dantotsu_comment_id')
          .eq('commentum_id', comment_id)
          .maybeSingle()

        if (mapping?.dantotsu_comment_id) {
          const auth = await getDanModAuth(supabase)
          if (auth) {
            const success = await danDeleteComment({
              authToken: auth.authToken,
              danCommentId: mapping.dantotsu_comment_id,
            })
            console.log(`[DantotsuSync] Report resolve deleted comment ${comment_id} on Dantotsu (${mapping.dantotsu_comment_id}): ${success}`)
          }
        }
      } catch (err) {
        console.error('[DantotsuSync] Error syncing report delete to Dantotsu:', err)
      }
    })()
  }

  // Queue Discord notification for report resolution in background - NON-BLOCKING
  queueDiscordNotification({
    type: resolution === 'resolved' ? 'report_resolved' : 'report_dismissed',
    comment: {
      id: fullComment.id,
      username: fullComment.username,
      user_id: fullComment.user_id,
      content: fullComment.content,
      client_type: fullComment.client_type,
      media_id: fullComment.media_id,
      media_type: fullComment.media_type
    },
    moderator: {
      id: moderator_id,
      username: verifiedUser.username
    },
    media: {
      id: fullComment.media_id,
      title: fullComment.media_title,
      type: fullComment.media_type,
      year: fullComment.media_year,
      poster: fullComment.media_poster,
      client_type: fullComment.client_type
    },
    reason: review_notes || `Report ${resolution}`,
    reportReason: reports[reportIndex].reason
  })

  // FCM: Notify the comment author about report resolution
  queueFcmNotification({
    type: resolution === 'resolved' ? 'report_resolved' : 'report_dismissed',
    targetUserId: fullComment.user_id,
    targetClientType: fullComment.client_type || 'anilist',
    comment: {
      id: fullComment.id,
      username: fullComment.username,
      content: fullComment.content,
      client_type: fullComment.client_type,
      media_id: fullComment.media_id,
      media_type: fullComment.media_type,
      media_title: fullComment.media_title,
    },
    moderator: { id: moderator_id, username: verifiedUser.username, avatar: verifiedUser.avatar_url },
    media: {
      id: fullComment.media_id,
      title: fullComment.media_title,
      type: fullComment.media_type,
      client_type: fullComment.client_type,
    },
    reportReason: reports[reportIndex].reason,
  })

  return new Response(
    JSON.stringify({
      success: true,
      report: reports[reportIndex],
      commentId: comment_id,
      newReportStatus,
      moderator: {
        id: moderator_id,
        username: verifiedUser.username,
        role: getDisplayRole(moderatorRole)
      }
    }),
    { status: 200, headers: { ...corsHeaders, 'Content-Type': 'application/json' } }
  )
}

async function handleGetReportsQueue(supabase: any, params: any) {
  const { queueModeratorId, verifiedUser, moderatorRole } = params

  // Get reported comments
  const { data: comments, error } = await supabase
    .from('comments')
    .select('*')
    .eq('reported', true)
    .eq('report_status', 'pending')
    .order('created_at', { ascending: false })

  if (error) throw error

  // Collect all unique reporter IDs to batch-fetch their info
  const reporterIds = new Set<string>()
  for (const comment of comments) {
    const reports = JSON.parse(comment.reports || '[]')
    const pendingReports = reports.filter((r: any) => r.status === 'pending')
    for (const r of pendingReports) {
      if (r.reporter_id) reporterIds.add(r.reporter_id)
    }
  }

  // Batch fetch reporter info from commentum_users
  const reporterInfoMap: Record<string, { username: string; avatar: string | null }> = {}
  if (reporterIds.size > 0) {
    const { data: reporterUsers } = await supabase
      .from('commentum_users')
      .select('commentum_user_id, commentum_username, commentum_user_avatar')
      .in('commentum_user_id', Array.from(reporterIds))

    if (reporterUsers) {
      for (const ru of reporterUsers) {
        reporterInfoMap[ru.commentum_user_id] = {
          username: ru.commentum_username || ru.commentum_user_id,
          avatar: ru.commentum_user_avatar || null
        }
      }
    }
  }

  // Format reports
  const reportQueue = comments.map((comment: any) => {
    const reports = JSON.parse(comment.reports || '[]')
    const pendingReports = reports.filter((r: any) => r.status === 'pending').map((r: any) => ({
      ...r,
      reporter_username: reporterInfoMap[r.reporter_id]?.username || r.reporter_id,
      reporter_avatar: reporterInfoMap[r.reporter_id]?.avatar || null
    }))

    return {
      commentId: comment.id,
      content: comment.content,
      author: {
        id: comment.user_id,
        username: comment.username,
        avatar: comment.user_avatar,
        client_type: comment.client_type || 'anilist'
      },
      media: {
        id: comment.media_id,
        title: comment.media_title,
        type: comment.media_type,
        year: comment.media_year
      },
      createdAt: comment.created_at,
      reports: pendingReports,
      totalReports: comment.report_count,
      reportStatus: comment.report_status
    }
  })

  return new Response(
    JSON.stringify({
      reports: reportQueue,
      total: reportQueue.length,
      moderator: {
        id: queueModeratorId,
        username: verifiedUser.username,
        role: getDisplayRole(moderatorRole)
      }
    }),
    { status: 200, headers: { ...corsHeaders, 'Content-Type': 'application/json' } }
  )
}
