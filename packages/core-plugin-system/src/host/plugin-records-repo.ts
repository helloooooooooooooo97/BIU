import { readdir, readFile, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { localizePluginMetadata, readPluginLocales, type PluginLocaleBundles } from '@biu/host-hub'
import { DEFAULT_LOCALE, normalizeLocaleTag } from '@biu/host-http'
import { emptyActivationBundle, resolveViewerActivation } from '@biu/host-storage/activation'
import { currentAccountId, currentRequestWorkspaceId } from '@biu/host-runtime/data-paths'
import { findEntryAsync, HOST_ENTRIES, listingCreatedAt, WEB_ENTRIES } from './plugin-create.ts'
import {
  fetchGitHubPluginRegistry,
  isAppVersionCompatible,
  readHostAppVersion,
  type FetchLike,
} from './github-registry.ts'
import type { PluginVersionIndex, ReleaseSnapshotEntry, TakedownRecord } from './version-store.ts'
import {
  hashInstalledPluginCode,
  isDirectory,
  isNotFound,
  pathExists,
  pluginDirStats,
  readManifest,
} from './plugin-manifest-io.ts'
import {
  hostPluginCodeAllowed,
  isSafeId,
  rbacEnforced,
  type MarketplaceListResult,
  type MarketplacePluginItem,
  type PluginStoreInternals,
  type PluginVersionsResult,
  type SandboxSummary,
  type StoreAccountStore,
  type StoreListing,
  type StoreManifest,
} from './plugin-store-types.ts'

export async function buildDetachedListingAsync(
  store: PluginStoreInternals,
  pluginId: string,
  versionHash: string,
  versionLabel: string,
  fallbackManifest: Record<string, unknown>,
  enabled: boolean,
  updatedAt: number,
  isSuperAdmin?: boolean,
): Promise<StoreListing | null> {
  const resolved = await store.versionStore.resolveReleaseAsync(pluginId, versionHash)
  const td = await store.takedownInfoAsync(pluginId)
  if (td?.active && !(isSuperAdmin ?? (await store.viewerIsSuperAdminAsync()))) return null
  const manifestObj = resolved?.entry.manifest ?? (fallbackManifest as Partial<StoreManifest>)
  const name = String(manifestObj?.name ?? pluginId).trim() || pluginId
  const blurb = String(manifestObj?.blurb ?? '').trim() || name
  const headless = Boolean(manifestObj?.headless)
  return {
    id: pluginId,
    name,
    blurb,
    tags: Array.isArray(manifestObj?.tags) ? manifestObj.tags.map(String) : [],
    author: String(manifestObj?.author ?? ''),
    authorUrl: String(manifestObj?.authorUrl ?? ''),
    enabled: td?.active ? false : enabled,
    running: td?.active ? false : enabled,
    bytes: resolved?.entry.bytes ?? 0,
    createdAt: listingCreatedAt(manifestObj?.createdAt) || updatedAt,
    updatedAt,
    lastRunAt: store.getState().lastRunAt[pluginId] ?? null,
    hasHost: Boolean(resolved?.entry.hasHost),
    hasWeb: resolved ? resolved.entry.hasWeb : true,
    codeVersion: versionHash,
    versionLabel: resolved?.entry.label || versionLabel || 'v1',
    latestVersion: versionHash,
    latestVersionLabel: resolved?.entry.label || versionLabel || 'v1',
    pinnedVersion: versionHash,
    versionCount: 1,
    detached: true,
    ...(td?.active ? { takedown: true, takedownReason: td.reason } : {}),
    ...(headless ? { headless: true } : {}),
  }
}

type UserPluginInstallRow = NonNullable<
  ReturnType<NonNullable<StoreAccountStore['getUserPluginInstall']>>
>
type PublicPluginReleaseRow = ReturnType<
  NonNullable<StoreAccountStore['listPublicPluginReleases']>
>[number]

function applyLocalViewerOverlay(
  item: StoreListing,
  pinned: string | undefined,
  vIndex: PluginVersionIndex,
  bundle: ReturnType<typeof emptyActivationBundle> | undefined,
): StoreListing {
  const pinnedRel = pinned ? vIndex.releases.find((r) => r.codeHash === pinned) : undefined
  const base = pinned
    ? {
        ...item,
        codeVersion: pinned,
        pinnedVersion: pinned,
        ...(pinnedRel ? { versionLabel: pinnedRel.label } : {}),
      }
    : item
  if (!bundle) return base
  const view = resolveViewerActivation('plugin', bundle, base.enabled)
  return { ...base, enabled: view.enabled, running: view.enabled, activationScope: view.summary }
}

async function applyAccountViewerOverlay(
  store: PluginStoreInternals,
  item: StoreListing,
  vIndex: PluginVersionIndex,
  install: UserPluginInstallRow | null | undefined,
  isLoaded: boolean,
  bundle: ReturnType<typeof emptyActivationBundle>,
): Promise<StoreListing> {
  const view = resolveViewerActivation('plugin', bundle, isLoaded)
  const pinnedRel = install ? vIndex.releases.find((r) => r.codeHash === install.versionHash) : undefined
  const canReadSource = await store.viewerCanReadSourceRecordAsync(item.id)
  const publicHashes = await store.approvedPublicHashesForAsync(item.id)
  const isPublicOnly = !item.builtin && publicHashes.size > 0 && rbacEnforced() && !canReadSource
  const approvedRels = isPublicOnly ? vIndex.releases.filter((r) => publicHashes.has(r.codeHash)) : []
  const latestPublicRel = approvedRels[approvedRels.length - 1]
  const detached = Boolean(install && rbacEnforced() && !canReadSource && !isPublicOnly)
  return {
    ...item,
    enabled: isLoaded,
    running: isLoaded,
    activationScope: view.summary,
    ...(!item.builtin && publicHashes.size > 0
      ? { publicPlugin: true, publicVersionCount: publicHashes.size }
      : {}),
    ...(install
      ? {
          codeVersion: install.versionHash,
          pinnedVersion: install.versionHash,
          versionLabel: pinnedRel?.label || install.versionLabel || item.versionLabel,
        }
      : isPublicOnly && latestPublicRel
        ? {
            codeVersion: latestPublicRel.codeHash,
            versionLabel: latestPublicRel.label,
          }
        : {}),
    ...(isPublicOnly && latestPublicRel
      ? {
          latestVersion: latestPublicRel.codeHash,
          latestVersionLabel: latestPublicRel.label,
          versionCount: approvedRels.length,
        }
      : {}),
    ...(detached
      ? {
          detached: true,
          latestVersion: install!.versionHash,
          latestVersionLabel: pinnedRel?.label || install!.versionLabel || item.versionLabel,
          versionCount: 1,
        }
      : {}),
  }
}

async function buildPublicOnlyListingAsync(
  store: PluginStoreInternals,
  pub: PublicPluginReleaseRow,
  resolved: { entry: ReleaseSnapshotEntry; dir: string },
  isLoaded: boolean,
  bundle: ReturnType<typeof emptyActivationBundle>,
  lastRunAt: number | null,
): Promise<StoreListing> {
  const view = resolveViewerActivation('plugin', bundle, isLoaded)
  const publicHashes = await store.approvedPublicHashesForAsync(pub.pluginId)
  const manifest = resolved.entry.manifest
  return {
    ...manifest,
    author: manifest.author || pub.authorName,
    publicPlugin: true,
    publicVersionCount: publicHashes.size,
    enabled: isLoaded,
    running: isLoaded,
    activationScope: view.summary,
    bytes: resolved.entry.bytes,
    createdAt: listingCreatedAt(manifest.createdAt) || pub.approvedAt,
    updatedAt: pub.approvedAt,
    lastRunAt,
    hasHost: resolved.entry.hasHost,
    hasWeb: resolved.entry.hasWeb,
    codeVersion: resolved.entry.codeHash,
    versionLabel: resolved.entry.label,
    latestVersion: resolved.entry.codeHash,
    latestVersionLabel: resolved.entry.label,
    versionCount: publicHashes.size,
    ...(manifest.headless ? { headless: true } : {}),
  }
}

/** 每个账号、空间一份加载与锁定版本记录。进程里的 host 仍只挂一份，没人加载时才卸下。 */
export async function withViewerLoads(store: PluginStoreInternals, items: StoreListing[]): Promise<StoreListing[]> {
  const account = store.accountStore()
  const accountId = currentAccountId()
  const reqWorkspaceId = currentRequestWorkspaceId()
  const activeWs = reqWorkspaceId
    ? reqWorkspaceId
    : typeof account?.activeWorkspaceIdAsync === 'function'
      ? await account.activeWorkspaceIdAsync()
      : account?.activeWorkspaceId?.()
  const workspaceId = String(activeWs ?? '').trim()
  const isSuperAdmin = await store.viewerIsSuperAdminAsync()
  const state = store.getState()

  if (!accountId || !workspaceId) {
    const activations = account?.activations
    const bundles =
      typeof activations?.bundlesForKindAsync === 'function'
        ? await activations.bundlesForKindAsync({
            workspaceId: workspaceId || 'default',
            resourceKind: 'plugin',
            accountId: accountId || 'local',
          })
        : activations?.bundlesForKind({
            workspaceId: workspaceId || 'default',
            resourceKind: 'plugin',
            accountId: accountId || 'local',
          })
    const existingIds = new Set<string>()
    const mapped = items
      .filter((item) => !item.takedown || isSuperAdmin)
      .map((item) => {
        existingIds.add(item.id)
        const vIndex = store.versionStore.readIndex(item.id)
        const bundle = bundles ? (bundles.get(item.id) ?? emptyActivationBundle()) : undefined
        return applyLocalViewerOverlay(item, state.pinnedVersions[item.id], vIndex, bundle)
      })
    for (const [id, pinnedHash] of Object.entries(state.pinnedVersions)) {
      if (existingIds.has(id)) continue
      const detached = await buildDetachedListingAsync(
        store,
        id,
        pinnedHash,
        '',
        {},
        store.isEnabled(id),
        Date.now(),
        isSuperAdmin,
      )
      if (detached) mapped.push(detached)
    }
    return mapped
  }

  const loaded = new Set(
    typeof account?.pluginLoadsForAsync === 'function'
      ? await account.pluginLoadsForAsync(accountId, workspaceId)
      : account?.pluginLoadsFor?.(accountId, workspaceId) ?? [],
  )
  const installsList =
    typeof account?.listUserPluginInstallsAsync === 'function'
      ? await account.listUserPluginInstallsAsync(accountId, workspaceId)
      : account?.listUserPluginInstalls?.(accountId, workspaceId) ?? []
  const userInstalls = new Map(installsList.map((row) => [row.pluginId, row]))
  const bundles =
    typeof account?.activations?.bundlesForKindAsync === 'function'
      ? await account.activations.bundlesForKindAsync({
          workspaceId,
          resourceKind: 'plugin',
          accountId,
        })
      : account?.activations?.bundlesForKind({
          workspaceId,
          resourceKind: 'plugin',
          accountId,
        })
  const seen = new Set<string>()
  const result: StoreListing[] = []
  for (const item of items) {
    if (item.takedown && !isSuperAdmin) continue
    seen.add(item.id)
    const isLoaded = !item.takedown && loaded.has(item.id)
    const bundle = bundles?.get(item.id) ?? emptyActivationBundle()
    const vIndex = await store.versionStore.readIndexAsync(item.id)
    result.push(await applyAccountViewerOverlay(store, item, vIndex, userInstalls.get(item.id), isLoaded, bundle))
  }
  // 开发者已卸载/删除发布槽位，但用户仍保留自己的锁定安装版本：继续展示为独立快照
  for (const install of userInstalls.values()) {
    if (seen.has(install.pluginId)) continue
    seen.add(install.pluginId)
    const isLoaded = loaded.has(install.pluginId)
    const detached = await buildDetachedListingAsync(
      store,
      install.pluginId,
      install.versionHash,
      install.versionLabel,
      install.manifest,
      isLoaded,
      install.updatedAt || install.installedAt,
      isSuperAdmin,
    )
    if (!detached) continue
    const bundle = bundles?.get(install.pluginId) ?? emptyActivationBundle()
    const view = resolveViewerActivation('plugin', bundle, isLoaded)
    result.push({ ...detached, activationScope: view.summary })
  }
  // 已审核通过但原 .plugin/<id>/ 已被作者清理的公共插件：仍按已审核版本对全站展示
  const publicReleases =
    typeof account?.listPublicPluginReleasesAsync === 'function'
      ? await account.listPublicPluginReleasesAsync()
      : account?.listPublicPluginReleases?.() ?? []
  for (const pub of publicReleases) {
    if (seen.has(pub.pluginId)) continue
    seen.add(pub.pluginId)
    const resolved = await store.versionStore.resolveReleaseAsync(pub.pluginId, pub.versionHash)
    if (!resolved) continue
    const isLoaded = loaded.has(pub.pluginId)
    const bundle = bundles?.get(pub.pluginId) ?? emptyActivationBundle()
    result.push(
      await buildPublicOnlyListingAsync(store, pub, resolved, isLoaded, bundle, state.lastRunAt[pub.pluginId] ?? null),
    )
  }
  return result
}

const listCacheIndex = new WeakMap<StoreListing[], Map<string, StoreListing>>()

function getListCacheById(cached: StoreListing[]): Map<string, StoreListing> {
  let idx = listCacheIndex.get(cached)
  if (!idx) {
    idx = new Map(cached.map((item) => [item.id, item]))
    listCacheIndex.set(cached, idx)
  }
  return idx
}

async function readSingleInstalledListing(
  store: PluginStoreInternals,
  dir: string,
  running: Set<string>,
  state: ReturnType<PluginStoreInternals['getState']>,
): Promise<StoreListing | null> {
  try {
    if (!(await isDirectory(dir))) return null
    if (!(await pathExists(join(dir, 'manifest.json')))) return null
    const manifest = await readManifest(dir)
    const enabled = store.isEnabled(manifest.id)
    const [stats, codeVersion, vIndex] = await Promise.all([
      pluginDirStats(dir),
      hashInstalledPluginCode(dir),
      store.versionStore.readIndexAsync(manifest.id),
    ])
    const latestRel = vIndex.releases[vIndex.releases.length - 1]
    const matchedRel = codeVersion ? vIndex.releases.find((r) => r.codeHash === codeVersion) : undefined
    const td = await store.takedownInfoAsync(manifest.id)
    const isBuiltin = Boolean(manifest.builtin || store.isBuiltin(manifest.id))
    const publicHashes = await store.approvedPublicHashesForAsync(manifest.id)
    return {
      ...manifest,
      ...(isBuiltin ? { builtin: true } : {}),
      ...(!isBuiltin && publicHashes.size > 0 ? { publicPlugin: true, publicVersionCount: publicHashes.size } : {}),
      enabled: td?.active ? false : enabled,
      running: td?.active ? false : running.has(manifest.id),
      bytes: stats.bytes,
      createdAt: listingCreatedAt(manifest.createdAt),
      updatedAt: stats.updatedAt,
      lastRunAt: state.lastRunAt[manifest.id] ?? null,
      hasHost: stats.hasHost,
      hasWeb: stats.hasWeb,
      ...(codeVersion ? { codeVersion } : {}),
      ...(matchedRel ? { versionLabel: matchedRel.label } : latestRel ? { versionLabel: latestRel.label } : {}),
      ...(latestRel
        ? { latestVersion: latestRel.codeHash, latestVersionLabel: latestRel.label }
        : codeVersion
          ? { latestVersion: codeVersion }
          : {}),
      ...(vIndex.releases.length > 0 ? { versionCount: vIndex.releases.length } : {}),
      ...(vIndex.sources.length > 0 ? { sourceSnapshotCount: vIndex.sources.length } : {}),
      ...(td?.active ? { takedown: true, takedownReason: td.reason } : {}),
      ...(manifest.headless ? { headless: true } : {}),
    }
  } catch (error) {
    if (isNotFound(error)) return null
    throw error
  }
}

export async function listInstalledPluginsOp(store: PluginStoreInternals): Promise<StoreListing[]> {
  const cached = store.getListCache()
  if (cached) return withViewerLoads(store, cached)
  const names = (await pathExists(store.pluginDir)) ? await readdir(store.pluginDir) : []
  const running = new Set(
    store
      .hub()
      .snapshot()
      .plugins.filter((row) => row.enabled || row.state === 'active')
      .map((row) => row.id),
  )
  const state = store.getState()
  const sortedNames = [...names].sort()
  const scanned = await Promise.all(
    sortedNames.map((name) => readSingleInstalledListing(store, join(store.pluginDir, name), running, state)),
  )
  const items = scanned.filter((item): item is StoreListing => item !== null)
  store.setListCache(items)
  return withViewerLoads(store, items)
}

/** O(1) single-plugin lookup for installed/detached/public listing without scanning all plugins. */
export async function getInstalledPluginOp(store: PluginStoreInternals, id: string): Promise<StoreListing | null> {
  if (!isSafeId(id)) return null
  const cached = store.getListCache()
  let base: StoreListing | null = null
  if (cached) {
    base = getListCacheById(cached).get(id) ?? null
  } else {
    const running = new Set(
      store
        .hub()
        .snapshot()
        .plugins.filter((row) => row.enabled || row.state === 'active')
        .map((row) => row.id),
    )
    base = await readSingleInstalledListing(store, store.pluginPath(id), running, store.getState())
  }
  const account = store.accountStore()
  const accountId = currentAccountId()
  const reqWorkspaceId = currentRequestWorkspaceId()
  const activeWs = reqWorkspaceId
    ? reqWorkspaceId
    : typeof account?.activeWorkspaceIdAsync === 'function'
      ? await account.activeWorkspaceIdAsync()
      : account?.activeWorkspaceId?.()
  const workspaceId = String(activeWs ?? '').trim()
  const isSuperAdmin = await store.viewerIsSuperAdminAsync()
  const state = store.getState()

  if (!accountId || !workspaceId) {
    const activations = account?.activations
    const bundles =
      typeof activations?.bundlesForKindAsync === 'function'
        ? await activations.bundlesForKindAsync({
            workspaceId: workspaceId || 'default',
            resourceKind: 'plugin',
            accountId: accountId || 'local',
          })
        : activations?.bundlesForKind({
            workspaceId: workspaceId || 'default',
            resourceKind: 'plugin',
            accountId: accountId || 'local',
          })
    if (base) {
      if (base.takedown && !isSuperAdmin) return null
      const vIndex = await store.versionStore.readIndexAsync(id)
      const bundle = bundles ? (bundles.get(id) ?? emptyActivationBundle()) : undefined
      return applyLocalViewerOverlay(base, state.pinnedVersions[id], vIndex, bundle)
    }
    const pinnedHash = state.pinnedVersions[id]
    if (!pinnedHash) return null
    return buildDetachedListingAsync(store, id, pinnedHash, '', {}, store.isEnabled(id), Date.now(), isSuperAdmin)
  }

  const loaded = new Set(
    typeof account?.pluginLoadsForAsync === 'function'
      ? await account.pluginLoadsForAsync(accountId, workspaceId)
      : account?.pluginLoadsFor?.(accountId, workspaceId) ?? [],
  )
  const bundles =
    typeof account?.activations?.bundlesForKindAsync === 'function'
      ? await account.activations.bundlesForKindAsync({
          workspaceId,
          resourceKind: 'plugin',
          accountId,
        })
      : account?.activations?.bundlesForKind({
          workspaceId,
          resourceKind: 'plugin',
          accountId,
        })
  const install =
    (typeof account?.getUserPluginInstallAsync === 'function'
      ? await account.getUserPluginInstallAsync(accountId, workspaceId, id)
      : account?.getUserPluginInstall?.(accountId, workspaceId, id)) ?? null

  if (base) {
    if (base.takedown && !isSuperAdmin) return null
    const isLoaded = !base.takedown && loaded.has(id)
    const bundle = bundles?.get(id) ?? emptyActivationBundle()
    const vIndex = await store.versionStore.readIndexAsync(id)
    return applyAccountViewerOverlay(store, base, vIndex, install, isLoaded, bundle)
  }

  if (install) {
    const isLoaded = loaded.has(id)
    const detached = await buildDetachedListingAsync(
      store,
      id,
      install.versionHash,
      install.versionLabel,
      install.manifest,
      isLoaded,
      install.updatedAt || install.installedAt,
      isSuperAdmin,
    )
    if (!detached) return null
    const bundle = bundles?.get(id) ?? emptyActivationBundle()
    const view = resolveViewerActivation('plugin', bundle, isLoaded)
    return { ...detached, activationScope: view.summary }
  }

  const publicReleases =
    typeof account?.listPublicPluginReleasesAsync === 'function'
      ? await account.listPublicPluginReleasesAsync(id)
      : account?.listPublicPluginReleases?.(id) ?? []
  const pub = publicReleases[0]
  if (!pub) return null
  const resolved = await store.versionStore.resolveReleaseAsync(id, pub.versionHash)
  if (!resolved) return null
  const isLoaded = loaded.has(id)
  const bundle = bundles?.get(id) ?? emptyActivationBundle()
  return buildPublicOnlyListingAsync(store, pub, resolved, isLoaded, bundle, state.lastRunAt[id] ?? null)
}

/** O(1) single-sandbox lookup without scanning the entire `.plugin-dev/` directory. */
export async function getSandboxSummaryOp(store: PluginStoreInternals, id: string): Promise<SandboxSummary | null> {
  if (!isSafeId(id)) return null
  const dir = store.sandboxPath(id)
  try {
    if (!(await isDirectory(dir))) return null
    if (!(await pathExists(join(dir, 'manifest.json')))) return null
    const manifest = await readManifest(dir)
    if (!manifest.builtin && !(await store.canSeeSandboxesAsync())) return null
    const [stats, hostEntry, webEntry] = await Promise.all([
      pluginDirStats(dir),
      findEntryAsync(dir, HOST_ENTRIES),
      findEntryAsync(dir, WEB_ENTRIES),
    ])
    return {
      id: manifest.id,
      name: manifest.name,
      blurb: manifest.blurb,
      tags: manifest.tags,
      author: manifest.author,
      authorUrl: manifest.authorUrl,
      ...(manifest.builtin ? { builtin: true } : {}),
      hasHost: Boolean(hostEntry),
      hasWeb: Boolean(webEntry),
      ...(manifest.headless ? { headless: true } : {}),
      createdAt: listingCreatedAt(manifest.createdAt),
      updatedAt: stats.updatedAt,
    }
  } catch (error) {
    if (isNotFound(error)) return null
    throw error
  }
}

/** 列出插件的可安装版本（releases）与源码快照（sources，仅作者/超管可见）。 */
export async function listVersionsOp(store: PluginStoreInternals, id: string): Promise<PluginVersionsResult> {
  if (!isSafeId(id)) throw new Error(`invalid plugin id: ${id}`)
  const isSuperAdmin = await store.viewerIsSuperAdminAsync()
  const td = await store.takedownInfoAsync(id)
  if (td?.active && !isSuperAdmin) {
    throw new Error(`该插件已被超级管理员合规下架${td.reason ? `：${td.reason}` : ''}`)
  }
  const sandbox = store.sandboxPath(id)
  if (await pathExists(join(sandbox, 'manifest.json'))) {
    await store.versionStore.captureSourceSnapshot(id, sandbox, { note: 'sync' }).catch(() => null)
  }
  await store.ensureLegacyReleaseCaptured(id)

  const accountId = currentAccountId()
  const workspaceId = currentRequestWorkspaceId()
  const account = store.accountStore()
  const hasAccountMember = Boolean(
    accountId &&
      workspaceId &&
      account &&
      (typeof account.isMemberAsync === 'function'
        ? await account.isMemberAsync(accountId, workspaceId)
        : account.isMember?.(accountId, workspaceId)),
  )
  const userInstall = hasAccountMember
    ? (typeof account?.getUserPluginInstallAsync === 'function'
        ? await account.getUserPluginInstallAsync(accountId, workspaceId, id)
        : account?.getUserPluginInstall?.(accountId, workspaceId, id)) ?? null
    : null
  const localPin = !hasAccountMember ? store.getState().pinnedVersions[id] ?? null : null
  const installedHash = userInstall?.versionHash || localPin || null

  const hasPublishedDir = Boolean(await store.findPluginDir(id))
  const canReadSource = await store.viewerCanReadSourceRecordAsync(id)
  const publicHashes = await store.approvedPublicHashesForAsync(id)
  const isPublic = !store.isBuiltin(id) && publicHashes.size > 0
  if (rbacEnforced() && !canReadSource && !userInstall && publicHashes.size === 0) {
    throw new Error(`unknown plugin: ${id}`)
  }
  const isPublicOnly = rbacEnforced() && !canReadSource && publicHashes.size > 0
  const detached = Boolean(installedHash && !isPublicOnly && (!hasPublishedDir || (rbacEnforced() && !canReadSource)))
  const canManageSource = !detached && !isPublicOnly && (await store.viewerCanManageSourceAsync(id))

  const submissionsByHash = new Map<string, { status: 'pending' | 'approved' | 'rejected' | 'revoked'; reviewNote: string }>()
  const submissions =
    typeof account?.listPublicPluginSubmissionsAsync === 'function'
      ? await account.listPublicPluginSubmissionsAsync({ pluginId: id })
      : account?.listPublicPluginSubmissions?.({ pluginId: id }) ?? []
  for (const sub of submissions) {
    if (!submissionsByHash.has(sub.versionHash)) {
      submissionsByHash.set(sub.versionHash, { status: sub.status, reviewNote: sub.reviewNote })
    }
  }

  const idx = await store.versionStore.readIndexAsync(id)
  const mapRelease = (r: ReleaseSnapshotEntry) => {
    const sub = submissionsByHash.get(r.codeHash)
    return {
      seq: r.seq,
      label: r.label,
      codeHash: r.codeHash,
      ...(r.sourceHash ? { sourceHash: r.sourceHash } : {}),
      createdAt: r.createdAt,
      ...(r.actorId ? { actorId: r.actorId } : {}),
      hasWeb: r.hasWeb,
      hasHost: r.hasHost,
      bytes: r.bytes,
      name: r.manifest.name,
      blurb: r.manifest.blurb,
      isPublic: publicHashes.has(r.codeHash),
      ...(sub ? { submissionStatus: sub.status, ...(sub.reviewNote ? { reviewNote: sub.reviewNote } : {}) } : {}),
    }
  }

  let visibleReleases: ReturnType<typeof mapRelease>[]
  if (isPublicOnly) {
    visibleReleases = [...idx.releases]
      .reverse()
      .filter((r) => publicHashes.has(r.codeHash) || (installedHash != null && r.codeHash === installedHash))
      .map(mapRelease)
  } else if (detached) {
    visibleReleases = idx.releases.filter((r) => r.codeHash === installedHash).map(mapRelease)
  } else {
    visibleReleases = [...idx.releases].reverse().map(mapRelease)
  }
  const latest = isPublicOnly
    ? visibleReleases.find((r) => r.isPublic) ?? visibleReleases[0] ?? null
    : detached
      ? visibleReleases[0] ?? null
      : idx.releases[idx.releases.length - 1]
        ? mapRelease(idx.releases[idx.releases.length - 1]!)
        : null
  const installedEntry = installedHash ? idx.releases.find((r) => r.codeHash === installedHash) : undefined

  return {
    pluginId: id,
    latestVersion: latest?.codeHash ?? null,
    latestLabel: latest?.label ?? null,
    installedVersion: installedHash,
    installedLabel: installedEntry?.label || userInstall?.versionLabel || null,
    detached,
    publicPlugin: isPublic,
    canManageSource,
    isSuperAdmin,
    takedown: td,
    releases: visibleReleases,
    sources: canManageSource ? [...idx.sources].reverse() : [],
  }
}

function mergeLocaleBundles(
  primary?: PluginLocaleBundles,
  fallback?: PluginLocaleBundles,
): PluginLocaleBundles | undefined {
  if (!primary && !fallback) return undefined
  if (!fallback) return primary
  if (!primary) return fallback
  const merged: PluginLocaleBundles = {}
  for (const [k, v] of Object.entries(fallback)) {
    merged[k] = { ...v }
  }
  for (const [k, v] of Object.entries(primary)) {
    merged[k] = { ...(merged[k] ?? {}), ...v }
  }
  return merged
}

/**
 * 汇总公共插件商店目录：
 * 1) 本 BIU 实例已审核通过的全站公共插件；
 * 2) GitHub 公共插件索引（plugins-registry.json，支持 BIU_PLUGIN_REGISTRY_URL 覆盖）。
 */
export async function listPublicMarketplaceOp(
  store: PluginStoreInternals,
  opts?: {
    refresh?: boolean
    registryUrl?: string
    fetcher?: FetchLike
    locale?: string
  },
): Promise<MarketplaceListResult> {
  const hostVersion = readHostAppVersion()
  const allowHost = hostPluginCodeAllowed()
  const locale = normalizeLocaleTag(opts?.locale) ?? DEFAULT_LOCALE
  const isEnglish = locale === 'en-US'
  const localRows = await store.list()
  const localById = new Map(localRows.map((row) => [row.id, row]))
  const account = store.accountStore()

  const byId = new Map<string, MarketplacePluginItem>()

  // 1. 本实例已审核全站公共插件优先（已在当前服务器 versionStore 落盘）
  const publicReleases =
    typeof account?.listPublicPluginReleasesAsync === 'function'
      ? await account.listPublicPluginReleasesAsync()
      : account?.listPublicPluginReleases?.() ?? []
  for (const rel of publicReleases) {
    if (byId.has(rel.pluginId) || (await store.isTakenDownAsync(rel.pluginId))) continue
    const resolved = await store.versionStore.resolveReleaseAsync(rel.pluginId, rel.versionHash)
    if (!resolved) continue
    const manifest = resolved.entry.manifest
    const locales = await readPluginLocales(resolved.dir)
    const localized = localizePluginMetadata(
      {
        name: manifest.name || rel.pluginId,
        blurb: manifest.blurb || '',
        contributes: manifest.contributes,
        locales,
      },
      locale,
    )
    const local = localById.get(rel.pluginId)
    const isBuiltin = Boolean(local?.builtin || store.isBuiltin(rel.pluginId))
    const versionOk = isAppVersionCompatible(hostVersion, manifest.minAppVersion)
    const hostOk = !resolved.entry.hasHost || allowHost || isBuiltin
    const compatible = versionOk && hostOk
    const incompatibleReason = !hostOk
      ? isEnglish
        ? 'Desktop only (includes server host.js)'
        : '仅支持桌面端（包含服务端 host.js）'
      : !versionOk
        ? isEnglish
          ? `Requires BIU >= ${manifest.minAppVersion} (current ${hostVersion})`
          : `需要 BIU >= ${manifest.minAppVersion}（当前 ${hostVersion}）`
        : undefined
    byId.set(rel.pluginId, {
      id: rel.pluginId,
      name: localized.name,
      blurb: localized.blurb,
      ...(localized.description ? { description: localized.description } : {}),
      ...(localized.contributes ? { contributes: localized.contributes } : {}),
      version: manifest.version || resolved.entry.label,
      ...(manifest.minAppVersion ? { minAppVersion: manifest.minAppVersion } : {}),
      author: manifest.author || rel.authorName || '',
      authorUrl: manifest.authorUrl || '',
      ...(manifest.repository ? { repository: manifest.repository } : {}),
      ...(manifest.license ? { license: manifest.license } : {}),
      tags: manifest.tags ?? [],
      hasWeb: resolved.entry.hasWeb,
      hasHost: resolved.entry.hasHost,
      ...(manifest.headless ? { headless: true } : {}),
      source: 'instance',
      downloadKind: 'instance-release',
      installed: Boolean(local),
      running: Boolean(local?.running),
      builtin: isBuiltin,
      ...(local?.codeVersion ? { installedVersion: local.codeVersion } : {}),
      compatible,
      ...(incompatibleReason ? { incompatibleReason } : {}),
    })
  }

  // 2. GitHub 公共插件索引
  let registryUrl = opts?.registryUrl ?? ''
  let registrySource: 'remote' | 'local-fallback' | 'unavailable' = 'unavailable'
  let registryError: string | undefined
  try {
    const doc = await fetchGitHubPluginRegistry({
      url: opts?.registryUrl,
      refresh: opts?.refresh,
      fetcher: opts?.fetcher,
    })
    registryUrl = doc.registryUrl
    registrySource = doc.source
    for (const entry of doc.plugins) {
      if (byId.has(entry.id) || (await store.isTakenDownAsync(entry.id))) continue
      const local = localById.get(entry.id)
      const isBuiltin = Boolean(local?.builtin || store.isBuiltin(entry.id))
      const versionOk = isAppVersionCompatible(hostVersion, entry.minAppVersion)
      const hostOk = !entry.hasHost || allowHost || isBuiltin
      const compatible = versionOk && hostOk
      const incompatibleReason = !hostOk
        ? isEnglish
          ? 'Desktop only (includes server host.js)'
          : '仅支持桌面端（包含服务端 host.js）'
        : !versionOk
          ? isEnglish
            ? `Requires BIU >= ${entry.minAppVersion} (current ${hostVersion})`
            : `需要 BIU >= ${entry.minAppVersion}（当前 ${hostVersion}）`
          : undefined
      const localDir = local ? await store.findPluginDir(entry.id) : null
      const diskLocales = localDir ? await readPluginLocales(localDir) : await readPluginLocales(store.sandboxPath(entry.id))
      const mergedLocales = mergeLocaleBundles(entry.locales, diskLocales)
      const localized = localizePluginMetadata(
        {
          name: entry.name,
          blurb: entry.blurb,
          contributes: entry.contributes,
          locales: mergedLocales,
        },
        locale,
      )
      byId.set(entry.id, {
        id: entry.id,
        name: localized.name,
        blurb: localized.blurb,
        ...(localized.description ? { description: localized.description } : {}),
        ...(localized.contributes ? { contributes: localized.contributes } : {}),
        version: entry.version,
        ...(entry.minAppVersion ? { minAppVersion: entry.minAppVersion } : {}),
        author: entry.author,
        authorUrl: entry.authorUrl,
        ...(entry.repository ? { repository: entry.repository } : {}),
        ...(entry.license ? { license: entry.license } : {}),
        tags: entry.tags,
        hasWeb: entry.hasWeb,
        hasHost: entry.hasHost,
        ...(entry.headless ? { headless: true } : {}),
        source: 'github',
        downloadKind: entry.downloadUrl ? 'github-release-zip' : 'github-repo',
        ...(entry.sha256 ? { sha256: entry.sha256 } : {}),
        installed: Boolean(local),
        running: Boolean(local?.running),
        builtin: isBuiltin,
        ...(local?.codeVersion ? { installedVersion: local.codeVersion } : {}),
        compatible,
        ...(incompatibleReason ? { incompatibleReason } : {}),
      })
    }
  } catch (err) {
    registryError = err instanceof Error ? err.message : String(err)
  }

  return {
    registryUrl,
    registrySource,
    ...(registryError ? { registryError } : {}),
    hostVersion,
    allowHostPluginCode: allowHost,
    items: [...byId.values()].sort((a, b) => a.name.localeCompare(b.name, locale)),
  }
}

/** 超级管理员合规强制下架：立即停用并拦截所有用户（含已锁定副本）的运行与下载。 */
export async function takedownPluginOp(store: PluginStoreInternals, id: string, reason = '') {
  if (!isSafeId(id)) throw new Error(`invalid plugin id: ${id}`)
  if (rbacEnforced() && !(await store.viewerIsSuperAdminAsync())) {
    throw new Error('只有超级管理员可以执行合规下架')
  }
  const by = currentAccountId() || 'superadmin'
  const now = Date.now()
  const account = store.accountStore()
  let record: TakedownRecord
  if (typeof account?.setPluginTakedownAsync === 'function') {
    await account.setPluginTakedownAsync(id, true, { reason, byAccountId: by, now })
    record = { active: true, reason: reason.trim(), by, at: now }
  } else if (account?.setPluginTakedown) {
    account.setPluginTakedown(id, true, { reason, byAccountId: by, now })
    record = { active: true, reason: reason.trim(), by, at: now }
  } else {
    record = await store.versionStore.setTakedownAsync(id, true, { reason, by, now })
  }
  await store.hub().drop(id).catch(() => undefined)
  if (store.isEnabled(id)) await store.setEnabled(id, false)
  if (store.getState().pinnedVersions[id]) await store.setLocalPinnedVersion(id, null)
  store.invalidateList()
  store.broadcastPluginUpdate()
  return { id, takedown: record }
}

/** 超级管理员解除合规下架。 */
export async function liftTakedownOp(store: PluginStoreInternals, id: string) {
  if (!isSafeId(id)) throw new Error(`invalid plugin id: ${id}`)
  if (rbacEnforced() && !(await store.viewerIsSuperAdminAsync())) {
    throw new Error('只有超级管理员可以解除合规下架')
  }
  const by = currentAccountId() || 'superadmin'
  const now = Date.now()
  const account = store.accountStore()
  let record: TakedownRecord
  if (typeof account?.setPluginTakedownAsync === 'function') {
    await account.setPluginTakedownAsync(id, false, { reason: '', byAccountId: by, now })
    record = { active: false, reason: '', by, at: now }
  } else if (account?.setPluginTakedown) {
    account.setPluginTakedown(id, false, { reason: '', byAccountId: by, now })
    record = { active: false, reason: '', by, at: now }
  } else {
    record = await store.versionStore.setTakedownAsync(id, false, { reason: '', by, now })
  }
  store.invalidateList()
  store.broadcastPluginUpdate()
  return { id, takedown: record }
}

/** 投稿指定不可变版本申请升级为全站公共插件（进入超级管理员审核队列）。 */
export async function submitPublicPluginOp(
  store: PluginStoreInternals,
  id: string,
  versionOrHash?: string,
  note = '',
) {
  if (!isSafeId(id)) throw new Error(`invalid plugin id: ${id}`)
  await store.assertNotTakenDownAsync(id)
  const account = store.accountStore()
  if (!account?.submitPublicPluginAsync && !account?.submitPublicPlugin) {
    throw new Error('当前运行环境未启用账号服务，无法提交公共插件审核')
  }
  const accountId = currentAccountId()
  const reqWorkspaceId = currentRequestWorkspaceId()
  const activeWs = reqWorkspaceId
    ? reqWorkspaceId
    : typeof account.activeWorkspaceIdAsync === 'function'
      ? await account.activeWorkspaceIdAsync()
      : account.activeWorkspaceId?.()
  const workspaceId = String(activeWs ?? '').trim()
  if (rbacEnforced()) {
    await store.requireWorkspaceMemberAsync()
    await store.assertNotTakenByOtherWorkspaceAsync(id)
    if (!(await store.viewerCanManageSourceAsync(id))) {
      throw new Error('只有插件作者、编辑者或超级管理员可以提交公共插件审核')
    }
  }
  await store.ensureLegacyReleaseCaptured(id)
  const resolved = await store.versionStore.resolveReleaseAsync(id, versionOrHash)
  if (!resolved) throw new Error(`请先打包生成可用版本后再投稿：${id}`)
  if (resolved.entry.hasHost && !(await store.viewerIsSuperAdminAsync())) {
    throw new Error('公共插件必须为纯前端插件（不能包含服务端 host.js 代码）')
  }
  const submissionInput = {
    pluginId: id,
    versionHash: resolved.entry.codeHash,
    versionLabel: resolved.entry.label,
    workspaceId,
    submittedBy: accountId || 'local',
    note,
    manifest: resolved.entry.manifest,
  }
  const sub =
    typeof account.submitPublicPluginAsync === 'function'
      ? await account.submitPublicPluginAsync(submissionInput)
      : account.submitPublicPlugin!(submissionInput)
  store.invalidateList()
  store.broadcastPluginUpdate(workspaceId ? { scope: 'workspace', workspaceId } : { scope: 'global' })
  return sub
}

/** 超级管理员在「设置 → 公共插件」查看待审核投稿与全站已上架公共插件。 */
export async function listPublicPluginAdminDataOp(store: PluginStoreInternals) {
  if (rbacEnforced() && !(await store.viewerIsSuperAdminAsync())) {
    throw new Error('只有超级管理员可以查看公共插件管理面板')
  }
  const account = store.accountStore()
  const submissions =
    typeof account?.listPublicPluginSubmissionsAsync === 'function'
      ? await account.listPublicPluginSubmissionsAsync()
      : account?.listPublicPluginSubmissions?.() ?? []
  const releases =
    typeof account?.listPublicPluginReleasesAsync === 'function'
      ? await account.listPublicPluginReleasesAsync(undefined, { includeTakenDown: true })
      : account?.listPublicPluginReleases?.(undefined, { includeTakenDown: true }) ?? []
  const grouped = new Map<
    string,
    {
      pluginId: string
      name: string
      blurb: string
      authorName: string
      builtin: boolean
      takedown: TakedownRecord | null
      versions: Array<{
        versionHash: string
        versionLabel: string
        approvedBy: string
        approvedAt: number
      }>
    }
  >()
  for (const rel of releases) {
    const existing = grouped.get(rel.pluginId)
    const manifestName = String(rel.manifest?.name ?? rel.pluginId)
    const manifestBlurb = String(rel.manifest?.blurb ?? '')
    if (!existing) {
      grouped.set(rel.pluginId, {
        pluginId: rel.pluginId,
        name: manifestName,
        blurb: manifestBlurb,
        authorName: String(rel.manifest?.author || rel.authorName || ''),
        builtin: store.isBuiltin(rel.pluginId),
        takedown: await store.takedownInfoAsync(rel.pluginId),
        versions: [
          {
            versionHash: rel.versionHash,
            versionLabel: rel.versionLabel,
            approvedBy: rel.approvedBy,
            approvedAt: rel.approvedAt,
          },
        ],
      })
    } else {
      existing.versions.push({
        versionHash: rel.versionHash,
        versionLabel: rel.versionLabel,
        approvedBy: rel.approvedBy,
        approvedAt: rel.approvedAt,
      })
    }
  }
  return {
    submissions,
    publicPlugins: [...grouped.values()],
  }
}

/** 超级管理员审批公共插件投稿（批准为公共插件 / 批准并升级为官方内置 / 驳回）。 */
export async function reviewPublicPluginSubmissionOp(
  store: PluginStoreInternals,
  submissionId: string,
  opts: { approve: boolean; promoteBuiltin?: boolean; reviewNote?: string },
) {
  if (rbacEnforced() && !(await store.viewerIsSuperAdminAsync())) {
    throw new Error('只有超级管理员可以审批公共插件投稿')
  }
  const account = store.accountStore()
  if (!account?.reviewPublicPluginSubmissionAsync && !account?.reviewPublicPluginSubmission) {
    throw new Error('当前运行环境未启用账号服务')
  }
  const reviewerId = currentAccountId() || 'superadmin'
  const runReview = async () => {
    const reviewOpts = {
      approve: opts.approve,
      promoteBuiltin: opts.promoteBuiltin,
      reviewNote: opts.reviewNote,
      reviewerId,
    }
    const reviewed =
      typeof account.reviewPublicPluginSubmissionAsync === 'function'
        ? await account.reviewPublicPluginSubmissionAsync(submissionId, reviewOpts)
        : account.reviewPublicPluginSubmission!(submissionId, reviewOpts)
    if (opts.approve && opts.promoteBuiltin) {
      await store.withPluginOpLock(reviewed.pluginId, async () => {
        await store.versionStore.markReleaseBuiltinAsync(reviewed.pluginId, reviewed.versionHash)
        const sandboxManifest = join(store.sandboxPath(reviewed.pluginId), 'manifest.json')
        try {
          const raw = JSON.parse(await readFile(sandboxManifest, 'utf8')) as Record<string, unknown>
          raw.builtin = true
          await writeFile(sandboxManifest, `${JSON.stringify(raw, null, 2)}\n`)
        } catch {
          /* ignore */
        }
      })
    }
    store.invalidateList()
    store.broadcastPluginUpdate()
    return reviewed
  }
  const submissions =
    typeof account.listPublicPluginSubmissionsAsync === 'function'
      ? await account.listPublicPluginSubmissionsAsync()
      : account.listPublicPluginSubmissions?.() ?? []
  const existingSub = submissions.find((s) => s.id === submissionId)
  if (existingSub && isSafeId(existingSub.pluginId)) {
    return store.withPluginOpLock(existingSub.pluginId, runReview)
  }
  return runReview()
}

/** 超级管理员撤销公共插件上架状态（不影响已安装用户的独立锁定快照）。 */
export async function revokePublicPluginOp(
  store: PluginStoreInternals,
  id: string,
  versionOrHash?: string,
) {
  if (!isSafeId(id)) throw new Error(`invalid plugin id: ${id}`)
  if (rbacEnforced() && !(await store.viewerIsSuperAdminAsync())) {
    throw new Error('只有超级管理员可以撤销公共插件上架')
  }
  return store.withPluginOpLock(id, async () => {
    const clean = String(versionOrHash ?? '').trim()
    const targetHash = clean
      ? (await store.versionStore.resolveReleaseAsync(id, clean))?.entry.codeHash || clean
      : ''
    const account = store.accountStore()
    if (typeof account?.revokePublicPluginAsync === 'function') {
      await account.revokePublicPluginAsync(id, targetHash || undefined, currentAccountId() || 'superadmin')
    } else if (account?.revokePublicPlugin) {
      account.revokePublicPlugin(id, targetHash || undefined, currentAccountId() || 'superadmin')
    } else {
      await store.versionStore.setPublicReleaseAsync(id, targetHash, false)
    }
    store.invalidateList()
    store.broadcastPluginUpdate()
    return { id, revokedVersion: targetHash || '*' }
  })
}
