import { currentTenantScope } from '@biu/host-runtime/data-paths'
import { getRuntimePolicy } from '@biu/host-runtime/runtime'
import { McpConnection } from '../client.ts'
import { incompleteReason } from '../config.ts'
import { CLOUD_STDIO_ERROR, type McpServerRow } from '../types.ts'
import type { McpConfigStore } from './config-store.ts'
import {
  maxGlobalMcpConnections,
  maxTenantMcpConnections,
  mcpIdleTimeoutMs,
  type ServerState,
} from './types-and-constants.ts'

export interface McpConnectionManagerCallbacks {
  onChanged: () => void
  rowAsync: (state: ServerState) => Promise<McpServerRow>
}

export class McpConnectionManager {
  private inFlightConnects = new Map<string, Promise<McpServerRow>>()
  private disposed = false

  constructor(
    private readonly store: McpConfigStore,
    private readonly cb: McpConnectionManagerCallbacks,
  ) {}

  getGaugeSnapshot() {
    return {
      connections: this.countActiveConnections(this.store.allBuckets),
      inFlightConnects: this.inFlightConnects.size,
      inFlightCalls: this.countInFlightCalls(this.store.allBuckets),
    }
  }

  private countInFlightCalls(buckets: Iterable<Map<string, ServerState>>): number {
    let total = 0
    for (const bucket of buckets) {
      for (const state of bucket.values()) {
        total += state.inFlightCalls
      }
    }
    return total
  }

  private countActiveConnections(buckets: Iterable<Map<string, ServerState>>, exclude?: ServerState): number {
    let count = 0
    for (const bucket of buckets) {
      for (const state of bucket.values()) {
        if (state.builtin || state === exclude) continue
        if (state.connection || state.status === 'connecting') count += 1
      }
    }
    return count
  }

  private async evictOldestIdleConnection(
    buckets: Iterable<Map<string, ServerState>>,
    exclude?: ServerState,
  ): Promise<boolean> {
    let victim: ServerState | undefined
    let oldestUsed = Infinity
    for (const bucket of buckets) {
      for (const state of bucket.values()) {
        if (state.builtin || state === exclude) continue
        if (!state.connection || state.inFlightCalls > 0) continue
        const used = state.lastUsedAt || state.connectedAt || 0
        if (used < oldestUsed) {
          oldestUsed = used
          victim = state
        }
      }
    }
    if (!victim?.connection) return false
    const conn = victim.connection
    victim.connection = undefined
    victim.status = 'idle'
    victim.connectedAt = 0
    victim.idleDisconnected = true
    await conn.close()
    this.cb.onChanged()
    return true
  }

  private async enforceConnectionLimits(bucket: Map<string, ServerState>, target: ServerState): Promise<void> {
    const tenantMax = maxTenantMcpConnections()
    while (this.countActiveConnections([bucket], target) >= tenantMax) {
      const evicted = await this.evictOldestIdleConnection([bucket], target)
      if (!evicted) {
        throw new Error(`mcp tenant connection limit reached (max ${tenantMax})`)
      }
    }
    const globalMax = maxGlobalMcpConnections()
    while (this.countActiveConnections(this.store.allBuckets, target) >= globalMax) {
      const evicted = await this.evictOldestIdleConnection(this.store.allBuckets, target)
      if (!evicted) {
        throw new Error(`mcp global connection limit reached (max ${globalMax})`)
      }
    }
  }

  async pruneIdleConnections(now = Date.now()): Promise<number> {
    const idleMs = mcpIdleTimeoutMs()
    let closed = 0
    for (const bucket of this.store.allBuckets) {
      for (const state of bucket.values()) {
        if (state.builtin || !state.connection || state.inFlightCalls > 0) continue
        const lastUsed = state.lastUsedAt || state.connectedAt || 0
        if (lastUsed > 0 && now - lastUsed >= idleMs) {
          const conn = state.connection
          state.connection = undefined
          state.status = 'idle'
          state.connectedAt = 0
          state.idleDisconnected = true
          await conn.close()
          closed += 1
        }
      }
    }
    if (closed > 0) this.cb.onChanged()
    return closed
  }

  async connect(id: string): Promise<McpServerRow> {
    const bucket = this.store.getServersBucket()
    const state = this.store.require(id)
    if (state.builtin) return this.cb.rowAsync(state)
    const inflightKey = `${currentTenantScope().key}\0${id}`
    const existing = this.inFlightConnects.get(inflightKey)
    if (existing) return existing
    const task = this.connectNow(id, state, bucket).finally(() => {
      if (this.inFlightConnects.get(inflightKey) === task) this.inFlightConnects.delete(inflightKey)
    })
    this.inFlightConnects.set(inflightKey, task)
    return task
  }

  private async connectNow(id: string, state: ServerState, bucket: Map<string, ServerState>): Promise<McpServerRow> {
    if (!getRuntimePolicy().allowHostProcess && state.config.transport === 'stdio') {
      state.status = 'error'
      state.error = CLOUD_STDIO_ERROR
      this.cb.onChanged()
      throw new Error(CLOUD_STDIO_ERROR)
    }
    const missing = incompleteReason(state.config)
    if (missing) {
      state.status = 'error'
      state.error = missing
      this.cb.onChanged()
      throw new Error(`mcp server not configured yet: ${id} — ${missing}`)
    }
    if (this.disposed) throw new Error('mcp service disposed')
    if (state.connection) await this.disconnect(id)
    await this.enforceConnectionLimits(bucket, state)
    const epoch = ++state.connectEpoch
    state.status = 'connecting'
    state.error = ''
    state.idleDisconnected = false
    this.cb.onChanged()
    let openedConnection: McpConnection | undefined
    try {
      const connection = await McpConnection.open(state.config)
      openedConnection = connection
      if (this.disposed || bucket.get(id) !== state || state.connectEpoch !== epoch) {
        await connection.close()
        throw new Error('mcp connect cancelled')
      }
      connection.onClosed((reason) => {
        // server 连上之后自己退出：留下痕迹，等下次显式 connect 再拉起。
        if (state.connection !== connection) return
        state.connection = undefined
        state.status = 'error'
        state.error = reason || 'mcp server closed'
        state.tools = []
        state.idleDisconnected = false
        this.cb.onChanged()
      })
      state.connection = connection
      const tools = await connection.listTools()
      if (
        this.disposed ||
        bucket.get(id) !== state ||
        state.connectEpoch !== epoch ||
        state.connection !== connection
      ) {
        await connection.close()
        if (state.connection === connection) state.connection = undefined
        throw new Error('mcp connect cancelled')
      }
      state.tools = tools
      state.status = 'ready'
      const now = Date.now()
      state.connectedAt = now
      state.lastUsedAt = now
      state.idleDisconnected = false
      state.error = ''
    } catch (error) {
      if (openedConnection) {
        await openedConnection.close().catch(() => undefined)
      }
      if (state.connection === openedConnection) {
        state.connection = undefined
      }
      if (bucket.get(id) === state && state.connectEpoch === epoch) {
        state.status = 'error'
        state.error = String(error instanceof Error ? error.message : error)
        state.tools = []
        state.connection = undefined
        state.idleDisconnected = false
        this.cb.onChanged()
      }
      throw error
    }
    this.cb.onChanged()
    return this.cb.rowAsync(state)
  }

  async disconnect(id: string): Promise<McpServerRow> {
    const state = this.store.require(id)
    if (state.builtin) throw new Error('cannot disconnect built-in echo server')
    state.connectEpoch += 1
    const conn = state.connection
    state.connection = undefined
    state.tools = []
    state.status = 'idle'
    state.connectedAt = 0
    state.idleDisconnected = false
    await conn?.close()
    this.cb.onChanged()
    return this.cb.rowAsync(state)
  }

  /** 重新拉取工具清单（server 端热更新了工具时用）。 */
  async refresh(id: string): Promise<McpServerRow> {
    const state = this.store.require(id)
    if (state.builtin) return this.cb.rowAsync(state)
    if (!state.connection) return this.connect(id)
    state.lastUsedAt = Date.now()
    state.tools = await state.connection.listTools()
    this.cb.onChanged()
    return this.cb.rowAsync(state)
  }

  async closeAll(): Promise<void> {
    this.disposed = true
    const toClose: McpConnection[] = []
    for (const bucket of [...this.store.allBuckets]) {
      for (const state of bucket.values()) {
        state.connectEpoch += 1
        if (state.connection) {
          toClose.push(state.connection)
          state.connection = undefined
        }
      }
    }
    await Promise.all(toClose.map((conn) => conn.close().catch(() => undefined)))
    this.store.clearAllState()
  }
}
