import { mkdirSync, readFileSync, renameSync, unlinkSync, writeFileSync } from 'node:fs'
import { mkdir, rename, unlink, writeFile } from 'node:fs/promises'
import { dirname } from 'node:path'
import { allocateRecordId, recordBuiltinValues, type DbRecord } from '@biu/type-file-system'
import { currentTenantScope } from '@biu/host-plugin-loader/data-dir'

export const NOTICE_KINDS = ['approval', 'task', 'session', 'channel', 'system'] as const
export type NoticeKind = (typeof NOTICE_KINDS)[number]

export type NoticeRow = {
  id: string
  title: string
  body: string
  kind: NoticeKind
  read: boolean
  href: string
  sourceKey: string
  accountId?: string
  workspaceId?: string
  /** 详情正文。资产通知是附件卡片数组，不放进摘要 body。 */
  content?: unknown
  createdAt: number
  updatedAt: number
}

export type NoticeInput = {
  title: string
  body?: string
  kind: NoticeKind
  href?: string
  sourceKey: string
  accountId?: string
  workspaceId?: string
  content?: unknown
  /** 已读同来源且标题/摘要/内容未变化时不重复新建未读通知（用于周期性状态提醒，如附件 GC 候选）。 */
  dedupeRead?: boolean
}

const MAX_NOTICES = 80

function asKind(value: unknown): NoticeKind {
  return NOTICE_KINDS.includes(value as NoticeKind) ? (value as NoticeKind) : 'session'
}

export function noticeToRecord(row: NoticeRow): DbRecord {
  return {
    id: row.id,
    title: row.title,
    body: row.body,
    kind: row.kind,
    read: row.read,
    href: row.href,
    sourceKey: row.sourceKey,
    content: row.content ?? '',
    ...recordBuiltinValues({ createdAt: row.createdAt, updatedAt: row.updatedAt }),
  }
}

function parseRow(raw: unknown): NoticeRow | null {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null
  const rec = raw as Record<string, unknown>
  const id = String(rec.id ?? '').trim()
  const title = String(rec.title ?? '').trim()
  const sourceKey = String(rec.sourceKey ?? '').trim()
  if (!id || !title || !sourceKey) return null
  const createdAt = Number(rec.createdAt) || Date.now()
  const accountId = typeof rec.accountId === 'string' ? rec.accountId.trim() : ''
  const workspaceId = typeof rec.workspaceId === 'string' ? rec.workspaceId.trim() : ''
  return {
    id,
    title,
    body: String(rec.body ?? ''),
    kind: asKind(rec.kind),
    read: rec.read === true,
    href: String(rec.href ?? ''),
    sourceKey,
    ...(accountId ? { accountId } : {}),
    ...(workspaceId ? { workspaceId } : {}),
    ...(rec.content && typeof rec.content === 'object' ? { content: rec.content } : {}),
    createdAt,
    updatedAt: Number(rec.updatedAt) || createdAt,
  }
}

export class NoticesStore {
  private byAccount = new Map<string, NoticeRow[]>()
  private byId = new Map<string, NoticeRow>()
  private bySource = new Map<string, Set<NoticeRow>>()
  private file = ''
  private flushTimer: ReturnType<typeof setTimeout> | null = null
  private flushInFlight: Promise<void> | null = null
  private flushDirty = false
  private flushSeq = 0

  private resetIndexes() {
    this.byAccount.clear()
    this.byId.clear()
    this.bySource.clear()
  }

  private indexRow(row: NoticeRow, prepend = false) {
    const acct = row.accountId ?? ''
    let bucket = this.byAccount.get(acct)
    if (!bucket) {
      bucket = []
      this.byAccount.set(acct, bucket)
    }
    if (prepend) bucket.unshift(row)
    else bucket.push(row)
    this.byId.set(row.id, row)
    let srcSet = this.bySource.get(row.sourceKey)
    if (!srcSet) {
      srcSet = new Set<NoticeRow>()
      this.bySource.set(row.sourceKey, srcSet)
    }
    srcSet.add(row)
  }

  private unindexMetadata(row: NoticeRow) {
    this.byId.delete(row.id)
    const srcSet = this.bySource.get(row.sourceKey)
    if (srcSet) {
      srcSet.delete(row)
      if (srcSet.size === 0) this.bySource.delete(row.sourceKey)
    }
  }

  private allRows(): NoticeRow[] {
    const out: NoticeRow[] = []
    for (const bucket of this.byAccount.values()) {
      for (const row of bucket) out.push(row)
    }
    return out
  }

  open(path: string) {
    this.file = path
    this.resetIndexes()
    if (path === ':memory:') {
      return this
    }
    mkdirSync(dirname(path), { recursive: true })
    try {
      const parsed = JSON.parse(readFileSync(path, 'utf8')) as unknown
      if (Array.isArray(parsed)) {
        for (const raw of parsed) {
          const row = parseRow(raw)
          if (row && !this.byId.has(row.id)) this.indexRow(row, false)
        }
      }
    } catch {
      this.resetIndexes()
    }
    return this
  }

  private matchesWorkspace(row: NoticeRow, scope = currentTenantScope()) {
    const rowWs = row.workspaceId ?? ''
    if (scope.workspaceId && rowWs && rowWs !== scope.workspaceId) return false
    if (!scope.workspaceId && rowWs) return false
    return true
  }

  private matchesTenant(row: NoticeRow, scope = currentTenantScope()) {
    const rowAcct = row.accountId ?? ''
    if (rowAcct !== scope.accountId) return false
    return this.matchesWorkspace(row, scope)
  }

  list() {
    const scope = currentTenantScope()
    const bucket = this.byAccount.get(scope.accountId)
    if (!bucket || bucket.length === 0) return []
    return bucket
      .filter((row) => this.matchesWorkspace(row, scope))
      .sort((a, b) => b.updatedAt - a.updatedAt || b.createdAt - a.createdAt)
  }

  get(id: string) {
    const scope = currentTenantScope()
    const row = this.byId.get(id)
    return row && this.matchesTenant(row, scope) ? row : null
  }

  push(input: NoticeInput) {
    const title = input.title.trim()
    const sourceKey = input.sourceKey.trim()
    if (!title || !sourceKey) return null
    const scope = currentTenantScope()
    const accountId = (input.accountId ?? scope.accountId).trim()
    const workspaceId = (input.workspaceId ?? scope.workspaceId).trim()
    const targetScope = { accountId, workspaceId, key: `${accountId}\0${workspaceId}` }
    const acctBucket = this.byAccount.get(accountId) ?? []
    const unread = acctBucket.find(
      (row) => row.sourceKey === sourceKey && !row.read && this.matchesWorkspace(row, targetScope),
    )
    if (unread) {
      unread.title = title
      unread.body = input.body?.trim() || unread.body
      unread.href = input.href?.trim() || unread.href
      if (input.content !== undefined) unread.content = input.content
      unread.updatedAt = Date.now()
      this.flush()
      return unread
    }
    const body = input.body?.trim() || ''
    if (input.dedupeRead) {
      let latest: NoticeRow | null = null
      for (const item of acctBucket) {
        if (item.sourceKey !== sourceKey || !this.matchesWorkspace(item, targetScope)) continue
        if (!latest || item.updatedAt > latest.updatedAt) latest = item
      }
      if (
        latest &&
        latest.read &&
        latest.title === title &&
        latest.body === body &&
        JSON.stringify(latest.content ?? null) === JSON.stringify(input.content ?? null)
      ) {
        return null
      }
    }
    const now = Date.now()
    let id = allocateRecordId()
    while (this.byId.has(id)) id = allocateRecordId()
    const row: NoticeRow = {
      id,
      title,
      body,
      kind: input.kind,
      read: false,
      href: input.href?.trim() || '',
      sourceKey,
      ...(accountId ? { accountId } : {}),
      ...(workspaceId ? { workspaceId } : {}),
      ...(input.content !== undefined ? { content: input.content } : {}),
      createdAt: now,
      updatedAt: now,
    }
    this.indexRow(row, true)
    const bucket = this.byAccount.get(accountId)!
    const tenantRows = bucket.filter((item) => this.matchesWorkspace(item, targetScope))
    if (tenantRows.length > MAX_NOTICES) {
      const extra = tenantRows.length - MAX_NOTICES
      const dropIds = new Set(
        tenantRows
          .filter((item) => item.read)
          .slice(-extra)
          .map((item) => item.id),
      )
      if (dropIds.size < extra) {
        for (const item of tenantRows.slice(-(extra - dropIds.size))) dropIds.add(item.id)
      }
      const kept: NoticeRow[] = []
      for (const item of bucket) {
        if (dropIds.has(item.id)) {
          this.unindexMetadata(item)
        } else {
          kept.push(item)
        }
      }
      if (kept.length > 0) this.byAccount.set(accountId, kept)
      else this.byAccount.delete(accountId)
    }
    this.flush()
    return row
  }

  update(id: string, patch: { read?: boolean }) {
    const row = this.get(id)
    if (!row) throw new Error('unknown notice')
    if (patch.read !== undefined) row.read = Boolean(patch.read)
    row.updatedAt = Date.now()
    this.flush()
    return row
  }

  remove(id: string) {
    const scope = currentTenantScope()
    const target = this.get(id)
    if (!target) throw new Error('unknown notice')
    this.unindexMetadata(target)
    const bucket = this.byAccount.get(scope.accountId)
    if (bucket) {
      const idx = bucket.indexOf(target)
      if (idx >= 0) bucket.splice(idx, 1)
      if (bucket.length === 0) this.byAccount.delete(scope.accountId)
    }
    this.flush()
  }

  markSourceRead(sourceKey: string) {
    const key = sourceKey.trim()
    if (!key) return 0
    const scope = currentTenantScope()
    const candidates = this.bySource.get(key)
    if (!candidates || candidates.size === 0) return 0
    let n = 0
    const now = Date.now()
    for (const row of candidates) {
      if (row.read || !this.matchesTenant(row, scope)) continue
      row.read = true
      row.updatedAt = now
      n += 1
    }
    if (n) this.flush()
    return n
  }

  /** 按 sourceKey + workspaceId 同步更新全部相关接收人的通知（用于审批被处理/撤回后同步状态）。 */
  updateBySource(
    sourceKey: string,
    workspaceId: string,
    updater: (prev: NoticeRow) => Partial<Pick<NoticeRow, 'title' | 'body' | 'content' | 'read'>>,
  ): Array<{ accountId: string; workspaceId: string }> {
    const key = sourceKey.trim()
    const ws = workspaceId.trim()
    if (!key) return []
    const candidates = this.bySource.get(key)
    if (!candidates || candidates.size === 0) return []
    const touched: Array<{ accountId: string; workspaceId: string }> = []
    const now = Date.now()
    for (const row of candidates) {
      if (ws && (row.workspaceId ?? '') !== ws) continue
      const patch = updater(row)
      if (patch.title !== undefined) row.title = patch.title
      if (patch.body !== undefined) row.body = patch.body
      if (patch.content !== undefined) row.content = patch.content
      if (patch.read !== undefined) row.read = patch.read
      row.updatedAt = now
      touched.push({ accountId: row.accountId ?? '', workspaceId: row.workspaceId ?? '' })
    }
    if (touched.length) this.flush()
    return touched
  }

  markAllRead() {
    const scope = currentTenantScope()
    const bucket = this.byAccount.get(scope.accountId)
    if (!bucket || bucket.length === 0) return 0
    let n = 0
    const now = Date.now()
    for (const row of bucket) {
      if (row.read || !this.matchesWorkspace(row, scope)) continue
      row.read = true
      row.updatedAt = now
      n += 1
    }
    if (n) this.flush()
    return n
  }

  clear() {
    const scope = currentTenantScope()
    const bucket = this.byAccount.get(scope.accountId)
    if (!bucket || bucket.length === 0) return 0
    let removed = 0
    const kept: NoticeRow[] = []
    for (const row of bucket) {
      if (this.matchesWorkspace(row, scope)) {
        this.unindexMetadata(row)
        removed += 1
      } else {
        kept.push(row)
      }
    }
    if (!removed) return 0
    if (kept.length > 0) this.byAccount.set(scope.accountId, kept)
    else this.byAccount.delete(scope.accountId)
    this.flush()
    return removed
  }

  private writeAtomicSync(target: string) {
    mkdirSync(dirname(target), { recursive: true })
    const tmp = `${target}.${process.pid}.${++this.flushSeq}.tmp`
    try {
      writeFileSync(tmp, `${JSON.stringify(this.allRows())}\n`, 'utf8')
      renameSync(tmp, target)
    } catch (error) {
      try {
        unlinkSync(tmp)
      } catch {
        /* ignore cleanup error */
      }
      throw error
    }
  }

  private async drainFlush(): Promise<void> {
    if (this.flushInFlight) return this.flushInFlight
    const target = this.file
    if (!target || target === ':memory:') return
    this.flushInFlight = (async () => {
      while (this.flushDirty) {
        this.flushDirty = false
        const tmp = `${target}.${process.pid}.${++this.flushSeq}.tmp`
        try {
          const payload = `${JSON.stringify(this.allRows())}\n`
          await mkdir(dirname(target), { recursive: true })
          await writeFile(tmp, payload, 'utf8')
          await rename(tmp, target)
        } catch (error) {
          await unlink(tmp).catch(() => {})
          console.warn('[notices-store] async flush failed', error)
        }
      }
    })().finally(() => {
      this.flushInFlight = null
      if (this.flushDirty) void this.drainFlush()
    })
    await this.flushInFlight
  }

  /** Serialized atomic flush to disk (useful for tests & explicit durability checkpoints). */
  async flushNow(): Promise<void> {
    if (this.flushTimer) {
      clearTimeout(this.flushTimer)
      this.flushTimer = null
    }
    if (!this.file || this.file === ':memory:') return
    this.flushDirty = true
    if (this.flushInFlight) await this.flushInFlight
    if (this.flushDirty) await this.drainFlush()
  }

  private flush() {
    if (!this.file || this.file === ':memory:') return
    if (process.env.VITEST) {
      this.writeAtomicSync(this.file)
      return
    }
    this.flushDirty = true
    if (this.flushTimer) return
    this.flushTimer = setTimeout(() => {
      this.flushTimer = null
      void this.drainFlush()
    }, 50)
    this.flushTimer.unref?.()
  }

  dispose() {
    const hadPending = Boolean(this.flushTimer) || this.flushDirty
    if (this.flushTimer) {
      clearTimeout(this.flushTimer)
      this.flushTimer = null
    }
    if (!hadPending) return
    this.flushDirty = false
    if (!this.file || this.file === ':memory:') return
    try {
      this.writeAtomicSync(this.file)
    } catch {
      /* ignore teardown flush error */
    }
  }
}
