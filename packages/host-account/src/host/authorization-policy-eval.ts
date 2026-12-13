import {
  collectionScanKey,
  memberAccessRole,
  minRole,
  normalizeStoredAccessMode,
  PERSONAL_ONLY_COLLECTIONS,
  ROLE_RANK,
  roleCoversAction,
  type Action,
  type Actor,
  type CollectionScan,
  type Decision,
  type EffectiveRoleResult,
  type MembershipPair,
  type PolicyRow,
  type RecordResourceRef,
  type ResourceRef,
  type ResourceRole,
  type RoleChainEntry,
  type WorkspaceRole,
} from './authorization-types.ts'

export type PolicyLookup = (resource: RecordResourceRef) => PolicyRow | undefined

export type PolicyEvalDeps = {
  getPolicy: PolicyLookup
  getDirectRole: (
    accountId: string,
    resource: RecordResourceRef,
  ) => { effectiveRole: ResourceRole; source: 'direct-grant' | 'member-view-grant' | 'channel-grant' } | null
  getMembershipPair: (accountId: string, workspaceId: string) => MembershipPair
  getScan: (workspaceId: string, collection: string, accountId: string) => CollectionScan | undefined
  agentShareCap?: (workspaceId: string) => 'viewer' | 'editor'
}

export function computeEffectiveAccessMode(
  resource: RecordResourceRef,
  getPolicy: PolicyLookup,
  visited = new Set<string>(),
  depth = 0,
): 'members' | 'private' {
  const key = `${resource.workspaceId}\t${resource.collection}\t${resource.recordId}`
  if (visited.has(key) || depth > 64) return 'private'
  visited.add(key)
  const policy = getPolicy(resource)
  if (!policy) return 'private'
  const mode = normalizeStoredAccessMode(policy.access_mode)
  if (mode === 'members') return 'members'
  if (mode === 'inherit' && policy.parent_record_id) {
    return computeEffectiveAccessMode(
      {
        type: 'record',
        workspaceId: resource.workspaceId,
        collection: policy.parent_collection || resource.collection,
        recordId: policy.parent_record_id,
      },
      getPolicy,
      visited,
      depth + 1,
    )
  }
  return 'private'
}

export function computeInheritanceInfo(
  resource: RecordResourceRef,
  getPolicy: PolicyLookup,
): {
  mode: 'inherit' | 'custom'
  hasParent: boolean
  parent: { collection: string; recordId: string } | null
  ancestors: Array<{ collection: string; recordId: string }>
} {
  const first = getPolicy(resource)
  const hasParent = Boolean(first?.parent_record_id)
  const parent = hasParent
    ? {
        collection: first!.parent_collection || resource.collection,
        recordId: first!.parent_record_id,
      }
    : null
  const mode: 'inherit' | 'custom' = first?.access_mode === 'inherit' && hasParent ? 'inherit' : 'custom'
  if (mode !== 'inherit' || !parent) return { mode, hasParent, parent, ancestors: [] }
  const ancestors: Array<{ collection: string; recordId: string }> = []
  const visited = new Set<string>([`${resource.workspaceId}\t${resource.collection}\t${resource.recordId}`])
  let cursor: RecordResourceRef | null = {
    type: 'record',
    workspaceId: resource.workspaceId,
    collection: parent.collection,
    recordId: parent.recordId,
  }
  let depth = 0
  while (cursor && depth < 64) {
    const key = `${cursor.workspaceId}\t${cursor.collection}\t${cursor.recordId}`
    if (visited.has(key)) break
    visited.add(key)
    ancestors.unshift({ collection: cursor.collection, recordId: cursor.recordId })
    const policy = getPolicy(cursor)
    if (policy?.access_mode === 'inherit' && policy.parent_record_id) {
      cursor = {
        type: 'record',
        workspaceId: cursor.workspaceId,
        collection: policy.parent_collection || cursor.collection,
        recordId: policy.parent_record_id,
      }
    } else {
      cursor = null
    }
    depth += 1
  }
  return { mode, hasParent, parent, ancestors }
}

export function resolveLocalPolicyRole(
  accountId: string,
  resource: RecordResourceRef,
  policy: PolicyRow | null | undefined,
  deps: Pick<PolicyEvalDeps, 'getDirectRole' | 'getMembershipPair'>,
): {
  role: ResourceRole
  source: 'ownership' | 'direct-grant' | 'member-view-grant' | 'channel-grant' | 'workspace-default'
  detail: string
} | null {
  if (!policy) return null
  if (policy.owner_account_id === accountId) {
    return { role: 'owner', source: 'ownership', detail: '你是创建者' }
  }
  const direct = deps.getDirectRole(accountId, resource)
  let workspaceBaseline: { role: ResourceRole; source: 'workspace-default'; detail: string } | null = null
  const memberPair = deps.getMembershipPair(accountId, resource.workspaceId)
  if (policy.access_mode === 'members' && memberPair.kind === 'member') {
    const wsRole: WorkspaceRole | null = memberPair.role
    if (wsRole === 'owner' || wsRole === 'admin') {
      workspaceBaseline = { role: 'manager', source: 'workspace-default', detail: '空间管理员默认可管理' }
    } else {
      const role = memberAccessRole(policy, wsRole)
      const detail = role === 'viewer' ? '空间全员默认可查看' : '空间全员默认可编辑'
      workspaceBaseline = { role, source: 'workspace-default', detail }
    }
  }
  if (direct && (!workspaceBaseline || ROLE_RANK[direct.effectiveRole] >= ROLE_RANK[workspaceBaseline.role])) {
    const detail =
      direct.source === 'member-view-grant'
        ? '通过锁定成员视图（动态组）授权'
        : direct.source === 'channel-grant'
          ? '通过聊天组（动态组）授权'
          : direct.source === 'direct-grant'
            ? '直接授权给你'
            : '按空间角色授权'
    return { role: direct.effectiveRole, source: direct.source, detail }
  }
  return workspaceBaseline
}

export function collectRoleChain(
  accountId: string,
  resource: RecordResourceRef,
  deps: Pick<PolicyEvalDeps, 'getPolicy' | 'getDirectRole' | 'getMembershipPair'>,
  visited: Set<string>,
  depth: number,
  top: boolean,
): RoleChainEntry[] {
  const key = `${resource.workspaceId}\t${resource.collection}\t${resource.recordId}`
  if (visited.has(key) || depth > 64) return []
  visited.add(key)
  const title = top ? '这条内容' : '上一级内容'
  const base = { id: key, collection: resource.collection, recordId: resource.recordId, title }
  const policy = deps.getPolicy(resource)
  const local = resolveLocalPolicyRole(accountId, resource, policy, deps)
  const parent =
    policy?.access_mode === 'inherit' && policy.parent_record_id
      ? collectRoleChain(
          accountId,
          {
            type: 'record',
            workspaceId: resource.workspaceId,
            collection: policy.parent_collection || resource.collection,
            recordId: policy.parent_record_id,
          },
          deps,
          visited,
          depth + 1,
          false,
        )
      : []
  const inheritedRole = parent.length ? parent[parent.length - 1]!.role : null
  if (local && (!inheritedRole || ROLE_RANK[local.role] >= ROLE_RANK[inheritedRole])) {
    return [{ ...base, detail: local.detail, role: local.role, source: local.source }]
  }
  if (inheritedRole) {
    return [{ ...base, detail: '继承上级权限', role: inheritedRole, source: 'inherited' }, ...parent]
  }
  return []
}

export function computeEffectiveRole(
  accountId: string,
  resource: RecordResourceRef,
  deps: PolicyEvalDeps,
  visited: Set<string>,
  depth: number,
): EffectiveRoleResult {
  const key = `${resource.workspaceId}\t${resource.collection}\t${resource.recordId}`
  if (visited.has(key) || depth > 64) return { allowed: false, reason: 'RELATION_CYCLE' }
  const scan = deps.getScan(resource.workspaceId, resource.collection, accountId)
  if (scan?.effectiveRoleCache.has(resource.recordId)) {
    return scan.effectiveRoleCache.get(resource.recordId) ?? null
  }
  visited.add(key)

  const policy = deps.getPolicy(resource)
  const local = resolveLocalPolicyRole(accountId, resource, policy, deps)
  if (local && (local.source === 'ownership' || !policy)) {
    const result: EffectiveRoleResult = { effectiveRole: local.role, source: local.source }
    scan?.effectiveRoleCache.set(resource.recordId, result)
    return result
  }
  const candidates: Array<Omit<Extract<Decision, { allowed: true }>, 'allowed'>> = []
  if (local) candidates.push({ effectiveRole: local.role, source: local.source })
  const shouldInherit = Boolean(policy && policy.parent_record_id && policy.access_mode === 'inherit')
  if (shouldInherit && policy) {
    const parentRef: RecordResourceRef = {
      type: 'record',
      workspaceId: resource.workspaceId,
      collection: policy.parent_collection || resource.collection,
      recordId: policy.parent_record_id,
    }
    const inherited = computeEffectiveRole(accountId, parentRef, deps, visited, depth + 1)
    if (inherited && 'reason' in inherited) return inherited
    if (inherited) candidates.push({ effectiveRole: inherited.effectiveRole, source: 'inherited' })
  }
  const result: EffectiveRoleResult = candidates.length
    ? (candidates.sort((a, b) => ROLE_RANK[b.effectiveRole] - ROLE_RANK[a.effectiveRole])[0] ?? null)
    : null
  scan?.effectiveRoleCache.set(resource.recordId, result)
  return result
}

export function evaluateAccountAuthorization(
  actor: Extract<Actor, { type: 'account' }>,
  action: Action,
  resource: ResourceRef,
  deps: PolicyEvalDeps,
): Decision {
  const memberRow = deps.getMembershipPair(actor.accountId, resource.workspaceId)
  const membership = memberRow.role
  if (!membership) return { allowed: false, reason: 'NOT_A_MEMBER' }
  const memberKind = memberRow.kind

  if (resource.type === 'workspace') {
    const allowed =
      membership === 'owner' ||
      (membership === 'admin' && action !== 'workspace:delete')
    return allowed
      ? { allowed: true, effectiveRole: membership === 'owner' ? 'owner' : 'manager', source: 'workspace-default' }
      : { allowed: false, reason: 'INSUFFICIENT_PERMISSION' }
  }

  if (resource.type === 'collection') {
    if (resource.collection === '/workspace-members') {
      const effectiveRole: ResourceRole =
        membership === 'owner' ? 'owner' : membership === 'admin' ? 'manager' : 'viewer'
      return roleCoversAction(effectiveRole, action)
        ? { allowed: true, effectiveRole, source: 'workspace-default' }
        : { allowed: false, reason: 'INSUFFICIENT_PERMISSION' }
    }
    const managing =
      action === 'resource:share' ||
      action === 'resource:manage-permissions' ||
      action === 'resource:delete'
    if (managing && membership !== 'owner' && membership !== 'admin') {
      return { allowed: false, reason: 'INSUFFICIENT_PERMISSION' }
    }
    const effectiveRole: ResourceRole =
      membership === 'owner' || membership === 'admin'
        ? 'manager'
        : membership === 'viewer' || memberKind === 'external' || memberKind === 'guest'
          ? 'viewer'
          : 'editor'
    return roleCoversAction(effectiveRole, action)
      ? { allowed: true, effectiveRole, source: 'workspace-default' }
      : { allowed: false, reason: 'INSUFFICIENT_PERMISSION' }
  }

  if (resource.collection === '/workspace-members') {
    const effectiveRole: ResourceRole =
      membership === 'owner' ? 'owner' : membership === 'admin' ? 'manager' : 'viewer'
    return roleCoversAction(effectiveRole, action)
      ? { allowed: true, effectiveRole, source: 'workspace-default' }
      : { allowed: false, reason: 'INSUFFICIENT_PERMISSION' }
  }

  if (resource.collection === '/channels') {
    if (action === 'resource:share' || action === 'resource:manage-permissions' || action === 'resource:delete') {
      return { allowed: false, reason: 'INSUFFICIENT_PERMISSION' }
    }
    // 频道级可见性与成员校验已由 ChannelService 严格按 workspace_id + channel_members 隔离
    const effectiveRole: ResourceRole =
      membership === 'owner' || membership === 'admin'
        ? 'manager'
        : membership === 'viewer' || memberKind === 'guest'
          ? 'viewer'
          : 'editor'
    return roleCoversAction(effectiveRole, action)
      ? { allowed: true, effectiveRole, source: 'workspace-default' }
      : { allowed: false, reason: 'INSUFFICIENT_PERMISSION' }
  }

  if (PERSONAL_ONLY_COLLECTIONS.has(resource.collection)) {
    if (action === 'resource:share' || action === 'resource:manage-permissions') {
      return { allowed: false, reason: 'INSUFFICIENT_PERMISSION' }
    }
    const policy = deps.getPolicy(resource)
    if (policy) {
      if (policy.owner_account_id !== actor.accountId) {
        return { allowed: false, reason: 'PRIVATE_RESOURCE' }
      }
      return { allowed: true, effectiveRole: 'owner', source: 'ownership' }
    }
    if (resource.collection === '/notices') {
      const recAccountId = typeof resource.record?.accountId === 'string' ? resource.record.accountId.trim() : ''
      if (!recAccountId || recAccountId === actor.accountId) {
        return { allowed: true, effectiveRole: 'owner', source: 'ownership' }
      }
    }
    return { allowed: false, reason: 'PRIVATE_RESOURCE' }
  }

  const resolved = computeEffectiveRole(actor.accountId, resource, deps, new Set(), 0)
  if (resolved && 'reason' in resolved) return resolved
  if (!resolved) return { allowed: false, reason: 'PRIVATE_RESOURCE' }
  const guestExplicitEditor =
    memberKind === 'guest' &&
    resource.collection !== '/agents' &&
    resolved.source === 'direct-grant' &&
    resolved.effectiveRole === 'editor'
  let cappedRole: ResourceRole = guestExplicitEditor
    ? 'editor'
    : membership === 'viewer' || memberKind === 'guest'
      ? 'viewer'
      : resolved.effectiveRole
  // /agents 仅支持可查看（看记录+Fork）与可编辑（改名/改配置，不可对话）；非创建者绝不允许 manager，不能替他人代理发消息执行
  if (resource.collection === '/agents' && resolved.source !== 'ownership') {
    const cap: ResourceRole = deps.agentShareCap ? deps.agentShareCap(resource.workspaceId) : 'editor'
    cappedRole = minRole([cappedRole, cap]) ?? 'viewer'
  }
  const effective = { effectiveRole: cappedRole, source: resolved.source }
  if (!roleCoversAction(effective.effectiveRole, action)) {
    return { allowed: false, reason: 'INSUFFICIENT_PERMISSION' }
  }
  return { allowed: true, ...effective }
}

export function findCollectionScan(
  scans: Map<string, CollectionScan>,
  workspaceId: string,
  collection: string,
): CollectionScan | undefined {
  for (const scan of scans.values()) {
    if (scan.workspaceId === workspaceId && scan.collection === collection) {
      if (scan.hydrated === false) scan.hydrate?.()
      return scan
    }
  }
  return undefined
}

export function lookupScan(
  scans: Map<string, CollectionScan>,
  workspaceId: string,
  collection: string,
  accountId: string,
): CollectionScan | undefined {
  const scan = scans.get(collectionScanKey(workspaceId, collection, accountId))
  if (scan && scan.hydrated === false) scan.hydrate?.()
  return scan
}

export type PolicyLookupAsync = (resource: RecordResourceRef) => Promise<PolicyRow | undefined>

export type PolicyEvalDepsAsync = {
  getPolicyAsync: PolicyLookupAsync
  getDirectRoleAsync: (
    accountId: string,
    resource: RecordResourceRef,
  ) => Promise<{ effectiveRole: ResourceRole; source: 'direct-grant' | 'member-view-grant' | 'channel-grant' } | null>
  getMembershipPairAsync: (accountId: string, workspaceId: string) => Promise<MembershipPair>
  getScanIfHydrated: (workspaceId: string, collection: string, accountId: string) => CollectionScan | undefined
  agentShareCapAsync?: (workspaceId: string) => Promise<'viewer' | 'editor'>
}

export async function computeEffectiveAccessModeAsync(
  resource: RecordResourceRef,
  getPolicyAsync: PolicyLookupAsync,
  visited = new Set<string>(),
  depth = 0,
): Promise<'members' | 'private'> {
  const key = `${resource.workspaceId}\t${resource.collection}\t${resource.recordId}`
  if (visited.has(key) || depth > 64) return 'private'
  visited.add(key)
  const policy = await getPolicyAsync(resource)
  if (!policy) return 'private'
  const mode = normalizeStoredAccessMode(policy.access_mode)
  if (mode === 'members') return 'members'
  if (mode === 'inherit' && policy.parent_record_id) {
    return computeEffectiveAccessModeAsync(
      {
        type: 'record',
        workspaceId: resource.workspaceId,
        collection: policy.parent_collection || resource.collection,
        recordId: policy.parent_record_id,
      },
      getPolicyAsync,
      visited,
      depth + 1,
    )
  }
  return 'private'
}

export async function computeInheritanceInfoAsync(
  resource: RecordResourceRef,
  getPolicyAsync: PolicyLookupAsync,
): Promise<{
  mode: 'inherit' | 'custom'
  hasParent: boolean
  parent: { collection: string; recordId: string } | null
  ancestors: Array<{ collection: string; recordId: string }>
}> {
  const first = await getPolicyAsync(resource)
  const hasParent = Boolean(first?.parent_record_id)
  const parent = hasParent
    ? {
        collection: first!.parent_collection || resource.collection,
        recordId: first!.parent_record_id,
      }
    : null
  const mode: 'inherit' | 'custom' = first?.access_mode === 'inherit' && hasParent ? 'inherit' : 'custom'
  if (mode !== 'inherit' || !parent) return { mode, hasParent, parent, ancestors: [] }
  const ancestors: Array<{ collection: string; recordId: string }> = []
  const visited = new Set<string>([`${resource.workspaceId}\t${resource.collection}\t${resource.recordId}`])
  let cursor: RecordResourceRef | null = {
    type: 'record',
    workspaceId: resource.workspaceId,
    collection: parent.collection,
    recordId: parent.recordId,
  }
  let depth = 0
  while (cursor && depth < 64) {
    const key = `${cursor.workspaceId}\t${cursor.collection}\t${cursor.recordId}`
    if (visited.has(key)) break
    visited.add(key)
    ancestors.unshift({ collection: cursor.collection, recordId: cursor.recordId })
    const policy = await getPolicyAsync(cursor)
    if (policy?.access_mode === 'inherit' && policy.parent_record_id) {
      cursor = {
        type: 'record',
        workspaceId: cursor.workspaceId,
        collection: policy.parent_collection || cursor.collection,
        recordId: policy.parent_record_id,
      }
    } else {
      cursor = null
    }
    depth += 1
  }
  return { mode, hasParent, parent, ancestors }
}

export async function resolveLocalPolicyRoleAsync(
  accountId: string,
  resource: RecordResourceRef,
  policy: PolicyRow | null | undefined,
  deps: Pick<PolicyEvalDepsAsync, 'getDirectRoleAsync' | 'getMembershipPairAsync'>,
): Promise<{
  role: ResourceRole
  source: 'ownership' | 'direct-grant' | 'member-view-grant' | 'channel-grant' | 'workspace-default'
  detail: string
} | null> {
  if (!policy) return null
  if (policy.owner_account_id === accountId) {
    return { role: 'owner', source: 'ownership', detail: '你是创建者' }
  }
  const [direct, memberPair] = await Promise.all([
    deps.getDirectRoleAsync(accountId, resource),
    deps.getMembershipPairAsync(accountId, resource.workspaceId),
  ])
  let workspaceBaseline: { role: ResourceRole; source: 'workspace-default'; detail: string } | null = null
  if (policy.access_mode === 'members' && memberPair.kind === 'member') {
    const wsRole: WorkspaceRole | null = memberPair.role
    if (wsRole === 'owner' || wsRole === 'admin') {
      workspaceBaseline = { role: 'manager', source: 'workspace-default', detail: '空间管理员默认可管理' }
    } else {
      const role = memberAccessRole(policy, wsRole)
      const detail = role === 'viewer' ? '空间全员默认可查看' : '空间全员默认可编辑'
      workspaceBaseline = { role, source: 'workspace-default', detail }
    }
  }
  if (direct && (!workspaceBaseline || ROLE_RANK[direct.effectiveRole] >= ROLE_RANK[workspaceBaseline.role])) {
    const detail =
      direct.source === 'member-view-grant'
        ? '通过锁定成员视图（动态组）授权'
        : direct.source === 'channel-grant'
          ? '通过聊天组（动态组）授权'
          : direct.source === 'direct-grant'
            ? '直接授权给你'
            : '按空间角色授权'
    return { role: direct.effectiveRole, source: direct.source, detail }
  }
  return workspaceBaseline
}

export async function collectRoleChainAsync(
  accountId: string,
  resource: RecordResourceRef,
  deps: Pick<PolicyEvalDepsAsync, 'getPolicyAsync' | 'getDirectRoleAsync' | 'getMembershipPairAsync'>,
  visited: Set<string>,
  depth: number,
  top: boolean,
): Promise<RoleChainEntry[]> {
  const key = `${resource.workspaceId}\t${resource.collection}\t${resource.recordId}`
  if (visited.has(key) || depth > 64) return []
  visited.add(key)
  const title = top ? '这条内容' : '上一级内容'
  const base = { id: key, collection: resource.collection, recordId: resource.recordId, title }
  const policy = await deps.getPolicyAsync(resource)
  const local = await resolveLocalPolicyRoleAsync(accountId, resource, policy, deps)
  const parent =
    policy?.access_mode === 'inherit' && policy.parent_record_id
      ? await collectRoleChainAsync(
          accountId,
          {
            type: 'record',
            workspaceId: resource.workspaceId,
            collection: policy.parent_collection || resource.collection,
            recordId: policy.parent_record_id,
          },
          deps,
          visited,
          depth + 1,
          false,
        )
      : []
  const inheritedRole = parent.length ? parent[parent.length - 1]!.role : null
  if (local && (!inheritedRole || ROLE_RANK[local.role] >= ROLE_RANK[inheritedRole])) {
    return [{ ...base, detail: local.detail, role: local.role, source: local.source }]
  }
  if (inheritedRole) {
    return [{ ...base, detail: '继承上级权限', role: inheritedRole, source: 'inherited' }, ...parent]
  }
  return []
}

export async function computeEffectiveRoleAsync(
  accountId: string,
  resource: RecordResourceRef,
  deps: PolicyEvalDepsAsync,
  visited: Set<string>,
  depth: number,
): Promise<EffectiveRoleResult> {
  const key = `${resource.workspaceId}\t${resource.collection}\t${resource.recordId}`
  if (visited.has(key) || depth > 64) return { allowed: false, reason: 'RELATION_CYCLE' }
  const scan = deps.getScanIfHydrated(resource.workspaceId, resource.collection, accountId)
  if (scan?.effectiveRoleCache.has(resource.recordId)) {
    return scan.effectiveRoleCache.get(resource.recordId) ?? null
  }
  visited.add(key)

  const policy = await deps.getPolicyAsync(resource)
  const local = await resolveLocalPolicyRoleAsync(accountId, resource, policy, deps)
  if (local && (local.source === 'ownership' || !policy)) {
    const result: EffectiveRoleResult = { effectiveRole: local.role, source: local.source }
    scan?.effectiveRoleCache.set(resource.recordId, result)
    return result
  }
  const candidates: Array<Omit<Extract<Decision, { allowed: true }>, 'allowed'>> = []
  if (local) candidates.push({ effectiveRole: local.role, source: local.source })
  const shouldInherit = Boolean(policy && policy.parent_record_id && policy.access_mode === 'inherit')
  if (shouldInherit && policy) {
    const parentRef: RecordResourceRef = {
      type: 'record',
      workspaceId: resource.workspaceId,
      collection: policy.parent_collection || resource.collection,
      recordId: policy.parent_record_id,
    }
    const inherited = await computeEffectiveRoleAsync(accountId, parentRef, deps, visited, depth + 1)
    if (inherited && 'reason' in inherited) return inherited
    if (inherited) candidates.push({ effectiveRole: inherited.effectiveRole, source: 'inherited' })
  }
  const result: EffectiveRoleResult = candidates.length
    ? (candidates.sort((a, b) => ROLE_RANK[b.effectiveRole] - ROLE_RANK[a.effectiveRole])[0] ?? null)
    : null
  scan?.effectiveRoleCache.set(resource.recordId, result)
  return result
}

export async function evaluateAccountAuthorizationAsync(
  actor: Extract<Actor, { type: 'account' }>,
  action: Action,
  resource: ResourceRef,
  deps: PolicyEvalDepsAsync,
): Promise<Decision> {
  const memberRow = await deps.getMembershipPairAsync(actor.accountId, resource.workspaceId)
  const membership = memberRow.role
  if (!membership) return { allowed: false, reason: 'NOT_A_MEMBER' }
  const memberKind = memberRow.kind

  if (resource.type === 'workspace') {
    const allowed = membership === 'owner' || (membership === 'admin' && action !== 'workspace:delete')
    return allowed
      ? { allowed: true, effectiveRole: membership === 'owner' ? 'owner' : 'manager', source: 'workspace-default' }
      : { allowed: false, reason: 'INSUFFICIENT_PERMISSION' }
  }

  if (resource.type === 'collection') {
    if (resource.collection === '/workspace-members') {
      const effectiveRole: ResourceRole =
        membership === 'owner' ? 'owner' : membership === 'admin' ? 'manager' : 'viewer'
      return roleCoversAction(effectiveRole, action)
        ? { allowed: true, effectiveRole, source: 'workspace-default' }
        : { allowed: false, reason: 'INSUFFICIENT_PERMISSION' }
    }
    const managing =
      action === 'resource:share' ||
      action === 'resource:manage-permissions' ||
      action === 'resource:delete'
    if (managing && membership !== 'owner' && membership !== 'admin') {
      return { allowed: false, reason: 'INSUFFICIENT_PERMISSION' }
    }
    const effectiveRole: ResourceRole =
      membership === 'owner' || membership === 'admin'
        ? 'manager'
        : membership === 'viewer' || memberKind === 'external' || memberKind === 'guest'
          ? 'viewer'
          : 'editor'
    return roleCoversAction(effectiveRole, action)
      ? { allowed: true, effectiveRole, source: 'workspace-default' }
      : { allowed: false, reason: 'INSUFFICIENT_PERMISSION' }
  }

  if (resource.collection === '/workspace-members') {
    const effectiveRole: ResourceRole =
      membership === 'owner' ? 'owner' : membership === 'admin' ? 'manager' : 'viewer'
    return roleCoversAction(effectiveRole, action)
      ? { allowed: true, effectiveRole, source: 'workspace-default' }
      : { allowed: false, reason: 'INSUFFICIENT_PERMISSION' }
  }

  if (resource.collection === '/channels') {
    if (action === 'resource:share' || action === 'resource:manage-permissions' || action === 'resource:delete') {
      return { allowed: false, reason: 'INSUFFICIENT_PERMISSION' }
    }
    const effectiveRole: ResourceRole =
      membership === 'owner' || membership === 'admin'
        ? 'manager'
        : membership === 'viewer' || memberKind === 'guest'
          ? 'viewer'
          : 'editor'
    return roleCoversAction(effectiveRole, action)
      ? { allowed: true, effectiveRole, source: 'workspace-default' }
      : { allowed: false, reason: 'INSUFFICIENT_PERMISSION' }
  }

  if (PERSONAL_ONLY_COLLECTIONS.has(resource.collection)) {
    if (action === 'resource:share' || action === 'resource:manage-permissions') {
      return { allowed: false, reason: 'INSUFFICIENT_PERMISSION' }
    }
    const policy = await deps.getPolicyAsync(resource)
    if (policy) {
      if (policy.owner_account_id !== actor.accountId) {
        return { allowed: false, reason: 'PRIVATE_RESOURCE' }
      }
      return { allowed: true, effectiveRole: 'owner', source: 'ownership' }
    }
    if (resource.collection === '/notices') {
      const recAccountId = typeof resource.record?.accountId === 'string' ? resource.record.accountId.trim() : ''
      if (!recAccountId || recAccountId === actor.accountId) {
        return { allowed: true, effectiveRole: 'owner', source: 'ownership' }
      }
    }
    return { allowed: false, reason: 'PRIVATE_RESOURCE' }
  }

  const resolved = await computeEffectiveRoleAsync(actor.accountId, resource, deps, new Set(), 0)
  if (resolved && 'reason' in resolved) return resolved
  if (!resolved) return { allowed: false, reason: 'PRIVATE_RESOURCE' }
  const guestExplicitEditor =
    memberKind === 'guest' &&
    resource.collection !== '/agents' &&
    resolved.source === 'direct-grant' &&
    resolved.effectiveRole === 'editor'
  let cappedRole: ResourceRole = guestExplicitEditor
    ? 'editor'
    : membership === 'viewer' || memberKind === 'guest'
      ? 'viewer'
      : resolved.effectiveRole
  if (resource.collection === '/agents' && resolved.source !== 'ownership') {
    const cap: ResourceRole = deps.agentShareCapAsync ? await deps.agentShareCapAsync(resource.workspaceId) : 'editor'
    cappedRole = minRole([cappedRole, cap]) ?? 'viewer'
  }
  const effective = { effectiveRole: cappedRole, source: resolved.source }
  if (!roleCoversAction(effective.effectiveRole, action)) {
    return { allowed: false, reason: 'INSUFFICIENT_PERMISSION' }
  }
  return { allowed: true, ...effective }
}
