import assert from 'node:assert/strict'
import { afterEach, test, vi } from 'vitest'
import { SessionChunkCoalescer } from './chunk-coalescer.ts'

afterEach(() => {
  vi.useRealTimers()
})

test('SessionChunkCoalescer preserves persisted positive seq when coalescing negative reasoning deltas', () => {
  vi.useFakeTimers()
  const sent: Array<{ type: string; payload: Record<string, unknown> }> = []
  const coalescer = new SessionChunkCoalescer((type, payload) => {
    sent.push({ type, payload: payload as Record<string, unknown> })
  })

  // First reasoning chunk carries persisted seq=53; 16ms later a negative transient delta arrives inside 25ms window
  coalescer.enqueue({
    agentId: 'a1',
    event: { type: 'assistant/chunk', channel: 'reasoning', text: '先', seq: 53, ts: 100 },
  })
  vi.advanceTimersByTime(16)
  coalescer.enqueue({
    agentId: 'a1',
    event: { type: 'assistant/chunk', channel: 'reasoning', text: '想清楚', seq: -1_000_001, ts: 116 },
  })

  assert.equal(sent.length, 0)
  vi.advanceTimersByTime(10)
  assert.equal(sent.length, 1)
  const ev = sent[0]!.payload.event as { type: string; channel?: string; text: string; seq: number; ts: number }
  assert.equal(ev.type, 'assistant/chunk')
  assert.equal(ev.channel, 'reasoning')
  assert.equal(ev.text, '先想清楚')
  assert.equal(ev.seq, 53, 'must retain persisted positive seq instead of overwriting with negative delta seq')
  assert.equal(ev.ts, 116)
})

test('SessionChunkCoalescer flushes buffered chunk before buffering a new persisted positive seq', () => {
  vi.useFakeTimers()
  const sent: Array<{ event: { text: string; seq: number; channel?: string } }> = []
  const coalescer = new SessionChunkCoalescer((_type, payload) => {
    sent.push(payload as { event: { text: string; seq: number; channel?: string } })
  })

  coalescer.enqueue({
    agentId: 'a1',
    event: { type: 'assistant/chunk', channel: 'reasoning', text: 'turn1', seq: -1_000_001, ts: 100 },
  })
  coalescer.enqueue({
    agentId: 'a1',
    event: { type: 'assistant/chunk', channel: 'reasoning', text: 'turn2', seq: 60, ts: 105 },
  })

  // First frame flushed immediately when a new persisted seq arrived
  assert.equal(sent.length, 1)
  assert.equal(sent[0]!.event.seq, -1_000_001)
  assert.equal(sent[0]!.event.text, 'turn1')

  vi.advanceTimersByTime(30)
  assert.equal(sent.length, 2)
  assert.equal(sent[1]!.event.seq, 60)
  assert.equal(sent[1]!.event.text, 'turn2')
})

test('SessionChunkCoalescer flushes on channel switch and keeps consecutive negative text chunks coalesced', () => {
  vi.useFakeTimers()
  const sent: Array<{ event: { text: string; seq: number; channel?: string } }> = []
  const coalescer = new SessionChunkCoalescer((_type, payload) => {
    sent.push(payload as { event: { text: string; seq: number; channel?: string } })
  })

  coalescer.enqueue({
    agentId: 'a1',
    event: { type: 'assistant/chunk', channel: 'reasoning', text: '思考', seq: 10, ts: 100 },
  })
  coalescer.enqueue({
    agentId: 'a1',
    event: { type: 'assistant/chunk', text: '你', seq: -1_000_002, ts: 105 },
  })
  coalescer.enqueue({
    agentId: 'a1',
    event: { type: 'assistant/chunk', text: '好', seq: -1_000_003, ts: 110 },
  })

  // Reasoning flushed immediately on channel switch
  assert.equal(sent.length, 1)
  assert.equal(sent[0]!.event.channel, 'reasoning')
  assert.equal(sent[0]!.event.seq, 10)

  vi.advanceTimersByTime(30)
  assert.equal(sent.length, 2)
  assert.equal(sent[1]!.event.channel, undefined)
  assert.equal(sent[1]!.event.text, '你好')
  assert.equal(sent[1]!.event.seq, -1_000_003)
})
