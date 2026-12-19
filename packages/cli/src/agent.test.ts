// @vitest-environment node
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { compactPrompt } from './commands/agent.ts'
import { TurnTracker } from './events.ts'
import { run } from './index.ts'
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

describe('biu agents', () => {
  it('lists agents sorted by recent activity', async () => {
    await setup()
    const res = await cli(['agents'])
    expect(res.code).toBe(0)
    const lines = res.out.trim().split('\n')
    expect(lines[0]).toMatch(/ID\s+TITLE\s+STATUS\s+ENGINE/)
    expect(lines[1]).toContain('agent-recent')
    expect(lines[2]).toContain('agent-old')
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

describe('biu doctor', () => {
  it('reports a healthy local host', async () => {
    await setup()
    const res = await cli(['doctor'])
    expect(res.code).toBe(0)
    expect(res.out).toContain('✓ host')
    expect(res.out).toContain('! auth') // local host, no token
    expect(res.out).toContain('✓ agents     2 agent(s) visible')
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
