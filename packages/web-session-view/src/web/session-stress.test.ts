import assert from 'node:assert/strict'
import { describe, it } from 'vitest'
import { projectNodes, type SessionEvent } from './session-project.ts'
import {
  EMPTY_SESSION_VIEW_STATE,
  mergeIncrementalSessionEvents,
  type SessionViewState,
} from './session-state-helpers.ts'
import { SessionRealtimeController } from './session-ws-sync.ts'

describe('web-session-view stress & O(N^2) regression', () => {
  it('mergeIncrementalSessionEvents merges 1,500 events onto a 2,000-event session in O(N+M) (<80ms)', () => {
    const existing: SessionEvent[] = []
    let seq = 1
    for (let t = 1; t <= 400; t += 1) {
      existing.push({ seq: seq++, ts: seq * 10, type: 'turn/start', turn: t })
      existing.push({ seq: seq++, ts: seq * 10, type: 'user/message', text: `prompt ${t}` })
      existing.push({ seq: seq++, ts: seq * 10, type: 'tool/call', id: `call-${t}`, name: 'read_file', arguments: '{}' })
      existing.push({ seq: seq++, ts: seq * 10, type: 'tool/result', id: `call-${t}`, name: 'read_file', ok: true, detail: 'ok' })
      existing.push({ seq: seq++, ts: seq * 10, type: 'turn/end', turn: t, reason: 'complete' })
    }
    // Include an optimistic user message and a partial tool call that incoming events should clean up
    existing.push({ seq: -999, ts: 999_999, type: 'user/message', text: 'latest prompt' })
    existing.push({ seq: -998, ts: 999_999, type: 'tool/call', id: 'partial-1', name: 'write_file', arguments: '{"a":', partial: true })

    const incoming: SessionEvent[] = [
      { seq: seq++, ts: seq * 10, type: 'turn/start', turn: 401 },
      { seq: seq++, ts: seq * 10, type: 'user/message', text: 'latest prompt' },
    ]
    for (let k = 0; k < 500; k += 1) {
      incoming.push({
        seq: seq++,
        ts: seq * 10,
        type: 'tool/call',
        id: 'stream-call',
        name: 'write_file',
        arguments: '',
        argumentsDelta: `line ${k}\n`,
        partial: true,
      })
    }
    for (let k = 0; k < 500; k += 1) {
      incoming.push({ seq: seq++, ts: seq * 10, type: 'assistant/chunk', text: `tok${k} ` })
    }
    incoming.push({
      seq: seq++,
      ts: seq * 10,
      type: 'tool/call',
      id: 'stream-call',
      name: 'write_file',
      arguments: '{"done":true}',
    })
    incoming.push({
      seq: seq++,
      ts: seq * 10,
      type: 'tool/result',
      id: 'stream-call',
      name: 'write_file',
      ok: true,
      detail: 'saved',
    })
    incoming.push({ seq: seq++, ts: seq * 10, type: 'assistant/message', text: 'final answer' })
    incoming.push({ seq: seq++, ts: seq * 10, type: 'turn/end', turn: 401, reason: 'complete' })

    const start = performance.now()
    const merged = mergeIncrementalSessionEvents(existing, incoming)
    const elapsed = performance.now() - start

    assert.ok(elapsed < 80, `mergeIncrementalSessionEvents took ${elapsed.toFixed(1)}ms (expected <80ms)`)
    // Optimistic user message and stale partial tool call were cleaned up
    assert.equal(merged.some((e) => e.seq === -999), false)
    assert.equal(merged.some((e) => e.type === 'tool/call' && e.id === 'partial-1'), false)
    const promoted = merged.find((e) => e.type === 'tool/call' && e.id === 'stream-call')
    assert.ok(promoted && promoted.type === 'tool/call' && promoted.arguments === '{"done":true}' && !promoted.partial)
    assert.equal(merged.at(-1)?.type, 'turn/end')
  })

  it('projectNodes handles a 3,000-event turn with 300 tool calls and 2,000 chunks in O(N) (<50ms)', () => {
    const events: SessionEvent[] = [{ seq: 1, ts: 100, type: 'turn/start', turn: 1 }]
    let seq = 2
    for (let i = 0; i < 300; i += 1) {
      events.push({ seq: seq++, ts: seq * 10, type: 'step/start', turn: 1, step: i + 1 })
      for (let c = 0; c < 6; c += 1) {
        events.push({ seq: seq++, ts: seq * 10, type: 'assistant/chunk', text: `chunk-${i}-${c} ` })
      }
      events.push({ seq: seq++, ts: seq * 10, type: 'tool/call', id: `tc-${i}`, name: 'exec', arguments: `{"i":${i}}` })
      events.push({ seq: seq++, ts: seq * 10, type: 'tool/result', id: `tc-${i}`, name: 'exec', ok: true, detail: `out-${i}` })
      events.push({ seq: seq++, ts: seq * 10, type: 'step/end', turn: 1, step: i + 1 })
    }
    events.push({ seq: seq++, ts: seq * 10, type: 'assistant/message', text: 'All done.' })
    events.push({ seq: seq++, ts: seq * 10, type: 'turn/end', turn: 1, reason: 'complete' })

    const start = performance.now()
    const nodes = projectNodes(events)
    const elapsed = performance.now() - start

    assert.ok(elapsed < 50, `projectNodes on ${events.length} events took ${elapsed.toFixed(1)}ms`)
    assert.equal(nodes.length, 1)
    assert.equal(nodes[0]?.kind, 'reply')
    if (nodes[0]?.kind === 'reply') {
      const toolParts = nodes[0].parts.filter((p) => p.kind === 'tool')
      assert.equal(toolParts.length, 300)
      assert.equal(toolParts[299]?.result?.detail, 'out-299')
    }
  })

  it('SessionRealtimeController coalesces 1,000 partial tool/call argument deltas in a single frame and tolerates corrupt events', () => {
    const baseEvents: SessionEvent[] = []
    for (let i = 1; i <= 1000; i += 1) {
      baseEvents.push({ seq: i, ts: i * 10, type: 'assistant/message', text: `msg ${i}` })
    }
    baseEvents.push({ seq: 1001, ts: 10_010, type: 'turn/start', turn: 500 })

    let state: SessionViewState = {
      ...EMPTY_SESSION_VIEW_STATE,
      sessionId: 'sess-1',
      events: baseEvents,
      nodes: projectNodes(baseEvents),
    }
    let buildCalls = 0
    const ctrl = new SessionRealtimeController({
      getState: () => state,
      setStateSilent: (next) => {
        state = next
      },
      replace: (patch) => {
        state = { ...state, ...patch }
      },
      notifyListeners: () => {},
      buildNodes: (events) => {
        buildCalls += 1
        return projectNodes(events)
      },
      stashCurrent: () => {},
      wantsTrajectory: () => false,
      refreshTrajectoryIndex: async () => {},
      refreshSessions: async () => {},
    })

    const start = performance.now()
    for (let i = 0; i < 1_000; i += 1) {
      ctrl.ingest('sess-1', {
        seq: -1000 - i,
        ts: 20_000 + i,
        type: 'tool/call',
        id: 'big-write',
        name: 'write_file',
        arguments: '',
        argumentsDelta: `chunk_${i};`,
        partial: true,
      })
    }
    // Also inject a malformed chunk with undefined text
    ctrl.ingest('sess-1', {
      seq: -9999,
      ts: 30_000,
      type: 'assistant/chunk',
      text: undefined as unknown as string,
    })
    ctrl.flushChunkFrame()
    const elapsed = performance.now() - start

    assert.ok(elapsed < 40, `1,000 partial tool/call deltas took ${elapsed.toFixed(1)}ms`)
    assert.ok(buildCalls <= 2, `expected <= 2 full buildNodes calls, got ${buildCalls}`)
    const toolEv = state.events.find((e) => e.type === 'tool/call' && e.id === 'big-write')
    assert.ok(toolEv && toolEv.type === 'tool/call')
    assert.ok(toolEv.arguments.startsWith('chunk_0;chunk_1;'))
    assert.ok(toolEv.arguments.endsWith('chunk_999;'))

    // Post-dispose events must be ignored cleanly
    ctrl.dispose()
    const prevLen = state.events.length
    ctrl.ingest('sess-1', { seq: 5000, ts: 50_000, type: 'assistant/message', text: 'after dispose' })
    assert.equal(state.events.length, prevLen)
  })
})
