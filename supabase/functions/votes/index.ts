import { serve } from 'https://deno.land/std@0.168.0/http/server.ts'
import { createClient } from 'https://esm.sh/@supabase/supabase-js@2.39.7/denonext/supabase-js.mjs'
import { queueDiscordNotification } from '../shared/discordNotifications.ts'
import { queueFcmNotification } from '../shared/fcmNotifications.ts'
import { getConfigs } from '../shared/configCache.ts'
import { checkRateLimits, rateLimitedResponse } from '../shared/rateLimit.ts'
import { getActiveRestriction, restrictionResponse } from '../shared/restrictions.ts'
import { verifyClientToken } from '../shared/clientAuth.ts'
import { extractAuthToken } from '../shared/auth.ts'
import {
  danAuthenticate,
  getDanModAuth,
  danVoteComment,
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
    const supabase = createClient(
      Deno.env.get('SUPABASE_URL')!,
      Deno.env.get('SUPABASE_SERVICE_ROLE_KEY')!
    )

    const reqBody = await req.json()
    const { comment_id, user_info, vote_type, client_type, token, access_token, anilist_token } = reqBody
    if (!comment_id || !vote_type) {
      return new Response(
        JSON.stringify({ error: 'comment_id and vote_type are required' }),
        { status: 400, headers: { ...corsHeaders, 'Content-Type': 'application/json' } }
      )
    }
    if (!Number.isInteger(comment_id) || comment_id <= 0) {
      return new Response(
        JSON.stringify({ error: 'comment_id must be a positive integer' }),
        { status: 400, headers: { ...corsHeaders, 'Content-Type': 'application/json' } }
      )
    }
    const authToken = extractAuthToken(req, reqBody)
    if (!authToken) {
      return new Response(
        JSON.stringify({ error: 'Authentication required: provide access_token (or Authorization Bearer token)' }),
        { status: 401, headers: { ...corsHeaders, 'Content-Type': 'application/json' } }
      )
    }

    // Validate vote_type
    if (!['upvote', 'downvote', 'remove'].includes(vote_type)) {
      return new Response(
        JSON.stringify({ error: 'vote_type must be upvote, downvote, or remove' }),
        { status: 400, headers: { ...corsHeaders, 'Content-Type': 'application/json' } }
      )
    }
    // Check if voting is enabled
    const { data: votingConfig } = await supabase
      .from('config')
      .select('value')
      .eq('key', 'voting_enabled')
      .single()
    if (votingConfig && JSON.parse(votingConfig.value) === false) {
      return new Response(
        JSON.stringify({ error: 'Voting system is disabled' }),
        { status: 503, headers: { ...corsHeaders, 'Content-Type': 'application/json' } }
      )
    }
    // Get comment first so client_type can fall back to comment.client_type
    const { data: comment, error: commentError } = await supabase
      .from('comments')
      .select('*')
      .eq('id', comment_id)
      .single()
    if (commentError || !comment) {
      return new Response(
        JSON.stringify({ error: 'Comment not found' }),
        { status: 404, headers: { ...corsHeaders, 'Content-Type': 'application/json' } }
      )
    }
    const resolvedClientType = client_type || user_info?.client_type || comment.client_type
    const verifiedUser = await verifyClientToken(resolvedClientType, authToken)
    if (!verifiedUser) {
      return new Response(
        JSON.stringify({ error: 'Invalid or expired access token' }),
        { status: 401, headers: { ...corsHeaders, 'Content-Type': 'application/json' } }
      )
    }
    if (user_info?.user_id && String(user_info.user_id) !== verifiedUser.provider_user_id) {
      return new Response(
        JSON.stringify({ error: 'user_info.user_id does not match authenticated OAuth user' }),
        { status: 403, headers: { ...corsHeaders, 'Content-Type': 'application/json' } }
      )
    }
    const user_id = verifiedUser.provider_user_id


    // Rate limit votes per user (per minute + per hour)
    {
      const cfg = await getConfigs(supabase, ['rate_limit_votes_per_minute', 'rate_limit_votes_per_hour'])
      const rl = await checkRateLimits(supabase, [
        { key: `vote:min:${user_id}`, limit: Number(cfg.rate_limit_votes_per_minute ?? 20), windowSec: 60 },
        { key: `vote:hr:${user_id}`, limit: Number(cfg.rate_limit_votes_per_hour ?? 100), windowSec: 3600 },
      ])
      if (!rl.allowed) {
        return rateLimitedResponse(`Too many votes. Try again in ${rl.retryAfter}s.`, rl.retryAfter, corsHeaders)
      }
    }
    // Banned / shadow banned / muted users cannot vote
    {
      const restriction = await getActiveRestriction(supabase, user_id, resolvedClientType)
      if (restriction) return restrictionResponse(restriction, corsHeaders)
    }

    if (comment.deleted) {
      return new Response(
        JSON.stringify({ error: 'Cannot vote on deleted comment' }),
        { status: 400, headers: { ...corsHeaders, 'Content-Type': 'application/json' } }
      )
    }


    // Parse current votes
    const userVotes = comment.user_votes ? JSON.parse(comment.user_votes) : {}
    const currentVote = userVotes[user_id]

    let newUpvotes = comment.upvotes
    let newDownvotes = comment.downvotes

    // Handle vote logic
    if (vote_type === 'upvote') {
      if (currentVote === 'upvote') {
        // Remove upvote
        delete userVotes[user_id]
        newUpvotes--
      } else if (currentVote === 'downvote') {
        // Change from downvote to upvote
        userVotes[user_id] = 'upvote'
        newDownvotes--
        newUpvotes++
      } else {
        // New upvote
        userVotes[user_id] = 'upvote'
        newUpvotes++
      }
    } else if (vote_type === 'downvote') {
      if (currentVote === 'downvote') {
        // Remove downvote
        delete userVotes[user_id]
        newDownvotes--
      } else if (currentVote === 'upvote') {
        // Change from upvote to downvote
        userVotes[user_id] = 'downvote'
        newUpvotes--
        newDownvotes++
      } else {
        // New downvote
        userVotes[user_id] = 'downvote'
        newDownvotes++
      }
    } else if (vote_type === 'remove') {
      // Remove vote
      if (currentVote === 'upvote') {
        newUpvotes--
      } else if (currentVote === 'downvote') {
        newDownvotes--
      }
      delete userVotes[user_id]
    }

    const newVoteScore = newUpvotes - newDownvotes

    // Update comment
    const { data: updatedComment, error: updateError } = await supabase
      .from('comments')
      .update({
        upvotes: newUpvotes,
        downvotes: newDownvotes,
        vote_score: newVoteScore,
        user_votes: JSON.stringify(userVotes)
      })
      .eq('id', comment_id)
      .select()
      .single()

    if (updateError) throw updateError

    // Get media information for Discord notification
    let mediaInfo = null
    if (comment.media_id && comment.client_type) {
      // Try to get media info from the media column if it exists
      if (comment.media) {
        try {
          mediaInfo = typeof comment.media === 'string' ? JSON.parse(comment.media) : comment.media
        } catch (e) {
          console.log('Could not parse media info from comment')
        }
      }
      
      // If no media info, create basic media info from available data
      if (!mediaInfo) {
        mediaInfo = {
          id: comment.media_id,
          type: comment.media_type,
          title: comment.media_title,
          year: comment.media_year,
          poster: comment.media_poster
        }
      }
    }

    // Determine vote action for notification
    let voteAction = null
    let voteTypeForNotification = null
    
    if (vote_type === 'remove') {
      if (currentVote) {
        voteAction = 'vote_removed'
        voteTypeForNotification = currentVote
      }
    } else {
      voteAction = 'vote_cast'
      voteTypeForNotification = vote_type
    }

    // Send Discord notification if vote action occurred
    if (voteAction && currentVote !== voteTypeForNotification) {
      const voterUsername = verifiedUser.username || user_id
      const voterAvatar = verifiedUser.avatar_url || user_info?.avatar || null

      const notificationData = {
        type: voteAction,
        comment: {
          id: comment.id,
          content: comment.content,
          user_id: comment.user_id,
          username: comment.username,
          client_type: comment.client_type,
          media_id: comment.media_id,
          media_type: comment.media_type,
          media_title: comment.media_title
        },
        user: {
          id: user_id,
          username: voterUsername,
          avatar: voterAvatar,
        },
        media: mediaInfo,
        voteType: voteTypeForNotification,
        voteScore: newVoteScore
      }

      // Queue Discord notification (non-blocking)
      queueDiscordNotification(notificationData)

      // Queue FCM Push Notification (non-blocking) - notify the comment author
      // Don't send if user is voting on their own comment
      if (comment.user_id !== user_id) {
        queueFcmNotification({
          type: voteAction === 'vote_removed' ? 'vote_removed' : 'vote_cast',
          targetUserId: comment.user_id,
          targetClientType: comment.client_type || 'anilist',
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
            id: user_id,
            username: voterUsername,
            avatar: voterAvatar,
          },
          media: mediaInfo,
          voteType: voteTypeForNotification as 'upvote' | 'downvote',
          voteScore: newVoteScore,
        })
      }
    }

    // Queue Dantotsu 2-way vote sync in background - NON-BLOCKING
    const danVotePromise = (async () => {
      try {
        const { data: mapping } = await supabase
          .from('dantotsu_id_mappings')
          .select('dantotsu_comment_id')
          .eq('commentum_id', comment_id)
          .maybeSingle()

        if (mapping?.dantotsu_comment_id) {
          const danToken = anilist_token || token
          let auth = danToken ? await danAuthenticate(danToken, supabase) : null
          if (!auth) auth = await getDanModAuth(supabase)
          if (auth) {
            const danVoteType = vote_type === 'upvote' ? 1 : vote_type === 'downvote' ? -1 : 0
            const success = await danVoteComment({
              authToken: auth.authToken,
              danCommentId: mapping.dantotsu_comment_id,
              voteType: danVoteType,
            })
            console.log(`[DantotsuSync] Voted on Dantotsu comment ${mapping.dantotsu_comment_id} (${vote_type}): ${success}`)
          }
        }
      } catch (err) {
        console.error('[DantotsuSync] Error syncing vote to Dantotsu:', err)
      }
    })()
    // @ts-ignore
    if (typeof EdgeRuntime !== 'undefined' && EdgeRuntime.waitUntil) {
      // @ts-ignore
      EdgeRuntime.waitUntil(danVotePromise)
    }

    return new Response(
    JSON.stringify({
      success: true,
      voteScore: newVoteScore,
      upvotes: newUpvotes,
      downvotes: newDownvotes,
      userVote: userVotes[user_id] || null
    }),
    { status: 200, headers: { ...corsHeaders, 'Content-Type': 'application/json' } }
  )

  } catch (error) {
    console.error('Voting API error:', error)
    return new Response(
      JSON.stringify({ error: 'Internal server error' }),
      { status: 500, headers: { ...corsHeaders, 'Content-Type': 'application/json' } }
    )
  }
})
