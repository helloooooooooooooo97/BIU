import { currentAccountId, currentAgentId, currentAgentTokenContext } from '@biu/host-runtime/data-paths'
import { getRuntimeCapabilities } from '@biu/host-runtime/runtime'
import { readWorkspaceProfileAsync } from './workspace-profile.ts'
import {
  appendPerson,
  asPerson,
  asPersonList,
  resolveBuiltinFieldKeys,
  type CollectionSpec,
  type DbRecord,
  type PersonValue,
} from '@biu/type-file-system'
import { AGENTS_COLLECTION_PATH } from '../paths.ts'
import { isBuiltinReadOnlyRow } from './access-policy.ts'
import type { TagStore } from './tags-store.ts'

function sessionTitleFromRow(row: unknown): string {
  if (!row || typeof row !== 'object' || Array.isArray(row)) return ''
  const rec = row as Record<string, unknown>
  const title = String(rec.title ?? rec.name ?? '').trim()
  if (title) return title
  const config = rec.config
  if (config && typeof config === 'object' && !Array.isArray(config)) {
    return String((config as { title?: unknown }).title ?? '').trim()
  }
  return ''
}

function sessionMascotFromRow(row: unknown): PersonValue['mascot'] {
  if (!row || typeof row !== 'object' || Array.isArray(row)) return undefined
  const raw = (row as { mascot?: unknown }).mascot
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return undefined
  const rec = raw as { shape?: unknown; color?: unknown; eye?: unknown }
  if (typeof rec.shape !== 'string' || typeof rec.color !== 'string') return undefined
  return {
    shape: rec.shape,
    color: rec.color,
    ...(typeof rec.eye === 'number' ? { eye: rec.eye } : {}),
  }
}

function sessionPersonFromRow(row: unknown): { name: string; mascot?: PersonValue['mascot'] } {
  const name = sessionTitleFromRow(row)
  const mascot = sessionMascotFromRow(row)
  return mascot ? { name, mascot } : { name }
}

export type ActorOverlayHost = {
  tags: TagStore
  collection(pathOrId: string): CollectionSpec | undefined
  workspacePerson(accountId: string): { accountId: string; workspaceId: string; name: string } | null | undefined
  workspacePersonAsync?(accountId: string): Promise<{ accountId: string; workspaceId: string; name: string } | null | undefined>
  sessionsService(): { peek?: (id: string) => unknown; get?: (id: string) => Promise<unknown> } | undefined
  accountService(): {
    markLocal?: (collection: string, id: string) => void
    markLocalAsync?: (collection: string, id: string) => Promise<void>
    workspaceLocation?: (workspaceId: string) => 'device' | 'cloud'
    store?: {
      activeWorkspaceId?: () => string | null
      activeWorkspaceIdAsync?: () => Promise<string | null>
    }
  } | undefined
}

/**
 * 为单次列表/分页切片装饰创建临时内存缓存的 ActorOverlayHost：
 * - 将 N×2 次 `workspacePerson(accountId)` 点查收敛为每个唯一账号 1 次；
 * - 将 N 次 `sessions.peek(agentId)` 点查收敛为每个唯一代理 1 次。
 */
export function createCachedActorHost(
  base: ActorOverlayHost,
  prewarmedPeople?: Map<string, ReturnType<ActorOverlayHost['workspacePerson']>>,
): ActorOverlayHost {
  const personCache = prewarmedPeople
    ? new Map(prewarmedPeople)
    : new Map<string, ReturnType<ActorOverlayHost['workspacePerson']>>()
  const sessionPeekCache = new Map<string, unknown>()
  let agentsColLoaded = false
  let agentsColCached: CollectionSpec | undefined
  let sessionsSvcLoaded = false
  let sessionsSvcCached: ReturnType<ActorOverlayHost['sessionsService']>
  const peekSessionCached = (agentId: string): unknown => {
    if (sessionPeekCache.has(agentId)) return sessionPeekCache.get(agentId)
    if (!agentsColLoaded) {
      agentsColLoaded = true
      agentsColCached = base.collection(AGENTS_COLLECTION_PATH)
    }
    const colPeek = (agentsColCached as { peek?: (id: string) => unknown } | undefined)?.peek
    let value = colPeek ? colPeek(agentId) : undefined
    if (!value) {
      if (!sessionsSvcLoaded) {
        sessionsSvcLoaded = true
        sessionsSvcCached = base.sessionsService()
      }
      value = sessionsSvcCached?.peek?.(agentId)
    }
    sessionPeekCache.set(agentId, value)
    return value
  }
  const wrappedAgentsCol = (): CollectionSpec | undefined => {
    if (!agentsColLoaded) {
      agentsColLoaded = true
      agentsColCached = base.collection(AGENTS_COLLECTION_PATH)
    }
    if (!agentsColCached) return undefined
    const cached = agentsColCached as CollectionSpec & { peek?: (id: string) => unknown }
    return {
      ...cached,
      peek: peekSessionCached,
    } as CollectionSpec
  }
  const wrappedSessionsSvc = () => {
    if (!sessionsSvcLoaded) {
      sessionsSvcLoaded = true
      sessionsSvcCached = base.sessionsService()
    }
    if (!sessionsSvcCached) return undefined
    return {
      ...sessionsSvcCached,
      peek: peekSessionCached,
    }
  }
  return {
    tags: base.tags,
    collection: (pathOrId) => (pathOrId === AGENTS_COLLECTION_PATH ? wrappedAgentsCol() : base.collection(pathOrId)),
    workspacePerson: (accountId) => {
      if (personCache.has(accountId)) return personCache.get(accountId)
      const resolved = base.workspacePerson(accountId)
      personCache.set(accountId, resolved)
      return resolved
    },
    workspacePersonAsync: base.workspacePersonAsync
      ? async (accountId) => {
          if (personCache.has(accountId)) return personCache.get(accountId)
          const resolved = await base.workspacePersonAsync!(accountId)
          personCache.set(accountId, resolved)
          return resolved
        }
      : undefined,
    sessionsService: wrappedSessionsSvc,
    accountService: () => base.accountService(),
  }
}

/**
 * 异步预热切片内所有涉及的用户 accountId 的 workspacePerson 缓存，
 * 让后续同步 `applyRecordPersonOverlay` 100% 命中内存缓存。
 */
export async function createWarmedActorHostAsync(
  base: ActorOverlayHost,
  spec: CollectionSpec,
  rows: readonly DbRecord[],
): Promise<ActorOverlayHost> {
  if (!base.workspacePersonAsync || !rows.length) {
    return createCachedActorHost(base)
  }
  const enabled = resolveBuiltinFieldKeys(spec.schema?.builtins, spec.schema?.fields)
  if (!enabled.has('createdBy') && !enabled.has('updatedBy')) {
    return createCachedActorHost(base)
  }
  const accountIds = new Set<string>()
  const collectPerson = (person: PersonValue | null | undefined) => {
    if (person?.kind === 'user' && person.accountId) accountIds.add(person.accountId)
  }
  const metaMap = await base.tags.recordMetasBatchAsync(
    spec.path,
    rows.map((r) => String(r.id ?? '')).filter(Boolean),
  )
  for (const row of rows) {
    if (isBuiltinReadOnlyRow(spec.path, row)) continue
    const meta = metaMap.get(String(row.id ?? ''))
    collectPerson(meta?.createdBy)
    if (meta?.updatedBy) {
      for (const p of asPersonList(meta.updatedBy)) collectPerson(p)
    }
    const rawCreatedBy = typeof row.createdBy === 'string' ? row.createdBy.trim() : ''
    if (rawCreatedBy) accountIds.add(rawCreatedBy)
    else collectPerson(asPerson(row.createdBy))
    for (const p of asPersonList(row.updatedBy)) collectPerson(p)
  }
  const prewarmed = new Map<string, ReturnType<ActorOverlayHost['workspacePerson']>>()
  if (accountIds.size > 0) {
    await Promise.all(
      [...accountIds].map(async (id) => {
        prewarmed.set(id, await base.workspacePersonAsync!(id))
      }),
    )
  }
  return createCachedActorHost(base, prewarmed)
}

/**
 * 同步读会话行，给创建人/编辑人列用。
 * 只走内存缓存，绝不调用集合 get()：那是 async，会 await list() 全表重列，
 * 再 require() 把整条 events 读出来，表格每渲染一格就被卡一次。
 */
function peekSessionRow(host: ActorOverlayHost, agentId: string): unknown {
  const sessions = host.collection(AGENTS_COLLECTION_PATH) as
    | { peek?: (id: string) => unknown; get?: (id: string) => unknown }
    | undefined
  const peeked = sessions?.peek?.(agentId)
  if (peeked) return peeked
  return host.sessionsService()?.peek?.(agentId)
}

function peekSessionPerson(host: ActorOverlayHost, agentId: string) {
  return sessionPersonFromRow(peekSessionRow(host, agentId))
}

async function querySessionPerson(
  host: ActorOverlayHost,
  agentId: string,
): Promise<{ name: string; mascot?: PersonValue['mascot'] }> {
  const peeked = peekSessionPerson(host, agentId)
  if (peeked.name || peeked.mascot) return peeked
  // 只有 peek 完全落空才回落到真正的读取；正常热路径不会走到这里，
  // 也就不会为了写一个 createdBy 把整条会话的 events 拉进内存。
  const sessions = host.collection(AGENTS_COLLECTION_PATH)
  if (sessions?.get) {
    const fromCollection = sessionPersonFromRow(await sessions.get(agentId))
    if (fromCollection.name || fromCollection.mascot) return fromCollection
  }
  return sessionPersonFromRow(await host.sessionsService()?.get?.(agentId))
}

function resolveNamedPerson(host: ActorOverlayHost, person: PersonValue): PersonValue {
  if (person.kind === 'user' && person.accountId) {
    const member = host.workspacePerson(person.accountId)
    return member?.name ? { ...person, name: member.name } : person
  }
  if (person.kind !== 'agent' || !person.agentId) return person
  const peeked = peekSessionPerson(host, person.agentId)
  return {
    ...person,
    ...(peeked.name ? { name: peeked.name } : {}),
    ...(peeked.mascot ? { mascot: peeked.mascot } : {}),
  }
}

export async function resolveCurrentPerson(host: ActorOverlayHost): Promise<PersonValue> {
  const aid = currentAgentTokenContext()?.callerAgentId?.trim() || currentAgentId()?.trim()
  if (!aid) {
    const accountId = currentAccountId()
    const member = accountId
      ? host.workspacePersonAsync
        ? await host.workspacePersonAsync(accountId)
        : host.workspacePerson(accountId)
      : null
    if (member?.name) return { kind: 'user', name: member.name, accountId }
    const name = (await readWorkspaceProfileAsync()).name.trim() || '用户'
    return { kind: 'user', name }
  }
  const peeked = await querySessionPerson(host, aid)
  return {
    kind: 'agent',
    name: peeked.name || aid.slice(0, 8),
    agentId: aid,
    ...(peeked.mascot ? { mascot: peeked.mascot } : {}),
  }
}

export async function stampRecordActor(host: ActorOverlayHost, collection: string, recordId: string) {
  const actor = await resolveCurrentPerson(host)
  const existing = await host.tags.recordMetaAsync(collection, recordId)
  await host.tags.writeRecordMetaAsync(collection, recordId, {
    ...(existing?.createdBy ? {} : { createdBy: actor }),
    updatedBy: appendPerson(existing?.updatedBy, actor),
  })
}

export async function touchRecordActor(host: ActorOverlayHost, collection: string, recordId: string) {
  await stampRecordActor(host, collection, recordId)
  if (getRuntimeCapabilities().isCloudMode) return
  try {
    const account = host.accountService()
    const workspaceId =
      (account?.store?.activeWorkspaceIdAsync
        ? await account.store.activeWorkspaceIdAsync()
        : account?.store?.activeWorkspaceId?.()) ?? ''
    if (!workspaceId || account?.workspaceLocation?.(workspaceId) !== 'cloud') {
      if (account?.markLocalAsync) await account.markLocalAsync(collection, recordId)
      else account?.markLocal?.(collection, recordId)
    }
  } catch {
    /* 没有账号服务时只记录创建人 */
  }
}

export function applyRecordPersonOverlay(
  host: ActorOverlayHost,
  spec: CollectionSpec,
  row: DbRecord,
): DbRecord {
  const enabled = resolveBuiltinFieldKeys(spec.schema?.builtins, spec.schema?.fields)
  const wantCreatedBy = enabled.has('createdBy')
  const wantUpdatedBy = enabled.has('updatedBy')
  if (!wantCreatedBy && !wantUpdatedBy) return row
  if (isBuiltinReadOnlyRow(spec.path, row)) {
    const official = { kind: 'user' as const, name: 'BIU官方', url: 'https://github.com/helloooooooooooooo97/biu' }
    return {
      ...row,
      ...(wantCreatedBy ? { createdBy: official } : {}),
      ...(wantUpdatedBy ? { updatedBy: [official] } : {}),
    }
  }
  const meta = host.tags.recordMeta(spec.path, row.id)
  const rawCreatedBy = typeof row.createdBy === 'string' ? row.createdBy.trim() : ''
  const rowCreatedBy = rawCreatedBy
    ? ({ kind: 'user', accountId: rawCreatedBy, name: rawCreatedBy } as PersonValue)
    : asPerson(row.createdBy)
  const preferredCreatedBy =
    meta?.createdBy && !(meta.createdBy.kind !== 'agent' && rowCreatedBy?.kind === 'agent')
      ? meta.createdBy
      : rowCreatedBy
  const resolvedCreatedBy =
    wantCreatedBy && preferredCreatedBy ? resolveNamedPerson(host, preferredCreatedBy) : null
  const rawEditors = wantUpdatedBy
    ? meta && asPersonList(meta.updatedBy).length
      ? asPersonList(meta.updatedBy)
      : asPersonList(row.updatedBy)
    : []
  const editors = rawEditors.map((item) => resolveNamedPerson(host, item))
  if (!resolvedCreatedBy && !editors.length) return row
  return {
    ...row,
    ...(resolvedCreatedBy ? { createdBy: resolvedCreatedBy } : {}),
    ...(editors.length ? { updatedBy: editors } : {}),
  }
}
