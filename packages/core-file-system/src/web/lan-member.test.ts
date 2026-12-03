/** @vitest-environment jsdom */
import assert from 'node:assert/strict'
import { createElement } from 'react'
import { MemoryRouter } from 'react-router-dom'
import { cleanup, render, waitFor } from '@testing-library/react'
import { afterEach, test, vi } from 'vitest'
import { LAN_MEMBER_KEY, readLanMemberId } from './lan-member.ts'
import { ShareRoot } from './share-page.tsx'

afterEach(() => {
  cleanup()
  vi.restoreAllMocks()
  localStorage.clear()
})

test('share visitors keep a stable random id in localStorage and regenerate corrupted values', () => {
  const first = readLanMemberId()
  const second = readLanMemberId()
  assert.equal(first, second)
  assert.ok(first.length >= 8)
  assert.equal(localStorage.getItem(LAN_MEMBER_KEY), first)

  // Corrupted/short stored value is replaced with a fresh valid ID
  localStorage.setItem(LAN_MEMBER_KEY, 'bad!')
  const regenerated = readLanMemberId()
  assert.notEqual(regenerated, 'bad!')
  assert.ok(/^[0-9a-zA-Z._-]{8,80}$/.test(regenerated))
  assert.equal(localStorage.getItem(LAN_MEMBER_KEY), regenerated)
})

test('ShareRoot sends the x-lan-member header on share snapshot requests', async () => {
  const expectedId = readLanMemberId()
  const seenHeaders: Array<Record<string, string>> = []
  vi.spyOn(globalThis, 'fetch').mockImplementation(async (_input, init) => {
    const hdrs = new Headers(init?.headers)
    seenHeaders.push({
      lanMember: hdrs.get('x-lan-member') ?? '',
    })
    return new Response(JSON.stringify({ error: 'not found' }), {
      status: 404,
      headers: { 'content-type': 'application/json' },
    })
  })

  render(createElement(MemoryRouter, { initialEntries: ['/share/tok-lan-1'] }, createElement(ShareRoot)))

  await waitFor(() => {
    assert.ok(seenHeaders.length >= 1)
  })
  assert.equal(seenHeaders[0]?.lanMember, expectedId)
})
