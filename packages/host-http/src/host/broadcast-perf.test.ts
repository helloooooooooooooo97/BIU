import assert from 'node:assert/strict'
import { test } from 'vitest'
import { Context } from 'cordis'
import { MemoryRealtimeDriver } from '@biu/host-drivers-local/realtime'
import { HttpService } from './index.ts'

function makeFakeSocket(bufferedAmount = 0) {
  const sent: string[] = []
  let terminated = false
  return {
    OPEN: 1,
    readyState: 1,
    bufferedAmount,
    sent,
    get terminated() {
      return terminated
    },
    send(data: string) {
      sent.push(data)
    },
    ping() {},
    close() {},
    terminate() {
      terminated = true
    },
    on() {},
  }
}

test('deliverLocalBroadcast skips JSON.stringify when no eligible sockets exist', async () => {
  const ctx = new Context()
  const http = new HttpService(ctx, {
    port: 0,
    host: '127.0.0.1',
    publicDir: '.',
    fallbackPort: false,
    sharePort: 0,
    shareHost: '127.0.0.1',
  })

  const s1 = makeFakeSocket()
  ;(http as unknown as { registerSocket: (s: unknown, m: unknown) => void }).registerSocket(s1, {
    accountId: 'acc-1',
    workspaceId: 'ws-a',
    token: 'tok-1',
  })

  let stringifyCalls = 0
  const origStringify = JSON.stringify
  ;(JSON as unknown as { stringify: typeof JSON.stringify }).stringify = ((
    ...args: Parameters<typeof JSON.stringify>
  ) => {
    stringifyCalls += 1
    return origStringify(...args)
  }) as typeof JSON.stringify

  try {
    // Workspace with no connected sockets should not serialize
    http.broadcast('database', { scope: 'records', path: '/pages/1' }, 'ws-empty', '')
    assert.equal(stringifyCalls, 0)
    assert.equal(s1.sent.length, 0)

    // Matching workspace serializes once
    http.broadcast('database', { scope: 'records', path: '/pages/1' }, 'ws-a', '')
    assert.equal(stringifyCalls, 1)
    assert.equal(s1.sent.length, 1)
  } finally {
    JSON.stringify = origStringify
    await ctx.fiber.dispose()
  }
})

test('broadcastAccounts publishes one realtime event and serializes payload once across multiple online accounts', async () => {
  const ctx = new Context()
  const realtime = new MemoryRealtimeDriver(ctx)
  let publishes = 0
  const origPublish = realtime.publish.bind(realtime)
  realtime.publish = ((channel: string, payload: unknown) => {
    publishes += 1
    return origPublish(channel, payload)
  }) as typeof realtime.publish

  const http = new HttpService(ctx, {
    port: 0,
    host: '127.0.0.1',
    publicDir: '.',
    fallbackPort: false,
    sharePort: 0,
    shareHost: '127.0.0.1',
  })

  const s1 = makeFakeSocket()
  const s2 = makeFakeSocket()
  const s3 = makeFakeSocket()
  ;(http as unknown as { registerSocket: (s: unknown, m: unknown) => void }).registerSocket(s1, {
    accountId: 'acc-1',
    workspaceId: 'ws-a',
    token: 'tok-1',
  })
  ;(http as unknown as { registerSocket: (s: unknown, m: unknown) => void }).registerSocket(s2, {
    accountId: 'acc-2',
    workspaceId: 'ws-a',
    token: 'tok-2',
  })
  ;(http as unknown as { registerSocket: (s: unknown, m: unknown) => void }).registerSocket(s3, {
    accountId: 'acc-2',
    workspaceId: 'ws-a',
    token: 'tok-2',
  })

  let stringifyCalls = 0
  const origStringify = JSON.stringify
  ;(JSON as unknown as { stringify: typeof JSON.stringify }).stringify = ((
    ...args: Parameters<typeof JSON.stringify>
  ) => {
    stringifyCalls += 1
    return origStringify(...args)
  }) as typeof JSON.stringify

  try {
    // 100 target accounts, only acc-1 and acc-2 are online
    const many = Array.from({ length: 100 }, (_, i) => `acc-${i}`)
    http.broadcastAccounts(many, 'channel/message', { text: 'hello' })
    assert.equal(publishes, 1, 'should publish exactly one batched realtime message')
    assert.equal(stringifyCalls, 1, 'should JSON.stringify payload exactly once')
    assert.equal(s1.sent.length, 1)
    assert.equal(s2.sent.length, 1)
    assert.equal(s3.sent.length, 1)

    // All offline accounts -> 0 publishes, 0 stringify
    publishes = 0
    stringifyCalls = 0
    http.broadcastAccounts(['acc-offline-1', 'acc-offline-2'], 'channel/message', { text: 'skip' })
    assert.equal(publishes, 0)
    assert.equal(stringifyCalls, 0)
  } finally {
    JSON.stringify = origStringify
    await ctx.fiber.dispose()
  }
})

test('sweepSockets deduplicates token and membership checks across multi-tab sockets', async () => {
  const ctx = new Context()
  let tokenChecks = 0
  let memberChecks = 0
  ctx.provide('account')
  ctx.set('account', {
    store: {
      accountByTokenAsync: async (tok: string) => {
        tokenChecks += 1
        return { id: tok.replace('tok-', 'acc-') }
      },
      isMemberAsync: async () => {
        memberChecks += 1
        return true
      },
    },
  } as never)

  const http = new HttpService(ctx, {
    port: 0,
    host: '127.0.0.1',
    publicDir: '.',
    fallbackPort: false,
    sharePort: 0,
    shareHost: '127.0.0.1',
  })

  // 2 accounts, 4 tabs each = 8 sockets
  for (const acc of ['acc-1', 'acc-2']) {
    for (let t = 0; t < 4; t += 1) {
      ;(http as unknown as { registerSocket: (s: unknown, m: unknown) => void }).registerSocket(makeFakeSocket(), {
        accountId: acc,
        workspaceId: 'ws-a',
        token: acc.replace('acc-', 'tok-'),
      })
    }
  }

  await (http as unknown as { sweepSockets: () => Promise<void> }).sweepSockets()
  assert.equal(tokenChecks, 2, 'should check each unique token once per sweep')
  assert.equal(memberChecks, 2, 'should check each unique (account, workspace) once per sweep')
  await ctx.fiber.dispose()
})

test('session broadcast deduplicates canReadRecord per account and scoped disconnect keeps unrelated cache entries', async () => {
  const ctx = new Context()
  let readChecks = 0
  ctx.provide('account')
  ctx.set('account', {
    store: {
      canReadRecordAsync: async () => {
        readChecks += 1
        return true
      },
    },
  } as never)

  const http = new HttpService(ctx, {
    port: 0,
    host: '127.0.0.1',
    publicDir: '.',
    fallbackPort: false,
    sharePort: 0,
    shareHost: '127.0.0.1',
  })

  // acc-2 has 3 tabs in ws-a, acc-3 has 1 tab in ws-b
  for (let t = 0; t < 3; t += 1) {
    ;(http as unknown as { registerSocket: (s: unknown, m: unknown) => void }).registerSocket(makeFakeSocket(), {
      accountId: 'acc-2',
      workspaceId: 'ws-a',
      token: 'tok-2',
    })
  }
  ;(http as unknown as { registerSocket: (s: unknown, m: unknown) => void }).registerSocket(makeFakeSocket(), {
    accountId: 'acc-3',
    workspaceId: 'ws-b',
    token: 'tok-3',
  })

  http.broadcast('session', { sessionId: 'sess-1', event: { type: 'assistant/chunk', text: 'hi' } }, 'ws-a', 'acc-1')
  await new Promise((r) => setTimeout(r, 10))
  assert.equal(readChecks, 1, '3 tabs of acc-2 should only trigger 1 canReadRecord check')

  http.broadcast('session', { sessionId: 'sess-2', event: { type: 'assistant/chunk', text: 'hi' } }, 'ws-b', 'acc-1')
  await new Promise((r) => setTimeout(r, 10))
  assert.equal(readChecks, 2)

  // Revoke ws-a only; ws-b cache entry should stay warm
  http.disconnectTenantSockets((meta) => meta.workspaceId === 'ws-a')
  http.broadcast('session', { sessionId: 'sess-2', event: { type: 'assistant/chunk', text: 'hi2' } }, 'ws-b', 'acc-1')
  await new Promise((r) => setTimeout(r, 10))
  assert.equal(readChecks, 2, 'unrelated workspace session cache must remain warm')
  await ctx.fiber.dispose()
})

test('droppable transient events are skipped under socket backpressure', async () => {
  const ctx = new Context()
  const http = new HttpService(ctx, {
    port: 0,
    host: '127.0.0.1',
    publicDir: '.',
    fallbackPort: false,
    sharePort: 0,
    shareHost: '127.0.0.1',
  })
  const slow = makeFakeSocket(2 * 1024 * 1024)
  ;(http as unknown as { registerSocket: (s: unknown, m: unknown) => void }).registerSocket(slow, {
    accountId: 'acc-1',
    workspaceId: 'ws-a',
    token: 'tok-1',
  })

  http.broadcastAccount('acc-1', 'channel/typing', { channelId: 'ch-1' })
  http.broadcast('event', { name: 'custom' }, 'ws-a', 'acc-1')
  http.broadcast('clock', { iso: '2026-01-01' })
  http.broadcast('session', { sessionId: 's1', event: { type: 'assistant/chunk', text: 'abc' } }, 'ws-a', 'acc-1')
  http.broadcast('session', { sessionId: 's1', event: { type: 'tool/call', partial: true, name: 'read' } }, 'ws-a', 'acc-1')
  http.broadcast('session', { sessionId: 's1', event: { type: 'tool/result', partial: true, output: '...' } }, 'ws-a', 'acc-1')
  assert.equal(slow.sent.length, 0, 'transient droppable events and partial tool previews should be dropped when bufferedAmount > 1MB')

  // Final (non-partial) tool events and state mutations are still delivered
  http.broadcast('session', { sessionId: 's1', event: { type: 'tool/call', partial: false, name: 'read' } }, 'ws-a', 'acc-1')
  http.broadcast('session', { sessionId: 's1', event: { type: 'tool/result', name: 'read', output: 'done' } }, 'ws-a', 'acc-1')
  http.broadcastAccount('acc-1', 'channel/message', { text: 'important' })
  assert.equal(slow.sent.length, 3)
  await ctx.fiber.dispose()
})
