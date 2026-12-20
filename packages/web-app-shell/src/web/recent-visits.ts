import { onAppEvent, type InspectorCaptionEventDetail } from '@biu/web-client/app-events'
import { createExternalStore } from '@biu/web-client/external-store'

export type RecentVisitedEntry = {
  /** 唯一标识：`${collection}/${recordId}` */
  key: string
  collection: string
  recordId: string
  title: string
  emoji?: string
  collectionLabel?: string
  path?: string
  visitedAt: number
}

const STORAGE_PREFIX = 'biu:recent-visits:'
const MAX_RECENT_VISITS = 15
const EMPTY_VISITS: readonly RecentVisitedEntry[] = []

function activeWorkspaceKey(): string {
  if (typeof window === 'undefined') return 'default'
  try {
    const ws =
      window.sessionStorage.getItem('biu.workspaceId')?.trim() ||
      window.localStorage.getItem('biu.workspaceId')?.trim() ||
      'default'
    return `${STORAGE_PREFIX}${ws}`
  } catch {
    return `${STORAGE_PREFIX}default`
  }
}

function readStoredVisits(storageKey: string): RecentVisitedEntry[] {
  if (typeof window === 'undefined') return []
  try {
    const raw = window.localStorage.getItem(storageKey)
    if (!raw) return []
    const parsed = JSON.parse(raw) as unknown
    if (!Array.isArray(parsed)) return []
    const out: RecentVisitedEntry[] = []
    const seen = new Set<string>()
    for (const item of parsed) {
      if (!item || typeof item !== 'object') continue
      const row = item as Record<string, unknown>
      const collection = typeof row.collection === 'string' ? row.collection.trim() : ''
      const recordId = typeof row.recordId === 'string' ? row.recordId.trim() : ''
      const title = typeof row.title === 'string' ? row.title.trim() : ''
      if (!collection || !recordId || !title) continue
      const key = `${collection}/${recordId}`
      if (seen.has(key)) continue
      seen.add(key)
      out.push({
        key,
        collection,
        recordId,
        title,
        ...(typeof row.emoji === 'string' && row.emoji.trim() ? { emoji: row.emoji.trim() } : {}),
        ...(typeof row.collectionLabel === 'string' && row.collectionLabel.trim()
          ? { collectionLabel: row.collectionLabel.trim() }
          : {}),
        ...(typeof row.path === 'string' && row.path.trim() ? { path: row.path.trim() } : {}),
        visitedAt: typeof row.visitedAt === 'number' && Number.isFinite(row.visitedAt) ? row.visitedAt : 0,
      })
      if (out.length >= MAX_RECENT_VISITS) break
    }
    return out
  } catch {
    return []
  }
}

function writeStoredVisits(storageKey: string, items: readonly RecentVisitedEntry[]): void {
  if (typeof window === 'undefined') return
  try {
    if (!items.length) {
      window.localStorage.removeItem(storageKey)
      return
    }
    window.localStorage.setItem(storageKey, JSON.stringify(items))
  } catch {
    // Ignore storage quota / private-mode failures.
  }
}

let cachedStorageKey = ''
const visitsStore = createExternalStore<readonly RecentVisitedEntry[]>(EMPTY_VISITS)

function ensureHydrated(): { storageKey: string; items: readonly RecentVisitedEntry[] } {
  const key = activeWorkspaceKey()
  if (key !== cachedStorageKey) {
    cachedStorageKey = key
    const hydrated = readStoredVisits(key)
    visitsStore.set(hydrated.length ? hydrated : EMPTY_VISITS)
  }
  return { storageKey: key, items: visitsStore.getSnapshot() }
}

export function recordRecentVisit(input: {
  collection: string
  recordId: string
  title: string
  emoji?: string
  collectionLabel?: string
  path?: string
  visitedAt?: number
}): void {
  const collection = input.collection.trim()
  const recordId = input.recordId.trim()
  const title = input.title.trim()
  if (!collection || !recordId || !title) return
  const { storageKey, items } = ensureHydrated()
  const key = `${collection}/${recordId}`
  const existing = items.find((item) => item.key === key)
  const nextEntry: RecentVisitedEntry = {
    key,
    collection,
    recordId,
    title,
    ...(input.emoji?.trim()
      ? { emoji: input.emoji.trim() }
      : existing?.emoji
        ? { emoji: existing.emoji }
        : {}),
    ...(input.collectionLabel?.trim()
      ? { collectionLabel: input.collectionLabel.trim() }
      : existing?.collectionLabel
        ? { collectionLabel: existing.collectionLabel }
        : {}),
    ...(input.path?.trim()
      ? { path: input.path.trim() }
      : existing?.path
        ? { path: existing.path }
        : {}),
    visitedAt: input.visitedAt ?? Date.now(),
  }
  const rest = items.filter((item) => item.key !== key)
  const next = [nextEntry, ...rest].slice(0, MAX_RECENT_VISITS)
  visitsStore.set(next)
  writeStoredVisits(storageKey, next)
}

export function clearRecentVisits(): void {
  const { storageKey } = ensureHydrated()
  visitsStore.set(EMPTY_VISITS)
  writeStoredVisits(storageKey, EMPTY_VISITS)
}

export function getRecentVisitsSnapshot(): readonly RecentVisitedEntry[] {
  return ensureHydrated().items
}

export function subscribeRecentVisits(listener: () => void): () => void {
  ensureHydrated()
  return visitsStore.subscribe(listener)
}

export function resetRecentVisitsCache(): void {
  cachedStorageKey = ''
  visitsStore.set(EMPTY_VISITS)
}

function handleInspectorCaptionVisit(detail: InspectorCaptionEventDetail | undefined): void {
  if (!detail) return
  if (detail.active !== true) return
  if (detail.kind !== 'record') return
  const collection = typeof detail.collection === 'string' ? detail.collection.trim() : ''
  const recordId = typeof detail.recordId === 'string' ? detail.recordId.trim() : ''
  const label = typeof detail.label === 'string' ? detail.label.trim() : ''
  if (!collection || !recordId || !label) return
  recordRecentVisit({
    collection,
    recordId,
    title: label,
    emoji: typeof detail.emoji === 'string' ? detail.emoji : undefined,
    collectionLabel: typeof detail.collectionLabel === 'string' ? detail.collectionLabel : undefined,
    path: typeof detail.path === 'string' ? detail.path : undefined,
  })
}

if (typeof window !== 'undefined') {
  onAppEvent('biu:inspector-caption', handleInspectorCaptionVisit)
}
