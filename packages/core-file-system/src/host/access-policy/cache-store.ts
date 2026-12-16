import { BoundedMap } from '@biu/web-client/cache'
import { currentAccountId, currentRequestWorkspaceId } from '@biu/host-runtime/data-paths'
import { getRuntimePolicy } from '@biu/host-runtime/runtime'
import type { AuthorizationPort } from '@biu/host-runtime/ports'
import { collectEffectivePublicRecordIds, collectEffectivePublicRecordIdsAsync } from '../share-payload.ts'
import { isRecordInWorkspace } from './scope-helpers.ts'
import {
  DEFAULT_CACHE_CAPACITY,
  asSyncAuthz,
  type AccessPolicyHost,
  type AccessReadScopeFrame,
  type CacheableActor,
  type OwnershipBucket,
  type PushdownAuthzSnapshot,
  type WorkspaceMembership,
} from './types.ts'

export class AccessPolicyCacheStore {
  readonly ownershipCache = new BoundedMap<string, Map<string, OwnershipBucket>>(DEFAULT_CACHE_CAPACITY)
  readonly externalCollaboratorCache = new BoundedMap<string, Set<string>>(DEFAULT_CACHE_CAPACITY)
  readonly ownerCache = new BoundedMap<string, Map<string, string>>(DEFAULT_CACHE_CAPACITY)
  readonly recordShareCache = new BoundedMap<string, Set<string>>(DEFAULT_CACHE_CAPACITY)
  readonly pushdownAuthzCache = new BoundedMap<string, PushdownAuthzSnapshot>(DEFAULT_CACHE_CAPACITY)
  private lastSharesVersion = -1
  private readScope: AccessReadScopeFrame | null = null

  constructor(private readonly host: AccessPolicyHost) {}

  getCacheStats() {
    return {
      ownership: { size: this.ownershipCache.size, maxSize: this.ownershipCache.maxSize },
      externalCollaborator: {
        size: this.externalCollaboratorCache.size,
        maxSize: this.externalCollaboratorCache.maxSize,
      },
      owner: { size: this.ownerCache.size, maxSize: this.ownerCache.maxSize },
      recordShare: { size: this.recordShareCache.size, maxSize: this.recordShareCache.maxSize },
      pushdownAuthz: { size: this.pushdownAuthzCache.size, maxSize: this.pushdownAuthzCache.maxSize },
    }
  }

  /**
   * 单次同步列表装饰 / 域切分作用域：
   * 将每行重复调用的 `activeWorkspaceId()`、`workspaceLocation()`、`shares.mutationVersion()` 与集合归属查找
   * 收敛为整个切片 1 次，彻底消除装饰阶段对 `accounts` / `collab_state` / `workspace_place` 的 N+1 查询。
   */
  withReadScope<T>(fn: () => T): T {
    if (this.readScope) return fn()
    this.readScope = {
      hasWorkspaceId: false,
      hasDeviceWorkspace: false,
      ownershipMaps: new Map(),
      externalSets: new Map(),
      shareSets: new Map(),
    }
    try {
      return fn()
    } finally {
      this.readScope = null
    }
  }

  isDeviceWorkspace(): boolean {
    const scope = this.readScope
    if (scope) {
      if (!scope.hasDeviceWorkspace) {
        scope.deviceWorkspace = this.host.deviceWorkspace()
        scope.hasDeviceWorkspace = true
      }
      return scope.deviceWorkspace!
    }
    return this.host.deviceWorkspace()
  }

  clearCaches(workspaceId?: string, collection?: string) {
    const ws = String(workspaceId ?? '').trim()
    const col = String(collection ?? '').trim()
    if (!ws && !col) {
      this.ownershipCache.clear()
      this.externalCollaboratorCache.clear()
      this.ownerCache.clear()
      this.recordShareCache.clear()
      this.pushdownAuthzCache.clear()
      return
    }
    const matches = (key: string) => {
      const firstTab = key.indexOf('\t')
      const secondTab = firstTab >= 0 ? key.indexOf('\t', firstTab + 1) : -1
      const keyWs = firstTab >= 0 ? key.slice(0, firstTab) : ''
      const keyCol =
        firstTab >= 0 ? (secondTab >= 0 ? key.slice(firstTab + 1, secondTab) : key.slice(firstTab + 1)) : key
      if (ws && keyWs && keyWs !== ws) return false
      if (col && keyCol !== col) return false
      return true
    }
    for (const cache of [
      this.ownershipCache,
      this.externalCollaboratorCache,
      this.ownerCache,
      this.recordShareCache,
      this.pushdownAuthzCache,
    ]) {
      for (const key of [...cache.keys()]) {
        if (matches(key)) cache.delete(key)
      }
    }
  }

  invalidateCollectionCaches(workspaceId: string, collection: string) {
    const key = `${workspaceId}\t${collection}`
    this.ownerCache.delete(key)
    this.ownershipCache.delete(key)
    this.externalCollaboratorCache.delete(key)
    this.recordShareCache.delete(key)
    const snapPrefix = `${key}\t`
    for (const k of [...this.pushdownAuthzCache.keys()]) {
      if (k.startsWith(snapPrefix)) this.pushdownAuthzCache.delete(k)
    }
  }

  clearShareCaches() {
    this.recordShareCache.clear()
    if (this.host.deviceWorkspace()) {
      this.pushdownAuthzCache.clear()
    }
  }

  cacheWorkspaceId(): string {
    const store = this.host.collabStore()
    return (
      currentRequestWorkspaceId().trim() ||
      String(store?.peekActiveWorkspaceId?.() ?? store?.activeWorkspaceId?.() ?? '').trim()
    )
  }

  resolveWorkspaceId(): string {
    const scope = this.readScope
    if (scope?.hasWorkspaceId) return scope.workspaceId!
    const fromRequest = currentRequestWorkspaceId().trim()
    let resolved = fromRequest
    if (!resolved) {
      const fromActor = asSyncAuthz(this.host.authorization())?.currentActor?.()?.workspaceId?.trim()
      if (fromActor) resolved = fromActor
      else if (getRuntimePolicy().allowImplicitActiveWorkspace) {
        const store = this.host.collabStore()
        resolved = String(store?.peekActiveWorkspaceId?.() ?? store?.activeWorkspaceId?.() ?? '').trim()
      }
    }
    if (scope) {
      scope.workspaceId = resolved
      scope.hasWorkspaceId = true
    }
    return resolved
  }

  async currentActorAsync(authorization?: AuthorizationPort): Promise<CacheableActor | null> {
    const auth = authorization ?? this.host.authorization()
    if (!auth) return null
    return auth.currentActorAsync()
  }

  async resolveWorkspaceIdAsync(): Promise<string> {
    const fromRequest = currentRequestWorkspaceId().trim()
    if (fromRequest) return fromRequest
    const actor = await this.currentActorAsync()
    const fromActor = actor?.workspaceId?.trim()
    if (fromActor) return fromActor
    if (getRuntimePolicy().allowImplicitActiveWorkspace) {
      const store = this.host.collabStore()
      if (store?.activeWorkspaceIdAsync) {
        return String((await store.activeWorkspaceIdAsync()) ?? '').trim()
      }
      return String(store?.activeWorkspaceId?.() ?? '').trim()
    }
    return ''
  }

  workspaceMembership(): WorkspaceMembership | null {
    const store = this.host.collabStore()
    if (!store?.membership || !this.resolveWorkspaceId()) return null
    return store.membership()
  }

  getOwnershipMap(workspaceId: string, collection: string): Map<string, OwnershipBucket> | null {
    const store = this.host.collabStore()
    if (!store?.collectionOwnership || !workspaceId) return null
    const key = `${workspaceId}\t${collection}`
    let map = this.ownershipCache.get(key)
    if (!map) {
      map = store.collectionOwnership(workspaceId, collection)
      this.ownershipCache.set(key, map)
    }
    return map
  }

  getOwnerMap(workspaceId: string, collection: string): Map<string, string> | null {
    const store = this.host.collabStore()
    if (!store?.collectionRecordOwners || !workspaceId) return null
    const key = `${workspaceId}\t${collection}`
    let map = this.ownerCache.get(key)
    if (!map) {
      map = store.collectionRecordOwners(workspaceId, collection)
      this.ownerCache.set(key, map)
    }
    return map
  }

  ownershipOf(collection: string, id: string): OwnershipBucket {
    const scope = this.readScope
    if (scope) {
      let map = scope.ownershipMaps.get(collection)
      if (map === undefined) {
        map = this.getOwnershipMap(this.resolveWorkspaceId(), collection)
        scope.ownershipMaps.set(collection, map)
      }
      return map ? (map.get(id) ?? 'personal') : 'personal'
    }
    const workspaceId = this.resolveWorkspaceId()
    const map = this.getOwnershipMap(workspaceId, collection)
    if (!map) return 'personal'
    return map.get(id) ?? 'personal'
  }

  hasExternalCollaborator(collection: string, id: string): boolean {
    const scope = this.readScope
    if (scope) {
      let set = scope.externalSets.get(collection)
      if (set === undefined) {
        const store = this.host.collabStore()
        const workspaceId = this.resolveWorkspaceId()
        if (!store?.collectionExternalCollaborators || !workspaceId) {
          set = null
        } else {
          const key = `${workspaceId}\t${collection}`
          set = this.externalCollaboratorCache.get(key) ?? null
          if (!set) {
            set = store.collectionExternalCollaborators(workspaceId, collection)
            this.externalCollaboratorCache.set(key, set)
          }
        }
        scope.externalSets.set(collection, set)
      }
      return set ? set.has(id) : false
    }
    const store = this.host.collabStore()
    const workspaceId = this.resolveWorkspaceId()
    if (!store?.collectionExternalCollaborators || !workspaceId) return false
    const key = `${workspaceId}\t${collection}`
    let set = this.externalCollaboratorCache.get(key)
    if (!set) {
      set = store.collectionExternalCollaborators(workspaceId, collection)
      this.externalCollaboratorCache.set(key, set)
    }
    return set.has(id)
  }

  recordOwner(collection: string, id: string): string {
    const workspaceId = this.resolveWorkspaceId()
    const map = this.getOwnerMap(workspaceId, collection)
    if (!map) return ''
    return map.get(id) ?? ''
  }

  recordShareIds(collection: string): Set<string> {
    const scope = this.readScope
    if (scope) {
      const hit = scope.shareSets.get(collection)
      if (hit) return hit
    }
    const sharesVer = typeof this.host.shares?.mutationVersion === 'function' ? this.host.shares.mutationVersion() : -1
    if (sharesVer !== this.lastSharesVersion) {
      this.recordShareCache.clear()
      this.lastSharesVersion = sharesVer
    }
    const workspaceId = this.resolveWorkspaceId()
    const key = `${workspaceId || this.cacheWorkspaceId()}\t${collection}`
    const cached = this.recordShareCache.get(key)
    if (cached) {
      if (scope) scope.shareSets.set(collection, cached)
      return cached
    }
    let ids = new Set<string>()
    try {
      ids = collectEffectivePublicRecordIds(
        this.host.shares,
        collection,
        workspaceId,
        this.host.collabStore() ?? undefined,
      )
    } catch {
      /* 分享库还没打开时按无分享处理 */
    }
    this.recordShareCache.set(key, ids)
    if (scope) scope.shareSets.set(collection, ids)
    return ids
  }

  hasPublicShare(collection: string, id: string): boolean {
    return this.recordShareIds(collection).has(id)
  }

  hasExternalAccess(collection: string, id: string): boolean {
    return this.hasPublicShare(collection, id) || this.hasExternalCollaborator(collection, id)
  }

  isCurrentActorExternal(): boolean {
    if (this.isDeviceWorkspace()) return false
    const authorization = asSyncAuthz(this.host.authorization())
    const actor = authorization?.currentActor?.()
    if (!authorization || !actor?.workspaceId || !actor.accountId) return false
    if (typeof authorization.membershipKind !== 'function') return false
    return authorization.membershipKind(actor.accountId, actor.workspaceId) !== 'member'
  }

  async getOwnershipMapAsync(workspaceId: string, collection: string): Promise<Map<string, OwnershipBucket> | null> {
    const store = this.host.collabStore()
    if (!workspaceId || (!store?.collectionOwnershipAsync && !store?.collectionOwnership)) return null
    const key = `${workspaceId}\t${collection}`
    let map = this.ownershipCache.get(key)
    if (!map) {
      map = store.collectionOwnershipAsync
        ? await store.collectionOwnershipAsync(workspaceId, collection)
        : store.collectionOwnership!(workspaceId, collection)
      this.ownershipCache.set(key, map)
    }
    return map
  }

  async getOwnerMapAsync(workspaceId: string, collection: string): Promise<Map<string, string> | null> {
    const store = this.host.collabStore()
    if (!workspaceId || (!store?.collectionRecordOwnersAsync && !store?.collectionRecordOwners)) return null
    const key = `${workspaceId}\t${collection}`
    let map = this.ownerCache.get(key)
    if (!map) {
      map = store.collectionRecordOwnersAsync
        ? await store.collectionRecordOwnersAsync(workspaceId, collection)
        : store.collectionRecordOwners!(workspaceId, collection)
      this.ownerCache.set(key, map)
    }
    return map
  }

  async getExternalCollaboratorsAsync(workspaceId: string, collection: string): Promise<Set<string> | null> {
    const store = this.host.collabStore()
    if (!workspaceId || (!store?.collectionExternalCollaboratorsAsync && !store?.collectionExternalCollaborators)) {
      return null
    }
    const key = `${workspaceId}\t${collection}`
    let set = this.externalCollaboratorCache.get(key)
    if (!set) {
      set = store.collectionExternalCollaboratorsAsync
        ? await store.collectionExternalCollaboratorsAsync(workspaceId, collection)
        : store.collectionExternalCollaborators!(workspaceId, collection)
      this.externalCollaboratorCache.set(key, set)
    }
    return set
  }

  async recordShareIdsAsync(collection: string, workspaceIdOverride?: string): Promise<Set<string>> {
    const sharesVer = typeof this.host.shares?.mutationVersion === 'function' ? this.host.shares.mutationVersion() : -1
    if (sharesVer !== this.lastSharesVersion) {
      this.recordShareCache.clear()
      this.lastSharesVersion = sharesVer
    }
    const workspaceId = workspaceIdOverride ?? (await this.resolveWorkspaceIdAsync())
    const key = `${workspaceId}\t${collection}`
    const cached = this.recordShareCache.get(key)
    if (cached) return cached
    let ids = new Set<string>()
    try {
      ids = await collectEffectivePublicRecordIdsAsync(
        this.host.shares,
        collection,
        workspaceId,
        this.host.collabStore() ?? undefined,
      )
    } catch {
      /* 分享库还没打开时按无分享处理 */
    }
    this.recordShareCache.set(key, ids)
    return ids
  }

  async warmCollectionOverlayAsync(collection: string, workspaceIdOverride?: string): Promise<void> {
    const workspaceId = workspaceIdOverride ?? (await this.resolveWorkspaceIdAsync())
    if (!workspaceId) return
    await Promise.all([
      this.getOwnershipMapAsync(workspaceId, collection),
      this.getOwnerMapAsync(workspaceId, collection),
      this.getExternalCollaboratorsAsync(workspaceId, collection),
      this.recordShareIdsAsync(collection, workspaceId),
    ])
  }

  async ownershipOfAsync(collection: string, id: string): Promise<OwnershipBucket> {
    const workspaceId = await this.resolveWorkspaceIdAsync()
    const map = await this.getOwnershipMapAsync(workspaceId, collection)
    if (!map) return 'personal'
    return map.get(id) ?? 'personal'
  }

  async recordOwnerAsync(collection: string, id: string): Promise<string> {
    const workspaceId = await this.resolveWorkspaceIdAsync()
    const map = await this.getOwnerMapAsync(workspaceId, collection)
    if (!map) return ''
    return map.get(id) ?? ''
  }

  async hasExternalCollaboratorAsync(collection: string, id: string): Promise<boolean> {
    const workspaceId = await this.resolveWorkspaceIdAsync()
    const set = await this.getExternalCollaboratorsAsync(workspaceId, collection)
    return set ? set.has(id) : false
  }

  async hasExternalAccessAsync(collection: string, id: string): Promise<boolean> {
    const shareIds = await this.recordShareIdsAsync(collection)
    if (shareIds.has(id)) return true
    return this.hasExternalCollaboratorAsync(collection, id)
  }

  async isRecordTakenByOtherWorkspaceAsync(collection: string, id: string): Promise<boolean> {
    const store = this.host.collabStore()
    const workspaceId = await this.resolveWorkspaceIdAsync()
    if (!workspaceId) return false
    if (store?.isRecordTakenByOtherWorkspaceAsync) {
      return store.isRecordTakenByOtherWorkspaceAsync(workspaceId, collection, id)
    }
    if (store?.isRecordTakenByOtherWorkspace) {
      return store.isRecordTakenByOtherWorkspace(workspaceId, collection, id)
    }
    return false
  }

  async isRecordInWorkspaceAsync(collection: string, id: string): Promise<boolean> {
    const store = this.host.collabStore()
    if (!store) return true
    const workspaceId = await this.resolveWorkspaceIdAsync()
    if (!workspaceId) return true
    const ownershipMap = await this.getOwnershipMapAsync(workspaceId, collection)
    if (ownershipMap) {
      if (ownershipMap.has(id)) return true
      if (currentAccountId()) return false
      const home = store.homeWorkspaceIdAsync
        ? await store.homeWorkspaceIdAsync()
        : store.homeWorkspaceId?.() ?? null
      if (workspaceId !== home) return false
      return !(await this.isRecordTakenByOtherWorkspaceAsync(collection, id))
    }
    const membership = store.membershipAsync ? await store.membershipAsync() : this.workspaceMembership()
    return !membership || isRecordInWorkspace(membership, collection, id)
  }

  async isCurrentActorExternalAsync(): Promise<boolean> {
    if (this.host.deviceWorkspace()) return false
    const authorization = this.host.authorization()
    const actor = await this.currentActorAsync(authorization)
    if (!authorization || !actor?.workspaceId || !actor.accountId) return false
    return (await authorization.membershipKindAsync(actor.accountId, actor.workspaceId)) !== 'member'
  }
}
