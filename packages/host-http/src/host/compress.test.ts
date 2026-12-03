import assert from 'node:assert/strict'
import { brotliDecompressSync, gunzipSync } from 'node:zlib'
import { describe, it } from 'vitest'
import { encodeHttpPayload, isCompressibleContentType, mergeVaryHeader, negotiateEncoding } from './compress.ts'

describe('host-http response compression', () => {
  it('negotiates br over gzip and respects q=0 exclusions', () => {
    assert.equal(negotiateEncoding('gzip, deflate, br'), 'br')
    assert.equal(negotiateEncoding('gzip, deflate'), 'gzip')
    assert.equal(negotiateEncoding('br;q=0, gzip;q=0.8'), 'gzip')
    assert.equal(negotiateEncoding('br;q=0, gzip;q=0'), null)
    assert.equal(negotiateEncoding(undefined), null)
  })

  it('compresses text/js/css/json/svg and skips SSE & already-compressed binary types', () => {
    assert.equal(isCompressibleContentType('application/json; charset=utf-8'), true)
    assert.equal(isCompressibleContentType('text/javascript; charset=utf-8'), true)
    assert.equal(isCompressibleContentType('text/css; charset=utf-8'), true)
    assert.equal(isCompressibleContentType('image/svg+xml'), true)
    assert.equal(isCompressibleContentType('text/event-stream'), false)
    assert.equal(isCompressibleContentType('image/jpeg'), false)
    assert.equal(isCompressibleContentType('font/woff2'), false)
  })

  it('skips payloads below 1 KiB and round-trips br/gzip cleanly above threshold', () => {
    const tiny = Buffer.from(JSON.stringify({ ok: true }))
    assert.equal(encodeHttpPayload(tiny, 'application/json', 'br, gzip').encoding, null)

    const sampleJson = Buffer.from(
      JSON.stringify({
        channels: Array.from({ length: 30 }, (_, i) => ({
          id: `ch-${i}`,
          name: `channel-${i}`,
          topic: 'Workspace discussion channel for engineering updates',
          lastMessageText: 'Deployed the latest performance optimizations to staging.',
          unreadCount: i % 5,
        })),
      }),
    )

    const brRes = encodeHttpPayload(sampleJson, 'application/json; charset=utf-8', 'gzip, br')
    assert.equal(brRes.encoding, 'br')
    assert.ok(brRes.body.length < sampleJson.length * 0.4)
    assert.deepEqual(brotliDecompressSync(brRes.body), sampleJson)

    const gzipRes = encodeHttpPayload(sampleJson, 'application/json; charset=utf-8', 'gzip')
    assert.equal(gzipRes.encoding, 'gzip')
    assert.ok(gzipRes.body.length < sampleJson.length * 0.4)
    assert.deepEqual(gunzipSync(gzipRes.body), sampleJson)
  })

  it('merges Vary header without duplicating Accept-Encoding or wiping multi-token headers', () => {
    assert.equal(mergeVaryHeader(undefined, 'Accept-Encoding'), 'Accept-Encoding')
    assert.equal(mergeVaryHeader('Origin', 'Accept-Encoding'), 'Origin, Accept-Encoding')
    assert.equal(mergeVaryHeader('Origin, Accept-Encoding', 'Accept-Encoding'), 'Origin, Accept-Encoding')
    assert.equal(
      mergeVaryHeader('Authorization, Cookie, X-Biu-Workspace-Id', 'Origin', 'Accept-Encoding'),
      'Authorization, Cookie, X-Biu-Workspace-Id, Origin, Accept-Encoding',
    )
    assert.equal(
      mergeVaryHeader(['Authorization, Cookie', 'X-Biu-Workspace-Id'], 'cookie, Accept-Encoding'),
      'Authorization, Cookie, X-Biu-Workspace-Id, Accept-Encoding',
    )
  })
})
