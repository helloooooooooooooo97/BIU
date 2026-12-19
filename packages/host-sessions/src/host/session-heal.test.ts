import { test } from 'vitest'
import assert from 'node:assert/strict'
import {
  findOpenTurnStep,
  findOrphanToolCalls,
  healInterruptedTurnBodies,
  INTERRUPTED_TOOL_DETAIL,
  rebuildHealedEvents,
} from './session-heal.ts'
import type { SessionEvent, SessionEventBody } from '@biu/types/session'
import { deriveMessages } from './index.ts'

function ev(partial: SessionEventBody & { seq?: number; ts?: number }): SessionEvent {
  return { seq: partial.seq ?? 0, ts: partial.ts ?? 1, ...partial } as SessionEvent
}

test('findOpenTurnStep detects unfinished turn and step', () => {
  const open = findOpenTurnStep([
    ev({ type: 'session/open', version: 1, seq: 0 }),
    ev({ type: 'turn/start', turn: 2, seq: 1 }),
    ev({ type: 'step/start', turn: 2, step: 0, seq: 2 }),
  ])
  assert.deepEqual(open, { openTurn: 2, openStep: { turn: 2, step: 0 } })

  const closed = findOpenTurnStep([
    ev({ type: 'turn/start', turn: 1, seq: 0 }),
    ev({ type: 'step/start', turn: 1, step: 0, seq: 1 }),
    ev({ type: 'step/end', turn: 1, step: 0, seq: 2 }),
    ev({ type: 'turn/end', turn: 1, reason: 'complete', seq: 3 }),
  ])
  assert.deepEqual(closed, { openTurn: null, openStep: null })
})

test('healInterruptedTurnBodies fills orphan tool results then closes step/turn', () => {
  const bodies = healInterruptedTurnBodies([
    ev({ type: 'turn/start', turn: 3, seq: 0 }),
    ev({ type: 'step/start', turn: 3, step: 1, seq: 1 }),
    ev({
      type: 'assistant/message',
      text: '',
      tool_calls: [{ id: 'c1', name: 'session_wake', arguments: '{}' }],
    }),
  ])
  assert.deepEqual(bodies, [
    {
      type: 'tool/result',
      id: 'c1',
      name: 'session_wake',
      ok: false,
      detail: INTERRUPTED_TOOL_DETAIL,
    },
    { type: 'step/end', turn: 3, step: 1 },
    { type: 'turn/end', turn: 3, reason: 'host-restart' },
  ])
})

test('partial tool/result does not close orphan tool calls', () => {
  const events = [
    ev({
      type: 'assistant/message',
      text: '',
      tool_calls: [{ id: 'c1', name: 'web_search', arguments: '{}' }],
      seq: 0,
    }),
    ev({ type: 'tool/result', id: 'c1', name: 'web_search', ok: true, detail: '{}', partial: true, seq: 1 }),
  ]
  assert.deepEqual(findOrphanToolCalls(events), [{ id: 'c1', name: 'web_search' }])
  const rebuilt = rebuildHealedEvents(events)
  assert.ok(rebuilt)
  const finals = rebuilt!.filter((event) => event.type === 'tool/result' && !event.partial)
  assert.equal(finals.length, 1)
  if (finals[0]?.type === 'tool/result') {
    assert.equal(finals[0].ok, false)
    assert.equal(finals[0].detail, '{}')
    assert.equal(finals[0].partial, undefined)
  }
})

test('stuck partial bash result is promoted with streamed detail before wake user', () => {
  const events = [
    ev({ type: 'turn/start', turn: 10, seq: 0 }),
    ev({ type: 'user/message', text: '查一下', kind: 'wake', seq: 1 }),
    ev({
      type: 'assistant/message',
      text: '',
      tool_calls: [{ id: 'call_x', name: 'bash', arguments: '{"command":"ls"}' }],
      seq: 2,
    }),
    ev({ type: 'tool/call', id: 'call_x', name: 'bash', arguments: '{"command":"ls"}', seq: 3 }),
    ev({
      type: 'tool/result',
      id: 'call_x',
      name: 'bash',
      ok: true,
      detail: 'a.txt\nb.txt\n',
      partial: true,
      seq: 4,
    }),
    ev({ type: 'step/end', turn: 10, step: 0, seq: 5 }),
    ev({ type: 'turn/end', turn: 10, reason: 'host-restart', seq: 6 }),
    ev({ type: 'turn/start', turn: 11, seq: 7 }),
    ev({ type: 'user/message', text: '????', kind: 'wake', seq: 8 }),
  ]

  const rebuilt = rebuildHealedEvents(events, 99)
  assert.ok(rebuilt)
  const result = rebuilt!.find((item) => item.type === 'tool/result')
  assert.equal(result?.type, 'tool/result')
  if (result?.type === 'tool/result') {
    assert.equal(result.id, 'call_x')
    assert.equal(result.partial, undefined)
    assert.equal(result.detail, 'a.txt\nb.txt\n')
    assert.equal(result.ok, false)
  }
  const resultIdx = rebuilt!.findIndex((item) => item.type === 'tool/result')
  const assistantIdx = rebuilt!.findIndex((item) => item.type === 'assistant/message')
  const stepIdx = rebuilt!.findIndex((item) => item.type === 'step/end')
  assert.ok(resultIdx > assistantIdx)
  assert.ok(resultIdx < stepIdx)

  const messages = deriveMessages(events)
  const assistant = messages.find((item) => item.role === 'assistant' && item.tool_calls?.length)
  const toolIdx = messages.findIndex((item) => item.role === 'tool' && item.tool_call_id === 'call_x')
  const assistantAt = messages.findIndex((item) => item === assistant)
  assert.equal(messages[assistantAt + 1]?.role, 'tool')
  assert.equal(messages[assistantAt + 1]?.tool_call_id, 'call_x')
  assert.equal(messages[toolIdx]?.content, 'a.txt\nb.txt\n')
  assert.notEqual(String(messages[toolIdx]?.content), `interrupted: missing tool result for bash`)
})

test('findOrphanToolCalls ignores completed tool pairs', () => {
  assert.deepEqual(
    findOrphanToolCalls([
      ev({
        type: 'assistant/message',
        text: '',
        tool_calls: [{ id: 'c1', name: 'bash', arguments: '{}' }],
        seq: 0,
      }),
      ev({ type: 'tool/result', id: 'c1', name: 'bash', ok: true, detail: 'ok', seq: 1 }),
    ]),
    [],
  )
})

test('healInterruptedTurnBodies closes turn-only', () => {
  const turnOnly = healInterruptedTurnBodies([ev({ type: 'turn/start', turn: 4, seq: 0 })])
  assert.deepEqual(turnOnly, [{ type: 'turn/end', turn: 4, reason: 'host-restart' }])
})

test('chestnut: dual tool_calls with first stuck partial and second final stay in declaration order', () => {
  const events = [
    ev({ type: 'user/message', text: '查库', kind: 'wake', seq: 0 }),
    ev({
      type: 'assistant/message',
      text: '先列目录再查表',
      tool_calls: [
        { id: 'call_00_aScNfLb9WXaALtTkufJg2846', name: 'bash', arguments: '{}' },
        { id: 'call_01_v5bHKMUQx1HJuV1kh7mX3881', name: 'db_list', arguments: '{}' },
      ],
      seq: 1,
    }),
    ev({
      type: 'tool/result',
      id: 'call_00_aScNfLb9WXaALtTkufJg2846',
      name: 'bash',
      ok: true,
      detail: '{"stdout":"total 3240"}',
      partial: true,
      seq: 2,
    }),
    ev({
      type: 'tool/result',
      id: 'call_01_v5bHKMUQx1HJuV1kh7mX3881',
      name: 'db_list',
      ok: true,
      detail: '{"kind":"root"}',
      seq: 3,
    }),
    ev({ type: 'turn/end', turn: 2, reason: 'cancelled', seq: 4 }),
    ev({ type: 'user/message', text: '????', kind: 'wake', seq: 5 }),
  ]

  const before = deriveMessages(events)
  const assistantAt = before.findIndex((item) => item.role === 'assistant' && item.tool_calls?.length)
  assert.equal(before[assistantAt + 1]?.tool_call_id, 'call_00_aScNfLb9WXaALtTkufJg2846')
  assert.equal(before[assistantAt + 2]?.tool_call_id, 'call_01_v5bHKMUQx1HJuV1kh7mX3881')
  assert.equal(before[assistantAt + 1]?.content, '{"stdout":"total 3240"}')
  assert.equal(before[assistantAt + 3]?.role, 'user')

  const rebuilt = rebuildHealedEvents(events, 99)
  assert.ok(rebuilt)
  const results = rebuilt!.filter((item) => item.type === 'tool/result')
  assert.equal(results.length, 2)
  if (results[0]?.type === 'tool/result' && results[1]?.type === 'tool/result') {
    assert.equal(results[0].id, 'call_00_aScNfLb9WXaALtTkufJg2846')
    assert.equal(results[1].id, 'call_01_v5bHKMUQx1HJuV1kh7mX3881')
    assert.equal(results[0].partial, undefined)
    assert.equal(results[1].partial, undefined)
  }
  const after = deriveMessages(rebuilt!)
  assert.equal(after[assistantAt + 1]?.tool_call_id, 'call_00_aScNfLb9WXaALtTkufJg2846')
  assert.equal(after[assistantAt + 2]?.tool_call_id, 'call_01_v5bHKMUQx1HJuV1kh7mX3881')
})

test('deriveMessages synthesizes missing tool results before next user', () => {
  const messages = deriveMessages([
    ev({ type: 'user/message', text: 'first', kind: 'wake', seq: 0 }),
    ev({
      type: 'assistant/message',
      text: '',
      tool_calls: [{ id: 't1', name: 'session_list', arguments: '{}' }],
      seq: 1,
    }),
    // crash: no tool/result
    ev({ type: 'user/message', text: 'hello again', kind: 'wake', seq: 2 }),
  ])
  assert.equal(messages[0]?.role, 'user')
  assert.equal(messages[1]?.role, 'assistant')
  assert.equal(messages[1]?.tool_calls?.[0]?.id, 't1')
  assert.equal(messages[2]?.role, 'tool')
  assert.equal(messages[2]?.tool_call_id, 't1')
  assert.equal(messages[3]?.role, 'user')
  assert.equal(messages[3]?.content, 'hello again')
})

test('rebuildHealedEvents inserts tool result before error assistant and drops misplaced trailing result', () => {
  const rebuilt = rebuildHealedEvents(
    [
      ev({ type: 'user/message', text: 'hi', kind: 'wake', seq: 0, ts: 10 }),
      ev({
        type: 'assistant/message',
        text: '',
        tool_calls: [{ id: 'call_x', name: 'session_wake', arguments: '{}' }],
        seq: 1,
        ts: 11,
      }),
      // 模型调用失败写进日志，旧 heal 却把 tool/result 追加在更后面
      ev({
        type: 'assistant/message',
        text: "模型调用失败：Error: An assistant message with 'tool_calls' must be followed by tool messages",
        seq: 2,
        ts: 12,
      }),
      ev({
        type: 'tool/result',
        id: 'call_x',
        name: 'session_wake',
        ok: false,
        detail: INTERRUPTED_TOOL_DETAIL,
        seq: 3,
        ts: 13,
      }),
      ev({ type: 'user/message', text: '再测并发', kind: 'wake', seq: 4, ts: 14 }),
    ],
    99,
  )
  assert.ok(rebuilt)
  const types = rebuilt!.map((e) => e.type)
  assert.deepEqual(types, [
    'user/message',
    'assistant/message',
    'tool/result',
    'assistant/message',
    'user/message',
  ])
  assert.equal(rebuilt![2]?.type, 'tool/result')
  if (rebuilt![2]?.type === 'tool/result') {
    assert.equal(rebuilt![2].id, 'call_x')
    assert.equal(rebuilt![2].ok, false)
  }
  // 错位的那条已被丢弃，没有第二份 tool/result
  assert.equal(rebuilt!.filter((e) => e.type === 'tool/result').length, 1)

  const messages = deriveMessages(rebuilt!)
  assert.deepEqual(
    messages.map((m) => m.role),
    ['user', 'assistant', 'tool', 'assistant', 'user'],
  )
  assert.equal(messages[2]?.tool_call_id, 'call_x')
})

test('deriveMessages skips orphan tool results after error assistant', () => {
  const messages = deriveMessages([
    ev({
      type: 'assistant/message',
      text: '',
      tool_calls: [{ id: 'c1', name: 'bash', arguments: '{}' }],
      seq: 0,
    }),
    ev({ type: 'assistant/message', text: '模型调用失败', seq: 1 }),
    ev({ type: 'tool/result', id: 'c1', name: 'bash', ok: false, detail: 'late', seq: 2 }),
  ])
  assert.deepEqual(
    messages.map((m) => m.role),
    ['assistant', 'tool', 'assistant'],
  )
  assert.equal(messages[1]?.tool_call_id, 'c1')
  assert.match(String(messages[1]?.content), /interrupted/)
})

test('D2-companion: rebuildHealedEvents with closeOpenTurn=false heals orphan tools without closing active turn/step', () => {
  const events = [
    ev({ type: 'turn/start', turn: 1, seq: 0, ts: 1 }),
    ev({ type: 'user/message', text: 'prev', kind: 'wake', seq: 1, ts: 2 }),
    ev({
      type: 'assistant/message',
      text: '',
      tool_calls: [{ id: 'orphan-1', name: 'bash', arguments: '{}' }],
      seq: 2,
      ts: 3,
    }),
    ev({ type: 'turn/end', turn: 1, reason: 'cancelled', seq: 3, ts: 4 }),
    // Active turn 2 is currently open mid-flight
    ev({ type: 'turn/start', turn: 2, seq: 4, ts: 5 }),
    ev({ type: 'user/message', text: 'continue', kind: 'wake', seq: 5, ts: 6 }),
    ev({ type: 'step/start', turn: 2, step: 1, seq: 6, ts: 7 }),
  ]

  const midTurn = rebuildHealedEvents(events, 99, { closeOpenTurn: false })
  assert.ok(midTurn)
  assert.equal(midTurn!.filter((e) => e.type === 'tool/result').length, 1)
  assert.equal(midTurn!.filter((e) => e.type === 'turn/end').length, 1)
  assert.equal(
    midTurn!.some((e) => e.type === 'turn/end' && e.reason === 'host-restart'),
    false,
    'mid-turn heal must not synthetically close active turn',
  )
  assert.equal(
    midTurn!.some((e) => e.type === 'step/end' && e.turn === 2),
    false,
    'mid-turn heal must not synthetically close active step',
  )

  // Default (startup/reload recovery) still closes open turn & step
  const startup = rebuildHealedEvents(events, 99)
  assert.ok(startup)
  assert.equal(
    startup!.some((e) => e.type === 'step/end' && e.turn === 2 && e.step === 1),
    true,
  )
  assert.equal(
    startup!.some((e) => e.type === 'turn/end' && e.turn === 2 && e.reason === 'host-restart'),
    true,
  )
})

test('rebuildHealedEvents keeps tool/call then matching tool/result', () => {
  assert.equal(
    rebuildHealedEvents([
      ev({ type: 'turn/start', turn: 1, seq: 0 }),
      ev({
        type: 'assistant/message',
        text: '',
        tool_calls: [{ id: 'c1', name: 'bash', arguments: '{}' }],
        seq: 1,
      }),
      ev({ type: 'tool/call', id: 'c1', name: 'bash', arguments: '{}', seq: 2 }),
      ev({ type: 'tool/result', id: 'c1', name: 'bash', ok: true, detail: 'ok', seq: 3 }),
      ev({ type: 'turn/end', turn: 1, reason: 'complete', seq: 4 }),
    ]),
    null,
  )
})

test('rebuildHealedEvents returns null when log is already healthy', () => {
  assert.equal(
    rebuildHealedEvents([
      ev({ type: 'turn/start', turn: 1, seq: 0 }),
      ev({
        type: 'assistant/message',
        text: '',
        tool_calls: [{ id: 'c1', name: 'bash', arguments: '{}' }],
        seq: 1,
      }),
      ev({ type: 'tool/result', id: 'c1', name: 'bash', ok: true, detail: 'ok', seq: 2 }),
      ev({ type: 'turn/end', turn: 1, reason: 'complete', seq: 3 }),
    ]),
    null,
  )
})

test('rebuildHealedEvents & deriveMessages deduplicate duplicate tool_call_id and sanitize non-identifier names', () => {
  const events = [
    ev({ type: 'turn/start', turn: 1, seq: 0 }),
    ev({ type: 'user/message', text: '讲解一下这些是什么？', kind: 'wake', seq: 1 }),
    ev({
      type: 'assistant/message',
      text: '结果如下',
      tool_calls: [
        { id: 'call_00_dup', name: 'Terminal', arguments: '{}' },
        { id: 'call_00_dup', name: '`ls /Users/a97/Documents/ChatGPT/cordis-web`', arguments: '{"cmd":"ls"}' },
        { id: 'call_01_ok', name: 'Read File', arguments: '{}' },
      ],
      seq: 2,
    }),
    ev({ type: 'tool/result', id: 'call_00_dup', name: 'Terminal', ok: false, detail: INTERRUPTED_TOOL_DETAIL, seq: 3 }),
    ev({ type: 'tool/result', id: 'call_00_dup', name: 'Terminal', ok: false, detail: INTERRUPTED_TOOL_DETAIL, seq: 4 }),
    ev({ type: 'tool/result', id: 'call_01_ok', name: 'Read File', ok: false, detail: INTERRUPTED_TOOL_DETAIL, seq: 5 }),
    ev({ type: 'turn/end', turn: 1, reason: 'complete', seq: 6 }),
    ev({ type: 'user/message', text: '你好吗？', kind: 'wake', seq: 7 }),
  ]

  // deriveMessages immediately produces unique tool_call_ids and valid API function names even before healing
  const derivedBefore = deriveMessages(events)
  const assistantBefore = derivedBefore.find((m) => m.role === 'assistant' && m.tool_calls?.length)
  assert.deepEqual(
    assistantBefore?.tool_calls?.map((c) => c.id),
    ['call_00_dup', 'call_01_ok'],
  )
  assert.ok(assistantBefore?.tool_calls?.every((c) => /^[a-zA-Z0-9_-]{1,64}$/.test(c.function.name)))
  const toolMessagesBefore = derivedBefore.filter((m) => m.role === 'tool')
  assert.deepEqual(
    toolMessagesBefore.map((m) => m.tool_call_id),
    ['call_00_dup', 'call_01_ok'],
  )

  // rebuildHealedEvents rewrites the persisted log cleanly with unique tool_calls and unique tool/results
  const rebuilt = rebuildHealedEvents(events, 99)
  assert.ok(rebuilt)
  const assistantEv = rebuilt!.find((e) => e.type === 'assistant/message')
  assert.equal(assistantEv?.type, 'assistant/message')
  if (assistantEv?.type === 'assistant/message') {
    assert.deepEqual(
      assistantEv.tool_calls?.map((c) => c.id),
      ['call_00_dup', 'call_01_ok'],
    )
    assert.equal(assistantEv.tool_calls?.[0]?.arguments, '{"cmd":"ls"}')
  }
  const resultEvs = rebuilt!.filter((e) => e.type === 'tool/result')
  assert.deepEqual(
    resultEvs.map((e) => (e.type === 'tool/result' ? e.id : '')),
    ['call_00_dup', 'call_01_ok'],
  )
  // Second pass sees a completely healthy log
  assert.equal(rebuildHealedEvents(rebuilt!, 100), null)
})

test('rebuildHealedEvents preserves standalone ACP tool/call + tool/result before final assistant/message', () => {
  const events = [
    ev({ type: 'turn/start', turn: 1, seq: 0 }),
    ev({ type: 'user/message', text: 'check repo', kind: 'wake', seq: 1 }),
    ev({ type: 'step/start', turn: 1, step: 0, seq: 2 }),
    ev({ type: 'tool/call', id: 'acp_1', name: 'Terminal', arguments: '{"cmd":"ls"}', seq: 3 }),
    ev({ type: 'tool/result', id: 'acp_1', name: 'Terminal', ok: true, detail: 'README.md', seq: 4 }),
    ev({ type: 'assistant/message', text: 'Done!', seq: 5 }),
    ev({ type: 'step/end', turn: 1, step: 0, seq: 6 }),
    ev({ type: 'turn/end', turn: 1, reason: 'complete', seq: 7 }),
  ]

  assert.equal(rebuildHealedEvents(events, 99), null)
  const derived = deriveMessages(events)
  assert.deepEqual(
    derived.map((m) => m.role),
    ['user', 'assistant'],
  )
  assert.equal(derived[1]?.content, 'Done!')
})
