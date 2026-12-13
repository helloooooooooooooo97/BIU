import { currentAccountId } from '@biu/host-runtime/data-paths'
import {
  recordBuiltinValues,
  type CollectionListQuery,
  type CollectionSpec,
  type DbRecord,
} from '@biu/type-file-system'
import type { CollabStore } from './store.ts'
import { toAccountAvatarUrl } from './avatar-url.ts'

export const WORKSPACE_MEMBERS_COLLECTION_PATH = '/workspace-members'

type MemberRow = {
  id: string
  name: string
  display_name: string
  avatar?: string
  email: string
  role: string
  member_kind: 'member' | 'external' | 'guest'
  created_at: number
  last_active_at?: number
  status?: 'online' | 'active' | 'expired'
}

const MEMBER_ROLE_RANK: Record<string, number> = {
  owner: 4,
  admin: 3,
  member: 2,
  viewer: 1,
}

export function canRemoveMember(actorId: string, actorRole: string, target: { id: string; role: string }): boolean {
  if (!actorId || actorId === target.id) return false
  if (actorRole !== 'owner' && actorRole !== 'admin') return false
  return (MEMBER_ROLE_RANK[actorRole] ?? 0) > (MEMBER_ROLE_RANK[target.role] ?? 0)
}

function asRecord(row: MemberRow, canRemove = false, workspaceId = ''): DbRecord {
  const lastActiveAt = row.last_active_at ?? row.created_at
  const nickname = row.display_name.trim() || row.name.trim() || row.email
  return {
    id: row.id,
    title: nickname,
    avatar: toAccountAvatarUrl(row.avatar ?? '', row.id, workspaceId),
    email: row.email,
    role: row.role,
    status: row.status ?? 'active',
    membershipKind: row.member_kind,
    lastActiveAt,
    joinedAt: row.created_at,
    canRemove,
    ...recordBuiltinValues({ createdAt: row.created_at, updatedAt: lastActiveAt }),
  }
}

export function workspaceMembersCollection(
  store: CollabStore,
  collaborativeWorkspace: (workspaceId: string) => boolean = () => true,
  exposeView = true,
  onMemberRemoved?: (info: { accountId: string; workspaceId: string; removedChannelIds: string[] }) => void,
): CollectionSpec {
  const rowsAsync = async () => {
    const workspaceId = await store.activeWorkspaceIdAsync()
    if (!workspaceId) return []
    const actorId = currentAccountId()
    const actorRole = actorId ? ((await store.memberRoleAsync(actorId, workspaceId)) ?? '') : ''
    const members = await store.currentMembersAsync()
    return members.map((row) => asRecord(row, canRemoveMember(actorId, actorRole, row), workspaceId))
  }
  const list = async (query?: CollectionListQuery) => {
    let items = await rowsAsync()
    if (query?.ids?.length) {
      const wanted = new Set(query.ids)
      items = items.filter((row) => wanted.has(row.id))
    }
    const q = query?.q?.trim().toLowerCase() ?? ''
    if (q) {
      items = items.filter((row) => `${row.title} ${row.email} ${row.role}`.toLowerCase().includes(q))
    }
    return items
  }
  const identityAsync = async () => {
    const actorId = currentAccountId()
    const workspaceId = await store.activeWorkspaceIdAsync()
    if (!actorId || !workspaceId) throw new Error('permission denied: UNAUTHENTICATED')
    return { actorId, workspaceId, collaborative: collaborativeWorkspace(workspaceId) }
  }
  return {
    id: 'workspace-members',
    path: WORKSPACE_MEMBERS_COLLECTION_PATH,
    label: '成员',
    ...(exposeView ? { view: {
      moduleId: 'workspace-members-db',
      route: '/db-workspace-members',
      title: '成员',
      inspector: true,
      blurb:
        '当前工作区成员目录。db_list 查看成员；Owner 可用 db_update 将 role 限定为 owner|admin|member|viewer；Owner/Admin 可用 db_create 邀请、db_delete 或 db_action action=delete 移除权限低于自己的成员。viewer 只能查看获准的数据，不能创建或编辑。修改标签等元数据不会改变角色。',
      order: 18,
      icon: 'users',
    } } : {}),
    records: { update: true, create: true, delete: true, allocateId: false },
    schema: {
      builtins: ['appearance'],
      columns: ['title', 'email', 'role', 'status', 'membershipKind', 'lastActiveAt', 'joinedAt'],
      fields: {
        title: { type: 'string', label: '空间昵称' },
        avatar: { type: 'string', label: '头像' },
        email: { type: 'string', label: '登录邮箱' },
        role: {
          type: 'select',
          label: '角色',
          enum: ['owner', 'admin', 'member', 'viewer'],
          enumLabels: { owner: '所有者', admin: '管理员', member: '成员', viewer: '访客' },
          writable: true,
        },
        status: {
          type: 'select',
          label: '状态',
          enum: ['online', 'active', 'expired'],
          enumLabels: { online: '在线', active: '正常', expired: '已过期' },
        },
        membershipKind: {
          type: 'select',
          label: '成员类型',
          enum: ['member', 'external', 'guest'],
          enumLabels: { member: '空间成员', external: '外部成员', guest: '临时访客' },
        },
        lastActiveAt: { type: 'datetime', label: '最近活跃', sortable: true },
        joinedAt: { type: 'datetime', label: '加入时间', sortable: true },
      },
    },
    actions: [
      {
        id: 'chat',
        label: '会话',
        description: '与该空间成员发起或打开 1v1 私聊窗口。',
        for: 'user',
        placement: ['row'],
        requiredAction: 'resource:read',
        run: (id) => ({ ok: true, targetAccountId: id }),
      },
      {
        id: 'invite',
        label: '邀请成员',
        description:
          '按登录邮箱把已注册账号加入当前工作区。path 固定用 /workspace-members/invite，args: { email: "member@example.com" }。',
        for: 'agent',
        placement: [],
        allowMissing: true,
        requiredAction: 'resource:create',
        parameters: {
          type: 'object',
          properties: { email: { type: 'string', description: '待加入成员的登录邮箱' } },
          required: ['email'],
        },
        run: async (_id, _record, args = {}) => {
          const { actorId, workspaceId, collaborative } = await identityAsync()
          if (!collaborative) throw new Error('本机空间不提供邮箱邀请，局域网访问者会自动出现在成员列表')
          return store.addMemberByEmailAsync(actorId, workspaceId, String(args.email ?? ''))
        },
      },
      {
        id: 'delete',
        label: '移除',
        for: 'both',
        placement: ['row', 'detail'],
        tone: 'danger',
        when: { canRemove: true },
        confirm: '确定将这位成员移出当前工作区？',
        requiredAction: 'resource:delete',
        description: '将成员移出当前工作区（仅空间所有者/管理员可移除权限低于自己的成员）。',
      },
    ],
    list,
    get: async (id) => (await rowsAsync()).find((row) => row.id === id) ?? null,
    create: async (records) => {
      const { actorId, workspaceId, collaborative } = await identityAsync()
      if (!collaborative) throw new Error('本机空间不提供邮箱邀请，局域网访问者会自动出现在成员列表')
      const created: DbRecord[] = []
      for (const record of records) {
        const email = String(record.email ?? '').trim()
        const members = await store.addMemberByEmailAsync(actorId, workspaceId, email)
        const member = members.find((row) => row.email === email.toLowerCase())
        if (!member) throw new Error('member was not created')
        created.push(asRecord(member))
      }
      return created
    },
    update: async (id, patch) => {
      const { actorId, workspaceId, collaborative } = await identityAsync()
      if (!collaborative) throw new Error('本机空间不能改成员角色')
      if (!('role' in patch)) {
        const current = (await rowsAsync()).find((row) => row.id === id)
        if (!current) throw new Error('member not found')
        return current
      }
      const role = String(patch.role ?? '')
      if (role !== 'owner' && role !== 'admin' && role !== 'member' && role !== 'viewer') {
        throw new Error('role must be owner, admin, member or viewer')
      }
      return asRecord(await store.updateMemberRoleAsync(actorId, workspaceId, id, role))
    },
    remove: async (query) => {
      const { actorId, workspaceId } = await identityAsync()
      const ids = query.ids ?? []
      for (const id of ids) {
        const removed = await store.removeMemberAsync(actorId, workspaceId, id)
        onMemberRemoved?.({
          accountId: id,
          workspaceId,
          removedChannelIds: removed.removedChannelIds,
        })
      }
      return ids
    },
  }
}
