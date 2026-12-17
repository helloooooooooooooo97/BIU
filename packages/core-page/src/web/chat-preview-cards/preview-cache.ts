import { onAppEvent, onAppEvents } from '@biu/web-client/app-events'
import { BoundedMap, KeyedSingleflight, registerWorkspaceCache } from '@biu/web-client/cache'
import { callApiResult } from '@biu/web-client/typed-api'
import { FSDB_CONTRACTS } from '@biu/types/api-contracts'
import type { DbRecord } from '@biu/type-file-system'
import { parsePageBlockRecordId } from '@biu/type-file-system/page-block-fence'
import { useEffect, useState } from 'react'
import { pageLabelOf, pageNameFromRecord } from '../page-blocks-view.tsx'
import type { PageMetaFetchResult, PreviewFetchResult } from './types.ts'

type PreviewStatusProbe = {
  status: 'accessible' | 'forbidden' | 'deleted'
  canRequest?: boolean
  sourcePageStatus?: 'accessible' | 'forbidden' | 'deleted'
}

async function probePreviewStatus(path: string): Promise<PreviewStatusProbe | null> {
  try {
    const res = await callApiResult(FSDB_CONTRACTS.previewStatus, { query: { path } })
    if (!res.ok) return null
    const body = res.data
    if (body?.status === 'accessible' || body?.status === 'forbidden' || body?.status === 'deleted') {
      return {
        status: body.status,
        ...(typeof body.canRequest === 'boolean' ? { canRequest: body.canRequest } : {}),
        ...(body.sourcePageStatus ? { sourcePageStatus: body.sourcePageStatus } : {}),
      }
    }
    return null
  } catch {
    return null
  }
}

const CACHE_TTL_MS = 15_000
const MAX_PREVIEW_CACHE_ENTRIES = 128
const previewCache = new BoundedMap<string, { at: number; data: PreviewFetchResult<unknown> }>(MAX_PREVIEW_CACHE_ENTRIES)
const inflightMap = new KeyedSingleflight<string, PreviewFetchResult<unknown>>()
let cacheRevision = 0
const revisionListeners = new Set<() => void>()

export function invalidateChatPreviewCache() {
  cacheRevision += 1
  previewCache.clear()
  inflightMap.clear()
  for (const fn of revisionListeners) fn()
}

registerWorkspaceCache('chat-preview-cards', () => invalidateChatPreviewCache())

let eventsBound = false
function ensurePreviewCacheEvents() {
  if (eventsBound || typeof window === 'undefined') return
  eventsBound = true
  const bump = () => invalidateChatPreviewCache()
  onAppEvent('fsdb:change', bump)
  onAppEvents(['biu:account-token', 'biu:workspace-profile'], bump)
}

export function usePreviewRevision(): number {
  const [rev, setRev] = useState(cacheRevision)
  useEffect(() => {
    ensurePreviewCacheEvents()
    const fn = () => setRev(cacheRevision)
    revisionListeners.add(fn)
    return () => {
      revisionListeners.delete(fn)
    }
  }, [])
  return rev
}

function isSyntheticMissingBlock(record: DbRecord, content: unknown): boolean {
  const kind = String(record.blockKind ?? record.kind ?? '').trim()
  const plugin = String(record.plugin ?? '').trim()
  const hasContent =
    content != null &&
    (typeof content === 'string' ? content.trim().length > 0 : Object.keys(content as Record<string, unknown>).length > 0)
  return !kind && !plugin && !hasContent
}

async function probeSourcePage(recordId: string): Promise<{ alive: boolean; title: string }> {
  const parsed = parsePageBlockRecordId(recordId)
  if (!parsed || parsed.collection !== '/pages' || !parsed.pageId) {
    return { alive: false, title: '' }
  }
  try {
    const pRes = await callApiResult(FSDB_CONTRACTS.read, {
      query: { path: `/pages/${parsed.pageId}` },
      allowEmptyResponse: true,
    })
    if (!pRes.ok) return { alive: false, title: '' }
    const pBody = pRes.data as { value?: DbRecord }
    return {
      alive: true,
      title: pageNameFromRecord(pBody.value, parsed.pageId),
    }
  } catch {
    return { alive: false, title: '' }
  }
}

async function fetchRecordWithCache<T>(
  cacheKey: string,
  loader: () => Promise<PreviewFetchResult<T>>,
): Promise<PreviewFetchResult<T>> {
  const now = Date.now()
  const cached = previewCache.get(cacheKey)
  if (cached && now - cached.at < CACHE_TTL_MS) {
    return cached.data as PreviewFetchResult<T>
  }
  const startRevision = cacheRevision
  return inflightMap.run(cacheKey, async () => {
    const result = await loader()
    if (cacheRevision === startRevision) {
      previewCache.set(cacheKey, { at: Date.now(), data: result })
    }
    return result
  }) as Promise<PreviewFetchResult<T>>
}

export async function loadPageRecordMeta(recordId: string): Promise<PageMetaFetchResult> {
  const result = await fetchRecordWithCache<string>(`page-meta:${recordId}`, async () => {
    const path = `/pages/${recordId}`
    const res = await callApiResult(FSDB_CONTRACTS.read, { query: { path } })
    if (!res.ok) {
      if (res.status === 403 || res.body.code === 'FORBIDDEN') return { status: 'forbidden' }
      if (res.status === 404 || res.body.code === 'NOT_FOUND') {
        const probe = await probePreviewStatus(path)
        return probe?.status === 'deleted' ? { status: 'deleted' } : { status: 'forbidden' }
      }
      return { status: 'error', message: res.error }
    }
    const body = res.data as {
      value?: DbRecord
      schema?: { fields?: Record<string, { label?: string }> }
    }
    if (!body.value) return { status: 'deleted' }
    return {
      status: 'ok' as const,
      record: body.value,
      content: '',
      schemaFields: body.schema?.fields,
    }
  })
  if (result.status === 'ok') {
    return { status: 'ok', record: result.record, schemaFields: result.schemaFields }
  }
  if (result.status === 'error') return { status: 'error', message: result.message }
  if (result.status === 'deleted') return { status: 'deleted' }
  return { status: 'forbidden' }
}

export async function loadPageRecordPreview(recordId: string): Promise<PreviewFetchResult<string>> {
  return fetchRecordWithCache<string>(`page:${recordId}`, async () => {
    const path = `/pages/${recordId}`
    const res = await callApiResult(FSDB_CONTRACTS.read, { query: { path } })
    if (!res.ok) {
      if (res.status === 403 || res.body.code === 'FORBIDDEN') return { status: 'forbidden' }
      if (res.status === 404 || res.body.code === 'NOT_FOUND') {
        const probe = await probePreviewStatus(path)
        return probe?.status === 'deleted' ? { status: 'deleted' } : { status: 'forbidden' }
      }
      return { status: 'error', message: res.error }
    }
    const body = res.data as {
      value?: DbRecord
      schema?: { fields?: Record<string, { label?: string }> }
    }
    if (!body.value) return { status: 'deleted' }

    let content: string = typeof body.value.notes === 'string' ? body.value.notes : ''
    if (!content) {
      try {
        const cRes = await callApiResult(FSDB_CONTRACTS.readContent, { query: { path } })
        if (cRes.ok && typeof cRes.data.value === 'string') {
          content = cRes.data.value
        }
      } catch {
        /* ignore excerpt fetch failure */
      }
    }
    return {
      status: 'ok' as const,
      record: body.value,
      content,
      schemaFields: body.schema?.fields,
    }
  })
}

async function classifyMissingBlock(recordId: string): Promise<PreviewFetchResult<unknown>> {
  const path = `/editor-blocks/${recordId}`
  const probe = await probePreviewStatus(path)
  if (probe) {
    if (probe.status === 'forbidden') return { status: 'forbidden' }
    if (probe.status === 'deleted') {
      return probe.sourcePageStatus === 'accessible'
        ? { status: 'removed', sourcePageAlive: true }
        : { status: 'deleted' }
    }
  }
  const parent = await probeSourcePage(recordId)
  if (parent.alive) return { status: 'removed', sourcePageAlive: true }
  const parsed = parsePageBlockRecordId(recordId)
  return parsed?.collection === '/pages' ? { status: 'forbidden' } : { status: 'deleted' }
}

export async function loadBlockRecordPreview(recordId: string): Promise<PreviewFetchResult<unknown>> {
  return fetchRecordWithCache<unknown>(`block:${recordId}`, async () => {
    const path = `/editor-blocks/${recordId}`
    const res = await callApiResult(FSDB_CONTRACTS.read, { query: { path } })
    if (!res.ok) {
      if (res.status === 403 || res.body.code === 'FORBIDDEN') return { status: 'forbidden' }
      if (res.status === 404 || res.body.code === 'NOT_FOUND') return classifyMissingBlock(recordId)
      return { status: 'error', message: res.error }
    }
    const body = res.data as { value?: DbRecord }
    if (!body.value) return classifyMissingBlock(recordId)

    let content: unknown = body.value.data
    try {
      const cRes = await callApiResult(FSDB_CONTRACTS.readContent, { query: { path } })
      if (cRes.ok && cRes.data.value !== undefined && cRes.data.value !== '') {
        content = cRes.data.value
      }
    } catch {
      /* fallback to row.data */
    }

    if (isSyntheticMissingBlock(body.value, content)) {
      return classifyMissingBlock(recordId)
    }

    let pageTitle = pageLabelOf(body.value)
    if (!pageTitle) {
      const parent = await probeSourcePage(recordId)
      if (parent.title) pageTitle = parent.title
    }

    return { status: 'ok', record: body.value, content, pageTitle }
  })
}

/**
 * 视口可见性监听：必须挂在稳定不销毁的外层容器节点上，
 * 避免 loading -> loaded 切换 DOM 节点导致旧节点卸载触发 isIntersecting=false。
 */
export function useViewportVisibility(node: HTMLElement | null) {
  const hasIO = typeof IntersectionObserver !== 'undefined'
  const [everVisible, setEverVisible] = useState(!hasIO)
  const [currentlyVisible, setCurrentlyVisible] = useState(!hasIO)

  useEffect(() => {
    if (!hasIO) {
      setEverVisible(true)
      setCurrentlyVisible(true)
      return
    }
    if (!node) return

    if (typeof window !== 'undefined' && typeof node.getBoundingClientRect === 'function') {
      const rect = node.getBoundingClientRect()
      const vh = window.innerHeight || 0
      if (vh > 0 && rect.height > 0 && rect.bottom >= -240 && rect.top <= vh + 240) {
        setEverVisible(true)
        setCurrentlyVisible(true)
      }
    }

    const observer = new IntersectionObserver(
      (entries) => {
        const hit = entries.some((entry) => entry.isIntersecting)
        setCurrentlyVisible(hit)
        if (hit) setEverVisible(true)
      },
      { rootMargin: '240px 0px' },
    )
    observer.observe(node)
    return () => observer.disconnect()
  }, [hasIO, node])

  return { everVisible, currentlyVisible }
}
