import type { Context } from 'cordis'
import type { LlmClient, LlmConfig, LlmMessage } from '@biu/host-llm'
import { runWithAccount } from '@biu/host-runtime/data-paths'
import { getLlmPort } from '@biu/host-runtime/ports'
import type {
  ChannelAccessMode,
  ChannelAgentContextMode,
  ChannelAttachment,
  ChannelMemberType,
  ChannelMention,
  ForumPostStatus,
  GroupChannelKind,
} from '../shared/channel-types.ts'
import { normalizeAgentContextMode, type ChannelLlmResolver } from './channel-types.ts'
import { IMMUTABLE_PRIVATE_CACHE_CONTROL, sendBinaryResponse } from '@biu/core-chat/binary-http'
import type { ChannelService } from './channels.ts'

export function createChannelLlmResolver(
  ctx: Context,
  resolveLlm: (sessionId?: string | null) => LlmConfig,
): ChannelLlmResolver {
  return (agentId, ownerAccountId, invokerAccountId) => {
    const readCfg = (accId: string) =>
      accId ? runWithAccount(accId, () => resolveLlm(agentId)) : resolveLlm(agentId)
    let cfg = readCfg(ownerAccountId)
    if (!cfg.apiKey && invokerAccountId && invokerAccountId !== ownerAccountId) {
      const invCfg = readCfg(invokerAccountId)
      if (invCfg.apiKey) cfg = invCfg
    }
    const llmService = getLlmPort(ctx)
    if (cfg.apiKey && llmService?.forConfig) {
      return llmService.forConfig<LlmConfig, LlmClient>(cfg)
    }
    return {
      chat: async (messages: LlmMessage[], _tools?: unknown[], _signal?: AbortSignal, options?: { onDelta?: (t: string) => unknown }) => {
        const last = [...messages].reverse().find((item) => item.role === 'user')?.content
        const preview = typeof last === 'string' ? last : ''
        const text = `未配置 API Key，本地回声：${preview}`
        await options?.onDelta?.(text)
        return { content: text, toolCalls: [] }
      },
    }
  }
}

function safeDecodePathParam(raw: string | undefined): string {
  const value = String(raw ?? '')
  try {
    return decodeURIComponent(value)
  } catch {
    return value
  }
}

/** Registers all `/api/channels/*` and public `/api/webhooks/channels/:token` HTTP endpoints. */
export function registerChannelHttpRoutes(ctx: Context, service: ChannelService) {
  const sendError = (route: { send: (status: number, body: unknown) => void }, error: unknown) => {
    const msg = error instanceof Error ? error.message : String(error)
    const status = msg.includes('unknown channel') || msg.includes('unknown run')
      ? 404
      : msg.includes('permission denied')
        ? 403
        : 400
    route.send(status, { error: msg })
  }

  ctx.http.route('GET', '/api/channels', async (route) => {
    try {
      route.send(200, { channels: await service.listChannelsAsync() })
    } catch (error) {
      sendError(route, error)
    }
  })

  ctx.http.route('POST', '/api/channels', async (route) => {
    try {
      const body = (await route.json()) as {
        name?: string
        topic?: string
        kind?: GroupChannelKind
        accessMode?: ChannelAccessMode
        forumTags?: string[]
        memberAccountIds?: string[]
        agentIds?: string[]
        agentContextMode?: ChannelAgentContextMode
      }
      route.send(
        200,
        await service.createChannelAsync({
          name: body?.name ?? '',
          topic: body?.topic,
          kind: body?.kind,
          accessMode: body?.accessMode,
          forumTags: body?.forumTags,
          memberAccountIds: body?.memberAccountIds,
          agentIds: body?.agentIds,
          agentContextMode: body?.agentContextMode,
        }),
      )
    } catch (error) {
      sendError(route, error)
    }
  })

  ctx.http.route('POST', '/api/channels/dm', async (route) => {
    try {
      const body = (await route.json()) as { targetAccountId?: string }
      route.send(200, await service.openOrCreateDmAsync(body?.targetAccountId ?? ''))
    } catch (error) {
      sendError(route, error)
    }
  })

  ctx.http.route('GET', '/api/channels/search', async (route) => {
    try {
      const q = String(route.query?.get('q') ?? '').trim()
      const channelId = String(route.query?.get('channelId') ?? '').trim() || undefined
      const senderId = String(route.query?.get('senderId') ?? '').trim() || undefined
      const limit = Number(route.query?.get('limit') ?? 20)
      route.send(200, {
        hits: await service.searchMessagesAsync({
          q,
          channelId,
          senderId,
          limit: Number.isFinite(limit) ? limit : 20,
        }),
      })
    } catch (error) {
      sendError(route, error)
    }
  })

  ctx.http.route('GET', '/api/channels/saved', async (route) => {
    try {
      route.send(200, { items: await service.listSavedMessagesAsync() })
    } catch (error) {
      sendError(route, error)
    }
  })

  ctx.http.route('GET', '/api/channels/:id', async (route) => {
    try {
      const limit = Number(route.query?.get('limit') ?? 100)
      route.send(200, await service.getChannelDetailAsync(route.params.id, Number.isFinite(limit) ? limit : 100))
    } catch (error) {
      sendError(route, error)
    }
  })

  ctx.http.route('PATCH', '/api/channels/:id', async (route) => {
    try {
      const body = (await route.json()) as {
        name?: string
        topic?: string
        accessMode?: ChannelAccessMode
        kind?: GroupChannelKind
        forumTags?: string[]
      }
      route.send(200, { channel: await service.updateChannelAsync(route.params.id, body ?? {}) })
    } catch (error) {
      sendError(route, error)
    }
  })

  ctx.http.route('POST', '/api/channels/:id/auto-name', async (route) => {
    try {
      const channel = await service.autoNameChannel(route.params.id)
      route.send(200, { channel })
    } catch (error) {
      sendError(route, error)
    }
  })

  ctx.http.route('DELETE', '/api/channels/:id', async (route) => {
    try {
      route.send(200, await service.deleteChannelAsync(route.params.id))
    } catch (error) {
      sendError(route, error)
    }
  })

  ctx.http.route('POST', '/api/channels/:id/members', async (route) => {
    try {
      const body = (await route.json()) as {
        memberType?: ChannelMemberType
        memberId?: string
        memberIds?: string[]
        contextMode?: ChannelAgentContextMode
      }
      const memberType: ChannelMemberType = body?.memberType === 'agent' ? 'agent' : 'account'
      if (Array.isArray(body?.memberIds)) {
        route.send(200, await service.addMembersAsync(route.params.id, memberType, body.memberIds, body?.contextMode))
        return
      }
      route.send(
        200,
        { members: await service.addMemberAsync(route.params.id, memberType, body?.memberId ?? '', body?.contextMode) },
      )
    } catch (error) {
      sendError(route, error)
    }
  })

  ctx.http.route('PATCH', '/api/channels/:id/members/agent/:agentId', async (route) => {
    try {
      const body = (await route.json()) as { contextMode?: ChannelAgentContextMode }
      route.send(
        200,
        {
          members: await service.updateAgentContextModeAsync(
            route.params.id,
            safeDecodePathParam(route.params.agentId),
            normalizeAgentContextMode(body?.contextMode),
          ),
        },
      )
    } catch (error) {
      sendError(route, error)
    }
  })

  ctx.http.route('POST', '/api/channels/:id/sync-to-agent', async (route) => {
    try {
      const body = (await route.json()) as { agentId?: string; messageId?: string }
      const result = await service.syncChannelToAgent(route.params.id, body?.agentId ?? '', body?.messageId)
      route.send(200, result)
    } catch (error) {
      sendError(route, error)
    }
  })

  ctx.http.route('DELETE', '/api/channels/:id/members/:type/:memberId', async (route) => {
    try {
      const memberType: ChannelMemberType = route.params.type === 'agent' ? 'agent' : 'account'
      route.send(
        200,
        { members: await service.removeMemberAsync(route.params.id, memberType, safeDecodePathParam(route.params.memberId)) },
      )
    } catch (error) {
      sendError(route, error)
    }
  })

  ctx.http.route('POST', '/api/channels/:id/read', async (route) => {
    try {
      const body = (await route.json().catch(() => ({}))) as { seq?: number }
      route.send(200, await service.markReadAsync(route.params.id, body?.seq))
    } catch (error) {
      sendError(route, error)
    }
  })

  ctx.http.route('PATCH', '/api/channels/:id/preferences', async (route) => {
    try {
      const body = (await route.json()) as { muted?: boolean; pinned?: boolean; hidden?: boolean }
      route.send(200, { channel: await service.updatePreferencesAsync(route.params.id, body ?? {}) })
    } catch (error) {
      sendError(route, error)
    }
  })

  ctx.http.route('POST', '/api/channels/:id/leave', async (route) => {
    try {
      route.send(200, await service.leaveChannelAsync(route.params.id))
    } catch (error) {
      sendError(route, error)
    }
  })

  ctx.http.route('POST', '/api/channels/:id/typing', async (route) => {
    try {
      route.send(200, await service.notifyTypingAsync(route.params.id))
    } catch (error) {
      sendError(route, error)
    }
  })

  ctx.http.route('GET', '/api/channels/:id/pins', async (route) => {
    try {
      route.send(200, { messages: await service.listPinnedMessagesAsync(route.params.id) })
    } catch (error) {
      sendError(route, error)
    }
  })

  ctx.http.route('POST', '/api/channels/:id/uploads', async (route) => {
    try {
      const name = String(route.query?.get('name') ?? '').trim() || 'attachment.bin'
      const mime = String(route.req?.headers?.['content-type'] ?? '')
      const data = await route.bytes()
      const attachment = await service.saveUpload(route.params.id, { name, mime, data })
      route.send(200, { attachment })
    } catch (error) {
      const msg = error instanceof Error ? error.message : String(error)
      if (msg === 'file too large') return route.send(413, { error: '文件过大（上限 25MB）' })
      sendError(route, error)
    }
  })

  ctx.http.route('GET', '/api/channels/:id/uploads/:fileId', async (route) => {
    try {
      const file = await service.readUpload(route.params.id, safeDecodePathParam(route.params.fileId))
      if (!file) return route.send(404, { error: 'unknown attachment' })
      const disposition =
        file.mime.startsWith('image/') || file.mime.startsWith('audio/') || file.mime.startsWith('video/')
          ? 'inline'
          : `attachment; filename*=UTF-8''${encodeURIComponent(file.name)}`
      await sendBinaryResponse(route, {
        data: file.data,
        contentType: file.mime,
        contentDisposition: disposition,
        cacheControl: IMMUTABLE_PRIVATE_CACHE_CONTROL,
      })
    } catch (error) {
      sendError(route, error)
    }
  })

  ctx.http.route('GET', '/api/channels/:id/messages', async (route) => {
    try {
      const limit = Number(route.query?.get('limit') ?? 100)
      const aroundMsgId = String(route.query?.get('aroundMsgId') ?? '').trim()
      if (aroundMsgId) {
        const page = await service.listMessagesAroundAsync(route.params.id, aroundMsgId, undefined, Number.isFinite(limit) ? limit : 60)
        return route.send(200, { messages: page.messages, hasMore: page.hasMore })
      }
      const beforeRaw = route.query?.get('beforeSeq')
      const beforeSeq = beforeRaw != null && beforeRaw !== '' && Number.isFinite(Number(beforeRaw)) ? Number(beforeRaw) : undefined
      const page = await service.listMessagesPageAsync(route.params.id, undefined, Number.isFinite(limit) ? limit : 100, beforeSeq)
      route.send(200, { messages: page.messages, hasMore: page.hasMore })
    } catch (error) {
      sendError(route, error)
    }
  })

  ctx.http.route('POST', '/api/channels/:id/messages', async (route) => {
    try {
      const body = (await route.json()) as {
        text?: string
        replyToId?: string
        threadRootId?: string
        mentions?: ChannelMention[]
        attachments?: ChannelAttachment[]
        postTitle?: string
        postTags?: string[]
        postStatus?: ForumPostStatus
      }
      route.send(
        200,
        await service.sendMessageAsync(route.params.id, {
          text: body?.text ?? '',
          replyToId: body?.replyToId,
          threadRootId: body?.threadRootId,
          mentions: body?.mentions,
          attachments: body?.attachments,
          postTitle: body?.postTitle,
          postTags: body?.postTags,
          postStatus: body?.postStatus,
        }),
      )
    } catch (error) {
      sendError(route, error)
    }
  })

  ctx.http.route('GET', '/api/channels/:id/threads/:rootMsgId', async (route) => {
    try {
      route.send(200, await service.getThreadAsync(route.params.id, route.params.rootMsgId))
    } catch (error) {
      sendError(route, error)
    }
  })

  ctx.http.route('POST', '/api/channels/:id/threads/:rootMsgId/follow', async (route) => {
    try {
      const body = (await route.json().catch(() => ({}))) as { follow?: boolean }
      route.send(200, await service.setThreadFollowAsync(route.params.id, route.params.rootMsgId, Boolean(body?.follow)))
    } catch (error) {
      sendError(route, error)
    }
  })

  ctx.http.route('POST', '/api/channels/:id/summarize', async (route) => {
    try {
      const body = (await route.json().catch(() => ({}))) as { unreadOnly?: boolean }
      const result = await service.summarizeChannel(route.params.id, { unreadOnly: Boolean(body?.unreadOnly) })
      route.send(200, result)
    } catch (error) {
      sendError(route, error)
    }
  })

  ctx.http.route('PATCH', '/api/channels/:id/messages/:msgId', async (route) => {
    try {
      const body = (await route.json()) as {
        text?: string
        postTitle?: string
        postTags?: string[]
        postStatus?: ForumPostStatus
      }
      const isForumPatch =
        body?.postTitle !== undefined || body?.postTags !== undefined || body?.postStatus !== undefined
      const message = isForumPatch
        ? await service.updateForumPostAsync(route.params.id, route.params.msgId, {
            ...(body?.text !== undefined ? { text: body.text } : {}),
            ...(body?.postTitle !== undefined ? { postTitle: body.postTitle } : {}),
            ...(body?.postTags !== undefined ? { postTags: body.postTags } : {}),
            ...(body?.postStatus !== undefined ? { postStatus: body.postStatus } : {}),
          })
        : await service.editMessageAsync(route.params.id, route.params.msgId, body?.text ?? '')
      route.send(200, { message })
    } catch (error) {
      sendError(route, error)
    }
  })

  ctx.http.route('DELETE', '/api/channels/:id/messages/:msgId', async (route) => {
    try {
      const message = await service.recallMessageAsync(route.params.id, route.params.msgId)
      route.send(200, { message })
    } catch (error) {
      sendError(route, error)
    }
  })

  ctx.http.route('POST', '/api/channels/:id/messages/:msgId/reactions', async (route) => {
    try {
      const body = (await route.json()) as { emoji?: string }
      route.send(200, await service.toggleReactionAsync(route.params.id, route.params.msgId, body?.emoji ?? ''))
    } catch (error) {
      sendError(route, error)
    }
  })

  ctx.http.route('POST', '/api/channels/:id/messages/:msgId/pin', async (route) => {
    try {
      route.send(200, { message: await service.togglePinMessageAsync(route.params.id, route.params.msgId) })
    } catch (error) {
      sendError(route, error)
    }
  })

  ctx.http.route('POST', '/api/channels/:id/messages/:msgId/save', async (route) => {
    try {
      route.send(200, await service.toggleSaveMessageAsync(route.params.id, route.params.msgId))
    } catch (error) {
      sendError(route, error)
    }
  })

  ctx.http.route('GET', '/api/channels/:id/runs/:runId', async (route) => {
    try {
      route.send(200, { run: await service.getRunDetailAsync(route.params.id, route.params.runId) })
    } catch (error) {
      sendError(route, error)
    }
  })

  ctx.http.route('POST', '/api/channels/:id/runs/:runId/cancel', async (route) => {
    try {
      route.send(200, await service.cancelRunAsync(route.params.id, route.params.runId))
    } catch (error) {
      sendError(route, error)
    }
  })

  // === Incoming Webhooks 管理（需登录） ===
  ctx.http.route('GET', '/api/channels/:id/webhooks', async (route) => {
    try {
      route.send(200, { webhooks: await service.listWebhooksAsync(route.params.id) })
    } catch (error) {
      sendError(route, error)
    }
  })

  ctx.http.route('POST', '/api/channels/:id/webhooks', async (route) => {
    try {
      const body = (await route.json()) as { name?: string; autoTriggerAgentId?: string }
      const webhook = await service.createWebhookAsync(route.params.id, {
        name: body?.name ?? '',
        autoTriggerAgentId: body?.autoTriggerAgentId,
      })
      route.send(200, { webhook })
    } catch (error) {
      sendError(route, error)
    }
  })

  ctx.http.route('PATCH', '/api/channels/:id/webhooks/:webhookId', async (route) => {
    try {
      const body = (await route.json()) as { name?: string; enabled?: boolean; autoTriggerAgentId?: string }
      const webhook = await service.updateWebhookAsync(route.params.id, route.params.webhookId, body ?? {})
      route.send(200, { webhook })
    } catch (error) {
      sendError(route, error)
    }
  })

  ctx.http.route('POST', '/api/channels/:id/webhooks/:webhookId/rotate', async (route) => {
    try {
      const webhook = await service.rotateWebhookTokenAsync(route.params.id, route.params.webhookId)
      route.send(200, { webhook })
    } catch (error) {
      sendError(route, error)
    }
  })

  ctx.http.route('POST', '/api/channels/:id/webhooks/:webhookId/test', async (route) => {
    try {
      route.send(200, await service.testWebhookAsync(route.params.id, route.params.webhookId))
    } catch (error) {
      sendError(route, error)
    }
  })

  ctx.http.route('DELETE', '/api/channels/:id/webhooks/:webhookId', async (route) => {
    try {
      route.send(200, await service.deleteWebhookAsync(route.params.id, route.params.webhookId))
    } catch (error) {
      sendError(route, error)
    }
  })

  // === 公开 Incoming Webhook 接收端（免登录，凭高熵密钥路由到对应频道） ===
  ctx.http.route(
    'POST',
    '/api/webhooks/channels/:token',
    async (route) => {
      try {
        const contentType = String(route.req?.headers?.['content-type'] ?? '').toLowerCase()
        let payload: {
          text?: unknown
          content?: unknown
          message?: unknown
          title?: unknown
          username?: unknown
          senderName?: unknown
          threadRootId?: unknown
          rawBody?: unknown
        }
        if (contentType.includes('text/plain') || contentType.includes('text/markdown')) {
          const buf = await route.bytes()
          payload = { text: buf.toString('utf8') }
        } else {
          const buf = await route.bytes()
          const rawText = buf.toString('utf8').trim()
          if (!rawText) {
            payload = {}
          } else {
            try {
              const parsed = JSON.parse(rawText) as Record<string, unknown>
              if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
                payload = {
                  text: parsed.text,
                  content: parsed.content,
                  message: parsed.message,
                  title: parsed.title,
                  username: parsed.username,
                  senderName: parsed.senderName,
                  threadRootId: parsed.threadRootId,
                  rawBody: parsed,
                }
              } else {
                payload = { text: rawText }
              }
            } catch {
              payload = { text: rawText }
            }
          }
        }
        const result = await service.receiveWebhookByTokenAsync(route.params.token, payload)
        route.send(200, result)
      } catch (error) {
        sendError(route, error)
      }
    },
    { scope: 'public' },
  )
}
