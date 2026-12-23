import type { Context } from 'cordis'
import { currentAccountId, currentRequestWorkspaceId } from '@biu/host-runtime/data-paths'
import { getAccountPort } from '@biu/host-runtime/ports'
import { getRuntimePolicy } from '@biu/host-runtime/runtime'
import type { SessionSummaryFilter } from '@biu/types/session'
import { DEFAULT_VIEW_ACCESS, type SessionViewAccessFn } from './record-helpers.ts'

export class SessionVisibilityController {
  private _viewAccess: SessionViewAccessFn = DEFAULT_VIEW_ACCESS
  private hasCustomViewAccess = false
  private cachedActiveWorkspaceId: string | null = null
  private cachedHomeWorkspaceId: string | null = null

  constructor(private readonly ctx: Context) {}

  get viewAccess(): SessionViewAccessFn {
    return this._viewAccess
  }

  set viewAccess(fn: SessionViewAccessFn) {
    this._viewAccess = fn
    this.hasCustomViewAccess = fn !== DEFAULT_VIEW_ACCESS
  }

  get customViewAccessInstalled(): boolean {
    return this.hasCustomViewAccess
  }

  collabStore() {
    return getAccountPort(this.ctx)?.store
  }

  authorization() {
    return getAccountPort(this.ctx)?.authorization
  }

  summaryCacheScopeKey(): string {
    const reqWs = currentRequestWorkspaceId().trim()
    if (reqWs && getRuntimePolicy().authzMode === 'rbac') return reqWs
    const filter = this.workspaceSummaryFilter()
    const wsId = reqWs || filter?.workspaceId?.trim() || ''
    if (!wsId) return ''
    const includeUnclaimed =
      Boolean(filter?.includeUnclaimed) && (!reqWs || filter?.workspaceId?.trim() === reqWs)
    return includeUnclaimed ? `${wsId}\0+u` : wsId
  }

  async summaryCacheScopeKeyAsync(): Promise<string> {
    const reqWs = currentRequestWorkspaceId().trim()
    if (reqWs && getRuntimePolicy().authzMode === 'rbac') return reqWs
    const filter = await this.workspaceSummaryFilterAsync()
    const wsId = reqWs || filter?.workspaceId?.trim() || ''
    if (!wsId) return ''
    const includeUnclaimed =
      Boolean(filter?.includeUnclaimed) && (!reqWs || filter?.workspaceId?.trim() === reqWs)
    return includeUnclaimed ? `${wsId}\0+u` : wsId
  }

  workspaceSummaryFilter(): SessionSummaryFilter | undefined {
    const reqWs = currentRequestWorkspaceId().trim()
    const rbac = getRuntimePolicy().authzMode === 'rbac'
    if (reqWs) {
      if (rbac) return { workspaceId: reqWs, includeUnclaimed: false }
      const includeUnclaimed = Boolean(
        !currentAccountId() && this.cachedHomeWorkspaceId && reqWs === this.cachedHomeWorkspaceId,
      )
      return { workspaceId: reqWs, includeUnclaimed }
    }
    if (rbac) return undefined
    const store = this.collabStore()
    const workspaceId = store?.peekActiveWorkspaceId?.()?.trim() || this.cachedActiveWorkspaceId || ''
    if (!workspaceId) return undefined
    const includeUnclaimed = Boolean(
      !currentAccountId() && this.cachedHomeWorkspaceId && workspaceId === this.cachedHomeWorkspaceId,
    )
    return { workspaceId, includeUnclaimed }
  }

  async workspaceSummaryFilterAsync(): Promise<SessionSummaryFilter | undefined> {
    const authorization = this.authorization()
    const actor = authorization ? await authorization.currentActorAsync() : null
    if (authorization && actor?.workspaceId) {
      return { workspaceId: actor.workspaceId, includeUnclaimed: false }
    }
    const rbac = getRuntimePolicy().authzMode === 'rbac'
    if (rbac && authorization && !actor) return undefined
    const store = this.collabStore()
    const workspaceId = store ? (await store.activeWorkspaceIdAsync?.()) ?? null : null
    if (!workspaceId) return undefined
    if (!currentRequestWorkspaceId().trim()) {
      this.cachedActiveWorkspaceId = workspaceId
    }
    let includeUnclaimed = false
    if (typeof store?.membershipAsync === 'function') {
      const membership = await store.membershipAsync()
      if (membership?.home) this.cachedHomeWorkspaceId = membership.home
      includeUnclaimed = Boolean(membership && !membership.strict && membership.active === membership.home)
    } else if (typeof store?.homeWorkspaceIdAsync === 'function') {
      const home = await store.homeWorkspaceIdAsync()
      if (home) this.cachedHomeWorkspaceId = home
      includeUnclaimed = Boolean(!currentAccountId() && workspaceId === home)
    }
    return { workspaceId, includeUnclaimed }
  }

  /** 没有协同账号时全部可见；有当前工作区时只留下本区会话，未认领的旧会话只在「本机」出现。 */
  inWorkspace(id: string, record?: { id?: unknown }): boolean {
    if (this._viewAccess(id, record)) return true
    const rbac = getRuntimePolicy().authzMode === 'rbac'
    if (rbac) return false
    const store = this.collabStore()
    if (!store) return true
    const active = store.peekActiveWorkspaceId?.()
    if (!active) return true
    return false
  }

  private async recordReadableAsync(id: string): Promise<boolean> {
    const store = this.collabStore()
    if (!store || typeof store.canReadRecordAsync !== 'function') return true
    return store.canReadRecordAsync('/agents', id)
  }

  /** Native async workspace & RBAC visibility check via SqlDriverPort. */
  async inWorkspaceAsync(id: string, record?: { id?: unknown }): Promise<boolean> {
    const authorization = this.authorization()
    const actor = authorization ? await authorization.currentActorAsync() : null
    if (authorization && actor) {
      const resource = {
        type: 'record' as const,
        workspaceId: actor.workspaceId,
        collection: '/agents',
        recordId: id,
      }
      const allowed = (await authorization.authorizeAsync(actor, 'resource:read', resource)).allowed
      if (allowed) return true
      return this._viewAccess(id, record)
    }
    const rbac = getRuntimePolicy().authzMode === 'rbac'
    if (rbac && authorization && !actor) return false
    const store = this.collabStore()
    if (!store) return rbac ? false : true
    const activeWs = (await store.activeWorkspaceIdAsync?.()) ?? null
    if (!activeWs) return rbac ? false : true
    if (this._viewAccess(id, record)) return true
    if (typeof store.membershipAsync === 'function') {
      const membership = await store.membershipAsync()
      const key = `/agents\t${id}`
      if (membership.mine.has(key)) return this.recordReadableAsync(id)
      if (membership.any.has(key)) return false
      if (membership.strict) return false
      if (membership.active !== membership.home) return false
      return this.recordReadableAsync(id)
    }
    if (
      typeof store.recordIdsAsync === 'function' &&
      typeof store.homeWorkspaceIdAsync === 'function' &&
      typeof store.isRecordTakenByOtherWorkspaceAsync === 'function'
    ) {
      const mine = await store.recordIdsAsync(activeWs, '/agents')
      if (mine.has(id)) return this.recordReadableAsync(id)
      if (currentAccountId()) return false
      const home = await store.homeWorkspaceIdAsync()
      if (activeWs !== home) return false
      if (await store.isRecordTakenByOtherWorkspaceAsync(activeWs, '/agents', id)) return false
      return this.recordReadableAsync(id)
    }
    return this.recordReadableAsync(id)
  }

  /** Batch workspace & RBAC visibility filter resolving actor/membership once per call instead of N times. */
  async filterVisibleAsync<T extends { id: string }>(
    listed: readonly T[],
    preloaded?: {
      authorization?: ReturnType<SessionVisibilityController['authorization']>
      actor?: Awaited<ReturnType<NonNullable<ReturnType<SessionVisibilityController['authorization']>>['currentActorAsync']>> | null
    },
  ): Promise<T[]> {
    if (!listed.length) return []
    const authorization = preloaded ? preloaded.authorization : this.authorization()
    const actor = preloaded ? preloaded.actor : authorization ? await authorization.currentActorAsync() : null
    if (authorization && actor) {
      const allowed = await Promise.all(
        listed.map(async (item) => {
          const resource = {
            type: 'record' as const,
            workspaceId: actor.workspaceId,
            collection: '/agents',
            recordId: item.id,
          }
          if ((await authorization.authorizeAsync(actor, 'resource:read', resource)).allowed) return true
          return this._viewAccess(item.id, item)
        }),
      )
      return listed.filter((_item, idx) => allowed[idx])
    }
    const rbac = getRuntimePolicy().authzMode === 'rbac'
    if (rbac && authorization && !actor) return []
    const store = this.collabStore()
    if (!store) return rbac ? [] : [...listed]
    const activeWs = (await store.activeWorkspaceIdAsync?.()) ?? null
    if (!activeWs) return rbac ? [] : [...listed]

    if (typeof store.membershipAsync === 'function') {
      const membership = await store.membershipAsync()
      const allowed = await Promise.all(
        listed.map(async (item) => {
          if (this._viewAccess(item.id, item)) return true
          const key = `/agents\t${item.id}`
          if (membership.mine.has(key)) return this.recordReadableAsync(item.id)
          if (membership.any.has(key)) return false
          if (membership.strict) return false
          if (membership.active !== membership.home) return false
          return this.recordReadableAsync(item.id)
        }),
      )
      return listed.filter((_item, idx) => allowed[idx])
    }
    if (
      typeof store.recordIdsAsync === 'function' &&
      typeof store.homeWorkspaceIdAsync === 'function' &&
      typeof store.isRecordTakenByOtherWorkspaceAsync === 'function'
    ) {
      const [mine, home] = await Promise.all([
        store.recordIdsAsync(activeWs, '/agents'),
        store.homeWorkspaceIdAsync(),
      ])
      const hasAcct = Boolean(currentAccountId())
      const allowed = await Promise.all(
        listed.map(async (item) => {
          if (this._viewAccess(item.id, item)) return true
          if (mine.has(item.id)) return this.recordReadableAsync(item.id)
          if (hasAcct) return false
          if (activeWs !== home) return false
          if (await store.isRecordTakenByOtherWorkspaceAsync!(activeWs, '/agents', item.id)) return false
          return this.recordReadableAsync(item.id)
        }),
      )
      return listed.filter((_item, idx) => allowed[idx])
    }
    const allowed = await Promise.all(
      listed.map(async (item) => this._viewAccess(item.id, item) || this.recordReadableAsync(item.id)),
    )
    return listed.filter((_item, idx) => allowed[idx])
  }

  async attachSessionAsync(id: string): Promise<void> {
    const store = this.collabStore()
    const workspaceId = store ? (await store.activeWorkspaceIdAsync?.()) ?? null : null
    if (!store || !workspaceId) return
    await store.attachAsync?.(workspaceId, '/agents', id)
  }
}
