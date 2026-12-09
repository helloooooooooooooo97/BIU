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
import { tChannels } from './locales/index.ts'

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
    params.onNotice(tChannels('webhooks.rotatedNotice', { name: params.webhook.name }))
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
    params.onNotice(tChannels('webhooks.testedNotice', { name: params.webhook.name }))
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
    const emptyKey = type === 'account' ? 'manage.importEmptyMembers' : 'manage.importEmptyAgents'
    if (snapshot.ids.length === 0) {
      params.onNotice(tChannels(emptyKey, { name: view.name }))
      return
    }
    const res = await addChannelMembers(channelId, type, snapshot.ids)
    const skippedParts: string[] = []
    if (res.skippedExistingIds.length > 0) {
      skippedParts.push(
        tChannels(
          type === 'account' ? 'manage.importSkippedExistingMembers' : 'manage.importSkippedExistingAgents',
          { count: res.skippedExistingIds.length },
        ),
      )
    }
    if (res.skippedForbiddenIds.length > 0) {
      skippedParts.push(
        tChannels(
          type === 'agent' ? 'manage.importSkippedForeignAgents' : 'manage.importSkippedNonWsMembers',
          { count: res.skippedForbiddenIds.length },
        ),
      )
    }
    const note = skippedParts.join(tChannels('common.clauseSep'))
    if (res.addedIds.length > 0) {
      if (note) {
        params.onNotice(
          tChannels(
            type === 'account' ? 'manage.importAddedMembersWithNote' : 'manage.importAddedAgentsWithNote',
            { name: view.name, count: res.addedIds.length, note },
          ),
        )
      } else {
        params.onNotice(
          tChannels(type === 'account' ? 'manage.importAddedMembers' : 'manage.importAddedAgents', {
            name: view.name,
            count: res.addedIds.length,
          }),
        )
      }
    } else if (note) {
      params.onNotice(
        tChannels(type === 'account' ? 'manage.importNoNewMembers' : 'manage.importNoNewAgents', {
          name: view.name,
          note,
        }),
      )
    } else {
      params.onNotice(tChannels(emptyKey, { name: view.name }))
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
    params.onNotice(tChannels('manage.syncAgentNotice', { name: params.agentName }))
  } catch (err) {
    params.onError(errorMessage(err))
  } finally {
    params.onFinish()
  }
}
