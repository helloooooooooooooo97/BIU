import type { CollectionUpdateOptions } from '@biu/type-file-system'
import type { FSWatcher } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { Service, type Context } from 'cordis'
import { BoundedMap } from '@biu/web-client/cache'
import { getPluginEnvConfig } from '@biu/host-runtime'
import { bindObservability, getBlobPort, registerBuiltinPluginLookup } from '@biu/host-runtime/ports'
import type { PluginCreateInput } from './plugin-create.ts'
import type { FetchLike } from './github-registry.ts'
import { PluginVersionStore, type TakedownRecord } from './version-store.ts'
import { isSafeId, type PluginStoreInternals, type StoreListing, type StoreState } from './plugin-store-types.ts'
import { defaultPluginDir, defaultSandboxDir, defaultStatePath, defaultVersionsDir } from './plugin-manifest-io.ts'
import * as sandboxOps from './plugin-sandbox-ops.ts'
import * as recordsRepo from './plugin-records-repo.ts'
import * as installOps from './plugin-install-ops.ts'
import * as distributionOps from './plugin-distribution-ops.ts'
import { registerPluginStoreRoutes } from './plugin-http-routes.ts'
import type { PluginWorkerHost } from './plugin-worker-host.ts'
import {
  approvedPublicHashesForAsync,
  isPublicPluginAsync,
  isTakenDownAsync,
  takedownInfoAsync,
  viewerCanManageSourceAsync,
  viewerCanReadSourceRecordAsync,
  viewerIsSuperAdminAsync,
  type PluginAuthzDeps,
} from './store/authz-and-policy.ts'
import type { SandboxWatcher } from './store/broadcast-and-watch.ts'
import { createPluginStoreWiring } from './store/internals-factory.ts'
import {
  readInstalledFile,
  restorePlugins,
  syncActivationMount,
  type PluginRuntimeDeps,
} from './store/mount-and-runtime.ts'
import {
  BuiltinPluginCache,
  MAX_BUILTIN_CACHE_ENTRIES,
  PluginOpLockRegistry,
  PluginStateController,
} from './store/state-and-locks.ts'

export { CLOUD_HOST_PLUGIN_ERROR, type StoreListing, type StoreManifest } from './plugin-store-types.ts'
export { RETIRED_STORE_PLUGIN_IDS, isRetiredStorePluginId } from './store/retired-plugins.ts'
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
  private listCache: StoreListing[] | null = null
  private readonly workerHosts = new BoundedMap<string, PluginWorkerHost>(512)
  private readonly opLocks = new PluginOpLockRegistry()
  private readonly builtinCache: BuiltinPluginCache
  private readonly stateCtrl: PluginStateController
  private readonly sandboxWatcher: SandboxWatcher
  private readonly authzDeps: PluginAuthzDeps
  private readonly runtimeDeps: PluginRuntimeDeps
  private readonly internals: PluginStoreInternals
  readonly versionsDir: string
  readonly versionStore: PluginVersionStore

  constructor(
    ctx: Context,
    readonly pluginDir: string,
    statePath: string,
    readonly sandboxDir: string = defaultSandboxDir(),
    versionsDir?: string,
  ) {
    super(ctx, 'pluginStore')
    this.versionsDir =
      versionsDir ??
      (getPluginEnvConfig().versionsDir && resolve(pluginDir) === resolve(defaultPluginDir())
        ? defaultVersionsDir()
        : join(dirname(resolve(pluginDir)), '.plugin-versions'))
    this.versionStore = new PluginVersionStore(this.versionsDir, {
      blob: () => getBlobPort(this.ctx),
    })
    this.builtinCache = new BuiltinPluginCache(
      (id) => this.sandboxPath(id),
      (id) => this.pluginPath(id),
    )
    this.stateCtrl = new PluginStateController(this.ctx, statePath, () => this.invalidateList())
    const wiring = createPluginStoreWiring({
      ctx: this.ctx,
      pluginDir: this.pluginDir,
      sandboxDir: this.sandboxDir,
      versionsDir: this.versionsDir,
      versionStore: this.versionStore,
      workerHosts: this.workerHosts,
      opLocks: this.opLocks,
      builtinCache: this.builtinCache,
      stateCtrl: this.stateCtrl,
      getListCache: () => this.listCache,
      setListCache: (items) => { this.listCache = items },
      invalidateList: () => this.invalidateList(),
      pluginPath: (id) => this.pluginPath(id),
      sandboxPath: (id) => this.sandboxPath(id),
      list: () => this.list(),
      pack: (id) => this.pack(id),
      initSandbox: (input) => this.initSandbox(input),
      installVersion: (id, versionOrHash) => this.installVersion(id, versionOrHash),
      uninstall: (id) => this.uninstall(id),
      readReadme: (id) => this.readReadme(id),
      submitPublicPlugin: (id, versionOrHash, note) => this.submitPublicPlugin(id, versionOrHash, note),
    })
    this.authzDeps = wiring.authzDeps
    this.runtimeDeps = wiring.runtimeDeps
    this.sandboxWatcher = wiring.sandboxWatcher
    this.internals = wiring.internals
    this.ctx.effect(() => registerBuiltinPluginLookup((id) => this.isBuiltin(id)), 'pluginStore.builtinLookup')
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

  private get state(): StoreState { return this.stateCtrl.getState() }
  private get sandboxWatch(): FSWatcher | null { return this.sandboxWatcher.watcher }
  private notifySandboxChanged(filename?: string | Buffer | null) { this.sandboxWatcher.notifyChanged(filename) }
  private setEnabled(id: string, enabled: boolean) { return this.stateCtrl.setEnabled(id, enabled) }
  private setLocalPinnedVersion(id: string, codeHash: string | null) { return this.stateCtrl.setLocalPinnedVersion(id, codeHash) }
  private touchLastRun(id: string) { return this.stateCtrl.touchLastRun(id) }
  private invalidateList() {
    this.listCache = null
    this.builtinCache.clear()
  }
  private locked<T>(id: string, fn: () => Promise<T>): Promise<T> {
    return isSafeId(id) ? this.opLocks.run(id, fn) : fn()
  }

  wireObservability(ctx: Context = this.ctx) {
    bindObservability(ctx, 'pluginStore.observability', (obs) => [
      obs.registerCacheStat('pluginStore.builtinCache', () => ({
        size: this.builtinCache.entries.size,
        maxSize: MAX_BUILTIN_CACHE_ENTRIES,
      })),
      obs.registerCacheStat('pluginStore.workerHosts', () => ({
        size: this.workerHosts.size,
        maxSize: 512,
      })),
    ])
  }

  isBuiltin(id: string) { return this.builtinCache.isBuiltin(id) }
  isBuiltinAsync(id: string) { return this.builtinCache.isBuiltinAsync(id) }
  open() {
    if (this.stateCtrl.openLocalState()) this.sandboxWatcher.start()
    return this
  }
  async openAsync() {
    if (await this.stateCtrl.openLocalStateAsync()) await this.sandboxWatcher.startAsync()
    return this
  }
  pluginPath(id: string) { return join(this.pluginDir, id) }
  sandboxPath(id: string) { return join(this.sandboxDir, id) }
  getWorkerHost(id: string): PluginWorkerHost | undefined { return this.workerHosts.get(id) }

  // --- Authz & takedown queries ---

  isTakenDownAsync(id: string): Promise<boolean> { return isTakenDownAsync(this.authzDeps, id) }
  approvedPublicHashesForAsync(id: string): Promise<Set<string>> { return approvedPublicHashesForAsync(this.authzDeps, id) }
  isPublicPluginAsync(id: string): Promise<boolean> { return isPublicPluginAsync(this.authzDeps, id) }
  takedownInfoAsync(id: string): Promise<TakedownRecord | null> { return takedownInfoAsync(this.authzDeps, id) }
  viewerCanReadSourceRecordAsync(id: string): Promise<boolean> { return viewerCanReadSourceRecordAsync(this.authzDeps, id) }
  viewerCanManageSourceAsync(id: string): Promise<boolean> { return viewerCanManageSourceAsync(this.authzDeps, id) }
  viewerIsSuperAdminAsync(): Promise<boolean> { return viewerIsSuperAdminAsync(this.authzDeps) }

  // --- Sandbox & README operations ---

  initSandbox(input: PluginCreateInput) { return sandboxOps.initSandboxOp(this.internals, input) }
  listSandboxFiles(id: string) { return sandboxOps.listSandboxFilesOp(this.internals, id) }
  readSandboxFile(id: string, file: string) { return sandboxOps.readSandboxFileOp(this.internals, id, file) }
  writeSandboxFile(id: string, file: string, opts: { content?: string; delete?: boolean }) {
    return sandboxOps.writeSandboxFileOp(this.internals, id, file, opts)
  }
  listSandboxes() { return sandboxOps.listSandboxesOp(this.internals) }
  readReadme(id: string) { return sandboxOps.readReadmeOp(this.internals, id) }
  writeReadme(id: string, markdown: string, options?: CollectionUpdateOptions) {
    return sandboxOps.writeReadmeOp(this.internals, id, markdown, options)
  }

  // --- Listings, versions, marketplace & governance ---

  list(): Promise<StoreListing[]> { return recordsRepo.listInstalledPluginsOp(this.internals) }
  getInstalledPlugin(id: string): Promise<StoreListing | null> { return recordsRepo.getInstalledPluginOp(this.internals, id) }
  getSandboxSummary(id: string) { return recordsRepo.getSandboxSummaryOp(this.internals, id) }
  listVersions(id: string) { return recordsRepo.listVersionsOp(this.internals, id) }
  listPublicMarketplace(opts?: { refresh?: boolean; registryUrl?: string; fetcher?: FetchLike; locale?: string }) {
    return recordsRepo.listPublicMarketplaceOp(this.internals, opts)
  }
  takedownPlugin(id: string, reason = '') { return this.locked(id, () => recordsRepo.takedownPluginOp(this.internals, id, reason)) }
  liftTakedown(id: string) { return this.locked(id, () => recordsRepo.liftTakedownOp(this.internals, id)) }
  submitPublicPlugin(id: string, versionOrHash?: string, note = '') {
    return recordsRepo.submitPublicPluginOp(this.internals, id, versionOrHash, note)
  }
  listPublicPluginAdminData() { return recordsRepo.listPublicPluginAdminDataOp(this.internals) }
  reviewPublicPluginSubmission(
    submissionId: string,
    opts: { approve: boolean; promoteBuiltin?: boolean; reviewNote?: string },
  ) {
    return recordsRepo.reviewPublicPluginSubmissionOp(this.internals, submissionId, opts)
  }
  revokePublicPlugin(id: string, versionOrHash?: string) {
    return this.locked(id, () => recordsRepo.revokePublicPluginOp(this.internals, id, versionOrHash))
  }

  // --- Pack, install, lifecycle & activation ---

  async pack(id: string) {
    if (!isSafeId(id)) throw new Error(`invalid plugin id: ${id}`)
    return this.opLocks.run(id, () => installOps.packLockedOp(this.internals, id))
  }
  syncActivationMount(id: string) { return syncActivationMount(this.runtimeDeps, id) }
  installVersion(id: string, versionOrHash?: string) {
    return this.locked(id, () => installOps.installVersionOp(this.internals, id, versionOrHash))
  }
  openPlugin(id: string, opts?: { version?: string }) {
    return this.locked(id, () => installOps.openPluginOp(this.internals, id, opts))
  }
  uninstallMyInstall(id: string) { return this.locked(id, () => installOps.uninstallMyInstallOp(this.internals, id)) }
  close(id: string) { return this.locked(id, () => installOps.closePluginOp(this.internals, id)) }
  uninstall(id: string) { return this.locked(id, () => installOps.uninstallPluginOp(this.internals, id)) }
  destroy(id: string) { return this.locked(id, () => installOps.destroyPluginOp(this.internals, id)) }

  // --- Rollback, zip & GitHub/registry distribution ---

  rollbackSource(id: string, ref: string, opts?: { repack?: boolean }) {
    return this.locked(id, () => distributionOps.rollbackSourceOp(this.internals, id, ref, opts))
  }
  downloadReleaseZip(id: string, versionOrHash?: string) {
    return distributionOps.downloadReleaseZipOp(this.internals, id, versionOrHash)
  }
  importPluginZip(
    zipBuffer: Buffer,
    opts?: { pluginId?: string; submitPublic?: boolean; note?: string; stripUntrustedBuiltin?: boolean },
  ) {
    return distributionOps.importPluginZipOp(this.internals, zipBuffer, opts)
  }
  installFromRegistry(pluginId: string, opts?: { autoStart?: boolean; registryUrl?: string; fetcher?: FetchLike }) {
    return distributionOps.installFromRegistryOp(this.internals, pluginId, opts)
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
    return distributionOps.importFromGitHubOp(this.internals, input)
  }

  // --- Runtime restore & file serving ---

  restore() { return restorePlugins(this.runtimeDeps) }
  readInstalledFile(id: string, file: string, requestedVersion?: string | null) {
    return readInstalledFile(this.runtimeDeps, id, file, requestedVersion)
  }
}

export async function openStore(ctx: Context) {
  const store = await new PluginStoreService(ctx, defaultPluginDir(), defaultStatePath(), defaultSandboxDir()).openAsync()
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
