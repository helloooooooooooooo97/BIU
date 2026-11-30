import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'vitest'
import assert from 'node:assert/strict'
import { clearBannerSearchCache, resolveProxyUrlForTarget, searchPublicBannerPhotos } from './banner-search.ts'

test('searchPublicBannerPhotos returns curated photography on empty query without network call', async () => {
  clearBannerSearchCache()
  let called = false
  const res = await searchPublicBannerPhotos('', {
    fetchImpl: (async () => {
      called = true
      throw new Error('should not fetch')
    }) as typeof fetch,
  })
  assert.equal(called, false)
  assert.equal(res.source, 'curated')
  assert.ok(res.items.length >= 10)
})

test('searchPublicBannerPhotos queries Wikimedia Commons and filters landscape bitmap photos', async () => {
  clearBannerSearchCache()
  let requestedUrl = ''
  const mockFetch = (async (input: RequestInfo | URL) => {
    requestedUrl = String(input)
    return new Response(
      JSON.stringify({
        query: {
          pages: {
            '1': {
              pageid: 1,
              title: 'File:Alpine_Lake_Sunset.jpg',
              imageinfo: [
                {
                  url: 'https://upload.wikimedia.org/wikipedia/commons/a/aa/Alpine_Lake_Sunset.jpg',
                  thumburl: 'https://upload.wikimedia.org/wikipedia/commons/thumb/a/aa/Alpine_Lake_Sunset.jpg/1600px-Alpine_Lake_Sunset.jpg',
                  mime: 'image/jpeg',
                  width: 2400,
                  height: 1200,
                  extmetadata: {
                    Artist: { value: '<a href="https://example.com">Jane Doe</a>' },
                    ObjectName: { value: 'Alpine Lake Sunset' },
                  },
                },
              ],
            },
            '2': {
              pageid: 2,
              title: 'File:Portrait_Image.jpg',
              imageinfo: [
                {
                  url: 'https://upload.wikimedia.org/wikipedia/commons/b/bb/Portrait.jpg',
                  mime: 'image/jpeg',
                  width: 800,
                  height: 1200,
                },
              ],
            },
          },
        },
      }),
      { status: 200, headers: { 'content-type': 'application/json' } },
    )
  }) as typeof fetch

  const res = await searchPublicBannerPhotos('雪山', {
    fetchImpl: mockFetch,
    unsplashAccessKey: '',
    skipCache: true,
  })
  assert.match(requestedUrl, /commons\.wikimedia\.org/)
  assert.match(requestedUrl, /snow\+mountain\+landscape/)
  assert.equal(res.source, 'wikimedia')
  assert.ok(res.items.some((item) => item.id === 'wiki-1' && item.credit === 'Jane Doe · Wikimedia'))
  assert.equal(res.items.some((item) => item.id === 'wiki-2'), false)
})

test('searchPublicBannerPhotos uses official Unsplash API when access key is configured', async () => {
  clearBannerSearchCache()
  let authHeader = ''
  const mockFetch = (async (_input: RequestInfo | URL, init?: RequestInit) => {
    authHeader = String((init?.headers as Record<string, string> | undefined)?.Authorization ?? '')
    return new Response(
      JSON.stringify({
        results: [
          {
            id: 'abc123',
            alt_description: 'minimal concrete wall',
            color: '#d4d4d8',
            urls: {
              regular: 'https://images.unsplash.com/photo-test-regular',
              small: 'https://images.unsplash.com/photo-test-small',
            },
            user: { name: 'Alex Studio' },
          },
        ],
      }),
      { status: 200, headers: { 'content-type': 'application/json' } },
    )
  }) as typeof fetch

  const res = await searchPublicBannerPhotos('minimal', {
    fetchImpl: mockFetch,
    unsplashAccessKey: 'demo-key',
    skipCache: true,
  })
  assert.equal(authHeader, 'Client-ID demo-key')
  assert.equal(res.source, 'unsplash')
  assert.ok(res.items.some((item) => item.id === 'unsplash-abc123' && item.credit === 'Alex Studio · Unsplash'))
})

test('searchPublicBannerPhotos falls back gracefully to curated photos when offline and does not cache failures', async () => {
  clearBannerSearchCache()
  let attempts = 0
  const failingFetch = (async () => {
    attempts += 1
    throw new Error('network down')
  }) as typeof fetch

  const first = await searchPublicBannerPhotos('雪山', {
    fetchImpl: failingFetch,
    unsplashAccessKey: '',
    cacheFilePath: null,
  })
  assert.equal(first.source, 'curated')
  assert.ok(first.items.some((item) => item.id === 'photo-misty-peaks'))
  assert.ok(attempts >= 1)

  // 网络恢复后再次查询同一关键词应立即重试并命中远端，不被之前的失败降级锁死缓存
  const recovered = await searchPublicBannerPhotos('雪山', {
    fetchImpl: (async (input: RequestInfo | URL) => {
      const url = String(input)
      if (url.includes('commons.wikimedia.org')) {
        return new Response(JSON.stringify({ query: { pages: {} } }), { status: 200 })
      }
      return new Response(
        JSON.stringify({
          results: [
            {
              id: 'ov-1',
              title: 'Snow Peak Panorama',
              url: 'https://live.staticflickr.com/snow-peak.jpg',
              thumbnail: 'https://api.openverse.org/v1/images/ov-1/thumb/',
              creator: 'Open Photographer',
              width: 1920,
              height: 1080,
            },
          ],
        }),
        { status: 200, headers: { 'content-type': 'application/json' } },
      )
    }) as typeof fetch,
    unsplashAccessKey: '',
    cacheFilePath: null,
  })
  assert.equal(recovered.source, 'openverse')
  assert.ok(recovered.items.some((item) => item.id === 'openverse-ov-1' && item.credit === 'Open Photographer · Openverse'))
})

test('searchPublicBannerPhotos shares persisted cache across restarts and accounts without re-fetching', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'biu-banner-cache-'))
  const cacheFilePath = join(dir, 'banner-search-cache.json')
  try {
    clearBannerSearchCache()
    let calls = 0
    const mockFetch = (async () => {
      calls += 1
      return new Response(
        JSON.stringify({
          query: {
            pages: {
              '9': {
                pageid: 9,
                title: 'File:Minimal_Concrete.jpg',
                imageinfo: [
                  {
                    url: 'https://upload.wikimedia.org/wikipedia/commons/9/99/Minimal_Concrete.jpg',
                    thumburl: 'https://upload.wikimedia.org/wikipedia/commons/thumb/9/99/Minimal_Concrete.jpg/1600px-Minimal_Concrete.jpg',
                    mime: 'image/jpeg',
                    width: 2000,
                    height: 1100,
                  },
                ],
              },
            },
          },
        }),
        { status: 200, headers: { 'content-type': 'application/json' } },
      )
    }) as typeof fetch

    const first = await searchPublicBannerPhotos('极简', {
      fetchImpl: mockFetch,
      unsplashAccessKey: '',
      cacheFilePath,
    })
    assert.equal(first.source, 'wikimedia')
    assert.equal(calls, 1)

    // 模拟进程重启 / 另一账号请求：清空内存缓存后仍从全局共享磁盘缓存直接命中，0 次外网请求
    clearBannerSearchCache()
    const second = await searchPublicBannerPhotos('极简', {
      fetchImpl: (async () => {
        throw new Error('should hit shared disk cache')
      }) as typeof fetch,
      unsplashAccessKey: '',
      cacheFilePath,
    })
    assert.equal(second.source, 'wikimedia')
    assert.ok(second.items.some((item) => item.id === 'wiki-9'))
  } finally {
    clearBannerSearchCache()
    rmSync(dir, { recursive: true, force: true })
  }
})

test('resolveProxyUrlForTarget respects https_proxy and no_proxy env vars', () => {
  assert.equal(
    resolveProxyUrlForTarget('https://commons.wikimedia.org/w/api.php', {
      https_proxy: 'http://127.0.0.1:10814',
    }),
    'http://127.0.0.1:10814/',
  )
  assert.equal(
    resolveProxyUrlForTarget('https://commons.wikimedia.org/w/api.php', {
      https_proxy: 'http://127.0.0.1:10814',
      no_proxy: 'localhost,wikimedia.org',
    }),
    null,
  )
  assert.equal(resolveProxyUrlForTarget('https://commons.wikimedia.org/w/api.php', {}), null)
})
