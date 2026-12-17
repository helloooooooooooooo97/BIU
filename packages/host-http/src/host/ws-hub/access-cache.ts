import type { Context } from 'cordis'
import { runWithAccount, runWithRequestWorkspace } from '@biu/host-runtime/data-paths'
import { getAccountPort } from '@biu/host-runtime/ports'
import { deliverTenantEvent, type SocketMeta } from '../http-ws-auth.ts'
import {
  RECENT_AUTH_CACHE_MAX_ENTRIES,
  SESSION_CACHE_MAX_ENTRIES,
  SESSION_READ_CACHE_TTL_MS,
  SESSION_TENANT_CACHE_TTL_MS,
  SESSION_VISIBILITY_CACHE_MAX_ENTRIES,
  type RecordAccessSnapshot,
  type SessionVisibility,
  type TenantPredicate,
  type WsRingFrame,
} from './types.ts'

export class WsAccessCache {
  private readonly sessionReadCache = new Map<string, { allowed: boolean; expiresAt: number }>()
  private sessionReadCacheHits = 0
  private sessionReadCacheMisses = 0
  private readonly sessionVisibilityCache = new Map<string, SessionVisibility>()
  private readonly sessionTenantCache = new Map<string, { workspaceId: string; accountId: string; expiresAt: number }>()
  readonly recentlyValidatedTokens = new Map<string, { accountId: string; verifiedAt: number }>()
  readonly recentlyValidatedMembers = new Map<string, number>()

  constructor(private readonly ctx: Context) {}

  getSessionVisibilityCacheStats(): { size: number; maxSize: number } {
    return { size: this.sessionVisibilityCache.size, maxSize: SESSION_VISIBILITY_CACHE_MAX_ENTRIES }
  }

  getSessionTenantCacheStats(): { size: number; maxSize: number } {
    return { size: this.sessionTenantCache.size, maxSize: SESSION_CACHE_MAX_ENTRIES }
  }

  getRecentAuthCacheStats(): {
    tokens: { size: number; maxSize: number }
    members: { size: number; maxSize: number }
  } {
    return {
      tokens: { size: this.recentlyValidatedTokens.size, maxSize: RECENT_AUTH_CACHE_MAX_ENTRIES },
      members: { size: this.recentlyValidatedMembers.size, maxSize: RECENT_AUTH_CACHE_MAX_ENTRIES },
    }
  }

  getSessionReadCacheStats(): { size: number; maxSize: number; hits: number; misses: number } {
    return {
      size: this.sessionReadCache.size,
      maxSize: SESSION_CACHE_MAX_ENTRIES,
      hits: this.sessionReadCacheHits,
      misses: this.sessionReadCacheMisses,
    }
  }

  markTokenRecentlyValidated(token: string, accountId: string, now = Date.now()): void {
    if (!token || !accountId) return
    this.recentlyValidatedTokens.delete(token)
    if (this.recentlyValidatedTokens.size >= RECENT_AUTH_CACHE_MAX_ENTRIES) {
      const oldest = this.recentlyValidatedTokens.keys().next().value
      if (oldest !== undefined) this.recentlyValidatedTokens.delete(oldest)
    }
    this.recentlyValidatedTokens.set(token, { accountId, verifiedAt: now })
  }

  markMemberRecentlyValidated(memberKey: string, now = Date.now()): void {
    this.recentlyValidatedMembers.delete(memberKey)
    if (this.recentlyValidatedMembers.size >= RECENT_AUTH_CACHE_MAX_ENTRIES) {
      const oldest = this.recentlyValidatedMembers.keys().next().value
      if (oldest !== undefined) this.recentlyValidatedMembers.delete(oldest)
    }
    this.recentlyValidatedMembers.set(memberKey, now)
  }

  clearAuthzCaches(): void {
    this.sessionReadCache.clear()
    this.sessionVisibilityCache.clear()
    this.recentlyValidatedTokens.clear()
    this.recentlyValidatedMembers.clear()
  }

  clearTokensForAccount(accountId: string): void {
    for (const [token, entry] of this.recentlyValidatedTokens) {
      if (entry.accountId === accountId) this.recentlyValidatedTokens.delete(token)
    }
  }

  evictSessionReadCache(predicate: TenantPredicate): void {
    for (const key of this.sessionReadCache.keys()) {
      const firstSep = key.indexOf('\0')
      const lastSep = key.lastIndexOf('\0')
      if (firstSep < 0 || lastSep <= firstSep) {
        this.sessionReadCache.delete(key)
        continue
      }
      const workspaceId = key.slice(0, firstSep)
      const accountId = key.slice(lastSep + 1)
      if (predicate({ workspaceId, accountId })) {
        this.sessionReadCache.delete(key)
      }
    }
    for (const [key, entry] of this.sessionVisibilityCache) {
      const sep = key.indexOf('\0')
      if (sep < 0) {
        this.sessionVisibilityCache.delete(key)
        continue
      }
      const workspaceId = key.slice(0, sep)
      const ownerId = entry.kind === 'private' ? entry.ownerAccountId : undefined
      if (predicate({ workspaceId, accountId: ownerId }) || predicate({ workspaceId })) {
        this.sessionVisibilityCache.delete(key)
      } else if (entry.kind === 'shared-accounts') {
        for (const accId of entry.allowedAccounts) {
          if (predicate({ workspaceId, accountId: accId })) {
            this.sessionVisibilityCache.delete(key)
            break
          }
        }
      }
    }
    for (const [token, entry] of this.recentlyValidatedTokens) {
      if (predicate({ accountId: entry.accountId })) {
        this.recentlyValidatedTokens.delete(token)
      }
    }
    for (const key of this.recentlyValidatedMembers.keys()) {
      const sep = key.indexOf('\0')
      if (sep < 0) {
        this.recentlyValidatedMembers.delete(key)
        continue
      }
      const accountId = key.slice(0, sep)
      const workspaceId = key.slice(sep + 1)
      if (predicate({ accountId, workspaceId })) {
        this.recentlyValidatedMembers.delete(key)
      }
    }
  }

  getCachedSessionTenant(sessionId: string, now = Date.now()): { workspaceId: string; accountId: string } | null {
    const cached = this.sessionTenantCache.get(sessionId)
    return cached && cached.expiresAt > now ? cached : null
  }

  async resolveSessionTenantAsync(sessionId: string): Promise<{ workspaceId: string; accountId: string } | null> {
    const now = Date.now()
    const cached = this.sessionTenantCache.get(sessionId)
    if (cached && cached.expiresAt > now) return cached
    const store = getAccountPort(this.ctx)?.store
    const tenant = store?.tenantForRecordAsync
      ? await store.tenantForRecordAsync('/agents', sessionId)
      : null
    if (!tenant?.workspaceId && !tenant?.accountId) return null
    const entry = {
      workspaceId: tenant?.workspaceId ?? '',
      accountId: tenant?.accountId ?? '',
      expiresAt: now + SESSION_TENANT_CACHE_TTL_MS,
    }
    if (this.sessionTenantCache.size >= SESSION_CACHE_MAX_ENTRIES) {
      const oldest = this.sessionTenantCache.keys().next().value
      if (oldest !== undefined) this.sessionTenantCache.delete(oldest)
    }
    this.sessionTenantCache.set(sessionId, entry)
    return entry
  }

  getCachedSessionVisibility(workspaceId: string, sessionId: string, now = Date.now()): SessionVisibility | null {
    const key = `${workspaceId}\0${sessionId}`
    const cached = this.sessionVisibilityCache.get(key)
    return cached && cached.expiresAt > now ? cached : null
  }

  async resolveSessionVisibilityAsync(
    workspaceId: string,
    sessionId: string,
    ownerAccountId: string,
  ): Promise<SessionVisibility> {
    const now = Date.now()
    const key = `${workspaceId}\0${sessionId}`
    const cached = this.sessionVisibilityCache.get(key)
    if (cached && cached.expiresAt > now) return cached

    const store = getAccountPort(this.ctx)?.store as
      | {
          recordAccessAsync?: (actorId: string, collection: string, recordId: string) => Promise<RecordAccessSnapshot>
        }
      | undefined
    let resolved: SessionVisibility = { kind: 'dynamic', expiresAt: now + SESSION_READ_CACHE_TTL_MS }

    if (ownerAccountId && typeof store?.recordAccessAsync === 'function') {
      try {
        const access = await runWithAccount(ownerAccountId, () =>
          runWithRequestWorkspace(workspaceId, () => store.recordAccessAsync!(ownerAccountId, '/agents', sessionId)),
        )
        const ownerId = String(access?.ownerId || ownerAccountId).trim()
        if (access?.private === true && access.scope === 'personal' && ownerId) {
          resolved = { kind: 'private', ownerAccountId: ownerId, expiresAt: now + SESSION_READ_CACHE_TTL_MS }
        } else if (
          access?.scope === 'shared' &&
          ownerId &&
          (!access.memberViews || access.memberViews.length === 0) &&
          (!access.channels || access.channels.length === 0) &&
          (!access.inheritance?.hasParent || access.inheritance.mode !== 'inherit')
        ) {
          const allowedAccounts = new Set<string>([ownerId])
          for (const person of access.people ?? []) {
            if (person?.id) allowedAccounts.add(person.id)
          }
          resolved = { kind: 'shared-accounts', allowedAccounts, expiresAt: now + SESSION_READ_CACHE_TTL_MS }
        }
      } catch {
        resolved = { kind: 'dynamic', expiresAt: now + SESSION_READ_CACHE_TTL_MS }
      }
    }

    if (this.sessionVisibilityCache.size >= SESSION_VISIBILITY_CACHE_MAX_ENTRIES) {
      const oldest = this.sessionVisibilityCache.keys().next().value
      if (oldest !== undefined) this.sessionVisibilityCache.delete(oldest)
    }
    this.sessionVisibilityCache.set(key, resolved)
    return resolved
  }

  async canAccountReadSessionAsync(
    workspaceId: string,
    sessionId: string,
    targetAccountId: string,
  ): Promise<boolean> {
    if (!targetAccountId || !workspaceId || !sessionId) return false
    const store = getAccountPort(this.ctx)?.store
    if (!store?.canReadRecordAsync) return false
    const key = `${workspaceId}\0${sessionId}\0${targetAccountId}`
    const now = Date.now()
    const cached = this.sessionReadCache.get(key)
    if (cached && cached.expiresAt > now) {
      this.sessionReadCacheHits += 1
      return cached.allowed
    }
    this.sessionReadCacheMisses += 1
    let allowed = false
    try {
      allowed = await runWithAccount(targetAccountId, () =>
        runWithRequestWorkspace(workspaceId, () => store.canReadRecordAsync!('/agents', sessionId)),
      )
    } catch {
      allowed = false
    }
    if (this.sessionReadCache.size >= SESSION_CACHE_MAX_ENTRIES) {
      const oldest = this.sessionReadCache.keys().next().value
      if (oldest !== undefined) this.sessionReadCache.delete(oldest)
    }
    this.sessionReadCache.set(key, { allowed, expiresAt: now + SESSION_READ_CACHE_TTL_MS })
    return allowed
  }

  async canSocketReceiveFrameAsync(meta: SocketMeta, frame: WsRingFrame): Promise<boolean> {
    if (!deliverTenantEvent(meta, frame.type, { workspaceId: frame.workspaceId, accountId: frame.accountId })) {
      return false
    }
    if (frame.accountScopedDb && meta.accountId && meta.accountId !== frame.accountId) {
      return false
    }
    const store = getAccountPort(this.ctx)?.store
    if (
      !frame.isGlobal &&
      frame.workspaceId &&
      frame.type !== 'database' &&
      frame.sessionId &&
      store?.canReadRecordAsync
    ) {
      const visibility = await this.resolveSessionVisibilityAsync(frame.workspaceId, frame.sessionId, frame.accountId)
      if (visibility.kind === 'private') {
        return meta.accountId === visibility.ownerAccountId && meta.workspaceId === frame.workspaceId
      }
      if (visibility.kind === 'shared-accounts') {
        return Boolean(
          meta.accountId && visibility.allowedAccounts.has(meta.accountId) && meta.workspaceId === frame.workspaceId,
        )
      }
      if ((frame.accountId && meta.accountId === frame.accountId) || (!frame.accountId && !meta.accountId)) {
        return true
      }
      return Boolean(
        meta.accountId && (await this.canAccountReadSessionAsync(frame.workspaceId, frame.sessionId, meta.accountId)),
      )
    }
    return true
  }
}
