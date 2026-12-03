import { unlink } from 'node:fs/promises'
import { basename, dirname, join } from 'node:path'
import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs'
import { assetNamesFromHtml, assetNamesFromMarkdown, collectAssetNames } from '@biu/type-file-system/asset-ref'
import { collectBlockDataAssetNames, extractDocAssets, isEditorDoc } from '@biu/type-file-system/editor-doc'
import { listCasAssetFiles, listDocAssetFiles } from './adopt-cas-assets.ts'
import { isHashedAssetName } from './asset-cas.ts'
import { hasEditorContent } from './editor-content.ts'
import { tableColumnNames, tableNames } from './biu-schema.ts'
import type { BlobStorePort } from './ports.ts'
import { unwrapSqliteHandle } from './sqlite-pool.ts'

type DatabaseSync = import('node:sqlite').DatabaseSync

const ensuredCandidatesDbs = new WeakSet<DatabaseSync>()
const BLOCK_ASSET_KEY_RE = /"(?:file|dataFile|src|href|bgm|poster|cover|url|audio|video|image|script|tracks)"/

function mayContainAssetUrl(text: string): boolean {
  return text.includes('assets/') || text.includes('/api/')
}

export const ASSET_GC_GRACE_MS = 24 * 60 * 60 * 1000
export const ASSET_GC_CANDIDATE_MS = 30 * 24 * 60 * 60 * 1000
const ASSET_GC_FUSE_RATIO = 0.2
const ASSET_GC_FUSE_MIN = 8
export const ASSET_GC_INTERVAL_MS = 6 * 60 * 60 * 1000

export function parseFrontmatterBody(text: string) {
  const normalized = text.replace(/^\uFEFF/, '').replace(/\r\n/g, '\n')
  if (!normalized.startsWith('---\n')) return normalized
  const end = normalized.indexOf('\n---', 3)
  if (end < 0) return normalized
  return normalized.slice(end + 4).replace(/^[^\n]*\n?/, '').trim()
}

function addPrecise(live: Set<string>, markdown: string) {
  for (const name of assetNamesFromMarkdown(markdown)) live.add(name)
}

function scanSkillFiles(dataDir: string | undefined, live: Set<string>) {
  const root = dataDir ? join(dataDir, 'skill') : ''
  if (!root || !existsSync(root)) return
  for (const name of readdirSync(root)) {
    if (!name.endsWith('.md')) continue
    const path = join(root, name)
    if (!statSync(path).isFile()) continue
    addPrecise(live, parseFrontmatterBody(readFileSync(path, 'utf8')))
  }
}

function scanPluginReadmes(workspace: string | undefined, live: Set<string>) {
  if (!workspace) return
  for (const tree of ['.plugin-dev', '.plugin']) {
    const root = join(workspace, tree)
    if (!existsSync(root) || !statSync(root).isDirectory()) continue
    for (const id of readdirSync(root)) {
      const readme = join(root, id, 'README.md')
      if (!existsSync(readme) || !statSync(readme).isFile()) continue
      addPrecise(live, readFileSync(readme, 'utf8'))
    }
  }
}

function scanBodies(db: DatabaseSync, live: Set<string>) {
  const tables = new Set(tableNames(db))
  if (tables.has('content_refs')) {
    for (const row of db.prepare('SELECT name FROM content_refs').iterate() as Iterable<{ name: string }>) {
      live.add(row.name)
    }
  }
  if (hasEditorContent(db)) {
    const cols = tableColumnNames(db, 'editor_content')
    if (cols.includes('doc_json')) {
      for (const row of db
        .prepare(`SELECT body, doc_json FROM editor_content WHERE length(body) > 0 OR length(doc_json) > 0`)
        .iterate() as Iterable<{ body?: string; doc_json?: string }>) {
        if (row.body && mayContainAssetUrl(row.body)) addPrecise(live, row.body)
        if (row.doc_json && (mayContainAssetUrl(row.doc_json) || row.doc_json.includes('"editorBlock"'))) {
          try {
            const parsed = JSON.parse(row.doc_json) as unknown
            if (isEditorDoc(parsed)) {
              for (const name of extractDocAssets(parsed).contentAssets) live.add(name)
            }
          } catch {
            /* ignore */
          }
        }
      }
    } else {
      for (const row of db
        .prepare(`SELECT body FROM editor_content WHERE length(body) > 0`)
        .iterate() as Iterable<{ body?: string }>) {
        if (row.body && mayContainAssetUrl(row.body)) addPrecise(live, row.body)
      }
    }
  }
  if (tables.has('editor_blocks')) {
    for (const row of db
      .prepare(
        `SELECT kind, plugin, attrs_json, content_json FROM editor_blocks
         WHERE attrs_json NOT IN ('', '{}') OR content_json NOT IN ('', '[]')`,
      )
      .iterate() as Iterable<{ kind?: string; plugin?: string; attrs_json?: string; content_json?: string }>) {
      if (
        row.attrs_json &&
        row.attrs_json !== '{}' &&
        (Boolean(row.kind) || Boolean(row.plugin) || mayContainAssetUrl(row.attrs_json) || BLOCK_ASSET_KEY_RE.test(row.attrs_json))
      ) {
        try {
          const attrs = JSON.parse(row.attrs_json) as Record<string, unknown>
          for (const name of collectBlockDataAssetNames(row.kind ?? '', row.plugin ?? '', attrs.data ?? attrs)) {
            live.add(name)
          }
        } catch {
          /* ignore */
        }
      }
      if (row.content_json && mayContainAssetUrl(row.content_json)) {
        for (const name of collectAssetNames(row.content_json)) live.add(name)
      }
    }
  }
  if (tables.has('page_revisions')) {
    const revCols = tableColumnNames(db, 'page_revisions')
    const sql = revCols.includes('doc_json')
      ? `SELECT body, doc_json FROM page_revisions WHERE length(body) > 0 OR length(doc_json) > 0`
      : `SELECT body FROM page_revisions WHERE length(body) > 0`
    for (const row of db.prepare(sql).iterate() as Iterable<{ body?: string; doc_json?: string }>) {
      if (row.body && mayContainAssetUrl(row.body)) addPrecise(live, row.body)
      if (row.doc_json && (mayContainAssetUrl(row.doc_json) || row.doc_json.includes('"editorBlock"'))) {
        try {
          const parsed = JSON.parse(row.doc_json) as unknown
          if (isEditorDoc(parsed)) {
            for (const name of extractDocAssets(parsed).contentAssets) live.add(name)
          }
        } catch {
          /* ignore */
        }
      }
    }
  }
  if (tables.has('record_banners')) {
    for (const row of db
      .prepare(`SELECT html FROM record_banners WHERE length(html) > 0`)
      .iterate() as Iterable<{ html?: string }>) {
      if (row.html && mayContainAssetUrl(row.html)) {
        for (const name of assetNamesFromHtml(row.html)) live.add(name)
      }
    }
  }
  if (tables.has('block_refs')) {
    for (const row of db.prepare('SELECT name FROM block_refs').iterate() as Iterable<{ name: string }>) {
      live.add(row.name)
    }
  }
  if (tables.has('attachments')) {
    for (const row of db.prepare(`SELECT name FROM attachments WHERE kind = 'core'`).iterate() as Iterable<{ name: string }>) {
      live.add(row.name)
    }
  }
  if (tables.has('record_views')) {
    for (const row of db
      .prepare(
        `SELECT views_json, prop_views_json FROM record_views
         WHERE views_json NOT IN ('', '[]') OR prop_views_json NOT IN ('', '[]')`,
      )
      .iterate() as Iterable<{ views_json?: string; prop_views_json?: string }>) {
      for (const name of collectAssetNames({ views: row.views_json, propViews: row.prop_views_json })) live.add(name)
    }
  }
}

export function liveAssetNames(db: DatabaseSync, opts?: { dataDir?: string; workspace?: string }) {
  const live = new Set<string>()
  scanBodies(db, live)
  scanSkillFiles(opts?.dataDir, live)
  scanPluginReadmes(opts?.workspace, live)
  return live
}

function ensureCandidates(db: DatabaseSync) {
  const raw = unwrapSqliteHandle(db)
  if (ensuredCandidatesDbs.has(db) || (raw !== db && ensuredCandidatesDbs.has(raw))) return
  db.exec(`
    CREATE TABLE IF NOT EXISTS gc_candidates (
      name TEXT PRIMARY KEY,
      first_seen INTEGER NOT NULL,
      last_seen INTEGER NOT NULL
    )
  `)
  ensuredCandidatesDbs.add(db)
  if (raw !== db) ensuredCandidatesDbs.add(raw)
}

export function listGcCandidates(db: DatabaseSync) {
  ensureCandidates(db)
  return db.prepare('SELECT name, first_seen, last_seen FROM gc_candidates ORDER BY first_seen').all() as Array<{
    name: string
    first_seen: number
    last_seen: number
  }>
}

export interface GcAssetsOptions {
  db: DatabaseSync
  assetsDir?: string
  /** Optional BlobStorePort (e.g. S3/object storage) used instead of local filesystem scanning/deletion. */
  blob?: BlobStorePort
  /** Optional rootDir override forwarded to `blob.list/head/delete`. */
  blobRootDir?: string
  dataDir?: string
  workspace?: string
  graceMs?: number
  now?: number
  candidateMs?: number
  fuseRatio?: number
  fuseMin?: number
}

type ListedFile = {
  name: string
  path: string
  mtimeMs: number
  graceMs: number
  blobKey?: string
}

type GcPlan = {
  live: Set<string>
  files: ListedFile[]
  pending: ListedFile[]
  doomed: ListedFile[]
  toDrop: string[]
  toUpsert: Array<{ name: string; firstSeen: number }>
  fused: boolean
}

function loadExistingCandidates(db: DatabaseSync): Map<string, number> {
  ensureCandidates(db)
  const existingCandidates = new Map<string, number>()
  for (const row of db.prepare('SELECT name, first_seen FROM gc_candidates').all() as Array<{
    name: string
    first_seen: number
  }>) {
    existingCandidates.set(row.name, Number(row.first_seen))
  }
  return existingCandidates
}

function listLocalAssetFiles(assetsDir: string | undefined, graceMs: number): ListedFile[] {
  if (!assetsDir) return []
  return [
    ...listCasAssetFiles(join(assetsDir, 'hash')).map((file) => ({ ...file, graceMs: 0 })),
    ...listDocAssetFiles(join(assetsDir, 'name')).map((file) => ({ ...file, graceMs })),
  ]
}

async function listBlobAssetFiles(
  blob: BlobStorePort,
  opts: {
    rootDir?: string
    graceMs: number
    now: number
    live: Set<string>
    existingCandidates: Map<string, number>
  },
): Promise<ListedFile[]> {
  const blobOpts = opts.rootDir ? { rootDir: opts.rootDir } : undefined
  const keys = await blob.list('', blobOpts)
  const files: ListedFile[] = []
  for (const rawKey of keys) {
    const key = String(rawKey ?? '').replace(/\\/g, '/').replace(/^\/+/, '')
    if (!key || key.endsWith('/')) continue
    const name = basename(key)
    if (!name || name === '.gitkeep' || name.includes('.biu-tmp-')) continue
    if (isHashedAssetName(name)) {
      files.push({
        name,
        path: key,
        mtimeMs: 0,
        graceMs: 0,
        blobKey: key,
      })
      continue
    }
    let mtimeMs = opts.now
    if (!opts.live.has(name) && !opts.existingCandidates.has(name)) {
      try {
        const meta = await blob.head(key, blobOpts)
        if (meta?.updatedAt !== undefined && Number.isFinite(meta.updatedAt) && meta.updatedAt > 0) {
          mtimeMs = meta.updatedAt
        }
      } catch {
        /* keep conservative default mtimeMs = now */
      }
    }
    files.push({
      name,
      path: key,
      mtimeMs,
      graceMs: opts.graceMs,
      blobKey: key,
    })
  }
  return files
}

function buildGcPlanFromFiles(
  files: ListedFile[],
  live: Set<string>,
  existingCandidates: Map<string, number>,
  opts: { now: number; candidateMs: number; fuseRatio: number; fuseMin: number },
): GcPlan {
  const pending: ListedFile[] = []
  const doomed: ListedFile[] = []
  const toDrop: string[] = []
  const toUpsert: Array<{ name: string; firstSeen: number }> = []
  for (const file of files) {
    if (live.has(file.name)) {
      if (existingCandidates.has(file.name)) toDrop.push(file.name)
      continue
    }
    const existingFirst = existingCandidates.get(file.name)
    const first = existingFirst || Math.max(opts.now, file.mtimeMs + file.graceMs)
    if (first > opts.now) continue
    toUpsert.push({ name: file.name, firstSeen: first })
    if (opts.now - first < opts.candidateMs) {
      pending.push({ ...file, mtimeMs: first })
      continue
    }
    doomed.push(file)
  }
  const fused = doomed.length > 0 && files.length >= opts.fuseMin && doomed.length / files.length > opts.fuseRatio
  return { live, files, pending, doomed, toDrop, toUpsert, fused }
}

function planGc(opts: GcAssetsOptions): GcPlan {
  const graceMs = opts.graceMs ?? ASSET_GC_GRACE_MS
  const candidateMs = opts.candidateMs ?? ASSET_GC_CANDIDATE_MS
  const fuseRatio = opts.fuseRatio ?? ASSET_GC_FUSE_RATIO
  const fuseMin = opts.fuseMin ?? ASSET_GC_FUSE_MIN
  const now = opts.now ?? Date.now()
  const live = liveAssetNames(opts.db, { dataDir: opts.dataDir, workspace: opts.workspace })
  const existingCandidates = loadExistingCandidates(opts.db)
  const files = listLocalAssetFiles(opts.assetsDir, graceMs)
  return buildGcPlanFromFiles(files, live, existingCandidates, { now, candidateMs, fuseRatio, fuseMin })
}

async function planGcAsync(opts: GcAssetsOptions): Promise<GcPlan> {
  const graceMs = opts.graceMs ?? ASSET_GC_GRACE_MS
  const candidateMs = opts.candidateMs ?? ASSET_GC_CANDIDATE_MS
  const fuseRatio = opts.fuseRatio ?? ASSET_GC_FUSE_RATIO
  const fuseMin = opts.fuseMin ?? ASSET_GC_FUSE_MIN
  const now = opts.now ?? Date.now()
  const live = liveAssetNames(opts.db, { dataDir: opts.dataDir, workspace: opts.workspace })
  const existingCandidates = loadExistingCandidates(opts.db)
  const files = opts.blob
    ? await listBlobAssetFiles(opts.blob, {
        rootDir: opts.blobRootDir ?? opts.assetsDir,
        graceMs,
        now,
        live,
        existingCandidates,
      })
    : listLocalAssetFiles(opts.assetsDir, graceMs)
  return buildGcPlanFromFiles(files, live, existingCandidates, { now, candidateMs, fuseRatio, fuseMin })
}

export function previewGcCasAssets(opts: GcAssetsOptions) {
  const plan = planGc(opts)
  return {
    live: [...plan.live].sort(),
    pending: plan.pending.map((file) => file.name).sort(),
    doomed: plan.doomed.map((file) => file.name).sort(),
    fused: plan.fused,
    files: plan.files.length,
  }
}

export async function previewGcCasAssetsAsync(opts: GcAssetsOptions) {
  const plan = await planGcAsync(opts)
  return {
    live: [...plan.live].sort(),
    pending: plan.pending.map((file) => file.name).sort(),
    doomed: plan.doomed.map((file) => file.name).sort(),
    fused: plan.fused,
    files: plan.files.length,
  }
}

export async function gcCasAssetsAsync(opts: GcAssetsOptions) {
  const now = opts.now ?? Date.now()
  const plan = await planGcAsync(opts)
  if (plan.toDrop.length > 0 || plan.toUpsert.length > 0) {
    const drop = opts.db.prepare('DELETE FROM gc_candidates WHERE name = ?')
    const upsert = opts.db.prepare(
      `INSERT INTO gc_candidates(name, first_seen, last_seen) VALUES(?, ?, ?)
       ON CONFLICT(name) DO UPDATE SET last_seen = excluded.last_seen`,
    )
    opts.db.exec('BEGIN IMMEDIATE')
    try {
      for (const name of plan.toDrop) drop.run(name)
      for (const item of plan.toUpsert) upsert.run(item.name, item.firstSeen, now)
      opts.db.exec('COMMIT')
    } catch (error) {
      try {
        opts.db.exec('ROLLBACK')
      } catch {
        /* ignore */
      }
      throw error
    }
  }
  if (plan.fused) {
    console.warn(
      `[asset-gc] fuse: skip deleting ${plan.doomed.length}/${plan.files.length} files (${plan.doomed.map((file) => file.name).join(', ')})`,
    )
    return { deleted: [] as string[], fused: true, pending: plan.pending.map((file) => file.name) }
  }
  const deleted: string[] = []
  const blobOpts = (opts.blobRootDir ?? opts.assetsDir) ? { rootDir: opts.blobRootDir ?? opts.assetsDir } : undefined
  for (const file of plan.doomed) {
    try {
      if (opts.blob && file.blobKey !== undefined) {
        const removed = await opts.blob.delete(file.blobKey, blobOpts)
        if (removed) {
          deleted.push(file.name)
          console.info(`[asset-gc] deleted ${file.name} blobKey=${file.blobKey}`)
        }
      } else {
        await unlink(file.path)
        deleted.push(file.name)
        console.info(`[asset-gc] deleted ${file.name} path=${file.path}`)
      }
    } catch {
      /* gone */
    }
  }
  if (deleted.length > 0) {
    const drop = opts.db.prepare('DELETE FROM gc_candidates WHERE name = ?')
    opts.db.exec('BEGIN IMMEDIATE')
    try {
      for (const name of deleted) drop.run(name)
      opts.db.exec('COMMIT')
    } catch (error) {
      try {
        opts.db.exec('ROLLBACK')
      } catch {
        /* ignore */
      }
      throw error
    }
  }
  return { deleted, fused: false, pending: plan.pending.map((file) => file.name) }
}

export async function gcCasAssets(opts: GcAssetsOptions) {
  return gcCasAssetsAsync(opts)
}

export function workspaceFromSqlite(path: string) {
  if (!path || path === ':memory:') return { dataDir: undefined, workspace: undefined }
  const dataDir = dirname(path)
  return { dataDir, workspace: dirname(dataDir) }
}
