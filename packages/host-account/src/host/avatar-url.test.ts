import assert from 'node:assert/strict'
import { describe, it } from 'vitest'
import { decodeBase64AvatarDataUrl, toAccountAvatarUrl } from './avatar-url.ts'

describe('account avatar URL conversion', () => {
  it('keeps short/non-base64 avatars unchanged and converts large base64 images to immutable URLs', () => {
    assert.equal(toAccountAvatarUrl('', 'acc-1', 'ws-1'), '')
    assert.equal(toAccountAvatarUrl('https://cdn.example.com/a.png', 'acc-1', 'ws-1'), 'https://cdn.example.com/a.png')
    assert.equal(toAccountAvatarUrl('data:image/png;base64,iVBORw0KGgo=', 'acc-1', 'ws-1'), 'data:image/png;base64,iVBORw0KGgo=')

    const rawBytes = Buffer.alloc(12 * 1024, 0xab)
    const dataUrl = `data:image/jpeg;base64,${rawBytes.toString('base64')}`
    const url = toAccountAvatarUrl(dataUrl, 'acc-1', 'ws-1')
    assert.match(url, /^\/api\/account\/avatar\/acc-1\?ws=ws-1&v=[0-9a-f]{12}$/)
    assert.ok(url.length < 90)

    const decoded = decodeBase64AvatarDataUrl(dataUrl)
    assert.ok(decoded)
    assert.equal(decoded.contentType, 'image/jpeg')
    assert.deepEqual(decoded.body, rawBytes)
    assert.equal(url.endsWith(`v=${decoded.hash}`), true)
  })
})
