import type { CollectionUpdateOptions } from '@biu/type-file-system'
import { AsyncLocalStorage } from 'node:async_hooks'
import { mkdirSync, readFileSync, statSync, watch, type FSWatcher } from 'node:fs'
import { readdir, readFile } from 'node:fs/promises'
import { dirname, join, resolve } from 'node:path'
import { Service, type Context, type Plugin } from 'cordis'
import { BoundedMap } from '@biu/web-client/cache'
import { readPluginLocales, type CatalogEntry } from '@biu/host-hub'
import { getAccountService } from '@biu/host-account'
import { registerBuiltinPluginLookup } from '@biu/host-account/store'
import { currentAccountId, currentRequestWorkspaceId } from '@biu/host-runtime/data-paths'
import { isVitestRuntime } from '@biu/host-runtime/env'
import {
  bindObservability,
  getBlobPort,
  getHttpPort,
  getObservabilityPort,
  getRealtimePort,
  getSqlDriverPort,
  type ObservabilityPort,
  type SqlDriverPort,
} from '@biu/host-runtime/ports'
import {
  findEntryAsync,
  HOST_ENTRIES,
  WEB_ENTRIES,
  type PluginCreateInput,
} from './plugin-create.ts'
import type { FetchLike } from './github-registry.ts'
import { PluginVersionStore, type ReleaseSnapshotEntry, type TakedownRecord } from './version-store.ts'
import {
  ALLOWED_FILES,
  CLOUD_HOST_PLUGIN_ERROR,
  hostPluginCodeAllowed,
  isSafeId,
  rbacEnforced,
  type PluginBroadcastScope,
  type PluginStoreInternals,
  type StoreAccountStore,
  type StoreHub,
  type StoreListing,
  type StoreManifest,
  type StoreState,
} from './plugin-store-types.ts'
import {
  defaultPluginDir,
  defaultSandboxDir,
  defaultStatePath,
  defaultVersionsDir,
  emptyState,
  hasBundleAsync,
  hashInstalledPluginCode,
  importHostFile,
  isDirectory,
  isNotFound,
  isPathInside,
  pathExists,
  readManifest,
  readStateSync,
  storeFileCacheControl,
  storeWebUrl,
  writeStateAsync,
} from './plugin-manifest-io.ts'
import {
  initSandboxOp,
  listSandboxFilesOp,
  listSandboxesOp,
  readReadmeOp,
  readSandboxFileOp,
  writeReadmeOp,
  writeSandboxFileOp,
} from './plugin-sandbox-ops.ts'
import {
  getInstalledPluginOp,
  getSandboxSummaryOp,
  liftTakedownOp,
  listInstalledPluginsOp,
  listPublicMarketplaceOp,
  listPublicPluginAdminDataOp,
  listVersionsOp,
  reviewPublicPluginSubmissionOp,
  revokePublicPluginOp,
  submitPublicPluginOp,
  takedownPluginOp,
} from './plugin-records-repo.ts'
import {
  closePluginOp,
  destroyPluginOp,
  installVersionOp,
  openPluginOp,
  packLockedOp,
  uninstallMyInstallOp,
  uninstallPluginOp,
} from './plugin-install-ops.ts'
import {
  downloadReleaseZipOp,
  importFromGitHubOp,
  importPluginZipOp,
  installFromRegistryOp,
  rollbackSourceOp,
} from './plugin-distribution-ops.ts'
import { registerPluginStoreRoutes } from './plugin-http-routes.ts'
import {
  createWorkerBackedPlugin,
  resolvePluginIsolationMode,
  type PluginWorkerHost,
} from './plugin-worker-host.ts'

export {
  CLOUD_HOST_PLUGIN_ERROR,
  type StoreListing,
  type StoreManifest,
} from './plugin-store-types.ts'

/**
 * Standalone store plugins retired from `.plugin-dev` (either promoted into `core-editor`
 * builtins such as `page-html-blocks` / `page-sandbox`, or removed from the catalog).
 * Legacy `.local-data` / `plugin_user_installs` / `.plugin` directories may still retain
 * old bundles whose `host.js` would collide with core tools/routes (e.g. `html_block_compile`).
 */
export const RETIRED_STORE_PLUGIN_IDS: ReadonlySet<string> = new Set([
  'page-html-blocks',
  'page-sandbox',
  'page-tag',
  'page-toc',
  'page-code-runner',
  'page-terminal',
  'arena-rogue',
])

export function isRetiredStorePluginId(id: string): boolean {
  return RETIRED_STORE_PLUGIN_IDS.has(String(id ?? '').trim())
}
export {
  defaultPluginDir,
  defaultSandboxDir,
  defaultStatePath,
  defaultVersionsDir,
  hashInstalledPluginCode,
  isPathInside,
  storeFileCacheControl,
  storeWebUrl,
} from './plugin-manifest-io.ts'
export { listingCreatedAt } from './plugin-create.ts'

const BUILTIN_CACHE_TTL_MS = 30_000
const MAX_BUILTIN_CACHE_ENTRIES = 2048

type BuiltinCacheEntry = {
  value: boolean
  checkedAt: number
  sandboxMtimeMs: number
  pluginMtimeMs: number
}

function statMtimeMs(file: string): number {
  try {
    return statSync(file).mtimeMs
  } catch {
    return -1
  }
}

export class PluginStoreService extends Service {
  private state: StoreState = emptyState()
  private stateWriteQueue: Promise<void> = Promise.resolve()
  private listCache: StoreListing[] | null = null
  private builtinCache = new BoundedMap<string, BuiltinCacheEntry>(MAX_BUILTIN_CACHE_ENTRIES)
  private workerHosts = new BoundedMap<string, PluginWorkerHost>(512)
  private sandboxWatch: FSWatcher | null = null
  private sandboxNotifyTimer: ReturnType<typeof setTimeout> | null = null
  private pendingSandboxIds = new Set<string>()
  private pendingSandboxUnknown = false
  private pluginOpLocks = new Map<string, Promise<void>>()
  private readonly heldPluginOpLocks = new AsyncLocalStorage<Set<string>>()
  private readonly internals: PluginStoreInternals
  readonly versionsDir: string
  readonly versionStore: PluginVersionStore

  constructor(
    ctx: Context,
    readonly pluginDir: string,
    private readonly statePath: string,
    readonly sandboxDir: string = defaultSandboxDir(),
    versionsDir?: string,
  ) {
    super(ctx, 'pluginStore')
    this.versionsDir =
      versionsDir ??
      (process.env.BIU_PLUGIN_VERSIONS_DIR && resolve(pluginDir) === resolve(defaultPluginDir())
        ? defaultVersionsDir()
        : join(dirname(resolve(pluginDir)), '.plugin-versions'))
    this.versionStore = new PluginVersionStore(this.versionsDir, {
      blob: () => getBlobPort(this.ctx),
    })
    this.internals = this.buildInternals()
    this.ctx.effect(
      () => registerBuiltinPluginLookup((id) => this.isBuiltin(id)),
      'pluginStore.builtinLookup',
    )
    this.ctx.effect(
      () => async () => {
        this.versionStore.dispose()
        const hosts = [...this.workerHosts.values()]
        this.workerHosts.clear()
        await Promise.all(hosts.map((h) => h.dispose().catch(() => undefined)))
      },
      'pluginStore.resources',
    )
    this.wireObservability(ctx)
  }

  wireObservability(ctx: Context = this.ctx) {
    bindObservability(ctx, 'pluginStore.observability', (obs) => [
      obs.registerCacheStat('pluginStore.builtinCache', () => ({
        size: this.builtinCache.size,
        maxSize: MAX_BUILTIN_CACHE_ENTRIES,
      })),
      obs.registerCacheStat('pluginStore.workerHosts', () => ({
        size: this.workerHosts.size,
        maxSize: 512,
      })),
    ])
  }

  private buildInternals(): PluginStoreInternals {
    return {
      ctx: this.ctx,
      pluginDir: this.pluginDir,
      sandboxDir: this.sandboxDir,
      versionsDir: this.versionsDir,
      versionStore: this.versionStore,
      getState: () => this.state,
      updateState: (updater) => this.updateState(updater),
      getListCache: () => this.listCache,
      setListCache: (items) => {
        this.listCache = items
      },
      invalidateList: () => this.invalidateList(),
      hub: () => this.hub(),
      accountStore: () => this.accountStore(),
      contentSqlDriver: () => this.contentSqlDriver(),
      isEnabled: (id) => this.isEnabled(id),
      setEnabled: (id, enabled) => this.setEnabled(id, enabled),
      setLocalPinnedVersion: (id, codeHash) => this.setLocalPinnedVersion(id, codeHash),
      touchLastRun: (id) => this.touchLastRun(id),
      broadcastPluginUpdate: (opts) => this.broadcastPluginUpdate(opts),
      pluginPath: (id) => this.pluginPath(id),
      sandboxPath: (id) => this.sandboxPath(id),
      isBuiltin: (id) => this.isBuiltin(id),
      isTakenDown: (id) => this.isTakenDown(id),
      isTakenDownAsync: (id) => this.isTakenDownAsync(id),
      approvedPublicHashesFor: (id) => this.approvedPublicHashesFor(id),
      approvedPublicHashesForAsync: (id) => this.approvedPublicHashesForAsync(id),
      isPublicPlugin: (id) => this.isPublicPlugin(id),
      isPublicPluginAsync: (id) => this.isPublicPluginAsync(id),
      takedownInfo: (id) => this.takedownInfo(id),
      takedownInfoAsync: (id) => this.takedownInfoAsync(id),
      assertNotTakenDown: (id) => this.assertNotTakenDown(id),
      assertNotTakenDownAsync: (id) => this.assertNotTakenDownAsync(id),
      viewerIsSuperAdmin: () => this.viewerIsSuperAdmin(),
      viewerIsSuperAdminAsync: () => this.viewerIsSuperAdminAsync(),
      viewerHasOwnInstall: (id) => this.viewerHasOwnInstall(id),
      viewerHasOwnInstallAsync: (id) => this.viewerHasOwnInstallAsync(id),
      viewerCanReadSourceRecord: (id) => this.viewerCanReadSourceRecord(id),
      viewerCanReadSourceRecordAsync: (id) => this.viewerCanReadSourceRecordAsync(id),
      viewerCanManageSource: (id) => this.viewerCanManageSource(id),
      viewerCanManageSourceAsync: (id) => this.viewerCanManageSourceAsync(id),
      requireBuiltinManager: (id) => this.requireBuiltinManager(id),
      requireBuiltinManagerAsync: (id) => this.requireBuiltinManagerAsync(id),
      assertNotTakenByOtherWorkspace: (id) => this.assertNotTakenByOtherWorkspace(id),
      assertNotTakenByOtherWorkspaceAsync: (id) => this.assertNotTakenByOtherWorkspaceAsync(id),
      requireWorkspaceMember: () => this.requireWorkspaceMember(),
      requireWorkspaceMemberAsync: () => this.requireWorkspaceMemberAsync(),
      canSeeSandboxes: () => this.canSeeSandboxes(),
      canSeeSandboxesAsync: () => this.canSeeSandboxesAsync(),
      ensureLegacyReleaseCaptured: (id) => this.ensureLegacyReleaseCaptured(id),
      ensurePacked: (id) => this.ensurePacked(id),
      findPluginDir: (id) => this.findPluginDir(id),
      mountInstalled: (id, releaseDir) => this.mountInstalled(id, releaseDir),
      mountFromDisk: (manifest, dir) => this.mountFromDisk(manifest, dir),
      withPluginOpLock: (id, fn) => this.withPluginOpLock(id, fn),
      warnReadme: (error) => this.warnReadme(error),
      list: () => this.list(),
      pack: (id) => this.pack(id),
      initSandbox: (input) => this.initSandbox(input),
      installVersion: (id, versionOrHash) => this.installVersion(id, versionOrHash),
      uninstall: (id) => this.uninstall(id),
      readReadme: (id) => this.readReadme(id),
      submitPublicPlugin: (id, versionOrHash, note) => this.submitPublicPlugin(id, versionOrHash, note),
    }
  }

  private withPluginOpLock<T>(id: string, fn: () => Promise<T>): Promise<T> {
    const held = this.heldPluginOpLocks.getStore()
    if (held?.has(id)) {
      return fn()
    }
    const runWithHeld = () => {
      const nextHeld = new Set(held)
      nextHeld.add(id)
      return this.heldPluginOpLocks.run(nextHeld, fn)
    }
    const prev = this.pluginOpLocks.get(id) ?? Promise.resolve()
    const next = prev.then(runWithHeld, runWithHeld)
    const tail = next.then(
      () => undefined,
      () => undefined,
    )
    this.pluginOpLocks.set(id, tail)
    void tail.finally(() => {
      if (this.pluginOpLocks.get(id) === tail) this.pluginOpLocks.delete(id)
    })
    return next
  }

  private contentSqlDriver(): SqlDriverPort | null {
    const driver = getSqlDriverPort(this.ctx)
    if (!driver) return null
    const wsId = currentRequestWorkspaceId().trim()
    if (wsId && typeof driver.forWorkspace === 'function') {
      return driver.forWorkspace(wsId)
    }
    return driver
  }

  /** 随仓库发布的 .plugin-dev 插件。用户后来开的沙箱没有这个标记。 */
  isBuiltin(id: string) {
    if (!/^[a-z][a-z0-9-]{1,40}$/.test(id)) return false
    const now = Date.now()
    const cached = this.builtinCache.get(id)
    const isVitest = isVitestRuntime()
    if (cached && !isVitest && now - cached.checkedAt < BUILTIN_CACHE_TTL_MS) {
      return cached.value
    }
    const sandboxFile = join(this.sandboxPath(id), 'manifest.json')
    const pluginFile = join(this.pluginPath(id), 'manifest.json')
    const sandboxMtimeMs = statMtimeMs(sandboxFile)
    const pluginMtimeMs = statMtimeMs(pluginFile)
    if (cached && cached.sandboxMtimeMs === sandboxMtimeMs && cached.pluginMtimeMs === pluginMtimeMs) {
      cached.checkedAt = now
      return cached.value
    }
    let result = false
    for (const [file, mtime] of [
      [sandboxFile, sandboxMtimeMs],
      [pluginFile, pluginMtimeMs],
    ] as const) {
      if (mtime < 0) continue
      try {
        const raw = JSON.parse(readFileSync(file, 'utf8')) as { id?: unknown; builtin?: unknown }
        if (raw.builtin === true && String(raw.id ?? '') === id) {
          result = true
          break
        }
      } catch {
        /* 坏清单不当内置 */
      }
    }
    this.builtinCache.set(id, { value: result, checkedAt: now, sandboxMtimeMs, pluginMtimeMs })
    return result
  }

  open() {
    mkdirSync(dirname(this.statePath), { recursive: true })
    this.state = readStateSync(this.statePath)
    this.watchSandbox()
    return this
  }

  /** .plugin-dev 里新出现清单时，让打开着的插件表立刻重拉。 */
  private watchSandbox() {
    mkdirSync(this.sandboxDir, { recursive: true })
    try {
      this.sandboxWatch = watch(this.sandboxDir, { recursive: true }, (_event, filename) =>
        this.notifySandboxChanged(filename),
      )
      this.ctx.effect(
        () => () => {
          this.sandboxWatch?.close()
          this.sandboxWatch = null
          if (this.sandboxNotifyTimer) clearTimeout(this.sandboxNotifyTimer)
          this.sandboxNotifyTimer = null
          this.pendingSandboxIds.clear()
          this.pendingSandboxUnknown = false
        },
        'pluginStore.sandboxWatch',
      )
    } catch {
      /* 监听失败时，打开表格仍会拉取磁盘 */
    }
  }

  private notifySandboxChanged(filename?: string | Buffer | null) {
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
        this.pendingSandboxIds.add(pluginId)
      } else {
        this.pendingSandboxUnknown = true
      }
    } else {
      this.pendingSandboxUnknown = true
    }
    if (this.sandboxNotifyTimer) return
    this.sandboxNotifyTimer = setTimeout(() => {
      this.sandboxNotifyTimer = null
      const obs = getObservabilityPort(this.ctx)
      const runFlush = async () => {
        const changedIds = [...this.pendingSandboxIds]
        const unknown = this.pendingSandboxUnknown
        this.pendingSandboxIds.clear()
        this.pendingSandboxUnknown = false
        this.invalidateList()

        const ts = Date.now()
        const http = getHttpPort(this.ctx) as
          | (ReturnType<typeof getHttpPort> & {
              broadcastWorkspace?: (workspaceId: string, type: string, payload: unknown) => void
            })
          | undefined
        const realtime = getRealtimePort(this.ctx)

        if (rbacEnforced() && !unknown && changedIds.length > 0) {
          const targetWorkspaces = new Set<string>()
          let needsGlobal = false
          const account = this.accountStore()
          try {
            for (const id of changedIds) {
              if (this.isBuiltin(id) || (await this.isPublicPluginAsync(id))) {
                needsGlobal = true
                break
              }
              const tenant =
                typeof account?.tenantForRecordAsync === 'function'
                  ? await account.tenantForRecordAsync('/plugins', id)
                  : account?.tenantForRecord?.('/plugins', id)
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
                void realtime?.publish?.('biu:ws:broadcast', {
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
          void realtime?.publish?.('biu:ws:broadcast', { type: 'database', payload })
        }
      }
      if (obs?.runWithObsContext) void obs.runWithObsContext('plugins:sandbox-watch', runFlush)
      else void runFlush()
    }, 120)
    this.sandboxNotifyTimer.unref?.()
  }

  private hub(): StoreHub {
    return this.ctx.hub
  }

  private accountStore(): StoreAccountStore | undefined {
    return getAccountService(this.ctx)?.store as StoreAccountStore | undefined
  }

  private writeState(): Promise<void> {
    this.invalidateList()
    const snapshot = this.state
    const run = this.stateWriteQueue.then(
      () => writeStateAsync(this.statePath, snapshot),
      () => writeStateAsync(this.statePath, snapshot),
    )
    this.stateWriteQueue = run.catch(() => undefined)
    return run
  }

  private updateState(updater: (prev: StoreState) => StoreState): Promise<void> {
    this.state = updater(this.state)
    return this.writeState()
  }

  private invalidateList() {
    this.listCache = null
    this.builtinCache.clear()
  }

  private isEnabled(id: string) {
    return this.state.enabled.includes(id)
  }

  private setEnabled(id: string, enabled: boolean) {
    const next = new Set(this.state.enabled)
    if (enabled) next.add(id)
    else next.delete(id)
    this.state = {
      enabled: [...next].sort(),
      lastRunAt: this.state.lastRunAt,
      pinnedVersions: this.state.pinnedVersions,
    }
    return this.writeState()
  }

  private setLocalPinnedVersion(id: string, codeHash: string | null) {
    const next = { ...this.state.pinnedVersions }
    if (codeHash) next[id] = codeHash
    else delete next[id]
    this.state = { ...this.state, pinnedVersions: next }
    return this.writeState()
  }

  private touchLastRun(id: string) {
    this.state = { ...this.state, lastRunAt: { ...this.state.lastRunAt, [id]: Date.now() } }
    return this.writeState()
  }

  private broadcastPluginUpdate(opts?: PluginBroadcastScope) {
    const ts = Date.now()
    const scope = opts?.scope ?? 'global'
    const workspaceId = String(opts?.workspaceId ?? '').trim()
    const accountId = String(opts?.accountId ?? '').trim()
    const http = getHttpPort(this.ctx) as
      | (ReturnType<typeof getHttpPort> & {
          broadcastWorkspace?: (workspaceId: string, type: string, payload: unknown) => void
        })
      | undefined
    const realtime = getRealtimePort(this.ctx)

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
      void realtime?.publish?.('biu:ws:broadcast', {
        type: 'database',
        payload: dbPayload,
        workspaceId,
        accountId,
      })
      void realtime?.publish?.('biu:ws:broadcast', {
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
      void realtime?.publish?.('biu:ws:broadcast', {
        type: 'database',
        payload: dbPayload,
        workspaceId,
        accountId: '',
      })
      void realtime?.publish?.('biu:ws:broadcast', {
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
    void realtime?.publish?.('biu:ws:broadcast', { type: 'database', payload: dbPayload })
    void realtime?.publish?.('biu:ws:broadcast', { type: 'plugins/changed', payload: changedPayload })
  }

  isTakenDown(id: string): boolean {
    if (!isSafeId(id)) return false
    const account = this.accountStore()
    if (account?.isPluginTakenDown) return Boolean(account.isPluginTakenDown(id))
    return Boolean(this.versionStore.getTakedown(id)?.active)
  }

  async isTakenDownAsync(id: string): Promise<boolean> {
    if (!isSafeId(id)) return false
    const account = this.accountStore()
    if (typeof account?.isPluginTakenDownAsync === 'function') return Boolean(await account.isPluginTakenDownAsync(id))
    if (account?.isPluginTakenDown) return Boolean(account.isPluginTakenDown(id))
    return Boolean(this.versionStore.getTakedown(id)?.active)
  }

  approvedPublicHashesFor(id: string): Set<string> {
    const out = new Set<string>()
    if (!isSafeId(id) || this.isTakenDown(id)) return out
    const account = this.accountStore()
    if (account?.listPublicPluginReleases) {
      for (const row of account.listPublicPluginReleases(id)) {
        if (row.versionHash) out.add(row.versionHash.toLowerCase())
      }
      return out
    }
    for (const hash of this.versionStore.getPublicReleaseHashes(id)) {
      if (hash) out.add(hash.toLowerCase())
    }
    return out
  }

  async approvedPublicHashesForAsync(id: string): Promise<Set<string>> {
    const out = new Set<string>()
    if (!isSafeId(id) || (await this.isTakenDownAsync(id))) return out
    const account = this.accountStore()
    if (typeof account?.listPublicPluginReleasesAsync === 'function') {
      for (const row of await account.listPublicPluginReleasesAsync(id)) {
        if (row.versionHash) out.add(row.versionHash.toLowerCase())
      }
      return out
    }
    if (account?.listPublicPluginReleases) {
      for (const row of account.listPublicPluginReleases(id)) {
        if (row.versionHash) out.add(row.versionHash.toLowerCase())
      }
      return out
    }
    for (const hash of this.versionStore.getPublicReleaseHashes(id)) {
      if (hash) out.add(hash.toLowerCase())
    }
    return out
  }

  isPublicPlugin(id: string): boolean {
    return this.approvedPublicHashesFor(id).size > 0
  }

  async isPublicPluginAsync(id: string): Promise<boolean> {
    if (!isSafeId(id) || (await this.isTakenDownAsync(id))) return false
    const account = this.accountStore()
    if (typeof account?.isPublicPluginAsync === 'function') {
      return Boolean(await account.isPublicPluginAsync(id))
    }
    return (await this.approvedPublicHashesForAsync(id)).size > 0
  }

  takedownInfo(id: string): TakedownRecord | null {
    if (!isSafeId(id)) return null
    const account = this.accountStore()
    if (account?.getPluginTakedown) {
      const fromDb = account.getPluginTakedown(id)
      if (!fromDb) return null
      return {
        active: true,
        reason: fromDb.reason,
        by: fromDb.byAccountId,
        at: fromDb.createdAt,
      }
    }
    return this.versionStore.getTakedown(id)
  }

  async takedownInfoAsync(id: string): Promise<TakedownRecord | null> {
    if (!isSafeId(id)) return null
    const account = this.accountStore()
    if (typeof account?.getPluginTakedownAsync === 'function') {
      const fromDb = await account.getPluginTakedownAsync(id)
      if (!fromDb) return null
      return {
        active: true,
        reason: fromDb.reason,
        by: fromDb.byAccountId,
        at: fromDb.createdAt,
      }
    }
    if (account?.getPluginTakedown) {
      const fromDb = account.getPluginTakedown(id)
      if (!fromDb) return null
      return {
        active: true,
        reason: fromDb.reason,
        by: fromDb.byAccountId,
        at: fromDb.createdAt,
      }
    }
    return this.versionStore.getTakedown(id)
  }

  private assertNotTakenDown(id: string) {
    const info = this.takedownInfo(id)
    if (info?.active) {
      throw new Error(`该插件已被超级管理员合规下架${info.reason ? `：${info.reason}` : ''}`)
    }
  }

  private async assertNotTakenDownAsync(id: string): Promise<void> {
    const info = await this.takedownInfoAsync(id)
    if (info?.active) {
      throw new Error(`该插件已被超级管理员合规下架${info.reason ? `：${info.reason}` : ''}`)
    }
  }

  private viewerHasOwnInstall(id: string): boolean {
    const accountId = currentAccountId()
    const workspaceId = currentRequestWorkspaceId()
    const account = this.accountStore()
    if (accountId && workspaceId && account?.hasUserPluginInstall?.(accountId, workspaceId, id)) {
      return true
    }
    return !rbacEnforced() && Boolean(this.state.pinnedVersions[id])
  }

  private async viewerHasOwnInstallAsync(id: string): Promise<boolean> {
    const accountId = currentAccountId()
    const workspaceId = currentRequestWorkspaceId()
    const account = this.accountStore()
    if (accountId && workspaceId && account) {
      const hasInstall =
        typeof account.hasUserPluginInstallAsync === 'function'
          ? await account.hasUserPluginInstallAsync(accountId, workspaceId, id)
          : account.hasUserPluginInstall?.(accountId, workspaceId, id)
      if (hasInstall) return true
    }
    return !rbacEnforced() && Boolean(this.state.pinnedVersions[id])
  }

  private viewerCanReadSourceRecord(id: string): boolean {
    if (!rbacEnforced() || this.viewerIsSuperAdmin() || this.isBuiltin(id)) return true
    const accountId = currentAccountId()
    const workspaceId = currentRequestWorkspaceId()
    const account = this.accountStore()
    if (!accountId || !workspaceId || !account?.isMember?.(accountId, workspaceId)) return false
    if (account.isRecordTakenByOtherWorkspace?.(workspaceId, '/plugins', id)) return false
    if (typeof account.authorization?.authorize === 'function') {
      return Boolean(
        account.authorization.authorize(
          { type: 'account', accountId, workspaceId },
          'resource:read',
          { type: 'record', workspaceId, collection: '/plugins', recordId: id },
        ).allowed,
      )
    }
    if (typeof account.canReadRecord === 'function') {
      return Boolean(account.canReadRecord('/plugins', id))
    }
    // 单元测试 stub 账户未挂载授权表时，默认工作区成员可读本空间插件
    return true
  }

  async viewerCanReadSourceRecordAsync(id: string): Promise<boolean> {
    if (!rbacEnforced() || (await this.viewerIsSuperAdminAsync()) || this.isBuiltin(id)) return true
    const accountId = currentAccountId()
    const workspaceId = currentRequestWorkspaceId()
    const account = this.accountStore()
    if (!accountId || !workspaceId || !account) return false
    const isMember =
      typeof account.isMemberAsync === 'function'
        ? await account.isMemberAsync(accountId, workspaceId)
        : account.isMember?.(accountId, workspaceId)
    if (!isMember) return false
    const takenByOther =
      typeof account.isRecordTakenByOtherWorkspaceAsync === 'function'
        ? await account.isRecordTakenByOtherWorkspaceAsync(workspaceId, '/plugins', id)
        : account.isRecordTakenByOtherWorkspace?.(workspaceId, '/plugins', id)
    if (takenByOther) return false
    if (typeof account.authorization?.authorizeAsync === 'function') {
      return Boolean(
        (
          await account.authorization.authorizeAsync(
            { type: 'account', accountId, workspaceId },
            'resource:read',
            { type: 'record', workspaceId, collection: '/plugins', recordId: id },
          )
        ).allowed,
      )
    }
    if (typeof account.authorization?.authorize === 'function') {
      return Boolean(
        account.authorization.authorize(
          { type: 'account', accountId, workspaceId },
          'resource:read',
          { type: 'record', workspaceId, collection: '/plugins', recordId: id },
        ).allowed,
      )
    }
    if (typeof account.canReadRecordAsync === 'function') {
      return Boolean(await account.canReadRecordAsync('/plugins', id))
    }
    if (typeof account.canReadRecord === 'function') {
      return Boolean(account.canReadRecord('/plugins', id))
    }
    // 单元测试 stub 账户未挂载授权表时，默认工作区成员可读本空间插件
    return true
  }

  viewerCanManageSource(id: string): boolean {
    if (!rbacEnforced()) return true
    if (this.isBuiltin(id)) return this.viewerIsSuperAdmin()
    const accountId = currentAccountId()
    const workspaceId = currentRequestWorkspaceId()
    const account = this.accountStore()
    if (!accountId || !workspaceId || !account?.isMember?.(accountId, workspaceId)) return false
    if (account.isRecordTakenByOtherWorkspace?.(workspaceId, '/plugins', id)) return false
    if (this.viewerIsSuperAdmin()) return true
    if (typeof account.authorization?.authorize === 'function') {
      const recordAttached = Boolean(
        account.collectionRecordOwners?.(workspaceId, '/plugins')?.has(id) ||
          account.tenantForRecord?.('/plugins', id),
      )
      if (!recordAttached) {
        return Boolean(
          account.authorization.authorize(
            { type: 'account', accountId, workspaceId },
            'resource:create',
            { type: 'collection', workspaceId, collection: '/plugins' },
          ).allowed,
        )
      }
      return Boolean(
        account.authorization.authorize(
          { type: 'account', accountId, workspaceId },
          'resource:update',
          { type: 'record', workspaceId, collection: '/plugins', recordId: id },
        ).allowed,
      )
    }
    return true
  }

  async viewerCanManageSourceAsync(id: string): Promise<boolean> {
    if (!rbacEnforced()) return true
    if (this.isBuiltin(id)) return this.viewerIsSuperAdminAsync()
    const accountId = currentAccountId()
    const workspaceId = currentRequestWorkspaceId()
    const account = this.accountStore()
    if (!accountId || !workspaceId || !account) return false
    const isMember =
      typeof account.isMemberAsync === 'function'
        ? await account.isMemberAsync(accountId, workspaceId)
        : account.isMember?.(accountId, workspaceId)
    if (!isMember) return false
    const takenByOther =
      typeof account.isRecordTakenByOtherWorkspaceAsync === 'function'
        ? await account.isRecordTakenByOtherWorkspaceAsync(workspaceId, '/plugins', id)
        : account.isRecordTakenByOtherWorkspace?.(workspaceId, '/plugins', id)
    if (takenByOther) return false
    if (await this.viewerIsSuperAdminAsync()) return true
    const hasAuthorizeAsync = typeof account.authorization?.authorizeAsync === 'function'
    const hasAuthorizeSync = typeof account.authorization?.authorize === 'function'
    if (hasAuthorizeAsync || hasAuthorizeSync) {
      const owners =
        typeof account.collectionRecordOwnersAsync === 'function'
          ? await account.collectionRecordOwnersAsync(workspaceId, '/plugins')
          : account.collectionRecordOwners?.(workspaceId, '/plugins')
      const hasOwner = Boolean(owners?.has(id))
      const recordAttached =
        hasOwner ||
        Boolean(
          typeof account.tenantForRecordAsync === 'function'
            ? await account.tenantForRecordAsync('/plugins', id)
            : account.tenantForRecord?.('/plugins', id),
        )
      if (!recordAttached) {
        if (hasAuthorizeAsync) {
          return Boolean(
            (
              await account.authorization!.authorizeAsync(
                { type: 'account', accountId, workspaceId },
                'resource:create',
                { type: 'collection', workspaceId, collection: '/plugins' },
              )
            ).allowed,
          )
        }
        return Boolean(
          account.authorization!.authorize(
            { type: 'account', accountId, workspaceId },
            'resource:create',
            { type: 'collection', workspaceId, collection: '/plugins' },
          ).allowed,
        )
      }
      if (hasAuthorizeAsync) {
        return Boolean(
          (
            await account.authorization!.authorizeAsync(
              { type: 'account', accountId, workspaceId },
              'resource:update',
              { type: 'record', workspaceId, collection: '/plugins', recordId: id },
            )
          ).allowed,
        )
      }
      return Boolean(
        account.authorization!.authorize(
          { type: 'account', accountId, workspaceId },
          'resource:update',
          { type: 'record', workspaceId, collection: '/plugins', recordId: id },
        ).allowed,
      )
    }
    return true
  }

  pluginPath(id: string) {
    return join(this.pluginDir, id)
  }

  sandboxPath(id: string) {
    return join(this.sandboxDir, id)
  }

  viewerIsSuperAdmin() {
    if (!rbacEnforced()) return true
    const accountId = currentAccountId()
    return Boolean(accountId && this.accountStore()?.isSuperAdmin?.(accountId))
  }

  async viewerIsSuperAdminAsync(): Promise<boolean> {
    if (!rbacEnforced()) return true
    const accountId = currentAccountId()
    const account = this.accountStore()
    if (!accountId || !account) return false
    if (typeof account.isSuperAdminAsync === 'function') {
      return Boolean(await account.isSuperAdminAsync(accountId))
    }
    return Boolean(account.isSuperAdmin?.(accountId))
  }

  /** 内置插件的安装、卸载、源码与介绍只有超级管理员能改。 */
  private requireBuiltinManager(id: string) {
    if (!rbacEnforced()) return
    if (!this.isBuiltin(id)) {
      this.requireWorkspaceMember()
      return
    }
    if (!this.viewerIsSuperAdmin()) throw new Error('只有超级管理员可以更改内置插件')
  }

  private async requireBuiltinManagerAsync(id: string): Promise<void> {
    if (!rbacEnforced()) return
    if (!this.isBuiltin(id)) {
      await this.requireWorkspaceMemberAsync()
      return
    }
    if (!(await this.viewerIsSuperAdminAsync())) throw new Error('只有超级管理员可以更改内置插件')
  }

  /** 云端多工作区下禁止修改或覆写已被其他空间占用的非内置插件 ID。 */
  private assertNotTakenByOtherWorkspace(id: string) {
    if (!rbacEnforced() || this.isBuiltin(id)) return
    const workspaceId = currentRequestWorkspaceId().trim()
    if (!workspaceId) return
    if (this.accountStore()?.isRecordTakenByOtherWorkspace?.(workspaceId, '/plugins', id)) {
      throw new Error(`该插件 ID 已被其他空间占用：${id}`)
    }
  }

  private async assertNotTakenByOtherWorkspaceAsync(id: string): Promise<void> {
    if (!rbacEnforced() || this.isBuiltin(id)) return
    const workspaceId = currentRequestWorkspaceId().trim()
    if (!workspaceId) return
    const account = this.accountStore()
    const taken =
      typeof account?.isRecordTakenByOtherWorkspaceAsync === 'function'
        ? await account.isRecordTakenByOtherWorkspaceAsync(workspaceId, '/plugins', id)
        : account?.isRecordTakenByOtherWorkspace?.(workspaceId, '/plugins', id)
    if (taken) {
      throw new Error(`该插件 ID 已被其他空间占用：${id}`)
    }
  }

  /** 线上：空间成员即可打包。改沙箱源码仍要写权限。 */
  private requireWorkspaceMember() {
    const accountId = currentAccountId()
    const workspaceId = currentRequestWorkspaceId()
    const account = this.accountStore()
    if (!accountId || !workspaceId || !account?.isMember?.(accountId, workspaceId)) throw new Error('需要登录')
  }

  private async requireWorkspaceMemberAsync(): Promise<void> {
    const accountId = currentAccountId()
    const workspaceId = currentRequestWorkspaceId()
    const account = this.accountStore()
    const isMember =
      accountId && workspaceId && account
        ? typeof account.isMemberAsync === 'function'
          ? await account.isMemberAsync(accountId, workspaceId)
          : account.isMember?.(accountId, workspaceId)
        : false
    if (!isMember) throw new Error('需要登录')
  }

  /** 空间成员看得到 .plugin-dev；实例草稿权限仍单独放行。 */
  private canSeeSandboxes() {
    if (!rbacEnforced()) return true
    const accountId = currentAccountId()
    const workspaceId = currentRequestWorkspaceId()
    return Boolean(accountId && workspaceId && this.accountStore()?.isMember?.(accountId, workspaceId))
  }

  private async canSeeSandboxesAsync(): Promise<boolean> {
    if (!rbacEnforced()) return true
    const accountId = currentAccountId()
    const workspaceId = currentRequestWorkspaceId()
    const account = this.accountStore()
    if (!accountId || !workspaceId || !account) return false
    return Boolean(
      typeof account.isMemberAsync === 'function'
        ? await account.isMemberAsync(accountId, workspaceId)
        : account.isMember?.(accountId, workspaceId),
    )
  }

  private warnReadme(error: unknown) {
    this.ctx.logger('core-plugin-system').warn(error)
  }

  /** 将旧版仅存于 .plugin/<id>/ 尚未入不可变版本仓的产物惰性补录为 v1。 */
  private async ensureLegacyReleaseCaptured(id: string): Promise<ReleaseSnapshotEntry | null> {
    const hit = await this.findPluginDir(id)
    if (!hit || !(await hasBundleAsync(hit))) return null
    const codeVersion = await hashInstalledPluginCode(hit)
    if (!codeVersion) return null
    const existing = this.versionStore.resolveRelease(id, codeVersion)
    if (existing) return existing.entry
    const manifest = await readManifest(hit)
    const sandbox = this.sandboxPath(id)
    const sourceSnap = (await pathExists(join(sandbox, 'manifest.json')))
      ? await this.versionStore.captureSourceSnapshot(id, sandbox, { note: 'legacy-seed' }).catch(() => null)
      : null
    const captured = await this.versionStore.captureReleaseSnapshot(id, hit, codeVersion, {
      manifest,
      sourceHash: sourceSnap?.entry.sourceHash,
      note: 'legacy-seed',
    })
    return captured.entry
  }

  /** 安装目录没有 host.js/web.js 时，用沙箱再打一次。半成品目录不能直接挂。 */
  private async ensurePacked(id: string) {
    const hit = await this.findPluginDir(id)
    if (await hasBundleAsync(hit)) return hit
    const sandbox = this.sandboxPath(id)
    const [hasManifest, hostEntry, webEntry] = await Promise.all([
      pathExists(join(sandbox, 'manifest.json')),
      findEntryAsync(sandbox, HOST_ENTRIES),
      findEntryAsync(sandbox, WEB_ENTRIES),
    ])
    const isBuiltinTarget = this.isBuiltin(id)
    const canPack =
      hasManifest &&
      (hostPluginCodeAllowed() || isBuiltinTarget ? Boolean(hostEntry || webEntry) : Boolean(webEntry) && !hostEntry)
    if (!canPack) return hit
    if (rbacEnforced() && !(await this.viewerCanManageSourceAsync(id))) return hit
    await this.pack(id)
    return this.findPluginDir(id)
  }

  private async mountInstalled(id: string, releaseDir?: string) {
    const hit =
      releaseDir && (await pathExists(join(releaseDir, 'manifest.json')))
        ? releaseDir
        : await this.findPluginDir(id)
    if (!hit) throw new Error(`unknown store plugin: ${id}`)
    const manifest = await readManifest(hit)
    const hostFile = join(hit, 'host.js')
    let hasHostCode = false
    try {
      hasHostCode = Boolean((await readFile(hostFile, 'utf8')).trim())
    } catch (error) {
      if (!isNotFound(error)) throw error
    }
    const isBuiltinTarget = manifest.builtin === true || this.isBuiltin(manifest.id)
    if (hasHostCode && !hostPluginCodeAllowed() && !isBuiltinTarget) {
      throw new Error(CLOUD_HOST_PLUGIN_ERROR)
    }
    const existing = this.hub()?.snapshot?.()?.plugins?.find((row) => row.id === manifest.id)
    const hasWeb = await pathExists(join(hit, 'web.js'))
    const expectedWeb = hasWeb ? storeWebUrl(manifest.id, await hashInstalledPluginCode(hit)) : undefined
    if (!existing || existing.web !== expectedWeb) await this.mountFromDisk(manifest, hit)
    return manifest
  }

  private async findPluginDir(id: string) {
    if (!(await pathExists(this.pluginDir))) return null
    const guess = this.pluginPath(id)
    if (await pathExists(join(guess, 'manifest.json'))) return guess
    for (const name of await readdir(this.pluginDir)) {
      const dir = join(this.pluginDir, name)
      if (!(await isDirectory(dir))) continue
      if (!(await pathExists(join(dir, 'manifest.json')))) continue
      try {
        const manifest = await readManifest(dir)
        if (manifest.id === id) return dir
      } catch {
        // Ignore corrupt sibling manifests so one bad plugin dir never breaks discovery for healthy plugins.
      }
    }
    return null
  }

  getWorkerHost(id: string): PluginWorkerHost | undefined {
    return this.workerHosts.get(id)
  }

  private async mountFromDisk(manifest: StoreManifest, dir: string) {
    await this.assertNotTakenDownAsync(manifest.id)
    const hostFile = join(dir, 'host.js')
    const webFile = join(dir, 'web.js')
    let hostCode = ''
    try {
      hostCode = (await readFile(hostFile, 'utf8')).trim()
    } catch (error) {
      if (!isNotFound(error)) throw error
    }
    const [hasWeb, codeVersion] = await Promise.all([pathExists(webFile), hashInstalledPluginCode(dir)])
    if (!hostCode && !hasWeb) throw new Error(`plugin ${manifest.id} is not packed`)
    const isBuiltinTarget = manifest.builtin === true || this.isBuiltin(manifest.id)
    if (hostCode && !hostPluginCodeAllowed() && !isBuiltinTarget) {
      throw new Error(CLOUD_HOST_PLUGIN_ERROR)
    }
    const isolationMode = resolvePluginIsolationMode({ isBuiltin: isBuiltinTarget })
    let mod: Plugin & { inject?: string[]; setInstallDir?: (dir: string) => void }
    if (hostCode && isolationMode === 'worker') {
      mod = createWorkerBackedPlugin({
        pluginId: manifest.id,
        hostFile,
        installDir: dir,
        onHostCreated: (host) => {
          this.workerHosts.set(manifest.id, host)
        },
        onHostDisposed: (host) => {
          if (this.workerHosts.get(manifest.id) === host) {
            this.workerHosts.delete(manifest.id)
          }
        },
        onFault: async (reason) => {
          await this.hub().markPluginFailed?.(manifest.id, reason)
          this.invalidateList()
        },
      }) as Plugin & { inject?: string[]; setInstallDir?: (dir: string) => void }
    } else {
      this.workerHosts.delete(manifest.id)
      mod = (hostCode
        ? await importHostFile(hostFile)
        : { name: manifest.id, apply() {} }) as Plugin & {
        inject?: string[]
        setInstallDir?: (dir: string) => void
      }
      mod.setInstallDir?.(dir)
    }
    const locales = await readPluginLocales(dir)
    const entry: CatalogEntry = {
      id: manifest.id,
      name: manifest.name,
      layer: 'capability',
      blurb: manifest.blurb,
      plugin: mod,
      inject: mod.inject,
      togglable: true,
      enabled: true,
      web: hasWeb ? storeWebUrl(manifest.id, codeVersion) : undefined,
      packageName: `store:${manifest.id}`,
      ...(manifest.contributes ? { contributes: manifest.contributes } : {}),
      ...(locales ? { locales } : {}),
    }
    // Re-check takedown after async disk/module I/O so a concurrent takedown cannot be resurrected.
    await this.assertNotTakenDownAsync(manifest.id)
    await this.hub().adopt(entry)
  }

  /**
   * 线上只给当前账号在当前空间加载过或锁定安装过的插件。
   * 本机打开插件写的是 plugin_loads，不一定写 store.json；
   * 页面用动态 import 拉 web.js，不走带 Authorization 的 fetch。
   */
  private async canReadInstalledAsync(id: string): Promise<boolean> {
    if (await this.isTakenDownAsync(id)) return false
    const account = this.accountStore()
    const accountId = currentAccountId()
    const workspaceId = currentRequestWorkspaceId()
    if (rbacEnforced()) {
      if (!accountId || !workspaceId || !account) return false
      return Boolean(
        typeof account.canAccessPluginAsync === 'function'
          ? await account.canAccessPluginAsync(accountId, workspaceId, id)
          : account.canAccessPlugin?.(accountId, workspaceId, id),
      )
    }
    if (this.isEnabled(id) || Boolean(this.state.pinnedVersions[id])) return true
    if (accountId && workspaceId && account) {
      const allowed =
        typeof account.canAccessPluginAsync === 'function'
          ? await account.canAccessPluginAsync(accountId, workspaceId, id)
          : account.canAccessPlugin?.(accountId, workspaceId, id)
      if (allowed) return true
    }
    const loadedIds =
      typeof account?.loadedPluginIdsAsync === 'function'
        ? await account.loadedPluginIdsAsync()
        : account?.loadedPluginIds?.() ?? []
    return loadedIds.includes(id)
  }

  // --- Sandbox & README operations ---

  initSandbox(input: PluginCreateInput) {
    return initSandboxOp(this.internals, input)
  }

  listSandboxFiles(id: string) {
    return listSandboxFilesOp(this.internals, id)
  }

  readSandboxFile(id: string, file: string) {
    return readSandboxFileOp(this.internals, id, file)
  }

  writeSandboxFile(id: string, file: string, opts: { content?: string; delete?: boolean }) {
    return writeSandboxFileOp(this.internals, id, file, opts)
  }

  listSandboxes() {
    return listSandboxesOp(this.internals)
  }

  readReadme(id: string) {
    return readReadmeOp(this.internals, id)
  }

  writeReadme(id: string, markdown: string, options?: CollectionUpdateOptions) {
    return writeReadmeOp(this.internals, id, markdown, options)
  }

  // --- Listings, versions, marketplace & governance ---

  list(): Promise<StoreListing[]> {
    return listInstalledPluginsOp(this.internals)
  }

  getInstalledPlugin(id: string): Promise<StoreListing | null> {
    return getInstalledPluginOp(this.internals, id)
  }

  getSandboxSummary(id: string) {
    return getSandboxSummaryOp(this.internals, id)
  }

  listVersions(id: string) {
    return listVersionsOp(this.internals, id)
  }

  listPublicMarketplace(opts?: { refresh?: boolean; registryUrl?: string; fetcher?: FetchLike; locale?: string }) {
    return listPublicMarketplaceOp(this.internals, opts)
  }

  takedownPlugin(id: string, reason = '') {
    if (!isSafeId(id)) return takedownPluginOp(this.internals, id, reason)
    return this.withPluginOpLock(id, () => takedownPluginOp(this.internals, id, reason))
  }

  liftTakedown(id: string) {
    if (!isSafeId(id)) return liftTakedownOp(this.internals, id)
    return this.withPluginOpLock(id, () => liftTakedownOp(this.internals, id))
  }

  submitPublicPlugin(id: string, versionOrHash?: string, note = '') {
    return submitPublicPluginOp(this.internals, id, versionOrHash, note)
  }

  listPublicPluginAdminData() {
    return listPublicPluginAdminDataOp(this.internals)
  }

  reviewPublicPluginSubmission(
    submissionId: string,
    opts: { approve: boolean; promoteBuiltin?: boolean; reviewNote?: string },
  ) {
    return reviewPublicPluginSubmissionOp(this.internals, submissionId, opts)
  }

  revokePublicPlugin(id: string, versionOrHash?: string) {
    if (!isSafeId(id)) return revokePublicPluginOp(this.internals, id, versionOrHash)
    return this.withPluginOpLock(id, () => revokePublicPluginOp(this.internals, id, versionOrHash))
  }

  // --- Pack, install, lifecycle & activation ---

  async pack(id: string) {
    if (!isSafeId(id)) throw new Error(`invalid plugin id: ${id}`)
    return this.withPluginOpLock(id, () => packLockedOp(this.internals, id))
  }

  /** 根据最新启用范围规则（空间默认 / 个人覆盖）同步 hub 挂载状态。 */
  async syncActivationMount(id: string) {
    if (!isSafeId(id)) return
    return this.withPluginOpLock(id, async () => {
      if (isRetiredStorePluginId(id)) {
        this.ctx
          .logger('core-plugin-system')
          .info(`Skipping retired store plugin "${id}" during activation sync (promoted to core builtin or removed).`)
        await this.hub().drop(id).catch(() => undefined)
        this.invalidateList()
        return
      }
      if (await this.isTakenDownAsync(id)) {
        await this.hub().drop(id).catch(() => undefined)
        this.invalidateList()
        return
      }
      const account = this.accountStore()
      const loadedIds =
        typeof account?.loadedPluginIdsAsync === 'function'
          ? await account.loadedPluginIdsAsync()
          : account?.loadedPluginIds?.() ?? []
      const shouldMount = this.isEnabled(id) || loadedIds.includes(id)
      if (shouldMount) {
        const hit = await this.ensurePacked(id)
        if (hit) {
          await this.mountInstalled(id).catch(() => undefined)
        } else {
          const activeVer =
            typeof account?.anyActiveUserPluginVersionAsync === 'function'
              ? await account.anyActiveUserPluginVersionAsync(id)
              : account?.anyActiveUserPluginVersion?.(id)
          const resolved = activeVer ? await this.versionStore.resolveReleaseAsync(id, activeVer) : null
          if (resolved) {
            const mountDir =
              (await this.versionStore.materializeReleaseDirAsync(id, resolved.entry.codeHash)) ?? resolved.dir
            await this.mountFromDisk(resolved.entry.manifest, mountDir).catch(() => undefined)
          }
        }
      } else {
        await this.hub().drop(id).catch(() => undefined)
      }
      this.invalidateList()
    })
  }

  installVersion(id: string, versionOrHash?: string) {
    if (!isSafeId(id)) return installVersionOp(this.internals, id, versionOrHash)
    return this.withPluginOpLock(id, () => installVersionOp(this.internals, id, versionOrHash))
  }

  openPlugin(id: string, opts?: { version?: string }) {
    if (!isSafeId(id)) return openPluginOp(this.internals, id, opts)
    return this.withPluginOpLock(id, () => openPluginOp(this.internals, id, opts))
  }

  uninstallMyInstall(id: string) {
    if (!isSafeId(id)) return uninstallMyInstallOp(this.internals, id)
    return this.withPluginOpLock(id, () => uninstallMyInstallOp(this.internals, id))
  }

  close(id: string) {
    if (!isSafeId(id)) return closePluginOp(this.internals, id)
    return this.withPluginOpLock(id, () => closePluginOp(this.internals, id))
  }

  uninstall(id: string) {
    if (!isSafeId(id)) return uninstallPluginOp(this.internals, id)
    return this.withPluginOpLock(id, () => uninstallPluginOp(this.internals, id))
  }

  destroy(id: string) {
    if (!isSafeId(id)) return destroyPluginOp(this.internals, id)
    return this.withPluginOpLock(id, () => destroyPluginOp(this.internals, id))
  }

  // --- Rollback, zip & GitHub/registry distribution ---

  rollbackSource(id: string, ref: string, opts?: { repack?: boolean }) {
    if (!isSafeId(id)) return rollbackSourceOp(this.internals, id, ref, opts)
    return this.withPluginOpLock(id, () => rollbackSourceOp(this.internals, id, ref, opts))
  }

  downloadReleaseZip(id: string, versionOrHash?: string) {
    return downloadReleaseZipOp(this.internals, id, versionOrHash)
  }

  importPluginZip(
    zipBuffer: Buffer,
    opts?: { pluginId?: string; submitPublic?: boolean; note?: string; stripUntrustedBuiltin?: boolean },
  ) {
    return importPluginZipOp(this.internals, zipBuffer, opts)
  }

  installFromRegistry(pluginId: string, opts?: { autoStart?: boolean; registryUrl?: string; fetcher?: FetchLike }) {
    return installFromRegistryOp(this.internals, pluginId, opts)
  }

  importFromGitHub(input: {
    url: string
    pluginId?: string
    sha256?: string
    submitPublic?: boolean
    note?: string
    autoStart?: boolean
    fetcher?: FetchLike
  }) {
    return importFromGitHubOp(this.internals, input)
  }

  // --- Runtime restore & file serving ---

  async restore() {
    const acct = this.accountStore()
    const loadedIds =
      typeof acct?.loadedPluginIdsAsync === 'function'
        ? await acct.loadedPluginIdsAsync()
        : acct?.loadedPluginIds?.() ?? []
    const ids = [...new Set([...loadedIds, ...this.state.enabled])]
    if (ids.length === 0) return
    const run = async () => {
      for (const id of ids) {
        if (isRetiredStorePluginId(id)) {
          this.ctx
            .logger('core-plugin-system')
            .info(`Skipping retired store plugin "${id}" during boot restore (promoted to core builtin or removed).`)
          continue
        }
        if (await this.isTakenDownAsync(id)) continue
        try {
          let hit = await this.findPluginDir(id)
          if (!hit) {
            const currentAcct = this.accountStore()
            const activeVer =
              (typeof currentAcct?.anyActiveUserPluginVersionAsync === 'function'
                ? await currentAcct.anyActiveUserPluginVersionAsync(id)
                : currentAcct?.anyActiveUserPluginVersion?.(id)) ||
              this.state.pinnedVersions[id] ||
              null
            const resolved = activeVer ? await this.versionStore.resolveReleaseAsync(id, activeVer) : null
            if (resolved) {
              hit = (await this.versionStore.materializeReleaseDirAsync(id, resolved.entry.codeHash)) ?? resolved.dir
            }
          }
          if (!hit) continue
          const manifest = await readManifest(hit)
          if (isRetiredStorePluginId(manifest.id)) {
            this.ctx
              .logger('core-plugin-system')
              .info(
                `Skipping retired store plugin "${manifest.id}" during boot restore (promoted to core builtin or removed).`,
              )
            continue
          }
          const codeVersion = (await hashInstalledPluginCode(hit)) ?? 'empty'
          if (codeVersion !== 'empty') {
            await this.versionStore
              .captureReleaseSnapshot(manifest.id, hit, codeVersion, { manifest, note: 'restore' })
              .catch(() => null)
          }
          await this.mountFromDisk(manifest, hit)
        } catch (error) {
          this.ctx.logger('core-plugin-system').error(error)
        }
      }
    }
    // 整个 boot:plugins 期间复用集合级 resource_policies 扫描（插件挂载触发的 /views 种子视图、
    // shareScope 计算等对同一 (workspace, collection) 只扫一次），已存在策略行不再发起冗余写入。
    const account = this.accountStore() as { runWithPolicyReadScope?: <T>(fn: () => T) => T } | undefined
    const scopedRun = () =>
      typeof account?.runWithPolicyReadScope === 'function' ? account.runWithPolicyReadScope(run) : run()
    const obs = getObservabilityPort(this.ctx)
    if (obs?.runWithObsContext) return obs.runWithObsContext('boot:plugins', scopedRun)
    return scopedRun()
  }

  async readInstalledFile(id: string, file: string, requestedVersion?: string | null) {
    if (!isSafeId(id) || !ALLOWED_FILES.has(file)) throw new Error('not found')
    if (await this.isTakenDownAsync(id)) throw new Error('not found')
    if (file === 'host.js' && !hostPluginCodeAllowed() && !this.isBuiltin(id)) throw new Error('not found')
    if (!(await this.canReadInstalledAsync(id))) throw new Error('not found')

    const accountId = currentAccountId()
    const workspaceId = currentRequestWorkspaceId()
    const account = this.accountStore()
    const pinnedFromAccount =
      accountId && workspaceId && account
        ? typeof account.pinnedPluginVersionAsync === 'function'
          ? await account.pinnedPluginVersionAsync(accountId, workspaceId, id)
          : account.pinnedPluginVersion?.(accountId, workspaceId, id)
        : null
    const pinnedVersion =
      pinnedFromAccount ||
      (!rbacEnforced() ? this.state.pinnedVersions[id] : null) ||
      null

    const cleanRequested = String(requestedVersion ?? '').trim().toLowerCase()
    const requestedHash = /^[0-9a-f]{6,64}$/.test(cleanRequested) ? cleanRequested : null
    const canReadSource = !rbacEnforced() || (await this.viewerCanReadSourceRecordAsync(id))
    const publicHashes = canReadSource ? null : await this.approvedPublicHashesForAsync(id)
    if (requestedHash && !canReadSource) {
      const allowedRequested =
        (pinnedVersion && requestedHash === pinnedVersion.toLowerCase()) ||
        Boolean(publicHashes?.has(requestedHash))
      if (!allowedRequested) throw new Error('not found')
    }
    const targetHash = requestedHash || pinnedVersion
    if (targetHash) {
      const fromRelease = await this.versionStore.readReleaseFile(id, targetHash, file)
      if (fromRelease != null) return fromRelease
    }
    if (pinnedVersion && pinnedVersion !== targetHash) {
      const fromPin = await this.versionStore.readReleaseFile(id, pinnedVersion, file)
      if (fromPin != null) return fromPin
    }
    if (!canReadSource) throw new Error('not found')
    const hit = await this.findPluginDir(id)
    if (!hit) throw new Error('not found')
    try {
      return await readFile(join(hit, file), 'utf8')
    } catch (error) {
      if (isNotFound(error)) throw new Error('not found')
      throw error
    }
  }
}

export async function openStore(ctx: Context) {
  const store = new PluginStoreService(ctx, defaultPluginDir(), defaultStatePath(), defaultSandboxDir()).open()
  try {
    await store.restore()
  } catch (error) {
    ctx.logger('core-plugin-system').error(error)
  }
  ctx.inject(['http'], (httpCtx) => {
    registerPluginStoreRoutes(httpCtx, store)
  })
  return store
}

declare module 'cordis' {
  interface Context {
    pluginStore: PluginStoreService
  }
}
