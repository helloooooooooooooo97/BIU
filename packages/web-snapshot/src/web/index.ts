import { readStorageString } from '@biu/biu-ui/client-storage'
import { apiFetch } from '@biu/biu-ui/api-client'
import { onAppEvent } from '@biu/biu-ui/app-events'
import { getWorkspaceEndpoint, mintWsTicket, resolveWsUrl, subscribeWorkspaceEndpoint } from '@biu/biu-ui/workspace-transport'
import { useSyncExternalStore } from 'react'
import { Service, type Context } from 'cordis'
import { startMascotDance } from '@biu/public-mascot'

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

function hasAccountToken() {
  if (typeof localStorage === 'undefined') return true
  try {
    return Boolean(readStorageString('biu.account.token'))
  } catch {
    return true
  }
}

function isLandingPreview() {
  if (typeof window === 'undefined') return false
  return new URLSearchParams(window.location.search).get('landingPreview') === '1'
}

function readCurrentWorkspaceId() {
  return readStorageString('biu.workspaceId', 'session') || readStorageString('biu.workspaceId') || ''
}

/** 快照比 shell 的 fetch 包装更早上；自己带上空间，避免本机第一次 /api/snapshot 没有 workspaceId。 */
function snapshotRequestHeaders(): HeadersInit {
  const headers: Record<string, string> = {}
  if (typeof window === 'undefined' || isLandingPreview()) return headers
  try {
    const workspaceId = readCurrentWorkspaceId()
    if (workspaceId) headers['x-biu-workspace-id'] = workspaceId
    const token = readStorageString('biu.account.token') || ''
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
  private socket: WebSocket | null = null
  private booted = false
  /** boot() 刚拉过就不必在第一条 WS 上再 pull 一次。 */
  private bootGotSnapshot = false
  private lastEndpointKey = ''
  private endpointGen = 0
  private reconnectAttempt = 0
  private reconnectTimer: ReturnType<typeof setTimeout> | null = null
  private pluginsPullTimer: ReturnType<typeof setTimeout> | null = null
  private inflightPull: Promise<void> | null = null
  private disposed = false

  constructor(ctx: Context) {
    super(ctx, 'snapshot')
    this.ctx.effect(() => () => {
      this.disposed = true
      this.connectSeq += 1
      if (this.reconnectTimer !== null) {
        clearTimeout(this.reconnectTimer)
        this.reconnectTimer = null
      }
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
      this.listeners.clear()
      this.messageHandlers.clear()
    }, 'snapshot.lifecycle')
    const ep = getWorkspaceEndpoint()
    this.lastEndpointKey = `${ep.mode}|${ep.origin}|${ep.workspaceId}`
    const unsubEndpoint = subscribeWorkspaceEndpoint((next) => {
      const key = `${next.mode}|${next.origin}|${next.workspaceId}`
      if (key === this.lastEndpointKey) return
      this.lastEndpointKey = key
      this.endpointGen += 1
      this.inflightPull = null
      if (this.pluginsPullTimer !== null) {
        clearTimeout(this.pluginsPullTimer)
        this.pluginsPullTimer = null
      }
      this.value = empty
      for (const fn of this.listeners) fn()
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
      void this.pull()
      this.connect()
    })
    this.ctx.effect(() => unsubEndpoint)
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
      set?.delete(handler)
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

  private replace(next: Partial<Snapshot>) {
    if (typeof next.seq === 'number' && typeof this.value.seq === 'number' && next.seq < this.value.seq) return
    this.value = { ...this.value, ...next }
    for (const fn of this.listeners) fn()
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

  private async pull() {
    if (this.authStopped) return
    if (this.inflightPull) return this.inflightPull
    const gen = this.endpointGen
    let task: Promise<void> | null = null
    task = (async () => {
      try {
        const res = await apiFetch('/api/snapshot', { headers: snapshotRequestHeaders() })
        if (gen !== this.endpointGen) return
        if (res.status === 401 || res.status === 403) {
          this.stopForAuth()
          return
        }
        if (res.ok) {
          const body = (await res.json()) as Partial<Snapshot>
          if (gen !== this.endpointGen) return
          this.replace(body)
        }
      } catch {
        /* 无 host 时控制台为空 */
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
    this.socket?.close()
    this.socket = null
  }

  private async boot() {
    const gen = this.endpointGen
    for (let i = 0; i < 30; i++) {
      if (gen !== this.endpointGen) return
      try {
        const res = await apiFetch('/api/snapshot', { headers: snapshotRequestHeaders() })
        if (gen !== this.endpointGen) return
        if (res.status === 401 || res.status === 403) return
        if (res.ok) {
          const body = (await res.json()) as Partial<Snapshot>
          if (gen !== this.endpointGen) return
          this.replace(body)
          this.bootGotSnapshot = true
          break
        }
      } catch {
        /* host 尚未就绪 */
      }
      await new Promise((resolve) => setTimeout(resolve, 100))
    }
    if (gen === this.endpointGen && !this.authStopped) this.connect()
  }

  private connectSeq = 0

  private connect() {
    if (this.disposed) return
    if (this.reconnectTimer !== null) {
      clearTimeout(this.reconnectTimer)
      this.reconnectTimer = null
    }
    const seq = ++this.connectSeq
    const preview = isLandingPreview()
    const workspaceId = preview ? '' : readCurrentWorkspaceId()
    const query = preview ? '?landingPreview=1' : workspaceId ? `?workspaceId=${encodeURIComponent(workspaceId)}` : ''
    const ep = getWorkspaceEndpoint()
    if (!preview && ep.mode === 'cloud' && ep.origin) {
      void mintWsTicket(ep).then((wsTicket) => {
        if (this.disposed || seq !== this.connectSeq || this.authStopped) return
        this.openSocket(resolveWsUrl(`/ws${query}`, { wsTicket }))
      })
      return
    }
    const proto = location.protocol === 'https:' ? 'wss' : 'ws'
    this.openSocket(`${proto}://${location.host}/ws${query}`)
  }

  private openSocket(targetUrl: string) {
    try {
      const ws = new WebSocket(targetUrl)
      this.socket = ws
      ws.onopen = () => {
        this.reconnectAttempt = 0
        if (this.bootGotSnapshot) {
          this.bootGotSnapshot = false
          return
        }
        void this.pull()
        const view = this.ctx.get('sessionView') as { onSocketReconnect?: () => void } | undefined
        view?.onSocketReconnect?.()
      }
      ws.onmessage = (message) => {
        if (this.socket !== ws) return
        const parsed = JSON.parse(message.data) as { type: string; payload: unknown }
        if (parsed.type === 'snapshot') this.replace(parsed.payload as Snapshot)
        if (parsed.type === 'plugins/changed') this.schedulePluginsPull()
        if (parsed.type === 'mascot') {
          const payload = parsed.payload as
            | { action?: string; durationMs?: number; shape?: import('@biu/public-mascot').MascotDanceShape }
            | undefined
          if (payload?.action === 'dance') {
            startMascotDance(payload.durationMs, payload.shape)
          }
        }
        if (parsed.type === 'session') {
          const detail = parsed.payload as { sessionId?: string; event?: SessionEventLike }
          if (detail.sessionId && detail.event && typeof detail.event.seq === 'number') {
            const view = this.ctx.get('sessionView') as
              | { ingest: (sessionId: string, event: SessionEventLike) => void }
              | undefined
            view?.ingest(detail.sessionId, detail.event)
          }
        }
        if (parsed.type === 'approval') {
          const item = parsed.payload as { id: string; name: string; args: Record<string, unknown> }
          const view = this.ctx.get('sessionView') as
            | { upsertApproval: (item: { id: string; name: string; args: Record<string, unknown> }) => void }
            | undefined
          view?.upsertApproval(item)
        }
        if (parsed.type === 'agent') {
          const status = parsed.payload as {
            sessionId?: string
            status: 'idle' | 'running'
            step?: number
          }
          const view = this.ctx.get('sessionView') as
            | {
                setAgentStatus: (
                  status: 'idle' | 'running',
                  step?: number,
                  sessionId?: string,
                ) => void
              }
            | undefined
          view?.setAgentStatus(status.status, status.step, status.sessionId)
        }
        if (parsed.type === 'inbox') {
          const detail = parsed.payload as {
            sessionId?: string
            inbox?: Array<{ id: string; kind: 'wake' | 'inject'; text: string }>
          }
          const view = this.ctx.get('sessionView') as
            | {
                setInbox: (
                  inbox: Array<{ id: string; kind: 'wake' | 'inject'; text: string }>,
                  sessionId?: string,
                ) => void
              }
            | undefined
          if (detail.sessionId && Array.isArray(detail.inbox)) {
            view?.setInbox(detail.inbox, detail.sessionId)
          }
        }
        // 通用总线：把消息转发给外部通过 onMessage 注册的处理器
        this.dispatch(parsed.type, parsed.payload)
      }
      ws.onclose = (event) => {
        if (this.socket === ws) this.socket = null
        if (this.disposed) return
        if (import.meta.env.MODE === 'test') return
        if (this.authStopped) return
        // 4401 未登录、4403 不在这个空间：重连只会再打一遍 /api/snapshot。
        if (event.code === 4401 || event.code === 4403) {
          this.authStopped = true
          return
        }
        const baseDelay = Math.min(15_000, 1200 * 2 ** Math.min(this.reconnectAttempt, 4))
        this.reconnectAttempt += 1
        const jitter = Math.round(baseDelay * (0.7 + Math.random() * 0.6))
        if (this.reconnectTimer !== null) clearTimeout(this.reconnectTimer)
        this.reconnectTimer = setTimeout(() => {
          this.reconnectTimer = null
          if (!this.disposed) this.connect()
        }, jitter)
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