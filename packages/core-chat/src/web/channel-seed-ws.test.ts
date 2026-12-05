/** @vitest-environment jsdom */
import assert from 'node:assert/strict'
import { afterEach, test } from 'vitest'
import { resetChannelSeed, seedChannelFetches } from './channel-seed.ts'
import { bindChannelRealtimeWithStore } from './channel-ws-sync.ts'
import { createEmptyChannelStoreState, type ChannelStoreState } from './channel-state-helpers.ts'
import type { ChannelMessageView } from '../shared/channel-types.ts'

afterEach(() => {
  resetChannelSeed()
  localStorage.clear()
})

test('seedChannelFetches skips /api/channels when unauthenticated to prevent 401 on marketing pages', () => {
  const prevFetch = globalThis.fetch
  const calls: string[] = []
  globalThis.fetch = (async (input: RequestInfo | URL) => {
    calls.push(String(input))
    return new Response(JSON.stringify({ channels: [] }), { status: 200 })
  }) as typeof fetch

  try {
    localStorage.removeItem('biu.account.token')
    seedChannelFetches('/')
    seedChannelFetches('/channels/ch-1')
    assert.equal(calls.length, 0)

    localStorage.setItem('biu.account.token', 'tok_authed')
    seedChannelFetches('/channels/ch-1')
    assert.equal(calls.includes('/api/channels'), true)
    assert.equal(calls.includes('/api/channels/ch-1'), true)
  } finally {
    globalThis.fetch = prevFetch
  }
})

test('bindChannelRealtimeWithStore batches bursty channel/message & channel/typing frames on rAF and reloads on ws/reconnect', async () => {
  const handlers = new Map<string, (payload: unknown) => void>()
  let state: ChannelStoreState = createEmptyChannelStoreState()
  let setStateCalls = 0
  let reloadCalls = 0

  const stop = bindChannelRealtimeWithStore(
    {
      setState(updater) {
        setStateCalls += 1
        state = updater(state)
      },
      resetStore() {
        state = createEmptyChannelStoreState()
      },
      reloadChannels() {
        reloadCalls += 1
      },
    },
    {
      onMessage(type, handler) {
        handlers.set(type, handler)
        return () => handlers.delete(type)
      },
    },
  )

  try {
    const onMessage = handlers.get('channel/message')
    const onTyping = handlers.get('channel/typing')
    const onReconnect = handlers.get('ws/reconnect')
    assert.ok(onMessage && onTyping && onReconnect)

    // Fire 10 bursty messages + 5 typing events in the same frame
    for (let i = 1; i <= 10; i += 1) {
      const msg: Partial<ChannelMessageView> = {
        id: `m_${i}`,
        channelId: 'ch_1',
        seq: i,
        senderType: 'account',
        senderId: 'u_1',
        senderName: 'Ada',
        text: `hello ${i}`,
        mentions: [],
        attachments: [],
        reactions: [],
        createdAt: 1000 + i,
      }
      onMessage({ message: msg })
    }
    for (let i = 1; i <= 5; i += 1) {
      onTyping({ channelId: 'ch_1', accountId: 'u_2', accountName: 'Bob', ts: Date.now() })
    }

    // Wait for single rAF flush
    await new Promise((resolve) => setTimeout(resolve, 40))
    assert.equal(setStateCalls, 1, 'bursty channel/message + channel/typing must collapse into 1 batched setState')
    assert.equal(state.typingByChannel.ch_1?.length, 1)
    assert.equal(state.typingByChannel.ch_1?.[0]?.accountId, 'u_2')

    // Reconnect triggers channel reload
    onReconnect({ reason: 'reconnect' })
    assert.equal(reloadCalls, 1)
  } finally {
    stop()
  }
})
