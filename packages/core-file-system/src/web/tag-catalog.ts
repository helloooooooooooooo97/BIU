import { deepEqual } from 'fast-equals'
import { readStorageString, writeStorageString } from '@biu/web-client/client-storage'
import { apiFetch } from '@biu/web-client/api-client'
import { createExternalStore } from '@biu/web-client/external-store'
import {
  BUILTIN_FIELDS,
  isReservedSchemaFieldKey,
  isReservedSchemaFieldLabel,
  isSchemaFieldKey,
  normalizeSchemaPack,
  type CollectionSchemaPack,
} from '@biu/type-file-system'
import { peekRecord, subscribeCrumbs } from './view-storage.ts'
import { showRecordInInspector } from './inspector-db-route.ts'
import { OPEN_TAG_EVENT } from './fsdb-events.ts'
import { TAGS_COLLECTION_PATH } from './database-path.ts'
import { withClientTabHeaders } from './db-client.ts'
import { fsT } from './locales/index.ts'
import { registerWorkspaceCache } from './workspace-client-store.ts'

export { OPEN_TAG_EVENT }

export const TAGS_KEY = 'fsdb.tags'

let memory: CollectionSchemaPack[] | null = null
let workspaceGen = 0
const tagCatalogTick = createExternalStore(0)

function emit() {
  tagCatalogTick.set((v) => v + 1)
}

export function tagCatalogRevision() {
  return tagCatalogTick.getSnapshot()
}
export function listenOpenTag() {
  if (typeof window === 'undefined') return () => undefined
  const onOpen = (event: Event) => {
    const id = String((event as CustomEvent<{ id?: unknown }>).detail?.id ?? '').trim()
    if (id) jumpTag(id)
  }
  window.addEventListener(OPEN_TAG_EVENT, onOpen)
  return () => window.removeEventListener(OPEN_TAG_EVENT, onOpen)
}

export function jumpTag(id: string, onOpen?: (id: string) => void) {
  const key = String(id ?? '').trim()
  if (!key) return
  const resolved =
    loadTags().find((tag) => tag.id === key || tag.label === key)?.id ||
    String(peekRecord(TAGS_COLLECTION_PATH, key)?.id ?? '').trim() ||
    key
  if (onOpen) {
    onOpen(resolved)
    return
  }
  showRecordInInspector(TAGS_COLLECTION_PATH, resolved)
}

export function tagLabel(id: string) {
  const key = id.trim()
  return (
    loadTags().find((tag) => tag.id === key)?.label?.trim() ||
    String(peekRecord(TAGS_COLLECTION_PATH, key)?.label ?? '').trim() ||
    key
  )
}
export function subscribeTagChrome(fn: () => void) {
  const stopTags = subscribeTags(undefined, fn)
  const stopCrumbs = subscribeCrumbs(fn)
  return () => {
    stopTags()
    stopCrumbs()
  }
}

function parseTags(raw: unknown): CollectionSchemaPack[] {
  if (!Array.isArray(raw)) return []
  return raw.map((item) => normalizeSchemaPack(item)).filter((item): item is CollectionSchemaPack => Boolean(item))
}

export function subscribeTags(_collectionPath: string | undefined, fn: () => void) {
  return tagCatalogTick.subscribe(fn)
}

let tagsByIdCache: { source: CollectionSchemaPack[]; map: Map<string, CollectionSchemaPack> } | null = null

registerWorkspaceCache('tag-catalog', () => {
  workspaceGen += 1
  memory = null
  tagsByIdCache = null
  emit()
})

/** Same Map until the catalog array is replaced. Cell paint must not rebuild it per tag. */
export function tagsById() {
  const source = loadTags()
  if (tagsByIdCache?.source === source) return tagsByIdCache.map
  const map = new Map(source.map((tag) => [tag.id, tag]))
  tagsByIdCache = { source, map }
  return map
}

export function loadTags(_collectionPath?: string): CollectionSchemaPack[] {
  if (memory) return memory
  try {
    memory = parseTags(JSON.parse(readStorageString(TAGS_KEY, { scope: 'workspace' }) ?? '[]'))
    return memory
  } catch {
    memory = []
    return memory
  }
}

function adoptTags(next: CollectionSchemaPack[]) {
  memory = next
  try {
    writeStorageString(TAGS_KEY, JSON.stringify(next), { scope: 'workspace' })
  } catch {
    /* ignore */
  }
  emit()
}

export async function persistTags(tags: CollectionSchemaPack[], _collectionPath?: string) {
  const incoming = parseTags(tags)
  const res = await apiFetch('/api/db/tags', {
    method: 'POST',
    headers: withClientTabHeaders({ 'content-type': 'application/json' }),
    body: JSON.stringify({ tags: incoming }),
  })
  const body = (await res.json().catch(() => ({}))) as { tags?: unknown[] }
  if (!res.ok) throw new Error(`tags persist failed: ${res.status}`)
  adoptTags(Array.isArray(body.tags) ? parseTags(body.tags) : incoming)
}

export async function createTag(title: string): Promise<CollectionSchemaPack> {
  const name = title.trim() || fsT('tag.untitled')
  const res = await apiFetch('/api/db/create', {
    method: 'POST',
    headers: withClientTabHeaders({ 'content-type': 'application/json' }),
    body: JSON.stringify({ path: TAGS_COLLECTION_PATH, records: [{ title: name }] }),
  })
  const body = (await res.json().catch(() => ({}))) as {
    items?: Array<{ value?: { id?: string; title?: string; fields?: unknown } }>
    error?: string
  }
  if (!res.ok) throw new Error(body.error || `tag create failed: ${res.status}`)
  const value = body.items?.[0]?.value
  const id = String(value?.id ?? '').trim()
  if (!id) throw new Error('tag create failed: missing id')
  const pack = normalizeSchemaPack({
    id,
    label: String(value?.title ?? name).trim() || name,
    fields: value?.fields ?? [],
  })
  if (!pack) throw new Error('tag create failed: invalid pack')
  adoptTags([...loadTags().filter((tag) => tag.id !== pack.id), pack])
  return pack
}

const pullTagsInFlight = new Map<string, Promise<ReturnType<typeof loadTags>>>()

export function hasHydratedTags(): boolean {
  return memory !== null
}

/** Hydrate tag catalog memory cache directly from a BFF `/api/db/view-bootstrap` payload. */
export function hydrateTagsFromBootstrap(listed: unknown[]) {
  if (!Array.isArray(listed)) return
  const tags = parseTags(listed)
  if (!deepEqual(memory ?? [], tags)) adoptTags(tags)
  else memory = tags
}

export async function pullTags(_collectionPath?: string, opts?: { filled?: boolean }) {
  const startGen = workspaceGen
  const key = `${startGen}:${opts?.filled ? 'filled' : 'base'}`
  const existing = pullTagsInFlight.get(key)
  if (existing) return existing
  const task = (async () => {
    try {
      const res = await apiFetch(opts?.filled ? '/api/db/tags?filled=1' : '/api/db/tags')
      const body = (await res.json()) as { tags?: unknown[] }
      if (workspaceGen !== startGen) return loadTags()
      const listed = body.tags
      if (!res.ok || !Array.isArray(listed)) return loadTags()
      const tags = parseTags(listed)
      if (!deepEqual(memory ?? [], tags)) adoptTags(tags)
      else memory = tags
      return tags
    } catch {
      /* ignore */
    }
    return loadTags()
  })().finally(() => {
    if (pullTagsInFlight.get(key) === task) pullTagsInFlight.delete(key)
  })
  pullTagsInFlight.set(key, task)
  return task
}

export { slugTagId } from '@biu/biu-ui/ui-utils'

export function randomTagFieldKey(used: Set<string>) {
  const blocked = new Set([...used, ...Object.keys(BUILTIN_FIELDS)])
  for (let i = 0; i < 64; i++) {
    const key = String((Math.random() * 0x7fffffff) | 0)
    if (key !== '0' && isSchemaFieldKey(key) && !blocked.has(key) && !isReservedSchemaFieldKey(key)) return key
  }
  let n = Date.now()
  let key = String(n)
  while (blocked.has(key) || !isSchemaFieldKey(key)) {
    n += 1
    key = String(n)
  }
  return key
}
export function tagFieldLabelOk(label: string, usedLabels: Iterable<string> = []) {
  const name = label.trim()
  if (!name) return false
  if (isReservedSchemaFieldKey(name) || isReservedSchemaFieldLabel(name)) return false
  const taken = new Set([...usedLabels].map((item) => String(item).trim().toLowerCase()).filter(Boolean))
  return !taken.has(name.toLowerCase())
}

export function registerTagFieldKey(
  label: string,
  used: { keys?: Iterable<string>; labels?: Iterable<string> } = {},
): string | null {
  if (!tagFieldLabelOk(label, used.labels ?? [])) return null
  const usedKeys = new Set(used.keys ?? [])
  const key = randomTagFieldKey(usedKeys)
  if (usedKeys.has(key)) return null
  return key
}
