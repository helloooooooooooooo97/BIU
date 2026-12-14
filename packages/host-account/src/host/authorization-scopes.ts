import type { SqliteDbHandle } from '@biu/host-runtime/sqlite-bridge'
import type { SqlDriverPort, SqlTx } from '@biu/host-runtime/ports'
import { currentAccountId, currentActorContext } from '@biu/host-runtime/data-paths'
import {
  minRole,
  PERSONAL_ONLY_COLLECTIONS,
  roleCoversAction,
  type Action,
  type Actor,
  type ActorScopeRule,
  type AuthenticatedActor,
  type Decision,
  type RecordResourceRef,
  type ResourceRef,
  type ResourceRole,
} from './authorization-types.ts'

export function resolveCurrentActor(activeWorkspaceFor: (accountId: string) => string | null): AuthenticatedActor | null {
  const accountId = currentAccountId()
  if (!accountId) return null
  const workspaceId = activeWorkspaceFor(accountId)
  if (!workspaceId) return null
  const delegated = currentActorContext()
  if (delegated?.type === 'agent') {
    return {
      type: 'agent',
      accountId,
      delegatedBy: delegated.delegatedBy || accountId,
      workspaceId,
      sessionId: delegated.actorId,
      invokerId: delegated.invokerId,
      ...(delegated.roomContext ? { roomContext: delegated.roomContext } : {}),
      ...(delegated.maxRole || delegated.allowedCollections
        ? {
            scope: {
              ...(delegated.maxRole ? { maxRole: delegated.maxRole } : {}),
              ...(delegated.allowedCollections ? { allowedCollections: delegated.allowedCollections } : {}),
            },
          }
        : {}),
    }
  }
  if (delegated?.type === 'mcp') {
    return {
      type: 'mcp',
      accountId,
      delegatedBy: delegated.delegatedBy || accountId,
      workspaceId,
      credentialId: delegated.actorId,
      invokerId: delegated.invokerId,
      ...(delegated.maxRole || delegated.allowedCollections
        ? {
            scope: {
              ...(delegated.maxRole ? { maxRole: delegated.maxRole } : {}),
              ...(delegated.allowedCollections ? { allowedCollections: delegated.allowedCollections } : {}),
            },
          }
        : {}),
    }
  }
  return { type: 'account', accountId, workspaceId }
}

export function setActorScopeRow(
  db: SqliteDbHandle,
  workspaceId: string,
  actorType: 'agent' | 'mcp' | 'public-link',
  actorId: string,
  issuerId: string,
  scope: ActorScopeRule,
  now = Date.now(),
) {
  const allowedCols = scope.allowedCollections?.length ? JSON.stringify([...new Set(scope.allowedCollections)]) : null
  const allowedViews = scope.allowedViews?.length ? JSON.stringify([...new Set(scope.allowedViews)]) : null
  const maxRole = scope.maxRole ?? 'editor'
  db
    .prepare(
      `INSERT INTO actor_scopes
        (workspace_id, actor_type, actor_id, issuer_id, allowed_collections, allowed_views, max_role, expires_at, revoked_at, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, NULL, ?)
       ON CONFLICT(workspace_id, actor_type, actor_id)
       DO UPDATE SET issuer_id = excluded.issuer_id,
                     allowed_collections = excluded.allowed_collections,
                     allowed_views = excluded.allowed_views,
                     max_role = excluded.max_role,
                     expires_at = excluded.expires_at,
                     revoked_at = NULL`,
    )
    .run(workspaceId, actorType, actorId, issuerId, allowedCols, allowedViews, maxRole, scope.expiresAt ?? null, now)
}

export function getActorScopeRow(
  db: SqliteDbHandle,
  workspaceId: string,
  actorType: 'agent' | 'mcp' | 'public-link',
  actorId: string,
): (ActorScopeRule & { issuerId: string }) | null {
  if (!workspaceId || !actorId) return null
  try {
    const row = db
      .prepare(
        `SELECT issuer_id, allowed_collections, allowed_views, max_role, expires_at, revoked_at
         FROM actor_scopes
         WHERE workspace_id = ? AND actor_type = ? AND actor_id = ?`,
      )
      .get(workspaceId, actorType, actorId) as
      | {
          issuer_id: string
          allowed_collections: string | null
          allowed_views: string | null
          max_role: ResourceRole
          expires_at: number | null
          revoked_at: number | null
        }
      | undefined
    if (!row) return null
    return {
      issuerId: row.issuer_id,
      allowedCollections: row.allowed_collections ? (JSON.parse(row.allowed_collections) as string[]) : null,
      allowedViews: row.allowed_views ? (JSON.parse(row.allowed_views) as string[]) : null,
      maxRole: row.max_role,
      expiresAt: row.expires_at,
      revokedAt: row.revoked_at,
    }
  } catch {
    return null
  }
}

export function revokeActorScopeRow(
  db: SqliteDbHandle,
  workspaceId: string,
  actorType: 'agent' | 'mcp' | 'public-link',
  actorId: string,
  now = Date.now(),
) {
  try {
    db
      .prepare(
        `UPDATE actor_scopes SET revoked_at = ?
         WHERE workspace_id = ? AND actor_type = ? AND actor_id = ? AND revoked_at IS NULL`,
      )
      .run(now, workspaceId, actorType, actorId)
  } catch {
    /* ignore */
  }
}

export function revokeActorScopesByIssuerRow(
  db: SqliteDbHandle,
  workspaceId: string,
  issuerId: string,
  now = Date.now(),
) {
  try {
    db
      .prepare(
        `UPDATE actor_scopes SET revoked_at = ?
         WHERE workspace_id = ? AND issuer_id = ? AND revoked_at IS NULL`,
      )
      .run(now, workspaceId, issuerId)
  } catch {
    /* ignore */
  }
}

export function evaluateDelegatedActor(
  actor: Extract<Actor, { type: 'agent' | 'mcp' }>,
  action: Action,
  resource: ResourceRef,
  deps: {
    authorize: (actor: Actor | null, action: Action, resource: ResourceRef) => Decision
    getActorScope: (
      workspaceId: string,
      actorType: 'agent' | 'mcp' | 'public-link',
      actorId: string,
    ) => (ActorScopeRule & { issuerId: string }) | null
    effectiveAccessMode: (resource: RecordResourceRef) => 'members' | 'private'
  },
): Decision {
  const delegated = deps.authorize(
    { type: 'account', accountId: actor.delegatedBy || actor.accountId, workspaceId: actor.workspaceId },
    action,
    resource,
  )
  if (!delegated.allowed) return delegated
  let effectiveRole = delegated.effectiveRole
  if (actor.invokerId && actor.invokerId !== (actor.delegatedBy || actor.accountId)) {
    const invoked = deps.authorize(
      { type: 'account', accountId: actor.invokerId, workspaceId: actor.workspaceId },
      action,
      resource,
    )
    if (!invoked.allowed) return invoked
    effectiveRole = minRole([effectiveRole, invoked.effectiveRole]) ?? 'viewer'
  }
  const scopeActorId = actor.type === 'agent' ? actor.sessionId : actor.credentialId
  const storedScope = scopeActorId ? deps.getActorScope(actor.workspaceId, actor.type, scopeActorId) : null
  const scopes = [storedScope, actor.scope].filter(Boolean) as ActorScopeRule[]
  const now = Date.now()
  for (const scope of scopes) {
    if (scope.revokedAt) return { allowed: false, reason: 'INSUFFICIENT_PERMISSION' }
    if (scope.expiresAt && scope.expiresAt <= now) return { allowed: false, reason: 'INSUFFICIENT_PERMISSION' }
    if (
      scope.allowedCollections?.length &&
      resource.type !== 'workspace' &&
      !scope.allowedCollections.includes(resource.collection)
    ) {
      return { allowed: false, reason: 'INSUFFICIENT_PERMISSION' }
    }
    if (scope.maxRole) {
      effectiveRole = minRole([effectiveRole, scope.maxRole]) ?? 'viewer'
    }
  }
  if (!roleCoversAction(effectiveRole, action)) {
    return { allowed: false, reason: 'INSUFFICIENT_PERMISSION' }
  }
  // 群聊可见下界（RoomFloor）：防止 Agent 在群里读取/吐出私人数据或非全群可读数据
  if (actor.type === 'agent' && actor.roomContext && resource.type === 'record') {
    if (PERSONAL_ONLY_COLLECTIONS.has(resource.collection)) {
      return { allowed: false, reason: 'PRIVATE_RESOURCE' }
    }
    const room = actor.roomContext
    const audience = (room.audienceAccountIds ?? []).map((id) => id.trim()).filter(Boolean)
    if (room.denyPersonal) {
      const mode = deps.effectiveAccessMode(resource)
      if (mode !== 'members') {
        // 仅当存在显式跨人共享（且群内非 owner 成员均具备读权限）时才允许读取；纯私人记录一律拒绝
        if (audience.length <= 1) {
          return { allowed: false, reason: 'PRIVATE_RESOURCE' }
        }
      }
    }
    if (audience.length > 0) {
      for (const memberId of audience) {
        const readable = deps.authorize(
          { type: 'account', accountId: memberId, workspaceId: actor.workspaceId },
          'resource:read',
          resource,
        )
        if (!readable.allowed) {
          return { allowed: false, reason: 'PRIVATE_RESOURCE' }
        }
      }
    } else if (room.hasExternalMember) {
      return { allowed: false, reason: 'PRIVATE_RESOURCE' }
    }
  }
  return { allowed: true, effectiveRole, source: delegated.source }
}

export async function resolveCurrentActorAsync(
  activeWorkspaceForAsync: (accountId: string) => Promise<string | null>,
): Promise<AuthenticatedActor | null> {
  const accountId = currentAccountId()
  if (!accountId) return null
  const workspaceId = await activeWorkspaceForAsync(accountId)
  if (!workspaceId) return null
  const delegated = currentActorContext()
  if (delegated?.type === 'agent') {
    return {
      type: 'agent',
      accountId,
      delegatedBy: delegated.delegatedBy || accountId,
      workspaceId,
      sessionId: delegated.actorId,
      invokerId: delegated.invokerId,
      ...(delegated.roomContext ? { roomContext: delegated.roomContext } : {}),
      ...(delegated.maxRole || delegated.allowedCollections
        ? {
            scope: {
              ...(delegated.maxRole ? { maxRole: delegated.maxRole } : {}),
              ...(delegated.allowedCollections ? { allowedCollections: delegated.allowedCollections } : {}),
            },
          }
        : {}),
    }
  }
  if (delegated?.type === 'mcp') {
    return {
      type: 'mcp',
      accountId,
      delegatedBy: delegated.delegatedBy || accountId,
      workspaceId,
      credentialId: delegated.actorId,
      invokerId: delegated.invokerId,
      ...(delegated.maxRole || delegated.allowedCollections
        ? {
            scope: {
              ...(delegated.maxRole ? { maxRole: delegated.maxRole } : {}),
              ...(delegated.allowedCollections ? { allowedCollections: delegated.allowedCollections } : {}),
            },
          }
        : {}),
    }
  }
  return { type: 'account', accountId, workspaceId }
}

export async function setActorScopeRowAsync(
  sql: SqlDriverPort | SqlTx,
  workspaceId: string,
  actorType: 'agent' | 'mcp' | 'public-link',
  actorId: string,
  issuerId: string,
  scope: ActorScopeRule,
  now = Date.now(),
): Promise<void> {
  const allowedCols = scope.allowedCollections?.length ? JSON.stringify([...new Set(scope.allowedCollections)]) : null
  const allowedViews = scope.allowedViews?.length ? JSON.stringify([...new Set(scope.allowedViews)]) : null
  const maxRole = scope.maxRole ?? 'editor'
  await sql.execute(
    `INSERT INTO actor_scopes
      (workspace_id, actor_type, actor_id, issuer_id, allowed_collections, allowed_views, max_role, expires_at, revoked_at, created_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, NULL, ?)
     ON CONFLICT(workspace_id, actor_type, actor_id)
     DO UPDATE SET issuer_id = excluded.issuer_id,
                   allowed_collections = excluded.allowed_collections,
                   allowed_views = excluded.allowed_views,
                   max_role = excluded.max_role,
                   expires_at = excluded.expires_at,
                   revoked_at = NULL`,
    [workspaceId, actorType, actorId, issuerId, allowedCols, allowedViews, maxRole, scope.expiresAt ?? null, now],
  )
}

export async function getActorScopeRowAsync(
  sql: SqlDriverPort | SqlTx,
  workspaceId: string,
  actorType: 'agent' | 'mcp' | 'public-link',
  actorId: string,
): Promise<(ActorScopeRule & { issuerId: string }) | null> {
  if (!workspaceId || !actorId) return null
  try {
    const row = await sql.queryOne<{
      issuer_id: string
      allowed_collections: string | null
      allowed_views: string | null
      max_role: ResourceRole
      expires_at: number | null
      revoked_at: number | null
    }>(
      `SELECT issuer_id, allowed_collections, allowed_views, max_role, expires_at, revoked_at
       FROM actor_scopes
       WHERE workspace_id = ? AND actor_type = ? AND actor_id = ?`,
      [workspaceId, actorType, actorId],
    )
    if (!row) return null
    return {
      issuerId: row.issuer_id,
      allowedCollections: row.allowed_collections ? (JSON.parse(row.allowed_collections) as string[]) : null,
      allowedViews: row.allowed_views ? (JSON.parse(row.allowed_views) as string[]) : null,
      maxRole: row.max_role,
      expiresAt: row.expires_at != null ? Number(row.expires_at) : null,
      revokedAt: row.revoked_at != null ? Number(row.revoked_at) : null,
    }
  } catch {
    return null
  }
}

export async function revokeActorScopeRowAsync(
  sql: SqlDriverPort | SqlTx,
  workspaceId: string,
  actorType: 'agent' | 'mcp' | 'public-link',
  actorId: string,
  now = Date.now(),
): Promise<void> {
  try {
    await sql.execute(
      `UPDATE actor_scopes SET revoked_at = ?
       WHERE workspace_id = ? AND actor_type = ? AND actor_id = ? AND revoked_at IS NULL`,
      [now, workspaceId, actorType, actorId],
    )
  } catch {
    /* ignore */
  }
}

export async function revokeActorScopesByIssuerRowAsync(
  sql: SqlDriverPort | SqlTx,
  workspaceId: string,
  issuerId: string,
  now = Date.now(),
): Promise<void> {
  try {
    await sql.execute(
      `UPDATE actor_scopes SET revoked_at = ?
       WHERE workspace_id = ? AND issuer_id = ? AND revoked_at IS NULL`,
      [now, workspaceId, issuerId],
    )
  } catch {
    /* ignore */
  }
}

export async function evaluateDelegatedActorAsync(
  actor: Extract<Actor, { type: 'agent' | 'mcp' }>,
  action: Action,
  resource: ResourceRef,
  deps: {
    authorizeAsync: (actor: Actor | null, action: Action, resource: ResourceRef) => Promise<Decision>
    getActorScopeAsync: (
      workspaceId: string,
      actorType: 'agent' | 'mcp' | 'public-link',
      actorId: string,
    ) => Promise<(ActorScopeRule & { issuerId: string }) | null>
    effectiveAccessModeAsync: (resource: RecordResourceRef) => Promise<'members' | 'private'>
  },
): Promise<Decision> {
  const delegated = await deps.authorizeAsync(
    { type: 'account', accountId: actor.delegatedBy || actor.accountId, workspaceId: actor.workspaceId },
    action,
    resource,
  )
  if (!delegated.allowed) return delegated
  let effectiveRole = delegated.effectiveRole
  if (actor.invokerId && actor.invokerId !== (actor.delegatedBy || actor.accountId)) {
    const invoked = await deps.authorizeAsync(
      { type: 'account', accountId: actor.invokerId, workspaceId: actor.workspaceId },
      action,
      resource,
    )
    if (!invoked.allowed) return invoked
    effectiveRole = minRole([effectiveRole, invoked.effectiveRole]) ?? 'viewer'
  }
  const scopeActorId = actor.type === 'agent' ? actor.sessionId : actor.credentialId
  const storedScope = scopeActorId ? await deps.getActorScopeAsync(actor.workspaceId, actor.type, scopeActorId) : null
  const scopes = [storedScope, actor.scope].filter(Boolean) as ActorScopeRule[]
  const now = Date.now()
  for (const scope of scopes) {
    if (scope.revokedAt) return { allowed: false, reason: 'INSUFFICIENT_PERMISSION' }
    if (scope.expiresAt && scope.expiresAt <= now) return { allowed: false, reason: 'INSUFFICIENT_PERMISSION' }
    if (
      scope.allowedCollections?.length &&
      resource.type !== 'workspace' &&
      !scope.allowedCollections.includes(resource.collection)
    ) {
      return { allowed: false, reason: 'INSUFFICIENT_PERMISSION' }
    }
    if (scope.maxRole) {
      effectiveRole = minRole([effectiveRole, scope.maxRole]) ?? 'viewer'
    }
  }
  if (!roleCoversAction(effectiveRole, action)) {
    return { allowed: false, reason: 'INSUFFICIENT_PERMISSION' }
  }
  if (actor.type === 'agent' && actor.roomContext && resource.type === 'record') {
    if (PERSONAL_ONLY_COLLECTIONS.has(resource.collection)) {
      return { allowed: false, reason: 'PRIVATE_RESOURCE' }
    }
    const room = actor.roomContext
    const audience = (room.audienceAccountIds ?? []).map((id) => id.trim()).filter(Boolean)
    if (room.denyPersonal) {
      const mode = await deps.effectiveAccessModeAsync(resource)
      if (mode !== 'members') {
        if (audience.length <= 1) {
          return { allowed: false, reason: 'PRIVATE_RESOURCE' }
        }
      }
    }
    if (audience.length > 0) {
      for (const memberId of audience) {
        const readable = await deps.authorizeAsync(
          { type: 'account', accountId: memberId, workspaceId: actor.workspaceId },
          'resource:read',
          resource,
        )
        if (!readable.allowed) {
          return { allowed: false, reason: 'PRIVATE_RESOURCE' }
        }
      }
    } else if (room.hasExternalMember) {
      return { allowed: false, reason: 'PRIVATE_RESOURCE' }
    }
  }
  return { allowed: true, effectiveRole, source: delegated.source }
}
