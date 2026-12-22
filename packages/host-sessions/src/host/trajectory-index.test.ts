import { test } from 'vitest'
import assert from 'node:assert/strict'
import type { SessionEvent, SessionEventBody } from '@biu/types/session'
import { buildTrajectoryWindow, findEvent, buildRequestMessages, projectTrajectoryRows } from './trajectory-index.ts'

function ev(partial: SessionEventBody & { seq: number; ts?: number }): SessionEvent {
  return { ...partial, ts: partial.ts ?? partial.seq }
}

test('trajectory window returns summary rows without full bodies', () => {
  const raw: SessionEvent[] = [ev({ type: 'session/open', version: 1, seq: 0 })]
  for (let i = 0; i < 3; i++) {
    raw.push(ev({ type: 'user/message', text: `u${i}-${'x'.repeat(200)}`, kind: 'wake', seq: 10 + i * 2 }))
    raw.push(
      ev({
        type: 'assistant/message',
        text: `a${i}-${'y'.repeat(200)}`,
        seq: 11 + i * 2,
        usage: { inputTokens: 1, outputTokens: 2 },
      }),
    )
  }
  const window = buildTrajectoryWindow(raw, 2)
  assert.equal(window.hasMore, true)
  assert.ok(window.rows.every((row) => row.summary.length <= 160))
  assert.equal(window.rows.some((row) => row.type === 'assistant/message'), true)
})

test('findEvent and buildRequestMessages for assistant detail', () => {
  const raw: SessionEvent[] = [
    ev({ type: 'session/open', version: 1, seq: 0 }),
    ev({ type: 'system/prompt', text: 'sys', seq: 1 }),
    ev({ type: 'user/message', text: 'hi', kind: 'wake', seq: 2 }),
    ev({ type: 'assistant/message', text: 'yo', seq: 3, usage: { inputTokens: 1, outputTokens: 1 } }),
  ]
  const event = findEvent(raw, 3)
  assert.equal(event?.type, 'assistant/message')
  const messages = buildRequestMessages(raw, 3)
  assert.equal(messages[0]?.role, 'system')
  assert.equal(messages.some((item) => item.role === 'user' && item.content === 'hi'), true)
})


test('projectTrajectoryRows exposes ts and ok, preserves earliest ts on coalesced tool/call, and degrades gracefully when ts is missing', () => {
  const raw: SessionEvent[] = [
    ev({ type: 'turn/start', turn: 1, seq: 1, ts: 10_000 }),
    ev({ type: 'step/start', turn: 1, step: 0, seq: 2, ts: 10_050 }),
    ev({ type: 'tool/call', id: 'c1', name: 'bash', arguments: '{"cmd":"ls', partial: true, seq: 3, ts: 10_100 }),
    ev({ type: 'tool/call', id: 'c1', name: 'bash', arguments: '{"cmd":"ls -la"}', seq: 4, ts: 10_250 }),
    ev({ type: 'tool/result', id: 'c1', name: 'bash', ok: true, detail: 'ok output', seq: 5, ts: 10_600 }),
    ev({ type: 'tool/call', id: 'c2', name: 'db_read', arguments: '{"path":"/x"}', seq: 6, ts: 10_700 }),
    ev({ type: 'tool/result', id: 'c2', name: 'db_read', ok: false, detail: 'not found', seq: 7, ts: 10_950 }),
    ev({ type: 'step/end', turn: 1, step: 0, seq: 8, ts: 11_000 }),
    ev({ type: 'turn/end', turn: 1, reason: 'complete', seq: 9, ts: 11_050 }),
  ]

  const rows = projectTrajectoryRows(raw)
  const call1 = rows.find((r) => r.type === 'tool/call' && r.callId === 'c1')
  const res1 = rows.find((r) => r.type === 'tool/result' && r.callId === 'c1')
  const res2 = rows.find((r) => r.type === 'tool/result' && r.callId === 'c2')

  assert.equal(call1?.seq, 4)
  assert.equal(call1?.ts, 10_100)
  assert.equal(call1?.ok, undefined)

  assert.equal(res1?.ts, 10_600)
  assert.equal(res1?.ok, true)

  assert.equal(res2?.ts, 10_950)
  assert.equal(res2?.ok, false)

  // Legacy event without finite ts still projects without ts or NaN
  const legacyEvent = { type: 'user/message', text: 'legacy', seq: 10 } as unknown as SessionEvent
  const legacyRows = projectTrajectoryRows([legacyEvent])
  assert.equal(legacyRows.length, 1)
  assert.equal(legacyRows[0]?.ts, undefined)
  assert.equal('ts' in (legacyRows[0] ?? {}), false)
})
