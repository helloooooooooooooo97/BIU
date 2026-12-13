import type {
  CollectionListPageQuery,
  CollectionListPageResult,
  CollectionSpec,
  DbRecord,
} from '@biu/type-file-system'
import { currentRequestWorkspaceId } from '@biu/host-runtime/data-paths'
import type { SqlDriverPort } from '@biu/host-runtime/ports'
import {
  caseInsensitiveOrderSql,
  createSqlParams,
  queryNativeOrFallback,
  queryOneNativeOrFallback,
} from '@biu/host-storage/sql-portable'
import {
  commentToRecord,
  normalizeCommentAnchor,
  normalizeCommentStatus,
  type CommentsStore,
} from './comments-store.ts'

type DatabaseSync = import('node:sqlite').DatabaseSync
type SQLInputValue = import('node:sqlite').SQLInputValue

type SqlCommentRow = {
  id: string
  title: string
  body: string
  target_path: string
  thread_id: string
  parent_id: string
  status: string
  anchor_json: string
  author: string
  workspace_id?: string
  created_at: number
  updated_at: number
}

export const COMMENTS_COLLECTION_PATH = '/comments'

function summarizeBody(body: string) {
  const line = body.replace(/\s+/g, ' ').trim()
  return line.length > 60 ? `${line.slice(0, 60)}…` : line || '批注'
}

function commentRowFromSql(row: SqlCommentRow): DbRecord {
  const workspaceId = String(row.workspace_id ?? '').trim()
  return commentToRecord({
    id: row.id,
    title: row.title || summarizeBody(row.body),
    body: row.body,
    targetPath: row.target_path,
    threadId: row.thread_id || row.parent_id || row.id,
    parentId: row.parent_id,
    status: normalizeCommentStatus(row.status),
    anchor: normalizeCommentAnchor(row.anchor_json),
    author: row.author || '用户',
    ...(workspaceId ? { workspaceId } : {}),
    createdAt: Number(row.created_at) || 0,
    updatedAt: Number(row.updated_at) || 0,
  })
}

function extractCommentsSqlite(store: CommentsStore): DatabaseSync | null {
  const raw =
    typeof store.sqliteForWorkspace === 'function'
      ? store.sqliteForWorkspace()
      : (store as unknown as { db?: unknown }).db
  if (
    raw &&
    typeof raw === 'object' &&
    typeof (raw as DatabaseSync).prepare === 'function' &&
    typeof (raw as DatabaseSync).exec === 'function'
  ) {
    return raw as DatabaseSync
  }
  return null
}

/** `/comments` 集合的 SQL 下推分页查询：在 `editor_comments` 索引层完成过滤、排序与分页。 */
export function queryCommentsListPage(
  db: DatabaseSync,
  query: CollectionListPageQuery,
): CollectionListPageResult | null {
  if (query.tagId) return null

  const where: string[] = []
  const params: SQLInputValue[] = []

  const ws = currentRequestWorkspaceId().trim()
  if (ws) {
    where.push('c.workspace_id = ?')
    params.push(ws)
  }

  const hasMeta = Boolean(
    db.prepare(`SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'record_meta' LIMIT 1`).get(),
  )
  if (query.trash) {
    if (!hasMeta) return { rows: [], total: 0 }
    where.push(
      `EXISTS (SELECT 1 FROM record_meta rm WHERE rm.collection = '/comments' AND rm.record_id = c.id AND rm.deleted_at IS NOT NULL AND rm.deleted_at > 0)`,
    )
  } else if (hasMeta) {
    const anyDeleted = db
      .prepare(`SELECT 1 FROM record_meta WHERE collection = '/comments' AND deleted_at IS NOT NULL AND deleted_at > 0 LIMIT 1`)
      .get()
    if (anyDeleted) {
      where.push(
        `NOT EXISTS (SELECT 1 FROM record_meta rm WHERE rm.collection = '/comments' AND rm.record_id = c.id AND rm.deleted_at IS NOT NULL AND rm.deleted_at > 0)`,
      )
    }
  }

  if (query.ids?.length) {
    if (query.ids.length <= 250) {
      where.push(`c.id IN (${query.ids.map(() => '?').join(', ')})`)
      params.push(...query.ids)
    } else {
      where.push(`c.id IN (SELECT value FROM json_each(?))`)
      params.push(JSON.stringify(query.ids))
    }
  }

  const q = String(query.q ?? '').trim().toLowerCase()
  if (q) {
    const pat = `%${q.replace(/\\/g, '\\\\').replace(/%/g, '\\%').replace(/_/g, '\\_')}%`
    where.push(
      `(lower(c.id) LIKE ? ESCAPE '\\' OR lower(c.title) LIKE ? ESCAPE '\\' OR lower(c.body) LIKE ? ESCAPE '\\' OR lower(c.author) LIKE ? ESCAPE '\\' OR lower(c.target_path) LIKE ? ESCAPE '\\')`,
    )
    params.push(pat, pat, pat, pat, pat)
  }

  if (query.filter) {
    for (const [key, rawVal] of Object.entries(query.filter)) {
      if (rawVal === undefined || rawVal === '') continue
      if (key === 'tag') continue
      if (key === '$tree' || key === '$treeRoot' || key.startsWith('$')) return null
      if (typeof rawVal !== 'string') return null
      if (key === 'id') {
        where.push('c.id = ?')
        params.push(rawVal)
      } else if (key === 'targetPath') {
        where.push('c.target_path = ?')
        params.push(rawVal)
      } else if (key === 'threadId') {
        where.push('c.thread_id = ?')
        params.push(rawVal)
      } else if (key === 'parentId') {
        where.push('c.parent_id = ?')
        params.push(rawVal)
      } else if (key === 'status') {
        where.push('c.status = ?')
        params.push(rawVal)
      } else if (key === 'author') {
        where.push('c.author = ?')
        params.push(rawVal)
      } else if (key === 'title') {
        where.push('c.title = ?')
        params.push(rawVal)
      } else {
        return null
      }
    }
  }

  const specs = query.sorts?.length ? query.sorts : [{ field: query.sortField, dir: query.sortDir }]
  const orderTerms: string[] = []
  for (const spec of specs) {
    const dir = spec.dir === 'desc' ? 'DESC' : 'ASC'
    const field = spec.field.trim() || 'createdAt'
    if (field === 'createdAt') orderTerms.push(`c.created_at ${dir}`)
    else if (field === 'updatedAt') orderTerms.push(`c.updated_at ${dir}`)
    else if (field === 'title') orderTerms.push(`c.title COLLATE NOCASE ${dir}`)
    else if (field === 'targetPath') orderTerms.push(`c.target_path ${dir}`)
    else if (field === 'status') orderTerms.push(`c.status ${dir}`)
    else if (field === 'author') orderTerms.push(`c.author COLLATE NOCASE ${dir}`)
    else if (field === 'threadId') orderTerms.push(`c.thread_id ${dir}`)
    else if (field === 'id') orderTerms.push(`c.id ${dir}`)
    else return null
  }
  const tieDir = specs[0]?.dir === 'desc' ? 'DESC' : 'ASC'
  orderTerms.push(`c.id ${tieDir}`)

  const whereSql = where.length ? `WHERE ${where.join(' AND ')}` : ''
  const countRow = db
    .prepare(`SELECT COUNT(*) AS total FROM editor_comments c ${whereSql}`)
    .get(...params) as { total?: number } | undefined
  const total = Number(countRow?.total ?? 0)
  if (total === 0 || query.offset >= total) return { rows: [], total }

  const sqlRows = db
    .prepare(
      `SELECT c.id, c.title, c.body, c.target_path, c.thread_id, c.parent_id, c.status, c.anchor_json, c.author, c.workspace_id, c.created_at, c.updated_at
       FROM editor_comments c
       ${whereSql}
       ORDER BY ${orderTerms.join(', ')}
       LIMIT ? OFFSET ?`,
    )
    .all(...params, query.limit, query.offset) as SqlCommentRow[]

  return { rows: sqlRows.map(commentRowFromSql), total }
}

/** Native async SQLite + PostgreSQL pushdown pagination for `/comments` (zero `sqlite_master`, `json_each`, or `COLLATE NOCASE`). */
export async function queryCommentsListPageAsync(
  driver: SqlDriverPort,
  query: CollectionListPageQuery,
): Promise<CollectionListPageResult | null> {
  if (query.tagId) return null

  const p = createSqlParams(driver.dialect)
  const where: string[] = []

  const ws = currentRequestWorkspaceId().trim()
  if (ws) {
    where.push(`c.workspace_id = ${p.add(ws)}`)
  }

  let hasMeta = false
  let anyDeleted = false
  try {
    const delRow = await queryOneNativeOrFallback(
      driver,
      `SELECT 1 FROM record_meta WHERE collection = '/comments' AND deleted_at IS NOT NULL AND deleted_at > 0 LIMIT 1`,
    )
    hasMeta = true
    anyDeleted = Boolean(delRow)
  } catch {
    hasMeta = false
  }
  if (query.trash) {
    if (!hasMeta) return { rows: [], total: 0 }
    where.push(
      `EXISTS (SELECT 1 FROM record_meta rm WHERE rm.collection = '/comments' AND rm.record_id = c.id AND rm.deleted_at IS NOT NULL AND rm.deleted_at > 0)`,
    )
  } else if (hasMeta && anyDeleted) {
    where.push(
      `NOT EXISTS (SELECT 1 FROM record_meta rm WHERE rm.collection = '/comments' AND rm.record_id = c.id AND rm.deleted_at IS NOT NULL AND rm.deleted_at > 0)`,
    )
  }

  if (query.ids?.length) {
    where.push(`c.id ${p.inList(query.ids)}`)
  }

  const q = String(query.q ?? '').trim().toLowerCase()
  if (q) {
    const pat = `%${q.replace(/\\/g, '\\\\').replace(/%/g, '\\%').replace(/_/g, '\\_')}%`
    const p1 = p.add(pat)
    const p2 = p.add(pat)
    const p3 = p.add(pat)
    const p4 = p.add(pat)
    const p5 = p.add(pat)
    where.push(
      `(lower(c.id) LIKE ${p1} ESCAPE '\\' OR lower(c.title) LIKE ${p2} ESCAPE '\\' OR lower(c.body) LIKE ${p3} ESCAPE '\\' OR lower(c.author) LIKE ${p4} ESCAPE '\\' OR lower(c.target_path) LIKE ${p5} ESCAPE '\\')`,
    )
  }

  if (query.filter) {
    for (const [key, rawVal] of Object.entries(query.filter)) {
      if (rawVal === undefined || rawVal === '') continue
      if (key === 'tag') continue
      if (key === '$tree' || key === '$treeRoot' || key.startsWith('$')) return null
      if (typeof rawVal !== 'string') return null
      if (key === 'id') {
        where.push(`c.id = ${p.add(rawVal)}`)
      } else if (key === 'targetPath') {
        where.push(`c.target_path = ${p.add(rawVal)}`)
      } else if (key === 'threadId') {
        where.push(`c.thread_id = ${p.add(rawVal)}`)
      } else if (key === 'parentId') {
        where.push(`c.parent_id = ${p.add(rawVal)}`)
      } else if (key === 'status') {
        where.push(`c.status = ${p.add(rawVal)}`)
      } else if (key === 'author') {
        where.push(`c.author = ${p.add(rawVal)}`)
      } else if (key === 'title') {
        where.push(`c.title = ${p.add(rawVal)}`)
      } else {
        return null
      }
    }
  }

  const specs = query.sorts?.length ? query.sorts : [{ field: query.sortField, dir: query.sortDir }]
  const orderTerms: string[] = []
  for (const spec of specs) {
    const dir: 'ASC' | 'DESC' = spec.dir === 'desc' ? 'DESC' : 'ASC'
    const field = spec.field.trim() || 'createdAt'
    if (field === 'createdAt') orderTerms.push(`c.created_at ${dir}`)
    else if (field === 'updatedAt') orderTerms.push(`c.updated_at ${dir}`)
    else if (field === 'title') orderTerms.push(caseInsensitiveOrderSql(driver.dialect, 'c.title', dir))
    else if (field === 'targetPath') orderTerms.push(`c.target_path ${dir}`)
    else if (field === 'status') orderTerms.push(`c.status ${dir}`)
    else if (field === 'author') orderTerms.push(caseInsensitiveOrderSql(driver.dialect, 'c.author', dir))
    else if (field === 'threadId') orderTerms.push(`c.thread_id ${dir}`)
    else if (field === 'id') orderTerms.push(`c.id ${dir}`)
    else return null
  }
  const tieDir = specs[0]?.dir === 'desc' ? 'DESC' : 'ASC'
  orderTerms.push(`c.id ${tieDir}`)

  const whereSql = where.length ? `WHERE ${where.join(' AND ')}` : ''
  const countRow = await queryOneNativeOrFallback<{ total?: number }>(
    driver,
    `SELECT COUNT(*) AS total FROM editor_comments c ${whereSql}`,
    p.params,
  )
  const total = Number(countRow?.total ?? 0)
  if (total === 0 || query.offset >= total) return { rows: [], total }

  const limitPh = p.add(query.limit)
  const offsetPh = p.add(query.offset)
  const sqlRows = await queryNativeOrFallback<SqlCommentRow>(
    driver,
    `SELECT c.id, c.title, c.body, c.target_path, c.thread_id, c.parent_id, c.status, c.anchor_json, c.author, c.workspace_id, c.created_at, c.updated_at
     FROM editor_comments c
     ${whereSql}
     ORDER BY ${orderTerms.join(', ')}
     LIMIT ${limitPh} OFFSET ${offsetPh}`,
    p.params,
  )

  return { rows: sqlRows.map(commentRowFromSql), total }
}

export function commentsCollection(store: CommentsStore): CollectionSpec {
  const asRecordAsync = async (id: string): Promise<DbRecord | null> => {
    const row = await store.getAsync(id)
    return row ? commentToRecord(row) : null
  }
  return {
    id: 'comments',
    path: COMMENTS_COLLECTION_PATH,
    label: '批注',
    view: {
      moduleId: 'comments',
      route: '/db-comments',
      title: '批注',
      inspector: false,
      sidebar: false,
      icon: 'chat',
      blurb:
        '编辑器文档批注与回复。按 targetPath（如 /pages/xxx）关联记录；threadId 标识同一批注串，parentId 非空表示回复。status=open|resolved。anchor 为 JSON（blockId/quote/prefix/suffix/offset）。',
      order: 19,
    },
    records: { update: true, create: true, delete: true, allocateId: true },
    schema: {
      labelField: 'title',
      columns: ['title', 'targetPath', 'status', 'author', 'updatedAt'],
      fields: {
        title: { type: 'string', label: '摘要' },
        body: { type: 'string', label: '内容', writable: true },
        targetPath: { type: 'string', label: '目标文档', writable: true },
        threadId: { type: 'string', label: '批注串', writable: true },
        parentId: { type: 'string', label: '父批注', writable: true },
        status: { type: 'select', label: '状态', writable: true, enum: ['open', 'resolved'] },
        anchor: { type: 'string', label: '锚点', writable: true },
        author: { type: 'string', label: '作者', writable: true },
      },
    },
    list: async (query) => {
      const target =
        query?.filter && typeof query.filter.targetPath === 'string'
          ? query.filter.targetPath
          : undefined
      return (await store.listAsync(target)).map((row) => commentToRecord(row))
    },
    listPage: async (query) => {
      const driver = store.driverFor()
      if (driver) return queryCommentsListPageAsync(driver, query)
      const db = extractCommentsSqlite(store)
      if (!db) return null
      return queryCommentsListPage(db, query)
    },
    get: async (id) => asRecordAsync(id),
    create: async (rows) => {
      const out: DbRecord[] = []
      for (const fields of rows) {
        const created = await store.createAsync({
          id: typeof fields.id === 'string' ? fields.id : undefined,
          body: String(fields.body ?? fields.title ?? ''),
          targetPath: String(fields.targetPath ?? ''),
          threadId: typeof fields.threadId === 'string' ? fields.threadId : undefined,
          parentId: typeof fields.parentId === 'string' ? fields.parentId : undefined,
          status: fields.status !== undefined ? normalizeCommentStatus(fields.status) : 'open',
          anchor: fields.anchor !== undefined ? normalizeCommentAnchor(fields.anchor) : null,
          author: typeof fields.author === 'string' ? fields.author : undefined,
        })
        out.push(commentToRecord(created))
      }
      return out
    },
    update: async (id, patch) => {
      const updated = await store.updateAsync(id, {
        ...(patch.body !== undefined ? { body: String(patch.body) } : {}),
        ...(patch.status !== undefined ? { status: normalizeCommentStatus(patch.status) } : {}),
        ...(patch.anchor !== undefined ? { anchor: normalizeCommentAnchor(patch.anchor) } : {}),
      })
      return commentToRecord(updated)
    },
    remove: async (query) => {
      const ids = typeof query === 'string' ? [query] : (query?.ids ?? [])
      const removed: string[] = []
      for (const id of ids) {
        if (await store.removeAsync(id)) removed.push(id)
      }
      return removed
    },
  }
}
