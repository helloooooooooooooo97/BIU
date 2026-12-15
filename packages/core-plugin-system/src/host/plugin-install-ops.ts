import { lstat, mkdir, rm, writeFile } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import { assetsRootPath } from '@biu/host-storage/data-dir'
import { copyReferencedEditorAssets } from '@biu/host-storage/pack-editor-assets'
import { currentAccountId, currentRequestWorkspaceId } from '@biu/host-runtime/data-paths'
import { isHashedAssetName } from '@biu/host-storage/cas'
import { rewritePackedAssetName } from '@biu/host-storage/pack-editor-assets'
import { getBlobPort, type BlobStorePort } from '@biu/host-runtime/ports'
import { assetNamesFromMarkdown } from '@biu/type-file-system/asset-ref'
import {
  bundleAndVerifyWebEntry,
  bundleStoreEntry,
  copyPluginRuntimeDependenciesAsync,
  findEntryAsync,
  HOST_ENTRIES,
  persistStoreManifestCreatedAt,
  WEB_ENTRIES,
} from './plugin-create.ts'
import type { ReleaseSnapshotEntry } from './version-store.ts'
import type { WebContractReport } from './web-verify.ts'
import {
  copyPackedMedia,
  copyPluginLocales,
  hashInstalledPluginCode,
  isPathInside,
  linkActiveReleaseAsync,
  pathExists,
  readManifest,
} from './plugin-manifest-io.ts'
import {
  CLOUD_HOST_PLUGIN_ERROR,
  hostPluginCodeAllowed,
  isSafeId,
  rbacEnforced,
  README_FILE,
  type InstallVersionResult,
  type PackPluginResult,
  type PluginStoreInternals,
} from './plugin-store-types.ts'

/** 复制 README 引用的编辑器附件到插件包本地 staging/assets：提供 BlobStorePort 时仅从 blob 读取源附件，产物始终落本地 staging 磁盘。 */
export async function copyReferencedPluginAssets(opts: {
  body: string
  assetsDir: string
  destDir: string
  blob?: BlobStorePort
}): Promise<string> {
  if (!opts.blob) {
    return copyReferencedEditorAssets({
      body: opts.body,
      assetsDir: opts.assetsDir,
      destDir: opts.destDir,
    })
  }
  const cleanDestDir = String(opts.destDir ?? '').trim()
  if (!cleanDestDir) {
    throw new Error('destDir is required for copyReferencedPluginAssets')
  }
  const blob = opts.blob
  const assetScope =
    !blob.isDistributed && opts.assetsDir
      ? { namespace: 'assets', rootDir: opts.assetsDir }
      : { namespace: 'assets' }
  const names = [...assetNamesFromMarkdown(opts.body)]
  let next = opts.body
  for (const name of names) {
    let bytes: Buffer | null = null
    if (isHashedAssetName(name)) {
      bytes = await blob.getCas(name, assetScope)
    }
    if (!bytes) {
      bytes = await blob.get(`name/${name}`, assetScope)
    }
    if (!bytes) {
      bytes = await blob.get(name, assetScope)
    }
    if (!bytes) throw new Error(`pack missing asset: ${name}`)
    const target = join(cleanDestDir, 'assets', name)
    if (!isPathInside(cleanDestDir, target)) {
      throw new Error(`invalid packed asset name: ${name}`)
    }
    await mkdir(dirname(target), { recursive: true })
    await writeFile(target, bytes)
    next = rewritePackedAssetName(next, name, `assets/${name}`)
  }
  return next
}

async function resolveWorkspaceIdAsync(account: ReturnType<PluginStoreInternals['accountStore']>): Promise<string> {
  const reqWs = currentRequestWorkspaceId()
  if (reqWs) return reqWs
  const active =
    typeof account?.activeWorkspaceIdAsync === 'function'
      ? await account.activeWorkspaceIdAsync()
      : account?.activeWorkspaceId?.()
  return String(active ?? '').trim()
}

async function isAccountMemberAsync(
  account: ReturnType<PluginStoreInternals['accountStore']>,
  accountId: string,
  workspaceId: string,
): Promise<boolean> {
  if (!accountId || !workspaceId || !account) return false
  return Boolean(
    typeof account.isMemberAsync === 'function'
      ? await account.isMemberAsync(accountId, workspaceId)
      : account.isMember?.(accountId, workspaceId),
  )
}

async function setPluginLoadSafeAsync(
  account: ReturnType<PluginStoreInternals['accountStore']>,
  accountId: string,
  workspaceId: string,
  id: string,
  loaded: boolean,
): Promise<void> {
  if (typeof account?.setPluginLoadAsync === 'function') {
    await account.setPluginLoadAsync(accountId, workspaceId, id, loaded)
  } else {
    account?.setPluginLoad?.(accountId, workspaceId, id, loaded)
  }
}

/** 检查跨所有工作区是否仍有活跃安装或启用规则（同时检查 plugin_user_installs 与 resource_activations）。 */
async function isPluginActiveAcrossWorkspacesAsync(
  store: PluginStoreInternals,
  account: ReturnType<PluginStoreInternals['accountStore']>,
  id: string,
  exclude?: { workspaceId?: string; accountId?: string },
): Promise<boolean> {
  if (!account || (await store.isTakenDownAsync(id))) return false
  const hasEnabledRule =
    typeof account.activations?.hasAnyEnabledRuleAcrossWorkspacesAsync === 'function'
      ? await account.activations.hasAnyEnabledRuleAcrossWorkspacesAsync('plugin', id, exclude)
      : account.activations?.hasAnyEnabledRuleAcrossWorkspaces?.('plugin', id, exclude)
  if (hasEnabledRule) {
    return true
  }
  const hasAnyInstall = async (enabledOnly: boolean) =>
    typeof account.hasAnyUserPluginInstallAsync === 'function'
      ? await account.hasAnyUserPluginInstallAsync(id, enabledOnly)
      : Boolean(account.hasAnyUserPluginInstall?.(id, enabledOnly))
  if (!exclude?.workspaceId && !exclude?.accountId) {
    if (await hasAnyInstall(true)) return true
    const loaded =
      typeof account.loadedPluginIdsAsync === 'function'
        ? await account.loadedPluginIdsAsync()
        : account.loadedPluginIds?.() ?? []
    if (loaded.includes(id)) return true
  } else {
    const actorWs = exclude.workspaceId?.trim() ?? ''
    const actorAcct = exclude.accountId?.trim() ?? ''
    const actorInstall =
      actorWs && actorAcct
        ? typeof account.getUserPluginInstallAsync === 'function'
          ? await account.getUserPluginInstallAsync(actorAcct, actorWs, id)
          : account.getUserPluginInstall?.(actorAcct, actorWs, id)
        : null
    const actorHasOwnEnabled = Boolean(actorInstall?.enabled)
    if (!actorHasOwnEnabled && (await hasAnyInstall(true))) {
      return true
    }
  }
  return false
}

/** 把沙箱 bundle 进 .plugin/<id>/（调用方持有按 pluginId 串行化的锁）。 */
export async function packLockedOp(
  store: PluginStoreInternals,
  id: string,
  opts?: { blob?: BlobStorePort },
): Promise<PackPluginResult> {
  const blob = opts?.blob ?? getBlobPort(store.ctx)
  if (rbacEnforced()) {
    await store.requireBuiltinManagerAsync(id)
    await store.assertNotTakenByOtherWorkspaceAsync(id)
    if (!(await store.viewerCanManageSourceAsync(id))) {
      throw new Error('只有插件作者、编辑者或超级管理员可以打包该插件')
    }
  }
  await store.assertNotTakenDownAsync(id)
  const sandbox = store.sandboxPath(id)
  if (!(await pathExists(join(sandbox, 'manifest.json')))) throw new Error(`sandbox not found: ${sandbox}`)
  const sourceSnap = await store.versionStore
    .captureSourceSnapshot(id, sandbox, { actorId: currentAccountId() || undefined, note: 'pack' })
    .catch(() => null)
  const manifest = await persistStoreManifestCreatedAt(sandbox)
  const [hostEntry, webEntry] = await Promise.all([
    findEntryAsync(sandbox, HOST_ENTRIES),
    findEntryAsync(sandbox, WEB_ENTRIES),
  ])
  const isBuiltinTarget = manifest.builtin === true || store.isBuiltin(id)
  if (!hostPluginCodeAllowed() && !isBuiltinTarget) {
    if (hostEntry) throw new Error(CLOUD_HOST_PLUGIN_ERROR)
    if (!webEntry) throw new Error('云端空间插件必须提供纯前端 web/index.tsx 入口')
  }
  if (!hostEntry && !webEntry) throw new Error('sandbox needs host/index.ts or web/index.tsx')
  store.invalidateList()
  const dest = store.pluginPath(manifest.id)
  const staging = join(
    store.pluginDir,
    `.packing-${manifest.id}-${Date.now()}-${Math.random().toString(16).slice(2, 8)}`,
  )
  await rm(staging, { recursive: true, force: true })
  await mkdir(staging, { recursive: true })
  let webReport: WebContractReport | undefined
  let packedManifest = manifest
  try {
    if (hostEntry) {
      await writeFile(join(staging, 'host.js'), await bundleStoreEntry(hostEntry, 'host', manifest.id))
    }
    if (webEntry) {
      const bundled = await bundleAndVerifyWebEntry(webEntry, { id: manifest.id, headless: manifest.headless })
      webReport = bundled.report
      if (webReport.blocks.length > 0 && !packedManifest.tags.some((t) => t.toLowerCase() === 'page')) {
        packedManifest = { ...packedManifest, tags: [...packedManifest.tags, 'page'] }
      }
      if (!packedManifest.contributes && (webReport.blocks.length > 0 || !packedManifest.headless)) {
        packedManifest = {
          ...packedManifest,
          contributes: {
            ...(webReport.blocks.length > 0 ? { blocks: webReport.blocks } : {}),
            ...(!packedManifest.headless ? { tab: true } : {}),
          },
        }
      }
      await writeFile(join(staging, 'web.js'), bundled.code)
    }
    await writeFile(join(staging, 'manifest.json'), `${JSON.stringify(packedManifest, null, 2)}\n`)
    if (hostEntry) await copyPluginRuntimeDependenciesAsync(sandbox, staging)
    let readme = await store.readReadme(id)
    if (!readme.trim()) readme = `# ${packedManifest.name}\n\n${packedManifest.blurb.trim()}\n`
    const packed = await copyReferencedPluginAssets({
      body: readme,
      assetsDir: assetsRootPath(),
      destDir: staging,
      blob,
    })
    await writeFile(join(staging, README_FILE), packed)
    await copyPackedMedia(sandbox, staging)
    await copyPluginLocales(sandbox, staging)
  } catch (error) {
    await rm(staging, { recursive: true, force: true })
    throw error
  }
  const codeVersion = (await hashInstalledPluginCode(staging)) ?? 'empty'
  let releaseSnap: { created: boolean; entry: ReleaseSnapshotEntry; dir: string }
  try {
    releaseSnap = await store.versionStore.captureReleaseSnapshot(packedManifest.id, staging, codeVersion, {
      manifest: packedManifest,
      sourceHash: sourceSnap?.entry.sourceHash,
      actorId: currentAccountId() || undefined,
      moveSource: true,
    })
  } catch (error) {
    await rm(staging, { recursive: true, force: true })
    throw error
  }
  await linkActiveReleaseAsync(store.pluginDir, packedManifest.id, releaseSnap.dir)
  // 若当前打包人自己已安装该插件，热更新其个人锁定版本到新产物；其他用户仍保持各自锁定版本不变。
  const actorAccountId = currentAccountId()
  const account = store.accountStore()
  const actorWorkspaceId = await resolveWorkspaceIdAsync(account)
  const actorHasInstall =
    actorAccountId && actorWorkspaceId && account
      ? typeof account.hasUserPluginInstallAsync === 'function'
        ? await account.hasUserPluginInstallAsync(actorAccountId, actorWorkspaceId, manifest.id)
        : Boolean(account.hasUserPluginInstall?.(actorAccountId, actorWorkspaceId, manifest.id))
      : false
  if (actorHasInstall && account) {
    const prev =
      typeof account.getUserPluginInstallAsync === 'function'
        ? await account.getUserPluginInstallAsync(actorAccountId, actorWorkspaceId, manifest.id)
        : account.getUserPluginInstall?.(actorAccountId, actorWorkspaceId, manifest.id)
    const installPayload = {
      versionHash: codeVersion,
      versionLabel: releaseSnap.entry.label,
      manifest: packedManifest,
      enabled: prev?.enabled !== false,
    }
    if (typeof account.setUserPluginInstallAsync === 'function') {
      await account.setUserPluginInstallAsync(actorAccountId, actorWorkspaceId, manifest.id, installPayload)
    } else {
      account.setUserPluginInstall?.(actorAccountId, actorWorkspaceId, manifest.id, installPayload)
    }
  } else if (!rbacEnforced() && store.getState().pinnedVersions[manifest.id]) {
    await store.setLocalPinnedVersion(manifest.id, codeVersion)
  }
  // 运行中才重新挂载（兼顾本地 store.json 与 SQLite 激活态 / hub 当前挂载态）；挂载失败不能留在运行中。
  const loadedIds = rbacEnforced()
    ? typeof account?.loadedPluginIdsAsync === 'function'
      ? await account.loadedPluginIdsAsync()
      : account?.loadedPluginIds?.() ?? []
    : []
  const active =
    store.isEnabled(manifest.id) ||
    Boolean(store.hub()?.snapshot?.()?.plugins?.some((row) => row.id === manifest.id)) ||
    (rbacEnforced() && loadedIds.includes(manifest.id))
  if (active) {
    try {
      await store.mountFromDisk(packedManifest, releaseSnap.dir)
    } catch (error) {
      const activeElsewhere = await isPluginActiveAcrossWorkspacesAsync(store, account, manifest.id, {
        workspaceId: actorWorkspaceId || undefined,
        accountId: actorAccountId || undefined,
      })
      if (!activeElsewhere) {
        await store.hub().drop(manifest.id).catch(() => undefined)
      }
      store.invalidateList()
      throw error
    }
  }
  return {
    id: manifest.id,
    sandboxPath: sandbox,
    pluginPath: dest,
    codeVersion,
    versionLabel: releaseSnap.entry.label,
    versionCreated: releaseSnap.created,
    ...(sourceSnap ? { sourceHash: sourceSnap.entry.sourceHash, sourceLabel: sourceSnap.entry.label } : {}),
    ...(webReport ? { verified: webReport } : {}),
  }
}

/** 安装并锁定到指定版本（支持版本号如 "v1"、内容哈希或 "latest"），不影响其他用户。 */
export async function installVersionOp(
  store: PluginStoreInternals,
  id: string,
  versionOrHash?: string,
): Promise<InstallVersionResult> {
  if (!isSafeId(id)) throw new Error(`invalid plugin id: ${id}`)
  await store.assertNotTakenDownAsync(id)
  const accountId = currentAccountId()
  const account = store.accountStore()
  const workspaceId = await resolveWorkspaceIdAsync(account)
  const hasAccountMember = await isAccountMemberAsync(account, accountId, workspaceId)
  const existingInstall = hasAccountMember
    ? (typeof account?.getUserPluginInstallAsync === 'function'
        ? await account.getUserPluginInstallAsync(accountId, workspaceId, id)
        : account?.getUserPluginInstall?.(accountId, workspaceId, id)) ?? null
    : null

  await store.ensureLegacyReleaseCaptured(id)
  const publicHashes = await store.approvedPublicHashesForAsync(id)
  const canReadSource = await store.viewerCanReadSourceRecordAsync(id)
  const isPublicOnly = rbacEnforced() && !canReadSource && publicHashes.size > 0

  let targetRef = versionOrHash
  if (isPublicOnly && (!targetRef || targetRef.trim() === '' || targetRef.trim() === 'latest')) {
    const idx = await store.versionStore.readIndexAsync(id)
    const approvedRels = idx.releases.filter((r) => publicHashes.has(r.codeHash))
    const latestApproved = approvedRels[approvedRels.length - 1]
    if (latestApproved) targetRef = latestApproved.codeHash
  }

  let resolved = await store.versionStore.resolveReleaseAsync(id, targetRef)
  if (!resolved) {
    const hit = await store.ensurePacked(id)
    if (hit) {
      await store.ensureLegacyReleaseCaptured(id)
      resolved = await store.versionStore.resolveReleaseAsync(id, targetRef)
    }
  }
  if (!resolved) throw new Error(`未找到插件版本：${id}@${targetRef || 'latest'}`)

  if (rbacEnforced()) {
    await store.requireWorkspaceMemberAsync()
    const reinstallingOwnPin = Boolean(existingInstall && existingInstall.versionHash === resolved.entry.codeHash)
    const isApprovedPublicRelease = publicHashes.has(resolved.entry.codeHash)
    if (!reinstallingOwnPin && !isApprovedPublicRelease) {
      if (!canReadSource && publicHashes.size > 0) {
        throw new Error('该版本尚未通过公共插件审核，仅可安装已审核公开的版本')
      }
      await store.assertNotTakenByOtherWorkspaceAsync(id)
      if (!canReadSource) {
        throw new Error('无权安装该插件的新版本，仅可继续运行已安装的锁定版本')
      }
    }
  }

  const isBuiltinTarget = resolved.entry.manifest.builtin === true || store.isBuiltin(id)
  if (resolved.entry.hasHost && !hostPluginCodeAllowed() && !isBuiltinTarget) {
    throw new Error(CLOUD_HOST_PLUGIN_ERROR)
  }

  if (hasAccountMember) {
    // 若宿主 hub 尚未挂载，则从 .plugin/<id>/ 或当前不可变快照挂载；已挂载且为纯前端插件则保持 hub 在线，各浏览器按各自 ?v=pinnedVersion 拉取
    const currentHub = store.hub()?.snapshot?.()?.plugins?.find((row) => row.id === id)
    const mountDir = (await store.findPluginDir(id)) ?? resolved.dir
    let mountedInThisCall = false
    try {
      if (!currentHub || resolved.entry.hasHost) {
        await store.mountFromDisk(resolved.entry.manifest, resolved.entry.hasHost ? resolved.dir : mountDir)
        mountedInThisCall = true
      }
    } catch (error) {
      await setPluginLoadSafeAsync(account, accountId, workspaceId, id, false)
      store.invalidateList()
      throw error
    }
    try {
      await store.assertNotTakenDownAsync(id)
      const installPayload = {
        versionHash: resolved.entry.codeHash,
        versionLabel: resolved.entry.label,
        manifest: resolved.entry.manifest,
        enabled: true,
      }
      if (typeof account?.setUserPluginInstallAsync === 'function') {
        await account.setUserPluginInstallAsync(accountId, workspaceId, id, installPayload)
      } else {
        account?.setUserPluginInstall?.(accountId, workspaceId, id, installPayload)
      }
      await setPluginLoadSafeAsync(account, accountId, workspaceId, id, true)
    } catch (error) {
      try {
        const rollbackPayload = {
          versionHash: existingInstall?.versionHash ?? resolved.entry.codeHash,
          versionLabel: existingInstall?.versionLabel ?? resolved.entry.label,
          manifest: existingInstall?.manifest ?? resolved.entry.manifest,
          enabled: false,
        }
        if (typeof account?.setUserPluginInstallAsync === 'function') {
          await account.setUserPluginInstallAsync(accountId, workspaceId, id, rollbackPayload)
        } else {
          account?.setUserPluginInstall?.(accountId, workspaceId, id, rollbackPayload)
        }
      } catch {
        if (typeof account?.setUserPluginInstallEnabledAsync === 'function') {
          await account.setUserPluginInstallEnabledAsync(accountId, workspaceId, id, false)
        } else {
          account?.setUserPluginInstallEnabled?.(accountId, workspaceId, id, false)
        }
      }
      const stillLoadedElsewhere = await isPluginActiveAcrossWorkspacesAsync(store, account, id)
      if ((await store.isTakenDownAsync(id)) || (mountedInThisCall && !stillLoadedElsewhere)) {
        await store.hub().drop(id).catch(() => undefined)
      }
      store.invalidateList()
      throw error
    }
    store.invalidateList()
    store.broadcastPluginUpdate({ scope: 'account', workspaceId, accountId })
    return {
      id,
      codeVersion: resolved.entry.codeHash,
      versionLabel: resolved.entry.label,
      listing: (await store.list()).find((item) => item.id === id),
    }
  }

  try {
    await store.mountFromDisk(resolved.entry.manifest, resolved.dir)
  } catch (error) {
    await store.setEnabled(id, false)
    await store.hub().drop(id).catch(() => undefined)
    store.invalidateList()
    throw error
  }
  await store.setLocalPinnedVersion(id, resolved.entry.codeHash)
  await store.setEnabled(id, true)
  await store.touchLastRun(id)
  store.invalidateList()
  store.broadcastPluginUpdate(
    accountId ? { scope: 'account', workspaceId, accountId } : workspaceId ? { scope: 'workspace', workspaceId } : undefined,
  )
  return {
    id,
    codeVersion: resolved.entry.codeHash,
    versionLabel: resolved.entry.label,
    listing: (await store.list()).find((item) => item.id === id),
  }
}

export async function openPluginOp(store: PluginStoreInternals, id: string, opts?: { version?: string }) {
  if (!isSafeId(id)) throw new Error(`invalid plugin id: ${id}`)
  await store.assertNotTakenDownAsync(id)
  if (opts?.version && opts.version.trim()) {
    const installed = await store.installVersion(id, opts.version)
    return installed.listing
  }
  const accountId = currentAccountId()
  const account = store.accountStore()
  const workspaceId = await resolveWorkspaceIdAsync(account)
  const hasAccountMember = await isAccountMemberAsync(account, accountId, workspaceId)
  const existingInstall = hasAccountMember
    ? (typeof account?.getUserPluginInstallAsync === 'function'
        ? await account.getUserPluginInstallAsync(accountId, workspaceId, id)
        : account?.getUserPluginInstall?.(accountId, workspaceId, id)) ?? null
    : null

  if (!existingInstall && !(await store.isPublicPluginAsync(id))) {
    await store.assertNotTakenByOtherWorkspaceAsync(id)
  }

  if (hasAccountMember) {
    // 用户已锁定版本且不可变快照仍在：直接启动其锁定版本（开发者改版/卸载/收回权限均不受影响）
    if (existingInstall) {
      const pinnedRel = await store.versionStore.resolveReleaseAsync(id, existingInstall.versionHash)
      if (pinnedRel) {
        const installed = await store.installVersion(id, existingInstall.versionHash)
        return installed.listing
      }
    }
    // 跨空间访问已审核公共插件：直接安装最新已审核通过的公共版本（不越权安装未审核版本）
    if (rbacEnforced() && !(await store.viewerCanReadSourceRecordAsync(id)) && (await store.isPublicPluginAsync(id))) {
      const installed = await store.installVersion(id)
      return installed.listing
    }
    await store.ensurePacked(id)
    const captured = await store.ensureLegacyReleaseCaptured(id)
    try {
      await store.mountInstalled(id)
    } catch (error) {
      await setPluginLoadSafeAsync(account, accountId, workspaceId, id, false)
      if (!(await isPluginActiveAcrossWorkspacesAsync(store, account, id))) {
        await store.hub().drop(id).catch(() => undefined)
      }
      store.invalidateList()
      throw error
    }
    try {
      await store.assertNotTakenDownAsync(id)
      if (captured) {
        const installPayload = {
          versionHash: captured.codeHash,
          versionLabel: captured.label,
          manifest: captured.manifest,
          enabled: true,
        }
        if (typeof account?.setUserPluginInstallAsync === 'function') {
          await account.setUserPluginInstallAsync(accountId, workspaceId, id, installPayload)
        } else {
          account?.setUserPluginInstall?.(accountId, workspaceId, id, installPayload)
        }
      }
      await setPluginLoadSafeAsync(account, accountId, workspaceId, id, true)
    } catch (error) {
      if (captured) {
        try {
          const rollbackPayload = {
            versionHash: captured.codeHash,
            versionLabel: captured.label,
            manifest: captured.manifest,
            enabled: false,
          }
          if (typeof account?.setUserPluginInstallAsync === 'function') {
            await account.setUserPluginInstallAsync(accountId, workspaceId, id, rollbackPayload)
          } else {
            account?.setUserPluginInstall?.(accountId, workspaceId, id, rollbackPayload)
          }
        } catch {
          if (typeof account?.setUserPluginInstallEnabledAsync === 'function') {
            await account.setUserPluginInstallEnabledAsync(accountId, workspaceId, id, false)
          } else {
            account?.setUserPluginInstallEnabled?.(accountId, workspaceId, id, false)
          }
        }
      }
      if (!(await isPluginActiveAcrossWorkspacesAsync(store, account, id))) {
        await store.hub().drop(id).catch(() => undefined)
      }
      store.invalidateList()
      throw error
    }
    store.invalidateList()
    store.broadcastPluginUpdate({ scope: 'account', workspaceId, accountId })
    return (await store.list()).find((item) => item.id === id)
  }

  const localPin = store.getState().pinnedVersions[id]
  if (localPin) {
    const pinnedRel = await store.versionStore.resolveReleaseAsync(id, localPin)
    if (pinnedRel) {
      const installed = await store.installVersion(id, localPin)
      return installed.listing
    }
  }

  const hit = await store.ensurePacked(id)
  if (!hit) throw new Error(`unknown store plugin: ${id}`)
  const captured = await store.ensureLegacyReleaseCaptured(id)
  const manifest = await readManifest(hit)
  try {
    await store.mountFromDisk(manifest, hit)
  } catch (error) {
    await store.setEnabled(manifest.id, false)
    await store.hub().drop(manifest.id).catch(() => undefined)
    store.invalidateList()
    throw error
  }
  if (captured) await store.setLocalPinnedVersion(manifest.id, captured.codeHash)
  await store.setEnabled(manifest.id, true)
  await store.touchLastRun(manifest.id)
  store.invalidateList()
  return (await store.list()).find((item) => item.id === manifest.id)
}

/** 移除当前用户自己锁定的插件副本，不影响开发者发布或同空间其他成员。 */
export async function uninstallMyInstallOp(store: PluginStoreInternals, id: string) {
  if (!isSafeId(id)) throw new Error(`invalid plugin id: ${id}`)
  const accountId = currentAccountId()
  const account = store.accountStore()
  const workspaceId = await resolveWorkspaceIdAsync(account)
  if (await isAccountMemberAsync(account, accountId, workspaceId)) {
    if (typeof account?.removeUserPluginInstallAsync === 'function') {
      await account.removeUserPluginInstallAsync(accountId, workspaceId, id)
    } else {
      account?.removeUserPluginInstall?.(accountId, workspaceId, id)
    }
    const still = await isPluginActiveAcrossWorkspacesAsync(store, account, id)
    if (!still) {
      await store.hub().drop(id)
      await store.setEnabled(id, false)
    }
    store.invalidateList()
    store.broadcastPluginUpdate({ scope: 'account', workspaceId, accountId })
    return { id, removed: true }
  }
  await store.setLocalPinnedVersion(id, null)
  await store.hub().drop(id)
  await store.setEnabled(id, false)
  store.invalidateList()
  store.broadcastPluginUpdate(
    accountId ? { scope: 'account', workspaceId, accountId } : workspaceId ? { scope: 'workspace', workspaceId } : undefined,
  )
  return { id, removed: true }
}

/** 关闭：停运行，保留用户的锁定版本记录（不断开独立快照）。线上只停当前这个人。 */
export async function closePluginOp(store: PluginStoreInternals, id: string) {
  if (!isSafeId(id)) throw new Error(`invalid plugin id: ${id}`)
  if (!(await store.viewerHasOwnInstallAsync(id))) await store.assertNotTakenByOtherWorkspaceAsync(id)
  const accountId = currentAccountId()
  const account = store.accountStore()
  const workspaceId = await resolveWorkspaceIdAsync(account)
  if (await isAccountMemberAsync(account, accountId, workspaceId)) {
    await setPluginLoadSafeAsync(account, accountId, workspaceId, id, false)
    const still = await isPluginActiveAcrossWorkspacesAsync(store, account, id)
    if (!still) {
      await store.hub().drop(id)
      await store.setEnabled(id, false)
    }
    store.invalidateList()
    store.broadcastPluginUpdate({ scope: 'account', workspaceId, accountId })
    return
  }
  await store.hub().drop(id)
  await store.setEnabled(id, false)
  store.invalidateList()
  store.broadcastPluginUpdate(
    accountId ? { scope: 'account', workspaceId, accountId } : workspaceId ? { scope: 'workspace', workspaceId } : undefined,
  )
}

/**
 * 卸载发布槽位：删掉 .plugin/<id>/，不动 .plugin-dev。
 * 已在 plugin_user_installs 锁定独立版本的其他用户不受影响，其不可变快照与运行态继续保留。
 */
export async function uninstallPluginOp(store: PluginStoreInternals, id: string) {
  if (rbacEnforced()) {
    await store.requireBuiltinManagerAsync(id)
    await store.assertNotTakenByOtherWorkspaceAsync(id)
    if (!(await store.viewerCanManageSourceAsync(id))) {
      throw new Error('只有插件作者、编辑者或超级管理员可以卸载该插件')
    }
  }
  if (!isSafeId(id)) throw new Error(`invalid plugin id: ${id}`)
  const account = store.accountStore()
  const actorAccountId = currentAccountId()
  const actorWorkspaceId = await resolveWorkspaceIdAsync(account)
  // 开发者卸载自己维护的发布槽位时，移除调用者本人的锁定副本（避免自己卸载后反而残留为 detached 幽灵行），
  // 同时保留其他已锁定独立版本的用户不受影响。
  await store.ensureLegacyReleaseCaptured(id)
  const actorIsMember = await isAccountMemberAsync(account, actorAccountId, actorWorkspaceId)
  const actorHasInstall =
    actorIsMember && account
      ? typeof account.hasUserPluginInstallAsync === 'function'
        ? await account.hasUserPluginInstallAsync(actorAccountId, actorWorkspaceId, id)
        : Boolean(account.hasUserPluginInstall?.(actorAccountId, actorWorkspaceId, id))
      : false
  if (actorHasInstall && account) {
    if (typeof account.removeUserPluginInstallAsync === 'function') {
      await account.removeUserPluginInstallAsync(actorAccountId, actorWorkspaceId, id)
    } else {
      account.removeUserPluginInstall?.(actorAccountId, actorWorkspaceId, id)
    }
  }
  if (actorWorkspaceId && account?.activations?.deleteResourceForWorkspaceAsync) {
    await account.activations.deleteResourceForWorkspaceAsync(actorWorkspaceId, 'plugin', id)
  } else if (actorWorkspaceId && account?.activations?.deleteResourceForWorkspace) {
    account.activations.deleteResourceForWorkspace(actorWorkspaceId, 'plugin', id)
  } else if (actorWorkspaceId && account?.activations?.deleteResourceAsync) {
    await account.activations.deleteResourceAsync('plugin', id, actorWorkspaceId)
  } else if (actorWorkspaceId && account?.activations?.deleteResource) {
    account.activations.deleteResource('plugin', id, actorWorkspaceId)
  } else if (typeof account?.forgetPluginLoadsAsync === 'function') {
    await account.forgetPluginLoadsAsync(id)
  } else {
    account?.forgetPluginLoads?.(id)
  }
  const dest = store.pluginPath(id)
  if (isPathInside(store.pluginDir, dest) && !isPathInside(store.sandboxDir, dest)) {
    let hasDest = false
    try {
      await lstat(dest)
      hasDest = true
    } catch {
      hasDest = false
    }
    if (hasDest) await rm(dest, { recursive: true, force: true })
  }
  // 若当前没有其他活跃的锁定用户或其他空间的启用激活，则卸载 hub；否则保持从不可变版本仓挂载，不中断其他空间/已安装用户
  const activeUserVer =
    typeof account?.anyActiveUserPluginVersionAsync === 'function'
      ? await account.anyActiveUserPluginVersionAsync(id)
      : account?.anyActiveUserPluginVersion?.(id)
  const hasActiveElsewhere = await isPluginActiveAcrossWorkspacesAsync(store, account, id)
  const resolvedActive =
    (activeUserVer ? await store.versionStore.resolveReleaseAsync(id, activeUserVer) : null) ??
    (hasActiveElsewhere ? await store.versionStore.resolveReleaseAsync(id) : null)
  const stillActive = Boolean(resolvedActive || hasActiveElsewhere)
  if (stillActive) {
    const currentHub = store.hub()?.snapshot?.()?.plugins?.find((row) => row.id === id)
    if (!currentHub && resolvedActive) {
      const mountDir =
        (await store.versionStore.materializeReleaseDirAsync(id, resolvedActive.entry.codeHash)) ?? resolvedActive.dir
      await store.mountFromDisk(resolvedActive.entry.manifest, mountDir).catch(() => undefined)
    }
  } else {
    await store.hub().drop(id)
    await store.setEnabled(id, false)
  }
  await store.setLocalPinnedVersion(id, null)
  store.invalidateList()
  await store.updateState((prev) => {
    const lastRunAt = { ...prev.lastRunAt }
    delete lastRunAt[id]
    return { ...prev, lastRunAt }
  })
  const hasAnyUserInstall =
    typeof account?.hasAnyUserPluginInstallAsync === 'function'
      ? await account.hasAnyUserPluginInstallAsync(id, false)
      : Boolean(account?.hasAnyUserPluginInstall?.(id, false))
  const stillReferenced = hasAnyUserInstall || (await isPluginActiveAcrossWorkspacesAsync(store, account, id))
  if (!stillReferenced) {
    if (typeof account?.removePluginPackageAsync === 'function') {
      await account.removePluginPackageAsync(currentAccountId(), id)
    } else {
      account?.removePluginPackage?.(currentAccountId(), id)
    }
  }
  const isGlobalPlugin = store.isBuiltin(id) || (await store.isPublicPluginAsync(id))
  store.broadcastPluginUpdate(
    !isGlobalPlugin && actorWorkspaceId ? { scope: 'workspace', workspaceId: actorWorkspaceId } : { scope: 'global' },
  )
}

/** 彻底删除：删掉发布产物与沙箱源码；若有用户已锁定独立版本，不可变发布快照仍保留在 .plugin-versions/。 */
export async function destroyPluginOp(store: PluginStoreInternals, id: string) {
  if (!isSafeId(id)) throw new Error(`invalid plugin id: ${id}`)
  if (store.isBuiltin(id)) throw new Error(`cannot delete built-in plugin: ${id}`)
  const isPublic = await store.isPublicPluginAsync(id)
  const workspaceId = await resolveWorkspaceIdAsync(store.accountStore())
  await store.uninstall(id)
  const sandbox = store.sandboxPath(id)
  if (isPathInside(store.sandboxDir, sandbox) && (await pathExists(sandbox))) {
    await rm(sandbox, { recursive: true, force: true })
  }
  store.invalidateList()
  store.broadcastPluginUpdate(
    !isPublic && workspaceId ? { scope: 'workspace', workspaceId } : { scope: 'global' },
  )
}
