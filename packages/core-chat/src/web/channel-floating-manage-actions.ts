import { apiFetch } from '@biu/web-client/api-client'
import { getWorkspaceEndpoint } from '@biu/web-client/workspace-transport'
import type { bindSessionView, SessionListItem } from '@biu/web-session-view'
import type {
  ChannelAgentContextMode,
  ChannelWebhookView,
} from '../shared/channel-types.ts'
import {
  addChannelMember,
  addChannelMembers,
  createChannelWebhook,
  deleteChannelWebhook,
  removeChannelMember,
  rotateChannelWebhook,
  syncChannelToAgent,
  testChannelWebhook,
  updateChannelAgentContextMode,
  updateChannelWebhook,
} from './channel-store.ts'
import { resolveCollectionViewIds, type SavedCollectionViewOption } from './channel-view-import.ts'

export type WorkspaceMemberOption = {
  id: string
  name: string
  avatar?: string
}

const EMPTY_SESSIONS: SessionListItem[] = []

export function readFloatingStubSessions(
  sessionViewHook?: ReturnType<typeof bindSessionView>,
): SessionListItem[] {
  if (typeof sessionViewHook !== 'function' || sessionViewHook.source) return EMPTY_SESSIONS
  const read = sessionViewHook as unknown as (
    sel: (s: { sessions: SessionListItem[] }) => SessionListItem[],
  ) => SessionListItem[]
  return read((s) => s.sessions) ?? EMPTY_SESSIONS
}

export async function fetchWorkspaceMemberOptions(): Promise<WorkspaceMemberOption[]> {
  try {
    const params = new URLSearchParams({ path: '/workspace-members', limit: '200', columns: 'title,email,avatar' })
    const res = await apiFetch(`/api/db/list?${params.toString()}`)
    if (!res.ok) return []
    const body = (await res.json()) as { items?: unknown[] } | null
    const rows = Array.isArray(body?.items) ? (body.items as Array<Record<string, unknown>>) : []
    return rows
      .map((r) => ({
        id: String(r.id ?? '').trim(),
        name: String(r.title ?? r.email ?? r.id ?? '').trim(),
        avatar: typeof r.avatar === 'string' ? r.avatar.trim() : undefined,
      }))
      .filter((r) => r.id)
  } catch {
    return []
  }
}

export function resolveWebhookFullUrl(relUrl: string): string {
  if (!relUrl) return ''
  if (/^https?:\/\//i.test(relUrl)) return relUrl
  const origin =
    getWorkspaceEndpoint().origin ||
    (typeof window !== 'undefined' && window.location?.origin ? window.location.origin : '')
  return origin ? `${origin.replace(/\/+$/, '')}${relUrl}` : relUrl
}

function errorMessage(err: unknown): string {
  return err instanceof Error ? err.message : String(err)
}

export async function createWebhookAction(params: {
  channelId: string
  name: string
  autoTriggerAgentId: string
  onStart: () => void
  onCreated: (created: ChannelWebhookView) => void
  onError: (msg: string) => void
  onFinish: () => void
}): Promise<void> {
  params.onStart()
  try {
    const created = await createChannelWebhook(params.channelId, {
      name: params.name,
      ...(params.autoTriggerAgentId ? { autoTriggerAgentId: params.autoTriggerAgentId } : {}),
    })
    params.onCreated(created)
  } catch (err) {
    params.onError(errorMessage(err))
  } finally {
    params.onFinish()
  }
}

export async function toggleWebhookEnabledAction(params: {
  channelId: string
  webhook: ChannelWebhookView
  onStart: () => void
  onUpdated: (updated: ChannelWebhookView) => void
  onError: (msg: string) => void
  onFinish: () => void
}): Promise<void> {
  params.onStart()
  try {
    const updated = await updateChannelWebhook(params.channelId, params.webhook.id, {
      enabled: !params.webhook.enabled,
    })
    params.onUpdated(updated)
  } catch (err) {
    params.onError(errorMessage(err))
  } finally {
    params.onFinish()
  }
}

export async function updateWebhookAgentAction(params: {
  channelId: string
  webhook: ChannelWebhookView
  agentId: string
  onStart: () => void
  onUpdated: (updated: ChannelWebhookView) => void
  onError: (msg: string) => void
  onFinish: () => void
}): Promise<void> {
  params.onStart()
  try {
    const updated = await updateChannelWebhook(params.channelId, params.webhook.id, {
      autoTriggerAgentId: params.agentId,
    })
    params.onUpdated(updated)
  } catch (err) {
    params.onError(errorMessage(err))
  } finally {
    params.onFinish()
  }
}

export async function rotateWebhookAction(params: {
  channelId: string
  webhook: ChannelWebhookView
  onStart: () => void
  onUpdated: (updated: ChannelWebhookView) => void
  onNotice: (msg: string) => void
  onError: (msg: string) => void
  onFinish: () => void
}): Promise<void> {
  params.onStart()
  try {
    const updated = await rotateChannelWebhook(params.channelId, params.webhook.id)
    params.onUpdated(updated)
    params.onNotice(`已重置「${params.webhook.name}」的 Webhook 密钥，旧链接已失效。`)
  } catch (err) {
    params.onError(errorMessage(err))
  } finally {
    params.onFinish()
  }
}

export async function testWebhookAction(params: {
  channelId: string
  webhook: ChannelWebhookView
  onStart: () => void
  onNotice: (msg: string) => void
  onError: (msg: string) => void
  onFinish: () => void
}): Promise<void> {
  params.onStart()
  try {
    await testChannelWebhook(params.channelId, params.webhook.id)
    params.onNotice(`已通过「${params.webhook.name}」发送一条测试消息到当前频道。`)
  } catch (err) {
    params.onError(errorMessage(err))
  } finally {
    params.onFinish()
  }
}

export async function deleteWebhookAction(params: {
  channelId: string
  webhook: ChannelWebhookView
  onStart: () => void
  onDeleted: (webhookId: string) => void
  onError: (msg: string) => void
  onFinish: () => void
}): Promise<void> {
  params.onStart()
  try {
    await deleteChannelWebhook(params.channelId, params.webhook.id)
    params.onDeleted(params.webhook.id)
  } catch (err) {
    params.onError(errorMessage(err))
  } finally {
    params.onFinish()
  }
}

export async function addMemberAction(
  channelId: string,
  type: 'account' | 'agent',
  id: string,
  onError: (msg: string) => void,
): Promise<void> {
  try {
    await addChannelMember(channelId, type, id)
  } catch (err) {
    onError(errorMessage(err))
  }
}

export async function removeMemberAction(
  channelId: string,
  type: 'account' | 'agent',
  id: string,
  onError: (msg: string) => void,
): Promise<void> {
  try {
    await removeChannelMember(channelId, type, id)
  } catch (err) {
    onError(errorMessage(err))
  }
}

export async function importManageViewAction(params: {
  channelId: string
  type: 'account' | 'agent'
  view: SavedCollectionViewOption
  onStart: (key: string) => void
  onNotice: (msg: string) => void
  onError: (msg: string) => void
  onFinish: () => void
}): Promise<void> {
  const { channelId, type, view } = params
  params.onStart(`${type}:${view.id}`)
  try {
    const path = type === 'account' ? '/workspace-members' : '/agents'
    const snapshot = await resolveCollectionViewIds(path, view.id)
    const kindLabel = type === 'account' ? '成员' : 'Agent'
    const unit = type === 'account' ? '位成员' : '个 Agent'
    if (snapshot.ids.length === 0) {
      params.onNotice(`${kindLabel}视图「${view.name}」当前暂无匹配${kindLabel}`)
      return
    }
    const res = await addChannelMembers(channelId, type, snapshot.ids)
    const skippedParts: string[] = []
    if (res.skippedExistingIds.length > 0) {
      skippedParts.push(`${res.skippedExistingIds.length} ${unit}已在群内`)
    }
    if (res.skippedForbiddenIds.length > 0) {
      skippedParts.push(
        type === 'agent'
          ? `${res.skippedForbiddenIds.length} 个他人归属已跳过`
          : `${res.skippedForbiddenIds.length} 位非本空间成员已跳过`,
      )
    }
    if (res.addedIds.length > 0) {
      params.onNotice(
        `已从${kindLabel}视图「${view.name}」静态导入 ${res.addedIds.length} ${unit}${
          skippedParts.length > 0 ? `（${skippedParts.join('，')}）` : ''
        }`,
      )
    } else if (skippedParts.length > 0) {
      params.onNotice(`${kindLabel}视图「${view.name}」无新增可导入项（${skippedParts.join('，')}）`)
    } else {
      params.onNotice(`${kindLabel}视图「${view.name}」当前暂无匹配${kindLabel}`)
    }
  } catch (err) {
    params.onError(errorMessage(err))
  } finally {
    params.onFinish()
  }
}

export async function toggleAgentContextModeAction(params: {
  channelId: string
  agentId: string
  current?: ChannelAgentContextMode
  onStart: () => void
  onError: (msg: string) => void
  onFinish: () => void
}): Promise<void> {
  params.onStart()
  try {
    const next: ChannelAgentContextMode = params.current === 'isolated' ? 'summary' : 'isolated'
    await updateChannelAgentContextMode(params.channelId, params.agentId, next)
  } catch (err) {
    params.onError(errorMessage(err))
  } finally {
    params.onFinish()
  }
}

export async function syncAgentAction(params: {
  channelId: string
  agentId: string
  agentName: string
  onStart: () => void
  onNotice: (msg: string) => void
  onError: (msg: string) => void
  onFinish: () => void
}): Promise<void> {
  params.onStart()
  try {
    await syncChannelToAgent(params.channelId, params.agentId)
    params.onNotice(`已将近期聊天结论同步到「${params.agentName}」的 1v1 主工作台。`)
  } catch (err) {
    params.onError(errorMessage(err))
  } finally {
    params.onFinish()
  }
}
