import { mkdir, rm, writeFile } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import { normalizePluginLocaleFileKey } from '@biu/host-hub'
import { currentAccountId, currentRequestWorkspaceId } from '@biu/host-runtime/data-paths'
import { ensureSandboxPackageJson, parseStoreManifest } from './plugin-create.ts'
import {
  fetchGitHubPluginRegistry,
  fetchGitHubPluginZip,
  isAppVersionCompatible,
  readHostAppVersion,
  type FetchLike,
  type RegistryPluginEntry,
} from './github-registry.ts'
import type { ReleaseSnapshotEntry } from './version-store.ts'
import { parseZipArchiveAsync } from './zip.ts'
import {
  hashInstalledPluginCode,
  linkActiveReleaseAsync,
  pathExists,
  resolveSafeSandboxFileAsync,
} from './plugin-manifest-io.ts'
import {
  CLOUD_HOST_PLUGIN_ERROR,
  hostPluginCodeAllowed,
  isSafeId,
  rbacEnforced,
  README_FILE,
  type PluginStoreInternals,
  type StoreAccountStore,
} from './plugin-store-types.ts'

/** 将沙箱源码回溯到指定源码快照（s1 / sourceHash）或发布版本（v1 / codeHash），可选顺便 repack。 */
export async function rollbackSourceOp(
  store: PluginStoreInternals,
  id: string,
  ref: string,
  opts?: { repack?: boolean },
) {
  if (!isSafeId(id)) throw new Error(`invalid plugin id: ${id}`)
  if (rbacEnforced()) {
    await store.requireBuiltinManagerAsync(id)
    await store.assertNotTakenByOtherWorkspaceAsync(id)
    if (!(await store.viewerCanManageSourceAsync(id))) {
      throw new Error('只有插件作者、编辑者或超级管理员可以回溯该插件源码')
    }
  }
  await store.assertNotTakenDownAsync(id)
  const sandbox = store.sandboxPath(id)
  if (await pathExists(join(sandbox, 'manifest.json'))) {
    await store.versionStore
      .captureSourceSnapshot(id, sandbox, { actorId: currentAccountId() || undefined, note: 'before-rollback' })
      .catch(() => null)
  }
  const restored = await store.versionStore.restoreSourceToSandbox(id, ref, sandbox)
  store.invalidateList()
  if (opts?.repack) {
    const packed = await store.pack(id)
    return { id, restored, packed }
  }
  return { id, restored }
}

/** 下载指定不可变发布版本为标准 .zip 包；已安装用户即使在开发者删除/收回权限后仍可下载自己的锁定版本。 */
export async function downloadReleaseZipOp(store: PluginStoreInternals, id: string, versionOrHash?: string) {
  if (!isSafeId(id)) throw new Error(`invalid plugin id: ${id}`)
  const isSuperAdmin = await store.viewerIsSuperAdminAsync()
  const td = await store.takedownInfoAsync(id)
  if (td?.active && !isSuperAdmin) {
    throw new Error(`该插件已被超级管理员合规下架${td.reason ? `：${td.reason}` : ''}`)
  }
  await store.ensureLegacyReleaseCaptured(id)

  const accountId = currentAccountId()
  const workspaceId = currentRequestWorkspaceId()
  const account = store.accountStore()
  const isMember =
    accountId && workspaceId && account
      ? typeof account.isMemberAsync === 'function'
        ? await account.isMemberAsync(accountId, workspaceId)
        : account.isMember?.(accountId, workspaceId)
      : false
  const userInstall = isMember
    ? (typeof account?.getUserPluginInstallAsync === 'function'
        ? await account.getUserPluginInstallAsync(accountId, workspaceId, id)
        : account?.getUserPluginInstall?.(accountId, workspaceId, id)) ?? null
    : null
  const canReadSource = await store.viewerCanReadSourceRecordAsync(id)
  const publicHashes = await store.approvedPublicHashesForAsync(id)

  let targetVersion = String(versionOrHash ?? '').trim()
  if (rbacEnforced() && !canReadSource) {
    if (!userInstall && publicHashes.size === 0) throw new Error(`unknown plugin: ${id}`)
    if (!targetVersion || targetVersion === 'latest') {
      if (publicHashes.size > 0) {
        const idx = await store.versionStore.readIndexAsync(id)
        const approvedRels = idx.releases.filter((r) => publicHashes.has(r.codeHash))
        targetVersion = approvedRels[approvedRels.length - 1]?.codeHash || userInstall?.versionHash || ''
      } else {
        targetVersion = userInstall!.versionHash
      }
    } else {
      const resolved = await store.versionStore.resolveReleaseAsync(id, targetVersion)
      const allowed = Boolean(
        resolved &&
          (publicHashes.has(resolved.entry.codeHash) ||
            (userInstall && resolved.entry.codeHash === userInstall.versionHash)),
      )
      if (!allowed) {
        throw new Error('无权下载该插件的其他版本，仅可下载已审核公开或你已安装的锁定版本')
      }
    }
  }

  const canIncludeSource = await store.viewerCanManageSourceAsync(id)
  const includeHost = hostPluginCodeAllowed() || store.isBuiltin(id)
  return store.versionStore.buildReleaseZip(id, targetVersion || undefined, {
    includeSource: canIncludeSource,
    includeHost,
  })
}

/**
 * 上传离线 .zip 插件包（支持预打包产物包或源码包）：
 * - 校验 manifest.json、权限、云端禁非内置 host.js 限制；
 * - 导入到当前空间并归档不可变版本；
 * - 可选同时投稿申请升级为全站公共插件（进入超级管理员审核队列）。
 */
export async function importPluginZipOp(
  store: PluginStoreInternals,
  zipBuffer: Buffer,
  opts?: { pluginId?: string; submitPublic?: boolean; note?: string; stripUntrustedBuiltin?: boolean },
) {
  if (rbacEnforced()) await store.requireWorkspaceMemberAsync()
  const rawEntries = await parseZipArchiveAsync(zipBuffer)
  if (rawEntries.length === 0) throw new Error('ZIP 压缩包为空')

  // 若所有文件都在同一个顶层目录下（例如 download 导出的 <id>-v1-<hash>/），自动剥离这一层
  const firstSegs = new Set(rawEntries.map((e) => e.path.split('/')[0] ?? ''))
  let entries = rawEntries
  if (firstSegs.size === 1) {
    const prefix = `${[...firstSegs][0]}/`
    if (rawEntries.every((e) => e.path.startsWith(prefix))) {
      entries = rawEntries.map((e) => ({ path: e.path.slice(prefix.length), data: e.data })).filter((e) => e.path)
    }
  }

  const manifestEntry = entries.find((e) => e.path.toLowerCase() === 'manifest.json')
  if (!manifestEntry) throw new Error('ZIP 压缩包缺少 manifest.json')
  let rawManifest: Record<string, unknown>
  try {
    const parsed = JSON.parse(manifestEntry.data.toString('utf8'))
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      throw new Error('manifest.json 必须是 JSON 对象')
    }
    rawManifest = parsed as Record<string, unknown>
  } catch (err) {
    throw new Error(`manifest.json 解析失败：${err instanceof Error ? err.message : String(err)}`)
  }

  const id = String(opts?.pluginId ?? rawManifest.id ?? '').trim()
  if (!isSafeId(id)) throw new Error(`invalid plugin id: ${id}`)
  rawManifest.id = id

  return store.withPluginOpLock(id, async () => {
    const isSuperAdmin = await store.viewerIsSuperAdminAsync()
    if (opts?.stripUntrustedBuiltin && rawManifest.builtin === true && (!isSuperAdmin || !store.isBuiltin(id))) {
      delete rawManifest.builtin
    }
    const manifest = parseStoreManifest(rawManifest)
    const hostVersion = readHostAppVersion()
    if (manifest.minAppVersion && !isAppVersionCompatible(hostVersion, manifest.minAppVersion)) {
      throw new Error(`该插件需要 BIU >= ${manifest.minAppVersion}（当前版本 ${hostVersion}）`)
    }
    if (rbacEnforced() && (manifest.builtin === true || store.isBuiltin(id)) && !isSuperAdmin) {
      throw new Error('只有超级管理员可以更改内置插件')
    }
    if (rbacEnforced() && !isSuperAdmin) {
      await store.assertNotTakenByOtherWorkspaceAsync(id)
      if (!(await store.viewerCanManageSourceAsync(id))) {
        throw new Error('只有插件作者、编辑者或超级管理员可以导入覆盖该插件')
      }
    }
    await store.assertNotTakenDownAsync(id)

    const hasPrebuiltWeb = entries.some((e) => e.path.toLowerCase() === 'web.js')
    const hasPrebuiltHost = entries.some((e) => e.path.toLowerCase() === 'host.js')
    const hasSourceHost = entries.some((e) => {
      const lower = e.path.toLowerCase()
      return lower === 'host' || lower.startsWith('host/') || lower === 'source/host' || lower.startsWith('source/host/')
    })
    const isBuiltinTarget = manifest.builtin === true || store.isBuiltin(id)
    if (!hostPluginCodeAllowed() && !isBuiltinTarget && (hasPrebuiltHost || hasSourceHost)) {
      throw new Error(CLOUD_HOST_PLUGIN_ERROR)
    }

    const account = store.accountStore()
    const accountId = currentAccountId()
    const workspaceId = currentRequestWorkspaceId()
    let codeVersion = ''
    let versionLabel = ''
    let versionCreated = false

    if (hasPrebuiltWeb || hasPrebuiltHost) {
      // 预打包产物包：直接移入不可变版本仓并通过软链挂载 .plugin/<id>
      const staging = join(
        store.pluginDir,
        `.importing-${id}-${Date.now()}-${Math.random().toString(16).slice(2, 8)}`,
      )
      await rm(staging, { recursive: true, force: true })
      await mkdir(staging, { recursive: true })
      const sourceFiles: Array<{ rel: string; data: Buffer }> = []
      try {
        await writeFile(join(staging, 'manifest.json'), `${JSON.stringify(manifest, null, 2)}\n`)
        for (const item of entries) {
          const lower = item.path.toLowerCase()
          if (lower === 'manifest.json') continue
          if (lower.startsWith('source/')) {
            const srcRel = item.path.slice('source/'.length)
            if (srcRel && srcRel.toLowerCase() !== 'manifest.json') {
              sourceFiles.push({ rel: srcRel, data: item.data })
            }
            continue
          }
          if (lower === 'web.js') {
            await writeFile(join(staging, 'web.js'), item.data)
          } else if (lower === 'host.js') {
            await writeFile(join(staging, 'host.js'), item.data)
          } else if (lower === 'readme.md') {
            await writeFile(join(staging, README_FILE), item.data)
          } else if (lower.startsWith('assets/')) {
            const target = join(staging, item.path)
            await mkdir(dirname(target), { recursive: true })
            await writeFile(target, item.data)
          } else if (lower.startsWith('locales/')) {
            const relFile = item.path.slice('locales/'.length)
            if (!relFile.includes('/')) {
              const localeKey = normalizePluginLocaleFileKey(relFile)
              if (localeKey) {
                const rawJson = item.data.toString('utf8')
                let parsedLocale: unknown
                try {
                  parsedLocale = JSON.parse(rawJson)
                } catch {
                  parsedLocale = null
                }
                if (parsedLocale && typeof parsedLocale === 'object' && !Array.isArray(parsedLocale)) {
                  const target = join(staging, 'locales', `${localeKey}.json`)
                  await mkdir(dirname(target), { recursive: true })
                  await writeFile(target, rawJson, 'utf8')
                }
              }
            }
          }
        }
        codeVersion = (await hashInstalledPluginCode(staging)) ?? ''
        if (!codeVersion) throw new Error('ZIP 中缺少可执行的 web.js 或 host.js')
      } catch (error) {
        await rm(staging, { recursive: true, force: true })
        throw error
      }

      // 若包含源码目录，同步写入沙箱并归档源码快照
      let sourceHash: string | undefined
      if (sourceFiles.length > 0) {
        const sandbox = store.sandboxPath(id)
        await mkdir(sandbox, { recursive: true })
        await writeFile(join(sandbox, 'manifest.json'), `${JSON.stringify(manifest, null, 2)}\n`)
        for (const sf of sourceFiles) {
          const safe = await resolveSafeSandboxFileAsync(sandbox, sf.rel, {
            allowHostWrite: hostPluginCodeAllowed() || isBuiltinTarget,
            isWrite: true,
          })
          await mkdir(dirname(safe.full), { recursive: true })
          await writeFile(safe.full, sf.data)
        }
        await ensureSandboxPackageJson(sandbox, id)
        const snap = await store.versionStore
          .captureSourceSnapshot(id, sandbox, { actorId: accountId || undefined, note: 'zip-import' })
          .catch(() => null)
        sourceHash = snap?.entry.sourceHash
      }

      let rel: { created: boolean; entry: ReleaseSnapshotEntry; dir: string }
      try {
        rel = await store.versionStore.captureReleaseSnapshot(id, staging, codeVersion, {
          manifest,
          sourceHash,
          actorId: accountId || undefined,
          note: 'zip-import',
          moveSource: true,
        })
      } catch (error) {
        await rm(staging, { recursive: true, force: true })
        throw error
      }
      await linkActiveReleaseAsync(store.pluginDir, id, rel.dir)
      versionLabel = rel.entry.label
      versionCreated = rel.created
      const hasUserInstall =
        accountId && workspaceId && account
          ? typeof account.hasUserPluginInstallAsync === 'function'
            ? await account.hasUserPluginInstallAsync(accountId, workspaceId, id)
            : Boolean(account.hasUserPluginInstall?.(accountId, workspaceId, id))
          : false
      if (hasUserInstall && account) {
        const prev =
          typeof account.getUserPluginInstallAsync === 'function'
            ? await account.getUserPluginInstallAsync(accountId, workspaceId, id)
            : account.getUserPluginInstall?.(accountId, workspaceId, id)
        const installPayload = {
          versionHash: codeVersion,
          versionLabel: rel.entry.label,
          manifest,
          enabled: prev?.enabled !== false,
        }
        if (typeof account.setUserPluginInstallAsync === 'function') {
          await account.setUserPluginInstallAsync(accountId, workspaceId, id, installPayload)
        } else {
          account.setUserPluginInstall?.(accountId, workspaceId, id, installPayload)
        }
      } else if (!rbacEnforced() && store.getState().pinnedVersions[id]) {
        await store.setLocalPinnedVersion(id, codeVersion)
      }
      const loadedIds = rbacEnforced()
        ? typeof account?.loadedPluginIdsAsync === 'function'
          ? await account.loadedPluginIdsAsync()
          : account?.loadedPluginIds?.() ?? []
        : []
      const active =
        store.isEnabled(id) ||
        Boolean(store.hub()?.snapshot?.()?.plugins?.some((row) => row.id === id)) ||
        (rbacEnforced() && loadedIds.includes(id))
      if (active) {
        await store.mountFromDisk(manifest, rel.dir)
      }
    } else {
      // 源码包：写入沙箱并调用 pack 校验 + 打包
      const files: Record<string, string> = {}
      for (const item of entries) {
        const lower = item.path.toLowerCase()
        if (lower === 'manifest.json') continue
        files[item.path] = item.data.toString('utf8')
      }
      await store.initSandbox({
        id,
        name: manifest.name,
        blurb: manifest.blurb,
        version: manifest.version,
        minAppVersion: manifest.minAppVersion,
        repository: manifest.repository,
        license: manifest.license,
        contributes: manifest.contributes,
        tags: manifest.tags,
        author: manifest.author,
        authorUrl: manifest.authorUrl,
        builtin: manifest.builtin,
        headless: manifest.headless,
        files,
      })
      const packed = await store.pack(id)
      codeVersion = packed.codeVersion
      versionLabel = packed.versionLabel
      versionCreated = packed.versionCreated
    }

    // 为当前上传者所在工作区绑定记录归属（非内置且尚无归属时）
    if (accountId && workspaceId && !isBuiltinTarget) {
      const owners =
        typeof account?.collectionRecordOwnersAsync === 'function'
          ? await account.collectionRecordOwnersAsync(workspaceId, '/plugins')
          : account?.collectionRecordOwners?.(workspaceId, '/plugins')
      if (!owners?.has(id)) {
        if (typeof account?.attachAsync === 'function') {
          await account.attachAsync(workspaceId, '/plugins', id, Date.now(), {
            accessMode: 'private',
          })
        } else {
          account?.attach?.(workspaceId, '/plugins', id, Date.now(), {
            accessMode: 'private',
          })
        }
      }
    }

    store.invalidateList()
    store.broadcastPluginUpdate(
      !isBuiltinTarget && workspaceId ? { scope: 'workspace', workspaceId } : { scope: 'global' },
    )

    let submission: ReturnType<NonNullable<StoreAccountStore['submitPublicPlugin']>> | undefined
    if (opts?.submitPublic) {
      submission = await store.submitPublicPlugin(id, codeVersion, opts.note)
    }
    return {
      id,
      codeVersion,
      versionLabel,
      versionCreated,
      ...(submission ? { submission } : {}),
    }
  })
}

/** 从公共插件商店一键安装（支持实例已审核公共插件与 GitHub 索引插件，成品包强制 SHA-256 校验）。 */
export async function installFromRegistryOp(
  store: PluginStoreInternals,
  pluginId: string,
  opts?: { autoStart?: boolean; registryUrl?: string; fetcher?: FetchLike },
) {
  const id = String(pluginId ?? '').trim()
  if (!isSafeId(id)) throw new Error(`invalid plugin id: ${id}`)
  await store.assertNotTakenDownAsync(id)

  // 若本实例已有已审核公共版本，直接按版本锁定安装
  if (await store.isPublicPluginAsync(id)) {
    const installed = await store.installVersion(id)
    return { ...installed, source: 'instance' as const }
  }

  // 若已是本地内置插件且已在磁盘就绪，直接安装/启动当前版本
  if (store.isBuiltin(id) && (await store.findPluginDir(id))) {
    const installed = await store.installVersion(id)
    return { ...installed, source: 'instance' as const }
  }

  const doc = await fetchGitHubPluginRegistry({
    url: opts?.registryUrl,
    fetcher: opts?.fetcher,
  })
  const entry: RegistryPluginEntry | undefined = doc.plugins.find((item) => item.id === id)
  if (!entry) throw new Error(`公共商店中未找到插件：${id}`)

  const hostVersion = readHostAppVersion()
  if (entry.minAppVersion && !isAppVersionCompatible(hostVersion, entry.minAppVersion)) {
    throw new Error(`该插件需要 BIU >= ${entry.minAppVersion}（当前版本 ${hostVersion}）`)
  }
  if (entry.hasHost && !hostPluginCodeAllowed() && !store.isBuiltin(id)) {
    throw new Error(CLOUD_HOST_PLUGIN_ERROR)
  }

  const downloaded = await fetchGitHubPluginZip(entry, {
    expectedSha256: entry.sha256,
    requireSha256: Boolean(entry.downloadUrl),
    fetcher: opts?.fetcher,
  })
  const imported = await importPluginZipOp(store, downloaded.zipBuffer, {
    pluginId: entry.id,
    stripUntrustedBuiltin: true,
  })
  if (opts?.autoStart !== false) {
    await store.installVersion(imported.id, imported.codeVersion)
  }
  return {
    ...imported,
    sha256: downloaded.sha256,
    resolvedUrl: downloaded.resolvedUrl,
    source: 'github' as const,
  }
}

/** 从任意 GitHub 仓库、子目录（/tree/<ref>/<subdir>）或 Release .zip 拉取并导入插件。 */
export async function importFromGitHubOp(
  store: PluginStoreInternals,
  input: {
    url: string
    pluginId?: string
    sha256?: string
    submitPublic?: boolean
    note?: string
    autoStart?: boolean
    fetcher?: FetchLike
  },
) {
  if (rbacEnforced()) await store.requireWorkspaceMemberAsync()
  const downloaded = await fetchGitHubPluginZip(input.url, {
    expectedSha256: input.sha256,
    requireSha256: false,
    fetcher: input.fetcher,
  })
  const imported = await importPluginZipOp(store, downloaded.zipBuffer, {
    pluginId: input.pluginId,
    submitPublic: input.submitPublic,
    note: input.note || `从 GitHub 导入：${input.url}`,
    stripUntrustedBuiltin: true,
  })
  if (input.autoStart !== false && !input.submitPublic) {
    await store.installVersion(imported.id, imported.codeVersion)
  }
  return {
    ...imported,
    sha256: downloaded.sha256,
    resolvedUrl: downloaded.resolvedUrl,
    fromPrebuiltRelease: downloaded.fromPrebuiltRelease,
  }
}
