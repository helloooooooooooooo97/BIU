import type { CollectionUpdateOptions } from '@biu/type-file-system'
import { mkdir, readdir, readFile, rm, stat, writeFile } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import {
  buildStoreManifest,
  ensureSandboxPackageJson,
  findEntryAsync,
  HOST_ENTRIES,
  listingCreatedAt,
  WEB_ENTRIES,
  type PluginCreateInput,
} from './plugin-create.ts'
import { currentAccountId, currentRequestWorkspaceId } from '@biu/host-runtime/data-paths'
import {
  readEditorDocRecord,
  readEditorDocRecordAsync,
  writeEditorContent,
  writeEditorContentAsync,
} from '@biu/host-storage/editor-content'
import {
  isDirectory,
  isNotFound,
  pathExists,
  pluginDirStats,
  readManifest,
  resolveSafeSandboxFileAsync,
  validateJsonIfNeeded,
} from './plugin-manifest-io.ts'
import {
  CLOUD_HOST_PLUGIN_ERROR,
  FORBIDDEN_SANDBOX_DIRS,
  hostPluginCodeAllowed,
  isSafeId,
  MAX_SANDBOX_BATCH_FILES,
  MAX_SANDBOX_FILE_BYTES,
  rbacEnforced,
  README_FILE,
  type PluginStoreInternals,
  type SandboxSummary,
} from './plugin-store-types.ts'

export async function ensureReadme(dir: string, name: string, blurb: string) {
  const path = join(dir, README_FILE)
  if (await pathExists(path)) return
  const body = `# ${name}\n\n${blurb.trim()}\n`
  await writeFile(path, body)
}

async function readmeDirAsync(store: PluginStoreInternals, id: string) {
  const sandbox = store.sandboxPath(id)
  if (await pathExists(join(sandbox, 'manifest.json'))) return sandbox
  const installed = store.pluginPath(id)
  if (await pathExists(join(installed, 'manifest.json'))) return installed
  const accountId = currentAccountId()
  const workspaceId = currentRequestWorkspaceId()
  const pinned =
    (accountId && workspaceId && store.accountStore()?.pinnedPluginVersion?.(accountId, workspaceId, id)) ||
    store.getState().pinnedVersions[id]
  if (pinned) {
    const rel = store.versionStore.resolveRelease(id, pinned)
    if (rel) return rel.dir
  }
  return null
}

async function readDiskReadme(store: PluginStoreInternals, id: string) {
  const dir = await readmeDirAsync(store, id)
  if (!dir) return ''
  const path = join(dir, README_FILE)
  try {
    return await readFile(path, 'utf8')
  } catch (error) {
    if (isNotFound(error)) return ''
    throw error
  }
}

export async function readReadmeOp(store: PluginStoreInternals, id: string) {
  const driver = store.contentSqlDriver?.()
  if (driver) {
    try {
      const rec = await readEditorDocRecordAsync(driver, '/plugins', id)
      if (rec.version > 0 || rec.body) return rec.body
      const text = await readDiskReadme(store, id)
      if (!text) return ''
      try {
        await writeEditorContentAsync(driver, '/plugins', id, text)
      } catch (error) {
        store.warnReadme(error)
      }
      return text
    } catch (error) {
      store.warnReadme(error)
      if (driver.dialect === 'postgres') {
        return readDiskReadme(store, id)
      }
    }
  }
  const sqlitePath = store.contentSqlitePath()
  if (await pathExists(sqlitePath)) {
    try {
      const db = await store.openContentDb(sqlitePath)
      const rec = readEditorDocRecord(db, '/plugins', id)
      if (rec.version > 0 || rec.body) return rec.body
      const text = await readDiskReadme(store, id)
      if (!text) return ''
      try {
        writeEditorContent(db, '/plugins', id, text)
      } catch (error) {
        store.warnReadme(error)
      }
      return text
    } catch (error) {
      store.invalidateContentDb(sqlitePath)
      store.warnReadme(error)
    }
  }
  return readDiskReadme(store, id)
}

export async function writeReadmeOp(
  store: PluginStoreInternals,
  id: string,
  markdown: string,
  options?: CollectionUpdateOptions,
) {
  if (rbacEnforced()) {
    await store.requireBuiltinManagerAsync(id)
    await store.assertNotTakenByOtherWorkspaceAsync(id)
    if (!(await store.viewerCanManageSourceAsync(id))) {
      throw new Error('只有插件作者、编辑者或超级管理员可以修改插件介绍')
    }
  }
  const text = String(markdown ?? '')
  if (options?.persistContent !== false) {
    const driver = store.contentSqlDriver?.()
    if (driver) {
      await writeEditorContentAsync(driver, '/plugins', id, text)
    } else {
      const sqlitePath = store.contentSqlitePath()
      await mkdir(dirname(sqlitePath), { recursive: true })
      try {
        const db = await store.openContentDb(sqlitePath)
        writeEditorContent(db, '/plugins', id, text)
      } catch (error) {
        store.invalidateContentDb(sqlitePath)
        throw error
      }
    }
  }
  const sandbox = store.sandboxPath(id)
  if (await pathExists(join(sandbox, 'manifest.json'))) {
    try {
      await writeFile(join(sandbox, README_FILE), text)
    } catch (error) {
      store.warnReadme(error)
    }
    await store.versionStore
      .captureSourceSnapshot(id, sandbox, { actorId: currentAccountId() || undefined, note: 'readme' })
      .catch(() => null)
  }
  store.invalidateList()
}

/** 在 .plugin-dev/<id>/ 开沙箱，不写入已安装目录。线上任何空间成员都能开。 */
export async function initSandboxOp(store: PluginStoreInternals, input: PluginCreateInput) {
  const id = String(input.id ?? '').trim()
  if (rbacEnforced()) {
    if (input.builtin === true || store.isBuiltin(id)) {
      if (!(await store.viewerIsSuperAdminAsync())) throw new Error('只有超级管理员可以更改内置插件')
    } else {
      await store.requireWorkspaceMemberAsync()
      await store.assertNotTakenByOtherWorkspaceAsync(id)
      if (!(await store.viewerCanManageSourceAsync(id))) {
        throw new Error('只有插件作者、编辑者或超级管理员可以修改该插件源码')
      }
    }
  }
  const name = String(input.name ?? '').trim()
  if (!isSafeId(id)) throw new Error(`invalid plugin id: ${id}`)
  if (!name) throw new Error('plugin name required')
  const dest = store.sandboxPath(id)
  const hostJs = String(input.hostJs ?? '').trim()
  const isBuiltinTarget = input.builtin === true || store.isBuiltin(id)
  if (hostJs && !hostPluginCodeAllowed() && !isBuiltinTarget) {
    throw new Error(CLOUD_HOST_PLUGIN_ERROR)
  }
  const webSrc = input.webJs != null ? String(input.webJs).trim() : ''
  const extraFiles = input.files ? Object.entries(input.files) : []
  if (extraFiles.length > MAX_SANDBOX_BATCH_FILES) {
    throw new Error(`单次最多写入 ${MAX_SANDBOX_BATCH_FILES} 个沙箱文件`)
  }
  const resolvedExtras: Array<{ rel: string; full: string; text: string }> = []
  for (const [relPath, content] of extraFiles) {
    const text = String(content ?? '')
    if (Buffer.byteLength(text, 'utf8') > MAX_SANDBOX_FILE_BYTES) {
      throw new Error(`沙箱文件过大（上限 ${MAX_SANDBOX_FILE_BYTES} 字节）：${relPath}`)
    }
    const safe = await resolveSafeSandboxFileAsync(dest, relPath, {
      allowHostWrite: hostPluginCodeAllowed() || isBuiltinTarget,
      isWrite: true,
    })
    if (safe.rel.toLowerCase() === 'manifest.json') {
      throw new Error('请通过 sandbox 参数配置插件元数据，禁止在 files 中直接覆盖 manifest.json')
    }
    validateJsonIfNeeded(safe.rel, text)
    resolvedExtras.push({ ...safe, text })
  }
  await mkdir(dest, { recursive: true })
  const existing = (await pathExists(join(dest, 'manifest.json'))) ? await readManifest(dest).catch(() => undefined) : undefined
  const manifest = buildStoreManifest(input, existing)
  await writeFile(join(dest, 'manifest.json'), `${JSON.stringify(manifest, null, 2)}\n`)
  if (hostJs) {
    await mkdir(join(dest, 'host'), { recursive: true })
    await writeFile(join(dest, 'host/index.ts'), hostJs.endsWith('\n') ? hostJs : `${hostJs}\n`)
  }
  if (webSrc) {
    await mkdir(join(dest, 'web'), { recursive: true })
    await writeFile(join(dest, 'web/index.tsx'), webSrc.endsWith('\n') ? webSrc : `${webSrc}\n`)
  }
  for (const item of resolvedExtras) {
    await mkdir(dirname(item.full), { recursive: true })
    await writeFile(item.full, item.text)
  }
  await ensureSandboxPackageJson(dest, id)
  await ensureReadme(dest, manifest.name, manifest.blurb)
  const sourceSnap = await store.versionStore
    .captureSourceSnapshot(id, dest, { actorId: currentAccountId() || undefined, note: 'sandbox' })
    .catch(() => null)
  store.invalidateList()
  return {
    id,
    sandboxPath: dest,
    ...(sourceSnap ? { sourceHash: sourceSnap.entry.sourceHash, sourceLabel: sourceSnap.entry.label } : {}),
  }
}

/** 列出插件沙箱 .plugin-dev/<id>/ 内的所有源码文件（跳过 node_modules / .git）。 */
export async function listSandboxFilesOp(
  store: PluginStoreInternals,
  id: string,
): Promise<{ id: string; sandboxPath: string; files: Array<{ path: string; bytes: number }> }> {
  const cleanId = String(id ?? '').trim()
  if (!isSafeId(cleanId)) throw new Error(`invalid plugin id: ${cleanId}`)
  if (rbacEnforced()) {
    await store.requireWorkspaceMemberAsync()
    await store.assertNotTakenByOtherWorkspaceAsync(cleanId)
  }
  const sandbox = store.sandboxPath(cleanId)
  if (!(await pathExists(sandbox))) throw new Error(`sandbox not found: ${sandbox}`)
  const files: Array<{ path: string; bytes: number }> = []
  const walk = async (dir: string, prefix: string) => {
    const entries = await readdir(dir, { withFileTypes: true })
    for (const entry of entries.sort((a, b) => a.name.localeCompare(b.name))) {
      if (FORBIDDEN_SANDBOX_DIRS.has(entry.name)) continue
      const rel = prefix ? `${prefix}/${entry.name}` : entry.name
      const full = join(dir, entry.name)
      if (entry.isDirectory()) {
        await walk(full, rel)
      } else if (entry.isFile()) {
        const info = await stat(full)
        files.push({ path: rel, bytes: info.size })
      }
    }
  }
  await walk(sandbox, '')
  return { id: cleanId, sandboxPath: sandbox, files }
}

/** 读取插件沙箱 .plugin-dev/<id>/ 内指定相对路径文件。 */
export async function readSandboxFileOp(
  store: PluginStoreInternals,
  id: string,
  file: string,
): Promise<{ id: string; file: string; content: string; bytes: number }> {
  const cleanId = String(id ?? '').trim()
  if (!isSafeId(cleanId)) throw new Error(`invalid plugin id: ${cleanId}`)
  if (rbacEnforced()) {
    await store.requireWorkspaceMemberAsync()
    await store.assertNotTakenByOtherWorkspaceAsync(cleanId)
  }
  const sandbox = store.sandboxPath(cleanId)
  if (!(await pathExists(sandbox))) throw new Error(`sandbox not found: ${sandbox}`)
  const { rel, full } = await resolveSafeSandboxFileAsync(sandbox, file, { allowHostWrite: true, isWrite: false })
  let info
  try {
    info = await stat(full)
  } catch (error) {
    if (isNotFound(error)) throw new Error(`sandbox file not found: ${rel}`)
    throw error
  }
  if (!info.isFile()) throw new Error(`not a file: ${rel}`)
  if (info.size > MAX_SANDBOX_FILE_BYTES) {
    throw new Error(`沙箱文件过大（上限 ${MAX_SANDBOX_FILE_BYTES} 字节）：${rel}`)
  }
  const content = await readFile(full, 'utf8')
  return { id: cleanId, file: rel, content, bytes: info.size }
}

/** 在插件沙箱 .plugin-dev/<id>/ 内写入、覆盖或删除指定相对路径文件（云端禁止写入 host/）。 */
export async function writeSandboxFileOp(
  store: PluginStoreInternals,
  id: string,
  file: string,
  opts: { content?: string; delete?: boolean },
): Promise<{ id: string; file: string; bytes: number; deleted?: boolean; sourceHash?: string; sourceLabel?: string }> {
  const cleanId = String(id ?? '').trim()
  if (!isSafeId(cleanId)) throw new Error(`invalid plugin id: ${cleanId}`)
  if (rbacEnforced()) {
    await store.requireBuiltinManagerAsync(cleanId)
    await store.assertNotTakenByOtherWorkspaceAsync(cleanId)
    if (!(await store.viewerCanManageSourceAsync(cleanId))) {
      throw new Error('只有插件作者、编辑者或超级管理员可以修改该插件源码')
    }
  }
  const sandbox = store.sandboxPath(cleanId)
  if (!(await pathExists(sandbox))) throw new Error(`sandbox not found: ${sandbox}`)
  const existing = (await pathExists(join(sandbox, 'manifest.json')))
    ? await readManifest(sandbox).catch(() => undefined)
    : undefined
  const isBuiltinTarget = existing?.builtin === true || store.isBuiltin(cleanId)
  const { rel, full } = await resolveSafeSandboxFileAsync(sandbox, file, {
    allowHostWrite: hostPluginCodeAllowed() || isBuiltinTarget,
    isWrite: true,
  })
  if (opts.delete === true) {
    if (rel.toLowerCase() === 'manifest.json') throw new Error('不能删除 manifest.json')
    await rm(full, { force: true })
    await store.versionStore
      .captureSourceSnapshot(cleanId, sandbox, { actorId: currentAccountId() || undefined, note: `delete:${rel}` })
      .catch(() => null)
    store.invalidateList()
    return { id: cleanId, file: rel, bytes: 0, deleted: true }
  }
  if (typeof opts.content !== 'string') {
    throw new Error('写入沙箱文件需要传字符串 content（或传 delete: true 删除）')
  }
  const bytes = Buffer.byteLength(opts.content, 'utf8')
  if (bytes > MAX_SANDBOX_FILE_BYTES) {
    throw new Error(`沙箱文件过大（上限 ${MAX_SANDBOX_FILE_BYTES} 字节）：${rel}`)
  }
  validateJsonIfNeeded(rel, opts.content, {
    pluginId: cleanId,
    allowBuiltinMutation: !rbacEnforced() || (await store.viewerIsSuperAdminAsync()),
  })
  await mkdir(dirname(full), { recursive: true })
  await writeFile(full, opts.content)
  const sourceSnap = await store.versionStore
    .captureSourceSnapshot(cleanId, sandbox, { actorId: currentAccountId() || undefined, note: `edit:${rel}` })
    .catch(() => null)
  store.invalidateList()
  return {
    id: cleanId,
    file: rel,
    bytes,
    ...(sourceSnap ? { sourceHash: sourceSnap.entry.sourceHash, sourceLabel: sourceSnap.entry.label } : {}),
  }
}

export async function listSandboxesOp(store: PluginStoreInternals): Promise<SandboxSummary[]> {
  const canReadDrafts = await store.canSeeSandboxesAsync()
  const names = (await pathExists(store.sandboxDir)) ? await readdir(store.sandboxDir) : []
  const items: SandboxSummary[] = []
  for (const name of names.sort()) {
    const dir = join(store.sandboxDir, name)
    try {
      if (!(await isDirectory(dir))) continue
      if (!(await pathExists(join(dir, 'manifest.json')))) continue
      const manifest = await readManifest(dir)
      if (!manifest.builtin && !canReadDrafts) continue
      const [stats, hostEntry, webEntry] = await Promise.all([
        pluginDirStats(dir),
        findEntryAsync(dir, HOST_ENTRIES),
        findEntryAsync(dir, WEB_ENTRIES),
      ])
      items.push({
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
      })
    } catch (error) {
      if (isNotFound(error)) continue
      throw error
    }
  }
  return items
}
