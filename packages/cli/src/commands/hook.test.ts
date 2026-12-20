// @vitest-environment node
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { run } from '../index.ts'
import { createTestIO, startMockHost, type MockHost } from '../test-utils/mock-host.ts'

let host: MockHost
let home: string

beforeEach(async () => {
  home = mkdtempSync(join(tmpdir(), 'biu-cli-hook-'))
  host = await startMockHost()
})

afterEach(async () => {
  await host?.close()
  rmSync(home, { recursive: true, force: true })
})

async function cli(argv: string[], options: { stdin?: string; env?: Record<string, string>; hostUrl?: string } = {}) {
  const io = createTestIO({ homeDir: home, env: { BIU_HOST_URL: options.hostUrl ?? host.url, ...(options.env ?? {}) }, stdin: options.stdin })
  const code = await run(argv, io)
  return { code, out: io.out(), err: io.err() }
}

const SYNC = '/api/terminal/cli-sync'

describe('biu hook (outside BIU)', () => {
  it('exits 0 with {} and makes no HTTP request when BIU_AGENT_ID is unset', async () => {
    const res = await cli(['hook', 'claude'], { stdin: JSON.stringify({ session_id: 's1' }) })
    expect(res.code).toBe(0)
    expect(res.out).toBe('{}\n')
    expect(host.requests).toHaveLength(0)
  })

  it('treats a blank BIU_AGENT_ID as unset and ignores a dead host', async () => {
    const res = await cli(['hook'], { env: { BIU_AGENT_ID: '  ' }, hostUrl: 'http://127.0.0.1:1' })
    expect(res.code).toBe(0)
    expect(res.out).toBe('{}\n')
    expect(host.requests).toHaveLength(0)
  })
})

describe('biu hook (inside BIU terminal)', () => {
  const env = { BIU_AGENT_ID: 'agent-1', BIU_TERMINAL_ID: 'term-1' }

  it('syncs a Claude Code hook payload', async () => {
    const res = await cli(['hook', 'claude'], {
      env,
      stdin: JSON.stringify({
        session_id: 'claude-sess',
        transcript_path: '/Users/a/.claude/projects/x/claude-sess.jsonl',
        cwd: '/work/repo',
        hook_event_name: 'Stop',
      }),
    })
    expect(res.code).toBe(0)
    expect(res.out).toBe('{}\n')
    const reqs = host.find('POST', SYNC)
    expect(reqs).toHaveLength(1)
    expect(reqs[0]!.body).toEqual({
      agentId: 'agent-1',
      terminalSessionId: 'term-1',
      cliId: 'claude',
      remoteSessionId: 'claude-sess',
      transcriptPath: '/Users/a/.claude/projects/x/claude-sess.jsonl',
      cwd: '/work/repo',
      event: 'Stop',
    })
  })

  it('syncs a Codex payload (sessionId / transcriptPath / event aliases, BIU_CLI_ID wins)', async () => {
    const res = await cli(['hook', 'codex'], {
      env: { ...env, BIU_CLI_ID: 'codex-custom' },
      stdin: JSON.stringify({ sessionId: 'cx-1', transcriptPath: '/h/.codex/sessions/cx-1.jsonl', event: 'SessionStart', cwd: '/w' }),
    })
    expect(res.out).toBe('{}\n')
    expect(host.find('POST', SYNC)[0]!.body).toEqual({
      agentId: 'agent-1',
      terminalSessionId: 'term-1',
      cliId: 'codex-custom',
      remoteSessionId: 'cx-1',
      transcriptPath: '/h/.codex/sessions/cx-1.jsonl',
      cwd: '/w',
      event: 'SessionStart',
    })
  })

  it('syncs a Gemini payload and infers the CLI from the transcript path', async () => {
    const res = await cli(['hook'], {
      env,
      stdin: JSON.stringify({ session_id: 'g-1', transcript_path: '/h/.gemini/tmp/abc/chats/g-1.json', hook_event_name: 'AfterAgent' }),
    })
    expect(res.out).toBe('{}\n')
    expect(host.find('POST', SYNC)[0]!.body).toMatchObject({ agentId: 'agent-1', cliId: 'gemini', remoteSessionId: 'g-1', event: 'AfterAgent' })
  })

  it('recognizes agy as a known CLI and infers agy before gemini from /.gemini/antigravity paths', async () => {
    const explicit = await cli(['hook', 'agy'], {
      env,
      stdin: JSON.stringify({ session_id: 'agy-1', hook_event_name: 'Stop' }),
    })
    expect(explicit.code).toBe(0)
    expect(explicit.out).toBe('{}\n')

    await cli(['hook'], {
      env,
      stdin: JSON.stringify({
        session_id: 'agy-2',
        transcript_path: '/Users/a/.gemini/antigravity/brain/conv-2/.system_generated/logs/transcript.jsonl',
        hook_event_name: 'Stop',
      }),
    })
    await cli(['hook'], {
      env,
      stdin: JSON.stringify({
        session_id: 'agy-3',
        transcript_path: 'C:\\Users\\a\\.gemini\\antigravity-cli\\brain\\conv-3\\transcript.jsonl',
      }),
    })
    await cli(['hook', 'agy'], { env, stdin: '' })

    const bodies = host.find('POST', SYNC).map((r) => r.body)
    expect(bodies).toHaveLength(4)
    expect(bodies[0]).toMatchObject({ cliId: 'agy', remoteSessionId: 'agy-1', event: 'Stop' })
    expect(bodies[1]).toMatchObject({ cliId: 'agy', remoteSessionId: 'agy-2', event: 'Stop' })
    expect(bodies[2]).toMatchObject({ cliId: 'agy', remoteSessionId: 'agy-3' })
    // Bare `biu hook agy` identifies the CLI, not the event name
    expect(bodies[3]).toEqual({ agentId: 'agent-1', terminalSessionId: 'term-1', cliId: 'agy' })
  })

  it('uses conversation_id and the event argument as fallbacks', async () => {
    await cli(['hook', 'stop'], { env, stdin: JSON.stringify({ conversation_id: 'conv-9' }) })
    expect(host.find('POST', SYNC)[0]!.body).toEqual({ agentId: 'agent-1', terminalSessionId: 'term-1', remoteSessionId: 'conv-9', event: 'stop' })
  })

  it('still syncs with empty or malformed stdin', async () => {
    for (const stdin of ['', 'not json {', '[1,2]']) {
      const res = await cli(['hook', 'gemini'], { env, stdin })
      expect(res.code).toBe(0)
      expect(res.out).toBe('{}\n')
    }
    const bodies = host.find('POST', SYNC).map((r) => r.body)
    expect(bodies).toHaveLength(3)
    for (const body of bodies) expect(body).toEqual({ agentId: 'agent-1', terminalSessionId: 'term-1', cliId: 'gemini' })
  })

  it('outputs {} and exits 0 when the host returns 500', async () => {
    host.route('POST /api/terminal/cli-sync', () => ({ status: 500, body: { error: 'boom' } }))
    const res = await cli(['hook', 'claude'], { env, stdin: '{}' })
    expect(res.code).toBe(0)
    expect(res.out).toBe('{}\n')
    expect(host.find('POST', SYNC)).toHaveLength(1)
  })

  it('outputs {} and exits 0 when the host is unreachable', async () => {
    const res = await cli(['hook', 'claude'], { env, stdin: '{}', hostUrl: 'http://127.0.0.1:1' })
    expect(res.code).toBe(0)
    expect(res.out).toBe('{}\n')
  })
})

describe('biu hook snippet', () => {
  it.each([
    ['claude', ['SessionStart', 'Stop']],
    ['codex', ['SessionStart', 'Stop']],
    ['gemini', ['SessionStart', 'AfterAgent']],
    ['agy', ['SessionStart', 'Stop']],
  ])('prints parseable %s hook config', async (cliName, events) => {
    const res = await cli(['hook', 'snippet', cliName])
    expect(res.code).toBe(0)
    const json = JSON.parse(res.out) as { hooks: Record<string, Array<{ hooks: Array<{ type: string; command: string }> }>> }
    expect(Object.keys(json.hooks)).toEqual(events)
    for (const event of events) expect(json.hooks[event]![0]!.hooks[0]).toEqual({ type: 'command', command: `biu hook ${cliName}` })
    expect(res.err).toContain('BIU_AGENT_ID')
    expect(host.requests).toHaveLength(0)
  })

  it('defaults to claude and rejects unknown targets', async () => {
    expect(JSON.parse((await cli(['hook', 'snippet'])).out).hooks.Stop[0].hooks[0].command).toBe('biu hook claude')
    const bad = await cli(['hook', 'snippet', 'vim'])
    expect(bad.code).toBe(2)
  })
})
