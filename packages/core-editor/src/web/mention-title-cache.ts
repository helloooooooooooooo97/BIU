import { apiFetch } from '@biu/web-client/api-client'
import { onAppEvent } from '@biu/web-client/app-events'
import { BoundedMap, registerWorkspaceCache } from '@biu/web-client/cache'
import { MENTION_KIND_PATH, parseMentionId } from '@biu/core-file-system/mention-markup'

const MAX_MENTION_TITLES = 500
const MENTION_BATCH_SIZE = 80
const titles = new BoundedMap<string, string>(MAX_MENTION_TITLES)
const listeners = new Set<() => void>()
const pending = new Set<string>()
let inflight: Promise<void> | null = null
let bound = false
let cacheGen = 0

function notify() {
  for (const listener of [...listeners]) {
    try {
      listener()
    } catch {
      /* isolate subscriber errors */
    }
  }
}

export function clearMentionTitleCache() {
  cacheGen += 1
  titles.clear()
  pending.clear()
  notify()
}

registerWorkspaceCache('mention-title-cache', clearMentionTitleCache)

export function peekMentionTitle(id: string) {
  return titles.get(id)
}

export function rememberMentionTitle(id: string, title: string) {
  const parsed = parseMentionId(id)
  if (!parsed) return
  const key = `${parsed.kind}/${parsed.recordId}`
  const next = title.trim()
  if (!next || titles.get(key) === next) return
  titles.set(key, next)
  notify()
}

export function subscribeMentionTitles(listener: () => void) {
  listeners.add(listener)
  bindChange()
  return () => {
    listeners.delete(listener)
  }
}

export function requestMentionTitles(ids: Iterable<string>) {
  bindChange()
  let queued = false
  for (const raw of ids) {
    const parsed = parseMentionId(raw)
    if (!parsed) continue
    const key = `${parsed.kind}/${parsed.recordId}`
    if (titles.has(key) || pending.has(key)) continue
    pending.add(key)
    queued = true
  }
  if (queued) void flushMentionTitles()
}

function invalidateKey(key: string): boolean {
  const removedTitle = titles.delete(key)
  const removedPending = pending.delete(key)
  return removedTitle || removedPending
}

function invalidateKind(kind: string): boolean {
  const prefix = `${kind}/`
  let changed = false
  for (const key of [...titles.keys()]) {
    if (key.startsWith(prefix)) {
      titles.delete(key)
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

export function invalidateMentionTitlesForChange(detail?: Record<string, unknown>) {
  const rawPath = typeof detail?.path === 'string' ? detail.path.trim() : ''
  const rawId =
    typeof detail?.id === 'string'
      ? detail.id.trim()
      : typeof detail?.recordId === 'string'
        ? detail.recordId.trim()
        : ''

  if (!rawPath && !rawId) {
    clearMentionTitleCache()
    return
  }

  let changed = false
  if (rawPath) {
    const normalizedPath = rawPath.replace(/\/+$/, '') || '/'
    for (const [kind, colPath] of Object.entries(MENTION_KIND_PATH)) {
      if (normalizedPath === colPath) {
        changed = (rawId ? invalidateKey(`${kind}/${rawId}`) : invalidateKind(kind)) || changed
        break
      }
      if (rawPath.startsWith(`${colPath}/`)) {
        const recordId = rawPath.slice(colPath.length + 1).trim()
        changed = (recordId ? invalidateKey(`${kind}/${recordId}`) : invalidateKind(kind)) || changed
        break
      }
    }
  } else if (rawId) {
    const parsed = parseMentionId(rawId)
    if (parsed) {
      changed = invalidateKey(`${parsed.kind}/${parsed.recordId}`)
    } else {
      const suffix = `/${rawId}`
      for (const key of [...titles.keys()]) {
        if (key.endsWith(suffix)) {
          titles.delete(key)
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
  onAppEvent('fsdb:change', (detail) => invalidateMentionTitlesForChange(detail))
}

async function flushMentionTitles() {
  if (inflight) return inflight
  inflight = (async () => {
    while (pending.size) {
      const startGen = cacheGen
      const batch = [...pending]
      pending.clear()
      const groups = new Map<string, Set<string>>()
      for (const id of batch) {
        const parsed = parseMentionId(id)
        if (!parsed) continue
        const path = MENTION_KIND_PATH[parsed.kind]
        let ids = groups.get(path)
        if (!ids) {
          ids = new Set()
          groups.set(path, ids)
        }
        ids.add(parsed.recordId)
      }
      const chunks: Array<[string, string[]]> = []
      for (const [path, idSet] of groups) {
        const allIds = [...idSet]
        for (let i = 0; i < allIds.length; i += MENTION_BATCH_SIZE) {
          chunks.push([path, allIds.slice(i, i + MENTION_BATCH_SIZE)])
        }
      }
      await Promise.all(
        chunks.map(async ([path, ids]) => {
          try {
            const params = new URLSearchParams({
              path,
              limit: String(Math.max(ids.length, 1)),
              offset: '0',
              q: '',
              sort: 'title',
              dir: 'asc',
              filter: JSON.stringify({ $ids: ids }),
              columns: 'id,title',
            })
            const res = await apiFetch(`/api/db/list?${params}`)
            if (!res.ok || cacheGen !== startGen) return
            const body = (await res.json()) as { items?: Array<Record<string, unknown>> }
            if (cacheGen !== startGen) return
            const items = Array.isArray(body?.items) ? body.items : []
            const kind = (Object.entries(MENTION_KIND_PATH).find(([, item]) => item === path)?.[0] ?? 'page') as string
            for (const row of items) {
              const recordId = String(row.id ?? '').trim()
              const title = String(row.title ?? row.name ?? '').trim()
              if (!recordId || !title) continue
              titles.set(`${kind}/${recordId}`, title)
            }
          } catch {
            /* isolate network / abort / corrupt JSON failures so other mention groups still resolve */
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
