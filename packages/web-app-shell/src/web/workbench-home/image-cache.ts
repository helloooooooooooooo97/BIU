import { useCallback, useEffect, useState } from 'react'
import { apiFetch } from '@biu/web-client/api-client'
import { BoundedMap, KeyedSingleflight, getActiveWorkspaceScope, registerWorkspaceCache } from '@biu/web-client/cache'

export const HOME_IMAGE_CACHE_NAME = 'biu-home-image-cache:v1'
export const HOME_IMAGE_WS_CACHE_PREFIX = 'biu-home-image-ws:'
export const DEFAULT_IMAGE_CACHE_TTL_MS = 7 * 24 * 60 * 60 * 1000
export const MAX_MEMORY_OBJECT_URLS = 48
export const MAX_PERSISTED_IMAGE_ENTRIES = 64
const FAILED_FETCH_COOLDOWN_MS = 5 * 60 * 1000
const CACHED_AT_HEADER = 'x-biu-cached-at'

type ImageCacheScope = 'inline' | 'remote' | 'api'

interface ClassifiedImageUrl {
  normalized: string
  scope: ImageCacheScope
  cacheKey: string
}

interface MemoryImageEntry {
  cacheKey: string
  scope: 'remote' | 'api'
  objectUrl: string
  expiresAt: number
  refCount: number
  evicted: boolean
}

export interface UseCachedImageResult {
  src: string | undefined
  isCached: boolean
  failed: boolean
  handleError: () => void
}

const objectUrlCache = new BoundedMap<string, MemoryImageEntry>(MAX_MEMORY_OBJECT_URLS)
const failedFetchCooldown = new BoundedMap<string, number>(128)
const inflightLoads = new KeyedSingleflight<string, string | null>(128)

let cacheEpoch = 0

function canUseObjectUrl(): boolean {
  return (
    typeof URL !== 'undefined' &&
    typeof URL.createObjectURL === 'function' &&
    typeof URL.revokeObjectURL === 'function'
  )
}

export function hasImageCacheApi(): boolean {
  return (
    typeof globalThis.caches !== 'undefined' &&
    typeof globalThis.caches?.open === 'function' &&
    canUseObjectUrl()
  )
}

function revokeEntryIfUnused(entry: MemoryImageEntry): void {
  if (entry.evicted && entry.refCount <= 0 && canUseObjectUrl()) {
    try {
      URL.revokeObjectURL(entry.objectUrl)
    } catch {
      // Ignore revoke failures in constrained runtimes
    }
  }
}

function evictMemoryEntry(cacheKey: string, entry: MemoryImageEntry): void {
  if (objectUrlCache.get(cacheKey) === entry) {
    objectUrlCache.delete(cacheKey)
  }
  entry.evicted = true
  revokeEntryIfUnused(entry)
}

function storeMemoryEntry(
  cacheKey: string,
  scope: 'remote' | 'api',
  objectUrl: string,
  expiresAt: number,
): MemoryImageEntry {
  const existing = objectUrlCache.get(cacheKey)
  if (existing) {
    if (existing.objectUrl === objectUrl) {
      existing.expiresAt = expiresAt
      return existing
    }
    evictMemoryEntry(cacheKey, existing)
  }

  if (objectUrlCache.size >= MAX_MEMORY_OBJECT_URLS) {
    const oldest = objectUrlCache.entries().next()
    if (!oldest.done) {
      evictMemoryEntry(oldest.value[0], oldest.value[1])
    }
  }

  const next: MemoryImageEntry = {
    cacheKey,
    scope,
    objectUrl,
    expiresAt,
    refCount: 0,
    evicted: false,
  }
  objectUrlCache.set(cacheKey, next)
  return next
}

function clearWorkspaceScopedMemory(): void {
  cacheEpoch += 1
  const snapshot = [...objectUrlCache.entries()]
  for (const [key, entry] of snapshot) {
    if (entry.scope === 'api') {
      evictMemoryEntry(key, entry)
    }
  }
  const failedSnapshot = [...failedFetchCooldown.keys()]
  for (const key of failedSnapshot) {
    if (key.startsWith('api:')) {
      failedFetchCooldown.delete(key)
    }
  }
  inflightLoads.clear()
}

registerWorkspaceCache('home-image-cache', clearWorkspaceScopedMemory)

function activeWorkspaceCacheSegment(): string {
  const scope = getActiveWorkspaceScope().trim()
  return scope ? encodeURIComponent(scope) : 'default'
}

function cacheBucketName(scope: 'remote' | 'api', workspaceSegment?: string): string {
  if (scope === 'remote') return HOME_IMAGE_CACHE_NAME
  const seg = workspaceSegment ?? activeWorkspaceCacheSegment()
  return `${HOME_IMAGE_WS_CACHE_PREFIX}${seg}:v1`
}

function toCacheRequestKey(normalized: string, scope: 'remote' | 'api'): string {
  if (scope === 'remote') return normalized
  const origin =
    typeof globalThis.location?.origin === 'string' &&
    /^https?:\/\//i.test(globalThis.location.origin)
      ? globalThis.location.origin
      : 'http://localhost'
  try {
    return new URL(normalized, origin).toString()
  } catch {
    return normalized
  }
}

export function classifyImageCacheUrl(raw: string | undefined): ClassifiedImageUrl | null {
  const trimmed = String(raw ?? '').trim()
  if (!trimmed) return null
  if (trimmed.startsWith('data:image/') || trimmed.startsWith('blob:')) {
    return { normalized: trimmed, scope: 'inline', cacheKey: trimmed }
  }
  if (trimmed.startsWith('/api/')) {
    const hashIdx = trimmed.indexOf('#')
    const normalized = hashIdx >= 0 ? trimmed.slice(0, hashIdx) : trimmed
    const ws = activeWorkspaceCacheSegment()
    return { normalized, scope: 'api', cacheKey: `api:${ws}:${normalized}` }
  }
  try {
    const parsed = new URL(trimmed)
    if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') return null
    parsed.hash = ''
    const normalized = parsed.toString()
    return { normalized, scope: 'remote', cacheKey: `remote:${normalized}` }
  } catch {
    return null
  }
}

function isInFailedCooldown(cacheKey: string): boolean {
  const expiresAt = failedFetchCooldown.get(cacheKey)
  if (expiresAt === undefined) return false
  if (Date.now() >= expiresAt) {
    failedFetchCooldown.delete(cacheKey)
    return false
  }
  return true
}

function markFailedCooldown(cacheKey: string): void {
  failedFetchCooldown.set(cacheKey, Date.now() + FAILED_FETCH_COOLDOWN_MS)
}

function isAcceptableImageContentType(rawContentType: string | null | undefined): boolean {
  const ct = String(rawContentType ?? '')
    .split(';')[0]
    ?.trim()
    .toLowerCase()
  if (!ct) return true
  if (ct.startsWith('image/')) return true
  if (ct === 'application/octet-stream') return true
  return false
}

function parseCachedAt(response: Response): number {
  const raw = response.headers?.get?.(CACHED_AT_HEADER)
  if (!raw) return 0
  const parsed = Number(raw)
  return Number.isFinite(parsed) && parsed > 0 ? parsed : 0
}

async function openImageCache(scope: 'remote' | 'api', workspaceSegment?: string): Promise<Cache | null> {
  if (!hasImageCacheApi()) return null
  try {
    return await globalThis.caches.open(cacheBucketName(scope, workspaceSegment))
  } catch {
    return null
  }
}

async function prunePersistedCache(cache: Cache): Promise<void> {
  if (typeof cache.keys !== 'function') return
  try {
    const keys = await cache.keys()
    if (keys.length <= MAX_PERSISTED_IMAGE_ENTRIES) return
    const timed = await Promise.all(
      keys.map(async (req) => {
        try {
          const res = await cache.match(req)
          return { req, cachedAt: res ? parseCachedAt(res) : 0 }
        } catch {
          return { req, cachedAt: 0 }
        }
      }),
    )
    timed.sort((a, b) => a.cachedAt - b.cachedAt)
    const removeCount = timed.length - MAX_PERSISTED_IMAGE_ENTRIES
    await Promise.all(
      timed.slice(0, removeCount).map((entry) => cache.delete(entry.req).catch(() => false)),
    )
  } catch {
    // Ignore cleanup errors
  }
}

async function writeBlobToCache(
  info: ClassifiedImageUrl,
  blob: Blob,
  contentType: string,
  cachedAt: number,
  workspaceSegment?: string,
): Promise<void> {
  if (info.scope === 'inline') return
  const cache = await openImageCache(info.scope, workspaceSegment)
  if (!cache) return
  try {
    const headers = new Headers()
    if (contentType) headers.set('content-type', contentType)
    headers.set(CACHED_AT_HEADER, String(cachedAt))
    const reqKey = toCacheRequestKey(info.normalized, info.scope)
    await cache.put(reqKey, new Response(blob, { status: 200, headers }))
    void prunePersistedCache(cache)
  } catch {
    // Ignore quota exceeded / private browsing write failures
  }
}

async function readBlobFromCache(
  info: ClassifiedImageUrl,
  ttlMs: number,
  workspaceSegment?: string,
): Promise<{ blob: Blob; expiresAt: number } | null> {
  if (info.scope === 'inline') return null
  const cache = await openImageCache(info.scope, workspaceSegment)
  if (!cache) return null
  const reqKey = toCacheRequestKey(info.normalized, info.scope)
  try {
    const hit = await cache.match(reqKey)
    if (!hit) return null
    const cachedAt = parseCachedAt(hit)
    const now = Date.now()
    if (cachedAt > 0 && now - cachedAt >= ttlMs) {
      await cache.delete(reqKey).catch(() => false)
      return null
    }
    const contentType = hit.headers?.get?.('content-type')
    if (!isAcceptableImageContentType(contentType)) {
      await cache.delete(reqKey).catch(() => false)
      return null
    }
    const blob = await hit.blob()
    if (!blob || blob.size === 0 || !isAcceptableImageContentType(blob.type)) {
      await cache.delete(reqKey).catch(() => false)
      return null
    }
    const expiresAt = cachedAt > 0 ? cachedAt + ttlMs : now + ttlMs
    return { blob, expiresAt }
  } catch {
    return null
  }
}

export function getCachedImageUrlSync(rawUrl: string | undefined): string | null {
  const info = classifyImageCacheUrl(rawUrl)
  if (!info) return null
  if (info.scope === 'inline') return info.normalized
  const entry = objectUrlCache.get(info.cacheKey)
  if (!entry) return null
  if (Date.now() >= entry.expiresAt) {
    evictMemoryEntry(info.cacheKey, entry)
    return null
  }
  return entry.objectUrl
}

function retainMemoryEntry(rawUrl: string | undefined, objectUrl: string | undefined): () => void {
  if (!rawUrl || !objectUrl) return () => {}
  const info = classifyImageCacheUrl(rawUrl)
  if (!info || info.scope === 'inline') return () => {}
  const entry = objectUrlCache.get(info.cacheKey)
  if (!entry || entry.objectUrl !== objectUrl) return () => {}
  entry.refCount += 1
  let released = false
  return () => {
    if (released) return
    released = true
    entry.refCount = Math.max(0, entry.refCount - 1)
    revokeEntryIfUnused(entry)
  }
}

export async function primeCachedImageBlob(
  rawUrl: string,
  blob: Blob,
  ttlMs = DEFAULT_IMAGE_CACHE_TTL_MS,
): Promise<string | null> {
  const info = classifyImageCacheUrl(rawUrl)
  if (!info || info.scope === 'inline' || !blob || blob.size === 0) return null
  const contentType = blob.type || 'image/png'
  if (!isAcceptableImageContentType(contentType)) return null
  const now = Date.now()
  const expiresAt = now + ttlMs
  failedFetchCooldown.delete(info.cacheKey)
  const wsSegment = info.scope === 'api' ? activeWorkspaceCacheSegment() : undefined

  let objectUrl: string | null = null
  if (canUseObjectUrl()) {
    try {
      objectUrl = URL.createObjectURL(blob)
      storeMemoryEntry(info.cacheKey, info.scope, objectUrl, expiresAt)
    } catch {
      objectUrl = null
    }
  }
  await writeBlobToCache(info, blob, contentType, now, wsSegment)
  return objectUrl
}

export async function resolveCachedImageUrl(
  rawUrl: string | undefined,
  opts?: { ttlMs?: number },
): Promise<string | null> {
  const info = classifyImageCacheUrl(rawUrl)
  if (!info) return null
  if (info.scope === 'inline') return info.normalized

  const memHit = getCachedImageUrlSync(info.normalized)
  if (memHit) return memHit

  if (!hasImageCacheApi() || isInFailedCooldown(info.cacheKey)) {
    return null
  }

  const cacheScope: 'remote' | 'api' = info.scope
  const ttlMs = opts?.ttlMs ?? DEFAULT_IMAGE_CACHE_TTL_MS
  const wsSegment = cacheScope === 'api' ? activeWorkspaceCacheSegment() : undefined
  const startEpoch = cacheEpoch

  return inflightLoads.run(info.cacheKey, async () => {
    // Re-check memory in case another caller populated it synchronously
    const memAgain = getCachedImageUrlSync(info.normalized)
    if (memAgain) return memAgain

    const persisted = await readBlobFromCache(info, ttlMs, wsSegment)
    if (persisted && canUseObjectUrl()) {
      if (cacheScope === 'api' && startEpoch !== cacheEpoch) return null
      try {
        const objectUrl = URL.createObjectURL(persisted.blob)
        storeMemoryEntry(info.cacheKey, cacheScope, objectUrl, persisted.expiresAt)
        return objectUrl
      } catch {
        return null
      }
    }

    try {
      const res =
        cacheScope === 'api'
          ? await apiFetch(info.normalized, { credentials: 'same-origin' })
          : await globalThis.fetch(info.normalized, {
              mode: 'cors',
              credentials: 'omit',
              referrerPolicy: 'no-referrer',
            })

      if (
        !res ||
        !res.ok ||
        res.type === 'opaque' ||
        res.type === 'opaqueredirect' ||
        !isAcceptableImageContentType(res.headers?.get?.('content-type'))
      ) {
        markFailedCooldown(info.cacheKey)
        return null
      }

      const blob = await res.blob()
      if (!blob || blob.size === 0 || !isAcceptableImageContentType(blob.type)) {
        markFailedCooldown(info.cacheKey)
        return null
      }

      const now = Date.now()
      const expiresAt = now + ttlMs
      const contentType =
        blob.type || res.headers?.get?.('content-type') || 'application/octet-stream'

      if (cacheScope === 'api' && startEpoch !== cacheEpoch) {
        return null
      }

      await writeBlobToCache(info, blob, contentType, now, wsSegment)
      if (!canUseObjectUrl()) return null
      const objectUrl = URL.createObjectURL(blob)
      storeMemoryEntry(info.cacheKey, cacheScope, objectUrl, expiresAt)
      return objectUrl
    } catch {
      markFailedCooldown(info.cacheKey)
      return null
    }
  })
}

export function preloadCachedImage(rawUrl: string | undefined): Promise<string | null> {
  return resolveCachedImageUrl(rawUrl).catch(() => null)
}

export async function invalidateCachedImage(rawUrl: string | undefined): Promise<void> {
  const info = classifyImageCacheUrl(rawUrl)
  if (!info || info.scope === 'inline') return
  inflightLoads.delete(info.cacheKey)
  const existing = objectUrlCache.get(info.cacheKey)
  if (existing) {
    evictMemoryEntry(info.cacheKey, existing)
  }
  const cache = await openImageCache(info.scope)
  if (!cache) return
  try {
    await cache.delete(toCacheRequestKey(info.normalized, info.scope))
  } catch {
    // Ignore delete failures
  }
}

export async function clearHomeImageCache(opts?: { includePersisted?: boolean }): Promise<void> {
  cacheEpoch += 1
  inflightLoads.clear()
  failedFetchCooldown.clear()
  const snapshot = [...objectUrlCache.entries()]
  for (const [key, entry] of snapshot) {
    evictMemoryEntry(key, entry)
  }
  if (opts?.includePersisted && typeof globalThis.caches !== 'undefined') {
    try {
      await globalThis.caches.delete(HOME_IMAGE_CACHE_NAME)
      if (typeof globalThis.caches.keys === 'function') {
        const names = await globalThis.caches.keys()
        await Promise.all(
          names
            .filter((name) => name.startsWith(HOME_IMAGE_WS_CACHE_PREFIX))
            .map((name) => globalThis.caches.delete(name)),
        )
      }
    } catch {
      // Ignore cache deletion failures
    }
  }
}

export function useCachedImageUrl(rawUrl: string | undefined): UseCachedImageResult {
  const info = classifyImageCacheUrl(rawUrl)
  const normalized = info?.normalized
  const scope = info?.scope
  const cacheKey = info?.cacheKey

  const computeInitial = useCallback((): {
    forUrl: string
    src: string | undefined
    isCached: boolean
    triedFallback: boolean
    failed: boolean
  } => {
    if (!normalized || !scope || !cacheKey) {
      return { forUrl: '', src: undefined, isCached: false, triedFallback: false, failed: false }
    }
    if (scope === 'inline') {
      return { forUrl: normalized, src: normalized, isCached: true, triedFallback: false, failed: false }
    }
    const memHit = getCachedImageUrlSync(normalized)
    if (memHit) {
      return { forUrl: normalized, src: memHit, isCached: true, triedFallback: false, failed: false }
    }
    if (!hasImageCacheApi() || isInFailedCooldown(cacheKey)) {
      return { forUrl: normalized, src: normalized, isCached: false, triedFallback: true, failed: false }
    }
    return { forUrl: normalized, src: undefined, isCached: false, triedFallback: false, failed: false }
  }, [cacheKey, normalized, scope])

  const [state, setState] = useState(computeInitial)

  const effective = state.forUrl === (normalized ?? '') ? state : computeInitial()

  useEffect(() => {
    if (!normalized || !scope || !cacheKey) return
    if (scope === 'inline') return

    const memHit = getCachedImageUrlSync(normalized)
    if (memHit) {
      setState((prev) =>
        prev.forUrl === normalized && prev.src === memHit && prev.isCached
          ? prev
          : { forUrl: normalized, src: memHit, isCached: true, triedFallback: false, failed: false },
      )
      return
    }

    if (!hasImageCacheApi() || isInFailedCooldown(cacheKey)) {
      setState((prev) =>
        prev.forUrl === normalized && prev.src === normalized
          ? prev
          : { forUrl: normalized, src: normalized, isCached: false, triedFallback: true, failed: false },
      )
      return
    }

    let cancelled = false
    void resolveCachedImageUrl(normalized).then((objectUrl) => {
      if (cancelled) return
      if (objectUrl) {
        setState({
          forUrl: normalized,
          src: objectUrl,
          isCached: true,
          triedFallback: false,
          failed: false,
        })
      } else {
        setState({
          forUrl: normalized,
          src: normalized,
          isCached: false,
          triedFallback: true,
          failed: false,
        })
      }
    })
    return () => {
      cancelled = true
    }
  }, [cacheKey, normalized, scope])

  useEffect(() => {
    if (!normalized || !effective.isCached || !effective.src || scope === 'inline') return
    return retainMemoryEntry(normalized, effective.src)
  }, [effective.isCached, effective.src, normalized, scope])

  const handleError = useCallback(() => {
    if (!normalized) return
    if (effective.isCached && scope !== 'inline' && !effective.triedFallback) {
      void invalidateCachedImage(normalized)
      setState({
        forUrl: normalized,
        src: normalized,
        isCached: false,
        triedFallback: true,
        failed: false,
      })
      return
    }
    setState({
      forUrl: normalized,
      src: effective.src,
      isCached: false,
      triedFallback: true,
      failed: true,
    })
  }, [effective.isCached, effective.src, effective.triedFallback, normalized, scope])

  return {
    src: effective.failed ? undefined : effective.src,
    isCached: effective.isCached,
    failed: effective.failed,
    handleError,
  }
}
