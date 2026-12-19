// @vitest-environment node
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { acpUpdateFor, promptBlocksToText, toolKindFor } from './commands/acp.ts'
import { run } from './index.ts'
import { createTestIO, startMockHost, type MockHost, type MockHostOptions, type TestIO } from './test-utils/mock-host.ts'

let host: MockHost
let home: string

interface RpcSession {
  io: TestIO
  done: Promise<number>
  request(method: string, params?: Record<string, unknown>): Promise<Record<string, unknown>>
  notify(method: string, params?: Record<string, unknown>): void
  messages(): Array<Record<string, unknown>>
  updates(sessionId: string): Array<Record<string, unknown>>
  close(): Promise<number>
}

async function startAcp(options: MockHostOptions = {}): Promise<RpcSession> {
  host = await startMockHost(options)
  const io = createTestIO({ homeDir: home, env: { BIU_HOST_URL: host.url } })
  const done = run(['acp'], io)
  let nextId = 1
  const messages = () =>
    io
      .out()
      .split('\n')
      .filter(Boolean)
      .map((line) => JSON.parse(line) as Record<string, unknown>)
  const waitFor = async (id: number) => {
    const deadline = Date.now() + 5_000
    while (Date.now() < deadline) {
      const found = messages().find((msg) => msg.id === id)
      if (found) return found
      await new Promise((resolve) => setTimeout(resolve, 5))
    }
    throw new Error(`no response for request ${id}; stderr: ${io.err()}`)
  }
  return {
    io,
    done,
    request(method, params = {}) {
      const id = nextId++
      io.stdinStream.write(`${JSON.stringify({ jsonrpc: '2.0', id, method, params })}\n`)
      return waitFor(id)
    },
    notify(method, params = {}) {
      io.stdinStream.write(`${JSON.stringify({ jsonrpc: '2.0', method, params })}\n`)
    },
    messages,
    updates(sessionId) {
      return messages()
        .filter((msg) => msg.method === 'session/update' && (msg.params as { sessionId?: string }).sessionId === sessionId)
        .map((msg) => (msg.params as { update: Record<string, unknown> }).update)
    },
    close() {
      io.stdinStream.end()
      return done
    },
  }
}

beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), 'biu-cli-acp-'))
})

afterEach(async () => {
  await host?.close()
  rmSync(home, { recursive: true, force: true })
})

describe('ACP helpers', () => {
  it('flattens prompt blocks', () => {
    expect(
      promptBlocksToText([
        { type: 'text', text: 'Explain' },
        { type: 'resource_link', uri: 'file:///repo/a.ts', name: 'a.ts' },
        { type: 'resource', resource: { uri: 'file:///repo/b.ts', text: 'const b = 1' } },
        { type: 'image', data: 'xx', mimeType: 'image/png' },
      ]),
    ).toBe(
      'Explain\n\n@file:///repo/a.ts\n\n<context uri="file:///repo/b.ts">\nconst b = 1\n</context>\n\n[image omitted: BIU CLI ACP bridge does not forward images yet]',
    )
  })

  it('maps tool names to ACP tool kinds and updates', () => {
    expect(toolKindFor('db_list')).toBe('read')
    expect(toolKindFor('db_content')).toBe('edit')
    expect(toolKindFor('db_delete')).toBe('delete')
    expect(toolKindFor('run_command')).toBe('execute')
    expect(toolKindFor('web_fetch')).toBe('fetch')
    expect(acpUpdateFor({ kind: 'turn_end', reason: 'complete' })).toBeNull()
    expect(acpUpdateFor({ kind: 'text', text: 'hm', channel: 'reasoning' })).toEqual({
      sessionUpdate: 'agent_thought_chunk',
      content: { type: 'text', text: 'hm' },
    })
  })
})

describe('biu acp (JSON-RPC over stdio)', () => {
  it('initializes, creates a session and streams a prompt as session/update notifications', async () => {
    const acp = await startAcp()
    const init = await acp.request('initialize', { protocolVersion: 1, clientCapabilities: {} })
    expect(init.result).toMatchObject({
      protocolVersion: 1,
      agentCapabilities: { loadSession: true, promptCapabilities: { embeddedContext: true } },
      agentInfo: { name: 'biu', title: 'BIU CLI' },
    })

    const created = await acp.request('session/new', { cwd: '/repo/demo', mcpServers: [] })
    const sessionId = (created.result as { sessionId: string }).sessionId
    expect(sessionId).toBe('agent-new-1')
    expect(host.find('POST', '/api/agents')[0]!.body).toEqual({ title: 'ACP · demo', runtime: 'native', projectPath: '/repo/demo' })

    const prompt = await acp.request('session/prompt', { sessionId, prompt: [{ type: 'text', text: 'count pages' }] })
    expect(prompt.result).toEqual({ stopReason: 'end_turn' })
    expect(host.find('POST', `/api/agents/${sessionId}/messages`)[0]!.body).toEqual({ text: 'count pages', wait: false })

    const updates = acp.updates(sessionId)
    const kinds = updates.map((update) => update.sessionUpdate)
    expect(kinds).not.toContain('user_message_chunk')
    expect(kinds[0]).toBe('agent_thought_chunk')
    expect(updates.filter((u) => u.sessionUpdate === 'agent_message_chunk').map((u) => (u.content as { text: string }).text).join('')).toBe(
      'Let me check.Done: 3 pages.',
    )
    expect(updates.find((u) => u.sessionUpdate === 'tool_call')).toMatchObject({
      toolCallId: 'call-1',
      title: 'db_list',
      kind: 'read',
      status: 'pending',
    })
    expect(updates.filter((u) => u.sessionUpdate === 'tool_call_update')).toEqual([
      { sessionUpdate: 'tool_call_update', toolCallId: 'call-1', status: 'in_progress', rawInput: { path: '/pages' } },
      expect.objectContaining({
        sessionUpdate: 'tool_call_update',
        toolCallId: 'call-1',
        status: 'completed',
        content: [{ type: 'content', content: { type: 'text', text: '3 records\n- a\n- b' } }],
      }),
    ])
    expect(await acp.close()).toBe(0)
  })

  it('retries session/new without a project when the host rejects cwd', async () => {
    const acp = await startAcp()
    let calls = 0
    host.route('POST /api/agents', (req) => {
      calls++
      if ((req.body as { projectPath?: string }).projectPath) return { status: 400, body: { error: 'project path does not exist' } }
      return { status: 201, body: { id: 'agent-unbound' } }
    })
    const created = await acp.request('session/new', { cwd: '/not/on/host', mcpServers: [] })
    expect(created.result).toEqual({ sessionId: 'agent-unbound' })
    expect(calls).toBe(2)
    expect(acp.io.err()).toContain('project binding for /not/on/host rejected')
    await acp.close()
  })

  it('replays history on session/load', async () => {
    const acp = await startAcp()
    host.history.set('agent-old', [
      { type: 'user/message', text: 'q1' },
      { type: 'assistant/chunk', text: 'ignored chunk' },
      { type: 'tool/call', id: 't1', name: 'db_read', arguments: '{"path":"/pages/p1"}' },
      { type: 'tool/result', id: 't1', name: 'db_read', ok: false, detail: 'denied' },
      { type: 'assistant/message', text: 'a1' },
      { type: 'turn/end', reason: 'complete' },
    ])
    const loaded = await acp.request('session/load', { sessionId: 'agent-old', cwd: '/repo', mcpServers: [] })
    expect(loaded.result).toBeNull()
    expect(host.find('GET', '/api/agents/agent-old')[0]!.query.turns).toBe('all')
    expect(acp.updates('agent-old').map((update) => [update.sessionUpdate, update.status ?? (update.content as { text?: string })?.text])).toEqual([
      ['user_message_chunk', 'q1'],
      ['tool_call', 'in_progress'],
      ['tool_call_update', 'failed'],
      ['agent_message_chunk', 'a1'],
    ])
    const missing = await acp.request('session/load', { sessionId: 'nope', cwd: '/repo', mcpServers: [] })
    expect(missing.error).toMatchObject({ code: -32002 })
    await acp.close()
  })

  it('cancels a running prompt via session/cancel', async () => {
    const acp = await startAcp({
      script: (_agentId, text) => [
        { event: { type: 'user/message', text, kind: 'wake' } },
        { event: { type: 'turn/start', turn: 1 } },
        { event: { type: 'assistant/chunk', text: 'working…' } },
        { delayMs: 300 },
        { event: { type: 'turn/end', turn: 1, reason: 'complete' } },
      ],
    })
    const pending = acp.request('session/prompt', { sessionId: 'agent-old', prompt: [{ type: 'text', text: 'long task' }] })
    const deadline = Date.now() + 3_000
    while (!acp.updates('agent-old').length && Date.now() < deadline) await new Promise((resolve) => setTimeout(resolve, 5))
    acp.notify('session/cancel', { sessionId: 'agent-old' })
    const result = await pending
    expect(result.result).toEqual({ stopReason: 'cancelled' })
    expect(host.find('POST', '/api/agents/agent-old/cancel')).toHaveLength(1)
    await acp.close()
  })

  it('supports session/set_model and reports protocol errors', async () => {
    const acp = await startAcp()
    expect((await acp.request('session/set_model', { sessionId: 'agent-old', modelId: 'gpt-5' })).result).toEqual({})
    expect(host.find('PATCH', '/api/agents/agent-old/config')[0]!.body).toEqual({ model: 'gpt-5' })
    expect((await acp.request('session/fly')).error).toMatchObject({ code: -32601 })
    expect((await acp.request('session/prompt', { sessionId: 'agent-old', prompt: [] })).error).toMatchObject({ code: -32602 })
    expect((await acp.request('session/prompt', { prompt: [{ type: 'text', text: 'x' }] })).error).toMatchObject({ code: -32602 })
    acp.io.stdinStream.write('{not json\n')
    await new Promise((resolve) => setTimeout(resolve, 20))
    expect(acp.messages().find((msg) => msg.id === null)).toMatchObject({ error: { code: -32700 } })
    expect(acp.messages().every((msg) => msg.jsonrpc === '2.0')).toBe(true)
    await acp.close()
  })
})
