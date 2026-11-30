import { test } from 'vitest'
import assert from 'node:assert/strict'
import { clearBannerSearchCache, searchPublicBannerPhotos } from './banner-search.ts'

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

test('searchPublicBannerPhotos falls back gracefully to curated photos when offline', async () => {
  clearBannerSearchCache()
  const res = await searchPublicBannerPhotos('雪山', {
    fetchImpl: (async () => {
      throw new Error('network down')
    }) as typeof fetch,
    unsplashAccessKey: '',
    skipCache: true,
  })
  assert.equal(res.source, 'curated')
  assert.ok(res.items.some((item) => item.id === 'photo-misty-peaks'))
})
