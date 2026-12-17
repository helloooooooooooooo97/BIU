import { mkdirSync, watch, type FSWatcher } from 'node:fs'
import { mkdir } from 'node:fs/promises'
import type { Context } from 'cordis'
import { getHttpPort, getObservabilityPort, getRealtimePort } from '@biu/host-runtime/ports'
import {
  isSafeId,
  rbacEnforced,
  type PluginBroadcastScope,
  type StoreAccountStore,
} from '../plugin-store-types.ts'

type HttpPortWithWorkspaceBroadcast = ReturnType<typeof getHttpPort> & {
  broadcastWorkspace?: (workspaceId: string, type: string, payload: unknown) => void
}

function publishRealtimeBestEffort(
  realtime: ReturnType<typeof getRealtimePort>,
  channel: string,
  payload: unknown,
): void {
  if (!realtime?.publish) return
  void Promise.resolve(realtime.publish(channel, payload)).catch(() => undefined)
}

export function broadcastPluginUpdate(ctx: Context, opts?: PluginBroadcastScope): void {
  const ts = Date.now()
  const scope = opts?.scope ?? 'global'
  const workspaceId = String(opts?.workspaceId ?? '').trim()
  const accountId = String(opts?.accountId ?? '').trim()
  const http = getHttpPort(ctx) as HttpPortWithWorkspaceBroadcast | undefined
  const realtime = getRealtimePort(ctx)

  if (scope === 'account' && accountId) {
    const dbPayload = {
      ts,
      collection: '/plugins',
      private: true,
      ...(workspaceId ? { workspaceId } : {}),
      accountId,
    }
    const changedPayload = {
      ts,
      ...(workspaceId ? { workspaceId } : {}),
      accountId,
    }
    if (http?.broadcast) {
      http.broadcast('database', dbPayload, workspaceId || undefined, accountId)
      http.broadcast('plugins/changed', changedPayload, workspaceId || undefined, accountId)
      return
    }
    publishRealtimeBestEffort(realtime, 'biu:ws:broadcast', {
      type: 'database',
      payload: dbPayload,
      workspaceId,
      accountId,
    })
    publishRealtimeBestEffort(realtime, 'biu:ws:broadcast', {
      type: 'plugins/changed',
      payload: changedPayload,
      workspaceId,
      accountId,
    })
    return
  }

  if (scope === 'workspace' && workspaceId) {
    const dbPayload = { ts, collection: '/plugins', workspaceId }
    const changedPayload = { ts, workspaceId }
    if (http?.broadcast) {
      http.broadcast('database', dbPayload, workspaceId, '')
      if (typeof http.broadcastWorkspace === 'function') {
        http.broadcastWorkspace(workspaceId, 'plugins/changed', changedPayload)
      } else {
        http.broadcast('plugins/changed', changedPayload, workspaceId, '')
      }
      return
    }
    publishRealtimeBestEffort(realtime, 'biu:ws:broadcast', {
      type: 'database',
      payload: dbPayload,
      workspaceId,
      accountId: '',
    })
    publishRealtimeBestEffort(realtime, 'biu:ws:broadcast', {
      type: 'plugins/changed',
      payload: changedPayload,
      workspaceId,
      accountId: '',
    })
    return
  }

  const dbPayload = { ts, collection: '/plugins' }
  const changedPayload = { ts }
  if (http?.broadcast) {
    http.broadcast('database', dbPayload)
    http.broadcast('plugins/changed', changedPayload)
    return
  }
  publishRealtimeBestEffort(realtime, 'biu:ws:broadcast', { type: 'database', payload: dbPayload })
  publishRealtimeBestEffort(realtime, 'biu:ws:broadcast', { type: 'plugins/changed', payload: changedPayload })
}

export interface SandboxWatcherDeps {
  readonly ctx: Context
  readonly sandboxDir: string
  invalidateList(): void
  accountStore(): StoreAccountStore | undefined
  isBuiltinAsync(id: string): Promise<boolean>
  isPublicPluginAsync(id: string): Promise<boolean>
}

/** Watches `.plugin-dev` in local mode and broadcasts debounced collection refresh notices. */
export class SandboxWatcher {
  watcher: FSWatcher | null = null
  private notifyTimer: ReturnType<typeof setTimeout> | null = null
  private pendingIds = new Set<string>()
  private pendingUnknown = false

  constructor(private readonly deps: SandboxWatcherDeps) {}

  private attachWatcher(): void {
    try {
      this.watcher = watch(this.deps.sandboxDir, { recursive: true }, (_event, filename) =>
        this.notifyChanged(filename),
      )
      this.deps.ctx.effect(
        () => () => {
          this.watcher?.close()
          this.watcher = null
          if (this.notifyTimer) clearTimeout(this.notifyTimer)
          this.notifyTimer = null
          this.pendingIds.clear()
          this.pendingUnknown = false
        },
        'pluginStore.sandboxWatch',
      )
    } catch {
      /* 监听失败时，打开表格仍会拉取磁盘 */
    }
  }

  /** .plugin-dev 里新出现清单时，让打开着的插件表立刻重拉。 */
  start(): void {
    mkdirSync(this.deps.sandboxDir, { recursive: true })
    this.attachWatcher()
  }

  async startAsync(): Promise<void> {
    await mkdir(this.deps.sandboxDir, { recursive: true })
    this.attachWatcher()
  }

  notifyChanged(filename?: string | Buffer | null): void {
    const rel = typeof filename === 'string' ? filename : Buffer.isBuffer(filename) ? filename.toString('utf8') : ''
    const normalized = rel.replace(/\\/g, '/').replace(/^\/+/, '')
    if (normalized) {
      const segs = normalized.split('/').filter(Boolean)
      // 忽略 node_modules / .git / 临时文件抖动，避免 npm install 触发全员广播风暴
      if (segs.some((s) => s === 'node_modules' || s === '.git' || s === '.biu-deps-hash' || s.startsWith('.tmp-'))) {
        return
      }
      const pluginId = segs[0] ?? ''
      if (pluginId && isSafeId(pluginId)) {
        this.pendingIds.add(pluginId)
      } else {
        this.pendingUnknown = true
      }
    } else {
      this.pendingUnknown = true
    }
    if (this.notifyTimer) return
    this.notifyTimer = setTimeout(() => {
      this.notifyTimer = null
      const obs = getObservabilityPort(this.deps.ctx)
      const runFlush = async () => {
        const changedIds = [...this.pendingIds]
        const unknown = this.pendingUnknown
        this.pendingIds.clear()
        this.pendingUnknown = false
        this.deps.invalidateList()

        const ts = Date.now()
        const http = getHttpPort(this.deps.ctx) as HttpPortWithWorkspaceBroadcast | undefined
        const realtime = getRealtimePort(this.deps.ctx)

        if (rbacEnforced() && !unknown && changedIds.length > 0) {
          const targetWorkspaces = new Set<string>()
          let needsGlobal = false
          const account = this.deps.accountStore()
          try {
            for (const id of changedIds) {
              if ((await this.deps.isBuiltinAsync(id)) || (await this.deps.isPublicPluginAsync(id))) {
                needsGlobal = true
                break
              }
              const tenant = await account?.tenantForRecordAsync?.('/plugins', id)
              const wsId = tenant?.workspaceId?.trim() ?? ''
              if (wsId) {
                targetWorkspaces.add(wsId)
              } else {
                needsGlobal = true
                break
              }
            }
          } catch {
            // Account DB already closed during shutdown/test teardown — skip stale fs.watch broadcast
            return
          }
          if (!needsGlobal && targetWorkspaces.size > 0) {
            for (const wsId of targetWorkspaces) {
              const payload = { ts, collection: '/plugins', workspaceId: wsId }
              if (typeof http?.broadcastWorkspace === 'function') {
                http.broadcastWorkspace(wsId, 'database', payload)
              } else if (http?.broadcast) {
                http.broadcast('database', payload, wsId, '')
              } else {
                publishRealtimeBestEffort(realtime, 'biu:ws:broadcast', {
                  type: 'database',
                  payload,
                  workspaceId: wsId,
                  accountId: '',
                })
              }
            }
            return
          }
        }

        const payload = { ts, collection: '/plugins' }
        if (http?.broadcast) {
          http.broadcast('database', payload)
        } else {
          publishRealtimeBestEffort(realtime, 'biu:ws:broadcast', { type: 'database', payload })
        }
      }
      if (obs?.runWithObsContext) void obs.runWithObsContext('plugins:sandbox-watch', runFlush).catch(() => undefined)
      else void runFlush().catch(() => undefined)
    }, 120)
    this.notifyTimer.unref?.()
  }
}
