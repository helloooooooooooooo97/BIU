import assert from 'node:assert/strict'
import { afterEach, describe, it } from 'vitest'
import { invalidateApiInflight } from '@biu/web-client/api-client'
import { COMMENT_LIST_COLUMNS, fetchComments } from './comment-store.ts'

describe('comment-store fetchComments', () => {
  afterEach(() => {
    invalidateApiInflight()
  })

  it('requests includeSchema=0 with projected columns and deduplicates concurrent GETs via apiJson', async () => {
    const prevFetch = globalThis.fetch
    const urls: string[] = []
    let release!: () => void
    const gate = new Promise<void>((resolve) => {
      release = resolve
    })
    globalThis.fetch = (async (input: RequestInfo | URL) => {
      urls.push(String(input))
      await gate
      return new Response(
        JSON.stringify({
          items: [
            {
              id: 'cmt_1',
              body: '需要确认这里',
              targetPath: '/pages/p1',
              threadId: 'cmt_1',
              parentId: '',
              status: 'open',
              anchor: JSON.stringify({ blockId: 'b1', quote: '原文', prefix: '', suffix: '', offset: 0 }),
              author: 'Alice',
              createdAt: 1000,
              updatedAt: 2000,
            },
          ],
        }),
        { status: 200, headers: { 'content-type': 'application/json' } },
      )
    }) as typeof globalThis.fetch

    try {
      const p1 = fetchComments('/pages/p1')
      const p2 = fetchComments('/pages/p1')
      release()
      const [r1, r2] = await Promise.all([p1, p2])

      // Singleflight dedupe: only 1 network request
      assert.equal(urls.length, 1)
      const parsed = new URL(urls[0]!, 'http://localhost')
      assert.equal(parsed.pathname, '/api/db/list')
      assert.equal(parsed.searchParams.get('path'), '/comments')
      assert.equal(parsed.searchParams.get('limit'), '500')
      assert.equal(parsed.searchParams.get('includeSchema'), '0')
      assert.equal(parsed.searchParams.get('columns'), COMMENT_LIST_COLUMNS.join(','))
      assert.equal(parsed.searchParams.get('filter'), JSON.stringify({ targetPath: '/pages/p1' }))

      assert.equal(r1.length, 1)
      assert.equal(r1[0]?.id, 'cmt_1')
      assert.equal(r1[0]?.body, '需要确认这里')
      assert.deepEqual(r2, r1)

      // Fresh reload bypasses post-completion hold cache
      const r3 = await fetchComments('/pages/p1', undefined, { fresh: true })
      assert.equal(urls.length, 2)
      assert.equal(r3.length, 1)
    } finally {
      globalThis.fetch = prevFetch
    }
  })

  it('returns empty array on non-OK HTTP status', async () => {
    const prevFetch = globalThis.fetch
    globalThis.fetch = (async () =>
      new Response(JSON.stringify({ error: 'forbidden' }), {
        status: 403,
        headers: { 'content-type': 'application/json' },
      })) as typeof globalThis.fetch
    try {
      const items = await fetchComments('/pages/secret')
      assert.deepEqual(items, [])
    } finally {
      globalThis.fetch = prevFetch
    }
  })
})
