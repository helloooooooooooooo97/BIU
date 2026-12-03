import type { bindSessionView, SessionListItem } from '@biu/web-session-view'
import type {
  ChannelAccessMode,
  ChannelAgentContextMode,
  GroupChannelKind,
} from '../shared/channel-types.ts'
import {
  createChannel,
  deleteChannel,
  leaveChannel,
  setChannelThreadFollow,
  updateChannelPreferences,
} from './channel-store.ts'
import { resolveCollectionViewIds, type SavedCollectionViewOption } from './channel-view-import.ts'

const EMPTY_SESSIONS: SessionListItem[] = []

/**
 * Fallback reader for test stubs passed as a plain function without `.source`.
 * Real `bindSessionView(...)` hooks carry `.source` and are read reactively via `useSessionViewValue`.
 */
export function readSessionViewStubSessions(
  sessionViewHook?: ReturnType<typeof bindSessionView>,
): SessionListItem[] {
  if (typeof sessionViewHook !== 'function' || sessionViewHook.source) return EMPTY_SESSIONS
  const read = sessionViewHook as unknown as (
    sel: (s: { sessions: SessionListItem[] }) => SessionListItem[],
  ) => SessionListItem[]
  return read((s) => s.sessions) ?? EMPTY_SESSIONS
}

export type WorkspaceMemberRow = {
  id: string
  name: string
  email?: string
  avatar?: string
  status?: string
}

export async function hideChannelAction(channelId: string, onHidden: () => void): Promise<void> {
  try {
    await updateChannelPreferences(channelId, { hidden: true })
    onHidden()
  } catch {
    /* ignore */
  }
}

export async function leaveChannelAction(channelId: string, onLeft: () => void): Promise<void> {
  try {
    await leaveChannel(channelId)
    onLeft()
  } catch {
    /* ignore */
  }
}

export async function disbandChannelAction(
  targetId: string,
  callbacks: {
    onStart: () => void
    onSuccess: () => void
    onFinish: () => void
  },
): Promise<void> {
  callbacks.onStart()
  try {
    await deleteChannel(targetId)
    callbacks.onSuccess()
  } catch {
    /* ignore */
  } finally {
    callbacks.onFinish()
  }
}

export async function unfollowThreadAction(
  channelId: string,
  rootId: string,
  onUnfollowed: () => void,
): Promise<void> {
  try {
    await setChannelThreadFollow(channelId, rootId, false)
    onUnfollowed()
  } catch {
    /* ignore */
  }
}

export async function importCreateChannelViewAction(params: {
  type: 'account' | 'agent'
  view: SavedCollectionViewOption
  members: WorkspaceMemberRow[]
  myAccountId: string
  myAgentIds: string[]
  pickedMembers: string[]
  pickedAgents: string[]
  onStart: (key: string) => void
  onPickMembers: (newlyPicked: string[]) => void
  onPickAgents: (newlyPicked: string[]) => void
  onNotice: (message: string) => void
  onError: (message: string) => void
  onFinish: () => void
}): Promise<void> {
  const { type, view } = params
  params.onStart(`${type}:${view.id}`)
  try {
    const path = type === 'account' ? '/workspace-members' : '/agents'
    const snapshot = await resolveCollectionViewIds(path, view.id)
    if (type === 'account') {
      const selectable = new Set(params.members.map((m) => m.id))
      const matched = snapshot.ids.filter((id) => id !== params.myAccountId && selectable.has(id))
      const already = new Set(params.pickedMembers)
      const newlyPicked = matched.filter((id) => !already.has(id))
      if (newlyPicked.length > 0) {
        params.onPickMembers(newlyPicked)
        const existingCount = matched.length - newlyPicked.length
        params.onNotice(
          `已按成员视图「${view.name}」静态勾选 ${newlyPicked.length} 位成员${
            existingCount > 0 ? `（${existingCount} 位已勾选）` : ''
          }`,
        )
      } else if (matched.length > 0) {
        params.onNotice(`成员视图「${view.name}」中的 ${matched.length} 位成员已全部勾选`)
      } else {
        params.onNotice(`成员视图「${view.name}」当前暂无可勾选的其他空间成员`)
      }
    } else {
      const ownAgentIds = new Set(params.myAgentIds)
      const matched = snapshot.ids.filter((id) => ownAgentIds.has(id))
      const foreignCount = snapshot.ids.length - matched.length
      const already = new Set(params.pickedAgents)
      const newlyPicked = matched.filter((id) => !already.has(id))
      if (newlyPicked.length > 0) {
        params.onPickAgents(newlyPicked)
        const notes: string[] = []
        if (matched.length - newlyPicked.length > 0) notes.push(`${matched.length - newlyPicked.length} 个已勾选`)
        if (foreignCount > 0) notes.push(`${foreignCount} 个他人归属已忽略`)
        params.onNotice(
          `已按 Agent 视图「${view.name}」静态勾选 ${newlyPicked.length} 个 Agent${
            notes.length > 0 ? `（${notes.join('，')}）` : ''
          }`,
        )
      } else if (matched.length > 0) {
        params.onNotice(
          `Agent 视图「${view.name}」中归属你的 ${matched.length} 个 Agent 已全部勾选${
            foreignCount > 0 ? `（${foreignCount} 个他人归属已忽略）` : ''
          }`,
        )
      } else if (foreignCount > 0) {
        params.onNotice(`Agent 视图「${view.name}」中命中的 ${foreignCount} 个 Agent 均非本人归属，无法拉入`)
      } else {
        params.onNotice(`Agent 视图「${view.name}」当前暂无匹配的 Agent`)
      }
    }
  } catch (err) {
    params.onError(err instanceof Error ? err.message : String(err))
  } finally {
    params.onFinish()
  }
}

export async function submitCreateChannelAction(params: {
  name: string
  kind: GroupChannelKind
  accessMode: ChannelAccessMode
  memberAccountIds: string[]
  agentIds: string[]
  agentContextMode: ChannelAgentContextMode
  onStart: () => void
  onCreated: (channelId: string) => void
  onError: (message: string) => void
  onFinish: () => void
}): Promise<void> {
  params.onStart()
  try {
    const detail = await createChannel({
      name: params.name,
      kind: params.kind,
      accessMode: params.accessMode,
      memberAccountIds: params.memberAccountIds,
      agentIds: params.agentIds,
      ...(params.agentIds.length > 0 ? { agentContextMode: params.agentContextMode } : {}),
    })
    params.onCreated(detail.channel.id)
  } catch (err) {
    params.onError(err instanceof Error ? err.message : String(err))
  } finally {
    params.onFinish()
  }
}
