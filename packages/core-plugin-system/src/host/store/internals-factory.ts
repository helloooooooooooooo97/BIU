import type { Context } from 'cordis'
import type { BoundedMap } from '@biu/web-client/cache'
import { currentRequestWorkspaceId } from '@biu/host-runtime/data-paths'
import { getAccountPort, getSqlDriverPort, type SqlDriverPort } from '@biu/host-runtime/ports'
import type { PluginCreateInput } from '../plugin-create.ts'
import type {
  InstallVersionResult,
  PackPluginResult,
  PluginStoreInternals,
  StoreAccountStore,
  StoreHub,
  StoreListing,
} from '../plugin-store-types.ts'
import type { PluginWorkerHost } from '../plugin-worker-host.ts'
import type { PluginVersionStore } from '../version-store.ts'
import type { PublicPluginSubmissionPort } from '@biu/host-runtime/ports'
import {
  approvedPublicHashesForAsync,
  assertNotTakenByOtherWorkspaceAsync,
  assertNotTakenDownAsync,
  canReadInstalledAsync,
  canSeeSandboxesAsync,
  isPublicPluginAsync,
  isTakenDownAsync,
  requireBuiltinManagerAsync,
  requireWorkspaceMemberAsync,
  takedownInfoAsync,
  viewerCanManageSourceAsync,
  viewerCanReadSourceRecordAsync,
  viewerHasOwnInstallAsync,
  viewerIsSuperAdminAsync,
  type PluginAuthzDeps,
} from './authz-and-policy.ts'
import { broadcastPluginUpdate, SandboxWatcher } from './broadcast-and-watch.ts'
import {
  ensureLegacyReleaseCaptured,
  ensurePacked,
  findPluginDir,
  mountFromDisk,
  mountInstalled,
  type PluginRuntimeDeps,
} from './mount-and-runtime.ts'
import type { BuiltinPluginCache, PluginOpLockRegistry, PluginStateController } from './state-and-locks.ts'

export interface StoreWiringHost {
  readonly ctx: Context
  readonly pluginDir: string
  readonly sandboxDir: string
  readonly versionsDir: string
  readonly versionStore: PluginVersionStore
  readonly workerHosts: BoundedMap<string, PluginWorkerHost>
  readonly opLocks: PluginOpLockRegistry
  readonly builtinCache: BuiltinPluginCache
  readonly stateCtrl: PluginStateController
  getListCache(): StoreListing[] | null
  setListCache(items: StoreListing[] | null): void
  invalidateList(): void
  pluginPath(id: string): string
  sandboxPath(id: string): string
  list(): Promise<StoreListing[]>
  pack(id: string): Promise<PackPluginResult>
  initSandbox(input: PluginCreateInput): Promise<{
    id: string
    sandboxPath: string
    sourceHash?: string
    sourceLabel?: string
  }>
  installVersion(id: string, versionOrHash?: string): Promise<InstallVersionResult>
  uninstall(id: string): Promise<void>
  readReadme(id: string): Promise<string>
  submitPublicPlugin(id: string, versionOrHash?: string, note?: string): Promise<PublicPluginSubmissionPort>
}

export interface StoreWiringBundle {
  readonly authzDeps: PluginAuthzDeps
  readonly runtimeDeps: PluginRuntimeDeps
  readonly sandboxWatcher: SandboxWatcher
  readonly internals: PluginStoreInternals
}

function contentSqlDriver(ctx: Context): SqlDriverPort | null {
  const driver = getSqlDriverPort(ctx)
  if (!driver) return null
  const wsId = currentRequestWorkspaceId().trim()
  return wsId && typeof driver.forWorkspace === 'function' ? driver.forWorkspace(wsId) : driver
}

export function createPluginStoreWiring(host: StoreWiringHost): StoreWiringBundle {
  const hub = (): StoreHub => host.ctx.hub
  const accountStore = (): StoreAccountStore | undefined => getAccountPort(host.ctx)?.store
  const isBuiltinAsync = (id: string) => host.builtinCache.isBuiltinAsync(id)

  const authzDeps: PluginAuthzDeps = {
    versionStore: host.versionStore,
    accountStore,
    getState: () => host.stateCtrl.getState(),
    isEnabled: (id) => host.stateCtrl.isEnabled(id),
    isBuiltinAsync,
  }

  const runtimeDeps: PluginRuntimeDeps = {
    ctx: host.ctx,
    pluginDir: host.pluginDir,
    versionStore: host.versionStore,
    workerHosts: host.workerHosts,
    pluginPath: (id) => host.pluginPath(id),
    sandboxPath: (id) => host.sandboxPath(id),
    getState: () => host.stateCtrl.getState(),
    isEnabled: (id) => host.stateCtrl.isEnabled(id),
    isBuiltinAsync,
    invalidateList: () => host.invalidateList(),
    hub,
    accountStore,
    isTakenDownAsync: (id) => isTakenDownAsync(authzDeps, id),
    assertNotTakenDownAsync: (id) => assertNotTakenDownAsync(authzDeps, id),
    approvedPublicHashesForAsync: (id) => approvedPublicHashesForAsync(authzDeps, id),
    viewerCanReadSourceRecordAsync: (id) => viewerCanReadSourceRecordAsync(authzDeps, id),
    viewerCanManageSourceAsync: (id) => viewerCanManageSourceAsync(authzDeps, id),
    canReadInstalledAsync: (id) => canReadInstalledAsync(authzDeps, id),
    withPluginOpLock: (id, fn) => host.opLocks.run(id, fn),
    pack: (id) => host.pack(id),
  }

  const sandboxWatcher = new SandboxWatcher({
    ctx: host.ctx,
    sandboxDir: host.sandboxDir,
    invalidateList: () => host.invalidateList(),
    accountStore,
    isBuiltinAsync,
    isPublicPluginAsync: (id) => isPublicPluginAsync(authzDeps, id),
  })

  const internals: PluginStoreInternals = {
    ctx: host.ctx,
    pluginDir: host.pluginDir,
    sandboxDir: host.sandboxDir,
    versionsDir: host.versionsDir,
    versionStore: host.versionStore,
    getState: () => host.stateCtrl.getState(),
    updateState: (updater) => host.stateCtrl.updateState(updater),
    getListCache: () => host.getListCache(),
    setListCache: (items) => host.setListCache(items),
    invalidateList: () => host.invalidateList(),
    hub,
    accountStore,
    contentSqlDriver: () => contentSqlDriver(host.ctx),
    isEnabled: (id) => host.stateCtrl.isEnabled(id),
    setEnabled: (id, enabled) => host.stateCtrl.setEnabled(id, enabled),
    setLocalPinnedVersion: (id, codeHash) => host.stateCtrl.setLocalPinnedVersion(id, codeHash),
    touchLastRun: (id) => host.stateCtrl.touchLastRun(id),
    broadcastPluginUpdate: (opts) => broadcastPluginUpdate(host.ctx, opts),
    pluginPath: (id) => host.pluginPath(id),
    sandboxPath: (id) => host.sandboxPath(id),
    isBuiltinAsync,
    isTakenDownAsync: (id) => isTakenDownAsync(authzDeps, id),
    approvedPublicHashesForAsync: (id) => approvedPublicHashesForAsync(authzDeps, id),
    isPublicPluginAsync: (id) => isPublicPluginAsync(authzDeps, id),
    takedownInfoAsync: (id) => takedownInfoAsync(authzDeps, id),
    assertNotTakenDownAsync: (id) => assertNotTakenDownAsync(authzDeps, id),
    viewerIsSuperAdminAsync: () => viewerIsSuperAdminAsync(authzDeps),
    viewerHasOwnInstallAsync: (id) => viewerHasOwnInstallAsync(authzDeps, id),
    viewerCanReadSourceRecordAsync: (id) => viewerCanReadSourceRecordAsync(authzDeps, id),
    viewerCanManageSourceAsync: (id) => viewerCanManageSourceAsync(authzDeps, id),
    requireBuiltinManagerAsync: (id) => requireBuiltinManagerAsync(authzDeps, id),
    assertNotTakenByOtherWorkspaceAsync: (id) => assertNotTakenByOtherWorkspaceAsync(authzDeps, id),
    requireWorkspaceMemberAsync: () => requireWorkspaceMemberAsync(authzDeps),
    canSeeSandboxesAsync: () => canSeeSandboxesAsync(authzDeps),
    ensureLegacyReleaseCaptured: (id) => ensureLegacyReleaseCaptured(runtimeDeps, id),
    ensurePacked: (id) => ensurePacked(runtimeDeps, id),
    findPluginDir: (id) => findPluginDir(runtimeDeps, id),
    mountInstalled: (id, releaseDir) => mountInstalled(runtimeDeps, id, releaseDir),
    mountFromDisk: (manifest, dir) => mountFromDisk(runtimeDeps, manifest, dir),
    withPluginOpLock: (id, fn) => host.opLocks.run(id, fn),
    warnReadme: (error) => host.ctx.logger('core-plugin-system').warn(error),
    list: () => host.list(),
    pack: (id) => host.pack(id),
    initSandbox: (input) => host.initSandbox(input),
    installVersion: (id, versionOrHash) => host.installVersion(id, versionOrHash),
    uninstall: (id) => host.uninstall(id),
    readReadme: (id) => host.readReadme(id),
    submitPublicPlugin: (id, versionOrHash, note) => host.submitPublicPlugin(id, versionOrHash, note),
  }

  return { authzDeps, runtimeDeps, sandboxWatcher, internals }
}
