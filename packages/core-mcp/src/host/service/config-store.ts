import { readFileSync } from 'node:fs'
import { readFile } from 'node:fs/promises'
import type { Context } from 'cordis'
import { BoundedMap } from '@biu/web-client/cache'
import { getMcpEnvConfig } from '@biu/host-runtime'
import {
  currentAccountId,
  currentRequestWorkspaceId,
  currentTenantScope,
  dataHome,
} from '@biu/host-runtime/data-paths'
import { dataPath } from '@biu/host-storage/data-dir'
import { getSqlDriverPort, type SqlDriverPort } from '@biu/host-runtime/ports'
import { getRuntimeCapabilities } from '@biu/host-runtime/runtime'
import { TenantStateMap } from '@biu/host-runtime/tenant-state'
import {
  mcpConfigPath,
  readMcpConfig,
  readMcpConfigAsync,
  writeFileAtomicAsync,
  writeFileAtomicSync,
  writeMcpConfig,
  writeMcpConfigAsync,
  type McpServerConfig,
} from '../config.ts'
import {
  mutateConfigsSqlTxAsync,
  queryUserEnabledSqlAsync,
  queryWorkspaceConfigsSqlAsync,
  upsertUserEnabledSqlAsync,
} from './sql-persistence.ts'
import {
  MAX_USER_ENABLED_CACHE,
  MAX_WORKSPACE_CONFIGS_CACHE,
  MCP_DIAL_KEYS,
  cloneServerConfig,
  createIdleServerState,
  echoState,
  sanitizeAccountSegment,
  sanitizeWorkspaceSegment,
  type PersistedConfigMutation,
  type ServerState,
  type UserEnabledScope,
} from './types-and-constants.ts'

export class McpConfigStore {
  readonly defaultServers = new Map<string, ServerState>()
  readonly tenantServers: TenantStateMap<Map<string, ServerState>>
  readonly allBuckets = new Set<Map<string, ServerState>>()
  private workspaceConfigs = new BoundedMap<string, Map<string, McpServerConfig>>(MAX_WORKSPACE_CONFIGS_CACHE)
  private workspaceConfigsHits = 0
  private workspaceConfigsMisses = 0
  private workspaceRevisions = new Map<string, number>()
  private bucketRevisions = new WeakMap<Map<string, ServerState>, number>()
  private userEnabledCache = new BoundedMap<string, Map<string, boolean>>(MAX_USER_ENABLED_CACHE)
  private userEnabledCacheHits = 0
  private userEnabledCacheMisses = 0
  private configPathOverride: string | null

  constructor(private readonly ctx: Context) {
    this.configPathOverride = getMcpEnvConfig().configPath || null
    this.defaultServers.set('echo', echoState())
    this.allBuckets.add(this.defaultServers)
    this.tenantServers = new TenantStateMap(ctx, {
      onDispose: (bucket) => {
        this.allBuckets.delete(bucket)
        for (const state of bucket.values()) void state.connection?.close().catch(() => undefined)
      },
    })
  }

  getWorkspaceConfigsCacheStats() {
    return {
      size: this.workspaceConfigs.size,
      maxSize: this.workspaceConfigs.maxSize,
      hits: this.workspaceConfigsHits,
      misses: this.workspaceConfigsMisses,
    }
  }

  getUserEnabledCacheStats() {
    return {
      size: this.userEnabledCache.size,
      maxSize: this.userEnabledCache.maxSize,
      hits: this.userEnabledCacheHits,
      misses: this.userEnabledCacheMisses,
    }
  }

  handleWorkspaceDeleted(workspaceId: unknown): void {
    const safe = sanitizeWorkspaceSegment(String(workspaceId ?? ''))
    if (!safe) return
    this.workspaceConfigs.delete(safe)
    this.workspaceRevisions.delete(safe)
    for (const key of [...this.userEnabledCache.keys()]) {
      if (key.startsWith(`${safe}\0`)) this.userEnabledCache.delete(key)
    }
  }

  handleTenantRevoked(accountId: unknown, workspaceId: unknown): void {
    const safeAcc = sanitizeAccountSegment(String(accountId ?? ''))
    const safeWs = workspaceId ? sanitizeWorkspaceSegment(String(workspaceId)) : ''
    for (const key of [...this.userEnabledCache.keys()]) {
      const [ws, acc] = key.split('\0')
      if (safeAcc && acc !== safeAcc) continue
      if (safeWs && ws !== safeWs) continue
      this.userEnabledCache.delete(key)
    }
  }

  clearAllState(): void {
    this.defaultServers.clear()
    this.tenantServers.clear()
    this.allBuckets.clear()
    this.workspaceConfigs.clear()
    this.workspaceRevisions.clear()
    this.userEnabledCache.clear()
  }

  isTenantIsolated(): boolean {
    return getRuntimeCapabilities().isMultiTenant
  }

  isCloudOrPostgres(): boolean {
    return getRuntimeCapabilities().isCloudMode || getSqlDriverPort(this.ctx)?.isDistributed === true
  }

  cloudSqlDriver(): SqlDriverPort | null {
    const sql = getSqlDriverPort(this.ctx)
    if (!sql) return null
    if (getRuntimeCapabilities().isCloudMode || sql.isDistributed === true) return sql
    return null
  }

  currentWorkspaceSegment(): string {
    const raw = currentRequestWorkspaceId().trim() || currentTenantScope().workspaceId.trim()
    return sanitizeWorkspaceSegment(raw)
  }

  currentConfigPath(wsId = this.currentWorkspaceSegment()): string {
    if (!this.isTenantIsolated()) return this.configPathOverride ?? (this.configPathOverride = mcpConfigPath())
    if (!wsId) throw new Error('workspace scope is required in cloud runtime')
    return dataPath(dataHome(), 'mcp', `${wsId}.json`)
  }

  userEnabledScope(): UserEnabledScope | null {
    if (!this.isTenantIsolated()) return null
    const rawWorkspaceId = currentRequestWorkspaceId().trim() || currentTenantScope().workspaceId.trim()
    const rawAccountId = currentAccountId().trim() || currentTenantScope().accountId.trim()
    const wsId = sanitizeWorkspaceSegment(rawWorkspaceId)
    const accountId = sanitizeAccountSegment(rawAccountId)
    if (!wsId || !accountId) return null
    return { wsId, accountId, rawWorkspaceId, rawAccountId }
  }

  private userEnabledFilePath(wsId: string, accountId: string): string {
    return dataPath(dataHome(), 'mcp', `${wsId}.user-enabled`, `${accountId}.json`)
  }

  async loadWorkspaceConfigsFromSqlAsync(wsId: string): Promise<Map<string, McpServerConfig>> {
    const sql = this.cloudSqlDriver()
    if (!sql) return this.sharedConfigsForAsync(wsId)
    const fresh = await queryWorkspaceConfigsSqlAsync(sql, wsId)
    this.workspaceConfigs.set(wsId, fresh)
    this.workspaceRevisions.set(wsId, (this.workspaceRevisions.get(wsId) ?? 0) + 1)
    return fresh
  }

  async loadUserEnabledFromSqlAsync(wsId: string, accountId: string): Promise<Map<string, boolean>> {
    const sql = this.cloudSqlDriver()
    if (!sql) return this.loadUserEnabledMapAsync(wsId, accountId)
    const map = await queryUserEnabledSqlAsync(sql, wsId, accountId)
    this.userEnabledCache.set(`${wsId}\0${accountId}`, map)
    return map
  }

  async writeUserEnabledAsync(wsId: string, accountId: string, serverId: string, enabled: boolean): Promise<void> {
    const sql = this.cloudSqlDriver()
    if (sql) {
      await upsertUserEnabledSqlAsync(sql, wsId, accountId, serverId, enabled)
      this.setUserEnabledCacheEntry(wsId, accountId, serverId, enabled)
      return
    }
    if (this.isCloudOrPostgres()) {
      this.setUserEnabledCacheEntry(wsId, accountId, serverId, enabled)
      return
    }
    const map = await this.loadUserEnabledMapAsync(wsId, accountId)
    map.set(serverId, enabled)
    await writeFileAtomicAsync(
      this.userEnabledFilePath(wsId, accountId),
      JSON.stringify(Object.fromEntries(map), null, 2),
    )
  }

  private setUserEnabledCacheEntry(wsId: string, accountId: string, serverId: string, enabled: boolean): void {
    const key = `${wsId}\0${accountId}`
    let map = this.userEnabledCache.get(key)
    if (!map) {
      map = new Map<string, boolean>()
      this.userEnabledCache.set(key, map)
    }
    map.set(serverId, enabled)
  }

  async refreshCloudStateAsync(): Promise<void> {
    const sql = this.cloudSqlDriver()
    if (sql) {
      const wsId = this.isTenantIsolated() ? this.currentWorkspaceSegment() : 'default'
      if (this.isTenantIsolated() && !wsId) return
      await this.loadWorkspaceConfigsFromSqlAsync(wsId)
      const scope = this.userEnabledScope()
      if (scope) {
        await this.loadUserEnabledFromSqlAsync(scope.wsId, scope.accountId)
      }
      return
    }
    if (this.isCloudOrPostgres()) return
    if (this.isTenantIsolated()) {
      const wsId = this.currentWorkspaceSegment()
      if (!wsId) return
      await this.sharedConfigsForAsync(wsId)
      const scope = this.userEnabledScope()
      if (scope) {
        await this.loadUserEnabledMapAsync(scope.wsId, scope.accountId)
      }
    }
  }

  private populateUserEnabledFromRaw(raw: unknown, map: Map<string, boolean>): void {
    if (raw && typeof raw === 'object' && !Array.isArray(raw)) {
      for (const [k, v] of Object.entries(raw as Record<string, unknown>)) {
        if (typeof v === 'boolean') map.set(k, v)
      }
    }
  }

  loadUserEnabledMap(wsId: string, accountId: string): Map<string, boolean> {
    const key = `${wsId}\0${accountId}`
    const hit = this.userEnabledCache.get(key)
    if (hit) {
      this.userEnabledCacheHits += 1
      return hit
    }
    this.userEnabledCacheMisses += 1
    const map = new Map<string, boolean>()
    if (this.isCloudOrPostgres()) {
      this.userEnabledCache.set(key, map)
      return map
    }
    const filePath = this.userEnabledFilePath(wsId, accountId)
    try {
      const raw = JSON.parse(readFileSync(filePath, 'utf8')) as unknown
      this.populateUserEnabledFromRaw(raw, map)
    } catch {
      /* 忽略损坏或尚未创建的个人开关文件 */
    }
    this.userEnabledCache.set(key, map)
    return map
  }

  async loadUserEnabledMapAsync(wsId: string, accountId: string): Promise<Map<string, boolean>> {
    const key = `${wsId}\0${accountId}`
    const hit = this.userEnabledCache.get(key)
    if (hit) {
      this.userEnabledCacheHits += 1
      return hit
    }
    this.userEnabledCacheMisses += 1
    const map = new Map<string, boolean>()
    if (this.isCloudOrPostgres()) {
      this.userEnabledCache.set(key, map)
      return map
    }
    const filePath = this.userEnabledFilePath(wsId, accountId)
    try {
      const raw = JSON.parse(await readFile(filePath, 'utf8')) as unknown
      this.populateUserEnabledFromRaw(raw, map)
    } catch {
      /* 忽略损坏或尚未创建的个人开关文件 */
    }
    const existingAfterRead = this.userEnabledCache.get(key)
    if (existingAfterRead) return existingAfterRead
    this.userEnabledCache.set(key, map)
    return map
  }

  writeUserEnabled(wsId: string, accountId: string, serverId: string, enabled: boolean): void {
    const map = this.loadUserEnabledMap(wsId, accountId)
    map.set(serverId, enabled)
    if (this.cloudSqlDriver()) {
      void this.writeUserEnabledAsync(wsId, accountId, serverId, enabled).catch(() => undefined)
      return
    }
    if (this.isCloudOrPostgres()) {
      // Cloud mode without SqlDriverPort: stay strictly in-memory (zero Pod-local disk writes).
      return
    }
    writeFileAtomicSync(this.userEnabledFilePath(wsId, accountId), JSON.stringify(Object.fromEntries(map), null, 2))
  }

  sharedConfigsFor(wsId: string): Map<string, McpServerConfig> {
    let map = this.workspaceConfigs.get(wsId)
    if (map) {
      this.workspaceConfigsHits += 1
      return map
    }
    this.workspaceConfigsMisses += 1
    map = new Map<string, McpServerConfig>()
    if (!this.isCloudOrPostgres()) {
      for (const config of readMcpConfig(this.currentConfigPath(wsId))) {
        if (config.id === 'echo') continue
        map.set(config.id, config)
      }
    }
    this.workspaceConfigs.set(wsId, map)
    this.workspaceRevisions.set(wsId, (this.workspaceRevisions.get(wsId) ?? 0) + 1)
    return map
  }

  async sharedConfigsForAsync(wsId: string): Promise<Map<string, McpServerConfig>> {
    const hit = this.workspaceConfigs.get(wsId)
    if (hit) {
      this.workspaceConfigsHits += 1
      return hit
    }
    this.workspaceConfigsMisses += 1
    const map = new Map<string, McpServerConfig>()
    if (!this.isCloudOrPostgres()) {
      for (const config of await readMcpConfigAsync(this.currentConfigPath(wsId))) {
        if (config.id === 'echo') continue
        map.set(config.id, config)
      }
    }
    const existingAfterRead = this.workspaceConfigs.get(wsId)
    if (existingAfterRead) return existingAfterRead
    this.workspaceConfigs.set(wsId, map)
    this.workspaceRevisions.set(wsId, (this.workspaceRevisions.get(wsId) ?? 0) + 1)
    return map
  }

  private persistWorkspaceShared(wsId: string): void {
    if (this.isCloudOrPostgres()) {
      this.workspaceRevisions.set(wsId, (this.workspaceRevisions.get(wsId) ?? 0) + 1)
      return
    }
    const configs = [...this.sharedConfigsFor(wsId).values()]
    writeMcpConfig(configs, this.currentConfigPath(wsId))
    this.workspaceRevisions.set(wsId, (this.workspaceRevisions.get(wsId) ?? 0) + 1)
  }

  private async persistWorkspaceSharedAsync(wsId: string): Promise<void> {
    if (this.isCloudOrPostgres()) {
      this.workspaceRevisions.set(wsId, (this.workspaceRevisions.get(wsId) ?? 0) + 1)
      return
    }
    const configs = [...(await this.sharedConfigsForAsync(wsId)).values()]
    await writeMcpConfigAsync(configs, this.currentConfigPath(wsId))
    this.workspaceRevisions.set(wsId, (this.workspaceRevisions.get(wsId) ?? 0) + 1)
  }

  syncBucketFromWorkspace(bucket: Map<string, ServerState>, wsId: string): void {
    const shared = this.sharedConfigsFor(wsId)
    const rev = this.workspaceRevisions.get(wsId) ?? 0
    if (this.bucketRevisions.get(bucket) === rev) return
    if (!bucket.has('echo')) bucket.set('echo', echoState())
    for (const [id, state] of [...bucket.entries()]) {
      if (state.builtin) continue
      if (!shared.has(id)) {
        void state.connection?.close().catch(() => undefined)
        bucket.delete(id)
      }
    }
    for (const [id, config] of shared.entries()) {
      const existing = bucket.get(id)
      if (!existing) {
        bucket.set(id, createIdleServerState(cloneServerConfig(config)))
      } else {
        const dialChanged = MCP_DIAL_KEYS.some(
          (key) => JSON.stringify(existing.config[key]) !== JSON.stringify(config[key]),
        )
        existing.config = cloneServerConfig(config)
        if (dialChanged && existing.connection) {
          void existing.connection.close().catch(() => undefined)
          existing.connection = undefined
          existing.tools = []
          existing.status = 'idle'
          existing.connectedAt = 0
          existing.idleDisconnected = false
        }
      }
    }
    this.bucketRevisions.set(bucket, rev)
  }

  getServersBucket(): Map<string, ServerState> {
    if (!this.isTenantIsolated()) return this.defaultServers
    const wsId = this.currentWorkspaceSegment()
    if (!wsId) return new Map([['echo', echoState()]])
    const bucket = this.tenantServers.getOrCreate(() => {
      const created = new Map([['echo', echoState()]])
      this.allBuckets.add(created)
      return created
    })
    this.syncBucketFromWorkspace(bucket, wsId)
    return bucket
  }

  require(id: string): ServerState {
    const state = this.getServersBucket().get(id)
    if (!state) throw new Error(`unknown mcp server: ${id}`)
    return state
  }

  async restoreFromStorageAsync(): Promise<Map<string, ServerState> | null> {
    const sql = this.cloudSqlDriver()
    if (this.isTenantIsolated()) {
      const wsId = this.currentWorkspaceSegment()
      if (!wsId) return null
      if (sql) {
        await this.loadWorkspaceConfigsFromSqlAsync(wsId)
        const scope = this.userEnabledScope()
        if (scope) await this.loadUserEnabledFromSqlAsync(scope.wsId, scope.accountId)
      } else if (!this.isCloudOrPostgres()) {
        const fresh = new Map<string, McpServerConfig>()
        for (const config of await readMcpConfigAsync(this.currentConfigPath(wsId))) {
          if (config.id === 'echo') continue
          fresh.set(config.id, config)
        }
        this.workspaceConfigs.set(wsId, fresh)
        this.workspaceRevisions.set(wsId, (this.workspaceRevisions.get(wsId) ?? 0) + 1)
      }
    } else if (sql) {
      const fresh = await this.loadWorkspaceConfigsFromSqlAsync('default')
      for (const config of fresh.values()) {
        if (config.id === 'echo') continue
        this.defaultServers.set(config.id, createIdleServerState(config))
      }
    } else if (!this.isCloudOrPostgres()) {
      for (const config of await readMcpConfigAsync(this.currentConfigPath())) {
        if (config.id === 'echo') continue
        this.getServersBucket().set(config.id, createIdleServerState(config))
      }
    }
    return this.getServersBucket()
  }

  private persistDefaultToDisk(): void {
    if (this.isTenantIsolated()) {
      const wsId = this.currentWorkspaceSegment()
      if (!wsId) throw new Error('workspace scope is required in cloud runtime')
      this.persistWorkspaceShared(wsId)
      return
    }
    if (this.isCloudOrPostgres()) return
    const servers = [...this.defaultServers.values()].filter((state) => !state.builtin).map((state) => state.config)
    writeMcpConfig(servers, this.currentConfigPath())
  }

  private async persistDefaultToDiskAsync(): Promise<void> {
    if (this.isTenantIsolated()) {
      const wsId = this.currentWorkspaceSegment()
      if (!wsId) throw new Error('workspace scope is required in cloud runtime')
      await this.persistWorkspaceSharedAsync(wsId)
      return
    }
    if (this.isCloudOrPostgres()) return
    const servers = [...this.defaultServers.values()].filter((state) => !state.builtin).map((state) => state.config)
    await writeMcpConfigAsync(servers, this.currentConfigPath())
  }

  private applyTenantBucketMemoryUpdate(wsId: string, op: PersistedConfigMutation): void {
    const servers = this.getServersBucket()
    if (op.set?.state) {
      op.set.state.config = op.set.config
      this.bucketRevisions.set(servers, this.workspaceRevisions.get(wsId) ?? 0)
    } else if (op.deleteId && !op.set) {
      servers.delete(op.deleteId)
      this.bucketRevisions.set(servers, this.workspaceRevisions.get(wsId) ?? 0)
    } else {
      this.syncBucketFromWorkspace(servers, wsId)
    }
  }

  private applyDefaultBucketMemoryUpdate(op: PersistedConfigMutation): void {
    if (op.deleteId) this.defaultServers.delete(op.deleteId)
    if (op.set) {
      if (op.set.state) op.set.state.config = op.set.config
      else this.defaultServers.set(op.set.id, createIdleServerState(op.set.config))
    }
  }

  private syncUserEnabledCacheForMutation(wsId: string, op: PersistedConfigMutation, writeDisk: boolean): void {
    if (op.migrateEnabledFromId && op.set) {
      const fromId = op.migrateEnabledFromId
      const toId = op.set.id
      for (const [key, map] of this.userEnabledCache) {
        if (!key.startsWith(`${wsId}\0`) || !map.has(fromId)) continue
        const prev = map.get(fromId)!
        map.delete(fromId)
        map.set(toId, prev)
        if (writeDisk) {
          const acc = key.slice(wsId.length + 1)
          this.writeUserEnabled(wsId, acc, toId, prev)
        }
      }
    } else if (op.deleteId && !op.set) {
      for (const [key, map] of this.userEnabledCache) {
        if (key.startsWith(`${wsId}\0`)) map.delete(op.deleteId)
      }
    }
    if (op.set?.initialUserEnabled !== undefined) {
      const scope = this.userEnabledScope()
      if (scope) {
        if (writeDisk) {
          this.writeUserEnabled(scope.wsId, scope.accountId, op.set.id, op.set.initialUserEnabled)
        } else {
          const map = this.loadUserEnabledMap(scope.wsId, scope.accountId)
          map.set(op.set.id, op.set.initialUserEnabled)
        }
      }
    }
  }

  private async syncUserEnabledCacheForMutationAsync(
    wsId: string,
    op: PersistedConfigMutation,
    writeDisk: boolean,
  ): Promise<void> {
    if (op.migrateEnabledFromId && op.set) {
      const fromId = op.migrateEnabledFromId
      const toId = op.set.id
      for (const [key, map] of this.userEnabledCache) {
        if (!key.startsWith(`${wsId}\0`) || !map.has(fromId)) continue
        const prev = map.get(fromId)!
        map.delete(fromId)
        map.set(toId, prev)
        if (writeDisk) {
          const acc = key.slice(wsId.length + 1)
          await this.writeUserEnabledAsync(wsId, acc, toId, prev)
        }
      }
    } else if (op.deleteId && !op.set) {
      for (const [key, map] of this.userEnabledCache) {
        if (key.startsWith(`${wsId}\0`)) map.delete(op.deleteId)
      }
    }
    if (op.set?.initialUserEnabled !== undefined) {
      const scope = this.userEnabledScope()
      if (scope) {
        if (writeDisk) {
          await this.writeUserEnabledAsync(scope.wsId, scope.accountId, op.set.id, op.set.initialUserEnabled)
        } else {
          const map = await this.loadUserEnabledMapAsync(scope.wsId, scope.accountId)
          map.set(op.set.id, op.set.initialUserEnabled)
        }
      }
    }
  }

  async mutatePersistedConfigsAsync(op: PersistedConfigMutation): Promise<void> {
    const sql = this.cloudSqlDriver()
    if (sql) {
      const wsId = this.isTenantIsolated() ? this.currentWorkspaceSegment() : 'default'
      if (this.isTenantIsolated() && !wsId) throw new Error('workspace scope is required in cloud runtime')
      await mutateConfigsSqlTxAsync(sql, wsId, op, this.userEnabledScope())
      // Update local memory caches to match persisted SQL state
      if (this.isTenantIsolated()) {
        const shared = await this.sharedConfigsForAsync(wsId)
        if (op.deleteId) shared.delete(op.deleteId)
        if (op.set) shared.set(op.set.id, op.set.config)
        this.workspaceRevisions.set(wsId, (this.workspaceRevisions.get(wsId) ?? 0) + 1)
        await this.syncUserEnabledCacheForMutationAsync(wsId, op, false)
        this.applyTenantBucketMemoryUpdate(wsId, op)
      } else {
        this.applyDefaultBucketMemoryUpdate(op)
      }
      return
    }
    if (this.isTenantIsolated()) {
      const wsId = this.currentWorkspaceSegment()
      if (!wsId) throw new Error('workspace scope is required in cloud runtime')
      const shared = await this.sharedConfigsForAsync(wsId)
      if (op.deleteId) shared.delete(op.deleteId)
      if (op.set) shared.set(op.set.id, op.set.config)
      await this.persistWorkspaceSharedAsync(wsId)
      await this.syncUserEnabledCacheForMutationAsync(wsId, op, true)
      this.applyTenantBucketMemoryUpdate(wsId, op)
      return
    }
    this.applyDefaultBucketMemoryUpdate(op)
    await this.persistDefaultToDiskAsync()
  }

  mutatePersistedConfigs(op: PersistedConfigMutation): void {
    if (this.cloudSqlDriver()) {
      void this.mutatePersistedConfigsAsync(op).catch(() => undefined)
      // Also eagerly apply in-memory updates so synchronous callers see the new entry immediately
      if (this.isTenantIsolated()) {
        const wsId = this.currentWorkspaceSegment()
        if (!wsId) throw new Error('workspace scope is required in cloud runtime')
        const shared = this.sharedConfigsFor(wsId)
        if (op.deleteId) shared.delete(op.deleteId)
        if (op.set) shared.set(op.set.id, op.set.config)
        this.workspaceRevisions.set(wsId, (this.workspaceRevisions.get(wsId) ?? 0) + 1)
        this.applyTenantBucketMemoryUpdate(wsId, op)
      } else {
        this.applyDefaultBucketMemoryUpdate(op)
      }
      return
    }
    if (this.isTenantIsolated()) {
      const wsId = this.currentWorkspaceSegment()
      if (!wsId) throw new Error('workspace scope is required in cloud runtime')
      const shared = this.sharedConfigsFor(wsId)
      if (op.deleteId) shared.delete(op.deleteId)
      if (op.set) shared.set(op.set.id, op.set.config)
      this.persistWorkspaceShared(wsId)
      this.syncUserEnabledCacheForMutation(wsId, op, true)
      this.applyTenantBucketMemoryUpdate(wsId, op)
      return
    }
    this.applyDefaultBucketMemoryUpdate(op)
    this.persistDefaultToDisk()
  }
}
