import { isRegisteredBuiltinPlugin } from '@biu/host-runtime/ports'
import type { CollectionSpec } from '@biu/type-file-system'
import {
  AGENT_TEMPLATES_COLLECTION_PATH,
  CHANNELS_COLLECTION_PATH,
  COMMENTS_COLLECTION_PATH,
  DATA_COLLECTION_PATH,
  EDITOR_BLOCKS_COLLECTION_PATH,
  PLUGINS_COLLECTION_PATH,
  SKILLS_COLLECTION_PATH,
  TAGS_COLLECTION_PATH,
  TRASH_COLLECTION_PATH,
  splitResourcePath,
} from '../../paths.ts'
import { parseStampRecordId } from '../tags-collection.ts'
import type { CacheableActor, WorkspaceMembership } from './types.ts'

export function resolveScopeTarget(
  collection: string,
  id: string,
  row?: Record<string, unknown> | null,
) {
  if (collection === TRASH_COLLECTION_PATH || collection === DATA_COLLECTION_PATH) {
    const tablePath = String(row?.tablePath ?? '')
    const sourceId = String(row?.sourceId ?? '')
    if (tablePath && sourceId) return { collection: tablePath, id: sourceId }
    const parsed = parseStampRecordId(id)
    if (parsed) return { collection: parsed.collection, id: parsed.recordId }
  }
  if (collection === TAGS_COLLECTION_PATH) {
    const tablePath = String(row?.tablePath ?? '')
    const sourceId = String(row?.sourceId ?? '')
    if (tablePath && sourceId) return { collection: tablePath, id: sourceId }
  }
  if (collection === EDITOR_BLOCKS_COLLECTION_PATH) {
    const pageId = String(row?.pageId ?? '')
    const parent = String(row?.collection ?? '')
    if (pageId && parent) return { collection: parent, id: pageId }
    const parts = id.split('::')
    if (parts.length >= 3) {
      const parent = parts[0]!.startsWith('/') ? parts[0]! : `/${parts[0]}`
      return { collection: parent, id: parts[1]! }
    }
  }
  if (collection === COMMENTS_COLLECTION_PATH) {
    const targetPath = String(row?.targetPath ?? '').trim()
    const parsed = targetPath ? splitResourcePath(targetPath) : null
    if (parsed?.collection && parsed.recordId && parsed.collection !== COMMENTS_COLLECTION_PATH) {
      return { collection: parsed.collection, id: parsed.recordId }
    }
  }
  return { collection, id }
}

export function isRecordInWorkspace(membership: WorkspaceMembership, collection: string, id: string) {
  const key = `${collection}\t${id}`
  if (membership.mine.has(key)) return true
  if (membership.any.has(key)) return false
  return membership.active === membership.home
}

const BUILTIN_SKILL_IDS: ReadonlySet<string> = new Set(['biu-orchestrate'])
const BUILTIN_AGENT_TEMPLATE_IDS: ReadonlySet<string> = new Set(['minimal', 'file', 'standard', 'plan'])

export function isKnownBuiltinReadOnlyId(collection: string, id: string): boolean {
  const clean = String(id ?? '').trim()
  if (!clean) return false
  if (collection === SKILLS_COLLECTION_PATH) return BUILTIN_SKILL_IDS.has(clean)
  if (collection === AGENT_TEMPLATES_COLLECTION_PATH) return BUILTIN_AGENT_TEMPLATE_IDS.has(clean)
  return false
}

export function isBuiltinPluginRow(collection: string, row?: Record<string, unknown> | null): boolean {
  return collection === PLUGINS_COLLECTION_PATH && row?.builtin === true
}

export function isBuiltinPluginRecord(spec: CollectionSpec, id: string, record?: Record<string, unknown> | null) {
  if (spec.path !== PLUGINS_COLLECTION_PATH) return false
  return record?.builtin === true || isRegisteredBuiltinPlugin(id)
}

export function isBuiltinSkillOrTemplateRow(
  collection: string,
  row?: Record<string, unknown> | null,
): boolean {
  if (collection !== SKILLS_COLLECTION_PATH && collection !== AGENT_TEMPLATES_COLLECTION_PATH) {
    return false
  }
  if (row?.builtin === true) return true
  const id = String(row?.id ?? '').trim()
  return Boolean(id && isKnownBuiltinReadOnlyId(collection, id))
}

export function isBuiltinSkillOrTemplateRecord(
  spec: CollectionSpec,
  id: string,
  record?: Record<string, unknown> | null,
): boolean {
  if (spec.path !== SKILLS_COLLECTION_PATH && spec.path !== AGENT_TEMPLATES_COLLECTION_PATH) {
    return false
  }
  return record?.builtin === true || isKnownBuiltinReadOnlyId(spec.path, id)
}

export function isBuiltinReadOnlyRow(collection: string, row?: Record<string, unknown> | null): boolean {
  return isBuiltinPluginRow(collection, row) || isBuiltinSkillOrTemplateRow(collection, row)
}

export function isBuiltinReadOnlyRecord(
  spec: CollectionSpec,
  id: string,
  record?: Record<string, unknown> | null,
): boolean {
  return isBuiltinPluginRecord(spec, id, record) || isBuiltinSkillOrTemplateRecord(spec, id, record)
}

export function isNonPushdownCollection(collection: string): boolean {
  return (
    collection === COMMENTS_COLLECTION_PATH ||
    collection === EDITOR_BLOCKS_COLLECTION_PATH ||
    collection === TRASH_COLLECTION_PATH ||
    collection === TAGS_COLLECTION_PATH ||
    collection === DATA_COLLECTION_PATH ||
    collection === CHANNELS_COLLECTION_PATH ||
    collection === PLUGINS_COLLECTION_PATH ||
    collection === SKILLS_COLLECTION_PATH ||
    collection === AGENT_TEMPLATES_COLLECTION_PATH
  )
}

function canonicalActorScopeKey(raw: unknown): string {
  if (!raw || typeof raw !== 'object') return ''
  const scope = raw as {
    allowedCollections?: string[] | null
    allowedViews?: string[] | null
    maxRole?: string
    expiresAt?: number | null
    revokedAt?: number | null
  }
  return JSON.stringify({
    c: Array.isArray(scope.allowedCollections)
      ? [...scope.allowedCollections].sort()
      : (scope.allowedCollections ?? null),
    v: Array.isArray(scope.allowedViews) ? [...scope.allowedViews].sort() : (scope.allowedViews ?? null),
    r: String(scope.maxRole ?? ''),
    e: scope.expiresAt ?? null,
    x: scope.revokedAt ?? null,
  })
}

function canonicalRoomContextKey(raw: unknown): string {
  if (!raw || typeof raw !== 'object') return ''
  const room = raw as {
    channelId?: string
    denyPersonal?: boolean
    hasExternalMember?: boolean
    audienceAccountIds?: string[]
  }
  return JSON.stringify({
    ch: String(room.channelId ?? ''),
    dp: Boolean(room.denyPersonal),
    ext: Boolean(room.hasExternalMember),
    aud: Array.isArray(room.audienceAccountIds) ? [...room.audienceAccountIds].sort() : null,
  })
}

/**
 * 构建无碰撞的 Actor 缓存键：覆盖 actor.type、accountId、agentId/credentialId/shareTokenId、
 * delegatedBy、invokerId、规范化 scope 与规范化 roomContext（含 denyPersonal、排序后的 audienceAccountIds、hasExternalMember）。
 */
export function actorCacheKey(actor: CacheableActor | null | undefined): string {
  if (!actor) return 'anon'
  const rec = actor as unknown as Record<string, unknown>
  const scopePart = canonicalActorScopeKey(rec.scope)
  const roomPart = canonicalRoomContextKey(rec.roomContext)
  if (actor.type === 'account' && !scopePart && !roomPart) {
    return `acc:${actor.accountId}`
  }
  const agentId = String(rec.agentId ?? '')
  const credentialId = String(rec.credentialId ?? '')
  const shareTokenId = String(rec.shareTokenId ?? '')
  const legacyActorId = String(rec.actorId ?? '')
  const delegatedBy = String(rec.delegatedBy ?? '')
  const invokerId = String(rec.invokerId ?? '')
  return `${actor.type}:${JSON.stringify([
    String(actor.accountId ?? ''),
    agentId,
    credentialId,
    shareTokenId,
    legacyActorId,
    delegatedBy,
    invokerId,
    scopePart,
    roomPart,
  ])}`
}

/**
 * 委托或受限 Actor（agent / mcp / public-link，或显式携带 scope / roomContext 的 Actor）
 * 每次查询可能受动态 actor_scopes、过期时间或群聊 RoomFloor 约束，跳过跨请求共享读缓存。
 */
export function shouldBypassActorReadCache(actor: CacheableActor | null | undefined): boolean {
  if (!actor) return false
  if (actor.type !== 'account') return true
  const rec = actor as unknown as Record<string, unknown>
  return Boolean(rec.scope || rec.roomContext)
}
