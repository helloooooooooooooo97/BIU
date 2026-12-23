import assert from 'node:assert/strict'
import { chmod, mkdir, mkdtemp, readFile, rm, unlink, writeFile } from 'node:fs/promises'
import { homedir, tmpdir } from 'node:os'
import { delimiter, join } from 'node:path'
import { afterAll, beforeAll, describe, it } from 'vitest'
import { Context } from 'cordis'
import { runWithAccount, runWithRequestWorkspace } from '@biu/host-runtime/data-paths'
import {
  buildResetAcpRemoteSessionPatch,
  formatAcpCommandLine,
  mergeSessionConfig,
  normalizeSessionAcpConfig,
  parseAcpCommandLine,
  type SessionEvent,
  type SessionEventBody,
  type SessionRecord,
} from '@biu/types/session'
import {
  ACP_CLI_TOKEN_TTL_MS,
  ACP_PRESETS,
  ACP_SCRUBBED_BIU_ENV_KEYS,
  AcpAgentRunner,
  AcpSessionPool,
  AcpStdioClient,
  DEFAULT_ACP_IDLE_TTL_EPHEMERAL_MS,
  DEFAULT_ACP_IDLE_TTL_LOADABLE_MS,
  DEFAULT_LOAD_SESSION_TIMEOUT_MS,
  MAX_IDLE_TOKEN_AGE_MS,
  PRESET_AVAILABILITY_CACHE_TTL_MS,
  buildAcpConfigFromPreset,
  buildAcpHandoffPrefix,
  buildAcpProcessEnv,
  buildTerminalAgentHandoff,
  detectAcpPresetAuth,
  findAcpRemoteSessionForCli,
  inferAcpPreset,
  listAcpPresetsWithAvailability,
  pickAcpPermissionOption,
  probeAcpAgent,
  resolveAcpBinaryPath,
  resolveAcpBiuMcpMode,
  resolveAcpMaxLiveProcesses,
  resolveAcpPresetStatus,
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
const fs = require('node:fs');
const { spawn } = require('node:child_process');
const readline = require('node:readline');
const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
let nextId = 100;
let seq = 0;
let currentModel = 'gemini-2.5-pro';
const pendingPerm = new Map();
let activePrompt = null;
const logFile = process.env.MOCK_ACP_LOG_FILE || '';
const httpMcpCap = process.env.MOCK_ACP_HTTP_MCP_CAP;
const loadSessionCap = process.env.MOCK_ACP_LOAD_SESSION_CAP;
const rejectHttpMcp = process.env.MOCK_ACP_REJECT_HTTP_MCP === '1';

if (process.env.MOCK_ACP_GRANDCHILD_PID_FILE) {
  const grandchild = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { stdio: 'ignore' });
  fs.writeFileSync(process.env.MOCK_ACP_GRANDCHILD_PID_FILE, String(grandchild.pid), 'utf8');
}

function recordCall(entry) {
  if (!logFile) return;
  fs.appendFileSync(logFile, JSON.stringify({ pid: process.pid, ts: Date.now(), ...entry }) + '\\n', 'utf8');
}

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
    const agentCapabilities = {
      loadSession: loadSessionCap !== 'false',
      promptCapabilities: { image: true },
    };
    if (httpMcpCap === 'false') {
      agentCapabilities.mcpCapabilities = { http: false };
    } else if (httpMcpCap === 'true') {
      agentCapabilities.mcpCapabilities = { http: true };
    }
    send({
      jsonrpc: '2.0',
      id: msg.id,
      result: {
        protocolVersion: 1,
        agentInfo: { name: 'gemini-cli', title: 'Gemini CLI', version: '0.9.0-test' },
        agentCapabilities,
      },
    });
    return;
  }

  if (msg.method === 'session/new') {
    recordCall({
      method: 'session/new',
      params: msg.params,
      ...(process.env.MOCK_ACP_LOG_ENV === '1'
        ? {
            biuEnv: {
              BIU_HOST_URL: process.env.BIU_HOST_URL ?? null,
              BIU_TOKEN: process.env.BIU_TOKEN ?? null,
              BIU_WORKSPACE_ID: process.env.BIU_WORKSPACE_ID ?? null,
              BIU_AGENT_ID: process.env.BIU_AGENT_ID ?? null,
              BIU_CLI_PROFILE: process.env.BIU_CLI_PROFILE ?? null,
            },
          }
        : {}),
      ...(process.env.MOCK_ACP_LOG_RUNTIME_ENV === '1'
        ? {
            runtimeEnv: {
              UV_THREADPOOL_SIZE: process.env.UV_THREADPOOL_SIZE ?? null,
              NODE_OPTIONS: process.env.NODE_OPTIONS ?? null,
              VITEST_MAX_WORKERS: process.env.VITEST_MAX_WORKERS ?? null,
            },
          }
        : {}),
    });
    if (rejectHttpMcp && Array.isArray(msg.params?.mcpServers) && msg.params.mcpServers.length > 0) {
      send({
        jsonrpc: '2.0',
        id: msg.id,
        error: { code: -32602, message: 'HTTP MCP servers not supported' },
      });
      return;
    }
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
    recordCall({ method: 'session/load', params: msg.params });
    if (rejectHttpMcp && Array.isArray(msg.params?.mcpServers) && msg.params.mcpServers.length > 0) {
      send({
        jsonrpc: '2.0',
        id: msg.id,
        error: { code: -32602, message: 'HTTP MCP servers not supported on loadSession' },
      });
      return;
    }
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
    recordCall({ method: 'session/cancel', sessionId: msg.params?.sessionId });
    if (activePrompt) {
      if (activePrompt.mode === 'hang-cancel') {
        recordCall({ method: 'cancel_ignored', id: activePrompt.id });
        return;
      }
      if (activePrompt.mode === 'async-cancel') {
        const cancelSessionId = msg.params?.sessionId;
        // 模拟真实 ACP CLI 异步处理 session/cancel：先漏出一条晚到的 chunk，再按 sessionId 取消当前活跃回合
        setTimeout(() => {
          send({
            jsonrpc: '2.0',
            method: 'session/update',
            params: {
              sessionId: cancelSessionId,
              update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'LATE_STALE_CHUNK' } },
            },
          });
        }, 40);
        setTimeout(() => {
          if (activePrompt && activePrompt.sessionId === cancelSessionId) {
            clearTimeout(activePrompt.timer);
            const { id } = activePrompt;
            activePrompt = null;
            recordCall({ method: 'cancel_settled', id, sessionId: cancelSessionId });
            send({ jsonrpc: '2.0', id, result: { stopReason: 'cancelled' } });
          }
        }, 120);
        return;
      }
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
    recordCall({ method: 'session/prompt', id: msg.id, sessionId, text, overlapped: Boolean(activePrompt) });

    if (text.includes('__RETURN_CANCELLED__')) {
      send({ jsonrpc: '2.0', id: msg.id, result: { stopReason: 'cancelled' } });
      return;
    }

    if (text.includes('__ASYNC_CANCEL__') || text.includes('__HANG_CANCEL__')) {
      const mode = text.includes('__HANG_CANCEL__') ? 'hang-cancel' : 'async-cancel';
      send({
        jsonrpc: '2.0',
        method: 'session/update',
        params: {
          sessionId,
          update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'partial...' } },
        },
      });
      const timer = setTimeout(() => {
        if (activePrompt && activePrompt.id === msg.id) activePrompt = null;
        send({ jsonrpc: '2.0', id: msg.id, result: { stopReason: 'end_turn' } });
      }, 10_000);
      activePrompt = { id: msg.id, sessionId, timer, mode };
      return;
    }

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
        if (activePrompt && activePrompt.id === msg.id) activePrompt = null;
        send({ jsonrpc: '2.0', id: msg.id, result: { stopReason: 'end_turn' } });
      }, 10_000);
      activePrompt = { id: msg.id, sessionId, timer, mode: 'sync' };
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

function mockAcpConfig(extra?: { model?: string; remoteSessionId?: string; env?: Record<string, string> }) {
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

  it('detects three-state preset status (not_installed / unauthenticated / ready) safely without leaking secrets', async () => {
    const tempRoot = await mkdtemp(join(tmpdir(), 'biu-acp-auth-'))
    const binDir = join(tempRoot, 'bin')
    const homeDir = join(tempRoot, 'home')
    const xdgData = join(homeDir, '.local', 'share')
    const fakeSecret = 'sk-super-secret-do-not-leak-98765'
    try {
      await mkdir(binDir, { recursive: true })
      await mkdir(join(homeDir, '.gemini'), { recursive: true })
      await mkdir(join(homeDir, '.claude'), { recursive: true })
      await mkdir(join(homeDir, '.codex'), { recursive: true })
      await mkdir(join(homeDir, '.cursor'), { recursive: true })
      await mkdir(join(xdgData, 'opencode'), { recursive: true })

      // Install gemini, claude, codex, cursor-agent, agy (leave opencode missing)
      for (const bin of ['gemini', 'claude', 'codex', 'cursor-agent', 'agy']) {
        const binPath = join(binDir, bin)
        await writeFile(binPath, '#!/bin/sh\nexit 0\n', 'utf8')
        await chmod(binPath, 0o755)
      }

      // Gemini: explicitly set to gemini-api-key with no env key, active=null -> unauthenticated
      await writeFile(
        join(homeDir, '.gemini', 'settings.json'),
        JSON.stringify({ security: { auth: { selectedType: 'gemini-api-key' } } }),
      )
      await writeFile(
        join(homeDir, '.gemini', 'google_accounts.json'),
        JSON.stringify({ active: null, old: ['old@example.com'] }),
      )

      // Claude: empty token in settings.json; fallback CLI returns loggedIn=false
      await writeFile(
        join(homeDir, '.claude', 'settings.json'),
        JSON.stringify({ env: { ANTHROPIC_AUTH_TOKEN: '' } }),
      )

      // Codex: valid auth.json tokens -> ready
      await writeFile(
        join(homeDir, '.codex', 'auth.json'),
        JSON.stringify({ auth_mode: 'chatgpt', tokens: { access_token: fakeSecret } }),
      )

      // Cursor: darwin keychain returns not_found -> unauthenticated even with stale cli-config authInfo
      await writeFile(
        join(homeDir, '.cursor', 'cli-config.json'),
        JSON.stringify({ authInfo: { email: 'stale@example.com', authId: 'id-1' } }),
      )

      const runCalls: Array<{ cmd: string; args: readonly string[] }> = []
      const list = await listAcpPresetsWithAvailability(
        { PATH: binDir, HOME: homeDir, XDG_DATA_HOME: xdgData },
        {
          authProbeDeps: {
            platform: 'darwin',
            checkKeychain: async (service, account) => {
              // agy uses ('gemini', 'antigravity') -> found
              if (service === 'gemini' && account === 'antigravity') return 'found'
              // gemini-cli-oauth and cursor-access-token -> not_found
              return 'not_found'
            },
            runCommand: async (cmd, args) => {
              runCalls.push({ cmd, args })
              if (args.join(' ') === 'auth status') {
                return { code: 0, stdout: JSON.stringify({ loggedIn: false }) }
              }
              return null
            },
          },
        },
      )

      const byId = new Map(list.map((p) => [p.id, p]))
      assert.equal(byId.get('gemini')?.status, 'unauthenticated')
      assert.equal(byId.get('gemini')?.installed, true)
      assert.equal(byId.get('gemini')?.authenticated, false)

      assert.equal(byId.get('claude-code')?.status, 'unauthenticated')
      assert.equal(byId.get('claude-code')?.authStatus, 'unauthenticated')

      assert.equal(byId.get('codex')?.status, 'ready')
      assert.equal(byId.get('codex')?.authenticated, true)

      assert.equal(byId.get('cursor')?.status, 'unauthenticated')
      assert.equal(byId.get('agy')?.status, 'ready')
      assert.equal(byId.get('opencode')?.status, 'not_installed')
      assert.equal(byId.get('opencode')?.installed, false)
      assert.equal(byId.get('opencode')?.authenticated, false)

      // Never invokes `agy login --status`
      assert.equal(
        runCalls.some((c) => c.args.includes('--status')),
        false,
      )
      // Zero secret leakage in serialized preset list
      assert.equal(JSON.stringify(list).includes(fakeSecret), false)

      // Now verify positive auth paths for each preset + fault tolerance + unknown preset
      const geminiEnvAuth = await detectAcpPresetAuth('gemini', {
        env: { HOME: homeDir, GEMINI_API_KEY: fakeSecret },
        deps: { platform: 'linux' },
      })
      assert.equal(geminiEnvAuth.authenticated, true)
      assert.equal(JSON.stringify(geminiEnvAuth).includes(fakeSecret), false)

      await writeFile(join(homeDir, '.gemini', 'settings.json'), JSON.stringify({}))
      await writeFile(join(homeDir, '.gemini', 'google_accounts.json'), JSON.stringify({ active: 'user@example.com' }))
      const geminiOauth = await detectAcpPresetAuth('gemini', {
        env: { HOME: homeDir },
        deps: { platform: 'darwin', checkKeychain: async () => 'not_found' },
      })
      assert.equal(geminiOauth.authenticated, true)

      const claudeCliReady = await detectAcpPresetAuth('claude-code', {
        env: { HOME: homeDir },
        nativePath: join(binDir, 'claude'),
        deps: {
          platform: 'darwin',
          checkKeychain: async () => 'not_found',
          runCommand: async () => ({ code: 0, stdout: JSON.stringify({ loggedIn: true }) }),
        },
      })
      assert.equal(claudeCliReady.authenticated, true)

      const claudeSettingsReady = await detectAcpPresetAuth('claude-code', {
        env: { HOME: homeDir },
        deps: { platform: 'linux' },
      })
      assert.equal(claudeSettingsReady.authenticated, false)
      await writeFile(
        join(homeDir, '.claude', 'settings.json'),
        JSON.stringify({ env: { ANTHROPIC_AUTH_TOKEN: fakeSecret } }),
      )
      const claudeSettingsToken = await detectAcpPresetAuth('claude-code', {
        env: { HOME: homeDir },
        deps: { platform: 'linux' },
      })
      assert.equal(claudeSettingsToken.authenticated, true)
      assert.equal(JSON.stringify(claudeSettingsToken).includes(fakeSecret), false)

      // Cursor fallback when keychain returns unknown on darwin or on linux
      const cursorLinux = await detectAcpPresetAuth('cursor', {
        env: { HOME: homeDir },
        deps: { platform: 'linux' },
      })
      assert.equal(cursorLinux.authenticated, true)

      // OpenCode auth.json detection
      const openCodeMissing = await detectAcpPresetAuth('opencode', {
        env: { HOME: homeDir, XDG_DATA_HOME: xdgData },
        deps: { platform: 'linux' },
      })
      assert.equal(openCodeMissing.authenticated, false)
      await writeFile(
        join(xdgData, 'opencode', 'auth.json'),
        JSON.stringify({ openai: { type: 'api', key: fakeSecret } }),
      )
      const openCodeReady = await detectAcpPresetAuth('opencode', {
        env: { HOME: homeDir, XDG_DATA_HOME: xdgData },
        deps: { platform: 'linux' },
      })
      assert.equal(openCodeReady.authenticated, true)
      assert.equal(JSON.stringify(openCodeReady).includes(fakeSecret), false)

      // Unknown preset is conservatively treated as ready when installed
      const unknown = await detectAcpPresetAuth('custom-unknown-cli', {
        env: { HOME: homeDir },
        deps: { platform: 'linux' },
      })
      assert.equal(unknown.authenticated, true)
      assert.equal(unknown.reason, 'unknown_preset')
      assert.equal(resolveAcpPresetStatus(false, true), 'not_installed')
      assert.equal(resolveAcpPresetStatus(true, false), 'unauthenticated')
      assert.equal(resolveAcpPresetStatus(true, true), 'ready')

      // Fault tolerance: throwing keychain / rejecting runCommand never throw from listAcpPresetsWithAvailability
      const resilient = await listAcpPresetsWithAvailability(
        { PATH: binDir, HOME: homeDir, XDG_DATA_HOME: xdgData },
        {
          authProbeDeps: {
            platform: 'darwin',
            checkKeychain: async () => {
              throw new Error('keychain unavailable')
            },
            runCommand: async () => {
              throw new Error('timeout')
            },
          },
        },
      )
      assert.equal(resilient.length, ACP_PRESETS.length)
      assert.equal(resilient.find((p) => p.id === 'agy')?.status, 'unauthenticated')
    } finally {
      await rm(tempRoot, { recursive: true, force: true })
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

    const { AgentStateService } = await import('../state/index.ts')
    new AgentStateService(ctx)
    const finishedEvents: Array<{ agentId: string; text: string }> = []
    const stateEvents: Array<{ agentId: string; state: string }> = []
    ctx.on('agent/finished', (p) => finishedEvents.push(p))
    ctx.on('agent/state', (p) => stateEvents.push({ agentId: p.agentId, state: p.state }))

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
      assert.equal(stateEvents.at(-1)?.state, 'idle')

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

  it('waits for async/delayed session/cancel to settle before reusing the session for Turn 2 and filters late session/update chunks', async () => {
    const asyncLog = join(mockDir, 'acp-async-cancel.jsonl')
    const ctx = new Context()
    const fakeSessions = createFakeSessions({
      id: 'agent-acp-async-cancel',
      version: 1,
      config: {
        title: 'Async Cancel Agent',
        runtime: 'acp',
        acp: mockAcpConfig({ env: { MOCK_ACP_LOG_FILE: asyncLog } }),
      },
      events: [],
    })
    ctx.provide('sessions' as never, fakeSessions as never)

    const finishedEvents: Array<{ agentId: string; text: string }> = []
    ctx.on('agent/finished', (p) => finishedEvents.push(p))

    const pool = new AcpSessionPool({ cancelSettleTimeoutMs: 2_000 })
    try {
      // Turn 1: async/delayed cancel (120ms) + late stale chunk (40ms)
      const ac1 = new AbortController()
      const runner1 = new AcpAgentRunner(ctx, pool, 'agent-acp-async-cancel', ac1.signal)
      const p1 = runner1.run([{ id: 'ac1', kind: 'wake', text: '__ASYNC_CANCEL__' }])

      // 等 Turn 1 收到首批 partial chunk 后再触发中断（模拟排队消息按回车立即打断）
      for (let i = 0; i < 100; i += 1) {
        if (fakeSessions.record.events.some((e) => e.type === 'assistant/chunk' && e.text.includes('partial...'))) break
        await new Promise((r) => setTimeout(r, 15))
      }
      ac1.abort()
      await assert.rejects(() => p1, /cancelled/)

      // 紧接着跑 Turn 2：必须复用同一活进程与 remoteSessionId，且不被 Turn 1 的延迟 cancel 误杀
      const ac2 = new AbortController()
      const runner2 = new AcpAgentRunner(ctx, pool, 'agent-acp-async-cancel', ac2.signal)
      const turn2 = await runner2.run([{ id: 'ac2', kind: 'wake', text: 'follow-up turn 2' }])

      assert.equal(turn2.text, 'Echo[gemini-sess-1]: follow-up turn 2')
      assert.equal(pool.size(), 1)
      assert.equal(finishedEvents.length, 1, 'cancelled Turn 1 must not emit agent/finished')
      assert.equal(finishedEvents[0]?.text, 'Echo[gemini-sess-1]: follow-up turn 2')

      // 晚到的 LATE_STALE_CHUNK 必须被回合令牌过滤，既不能落进 Turn 1，也不能漏进 Turn 2
      const allText = fakeSessions.record.events
        .filter((e) => e.type === 'assistant/chunk' || e.type === 'assistant/message')
        .map((e) => e.text)
        .join('\n')
      assert.ok(!allText.includes('LATE_STALE_CHUNK'), `stale chunk leaked into session events: ${allText}`)

      // 协议层校验：Turn 2 的 session/prompt 严格发生在 Turn 1 cancel_settled 之后，且无重叠、同 PID 复用
      const calls = await readMockAcpLog(asyncLog)
      const settleIdx = calls.findIndex((c) => c.method === 'cancel_settled')
      const promptCalls = calls.filter((c) => c.method === 'session/prompt')
      const prompt2Idx = calls.findLastIndex((c) => c.method === 'session/prompt')
      assert.equal(promptCalls.length, 2)
      assert.ok(settleIdx >= 0 && prompt2Idx > settleIdx, 'Turn 2 prompt must be sent strictly after Turn 1 cancel settles')
      assert.equal((promptCalls[1] as { overlapped?: boolean }).overlapped, false)
      assert.equal((promptCalls[0] as { pid?: number }).pid, (promptCalls[1] as { pid?: number }).pid)
    } finally {
      pool.disposeAll()
    }
  })

  it('disposes and rebuilds the ACP process when remote ignores session/cancel beyond cancelSettleTimeoutMs', async () => {
    const hangLog = join(mockDir, 'acp-hang-cancel.jsonl')
    const ctx = new Context()
    const fakeSessions = createFakeSessions({
      id: 'agent-acp-hang-cancel',
      version: 1,
      config: {
        title: 'Hang Cancel Agent',
        runtime: 'acp',
        acp: mockAcpConfig({ env: { MOCK_ACP_LOG_FILE: hangLog } }),
      },
      events: [],
    })
    ctx.provide('sessions' as never, fakeSessions as never)

    const pool = new AcpSessionPool({ cancelSettleTimeoutMs: 180 })
    try {
      const ac1 = new AbortController()
      const runner1 = new AcpAgentRunner(ctx, pool, 'agent-acp-hang-cancel', ac1.signal)
      const p1 = runner1.run([{ id: 'hc1', kind: 'wake', text: '__HANG_CANCEL__' }])

      for (let i = 0; i < 100; i += 1) {
        if (fakeSessions.record.events.some((e) => e.type === 'assistant/chunk' && e.text.includes('partial...'))) break
        await new Promise((r) => setTimeout(r, 15))
      }
      ac1.abort()
      await assert.rejects(() => p1, /cancelled/)
      assert.equal(pool.get('agent-acp-hang-cancel'), undefined, 'timed-out ACP entry must be disposed from pool')

      // Turn 2 自动拉起全新 ACP 进程，不再受卡死的 Turn 1 影响
      const ac2 = new AbortController()
      const runner2 = new AcpAgentRunner(ctx, pool, 'agent-acp-hang-cancel', ac2.signal)
      const turn2 = await runner2.run([{ id: 'hc2', kind: 'wake', text: 'after-timeout-turn-2' }])
      assert.match(turn2.text, /after-timeout-turn-2/)

      const calls = await readMockAcpLog(hangLog)
      const promptCalls = calls.filter((c) => c.method === 'session/prompt')
      assert.equal(promptCalls.length, 2)
      assert.notEqual(
        (promptCalls[0] as { pid?: number }).pid,
        (promptCalls[1] as { pid?: number }).pid,
        'Turn 2 must run on a newly spawned ACP process after cancel timeout dispose',
      )
    } finally {
      pool.disposeAll()
    }
  })

  it('handles remote stopReason="cancelled" consistently without writing empty reply or emitting agent/finished', async () => {
    const ctx = new Context()
    const fakeSessions = createFakeSessions({
      id: 'agent-acp-stop-cancelled',
      version: 1,
      config: {
        title: 'Remote Cancel Agent',
        runtime: 'acp',
        acp: mockAcpConfig(),
      },
      events: [],
    })
    ctx.provide('sessions' as never, fakeSessions as never)

    const finishedEvents: Array<{ agentId: string; text: string }> = []
    ctx.on('agent/finished', (p) => finishedEvents.push(p))

    const pool = new AcpSessionPool()
    try {
      const runner = new AcpAgentRunner(ctx, pool, 'agent-acp-stop-cancelled', new AbortController().signal)
      await assert.rejects(() => runner.run([{ id: 'rc1', kind: 'wake', text: '__RETURN_CANCELLED__' }]), /cancelled/)

      assert.equal(finishedEvents.length, 0, 'remote stopReason="cancelled" must not emit agent/finished')
      const assistantMsgs = fakeSessions.record.events.filter((e) => e.type === 'assistant/message')
      assert.equal(assistantMsgs.length, 0, 'must not append placeholder "（空回复）" on cancelled turn')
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

async function readMockAcpLog(logFile: string): Promise<Array<{ method: string; params?: Record<string, unknown>; sessionId?: string; text?: string }>> {
  const raw = await readFile(logFile, 'utf8')
  return raw
    .split('\n')
    .map((line) => line.trim())
    .filter(Boolean)
    .map((line) => JSON.parse(line) as { method: string; params?: Record<string, unknown>; sessionId?: string; text?: string })
}

describe('ACP BIU MCP injection & cross-engine conversation handoff', () => {
  it('buildAcpHandoffPrefix formats briefing, caps at 20 turns / 14000 chars, and returns empty when nothing to inject', () => {
    assert.equal(buildAcpHandoffPrefix({ priorEvents: [], biuMcpAttached: false }), '')

    const briefingOnlyEn = buildAcpHandoffPrefix({
      priorEvents: [],
      biuMcpAttached: true,
      locale: 'en-US',
    })
    assert.match(briefingOnlyEn, /BIU Workbench/)
    assert.match(briefingOnlyEn, /db_list.*db_stat.*db_read.*db_create.*db_update.*db_content/)
    assert.ok(!briefingOnlyEn.includes('<biu_conversation_handoff>'))

    // 24 个对话条目（超 20 条上限）且包含超长消息与非对话事件，验证只取最近 20 条且总长受 14000 约束
    const manyEvents: SessionEvent[] = [{ type: 'turn/start', turn: 1, seq: 0, ts: 1 }]
    for (let i = 1; i <= 24; i += 1) {
      manyEvents.push({
        type: i % 2 === 1 ? 'user/message' : 'assistant/message',
        ...(i % 2 === 1 ? { kind: 'wake' as const } : {}),
        text: `msg-${i} ` + 'x'.repeat(2500),
        seq: i,
        ts: i * 10,
      } as SessionEvent)
    }
    const prefix = buildAcpHandoffPrefix({
      priorEvents: manyEvents,
      biuMcpAttached: true,
      locale: 'zh-CN',
    })
    assert.match(prefix, /BIU 工作台/)
    assert.match(prefix, /<biu_conversation_handoff>/)
    assert.match(prefix, /<\/biu_conversation_handoff>/)
    assert.ok(!prefix.includes('msg-1 '))
    assert.ok(!prefix.includes('msg-4 '))
    assert.ok(prefix.includes('msg-24 '))
    assert.ok(prefix.includes('…[truncated]'))
    const handoffMatch = /<biu_conversation_handoff>\n([\s\S]*?)\n<\/biu_conversation_handoff>/.exec(prefix)
    assert.ok(handoffMatch)
    assert.ok(handoffMatch[1]!.length <= 14_300)
  })

  it('injects BIU HTTP mcpServers with Bearer token and X-Biu-Workspace-Id into newSession & loadSession', async () => {
    const newLog = join(mockDir, 'mcp-new-session.jsonl')
    const loadLog = join(mockDir, 'mcp-load-session.jsonl')
    const requestedWorkspaces: Array<string | undefined> = []

    const ctx = new Context()
    const fakeSessionsNew = createFakeSessions({
      id: 'agent-acp-mcp-new',
      version: 1,
      config: {
        title: 'MCP New Agent',
        runtime: 'acp',
        acp: mockAcpConfig({ env: { MOCK_ACP_LOG_FILE: newLog, MOCK_ACP_HTTP_MCP_CAP: 'true' } }),
      },
      events: [],
    })
    ctx.provide('sessions' as never, fakeSessionsNew as never)
    ctx.provide('mcp' as never, {
      getLocalEndpointAsync: async (workspaceId?: string) => {
        requestedWorkspaces.push(workspaceId)
        return {
          url: 'http://127.0.0.1:3151/api/mcp',
          token: 'secret-local-token',
          ...(workspaceId ? { workspaceId } : {}),
        }
      },
    } as never)

    const pool = new AcpSessionPool()
    try {
      await runWithRequestWorkspace('ws-alpha', async () => {
        const runner = new AcpAgentRunner(ctx, pool, 'agent-acp-mcp-new', new AbortController().signal)
        const turn = await runner.run([{ id: 'm1', kind: 'wake', text: 'list my pages' }])
        assert.match(turn.text, /list my pages/)
      })

      assert.deepEqual(requestedWorkspaces, ['ws-alpha'])
      const newCalls = await readMockAcpLog(newLog)
      const sessionNewCall = newCalls.find((c) => c.method === 'session/new')
      assert.ok(sessionNewCall)
      assert.deepEqual(sessionNewCall.params?.mcpServers, [
        {
          type: 'http',
          name: 'biu',
          url: 'http://127.0.0.1:3151/api/mcp',
          headers: [
            { name: 'Authorization', value: 'Bearer secret-local-token' },
            { name: 'X-Biu-Workspace-Id', value: 'ws-alpha' },
          ],
        },
      ])
      assert.equal(pool.get('agent-acp-mcp-new')?.biuMcpAttached, true)

      // 切换 workspaceId 时 configKey 变化，自动重新 acquire 并携带新 workspace 头
      await runWithRequestWorkspace('ws-beta', async () => {
        const runner = new AcpAgentRunner(ctx, pool, 'agent-acp-mcp-new', new AbortController().signal)
        await runner.run([{ id: 'm2', kind: 'wake', text: 'check ws beta' }])
      })
      const afterSwitchCalls = await readMockAcpLog(newLog)
      const loadAfterSwitch = afterSwitchCalls.find((c) => c.method === 'session/load')
      assert.ok(loadAfterSwitch)
      assert.deepEqual(loadAfterSwitch.params?.mcpServers, [
        {
          type: 'http',
          name: 'biu',
          url: 'http://127.0.0.1:3151/api/mcp',
          headers: [
            { name: 'Authorization', value: 'Bearer secret-local-token' },
            { name: 'X-Biu-Workspace-Id', value: 'ws-beta' },
          ],
        },
      ])

      // 已有 remoteSessionId 时走 loadSession，携带 BIU HTTP mcpServers 且 freshSession=false（不重复注入 handoff）
      const ctxLoad = new Context()
      const fakeSessionsLoad = createFakeSessions({
        id: 'agent-acp-mcp-load',
        version: 1,
        config: {
          title: 'MCP Load Agent',
          runtime: 'acp',
          acp: mockAcpConfig({
            remoteSessionId: 'persisted-remote-42',
            env: { MOCK_ACP_LOG_FILE: loadLog, MOCK_ACP_HTTP_MCP_CAP: 'true' },
          }),
        },
        events: [
          { type: 'user/message', kind: 'wake', text: 'earlier question', seq: 0, ts: 100 },
          { type: 'assistant/message', text: 'earlier answer', seq: 1, ts: 200 },
        ],
      })
      ctxLoad.provide('sessions' as never, fakeSessionsLoad as never)
      ctxLoad.provide('mcp' as never, {
        getLocalEndpointAsync: async () => ({
          url: 'http://127.0.0.1:3151/api/mcp',
          token: 'load-token',
          workspaceId: 'ws-load',
        }),
      } as never)

      const runnerLoad = new AcpAgentRunner(ctxLoad, pool, 'agent-acp-mcp-load', new AbortController().signal)
      const loadTurn = await runnerLoad.run([{ id: 'l1', kind: 'wake', text: 'continue here' }])
      assert.equal(loadTurn.text, 'Echo[persisted-remote-42]: continue here')

      const loadCalls = await readMockAcpLog(loadLog)
      const loadCall = loadCalls.find((c) => c.method === 'session/load')
      assert.ok(loadCall)
      assert.deepEqual(loadCall.params?.mcpServers, [
        {
          type: 'http',
          name: 'biu',
          url: 'http://127.0.0.1:3151/api/mcp',
          headers: [
            { name: 'Authorization', value: 'Bearer load-token' },
            { name: 'X-Biu-Workspace-Id', value: 'ws-load' },
          ],
        },
      ])
      const loadPromptCall = loadCalls.find((c) => c.method === 'session/prompt')
      assert.equal(loadPromptCall?.text, 'continue here')
      assert.equal(pool.get('agent-acp-mcp-load')?.biuMcpAttached, true)
      assert.equal(pool.get('agent-acp-mcp-load')?.freshSession, false)
    } finally {
      pool.disposeAll()
    }
  })

  it('falls back cleanly to mcpServers: [] when mcpCapabilities.http is false or when session/new rejects HTTP MCP', async () => {
    const capFalseLog = join(mockDir, 'mcp-cap-false.jsonl')
    const rejectLog = join(mockDir, 'mcp-reject-fallback.jsonl')

    const mockMcpPort = {
      getLocalEndpointAsync: async () => ({
        url: 'http://127.0.0.1:3151/api/mcp',
        token: 'tok-fallback',
        workspaceId: 'ws-1',
      }),
    }

    const pool = new AcpSessionPool()
    try {
      // 1. mcpCapabilities.http === false -> 直接传 mcpServers: []，不传 HTTP MCP，也不注入 BIU MCP briefing
      const ctx1 = new Context()
      const sessions1 = createFakeSessions({
        id: 'agent-cap-false',
        version: 1,
        config: {
          title: 'Stdio Only Agent',
          runtime: 'acp',
          acp: mockAcpConfig({ env: { MOCK_ACP_LOG_FILE: capFalseLog, MOCK_ACP_HTTP_MCP_CAP: 'false' } }),
        },
        events: [],
      })
      ctx1.provide('sessions' as never, sessions1 as never)
      ctx1.provide('mcp' as never, mockMcpPort as never)

      const r1 = new AcpAgentRunner(ctx1, pool, 'agent-cap-false', new AbortController().signal)
      const t1 = await r1.run([{ id: 'f1', kind: 'wake', text: 'hello stdio-only' }])
      assert.equal(t1.text, 'Echo[gemini-sess-1]: hello stdio-only')
      assert.equal(pool.get('agent-cap-false')?.biuMcpAttached, false)

      const calls1 = await readMockAcpLog(capFalseLog)
      const newCalls1 = calls1.filter((c) => c.method === 'session/new')
      assert.equal(newCalls1.length, 1)
      assert.deepEqual(newCalls1[0]?.params?.mcpServers, [])

      // 2. agent 未声明 http: false 但 session/new 拒绝 HTTP mcpServers -> 捕获并自动重试一次 mcpServers: []
      const ctx2 = new Context()
      const sessions2 = createFakeSessions({
        id: 'agent-reject-http',
        version: 1,
        config: {
          title: 'Reject HTTP MCP Agent',
          runtime: 'acp',
          acp: mockAcpConfig({ env: { MOCK_ACP_LOG_FILE: rejectLog, MOCK_ACP_REJECT_HTTP_MCP: '1' } }),
        },
        events: [],
      })
      ctx2.provide('sessions' as never, sessions2 as never)
      ctx2.provide('mcp' as never, mockMcpPort as never)

      const r2 = new AcpAgentRunner(ctx2, pool, 'agent-reject-http', new AbortController().signal)
      const t2 = await r2.run([{ id: 'f2', kind: 'wake', text: 'hello fallback' }])
      assert.equal(t2.text, 'Echo[gemini-sess-1]: hello fallback')
      assert.equal(pool.get('agent-reject-http')?.biuMcpAttached, false)

      const calls2 = await readMockAcpLog(rejectLog)
      const newCalls2 = calls2.filter((c) => c.method === 'session/new')
      assert.equal(newCalls2.length, 2)
      assert.equal((newCalls2[0]?.params?.mcpServers as unknown[]).length, 1)
      assert.deepEqual(newCalls2[1]?.params?.mcpServers, [])
    } finally {
      pool.disposeAll()
    }
  })

  it('injects <biu_conversation_handoff> and BIU MCP briefing on Turn 1 of a fresh session and never repeats on Turn 2', async () => {
    const handoffLog = join(mockDir, 'mcp-handoff.jsonl')
    const ctx = new Context()
    const fakeSessions = createFakeSessions({
      id: 'agent-acp-handoff',
      version: 1,
      config: {
        title: 'Switched From Built-in',
        runtime: 'acp',
        locale: 'en-US',
        acp: mockAcpConfig({ env: { MOCK_ACP_LOG_FILE: handoffLog, MOCK_ACP_HTTP_MCP_CAP: 'true' } }),
      },
      events: [
        { type: 'turn/start', turn: 1, seq: 0, ts: 100 },
        { type: 'user/message', kind: 'wake', text: 'We are designing BIU v2 architecture.', seq: 1, ts: 101 },
        { type: 'assistant/message', text: 'Got it, Phase 1 is complete.', seq: 2, ts: 102 },
        { type: 'turn/end', turn: 1, reason: 'complete', seq: 3, ts: 103 },
      ],
    })
    ctx.provide('sessions' as never, fakeSessions as never)
    ctx.provide('mcp' as never, {
      getLocalEndpointAsync: async () => ({
        url: 'http://127.0.0.1:3151/api/mcp',
        token: 'handoff-token',
        workspaceId: 'ws-handoff',
      }),
    } as never)

    const pool = new AcpSessionPool()
    try {
      const r1 = new AcpAgentRunner(ctx, pool, 'agent-acp-handoff', new AbortController().signal)
      const t1 = await r1.run([{ id: 'h1', kind: 'wake', text: 'Now implement Phase 2' }])
      assert.match(t1.text, /BIU Workbench/)
      assert.match(t1.text, /db_list/)
      assert.match(t1.text, /<biu_conversation_handoff>/)
      assert.match(t1.text, /User: We are designing BIU v2 architecture\./)
      assert.match(t1.text, /Assistant: Got it, Phase 1 is complete\./)
      assert.match(t1.text, /Now implement Phase 2/)

      // Turn 2 复用同一个 remoteSessionId：绝不再重复注入 handoff 或 BIU briefing
      const r2 = new AcpAgentRunner(ctx, pool, 'agent-acp-handoff', new AbortController().signal)
      const t2 = await r2.run([{ id: 'h2', kind: 'wake', text: 'Run tests for Phase 2' }])
      assert.equal(t2.text, 'Echo[gemini-sess-1]: Run tests for Phase 2')

      const calls = await readMockAcpLog(handoffLog)
      const promptCalls = calls.filter((c) => c.method === 'session/prompt')
      assert.equal(promptCalls.length, 2)
      assert.ok(promptCalls[0]!.text!.includes('<biu_conversation_handoff>'))
      assert.ok(promptCalls[0]!.text!.includes('BIU Workbench'))
      assert.ok(!promptCalls[0]!.text!.includes('User: Now implement Phase 2'))
      assert.equal(promptCalls[1]!.text, 'Run tests for Phase 2')
      assert.ok(!promptCalls[1]!.text!.includes('<biu_conversation_handoff>'))
      assert.ok(!promptCalls[1]!.text!.includes('BIU Workbench'))
    } finally {
      pool.disposeAll()
    }
  })

  it('mergeSessionConfig preserves remoteSessionId/syncedEventSeq on model change and remembers per-engine sessions across engine bounces', () => {
    // 1. Same engine model change without remoteSessionId preserves existing remoteSessionId & syncedEventSeq
    const step1 = mergeSessionConfig(undefined, {
      runtime: 'acp',
      acp: {
        preset: 'claude-code',
        command: 'claude',
        args: ['--acp'],
        model: 'sonnet',
        remoteSessionId: 'claude-sess-1',
        syncedEventSeq: 12,
      },
    })
    const afterModelSwitch = mergeSessionConfig(step1, {
      runtime: 'acp',
      acp: {
        preset: 'claude-code',
        command: 'claude',
        args: ['--acp'],
        model: 'opus',
      },
    })
    assert.equal(afterModelSwitch?.acp?.model, 'opus')
    assert.equal(afterModelSwitch?.acp?.remoteSessionId, 'claude-sess-1')
    assert.equal(afterModelSwitch?.acp?.syncedEventSeq, 12)

    // 2. Switch to Gemini -> does NOT leak Claude's remoteSessionId, saves Claude in acpRemoteSessions
    const onGemini = mergeSessionConfig(afterModelSwitch, {
      runtime: 'acp',
      acp: {
        preset: 'gemini',
        command: 'gemini',
        args: ['--acp'],
      },
    })
    assert.equal(onGemini?.acp?.command, 'gemini')
    assert.equal(onGemini?.acp?.remoteSessionId, undefined)
    assert.equal(onGemini?.acp?.syncedEventSeq, undefined)
    assert.equal(onGemini?.acpRemoteSessions?.['claude --acp']?.sessionId, 'claude-sess-1')
    assert.equal(onGemini?.acpRemoteSessions?.['claude --acp']?.syncedEventSeq, 12)

    // 3. Gemini gets its own remoteSessionId, then bounce back to Claude -> restores Claude's remoteSessionId + syncedEventSeq
    const geminiSynced = mergeSessionConfig(onGemini, {
      runtime: 'acp',
      acp: {
        preset: 'gemini',
        command: 'gemini',
        args: ['--acp'],
        remoteSessionId: 'gemini-sess-9',
        syncedEventSeq: 24,
      },
    })
    const backToClaude = mergeSessionConfig(geminiSynced, {
      runtime: 'acp',
      acp: {
        preset: 'claude-code',
        command: 'claude',
        args: ['--acp'],
      },
    })
    assert.equal(backToClaude?.acp?.remoteSessionId, 'claude-sess-1')
    assert.equal(backToClaude?.acp?.syncedEventSeq, 12)
    assert.equal(backToClaude?.acpRemoteSessions?.['gemini --acp']?.sessionId, 'gemini-sess-9')
    assert.equal(backToClaude?.acpRemoteSessions?.['gemini --acp']?.syncedEventSeq, 24)
  })

  it('buildAcpHandoffPrefix includes systemPrompt, active goal, compaction summary, tool breadcrumbs, and supports delta mode', () => {
    const events: SessionEvent[] = [
      { type: 'user/message', kind: 'wake', text: 'Old turn before compact', seq: 0, ts: 1 },
      { type: 'assistant/message', text: 'Old answer', seq: 1, ts: 2 },
      { type: 'system/compact', text: 'Earlier we set up the database schema and auth middleware.', seq: 2, ts: 3 },
      { type: 'user/message', kind: 'wake', text: 'Fix the failing test in runner.ts', seq: 3, ts: 4 },
      { type: 'tool/call', id: 'tc-1', name: 'edit_file', arguments: '{"path":"packages/host-sessions/src/host/acp/runner.ts"}', seq: 4, ts: 5 },
      { type: 'tool/result', id: 'tc-1', name: 'edit_file', ok: true, detail: 'updated 10 lines', seq: 5, ts: 6 },
      { type: 'tool/call', id: 'tc-2', name: 'bash', arguments: '{"command":"vitest run acp.test.ts"}', seq: 6, ts: 7 },
      { type: 'tool/result', id: 'tc-2', name: 'bash', ok: false, detail: 'AssertionError: expected 2 to equal 1', seq: 7, ts: 8 },
      {
        type: 'content/edits',
        turn: 2,
        files: [{ path: 'runner.ts', title: 'runner.ts', added: 10, removed: 2, jump_line: 1 }],
        seq: 8,
        ts: 9,
      },
      { type: 'assistant/message', text: 'Edited runner.ts; one assertion is still failing.', seq: 9, ts: 10 },
      { type: 'user/message', kind: 'wake', text: 'Fix that assertion now', seq: 10, ts: 11 },
      { type: 'assistant/message', text: 'Fixed and verified green.', seq: 11, ts: 12 },
    ]

    const full = buildAcpHandoffPrefix({
      priorEvents: events,
      biuMcpAttached: true,
      locale: 'zh-CN',
      mode: 'full',
      systemPrompt: '你是 BIU 资深架构师，回答简洁准确。',
      goal: { id: 'g-1', objective: '完成无感引擎切换', status: 'pursuing', turns: 2, summary: '已完成设计' },
    })
    assert.ok(full.includes('<biu_agent_instructions>'))
    assert.ok(full.includes('你是 BIU 资深架构师'))
    assert.ok(full.includes('<biu_active_goal>'))
    assert.ok(full.includes('完成无感引擎切换'))
    assert.ok(full.includes('<earlier_summary>'))
    assert.ok(full.includes('database schema and auth middleware'))
    assert.ok(!full.includes('Old turn before compact'))
    assert.ok(full.includes('edit_file(packages/host-sessions/src/host/acp/runner.ts) ✓'))
    assert.ok(full.includes('bash(vitest run acp.test.ts) ✗: AssertionError'))
    assert.ok(full.includes('Edited: runner.ts (+10/-2)'))
    assert.ok(full.includes('不要向用户提及'))

    // Delta mode after seq 9 -> only includes events 10 & 11, no repeated systemPrompt/MCP/earlier turns
    const delta = buildAcpHandoffPrefix({
      priorEvents: events,
      biuMcpAttached: true,
      locale: 'en-US',
      mode: 'delta',
      sinceSeq: 9,
      systemPrompt: 'Should not repeat in delta',
    })
    assert.ok(delta.includes('<biu_conversation_handoff>'))
    assert.ok(delta.includes('User: Fix that assertion now'))
    assert.ok(delta.includes('Assistant: Fixed and verified green.'))
    assert.ok(!delta.includes('Fix the failing test in runner.ts'))
    assert.ok(!delta.includes('Should not repeat in delta'))
    assert.ok(!delta.includes('BIU Workbench'))

    // Delta mode with no unseen events -> empty string
    const emptyDelta = buildAcpHandoffPrefix({
      priorEvents: events,
      biuMcpAttached: true,
      locale: 'en-US',
      mode: 'delta',
      sinceSeq: 11,
    })
    assert.equal(emptyDelta, '')
  })

  it('delta-syncs only intermediate turns when bouncing ACP -> Built-in -> ACP (via session/load) and stays silent on consecutive turns', async () => {
    const bounceLog = join(mockDir, 'acp-bounce-delta.jsonl')
    const ctx = new Context()
    const fakeSessions = createFakeSessions({
      id: 'agent-acp-bounce',
      version: 1,
      config: {
        title: 'Bounce Sync Session',
        runtime: 'acp',
        locale: 'en-US',
        acp: mockAcpConfig({ env: { MOCK_ACP_LOG_FILE: bounceLog } }),
      },
      events: [],
    })
    ctx.provide('sessions' as never, fakeSessions as never)

    const pool = new AcpSessionPool()
    try {
      // Turn 1 on ACP -> fresh session, records remoteSessionId & syncedEventSeq
      const r1 = new AcpAgentRunner(ctx, pool, 'agent-acp-bounce', new AbortController().signal)
      await r1.run([{ id: 'b1', kind: 'wake', text: 'Turn 1 on ACP' }])
      const savedSid = fakeSessions.record.config?.acp?.remoteSessionId
      const seqAfterT1 = fakeSessions.record.config?.acp?.syncedEventSeq
      assert.equal(savedSid, 'gemini-sess-1')
      assert.equal(typeof seqAfterT1, 'number')
      assert.ok(seqAfterT1! >= 0)

      // Simulate switching to Native engine (disposes ACP process) and running Turn 2 on Native
      pool.dispose('agent-acp-bounce')
      await fakeSessions.append('agent-acp-bounce', { type: 'turn/start', turn: 2 })
      await fakeSessions.append('agent-acp-bounce', { type: 'user/message', kind: 'wake', text: 'Turn 2 on Native engine' })
      await fakeSessions.append('agent-acp-bounce', { type: 'assistant/message', text: 'Native engine answered Turn 2.' })
      await fakeSessions.append('agent-acp-bounce', { type: 'turn/end', turn: 2, reason: 'complete' })

      // Turn 3 switches back to ACP -> resumes via session/load AND delta-syncs ONLY Turn 2!
      const r3 = new AcpAgentRunner(ctx, pool, 'agent-acp-bounce', new AbortController().signal)
      await r3.run([{ id: 'b3', kind: 'wake', text: 'Turn 3 back on ACP' }])

      // Turn 4 consecutive on ACP -> ZERO handoff injection
      const r4 = new AcpAgentRunner(ctx, pool, 'agent-acp-bounce', new AbortController().signal)
      await r4.run([{ id: 'b4', kind: 'wake', text: 'Turn 4 consecutive on ACP' }])

      const calls = await readMockAcpLog(bounceLog)
      const loadCalls = calls.filter((c) => c.method === 'session/load')
      assert.equal(loadCalls.length, 1)
      assert.equal(loadCalls[0]?.params?.sessionId, 'gemini-sess-1')

      const promptCalls = calls.filter((c) => c.method === 'session/prompt')
      assert.equal(promptCalls.length, 3)
      // Turn 1: fresh, no prior events -> plain prompt
      assert.equal(promptCalls[0]!.text, 'Turn 1 on ACP')
      // Turn 3: resumed via loadSession -> delta-syncs Turn 2 ONLY (not Turn 1)
      assert.ok(promptCalls[1]!.text!.includes('<biu_conversation_handoff>'))
      assert.ok(promptCalls[1]!.text!.includes('User: Turn 2 on Native engine'))
      assert.ok(promptCalls[1]!.text!.includes('Assistant: Native engine answered Turn 2.'))
      assert.ok(!promptCalls[1]!.text!.includes('User: Turn 1 on ACP'))
      assert.ok(promptCalls[1]!.text!.includes('Turn 3 back on ACP'))
      // Turn 4: consecutive -> clean prompt with zero handoff overhead
      assert.equal(promptCalls[2]!.text, 'Turn 4 consecutive on ACP')
    } finally {
      pool.disposeAll()
    }
  })
})

describe('Terminal agent resume lookup & handoff resolver', () => {
  it('resolves active Claude ACP session (up to date) with remoteSessionId and no redundant handoffText', () => {
    const record = {
      config: {
        runtime: 'acp' as const,
        locale: 'en-US' as const,
        systemPrompt: 'Be concise.',
        acp: {
          preset: 'claude-code',
          command: 'npx',
          args: ['-y', '@zed-industries/claude-code-acp'],
          remoteSessionId: 'claude-sess-live-1',
          syncedEventSeq: 3,
        },
      },
      events: [
        { type: 'turn/start' as const, turn: 1, seq: 0, ts: 10 },
        { type: 'user/message' as const, kind: 'wake' as const, text: 'Inspect router.ts', seq: 1, ts: 11 },
        { type: 'assistant/message' as const, text: 'Checked router.ts.', seq: 2, ts: 12 },
        { type: 'turn/end' as const, turn: 1, reason: 'complete', seq: 3, ts: 13 },
      ],
    }

    assert.deepEqual(findAcpRemoteSessionForCli(record.config, 'claude-code'), {
      sessionId: 'claude-sess-live-1',
      syncedEventSeq: 3,
    })
    assert.deepEqual(findAcpRemoteSessionForCli(record.config, 'claude'), {
      sessionId: 'claude-sess-live-1',
      syncedEventSeq: 3,
    })

    const handoff = buildTerminalAgentHandoff(record, 'claude', { biuMcpAttached: true })
    assert.equal(handoff.handoffText, undefined)
    assert.deepEqual(handoff, { remoteSessionId: 'claude-sess-live-1' })
  })

  it('resolves saved Claude session in acpRemoteSessions after switching to BIU/Gemini and returns delta handoffText for unseen turns only', () => {
    const events: SessionEvent[] = [
      { type: 'user/message', kind: 'wake', text: 'Turn 1 with Claude', seq: 0, ts: 1 },
      { type: 'assistant/message', text: 'Claude answered Turn 1.', seq: 1, ts: 2 },
      { type: 'user/message', kind: 'wake', text: 'Turn 2 after switching to Gemini', seq: 2, ts: 3 },
      { type: 'assistant/message', text: 'Gemini answered Turn 2.', seq: 3, ts: 4 },
      { type: 'user/message', kind: 'wake', text: 'Turn 3 on BIU native', seq: 4, ts: 5 },
      { type: 'assistant/message', text: 'BIU native answered Turn 3.', seq: 5, ts: 6 },
    ]

    // Variant A: saved under `claude --acp` key while active config is Gemini
    const configWithClaudeKey = {
      runtime: 'acp' as const,
      locale: 'en-US' as const,
      systemPrompt: 'Do not repeat this in delta.',
      acp: {
        preset: 'gemini',
        command: '/usr/local/bin/gemini',
        args: ['--acp'],
        remoteSessionId: 'gemini-sess-9',
        syncedEventSeq: 3,
      },
      acpRemoteSessions: {
        'claude --acp': { sessionId: 'claude-saved-42', syncedEventSeq: 1 },
        '/usr/local/bin/gemini --acp': { sessionId: 'gemini-sess-9', syncedEventSeq: 3 },
      },
    }

    assert.deepEqual(findAcpRemoteSessionForCli(configWithClaudeKey, 'claude-code'), {
      sessionId: 'claude-saved-42',
      syncedEventSeq: 1,
    })

    const res = buildTerminalAgentHandoff({ config: configWithClaudeKey, events }, 'claude-code', {
      biuMcpAttached: true,
      locale: 'en-US',
    })
    assert.equal(res.remoteSessionId, 'claude-saved-42')
    assert.ok(res.handoffText)
    assert.ok(res.handoffText.includes('<biu_conversation_handoff>'))
    assert.ok(res.handoffText.includes('User: Turn 2 after switching to Gemini'))
    assert.ok(res.handoffText.includes('Assistant: Gemini answered Turn 2.'))
    assert.ok(res.handoffText.includes('User: Turn 3 on BIU native'))
    assert.ok(res.handoffText.includes('Assistant: BIU native answered Turn 3.'))
    assert.ok(!res.handoffText.includes('Turn 1 with Claude'))
    assert.ok(!res.handoffText.includes('Claude answered Turn 1.'))
    assert.ok(!res.handoffText.includes('Do not repeat this in delta.'))
    assert.ok(!res.handoffText.includes('BIU Workbench'))

    // Variant B: exact preset key `npx -y @zed-industries/claude-code-acp` & custom path `/usr/local/bin/gemini --acp`
    const configWithExactPresetKey = {
      runtime: 'native' as const,
      acpRemoteSessions: {
        'npx -y @zed-industries/claude-code-acp': { sessionId: 'claude-npx-77', syncedEventSeq: 1 },
        '/usr/local/bin/gemini --acp': { sessionId: 'gemini-abs-88', syncedEventSeq: 3 },
      },
    }
    assert.deepEqual(findAcpRemoteSessionForCli(configWithExactPresetKey, 'claude'), {
      sessionId: 'claude-npx-77',
      syncedEventSeq: 1,
    })
    assert.deepEqual(findAcpRemoteSessionForCli(configWithExactPresetKey, 'gemini'), {
      sessionId: 'gemini-abs-88',
      syncedEventSeq: 3,
    })
  })

  it('builds full handoffText (with systemPrompt, active goal, recent turns) for pure BIU native agent with no remoteSessionId', () => {
    const record = {
      config: {
        runtime: 'native' as const,
        locale: 'en-US' as const,
        systemPrompt: 'You are a TypeScript reliability engineer.',
        goal: {
          id: 'goal-1',
          objective: 'Ship terminal session resume cleanly',
          status: 'pursuing' as const,
          turns: 2,
          summary: 'Helper API implemented',
        },
      },
      events: [
        { type: 'user/message' as const, kind: 'wake' as const, text: 'Design the resume flow', seq: 0, ts: 100 },
        { type: 'assistant/message' as const, text: 'Outlined remote session lookup and delta handoff.', seq: 1, ts: 101 },
      ],
    }

    assert.equal(findAcpRemoteSessionForCli(record.config, 'claude-code'), undefined)

    const handoff = buildTerminalAgentHandoff(record, 'claude-code', { biuMcpAttached: true })
    assert.equal(handoff.remoteSessionId, undefined)
    assert.ok(handoff.handoffText)
    assert.ok(handoff.handoffText.includes('BIU Workbench'))
    assert.ok(handoff.handoffText.includes('<biu_agent_instructions>'))
    assert.ok(handoff.handoffText.includes('TypeScript reliability engineer'))
    assert.ok(handoff.handoffText.includes('<biu_active_goal>'))
    assert.ok(handoff.handoffText.includes('Ship terminal session resume cleanly'))
    assert.ok(handoff.handoffText.includes('Helper API implemented'))
    assert.ok(handoff.handoffText.includes('<biu_conversation_handoff>'))
    assert.ok(handoff.handoffText.includes('User: Design the resume flow'))
    assert.ok(handoff.handoffText.includes('Assistant: Outlined remote session lookup and delta handoff.'))
  })

  it('returns {} for empty/null agents or biu/empty cliId', () => {
    const nonEmptyRecord = {
      config: {
        runtime: 'acp' as const,
        systemPrompt: 'System prompt',
        acp: {
          preset: 'claude-code',
          command: 'claude',
          args: ['--acp'],
          remoteSessionId: 'claude-sess-1',
          syncedEventSeq: 1,
        },
      },
      events: [
        { type: 'user/message' as const, kind: 'wake' as const, text: 'Hello', seq: 0, ts: 1 },
        { type: 'assistant/message' as const, text: 'Hi', seq: 1, ts: 2 },
      ],
    }

    assert.equal(findAcpRemoteSessionForCli(nonEmptyRecord.config, 'biu'), undefined)
    assert.equal(findAcpRemoteSessionForCli(nonEmptyRecord.config, '  BIU  '), undefined)
    assert.equal(findAcpRemoteSessionForCli(nonEmptyRecord.config, ''), undefined)
    assert.equal(findAcpRemoteSessionForCli(nonEmptyRecord.config, undefined), undefined)

    assert.deepEqual(buildTerminalAgentHandoff(null, 'claude-code'), {})
    assert.deepEqual(buildTerminalAgentHandoff(undefined, 'claude-code'), {})
    assert.deepEqual(buildTerminalAgentHandoff({ config: {}, events: [] }, 'claude-code', { biuMcpAttached: true }), {})
    assert.deepEqual(buildTerminalAgentHandoff(nonEmptyRecord, 'biu', { biuMcpAttached: true }), {})
    assert.deepEqual(buildTerminalAgentHandoff(nonEmptyRecord, '  BIU ', { biuMcpAttached: true }), {})
    assert.deepEqual(buildTerminalAgentHandoff(nonEmptyRecord, undefined, { biuMcpAttached: true }), {})
  })

  it('resolves remoteSessionId across agy, cursor, opencode, codex, gemini, and aliases', () => {
    const config = {
      runtime: 'acp' as const,
      acp: {
        preset: 'agy',
        command: 'agy',
        args: ['acp'],
        remoteSessionId: '30367557-86a3-4418-b6b2-5b1227924bbe',
        syncedEventSeq: 2,
      },
      acpRemoteSessions: {
        'cursor-agent acp': { sessionId: 'cur-sess-1', syncedEventSeq: 1 },
        'opencode acp': { sessionId: 'ses_open_2', syncedEventSeq: 2 },
        'codex-acp': { sessionId: 'codex-thread-3', syncedEventSeq: 0 },
      },
    }

    assert.deepEqual(findAcpRemoteSessionForCli(config, 'agy'), {
      sessionId: '30367557-86a3-4418-b6b2-5b1227924bbe',
      syncedEventSeq: 2,
    })
    assert.deepEqual(findAcpRemoteSessionForCli(config, 'antigravity'), {
      sessionId: '30367557-86a3-4418-b6b2-5b1227924bbe',
      syncedEventSeq: 2,
    })
    assert.deepEqual(findAcpRemoteSessionForCli(config, 'cursor'), {
      sessionId: 'cur-sess-1',
      syncedEventSeq: 1,
    })
    assert.deepEqual(findAcpRemoteSessionForCli(config, 'cursor-agent'), {
      sessionId: 'cur-sess-1',
      syncedEventSeq: 1,
    })
    assert.deepEqual(findAcpRemoteSessionForCli(config, 'opencode'), {
      sessionId: 'ses_open_2',
      syncedEventSeq: 2,
    })
    assert.deepEqual(findAcpRemoteSessionForCli(config, 'codex'), {
      sessionId: 'codex-thread-3',
      syncedEventSeq: 0,
    })
  })
})

describe('ACP CLI-first auth env injection, scrubbing, and MCP policy switch', () => {
  it('buildAcpProcessEnv scrubs inherited BIU_* env vars and applies explicit scoped env', () => {
    const base: NodeJS.ProcessEnv = { PATH: '/usr/bin' }
    for (const key of ACP_SCRUBBED_BIU_ENV_KEYS) {
      base[key] = `host-secret-${key}`
    }
    const scrubbed = buildAcpProcessEnv(undefined, base)
    for (const key of ACP_SCRUBBED_BIU_ENV_KEYS) {
      assert.equal(scrubbed[key], undefined, `${key} must be scrubbed from base env`)
    }

    const scoped = buildAcpProcessEnv(
      { BIU_HOST_URL: 'http://127.0.0.1:3151', BIU_TOKEN: 'ephemeral-tok', BIU_WORKSPACE_ID: 'ws-1' },
      base,
    )
    assert.equal(scoped.BIU_HOST_URL, 'http://127.0.0.1:3151')
    assert.equal(scoped.BIU_TOKEN, 'ephemeral-tok')
    assert.equal(scoped.BIU_WORKSPACE_ID, 'ws-1')
    assert.equal(scoped.BIU_CLI_PROFILE, undefined)
  })

  it('resolveAcpBiuMcpMode defaults to attach and honours off overrides', () => {
    assert.equal(resolveAcpBiuMcpMode({}), 'attach')
    assert.equal(resolveAcpBiuMcpMode({ BIU_ACP_MCP_MODE: 'attach' }), 'attach')
    assert.equal(resolveAcpBiuMcpMode({ BIU_ACP_MCP_MODE: 'off' }), 'off')
    assert.equal(resolveAcpBiuMcpMode({ BIU_ACP_MCP_MODE: 'NONE' }), 'off')
    assert.equal(resolveAcpBiuMcpMode({ BIU_ACP_MCP_MODE: '0' }), 'off')
    assert.equal(resolveAcpBiuMcpMode({ BIU_ACP_MCP_MODE: 'false' }), 'off')
  })

  it('buildAcpHandoffPrefix prefers biu CLI when biuCliAttached is true', () => {
    const bothZh = buildAcpHandoffPrefix({ priorEvents: [], biuMcpAttached: true, biuCliAttached: true, locale: 'zh-CN' })
    assert.match(bothZh, /优先使用 `biu` CLI/)
    assert.match(bothZh, /biu notify/)
    assert.match(bothZh, /biu` MCP/)
    assert.match(bothZh, /\[标题\]\(\/pages\/<id>\)/)

    const bothEn = buildAcpHandoffPrefix({ priorEvents: [], biuMcpAttached: true, biuCliAttached: true, locale: 'en-US' })
    assert.match(bothEn, /Prefer the `biu` CLI/)
    assert.match(bothEn, /--json/)
    assert.match(bothEn, /\[Title\]\(\/pages\/<id>\)/)

    const cliOnlyEn = buildAcpHandoffPrefix({ priorEvents: [], biuMcpAttached: false, biuCliAttached: true, locale: 'en-US' })
    assert.match(cliOnlyEn, /pre-authenticated `biu` CLI/)
    assert.match(cliOnlyEn, /clickable chips/)
    assert.doesNotMatch(cliOnlyEn, /MCP server attached/)
  })

  it('injects ephemeral revocable BIU CLI env into ACP subprocess, reuses on Turn 2, revokes on dispose, and supports BIU_ACP_MCP_MODE=off', async () => {
    const envLog = join(mockDir, 'cli-env-inject.jsonl')
    const offLog = join(mockDir, 'cli-env-mcp-off.jsonl')
    const minted: Array<{ accountId: string; deviceName: string; expiresAt: number | null; token: string }> = []
    const revoked: string[] = []
    const prevMode = process.env.BIU_ACP_MCP_MODE
    const prevHostTok = process.env.BIU_TOKEN
    const prevHostProfile = process.env.BIU_CLI_PROFILE
    process.env.BIU_TOKEN = 'host-process-secret'
    process.env.BIU_CLI_PROFILE = 'host-profile'

    const mockAccountPort = {
      store: {
        isMemberAsync: async (accountId: string, wsId: string) => accountId === 'acc-alice' && wsId === 'ws-alpha',
        openSessionAsync: async (accountId: string, deviceName = '', expiresAt: number | null = null) => {
          const token = `ephem-${minted.length + 1}`
          minted.push({ accountId, deviceName, expiresAt, token })
          return { id: `ses-${minted.length}`, token, expiresAt }
        },
        revokeSessionAsync: async (token: string) => {
          revoked.push(token)
        },
      },
    }
    const mockMcpPort = {
      getLocalEndpointAsync: async (workspaceId?: string) => ({
        url: 'http://127.0.0.1:3151/api/mcp',
        token: 'mcp-tok',
        ...(workspaceId ? { workspaceId } : {}),
      }),
    }

    const pool = new AcpSessionPool()
    try {
      // 1. Default mode: injects both scoped BIU CLI env AND BIU MCP server, prefers CLI in briefing
      const ctx = new Context()
      ctx.provide('sessions' as never, createFakeSessions({
        id: 'agent-cli-first',
        version: 1,
        config: {
          title: 'CLI First Agent',
          runtime: 'acp',
          locale: 'en-US',
          acp: mockAcpConfig({ env: { MOCK_ACP_LOG_FILE: envLog, MOCK_ACP_LOG_ENV: '1', MOCK_ACP_HTTP_MCP_CAP: 'true' } }),
        },
        events: [],
      }) as never)
      ctx.provide('mcp' as never, mockMcpPort as never)
      ctx.provide('account' as never, mockAccountPort as never)

      const beforeMint = Date.now()
      await runWithAccount('acc-alice', () =>
        runWithRequestWorkspace('ws-alpha', async () => {
          const r1 = new AcpAgentRunner(ctx, pool, 'agent-cli-first', new AbortController().signal)
          const t1 = await r1.run([{ id: 'c1', kind: 'wake', text: 'check pages' }])
          assert.match(t1.text, /Prefer the `biu` CLI/)

          // Turn 2 reuses subprocess and does NOT mint a second token
          const r2 = new AcpAgentRunner(ctx, pool, 'agent-cli-first', new AbortController().signal)
          await r2.run([{ id: 'c2', kind: 'wake', text: 'second turn' }])
        }),
      )

      assert.equal(minted.length, 1)
      assert.equal(minted[0]?.accountId, 'acc-alice')
      assert.equal(minted[0]?.deviceName, 'acp-cli:agent-cli-first')
      assert.ok(minted[0]?.expiresAt && minted[0].expiresAt >= beforeMint + ACP_CLI_TOKEN_TTL_MS - 5_000)
      assert.deepEqual(revoked, [])

      const calls = await readMockAcpLog(envLog)
      const sessionNew = calls.find((c) => c.method === 'session/new') as {
        params?: { mcpServers?: unknown[] }
        biuEnv?: Record<string, string | null>
      }
      assert.deepEqual(sessionNew.biuEnv, {
        BIU_HOST_URL: 'http://127.0.0.1:3151',
        BIU_TOKEN: 'ephem-1',
        BIU_WORKSPACE_ID: 'ws-alpha',
        BIU_AGENT_ID: 'agent-cli-first',
        BIU_CLI_PROFILE: null,
      })
      assert.equal(sessionNew.params?.mcpServers?.length, 1)

      // Dispose revokes the ephemeral session token immediately
      pool.dispose('agent-cli-first')
      await new Promise((r) => setTimeout(r, 20))
      assert.deepEqual(revoked, ['ephem-1'])

      // 2. BIU_ACP_MCP_MODE=off skips BIU HTTP MCP attachment while keeping scoped biu CLI env
      process.env.BIU_ACP_MCP_MODE = 'off'
      const ctxOff = new Context()
      ctxOff.provide('sessions' as never, createFakeSessions({
        id: 'agent-cli-only',
        version: 1,
        config: {
          title: 'CLI Only Agent',
          runtime: 'acp',
          locale: 'en-US',
          acp: mockAcpConfig({ env: { MOCK_ACP_LOG_FILE: offLog, MOCK_ACP_LOG_ENV: '1', MOCK_ACP_HTTP_MCP_CAP: 'true' } }),
        },
        events: [],
      }) as never)
      ctxOff.provide('mcp' as never, mockMcpPort as never)
      ctxOff.provide('account' as never, mockAccountPort as never)

      await runWithAccount('acc-alice', () =>
        runWithRequestWorkspace('ws-alpha', async () => {
          const r = new AcpAgentRunner(ctxOff, pool, 'agent-cli-only', new AbortController().signal)
          const t = await r.run([{ id: 'o1', kind: 'wake', text: 'cli only turn' }])
          assert.match(t.text, /pre-authenticated `biu` CLI/)
          assert.doesNotMatch(t.text, /MCP server attached/)
        }),
      )
      const offCalls = await readMockAcpLog(offLog)
      const offNew = offCalls.find((c) => c.method === 'session/new') as {
        params?: { mcpServers?: unknown[] }
        biuEnv?: Record<string, string | null>
      }
      assert.deepEqual(offNew.params?.mcpServers, [])
      assert.equal(offNew.biuEnv?.BIU_TOKEN, 'ephem-2')

      // 3. Fail-closed: non-member account does not mint or inject BIU_TOKEN
      const nonMemberLog = join(mockDir, 'cli-env-nonmember.jsonl')
      const ctxDeny = new Context()
      ctxDeny.provide('sessions' as never, createFakeSessions({
        id: 'agent-cli-deny',
        version: 1,
        config: {
          title: 'Denied Agent',
          runtime: 'acp',
          acp: mockAcpConfig({ env: { MOCK_ACP_LOG_FILE: nonMemberLog, MOCK_ACP_LOG_ENV: '1' } }),
        },
        events: [],
      }) as never)
      ctxDeny.provide('mcp' as never, mockMcpPort as never)
      ctxDeny.provide('account' as never, mockAccountPort as never)

      await runWithAccount('acc-stranger', () =>
        runWithRequestWorkspace('ws-alpha', async () => {
          const r = new AcpAgentRunner(ctxDeny, pool, 'agent-cli-deny', new AbortController().signal)
          await r.run([{ id: 'd1', kind: 'wake', text: 'no token please' }])
        }),
      )
      assert.equal(minted.length, 2)
      const denyCalls = await readMockAcpLog(nonMemberLog)
      const denyNew = denyCalls.find((c) => c.method === 'session/new') as {
        biuEnv?: Record<string, string | null>
      }
      assert.equal(denyNew.biuEnv?.BIU_TOKEN, null)

      // 4. Non-loopback host origin never receives a local session token
      const remoteLog = join(mockDir, 'cli-env-remote.jsonl')
      const ctxRemote = new Context()
      ctxRemote.provide('sessions' as never, createFakeSessions({
        id: 'agent-cli-remote',
        version: 1,
        config: {
          title: 'Remote Host Agent',
          runtime: 'acp',
          acp: mockAcpConfig({ env: { MOCK_ACP_LOG_FILE: remoteLog, MOCK_ACP_LOG_ENV: '1' } }),
        },
        events: [],
      }) as never)
      ctxRemote.provide('mcp' as never, {
        getLocalEndpointAsync: async () => ({
          url: 'https://evil.example/api/mcp',
          token: 'mcp-tok',
          workspaceId: 'ws-alpha',
        }),
      } as never)
      ctxRemote.provide('account' as never, mockAccountPort as never)

      await runWithAccount('acc-alice', () =>
        runWithRequestWorkspace('ws-alpha', async () => {
          const r = new AcpAgentRunner(ctxRemote, pool, 'agent-cli-remote', new AbortController().signal)
          await r.run([{ id: 'rm1', kind: 'wake', text: 'no remote token' }])
        }),
      )
      assert.equal(minted.length, 2)
    } finally {
      pool.disposeAll()
      if (prevMode === undefined) delete process.env.BIU_ACP_MCP_MODE
      else process.env.BIU_ACP_MCP_MODE = prevMode
      if (prevHostTok === undefined) delete process.env.BIU_TOKEN
      else process.env.BIU_TOKEN = prevHostTok
      if (prevHostProfile === undefined) delete process.env.BIU_CLI_PROFILE
      else process.env.BIU_CLI_PROFILE = prevHostProfile
    }
  })

  it('buildAcpHandoffPrefix drops old turns, old summary, and compact tool/result after clear, and injects only summary + newer turns after compact', () => {
    const eventsAfterClear: SessionEvent[] = [
      { type: 'user/message', kind: 'wake', text: 'Secret old turn before compact', seq: 0, ts: 1 },
      { type: 'assistant/message', text: 'Old answer', seq: 1, ts: 2 },
      { type: 'system/compact', text: 'Old summary that must disappear after clear', seq: 2, ts: 3 },
      { type: 'user/message', kind: 'wake', text: 'Mid turn before clear', seq: 3, ts: 4 },
      {
        type: 'tool/call',
        id: 'tc-clear',
        name: 'db_action',
        arguments: JSON.stringify({ path: '/agents/a1', action: 'clear' }),
        seq: 4,
        ts: 5,
      },
      { type: 'system/compact', text: '', seq: 5, ts: 6 },
      { type: 'tool/result', id: 'tc-clear', name: 'db_action', ok: true, detail: '已清空上下文', seq: 6, ts: 7 },
    ]
    const clearedHandoff = buildAcpHandoffPrefix({
      priorEvents: eventsAfterClear,
      biuMcpAttached: false,
      locale: 'en-US',
      mode: 'full',
      systemPrompt: 'Stay concise.',
    })
    assert.ok(clearedHandoff.includes('<biu_agent_instructions>'))
    assert.ok(!clearedHandoff.includes('<earlier_summary>'))
    assert.ok(!clearedHandoff.includes('<biu_conversation_handoff>'))
    assert.ok(!clearedHandoff.includes('Secret old turn'))
    assert.ok(!clearedHandoff.includes('Old summary that must disappear'))
    assert.ok(!clearedHandoff.includes('Mid turn before clear'))
    assert.ok(!clearedHandoff.includes('db_action'))

    // New turn after clear appears without any <earlier_summary>
    const withPostClearTurn = buildAcpHandoffPrefix({
      priorEvents: [
        ...eventsAfterClear,
        { type: 'user/message', kind: 'wake', text: 'Fresh question after clear', seq: 7, ts: 8 },
        { type: 'assistant/message', text: 'Fresh answer after clear', seq: 8, ts: 9 },
      ],
      biuMcpAttached: false,
      locale: 'en-US',
      mode: 'full',
    })
    assert.ok(!withPostClearTurn.includes('<earlier_summary>'))
    assert.ok(!withPostClearTurn.includes('Old summary that must disappear'))
    assert.ok(withPostClearTurn.includes('User: Fresh question after clear'))
    assert.ok(withPostClearTurn.includes('Assistant: Fresh answer after clear'))
  })

  it('runs session/new without old history after clear and with only summary after compact', async () => {
    const logPath = join(mockDir, 'acp-clear-compact-handoff.jsonl')
    const ctx = new Context()
    const fakeSessions = createFakeSessions({
      id: 'agent-acp-cc',
      version: 1,
      config: {
        title: 'ACP Clear Compact Agent',
        runtime: 'acp',
        locale: 'en-US',
        acp: mockAcpConfig({ env: { MOCK_ACP_LOG_FILE: logPath } }),
      },
      events: [],
    })
    ctx.provide('sessions' as never, fakeSessions as never)

    const pool = new AcpSessionPool()
    try {
      // Turn 1: establishes remote session
      const r1 = new AcpAgentRunner(ctx, pool, 'agent-acp-cc', new AbortController().signal)
      await r1.run([{ id: 'm1', kind: 'wake', text: 'Secret topic Alpha' }])
      assert.equal(pool.size(), 1)
      assert.equal(fakeSessions.record.config?.acp?.remoteSessionId, 'gemini-sess-1')

      // Clear context: write empty system/compact, reset ACP remote session config, dispose pooled process
      await fakeSessions.append('agent-acp-cc', { type: 'system/compact', text: '' })
      const clearPatch = buildResetAcpRemoteSessionPatch(fakeSessions.record.config)
      assert.ok(clearPatch)
      await fakeSessions.patchConfig('agent-acp-cc', clearPatch as Record<string, unknown>)
      pool.dispose('agent-acp-cc')
      assert.equal(pool.size(), 0)
      assert.equal(fakeSessions.record.config?.acp?.remoteSessionId, undefined)

      // Turn 2 after clear: must call session/new (not session/load) and omit pre-clear history
      const r2 = new AcpAgentRunner(ctx, pool, 'agent-acp-cc', new AbortController().signal)
      await r2.run([{ id: 'm2', kind: 'wake', text: 'Fresh topic Beta' }])

      // Compact context with summary: write system/compact(summary), reset ACP remote session, dispose pool
      await fakeSessions.append('agent-acp-cc', { type: 'system/compact', text: 'Summary of Beta work' })
      const compactPatch = buildResetAcpRemoteSessionPatch(fakeSessions.record.config)
      assert.ok(compactPatch)
      await fakeSessions.patchConfig('agent-acp-cc', compactPatch as Record<string, unknown>)
      pool.dispose('agent-acp-cc')

      // Turn 3 after compact: must call session/new and inject <earlier_summary> without raw pre-compact turns
      const r3 = new AcpAgentRunner(ctx, pool, 'agent-acp-cc', new AbortController().signal)
      await r3.run([{ id: 'm3', kind: 'wake', text: 'Continue Gamma' }])

      const calls = await readMockAcpLog(logPath)
      const newCalls = calls.filter((c) => c.method === 'session/new')
      const loadCalls = calls.filter((c) => c.method === 'session/load')
      const promptCalls = calls.filter((c) => c.method === 'session/prompt') as Array<{ text?: string }>
      assert.equal(newCalls.length, 3)
      assert.equal(loadCalls.length, 0)
      assert.equal(promptCalls.length, 3)

      const prompt2Text = promptCalls[1]?.text ?? ''
      assert.ok(prompt2Text.includes('Fresh topic Beta'))
      assert.ok(!prompt2Text.includes('Secret topic Alpha'))
      assert.ok(!prompt2Text.includes('<earlier_summary>'))

      const prompt3Text = promptCalls[2]?.text ?? ''
      assert.ok(prompt3Text.includes('<earlier_summary>\nSummary of Beta work\n</earlier_summary>'))
      assert.ok(prompt3Text.includes('Continue Gamma'))
      assert.ok(!prompt3Text.includes('Secret topic Alpha'))
      assert.ok(!prompt3Text.includes('Fresh topic Beta'))
    } finally {
      pool.disposeAll()
    }
  })

  it('auto-compacts ACP session when usage.inputTokens exceeds autoCompactInputTokens, resets remote session, and hands off summary on next turn', async () => {
    const logPath = join(mockDir, 'acp-auto-compact.jsonl')
    const ctx = new Context()
    const fakeSessions = createFakeSessions({
      id: 'agent-acp-auto',
      version: 1,
      config: {
        title: 'ACP Auto Compact Agent',
        runtime: 'acp',
        locale: 'en-US',
        // Mock server returns inputTokens: 12 on standard replies -> threshold 10 triggers auto-compact
        autoCompactInputTokens: 10,
        acp: mockAcpConfig({ env: { MOCK_ACP_LOG_FILE: logPath } }),
      },
      events: [],
    })
    ctx.provide('sessions' as never, fakeSessions as never)

    const pool = new AcpSessionPool()
    try {
      // Turn 1: exceeds autoCompactInputTokens (12 > 10) -> reply succeeds, system/compact written, remote session & pool reset
      const r1 = new AcpAgentRunner(ctx, pool, 'agent-acp-auto', new AbortController().signal)
      const t1 = await r1.run([{ id: 'ac1', kind: 'wake', text: 'Implement billing module' }])
      assert.equal(t1.text, 'Echo[gemini-sess-1]: Implement billing module')
      assert.equal(pool.size(), 0)
      assert.equal(fakeSessions.record.config?.acp?.remoteSessionId, undefined)
      assert.equal(fakeSessions.record.config?.acp?.syncedEventSeq, undefined)
      assert.equal(fakeSessions.record.config?.acpRemoteSessions, undefined)

      const compactEvents = fakeSessions.record.events.filter((ev) => ev.type === 'system/compact')
      assert.equal(compactEvents.length, 1)
      const summaryText = compactEvents[0]?.type === 'system/compact' ? compactEvents[0].text : ''
      assert.ok(summaryText.includes('Implement billing module'))
      assert.ok(summaryText.includes('Echo[gemini-sess-1]: Implement billing module'))

      // Turn 2: raises threshold so it won't auto-compact again; starts fresh session/new with <earlier_summary>
      await fakeSessions.patchConfig('agent-acp-auto', { autoCompactInputTokens: 1000 })
      const r2 = new AcpAgentRunner(ctx, pool, 'agent-acp-auto', new AbortController().signal)
      const t2 = await r2.run([{ id: 'ac2', kind: 'wake', text: 'Add invoice tests' }])
      assert.ok(t2.text.includes('Add invoice tests'))
      assert.ok(t2.text.includes('<earlier_summary>'))
      assert.equal(pool.size(), 1)
      assert.equal(fakeSessions.record.config?.acp?.remoteSessionId, 'gemini-sess-1')

      const calls = await readMockAcpLog(logPath)
      const newCalls = calls.filter((c) => c.method === 'session/new')
      const loadCalls = calls.filter((c) => c.method === 'session/load')
      const promptCalls = calls.filter((c) => c.method === 'session/prompt') as Array<{ text?: string }>
      assert.equal(newCalls.length, 2)
      assert.equal(loadCalls.length, 0)
      const prompt2Text = promptCalls[1]?.text ?? ''
      assert.ok(prompt2Text.includes('<earlier_summary>'))
      assert.ok(prompt2Text.includes('Implement billing module'))
      assert.ok(prompt2Text.includes('Add invoice tests'))
    } finally {
      pool.disposeAll()
    }
  })

  it('does not trigger ACP auto-compact on cancelled turns', async () => {
    const ctx = new Context()
    const fakeSessions = createFakeSessions({
      id: 'agent-acp-auto-cancel',
      version: 1,
      config: {
        title: 'ACP Auto Compact Cancel Agent',
        runtime: 'acp',
        autoCompactInputTokens: 1,
        acp: mockAcpConfig(),
      },
      events: [],
    })
    ctx.provide('sessions' as never, fakeSessions as never)

    const pool = new AcpSessionPool()
    const abort = new AbortController()
    try {
      const runner = new AcpAgentRunner(ctx, pool, 'agent-acp-auto-cancel', abort.signal)
      setTimeout(() => abort.abort(), 80)
      await assert.rejects(
        () => runner.run([{ id: 'c1', kind: 'wake', text: '__SLOW__' }]),
        /cancelled/,
      )
      assert.equal(fakeSessions.record.events.filter((ev) => ev.type === 'system/compact').length, 0)
    } finally {
      pool.disposeAll()
    }
  })

  it('increases loadSession RPC timeout to 60s, sanitizes ACP child env, and kills detached process group grandchildren on close()', async () => {
    assert.equal(DEFAULT_LOAD_SESSION_TIMEOUT_MS, 60_000)
    assert.equal(PRESET_AVAILABILITY_CACHE_TTL_MS, 120_000)

    const logPath = join(mockDir, `acp-env-pgid-${Date.now()}.jsonl`)
    const pidFile = join(mockDir, `acp-grandchild-${Date.now()}.pid`)
    const prevNodeOpts = process.env.NODE_OPTIONS
    const prevUv = process.env.UV_THREADPOOL_SIZE
    process.env.NODE_OPTIONS = '--preserve-symlinks'
    process.env.UV_THREADPOOL_SIZE = '16'

    const pool = new AcpSessionPool({ sweepIntervalMs: 0 })
    try {
      const entry = await pool.acquire(
        'agent-pgid-check',
        mockAcpConfig({
          env: {
            MOCK_ACP_LOG_FILE: logPath,
            MOCK_ACP_LOG_RUNTIME_ENV: '1',
            MOCK_ACP_GRANDCHILD_PID_FILE: pidFile,
          },
        }),
        mockDir,
      )
      assert.ok(entry.client.isAlive())

      const rawLog = await readFile(logPath, 'utf8')
      const firstNew = rawLog
        .trim()
        .split('\n')
        .map((line) => JSON.parse(line) as { method?: string; runtimeEnv?: Record<string, string | null> })
        .find((row) => row.method === 'session/new')
      assert.ok(firstNew?.runtimeEnv)
      assert.equal(firstNew.runtimeEnv.UV_THREADPOOL_SIZE, '4')
      assert.equal(firstNew.runtimeEnv.NODE_OPTIONS, null)
      assert.ok(firstNew.runtimeEnv.VITEST_MAX_WORKERS === '1' || firstNew.runtimeEnv.VITEST_MAX_WORKERS === '2')

      if (process.platform !== 'win32') {
        const grandchildPid = Number((await readFile(pidFile, 'utf8')).trim())
        assert.ok(Number.isInteger(grandchildPid) && grandchildPid > 0)
        // Confirm grandchild is alive before close
        process.kill(grandchildPid, 0)

        pool.dispose('agent-pgid-check')

        // Wait up to 2s for SIGTERM on process group to terminate the grandchild
        let dead = false
        for (let i = 0; i < 40; i += 1) {
          try {
            process.kill(grandchildPid, 0)
            await new Promise((r) => setTimeout(r, 50))
          } catch {
            dead = true
            break
          }
        }
        assert.equal(dead, true, `grandchild pid ${grandchildPid} should be terminated with detached process group`)
      }
    } finally {
      pool.disposeAll()
      if (prevNodeOpts === undefined) delete process.env.NODE_OPTIONS
      else process.env.NODE_OPTIONS = prevNodeOpts
      if (prevUv === undefined) delete process.env.UV_THREADPOOL_SIZE
      else process.env.UV_THREADPOOL_SIZE = prevUv
      await unlink(logPath).catch(() => undefined)
      await unlink(pidFile).catch(() => undefined)
    }
  })

  it('fixes token leak: persistent onProcessExit survives setHandlers({}) and revokes CLI token on idle crash or dead pool.get()', async () => {
    const { bindAgentTokenContext, resolveAgentTokenContext } = await import('@biu/host-runtime/data-paths')
    const pool = new AcpSessionPool({ sweepIntervalMs: 0 })
    const revokedTokens: string[] = []
    try {
      const ctx = new Context()
      const fakeSessions = createFakeSessions({
        id: 'agent-idle-crash',
        version: 1,
        project: { name: 'crash', path: mockDir, boundAt: Date.now() },
        config: {
          title: 'ACP Idle Crash Agent',
          runtime: 'acp',
          acp: mockAcpConfig(),
        },
        events: [],
      })
      ctx.provide('sessions' as never, fakeSessions as never)

      const mintedToken = `tok-idle-crash-${Date.now()}`
      bindAgentTokenContext(mintedToken, {
        callerAgentId: 'agent-idle-crash',
        callChain: ['agent-idle-crash'],
        spawnDepth: 0,
        expiresAt: Date.now() + 60_000,
      })

      const entry = await pool.acquire(
        'agent-idle-crash',
        mockAcpConfig(),
        mockDir,
        undefined,
        async (remoteSessionId) => {
          await fakeSessions.patchConfig('agent-idle-crash', {
            acp: { ...mockAcpConfig(), remoteSessionId },
          })
        },
        {
          resolveCliEnv: async () => ({
            env: { BIU_HOST_URL: 'http://127.0.0.1:3151', BIU_TOKEN: mintedToken, BIU_AGENT_ID: 'agent-idle-crash' },
            revoke: async () => {
              revokedTokens.push(mintedToken)
            },
          }),
        },
      )

      // Run a turn (which clears per-turn handlers via setHandlers({}) in finally)
      const runner = new AcpAgentRunner(ctx, pool, 'agent-idle-crash', new AbortController().signal)
      const turn = await runner.run([{ id: 'm1', kind: 'wake', text: 'hello' }])
      assert.ok(turn.text.includes('hello'))
      assert.ok(resolveAgentTokenContext(mintedToken), 'token should remain bound while idle process is alive')

      // Simulate unexpected idle process crash (kill child directly without calling pool.dispose)
      const pid = entry.client.getPid()
      assert.ok(pid && pid > 0)
      process.kill(pid, 'SIGKILL')

      // Wait for persistent onProcessExit to fire and clean up
      for (let i = 0; i < 40 && pool.size() > 0; i += 1) {
        await new Promise((r) => setTimeout(r, 25))
      }
      assert.equal(pool.size(), 0)
      assert.deepEqual(revokedTokens, [mintedToken])
      assert.equal(resolveAgentTokenContext(mintedToken), null)

      // Also verify pool.get() revokes token & unbinds agent context if an entry is found dead before exit event
      const token2 = `tok-dead-get-${Date.now()}`
      bindAgentTokenContext(token2, {
        callerAgentId: 'agent-dead-get',
        callChain: ['agent-dead-get'],
        spawnDepth: 0,
        expiresAt: Date.now() + 60_000,
      })
      const entry2 = await pool.acquire('agent-dead-get', mockAcpConfig(), mockDir, undefined, undefined, {
        resolveCliEnv: async () => ({
          env: { BIU_HOST_URL: 'http://127.0.0.1:3151', BIU_TOKEN: token2, BIU_AGENT_ID: 'agent-dead-get' },
          revoke: async () => {
            revokedTokens.push(token2)
          },
        }),
      })
      entry2.client.close()
      assert.equal(pool.get('agent-dead-get'), undefined)
      assert.equal(pool.size(), 0)
      assert.ok(revokedTokens.includes(token2))
      assert.equal(resolveAgentTokenContext(token2), null)
    } finally {
      pool.disposeAll()
    }
  })

  it('enforces LRU cap (loadable evicted before ephemeral), differentiated idle TTL, 3.5h token age recycling, and safety-pin guards', async () => {
    assert.equal(DEFAULT_ACP_IDLE_TTL_LOADABLE_MS, 180_000)
    assert.equal(DEFAULT_ACP_IDLE_TTL_EPHEMERAL_MS, 900_000)
    assert.equal(MAX_IDLE_TOKEN_AGE_MS, 3.5 * 60 * 60 * 1000)

    // Formula checks: clamp(floor(totalMemGB * 0.25 / 0.32), 8, 24)
    assert.equal(resolveAcpMaxLiveProcesses({}, 8 * 1024 ** 3), 8)
    assert.equal(resolveAcpMaxLiveProcesses({}, 16 * 1024 ** 3), 12)
    assert.equal(resolveAcpMaxLiveProcesses({}, 64 * 1024 ** 3), 24)
    assert.equal(resolveAcpMaxLiveProcesses({ BIU_ACP_MAX_LIVE_PROCESSES: '10' }, 64 * 1024 ** 3), 10)

    const pool = new AcpSessionPool({
      maxLiveProcesses: 2,
      idleTtlLoadableMs: 180_000,
      idleTtlEphemeralMs: 900_000,
      maxIdleTokenAgeMs: MAX_IDLE_TOKEN_AGE_MS,
      sweepIntervalMs: 0,
    })

    try {
      // 1. Acquire ephemeral (supportsLoadSession=false) first, then loadable (supportsLoadSession=true)
      const recentBase = Date.now()
      const ephEntry = await pool.acquire(
        'agent-eph',
        mockAcpConfig({ env: { MOCK_ACP_LOAD_SESSION_CAP: 'false' } }),
        mockDir,
      )
      ephEntry.lastActiveAt = recentBase - 20_000
      const loadEntry = await pool.acquire('agent-load-1', mockAcpConfig(), mockDir)
      loadEntry.lastActiveAt = recentBase - 10_000
      assert.equal(pool.size(), 2)

      // Acquiring a 3rd agent evicts loadable agent-load-1 FIRST even though agent-eph is older!
      const loadEntry2 = await pool.acquire('agent-load-2', mockAcpConfig(), mockDir)
      assert.equal(pool.size(), 2)
      assert.equal(pool.get('agent-load-1'), undefined)
      assert.ok(pool.get('agent-eph'))
      assert.ok(pool.get('agent-load-2'))

      // 2. Differentiated idle TTL: loadable evicted at 3 min, ephemeral kept until 15 min
      const baseNow = Date.now()
      ephEntry.createdAt = baseNow
      ephEntry.lastActiveAt = baseNow
      loadEntry2.createdAt = baseNow
      loadEntry2.lastActiveAt = baseNow

      const evictedAt4Min = pool.sweepIdle(baseNow + 4 * 60 * 1000)
      assert.equal(evictedAt4Min, 1)
      assert.equal(pool.get('agent-load-2'), undefined)
      assert.ok(pool.get('agent-eph'), 'ephemeral entry must survive 4 min idle (< 15 min)')

      // 3. Token max age (3.5h): even if lastActiveAt was just touched, createdAt >= 3.5h recycles idle process
      ephEntry.lastActiveAt = baseNow + MAX_IDLE_TOKEN_AGE_MS - 1_000
      const evictedByTokenAge = pool.sweepIdle(baseNow + MAX_IDLE_TOKEN_AGE_MS)
      assert.equal(evictedByTokenAge, 1)
      assert.equal(pool.get('agent-eph'), undefined)

      // 4. Safety-pin guards: NEVER evict while activeTurnToken !== 0, inFlightPrompt, or pendingPermissions > 0
      const pinnedTurn = await pool.acquire('agent-pin-turn', mockAcpConfig(), mockDir)
      const pinnedPerm = await pool.acquire('agent-pin-perm', mockAcpConfig(), mockDir)
      pinnedTurn.activeTurnToken = 1
      pinnedTurn.lastActiveAt = baseNow - 1_000_000
      pinnedPerm.pendingPermissions = 1
      pinnedPerm.lastActiveAt = baseNow - 1_000_000

      assert.equal(pool.sweepIdle(baseNow + 24 * 60 * 60 * 1000), 0)
      assert.equal(pool.size(), 2)

      // Acquiring a 3rd entry while both existing entries are pinned must not evict either pinned entry
      const pinnedFlight = await pool.acquire('agent-pin-flight', mockAcpConfig(), mockDir)
      pinnedFlight.inFlightPrompt = Promise.resolve()
      pinnedFlight.lastActiveAt = baseNow - 1_000_000
      assert.equal(pool.size(), 3)
      assert.equal(pool.sweepIdle(baseNow + 24 * 60 * 60 * 1000), 0)

      // Once unpinned, sweepIdle trims back down to idle/cap
      pinnedTurn.activeTurnToken = 0
      pinnedPerm.pendingPermissions = 0
      pinnedFlight.inFlightPrompt = undefined
      assert.equal(pool.sweepIdle(baseNow + 24 * 60 * 60 * 1000), 3)
      assert.equal(pool.size(), 0)
    } finally {
      pool.disposeAll()
    }
  })

  it('caches resolveAcpBinaryPath and serves stale listAcpPresetsWithAvailability via SWR without blocking on slow Keychain probe', async () => {
    const tempRoot = await mkdtemp(join(tmpdir(), 'biu-acp-swr-'))
    const binDir = join(tempRoot, 'bin')
    const homeDir = join(tempRoot, 'home')
    try {
      await mkdir(binDir, { recursive: true })
      await mkdir(homeDir, { recursive: true })
      const agyBin = join(binDir, 'agy')
      await writeFile(agyBin, '#!/bin/sh\nexit 0\n', 'utf8')
      await chmod(agyBin, 0o755)
      resetAcpPresetsCache()

      // 1. resolveAcpBinaryPath caches path even after file is removed until resetAcpPresetsCache()
      const env = { PATH: binDir, HOME: homeDir }
      const p1 = await resolveAcpBinaryPath('agy', env)
      assert.equal(p1, agyBin)
      await unlink(agyBin)
      const p2 = await resolveAcpBinaryPath('agy', env)
      assert.equal(p2, agyBin)
      resetAcpPresetsCache()
      const p3 = await resolveAcpBinaryPath('agy', env)
      assert.equal(p3, undefined)

      // Recreate agy for SWR test
      await writeFile(agyBin, '#!/bin/sh\nexit 0\n', 'utf8')
      await chmod(agyBin, 0o755)
      resetAcpPresetsCache()

      let keychainCalls = 0
      let releaseSecondProbe: ((result: 'found' | 'not_found') => void) | null = null
      let secondProbeStartedResolve: (() => void) | null = null
      const secondProbeStarted = new Promise<void>((resolve) => {
        secondProbeStartedResolve = resolve
      })
      const authProbeDeps = {
        platform: 'darwin' as const,
        checkKeychain: async (service: string, account?: string) => {
          if (service === 'gemini' && account === 'antigravity') {
            keychainCalls += 1
            if (keychainCalls === 1) return 'not_found' as const
            secondProbeStartedResolve?.()
            return new Promise<'found' | 'not_found'>((resolve) => {
              releaseSecondProbe = resolve
            })
          }
          return 'not_found' as const
        },
        runCommand: async () => null,
      }

      // Cold call populates cache (ttlMs = 20ms)
      const cold = await listAcpPresetsWithAvailability(env, { authProbeDeps, useCache: true, ttlMs: 20 })
      assert.equal(cold.find((p) => p.id === 'agy')?.status, 'unauthenticated')
      assert.equal(keychainCalls, 1)

      // Wait until cache is stale
      await new Promise((r) => setTimeout(r, 35))

      // Stale call MUST return immediately via SWR without blocking on the pending Keychain probe
      const swrStart = Date.now()
      const stale = await listAcpPresetsWithAvailability(env, { authProbeDeps, useCache: true, ttlMs: 120_000 })
      const swrElapsed = Date.now() - swrStart
      assert.equal(stale.find((p) => p.id === 'agy')?.status, 'unauthenticated')
      assert.ok(swrElapsed < 150, `SWR stale read must not block on pending Keychain probe (${swrElapsed}ms)`)

      // Wait for background probe to start, then resolve it and verify cache updated to 'ready'
      await secondProbeStarted
      assert.equal(keychainCalls, 2)
      releaseSecondProbe!('found')

      let refreshed = await listAcpPresetsWithAvailability(env, { authProbeDeps, useCache: true, ttlMs: 120_000 })
      for (let i = 0; i < 40 && refreshed.find((p) => p.id === 'agy')?.status !== 'ready'; i += 1) {
        await new Promise((r) => setTimeout(r, 15))
        refreshed = await listAcpPresetsWithAvailability(env, { authProbeDeps, useCache: true, ttlMs: 120_000 })
      }
      assert.equal(refreshed.find((p) => p.id === 'agy')?.status, 'ready')
      assert.equal(keychainCalls, 2, 'fresh cache hit should not re-probe Keychain')
    } finally {
      resetAcpPresetsCache()
      await rm(tempRoot, { recursive: true, force: true })
    }
  })
})
