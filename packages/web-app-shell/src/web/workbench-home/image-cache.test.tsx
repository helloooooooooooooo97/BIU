import { Blob as NodeBlob } from 'node:buffer'
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest'
import { act, cleanup, fireEvent, render, waitFor } from '@testing-library/react'
import { resetWorkspaceClientCaches, setActiveWorkspaceScope } from '@biu/web-client/cache'
import {
  DEFAULT_IMAGE_CACHE_TTL_MS,
  HOME_IMAGE_CACHE_NAME,
  HOME_IMAGE_WS_CACHE_PREFIX,
  MAX_MEMORY_OBJECT_URLS,
  MAX_PERSISTED_IMAGE_ENTRIES,
  classifyImageCacheUrl,
  clearHomeImageCache,
  getCachedImageUrlSync,
  invalidateCachedImage,
  primeCachedImageBlob,
  resolveCachedImageUrl,
} from './image-cache.ts'
import { HomeBackdropLayer, RecentCardCover } from './visual-layers.tsx'

interface FakeCacheEntry {
  response: Response
}

function createMemoryCacheStorage(opts?: { throwOnPut?: Error; throwOnOpen?: Error }) {
  const buckets = new Map<string, Map<string, FakeCacheEntry>>()

  const toKey = (req: RequestInfo | URL): string =>
    typeof req === 'string' ? req : req instanceof URL ? req.toString() : req.url

  const open = vi.fn(async (name: string) => {
    if (opts?.throwOnOpen) throw opts.throwOnOpen
    let bucket = buckets.get(name)
    if (!bucket) {
      bucket = new Map()
      buckets.set(name, bucket)
    }
    const cache: Cache = {
      add: async () => {
        throw new Error('not implemented')
      },
      addAll: async () => {
        throw new Error('not implemented')
      },
      delete: async (req) => bucket!.delete(toKey(req)),
      keys: async () => [...bucket!.keys()].map((url) => new Request(url)),
      match: async (req) => {
        const hit = bucket!.get(toKey(req))
        return hit ? hit.response.clone() : undefined
      },
      matchAll: async () => [...bucket!.values()].map((e) => e.response.clone()),
      put: async (req, res) => {
        if (opts?.throwOnPut) throw opts.throwOnPut
        bucket!.set(toKey(req), { response: res.clone() })
      },
    }
    return cache
  })

  const storage: CacheStorage = {
    open,
    delete: async (name) => buckets.delete(name),
    has: async (name) => buckets.has(name),
    keys: async () => [...buckets.keys()],
    match: async (req) => {
      const key = toKey(req)
      for (const bucket of buckets.values()) {
        const hit = bucket.get(key)
        if (hit) return hit.response.clone()
      }
      return undefined
    },
  }

  return { storage, buckets, open }
}

function makeImageResponse(bytes = 'png-bytes', contentType = 'image/png'): Response {
  return new Response(bytes, {
    status: 200,
    headers: { 'content-type': contentType },
  })
}

function makeBlob(bytes: string, type = 'image/jpeg'): Blob {
  return new NodeBlob([bytes], { type }) as unknown as Blob
}

describe('home image cache (Cache API + memory ObjectURL LRU)', () => {
  let createObjectURLSpy: ReturnType<typeof vi.fn>
  let revokeObjectURLSpy: ReturnType<typeof vi.fn>
  let origCreateObjectURL: PropertyDescriptor | undefined
  let origRevokeObjectURL: PropertyDescriptor | undefined
  let nextBlobId = 0

  beforeEach(async () => {
    nextBlobId = 0
    origCreateObjectURL = Object.getOwnPropertyDescriptor(URL, 'createObjectURL')
    origRevokeObjectURL = Object.getOwnPropertyDescriptor(URL, 'revokeObjectURL')
    createObjectURLSpy = vi.fn(() => `blob:mock-${++nextBlobId}`)
    revokeObjectURLSpy = vi.fn()
    Object.defineProperty(URL, 'createObjectURL', {
      configurable: true,
      writable: true,
      value: createObjectURLSpy,
    })
    Object.defineProperty(URL, 'revokeObjectURL', {
      configurable: true,
      writable: true,
      value: revokeObjectURLSpy,
    })
    setActiveWorkspaceScope('ws-a')
    await clearHomeImageCache({ includePersisted: true })
  })

  afterEach(async () => {
    cleanup()
    await clearHomeImageCache({ includePersisted: true })
    if (origCreateObjectURL) Object.defineProperty(URL, 'createObjectURL', origCreateObjectURL)
    else delete (URL as unknown as Record<string, unknown>).createObjectURL
    if (origRevokeObjectURL) Object.defineProperty(URL, 'revokeObjectURL', origRevokeObjectURL)
    else delete (URL as unknown as Record<string, unknown>).revokeObjectURL
    vi.restoreAllMocks()
    vi.unstubAllGlobals()
    setActiveWorkspaceScope('')
  })

  test('classifies URLs safely and strips only hash fragment', () => {
    expect(classifyImageCacheUrl('')).toBeNull()
    expect(classifyImageCacheUrl('javascript:alert(1)')).toBeNull()
    expect(classifyImageCacheUrl('data:image/png;base64,abc')?.scope).toBe('inline')
    expect(classifyImageCacheUrl('blob:https://example.com/123')?.scope).toBe('inline')
    expect(classifyImageCacheUrl('/api/db/file/hash-123.webp#frag')).toEqual({
      normalized: '/api/db/file/hash-123.webp',
      scope: 'api',
      cacheKey: 'api:ws-a:/api/db/file/hash-123.webp',
    })
    expect(
      classifyImageCacheUrl('https://images.unsplash.com/photo-1?w=1800&q=82#top'),
    ).toEqual({
      normalized: 'https://images.unsplash.com/photo-1?w=1800&q=82',
      scope: 'remote',
      cacheKey: 'remote:https://images.unsplash.com/photo-1?w=1800&q=82',
    })
  })

  test('cache miss fetches once (singleflight), persists to Cache API, and reuses memory ObjectURL', async () => {
    const cacheStorage = createMemoryCacheStorage()
    vi.stubGlobal('caches', cacheStorage.storage)

    const url = 'https://images.unsplash.com/photo-1506905925346-21bda4d32df4?w=1800&q=82'
    const fetchSpy = vi.spyOn(globalThis, 'fetch').mockResolvedValue(makeImageResponse())

    const [first, second] = await Promise.all([
      resolveCachedImageUrl(url),
      resolveCachedImageUrl(url),
    ])

    expect(first).toBe('blob:mock-1')
    expect(second).toBe('blob:mock-1')
    expect(fetchSpy).toHaveBeenCalledTimes(1)
    expect(getCachedImageUrlSync(url)).toBe('blob:mock-1')

    // Stored in persistent remote bucket
    expect(cacheStorage.buckets.get(HOME_IMAGE_CACHE_NAME)?.size).toBe(1)

    // Subsequent call returns memory ObjectURL immediately with zero network or cache read
    const third = await resolveCachedImageUrl(url)
    expect(third).toBe('blob:mock-1')
    expect(fetchSpy).toHaveBeenCalledTimes(1)
    expect(createObjectURLSpy).toHaveBeenCalledTimes(1)
  })

  test('persisted Cache API hit restores ObjectURL across memory clears with zero network fetch', async () => {
    const cacheStorage = createMemoryCacheStorage()
    vi.stubGlobal('caches', cacheStorage.storage)

    const url = 'https://images.unsplash.com/photo-1541185933-ef5d8ed016c2?w=1800&q=82'
    const fetchSpy = vi.spyOn(globalThis, 'fetch').mockResolvedValue(makeImageResponse('rocket'))

    const initial = await resolveCachedImageUrl(url)
    expect(initial).toBe('blob:mock-1')
    expect(fetchSpy).toHaveBeenCalledTimes(1)

    // Simulate reload: clear only memory ObjectURL cache, keep Cache API intact
    await clearHomeImageCache({ includePersisted: false })
    expect(getCachedImageUrlSync(url)).toBeNull()
    expect(revokeObjectURLSpy).toHaveBeenCalledWith('blob:mock-1')

    const restored = await resolveCachedImageUrl(url)
    expect(restored).toBe('blob:mock-2')
    expect(fetchSpy).toHaveBeenCalledTimes(1)
  })

  test('expired Cache API entry is deleted and re-fetched', async () => {
    const cacheStorage = createMemoryCacheStorage()
    vi.stubGlobal('caches', cacheStorage.storage)

    const url = 'https://images.unsplash.com/photo-expiring?w=1800'
    const cache = await cacheStorage.storage.open(HOME_IMAGE_CACHE_NAME)
    await cache.put(
      url,
      new Response('stale', {
        status: 200,
        headers: {
          'content-type': 'image/png',
          'x-biu-cached-at': String(Date.now() - DEFAULT_IMAGE_CACHE_TTL_MS - 5_000),
        },
      }),
    )

    const fetchSpy = vi.spyOn(globalThis, 'fetch').mockResolvedValue(makeImageResponse('fresh'))
    const result = await resolveCachedImageUrl(url)
    expect(result).toBe('blob:mock-1')
    expect(fetchSpy).toHaveBeenCalledTimes(1)
  })

  test('gracefully falls back when Cache API is missing or throws quota errors', async () => {
    const url = 'https://images.unsplash.com/photo-no-cache'

    // 1. Cache API unavailable
    vi.stubGlobal('caches', undefined)
    const fetchSpy = vi.spyOn(globalThis, 'fetch').mockResolvedValue(makeImageResponse())
    expect(await resolveCachedImageUrl(url)).toBeNull()
    expect(fetchSpy).not.toHaveBeenCalled()

    // 2. Cache API put throws QuotaExceededError: memory cache still works
    const quotaStorage = createMemoryCacheStorage({
      throwOnPut: new DOMException('Quota exceeded', 'QuotaExceededError'),
    })
    vi.stubGlobal('caches', quotaStorage.storage)
    const resolved = await resolveCachedImageUrl(url)
    expect(resolved).toBe('blob:mock-1')
    expect(getCachedImageUrlSync(url)).toBe('blob:mock-1')
  })

  test('rejects opaque, non-2xx, and non-image responses without caching broken blobs', async () => {
    const cacheStorage = createMemoryCacheStorage()
    vi.stubGlobal('caches', cacheStorage.storage)

    const htmlUrl = 'https://example.com/not-an-image'
    const failUrl = 'https://example.com/missing.png'
    const opaqueUrl = 'https://example.com/opaque.png'

    vi.spyOn(globalThis, 'fetch').mockImplementation(async (input) => {
      const target = String(input)
      if (target === htmlUrl) {
        return new Response('<html>oops</html>', {
          status: 200,
          headers: { 'content-type': 'text/html' },
        })
      }
      if (target === failUrl) {
        return new Response('not found', { status: 404 })
      }
      const opaque = makeImageResponse()
      Object.defineProperty(opaque, 'type', { value: 'opaque' })
      return opaque
    })

    expect(await resolveCachedImageUrl(htmlUrl)).toBeNull()
    expect(await resolveCachedImageUrl(failUrl)).toBeNull()
    expect(await resolveCachedImageUrl(opaqueUrl)).toBeNull()
    expect(cacheStorage.buckets.get(HOME_IMAGE_CACHE_NAME)?.size ?? 0).toBe(0)
  })

  test('data: and blob: URLs bypass fetch and Cache API', async () => {
    const cacheStorage = createMemoryCacheStorage()
    vi.stubGlobal('caches', cacheStorage.storage)
    const fetchSpy = vi.spyOn(globalThis, 'fetch')

    const dataUrl = 'data:image/webp;base64,AAAA'
    const blobUrl = 'blob:https://example.com/existing'
    expect(getCachedImageUrlSync(dataUrl)).toBe(dataUrl)
    expect(await resolveCachedImageUrl(dataUrl)).toBe(dataUrl)
    expect(await resolveCachedImageUrl(blobUrl)).toBe(blobUrl)
    expect(fetchSpy).not.toHaveBeenCalled()
    expect(cacheStorage.open).not.toHaveBeenCalled()
  })

  test('memory LRU evicts oldest unreferenced ObjectURL and revokes it', async () => {
    const cacheStorage = createMemoryCacheStorage()
    vi.stubGlobal('caches', cacheStorage.storage)

    for (let i = 0; i < MAX_MEMORY_OBJECT_URLS + 3; i++) {
      const url = `https://images.unsplash.com/photo-${i}.jpg`
      await primeCachedImageBlob(url, makeBlob(`img-${i}`, 'image/jpeg'))
    }

    expect(getCachedImageUrlSync('https://images.unsplash.com/photo-0.jpg')).toBeNull()
    expect(getCachedImageUrlSync('https://images.unsplash.com/photo-1.jpg')).toBeNull()
    expect(getCachedImageUrlSync('https://images.unsplash.com/photo-2.jpg')).toBeNull()
    expect(
      getCachedImageUrlSync(`https://images.unsplash.com/photo-${MAX_MEMORY_OBJECT_URLS + 2}.jpg`),
    ).toBeTruthy()
    expect(revokeObjectURLSpy).toHaveBeenCalledWith('blob:mock-1')
    expect(revokeObjectURLSpy).toHaveBeenCalledWith('blob:mock-2')
    expect(revokeObjectURLSpy).toHaveBeenCalledWith('blob:mock-3')
  })

  test('persisted Cache API prunes oldest entries past maxPersistedEntries', async () => {
    const cacheStorage = createMemoryCacheStorage()
    vi.stubGlobal('caches', cacheStorage.storage)
    const cache = await cacheStorage.storage.open(HOME_IMAGE_CACHE_NAME)

    for (let i = 0; i < MAX_PERSISTED_IMAGE_ENTRIES; i++) {
      const url = `https://images.unsplash.com/seed-${i}.jpg`
      await cache.put(
        url,
        new Response(`s-${i}`, {
          status: 200,
          headers: {
            'content-type': 'image/jpeg',
            'x-biu-cached-at': String(1_000 + i),
          },
        }),
      )
    }

    await primeCachedImageBlob(
      'https://images.unsplash.com/seed-newest.jpg',
      makeBlob('newest', 'image/jpeg'),
    )

    await waitFor(() => {
      const bucket = cacheStorage.buckets.get(HOME_IMAGE_CACHE_NAME)
      expect(bucket?.size).toBe(MAX_PERSISTED_IMAGE_ENTRIES)
      expect(bucket?.has('https://images.unsplash.com/seed-0.jpg')).toBe(false)
      expect(bucket?.has('https://images.unsplash.com/seed-newest.jpg')).toBe(true)
    })
  })

  test('isolates /api/ images by workspace scope and preserves public remote cache on switch', async () => {
    const cacheStorage = createMemoryCacheStorage()
    vi.stubGlobal('caches', cacheStorage.storage)

    const remoteUrl = 'https://images.unsplash.com/shared-preset.jpg'
    const apiUrl = '/api/db/file/custom-cover.webp'
    await primeCachedImageBlob(remoteUrl, makeBlob('remote', 'image/jpeg'))
    await primeCachedImageBlob(apiUrl, makeBlob('ws-a-cover', 'image/webp'))

    expect(cacheStorage.buckets.has(`${HOME_IMAGE_WS_CACHE_PREFIX}ws-a:v1`)).toBe(true)

    // Switch workspace -> clears api memory entry, keeps public remote memory entry
    setActiveWorkspaceScope('ws-b')
    expect(getCachedImageUrlSync(remoteUrl)).toBeTruthy()
    expect(getCachedImageUrlSync(apiUrl)).toBeNull()

    // Explicit resetWorkspaceClientCaches keeps behavior consistent
    resetWorkspaceClientCaches()
    expect(getCachedImageUrlSync(remoteUrl)).toBeTruthy()
  })

  test('HomeBackdropLayer and RecentCardCover reuse cached ObjectURL and fall back on error', async () => {
    const cacheStorage = createMemoryCacheStorage()
    vi.stubGlobal('caches', cacheStorage.storage)

    const backdropUrl = 'https://images.unsplash.com/backdrop-test.jpg'
    const coverUrl = 'https://images.unsplash.com/cover-test.jpg'
    const fetchSpy = vi.spyOn(globalThis, 'fetch').mockImplementation(async () => makeImageResponse())

    const firstMount = render(
      <>
        <HomeBackdropLayer
          backdrop={{
            presetId: 'misty-peaks',
            kind: 'image',
            mode: 'fade',
            imageUrl: backdropUrl,
            fallbackBg: 'linear-gradient(#000, #111)',
            positionY: 36,
            isActive: true,
            isImage: true,
          }}
        />
        <RecentCardCover
          kind="view"
          banner={{ kind: 'image', url: coverUrl, positionY: 50 }}
        />
      </>,
    )

    await waitFor(() => {
      const backdropImg = firstMount.container.querySelector('img.workbench-home-backdrop-img')
      const coverImg = firstMount.container.querySelector('img.workbench-home-recent-cover-img')
      expect(backdropImg?.getAttribute('src')).toBe('blob:mock-1')
      expect(coverImg?.getAttribute('src')).toBe('blob:mock-2')
    })
    expect(fetchSpy).toHaveBeenCalledTimes(2)

    // Remounting Home reuses memory ObjectURL synchronously with zero extra network requests
    firstMount.unmount()
    const secondMount = render(
      <>
        <HomeBackdropLayer
          backdrop={{
            presetId: 'misty-peaks',
            kind: 'image',
            mode: 'fade',
            imageUrl: backdropUrl,
            fallbackBg: 'linear-gradient(#000, #111)',
            positionY: 36,
            isActive: true,
            isImage: true,
          }}
        />
        <RecentCardCover
          kind="view"
          banner={{ kind: 'image', url: coverUrl, positionY: 50 }}
        />
      </>,
    )

    expect(
      secondMount.container.querySelector('img.workbench-home-backdrop-img')?.getAttribute('src'),
    ).toBe('blob:mock-1')
    expect(
      secondMount.container.querySelector('img.workbench-home-recent-cover-img')?.getAttribute('src'),
    ).toBe('blob:mock-2')
    expect(fetchSpy).toHaveBeenCalledTimes(2)

    // Corrupt cached blob error invalidates cache and falls back once to raw URL, then hides on second error
    const backdropImg = secondMount.container.querySelector('img.workbench-home-backdrop-img')!
    await act(async () => {
      fireEvent.error(backdropImg)
    })
    await waitFor(() => {
      expect(
        secondMount.container.querySelector('img.workbench-home-backdrop-img')?.getAttribute('src'),
      ).toBe(backdropUrl)
    })
    expect(getCachedImageUrlSync(backdropUrl)).toBeNull()

    await act(async () => {
      fireEvent.error(secondMount.container.querySelector('img.workbench-home-backdrop-img')!)
    })
    expect(secondMount.container.querySelector('img.workbench-home-backdrop-img')).toBeNull()

    // Direct invalidation helper removes from both memory and Cache API
    await invalidateCachedImage(coverUrl)
    expect(getCachedImageUrlSync(coverUrl)).toBeNull()
    expect(cacheStorage.buckets.get(HOME_IMAGE_CACHE_NAME)?.has(coverUrl)).toBe(false)
  })

  test('does not revoke an evicted ObjectURL while a mounted component still holds a reference', async () => {
    const cacheStorage = createMemoryCacheStorage()
    vi.stubGlobal('caches', cacheStorage.storage)

    const pinnedUrl = 'https://images.unsplash.com/pinned-backdrop.jpg'
    await primeCachedImageBlob(pinnedUrl, makeBlob('pinned', 'image/jpeg'))

    const view = render(
      <HomeBackdropLayer
        backdrop={{
          presetId: 'misty-peaks',
          kind: 'image',
          mode: 'fade',
          imageUrl: pinnedUrl,
          fallbackBg: 'linear-gradient(#000, #111)',
          positionY: 36,
          isActive: true,
          isImage: true,
        }}
      />,
    )

    expect(view.container.querySelector('img.workbench-home-backdrop-img')?.getAttribute('src')).toBe(
      'blob:mock-1',
    )

    // Evict via memory LRU churn while component is still mounted
    for (let i = 0; i < MAX_MEMORY_OBJECT_URLS + 1; i++) {
      await primeCachedImageBlob(
        `https://images.unsplash.com/churn-${i}.jpg`,
        makeBlob(`c-${i}`, 'image/jpeg'),
      )
    }

    // Still mounted -> must NOT be revoked yet
    expect(revokeObjectURLSpy).not.toHaveBeenCalledWith('blob:mock-1')

    // Unmount -> refCount drops to 0 -> revoked cleanly
    view.unmount()
    expect(revokeObjectURLSpy).toHaveBeenCalledWith('blob:mock-1')
  })
})
