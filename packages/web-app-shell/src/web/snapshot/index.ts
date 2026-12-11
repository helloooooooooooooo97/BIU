import ReconnectingWebSocket from 'partysocket/ws'
import { openDB, type IDBPDatabase } from 'idb'
import { subscribeLocale } from '@biu/public-i18n'
import { BoundedMap, registerWorkspaceCache } from '@biu/web-client/cache'
import { isStorageAvailable, readAccountToken, readActiveWorkspaceId } from '@biu/web-client/storage'
import { apiFetch } from '@biu/web-client/api-client'
import { onAppEvent } from '@biu/web-client/app-events'
import { reportClientError } from '@biu/web-client/event-log'
import { recordPerfSample } from '@biu/web-client/perf-rum'
import { getWorkspaceEndpoint, resolveWorkspaceWsUrl, subscribeWorkspaceEndpoint } from '@biu/web-client/workspace-transport'
import { useSyncExternalStore } from 'react'
import { Service, type Context } from 'cordis'

export interface PluginRow {
  id: string
  name: string
  layer: string
  blurb: string
  inject: string[]
  togglable: boolean
  enabled: boolean
  state: string
  /** cordis.plugins.json 的 web 入口 */
  web?: string
  packageName?: string
}

export interface Snapshot {
  seq?: number
  plugins: PluginRow[]
  /** File System 已登记表，启动时随 snapshot 一起到，导航不必再等一轮 /api/db/stat。 */
  collections?: Array<{
    id: string
    path: string
    kind?: string
    label: string
    view?: { moduleId?: string; route?: string; title?: string; blurb?: string; order?: number; icon?: string } | null
  }>
}

const empty: Snapshot = { seq: 0, plugins: [], collections: [] }
const SNAPSHOT_IDB_NAME = 'keyval-store'
const SNAPSHOT_IDB_STORE = 'keyval'
const SNAPSHOT_IDB_PREFIX = 'biu:snapshot:v1:'
const SNAPSHOT_SEED_KEY = Symbol.for('biu.snapshotSeed')
const SNAPSHOT_SEED_MAX_AGE_MS = 15_000
const MAX_TRACKED_WS_CURSORS = 32

type SnapshotSeedEntry = {
  scopeKey: string
  createdAt: number
  promise: Promise<Response | null>
}

let snapshotDbPromise: Promise<IDBPDatabase | null> | null = null

function openSnapshotDb(): Promise<IDBPDatabase | null> {
  if (typeof indexedDB === 'undefined') return Promise.resolve(null)
  if (!snapshotDbPromise) {
    snapshotDbPromise = openDB(SNAPSHOT_IDB_NAME, 1, {
      upgrade(db) {
        if (!db.objectStoreNames.contains(SNAPSHOT_IDB_STORE)) {
          db.createObjectStore(SNAPSHOT_IDB_STORE)
        }
      },
    }).catch(() => {
      snapshotDbPromise = null
      return null
    })
  }
  return snapshotDbPromise
}

async function idbGet<T>(key: string): Promise<T | undefined> {
  const db = await openSnapshotDb()
  if (!db) return undefined
  return (await db.get(SNAPSHOT_IDB_STORE, key)) as T | undefined
}

async function idbSet(key: string, value: unknown): Promise<void> {
  const db = await openSnapshotDb()
  if (!db) return
  await db.put(SNAPSHOT_IDB_STORE, value, key)
}

function getSnapshotSeedBag(): Record<symbol, SnapshotSeedEntry | undefined> {
  return globalThis as Record<symbol, SnapshotSeedEntry | undefined>
}

export function resetSnapshotSeed(): void {
  delete getSnapshotSeedBag()[SNAPSHOT_SEED_KEY]
}

registerWorkspaceCache('web-snapshot-seed', resetSnapshotSeed)

function currentSnapshotScopeKey(): string {
  const ep = getWorkspaceEndpoint()
  const ws = ep.workspaceId || readCurrentWorkspaceId()
  return `${ep.mode}|${ep.origin}|${ws}`
}

export function seedSnapshotFetch(): void {
  if (typeof window === 'undefined') return
  if (!hasAccountToken() && !isLandingPreview()) return
  const scopeKey = currentSnapshotScopeKey()
  const bag = getSnapshotSeedBag()
  const existing = bag[SNAPSHOT_SEED_KEY]
  const now = Date.now()
  if (existing && existing.scopeKey === scopeKey && now - existing.createdAt <= SNAPSHOT_SEED_MAX_AGE_MS) {
    return
  }
  const promise = apiFetch('/api/snapshot', { headers: snapshotRequestHeaders() }).catch(() => null)
  bag[SNAPSHOT_SEED_KEY] = { scopeKey, createdAt: now, promise }
}

function consumeSeededSnapshot(scopeKey: string): Promise<Response | null> | null {
  const bag = getSnapshotSeedBag()
  const entry = bag[SNAPSHOT_SEED_KEY]
  delete bag[SNAPSHOT_SEED_KEY]
  if (!entry || entry.scopeKey !== scopeKey) return null
  if (Date.now() - entry.createdAt > SNAPSHOT_SEED_MAX_AGE_MS) return null
  return entry.promise
}

async function readCachedSnapshot(scopeKey: string): Promise<Snapshot | null> {
  if (typeof indexedDB === 'undefined' || !scopeKey) return null
  try {
    const stored = await idbGet<Partial<Snapshot>>(`${SNAPSHOT_IDB_PREFIX}${scopeKey}`)
    if (!stored || !Array.isArray(stored.plugins)) return null
    return {
      seq: typeof stored.seq === 'number' ? stored.seq : 0,
      plugins: stored.plugins,
      collections: Array.isArray(stored.collections) ? stored.collections : [],
    }
  } catch {
    return null
  }
}

function writeCachedSnapshot(scopeKey: string, snapshot: Snapshot): void {
  if (typeof indexedDB === 'undefined' || !scopeKey) return
  if (!Array.isArray(snapshot.plugins) || snapshot.plugins.length === 0) return
  void idbSet(`${SNAPSHOT_IDB_PREFIX}${scopeKey}`, {
    seq: snapshot.seq ?? 0,
    plugins: snapshot.plugins,
    collections: Array.isArray(snapshot.collections) ? snapshot.collections : [],
  }).catch(() => undefined)
}

function hasAccountToken() {
  if (!isStorageAvailable('local')) return true
  return Boolean(readAccountToken())
}

function isLandingPreview() {
  if (typeof window === 'undefined') return false
  return new URLSearchParams(window.location.search).get('landingPreview') === '1'
}

function readCurrentWorkspaceId() {
  return readActiveWorkspaceId()
}

/** 快照比 shell 的 fetch 包装更早上；自己带上空间，避免本机第一次 /api/snapshot 没有 workspaceId。 */
function snapshotRequestHeaders(): HeadersInit {
  const headers: Record<string, string> = {}
  if (typeof window === 'undefined' || isLandingPreview()) return headers
  try {
    const workspaceId = readCurrentWorkspaceId()
    if (workspaceId) headers['x-biu-workspace-id'] = workspaceId
    const token = readAccountToken()
    if (token) headers.authorization = `Bearer ${token}`
  } catch {
    /* ignore */
  }
  return headers
}

export class SnapshotService extends Service {
  private value: Snapshot = empty
  private listeners = new Set<() => void>()
  private messageHandlers = new Map<string, Set<(payload: unknown) => void>>()
  /** 401/403 或租户握手被拒后不再重连，避免官网未登录时轮询 /api/snapshot。 */
  private authStopped = false
  private socket: ReconnectingWebSocket | null = null
  private booted = false
  /** boot() 刚拉过就不必在第一条 WS 上再 pull 一次。 */
  private bootGotSnapshot = false
  private lastEndpointKey = ''
  private endpointGen = 0
  private liveSnapshotGen = -1
  private acceptAnySeq = false
  private hasConnectedOnce = false
  private lastWsSeqByEndpoint = new BoundedMap<string, number>(MAX_TRACKED_WS_CURSORS)
  private activeWsScopeKey = ''
  private activeWsRequestedAfterSeq: number | undefined = undefined
  private pluginsPullTimer: ReturnType<typeof setTimeout> | null = null
  private idbWriteTimer: ReturnType<typeof setTimeout> | null = null
  private pendingIdbWrite: { scopeKey: string; snapshot: Snapshot } | null = null
  private lastDisconnectAt = 0
  private recentReconnects: number[] = []
  private inflightPull: Promise<boolean> | null = null
  private disposed = false

  constructor(ctx: Context) {
    super(ctx, 'snapshot')
    this.ctx.effect(() =>
      registerWorkspaceCache('web-snapshot-ws-cursors', () => {
        this.lastWsSeqByEndpoint.clear()
      }),
    )
    this.ctx.effect(() => () => {
      this.disposed = true
      if (this.pluginsPullTimer !== null) {
        clearTimeout(this.pluginsPullTimer)
        this.pluginsPullTimer = null
      }
      if (this.idbWriteTimer !== null) {
        clearTimeout(this.idbWriteTimer)
        this.idbWriteTimer = null
      }
      this.pendingIdbWrite = null
      const prev = this.socket
      this.socket = null
      try {
        prev?.close()
      } catch {
        /* ignore */
      }
      this.listeners.clear()
      this.messageHandlers.clear()
      this.lastWsSeqByEndpoint.clear()
    }, 'snapshot.lifecycle')
    const ep = getWorkspaceEndpoint()
    this.lastEndpointKey = `${ep.mode}|${ep.origin}|${ep.workspaceId}`
    const unsubEndpoint = subscribeWorkspaceEndpoint((next) => {
      const key = `${next.mode}|${next.origin}|${next.workspaceId}`
      if (key === this.lastEndpointKey) return
      this.lastEndpointKey = key
      this.endpointGen += 1
      this.acceptAnySeq = true
      this.hasConnectedOnce = false
      this.inflightPull = null
      if (this.pluginsPullTimer !== null) {
        clearTimeout(this.pluginsPullTimer)
        this.pluginsPullTimer = null
      }
      if (this.idbWriteTimer !== null) {
        clearTimeout(this.idbWriteTimer)
        this.idbWriteTimer = null
      }
      this.pendingIdbWrite = null
      this.lastDisconnectAt = 0
      this.recentReconnects = []
      // Keep the current snapshot mounted until cached IDB or live network data arrives to prevent UI flash.
      if (!this.booted) return
      this.authStopped = false
      this.bootGotSnapshot = false
      const prev = this.socket
      this.socket = null
      try {
        prev?.close()
      } catch {
        /* ignore */
      }
      void this.hydrateFromIdb(this.endpointGen, this.currentScopeKey())
      void this.pull()
      this.connect()
    })
    this.ctx.effect(() => unsubEndpoint)
    const unsubLocale = subscribeLocale(() => {
      if (!this.booted || this.disposed || this.authStopped) return
      void this.pull()
    })
    this.ctx.effect(() => unsubLocale)
    // 官网未登录时拉快照会 401。等账号 token 出现再连。
    if (typeof window === 'undefined' || hasAccountToken() || isLandingPreview()) {
      this.start()
      return
    }
    const off = onAppEvent('biu:account-token', () => {
      if (!hasAccountToken()) return
      off()
      this.start()
    })
    this.ctx.effect(() => off)
  }

  private start() {
    if (this.booted) return
    this.booted = true
    void this.boot()
  }

  subscribe = (listener: () => void) => {
    this.listeners.add(listener)
    return () => this.listeners.delete(listener)
  }

  get = () => this.value

  /**
   * 订阅某类 WS 推送消息（如 'tasks'、'session'、'agent'……）。
   * 供其他插件注册自己的业务处理器，避免在 snapshot 总线里硬编码各业务分支。
   * 返回取消订阅函数。
   */
  onMessage = (type: string, handler: (payload: unknown) => void) => {
    let set = this.messageHandlers.get(type)
    if (!set) {
      set = new Set()
      this.messageHandlers.set(type, set)
    }
    set.add(handler)
    return () => {
      set.delete(handler)
      if (set.size === 0 && this.messageHandlers.get(type) === set) {
        this.messageHandlers.delete(type)
      }
    }
  }

  private notifyListeners() {
    for (const fn of [...this.listeners]) {
      try {
        fn()
      } catch {
        /* isolate subscriber errors */
      }
    }
  }

  private scheduleCachedSnapshotWrite(scopeKey: string, snapshot: Snapshot) {
    if (typeof indexedDB === 'undefined' || !scopeKey) return
    if (!Array.isArray(snapshot.plugins) || snapshot.plugins.length === 0) return
    this.pendingIdbWrite = { scopeKey, snapshot }
    if (this.idbWriteTimer !== null) return
    this.idbWriteTimer = setTimeout(() => {
      this.idbWriteTimer = null
      const item = this.pendingIdbWrite
      this.pendingIdbWrite = null
      if (!item || this.disposed) return
      writeCachedSnapshot(item.scopeKey, item.snapshot)
    }, 250)
  }

  private recordReconnectTelemetry(reason: 'reconnect' | 'sync-reset') {
    const now = Date.now()
    const elapsed = this.lastDisconnectAt > 0 ? Math.max(0, now - this.lastDisconnectAt) : 0
    this.lastDisconnectAt = 0
    recordPerfSample('ws.reconnect', elapsed)
    const cutoff = now - 60_000
    this.recentReconnects = this.recentReconnects.filter((ts) => ts > cutoff)
    this.recentReconnects.push(now)
    if (this.recentReconnects.length >= 3) {
      reportClientError({
        level: 'warn',
        source: 'ws-reconnect',
        message: `WebSocket ${reason} storm (${this.recentReconnects.length} reconnects in 60s)`,
      })
    }
  }

  private dispatch(type: string, payload: unknown) {
    const handlers = this.messageHandlers.get(type)
    if (!handlers) return
    for (const fn of handlers) {
      try {
        fn(payload)
      } catch {
        /* 单个处理器异常不影响总线 */
      }
    }
  }

  private currentScopeKey(): string {
    const ep = getWorkspaceEndpoint()
    const ws = ep.workspaceId || readCurrentWorkspaceId()
    return `${ep.mode}|${ep.origin}|${ws}`
  }

  private recordWsSeq(scopeKey: string, seq: number): void {
    if (!Number.isFinite(seq) || seq <= 0) return
    const prev = this.lastWsSeqByEndpoint.get(scopeKey) ?? 0
    if (seq <= prev) return
    this.lastWsSeqByEndpoint.set(scopeKey, seq)
  }

  private emitReconnectEvent(reason: 'reconnect' | 'sync-reset', afterSeq?: number): void {
    const detail = {
      reason,
      workspaceId: readCurrentWorkspaceId(),
      ...(typeof afterSeq === 'number' && afterSeq > 0 ? { afterSeq } : {}),
    }
    this.dispatch('ws/reconnect', detail)
    if (typeof window !== 'undefined' && typeof window.dispatchEvent === 'function') {
      window.dispatchEvent(new CustomEvent('ws/reconnect', { detail }))
    }
  }

  private async hydrateFromIdb(gen: number, scopeKey: string): Promise<void> {
    if (isLandingPreview()) return
    const cached = await readCachedSnapshot(scopeKey)
    if (!cached || this.disposed || gen !== this.endpointGen || this.liveSnapshotGen === gen) return
    this.value = cached
    this.acceptAnySeq = true
    this.notifyListeners()
  }

  private replace(next: Partial<Snapshot>, opts?: { fromLive?: boolean; gen?: number }) {
    if (!next || typeof next !== 'object' || Array.isArray(next)) return
    if (
      !this.acceptAnySeq &&
      typeof next.seq === 'number' &&
      typeof this.value.seq === 'number' &&
      next.seq < this.value.seq
    ) {
      return
    }
    const nextPlugins = Array.isArray(next.plugins)
      ? next.plugins
      : Array.isArray(this.value.plugins)
        ? this.value.plugins
        : empty.plugins
    const nextCollections = Array.isArray(next.collections)
      ? next.collections
      : Array.isArray(this.value.collections)
        ? this.value.collections
        : empty.collections
    this.value = {
      ...this.value,
      ...next,
      plugins: nextPlugins,
      collections: nextCollections,
    }
    if (opts?.fromLive !== false) {
      this.acceptAnySeq = false
      this.liveSnapshotGen = opts?.gen ?? this.endpointGen
      if (!isLandingPreview()) {
        this.scheduleCachedSnapshotWrite(this.currentScopeKey(), this.value)
      }
    }
    this.notifyListeners()
  }

  private schedulePluginsPull() {
    if (import.meta.env.MODE === 'test') {
      void this.pull()
      return
    }
    if (this.pluginsPullTimer !== null) return
    const jitterMs = 80 + Math.round(Math.random() * 320)
    this.pluginsPullTimer = setTimeout(() => {
      this.pluginsPullTimer = null
      void this.pull()
    }, jitterMs)
  }

  private async pull(): Promise<boolean> {
    if (this.authStopped || this.disposed) return false
    if (this.inflightPull) return this.inflightPull
    const gen = this.endpointGen
    const scopeKey = this.currentScopeKey()
    let task: Promise<boolean> | null = null
    task = (async (): Promise<boolean> => {
      try {
        const seeded = consumeSeededSnapshot(scopeKey)
        const res = (seeded ? await seeded : null) ?? (await apiFetch('/api/snapshot', { headers: snapshotRequestHeaders() }))
        if (gen !== this.endpointGen || this.disposed) return false
        if (res.status === 401 || res.status === 403) {
          this.stopForAuth()
          return false
        }
        if (res.ok) {
          const body = (await res.json()) as Partial<Snapshot>
          if (gen !== this.endpointGen || this.disposed) return false
          this.replace(body, { fromLive: true, gen })
          return true
        }
        return false
      } catch {
        /* 无 host 时控制台为空 */
        return false
      } finally {
        if (this.inflightPull === task) this.inflightPull = null
      }
    })()
    this.inflightPull = task
    return task
  }

  private stopForAuth() {
    this.authStopped = true
    if (this.pluginsPullTimer !== null) {
      clearTimeout(this.pluginsPullTimer)
      this.pluginsPullTimer = null
    }
    const prev = this.socket
    this.socket = null
    try {
      prev?.close()
    } catch {
      /* ignore */
    }
  }

  private async boot() {
    const gen = this.endpointGen
    const scopeKey = this.currentScopeKey()
    // 0ms SWR hydration from IndexedDB + parallel /ws open + live /api/snapshot validation
    void this.hydrateFromIdb(gen, scopeKey)
    if (!this.authStopped && !this.disposed) {
      this.connect()
    }
    for (let i = 0; i < 30; i++) {
      if (gen !== this.endpointGen || this.disposed || this.authStopped) return
      const ok = await this.pull()
      if (ok) {
        this.bootGotSnapshot = true
        return
      }
      if (this.authStopped || gen !== this.endpointGen || this.disposed) return
      await new Promise((resolve) => setTimeout(resolve, 100))
    }
  }

  private connect() {
    if (this.disposed || this.authStopped) return
    if (typeof WebSocket === 'undefined') return
    if (this.socket) {
      this.socket.reconnect()
      return
    }
    const isTest = import.meta.env.MODE === 'test'
    let useSameOriginTicket = false
    try {
      const ws = new ReconnectingWebSocket(
        async () => {
          const preview = isLandingPreview()
          const workspaceId = preview ? '' : readCurrentWorkspaceId()
          const scopeKey = this.currentScopeKey()
          const afterSeq = preview ? undefined : this.lastWsSeqByEndpoint.get(scopeKey)
          this.activeWsScopeKey = scopeKey
          this.activeWsRequestedAfterSeq = afterSeq
          const params = new URLSearchParams()
          if (preview) {
            params.set('landingPreview', '1')
          } else {
            if (workspaceId) params.set('workspaceId', workspaceId)
            if (typeof afterSeq === 'number' && afterSeq > 0) params.set('afterSeq', String(afterSeq))
          }
          const qs = params.toString()
          const wsPath = qs ? `/ws?${qs}` : '/ws'
          return resolveWorkspaceWsUrl(wsPath, { preview, sameOriginTicket: useSameOriginTicket })
        },
        undefined,
        {
          minReconnectionDelay: 1200,
          maxReconnectionDelay: 15_000,
          reconnectionDelayGrowFactor: 2,
          ...(isTest ? { maxRetries: 0 } : {}),
          shouldReconnectOnClose: (event) => {
            if (this.disposed || this.authStopped) return false
            // Same-origin HTTP localhost in Safari/WebKit drops `; Secure` cookies on WS upgrade:
            // if a Bearer token exists, retry once with a single-use wsTicket before giving up.
            if (event.code === 4401 && !useSameOriginTicket && !isTest && hasAccountToken()) {
              useSameOriginTicket = true
              return true
            }
            // 4401 未登录、4403 不在这个空间：重连只会再打一遍 /api/snapshot。
            if (event.code === 4401 || event.code === 4403) {
              this.authStopped = true
              return false
            }
            return true
          },
        },
      )
      this.socket = ws
      ws.onopen = () => {
        if (this.socket !== ws || this.disposed) return
        const isInitialOpen = !this.hasConnectedOnce
        this.hasConnectedOnce = true
        if (isInitialOpen && (this.bootGotSnapshot || this.inflightPull)) {
          this.bootGotSnapshot = false
          return
        }
        this.bootGotSnapshot = false
        void this.pull()
        const view = this.ctx.get('sessionView') as { onSocketReconnect?: () => void } | undefined
        view?.onSocketReconnect?.()
        if (!isInitialOpen) {
          this.recordReconnectTelemetry('reconnect')
          this.emitReconnectEvent('reconnect', this.activeWsRequestedAfterSeq)
        }
      }
      ws.onmessage = (message) => {
        if (this.socket !== ws || this.disposed) return
        const scopeKey = this.activeWsScopeKey || this.currentScopeKey()
        let parsedRaw: unknown
        try {
          parsedRaw = JSON.parse(String(message.data))
        } catch (err) {
          reportClientError({
            level: 'warn',
            source: 'ws-parse',
            message: `Invalid WebSocket JSON frame: ${err instanceof Error ? err.message : String(err)}`,
          })
          return
        }
        if (!parsedRaw || typeof parsedRaw !== 'object' || Array.isArray(parsedRaw)) {
          reportClientError({
            level: 'warn',
            source: 'ws-parse',
            message: 'WebSocket frame payload must be a JSON object',
          })
          return
        }
        const parsed = parsedRaw as { type?: unknown; payload?: unknown; seq?: unknown }
        if (typeof parsed.type !== 'string' || !parsed.type) return
        if (typeof parsed.seq === 'number') {
          this.recordWsSeq(scopeKey, parsed.seq)
        }
        if (parsed.type === 'sync/reset') {
          this.lastWsSeqByEndpoint.delete(scopeKey)
          this.acceptAnySeq = true
          this.recordReconnectTelemetry('sync-reset')
          void this.pull()
          const view = this.ctx.get('sessionView') as { onSocketReconnect?: () => void } | undefined
          view?.onSocketReconnect?.()
          this.emitReconnectEvent('sync-reset')
          this.dispatch(parsed.type, parsed.payload)
          return
        }
        if (parsed.type === 'snapshot') {
          if (parsed.payload && typeof parsed.payload === 'object' && !Array.isArray(parsed.payload)) {
            this.replace(parsed.payload as Partial<Snapshot>, { fromLive: true })
          }
        }
        if (parsed.type === 'plugins/changed') this.schedulePluginsPull()
        if (parsed.type === 'mascot') {
          const payload =
            parsed.payload && typeof parsed.payload === 'object'
              ? (parsed.payload as {
                  action?: string
                  durationMs?: number
                  shape?: import('@biu/public-mascot').MascotDanceShape
                })
              : undefined
          if (payload?.action === 'dance') {
            void import('@biu/public-mascot')
              .then((mod) => {
                mod.startMascotDance(payload.durationMs, payload.shape)
              })
              .catch(() => undefined)
          }
        }
        if (parsed.type === 'session') {
          const detail =
            parsed.payload && typeof parsed.payload === 'object'
              ? (parsed.payload as { sessionId?: unknown; event?: SessionEventLike })
              : null
          if (
            detail &&
            typeof detail.sessionId === 'string' &&
            detail.sessionId &&
            detail.event &&
            typeof detail.event === 'object' &&
            typeof detail.event.seq === 'number'
          ) {
            const view = this.ctx.get('sessionView') as
              | { ingest: (sessionId: string, event: SessionEventLike) => void }
              | undefined
            try {
              view?.ingest(detail.sessionId, detail.event)
            } catch {
              /* isolate session ingest errors */
            }
          }
        }
        if (parsed.type === 'approval') {
          const item =
            parsed.payload && typeof parsed.payload === 'object'
              ? (parsed.payload as { id?: unknown; name?: unknown; args?: unknown })
              : null
          if (item && typeof item.id === 'string' && typeof item.name === 'string') {
            const view = this.ctx.get('sessionView') as
              | { upsertApproval: (item: { id: string; name: string; args: Record<string, unknown> }) => void }
              | undefined
            const args =
              item.args && typeof item.args === 'object' && !Array.isArray(item.args)
                ? (item.args as Record<string, unknown>)
                : {}
            view?.upsertApproval({ id: item.id, name: item.name, args })
          }
        }
        if (parsed.type === 'agent') {
          const status =
            parsed.payload && typeof parsed.payload === 'object'
              ? (parsed.payload as {
                  sessionId?: unknown
                  status?: unknown
                  step?: unknown
                })
              : null
          if (status && (status.status === 'idle' || status.status === 'running')) {
            const view = this.ctx.get('sessionView') as
              | {
                  setAgentStatus: (
                    status: 'idle' | 'running',
                    step?: number,
                    sessionId?: string,
                  ) => void
                }
              | undefined
            view?.setAgentStatus(
              status.status,
              typeof status.step === 'number' ? status.step : undefined,
              typeof status.sessionId === 'string' ? status.sessionId : undefined,
            )
          }
        }
        if (parsed.type === 'inbox') {
          const detail =
            parsed.payload && typeof parsed.payload === 'object'
              ? (parsed.payload as {
                  sessionId?: unknown
                  inbox?: Array<{ id: string; kind: 'wake' | 'inject'; text: string }>
                })
              : null
          if (detail && typeof detail.sessionId === 'string' && detail.sessionId && Array.isArray(detail.inbox)) {
            const view = this.ctx.get('sessionView') as
              | {
                  setInbox: (
                    inbox: Array<{ id: string; kind: 'wake' | 'inject'; text: string }>,
                    sessionId?: string,
                  ) => void
                }
              | undefined
            view?.setInbox(detail.inbox, detail.sessionId)
          }
        }
        // 通用总线：把消息转发给外部通过 onMessage 注册的处理器
        this.dispatch(parsed.type, parsed.payload)
      }
      ws.onclose = (event) => {
        if (this.socket !== ws) return
        if (event.code === 4401 || event.code === 4403) {
          this.authStopped = true
          this.socket = null
          try {
            ws.close()
          } catch {
            /* ignore */
          }
          return
        }
        this.lastDisconnectAt = Date.now()
      }
    } catch {
      /* jsdom 无 WebSocket 实现时跳过 */
    }
  }
}

type SessionEventLike = { type: string; seq: number; ts: number; [key: string]: unknown }

export type BoundSnapshotHook = (<S>(sel: (state: Snapshot) => S) => S) & {
  source?: SnapshotService
}

export function bindSnapshot(source: SnapshotService): BoundSnapshotHook {
  const hook = function useSnapshot<S>(sel: (state: Snapshot) => S): S {
    return useSyncExternalStore(source.subscribe, () => sel(source.get()), () => sel(source.get()))
  } as BoundSnapshotHook
  hook.source = source
  return hook
}

const NOOP_SNAPSHOT_SUBSCRIBE = () => () => {}

export function useSnapshotValue<S>(
  sourceOrHook:
    | (Pick<SnapshotService, 'get'> & Partial<Pick<SnapshotService, 'subscribe'>>)
    | BoundSnapshotHook
    | null
    | undefined,
  sel: (state: Snapshot) => S,
): S {
  const source =
    typeof sourceOrHook === 'function' ? sourceOrHook.source : sourceOrHook
  const subscribe = source?.subscribe ?? NOOP_SNAPSHOT_SUBSCRIBE
  return useSyncExternalStore(
    subscribe,
    () => (source ? sel(source.get()) : sel(empty)),
    () => (source ? sel(source.get()) : sel(empty)),
  )
}

export const name = 'snapshot'
export const inject = [] as const

export function apply(ctx: Context) {
  new SnapshotService(ctx)
}