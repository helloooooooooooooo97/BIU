// @vitest-environment node
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { PassThrough } from 'node:stream'
import { agentPickerItems, compactPrompt, modelPickerItems, resolveActiveModelSummary, slashCompleter } from './commands/agent.ts'
import { BiuClient, EventStream } from './client.ts'
import { agentStateFromFrame, isAgentStateActive, TurnTracker, type HostAgentStateSnapshot } from './events.ts'
import { run } from './index.ts'
import { palette } from './io.ts'
import { runLiveTurn } from './session.ts'
import { TerminalDock } from './tui/dock.ts'
import { createTestIO, startMockHost, type MockHost, type MockHostOptions } from './test-utils/mock-host.ts'

let host: MockHost
let home: string

async function setup(options: MockHostOptions = {}) {
  host = await startMockHost(options)
}

beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), 'biu-cli-agent-'))
})

afterEach(async () => {
  await host?.close()
  rmSync(home, { recursive: true, force: true })
})

async function cli(argv: string[], options: { stdin?: string; env?: Record<string, string>; piped?: boolean } = {}) {
  const io = createTestIO({ homeDir: home, env: { BIU_HOST_URL: host.url, ...(options.env ?? {}) }, stdin: options.stdin, piped: options.piped })
  const code = await run(argv, io)
  return { code, out: io.out(), err: io.err() }
}

describe('TurnTracker', () => {
  it('ignores a previous turn until our prompt starts and falls back to assistant/message text', () => {
    const tracker = new TurnTracker({ promptText: 'hi' })
    expect(tracker.feed({ type: 'assistant/chunk', text: 'old' })).toEqual([])
    expect(tracker.feed({ type: 'turn/end', reason: 'complete' })).toEqual([])
    expect(tracker.feed({ type: 'user/message', text: 'hi' })).toEqual([{ kind: 'user', text: 'hi' }])
    tracker.feed({ type: 'step/start' })
    expect(tracker.feed({ type: 'assistant/message', text: 'no chunks' })).toEqual([{ kind: 'text', text: 'no chunks', channel: 'text' }])
    expect(tracker.feed({ type: 'turn/end', reason: 'complete' })).toEqual([{ kind: 'turn_end', reason: 'complete' }])
    expect(tracker.finalText()).toBe('no chunks')
    expect(tracker.feed({ type: 'assistant/chunk', text: 'late' })).toEqual([])
  })
})

describe('agentStateFromFrame and isAgentStateActive', () => {
  it('parses valid agent/state frames and rejects legacy or malformed frames', () => {
    const snap: HostAgentStateSnapshot = {
      agentId: 'a1',
      revision: 3,
      state: 'waiting',
      waitingCount: 1,
      waitingSource: 'approval',
      engine: { kind: 'native', provider: 'deepseek', model: 'deepseek-chat' },
      updatedAt: 1234,
    }
    expect(agentStateFromFrame({ type: 'agent/state', payload: snap })).toEqual(snap)
    expect(agentStateFromFrame({ type: 'agent', payload: { agentId: 'a1', status: 'running' } })).toBeNull()
    expect(agentStateFromFrame({ type: 'agent/state', payload: { agentId: 'a1', state: 'working' } })).toBeNull()
    expect(agentStateFromFrame({ type: 'agent/state', payload: { agentId: 'a1', revision: 1, state: 'bogus' } })).toBeNull()
    expect(isAgentStateActive('working')).toBe(true)
    expect(isAgentStateActive('waiting')).toBe(true)
    expect(isAgentStateActive('idle')).toBe(false)
    expect(isAgentStateActive('error')).toBe(false)
    expect(isAgentStateActive(undefined)).toBe(false)
  })
})

describe('runLiveTurn (agent/state monotonic revision gating)', () => {
  it('drops stale lower-revision idle frames, keeps waiting active, and finishes from error grace fallback', async () => {
    await setup({
      script: (_agentId, text) => [
        { state: 'working', revision: 10 },
        { event: { type: 'user/message', text, kind: 'wake' } },
        { event: { type: 'turn/start', turn: 1 } },
        // Stale lower-revision idle frame must be ignored
        { state: 'idle', revision: 5 },
        { delayMs: 60 },
        // Higher-revision waiting frame keeps the turn active
        { state: 'waiting', waitingCount: 1, waitingSource: 'approval', revision: 11 },
        { event: { type: 'assistant/chunk', text: 'partial' } },
        { delayMs: 60 },
        // Higher-revision error frame without turn/end triggers grace fallback with errorReason
        { state: 'error', errorReason: 'rate-limit', revision: 12 },
      ],
    })
    const client = new BiuClient({ host: host.url })
    const stream = new EventStream(client)
    await stream.connect()
    try {
      const result = await runLiveTurn({ client, stream, agentId: 'agent-old', text: 'go', idleGraceMs: 25 })
      expect(result.text).toBe('partial')
      expect(result.reason).toBe('rate-limit')
    } finally {
      stream.close()
    }
  })

  it('calls POST /api/agents/:id/engine via client.switchAgentEngine', async () => {
    await setup()
    const client = new BiuClient({ host: host.url })
    const res = await client.switchAgentEngine('agent-old', {
      kind: 'acp',
      acp: { preset: 'claude', command: 'claude' },
    })
    expect(res.ok).toBe(true)
    expect(res.agentId).toBe('agent-old')
    expect(res.agentState.engine.kind).toBe('acp')
    expect(host.find('POST', '/api/agents/agent-old/engine')[0]!.body).toEqual({
      kind: 'acp',
      acp: { preset: 'claude', command: 'claude' },
    })
  })
})

describe('biu agents', () => {
  it('lists agents sorted by recent activity and displays agentState states accurately', async () => {
    await setup()
    host.makeAgentState('agent-recent', 'waiting', { waitingCount: 1, waitingSource: 'approval' })
    host.makeAgentState('agent-old', 'error', { errorReason: 'timeout' })
    const res = await cli(['agents'])
    expect(res.code).toBe(0)
    const lines = res.out.trim().split('\n')
    expect(lines[0]).toMatch(/ID\s+TITLE\s+STATUS\s+ENGINE/)
    expect(lines[1]).toContain('agent-recent')
    expect(lines[1]).toContain('waiting')
    expect(lines[2]).toContain('agent-old')
    expect(lines[2]).toContain('error')
    const json = await cli(['agents', '--json'])
    expect(JSON.parse(json.out).map((agent: { id: string }) => agent.id)).toEqual(['agent-recent', 'agent-old'])
  })
})

describe('biu -p', () => {
  it('creates a native agent, streams the turn over /ws and prints the final text', async () => {
    await setup({ staleFirst: true })
    const res = await cli(['-p', 'how many pages?'])
    expect(res.code).toBe(0)
    expect(res.out).toBe('Done: 3 pages.\n')
    expect(res.out).not.toContain('STALE')
    expect(host.find('POST', '/api/agents')[0]!.body).toEqual({ title: 'how many pages?', runtime: 'native' })
    expect(host.find('POST', '/api/agents/agent-new-1/messages')[0]!.body).toEqual({ text: 'how many pages?', wait: false })
    expect(host.wsConnections).toHaveLength(1)
  })

  it('emits stream-json events and a result line', async () => {
    await setup()
    const res = await cli(['-p', 'go', '--agent', 'agent-old', '--model', 'deepseek-chat', '--output-format', 'stream-json'])
    expect(res.code).toBe(0)
    const lines = res.out.trim().split('\n').map((line) => JSON.parse(line))
    expect(lines[0]).toMatchObject({ type: 'init', agentId: 'agent-old', created: false })
    const eventTypes = lines.filter((line) => line.type === 'event').map((line) => line.event.type)
    expect(eventTypes).toContain('assistant/chunk')
    expect(eventTypes).toContain('tool/call')
    expect(eventTypes.at(-1)).toBe('turn/end')
    expect(lines.at(-1)).toMatchObject({ type: 'result', agentId: 'agent-old', text: 'Done: 3 pages.', reason: 'complete', isError: false })
    expect(lines.at(-1).toolCalls).toEqual([{ id: 'call-1', name: 'db_list', ok: true }])
    expect(host.find('PATCH', '/api/agents/agent-old/config')[0]!.body).toEqual({ model: 'deepseek-chat' })
    expect(host.find('POST', '/api/agents')).toHaveLength(0)
  })

  it('outputs a json result, reuses --continue agent and appends piped stdin', async () => {
    await setup()
    const res = await cli(['-p', 'summarize', '-c', '--output-format', 'json'], { stdin: 'file contents\n' })
    expect(res.code).toBe(0)
    expect(JSON.parse(res.out)).toMatchObject({ type: 'result', agentId: 'agent-recent', text: 'Done: 3 pages.' })
    expect(host.find('POST', '/api/agents/agent-recent/messages')[0]!.body).toEqual({ text: 'summarize\n\nfile contents', wait: false })
  })

  it('bare `biu` with piped stdin runs it as a prompt', async () => {
    await setup()
    const res = await cli([], { stdin: 'piped question' })
    expect(res.code).toBe(0)
    expect(res.out).toBe('Done: 3 pages.\n')
    expect(host.find('POST', '/api/agents/agent-new-1/messages')[0]!.body).toEqual({ text: 'piped question', wait: false })
  })

  it('authenticates /ws with a single-use ticket when a token is configured', async () => {
    await setup({ token: 'secret' })
    const res = await cli(['-p', 'hi'], { env: { BIU_TOKEN: 'secret', BIU_WORKSPACE_ID: 'ws-1' } })
    expect(res.code).toBe(0)
    expect(host.find('POST', '/api/ws-ticket')[0]!.headers.authorization).toBe('Bearer secret')
    expect(host.wsConnections[0]!.url).toMatch(/wsTicket=biu_wst_/)
    expect(host.wsConnections[0]!.url).not.toContain('secret')
    expect(host.wsConnections[0]!.headers.authorization).toBeUndefined()
  })

  it('falls back to Bearer on the /ws upgrade when tickets are unavailable', async () => {
    await setup({ token: 'secret', ticketDisabled: true })
    const res = await cli(['-p', 'hi'], { env: { BIU_TOKEN: 'secret', BIU_WORKSPACE_ID: 'ws-1' } })
    expect(res.code).toBe(0)
    expect(host.wsConnections[0]!.headers.authorization).toBe('Bearer secret')
    expect(host.wsConnections[0]!.url).toContain('workspaceId=ws-1')
  })

  it('falls back to wait:true when /ws is unavailable (text mode)', async () => {
    await setup({ token: 'secret' })
    // Tickets are minted but the socket is rejected because we tamper with them.
    host.route('POST /api/ws-ticket', () => ({ body: { ticket: 'forged' } }))
    const res = await cli(['-p', 'hi', '--agent', 'agent-old'], { env: { BIU_TOKEN: 'secret' } })
    expect(res.code).toBe(0)
    expect(res.out).toBe('Done: 3 pages.\n')
    expect(res.err).toContain('live stream unavailable')
    expect(host.find('POST', '/api/agents/agent-old/messages')[0]!.body).toEqual({ text: 'hi', wait: true })
  })

  it('returns exit code 1 when the turn fails and validates inputs', async () => {
    await setup({
      script: (_agentId, text) => [
        { event: { type: 'user/message', text, kind: 'wake' } },
        { event: { type: 'turn/end', turn: 1, reason: 'llm-error' } },
      ],
    })
    const failed = await cli(['-p', 'x', '-o', 'json'])
    expect(failed.code).toBe(1)
    expect(JSON.parse(failed.out)).toMatchObject({ reason: 'llm-error', isError: true })
    const empty = await cli(['-p'])
    expect(empty.code).toBe(2)
    expect(empty.err).toContain('empty prompt')
    const badFormat = await cli(['-p', 'x', '-o', 'xml'])
    expect(badFormat.code).toBe(2)
  })
})

describe('biu attach', () => {
  it('prints recent turns, streams live updates and exits after the reply on EOF', async () => {
    await setup()
    host.history.set('agent-recent', [
      { type: 'user/message', text: 'earlier question', seq: 1 },
      { type: 'assistant/message', text: 'earlier answer', seq: 2 },
      { type: 'turn/end', reason: 'complete', seq: 3 },
    ])
    const res = await cli(['attach'], { stdin: 'hello there\n' })
    expect(res.code).toBe(0)
    expect(host.find('GET', '/api/agents/agent-recent')[0]!.query.turns).toBe('3')
    expect(res.out).toContain('BIU CLI · Recent agent (agent-recent)')
    expect(res.out).toContain('› earlier question')
    expect(res.out).toContain('earlier answer')
    expect(res.out).toContain('✻ Thinking about it')
    expect(res.out).toContain('⏺ db_list(path=/pages)')
    expect(res.out).toContain('⎿ ✓ 3 records')
    expect(res.out).toContain('Done: 3 pages.')
    expect(res.out).not.toContain('› hello there') // own input is not echoed twice
    expect(host.find('POST', '/api/agents/agent-recent/messages')[0]!.body).toEqual({ text: 'hello there', wait: false })
  })

  it('handles /status, /compact, /help and /exit', async () => {
    await setup()
    const res = await cli(['attach', 'agent-old'], { stdin: '/help\n/status\n/compact keep todos\n/exit\n' })
    expect(res.code).toBe(0)
    expect(res.out).toContain('/compact [focus]')
    expect(res.out).toMatch(/agent\s+agent-old · Old agent/)
    expect(res.out).toMatch(/status\s+idle/)
    const compact = host.find('POST', '/api/agents/agent-old/messages')[0]!.body as { text: string }
    expect(compact.text).toBe(compactPrompt('agent-old', 'keep todos'))
    expect(compact.text).toContain('db_action path=/agents/agent-old action=compact')
  })

  it('/new creates and switches to a fresh agent', async () => {
    await setup()
    const res = await cli(['attach', 'agent-old'], { stdin: '/new Fresh\nping\n' })
    expect(res.code).toBe(0)
    expect(host.find('POST', '/api/agents')[0]!.body).toEqual({ title: 'Fresh', runtime: 'native' })
    expect(host.find('POST', '/api/agents/agent-new-1/messages')[0]!.body).toEqual({ text: 'ping', wait: false })
    expect(res.out).toContain('(agent-new-1)')
  })
})

async function until(predicate: () => boolean, timeoutMs = 4000) {
  const start = Date.now()
  while (!predicate()) {
    if (Date.now() - start > timeoutMs) throw new Error('timed out waiting for condition')
    await new Promise((resolve) => setTimeout(resolve, 10))
  }
}

/** Scripted (non-TTY) attach session whose stdin stays open so tests can type line by line. */
function openSession(argv: string[]) {
  const io = createTestIO({ homeDir: home, env: { BIU_HOST_URL: host.url } })
  const done = run(argv, io)
  return { io, done, type: (text: string) => io.stdinStream.write(text), end: () => io.stdinStream.end() }
}

/** Fake interactive terminal: stdin reports isTTY/setRawMode, stdout is an EventEmitter-capable stream. */
function openTtySession(argv: string[]) {
  const base = createTestIO({ homeDir: home, env: { BIU_HOST_URL: host.url, NO_COLOR: '1' } })
  const stdin = Object.assign(base.stdinStream, {
    isTTY: true,
    isRaw: false,
    setRawMode(mode: boolean) {
      this.isRaw = mode
      return this
    },
  })
  let out = ''
  let err = ''
  const stdout = Object.assign(new PassThrough(), { columns: 80, rows: 24 })
  stdout.on('data', (chunk: Buffer) => (out += chunk.toString()))
  const io = { ...base, stdin, stdout, stderr: { write: (chunk: string) => ((err += chunk), true) }, stdinIsTTY: true, stdoutIsTTY: true }
  const done = run(argv, io)
  return { stdin, done, out: () => out, err: () => err, type: (text: string) => stdin.write(text) }
}

describe('biu attach (scripted slash commands)', () => {
  it('/model shows and patches the agent model', async () => {
    await setup()
    const res = await cli(['attach', 'agent-old'], { stdin: '/model\n/model deepseek-chat\n/exit\n' })
    expect(res.code).toBe(0)
    expect(res.out).toMatch(/model\s+\(default\)/)
    expect(res.out).toMatch(/model\s+deepseek-chat/)
    expect(host.find('PATCH', '/api/agents/agent-old/config')[0]!.body).toEqual({ model: 'deepseek-chat' })
  })

  it('/thought and /expand report when nothing is collapsed yet, then print the last tool output', async () => {
    await setup()
    const session = openSession(['attach', 'agent-old'])
    await until(() => session.io.out().includes('/help for commands'))
    session.type('/thought\n/expand\n')
    await until(() => session.io.out().includes('(no collapsed thought yet)') && session.io.out().includes('(nothing to expand yet)'))
    session.type('count pages\n')
    await until(() => session.io.out().includes('Done: 3 pages.'))
    session.type('/expand\n')
    await until(() => session.io.out().includes('  - a'))
    session.type('/exit\n')
    expect(await session.done).toBe(0)
    expect(session.io.out()).toMatch(/⏺ db_list\n\s+3 records/)
  })

  it('prints a command menu for a bare `/`', async () => {
    await setup()
    const res = await cli(['attach', 'agent-old'], { stdin: '/\n/exit\n' })
    expect(res.out).toContain('/switch [id]')
    expect(res.out).toContain('/thought')
    expect(host.find('POST', '/api/agents/agent-old/messages')).toHaveLength(0)
  })

  it('keeps the old agent when /switch targets an unknown id', async () => {
    await setup()
    host.route('GET /api/agents/missing', () => ({ status: 404, body: { error: 'not found' } }))
    const session = openSession(['attach', 'agent-old'])
    await until(() => session.io.out().includes('/help for commands'))
    session.type('/switch missing\n')
    await until(() => session.io.err().includes('error:'))
    session.type('/status\n')
    await until(() => /agent\s+agent-old/.test(session.io.out()))
    session.type('/exit\n')
    expect(await session.done).toBe(0)
  })

  it('marks messages typed in the Web UI with [Web]', async () => {
    await setup()
    const session = openSession(['attach', 'agent-old'])
    await until(() => session.io.out().includes('/help for commands'))
    await until(() => host.sockets.size > 0)
    host.emitEvent('agent-old', { type: 'user/message', text: 'typed in browser', kind: 'wake' })
    await until(() => session.io.out().includes('[Web] typed in browser'))
    session.end()
    expect(await session.done).toBe(0)
  })

  it('tracks live agent/state frames with monotonic revision gating in attach', async () => {
    await setup()
    // Return listAgents without agentState so /status falls back to live WS-tracked state
    host.route('GET /api/agents', () => ({ body: { sessions: [{ id: 'agent-old', title: 'Old agent' }] } }))
    const session = openSession(['attach', 'agent-old'])
    await until(() => session.io.out().includes('/help for commands'))
    await until(() => host.sockets.size > 0)
    host.emitAgentState('agent-old', 'waiting', { revision: 5, waitingCount: 1, waitingSource: 'approval' })
    // Stale lower-revision idle frame must be dropped
    host.broadcast({
      type: 'agent/state',
      payload: { agentId: 'agent-old', revision: 2, state: 'idle', engine: { kind: 'native' }, updatedAt: Date.now() },
      ts: Date.now(),
    })
    await new Promise((resolve) => setTimeout(resolve, 40))
    session.type('/status\n')
    await until(() => /status\s+waiting/.test(session.io.out()))
    // Newer revision error frame updates state
    host.emitAgentState('agent-old', 'error', { revision: 6, errorReason: 'boom' })
    await new Promise((resolve) => setTimeout(resolve, 40))
    session.type('/status\n')
    await until(() => /status\s+error/.test(session.io.out()))
    session.type('/exit\n')
    expect(await session.done).toBe(0)
  })
})

describe('slash completion and picker rows', () => {
  it('completes slash commands on the first word only', () => {
    expect(slashCompleter('/mo')[0]).toEqual(['/model'])
    expect(slashCompleter('/s')[0]).toEqual(['/status', '/switch'])
    expect(slashCompleter('/')[0]).toContain('/resume')
    expect(slashCompleter('/model x')[0]).toEqual([])
    expect(slashCompleter('hello')[0]).toEqual([])
  })

  it('builds picker rows with status dot, title, engine, relative time and id', () => {
    const rows = agentPickerItems(
      [
        { id: 'a-old', title: 'Old', updatedAt: 1_000 },
        {
          id: 'a-new',
          title: 'Busy one',
          agentState: {
            agentId: 'a-new',
            revision: 2,
            state: 'working',
            engine: { kind: 'acp', acp: { preset: 'claude' } },
            updatedAt: 9_000_000,
          },
          lastMessageAt: 9_000_000,
          runtime: 'acp',
          acp: { preset: 'claude' },
        },
      ],
      'a-old',
      palette({ stdoutIsTTY: false, env: {} }),
      9_000_000 + 5 * 60_000,
    )
    expect(rows.map((row) => row.value)).toEqual(['a-new', 'a-old'])
    expect(rows[0]).toMatchObject({ label: 'Busy one', marker: '●', detail: 'claude · 5m ago · a-new' })
    expect(rows[1]!.label).toBe('Old (current)')
    expect(rows[1]!.marker).toBe('○')
  })
})

describe('biu resume', () => {
  it('attaches directly when the argument is an exact agent id', async () => {
    await setup()
    const res = await cli(['resume', 'agent-old'], { stdin: '/exit\n' })
    expect(res.code).toBe(0)
    expect(res.out).toContain('(agent-old)')
  })

  it('accepts the `r` alias and a unique fuzzy query without a TTY', async () => {
    await setup()
    const res = await cli(['r', 'Old agent'], { stdin: '/exit\n' })
    expect(res.code).toBe(0)
    expect(res.out).toContain('(agent-old)')
  })

  it('fails cleanly without a terminal when the choice is ambiguous', async () => {
    await setup()
    const res = await cli(['resume'], { piped: false })
    expect(res.code).toBe(2)
    expect(res.err).toContain('resume needs an interactive terminal')
    expect(res.err).toContain('agent-recent')
    const missing = await cli(['resume', 'zzzz'])
    expect(missing.code).toBe(2)
    expect(missing.err).toContain('no match for "zzzz"')
  })

  it('is advertised in --help and parsed as --resume flag', async () => {
    await setup()
    const res = await cli(['--help'])
    expect(res.out).toContain('resume [query|agentId]')
    const attached = await cli(['attach', '--resume', 'agent-old'], { stdin: '/exit\n' })
    expect(attached.code).toBe(0)
    expect(attached.out).toContain('(agent-old)')
    const bare = await cli(['-r'], { piped: false })
    expect(bare.code).toBe(2) // no TTY → the picker cannot open
    expect(bare.err).toContain('resume needs an interactive terminal')
  })
})

describe('biu attach (interactive terminal)', () => {
  it('renders the welcome card and survives a dropped /ws with a reconnect notice', async () => {
    await setup()
    const session = openTtySession(['attach', 'agent-old'])
    await until(() => session.out().includes('Esc interrupt'))
    expect(session.out()).toContain('╭─ BIU CLI v')
    expect(session.out()).toContain('Old agent')
    await until(() => host.sockets.size === 1)
    for (const socket of host.sockets) socket.terminate()
    await until(() => session.err().includes('reconnecting'))
    expect(session.err()).toContain('connection to BIU host lost')
    await until(() => session.err().includes('✓ reconnected'), 6000)
    expect(session.err()).not.toContain('lost connection to BIU host')
    expect(host.wsConnections.length).toBeGreaterThanOrEqual(2)
    session.type('/exit\n')
    expect(await session.done).toBe(0)
  })

  it('Ctrl+C is two-stage: hint first, exit on the second press', async () => {
    await setup()
    const session = openTtySession(['attach', 'agent-old'])
    await until(() => session.out().includes('Esc interrupt'))
    session.type('half typed')
    session.type('\x03') // clears the line
    await new Promise((resolve) => setTimeout(resolve, 30))
    expect(session.out()).not.toContain('(press Ctrl+C again to exit)')
    session.type('\x03')
    await until(() => session.out().includes('(press Ctrl+C again to exit)'))
    session.type('\x03')
    expect(await session.done).toBe(0)
    expect(session.stdin.isRaw).toBe(false)
  })

  it('/switch opens the fuzzy picker and attaches to the chosen agent', async () => {
    await setup()
    const session = openTtySession(['attach', 'agent-recent'])
    await until(() => session.out().includes('Esc interrupt'))
    session.type('/switch\n')
    await until(() => session.out().includes('Switch session'))
    session.type('old') // filter to "Old agent"
    await new Promise((resolve) => setTimeout(resolve, 30))
    session.type('\r')
    await until(() => session.out().includes('(agent-old)'))
    session.type('/exit\n')
    expect(await session.done).toBe(0)
    expect(session.stdin.isRaw).toBe(false)
  })

  it('/model opens an interactive fuzzy picker for configured models and ACP engines and updates the footer', async () => {
    await setup()
    host.route('GET /api/chat/config', () => ({
      status: 200,
      body: {
        endpointId: 'deepseek',
        provider: 'deepseek',
        model: 'deepseek-chat',
        endpoints: [
          { id: 'deepseek', label: 'DeepSeek', provider: 'deepseek', configured: true },
          { id: 'anthropic', label: 'Anthropic', provider: 'anthropic', configured: true },
          { id: 'openai', label: 'OpenAI', provider: 'openai', configured: false },
        ],
        modelCatalog: [
          { id: 'ds-chat', label: 'DeepSeek Chat', provider: 'deepseek', endpointId: 'deepseek', model: 'deepseek-chat', endpointConfigured: true },
          { id: 'claude-sonnet', label: 'Claude Sonnet 4.5', provider: 'anthropic', endpointId: 'anthropic', model: 'claude-sonnet-4-5', endpointConfigured: true },
          { id: 'gpt-5', label: 'GPT-5', provider: 'openai', endpointId: 'openai', model: 'gpt-5', endpointConfigured: false },
        ],
      },
    }))
    host.route('GET /api/chat/acp/presets', () => ({
      status: 200,
      body: {
        supported: true,
        presets: [
          { id: 'agy', label: 'Antigravity CLI', command: 'agy', args: ['acp'], commandLine: 'agy acp', available: true },
        ],
      },
    }))

    const session = openTtySession(['attach', 'agent-old'])
    await until(() => session.out().includes('deepseek-chat'))
    session.type('/model\n')
    await until(() => session.out().includes('Select model'))
    session.type('sonnet')
    await new Promise((resolve) => setTimeout(resolve, 30))
    session.type('\r')
    await until(() => host.find('PATCH', '/api/agents/agent-old/config').length === 1)
    expect(host.find('PATCH', '/api/agents/agent-old/config')[0]!.body).toEqual({
      model: 'claude-sonnet-4-5',
      provider: 'anthropic',
    })
    await until(() => session.out().includes('claude-sonnet-4-5'))

    // Switch directly to an ACP engine from /model
    session.type('/model agy\n')
    await until(() => host.find('PATCH', '/api/agents/agent-old/config').length === 2)
    expect(host.find('PATCH', '/api/agents/agent-old/config')[1]!.body).toEqual({
      runtime: 'acp',
      acp: { preset: 'agy', command: 'agy', args: ['acp'] },
    })

    session.type('/exit\n')
    expect(await session.done).toBe(0)
    expect(session.stdin.isRaw).toBe(false)
  })

  it('modelPickerItems surfaces ACP configOptions models (agy) alongside configured native models and ACP engines', () => {
    const pal = palette({ stdoutIsTTY: false, env: {} })
    const { items, currentIndex } = modelPickerItems({
      agentConfig: {
        runtime: 'acp',
        acp: { preset: 'agy', command: 'agy', args: ['acp'], configOptions: { model: 'gemini-4-carbon' } },
      },
      acpCatalog: {
        configOptions: [
          {
            id: 'model',
            category: 'model',
            currentValue: 'gemini-4-neon',
            options: [
              { value: 'gemini-4-neon', name: 'Gemini Neon' },
              { value: 'gemini-4-carbon', name: 'Gemini Carbon' },
            ],
          },
        ],
      },
      chatConfig: {
        provider: 'deepseek',
        model: 'deepseek-chat',
        endpoints: [{ id: 'deepseek', label: 'DeepSeek', provider: 'deepseek', configured: true }],
        modelCatalog: [
          { id: 'ds-chat', label: 'DeepSeek Chat', provider: 'deepseek', endpointId: 'deepseek', model: 'deepseek-chat', endpointConfigured: true },
        ],
      },
      acpPresets: [
        { id: 'agy', label: 'Antigravity CLI', command: 'agy', args: ['acp'], available: true },
        { id: 'claude-code', label: 'Claude Code', command: 'npx', args: ['-y', '@zed-industries/claude-code-acp'], available: true },
      ],
      pal,
    })

    expect(currentIndex).toBe(1)
    expect(items.map((item) => item.value.kind)).toEqual(['acp-model', 'acp-model', 'native', 'acp-engine'])
    expect(items[1]!.label).toContain('Gemini Carbon')
    expect(items[1]!.label).toContain('(current)')
    expect(resolveActiveModelSummary({ config: { runtime: 'acp', acp: { preset: 'agy', configOptions: { model: 'gemini-4-carbon' } } } })).toMatchObject({
      runtime: 'acp',
      engine: 'agy',
      model: 'gemini-4-carbon',
      label: 'agy · gemini-4-carbon',
    })
  })

  it('Esc interrupts a running turn', async () => {
    await setup({
      script: (_agentId, text) => [
        { event: { type: 'user/message', text, kind: 'wake' } },
        { delayMs: 2000, event: { type: 'turn/end', turn: 1, reason: 'complete' } },
      ],
    })
    const session = openTtySession(['attach', 'agent-old'])
    await until(() => session.out().includes('Esc interrupt'))
    session.type('long task\n')
    await until(() => host.find('POST', '/api/agents/agent-old/messages').length === 1)
    session.type('\x1b')
    await until(() => host.find('POST', '/api/agents/agent-old/cancel').length === 1)
    await until(() => session.out().includes('(turn ended: cancelled)'))
    session.type('/exit\n')
    expect(await session.done).toBe(0)
  })
})

describe('biu doctor', () => {
  it('reports a healthy local host and counts active agents from agentState', async () => {
    await setup()
    host.makeAgentState('agent-recent', 'waiting', { waitingCount: 1 })
    const res = await cli(['doctor'])
    expect(res.code).toBe(0)
    expect(res.out).toContain('✓ host')
    expect(res.out).toContain('! auth') // local host, no token
    expect(res.out).toContain('✓ agents     2 agent(s) visible, 1 running')
    expect(res.out).toContain('✓ stream     /ws connected (workspace ws-1)')
  })

  it('fails on an invalid token and emits JSON', async () => {
    await setup({ token: 'secret' })
    const res = await cli(['doctor', '--json'], { env: { BIU_TOKEN: 'wrong' } })
    expect(res.code).toBe(1)
    const report = JSON.parse(res.out)
    expect(report.ok).toBe(false)
    expect(report.config.sources.token).toBe('env')
    expect(report.checks.find((check: { name: string }) => check.name === 'auth')).toMatchObject({ ok: false })
  })
})

type TestInboxItem = { id: string; kind: string; text: string }

/** Stateful mock of the host inbox endpoints for one test. */
function mockInbox(initial: TestInboxItem[] = []) {
  const state = { items: initial }
  host.route('GET /api/agents/:id/inbox', () => ({ body: { inbox: state.items } }))
  host.route('POST /api/agents/:id/inbox/drop', (req) => {
    const id = (req.body as { id?: string }).id
    state.items = state.items.filter((item) => item.id !== id)
    return { body: { ok: true, inbox: state.items } }
  })
  host.route('POST /api/agents/:id/inbox/flush', () => {
    const flushed = state.items.length > 0
    state.items = []
    return { body: { flushed, inbox: [] } }
  })
  return state
}

const LONG_TURN: MockHostOptions = {
  script: (_agentId, text) => [{ event: { type: 'user/message', text, kind: 'wake' } }, { delayMs: 1500, event: { type: 'turn/end', turn: 1, reason: 'complete' } }],
}

describe('biu attach (inbox & interrupt, scripted)', () => {
  it('/inbox lists queued items, /drop removes by index, /flush interrupts and sends the queue', async () => {
    await setup()
    mockInbox([
      { id: 'i1', kind: 'wake', text: 'first' },
      { id: 'i2', kind: 'inject', text: 'second\nline' },
    ])
    const session = openSession(['attach', 'agent-old'])
    await until(() => session.io.out().includes('/help for commands'))
    session.type('/inbox\n')
    await until(() => session.io.out().includes('2. [inject] second line'))
    expect(session.io.out()).toContain('1. [wake] first')

    session.type('/drop 1\n')
    await until(() => session.io.out().includes('dropped 1 queued message(s) — 1 still queued'))
    expect(host.find('POST', '/api/agents/agent-old/inbox/drop')[0]!.body).toEqual({ id: 'i1' })

    session.type('/drop 9\n')
    await until(() => session.io.out().includes('usage: /drop [1-1|all]'))

    session.type('/flush\n')
    await until(() => session.io.out().includes('⚡ flushing queued message(s)…'))
    expect(host.find('POST', '/api/agents/agent-old/inbox/flush')).toHaveLength(1)

    session.type('/inbox\n/now\n')
    await until(() => host.find('POST', '/api/agents/agent-old/inbox/flush').length === 2)
    await until(() => session.io.out().split('(inbox is empty)').length >= 3)
    session.type('/exit\n')
    expect(await session.done).toBe(0)
  })

  it('/drop all clears every queued item and /drop with one item needs no argument', async () => {
    await setup()
    const state = mockInbox([
      { id: 'a', kind: 'wake', text: 'one' },
      { id: 'b', kind: 'wake', text: 'two' },
    ])
    const session = openSession(['attach', 'agent-old'])
    await until(() => session.io.out().includes('/help for commands'))
    session.type('/drop all\n')
    await until(() => session.io.out().includes('dropped 2 queued message(s)'))
    expect(host.find('POST', '/api/agents/agent-old/inbox/drop').map((req) => (req.body as { id: string }).id)).toEqual(['a', 'b'])
    expect(state.items).toEqual([])
    session.type('/drop\n')
    await until(() => session.io.out().includes('(inbox is empty)'))
    session.type('/exit\n')
    expect(await session.done).toBe(0)
  })

  it('syncs the inbox from WS `inbox` frames (current agent only) and empty Enter flushes it', async () => {
    await setup()
    const state = mockInbox()
    const session = openSession(['attach', 'agent-old'])
    await until(() => session.io.out().includes('/help for commands'))
    await until(() => host.sockets.size > 0)
    state.items = [{ id: 'w1', kind: 'wake', text: 'from the web' }]
    host.broadcast({ type: 'inbox', payload: { agentId: 'agent-recent', inbox: [{ id: 'x', kind: 'wake', text: 'other agent' }] } })
    host.broadcast({ type: 'inbox', payload: { agentId: 'agent-old', inbox: [{ id: 'w1', kind: 'wake', text: 'from the web' }] } })
    await new Promise((resolve) => setTimeout(resolve, 50))
    session.type('/inbox\n')
    await until(() => session.io.out().includes('1. [wake] from the web'))
    expect(session.io.out()).not.toContain('other agent')

    session.type('\n') // empty Enter with a queued item → flush
    await until(() => host.find('POST', '/api/agents/agent-old/inbox/flush').length === 1)
    await until(() => session.io.out().includes('⚡ flushing queued message(s)…'))

    session.type('\n') // inbox is now empty → ignored
    session.type('/inbox\n')
    await until(() => session.io.out().includes('(inbox is empty)'))
    expect(host.find('POST', '/api/agents/agent-old/inbox/flush')).toHaveLength(1)
    session.type('/exit\n')
    expect(await session.done).toBe(0)
  })

  it('!msg interrupts a running turn: sends the message, then flushes the inbox', async () => {
    await setup(LONG_TURN)
    mockInbox()
    const session = openSession(['attach', 'agent-old'])
    await until(() => session.io.out().includes('/help for commands'))
    session.type('long task\n')
    await until(() => host.find('POST', '/api/agents/agent-old/messages').length === 1)
    session.type('!do this now\n')
    await until(() => host.find('POST', '/api/agents/agent-old/inbox/flush').length === 1)
    const bodies = host.find('POST', '/api/agents/agent-old/messages').map((req) => req.body)
    expect(bodies).toEqual([
      { text: 'long task', wait: false },
      { text: 'do this now', wait: false },
    ])
    expect(session.io.out()).toContain('(queued — the agent will pick it up after the current turn)')
    session.type('/exit\n')
    expect(await session.done).toBe(0)
  })

  it('!msg on an idle agent just sends the message without flushing', async () => {
    await setup()
    mockInbox()
    const session = openSession(['attach', 'agent-old'])
    await until(() => session.io.out().includes('/help for commands'))
    session.type('!hello\n')
    await until(() => session.io.out().includes('Done: 3 pages.'))
    expect(host.find('POST', '/api/agents/agent-old/messages')[0]!.body).toEqual({ text: 'hello', wait: false })
    expect(host.find('POST', '/api/agents/agent-old/inbox/flush')).toHaveLength(0)
    session.type('/exit\n')
    expect(await session.done).toBe(0)
  })

  it('documents the inbox commands in /help', async () => {
    await setup()
    const res = await cli(['attach', 'agent-old'], { stdin: '/help\n/exit\n' })
    expect(res.out).toContain('/inbox')
    expect(res.out).toContain('/flush')
    expect(res.out).toContain('/drop [n|all]')
    expect(res.out).toContain('!<message>')
    expect(slashCompleter('/d')[0]).toEqual(['/drop'])
    expect(slashCompleter('/')[0]).not.toContain('!<message>')
  })
})

describe('biu attach (interactive dock: inbox & interrupt)', () => {
  it('shows queued messages in the dock, Esc warns about stranded items and Enter flushes them', async () => {
    await setup(LONG_TURN)
    const state = mockInbox()
    let sends = 0
    host.route('POST /api/agents/:id/messages', () => {
      sends += 1
      if (sends === 1) return undefined // default behaviour: plays the scripted turn
      state.items = [{ id: 'q1', kind: 'wake', text: 'second thing' }]
      return {
        body: {
          agentId: 'agent-old',
          agentState: host.makeAgentState('agent-old', 'working'),
          queued: true,
          inbox: [{ id: 'q1', kind: 'wake', text: 'second thing' }],
        },
      }
    })
    const session = openTtySession(['attach', 'agent-old'])
    await until(() => session.out().includes('Esc interrupt'))
    session.type('long task\n')
    await until(() => host.find('POST', '/api/agents/agent-old/messages').length === 1)
    session.type('second thing\n')
    await until(() => session.out().includes('Queued (1)'))
    expect(session.out()).not.toContain('(queued — the agent') // the dock's queue bar replaces the plain line

    session.type('\x1b')
    await until(() => host.find('POST', '/api/agents/agent-old/cancel').length === 1)
    // The alt-screen dock hard-wraps rows at 80 cols and paints each row at an absolute position: rejoin them first.
    const unwrapped = () => session.out().replace(/\x1b\[\d+;1H\x1b\[2K/g, '')
    await until(() => unwrapped().includes('⏹ interrupted — 1 queued message(s) waiting (press Enter to send now, or /drop all to clear)'))

    session.type('\n') // empty Enter → interrupt & send the queue now
    await until(() => host.find('POST', '/api/agents/agent-old/inbox/flush').length === 1)
    await until(() => session.out().includes('⚡ flushing queued message(s)…'))
    session.type('/exit\n')
    expect(await session.done).toBe(0)
    expect(session.stdin.isRaw).toBe(false)
  })

  it('follows live WS inbox frames and `!msg` interrupts & sends in one shot', async () => {
    await setup(LONG_TURN)
    mockInbox()
    const session = openTtySession(['attach', 'agent-old'])
    await until(() => session.out().includes('Esc interrupt'))
    await until(() => host.sockets.size > 0)
    host.broadcast({ type: 'inbox', payload: { agentId: 'agent-old', inbox: [{ id: 'w1', kind: 'inject', text: 'typed in browser' }] } })
    await until(() => session.out().includes('Queued (1)'))
    session.type('long task\n')
    await until(() => host.find('POST', '/api/agents/agent-old/messages').length === 1)
    session.type('!now please\n')
    await until(() => host.find('POST', '/api/agents/agent-old/inbox/flush').length === 1)
    expect(host.find('POST', '/api/agents/agent-old/messages')[1]!.body).toEqual({ text: 'now please', wait: false })
    session.type('/exit\n')
    expect(await session.done).toBe(0)
  })
})

describe('biu attach (interactive dock: alt-screen viewport)', () => {
  afterEach(() => vi.restoreAllMocks())

  /** Spy on clearScreen and remember how much raw output existed at that moment (the dock repaints the whole viewport every frame). */
  function spyClear(getOut: () => string) {
    const original = TerminalDock.prototype.clearScreen
    const marks: number[] = []
    const spy = vi.spyOn(TerminalDock.prototype, 'clearScreen').mockImplementation(function (this: TerminalDock) {
      marks.push(getOut().length)
      return original.call(this)
    })
    return { spy, marks }
  }

  it('/clear clears the dock transcript and re-prints the session card through the dock (no raw erase on stdout)', async () => {
    await setup()
    let session: ReturnType<typeof openTtySession> | undefined
    const { spy, marks } = spyClear(() => session?.out() ?? '')
    session = openTtySession(['attach', 'agent-old'])
    await until(() => session!.out().includes('Esc interrupt'))
    session.type('count pages\n')
    await until(() => session!.out().includes('Done: 3 pages.'))
    expect(spy).not.toHaveBeenCalled()
    session.type('/clear\n')
    await until(() => spy.mock.calls.length === 1)
    await until(() => session!.out().slice(marks[0]).includes('BIU CLI')) // card re-printed into the dock
    const after = session.out().slice(marks[0])
    expect(after).not.toContain('\x1b[3J') // the old raw scrollback wipe bypassed the dock's transcript buffer
    expect(after).not.toContain('Done: 3 pages.') // stale transcript lines are gone from every repaint
    session.type('/exit\n')
    expect(await session.done).toBe(0)
    expect(session.stdin.isRaw).toBe(false)
  })

  it('/switch (and /new) replaces the previous transcript instead of appending to it', async () => {
    await setup()
    let session: ReturnType<typeof openTtySession> | undefined
    const { spy, marks } = spyClear(() => session?.out() ?? '')
    session = openTtySession(['attach', 'agent-old'])
    await until(() => session!.out().includes('Esc interrupt'))
    session.type('count pages\n')
    await until(() => session!.out().includes('Done: 3 pages.'))
    session.type('/new fresh\n')
    await until(() => spy.mock.calls.length === 1)
    await until(() => session!.out().slice(marks[0]).includes('agent-new-'))
    expect(session.out().slice(marks[0])).not.toContain('Done: 3 pages.')
    session.type('/exit\n')
    expect(await session.done).toBe(0)
  })

  it('documents scrolling in /help', async () => {
    await setup()
    const res = await cli(['attach', 'agent-old'], { stdin: '/help\n/exit\n' })
    expect(res.out).toContain('PgUp/PgDn')
    expect(res.out).toContain('/clear-context')
  })

  it('/clear-context calls /api/db/action clear for the attached agent', async () => {
    await setup()
    const res = await cli(['attach', 'agent-old'], { stdin: '/clear-context\n/exit\n' })
    expect(res.code).toBe(0)
    expect(res.out).toContain('context cleared')
    const actionReq = host.find('POST', '/api/db/action')[0]
    expect(actionReq?.body).toEqual({ path: '/agents/agent-old', action: 'clear' })
  })

  it('leaves process SIGTERM/SIGHUP listeners untouched for injected (non-process) IO', async () => {
    await setup()
    const sigterm = process.listenerCount('SIGTERM')
    const sighup = process.listenerCount('SIGHUP')
    const session = openTtySession(['attach', 'agent-old'])
    await until(() => session.out().includes('Esc interrupt'))
    expect(process.listenerCount('SIGTERM')).toBe(sigterm)
    session.type('/exit\n')
    expect(await session.done).toBe(0)
    expect(process.listenerCount('SIGHUP')).toBe(sighup)
  })

  it('renders the BIU CLI welcome banner inside Alt-Screen after ?1049h (not lost on main screen)', async () => {
    await setup()
    const session = openTtySession(['attach', 'agent-old'])
    await until(() => session.out().includes('BIU CLI v'))
    const raw = session.out()
    const altIdx = raw.indexOf('\x1b[?1049h')
    const cardIdx = raw.indexOf('BIU CLI v')
    expect(altIdx).toBeGreaterThanOrEqual(0)
    expect(cardIdx).toBeGreaterThan(altIdx)
    session.type('/exit\n')
    expect(await session.done).toBe(0)
  })
})
