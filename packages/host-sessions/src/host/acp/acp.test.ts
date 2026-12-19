import assert from 'node:assert/strict'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { homedir, tmpdir } from 'node:os'
import { delimiter, join } from 'node:path'
import { afterAll, beforeAll, describe, it } from 'vitest'
import { Context } from 'cordis'
import {
  formatAcpCommandLine,
  mergeSessionConfig,
  normalizeSessionAcpConfig,
  parseAcpCommandLine,
  type SessionEvent,
  type SessionEventBody,
  type SessionRecord,
} from '@biu/types/session'
import {
  ACP_PRESETS,
  AcpAgentRunner,
  AcpSessionPool,
  AcpStdioClient,
  buildAcpConfigFromPreset,
  buildAcpProcessEnv,
  inferAcpPreset,
  listAcpPresetsWithAvailability,
  pickAcpPermissionOption,
  probeAcpAgent,
} from './index.ts'
import { AgentLoopService } from '../loop/index.ts'

/**
 * 模拟支持 ACP JSON-RPC 2.0 over stdio 的本地 CLI（贴合 Gemini CLI `--acp` 行为）：
 * - 启动前先打印一行非 JSON banner，验证客户端容错跳过；
 * - 支持 initialize / session/new / session/load / session/set_model / session/prompt / session/cancel；
 * - 在 prompt 中演示：思考流、工具调用（含 permission 请求 + diff 输出）、正文分片与 usage 回报。
 */
const MOCK_ACP_SERVER_SCRIPT = `
const readline = require('node:readline');
const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
let nextId = 100;
let seq = 0;
let currentModel = 'gemini-2.5-pro';
const pendingPerm = new Map();
let activePrompt = null;

// 非 JSON 提示行（验证客户端不会崩）
process.stdout.write('Gemini CLI ACP ready (banner)\\n');

function send(obj) {
  process.stdout.write(JSON.stringify(obj) + '\\n');
}

rl.on('line', (line) => {
  const trimmed = line.trim();
  if (!trimmed) return;
  const msg = JSON.parse(trimmed);

  // 客户端对 session/request_permission 的回复
  if (msg.id != null && !msg.method && pendingPerm.has(msg.id)) {
    const fn = pendingPerm.get(msg.id);
    pendingPerm.delete(msg.id);
    fn(msg.result);
    return;
  }

  if (msg.method === 'initialize') {
    send({
      jsonrpc: '2.0',
      id: msg.id,
      result: {
        protocolVersion: 1,
        agentInfo: { name: 'gemini-cli', title: 'Gemini CLI', version: '0.9.0-test' },
        agentCapabilities: {
          loadSession: true,
          promptCapabilities: { image: true },
        },
      },
    });
    return;
  }

  if (msg.method === 'session/new') {
    seq += 1;
    send({
      jsonrpc: '2.0',
      id: msg.id,
      result: {
        sessionId: 'gemini-sess-' + seq,
        models: {
          currentModelId: currentModel,
          availableModels: [
            { modelId: 'gemini-2.5-pro', name: 'Gemini 2.5 Pro' },
            { modelId: 'gemini-2.5-flash', name: 'Gemini 2.5 Flash' },
          ],
        },
        configOptions: [
          {
            id: 'model',
            name: 'Model',
            category: 'model',
            type: 'select',
            currentValue: 'gemini-4-neon',
            options: [
              { value: 'gemini-4-neon', name: 'Gemini Neon' },
              { value: 'gemini-helium', name: 'Gemini Helium' },
            ],
          },
          {
            id: 'thought_level',
            name: 'Thinking Level',
            category: 'thought_level',
            type: 'select',
            currentValue: 'high',
            options: [
              { value: 'low', name: 'Low' },
              { value: 'high', name: 'High' },
              { value: 'xhigh', name: 'Extra' },
            ],
          },
        ],
      },
    });
    return;
  }

  if (msg.method === 'session/set_config_option') {
    send({
      jsonrpc: '2.0',
      id: msg.id,
      result: {
        configOptions: [
          {
            id: 'model',
            name: 'Model',
            category: 'model',
            type: 'select',
            currentValue: msg.params.configId === 'model' ? msg.params.value : 'gemini-4-neon',
            options: [
              { value: 'gemini-4-neon', name: 'Gemini Neon' },
              { value: 'gemini-helium', name: 'Gemini Helium' },
            ],
          },
          {
            id: 'thought_level',
            name: 'Thinking Level',
            category: 'thought_level',
            type: 'select',
            currentValue: msg.params.configId === 'thought_level' ? msg.params.value : 'high',
            options: [
              { value: 'low', name: 'Low' },
              { value: 'high', name: 'High' },
              { value: 'xhigh', name: 'Extra' },
            ],
          },
        ],
      },
    });
    return;
  }

  if (msg.method === 'session/load') {
    send({
      jsonrpc: '2.0',
      id: msg.id,
      result: { sessionId: msg.params.sessionId },
    });
    return;
  }

  if (msg.method === 'session/set_model') {
    currentModel = msg.params.modelId;
    send({ jsonrpc: '2.0', id: msg.id, result: { modelId: currentModel } });
    return;
  }

  if (msg.method === 'session/cancel') {
    if (activePrompt) {
      clearTimeout(activePrompt.timer);
      const { id } = activePrompt;
      activePrompt = null;
      send({ jsonrpc: '2.0', id, result: { stopReason: 'cancelled' } });
    }
    return;
  }

  if (msg.method === 'session/prompt') {
    const { sessionId, prompt } = msg.params;
    const text = (prompt || []).filter((b) => b.type === 'text').map((b) => b.text).join('\\n');

    if (text.includes('__SLOW__')) {
      send({
        jsonrpc: '2.0',
        method: 'session/update',
        params: {
          sessionId,
          update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'partial...' } },
        },
      });
      const timer = setTimeout(() => {
        activePrompt = null;
        send({ jsonrpc: '2.0', id: msg.id, result: { stopReason: 'end_turn' } });
      }, 10_000);
      activePrompt = { id: msg.id, timer };
      return;
    }

    if (text.includes('__PERM__')) {
      const reqId = nextId++;
      pendingPerm.set(reqId, (res) => {
        const outcome = res && res.outcome ? res.outcome : { outcome: 'cancelled' };
        send({
          jsonrpc: '2.0',
          method: 'session/update',
          params: {
            sessionId,
            update: {
              sessionUpdate: 'tool_call',
              toolCallId: 'tc-perm',
              title: 'run_shell',
              kind: 'execute',
              status: 'in_progress',
              rawInput: { command: 'ls -la' },
            },
          },
        });
        const ok = outcome.outcome === 'selected' && outcome.optionId === 'allow-1';
        send({
          jsonrpc: '2.0',
          method: 'session/update',
          params: {
            sessionId,
            update: {
              sessionUpdate: 'tool_call_update',
              toolCallId: 'tc-perm',
              status: ok ? 'completed' : 'failed',
              content: [{ type: 'text', text: ok ? 'ran ok' : 'permission rejected' }],
            },
          },
        });
        send({
          jsonrpc: '2.0',
          method: 'session/update',
          params: {
            sessionId,
            update: {
              sessionUpdate: 'agent_message_chunk',
              content: { type: 'text', text: ok ? 'ALLOWED:' + currentModel : 'DENIED' },
            },
          },
        });
        send({ jsonrpc: '2.0', id: msg.id, result: { stopReason: 'end_turn' } });
      });
      send({
        jsonrpc: '2.0',
        id: reqId,
        method: 'session/request_permission',
        params: {
          sessionId,
          toolCall: { toolCallId: 'tc-perm', title: 'run_shell', kind: 'execute', rawInput: { command: 'ls -la' } },
          options: [
            { optionId: 'allow-1', name: 'Allow once', kind: 'allow_once' },
            { optionId: 'reject-1', name: 'Reject', kind: 'reject_once' },
          ],
        },
      });
      return;
    }

    if (text === '__AGY_USAGE__') {
      send({
        jsonrpc: '2.0',
        method: 'session/update',
        params: {
          sessionId,
          update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'PONG' } },
        },
      });
      send({
        jsonrpc: '2.0',
        method: 'session/update',
        params: {
          sessionId,
          update: {
            sessionUpdate: 'usage_update',
            used: 12143,
            size: 1048576,
            _meta: {
              antigravity: {
                turnUsage: {
                  inputTokens: 12140,
                  outputTokens: 3,
                  cachedReadTokens: 100,
                  totalTokens: 12143,
                },
              },
            },
          },
        },
      });
      send({ jsonrpc: '2.0', id: msg.id, result: { stopReason: 'end_turn' } });
      return;
    }

    // 标准流式回复：thought + tool_call(diff) + message chunks + usage
    send({
      jsonrpc: '2.0',
      method: 'session/update',
      params: {
        sessionId,
        update: { sessionUpdate: 'agent_thought_chunk', content: { type: 'text', text: 'thinking...' } },
      },
    });
    send({
      jsonrpc: '2.0',
      method: 'session/update',
      params: {
        sessionId,
        update: {
          sessionUpdate: 'tool_call',
          toolCallId: 'tc-1',
          title: 'edit_file',
          kind: 'edit',
          status: 'in_progress',
          rawInput: { path: 'src/app.ts' },
        },
      },
    });
    send({
      jsonrpc: '2.0',
      method: 'session/update',
      params: {
        sessionId,
        update: {
          sessionUpdate: 'tool_call_update',
          toolCallId: 'tc-1',
          status: 'completed',
          content: [{ type: 'diff', path: 'src/app.ts', oldText: 'a', newText: 'a\\nb' }],
        },
      },
    });
    send({
      jsonrpc: '2.0',
      method: 'session/update',
      params: {
        sessionId,
        update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'Echo[' + sessionId + ']: ' + text } },
      },
    });
    send({
      jsonrpc: '2.0',
      id: msg.id,
      result: {
        stopReason: 'end_turn',
        usage: { inputTokens: 12, outputTokens: 8, totalTokens: 20, cachedReadTokens: 4 },
      },
    });
  }
});
`

let mockDir = ''
let mockScriptPath = ''

beforeAll(async () => {
  mockDir = await mkdtemp(join(tmpdir(), 'biu-acp-test-'))
  mockScriptPath = join(mockDir, 'mock-acp-server.cjs')
  await writeFile(mockScriptPath, MOCK_ACP_SERVER_SCRIPT, 'utf8')
})

afterAll(async () => {
  if (mockDir) await rm(mockDir, { recursive: true, force: true })
})

function mockAcpConfig(extra?: { model?: string; remoteSessionId?: string }) {
  return {
    preset: 'gemini',
    command: process.execPath,
    args: [mockScriptPath],
    ...extra,
  }
}

function createFakeSessions(initialRecord: SessionRecord) {
  let record: SessionRecord = {
    ...initialRecord,
    events: [...initialRecord.events],
    config: initialRecord.config ? { ...initialRecord.config } : undefined,
  }
  const patches: unknown[] = []
  let seq = record.events.length
  const append = async (_id: string, body: SessionEventBody): Promise<SessionEvent> => {
    const ev = { ...body, seq: seq++, ts: Date.now() } as SessionEvent
    record.events.push(ev)
    return ev
  }
  return {
    get record() {
      return record
    },
    patches,
    peek: (_id: string) => record,
    get: async (_id: string) => record,
    append,
    appendBatch: async (id: string, bodies: readonly SessionEventBody[]) => {
      const out: SessionEvent[] = []
      for (const b of bodies) out.push(await append(id, b))
      return out
    },
    patchConfig: async (_id: string, patch: Record<string, unknown>) => {
      patches.push(patch)
      record = {
        ...record,
        config: mergeSessionConfig(record.config, patch as Parameters<typeof mergeSessionConfig>[1]),
      }
      return record
    },
  }
}

describe('ACP command parsing, presets & permission helpers', () => {
  it('parses and formats ACP command lines with quotes and escapes', () => {
    assert.deepEqual(parseAcpCommandLine('gemini --acp'), { command: 'gemini', args: ['--acp'] })
    assert.deepEqual(parseAcpCommandLine('npx -y "@google/gemini-cli" --acp'), {
      command: 'npx',
      args: ['-y', '@google/gemini-cli', '--acp'],
    })
    assert.equal(
      formatAcpCommandLine({ command: '/Applications/My CLI/gemini', args: ['--acp', '--model', 'gemini-2.5-pro'] }),
      '"/Applications/My CLI/gemini" --acp --model gemini-2.5-pro',
    )
    assert.deepEqual(
      normalizeSessionAcpConfig({ preset: 'gemini', command: ' gemini ', args: ['--acp', ''], model: ' gemini-2.5-pro ' }),
      { preset: 'gemini', command: 'gemini', args: ['--acp'], model: 'gemini-2.5-pro' },
    )
  })

  it('infers presets including Gemini CLI, Claude Code, Codex, Cursor and builds configs', async () => {
    assert.equal(inferAcpPreset('gemini', ['--acp']), 'gemini')
    assert.equal(inferAcpPreset('npx', ['-y', '@google/gemini-cli', '--acp']), 'gemini')
    assert.equal(inferAcpPreset('cursor-agent', ['acp']), 'cursor')
    assert.equal(inferAcpPreset('/Users/me/.local/bin/agent', ['acp']), 'cursor')
    assert.equal(inferAcpPreset('/usr/local/bin/agy', ['acp']), 'agy')
    assert.equal(inferAcpPreset('npx', ['-y', '@zed-industries/claude-code-acp']), 'claude-code')
    assert.equal(inferAcpPreset('npx', ['-y', '@zed-industries/codex-acp']), 'codex')
    assert.deepEqual(buildAcpConfigFromPreset('gemini'), {
      preset: 'gemini',
      command: 'gemini',
      args: ['--acp'],
    })
    assert.deepEqual(buildAcpConfigFromPreset('cursor'), {
      preset: 'cursor',
      command: 'cursor-agent',
      args: ['acp'],
    })
    assert.deepEqual(
      ACP_PRESETS.slice(0, 5).map((p) => p.id),
      ['gemini', 'claude-code', 'codex', 'cursor', 'agy'],
    )
    const agyPreset = ACP_PRESETS.find((p) => p.id === 'agy')
    assert.match(agyPreset?.installCommand ?? '', /antigravity\.google\/cli\/install\.sh/)
    assert.deepEqual(buildAcpConfigFromPreset('agy'), {
      preset: 'agy',
      command: 'agy',
      args: ['acp'],
    })
    const acpEnv = buildAcpProcessEnv(undefined, { PATH: '' })
    const envDirs = String(acpEnv.PATH ?? '').split(delimiter)
    assert.ok(envDirs.includes(join(homedir(), '.gemini', 'bin')))

    const presets = await listAcpPresetsWithAvailability()
    assert.equal(presets.length, ACP_PRESETS.length)
    const gemini = presets.find((p) => p.id === 'gemini')
    assert.ok(gemini)
    // 本机有 npx 时即使未全局安装 gemini，也会自动回落到 npx -y @google/gemini-cli --acp
    assert.equal(gemini.available, true)
    assert.ok(gemini.commandLine === 'gemini --acp' || gemini.commandLine === 'npx -y @google/gemini-cli --acp')
  })

  it('picks allow/reject ACP permission options accurately', () => {
    const options = [
      { optionId: 'a1', kind: 'allow_once', name: 'Allow once' },
      { optionId: 'r1', kind: 'reject_once', name: 'Reject once' },
    ]
    assert.deepEqual(pickAcpPermissionOption(options, true), { outcome: 'selected', optionId: 'a1' })
    assert.deepEqual(pickAcpPermissionOption(options, false), { outcome: 'selected', optionId: 'r1' })
    assert.deepEqual(pickAcpPermissionOption([], true), { outcome: 'cancelled' })
  })
})

describe('ACP stdio protocol client & probeAcpAgent', () => {
  it('probes a mock Gemini CLI ACP agent over stdio and reports capabilities', async () => {
    const res = await probeAcpAgent({
      command: process.execPath,
      args: [mockScriptPath],
    })
    assert.equal(res.ok, true)
    assert.equal(res.protocolVersion, 1)
    assert.equal(res.agentInfo?.name, 'gemini-cli')
    assert.equal(res.agentCapabilities?.loadSession, true)
    assert.match(res.detail, /Gemini CLI/)
  })

  it('returns actionable install hint when ACP binary is missing', async () => {
    const client = new AcpStdioClient({ command: 'biu-nonexistent-acp-cli-xyz', args: ['--acp'], env: { PATH: '' } })
    await assert.rejects(() => client.initialize({ timeoutMs: 2000 }), /未找到 ACP 命令/)
  })
})

describe('AcpAgentRunner, AcpSessionPool & AgentLoopService integration', () => {
  it('streams chunks, tool calls, diffs, usage, and reuses pooled process across turns', async () => {
    const ctx = new Context()
    const fakeSessions = createFakeSessions({
      id: 'agent-acp-1',
      version: 1,
      config: { title: 'Gemini Agent', runtime: 'acp', acp: mockAcpConfig({ model: 'gemini-2.5-flash' }) },
      events: [],
    })
    ctx.provide('sessions' as never, fakeSessions as never)

    const finishedEvents: Array<{ agentId: string; text: string }> = []
    const statusEvents: Array<{ agentId: string; status: string }> = []
    ctx.on('agent/finished', (p) => finishedEvents.push(p))
    ctx.on('agent/status', (p) => statusEvents.push({ agentId: p.agentId, status: p.status }))

    const pool = new AcpSessionPool()
    try {
      const ac1 = new AbortController()
      const runner1 = new AcpAgentRunner(ctx, pool, 'agent-acp-1', ac1.signal)
      const turn1 = await runner1.run([{ id: 'm1', kind: 'wake', text: 'hello gemini' }])

      assert.equal(turn1.text, 'Echo[gemini-sess-1]: hello gemini')
      assert.equal(turn1.steps.length, 1)
      assert.equal(turn1.steps[0]?.name, 'edit_file')
      assert.equal(pool.size(), 1)
      assert.equal(fakeSessions.record.config?.acp?.remoteSessionId, 'gemini-sess-1')

      // 验证事件流包含思考流、tool/call、tool/result、content/edits、assistant/message（含 usage）与 agent/finished
      const types = fakeSessions.record.events.map((e) => e.type)
      assert.ok(types.includes('assistant/chunk'))
      assert.ok(types.includes('tool/call'))
      assert.ok(types.includes('tool/result'))
      assert.ok(types.includes('content/edits'))
      assert.ok(types.includes('assistant/message'))
      assert.equal(finishedEvents.length, 1)
      assert.equal(finishedEvents[0]?.agentId, 'agent-acp-1')
      assert.equal(statusEvents.at(-1)?.status, 'idle')

      // 第二轮复用同一个子进程与同一个 remoteSessionId，并捕获上报的子模型列表
      const models = pool.getModels('agent-acp-1')
      assert.ok(models)
      assert.equal(models.currentModelId, 'gemini-2.5-flash')
      assert.equal(models.availableModels.length, 2)

      // 原地切换子模型不重启进程，仍沿用同一个 remoteSessionId
      const switched = await pool.setModel('agent-acp-1', 'gemini-2.5-pro')
      assert.equal(switched, true)
      assert.equal(pool.getModels('agent-acp-1')?.currentModelId, 'gemini-2.5-pro')

      const ac2 = new AbortController()
      const runner2 = new AcpAgentRunner(ctx, pool, 'agent-acp-1', ac2.signal)
      const turn2 = await runner2.run([{ id: 'm2', kind: 'wake', text: 'second turn' }])
      assert.equal(turn2.text, 'Echo[gemini-sess-1]: second turn')
      assert.equal(pool.size(), 1)
    } finally {
      pool.disposeAll()
    }
  })

  it('bridges session/request_permission through BIU approvals.requestExternal (allow & reject)', async () => {
    const ctx = new Context()
    const fakeSessions = createFakeSessions({
      id: 'agent-acp-perm',
      version: 1,
      config: { title: 'Perm Agent', runtime: 'acp', acp: mockAcpConfig({ model: 'gemini-2.5-pro' }) },
      events: [],
    })
    ctx.provide('sessions' as never, fakeSessions as never)

    let nextDecision = true
    const approvalCalls: Array<{ name: string; agentId?: string }> = []
    ctx.provide('approvals' as never, {
      requestExternal: async (req: { name: string; args: Record<string, unknown>; agentId?: string }) => {
        approvalCalls.push({ name: req.name, agentId: req.agentId })
        return nextDecision
      },
    } as never)

    const pool = new AcpSessionPool()
    try {
      const r1 = new AcpAgentRunner(ctx, pool, 'agent-acp-perm', new AbortController().signal)
      const t1 = await r1.run([{ id: 'p1', kind: 'wake', text: '__PERM__' }])
      assert.equal(t1.text, 'ALLOWED:gemini-2.5-pro')
      assert.deepEqual(approvalCalls[0], { name: 'acp:run_shell', agentId: 'agent-acp-perm' })

      nextDecision = false
      const r2 = new AcpAgentRunner(ctx, pool, 'agent-acp-perm', new AbortController().signal)
      const t2 = await r2.run([{ id: 'p2', kind: 'wake', text: '__PERM__' }])
      assert.equal(t2.text, 'DENIED')
    } finally {
      pool.disposeAll()
    }
  })

  it('cancels an in-flight ACP prompt cleanly when AbortSignal fires', async () => {
    const ctx = new Context()
    const fakeSessions = createFakeSessions({
      id: 'agent-acp-cancel',
      version: 1,
      config: { title: 'Cancel Agent', runtime: 'acp', acp: mockAcpConfig() },
      events: [],
    })
    ctx.provide('sessions' as never, fakeSessions as never)

    const pool = new AcpSessionPool()
    try {
      const ac = new AbortController()
      const runner = new AcpAgentRunner(ctx, pool, 'agent-acp-cancel', ac.signal)
      setTimeout(() => ac.abort(), 120)
      await assert.rejects(() => runner.run([{ id: 'c1', kind: 'wake', text: '__SLOW__' }]), /cancelled/)
      const turnEnd = fakeSessions.record.events.findLast((e) => e.type === 'turn/end')
      assert.equal(turnEnd?.type === 'turn/end' ? turnEnd.reason : '', 'cancelled')
    } finally {
      pool.disposeAll()
    }
  })

  it('dispatches to AcpAgentRunner via AgentLoopService even when sessions.peek cache is cold', async () => {
    const ctx = new Context()
    const fakeSessions = createFakeSessions({
      id: 'agent-acp-cold',
      version: 1,
      config: { title: 'Cold Cache Agent', runtime: 'acp', acp: mockAcpConfig() },
      events: [],
    })
    // 模拟会话刚从内存缓存淘汰（peek 返回 undefined，只能通过异步 get 读取配置）
    const coldSessions = {
      ...fakeSessions,
      peek: () => undefined,
    }
    ctx.provide('sessions' as never, coldSessions as never)

    const loopService = new AgentLoopService(ctx)
    try {
      const runner = loopService.create({ provider: 'deepseek', model: 'deepseek-chat', apiKey: '' }, 'agent-acp-cold', new AbortController().signal)
      const turn = await runner.run([{ id: 'cold-1', kind: 'wake', text: 'after eviction' }])
      assert.equal(turn.text, 'Echo[gemini-sess-1]: after eviction')
    } finally {
      loopService.disposeAcpSession('agent-acp-cold')
    }
  })

  it('extracts Antigravity _meta.antigravity.turnUsage from usage_update events', async () => {
    const ctx = new Context()
    const fakeSessions = createFakeSessions({
      id: 'agent-acp-agy-usage',
      version: 1,
      config: { title: 'Antigravity Agent', runtime: 'acp', acp: mockAcpConfig() },
      events: [],
    })
    ctx.provide('sessions' as never, fakeSessions as never)

    const pool = new AcpSessionPool()
    try {
      const runner = new AcpAgentRunner(ctx, pool, 'agent-acp-agy-usage', new AbortController().signal)
      const turn = await runner.run([{ id: 'u1', kind: 'wake', text: '__AGY_USAGE__' }])
      assert.equal(turn.text, 'PONG')
      const assistant = fakeSessions.record.events.findLast((e) => e.type === 'assistant/message')
      assert.deepEqual(assistant?.type === 'assistant/message' ? assistant.usage : null, {
        inputTokens: 12140,
        outputTokens: 3,
        totalTokens: 12143,
        cacheReadTokens: 100,
      })
    } finally {
      pool.disposeAll()
    }
  })

  it('shares cached model catalog across agents and probes models via probeModels()', async () => {
    const pool = new AcpSessionPool()
    try {
      const probed = await pool.probeModels(mockAcpConfig({ model: 'gemini-2.5-pro' }))
      assert.ok(probed)
      assert.equal(probed.currentModelId, 'gemini-2.5-pro')
      assert.equal(probed.availableModels.length, 2)
      assert.equal(probed.configOptions?.length, 2)
      assert.equal(probed.configOptions?.[0]?.options[1]?.value, 'gemini-helium')

      // 第二个尚未拉起子进程的 agent 也能直接从共享缓存读到同一 CLI 的可选子模型与 configOptions
      const shared = pool.getModels('agent-never-started', {
        ...mockAcpConfig({ model: 'gemini-2.5-flash' }),
        configOptions: { model: 'gemini-helium', thought_level: 'xhigh' },
      })
      assert.ok(shared)
      assert.equal(shared.currentModelId, 'gemini-2.5-flash')
      assert.equal(shared.availableModels.length, 2)
      assert.equal(shared.configOptions?.[0]?.currentValue, 'gemini-helium')
      assert.equal(shared.configOptions?.[1]?.currentValue, 'xhigh')

      // 原地更新 configOptions（不重启进程）
      await pool.acquire('agent-opt-live', mockAcpConfig(), process.cwd())
      const ok = await pool.setConfigOption('agent-opt-live', 'thought_level', 'xhigh')
      assert.equal(ok, true)
      assert.equal(pool.getModels('agent-opt-live')?.configOptions?.[1]?.currentValue, 'xhigh')
    } finally {
      pool.disposeAll()
    }
  })
})
