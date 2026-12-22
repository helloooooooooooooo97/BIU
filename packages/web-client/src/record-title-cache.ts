import { apiFetch } from './api-client.ts'
import { onAppEvent } from './app-events.ts'
import { BoundedMap, registerWorkspaceCache } from './cache.ts'

const MAX_RECORD_TITLES = 800
const MAX_NOT_FOUND_REFS = 400
const TITLE_BATCH_SIZE = 80

const titles = new BoundedMap<string, string>(MAX_RECORD_TITLES)
const notFound = new BoundedMap<string, true>(MAX_NOT_FOUND_REFS)
const listeners = new Set<() => void>()
const pending = new Set<string>()
let inflight: Promise<void> | null = null
let flushScheduled = false
let bound = false
let cacheGen = 0

export interface ParsedRecordRef {
  ref: string
  collection: string
  recordId: string
}

/** 解析规范记录引用 `/<collection>/<recordId>`（允许 recordId 自身含 `/` 如 editor-blocks）。 */
export function parseRecordRef(raw: string): ParsedRecordRef | null {
  const text = String(raw ?? '').trim()
  if (!text.startsWith('/') || text.startsWith('//')) return null
  const secondSlash = text.indexOf('/', 1)
  if (secondSlash <= 1) return null
  const collection = text.slice(0, secondSlash)
  if (!/^\/[A-Za-z0-9._-]+$/.test(collection)) return null
  const recordId = text.slice(secondSlash + 1).trim()
  if (!recordId) return null
  return { ref: `${collection}/${recordId}`, collection, recordId }
}

function notify() {
  for (const listener of [...listeners]) {
    try {
      listener()
    } catch {
      /* isolate subscriber errors */
    }
  }
}

export function clearRecordTitleCache() {
  cacheGen += 1
  titles.clear()
  notFound.clear()
  pending.clear()
  notify()
}

registerWorkspaceCache('record-title-cache', clearRecordTitleCache)

export function peekRecordTitle(ref: string): string | undefined {
  const parsed = parseRecordRef(ref)
  return parsed ? titles.get(parsed.ref) : undefined
}

export function rememberRecordTitle(ref: string, title: string): void {
  const parsed = parseRecordRef(ref)
  if (!parsed) return
  const next = title.trim()
  if (!next) return
  notFound.delete(parsed.ref)
  pending.delete(parsed.ref)
  if (titles.get(parsed.ref) === next) return
  titles.set(parsed.ref, next)
  notify()
}

/** 批量写入已知标题（例如前端已加载的 sessions 列表），最多触发一次通知。 */
export function rememberRecordTitles(entries: Iterable<readonly [string, string]>): void {
  let changed = false
  for (const [ref, rawTitle] of entries) {
    const parsed = parseRecordRef(ref)
    if (!parsed) continue
    const next = String(rawTitle ?? '').trim()
    if (!next) continue
    notFound.delete(parsed.ref)
    pending.delete(parsed.ref)
    if (titles.get(parsed.ref) === next) continue
    titles.set(parsed.ref, next)
    changed = true
  }
  if (changed) notify()
}

export function subscribeRecordTitles(listener: () => void): () => void {
  listeners.add(listener)
  bindChange()
  return () => {
    listeners.delete(listener)
  }
}

export function requestRecordTitles(refs: Iterable<string>): void {
  bindChange()
  let queued = false
  for (const raw of refs) {
    const parsed = parseRecordRef(raw)
    if (!parsed) continue
    const key = parsed.ref
    if (titles.has(key) || notFound.has(key) || pending.has(key)) continue
    pending.add(key)
    queued = true
  }
  if (queued && !flushScheduled) {
    flushScheduled = true
    queueMicrotask(() => {
      flushScheduled = false
      if (pending.size > 0) void flushRecordTitles()
    })
  }
}

function invalidateKey(key: string): boolean {
  const removedTitle = titles.delete(key)
  const removedNotFound = notFound.delete(key)
  const removedPending = pending.delete(key)
  return removedTitle || removedNotFound || removedPending
}

function invalidateCollection(collection: string): boolean {
  const prefix = `${collection}/`
  let changed = false
  for (const key of [...titles.keys()]) {
    if (key.startsWith(prefix)) {
      titles.delete(key)
      changed = true
    }
  }
  for (const key of [...notFound.keys()]) {
    if (key.startsWith(prefix)) {
      notFound.delete(key)
      changed = true
    }
  }
  for (const key of [...pending]) {
    if (key.startsWith(prefix)) {
      pending.delete(key)
      changed = true
    }
  }
  return changed
}

export function invalidateRecordTitlesForChange(detail?: Record<string, unknown>): void {
  const rawPath = typeof detail?.path === 'string' ? detail.path.trim() : ''
  const rawId =
    typeof detail?.id === 'string'
      ? detail.id.trim()
      : typeof detail?.recordId === 'string'
        ? detail.recordId.trim()
        : ''

  if (!rawPath && !rawId) {
    clearRecordTitleCache()
    return
  }

  let changed = false
  if (rawPath) {
    const normalizedPath = rawPath.replace(/\/+$/, '') || '/'
    const secondSlash = normalizedPath.indexOf('/', 1)
    if (secondSlash > 1) {
      const collection = normalizedPath.slice(0, secondSlash)
      const recordId = normalizedPath.slice(secondSlash + 1).trim()
      changed = (recordId ? invalidateKey(`${collection}/${recordId}`) : invalidateCollection(collection)) || changed
    } else if (normalizedPath.startsWith('/') && normalizedPath.length > 1) {
      changed = (rawId ? invalidateKey(`${normalizedPath}/${rawId}`) : invalidateCollection(normalizedPath)) || changed
    }
  } else if (rawId) {
    const parsed = parseRecordRef(rawId)
    if (parsed) {
      changed = invalidateKey(parsed.ref)
    } else {
      const suffix = `/${rawId}`
      for (const key of [...titles.keys()]) {
        if (key.endsWith(suffix)) {
          titles.delete(key)
          changed = true
        }
      }
      for (const key of [...notFound.keys()]) {
        if (key.endsWith(suffix)) {
          notFound.delete(key)
          changed = true
        }
      }
      for (const key of [...pending]) {
        if (key.endsWith(suffix)) {
          pending.delete(key)
          changed = true
        }
      }
    }
  }

  if (changed) {
    cacheGen += 1
    notify()
  }
}

function bindChange() {
  if (bound || typeof window === 'undefined') return
  bound = true
  onAppEvent('fsdb:change', (detail) => invalidateRecordTitlesForChange(detail))
}

async function flushRecordTitles() {
  if (inflight) return inflight
  inflight = (async () => {
    while (pending.size) {
      const startGen = cacheGen
      const batch = [...pending]
      pending.clear()
      const groups = new Map<string, Set<string>>()
      for (const key of batch) {
        const parsed = parseRecordRef(key)
        if (!parsed) continue
        let ids = groups.get(parsed.collection)
        if (!ids) {
          ids = new Set()
          groups.set(parsed.collection, ids)
        }
        ids.add(parsed.recordId)
      }
      const chunks: Array<[string, string[]]> = []
      for (const [collection, idSet] of groups) {
        const allIds = [...idSet]
        for (let i = 0; i < allIds.length; i += TITLE_BATCH_SIZE) {
          chunks.push([collection, allIds.slice(i, i + TITLE_BATCH_SIZE)])
        }
      }
      await Promise.all(
        chunks.map(async ([collection, ids]) => {
          try {
            const params = new URLSearchParams({
              path: collection,
              limit: String(Math.max(ids.length, 1)),
              offset: '0',
              q: '',
              sort: 'title',
              dir: 'asc',
              filter: JSON.stringify({ $ids: ids }),
              columns: 'id,title,name',
            })
            const res = await apiFetch(`/api/db/list?${params}`)
            if (!res.ok || cacheGen !== startGen) return
            const body = (await res.json()) as { items?: Array<Record<string, unknown>> }
            if (cacheGen !== startGen) return
            const items = Array.isArray(body?.items) ? body.items : []
            const resolvedIds = new Set<string>()
            for (const row of items) {
              const recordId = String(row.id ?? '').trim()
              const title = String(row.title ?? row.name ?? '').trim()
              if (!recordId || !title) continue
              const key = `${collection}/${recordId}`
              resolvedIds.add(recordId)
              notFound.delete(key)
              titles.set(key, title)
            }
            for (const id of ids) {
              if (!resolvedIds.has(id)) {
                notFound.set(`${collection}/${id}`, true)
              }
            }
          } catch {
            /* isolate network / abort / corrupt JSON failures so other groups still resolve */
          }
        }),
      )
      notify()
    }
  })().finally(() => {
    inflight = null
  })
  return inflight
}
