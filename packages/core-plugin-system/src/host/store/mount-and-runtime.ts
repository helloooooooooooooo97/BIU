import { readdir, readFile } from 'node:fs/promises'
import { join } from 'node:path'
import type { Context, Plugin } from 'cordis'
import type { BoundedMap } from '@biu/web-client/cache'
import { readPluginLocales, type CatalogEntry } from '@biu/host-hub'
import { currentAccountId, currentRequestWorkspaceId } from '@biu/host-runtime/data-paths'
import { getObservabilityPort } from '@biu/host-runtime/ports'
import { findEntryAsync, HOST_ENTRIES, WEB_ENTRIES } from '../plugin-create.ts'
import {
  hasBundleAsync,
  hashInstalledPluginCode,
  importHostFile,
  isDirectory,
  isNotFound,
  pathExists,
  readManifest,
  storeWebUrl,
} from '../plugin-manifest-io.ts'
import {
  ALLOWED_FILES,
  CLOUD_HOST_PLUGIN_ERROR,
  hostPluginCodeAllowed,
  isSafeId,
  rbacEnforced,
  type StoreAccountStore,
  type StoreHub,
  type StoreManifest,
  type StoreState,
} from '../plugin-store-types.ts'
import {
  createWorkerBackedPlugin,
  resolvePluginIsolationMode,
  type PluginWorkerHost,
} from '../plugin-worker-host.ts'
import type { PluginVersionStore, ReleaseSnapshotEntry } from '../version-store.ts'
import { isRetiredStorePluginId } from './retired-plugins.ts'

export interface PluginRuntimeDeps {
  readonly ctx: Context
  readonly pluginDir: string
  readonly versionStore: PluginVersionStore
  readonly workerHosts: BoundedMap<string, PluginWorkerHost>
  pluginPath(id: string): string
  sandboxPath(id: string): string
  getState(): StoreState
  isEnabled(id: string): boolean
  isBuiltinAsync(id: string): Promise<boolean>
  invalidateList(): void
  hub(): StoreHub
  accountStore(): StoreAccountStore | undefined
  isTakenDownAsync(id: string): Promise<boolean>
  assertNotTakenDownAsync(id: string): Promise<void>
  approvedPublicHashesForAsync(id: string): Promise<Set<string>>
  viewerCanReadSourceRecordAsync(id: string): Promise<boolean>
  viewerCanManageSourceAsync(id: string): Promise<boolean>
  canReadInstalledAsync(id: string): Promise<boolean>
  withPluginOpLock<T>(id: string, fn: () => Promise<T>): Promise<T>
  pack(id: string): Promise<unknown>
}

export async function findPluginDir(deps: Pick<PluginRuntimeDeps, 'pluginDir' | 'pluginPath'>, id: string): Promise<string | null> {
  if (!(await pathExists(deps.pluginDir))) return null
  const guess = deps.pluginPath(id)
  if (await pathExists(join(guess, 'manifest.json'))) return guess
  for (const name of await readdir(deps.pluginDir)) {
    const dir = join(deps.pluginDir, name)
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

/** 将旧版仅存于 .plugin/<id>/ 尚未入不可变版本仓的产物惰性补录为 v1。 */
export async function ensureLegacyReleaseCaptured(
  deps: PluginRuntimeDeps,
  id: string,
): Promise<ReleaseSnapshotEntry | null> {
  const hit = await findPluginDir(deps, id)
  if (!hit || !(await hasBundleAsync(hit))) return null
  const codeVersion = await hashInstalledPluginCode(hit)
  if (!codeVersion) return null
  const existing = await deps.versionStore.resolveReleaseAsync(id, codeVersion)
  if (existing) return existing.entry
  const manifest = await readManifest(hit)
  const sandbox = deps.sandboxPath(id)
  const sourceSnap = (await pathExists(join(sandbox, 'manifest.json')))
    ? await deps.versionStore.captureSourceSnapshot(id, sandbox, { note: 'legacy-seed' }).catch(() => null)
    : null
  const captured = await deps.versionStore.captureReleaseSnapshot(id, hit, codeVersion, {
    manifest,
    sourceHash: sourceSnap?.entry.sourceHash,
    note: 'legacy-seed',
  })
  return captured.entry
}

/** 安装目录没有 host.js/web.js 时，用沙箱再打一次。半成品目录不能直接挂。 */
export async function ensurePacked(deps: PluginRuntimeDeps, id: string): Promise<string | null> {
  const hit = await findPluginDir(deps, id)
  if (await hasBundleAsync(hit)) return hit
  const sandbox = deps.sandboxPath(id)
  const [hasManifest, hostEntry, webEntry] = await Promise.all([
    pathExists(join(sandbox, 'manifest.json')),
    findEntryAsync(sandbox, HOST_ENTRIES),
    findEntryAsync(sandbox, WEB_ENTRIES),
  ])
  const isBuiltinTarget = await deps.isBuiltinAsync(id)
  const canPack =
    hasManifest &&
    (hostPluginCodeAllowed() || isBuiltinTarget ? Boolean(hostEntry || webEntry) : Boolean(webEntry) && !hostEntry)
  if (!canPack) return hit
  if (rbacEnforced() && !(await deps.viewerCanManageSourceAsync(id))) return hit
  await deps.pack(id)
  return findPluginDir(deps, id)
}

export async function mountFromDisk(deps: PluginRuntimeDeps, manifest: StoreManifest, dir: string): Promise<void> {
  await deps.assertNotTakenDownAsync(manifest.id)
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
  const isBuiltinTarget = manifest.builtin === true || (await deps.isBuiltinAsync(manifest.id))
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
        deps.workerHosts.set(manifest.id, host)
      },
      onHostDisposed: (host) => {
        if (deps.workerHosts.get(manifest.id) === host) {
          deps.workerHosts.delete(manifest.id)
        }
      },
      onFault: async (reason) => {
        await deps.hub().markPluginFailed?.(manifest.id, reason)
        deps.invalidateList()
      },
    }) as Plugin & { inject?: string[]; setInstallDir?: (dir: string) => void }
  } else {
    deps.workerHosts.delete(manifest.id)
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
  await deps.assertNotTakenDownAsync(manifest.id)
  await deps.hub().adopt(entry)
}

export async function mountInstalled(
  deps: PluginRuntimeDeps,
  id: string,
  releaseDir?: string,
): Promise<StoreManifest> {
  const hit =
    releaseDir && (await pathExists(join(releaseDir, 'manifest.json')))
      ? releaseDir
      : await findPluginDir(deps, id)
  if (!hit) throw new Error(`unknown store plugin: ${id}`)
  const manifest = await readManifest(hit)
  const hostFile = join(hit, 'host.js')
  let hasHostCode = false
  try {
    hasHostCode = Boolean((await readFile(hostFile, 'utf8')).trim())
  } catch (error) {
    if (!isNotFound(error)) throw error
  }
  const isBuiltinTarget = manifest.builtin === true || (await deps.isBuiltinAsync(manifest.id))
  if (hasHostCode && !hostPluginCodeAllowed() && !isBuiltinTarget) {
    throw new Error(CLOUD_HOST_PLUGIN_ERROR)
  }
  const existing = deps.hub()?.snapshot?.()?.plugins?.find((row) => row.id === manifest.id)
  const hasWeb = await pathExists(join(hit, 'web.js'))
  const expectedWeb = hasWeb ? storeWebUrl(manifest.id, await hashInstalledPluginCode(hit)) : undefined
  if (!existing || existing.web !== expectedWeb) await mountFromDisk(deps, manifest, hit)
  return manifest
}

/** 根据最新启用范围规则（空间默认 / 个人覆盖）同步 hub 挂载状态。 */
export async function syncActivationMount(deps: PluginRuntimeDeps, id: string): Promise<void> {
  if (!isSafeId(id)) return
  return deps.withPluginOpLock(id, async () => {
    if (isRetiredStorePluginId(id)) {
      deps.ctx
        .logger('core-plugin-system')
        .info(`Skipping retired store plugin "${id}" during activation sync (promoted to core builtin or removed).`)
      await deps.hub().drop(id).catch(() => undefined)
      deps.invalidateList()
      return
    }
    if (await deps.isTakenDownAsync(id)) {
      await deps.hub().drop(id).catch(() => undefined)
      deps.invalidateList()
      return
    }
    const account = deps.accountStore()
    const loadedIds = (await account?.loadedPluginIdsAsync?.()) ?? []
    const shouldMount = deps.isEnabled(id) || loadedIds.includes(id)
    if (shouldMount) {
      const hit = await ensurePacked(deps, id)
      if (hit) {
        await mountInstalled(deps, id).catch(() => undefined)
      } else {
        const activeVer = (await account?.anyActiveUserPluginVersionAsync?.(id)) ?? null
        const resolved = activeVer ? await deps.versionStore.resolveReleaseAsync(id, activeVer) : null
        if (resolved) {
          const mountDir =
            (await deps.versionStore.materializeReleaseDirAsync(id, resolved.entry.codeHash)) ?? resolved.dir
          await mountFromDisk(deps, resolved.entry.manifest, mountDir).catch(() => undefined)
        }
      }
    } else {
      await deps.hub().drop(id).catch(() => undefined)
    }
    deps.invalidateList()
  })
}

export async function restorePlugins(deps: PluginRuntimeDeps): Promise<void> {
  const acct = deps.accountStore()
  const loadedIds =
    typeof acct?.loadedPluginIdsAsync === 'function' ? await acct.loadedPluginIdsAsync() : []
  const ids = [...new Set([...loadedIds, ...deps.getState().enabled])]
  if (ids.length === 0) return
  const run = async () => {
    for (const id of ids) {
      if (isRetiredStorePluginId(id)) {
        deps.ctx
          .logger('core-plugin-system')
          .info(`Skipping retired store plugin "${id}" during boot restore (promoted to core builtin or removed).`)
        continue
      }
      if (await deps.isTakenDownAsync(id)) continue
      try {
        let hit = await findPluginDir(deps, id)
        if (!hit) {
          const currentAcct = deps.accountStore()
          const activeVer =
            (await currentAcct?.anyActiveUserPluginVersionAsync?.(id)) ||
            deps.getState().pinnedVersions[id] ||
            null
          const resolved = activeVer ? await deps.versionStore.resolveReleaseAsync(id, activeVer) : null
          if (resolved) {
            hit = (await deps.versionStore.materializeReleaseDirAsync(id, resolved.entry.codeHash)) ?? resolved.dir
          }
        }
        if (!hit) continue
        const manifest = await readManifest(hit)
        if (isRetiredStorePluginId(manifest.id)) {
          deps.ctx
            .logger('core-plugin-system')
            .info(
              `Skipping retired store plugin "${manifest.id}" during boot restore (promoted to core builtin or removed).`,
            )
          continue
        }
        const codeVersion = (await hashInstalledPluginCode(hit)) ?? 'empty'
        if (codeVersion !== 'empty') {
          await deps.versionStore
            .captureReleaseSnapshot(manifest.id, hit, codeVersion, { manifest, note: 'restore' })
            .catch(() => null)
        }
        await mountFromDisk(deps, manifest, hit)
      } catch (error) {
        deps.ctx.logger('core-plugin-system').error(error)
      }
    }
  }
  // 整个 boot:plugins 期间复用集合级 resource_policies 扫描（插件挂载触发的 /views 种子视图、
  // shareScope 计算等对同一 (workspace, collection) 只扫一次），已存在策略行不再发起冗余写入。
  const account = deps.accountStore() as { runWithPolicyReadScope?: <T>(fn: () => T) => T } | undefined
  const scopedRun = () =>
    typeof account?.runWithPolicyReadScope === 'function' ? account.runWithPolicyReadScope(run) : run()
  const obs = getObservabilityPort(deps.ctx)
  if (obs?.runWithObsContext) return obs.runWithObsContext('boot:plugins', scopedRun)
  return scopedRun()
}

export async function readInstalledFile(
  deps: PluginRuntimeDeps,
  id: string,
  file: string,
  requestedVersion?: string | null,
): Promise<string> {
  if (!isSafeId(id) || !ALLOWED_FILES.has(file)) throw new Error('not found')
  if (await deps.isTakenDownAsync(id)) throw new Error('not found')
  if (file === 'host.js' && !hostPluginCodeAllowed() && !(await deps.isBuiltinAsync(id))) throw new Error('not found')
  if (!(await deps.canReadInstalledAsync(id))) throw new Error('not found')

  const accountId = currentAccountId()
  const workspaceId = currentRequestWorkspaceId()
  const account = deps.accountStore()
  const pinnedFromAccount =
    accountId && workspaceId && typeof account?.pinnedPluginVersionAsync === 'function'
      ? await account.pinnedPluginVersionAsync(accountId, workspaceId, id)
      : null
  const pinnedVersion =
    pinnedFromAccount ||
    (!rbacEnforced() ? deps.getState().pinnedVersions[id] : null) ||
    null

  const cleanRequested = String(requestedVersion ?? '').trim().toLowerCase()
  const requestedHash = /^[0-9a-f]{6,64}$/.test(cleanRequested) ? cleanRequested : null
  const canReadSource = !rbacEnforced() || (await deps.viewerCanReadSourceRecordAsync(id))
  const publicHashes = canReadSource ? null : await deps.approvedPublicHashesForAsync(id)
  if (requestedHash && !canReadSource) {
    const allowedRequested =
      (pinnedVersion && requestedHash === pinnedVersion.toLowerCase()) ||
      Boolean(publicHashes?.has(requestedHash))
    if (!allowedRequested) throw new Error('not found')
  }
  const targetHash = requestedHash || pinnedVersion
  if (targetHash) {
    const fromRelease = await deps.versionStore.readReleaseFile(id, targetHash, file)
    if (fromRelease != null) return fromRelease
  }
  if (pinnedVersion && pinnedVersion !== targetHash) {
    const fromPin = await deps.versionStore.readReleaseFile(id, pinnedVersion, file)
    if (fromPin != null) return fromPin
  }
  if (!canReadSource) throw new Error('not found')
  const hit = await findPluginDir(deps, id)
  if (!hit) throw new Error('not found')
  try {
    return await readFile(join(hit, file), 'utf8')
  } catch (error) {
    if (isNotFound(error)) throw new Error('not found')
    throw error
  }
}
