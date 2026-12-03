import type { CollectionUpdateOptions } from '@biu/type-file-system'
import { existsSync, mkdirSync, readFileSync, watch, type FSWatcher } from 'node:fs'
import { readdir, readFile } from 'node:fs/promises'
import { dirname, join, resolve } from 'node:path'
import { Service, type Context, type Plugin } from 'cordis'
import type { CatalogEntry } from '@biu/host-hub'
import { getAccountService } from '@biu/host-account'
import { registerBuiltinPluginLookup } from '@biu/host-account/store'
import {
  biuSqlitePath,
  currentAccountId,
  currentRequestWorkspaceId,
  DATA_DIR_NAME,
} from '@biu/host-plugin-loader/data-dir'
import { getHttpPort, getRealtimePort } from '@biu/host-plugin-loader/ports'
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
  type PluginStoreInternals,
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

export {
  CLOUD_HOST_PLUGIN_ERROR,
  type StoreListing,
  type StoreManifest,
} from './plugin-store-types.ts'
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

export class PluginStoreService extends Service {
  private state: StoreState = emptyState()
  private stateWriteQueue: Promise<void> = Promise.resolve()
  private listCache: StoreListing[] | null = null
  private sandboxWatch: FSWatcher | null = null
  private sandboxNotifyTimer: ReturnType<typeof setTimeout> | null = null
  private pluginOpLocks = new Map<string, Promise<void>>()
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
    this.versionStore = new PluginVersionStore(this.versionsDir)
    this.internals = this.buildInternals()
    this.ctx.effect(
      () => registerBuiltinPluginLookup((id) => this.isBuiltin(id)),
      'pluginStore.builtinLookup',
    )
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
      contentSqlitePath: () => this.contentSqlitePath(),
      isEnabled: (id) => this.isEnabled(id),
      setEnabled: (id, enabled) => this.setEnabled(id, enabled),
      setLocalPinnedVersion: (id, codeHash) => this.setLocalPinnedVersion(id, codeHash),
      touchLastRun: (id) => this.touchLastRun(id),
      broadcastPluginUpdate: () => this.broadcastPluginUpdate(),
      pluginPath: (id) => this.pluginPath(id),
      sandboxPath: (id) => this.sandboxPath(id),
      isBuiltin: (id) => this.isBuiltin(id),
      isTakenDown: (id) => this.isTakenDown(id),
      approvedPublicHashesFor: (id) => this.approvedPublicHashesFor(id),
      isPublicPlugin: (id) => this.isPublicPlugin(id),
      takedownInfo: (id) => this.takedownInfo(id),
      assertNotTakenDown: (id) => this.assertNotTakenDown(id),
      viewerIsSuperAdmin: () => this.viewerIsSuperAdmin(),
      viewerHasOwnInstall: (id) => this.viewerHasOwnInstall(id),
      viewerCanReadSourceRecord: (id) => this.viewerCanReadSourceRecord(id),
      viewerCanManageSource: (id) => this.viewerCanManageSource(id),
      requireBuiltinManager: (id) => this.requireBuiltinManager(id),
      assertNotTakenByOtherWorkspace: (id) => this.assertNotTakenByOtherWorkspace(id),
      requireWorkspaceMember: () => this.requireWorkspaceMember(),
      canSeeSandboxes: () => this.canSeeSandboxes(),
      ensureLegacyReleaseCaptured: (id) => this.ensureLegacyReleaseCaptured(id),
      ensurePacked: (id) => this.ensurePacked(id),
      findPluginDir: (id) => this.findPluginDir(id),
      mountInstalled: (id, releaseDir) => this.mountInstalled(id, releaseDir),
      mountFromDisk: (manifest, dir) => this.mountFromDisk(manifest, dir),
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
    const prev = this.pluginOpLocks.get(id) ?? Promise.resolve()
    const next = prev.then(fn, fn)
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

  /** 随仓库发布的 .plugin-dev 插件。用户后来开的沙箱没有这个标记。 */
  isBuiltin(id: string) {
    if (!/^[a-z][a-z0-9-]{1,40}$/.test(id)) return false
    for (const dir of [this.sandboxPath(id), this.pluginPath(id)]) {
      const file = join(dir, 'manifest.json')
      if (!existsSync(file)) continue
      try {
        const raw = JSON.parse(readFileSync(file, 'utf8')) as { id?: unknown; builtin?: unknown }
        if (raw.builtin === true && String(raw.id ?? '') === id) return true
      } catch {
        /* 坏清单不当内置 */
      }
    }
    return false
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
      this.sandboxWatch = watch(this.sandboxDir, { recursive: true }, () => this.notifySandboxChanged())
      this.ctx.effect(
        () => () => {
          this.sandboxWatch?.close()
          this.sandboxWatch = null
          if (this.sandboxNotifyTimer) clearTimeout(this.sandboxNotifyTimer)
          this.sandboxNotifyTimer = null
        },
        'pluginStore.sandboxWatch',
      )
    } catch {
      /* 监听失败时，打开表格仍会拉取磁盘 */
    }
  }

  private notifySandboxChanged() {
    if (this.sandboxNotifyTimer) return
    this.sandboxNotifyTimer = setTimeout(() => {
      this.sandboxNotifyTimer = null
      this.invalidateList()
      const payload = { ts: Date.now(), collection: '/plugins' }
      const http = getHttpPort(this.ctx)
      if (http?.broadcast) {
        http.broadcast('database', payload)
      } else {
        void getRealtimePort(this.ctx)?.publish?.('biu:ws:broadcast', { type: 'database', payload })
      }
    }, 80)
  }

  private hub(): StoreHub {
    return this.ctx.hub as unknown as StoreHub
  }

  private accountStore() {
    return getAccountService(this.ctx)?.store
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
  }

  private contentSqlitePath() {
    // Explicit/custom plugin roots represent a self-contained instance (also
    // used by tests). The default root keeps honoring BIU_HOME/Electron data.
    if (resolve(this.pluginDir) !== resolve(defaultPluginDir())) {
      return join(dirname(resolve(this.pluginDir)), DATA_DIR_NAME, 'biu.sqlite')
    }
    return biuSqlitePath()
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

  private broadcastPluginUpdate() {
    const dbPayload = { ts: Date.now(), collection: '/plugins' }
    const changedPayload = { ts: Date.now() }
    const http = getHttpPort(this.ctx)
    if (http?.broadcast) {
      http.broadcast('database', dbPayload)
      http.broadcast('plugins/changed', changedPayload)
      return
    }
    const realtime = getRealtimePort(this.ctx)
    void realtime?.publish?.('biu:ws:broadcast', { type: 'database', payload: dbPayload })
    void realtime?.publish?.('biu:ws:broadcast', { type: 'plugins/changed', payload: changedPayload })
  }

  isTakenDown(id: string): boolean {
    if (!isSafeId(id)) return false
    const account = this.accountStore()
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

  isPublicPlugin(id: string): boolean {
    return this.approvedPublicHashesFor(id).size > 0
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

  private assertNotTakenDown(id: string) {
    const info = this.takedownInfo(id)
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

  /** 内置插件的安装、卸载、源码与介绍只有超级管理员能改。 */
  private requireBuiltinManager(id: string) {
    if (!rbacEnforced()) return
    if (!this.isBuiltin(id)) {
      this.requireWorkspaceMember()
      return
    }
    if (!this.viewerIsSuperAdmin()) throw new Error('只有超级管理员可以更改内置插件')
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

  /** 线上：空间成员即可打包。改沙箱源码仍要写权限。 */
  private requireWorkspaceMember() {
    const accountId = currentAccountId()
    const workspaceId = currentRequestWorkspaceId()
    const account = this.accountStore()
    if (!accountId || !workspaceId || !account?.isMember?.(accountId, workspaceId)) throw new Error('需要登录')
  }

  /** 空间成员看得到 .plugin-dev；实例草稿权限仍单独放行。 */
  private canSeeSandboxes() {
    if (!rbacEnforced()) return true
    const accountId = currentAccountId()
    const workspaceId = currentRequestWorkspaceId()
    return Boolean(accountId && workspaceId && this.accountStore()?.isMember?.(accountId, workspaceId))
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
    if (rbacEnforced() && this.isBuiltin(id) && !this.viewerIsSuperAdmin()) return hit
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
      const manifest = await readManifest(dir)
      if (manifest.id === id) return dir
    }
    return null
  }

  private async mountFromDisk(manifest: StoreManifest, dir: string) {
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
    const mod = (hostCode
      ? await importHostFile(hostFile)
      : { name: manifest.id, apply() {} }) as Plugin & { inject?: string[]; setInstallDir?: (dir: string) => void }
    mod.setInstallDir?.(dir)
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
    }
    await this.hub().adopt(entry)
  }

  /**
   * 线上只给当前账号在当前空间加载过或锁定安装过的插件。
   * 本机打开插件写的是 plugin_loads，不一定写 store.json；
   * 页面用动态 import 拉 web.js，不走带 Authorization 的 fetch。
   */
  private canReadInstalled(id: string) {
    if (this.isTakenDown(id)) return false
    const account = this.accountStore()
    const accountId = currentAccountId()
    const workspaceId = currentRequestWorkspaceId()
    if (rbacEnforced()) {
      return Boolean(accountId && workspaceId && account?.canAccessPlugin?.(accountId, workspaceId, id))
    }
    if (this.isEnabled(id) || Boolean(this.state.pinnedVersions[id])) return true
    if (accountId && workspaceId && account?.canAccessPlugin?.(accountId, workspaceId, id)) return true
    return Boolean(account?.loadedPluginIds?.().includes(id))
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

  listVersions(id: string) {
    return listVersionsOp(this.internals, id)
  }

  listPublicMarketplace(opts?: { refresh?: boolean; registryUrl?: string; fetcher?: FetchLike }) {
    return listPublicMarketplaceOp(this.internals, opts)
  }

  takedownPlugin(id: string, reason = '') {
    return takedownPluginOp(this.internals, id, reason)
  }

  liftTakedown(id: string) {
    return liftTakedownOp(this.internals, id)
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
    return revokePublicPluginOp(this.internals, id, versionOrHash)
  }

  // --- Pack, install, lifecycle & activation ---

  async pack(id: string) {
    if (!isSafeId(id)) throw new Error(`invalid plugin id: ${id}`)
    return this.withPluginOpLock(id, () => packLockedOp(this.internals, id))
  }

  /** 根据最新启用范围规则（空间默认 / 个人覆盖）同步 hub 挂载状态。 */
  async syncActivationMount(id: string) {
    if (!isSafeId(id)) return
    if (this.isTakenDown(id)) {
      await this.hub().drop(id).catch(() => undefined)
      this.invalidateList()
      return
    }
    const account = this.accountStore()
    const shouldMount = this.isEnabled(id) || Boolean(account?.loadedPluginIds?.().includes(id))
    if (shouldMount) {
      const hit = await this.ensurePacked(id)
      if (hit) {
        await this.mountInstalled(id).catch(() => undefined)
      } else {
        const activeVer = account?.anyActiveUserPluginVersion?.(id)
        const resolved = activeVer ? this.versionStore.resolveRelease(id, activeVer) : null
        if (resolved) await this.mountFromDisk(resolved.entry.manifest, resolved.dir).catch(() => undefined)
      }
    } else {
      await this.hub().drop(id).catch(() => undefined)
    }
    this.invalidateList()
  }

  installVersion(id: string, versionOrHash?: string) {
    return installVersionOp(this.internals, id, versionOrHash)
  }

  openPlugin(id: string, opts?: { version?: string }) {
    return openPluginOp(this.internals, id, opts)
  }

  uninstallMyInstall(id: string) {
    return uninstallMyInstallOp(this.internals, id)
  }

  close(id: string) {
    return closePluginOp(this.internals, id)
  }

  uninstall(id: string) {
    return uninstallPluginOp(this.internals, id)
  }

  destroy(id: string) {
    return destroyPluginOp(this.internals, id)
  }

  // --- Rollback, zip & GitHub/registry distribution ---

  rollbackSource(id: string, ref: string, opts?: { repack?: boolean }) {
    return rollbackSourceOp(this.internals, id, ref, opts)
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
    const ids = [...new Set([...(this.accountStore()?.loadedPluginIds?.() ?? []), ...this.state.enabled])]
    for (const id of ids) {
      if (this.isTakenDown(id)) continue
      let hit = await this.findPluginDir(id)
      if (!hit) {
        const activeVer =
          this.accountStore()?.anyActiveUserPluginVersion?.(id) || this.state.pinnedVersions[id] || null
        const resolved = activeVer ? this.versionStore.resolveRelease(id, activeVer) : null
        if (resolved) hit = resolved.dir
      }
      if (!hit) continue
      try {
        const manifest = await readManifest(hit)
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

  async readInstalledFile(id: string, file: string, requestedVersion?: string | null) {
    if (!isSafeId(id) || !ALLOWED_FILES.has(file)) throw new Error('not found')
    if (this.isTakenDown(id)) throw new Error('not found')
    if (file === 'host.js' && !hostPluginCodeAllowed() && !this.isBuiltin(id)) throw new Error('not found')
    if (!this.canReadInstalled(id)) throw new Error('not found')

    const accountId = currentAccountId()
    const workspaceId = currentRequestWorkspaceId()
    const pinnedVersion =
      (accountId && workspaceId && this.accountStore()?.pinnedPluginVersion?.(accountId, workspaceId, id)) ||
      (!rbacEnforced() ? this.state.pinnedVersions[id] : null) ||
      null

    const cleanRequested = String(requestedVersion ?? '').trim().toLowerCase()
    const requestedHash = /^[0-9a-f]{6,64}$/.test(cleanRequested) ? cleanRequested : null
    const canReadSource = !rbacEnforced() || this.viewerCanReadSourceRecord(id)
    const publicHashes = canReadSource ? null : this.approvedPublicHashesFor(id)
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
