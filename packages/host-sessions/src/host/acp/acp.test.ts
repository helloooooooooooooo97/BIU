import assert from 'node:assert/strict'
import { chmod, mkdtemp, readFile, rm, unlink, writeFile } from 'node:fs/promises'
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
import { resetAcpPresetsCache } from './presets.ts'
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

  it('caches listAcpPresetsWithAvailability per PATH and resets via resetAcpPresetsCache()', async () => {
    const binDir = await mkdtemp(join(tmpdir(), 'biu-acp-bin-'))
    const agyBin = join(binDir, 'agy')
    try {
      await writeFile(agyBin, '#!/bin/sh\nexit 0\n', 'utf8')
      await chmod(agyBin, 0o755)
      resetAcpPresetsCache()

      const first = await listAcpPresetsWithAvailability({ PATH: binDir })
      const firstAgy = first.find((p) => p.id === 'agy')
      assert.equal(firstAgy?.installedNative, true)
      assert.equal(firstAgy?.resolvedPath, agyBin)

      // 篡改返回数组不应污染缓存，删除可执行文件后 TTL 内仍命中缓存
      firstAgy!.args.push('--mutated')
      await unlink(agyBin)

      const second = await listAcpPresetsWithAvailability({ PATH: binDir })
      const secondAgy = second.find((p) => p.id === 'agy')
      assert.equal(secondAgy?.installedNative, true)
      assert.equal(secondAgy?.resolvedPath, agyBin)
      assert.deepEqual(secondAgy?.args, ['acp'])

      // 重置缓存后重新扫描 PATH，不再命中已删除的临时 binDir 路径
      resetAcpPresetsCache()
      const third = await listAcpPresetsWithAvailability({ PATH: binDir })
      const thirdAgy = third.find((p) => p.id === 'agy')
      assert.notEqual(thirdAgy?.resolvedPath, agyBin)
    } finally {
      resetAcpPresetsCache()
      await rm(binDir, { recursive: true, force: true })
    }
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
      const turn1End = fakeSessions.record.events.findLast((e) => e.type === 'turn/end')
      assert.equal(turn1End?.type === 'turn/end' ? turn1End.reason : '', 'complete')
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

    const prevBiuHome = process.env.BIU_HOME
    process.env.BIU_HOME = mockDir
    const loopService = new AgentLoopService(ctx)
    try {
      const runner = loopService.create({ provider: 'deepseek', model: 'deepseek-chat', apiKey: '' }, 'agent-acp-cold', new AbortController().signal)
      const turn = await runner.run([{ id: 'cold-1', kind: 'wake', text: 'after eviction' }])
      assert.equal(turn.text, 'Echo[gemini-sess-1]: after eviction')
    } finally {
      loopService.disposeAcpSession('agent-acp-cold')
      if (prevBiuHome === undefined) delete process.env.BIU_HOME
      else process.env.BIU_HOME = prevBiuHome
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

  it('negative-caches failing probeModels() calls and resets via resetNegativeCache()', async () => {
    const failScript = join(mockDir, 'fail-probe.cjs')
    const countFile = join(mockDir, 'fail-probe-count.txt')
    await writeFile(
      failScript,
      `
const fs = require('node:fs');
const file = ${JSON.stringify(countFile)};
const prev = fs.existsSync(file) ? Number(fs.readFileSync(file, 'utf8')) || 0 : 0;
fs.writeFileSync(file, String(prev + 1), 'utf8');
process.exit(1);
`,
      'utf8',
    )
    const pool = new AcpSessionPool({ negativeCacheTtlMs: 60_000 })
    const acp = { preset: 'cursor', command: process.execPath, args: [failScript] }
    try {
      assert.equal(await pool.probeModels(acp), null)
      assert.equal(await pool.probeModels(acp), null)
      assert.equal(Number(await readFile(countFile, 'utf8')), 1)

      pool.resetNegativeCache()
      assert.equal(await pool.probeModels(acp), null)
      assert.equal(Number(await readFile(countFile, 'utf8')), 2)
    } finally {
      pool.disposeAll()
    }
  })

  it('persists model catalogs to disk safely across restarts, ignores corrupt files, and enforces TTL', async () => {
    const cacheFile = join(mockDir, 'acp-model-catalogs-test.json')
    const secretVal = 'super-secret-env-value-do-not-persist'
    const acp = {
      ...mockAcpConfig({ model: 'gemini-2.5-pro' }),
      env: { TEST_SECRET_TOKEN: secretVal },
    }
    const pool1 = new AcpSessionPool({ cacheFilePath: cacheFile, diskCacheTtlMs: 60_000 })
    try {
      const probed = await pool1.probeModels(acp)
      assert.ok(probed)
      await pool1.flushModelCatalogCache()
    } finally {
      pool1.disposeAll()
    }

    const rawDisk = await readFile(cacheFile, 'utf8')
    assert.ok(!rawDisk.includes(secretVal), 'disk cache must not persist raw env secret values')

    // 新 pool 实例（模拟重启后）首次同步 getModels 即可命中磁盘缓存
    const pool2 = new AcpSessionPool({ cacheFilePath: cacheFile, diskCacheTtlMs: 60_000 })
    try {
      const hydrated = pool2.getModels('after-restart-agent', acp)
      assert.ok(hydrated)
      assert.equal(hydrated.availableModels.length, 2)
      assert.equal(hydrated.configOptions?.length, 2)
    } finally {
      pool2.disposeAll()
    }

    // 过期的磁盘缓存条目不会命中
    await new Promise((r) => setTimeout(r, 15))
    const expiredPool = new AcpSessionPool({ cacheFilePath: cacheFile, diskCacheTtlMs: 1 })
    try {
      assert.equal(expiredPool.getModels('after-restart-agent', acp), undefined)
    } finally {
      expiredPool.disposeAll()
    }

    // 损坏的磁盘缓存静默忽略
    await writeFile(cacheFile, '{not valid json', 'utf8')
    const corruptPool = new AcpSessionPool({ cacheFilePath: cacheFile })
    try {
      assert.equal(corruptPool.getModels('after-restart-agent', acp), undefined)
    } finally {
      corruptPool.disposeAll()
    }
  })

  it('queues concurrent setConfigOption updates in FIFO order and awaits them in acquire()', async () => {
    const pool = new AcpSessionPool()
    try {
      const baseAcp = { ...mockAcpConfig(), configOptions: { model: 'gemini-4-neon', thought_level: 'high' } }
      const entry1 = await pool.acquire('agent-fifo', baseAcp, mockDir)

      // 连续发出两次热更新（不等待第一次结束），随后立刻 acquire 新配置
      const p1 = pool.setConfigOption('agent-fifo', 'model', 'gemini-4-helium')
      const p2 = pool.setConfigOption('agent-fifo', 'thought_level', 'xhigh')
      const targetAcp = { ...mockAcpConfig(), configOptions: { model: 'gemini-4-helium', thought_level: 'xhigh' } }
      const entry2 = await pool.acquire('agent-fifo', targetAcp, mockDir)
      const [ok1, ok2] = await Promise.all([p1, p2])

      assert.equal(ok1, true)
      assert.equal(ok2, true)
      // 复用同一个活跃子进程与远端会话，不因竞态重启
      assert.equal(entry2, entry1)
      assert.equal(entry2.acp.configOptions?.model, 'gemini-4-helium')
      assert.equal(entry2.acp.configOptions?.thought_level, 'xhigh')
    } finally {
      pool.disposeAll()
    }
  })
})
