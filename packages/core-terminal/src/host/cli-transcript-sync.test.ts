import assert from 'node:assert/strict'
import { appendFileSync, mkdirSync, mkdtempSync, rmSync, statSync, unlinkSync, writeFileSync, renameSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, test, vi } from 'vitest'
import { deriveMessages, rebuildHealedEvents } from '@biu/host-sessions'
import { buildCliRemoteSessionPatch, findAcpRemoteSessionForCli } from '@biu/host-sessions/acp'
import type { SessionConfig, SessionEvent } from '@biu/types/session'
import {
  TerminalCliSyncManager,
  createParseContext,
  encodeClaudeProjectDir,
  isAgyLocalSlashCommand,
  parseClaudeTranscriptLine,
  parseCodexTranscriptLine,
  parseAgyTranscriptLine,
  cleanAgyUserText,
  normalizeSyncCliId,
  parseGeminiTranscript,
  readIncrementalJsonl,
  type CliSyncSessionEventInput,
  type CliTranscriptSyncSink,
  type CommittedCursorInfo,
} from './cli-transcript-sync.ts'

const j = (o: unknown) => JSON.stringify(o) + '\n'

let root: string
beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'biu-cli-sync-'))
})
afterEach(() => {
  rmSync(root, { recursive: true, force: true })
})

class MemorySink implements CliTranscriptSyncSink {
  events: Array<CliSyncSessionEventInput & { seq: number; ts?: number }> = []
  config: SessionConfig = {}
  patches: Array<Partial<SessionConfig>> = []
  statusEvents: Array<{ agentId: string; status: 'idle' | 'running'; step?: number }> = []
  getSessionCalls = 0
  seq = 0
  failNextAppend = false
  async getSession() {
    this.getSessionCalls++
    return { config: this.config, events: this.events as unknown as SessionEvent[] }
  }
  async appendEvent(_agentId: string, event: CliSyncSessionEventInput) {
    if (this.failNextAppend) {
      this.failNextAppend = false
      throw new Error('boom')
    }
    const seq = ++this.seq
    this.events.push({ ...event, seq, ts: seq * 10 })
    return { seq }
  }
  async patchConfig(_agentId: string, patch: Partial<SessionConfig>) {
    this.patches.push(patch)
    this.config = { ...this.config, ...patch }
  }
  emitAgentStatus(agentId: string, status: 'idle' | 'running', _ctx: unknown, step?: number) {
    this.statusEvents.push({ agentId, status, ...(step !== undefined ? { step } : {}) })
  }
  types() {
    return this.events.map((e) => e.type)
  }
}

describe('buildCliRemoteSessionPatch', () => {
  test('writes the exact key read by findAcpRemoteSessionForCli and preserves other engines', () => {
    const base: SessionConfig = { runtime: 'acp', acpRemoteSessions: { 'gemini --acp': { sessionId: 'g1', syncedEventSeq: 3 } } }
    const patch = buildCliRemoteSessionPatch(base, 'claude', ' sid-1 ', 7)!
    assert.deepEqual(patch.acpRemoteSessions, {
      'gemini --acp': { sessionId: 'g1', syncedEventSeq: 3 },
      'npx -y @zed-industries/claude-code-acp': { sessionId: 'sid-1', syncedEventSeq: 7 },
    })
    assert.equal('runtime' in patch, false)
    assert.equal('acp' in patch, false)
    assert.deepEqual(findAcpRemoteSessionForCli({ ...base, ...patch }, 'claude-code'), { sessionId: 'sid-1', syncedEventSeq: 7 })
  })

  test('syncs the active acp when it matches the engine, and rejects bad input', () => {
    const base: SessionConfig = {
      runtime: 'acp',
      acp: { preset: 'codex', command: 'npx', args: ['-y', '@zed-industries/codex-acp'], remoteSessionId: 'old' },
    }
    const patch = buildCliRemoteSessionPatch(base, 'codex', 'new')!
    assert.equal(patch.acp?.remoteSessionId, 'new')
    assert.equal(patch.acp?.syncedEventSeq, undefined)
    assert.deepEqual(patch.acpRemoteSessions, { 'npx -y @zed-industries/codex-acp': { sessionId: 'new' } })
    assert.equal(buildCliRemoteSessionPatch(base, 'nope-cli', 'x'), null)
    assert.equal(buildCliRemoteSessionPatch(base, 'biu', 'x'), null)
    assert.equal(buildCliRemoteSessionPatch(base, 'codex', '  '), null)
  })
})

describe('readIncrementalJsonl', () => {
  test('only consumes complete lines and resumes after a partial tail', async () => {
    const f = join(root, 'a.jsonl')
    writeFileSync(f, '{"a":1}\n{"b":2}\n{"c":')
    const r1 = await readIncrementalJsonl(f, { byteOffset: 0 })
    assert.deepEqual(r1.lines, ['{"a":1}', '{"b":2}'])
    assert.equal(r1.cursor.byteOffset, Buffer.byteLength('{"a":1}\n{"b":2}\n'))
    appendFileSync(f, '3}\n')
    const r2 = await readIncrementalJsonl(f, r1.cursor)
    assert.deepEqual(r2.lines, ['{"c":3}'])
    assert.equal(r2.reset, false)
    const r3 = await readIncrementalJsonl(f, r2.cursor)
    assert.deepEqual(r3.lines, [])
  })

  test('is multibyte safe', async () => {
    const f = join(root, 'u.jsonl')
    writeFileSync(f, j({ t: '你好' }))
    const r = await readIncrementalJsonl(f, { byteOffset: 0 })
    assert.equal(JSON.parse(r.lines[0]!).t, '你好')
    assert.equal(r.cursor.byteOffset, Buffer.byteLength(j({ t: '你好' })))
  })

  test('resets on truncation and on inode change; missing file is harmless', async () => {
    const f = join(root, 't.jsonl')
    writeFileSync(f, j({ n: 1 }) + j({ n: 2 }))
    const r1 = await readIncrementalJsonl(f, { byteOffset: 0 })
    writeFileSync(f, j({ n: 9 }))
    const r2 = await readIncrementalJsonl(f, r1.cursor)
    assert.equal(r2.reset, true)
    assert.deepEqual(r2.lines, [j({ n: 9 }).trim()])

    const g = join(root, 'g.jsonl')
    writeFileSync(g, j({ n: 1 }))
    const c = await readIncrementalJsonl(g, { byteOffset: 0 })
    const other = join(root, 'other.jsonl')
    writeFileSync(other, j({ n: 1 }) + j({ n: 2 }) + j({ n: 3 }))
    renameSync(other, g) // new inode, larger file
    const c2 = await readIncrementalJsonl(g, c.cursor)
    assert.equal(c2.reset, true)
    assert.equal(c2.lines.length, 3)

    const none = await readIncrementalJsonl(join(root, 'missing.jsonl'), { byteOffset: 5 })
    assert.equal(none.exists, false)
    assert.deepEqual(none.cursor, { byteOffset: 5 })
  })
})

describe('transcript line parsers', () => {
  test('encodeClaudeProjectDir', () => {
    assert.equal(encodeClaudeProjectDir('/Users/a97/my.proj_x'), '-Users-a97-my-proj-x')
  })

  test('claude: user/assistant/tool blocks, meta skipped, detail capped, tolerant of garbage', () => {
    const ctx = createParseContext(10)
    assert.deepEqual(parseClaudeTranscriptLine('not json', ctx), [])
    assert.deepEqual(parseClaudeTranscriptLine({ type: 'user', isMeta: true, uuid: 'm', message: { content: 'x' } }, ctx), [])
    assert.deepEqual(parseClaudeTranscriptLine({ type: 'user', uuid: 'e', message: { content: '  ' } }, ctx), [])
    const u = parseClaudeTranscriptLine({ type: 'user', uuid: 'u1', message: { content: 'hello' } }, ctx)
    assert.deepEqual(u, [{ type: 'user/message', text: 'hello', externalId: 'claude:u1:0' }])

    const a = parseClaudeTranscriptLine(
      { type: 'assistant', uuid: 'a1', message: { id: 'm1', content: [{ type: 'tool_use', id: 'tu1', name: 'Bash', input: { command: 'ls' } }] } },
      ctx,
    )
    assert.deepEqual(a, [{ type: 'tool/call', id: 'tu1', name: 'Bash', arguments: '{"command":"ls"}', externalId: 'claude:tool_use:tu1' }])

    const r = parseClaudeTranscriptLine(
      { type: 'user', uuid: 'u2', message: { content: [{ type: 'tool_result', tool_use_id: 'tu1', content: [{ type: 'text', text: '0123456789ABCDEF' }], is_error: true }] } },
      ctx,
    )
    assert.equal(r[0]!.type, 'tool/result')
    assert.equal(r[0]!.name, 'Bash')
    assert.equal(r[0]!.ok, false)
    assert.equal(r[0]!.detail, '0123456789… (truncated)')

    const t = parseClaudeTranscriptLine({ type: 'assistant', uuid: 'a2', message: { id: 'm2', content: [{ type: 'text', text: 'done' }] } })
    assert.deepEqual(
      t.map((e) => e.type),
      ['assistant/message', 'turn/end'],
    )
  })

  test('claude: stateful turn/end is cancelled when a tool_use of the same message follows', () => {
    const ctx = createParseContext()
    const text = parseClaudeTranscriptLine({ type: 'assistant', uuid: 'a1', message: { id: 'm1', content: [{ type: 'text', text: 'let me check' }] } }, ctx)
    assert.deepEqual(text.map((e) => e.type), ['assistant/message'])
    const tool = parseClaudeTranscriptLine(
      { type: 'assistant', uuid: 'a2', message: { id: 'm1', content: [{ type: 'tool_use', id: 't', name: 'Read', input: {} }] } },
      ctx,
    )
    assert.deepEqual(tool.map((e) => e.type), ['tool/call'])
    parseClaudeTranscriptLine({ type: 'assistant', uuid: 'a3', message: { id: 'm2', content: [{ type: 'text', text: 'all done' }] } }, ctx)
    const next = parseClaudeTranscriptLine({ type: 'user', uuid: 'u9', message: { content: 'thanks' } }, ctx)
    assert.deepEqual(next.map((e) => e.type), ['turn/end', 'user/message'])
  })

  test('codex: session_meta, messages (deduped pair), function_call(_output), task_complete', () => {
    const ctx = createParseContext()
    parseCodexTranscriptLine({ type: 'session_meta', payload: { id: 'cx-1', cwd: '/w' } }, ctx)
    assert.equal(ctx.sessionId, 'cx-1')
    assert.deepEqual(
      parseCodexTranscriptLine({ type: 'response_item', payload: { type: 'message', role: 'user', content: [{ type: 'input_text', text: '<environment_context>x' }] } }, ctx),
      [],
    )
    const ev1 = parseCodexTranscriptLine({ timestamp: 't1', type: 'event_msg', payload: { type: 'user_message', message: 'hi' } }, ctx)
    const ev2 = parseCodexTranscriptLine(
      { timestamp: 't1', type: 'response_item', payload: { type: 'message', role: 'user', content: [{ type: 'input_text', text: 'hi' }] } },
      ctx,
    )
    assert.equal(ev1.length, 1)
    assert.equal(ev2.length, 0)
    const call = parseCodexTranscriptLine({ type: 'response_item', payload: { type: 'function_call', name: 'shell', arguments: '{"cmd":"ls"}', call_id: 'c1' } }, ctx)
    assert.deepEqual(call, [
      {
        type: 'assistant/message',
        text: '',
        tool_calls: [{ id: 'c1', name: 'shell', arguments: '{"cmd":"ls"}' }],
        externalId: 'codex:callmsg:c1',
      },
      { type: 'tool/call', id: 'c1', name: 'shell', arguments: '{"cmd":"ls"}', externalId: 'codex:call:c1' },
    ])
    const out = parseCodexTranscriptLine(
      { type: 'response_item', payload: { type: 'function_call_output', call_id: 'c1', output: JSON.stringify({ output: 'files', metadata: { exit_code: 1 } }) } },
      ctx,
    )
    assert.equal(out[0]!.detail, 'files')
    assert.equal(out[0]!.ok, false)
    assert.equal(out[0]!.name, 'shell')
    const agent = parseCodexTranscriptLine({ timestamp: 't2', type: 'event_msg', payload: { type: 'agent_message', message: 'ok' } }, ctx)
    assert.equal(agent[0]!.type, 'assistant/message')
    const end = parseCodexTranscriptLine({ type: 'event_msg', payload: { type: 'task_complete', turn_id: 'tt' } }, ctx)
    assert.deepEqual(end, [{ type: 'turn/end', reason: 'end_turn', externalId: 'codex:turnend:tt' }])
  })

  test('gemini: parses messages from an index with tool calls', () => {
    const json = {
      sessionId: 'gs-1',
      messages: [
        { id: 'm1', type: 'user', content: 'hi' },
        {
          id: 'm2',
          type: 'gemini',
          content: 'sure',
          toolCalls: [{ id: 'tc1', name: 'ls', args: { p: '.' }, status: 'success', result: [{ functionResponse: { response: { output: 'a b' } } }] }],
        },
        { id: 'm3', type: 'gemini', content: 'done' },
      ],
    }
    const all = parseGeminiTranscript(json, 0)
    assert.equal(all.sessionId, 'gs-1')
    assert.equal(all.messageCount, 3)
    assert.deepEqual(
      all.events.map((e) => e.type),
      ['user/message', 'assistant/message', 'tool/call', 'tool/result', 'assistant/message', 'turn/end'],
    )
    assert.equal(all.events[3]!.detail, 'a b')
    assert.equal(parseGeminiTranscript(json, 2).events.length, 2)
  })
})

describe('TerminalCliSyncManager', () => {
  function claudeDir(cwd: string) {
    const dir = join(root, '.claude', 'projects', encodeClaudeProjectDir(cwd))
    mkdirSync(dir, { recursive: true })
    return dir
  }
  const userLine = (uuid: string, text: string) => j({ type: 'user', uuid, sessionId: 's', message: { content: text } })
  const asstLine = (uuid: string, text: string) =>
    j({ type: 'assistant', uuid, sessionId: 's', message: { id: `m-${uuid}`, stop_reason: 'end_turn', content: [{ type: 'text', text }] } })

  test('resume seeding: pre-existing turns are not re-appended, only new ones are, seq is persisted', async () => {
    const cwd = join(root, 'proj')
    mkdirSync(cwd)
    const dir = claudeDir(cwd)
    const file = join(dir, 'sid-A.jsonl')
    writeFileSync(file, userLine('u1', 'old q') + asstLine('a1', 'old a'))
    const sink = new MemorySink()
    sink.seq = 10
    const mgr = new TerminalCliSyncManager(sink, { homeDir: root, pollIntervalMs: 60_000 })
    mgr.registerTerminal({ terminalSessionId: 't1', agentId: 'ag', cliId: 'claude', cwd, initialRemoteSessionId: 'sid-A' })

    assert.equal((await mgr.syncTerminal('t1')).syncedCount, 0)
    assert.equal(sink.events.length, 0)

    appendFileSync(file, userLine('u2', 'new q') + asstLine('a2', 'new a'))
    const res = await mgr.syncTerminal('t1')
    assert.equal(res.ok, true)
    assert.equal(res.syncedCount, 6) // turn/start, user, step/start, assistant, step/end, turn/end
    assert.deepEqual(sink.types(), ['turn/start', 'user/message', 'step/start', 'assistant/message', 'step/end', 'turn/end'])
    assert.equal(sink.events[0]!.turn, 1)
    assert.equal(sink.events.at(-1)!.turn, 1)
    const last = sink.patches.at(-1)!
    assert.deepEqual(last.acpRemoteSessions, { 'npx -y @zed-industries/claude-code-acp': { sessionId: 'sid-A', syncedEventSeq: 16 } })

    // idempotent
    assert.equal((await mgr.syncTerminal('t1')).syncedCount, 0)
    mgr.disposeAll()
  })

  test('fresh session auto-discovery, partial lines, truncation without duplicates, flush on close', async () => {
    const cwd = join(root, 'proj2')
    mkdirSync(cwd)
    const dir = claudeDir(cwd)
    writeFileSync(join(dir, 'preexisting.jsonl'), userLine('x', 'unrelated'))
    const sink = new MemorySink()
    const mgr = new TerminalCliSyncManager(sink, { homeDir: root, pollIntervalMs: 60_000 })
    mgr.registerTerminal({ terminalSessionId: 't2', agentId: 'ag2', cliId: 'claude-code', cwd })
    assert.equal((await mgr.syncTerminal('t2')).syncedCount, 0)

    const file = join(dir, 'fresh-sid.jsonl')
    const first = userLine('u1', 'hello')
    const second = asstLine('a1', 'world')
    writeFileSync(file, first + second.slice(0, 20)) // partial tail
    const r1 = await mgr.syncTerminal('t2')
    assert.equal(r1.remoteSessionId, 'fresh-sid')
    assert.deepEqual(sink.types(), ['turn/start', 'user/message', 'step/start'])
    appendFileSync(file, second.slice(20))
    await mgr.syncTerminal('t2')
    assert.deepEqual(sink.types(), ['turn/start', 'user/message', 'step/start', 'assistant/message', 'step/end', 'turn/end'])

    // truncate + rewrite the same content: dedup prevents duplicates
    writeFileSync(file, first + second)
    const before = sink.events.length
    await mgr.syncTerminal('t2')
    assert.equal(sink.events.length, before)

    appendFileSync(file, userLine('u2', 'last words'))
    const closed = await mgr.flushAndUnregister('t2')
    // turn/start + user/message + step/start + closing step/end + turn/end(stopped)
    assert.equal(closed.syncedCount, 5)
    assert.equal(sink.events.at(-1)!.type, 'turn/end')
    assert.equal(sink.events.at(-1)!.reason, 'stopped')
    assert.equal(sink.events.at(-1)!.turn, 2)
    const patch = sink.patches.at(-1)!
    assert.equal(patch.acpRemoteSessions!['npx -y @zed-industries/claude-code-acp']!.sessionId, 'fresh-sid')
    assert.equal(patch.acpRemoteSessions!['npx -y @zed-industries/claude-code-acp']!.syncedEventSeq, sink.seq)
    assert.equal((await mgr.syncTerminal('t2')).ok, false)
  })

  test('a failed append does not lose or duplicate lines', async () => {
    const cwd = join(root, 'proj3')
    mkdirSync(cwd)
    const dir = claudeDir(cwd)
    const sink = new MemorySink()
    const mgr = new TerminalCliSyncManager(sink, { homeDir: root, pollIntervalMs: 60_000 })
    mgr.registerTerminal({ terminalSessionId: 't3', agentId: 'ag3', cliId: 'claude', cwd })
    writeFileSync(join(dir, 'sid3.jsonl'), userLine('u1', 'a') + userLine('u2', 'b'))
    sink.failNextAppend = true
    assert.equal((await mgr.syncTerminal('t3')).ok, false)
    const ok = await mgr.syncTerminal('t3')
    assert.ok(ok.ok)
    assert.deepEqual(
      sink.events.filter((e) => e.type === 'user/message').map((e) => e.text),
      ['a', 'b'],
    )
    assert.deepEqual(
      sink.events.filter((e) => e.type === 'turn/start').map((e) => e.turn),
      [1, 2],
    )
    mgr.disposeAll()
  })

  test('seeds dedup from existing event externalIds', async () => {
    const cwd = join(root, 'proj4')
    mkdirSync(cwd)
    const dir = claudeDir(cwd)
    const sink = new MemorySink()
    sink.events.push({ type: 'user/message', text: 'a', externalId: 'claude:u1:0', seq: 1 })
    sink.seq = 1
    const mgr = new TerminalCliSyncManager(sink, { homeDir: root, pollIntervalMs: 60_000 })
    mgr.registerTerminal({ terminalSessionId: 't4', agentId: 'ag4', cliId: 'claude', cwd })
    writeFileSync(join(dir, 'sid4.jsonl'), userLine('u1', 'a') + userLine('u2', 'b'))
    assert.equal((await mgr.syncTerminal('t4')).syncedCount, 3) // turn/start, user/message(b), step/start
    assert.deepEqual(
      sink.events.filter((e) => e.type === 'user/message').map((e) => e.text),
      ['a', 'b'],
    )
    mgr.disposeAll()
  })

  test('codex: fresh discovery by uuid suffix and cwd match; other cwd ignored', async () => {
    const cwd = join(root, 'cx')
    mkdirSync(cwd)
    const d = new Date()
    const day = join(root, '.codex', 'sessions', String(d.getFullYear()), String(d.getMonth() + 1).padStart(2, '0'), String(d.getDate()).padStart(2, '0'))
    mkdirSync(day, { recursive: true })
    const sink = new MemorySink()
    const mgr = new TerminalCliSyncManager(sink, { homeDir: root, pollIntervalMs: 60_000 })
    mgr.registerTerminal({ terminalSessionId: 'tc', agentId: 'agc', cliId: 'codex', cwd })
    const sid = '0199aaaa-bbbb-cccc-dddd-eeeeeeeeeeee'
    writeFileSync(join(day, 'rollout-2026-01-01T00-00-00-11111111-2222-3333-4444-555555555555.jsonl'), j({ type: 'session_meta', payload: { id: 'x', cwd: '/elsewhere' } }))
    writeFileSync(
      join(day, `rollout-2026-01-01T00-00-01-${sid}.jsonl`),
      j({ type: 'session_meta', payload: { id: sid, cwd } }) +
        j({ timestamp: 't1', type: 'event_msg', payload: { type: 'user_message', message: 'go' } }) +
        j({ type: 'response_item', payload: { type: 'function_call', name: 'shell', arguments: '{}', call_id: 'c1' } }) +
        j({ type: 'response_item', payload: { type: 'function_call_output', call_id: 'c1', output: 'x'.repeat(50) } }) +
        j({ timestamp: 't3', type: 'event_msg', payload: { type: 'agent_message', message: 'fin' } }) +
        j({ type: 'event_msg', payload: { type: 'task_complete', turn_id: 'tt' } }),
    )
    const res = await mgr.syncTerminal('tc')
    assert.equal(res.remoteSessionId, sid)
    assert.deepEqual(sink.types(), [
      'turn/start',
      'user/message',
      'step/start',
      'assistant/message',
      'tool/call',
      'tool/result',
      'step/end',
      'step/start',
      'assistant/message',
      'step/end',
      'turn/end',
    ])
    assert.equal(sink.patches.at(-1)!.acpRemoteSessions!['npx -y @zed-industries/codex-acp']!.sessionId, sid)
    mgr.disposeAll()
  })

  test('codex resume seeding finds rollout by sid and skips prior content', async () => {
    const cwd = join(root, 'cx2')
    mkdirSync(cwd)
    const day = join(root, '.codex', 'sessions', '2025', '01', '02')
    mkdirSync(day, { recursive: true })
    const sid = '0199aaaa-bbbb-cccc-dddd-111111111111'
    const file = join(day, `rollout-2025-01-02T00-00-00-${sid}.jsonl`)
    writeFileSync(file, j({ type: 'session_meta', payload: { id: sid, cwd } }) + j({ timestamp: 'a', type: 'event_msg', payload: { type: 'user_message', message: 'old' } }))
    const sink = new MemorySink()
    const mgr = new TerminalCliSyncManager(sink, { homeDir: root, pollIntervalMs: 60_000 })
    mgr.registerTerminal({ terminalSessionId: 'tc2', agentId: 'agc2', cliId: 'codex', cwd, initialRemoteSessionId: sid })
    assert.equal((await mgr.syncTerminal('tc2')).syncedCount, 0)
    appendFileSync(file, j({ timestamp: 'b', type: 'event_msg', payload: { type: 'user_message', message: 'new' } }))
    assert.equal((await mgr.syncTerminal('tc2')).syncedCount, 3)
    assert.equal(sink.events.find((e) => e.type === 'user/message')!.text, 'new')
    mgr.disposeAll()
  })

  test('gemini hook with explicit .json transcriptPath tracks messageCount', async () => {
    const file = join(root, 'session.json')
    const sink = new MemorySink()
    const mgr = new TerminalCliSyncManager(sink, { homeDir: root, pollIntervalMs: 60_000 })
    writeFileSync(file, JSON.stringify({ sessionId: 'gs', messages: [{ id: '1', type: 'user', content: 'q' }] }))
    const r1 = await mgr.ingestHook({ agentId: 'agg', cliId: 'gemini', transcriptPath: file, event: 'AfterAgent' })
    assert.equal(r1.ok, true)
    assert.equal(r1.remoteSessionId, 'gs')
    assert.equal(r1.syncedCount, 3) // turn/start, user/message, step/start
    writeFileSync(
      file,
      JSON.stringify({
        sessionId: 'gs',
        messages: [
          { id: '1', type: 'user', content: 'q' },
          { id: '2', type: 'gemini', content: 'a' },
        ],
      }),
    )
    const r2 = await mgr.ingestHook({ agentId: 'agg', cliId: 'gemini', transcriptPath: file })
    assert.equal(r2.syncedCount, 3) // assistant + step/end + turn/end
    assert.equal((await mgr.ingestHook({ agentId: 'agg', cliId: 'gemini', transcriptPath: file })).syncedCount, 0)
    assert.equal(sink.config.acpRemoteSessions!['gemini --acp']!.sessionId, 'gs')
    mgr.disposeAll()
  })

  test('Stop hook adds a turn/end after a trailing assistant message; unknown cli is rejected', async () => {
    const cwd = join(root, 'proj5')
    mkdirSync(cwd)
    const dir = claudeDir(cwd)
    const sink = new MemorySink()
    const mgr = new TerminalCliSyncManager(sink, { homeDir: root, pollIntervalMs: 60_000 })
    mgr.registerTerminal({ terminalSessionId: 't5', agentId: 'ag5', cliId: 'claude', cwd })
    writeFileSync(
      join(dir, 'sid5.jsonl'),
      j({ type: 'assistant', uuid: 'a1', message: { id: 'm1', stop_reason: null, content: [{ type: 'text', text: 'hi' }] } }),
    )
    const r = await mgr.ingestHook({ terminalSessionId: 't5', event: 'Stop' })
    assert.equal(r.ok, true)
    assert.deepEqual(sink.types(), ['assistant/message', 'turn/end'])
    assert.equal((await mgr.ingestHook({ terminalSessionId: 't5', event: 'Stop' })).syncedCount, 0)

    mgr.registerTerminal({ terminalSessionId: 'tz', agentId: 'agz', cliId: 'unknown-cli', cwd })
    assert.equal((await mgr.syncTerminal('tz')).ok, false)
    assert.equal((await mgr.ingestHook({ agentId: 'x', cliId: 'nope' })).ok, false)
    mgr.disposeAll()
  })
})

describe('agy (Antigravity CLI)', () => {
  const SID = '11111111-2222-3333-4444-555555555555'
  const SID2 = '66666666-7777-8888-9999-000000000000'
  const brain = (sub = 'antigravity-cli') => join(root, '.gemini', sub, 'brain')
  function agyFile(sid: string, sub = 'antigravity-cli') {
    const dir = join(brain(sub), sid, '.system_generated', 'logs')
    mkdirSync(dir, { recursive: true })
    return join(dir, 'transcript.jsonl')
  }
  const userEntry = (step: number, text: string) =>
    j({ step_index: step, source: 'USER_EXPLICIT', type: 'USER_INPUT', status: 'DONE', content: `<USER_REQUEST>\n${text}\n</USER_REQUEST>\n<ADDITIONAL_METADATA>x</ADDITIONAL_METADATA>` })
  const plannerEntry = (step: number, content: string, tool_calls?: unknown[]) =>
    j({ step_index: step, source: 'MODEL', type: 'PLANNER_RESPONSE', status: 'DONE', content, ...(tool_calls ? { tool_calls } : {}) })
  const genericEntry = (step: number, content: string, exit_code?: number) =>
    j({ step_index: step, source: 'MODEL', type: 'GENERIC', status: 'DONE', content, ...(exit_code !== undefined ? { exit_code } : {}) })

  test('normalizeSyncCliId maps agy aliases', () => {
    for (const id of ['agy', 'antigravity', 'antigravity-cli', ' AGY ']) assert.equal(normalizeSyncCliId(id), 'agy')
    assert.equal(normalizeSyncCliId('claude-code'), 'claude')
    assert.equal(normalizeSyncCliId('nope'), undefined)
    const patch = buildCliRemoteSessionPatch({}, 'agy', 'sid', 4)!
    assert.deepEqual(findAcpRemoteSessionForCli({ ...patch }, 'agy'), { sessionId: 'sid', syncedEventSeq: 4 })
  })

  test('cleanAgyUserText strips BIU wrapper and live-context trailer', () => {
    assert.equal(cleanAgyUserText('<USER_REQUEST>\nhello\n</USER_REQUEST>\n<ADDITIONAL_METADATA>m</ADDITIONAL_METADATA>'), 'hello')
    assert.equal(cleanAgyUserText('plain text'), 'plain text')
    assert.equal(
      cleanAgyUserText('<USER_REQUEST>\n[BIU Workbench] ctx a\nctx b\n\n帮我改 bug\n\n当前界面（发送时的动态画面）\nfoo\n</USER_REQUEST>'),
      '帮我改 bug',
    )
    assert.equal(cleanAgyUserText('real\n\nCurrent UI snapshot\nbar'), 'real')
  })

  test('parser: user / planner tool calls / tool results / turn end', () => {
    const ctx = createParseContext(20)
    ctx.sessionId = 'S'
    assert.deepEqual(parseAgyTranscriptLine(userEntry(0, 'hi'), ctx), [{ type: 'user/message', text: 'hi', externalId: 'agy:S:0:user' }])
    const planner = parseAgyTranscriptLine(plannerEntry(4, 'searching', [{ name: 'search_web', args: { query: 'q' } }, { name: 'view' }]), ctx)
    assert.deepEqual(planner, [
      { type: 'tool/call', id: 'agy-4-0', name: 'search_web', arguments: '{"query":"q"}', externalId: 'agy:S:4:tc:0' },
      { type: 'tool/call', id: 'agy-4-1', name: 'view', arguments: '{}', externalId: 'agy:S:4:tc:1' },
      { type: 'assistant/message', text: 'searching', externalId: 'agy:S:4:assistant' },
    ])
    const r1 = parseAgyTranscriptLine(genericEntry(5, 'Created At: a\nCompleted At: b\n' + 'x'.repeat(50), 0), ctx)
    assert.equal(r1.length, 1)
    assert.equal(r1[0]!.id, 'agy-4-0')
    assert.equal(r1[0]!.name, 'search_web')
    assert.equal(r1[0]!.ok, true)
    assert.equal(r1[0]!.detail, 'x'.repeat(20) + '… (truncated)')
    const r2 = parseAgyTranscriptLine(genericEntry(6, 'Created At: a\nboom', 1), ctx)
    assert.equal(r2[0]!.id, 'agy-4-1')
    assert.equal(r2[0]!.ok, false)
    assert.equal(r2[0]!.detail, 'boom')
    const orphan = parseAgyTranscriptLine(genericEntry(7, 'z'), ctx)
    assert.equal(orphan[0]!.id, 'agy-res-7')
    assert.equal(orphan[0]!.name, 'tool')
    assert.deepEqual(parseAgyTranscriptLine(plannerEntry(8, 'done'), ctx).map((e) => e.type), ['assistant/message', 'turn/end'])
    assert.equal(parseAgyTranscriptLine(plannerEntry(8, 'done'), ctx)[1]!.reason, 'complete')
    assert.deepEqual(parseAgyTranscriptLine(j({ step_index: 1, source: 'SYSTEM', type: 'SYSTEM_MESSAGE', content: 'x' }), ctx), [])
  })

  test('fresh session: auto-discovers a new brain dir, ignores baseline/tempmediaStorage, tails from 0, patches acpRemoteSessions', async () => {
    const cwd = join(root, 'agyproj')
    mkdirSync(cwd)
    const old = agyFile(SID2)
    writeFileSync(old, userEntry(0, 'old session'))
    mkdirSync(join(brain(), 'tempmediaStorage'), { recursive: true })
    const sink = new MemorySink()
    const mgr = new TerminalCliSyncManager(sink, { homeDir: root, pollIntervalMs: 60_000 })
    mgr.registerTerminal({ terminalSessionId: 'ta', agentId: 'aga', cliId: 'agy', cwd })
    assert.equal((await mgr.syncTerminal('ta')).syncedCount, 0)

    const file = agyFile(SID)
    writeFileSync(file, userEntry(0, 'hello') + plannerEntry(1, '', [{ name: 'run', args: { c: 1 } }]))
    const r1 = await mgr.syncTerminal('ta')
    assert.equal(r1.remoteSessionId, SID)
    assert.deepEqual(sink.types(), ['turn/start', 'user/message', 'step/start', 'tool/call'])
    appendFileSync(file, genericEntry(2, 'Created At: t\nok', 0) + plannerEntry(3, 'all done'))
    await mgr.syncTerminal('ta')
    assert.deepEqual(sink.types(), [
      'turn/start',
      'user/message',
      'step/start',
      'tool/call',
      'tool/result',
      'step/end',
      'step/start',
      'assistant/message',
      'step/end',
      'turn/end',
    ])
    assert.equal(sink.events.find((e) => e.type === 'tool/result')!.id, 'agy-1-0')
    const last = sink.patches.at(-1)!
    assert.deepEqual(last.acpRemoteSessions, { 'agy acp': { sessionId: SID, syncedEventSeq: 10 } })
    assert.equal((await mgr.syncTerminal('ta')).syncedCount, 0)
    mgr.disposeAll()
  })

  test('resume: seeds offset + prescan (fallback path), only new turns appended', async () => {
    const cwd = join(root, 'agyproj2')
    mkdirSync(cwd)
    const file = agyFile(SID, 'antigravity')
    writeFileSync(file, userEntry(0, 'old q') + plannerEntry(1, 'old a'))
    const sink = new MemorySink()
    const mgr = new TerminalCliSyncManager(sink, { homeDir: root, pollIntervalMs: 60_000 })
    mgr.registerTerminal({ terminalSessionId: 'tb', agentId: 'agb', cliId: 'antigravity', cwd, initialRemoteSessionId: SID })
    assert.equal((await mgr.syncTerminal('tb')).syncedCount, 0)
    assert.equal(sink.events.length, 0)
    appendFileSync(file, userEntry(2, 'new q') + plannerEntry(3, 'new a'))
    const res = await mgr.syncTerminal('tb')
    assert.equal(res.syncedCount, 6)
    assert.deepEqual(sink.types(), ['turn/start', 'user/message', 'step/start', 'assistant/message', 'step/end', 'turn/end'])
    assert.equal(sink.events.find((e) => e.type === 'user/message')!.text, 'new q')
    assert.deepEqual(findAcpRemoteSessionForCli(sink.config, 'agy'), { sessionId: SID, syncedEventSeq: 6 })
    mgr.disposeAll()
  })

  test('agy sync continues turn numbers after Web turns and forwards thinking + token usage', async () => {
    const cwd = join(root, 'agyproj3')
    mkdirSync(cwd)
    const file = agyFile(SID)
    writeFileSync(file, userEntry(0, 'old q') + plannerEntry(1, 'old a'))
    const sink = new MemorySink()
    // Simulate 4 pre-existing Web turns in the BIU session
    for (let t = 1; t <= 4; t++) {
      sink.events.push({ type: 'turn/start', turn: t, seq: ++sink.seq })
    }
    const mgr = new TerminalCliSyncManager(sink, { homeDir: root, pollIntervalMs: 60_000 })
    mgr.registerTerminal({ terminalSessionId: 'tc-stats', agentId: 'ag-stats', cliId: 'agy', cwd, initialRemoteSessionId: SID })
    assert.equal((await mgr.syncTerminal('tc-stats')).syncedCount, 0)

    appendFileSync(
      file,
      userEntry(2, '其实我是做安全产品的') +
        j({
          step_index: 3,
          source: 'MODEL',
          type: 'PLANNER_RESPONSE',
          status: 'DONE',
          input_tokens: 2711,
          cache_read_tokens: 38622,
          output_tokens: 589,
          thinking: 'Let me analyze the security product landscape.',
          content: '先别急着下结论',
        }),
    )
    const res = await mgr.syncTerminal('tc-stats')
    assert.equal(res.ok, true)
    const added = sink.events.slice(4)
    assert.deepEqual(
      added.map((e) => e.type),
      ['turn/start', 'user/message', 'step/start', 'assistant/chunk', 'assistant/message', 'step/end', 'turn/end'],
    )
    assert.equal(added[0]!.turn, 5)
    assert.equal(added[2]!.turn, 5)
    assert.equal(added[2]!.step, 0)
    assert.equal(added[3]!.channel, 'reasoning')
    assert.equal(added[3]!.text, 'Let me analyze the security product landscape.')
    assert.deepEqual(added[4]!.usage, {
      inputTokens: 41333,
      outputTokens: 589,
      totalTokens: 41922,
      cacheReadTokens: 38622,
    })
    assert.equal(added[5]!.turn, 5)
    assert.equal(added[6]!.turn, 5)
    mgr.disposeAll()
  })

  test('claude, codex and gemini parsers forward thinking and token usage', () => {
    const claudeCtx = createParseContext()
    const c1 = parseClaudeTranscriptLine(
      j({
        type: 'assistant',
        uuid: 'cu1',
        message: {
          id: 'cm1',
          usage: { input_tokens: 200, cache_read_input_tokens: 1000, cache_creation_input_tokens: 50, output_tokens: 0 },
          content: [{ type: 'thinking', thinking: 'hmm' }],
        },
      }),
      claudeCtx,
    )
    assert.deepEqual(c1.map((e) => e.type), ['assistant/chunk'])
    assert.equal(c1[0]!.channel, 'reasoning')
    const c2 = parseClaudeTranscriptLine(
      j({
        type: 'assistant',
        uuid: 'cu2',
        message: {
          id: 'cm1',
          stop_reason: 'end_turn',
          usage: { input_tokens: 200, cache_read_input_tokens: 1000, cache_creation_input_tokens: 50, output_tokens: 80 },
          content: [{ type: 'text', text: 'done' }],
        },
      }),
      claudeCtx,
    )
    assert.deepEqual(c2[0]!.usage, { inputTokens: 1250, outputTokens: 80, totalTokens: 1330, cacheReadTokens: 1000 })

    const codexCtx = createParseContext()
    assert.deepEqual(
      parseCodexTranscriptLine(
        j({
          timestamp: 't1',
          type: 'event_msg',
          payload: { type: 'token_count', info: { last_token_usage: { input_tokens: 5000, cached_input_tokens: 4000, output_tokens: 120, total_tokens: 5120 } } },
        }),
        codexCtx,
      ),
      [],
    )
    const cx = parseCodexTranscriptLine(
      j({ timestamp: 't2', type: 'event_msg', payload: { type: 'agent_message', message: 'ok' } }),
      codexCtx,
    )
    assert.deepEqual(cx[0]!.usage, { inputTokens: 5000, outputTokens: 120, totalTokens: 5120, cacheReadTokens: 4000 })

    const gm = parseGeminiTranscript(
      {
        sessionId: 'g1',
        messages: [
          {
            id: 'm1',
            type: 'gemini',
            thoughts: [{ subject: 'Plan', description: 'step 1' }],
            tokens: { input: 3000, output: 150, cached: 2000, total: 3150 },
            content: 'hello',
          },
        ],
      },
      0,
    )
    assert.deepEqual(gm.events.map((e) => e.type), ['assistant/chunk', 'assistant/message', 'turn/end'])
    assert.equal(gm.events[0]!.text, 'Plan\nstep 1')
    assert.deepEqual(gm.events[1]!.usage, { inputTokens: 3000, outputTokens: 150, totalTokens: 3150, cacheReadTokens: 2000 })
  })

  test('suppresses internal [BIU Handoff] handshake turn for agy, gemini, and codex while still persisting remoteSessionId', async () => {
    const handoffPrompt = '[BIU Handoff]\n\nPrevious conversation summary...\n\n请先消化以上历史上下文'

    // 1. agy end-to-end: handoff turn produces 0 Web events, persists SID, next real turn syncs cleanly
    const cwd = join(root, 'agy-handoff')
    mkdirSync(cwd)
    const sinkAgy = new MemorySink()
    const mgrAgy = new TerminalCliSyncManager(sinkAgy, { homeDir: root, pollIntervalMs: 60_000 })
    mgrAgy.registerTerminal({ terminalSessionId: 'th-agy', agentId: 'ag-h1', cliId: 'agy', cwd })
    const agyLog = agyFile(SID)
    writeFileSync(
      agyLog,
      userEntry(0, handoffPrompt) +
        plannerEntry(1, '已接手历史上下文，等待你的下一步指令。'),
    )
    const rHandoff = await mgrAgy.syncTerminal('th-agy')
    assert.equal(rHandoff.ok, true)
    assert.equal(rHandoff.remoteSessionId, SID)
    assert.equal(rHandoff.syncedCount, 0)
    assert.equal(sinkAgy.events.length, 0)
    assert.deepEqual(findAcpRemoteSessionForCli(sinkAgy.config, 'agy'), { sessionId: SID })

    appendFileSync(agyLog, userEntry(2, '继续排查刚才的 bug') + plannerEntry(3, '好的，我们来看日志'))
    const rReal = await mgrAgy.syncTerminal('th-agy')
    assert.equal(rReal.syncedCount, 6)
    assert.deepEqual(sinkAgy.types(), ['turn/start', 'user/message', 'step/start', 'assistant/message', 'step/end', 'turn/end'])
    assert.equal(sinkAgy.events[1]!.text, '继续排查刚才的 bug')
    assert.equal(sinkAgy.events[3]!.text, '好的，我们来看日志')
    mgrAgy.disposeAll()

    // 2. gemini parser: suppresses [BIU Handoff] user + ack even across incremental polls
    const gCtx = createParseContext()
    const g1 = parseGeminiTranscript(
      {
        sessionId: 'gem-h1',
        messages: [{ id: 'm1', type: 'user', content: handoffPrompt }],
      },
      0,
      gCtx,
    )
    assert.equal(g1.sessionId, 'gem-h1')
    assert.equal(g1.events.length, 0)
    const g2 = parseGeminiTranscript(
      {
        sessionId: 'gem-h1',
        messages: [
          { id: 'm1', type: 'user', content: handoffPrompt },
          { id: 'm2', type: 'gemini', content: '已接手' },
          { id: 'm3', type: 'user', content: '帮我写个单测' },
          { id: 'm4', type: 'gemini', content: '马上写' },
        ],
      },
      g1.messageCount,
      gCtx,
    )
    assert.deepEqual(
      g2.events.map((e) => e.type),
      ['user/message', 'assistant/message', 'turn/end'],
    )
    assert.equal(g2.events[0]!.text, '帮我写个单测')
    assert.equal(g2.events[1]!.text, '马上写')

    // 3. codex parser: suppresses [BIU Handoff] user + ack + task_complete, then resumes on next real turn
    const cCtx = createParseContext()
    assert.deepEqual(
      parseCodexTranscriptLine({ type: 'session_meta', payload: { id: 'cx-h1', cwd: '/w' } }, cCtx),
      [],
    )
    assert.equal(cCtx.sessionId, 'cx-h1')
    assert.deepEqual(
      parseCodexTranscriptLine({ timestamp: 't0', type: 'event_msg', payload: { type: 'user_message', message: handoffPrompt } }, cCtx),
      [],
    )
    assert.deepEqual(
      parseCodexTranscriptLine({ timestamp: 't1', type: 'event_msg', payload: { type: 'agent_message', message: '已接手' } }, cCtx),
      [],
    )
    assert.deepEqual(
      parseCodexTranscriptLine({ timestamp: 't2', type: 'event_msg', payload: { type: 'task_complete', turn_id: 'h0' } }, cCtx),
      [],
    )
    const cxRealUser = parseCodexTranscriptLine({ timestamp: 't3', type: 'event_msg', payload: { type: 'user_message', message: '修一下 lint' } }, cCtx)
    const cxRealReply = parseCodexTranscriptLine({ timestamp: 't4', type: 'event_msg', payload: { type: 'agent_message', message: '已修复' } }, cCtx)
    const cxRealEnd = parseCodexTranscriptLine({ timestamp: 't5', type: 'event_msg', payload: { type: 'task_complete', turn_id: 'h1' } }, cCtx)
    assert.equal(cxRealUser[0]!.text, '修一下 lint')
    assert.equal(cxRealReply[0]!.text, '已修复')
    assert.equal(cxRealEnd[0]!.type, 'turn/end')
  })
})

describe('Batch 1 P0/P1 fixes (Gemini tail rescan, syncedEventSeq HWM, bounded memory, non-error close)', () => {
  test('P0 #2: Gemini tail re-scan captures in-place mutations (toolCalls[].result, final content, tokens, turn/end) without duplicates', async () => {
    const file = join(root, 'gemini-inplace.json')
    const sink = new MemorySink()
    const mgr = new TerminalCliSyncManager(sink, { homeDir: root, pollIntervalMs: 60_000 })

    // Poll 1: user message + in-flight gemini tool call (no result / no final content yet)
    writeFileSync(
      file,
      JSON.stringify({
        sessionId: 'gem-live',
        messages: [
          { id: 'u1', type: 'user', content: 'list files' },
          {
            id: 'g1',
            type: 'gemini',
            content: '',
            toolCalls: [{ id: 'tc-1', name: 'ls', args: { dir: '.' } }],
          },
        ],
      }),
    )
    const r1 = await mgr.ingestHook({ agentId: 'ag-gem', cliId: 'gemini', transcriptPath: file })
    assert.equal(r1.ok, true)
    assert.deepEqual(sink.types(), ['turn/start', 'user/message', 'step/start', 'assistant/message', 'tool/call'])

    // Poll 2: Gemini mutates the SAME last message (messages.length stays 2) with tool result + content + tokens
    writeFileSync(
      file,
      JSON.stringify({
        sessionId: 'gem-live',
        messages: [
          { id: 'u1', type: 'user', content: 'list files' },
          {
            id: 'g1',
            type: 'gemini',
            content: 'Found README.md',
            tokens: { input: 200, output: 50, total: 250 },
            toolCalls: [
              {
                id: 'tc-1',
                name: 'ls',
                args: { dir: '.' },
                status: 'success',
                result: [{ functionResponse: { response: { output: 'README.md' } } }],
              },
            ],
          },
        ],
      }),
    )
    const r2 = await mgr.ingestHook({ agentId: 'ag-gem', cliId: 'gemini', transcriptPath: file })
    assert.equal(r2.ok, true)
    assert.equal(sink.events.filter((e) => e.type === 'tool/call').length, 1) // no duplicate tool/call
    assert.equal(sink.events.filter((e) => e.type === 'tool/result').length, 1)
    assert.equal(sink.events.find((e) => e.type === 'tool/result')!.detail, 'README.md')
    const asst = sink.events.find((e) => e.type === 'assistant/message' && e.text)
    assert.equal(asst?.text, 'Found README.md')
    assert.deepEqual(asst?.usage, { inputTokens: 200, outputTokens: 50, totalTokens: 250 })

    // Poll 3: in-place streaming completion on a pure text message emits turn/end
    writeFileSync(
      file,
      JSON.stringify({
        sessionId: 'gem-live',
        messages: [
          { id: 'u1', type: 'user', content: 'list files' },
          {
            id: 'g1',
            type: 'gemini',
            content: 'Found README.md',
            tokens: { input: 200, output: 50, total: 250 },
            toolCalls: [
              {
                id: 'tc-1',
                name: 'ls',
                args: { dir: '.' },
                status: 'success',
                result: [{ functionResponse: { response: { output: 'README.md' } } }],
              },
            ],
          },
          { id: 'g2', type: 'gemini', content: '' },
        ],
      }),
    )
    await mgr.ingestHook({ agentId: 'ag-gem', cliId: 'gemini', transcriptPath: file })
    writeFileSync(
      file,
      JSON.stringify({
        sessionId: 'gem-live',
        messages: [
          { id: 'u1', type: 'user', content: 'list files' },
          {
            id: 'g1',
            type: 'gemini',
            content: 'Found README.md',
            tokens: { input: 200, output: 50, total: 250 },
            toolCalls: [
              {
                id: 'tc-1',
                name: 'ls',
                args: { dir: '.' },
                status: 'success',
                result: [{ functionResponse: { response: { output: 'README.md' } } }],
              },
            ],
          },
          { id: 'g2', type: 'gemini', content: 'All done!', tokens: { input: 300, output: 20, total: 320 } },
        ],
      }),
    )
    await mgr.ingestHook({ agentId: 'ag-gem', cliId: 'gemini', transcriptPath: file })
    assert.equal(sink.events.at(-1)!.type, 'turn/end')
    assert.equal(sink.events.filter((e) => e.type === 'assistant/message').at(-1)!.text, 'All done!')
    mgr.disposeAll()
  })

  test('P0 #4: syncedEventSeq is never seeded from pre-existing Web events when synced === 0 and preserves prior HWM', async () => {
    const cwd = join(root, 'hwm-proj')
    mkdirSync(cwd)

    const sink = new MemorySink()
    // Pre-existing Web events (seq 1..5) and a prior syncedEventSeq of 2
    for (let i = 1; i <= 5; i++) {
      sink.events.push({ type: 'user/message', text: `web-${i}`, seq: ++sink.seq })
    }
    sink.config = {
      acpRemoteSessions: {
        'agy acp': { sessionId: 'old-sid', syncedEventSeq: 2 },
      },
    }

    const mgr = new TerminalCliSyncManager(sink, { homeDir: root, pollIntervalMs: 60_000 })
    mgr.registerTerminal({ terminalSessionId: 't-hwm', agentId: 'ag-hwm', cliId: 'agy', cwd })

    // Only a suppressed handoff turn => synced === 0, new sid discovered
    const brainDir = join(root, '.gemini', 'antigravity-cli', 'brain', 'aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee', '.system_generated', 'logs')
    mkdirSync(brainDir, { recursive: true })
    const agyLog = join(brainDir, 'transcript.jsonl')
    writeFileSync(
      agyLog,
      j({ step_index: 0, source: 'USER_EXPLICIT', type: 'USER_INPUT', status: 'DONE', content: '[BIU Handoff]\n\nctx' }) +
        j({ step_index: 1, source: 'MODEL', type: 'PLANNER_RESPONSE', status: 'DONE', content: '已接手' }),
    )
    const r0 = await mgr.syncTerminal('t-hwm')
    assert.equal(r0.syncedCount, 0)
    assert.equal(r0.remoteSessionId, 'aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee')
    // Must preserve prior syncedEventSeq=2 instead of jumping to Web's seq=5!
    assert.deepEqual(findAcpRemoteSessionForCli(sink.config, 'agy'), {
      sessionId: 'aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee',
      syncedEventSeq: 2,
    })

    // Once a real turn syncs (synced > 0), syncedEventSeq advances to the newly appended seq
    appendFileSync(
      agyLog,
      j({ step_index: 2, source: 'USER_EXPLICIT', type: 'USER_INPUT', status: 'DONE', content: 'real prompt' }),
    )
    const r1 = await mgr.syncTerminal('t-hwm')
    assert.ok(r1.syncedCount > 0)
    assert.equal(findAcpRemoteSessionForCli(sink.config, 'agy')?.syncedEventSeq, sink.seq)
    mgr.disposeAll()
  })

  test('P0 #7: evicts unregistered hook states on stop/TTL, caps seenByAgent, and clears caches on disposeAll', async () => {
    const file = join(root, 'mem-claude.jsonl')
    writeFileSync(
      file,
      j({ type: 'user', uuid: 'u1', sessionId: 's1', message: { content: 'hi' } }) +
        j({ type: 'user', uuid: 'u2', sessionId: 's1', message: { content: 'there' } }) +
        j({ type: 'user', uuid: 'u3', sessionId: 's1', message: { content: 'friend' } }),
    )
    const sink = new MemorySink()
    const mgr = new TerminalCliSyncManager(sink, {
      homeDir: root,
      pollIntervalMs: 60_000,
      maxSeenPerAgent: 4,
      unregisteredHookTtlMs: 30,
    })
    const internals = mgr as unknown as {
      states: Map<string, unknown>
      seenByAgent: Map<string, Set<string>>
      seededAgents: Set<string>
    }

    // Non-stop hook creates unregistered state; seenByAgent is capped at maxSeenPerAgent=4
    await mgr.ingestHook({ agentId: 'ag-mem', cliId: 'claude', transcriptPath: file })
    assert.equal(internals.states.size, 1)
    assert.ok((internals.seenByAgent.get('ag-mem')?.size ?? 0) <= 4)

    // Stop hook evicts unregistered state immediately
    await mgr.ingestHook({ agentId: 'ag-mem', cliId: 'claude', transcriptPath: file, event: 'Stop' })
    assert.equal(internals.states.size, 0)

    // Idle unregistered state is evicted after TTL on next ingestHook
    await mgr.ingestHook({ agentId: 'ag-idle', cliId: 'claude', transcriptPath: file })
    assert.equal(internals.states.size, 1)
    await new Promise((r) => setTimeout(r, 50))
    await mgr.ingestHook({ agentId: 'ag-fresh', cliId: 'claude', transcriptPath: file })
    assert.equal(internals.states.size, 1)

    // disposeAll clears seenByAgent & seededAgents
    assert.ok(internals.seenByAgent.size > 0)
    assert.ok(internals.seededAgents.size > 0)
    mgr.disposeAll()
    assert.equal(internals.states.size, 0)
    assert.equal(internals.seenByAgent.size, 0)
    assert.equal(internals.seededAgents.size, 0)
  })

  test('P1 #9: closing an open turn emits end_turn after assistant/tool content and stopped (non-error) after user prompt', async () => {
    const cwd = join(root, 'close-proj')
    mkdirSync(cwd)
    const dir = join(root, '.claude', 'projects', encodeClaudeProjectDir(cwd))
    mkdirSync(dir, { recursive: true })

    // Case 1: open turn with assistant/tool content => reason: 'end_turn'
    const sink1 = new MemorySink()
    const mgr1 = new TerminalCliSyncManager(sink1, { homeDir: root, pollIntervalMs: 60_000 })
    mgr1.registerTerminal({ terminalSessionId: 't-asst', agentId: 'ag-c1', cliId: 'claude', cwd })
    writeFileSync(
      join(dir, 'close-tool.jsonl'),
      j({ type: 'user', uuid: 'u1', sessionId: 'c1', message: { content: 'run ls' } }) +
        j({ type: 'assistant', uuid: 'a1', sessionId: 'c1', message: { id: 'm1', content: [{ type: 'tool_use', id: 'tu1', name: 'Bash', input: {} }] } }),
    )
    await mgr1.syncTerminal('t-asst')
    await mgr1.flushAndUnregister('t-asst')
    assert.equal(sink1.events.at(-1)!.type, 'turn/end')
    assert.equal(sink1.events.at(-1)!.reason, 'end_turn')
    mgr1.disposeAll()

    // Case 2: open turn with only user prompt => reason: 'stopped' (never 'cancelled')
    const sink2 = new MemorySink()
    const mgr2 = new TerminalCliSyncManager(sink2, { homeDir: root, pollIntervalMs: 60_000 })
    mgr2.registerTerminal({ terminalSessionId: 't-user', agentId: 'ag-c2', cliId: 'claude', cwd })
    writeFileSync(
      join(dir, 'close-user.jsonl'),
      j({ type: 'user', uuid: 'u2', sessionId: 'c2', message: { content: 'pending question' } }),
    )
    await mgr2.syncTerminal('t-user')
    await mgr2.flushAndUnregister('t-user')
    assert.equal(sink2.events.at(-1)!.type, 'turn/end')
    assert.equal(sink2.events.at(-1)!.reason, 'stopped')
    mgr2.disposeAll()
  })

  test('reattaching after Host restart without saved byteOffset seeds at EOF (never replays historical ACP turns or leaves completed agents busy)', async () => {
    const cwd = join(root, 'reattach-agy')
    mkdirSync(cwd)
    const sid = 'aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee'
    const dir = join(root, '.gemini', 'antigravity-cli', 'brain', sid, '.system_generated', 'logs')
    mkdirSync(dir, { recursive: true })
    const file = join(dir, 'transcript.jsonl')
    writeFileSync(
      file,
      j({ step_index: 0, source: 'USER_EXPLICIT', type: 'USER_INPUT', status: 'DONE', content: '<USER_REQUEST>\nold web acp turn\n</USER_REQUEST>' }) +
        j({
          step_index: 1,
          source: 'MODEL',
          type: 'PLANNER_RESPONSE',
          status: 'DONE',
          thinking: 'Historical architecture review thinking...',
          content: 'old web acp reply',
        }),
    )

    const sink = new MemorySink()
    // Simulate a completed Web ACP session that has no externalIds on historical turns
    sink.events.push({ type: 'turn/start', turn: 1, seq: ++sink.seq })
    sink.events.push({ type: 'user/message', text: 'old web acp turn', seq: ++sink.seq })
    sink.events.push({ type: 'assistant/message', text: 'old web acp reply', seq: ++sink.seq })
    sink.events.push({ type: 'turn/end', turn: 1, reason: 'complete', seq: ++sink.seq })

    const committed: Array<{ filePath: string; byteOffset: number; remoteSessionId?: string }> = []
    const mgr = new TerminalCliSyncManager(sink, {
      homeDir: root,
      pollIntervalMs: 60_000,
      onCursorCommitted: (_tid, info) => committed.push(info),
    })
    mgr.registerTerminal({
      terminalSessionId: 't-reattach',
      agentId: 'ag-done',
      cliId: 'agy',
      cwd,
      initialRemoteSessionId: sid,
      startedAt: Date.now() - 60_000,
      catchUpExisting: true,
    })

    const res = await mgr.syncTerminal('t-reattach')
    assert.equal(res.syncedCount, 0)
    assert.equal(mgr.isAgentBusy('ag-done'), false)
    assert.equal(sink.events.length, 4)
    assert.ok(committed.length >= 1 && committed.at(-1)!.byteOffset > 0)

    // With saved initialFilePath + initialByteOffset, a new turn appended during Host downtime IS caught up cleanly
    const savedOffset = committed.at(-1)!.byteOffset
    mgr.disposeAll()

    appendFileSync(
      file,
      j({ step_index: 2, source: 'USER_EXPLICIT', type: 'USER_INPUT', status: 'DONE', content: '<USER_REQUEST>\nduring downtime\n</USER_REQUEST>' }) +
        j({ step_index: 3, source: 'MODEL', type: 'PLANNER_RESPONSE', status: 'DONE', content: 'caught up reply' }),
    )
    const mgr2 = new TerminalCliSyncManager(sink, { homeDir: root, pollIntervalMs: 60_000 })
    mgr2.registerTerminal({
      terminalSessionId: 't-reattach',
      agentId: 'ag-done',
      cliId: 'agy',
      cwd,
      initialRemoteSessionId: sid,
      initialFilePath: file,
      initialByteOffset: savedOffset,
    })
    const res2 = await mgr2.syncTerminal('t-reattach')
    assert.ok(res2.syncedCount > 0)
    assert.equal(mgr2.isAgentBusy('ag-done'), false)
    assert.equal(sink.events.filter((e) => e.type === 'user/message').at(-1)!.text, 'during downtime')
    assert.equal(sink.events.filter((e) => e.type === 'assistant/message').at(-1)!.text, 'caught up reply')
    mgr2.disposeAll()
  })
})

describe('P0 regressions: busy status, event ordering, turn envelope, and cache cleanup', () => {
  function claudeDir(cwd: string) {
    const dir = join(root, '.claude', 'projects', encodeClaudeProjectDir(cwd))
    mkdirSync(dir, { recursive: true })
    return dir
  }
  const userLine = (uuid: string, text: string) => j({ type: 'user', uuid, sessionId: 's', message: { content: text } })
  const asstLine = (uuid: string, text: string) =>
    j({ type: 'assistant', uuid, sessionId: 's', message: { id: `m-${uuid}`, stop_reason: 'end_turn', content: [{ type: 'text', text }] } })

  test('tracks external CLI busy state across turn lifecycle, emits agent/status, and clears on turn/end, close, or dispose', async () => {
    const cwd = join(root, 'busy-proj')
    mkdirSync(cwd)
    const dir = claudeDir(cwd)
    const file = join(dir, 'busy-sid.jsonl')
    const sink = new MemorySink()
    const mgr = new TerminalCliSyncManager(sink, { homeDir: root, pollIntervalMs: 60_000 })
    mgr.registerTerminal({ terminalSessionId: 'tb1', agentId: 'ag-busy', cliId: 'claude', cwd })

    assert.equal(mgr.isAgentBusy('ag-busy'), false)
    assert.deepEqual(mgr.getBusyAgentIds(), [])

    // 1. User starts turn -> busy=true, agent/status=running(step=0)
    writeFileSync(file, userLine('u1', 'long task'))
    await mgr.syncTerminal('tb1')
    assert.equal(mgr.isAgentBusy('ag-busy'), true)
    assert.deepEqual(mgr.getBusyAgentIds(), ['ag-busy'])
    assert.deepEqual(sink.statusEvents, [{ agentId: 'ag-busy', status: 'running', step: 0 }])

    // 2. Tool call + tool result + next step -> still busy, emits running(step=1)
    appendFileSync(
      file,
      j({ type: 'assistant', uuid: 'a-tool', sessionId: 's', message: { id: 'm-t', content: [{ type: 'tool_use', id: 'tu1', name: 'Bash', input: { command: 'sleep 10' } }] } }) +
        j({ type: 'user', uuid: 'u-res', sessionId: 's', message: { content: [{ type: 'tool_result', tool_use_id: 'tu1', content: 'ok' }] } }),
    )
    await mgr.syncTerminal('tb1')
    assert.equal(mgr.isAgentBusy('ag-busy'), true)

    // 3. Final assistant message -> turn/end -> busy=false, agent/status=idle
    appendFileSync(file, asstLine('a-final', 'finished'))
    await mgr.syncTerminal('tb1')
    assert.equal(mgr.isAgentBusy('ag-busy'), false)
    assert.deepEqual(mgr.getBusyAgentIds(), [])
    assert.deepEqual(sink.statusEvents, [
      { agentId: 'ag-busy', status: 'running', step: 0 },
      { agentId: 'ag-busy', status: 'running', step: 1 },
      { agentId: 'ag-busy', status: 'idle' },
    ])

    // 4. Mid-turn flushAndUnregister (even if append fails) must clear busy and emit idle
    sink.statusEvents.length = 0
    appendFileSync(file, userLine('u2', 'interrupted task'))
    await mgr.syncTerminal('tb1')
    assert.equal(mgr.isAgentBusy('ag-busy'), true)
    sink.failNextAppend = true
    await mgr.flushAndUnregister('tb1')
    assert.equal(mgr.isAgentBusy('ag-busy'), false)
    assert.equal(sink.statusEvents.at(-1)?.status, 'idle')

    // 5. disposeAll clears busy and emits idle
    sink.statusEvents.length = 0
    mgr.registerTerminal({ terminalSessionId: 'tb2', agentId: 'ag-busy-2', cliId: 'claude', cwd })
    const file2 = join(dir, 'busy-sid-2.jsonl')
    writeFileSync(file2, userLine('u3', 'dispose mid-turn'))
    await mgr.syncTerminal('tb2')
    assert.equal(mgr.isAgentBusy('ag-busy-2'), true)
    mgr.disposeAll()
    assert.equal(mgr.isAgentBusy('ag-busy-2'), false)
    assert.equal(sink.statusEvents.at(-1)?.agentId, 'ag-busy-2')
    assert.equal(sink.statusEvents.at(-1)?.status, 'idle')
  })

  test('gemini parser emits assistant/message with tool_calls BEFORE tool/call and tool/result so deriveMessages and session-heal have zero interrupted errors', async () => {
    const file = join(root, 'gemini-tools.json')
    const sink = new MemorySink()
    const mgr = new TerminalCliSyncManager(sink, { homeDir: root, pollIntervalMs: 60_000 })
    writeFileSync(
      file,
      JSON.stringify({
        sessionId: 'gem-tools-1',
        messages: [
          { id: 'u1', type: 'user', content: 'inspect dir' },
          {
            id: 'g1',
            type: 'gemini',
            content: '',
            tokens: { input: 100, output: 20, total: 120 },
            toolCalls: [
              {
                id: 'tc-1',
                name: 'list_dir',
                args: { path: '.' },
                status: 'success',
                result: [{ functionResponse: { response: { output: 'README.md' } } }],
              },
            ],
          },
          { id: 'g2', type: 'gemini', content: 'Found README.md' },
        ],
      }),
    )
    await mgr.ingestHook({ agentId: 'ag-gem', cliId: 'gemini', transcriptPath: file })

    const types = sink.types()
    const asstIdx = types.indexOf('assistant/message')
    const callIdx = types.indexOf('tool/call')
    const resIdx = types.indexOf('tool/result')
    assert.ok(asstIdx >= 0 && callIdx > asstIdx && resIdx > callIdx, `unexpected event order: ${types.join(', ')}`)
    assert.deepEqual(sink.events[asstIdx]!.tool_calls, [{ id: 'tc-1', name: 'list_dir', arguments: '{"path":"."}' }])
    assert.deepEqual(sink.events[asstIdx]!.usage, { inputTokens: 100, outputTokens: 20, totalTokens: 120 })

    const sessionEvents = sink.events as unknown as SessionEvent[]
    assert.equal(rebuildHealedEvents(sessionEvents), null, 'session-heal must not find orphan tool calls')
    const derived = deriveMessages(sessionEvents)
    const toolMsgs = derived.filter((m) => m.role === 'tool')
    assert.equal(toolMsgs.length, 1)
    assert.equal(toolMsgs[0]!.content, 'README.md')
    assert.equal(
      derived.some((m) => typeof m.content === 'string' && m.content.includes('interrupted')),
      false,
    )
    mgr.disposeAll()
  })

  test('codex parser emits assistant/message with tool_calls before tool/call and tool/result (including parallel calls) so deriveMessages preserves results', async () => {
    const cwd = join(root, 'cx-tools')
    mkdirSync(cwd)
    const d = new Date()
    const day = join(root, '.codex', 'sessions', String(d.getFullYear()), String(d.getMonth() + 1).padStart(2, '0'), String(d.getDate()).padStart(2, '0'))
    mkdirSync(day, { recursive: true })
    const sink = new MemorySink()
    const mgr = new TerminalCliSyncManager(sink, { homeDir: root, pollIntervalMs: 60_000 })
    mgr.registerTerminal({ terminalSessionId: 'tcx', agentId: 'ag-cx', cliId: 'codex', cwd })
    const sid = '0199cccc-bbbb-cccc-dddd-eeeeeeeeeeee'
    writeFileSync(
      join(day, `rollout-2026-01-01T00-00-01-${sid}.jsonl`),
      j({ type: 'session_meta', payload: { id: sid, cwd } }) +
        j({ timestamp: 't1', type: 'event_msg', payload: { type: 'user_message', message: 'check two files' } }) +
        j({ type: 'response_item', payload: { type: 'function_call', name: 'read_file', arguments: '{"p":"a"}', call_id: 'c1' } }) +
        j({ type: 'response_item', payload: { type: 'function_call', name: 'read_file', arguments: '{"p":"b"}', call_id: 'c2' } }) +
        j({ type: 'response_item', payload: { type: 'function_call_output', call_id: 'c1', output: 'alpha' } }) +
        j({ type: 'response_item', payload: { type: 'function_call_output', call_id: 'c2', output: 'beta' } }) +
        j({ timestamp: 't3', type: 'event_msg', payload: { type: 'agent_message', message: 'both read' } }) +
        j({ type: 'event_msg', payload: { type: 'task_complete', turn_id: 'tt-cx' } }),
    )
    await mgr.syncTerminal('tcx')

    const sessionEvents = sink.events as unknown as SessionEvent[]
    assert.equal(rebuildHealedEvents(sessionEvents), null, 'session-heal must not inject interrupted tool errors')
    const derived = deriveMessages(sessionEvents)
    const toolMsgs = derived.filter((m) => m.role === 'tool')
    assert.deepEqual(
      toolMsgs.map((m) => ({ id: m.tool_call_id, content: m.content })),
      [
        { id: 'c1', content: 'alpha' },
        { id: 'c2', content: 'beta' },
      ],
    )
    mgr.disposeAll()
  })

  test('expandWithTurnEnvelope never emits turn/end with turn: undefined and skips orphaned turn/end', async () => {
    const cwd = join(root, 'turn-undef')
    mkdirSync(cwd)
    const d = new Date()
    const day = join(root, '.codex', 'sessions', String(d.getFullYear()), String(d.getMonth() + 1).padStart(2, '0'), String(d.getDate()).padStart(2, '0'))
    mkdirSync(day, { recursive: true })
    const sid = '0199dddd-bbbb-cccc-dddd-eeeeeeeeeeee'
    const file = join(day, `rollout-2026-01-01T00-00-01-${sid}.jsonl`)

    // 1. Orphaned task_complete with no open turn and no preceding content is skipped
    const sink1 = new MemorySink()
    const mgr1 = new TerminalCliSyncManager(sink1, { homeDir: root, pollIntervalMs: 60_000 })
    mgr1.registerTerminal({ terminalSessionId: 'tu1', agentId: 'ag-tu1', cliId: 'codex', cwd })
    writeFileSync(
      file,
      j({ type: 'session_meta', payload: { id: sid, cwd } }) +
        j({ type: 'event_msg', payload: { type: 'task_complete', turn_id: 'orphan-1' } }),
    )
    await mgr1.syncTerminal('tu1')
    assert.equal(sink1.events.filter((e) => e.type === 'turn/end').length, 0)
    mgr1.disposeAll()

    // 2. Stop hook after assistant-only message assigns a numeric turn (never undefined)
    const dir = claudeDir(cwd)
    const sink2 = new MemorySink()
    sink2.events.push({ type: 'turn/start', turn: 3, seq: 1, ts: 10 })
    sink2.seq = 1
    const mgr2 = new TerminalCliSyncManager(sink2, { homeDir: root, pollIntervalMs: 60_000 })
    mgr2.registerTerminal({ terminalSessionId: 'tu2', agentId: 'ag-tu2', cliId: 'claude', cwd })
    writeFileSync(
      join(dir, 'sid-open.jsonl'),
      j({ type: 'assistant', uuid: 'a-open', message: { id: 'm-open', stop_reason: 'end_turn', content: [{ type: 'text', text: 'resumed reply' }] } }),
    )
    await mgr2.syncTerminal('tu2')
    const turnEnds = sink2.events.filter((e) => e.type === 'turn/end')
    assert.equal(turnEnds.length, 1)
    assert.equal(turnEnds[0]!.turn, 3)
    mgr2.disposeAll()
  })

  test('cleans up seenByAgent and seededAgents on flushAndUnregister only when no other terminal tracks that agentId', async () => {
    const cwd = join(root, 'cache-clean')
    mkdirSync(cwd)
    const dir = claudeDir(cwd)
    const f1 = join(dir, 'c1.jsonl')
    const f2 = join(dir, 'c2.jsonl')
    const sink = new MemorySink()
    const mgr = new TerminalCliSyncManager(sink, { homeDir: root, pollIntervalMs: 60_000 })

    mgr.registerTerminal({ terminalSessionId: 't-a', agentId: 'ag-shared', cliId: 'claude', cwd })
    mgr.registerTerminal({ terminalSessionId: 't-b', agentId: 'ag-shared', cliId: 'claude', cwd })
    writeFileSync(f1, userLine('u1', 'from a'))
    await mgr.syncTerminal('t-a')
    const callsAfterSeed = sink.getSessionCalls

    // Unregister t-a while t-b still tracks ag-shared -> seededAgents kept
    await mgr.flushAndUnregister('t-a')
    writeFileSync(f2, userLine('u2', 'from b'))
    const callsBeforeB = sink.getSessionCalls
    await mgr.syncTerminal('t-b')
    // ensureAgentSeeded did not re-seed (only currentMaxTurn/patchConfig called getSession, not an extra seed)
    assert.ok(callsAfterSeed > 0)
    assert.ok(sink.getSessionCalls >= callsBeforeB)

    // Unregister t-b -> last terminal for ag-shared is gone -> caches cleaned
    await mgr.flushAndUnregister('t-b')
    const seenMap = (mgr as unknown as { seenByAgent: Map<string, Set<string>> }).seenByAgent
    const seededSet = (mgr as unknown as { seededAgents: Set<string> }).seededAgents
    assert.equal(seenMap.has('ag-shared'), false)
    assert.equal(seededSet.has('ag-shared'), false)

    // Re-registering works cleanly and re-seeds from sink
    mgr.registerTerminal({ terminalSessionId: 't-c', agentId: 'ag-shared', cliId: 'claude', cwd })
    const f3 = join(dir, 'c3.jsonl')
    writeFileSync(f3, userLine('u3', 'from c'))
    await mgr.syncTerminal('t-c')
    assert.equal(seenMap.has('ag-shared'), true)
    assert.equal(seededSet.has('ag-shared'), true)

    mgr.disposeAll()
    assert.equal(seenMap.size, 0)
    assert.equal(seededSet.size, 0)
  })

  test('agy discovery skips SYSTEM_MESSAGE swarm/subagent transcripts and binds only interactive USER_INPUT sessions', async () => {
    const cwd = join(root, 'agy-disc')
    mkdirSync(cwd)
    const brain = join(root, '.gemini', 'antigravity-cli', 'brain')
    const workerSid = '11111111-2222-3333-4444-555555555555'
    const interactiveSid = 'aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee'
    const workerDir = join(brain, workerSid, '.system_generated', 'logs')
    const interactiveDir = join(brain, interactiveSid, '.system_generated', 'logs')

    const sink = new MemorySink()
    const mgr = new TerminalCliSyncManager(sink, { homeDir: root, pollIntervalMs: 60_000 })
    mgr.registerTerminal({ terminalSessionId: 't-agy-1', agentId: 'ag-agy-1', cliId: 'agy', cwd })

    // Swarm worker directory appears first with step 0 SYSTEM_MESSAGE
    mkdirSync(workerDir, { recursive: true })
    writeFileSync(
      join(workerDir, 'transcript.jsonl'),
      j({ step_index: 0, source: 'SYSTEM', type: 'SYSTEM_MESSAGE', status: 'DONE', content: '<SYSTEM_MESSAGE>worker brief</SYSTEM_MESSAGE>' }) +
        j({ step_index: 1, source: 'MODEL', type: 'PLANNER_RESPONSE', status: 'DONE', tool_calls: [{ name: 'read_file', args: { p: 'a' } }] }),
    )
    await mgr.syncTerminal('t-agy-1')
    assert.equal(mgr.isAgentBusy('ag-agy-1'), false, 'idle agy terminal must not hijack swarm worker transcript')
    assert.equal(sink.events.length, 0)

    // User types prompt into the actual interactive agy terminal -> USER_INPUT transcript appears
    mkdirSync(interactiveDir, { recursive: true })
    writeFileSync(
      join(interactiveDir, 'transcript.jsonl'),
      j({ step_index: 0, source: 'USER_EXPLICIT', type: 'USER_INPUT', status: 'DONE', content: '<USER_REQUEST>hello agy</USER_REQUEST>' }),
    )
    const res = await mgr.syncTerminal('t-agy-1')
    assert.equal(res.remoteSessionId, interactiveSid)
    assert.equal(mgr.isAgentBusy('ag-agy-1'), true)
    assert.equal(sink.statusEvents.at(-1)?.status, 'running')
    mgr.disposeAll()
  })

  test('agy background/swarm wakeup after turn/end opens a new busy turn on tool activity and stays busy until final reply', async () => {
    const cwd = join(root, 'agy-swarm')
    mkdirSync(cwd)
    const sid = '22222222-3333-4444-5555-666666666666'
    const logDir = join(root, '.gemini', 'antigravity-cli', 'brain', sid, '.system_generated', 'logs')
    const file = join(logDir, 'transcript.jsonl')

    const sink = new MemorySink()
    const mgr = new TerminalCliSyncManager(sink, { homeDir: root, pollIntervalMs: 60_000 })
    mgr.registerTerminal({ terminalSessionId: 't-swarm', agentId: 'ag-swarm', cliId: 'agy', cwd })

    // Turn 1: user starts swarm -> assistant emits intermediate text reply (closes Turn 1)
    mkdirSync(logDir, { recursive: true })
    writeFileSync(
      file,
      j({ step_index: 0, source: 'USER_EXPLICIT', type: 'USER_INPUT', status: 'DONE', content: '<USER_REQUEST>/swarm go</USER_REQUEST>' }) +
        j({ step_index: 1, source: 'MODEL', type: 'PLANNER_RESPONSE', status: 'DONE', content: 'Swarm 已启动' }),
    )
    await mgr.syncTerminal('t-swarm')
    assert.equal(mgr.isAgentBusy('ag-swarm'), false)
    assert.equal(sink.statusEvents.at(-1)?.status, 'idle')

    // Background swarm wakeup: SYSTEM_MESSAGE followed by PLANNER_RESPONSE with tool_calls
    sink.statusEvents.length = 0
    appendFileSync(
      file,
      j({ step_index: 2, source: 'SYSTEM', type: 'SYSTEM_MESSAGE', status: 'DONE', content: '[swarm] new board message #1' }) +
        j({ step_index: 3, source: 'MODEL', type: 'PLANNER_RESPONSE', status: 'DONE', tool_calls: [{ name: 'read_board', args: {} }] }),
    )
    await mgr.syncTerminal('t-swarm')
    assert.equal(mgr.isAgentBusy('ag-swarm'), true, 'swarm wakeup tool_calls must re-open busy turn')
    assert.deepEqual(sink.statusEvents, [{ agentId: 'ag-swarm', status: 'running', step: 0 }])

    // Tool result + next step tool call keeps busy across cycles
    appendFileSync(
      file,
      j({ step_index: 4, source: 'MODEL', type: 'GENERIC', status: 'DONE', content: '{"messages":[]}' }) +
        j({ step_index: 5, source: 'MODEL', type: 'PLANNER_RESPONSE', status: 'DONE', tool_calls: [{ name: 'swarm_wait', args: {} }] }),
    )
    await mgr.syncTerminal('t-swarm')
    assert.equal(mgr.isAgentBusy('ag-swarm'), true)
    assert.equal(sink.statusEvents.at(-1)?.status, 'running')

    // Final text-only response ends the swarm turn and clears busy -> idle
    appendFileSync(
      file,
      j({ step_index: 6, source: 'MODEL', type: 'PLANNER_RESPONSE', status: 'DONE', content: '全部完成' }),
    )
    await mgr.syncTerminal('t-swarm')
    assert.equal(mgr.isAgentBusy('ag-swarm'), false)
    assert.equal(sink.statusEvents.at(-1)?.status, 'idle')
    mgr.disposeAll()
  })

  test('resumed mid-turn CLI activity adopts existing open turn without duplicate turn/start and emits running until turn/end', async () => {
    const cwd = join(root, 'resume-mid')
    mkdirSync(cwd)
    const dir = claudeDir(cwd)
    const file = join(dir, 'sid-mid.jsonl')

    const sink = new MemorySink()
    // Simulate persisted session that already has an open turn/start (turn: 4) before host restart
    sink.events.push({ type: 'turn/start', turn: 4, seq: 1, ts: 10 })
    sink.seq = 1

    const mgr = new TerminalCliSyncManager(sink, { homeDir: root, pollIntervalMs: 60_000 })
    mgr.registerTerminal({ terminalSessionId: 't-mid', agentId: 'ag-mid', cliId: 'claude', cwd })

    // First live event after restart is a tool_use (no new user/message)
    writeFileSync(
      file,
      j({
        type: 'assistant',
        uuid: 'a-mid-1',
        message: { id: 'm-mid-1', content: [{ type: 'tool_use', id: 'tu-mid', name: 'Read', input: { path: 'a.ts' } }] },
      }),
    )
    await mgr.syncTerminal('t-mid')
    assert.equal(mgr.isAgentBusy('ag-mid'), true)
    assert.deepEqual(sink.statusEvents, [{ agentId: 'ag-mid', status: 'running', step: 0 }])
    assert.equal(sink.events.filter((e) => e.type === 'turn/start').length, 1, 'must not emit duplicate turn/start')

    // Final reply closes turn 4 and clears busy
    appendFileSync(
      file,
      j({ type: 'user', uuid: 'u-mid-res', message: { content: [{ type: 'tool_result', tool_use_id: 'tu-mid', content: 'ok' }] } }) +
        asstLine('a-mid-end', 'all done'),
    )
    await mgr.syncTerminal('t-mid')
    assert.equal(mgr.isAgentBusy('ag-mid'), false)
    assert.equal(sink.statusEvents.at(-1)?.status, 'idle')
    const turnEnds = sink.events.filter((e) => e.type === 'turn/end')
    assert.equal(turnEnds.length, 1)
    assert.equal(turnEnds[0]!.turn, 4)
    mgr.disposeAll()
  })

  test('agy CANCELED and ERROR planner responses & ERROR_MESSAGE emit turn/end and clear busy state immediately', async () => {
    const cwd = join(root, 'agy-cancel')
    mkdirSync(cwd)
    const sid = '33333333-4444-5555-6666-777777777777'
    const logDir = join(root, '.gemini', 'antigravity-cli', 'brain', sid, '.system_generated', 'logs')
    const file = join(logDir, 'transcript.jsonl')

    const sink = new MemorySink()
    const mgr = new TerminalCliSyncManager(sink, { homeDir: root, pollIntervalMs: 60_000 })
    mgr.registerTerminal({ terminalSessionId: 't-cancel', agentId: 'ag-cancel', cliId: 'agy', cwd })

    // 1. User starts turn -> busy=true
    mkdirSync(logDir, { recursive: true })
    writeFileSync(
      file,
      j({ step_index: 0, source: 'USER_EXPLICIT', type: 'USER_INPUT', status: 'DONE', content: '<USER_REQUEST>do work</USER_REQUEST>' }) +
        j({ step_index: 1, source: 'MODEL', type: 'PLANNER_RESPONSE', status: 'DONE', tool_calls: [{ name: 'read_file', args: {} }] }) +
        j({ step_index: 2, source: 'MODEL', type: 'GENERIC', status: 'DONE', content: 'ok' }),
    )
    await mgr.syncTerminal('t-cancel')
    assert.equal(mgr.isAgentBusy('ag-cancel'), true)

    // 2. User presses Esc -> agy writes PLANNER_RESPONSE status=CANCELED with empty content
    appendFileSync(
      file,
      j({ step_index: 3, source: 'MODEL', type: 'PLANNER_RESPONSE', status: 'CANCELED', thinking: 'aborted mid-thought' }),
    )
    await mgr.syncTerminal('t-cancel')
    assert.equal(mgr.isAgentBusy('ag-cancel'), false, 'CANCELED must close openTurn and clear busy')
    assert.equal(sink.statusEvents.at(-1)?.status, 'idle')
    const cancelEnd = sink.events.filter((e) => e.type === 'turn/end').at(-1)
    assert.equal(cancelEnd?.reason, 'cancelled')

    // 3. New turn hits ERROR_MESSAGE -> closes openTurn with reason=error and clears busy
    appendFileSync(
      file,
      j({ step_index: 4, source: 'USER_EXPLICIT', type: 'USER_INPUT', status: 'DONE', content: '<USER_REQUEST>retry</USER_REQUEST>' }),
    )
    await mgr.syncTerminal('t-cancel')
    assert.equal(mgr.isAgentBusy('ag-cancel'), true)

    appendFileSync(
      file,
      j({ step_index: 5, source: 'SYSTEM', type: 'ERROR_MESSAGE', status: 'DONE', error: 'quota exceeded' }),
    )
    await mgr.syncTerminal('t-cancel')
    assert.equal(mgr.isAgentBusy('ag-cancel'), false, 'ERROR_MESSAGE must close openTurn and clear busy')
    assert.equal(sink.statusEvents.at(-1)?.status, 'idle')
    assert.equal(sink.events.filter((e) => e.type === 'turn/end').at(-1)?.reason, 'error')
    mgr.disposeAll()
  })

  test('codex turn_aborted closes openTurn and clears busy state immediately', async () => {
    const cwd = join(root, 'codex-abort')
    mkdirSync(cwd)
    const now = new Date()
    const dayDir = join(
      root,
      '.codex',
      'sessions',
      String(now.getFullYear()),
      String(now.getMonth() + 1).padStart(2, '0'),
      String(now.getDate()).padStart(2, '0'),
    )
    mkdirSync(dayDir, { recursive: true })
    const sid = '11111111-2222-3333-4444-555555555555'
    const file = join(dayDir, `rollout-2026-${sid}.jsonl`)

    const sink = new MemorySink()
    const mgr = new TerminalCliSyncManager(sink, { homeDir: root, pollIntervalMs: 60_000 })
    mgr.registerTerminal({ terminalSessionId: 't-codex-abort', agentId: 'ag-codex-abort', cliId: 'codex', cwd })

    writeFileSync(
      file,
      j({ type: 'session_meta', timestamp: '2026-12-20T14:00:00Z', payload: { id: sid, cwd } }) +
        j({ type: 'event_msg', timestamp: '2026-12-20T14:00:01Z', payload: { type: 'user_message', message: 'long task' } }),
    )
    await mgr.syncTerminal('t-codex-abort')
    assert.equal(mgr.isAgentBusy('ag-codex-abort'), true)

    // User interrupts Codex -> rollout records <turn_aborted> + event_msg turn_aborted
    appendFileSync(
      file,
      j({
        type: 'response_item',
        timestamp: '2026-12-20T14:00:05Z',
        payload: { type: 'message', role: 'user', content: [{ type: 'input_text', text: '<turn_aborted>The user interrupted the previous turn.</turn_aborted>' }] },
      }) +
        j({
          type: 'event_msg',
          timestamp: '2026-12-20T14:00:05Z',
          payload: { type: 'turn_aborted', turn_id: 'turn-abort-1', reason: 'interrupted' },
        }),
    )
    await mgr.syncTerminal('t-codex-abort')
    assert.equal(mgr.isAgentBusy('ag-codex-abort'), false, 'turn_aborted must clear busy immediately')
    assert.equal(sink.statusEvents.at(-1)?.status, 'idle')
    assert.equal(sink.events.filter((e) => e.type === 'turn/end').at(-1)?.reason, 'cancelled')
    mgr.disposeAll()
  })

  test('claude [Request interrupted by user] closes openTurn instead of opening a new stuck turn', async () => {
    const cwd = join(root, 'claude-interrupt')
    mkdirSync(cwd)
    const dir = join(root, '.claude', 'projects', encodeClaudeProjectDir(cwd))
    mkdirSync(dir, { recursive: true })
    const file = join(dir, 'sid-int.jsonl')

    const sink = new MemorySink()
    const mgr = new TerminalCliSyncManager(sink, { homeDir: root, pollIntervalMs: 60_000 })
    mgr.registerTerminal({ terminalSessionId: 't-cl-int', agentId: 'ag-cl-int', cliId: 'claude', cwd })

    writeFileSync(
      file,
      j({ type: 'user', uuid: 'u-1', message: { content: 'run tests' } }) +
        j({
          type: 'assistant',
          uuid: 'a-1',
          message: { id: 'm-1', content: [{ type: 'tool_use', id: 'tu-1', name: 'Bash', input: { command: 'npm test' } }] },
        }),
    )
    await mgr.syncTerminal('t-cl-int')
    assert.equal(mgr.isAgentBusy('ag-cl-int'), true)

    // User presses Esc -> Claude writes tool_result + [Request interrupted by user for tool use]
    appendFileSync(
      file,
      j({
        type: 'user',
        uuid: 'u-2',
        message: { content: [{ type: 'tool_result', tool_use_id: 'tu-1', is_error: true, content: 'Rejected' }] },
      }) +
        j({
          type: 'user',
          uuid: 'u-3',
          message: { content: [{ type: 'text', text: '[Request interrupted by user for tool use]' }] },
        }),
    )
    await mgr.syncTerminal('t-cl-int')
    assert.equal(mgr.isAgentBusy('ag-cl-int'), false, 'interrupt marker must close turn and clear busy')
    assert.equal(sink.statusEvents.at(-1)?.status, 'idle')
    assert.equal(
      sink.events.filter((e) => e.type === 'user/message').length,
      1,
      'interrupt marker must not be appended as a new user/message',
    )
    assert.equal(sink.events.filter((e) => e.type === 'turn/end').at(-1)?.reason, 'cancelled')
    mgr.disposeAll()
  })

  test('idle resumed agy terminal never hijacks a new agy conversation started by another terminal', async () => {
    const cwd = join(root, 'agy-two-terms')
    mkdirSync(cwd)
    const sidA = 'aaaaaaaa-1111-2222-3333-444444444444'
    const sidB = 'bbbbbbbb-1111-2222-3333-444444444444'
    const logDirA = join(root, '.gemini', 'antigravity-cli', 'brain', sidA, '.system_generated', 'logs')
    const logDirB = join(root, '.gemini', 'antigravity-cli', 'brain', sidB, '.system_generated', 'logs')
    mkdirSync(logDirA, { recursive: true })
    writeFileSync(
      join(logDirA, 'transcript.jsonl'),
      j({ step_index: 0, source: 'USER_EXPLICIT', type: 'USER_INPUT', status: 'DONE', content: '<USER_REQUEST>old</USER_REQUEST>' }) +
        j({ step_index: 1, source: 'MODEL', type: 'PLANNER_RESPONSE', status: 'DONE', content: 'done' }),
    )

    const sink = new MemorySink()
    const mgr = new TerminalCliSyncManager(sink, { homeDir: root, pollIntervalMs: 60_000 })
    // Terminal A is resumed on sidA and stays idle (untouchedSeed=true)
    mgr.registerTerminal({
      terminalSessionId: 'term-A',
      agentId: 'ag-A',
      cliId: 'agy',
      cwd,
      initialRemoteSessionId: sidA,
    })
    // Terminal B is a fresh agy terminal with no initialRemoteSessionId yet
    mgr.registerTerminal({
      terminalSessionId: 'term-B',
      agentId: 'ag-B',
      cliId: 'agy',
      cwd,
    })

    // Terminal B starts a new interactive conversation (sidB)
    mkdirSync(logDirB, { recursive: true })
    writeFileSync(
      join(logDirB, 'transcript.jsonl'),
      j({ step_index: 0, source: 'USER_EXPLICIT', type: 'USER_INPUT', status: 'DONE', content: '<USER_REQUEST>hello B</USER_REQUEST>' }),
    )

    // Even if Terminal A polls BEFORE Terminal B, A must stay bound to sidA and stay idle!
    await mgr.syncTerminal('term-A')
    assert.equal(mgr.isAgentBusy('ag-A'), false, 'idle resumed agy terminal A must not hijack B')

    // Terminal B discovers sidB and becomes busy
    await mgr.syncTerminal('term-B')
    assert.equal(mgr.isAgentBusy('ag-B'), true, 'fresh agy terminal B must claim its own conversation')
    assert.equal(mgr.isAgentBusy('ag-A'), false)
    mgr.disposeAll()
  })

  test('agy duplicate step_index entries do not collide in dedup and still close turns cleanly', async () => {
    const cwd = join(root, 'agy-dup-step')
    mkdirSync(cwd)
    const sid = 'cccccccc-1111-2222-3333-444444444444'
    const logDir = join(root, '.gemini', 'antigravity-cli', 'brain', sid, '.system_generated', 'logs')
    const file = join(logDir, 'transcript.jsonl')

    const sink = new MemorySink()
    const mgr = new TerminalCliSyncManager(sink, { homeDir: root, pollIntervalMs: 60_000 })
    mgr.registerTerminal({ terminalSessionId: 't-dup', agentId: 'ag-dup', cliId: 'agy', cwd })

    mkdirSync(logDir, { recursive: true })
    writeFileSync(
      file,
      j({ step_index: 10, source: 'USER_EXPLICIT', type: 'USER_INPUT', status: 'DONE', content: '<USER_REQUEST>first</USER_REQUEST>' }) +
        j({ step_index: 11, source: 'MODEL', type: 'PLANNER_RESPONSE', status: 'DONE', content: 'first reply' }),
    )
    await mgr.syncTerminal('t-dup')
    assert.equal(mgr.isAgentBusy('ag-dup'), false)

    // Reused step_index 10 and 11 (e.g. after undo or stale step counter)
    appendFileSync(
      file,
      j({ step_index: 10, source: 'USER_EXPLICIT', type: 'USER_INPUT', status: 'DONE', content: '<USER_REQUEST>second</USER_REQUEST>' }),
    )
    await mgr.syncTerminal('t-dup')
    assert.equal(mgr.isAgentBusy('ag-dup'), true, 'reused step_index USER_INPUT must still open turn')

    appendFileSync(
      file,
      j({ step_index: 11, source: 'MODEL', type: 'PLANNER_RESPONSE', status: 'DONE', content: 'second reply' }),
    )
    await mgr.syncTerminal('t-dup')
    assert.equal(mgr.isAgentBusy('ag-dup'), false, 'reused step_index PLANNER_RESPONSE must close turn')
    assert.equal(sink.events.filter((e) => e.type === 'user/message').length, 2)
    assert.equal(sink.events.filter((e) => e.type === 'turn/end').length, 2)
    mgr.disposeAll()
  })

  test('L1 Codex: <turn_aborted> user message and event_msg turn_aborted map to turn/end(cancelled) and clear busy', async () => {
    const c1 = createParseContext()
    const abortedMsgEvents = parseCodexTranscriptLine(
      {
        type: 'response_item',
        timestamp: '2026-12-20T01:00:00Z',
        payload: {
          type: 'message',
          role: 'user',
          content: [{ type: 'input_text', text: '<turn_aborted>\nThe user interrupted the previous turn.\n</turn_aborted>' }],
        },
      },
      c1,
    )
    assert.equal(abortedMsgEvents.length, 1)
    assert.equal(abortedMsgEvents[0]!.type, 'turn/end')
    assert.equal(abortedMsgEvents[0]!.reason, 'cancelled')

    const abortedEvEvents = parseCodexTranscriptLine(
      {
        type: 'event_msg',
        timestamp: '2026-12-20T01:00:01Z',
        payload: { type: 'turn_aborted', turn_id: 'turn-99' },
      },
      c1,
    )
    assert.equal(abortedEvEvents.length, 1)
    assert.equal(abortedEvEvents[0]!.type, 'turn/end')
    assert.equal(abortedEvEvents[0]!.reason, 'cancelled')

    // End-to-end manager test: open turn closes cleanly on <turn_aborted> without adding a user message
    const cwd = join(root, 'codex-abort-msg')
    mkdirSync(cwd)
    const now = new Date()
    const dir = join(
      root,
      '.codex',
      'sessions',
      String(now.getFullYear()),
      String(now.getMonth() + 1).padStart(2, '0'),
      String(now.getDate()).padStart(2, '0'),
    )
    mkdirSync(dir, { recursive: true })
    const file = join(dir, 'rollout-2026-11111111-2222-3333-4444-555555555556.jsonl')
    const sink = new MemorySink()
    const mgr = new TerminalCliSyncManager(sink, { homeDir: root, pollIntervalMs: 60_000 })
    mgr.registerTerminal({ terminalSessionId: 't-codex-abort-msg', agentId: 'ag-codex-abort-msg', cliId: 'codex', cwd })

    writeFileSync(
      file,
      j({ type: 'session_meta', payload: { id: '11111111-2222-3333-4444-555555555556', cwd } }) +
        j({ type: 'event_msg', timestamp: 't1', payload: { type: 'user_message', message: 'do heavy work' } }),
    )
    await mgr.syncTerminal('t-codex-abort-msg')
    assert.equal(mgr.isAgentBusy('ag-codex-abort-msg'), true)

    appendFileSync(
      file,
      j({
        type: 'response_item',
        timestamp: 't2',
        payload: {
          type: 'message',
          role: 'user',
          content: [{ type: 'input_text', text: '<turn_aborted>User pressed Esc</turn_aborted>' }],
        },
      }),
    )
    await mgr.syncTerminal('t-codex-abort-msg')
    assert.equal(mgr.isAgentBusy('ag-codex-abort-msg'), false)
    assert.equal(sink.statusEvents.at(-1)?.status, 'idle')
    const turnEnd = sink.events.find((e) => e.type === 'turn/end')
    assert.equal(turnEnd?.reason, 'cancelled')
    assert.deepEqual(
      sink.events.filter((e) => e.type === 'user/message').map((e) => e.text),
      ['do heavy work'],
    )
    mgr.disposeAll()
  })

  test('L1 agy: CANCELED/ERROR/FAILED/INTERRUPTED map to turn/end and local slash commands never open working', async () => {
    for (const cmd of ['/config', '/help', '/clear', '/model', '/exit', '/permissions', '/status', '/settings']) {
      assert.equal(isAgyLocalSlashCommand(cmd), true)
      assert.equal(isAgyLocalSlashCommand(`${cmd} --verbose`), true)
      const evs = parseAgyTranscriptLine({
        step_index: 0,
        source: 'USER_EXPLICIT',
        type: 'USER_INPUT',
        status: 'DONE',
        content: `<USER_REQUEST>${cmd}</USER_REQUEST>`,
      })
      assert.deepEqual(evs, [], `slash command ${cmd} must not open a turn`)
    }
    assert.equal(isAgyLocalSlashCommand('/swarm start'), false)
    assert.equal(isAgyLocalSlashCommand('hello'), false)

    const c = createParseContext()
    c.sessionId = 'agy-err-sid'
    const cancelEvs = parseAgyTranscriptLine(
      { step_index: 2, source: 'MODEL', type: 'PLANNER_RESPONSE', status: 'CANCELED', content: '' },
      c,
    )
    assert.equal(cancelEvs.at(-1)?.type, 'turn/end')
    assert.equal(cancelEvs.at(-1)?.reason, 'cancelled')

    const interruptEvs = parseAgyTranscriptLine(
      { step_index: 3, source: 'MODEL', type: 'GENERIC', status: 'INTERRUPTED', content: 'aborted' },
      c,
    )
    assert.equal(interruptEvs.at(-1)?.type, 'turn/end')
    assert.equal(interruptEvs.at(-1)?.reason, 'cancelled')

    const errorEvs = parseAgyTranscriptLine(
      { step_index: 4, source: 'MODEL', type: 'PLANNER_RESPONSE', status: 'ERROR', content: 'quota exceeded' },
      c,
    )
    assert.equal(errorEvs.at(-1)?.type, 'turn/end')
    assert.equal(errorEvs.at(-1)?.reason, 'error')

    const failedEvs = parseAgyTranscriptLine(
      { step_index: 5, source: 'MODEL', type: 'AGENT_ERROR', status: 'FAILED', content: 'boom' },
      c,
    )
    assert.equal(failedEvs.at(-1)?.type, 'turn/end')
    assert.equal(failedEvs.at(-1)?.reason, 'error')

    // End-to-end: /config never opens working, and CANCELED closes an active turn cleanly
    const cwd = join(root, 'agy-l1')
    mkdirSync(cwd)
    const sid = '33333333-4444-5555-6666-777777777778'
    const logDir = join(root, '.gemini', 'antigravity-cli', 'brain', sid, '.system_generated', 'logs')
    const file = join(logDir, 'transcript.jsonl')
    const sink = new MemorySink()
    const mgr = new TerminalCliSyncManager(sink, { homeDir: root, pollIntervalMs: 60_000 })
    mgr.registerTerminal({ terminalSessionId: 't-agy-l1', agentId: 'ag-agy-l1', cliId: 'agy', cwd })

    mkdirSync(logDir, { recursive: true })
    writeFileSync(
      file,
      j({ step_index: 0, source: 'USER_EXPLICIT', type: 'USER_INPUT', status: 'DONE', content: '<USER_REQUEST>/config</USER_REQUEST>' }),
    )
    await mgr.syncTerminal('t-agy-l1')
    assert.equal(mgr.isAgentBusy('ag-agy-l1'), false)
    assert.equal(sink.events.length, 0)

    appendFileSync(
      file,
      j({ step_index: 1, source: 'USER_EXPLICIT', type: 'USER_INPUT', status: 'DONE', content: '<USER_REQUEST>refactor module</USER_REQUEST>' }),
    )
    await mgr.syncTerminal('t-agy-l1')
    assert.equal(mgr.isAgentBusy('ag-agy-l1'), true)

    appendFileSync(
      file,
      j({ step_index: 2, source: 'MODEL', type: 'PLANNER_RESPONSE', status: 'CANCELED', content: '' }),
    )
    await mgr.syncTerminal('t-agy-l1')
    assert.equal(mgr.isAgentBusy('ag-agy-l1'), false)
    assert.equal(sink.events.at(-1)?.type, 'turn/end')
    assert.equal(sink.events.at(-1)?.reason, 'cancelled')
    mgr.disposeAll()
  })

  test('L1 Claude: [Request interrupted by user] maps to turn/end(cancelled) and mid-turn needsPrescan preserves unresolved pendingTurnEnd', async () => {
    const c = createParseContext()
    const strEvs = parseClaudeTranscriptLine(
      { type: 'user', uuid: 'int-1', message: { role: 'user', content: '[Request interrupted by user]' } },
      c,
    )
    assert.equal(strEvs.length, 1)
    assert.equal(strEvs[0]!.type, 'turn/end')
    assert.equal(strEvs[0]!.reason, 'cancelled')

    const blockEvs = parseClaudeTranscriptLine(
      {
        type: 'user',
        uuid: 'int-2',
        message: { role: 'user', content: [{ type: 'text', text: '[Request interrupted by user for tool use]' }] },
      },
      c,
    )
    assert.equal(blockEvs.length, 1)
    assert.equal(blockEvs[0]!.type, 'turn/end')
    assert.equal(blockEvs[0]!.reason, 'cancelled')

    // Mid-turn restart prescan preserves unresolved pendingTurnEnd (assistant text without stop_reason: end_turn)
    const cwd = join(root, 'claude-prescan-pending')
    mkdirSync(cwd)
    const dir = claudeDir(cwd)
    const file = join(dir, 'sid-pending.jsonl')
    const line1 = j({ type: 'user', uuid: 'u-p1', message: { role: 'user', content: 'hi' } })
    const line2 = j({
      type: 'assistant',
      uuid: 'a-p1',
      message: { id: 'm-p1', content: [{ type: 'text', text: 'final reply without stop_reason' }] },
    })
    writeFileSync(file, line1 + line2)
    const savedOffset = statSync(file).size

    const sink = new MemorySink()
    // Simulate turn/start + user/message + assistant/message already written before Host restart,
    // while pendingTurnEnd had NOT yet been flushed before Host restarted.
    sink.events.push(
      { type: 'turn/start', turn: 1, seq: 1, externalId: 'claude:u-p1:0:turn-start' },
      { type: 'user/message', text: 'hi', seq: 2, externalId: 'claude:u-p1:0' },
      { type: 'assistant/message', text: 'final reply without stop_reason', seq: 3, externalId: 'claude:a-p1:0' },
    )
    sink.seq = 3

    const mgr = new TerminalCliSyncManager(sink, { homeDir: root, pollIntervalMs: 60_000 })
    mgr.registerTerminal({
      terminalSessionId: 't-prescan',
      agentId: 'ag-prescan',
      cliId: 'claude-code',
      cwd,
      initialFilePath: file,
      initialByteOffset: savedOffset,
      initialIno: statSync(file).ino,
    })
    await mgr.syncTerminal('t-prescan')
    const turnEnds = sink.events.filter((e) => e.type === 'turn/end')
    assert.equal(turnEnds.length, 1, 'unresolved pendingTurnEnd must flush after prescan on restart')
    assert.equal(turnEnds[0]!.turn, 1)
    assert.equal(mgr.isAgentBusy('ag-prescan'), false)
    mgr.disposeAll()
  })

  test('file rotation (ino change) & shrink reset offset to 0 instead of skipping to st.size, and Gemini persists transcriptFile + messageCount across restarts', async () => {
    // 1. Rotation / shrink resets to 0
    const cwd = join(root, 'rot-proj')
    mkdirSync(cwd)
    const dir = claudeDir(cwd)
    const file = join(dir, 'rot.jsonl')
    writeFileSync(file, userLine('old-u', 'old line 1') + asstLine('old-a', 'old reply 1'))
    const oldStat = statSync(file)

    // Replace file with a brand-new smaller file (different inode / smaller size) while Host was down
    unlinkSync(file)
    writeFileSync(file, userLine('new-u', 'after rotation') + asstLine('new-a', 'rotated reply'))

    const sink = new MemorySink()
    const mgr = new TerminalCliSyncManager(sink, { homeDir: root, pollIntervalMs: 60_000 })
    mgr.registerTerminal({
      terminalSessionId: 't-rot',
      agentId: 'ag-rot',
      cliId: 'claude-code',
      cwd,
      initialFilePath: file,
      initialByteOffset: oldStat.size,
      initialIno: oldStat.ino + 999999, // force inode mismatch even if FS reused inode
    })
    await mgr.syncTerminal('t-rot')
    assert.deepEqual(
      sink.events.filter((e) => e.type === 'user/message' || e.type === 'assistant/message').map((e) => e.text),
      ['after rotation', 'rotated reply'],
    )
    mgr.disposeAll()

    // 2. Gemini persists transcriptFile + messageCount and resumes cleanly across Host restart
    const gemFile = join(root, 'gemini-session.json')
    writeFileSync(
      gemFile,
      JSON.stringify({
        sessionId: 'gem-sid-1',
        messages: [
          { id: 'm1', type: 'user', content: 'first gem q' },
          { id: 'm2', type: 'gemini', content: 'first gem a' },
        ],
      }),
    )
    const gemCommits: CommittedCursorInfo[] = []
    const gemSink = new MemorySink()
    const mgr1 = new TerminalCliSyncManager(gemSink, {
      homeDir: root,
      pollIntervalMs: 60_000,
      onCursorCommitted: (_id, info) => gemCommits.push(info),
    })
    mgr1.registerTerminal({ terminalSessionId: 't-gem', agentId: 'ag-gem', cliId: 'gemini', cwd })
    await mgr1.ingestHook({
      terminalSessionId: 't-gem',
      agentId: 'ag-gem',
      cliId: 'gemini',
      transcriptPath: gemFile,
    })
    assert.ok(gemCommits.length >= 1)
    const savedGem = gemCommits.at(-1)!
    assert.equal(savedGem.filePath, gemFile)
    assert.equal(savedGem.messageCount, 2)
    mgr1.disposeAll()

    // Host down: Gemini appends turn 2
    writeFileSync(
      gemFile,
      JSON.stringify({
        sessionId: 'gem-sid-1',
        messages: [
          { id: 'm1', type: 'user', content: 'first gem q' },
          { id: 'm2', type: 'gemini', content: 'first gem a' },
          { id: 'm3', type: 'user', content: 'second gem q' },
          { id: 'm4', type: 'gemini', content: 'second gem a' },
        ],
      }),
    )

    // Host #2 restarts and reattaches with saved Gemini metadata
    const mgr2 = new TerminalCliSyncManager(gemSink, { homeDir: root, pollIntervalMs: 60_000 })
    mgr2.registerTerminal({
      terminalSessionId: 't-gem',
      agentId: 'ag-gem',
      cliId: 'gemini',
      cwd,
      initialFilePath: savedGem.filePath,
      initialByteOffset: savedGem.byteOffset,
      initialIno: savedGem.ino,
      initialMessageCount: savedGem.messageCount,
      initialRemoteSessionId: savedGem.remoteSessionId,
    })
    await mgr2.syncTerminal('t-gem')
    assert.deepEqual(
      gemSink.events.filter((e) => e.type === 'user/message').map((e) => e.text),
      ['first gem q', 'second gem q'],
    )
    assert.deepEqual(
      gemSink.events.filter((e) => e.type === 'assistant/message').map((e) => e.text),
      ['first gem a', 'second gem a'],
    )
    mgr2.disposeAll()
  })

  test('no-op onCursorCommitted / updateSyncMeta deduplication skips redundant commits when cursor did not change', async () => {
    const cwd = join(root, 'dedup-cursor')
    mkdirSync(cwd)
    const dir = claudeDir(cwd)
    const file = join(dir, 'dedup.jsonl')

    const commits: CommittedCursorInfo[] = []
    const sink = new MemorySink()
    const mgr = new TerminalCliSyncManager(sink, {
      homeDir: root,
      pollIntervalMs: 60_000,
      onCursorCommitted: (_id, info) => commits.push(info),
    })
    mgr.registerTerminal({ terminalSessionId: 't-dedup', agentId: 'ag-dedup', cliId: 'claude-code', cwd })
    writeFileSync(file, userLine('u1', 'hello') + asstLine('a1', 'world'))
    await mgr.syncTerminal('t-dedup')
    assert.equal(commits.length, 1)

    // Polling 5 more times with no new transcript bytes must NOT trigger extra onCursorCommitted calls
    for (let i = 0; i < 5; i++) {
      await mgr.syncTerminal('t-dedup')
    }
    assert.equal(commits.length, 1, 'no-op polls must not spam updateSyncMeta')

    // Appending new data DOES trigger a new commit
    appendFileSync(file, userLine('u2', 'second') + asstLine('a2', 'reply'))
    await mgr.syncTerminal('t-dedup')
    assert.equal(commits.length, 2)
    assert.ok(commits[1]!.byteOffset > commits[0]!.byteOffset)
    mgr.disposeAll()
  })

  test('L2 Orca silence fallback: debounced PTY idle closes stuck openTurn after Ctrl+C and never closes early or with active spinner', async () => {
    const cwd = join(root, 'l2-silence')
    mkdirSync(cwd)
    const dir = claudeDir(cwd)
    const file = join(dir, 'l2.jsonl')

    let fakeNow = 10_000
    const sink = new MemorySink()
    const mgr = new TerminalCliSyncManager(sink, {
      homeDir: root,
      pollIntervalMs: 60_000,
      silenceFallbackMs: 2_500,
      staleTurnTimeoutMs: 60_000,
      now: () => fakeNow,
    })
    mgr.registerTerminal({ terminalSessionId: 't-l2', agentId: 'ag-l2', cliId: 'claude-code', cwd })

    // User sends prompt -> turn opens at t=10_000, CLI never writes turn/end after Ctrl+C
    writeFileSync(file, userLine('u1', 'long task'))
    await mgr.syncTerminal('t-l2')
    assert.equal(mgr.isAgentBusy('ag-l2'), true)

    // Active spinner signal must NOT close the turn even if time advances
    fakeNow = 13_000
    mgr.reportPtySignal({
      sessionId: 't-l2',
      state: 'working',
      source: 'output_activity',
      timestamp: fakeNow,
      lastOutputAt: fakeNow,
      lastInputAt: 10_000,
      lastInterruptAt: 0,
      hasActiveSpinner: true,
    })
    await mgr.syncTerminal('t-l2')
    assert.equal(mgr.isAgentBusy('ag-l2'), true)

    // User hits Ctrl+C at t=11_000, debounced PTY idle arrives at t=11_500 (only 1.5s since transcript event -> before 2.5s silence window)
    fakeNow = 11_500
    mgr.reportPtySignal({
      sessionId: 't-l2',
      state: 'idle',
      source: 'prompt_debounce',
      timestamp: fakeNow,
      lastOutputAt: 11_050,
      lastInputAt: 11_000,
      lastInterruptAt: 11_000,
      hasActiveSpinner: false,
    })
    await mgr.syncTerminal('t-l2')
    assert.equal(mgr.isAgentBusy('ag-l2'), true, 'must not close before silenceFallbackMs elapses')

    // Once silenceFallbackMs (2500ms) elapses with debounced idle confirmed -> closes ghost openTurn as cancelled + idle
    fakeNow = 12_600
    await mgr.syncTerminal('t-l2')
    assert.equal(mgr.isAgentBusy('ag-l2'), false)
    assert.equal(sink.statusEvents.at(-1)?.status, 'idle')
    const endEv = sink.events.find((e) => e.type === 'turn/end')
    assert.ok(endEv)
    assert.equal(endEv.reason, 'cancelled')
    mgr.disposeAll()
  })

  test('L2 agy active background swarm workers (#31): stays working when coordinator finishes initial reply while Swarm Worker footer is active, then transitions to idle when workers clear', async () => {
    const cwd = join(root, 'agy-bg-swarm')
    mkdirSync(cwd)
    const sid = '44444444-5555-6666-7777-888888888888'
    const logDir = join(root, '.gemini', 'antigravity-cli', 'brain', sid, '.system_generated', 'logs')
    const file = join(logDir, 'transcript.jsonl')

    let fakeNow = 20_000
    const sink = new MemorySink()
    const mgr = new TerminalCliSyncManager(sink, {
      homeDir: root,
      pollIntervalMs: 60_000,
      silenceFallbackMs: 2_500,
      staleTurnTimeoutMs: 25_000,
      now: () => fakeNow,
    })
    mgr.registerTerminal({ terminalSessionId: 't-bg-swarm', agentId: 'ag-bg-swarm', cliId: 'agy', cwd })

    // 1. User launches /swarm -> opens turn
    mkdirSync(logDir, { recursive: true })
    writeFileSync(
      file,
      j({ step_index: 0, source: 'USER_EXPLICIT', type: 'USER_INPUT', status: 'DONE', content: '<USER_REQUEST>/swarm fix bugs</USER_REQUEST>' }),
    )
    await mgr.syncTerminal('t-bg-swarm')
    assert.equal(mgr.isAgentBusy('ag-bg-swarm'), true)
    assert.equal(sink.statusEvents.at(-1)?.status, 'running')

    // 2. PTY footer reports active Swarm Worker rows
    fakeNow = 20_500
    mgr.reportPtySignal({
      sessionId: 't-bg-swarm',
      state: 'working',
      source: 'background_workers',
      timestamp: fakeNow,
      lastOutputAt: fakeNow,
      lastInputAt: 20_000,
      lastInterruptAt: 0,
      hasActiveSpinner: false,
      hasActiveBackgroundWorkers: true,
    })

    // 3. Coordinator posts interim reply ("Run /swarm board...") with no tool_calls
    appendFileSync(
      file,
      j({ step_index: 1, source: 'MODEL', type: 'PLANNER_RESPONSE', status: 'DONE', content: 'Swarm started. Run /swarm board to monitor.' }),
    )
    await mgr.syncTerminal('t-bg-swarm')

    // Reply text IS synced to timeline, yet agent MUST stay busy/working (no premature turn/end or idle!)
    assert.equal(
      sink.events.some((e) => e.type === 'assistant/message' && e.text?.includes('Run /swarm board')),
      true,
    )
    assert.equal(mgr.isAgentBusy('ag-bg-swarm'), true, 'must remain busy while Swarm Workers are active')
    assert.equal(sink.events.filter((e) => e.type === 'turn/end').length, 0)
    assert.equal(sink.statusEvents.at(-1)?.status, 'running')

    // Even after 60s, L3 stale watchdog must NOT kill an active swarm
    fakeNow = 90_000
    await mgr.syncTerminal('t-bg-swarm')
    assert.equal(mgr.isAgentBusy('ag-bg-swarm'), true)

    // 4. Swarm workers finish, footer disappears, and PTY settles on debounced idle prompt -> transitions cleanly to idle!
    fakeNow = 95_000
    mgr.reportPtySignal({
      sessionId: 't-bg-swarm',
      state: 'idle',
      source: 'prompt_debounce',
      timestamp: fakeNow,
      lastOutputAt: 92_000,
      lastInputAt: 20_000,
      lastInterruptAt: 0,
      hasActiveSpinner: false,
      hasActiveBackgroundWorkers: false,
    })
    await mgr.syncTerminal('t-bg-swarm')
    assert.equal(mgr.isAgentBusy('ag-bg-swarm'), false)
    assert.equal(sink.statusEvents.at(-1)?.status, 'idle')
    assert.equal(sink.events.filter((e) => e.type === 'turn/end').length, 1)

    // 5. New turn interrupted -> Done swarm footer + `Interrupted · What should Antigravity CLI do` (`interrupt_prompt`)
    // closes stuck openTurn IMMEDIATELY as cancelled without waiting for silenceFallbackMs!
    fakeNow = 100_000
    appendFileSync(
      file,
      j({ step_index: 2, source: 'USER_EXPLICIT', type: 'USER_INPUT', status: 'DONE', content: '<USER_REQUEST>another task</USER_REQUEST>' }),
    )
    await mgr.syncTerminal('t-bg-swarm')
    assert.equal(mgr.isAgentBusy('ag-bg-swarm'), true)

    fakeNow = 100_200 // only 200ms later (< silenceFallbackMs 2500ms)
    mgr.reportPtySignal({
      sessionId: 't-bg-swarm',
      state: 'idle',
      source: 'interrupt_prompt',
      timestamp: fakeNow,
      lastOutputAt: fakeNow,
      lastInputAt: 100_100,
      lastInterruptAt: fakeNow,
      hasActiveSpinner: false,
      hasActiveBackgroundWorkers: false,
    })
    await mgr.syncTerminal('t-bg-swarm')
    assert.equal(mgr.isAgentBusy('ag-bg-swarm'), false, 'interrupt_prompt must close openTurn immediately')
    assert.equal(sink.statusEvents.at(-1)?.status, 'idle')
    assert.equal(sink.events.filter((e) => e.type === 'turn/end').at(-1)?.reason, 'cancelled')
    mgr.disposeAll()
  })

  test('L3 stale watchdog: clears ghost working after staleTurnTimeoutMs only when zero PTY output, zero transcript growth, and no spinner', async () => {
    const cwd = join(root, 'l3-stale')
    mkdirSync(cwd)
    const dir = claudeDir(cwd)
    const file = join(dir, 'l3.jsonl')

    let fakeNow = 50_000
    const sink = new MemorySink()
    const mgr = new TerminalCliSyncManager(sink, {
      homeDir: root,
      pollIntervalMs: 60_000,
      silenceFallbackMs: 2_500,
      staleTurnTimeoutMs: 25_000,
      now: () => fakeNow,
    })
    mgr.registerTerminal({ terminalSessionId: 't-l3', agentId: 'ag-l3', cliId: 'claude-code', cwd })

    writeFileSync(file, userLine('u1', 'stuck turn'))
    await mgr.syncTerminal('t-l3')
    assert.equal(mgr.isAgentBusy('ag-l3'), true)

    // At +20s: PTY output is still flowing -> watchdog must NOT fire
    fakeNow = 70_000
    mgr.reportPtySignal({
      sessionId: 't-l3',
      state: 'working',
      source: 'output_activity',
      timestamp: fakeNow,
      lastOutputAt: 70_000,
      lastInputAt: 50_000,
      lastInterruptAt: 0,
      hasActiveSpinner: false,
    })
    await mgr.syncTerminal('t-l3')
    assert.equal(mgr.isAgentBusy('ag-l3'), true)

    // At +40s (20s since last PTY output < 25s): still must NOT fire
    fakeNow = 90_000
    await mgr.syncTerminal('t-l3')
    assert.equal(mgr.isAgentBusy('ag-l3'), true)

    // At +46s (26s since last PTY output >= 25s, zero transcript growth, no spinner): watchdog clears ghost working!
    fakeNow = 96_000
    await mgr.syncTerminal('t-l3')
    assert.equal(mgr.isAgentBusy('ag-l3'), false)
    assert.equal(sink.statusEvents.at(-1)?.status, 'idle')
    const endEv = sink.events.find((e) => e.type === 'turn/end')
    assert.ok(endEv)
    assert.equal(endEv.reason, 'end_turn')
    mgr.disposeAll()
  })

  test('status-machine regressions: non-openTurn backgroundBusyHold/ptyReportedWorking settle, synced===0 file growth never disables L2, closing never emits running, and unbound agy requires real submit', async () => {
    // 1. backgroundBusyHold without openTurn clears after silenceFallbackMs even when PTY never emits `idle`
    const cwd1 = join(root, 'sm-bg-no-turn')
    mkdirSync(cwd1)
    let fakeNow = 10_000
    const sink1 = new MemorySink()
    const mgr1 = new TerminalCliSyncManager(sink1, {
      homeDir: root,
      pollIntervalMs: 60_000,
      silenceFallbackMs: 2_500,
      staleTurnTimeoutMs: 25_000,
      now: () => fakeNow,
    })
    mgr1.registerTerminal({ terminalSessionId: 't-bg-noturn', agentId: 'ag-bg-noturn', cliId: 'agy', cwd: cwd1 })
    mgr1.reportPtySignal({
      sessionId: 't-bg-noturn',
      state: 'working',
      source: 'background_workers',
      timestamp: fakeNow,
      lastOutputAt: fakeNow,
      lastInputAt: 0,
      lastInterruptAt: 0,
      hasActiveSpinner: false,
      hasActiveBackgroundWorkers: true,
    })
    assert.equal(mgr1.isAgentBusy('ag-bg-noturn'), true)

    // Workers disappear, but PTY only emits `activity` (not `idle` prompt)
    fakeNow = 11_000
    mgr1.reportPtySignal({
      sessionId: 't-bg-noturn',
      state: 'activity',
      source: 'output_activity',
      timestamp: fakeNow,
      lastOutputAt: fakeNow,
      lastInputAt: 0,
      lastInterruptAt: 0,
      hasActiveSpinner: false,
      hasActiveBackgroundWorkers: false,
    })
    await mgr1.syncTerminal('t-bg-noturn')
    assert.equal(mgr1.isAgentBusy('ag-bg-noturn'), true, 'waits silenceFallbackMs before clearing backgroundBusyHold')

    fakeNow = 13_600
    await mgr1.syncTerminal('t-bg-noturn')
    assert.equal(mgr1.isAgentBusy('ag-bg-noturn'), false, 'backgroundBusyHold without openTurn must clear when workers are gone')
    assert.equal(sink1.statusEvents.at(-1)?.status, 'idle')

    // 1b. Transient spinner working without openTurn settles via L3 stale watchdog even without idle prompt
    sink1.statusEvents.length = 0
    fakeNow = 20_000
    mgr1.reportPtySignal({
      sessionId: 't-bg-noturn',
      state: 'working',
      source: 'osc_title',
      timestamp: fakeNow,
      lastOutputAt: fakeNow,
      lastInputAt: 0,
      lastInterruptAt: 0,
      hasActiveSpinner: true,
    })
    fakeNow = 21_000
    mgr1.reportPtySignal({
      sessionId: 't-bg-noturn',
      state: 'activity',
      source: 'output_activity',
      timestamp: fakeNow,
      lastOutputAt: fakeNow,
      lastInputAt: 0,
      lastInterruptAt: 0,
      hasActiveSpinner: false,
    })
    fakeNow = 47_000
    await mgr1.syncTerminal('t-bg-noturn')
    assert.equal(sink1.statusEvents.at(-1)?.status, 'idle', 'non-openTurn ptyReportedWorking must settle via L3 watchdog')
    mgr1.disposeAll()

    // 2. Ignored file growth (synced === 0) must NOT bump lastTranscriptEventAt or disable L2 silence fallback
    const cwd2 = join(root, 'sm-l2-meta-growth')
    mkdirSync(cwd2)
    const sid2 = '99999999-1111-2222-3333-444444444444'
    const logDir2 = join(root, '.gemini', 'antigravity-cli', 'brain', sid2, '.system_generated', 'logs')
    const file2 = join(logDir2, 'transcript.jsonl')
    fakeNow = 50_000
    const sink2 = new MemorySink()
    const mgr2 = new TerminalCliSyncManager(sink2, {
      homeDir: root,
      pollIntervalMs: 60_000,
      silenceFallbackMs: 2_500,
      staleTurnTimeoutMs: 60_000,
      now: () => fakeNow,
    })
    mgr2.registerTerminal({ terminalSessionId: 't-l2-meta', agentId: 'ag-l2-meta', cliId: 'agy', cwd: cwd2 })
    mkdirSync(logDir2, { recursive: true })
    writeFileSync(
      file2,
      j({ step_index: 0, source: 'USER_EXPLICIT', type: 'USER_INPUT', status: 'DONE', content: '<USER_REQUEST>run job</USER_REQUEST>' }),
    )
    await mgr2.syncTerminal('t-l2-meta')
    assert.equal(mgr2.isAgentBusy('ag-l2-meta'), true)

    // PTY settles on idle at t=51_000
    fakeNow = 51_000
    mgr2.reportPtySignal({
      sessionId: 't-l2-meta',
      state: 'idle',
      source: 'prompt_debounce',
      timestamp: fakeNow,
      lastOutputAt: 50_500,
      lastInputAt: 50_100,
      lastInterruptAt: 50_100,
      hasActiveSpinner: false,
    })

    // At t=52_000, an ignored SYSTEM_MESSAGE appends bytes to transcript.jsonl (file grows, synced === 0)
    fakeNow = 52_000
    appendFileSync(
      file2,
      j({ step_index: 1, source: 'SYSTEM', type: 'SYSTEM_MESSAGE', status: 'DONE', content: 'heartbeat' }),
    )
    await mgr2.syncTerminal('t-l2-meta')
    assert.equal(mgr2.isAgentBusy('ag-l2-meta'), true)

    // At t=52_600 (> 2500ms after real event at t=50_000), L2 MUST still close openTurn!
    fakeNow = 52_600
    await mgr2.syncTerminal('t-l2-meta')
    assert.equal(mgr2.isAgentBusy('ag-l2-meta'), false, 'synced===0 file growth must not disable L2 silence fallback')
    assert.equal(sink2.statusEvents.at(-1)?.status, 'idle')
    mgr2.disposeAll()

    // 3. flushAndUnregister (closing: true) must NEVER emit `running` even when flushing a new trailing user turn
    const cwd3 = join(root, 'sm-closing')
    mkdirSync(cwd3)
    const clDir3 = claudeDir(cwd3)
    const file3 = join(clDir3, 'closing-sid.jsonl')
    const sink3 = new MemorySink()
    const mgr3 = new TerminalCliSyncManager(sink3, { homeDir: root, pollIntervalMs: 60_000 })
    mgr3.registerTerminal({ terminalSessionId: 't-close', agentId: 'ag-close', cliId: 'claude-code', cwd: cwd3 })
    writeFileSync(file3, userLine('u-close', 'trailing prompt before exit'))
    await mgr3.flushAndUnregister('t-close')
    assert.equal(
      sink3.statusEvents.some((e) => e.status === 'running'),
      false,
      'closing flush must never emit running status',
    )
    mgr3.disposeAll()

    // 4. Unbound agy with requireInputBeforeDiscovery ignores global transcripts until real submit (\r/\n)
    const cwd4 = join(root, 'sm-agy-global-guard')
    mkdirSync(cwd4)
    const sidOther = '77777777-1111-2222-3333-444444444444'
    const sidMine = '88888888-1111-2222-3333-444444444444'
    const logDirOther = join(root, '.gemini', 'antigravity-cli', 'brain', sidOther, '.system_generated', 'logs')
    const logDirMine = join(root, '.gemini', 'antigravity-cli', 'brain', sidMine, '.system_generated', 'logs')
    const sink4 = new MemorySink()
    const baseWall = Date.now()
    let now4 = baseWall - 10_000
    const mgr4 = new TerminalCliSyncManager(sink4, { homeDir: root, pollIntervalMs: 60_000, now: () => now4 })
    mgr4.registerTerminal({
      terminalSessionId: 't-agy-idle',
      agentId: 'ag-agy-idle-guard',
      cliId: 'agy',
      cwd: cwd4,
      requireInputBeforeDiscovery: true,
    })

    // Theme DSR / OSC 11 / focus responses MUST NOT count as user prompt submission
    mgr4.notePtyInput('t-agy-idle', '\x1b[?997;2n')
    mgr4.notePtyInput('t-agy-idle', '\x1b]11;rgb:ffff/ffff/ffff\x1b\\')
    mgr4.notePtyInput('t-agy-idle', '\x1b[I')

    // Another agy session starts elsewhere
    mkdirSync(logDirOther, { recursive: true })
    writeFileSync(
      join(logDirOther, 'transcript.jsonl'),
      j({
        step_index: 0,
        source: 'USER_EXPLICIT',
        type: 'USER_INPUT',
        status: 'DONE',
        created_at: new Date(now4).toISOString(),
        content: '<USER_REQUEST>from another window</USER_REQUEST>',
      }),
    )
    await mgr4.syncTerminal('t-agy-idle')
    assert.equal(mgr4.isAgentBusy('ag-agy-idle-guard'), false, 'idle unbound agy must not hijack global transcript')
    assert.equal(sink4.events.length, 0)

    // User actually submits a prompt on this terminal -> discovers new transcript created after submit
    now4 = Date.now()
    mgr4.notePtyInput('t-agy-idle', 'my prompt\r', now4)
    mkdirSync(logDirMine, { recursive: true })
    writeFileSync(
      join(logDirMine, 'transcript.jsonl'),
      j({
        step_index: 0,
        source: 'USER_EXPLICIT',
        type: 'USER_INPUT',
        status: 'DONE',
        created_at: new Date(now4 + 100).toISOString(),
        content: '<USER_REQUEST>my prompt</USER_REQUEST>',
      }),
    )
    const resMine = await mgr4.syncTerminal('t-agy-idle')
    assert.equal(resMine.remoteSessionId, sidMine)
    assert.equal(mgr4.isAgentBusy('ag-agy-idle-guard'), true)
    mgr4.disposeAll()
  })

  test('shares a single staggered poll timer across 10+ registered terminals instead of per-terminal setIntervals', () => {
    vi.useFakeTimers()
    try {
      const root = mkdtempSync(join(tmpdir(), 'cli-sync-shared-poll-'))
      const sink = new MemorySink()
      const mgr = new TerminalCliSyncManager(sink, {
        homeDir: root,
        pollIntervalMs: 1200,
        now: () => Date.now(),
      })

      const syncedIds: string[] = []
      const origSync = mgr.syncTerminal.bind(mgr)
      vi.spyOn(mgr, 'syncTerminal').mockImplementation((id: string) => {
        syncedIds.push(id)
        return origSync(id)
      })

      for (let i = 0; i < 10; i += 1) {
        mgr.registerTerminal({
          terminalSessionId: `shared-poll-${i}`,
          agentId: `ag-shared-${i}`,
          cliId: 'claude-code',
          cwd: root,
        })
      }

      // 10 terminals share EXACTLY 1 active timer (not 10 independent setIntervals)
      assert.equal(vi.getTimerCount(), 1)

      // At 1200ms, only 1 terminal polls on this tick (no thundering herd)
      vi.advanceTimersByTime(1200)
      assert.equal(syncedIds.length, 1)
      assert.equal(vi.getTimerCount(), 1)

      // Advancing through the staggered 120ms slots polls all 10 terminals smoothly
      vi.advanceTimersByTime(1200)
      assert.equal(new Set(syncedIds).size, 10)
      assert.equal(vi.getTimerCount(), 1)

      // Disposing clears the shared timer completely
      mgr.disposeAll()
      assert.equal(vi.getTimerCount(), 0)
    } finally {
      vi.useRealTimers()
    }
  })
})
