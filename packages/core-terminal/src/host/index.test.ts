import assert from 'node:assert/strict'
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs'
import { homedir, tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, test } from 'vitest'
import { Context } from 'cordis'
import type { IPty } from 'node-pty'
import { buildCliRemoteSessionPatch } from '@biu/host-sessions/acp'
import { augmentCliCommandWithResume, isSafeCliSessionId } from '../shared/index.ts'
import { apply, resolveBiuCliTarget, validateCliSyncTranscriptPath } from './index.ts'
import { TerminalPtyPool, type PtySignalEvent, type PtySpawnFn } from './pty-pool.ts'
import { buildBiuCliEnv, buildBiuTerminalContextEnv, buildTerminalEnv, normalizeBiuHostUrl } from './shell-env.ts'
import {
  TerminalCliSyncManager,
  type IngestCliHookInput,
  type IngestCliHookResult,
  type RegisterTerminalSyncInput,
} from './cli-transcript-sync.ts'

class MockPty implements IPty {
  pid: number
  cols: number
  rows: number
  process = 'mock-shell'
  handleFlowControl = false
  writes: string[] = []
  killed = false
  private dataListeners = new Set<(data: string) => void>()
  private exitListeners = new Set<(e: { exitCode: number; signal?: number }) => void>()

  constructor(pid: number, cols: number, rows: number) {
    this.pid = pid
    this.cols = cols
    this.rows = rows
  }

  onData = (listener: (data: string) => void) => {
    this.dataListeners.add(listener)
    return { dispose: () => this.dataListeners.delete(listener) }
  }

  onExit = (listener: (e: { exitCode: number; signal?: number }) => void) => {
    this.exitListeners.add(listener)
    return { dispose: () => this.exitListeners.delete(listener) }
  }

  write(data: string): void {
    this.writes.push(data)
  }

  resize(columns: number, rows: number): void {
    this.cols = columns
    this.rows = rows
  }

  clear(): void {}

  kill(): void {
    this.killed = true
  }

  pause(): void {}
  resume(): void {}

  emitData(data: string): void {
    for (const fn of this.dataListeners) fn(data)
  }

  emitExit(exitCode: number, signal?: number): void {
    for (const fn of this.exitListeners) fn({ exitCode, signal })
  }
}

function createMockSpawn() {
  const created: MockPty[] = []
  const spawnedEnv: Array<Record<string, string | undefined>> = []
  let pidSeq = 1000
  const spawnFn: PtySpawnFn = (_file, _args, options) => {
    const pty = new MockPty(++pidSeq, options.cols ?? 80, options.rows ?? 24)
    created.push(pty)
    spawnedEnv.push({ ...(options.env ?? {}) })
    return pty
  }
  return { created, spawnedEnv, spawnFn }
}

describe('TerminalPtyPool', () => {
  test('creates, reuses, replays output, resizes, renames with lock, and destroys sessions', () => {
    const { created, spawnFn } = createMockSpawn()
    const pool = new TerminalPtyPool({ spawnFn, maxReplayBytes: 64 })

    const session = pool.createOrGet({ id: 'pane-1', cols: 120, rows: 36 })
    assert.equal(session.id, 'pane-1')
    assert.equal(session.cols, 120)
    assert.equal(session.rows, 36)
    assert.equal(session.titleLocked, false)
    assert.equal(created.length, 1)

    // Reusing existing id does not spawn a duplicate PTY
    const reused = pool.createOrGet({ id: 'pane-1', cols: 90, rows: 28 })
    assert.equal(reused.pid, session.pid)
    assert.equal(created.length, 1)
    assert.equal(created[0].cols, 90)
    assert.equal(created[0].rows, 28)

    // OSC title updates when unlocked
    const events: string[] = []
    const attached = pool.attach('pane-1', (ev) => {
      if (ev.type === 'title') events.push(`title:${ev.title}`)
      if (ev.type === 'output') events.push(`out:${ev.data}`)
    })
    assert.ok(attached)

    created[0].emitData('\x1b]0;~/project\x07hello ')
    assert.equal(pool.get('pane-1')?.title, '~/project')
    assert.ok(events.includes('title:~/project'))

    // Manual rename locks title against subsequent OSC sequences
    const renamed = pool.rename('pane-1', 'My Build Shell', true)
    assert.equal(renamed?.title, 'My Build Shell')
    assert.equal(renamed?.titleLocked, true)

    created[0].emitData('\x1b]2;zsh\x07world')
    assert.equal(pool.get('pane-1')?.title, 'My Build Shell')

    // New subscriber receives buffered replay
    const secondAttach = pool.attach('pane-1', () => {})
    assert.ok(secondAttach?.replay.includes('hello '))
    assert.ok(secondAttach?.replay.includes('world'))
    attached.detach()
    secondAttach?.detach()

    // Input writes through to PTY
    assert.equal(pool.write('pane-1', 'ls\r'), true)
    assert.deepEqual(created[0].writes, ['ls\r'])

    // Destroy kills PTY and removes from pool
    assert.equal(pool.destroy('pane-1'), true)
    assert.equal(created[0].killed, true)
    assert.equal(pool.get('pane-1'), null)
  })

  test('runs initialCommand once shell is ready and restarts cleanly', async () => {
    const { created, spawnFn } = createMockSpawn()
    const pool = new TerminalPtyPool({ spawnFn, initialCommandDelayMs: 60 })

    const createdSession = pool.createOrGet({
      id: 'cli-1',
      cliId: 'agy',
      initialCommand: 'agy',
    })
    assert.equal(createdSession.title, 'Antigravity CLI')
    assert.equal(createdSession.titleLocked, true)
    assert.equal(createdSession.cliId, 'agy')

    await new Promise((r) => setTimeout(r, 90))
    assert.deepEqual(created[0].writes, ['agy\r'])

    // Restart replaces underlying PTY process while preserving title & listeners
    const outputs: string[] = []
    pool.attach('cli-1', (ev) => {
      if (ev.type === 'output') outputs.push(ev.data)
    })
    const restarted = pool.restart('cli-1', { initialCommand: 'gemini' })
    assert.ok(restarted)
    assert.equal(created[0].killed, true)
    assert.equal(created.length, 2)
    assert.notEqual(restarted.pid, createdSession.pid)
    assert.equal(restarted.title, 'Antigravity CLI')

    created[1].emitData('restarted>')
    assert.deepEqual(outputs, ['restarted>'])

    await new Promise((r) => setTimeout(r, 90))
    assert.deepEqual(created[1].writes, ['gemini\r'])
    pool.destroyAll()
  })

  test('evicts oldest detached session when maxSessions is reached', () => {
    const { created, spawnFn } = createMockSpawn()
    const pool = new TerminalPtyPool({ spawnFn, maxSessions: 2 })

    pool.createOrGet({ id: 't1' })
    pool.createOrGet({ id: 't2' })
    const keepT1 = pool.attach('t1', () => {})
    // t1 is attached, t2 is detached => t2 should be evicted when t3 arrives
    pool.createOrGet({ id: 't3' })

    assert.ok(pool.get('t1'))
    assert.equal(pool.get('t2'), null)
    assert.ok(pool.get('t3'))
    assert.equal(created[1].killed, true)
    keepT1?.detach()
    pool.destroyAll()
  })

  test('spawns a real local PTY process and echoes output', async () => {
    const pool = new TerminalPtyPool({ initialCommandDelayMs: 60 })
    const session = pool.createOrGet({
      id: 'real-smoke',
      cols: 80,
      rows: 24,
      initialCommand: 'echo CORE_TERMINAL_PTY_OK && exit',
    })
    assert.ok(session.pid > 0)

    let output = ''
    await new Promise<void>((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error(`PTY timed out. Output so far: ${output}`)), 8000)
      const attached = pool.attach('real-smoke', (ev) => {
        if (ev.type === 'output') {
          output += ev.data
          if (output.includes('CORE_TERMINAL_PTY_OK')) {
            clearTimeout(timer)
            attached?.detach()
            resolve()
          }
        } else if (ev.type === 'exit') {
          clearTimeout(timer)
          attached?.detach()
          resolve()
        }
      })
      if (attached?.replay) {
        output += attached.replay
        if (output.includes('CORE_TERMINAL_PTY_OK')) {
          clearTimeout(timer)
          attached.detach()
          resolve()
        }
      }
    })

    assert.ok(output.includes('CORE_TERMINAL_PTY_OK'), `expected marker in output, got: ${output}`)
    pool.destroyAll()
  })

  test('injects BIU MCP env vars and Claude --mcp-config file, and cleans up temp file on destroy', async () => {
    const { created, spawnedEnv, spawnFn } = createMockSpawn()
    const pool = new TerminalPtyPool({ spawnFn, initialCommandDelayMs: 40 })
    const endpoint = {
      url: 'http://127.0.0.1:4321/mcp',
      token: 'secret-token-123',
      workspaceId: 'ws-alpha',
    }

    // Interactive Claude launch gets MCP env + temp config file + --mcp-config flag
    pool.createOrGet(
      {
        id: 'claude-mcp-1',
        cliId: 'claude',
        initialCommand: 'claude',
      },
      { mcpEndpoint: endpoint },
    )

    const env = spawnedEnv[0]
    assert.equal(env.BIU_MCP_URL, 'http://127.0.0.1:4321/mcp')
    assert.equal(env.BIU_MCP_TOKEN, 'secret-token-123')
    assert.equal(env.BIU_WORKSPACE_ID, 'ws-alpha')
    const configPath = env.BIU_MCP_CONFIG_PATH
    assert.ok(configPath && /biu-terminal-mcp-claude-mcp-1-[a-f0-9]{12}\.json$/.test(configPath))
    assert.equal(existsSync(configPath), true)

    const parsedConfig = JSON.parse(readFileSync(configPath, 'utf8')) as {
      mcpServers: {
        biu: {
          type: string
          url: string
          headers: Record<string, string>
        }
      }
    }
    assert.deepEqual(parsedConfig, {
      mcpServers: {
        biu: {
          type: 'http',
          url: 'http://127.0.0.1:4321/mcp',
          headers: {
            Authorization: 'Bearer secret-token-123',
            'X-Biu-Workspace-Id': 'ws-alpha',
          },
        },
      },
    })
    if (process.platform !== 'win32') {
      assert.equal(statSync(configPath).mode & 0o777, 0o600)
    }

    await new Promise((r) => setTimeout(r, 70))
    assert.deepEqual(created[0].writes, [`claude --mcp-config "${configPath}"\r`])

    // Install command for Claude must NOT be augmented or generate a config file
    pool.createOrGet(
      {
        id: 'claude-install-1',
        cliId: 'claude-code',
        initialCommand: 'npm i -g @anthropic-ai/claude-code',
      },
      { mcpEndpoint: endpoint },
    )
    assert.equal(spawnedEnv[1].BIU_MCP_URL, 'http://127.0.0.1:4321/mcp')
    assert.equal(spawnedEnv[1].BIU_MCP_TOKEN, 'secret-token-123')
    assert.equal(spawnedEnv[1].BIU_WORKSPACE_ID, 'ws-alpha')
    assert.equal(spawnedEnv[1].BIU_MCP_CONFIG_PATH, undefined)

    await new Promise((r) => setTimeout(r, 70))
    assert.deepEqual(created[1].writes, ['npm i -g @anthropic-ai/claude-code\r'])

    // No MCP endpoint => graceful fallback to plain claude without BIU_MCP_* env
    pool.createOrGet({
      id: 'claude-plain-1',
      cliId: 'claude-code',
      initialCommand: 'claude',
    })
    assert.equal(spawnedEnv[2].BIU_MCP_URL, undefined)
    assert.equal(spawnedEnv[2].BIU_MCP_TOKEN, undefined)
    assert.equal(spawnedEnv[2].BIU_MCP_CONFIG_PATH, undefined)

    await new Promise((r) => setTimeout(r, 70))
    assert.deepEqual(created[2].writes, ['claude\r'])

    // Destroying session removes the per-session temp MCP config file
    assert.equal(pool.destroy('claude-mcp-1'), true)
    assert.equal(existsSync(configPath), false)

    // Re-creating the same session id generates a distinct random-nonce filename, and PTY onExit cleans up both temp files
    pool.createOrGet(
      {
        id: 'claude-mcp-1',
        cliId: 'claude',
        initialCommand: 'claude',
      },
      {
        mcpEndpoint: endpoint,
        agentResume: { agentId: 'ag-exit', handoffText: '# Handoff on exit' },
      },
    )
    const secondConfigPath = spawnedEnv[3]!.BIU_MCP_CONFIG_PATH
    const exitHandoffPath = spawnedEnv[3]!.BIU_HANDOFF_FILE
    assert.ok(secondConfigPath && /biu-terminal-mcp-claude-mcp-1-[a-f0-9]{12}\.json$/.test(secondConfigPath))
    assert.notEqual(secondConfigPath, configPath)
    assert.ok(exitHandoffPath && existsSync(exitHandoffPath))
    assert.equal(existsSync(secondConfigPath), true)
    // Natural PTY exit cleans up temp files immediately even before destroy() is called
    created[3]!.emitExit(0)
    assert.equal(existsSync(secondConfigPath), false)
    assert.equal(existsSync(exitHandoffPath), false)

    pool.destroyAll()
  })

  test('host routes resolve local MCP endpoint via config or McpPort and inject into PTY', async () => {
    const { created, spawnedEnv, spawnFn } = createMockSpawn()
    const routes = new Map<string, (rc: unknown) => Promise<void> | void>()
    const cleanups: Array<() => void> = []
    const requestedWorkspaces: Array<string | undefined> = []

    const fakeCtx = {
      http: {
        route(method: string, path: string, handler: (rc: unknown) => Promise<void> | void) {
          routes.set(`${method} ${path}`, handler)
        },
        ws() {},
      },
      effect(fn: () => (() => void) | void) {
        const teardown = fn()
        if (teardown) cleanups.push(teardown)
      },
    } as unknown as Context

    apply(fakeCtx, {
      spawnFn,
      initialCommandDelayMs: 30,
      allowDesktopOverride: () => true,
      resolveMcpEndpoint: async (workspaceId) => {
        requestedWorkspaces.push(workspaceId)
        return {
          url: 'http://127.0.0.1:5100/mcp',
          token: 'host-route-token',
          workspaceId,
        }
      },
    })

    const createHandler = routes.get('POST /api/terminal/sessions')
    const deleteHandler = routes.get('DELETE /api/terminal/sessions/:id')
    assert.ok(createHandler)
    assert.ok(deleteHandler)

    let statusCode = 0
    let responseBody: unknown = null
    await createHandler({
      req: { headers: { 'x-biu-workspace-id': 'ws-from-header' } },
      params: {},
      json: async () => ({
        id: 'route-claude',
        cliId: 'claude-code',
        initialCommand: 'claude',
      }),
      send(code: number, body: unknown) {
        statusCode = code
        responseBody = body
      },
    })

    assert.equal(statusCode, 200)
    assert.deepEqual(requestedWorkspaces, ['ws-from-header'])
    assert.ok((responseBody as { session?: { id?: string } })?.session?.id === 'route-claude')
    assert.equal(spawnedEnv[0].BIU_MCP_URL, 'http://127.0.0.1:5100/mcp')
    assert.equal(spawnedEnv[0].BIU_MCP_TOKEN, 'host-route-token')
    assert.equal(spawnedEnv[0].BIU_WORKSPACE_ID, 'ws-from-header')
    const cfgPath = spawnedEnv[0].BIU_MCP_CONFIG_PATH
    assert.ok(cfgPath && existsSync(cfgPath))

    await new Promise((r) => setTimeout(r, 60))
    assert.deepEqual(created[0].writes, [`claude --mcp-config "${cfgPath}"\r`])

    await deleteHandler({
      req: { headers: {} },
      params: { id: 'route-claude' },
      send() {},
    })
    assert.equal(existsSync(cfgPath), false)

    for (const fn of cleanups) fn()
  })
})

type RouteHandler = (rc: unknown) => Promise<void> | void

interface FakeHostOptions {
  account?: { id: string; token: string } | null
  cloudWorkspaces?: Record<string, { origin: string; token: string } | null>
  activeWorkspaceId?: string
  /** When set, installs `isMemberAsync` that only accepts these local workspace ids. */
  members?: string[]
  /** Observe the workspace id handed to the MCP endpoint resolver. */
  mcpWorkspaces?: Array<string | undefined>
}

function createFakeTerminalHost(opts: FakeHostOptions = {}) {
  const { spawnedEnv, spawnFn } = createMockSpawn()
  const routes = new Map<string, RouteHandler>()
  const cleanups: Array<() => void> = []
  const readyListeners: Array<(event: { port: number }) => void> = []
  const resolveCalls: Array<{ workspaceId?: string; accountId?: string }> = []
  const cloudWorkspaces = opts.cloudWorkspaces ?? {}
  const services: Record<string, unknown> = {
    account: {
      store: {
        accountByTokenAsync: async (token: string) =>
          opts.account && token === opts.account.token ? { id: opts.account.id } : null,
        peekActiveWorkspaceId: () => opts.activeWorkspaceId ?? null,
        ...(opts.members
          ? { isMemberAsync: async (_accountId: string, workspaceId: string) => opts.members!.includes(workspaceId) }
          : {}),
      },
    },
    cloudBridge: {
      workspaceLocation: (workspaceId: string) => (workspaceId in cloudWorkspaces ? 'cloud' : 'device'),
      resolveCloudTarget: (workspaceId?: string, accountId?: string) => {
        resolveCalls.push({ workspaceId, accountId })
        const link = workspaceId ? cloudWorkspaces[workspaceId] : null
        return link ? { origin: link.origin, token: link.token, workspaceId: workspaceId! } : null
      },
    },
  }
  const fakeCtx = {
    http: {
      route(method: string, path: string, handler: RouteHandler) {
        routes.set(`${method} ${path}`, handler)
      },
      ws() {},
    },
    on(name: string, listener: (event: { port: number }) => void) {
      if (name === 'http/ready') readyListeners.push(listener)
      return () => {}
    },
    get(name: string) {
      return services[name]
    },
    effect(fn: () => (() => void) | void) {
      const teardown = fn()
      if (teardown) cleanups.push(teardown)
    },
  } as unknown as Context

  apply(fakeCtx, {
    spawnFn,
    initialCommandDelayMs: 5,
    allowDesktopOverride: () => true,
    resolveMcpEndpoint: async (workspaceId) => {
      opts.mcpWorkspaces?.push(workspaceId)
      return null
    },
  })

  async function open(input: {
    id: string
    headers?: Record<string, string>
    localPort?: number
    workspaceId?: string
    restart?: boolean
  }) {
    const key = input.restart ? 'POST /api/terminal/sessions/:id/restart' : 'POST /api/terminal/sessions'
    const handler = routes.get(key)!
    let statusCode = 0
    let responseBody: unknown = null
    await handler({
      req: { headers: input.headers ?? {}, socket: input.localPort ? { localPort: input.localPort } : {} },
      params: { id: input.id },
      json: async () => ({ id: input.id, ...(input.workspaceId ? { workspaceId: input.workspaceId } : {}) }),
      send(code: number, body: unknown) {
        statusCode = code
        responseBody = body
      },
    })
    return { statusCode, responseBody, env: spawnedEnv[spawnedEnv.length - 1]! }
  }

  return {
    open,
    resolveCalls,
    emitReady: (port: number) => readyListeners.forEach((fn) => fn({ port })),
    dispose: () => cleanups.forEach((fn) => fn()),
  }
}

describe('BIU CLI env injection for built-in terminals', () => {
  test('normalizeBiuHostUrl accepts only http(s) origins without embedded credentials', () => {
    assert.equal(normalizeBiuHostUrl('http://127.0.0.1:3141/'), 'http://127.0.0.1:3141')
    assert.equal(normalizeBiuHostUrl('https://cloud.biu.dev'), 'https://cloud.biu.dev')
    assert.equal(normalizeBiuHostUrl('https://cloud.biu.dev/base/'), 'https://cloud.biu.dev/base')
    assert.equal(normalizeBiuHostUrl('javascript:alert(1)'), null)
    assert.equal(normalizeBiuHostUrl('file:///etc/passwd'), null)
    assert.equal(normalizeBiuHostUrl('ws://127.0.0.1:3141'), null)
    assert.equal(normalizeBiuHostUrl('https://user:pass@cloud.biu.dev'), null)
    assert.equal(normalizeBiuHostUrl('not a url'), null)
    assert.equal(normalizeBiuHostUrl(''), null)
    assert.deepEqual(buildBiuCliEnv({ hostUrl: 'ftp://x', token: 'leak', workspaceId: 'ws' }), {})
    assert.deepEqual(buildBiuCliEnv({ hostUrl: 'http://127.0.0.1:1/', token: ' t ', workspaceId: ' ws ' }), {
      BIU_HOST_URL: 'http://127.0.0.1:1',
      BIU_TOKEN: 't',
      BIU_WORKSPACE_ID: 'ws',
    })
  })

  test('buildTerminalEnv scrubs inherited host BIU CLI credentials', () => {
    const env = buildTerminalEnv(undefined, {
      PATH: '/usr/bin',
      BIU_TOKEN: 'host-process-secret',
      BIU_HOST_URL: 'https://elsewhere.example',
      BIU_URL: 'https://elsewhere.example',
      BIU_WORKSPACE_ID: 'ws-host',
      BIU_CLI_PROFILE: 'cloud',
      BIU_HOME: '/data',
    })
    assert.equal(env.BIU_TOKEN, undefined)
    assert.equal(env.BIU_HOST_URL, undefined)
    assert.equal(env.BIU_URL, undefined)
    assert.equal(env.BIU_WORKSPACE_ID, undefined)
    assert.equal(env.BIU_CLI_PROFILE, undefined)
    assert.equal(env.BIU_HOME, '/data')
    const injected = buildTerminalEnv({ BIU_TOKEN: 'session-token' }, { BIU_TOKEN: 'host-process-secret' })
    assert.equal(injected.BIU_TOKEN, 'session-token')
  })

  test('local workspace: injects this host URL, the requester token and the workspace id', async () => {
    const host = createFakeTerminalHost({ account: { id: 'acc-local', token: 'local-session-token' } })
    const { statusCode, responseBody, env } = await host.open({
      id: 'local-1',
      headers: { authorization: 'Bearer local-session-token' },
      localPort: 3151,
      workspaceId: 'ws-local',
    })
    assert.equal(statusCode, 200)
    assert.equal(env.BIU_HOST_URL, 'http://127.0.0.1:3151')
    assert.equal(env.BIU_TOKEN, 'local-session-token')
    assert.equal(env.BIU_WORKSPACE_ID, 'ws-local')
    assert.equal(host.resolveCalls.length, 0)
    // Token never appears in the session summary returned to the browser.
    assert.equal(JSON.stringify(responseBody).includes('local-session-token'), false)
    host.dispose()
  })

  test('local workspace: falls back to biu_account cookie, http/ready port and host active workspace', async () => {
    const host = createFakeTerminalHost({
      account: { id: 'acc-local', token: 'cookie-token' },
      activeWorkspaceId: 'ws-active',
    })
    host.emitReady(3141)
    const { env } = await host.open({ id: 'local-2', headers: { cookie: 'theme=dark; biu_account=cookie-token' } })
    assert.equal(env.BIU_HOST_URL, 'http://127.0.0.1:3141')
    assert.equal(env.BIU_TOKEN, 'cookie-token')
    assert.equal(env.BIU_WORKSPACE_ID, 'ws-active')
    host.dispose()
  })

  test('cloud workspace: injects the linked cloud origin, cloud token and cloud workspace id', async () => {
    const host = createFakeTerminalHost({
      account: { id: 'acc-local', token: 'local-session-token' },
      cloudWorkspaces: { 'ws-cloud': { origin: 'https://cloud.biu.dev/', token: 'cloud-session-token' } },
    })
    const { env, responseBody } = await host.open({
      id: 'cloud-1',
      headers: { authorization: 'Bearer local-session-token' },
      localPort: 3151,
      workspaceId: 'ws-cloud',
    })
    assert.equal(env.BIU_HOST_URL, 'https://cloud.biu.dev')
    assert.equal(env.BIU_TOKEN, 'cloud-session-token')
    assert.equal(env.BIU_WORKSPACE_ID, 'ws-cloud')
    assert.deepEqual(host.resolveCalls, [{ workspaceId: 'ws-cloud', accountId: 'acc-local' }])
    assert.equal(JSON.stringify(responseBody).includes('cloud-session-token'), false)

    // Restart re-resolves the target (e.g. after switching workspace) instead of reusing stale creds.
    const restarted = await host.open({
      id: 'cloud-1',
      restart: true,
      headers: { authorization: 'Bearer local-session-token' },
      localPort: 3151,
      workspaceId: 'ws-local',
    })
    assert.equal(restarted.statusCode, 200)
    assert.equal(restarted.env.BIU_HOST_URL, 'http://127.0.0.1:3151')
    assert.equal(restarted.env.BIU_TOKEN, 'local-session-token')
    assert.equal(restarted.env.BIU_WORKSPACE_ID, 'ws-local')
    host.dispose()
  })

  test('zero credential leakage when unauthenticated or the cloud link is missing/unsafe', async () => {
    const host = createFakeTerminalHost({
      account: { id: 'acc-local', token: 'good-token' },
      cloudWorkspaces: {
        'ws-cloud': { origin: 'https://cloud.biu.dev', token: 'cloud-session-token' },
        'ws-unlinked': null,
        'ws-evil': { origin: 'javascript:alert(1)', token: 'cloud-evil-token' },
      },
    })
    // Unauthenticated local request: host URL only, never a token.
    const anon = await host.open({ id: 'anon-local', localPort: 3151, workspaceId: 'ws-local' })
    assert.equal(anon.env.BIU_HOST_URL, 'http://127.0.0.1:3151')
    assert.equal(anon.env.BIU_TOKEN, undefined)
    // Forged token is rejected by the account store.
    const forged = await host.open({ id: 'forged', headers: { authorization: 'Bearer forged' }, localPort: 3151 })
    assert.equal(forged.env.BIU_TOKEN, undefined)
    // Unauthenticated request for a cloud workspace: no cloud credentials at all.
    const anonCloud = await host.open({ id: 'anon-cloud', localPort: 3151, workspaceId: 'ws-cloud' })
    assert.equal(anonCloud.env.BIU_HOST_URL, undefined)
    assert.equal(anonCloud.env.BIU_TOKEN, undefined)
    assert.equal(anonCloud.env.BIU_WORKSPACE_ID, undefined)
    // Cloud workspace without a linked connection, or with a non-http origin: nothing injected.
    for (const workspaceId of ['ws-unlinked', 'ws-evil']) {
      const { env } = await host.open({
        id: `cloud-${workspaceId}`,
        headers: { authorization: 'Bearer good-token' },
        localPort: 3151,
        workspaceId,
      })
      assert.equal(env.BIU_HOST_URL, undefined)
      assert.equal(env.BIU_TOKEN, undefined)
    }
    host.dispose()
  })

  test('stale body workspaceId "default" loses to the valid x-biu-workspace-id header', async () => {
    const mcpWorkspaces: Array<string | undefined> = []
    const host = createFakeTerminalHost({
      account: { id: 'acc-local', token: 'tok' },
      members: ['ws-real'],
      activeWorkspaceId: 'ws-active',
      mcpWorkspaces,
    })
    const { env } = await host.open({
      id: 'stale-header',
      headers: { authorization: 'Bearer tok', 'x-biu-workspace-id': 'ws-real' },
      localPort: 3151,
      workspaceId: 'default',
    })
    assert.equal(env.BIU_WORKSPACE_ID, 'ws-real')
    assert.equal(env.BIU_TOKEN, 'tok')
    assert.deepEqual(mcpWorkspaces, ['ws-real'])
    host.dispose()
  })

  test('non-member workspaceId "default" without header falls back to a member active workspace', async () => {
    const mcpWorkspaces: Array<string | undefined> = []
    const host = createFakeTerminalHost({
      account: { id: 'acc-local', token: 'tok' },
      members: ['ws-active'],
      activeWorkspaceId: 'ws-active',
      mcpWorkspaces,
    })
    const { env } = await host.open({
      id: 'stale-fallback',
      headers: { authorization: 'Bearer tok' },
      localPort: 3151,
      workspaceId: 'default',
    })
    assert.equal(env.BIU_WORKSPACE_ID, 'ws-active')
    assert.deepEqual(mcpWorkspaces, ['ws-active'])
    host.dispose()
  })

  test('non-member workspaceId never injects BIU_WORKSPACE_ID when no valid fallback exists', async () => {
    const mcpWorkspaces: Array<string | undefined> = []
    const host = createFakeTerminalHost({ account: { id: 'acc-local', token: 'tok' }, members: ['ws-other'], mcpWorkspaces })
    const none = await host.open({
      id: 'stale-none',
      headers: { authorization: 'Bearer tok' },
      localPort: 3151,
      workspaceId: 'default',
    })
    assert.equal(none.env.BIU_WORKSPACE_ID, undefined)
    assert.equal(none.env.BIU_HOST_URL, 'http://127.0.0.1:3151')
    assert.equal(none.env.BIU_TOKEN, 'tok')
    // Active workspace that the account is not a member of is not injected either.
    const badActive = createFakeTerminalHost({
      account: { id: 'acc-local', token: 'tok' },
      members: ['ws-other'],
      activeWorkspaceId: 'default',
      mcpWorkspaces,
    })
    const res = await badActive.open({
      id: 'stale-bad-active',
      headers: { authorization: 'Bearer tok' },
      localPort: 3151,
      workspaceId: 'default',
    })
    assert.equal(res.env.BIU_WORKSPACE_ID, undefined)
    assert.deepEqual(mcpWorkspaces, [undefined, undefined])
    host.dispose()
    badActive.dispose()
  })

  test('cloud-linked workspace still resolves to the cloud target when local isMember would be false', async () => {
    const host = createFakeTerminalHost({
      account: { id: 'acc-local', token: 'tok' },
      members: [],
      cloudWorkspaces: { 'ws-cloud': { origin: 'https://cloud.biu.dev', token: 'cloud-tok' } },
    })
    const { env } = await host.open({
      id: 'cloud-nonmember',
      headers: { authorization: 'Bearer tok', 'x-biu-workspace-id': 'ws-cloud' },
      localPort: 3151,
      workspaceId: 'default',
    })
    assert.equal(env.BIU_HOST_URL, 'https://cloud.biu.dev')
    assert.equal(env.BIU_TOKEN, 'cloud-tok')
    assert.equal(env.BIU_WORKSPACE_ID, 'ws-cloud')
    host.dispose()
  })

  test('resolveBiuCliTarget validates membership via isMember and awaits activeWorkspaceId(accountId)', async () => {
    const req = { headers: { authorization: 'Bearer t' }, socket: { localPort: 3151 } as never }
    const seen: string[] = []
    const target = await resolveBiuCliTarget(req, 'default', {
      accountByToken: async () => ({ id: 'acc' }),
      isMember: async (accountId, workspaceId) => workspaceId === 'ws-a' && accountId === 'acc',
      activeWorkspaceId: async (accountId) => {
        seen.push(String(accountId))
        return 'ws-a'
      },
    })
    assert.deepEqual(target, { mode: 'local', hostUrl: 'http://127.0.0.1:3151', token: 't', workspaceId: 'ws-a' })
    assert.deepEqual(seen, ['acc'])
  })

  test('resolveBiuCliTarget degrades to null without a port or on resolver errors', async () => {
    assert.equal(await resolveBiuCliTarget({ headers: {}, socket: {} as never }, 'ws', {}), null)
    const throwing = await resolveBiuCliTarget(
      { headers: { authorization: 'Bearer t' }, socket: { localPort: 3151 } as never },
      'ws',
      {
        accountByToken: async () => {
          throw new Error('db down')
        },
      },
    )
    assert.deepEqual(throwing, { mode: 'local', hostUrl: 'http://127.0.0.1:3151', workspaceId: 'ws' })
  })
})

describe('Agent resume & handoff in built-in terminals', () => {
  test('isSafeCliSessionId accepts safe identifiers and rejects shell injection payloads', () => {
    assert.equal(isSafeCliSessionId('sess_123-abc:456.789'), true)
    assert.equal(isSafeCliSessionId('  550e8400-e29b-41d4-a716-446655440000  '), true)
    assert.equal(isSafeCliSessionId(''), false)
    assert.equal(isSafeCliSessionId('   '), false)
    assert.equal(isSafeCliSessionId(null), false)
    assert.equal(isSafeCliSessionId(undefined), false)
    assert.equal(isSafeCliSessionId('a'.repeat(129)), false)
    assert.equal(isSafeCliSessionId('abc; rm -rf /'), false)
    assert.equal(isSafeCliSessionId('$(whoami)'), false)
    assert.equal(isSafeCliSessionId('id`touch /tmp/pwn`'), false)
    assert.equal(isSafeCliSessionId('id"quote'), false)
    assert.equal(isSafeCliSessionId('id with spaces'), false)
  })

  test('augmentCliCommandWithResume handles Claude, Agy, Gemini, Codex, Cursor, OpenCode, unsafe IDs, idempotency, and no-op commands', () => {
    // Claude Code: both --resume and --append-system-prompt-file, plus shell escaping
    assert.equal(
      augmentCliCommandWithResume('claude --mcp-config "/tmp/mcp.json"', 'claude-code', {
        remoteSessionId: 'claude-sess-42',
        handoffFilePath: '/tmp/biu-$handoff "1".md',
      }),
      'claude --mcp-config "/tmp/mcp.json" --resume "claude-sess-42" --append-system-prompt-file "/tmp/biu-\\$handoff \\"1\\".md"',
    )
    assert.equal(
      augmentCliCommandWithResume('claude', 'claude', {
        handoffFilePath: '/tmp/handoff.md',
      }),
      'claude --append-system-prompt-file "/tmp/handoff.md"',
    )

    // Claude idempotency when flags already present
    assert.equal(
      augmentCliCommandWithResume('claude --resume "old" --append-system-prompt-file "/tmp/a.md"', 'claude-code', {
        remoteSessionId: 'new-id',
        handoffFilePath: '/tmp/b.md',
      }),
      'claude --resume "old" --append-system-prompt-file "/tmp/a.md"',
    )
    assert.equal(
      augmentCliCommandWithResume('claude -r existing', 'claude-code', {
        remoteSessionId: 'new-id',
      }),
      'claude -r existing',
    )

    // Gemini CLI: native binary, npx fallback, interactive handoff prompt (-i), and idempotency
    assert.equal(
      augmentCliCommandWithResume('gemini', 'gemini', {
        remoteSessionId: 'gem-sess-1',
        handoffFilePath: '/tmp/handoff-gem.md',
      }),
      'gemini --resume "gem-sess-1" -i "$(cat "/tmp/handoff-gem.md")"',
    )
    assert.equal(
      augmentCliCommandWithResume('gemini', 'gemini', {
        handoffFilePath: '/tmp/handoff-gem.md',
      }),
      'gemini -i "$(cat "/tmp/handoff-gem.md")"',
    )
    assert.equal(
      augmentCliCommandWithResume('npx -y @google/gemini-cli', 'gemini', {
        remoteSessionId: 'gem-sess-2',
      }),
      'npx -y @google/gemini-cli --resume "gem-sess-2"',
    )
    assert.equal(
      augmentCliCommandWithResume('gemini -r already-set', 'gemini', {
        remoteSessionId: 'gem-sess-3',
      }),
      'gemini -r already-set',
    )
    assert.equal(
      augmentCliCommandWithResume('gemini -i "existing"', 'gemini', {
        handoffFilePath: '/tmp/handoff-gem.md',
      }),
      'gemini -i "existing"',
    )
    assert.equal(
      augmentCliCommandWithResume('gemini --acp', 'gemini', {
        remoteSessionId: 'gem-sess-1',
        handoffFilePath: '/tmp/handoff-gem.md',
      }),
      'gemini --acp',
    )

    // Codex CLI: inserts `resume "<id>"`, appends positional prompt from file, preserves trailing args, idempotent
    assert.equal(
      augmentCliCommandWithResume('codex', 'codex', {
        remoteSessionId: 'codex-thread-9',
        handoffFilePath: '/tmp/handoff-codex.md',
      }),
      'codex resume "codex-thread-9" "$(cat "/tmp/handoff-codex.md")"',
    )
    assert.equal(
      augmentCliCommandWithResume('codex', 'codex', {
        handoffFilePath: '/tmp/handoff-codex.md',
      }),
      'codex "$(cat "/tmp/handoff-codex.md")"',
    )
    assert.equal(
      augmentCliCommandWithResume('codex --model o3', 'codex', {
        remoteSessionId: 'codex-thread-9',
      }),
      'codex resume "codex-thread-9" --model o3',
    )
    assert.equal(
      augmentCliCommandWithResume('codex resume existing-thread', 'codex', {
        remoteSessionId: 'codex-thread-9',
      }),
      'codex resume existing-thread',
    )
    assert.equal(
      augmentCliCommandWithResume('codex "$(cat "/tmp/already.md")"', 'codex', {
        handoffFilePath: '/tmp/handoff-codex.md',
      }),
      'codex "$(cat "/tmp/already.md")"',
    )

    // Antigravity CLI (agy / antigravity): --resume + -i handoff prompt, idempotent, skips subcommands
    assert.equal(
      augmentCliCommandWithResume('agy', 'agy', {
        remoteSessionId: '30367557-86a3-4418-b6b2-5b1227924bbe',
        handoffFilePath: '/tmp/handoff-agy.md',
      }),
      'agy --resume "30367557-86a3-4418-b6b2-5b1227924bbe" -i "$(cat "/tmp/handoff-agy.md")"',
    )
    assert.equal(
      augmentCliCommandWithResume('agy', 'agy', {
        handoffFilePath: '/tmp/handoff-agy.md',
      }),
      'agy -i "$(cat "/tmp/handoff-agy.md")"',
    )
    assert.equal(
      augmentCliCommandWithResume('agy -i "existing"', 'agy', {
        handoffFilePath: '/tmp/handoff-agy.md',
      }),
      'agy -i "existing"',
    )
    assert.equal(
      augmentCliCommandWithResume('agy --model gemini-3', 'antigravity', {
        remoteSessionId: 'agy-conv-2',
      }),
      'agy --model gemini-3 --resume "agy-conv-2"',
    )
    assert.equal(
      augmentCliCommandWithResume('agy --conversation existing-conv', 'agy', {
        remoteSessionId: 'agy-conv-3',
      }),
      'agy --conversation existing-conv',
    )
    assert.equal(
      augmentCliCommandWithResume('agy -r existing-conv', 'agy', {
        remoteSessionId: 'agy-conv-3',
      }),
      'agy -r existing-conv',
    )
    assert.equal(
      augmentCliCommandWithResume('agy acp', 'agy', {
        remoteSessionId: 'agy-conv-3',
        handoffFilePath: '/tmp/handoff-agy.md',
      }),
      'agy acp',
    )

    // Cursor CLI (cursor / cursor-agent / agent): --resume, idempotent, skips subcommands
    assert.equal(
      augmentCliCommandWithResume('cursor-agent', 'cursor', {
        remoteSessionId: 'cur-chat-1',
      }),
      'cursor-agent --resume "cur-chat-1"',
    )
    assert.equal(
      augmentCliCommandWithResume('agent --trust', 'cursor-agent', {
        remoteSessionId: 'cur-chat-2',
      }),
      'agent --trust --resume "cur-chat-2"',
    )
    assert.equal(
      augmentCliCommandWithResume('cursor-agent --resume existing-chat', 'cursor', {
        remoteSessionId: 'cur-chat-3',
      }),
      'cursor-agent --resume existing-chat',
    )
    assert.equal(
      augmentCliCommandWithResume('cursor-agent acp', 'cursor', {
        remoteSessionId: 'cur-chat-3',
      }),
      'cursor-agent acp',
    )

    // OpenCode CLI: --session, idempotent with --session/-s, skips subcommands
    assert.equal(
      augmentCliCommandWithResume('opencode', 'opencode', {
        remoteSessionId: 'ses_4f2a1c',
      }),
      'opencode --session "ses_4f2a1c"',
    )
    assert.equal(
      augmentCliCommandWithResume('opencode --model gpt-5', 'opencode', {
        remoteSessionId: 'ses_4f2a1c',
      }),
      'opencode --model gpt-5 --session "ses_4f2a1c"',
    )
    assert.equal(
      augmentCliCommandWithResume('opencode -s existing-ses', 'opencode', {
        remoteSessionId: 'ses_4f2a1c',
      }),
      'opencode -s existing-ses',
    )
    assert.equal(
      augmentCliCommandWithResume('opencode run "hello"', 'opencode', {
        remoteSessionId: 'ses_4f2a1c',
      }),
      'opencode run "hello"',
    )

    // Unsafe session IDs are rejected across all CLIs (handoff file still allowed for Claude)
    assert.equal(
      augmentCliCommandWithResume('claude', 'claude-code', {
        remoteSessionId: 'bad;rm -rf /',
        handoffFilePath: '/tmp/safe.md',
      }),
      'claude --append-system-prompt-file "/tmp/safe.md"',
    )
    assert.equal(
      augmentCliCommandWithResume('gemini', 'gemini', {
        remoteSessionId: '$(id)',
      }),
      'gemini',
    )
    assert.equal(
      augmentCliCommandWithResume('codex', 'codex', {
        remoteSessionId: 'bad"id',
      }),
      'codex',
    )
    assert.equal(
      augmentCliCommandWithResume('agy', 'agy', {
        remoteSessionId: 'bad;id',
      }),
      'agy',
    )
    assert.equal(
      augmentCliCommandWithResume('cursor-agent', 'cursor', {
        remoteSessionId: '$(whoami)',
      }),
      'cursor-agent',
    )
    assert.equal(
      augmentCliCommandWithResume('opencode', 'opencode', {
        remoteSessionId: 'bad id',
      }),
      'opencode',
    )

    // No-op on biu attach, install commands, and non-interactive commands
    assert.equal(
      augmentCliCommandWithResume('biu attach agent-1', 'biu', {
        remoteSessionId: 'sess-1',
        handoffFilePath: '/tmp/h.md',
      }),
      'biu attach agent-1',
    )
    assert.equal(
      augmentCliCommandWithResume('npm i -g @anthropic-ai/claude-code', 'claude-code', {
        remoteSessionId: 'sess-1',
        handoffFilePath: '/tmp/h.md',
      }),
      'npm i -g @anthropic-ai/claude-code',
    )
    assert.equal(
      augmentCliCommandWithResume('curl -fsSL https://example.com/install.sh | bash', 'codex', {
        remoteSessionId: 'sess-1',
      }),
      'curl -fsSL https://example.com/install.sh | bash',
    )
  })

  test('TerminalPtyPool writes 0o600 handoff file, augments command, sets BIU_AGENT_ID/BIU_HANDOFF_FILE, and cleans up on destroy or spawn error', async () => {
    const { created, spawnedEnv, spawnFn } = createMockSpawn()
    const pool = new TerminalPtyPool({ spawnFn, initialCommandDelayMs: 30 })

    pool.createOrGet(
      {
        id: 'claude-resume-1',
        cliId: 'claude-code',
        initialCommand: 'claude',
      },
      {
        agentResume: {
          agentId: 'agent-42',
          remoteSessionId: 'claude-remote-99',
          handoffText: '# Previous Context\nContinue refactoring auth.',
        },
      },
    )

    const env = spawnedEnv[0]!
    assert.equal(env.BIU_AGENT_ID, 'agent-42')
    const handoffPath = env.BIU_HANDOFF_FILE
    assert.ok(handoffPath && /biu-terminal-handoff-claude-resume-1-[a-f0-9]{12}\.md$/.test(handoffPath))
    assert.equal(existsSync(handoffPath), true)
    assert.equal(readFileSync(handoffPath, 'utf8'), '# Previous Context\nContinue refactoring auth.\n')
    if (process.platform !== 'win32') {
      assert.equal(statSync(handoffPath).mode & 0o777, 0o600)
    }

    await new Promise((r) => setTimeout(r, 60))
    assert.deepEqual(created[0]!.writes, [
      `claude --resume "claude-remote-99" --append-system-prompt-file "${handoffPath}"\r`,
    ])

    // Gemini CLI gets resume flag + interactive handoff prompt file wrapped with [BIU Handoff]
    pool.createOrGet(
      {
        id: 'gemini-resume-1',
        cliId: 'gemini',
        initialCommand: 'gemini',
      },
      {
        agentResume: {
          agentId: 'agent-43',
          remoteSessionId: 'gem-remote-7',
          handoffText: '# Delta turns from Web',
        },
      },
    )
    assert.equal(spawnedEnv[1]!.BIU_AGENT_ID, 'agent-43')
    const geminiHandoffPath = spawnedEnv[1]!.BIU_HANDOFF_FILE
    assert.ok(geminiHandoffPath && /biu-terminal-handoff-gemini-resume-1-[a-f0-9]{12}\.md$/.test(geminiHandoffPath))
    assert.equal(existsSync(geminiHandoffPath), true)
    assert.ok(readFileSync(geminiHandoffPath, 'utf8').startsWith('[BIU Handoff]\n\n# Delta turns from Web'))

    await new Promise((r) => setTimeout(r, 60))
    assert.deepEqual(created[1]!.writes, [`gemini --resume "gem-remote-7" -i "$(cat "${geminiHandoffPath}")"\r`])

    // Agy cross-engine handoff (no remoteSessionId), Codex cross-engine handoff, and Cursor/OpenCode resume
    pool.createOrGet(
      { id: 'agy-handoff-1', cliId: 'agy', initialCommand: 'agy' },
      { agentResume: { agentId: 'agent-44', handoffText: '# From DeepSeek\nFinish review.' } },
    )
    const agyHandoffPath = spawnedEnv[2]!.BIU_HANDOFF_FILE
    assert.ok(agyHandoffPath && existsSync(agyHandoffPath))
    assert.ok(readFileSync(agyHandoffPath, 'utf8').startsWith('[BIU Handoff]\n\n# From DeepSeek'))

    pool.createOrGet(
      { id: 'codex-handoff-1', cliId: 'codex', initialCommand: 'codex' },
      { agentResume: { agentId: 'agent-44b', handoffText: '# From Web\nFix tests.' } },
    )
    const codexHandoffPath = spawnedEnv[3]!.BIU_HANDOFF_FILE
    assert.ok(codexHandoffPath && existsSync(codexHandoffPath))

    pool.createOrGet(
      { id: 'agy-resume-1', cliId: 'agy', initialCommand: 'agy' },
      { agentResume: { agentId: 'agent-44c', remoteSessionId: '30367557-86a3-4418-b6b2-5b1227924bbe' } },
    )
    pool.createOrGet(
      { id: 'cursor-resume-1', cliId: 'cursor', initialCommand: 'cursor-agent' },
      { agentResume: { agentId: 'agent-45', remoteSessionId: 'cursor-sess-5', handoffText: '# Ignored for cursor' } },
    )
    assert.equal(spawnedEnv[5]!.BIU_HANDOFF_FILE, undefined)
    pool.createOrGet(
      { id: 'opencode-resume-1', cliId: 'opencode', initialCommand: 'opencode' },
      { agentResume: { agentId: 'agent-46', remoteSessionId: 'ses_99abc' } },
    )

    await new Promise((r) => setTimeout(r, 60))
    assert.deepEqual(created[2]!.writes, [`agy -i "$(cat "${agyHandoffPath}")"\r`])
    assert.deepEqual(created[3]!.writes, [`codex "$(cat "${codexHandoffPath}")"\r`])
    assert.deepEqual(created[4]!.writes, ['agy --resume "30367557-86a3-4418-b6b2-5b1227924bbe"\r'])
    assert.deepEqual(created[5]!.writes, ['cursor-agent --resume "cursor-sess-5"\r'])
    assert.deepEqual(created[6]!.writes, ['opencode --session "ses_99abc"\r'])

    // Destroying sessions removes all handoff temp files
    assert.equal(pool.destroy('claude-resume-1'), true)
    assert.equal(existsSync(handoffPath), false)
    pool.destroyAll()
    assert.equal(existsSync(geminiHandoffPath), false)
    assert.equal(existsSync(agyHandoffPath), false)
    assert.equal(existsSync(codexHandoffPath), false)

    // Spawn error also cleans up the handoff temp file
    const failingPool = new TerminalPtyPool({
      spawnFn: () => {
        throw new Error('pty spawn failed')
      },
    })
    assert.throws(() => {
      failingPool.createOrGet(
        {
          id: 'claude-spawn-fail',
          cliId: 'claude-code',
          initialCommand: 'claude',
        },
        {
          agentResume: {
            agentId: 'agent-fail',
            handoffText: 'temporary handoff',
          },
        },
      )
    }, /pty spawn failed/)
    const leakedFailFiles = readdirSync(tmpdir()).filter((f) => f.startsWith('biu-terminal-handoff-claude-spawn-fail-'))
    assert.deepEqual(leakedFailFiles, [])
  })

  test('TerminalPtyPool falls back to CLI launch command + resume/handoff when persisted CLI tab reconnects without initialCommand', async () => {
    const { created, spawnFn } = createMockSpawn()
    const pool = new TerminalPtyPool({ spawnFn, initialCommandDelayMs: 30 })

    // Persisted agy tab reloaded after daemon restart: cliId='agy', initialCommand=undefined
    pool.createOrGet(
      {
        id: 'agent-reload-agy',
        cliId: 'agy',
        agentId: 'reload-agy',
      },
      {
        agentResume: {
          agentId: 'reload-agy',
          remoteSessionId: '30367557-86a3-4418-b6b2-5b1227924bbe',
        },
      },
    )

    // Persisted biu tab reloaded after daemon restart: cliId='biu', initialCommand=undefined
    pool.createOrGet({
      id: 'agent-reload-biu',
      cliId: 'biu',
      agentId: 'reload-biu',
    })

    // Unbound plain shell without cliId still launches bare shell with zero initial command
    pool.createOrGet({ id: 'plain-reload-shell' })

    await new Promise((r) => setTimeout(r, 60))
    assert.deepEqual(created[0]!.writes, ['agy --resume "30367557-86a3-4418-b6b2-5b1227924bbe"\r'])
    assert.deepEqual(created[1]!.writes, ['biu attach reload-biu\r'])
    assert.deepEqual(created[2]!.writes, [])
    pool.destroyAll()
  })

  test('POST /api/terminal/sessions with agentId disposes active ACP session and forwards resume/handoff into PTY spawn', async () => {
    const { created, spawnedEnv, spawnFn } = createMockSpawn()
    const routes = new Map<string, RouteHandler>()
    const cleanups: Array<() => void> = []
    const disposedAgents: string[] = []
    const fetchedAgents: string[] = []

    const services: Record<string, unknown> = {
      sessions: {
        get: async (id: string) => {
          fetchedAgents.push(id)
          if (id === 'agent-acp-claude') {
            return {
              config: {
                acp: {
                  preset: 'claude-code',
                  remoteSessionId: 'acp-claude-sess-777',
                  syncedEventSeq: 1,
                },
              },
              events: [
                {
                  type: 'user/message',
                  seq: 1,
                  ts: 1,
                  text: 'Please fix the terminal resume flow',
                },
                {
                  type: 'user/message',
                  seq: 2,
                  ts: 2,
                  text: 'Also support delta handoff',
                },
                {
                  type: 'assistant/message',
                  seq: 3,
                  ts: 3,
                  text: 'Investigating core-terminal now.',
                },
              ],
            }
          }
          if (id === 'agent-no-remote') {
            return {
              config: {},
              events: [
                {
                  type: 'user/message',
                  seq: 1,
                  ts: 1,
                  text: 'Summarize the repo',
                },
              ],
            }
          }
          return undefined
        },
      },
      agentLoop: {
        disposeAcpSession: (agentId: string) => {
          disposedAgents.push(agentId)
          return true
        },
      },
    }

    const fakeCtx = {
      http: {
        route(method: string, path: string, handler: RouteHandler) {
          routes.set(`${method} ${path}`, handler)
        },
        ws() {},
      },
      get(name: string) {
        return services[name]
      },
      effect(fn: () => (() => void) | void) {
        const teardown = fn()
        if (teardown) cleanups.push(teardown)
      },
    } as unknown as Context

    apply(fakeCtx, {
      spawnFn,
      initialCommandDelayMs: 25,
      allowDesktopOverride: () => true,
      resolveMcpEndpoint: async () => null,
    })

    const createHandler = routes.get('POST /api/terminal/sessions')!
    const restartHandler = routes.get('POST /api/terminal/sessions/:id/restart')!

    // 1. Matching ACP remoteSessionId => disposes ACP session & passes --resume + --append-system-prompt-file
    let statusCode = 0
    await createHandler({
      req: { headers: {} },
      params: {},
      json: async () => ({
        id: 'route-resume-claude',
        cliId: 'claude-code',
        agentId: 'agent-acp-claude',
        initialCommand: 'claude',
      }),
      send(code: number) {
        statusCode = code
      },
    })

    assert.equal(statusCode, 200)
    assert.deepEqual(fetchedAgents, ['agent-acp-claude'])
    assert.deepEqual(disposedAgents, ['agent-acp-claude'])
    assert.equal(spawnedEnv[0]!.BIU_AGENT_ID, 'agent-acp-claude')
    const handoffPath = spawnedEnv[0]!.BIU_HANDOFF_FILE
    assert.ok(handoffPath && existsSync(handoffPath))

    await new Promise((r) => setTimeout(r, 60))
    assert.deepEqual(created[0]!.writes, [
      `claude --resume "acp-claude-sess-777" --append-system-prompt-file "${handoffPath}"\r`,
    ])

    // 2. Agent without remoteSessionId => does NOT dispose ACP session, still forwards handoff & BIU_AGENT_ID
    await createHandler({
      req: { headers: {} },
      params: {},
      json: async () => ({
        id: 'route-handoff-only',
        cliId: 'claude-code',
        agentId: 'agent-no-remote',
        initialCommand: 'claude',
      }),
      send(code: number) {
        statusCode = code
      },
    })
    assert.equal(statusCode, 200)
    assert.deepEqual(disposedAgents, ['agent-acp-claude'])
    assert.equal(spawnedEnv[1]!.BIU_AGENT_ID, 'agent-no-remote')
    const handoffOnlyPath = spawnedEnv[1]!.BIU_HANDOFF_FILE
    assert.ok(handoffOnlyPath && existsSync(handoffOnlyPath))

    await new Promise((r) => setTimeout(r, 60))
    assert.deepEqual(created[1]!.writes, [`claude --append-system-prompt-file "${handoffOnlyPath}"\r`])

    // 3. cliId === 'biu' skips agent resume resolution completely
    await createHandler({
      req: { headers: {} },
      params: {},
      json: async () => ({
        id: 'route-biu-skip',
        cliId: 'biu',
        agentId: 'agent-acp-claude',
        initialCommand: 'biu attach agent-acp-claude',
      }),
      send(code: number) {
        statusCode = code
      },
    })
    assert.equal(statusCode, 200)
    assert.deepEqual(fetchedAgents, ['agent-acp-claude', 'agent-no-remote'])
    // BIU_AGENT_ID is always injected when an agentId is provided (even for the built-in biu CLI),
    // so hooks know which BIU agent owns the terminal; no resume lookup happens for it though.
    assert.equal(spawnedEnv[2]!.BIU_AGENT_ID, 'agent-acp-claude')
    assert.equal(spawnedEnv[2]!.BIU_TERMINAL_ID, 'route-biu-skip')
    assert.equal(spawnedEnv[2]!.BIU_CLI_ID, 'biu')

    // 4. Restart route also forwards agentId and resolves resume
    await restartHandler({
      req: { headers: {} },
      params: { id: 'route-resume-claude' },
      json: async () => ({
        agentId: 'agent-acp-claude',
        initialCommand: 'claude',
      }),
      send(code: number) {
        statusCode = code
      },
    })
    assert.equal(statusCode, 200)
    assert.deepEqual(disposedAgents, ['agent-acp-claude', 'agent-acp-claude'])
    assert.equal(spawnedEnv[3]!.BIU_AGENT_ID, 'agent-acp-claude')

    for (const fn of cleanups) fn()
    assert.equal(existsSync(handoffPath), false)
    assert.equal(existsSync(handoffOnlyPath), false)
  })
})

describe('external CLI sidecar transcript sync wiring', () => {
  test('BIU_AGENT_ID / BIU_TERMINAL_ID / BIU_CLI_ID are scrubbed from host env and injected per session', () => {
    const scrubbed = buildTerminalEnv(undefined, {
      PATH: '/usr/bin',
      BIU_AGENT_ID: 'host-agent',
      BIU_TERMINAL_ID: 'host-terminal',
      BIU_CLI_ID: 'host-cli',
    })
    assert.equal(scrubbed.BIU_AGENT_ID, undefined)
    assert.equal(scrubbed.BIU_TERMINAL_ID, undefined)
    assert.equal(scrubbed.BIU_CLI_ID, undefined)

    assert.deepEqual(buildBiuTerminalContextEnv({ agentId: ' a1 ', terminalId: 't1', cliId: ' codex ' }), {
      BIU_AGENT_ID: 'a1',
      BIU_TERMINAL_ID: 't1',
      BIU_CLI_ID: 'codex',
    })
    assert.deepEqual(buildBiuTerminalContextEnv({}), {})
    assert.deepEqual(buildBiuCliEnv({ hostUrl: 'http://127.0.0.1:1', agentId: 'a2', terminalId: 't2', cliId: 'gemini' }), {
      BIU_HOST_URL: 'http://127.0.0.1:1',
      BIU_AGENT_ID: 'a2',
      BIU_TERMINAL_ID: 't2',
      BIU_CLI_ID: 'gemini',
    })

    const prev = {
      a: process.env.BIU_AGENT_ID,
      t: process.env.BIU_TERMINAL_ID,
      c: process.env.BIU_CLI_ID,
    }
    process.env.BIU_AGENT_ID = 'leaky-agent'
    process.env.BIU_TERMINAL_ID = 'leaky-terminal'
    process.env.BIU_CLI_ID = 'leaky-cli'
    try {
      const { spawnedEnv, spawnFn } = createMockSpawn()
      const pool = new TerminalPtyPool({ spawnFn })
      pool.createOrGet({ id: 'plain' })
      pool.createOrGet({ id: 'with-agent', cliId: 'codex', agentId: 'agent-7' })
      assert.equal(spawnedEnv[0]!.BIU_AGENT_ID, undefined)
      assert.equal(spawnedEnv[0]!.BIU_TERMINAL_ID, 'plain')
      assert.equal(spawnedEnv[0]!.BIU_CLI_ID, undefined)
      assert.equal(spawnedEnv[1]!.BIU_AGENT_ID, 'agent-7')
      assert.equal(spawnedEnv[1]!.BIU_TERMINAL_ID, 'with-agent')
      assert.equal(spawnedEnv[1]!.BIU_CLI_ID, 'codex')
      pool.destroyAll()
    } finally {
      for (const [key, value] of [
        ['BIU_AGENT_ID', prev.a],
        ['BIU_TERMINAL_ID', prev.t],
        ['BIU_CLI_ID', prev.c],
      ] as const) {
        if (value === undefined) delete process.env[key]
        else process.env[key] = value
      }
    }
  })

  test('TerminalPtyPool invokes onSessionExit only for natural PTY exits', () => {
    const { created, spawnFn } = createMockSpawn()
    const exited: string[] = []
    const pool = new TerminalPtyPool({ spawnFn, onSessionExit: (id) => exited.push(id) })
    pool.createOrGet({ id: 'natural' })
    pool.createOrGet({ id: 'destroyed' })
    created[0]!.emitExit(0)
    pool.destroy('destroyed')
    assert.deepEqual(exited, ['natural'])
    pool.destroyAll()
  })

  interface SyncHostOptions {
    account?: { id: string; token: string } | null
    withAccountStore?: boolean
    manager?: TerminalCliSyncManager
    cliSyncOptions?: ConstructorParameters<typeof TerminalCliSyncManager>[1]
    sessionConfig?: Record<string, unknown>
    inWorkspaceAsync?: (agentId: string) => Promise<boolean>
    disposeAcpSession?: (agentId: string) => boolean | void
  }

  function createSyncHost(opts: SyncHostOptions = {}) {
    const { created, spawnedEnv, spawnFn } = createMockSpawn()
    const routes = new Map<string, RouteHandler>()
    const cleanups: Array<() => void> = []
    const appended: Array<{ agentId: string; event: Record<string, unknown> }> = []
    const patches: Array<{ agentId: string; patch: Record<string, unknown> }> = []
    const timeline: string[] = []
    const record: { config: Record<string, unknown>; events: Array<Record<string, unknown>> } = {
      config: { ...(opts.sessionConfig ?? {}) },
      events: [],
    }
    const services: Record<string, unknown> = {
      sessions: {
        get: async () => ({ config: record.config, events: record.events }),
        append: async (agentId: string, event: Record<string, unknown>) => {
          const seq = record.events.length + 1
          appended.push({ agentId, event })
          timeline.push(`append:${created.every((pty) => !pty.killed) ? 'pty-alive' : 'pty-killed'}`)
          record.events.push({ ...event, seq, ts: seq })
          return { seq }
        },
        patchConfig: async (agentId: string, patch: Record<string, unknown>) => {
          patches.push({ agentId, patch })
          record.config = { ...record.config, ...patch }
        },
        ...(opts.inWorkspaceAsync ? { inWorkspaceAsync: opts.inWorkspaceAsync } : {}),
      },
      ...(opts.disposeAcpSession ? { agentLoop: { disposeAcpSession: opts.disposeAcpSession } } : {}),
    }
    if (opts.withAccountStore ?? Boolean(opts.account)) {
      services.account = {
        store: {
          accountByTokenAsync: async (token: string) =>
            opts.account && token === opts.account.token ? { id: opts.account.id } : null,
          peekActiveWorkspaceId: () => null,
        },
      }
    }
    const fakeCtx = {
      http: {
        route(method: string, path: string, handler: RouteHandler) {
          routes.set(`${method} ${path}`, handler)
        },
        ws() {},
      },
      on() {
        return () => {}
      },
      get(name: string) {
        return services[name]
      },
      effect(fn: () => (() => void) | void) {
        const teardown = fn()
        if (teardown) cleanups.push(teardown)
      },
    } as unknown as Context
    apply(fakeCtx, {
      spawnFn,
      initialCommandDelayMs: 5,
      allowDesktopOverride: () => true,
      resolveMcpEndpoint: async () => null,
      cliSyncManager: opts.manager,
      cliSyncOptions: opts.cliSyncOptions,
    })
    async function call(
      key: string,
      input: { body?: unknown; params?: Record<string, string>; headers?: Record<string, string> } = {},
    ) {
      let statusCode = 0
      let responseBody: unknown = null
      await routes.get(key)!({
        req: { headers: input.headers ?? {}, socket: {} },
        params: input.params ?? {},
        json: async () => input.body ?? {},
        send(code: number, body: unknown) {
          statusCode = code
          responseBody = body
        },
      })
      return { statusCode, responseBody }
    }
    return {
      created,
      spawnedEnv,
      appended,
      patches,
      timeline,
      record,
      call,
      dispose: () => cleanups.forEach((fn) => fn()),
    }
  }

  function createStubManager() {
    const calls: Array<string> = []
    const registered: RegisterTerminalSyncInput[] = []
    const ingested: IngestCliHookInput[] = []
    const stub = {
      registerTerminal: (input: RegisterTerminalSyncInput) => {
        calls.push(`register:${input.terminalSessionId}`)
        registered.push(input)
      },
      flushAndUnregister: async (id: string): Promise<IngestCliHookResult> => {
        calls.push(`flush:${id}`)
        return { ok: true, syncedCount: 0 }
      },
      ingestHook: async (input: IngestCliHookInput): Promise<IngestCliHookResult> => {
        calls.push('ingest')
        ingested.push(input)
        return { ok: true, agentId: input.agentId, syncedCount: 2 }
      },
      syncTerminal: async (): Promise<IngestCliHookResult> => ({ ok: true, syncedCount: 0 }),
      disposeAll: () => {
        calls.push('disposeAll')
      },
    }
    return { manager: stub as unknown as TerminalCliSyncManager, calls, registered, ingested }
  }

  test('create/restart register external CLIs only, DELETE flushes before PTY teardown, cleanup disposes manager', async () => {
    const { manager, calls, registered } = createStubManager()
    const host = createSyncHost({ manager })

    // external CLI + agentId => registered with resume seed context
    let res = await host.call('POST /api/terminal/sessions', {
      body: { id: 'tab-1', cliId: 'claude-code', agentId: 'agent-1', workspaceId: 'ws-1', initialCommand: 'claude' },
    })
    assert.equal(res.statusCode, 200)
    assert.equal(registered.length, 1)
    assert.equal(registered[0]!.terminalSessionId, 'tab-1')
    assert.equal(registered[0]!.agentId, 'agent-1')
    assert.equal(registered[0]!.cliId, 'claude-code')
    assert.equal(typeof registered[0]!.cwd, 'string')
    assert.equal(host.spawnedEnv[0]!.BIU_AGENT_ID, 'agent-1')
    assert.equal(host.spawnedEnv[0]!.BIU_TERMINAL_ID, 'tab-1')
    assert.equal(host.spawnedEnv[0]!.BIU_CLI_ID, 'claude-code')

    // re-POST of an existing tab does not double register
    await host.call('POST /api/terminal/sessions', { body: { id: 'tab-1', cliId: 'claude-code', agentId: 'agent-1' } })
    assert.equal(registered.length, 1)

    // built-in biu CLI, or no agent => no sidecar
    await host.call('POST /api/terminal/sessions', { body: { id: 'tab-biu', cliId: 'biu', agentId: 'agent-1' } })
    await host.call('POST /api/terminal/sessions', { body: { id: 'tab-noagent', cliId: 'codex' } })
    assert.equal(registered.length, 1)

    // restart flushes the old process then re-registers
    res = await host.call('POST /api/terminal/sessions/:id/restart', {
      params: { id: 'tab-1' },
      body: { agentId: 'agent-1', cliId: 'codex', initialCommand: 'codex' },
    })
    assert.equal(res.statusCode, 200)
    assert.equal(registered.length, 2)
    assert.equal(registered[1]!.cliId, 'codex')
    assert.ok(calls.indexOf('flush:tab-1') < calls.lastIndexOf('register:tab-1'))

    // DELETE flushes BEFORE the PTY is killed
    const codexPty = host.created[host.created.length - 1]!
    let killedAtFlush: boolean | undefined
    const origFlush = manager.flushAndUnregister.bind(manager)
    ;(manager as unknown as { flushAndUnregister: typeof origFlush }).flushAndUnregister = async (id) => {
      killedAtFlush = host.created.some((pty) => pty.killed && pty === codexPty)
      return origFlush(id)
    }
    res = await host.call('DELETE /api/terminal/sessions/:id', { params: { id: 'tab-1' } })
    assert.equal(res.statusCode, 200)
    assert.deepEqual(res.responseBody, { ok: true, removed: true })
    assert.equal(killedAtFlush, false)
    assert.equal(codexPty.killed, true)

    // natural PTY exit => flushAndUnregister
    calls.length = 0
    host.created[2]!.emitExit(0) // 'tab-noagent'
    await new Promise((r) => setTimeout(r, 5))
    assert.ok(calls.includes('flush:tab-noagent'))

    host.dispose()
    assert.ok(calls.includes('disposeAll'))
  })

  test('POST /api/terminal/cli-sync forwards validated hook payload, 401 without account, 403 when desktop disabled', async () => {
    const { manager, ingested } = createStubManager()
    const host = createSyncHost({ manager, account: { id: 'acct-1', token: 'tok-1' } })

    const denied = await host.call('POST /api/terminal/cli-sync', { body: { agentId: 'a' } })
    assert.equal(denied.statusCode, 401)
    const badToken = await host.call('POST /api/terminal/cli-sync', {
      body: { agentId: 'a' },
      headers: { authorization: 'Bearer nope' },
    })
    assert.equal(badToken.statusCode, 401)
    assert.equal(ingested.length, 0)

    const validClaudeTranscript = join(homedir(), '.claude', 'projects', 'test-proj', 'x.jsonl')
    const ok = await host.call('POST /api/terminal/cli-sync', {
      headers: { authorization: 'Bearer tok-1' },
      body: {
        agentId: ' agent-1 ',
        terminalSessionId: 'tab-1',
        cliId: 'claude-code',
        remoteSessionId: 'sess-1',
        transcriptPath: validClaudeTranscript,
        cwd: '/tmp',
        event: 'Stop',
        accountId: 'spoofed',
      },
    })
    assert.equal(ok.statusCode, 200)
    assert.deepEqual(ok.responseBody, { ok: true, agentId: 'agent-1', syncedCount: 2 })
    assert.equal(ingested.length, 1)
    assert.equal(ingested[0]!.agentId, 'agent-1')
    assert.equal(ingested[0]!.accountId, 'acct-1')
    assert.equal(ingested[0]!.event, 'Stop')

    // no account system (local dev mode) => allowed unauthenticated
    const dev = createSyncHost({ manager })
    const devRes = await dev.call('POST /api/terminal/cli-sync', { body: { agentId: 'a2' } })
    assert.equal(devRes.statusCode, 200)
    assert.equal(ingested[ingested.length - 1]!.accountId, undefined)
  })

  describe('with the real TerminalCliSyncManager', () => {
    const claudeLine = (obj: unknown) => `${JSON.stringify(obj)}\n`
    const userLine = (uuid: string, text: string) =>
      claudeLine({ type: 'user', uuid, message: { role: 'user', content: text } })
    const assistantLine = (uuid: string, text: string) =>
      claudeLine({ type: 'assistant', uuid, message: { role: 'assistant', content: [{ type: 'text', text }] } })

    test('DELETE flushes new Claude turns into sessions.append + acpRemoteSessions before PTY is destroyed', async () => {
      const home = mkdtempSync(join(tmpdir(), 'biu-cli-sync-home-'))
      const cwd = mkdtempSync(join(tmpdir(), 'biu-cli-sync-cwd-'))
      try {
        const host = createSyncHost({ cliSyncOptions: { homeDir: home, pollIntervalMs: 600_000 } })
        const created = await host.call('POST /api/terminal/sessions', {
          body: { id: 'tab-real', cliId: 'claude-code', agentId: 'agent-real', cwd },
        })
        assert.equal(created.statusCode, 200)
        const sessionCwd = (created.responseBody as { session: { cwd: string } }).session.cwd

        // The CLI starts later and writes a brand-new transcript (auto-discovered, zero config).
        const { encodeClaudeProjectDir } = await import('./cli-transcript-sync.ts')
        const projectDir = join(home, '.claude', 'projects', encodeClaudeProjectDir(sessionCwd))
        mkdirSync(projectDir, { recursive: true })
        writeFileSync(
          join(projectDir, 'claude-sess-9.jsonl'),
          userLine('u1', 'hello from terminal') + assistantLine('a1', 'hi there'),
        )

        const res = await host.call('DELETE /api/terminal/sessions/:id', { params: { id: 'tab-real' } })
        assert.equal(res.statusCode, 200)
        const texts = host.appended.map((a) => a.event.text).filter(Boolean)
        assert.deepEqual(texts, ['hello from terminal', 'hi there'])
        assert.ok(host.timeline.length > 0)
        assert.ok(host.timeline.every((entry) => entry === 'append:pty-alive'))
        assert.equal(host.created[0]!.killed, true)
        const expected = buildCliRemoteSessionPatch({}, 'claude-code', 'claude-sess-9')
        const remote = (host.record.config.acpRemoteSessions ?? {}) as Record<string, { sessionId: string }>
        const key = Object.keys(expected!.acpRemoteSessions ?? {})[0]!
        assert.equal(remote[key]?.sessionId, 'claude-sess-9')
        host.dispose()
      } finally {
        rmSync(home, { recursive: true, force: true })
        rmSync(cwd, { recursive: true, force: true })
      }
    })

    test('POST /api/terminal/cli-sync ingests an explicit transcript hook and updates acpRemoteSessions', async () => {
      const home = mkdtempSync(join(tmpdir(), 'biu-cli-sync-hook-'))
      try {
        const projDir = join(home, '.claude', 'projects', 'hook-proj')
        mkdirSync(projDir, { recursive: true })
        const transcriptPath = join(projDir, 'hook-sess.jsonl')
        writeFileSync(transcriptPath, userLine('u1', 'question') + assistantLine('a1', 'answer'))
        const host = createSyncHost({
          account: { id: 'acct-9', token: 'tok-9' },
          cliSyncOptions: { homeDir: home, pollIntervalMs: 600_000 },
        })
        const unauth = await host.call('POST /api/terminal/cli-sync', {
          body: { agentId: 'agent-hook', cliId: 'claude-code', remoteSessionId: 'hook-sess', transcriptPath },
        })
        assert.equal(unauth.statusCode, 401)
        assert.equal(host.appended.length, 0)

        const res = await host.call('POST /api/terminal/cli-sync', {
          headers: { authorization: 'Bearer tok-9' },
          body: {
            agentId: 'agent-hook',
            cliId: 'claude-code',
            remoteSessionId: 'hook-sess',
            transcriptPath,
            event: 'Stop',
          },
        })
        assert.equal(res.statusCode, 200)
        const result = res.responseBody as IngestCliHookResult
        assert.equal(result.ok, true)
        assert.ok(result.syncedCount >= 2)
        assert.deepEqual(
          host.appended.map((a) => a.event.text).filter(Boolean),
          ['question', 'answer'],
        )
        const expected = buildCliRemoteSessionPatch({}, 'claude-code', 'hook-sess')
        const key = Object.keys(expected!.acpRemoteSessions ?? {})[0]!
        const remote = (host.record.config.acpRemoteSessions ?? {}) as Record<string, { sessionId: string }>
        assert.equal(remote[key]?.sessionId, 'hook-sess')

        // replaying the same hook never duplicates turns
        const before = host.appended.length
        await host.call('POST /api/terminal/cli-sync', {
          headers: { authorization: 'Bearer tok-9' },
          body: { agentId: 'agent-hook', cliId: 'claude-code', remoteSessionId: 'hook-sess', transcriptPath },
        })
        assert.equal(host.appended.length, before)
        host.dispose()
      } finally {
        rmSync(home, { recursive: true, force: true })
      }
    })

    test('reports terminal-cli working/waiting/idle state and binding to AgentStateService across CLI turns', async () => {
      const home = mkdtempSync(join(tmpdir(), 'biu-cli-busy-home-'))
      try {
        const transcriptDir = join(home, '.claude', 'projects', 'busy-proj')
        mkdirSync(transcriptDir, { recursive: true })
        const transcriptPath = join(transcriptDir, 'busy-hook.jsonl')
        const stateReports: Array<{ agentId: string; working?: boolean; waiting?: boolean; step?: number; exitCode?: number }> = []
        const bindingReports: Array<{ agentId: string; binding: unknown }> = []
        const routes = new Map<string, RouteHandler>()
        const cleanups: Array<() => void> = []
        const { spawnFn } = createMockSpawn()
        const events: Array<Record<string, unknown>> = []
        let seq = 0

        const sessionsSvc = {
          get: async () => ({ config: {}, events }),
          append: async (_id: string, event: Record<string, unknown>) => {
            seq += 1
            events.push({ ...event, seq })
            return { seq }
          },
          patchConfig: async () => {},
        }
        const agentStateSvc = {
          reportTerminalState: (
            agentId: string,
            report: { working?: boolean; waiting?: boolean; step?: number; exitCode?: number },
          ) => {
            stateReports.push({ agentId, ...report })
          },
          setTerminalBinding: (agentId: string, binding: unknown) => {
            bindingReports.push({ agentId, binding })
          },
        }

        const fakeCtx = {
          http: {
            route(method: string, path: string, handler: RouteHandler) {
              routes.set(`${method} ${path}`, handler)
            },
            ws() {},
          },
          on() {
            return () => {}
          },
          emit() {},
          get(name: string) {
            if (name === 'sessions') return sessionsSvc
            if (name === 'agentState') return agentStateSvc
            return undefined
          },
          effect(fn: () => (() => void) | void) {
            const teardown = fn()
            if (teardown) cleanups.push(teardown)
          },
        } as unknown as Context

        apply(fakeCtx, {
          spawnFn,
          initialCommandDelayMs: 5,
          allowDesktopOverride: () => true,
          resolveMcpEndpoint: async () => null,
          cliSyncOptions: { homeDir: home, pollIntervalMs: 600_000 },
        })

        const call = async (key: string, body: unknown, params: Record<string, string> = {}) => {
          let statusCode = 0
          await routes.get(key)!({
            req: { headers: {}, socket: {} },
            params,
            json: async () => body,
            send(code: number) {
              statusCode = code
            },
          })
          return statusCode
        }

        // Open terminal bound to agent-live -> reports terminal binding to AgentStateService
        assert.equal(
          await call('POST /api/terminal/sessions', {
            id: 'term-live',
            cliId: 'claude-code',
            agentId: 'agent-live',
            cwd: home,
            initialCommand: 'claude',
          }),
          200,
        )
        assert.deepEqual(bindingReports.at(-1), {
          agentId: 'agent-live',
          binding: { cliId: 'claude-code', terminalSessionId: 'term-live', fallbackKind: 'native' },
        })

        // Turn starts (user message only, no reply yet) -> reports working=true
        writeFileSync(transcriptPath, userLine('u1', 'working hard'))
        assert.equal(
          await call('POST /api/terminal/cli-sync', {
            agentId: 'agent-live',
            terminalSessionId: 'term-live',
            cliId: 'claude-code',
            remoteSessionId: 'busy-hook',
            transcriptPath,
          }),
          200,
        )
        assert.equal(stateReports.at(-1)?.agentId, 'agent-live')
        assert.equal(stateReports.at(-1)?.working, true)
        assert.equal(stateReports.at(-1)?.step, 0)

        // DELETE terminal mid-turn -> flushes turn/end, reports working=false, clears binding
        assert.equal(await call('DELETE /api/terminal/sessions/:id', {}, { id: 'term-live' }), 200)
        assert.equal(stateReports.at(-1)?.agentId, 'agent-live')
        assert.equal(stateReports.at(-1)?.working, false)
        assert.deepEqual(bindingReports.at(-1), { agentId: 'agent-live', binding: null })

        for (const fn of cleanups) fn()
      } finally {
        rmSync(home, { recursive: true, force: true })
      }
    })
  })

  describe('host route hardening (restart, sanitized id, transcriptPath containment & workspace auth)', () => {
    test('POST /api/terminal/sessions/:id/restart returns 404 early before flush/ACP dispose, and relaunches CLI command when initialCommand is omitted', async () => {
      const { manager, calls } = createStubManager()
      const disposedAcp: string[] = []
      const host = createSyncHost({
        manager,
        sessionConfig: {
          acpRemoteSessions: {
            'npx -y @zed-industries/claude-code-acp': { sessionId: 'fresh-claude-sid' },
          },
        },
        disposeAcpSession: (agentId) => {
          disposedAcp.push(agentId)
          return true
        },
      })

      // 1. Missing session => 404 early, zero flush, zero ACP dispose
      const missing = await host.call('POST /api/terminal/sessions/:id/restart', {
        params: { id: 'does-not-exist' },
        body: { agentId: 'agent-1', cliId: 'claude-code' },
      })
      assert.equal(missing.statusCode, 404)
      assert.deepEqual(calls, [])
      assert.deepEqual(disposedAcp, [])

      // 2. Create interactive CLI session, then restart WITHOUT initialCommand => relaunches `claude --resume`
      const created = await host.call('POST /api/terminal/sessions', {
        body: { id: 'agent-a1', cliId: 'claude-code', agentId: 'a1', initialCommand: 'claude' },
      })
      assert.equal(created.statusCode, 200)

      const restarted = await host.call('POST /api/terminal/sessions/:id/restart', {
        params: { id: 'agent-a1' },
        body: {},
      })
      assert.equal(restarted.statusCode, 200)
      await new Promise((r) => setTimeout(r, 40))
      const restartedPty = host.created[host.created.length - 1]!
      assert.equal(restartedPty.writes.length, 1)
      assert.ok(restartedPty.writes[0]!.startsWith('claude --resume "fresh-claude-sid"'), `got: ${restartedPty.writes[0]}`)
      host.dispose()
    })

    test('POST /api/terminal/sessions uses sanitized id for existedBefore check so duplicate POST does not double-register sync', async () => {
      const { manager, registered } = createStubManager()
      const host = createSyncHost({ manager })

      await host.call('POST /api/terminal/sessions', {
        body: { id: 'tab 1!', cliId: 'claude-code', agentId: 'agent-san' },
      })
      assert.equal(registered.length, 1)
      assert.equal(registered[0]!.terminalSessionId, 'tab1')

      // Second POST with unsanitized id that sanitizes to 'tab1' must NOT re-register
      await host.call('POST /api/terminal/sessions', {
        body: { id: 'tab 1!', cliId: 'claude-code', agentId: 'agent-san' },
      })
      assert.equal(registered.length, 1)
      host.dispose()
    })

    test('POST /api/terminal/cli-sync rejects transcriptPath outside provider root (incl. traversal & symlink escape) and enforces inWorkspaceAsync', async () => {
      const home = mkdtempSync(join(tmpdir(), 'biu-sec-home-'))
      const outside = mkdtempSync(join(tmpdir(), 'biu-sec-out-'))
      try {
        const claudeRoot = join(home, '.claude', 'projects')
        const codexRoot = join(home, '.codex', 'sessions')
        const geminiRoot = join(home, '.gemini')
        mkdirSync(claudeRoot, { recursive: true })
        mkdirSync(codexRoot, { recursive: true })
        mkdirSync(geminiRoot, { recursive: true })

        const outsideFile = join(outside, 'secret.jsonl')
        writeFileSync(outsideFile, '{"secret":true}\n')
        const symlinkEscape = join(claudeRoot, 'escape-link.jsonl')
        symlinkSync(outsideFile, symlinkEscape)

        const validClaude = join(claudeRoot, 'proj', 'ok.jsonl')
        const validCodex = join(codexRoot, '2026', '01', 'rollout.jsonl')
        const validGemini = join(geminiRoot, 'tmp', 'session.json')

        assert.ok(validateCliSyncTranscriptPath(validClaude, 'claude-code', home))
        assert.ok(validateCliSyncTranscriptPath(validCodex, 'codex', home))
        assert.ok(validateCliSyncTranscriptPath(validGemini, 'gemini', home))
        assert.ok(validateCliSyncTranscriptPath(validGemini, 'agy', home))

        // Outside paths, traversal, symlink escape, and cross-provider roots must all be rejected
        assert.equal(validateCliSyncTranscriptPath(outsideFile, 'claude-code', home), null)
        assert.equal(validateCliSyncTranscriptPath('/etc/passwd', 'claude-code', home), null)
        assert.equal(validateCliSyncTranscriptPath(join(claudeRoot, '..', '..', 'etc', 'passwd'), 'claude-code', home), null)
        assert.equal(validateCliSyncTranscriptPath(symlinkEscape, 'claude-code', home), null)
        assert.equal(validateCliSyncTranscriptPath(validGemini, 'claude-code', home), null)
        assert.equal(validateCliSyncTranscriptPath(validClaude, 'codex', home), null)

        const { manager, ingested } = createStubManager()
        const host = createSyncHost({
          manager,
          cliSyncOptions: { homeDir: home },
          inWorkspaceAsync: async (agentId) => agentId === 'allowed-agent',
        })

        // Outside transcriptPath => 400
        const badPath = await host.call('POST /api/terminal/cli-sync', {
          body: { agentId: 'allowed-agent', cliId: 'claude-code', transcriptPath: outsideFile },
        })
        assert.equal(badPath.statusCode, 400)
        assert.equal(ingested.length, 0)

        // Symlink escape => 400
        const badSymlink = await host.call('POST /api/terminal/cli-sync', {
          body: { agentId: 'allowed-agent', cliId: 'claude-code', transcriptPath: symlinkEscape },
        })
        assert.equal(badSymlink.statusCode, 400)
        assert.equal(ingested.length, 0)

        // Agent outside workspace => 403
        const forbiddenAgent = await host.call('POST /api/terminal/cli-sync', {
          body: { agentId: 'other-ws-agent', cliId: 'claude-code', transcriptPath: validClaude },
        })
        assert.equal(forbiddenAgent.statusCode, 403)
        assert.equal(ingested.length, 0)

        // Allowed agent + valid path => 200
        const allowed = await host.call('POST /api/terminal/cli-sync', {
          body: { agentId: 'allowed-agent', cliId: 'claude-code', transcriptPath: validClaude },
        })
        assert.equal(allowed.statusCode, 200)
        assert.equal(ingested.length, 1)

        host.dispose()
      } finally {
        rmSync(home, { recursive: true, force: true })
        rmSync(outside, { recursive: true, force: true })
      }
    })

    test('evictOldest prioritizes exited sessions BEFORE live detached sessions, and createOrGet respawns exited agent-<id> sessions', () => {
      const { created, spawnFn } = createMockSpawn()
      const pool = new TerminalPtyPool({ spawnFn, maxSessions: 2 })

      pool.createOrGet({ id: 'live-detached' })
      pool.createOrGet({ id: 'exited-attached' })
      // Attach a listener to exited-attached and mark it exited
      pool.attach('exited-attached', () => {})
      created[1]!.emitExit(0)

      // Spawning a 3rd session must evict the exited session BEFORE the live detached one!
      pool.createOrGet({ id: 'new-session' })
      assert.ok(pool.get('live-detached'), 'live detached session must survive when an exited session exists')
      assert.equal(pool.get('exited-attached'), null, 'exited session must be evicted first')
      assert.ok(pool.get('new-session'))

      // Deterministic agent-<id> session that exited must be destroyed & respawned on createOrGetDetailed
      const first = pool.createOrGetDetailed({ id: 'agent-respawn-1', agentId: 'respawn-1', cliId: 'claude-code' })
      assert.equal(first.created, true)
      const firstPid = first.session.pid
      const ptyForAgent = created.find((p) => p.pid === firstPid)!
      ptyForAgent.emitExit(1)
      assert.equal(pool.get('agent-respawn-1')?.exited, true)

      const second = pool.createOrGetDetailed({ id: 'agent-respawn-1', agentId: 'respawn-1', cliId: 'claude-code' })
      assert.equal(second.created, true, 'exited deterministic agent session must respawn with created: true')
      assert.equal(second.session.exited, false)
      assert.notEqual(second.session.pid, firstPid)
      pool.destroyAll()
    })

    test('bare-shell upgrade registers CLI sync even with empty initialCommand on reload fallback', async () => {
      const { manager, registered } = createStubManager()
      const host = createSyncHost({ manager })

      // 1. Bare shell created first on deterministic agent session id (no cliId)
      const bareRes = await host.call('POST /api/terminal/sessions', {
        body: { id: 'agent-upgrade-1', agentId: 'upgrade-1' },
      })
      assert.equal(bareRes.statusCode, 200)
      assert.equal(registered.length, 0)
      const barePid = (bareRes.responseBody as { session: { pid: number } }).session.pid

      // 2. Reload fallback POSTs cliId='claude-code' with NO initialCommand -> upgrades bare shell and registers CLI sync!
      const upgradedRes = await host.call('POST /api/terminal/sessions', {
        body: { id: 'agent-upgrade-1', agentId: 'upgrade-1', cliId: 'claude-code' },
      })
      assert.equal(upgradedRes.statusCode, 200)
      const upgradedSession = (upgradedRes.responseBody as { session: { pid: number; cliId?: string } }).session
      assert.notEqual(upgradedSession.pid, barePid, 'bare shell must be destroyed and replaced')
      assert.equal(upgradedSession.cliId, 'claude-code')
      assert.equal(registered.length, 1, 'upgrading bare shell must call registerCliSync')
      assert.equal(registered[0]!.cliId, 'claude-code')
      assert.equal(registered[0]!.agentId, 'upgrade-1')
      host.dispose()
    })

    test('reload fallback supports fallbackRunCommand when runCommand is not installed and never auto-launches CLI for install tabs', async () => {
      const { created, spawnFn } = createMockSpawn()
      const installedBins = new Set<string>()
      const pool = new TerminalPtyPool({
        spawnFn,
        initialCommandDelayMs: 25,
        commandExists: (bin) => installedBins.has(bin),
      })

      // 1. gemini not installed -> falls back to npx -y @google/gemini-cli
      pool.createOrGet({ id: 'gem-fallback', cliId: 'gemini' })
      // 2. install tab (English title) -> NO auto-launch command!
      pool.createOrGet({ id: 'gem-install-en', cliId: 'gemini', title: 'Install Gemini CLI' })
      // 3. install tab (Chinese title) -> NO auto-launch command!
      pool.createOrGet({ id: 'gem-install-zh', cliId: 'gemini', title: '安装 Gemini CLI' })
      // 4. gemini installed -> uses native `gemini`
      installedBins.add('gemini')
      pool.createOrGet({ id: 'gem-native', cliId: 'gemini' })

      await new Promise((r) => setTimeout(r, 60))
      assert.deepEqual(created[0]!.writes, ['npx -y @google/gemini-cli\r'])
      assert.deepEqual(created[1]!.writes, [])
      assert.deepEqual(created[2]!.writes, [])
      assert.deepEqual(created[3]!.writes, ['gemini\r'])
      pool.destroyAll()
    })

    test('startup race: missing sessions throws in cliSyncSink without advancing byteOffset, and events flush once sessions becomes ready', async () => {
      const home = mkdtempSync(join(tmpdir(), 'biu-race-home-'))
      const cwd = mkdtempSync(join(tmpdir(), 'biu-race-cwd-'))
      try {
        const projDir = join(home, '.claude', 'projects', 'race-proj')
        mkdirSync(projDir, { recursive: true })
        const transcriptPath = join(projDir, 'race-sess.jsonl')
        writeFileSync(
          transcriptPath,
          `${JSON.stringify({ type: 'user', uuid: 'r1', message: { role: 'user', content: 'do not drop me' } })}\n` +
            `${JSON.stringify({ type: 'assistant', uuid: 'r2', message: { id: 'mr2', stop_reason: 'end_turn', content: [{ type: 'text', text: 'preserved reply' }] } })}\n`,
        )

        const { spawnFn } = createMockSpawn()
        const routes = new Map<string, RouteHandler>()
        const cleanups: Array<() => void> = []
        const events: Array<Record<string, unknown>> = []
        let sessionsAvailable = false
        const injectCallbacks: Array<(inner: unknown) => void> = []

        const sessionsSvc = {
          get: async () => ({ config: {}, events }),
          append: async (_id: string, ev: Record<string, unknown>) => {
            const seq = events.length + 1
            events.push({ ...ev, seq })
            return { seq }
          },
          patchConfig: async () => {},
        }

        const fakeCtx = {
          http: {
            route(method: string, path: string, handler: RouteHandler) {
              routes.set(`${method} ${path}`, handler)
            },
            ws() {},
            broadcast() {},
          },
          on() {
            return () => {}
          },
          get(name: string) {
            return name === 'sessions' && sessionsAvailable ? sessionsSvc : undefined
          },
          inject(_deps: string[], cb: (inner: unknown) => void) {
            injectCallbacks.push(cb)
          },
          effect(fn: () => (() => void) | void) {
            const teardown = fn()
            if (teardown) cleanups.push(teardown)
          },
        } as unknown as Context

        apply(fakeCtx, {
          spawnFn,
          initialCommandDelayMs: 5,
          allowDesktopOverride: () => true,
          resolveMcpEndpoint: async () => null,
          cliSyncOptions: { homeDir: home, pollIntervalMs: 600_000 },
        })

        const call = async (key: string, body: unknown) => {
          let statusCode = 0
          let responseBody: unknown = null
          await routes.get(key)!({
            req: { headers: {}, socket: {} },
            params: {},
            json: async () => body,
            send(code: number, payload: unknown) {
              statusCode = code
              responseBody = payload
            },
          })
          return { statusCode, responseBody }
        }

        // While sessions is missing, cli-sync attempt fails cleanly (ok: false) and MUST NOT advance cursor!
        const earlyRes = await call('POST /api/terminal/cli-sync', {
          agentId: 'ag-race',
          cliId: 'claude-code',
          remoteSessionId: 'race-sess',
          transcriptPath,
        })
        assert.equal(earlyRes.statusCode, 200)
        assert.equal((earlyRes.responseBody as IngestCliHookResult).ok, false)
        assert.equal(events.length, 0)

        // Now sessions becomes ready -> retry ingests ALL events (nothing was dropped!)
        sessionsAvailable = true
        for (const cb of injectCallbacks) cb({ sessions: sessionsSvc })
        const retryRes = await call('POST /api/terminal/cli-sync', {
          agentId: 'ag-race',
          cliId: 'claude-code',
          remoteSessionId: 'race-sess',
          transcriptPath,
        })
        assert.equal(retryRes.statusCode, 200)
        assert.equal((retryRes.responseBody as IngestCliHookResult).ok, true)
        assert.deepEqual(
          events.filter((e) => e.type === 'user/message' || e.type === 'assistant/message').map((e) => e.text),
          ['do not drop me', 'preserved reply'],
        )
        cleanups.forEach((fn) => fn())
      } finally {
        rmSync(home, { recursive: true, force: true })
        rmSync(cwd, { recursive: true, force: true })
      }
    })

    test('detached PTY exit broadcasts terminal/session-exit with sessionId, agentId, exitCode and workspace/account scope', async () => {
      const { created, spawnFn } = createMockSpawn()
      const routes = new Map<string, RouteHandler>()
      const cleanups: Array<() => void> = []
      const broadcasts: Array<{ type: string; payload: unknown; workspaceId?: string; accountId?: string }> = []
      const { manager, calls } = createStubManager()

      const fakeCtx = {
        http: {
          route(method: string, path: string, handler: RouteHandler) {
            routes.set(`${method} ${path}`, handler)
          },
          ws() {},
          broadcast(type: string, payload: unknown, workspaceId?: string, accountId?: string) {
            broadcasts.push({ type, payload, workspaceId, accountId })
          },
        },
        on() {
          return () => {}
        },
        get(name: string) {
          if (name === 'account') {
            return {
              store: {
                accountByTokenAsync: async () => ({ id: 'acc-exit' }),
                isMemberAsync: async () => true,
                activeWorkspaceIdAsync: async () => 'ws-exit',
              },
            }
          }
          return undefined
        },
        effect(fn: () => (() => void) | void) {
          const teardown = fn()
          if (teardown) cleanups.push(teardown)
        },
      } as unknown as Context

      apply(fakeCtx, {
        spawnFn,
        initialCommandDelayMs: 5,
        allowDesktopOverride: () => true,
        resolveMcpEndpoint: async () => null,
        cliSyncManager: manager,
      })

      await routes.get('POST /api/terminal/sessions')!({
        req: {
          headers: { authorization: 'Bearer tok', 'x-biu-workspace-id': 'ws-exit' },
          socket: {},
        },
        params: {},
        json: async () => ({
          id: 'agent-exit-1',
          agentId: 'exit-1',
          cliId: 'claude-code',
          initialCommand: 'claude',
        }),
        send() {},
      })

      // PTY exits naturally while detached (zero WS listeners)
      created[0]!.emitExit(130)
      await new Promise((r) => setTimeout(r, 15))
      assert.ok(calls.includes('flush:agent-exit-1'))
      const exitEvent = broadcasts.find((b) => b.type === 'terminal/session-exit')
      assert.ok(exitEvent, 'must broadcast terminal/session-exit on natural PTY exit')
      assert.deepEqual(exitEvent.payload, {
        sessionId: 'agent-exit-1',
        agentId: 'exit-1',
        exitCode: 130,
      })
      assert.equal(exitEvent.workspaceId, 'ws-exit')
      assert.equal(exitEvent.accountId, 'acc-exit')
      cleanups.forEach((fn) => fn())
    })

    test('TerminalPtyPool signal detector: OSC 7501 probe/status, OSC title spinner, debounced waiting/idle after Ctrl+C, and agy Swarm Worker footer', async () => {
      const { created, spawnFn } = createMockSpawn()
      const signals: PtySignalEvent[] = []
      const pool = new TerminalPtyPool({
        spawnFn,
        initialCommandDelayMs: 5_000,
        ptySignalWaitingDebounceMs: 40,
        ptySignalIdleDebounceMs: 120,
        ptySignalInterruptIdleDebounceMs: 45,
        ptyActivityThrottleMs: 10,
        onPtySignal: (sig) => signals.push(sig),
      })

      pool.createOrGet({ id: 'sig-1', cliId: 'agy', titleLocked: true })
      const pty = created[0]!

      // 1. OSC 7501 probe `?` is answered, and explicit status emits immediately
      pty.emitData('\x1b]7501;?\x07')
      assert.ok(pty.writes.includes('\x1b]7501;supported\x07'))
      pty.emitData('\x1b]7501;working\x07')
      assert.equal(signals.at(-1)?.source, 'osc7501')
      assert.equal(signals.at(-1)?.state, 'working')

      // 2. Single idle frame interrupted by spinner MUST NOT falsely emit idle
      signals.length = 0
      pty.emitData('\x1b[2J\x1b[H❯ ')
      await new Promise((r) => setTimeout(r, 30))
      pty.emitData('\r\n⠋ Thinking... esc to cancel')
      await new Promise((r) => setTimeout(r, 130))
      assert.equal(
        signals.some((s) => s.state === 'idle'),
        false,
        'single idle frame followed by active spinner must never emit idle',
      )

      // 3. Approval prompt debounces for waitingDebounceMs -> waiting
      signals.length = 0
      pty.emitData('\x1b[2J\x1b[HDo you want to allow Bash(rm -rf)? [y/N] ')
      await new Promise((r) => setTimeout(r, 70))
      assert.equal(signals.at(-1)?.state, 'waiting')
      assert.equal(signals.at(-1)?.source, 'prompt_debounce')

      // 4. Ctrl+C (\x03) shortens idle debounce window and tracks lastInterruptAt
      signals.length = 0
      pool.write('sig-1', '\x03')
      pty.emitData('\x1b[2J\x1b[H^C\r\n❯ ')
      await new Promise((r) => setTimeout(r, 75))
      const idleSig = signals.find((s) => s.state === 'idle')
      assert.ok(idleSig, 'debounced idle signal should fire after interrupt quiet window')
      assert.ok(idleSig.lastInterruptAt > 0)

      // 5. agy active Swarm Worker footer -> working with hasActiveBackgroundWorkers: true, NEVER idle until cleared
      signals.length = 0
      pty.emitData(
        '\x1b[2J\x1b[HSwarm started.\r\n● Agent(worker: Swarm Worker (coder)) running\r\n● coordinator: waiting · alt+s board · alt+x dismiss\r\n❯ ',
      )
      await new Promise((r) => setTimeout(r, 150))
      assert.equal(signals.some((s) => s.state === 'idle'), false, 'active Swarm Worker footer must never emit idle')
      assert.equal(signals.some((s) => s.hasActiveBackgroundWorkers === true && s.state === 'working'), true)

      // Clear footer to clean idle prompt -> debounced idle fires with hasActiveBackgroundWorkers: false
      signals.length = 0
      pty.emitData('\x1b[2J\x1b[HAll workers completed.\r\n❯ ')
      await new Promise((r) => setTimeout(r, 160))
      const postSwarmIdle = signals.find((s) => s.state === 'idle')
      assert.ok(postSwarmIdle, 'idle should fire once Swarm Worker footer clears')
      assert.equal(postSwarmIdle.hasActiveBackgroundWorkers, false)

      // 5b. Finished agy swarm footer (`● Swarm(Work...)  Done · alt+s board · alt+x dismiss`) MUST NOT count as working!
      signals.length = 0
      pty.emitData(
        '\x1b[2J\x1b[H● Swarm(Work...)  Done · alt+s board · alt+x dismiss\r\n> \r\n? for shortcuts',
      )
      await new Promise((r) => setTimeout(r, 160))
      const doneSwarmIdle = signals.find((s) => s.state === 'idle')
      assert.ok(doneSwarmIdle, 'finished Swarm(...) Done footer with > prompt and ? for shortcuts must transition to idle')
      assert.equal(doneSwarmIdle.hasActiveBackgroundWorkers, false)

      // 5c. Finished agy swarm + `Interrupted · What should Antigravity CLI do` + `> ` emits IMMEDIATE idle (interrupt_prompt)
      signals.length = 0
      pty.emitData(
        '\x1b[2J\x1b[HInterrupted · What should Antigravity CLI do\r\n● Swarm(Work...)  Done · alt+s board · alt+x dismiss\r\n> \r\n? for shortcuts',
      )
      const immediateInterruptIdle = signals.at(-1)
      assert.equal(immediateInterruptIdle?.state, 'idle')
      assert.equal(immediateInterruptIdle?.source, 'interrupt_prompt')
      assert.equal(immediateInterruptIdle?.hasActiveBackgroundWorkers, false)

      // 6. OSC title braille spinner works even when titleLocked is true
      signals.length = 0
      pty.emitData('\x1b]0;⠋ Generating...\x07')
      assert.equal(signals.at(-1)?.state, 'working')
      assert.equal(signals.at(-1)?.hasActiveSpinner, true)

      // 6b. Restoring a neutral OSC title (e.g. "agy" or "zsh") clears sticky oscTitleSpinner
      signals.length = 0
      pty.emitData('\x1b]0;agy\x07')
      assert.equal(signals.at(-1)?.hasActiveSpinner, false)
      assert.notEqual(signals.at(-1)?.state, 'working')

      // 6c. Ctrl+C clears sticky oscTitleSpinner and lets debounced idle fire
      signals.length = 0
      pty.emitData('\x1b]0;⠋ Thinking...\x07')
      assert.equal(signals.at(-1)?.hasActiveSpinner, true)
      pool.write('sig-1', '\x03')
      pty.emitData('\x1b[2J\x1b[H^C\r\n❯ ')
      await new Promise((r) => setTimeout(r, 80))
      assert.equal(signals.some((s) => s.state === 'idle'), true, 'Ctrl+C must clear sticky oscTitleSpinner so idle fires')

      // 6d. Visible return to idle prompt clears sticky oscTitleSpinner even without another OSC title
      signals.length = 0
      pty.emitData('\x1b]0;⠋ Thinking...\x07')
      assert.equal(signals.at(-1)?.hasActiveSpinner, true)
      pty.emitData('\x1b[2J\x1b[HAll done.\r\n❯ ')
      await new Promise((r) => setTimeout(r, 160))
      assert.equal(signals.some((s) => s.state === 'idle'), true, 'returning to prompt must clear sticky oscTitleSpinner')

      // 7. Plain non-spinner PTY output emits `activity` (NEVER `working`), and prose mentioning Swarm Worker
      // or idle/waiting/ready/paused swarm rows NEVER triggers hasActiveBackgroundWorkers
      signals.length = 0
      pty.emitData('\x1b[2J\x1b[HWelcome to Antigravity CLI\r\nDiscussing Swarm Worker design\r\n● coordinator: waiting · alt+s board\r\n● Swarm Worker (coder) idle\r\n● Agent(worker: test) ready\r\n● Agent(worker: test) paused\r\n')
      assert.equal(
        signals.some((s) => s.state === 'working'),
        false,
        'plain banner / prose Swarm Worker / waiting-idle-ready-paused rows must never emit working',
      )
      assert.equal(
        signals.some((s) => s.hasActiveBackgroundWorkers),
        false,
        'prose Swarm Worker and waiting/idle/ready/paused rows must never trigger hasActiveBackgroundWorkers',
      )
      assert.equal(signals.at(-1)?.state, 'activity')

      pool.destroyAll()
    })
  })

  describe('Host 1:1 external CLI binding & message bridge', () => {
    test('enforces single live external CLI PTY per agentId across arbitrary session ids and replaces conflicting engines', async () => {
      const { manager } = createStubManager()
      const host = createSyncHost({ manager })

      // 1. First POST spawns `agy` for agent-uniq under custom id `custom-1`
      const first = await host.call('POST /api/terminal/sessions', {
        body: { id: 'custom-1', cliId: 'agy', agentId: 'agent-uniq', initialCommand: 'agy' },
      })
      assert.equal(first.statusCode, 200)
      assert.equal((first.responseBody as { session: { id: string } }).session.id, 'custom-1')

      // 2. Second POST with a DIFFERENT id (`custom-2`) for SAME (agent-uniq, agy) reuses `custom-1` without spawning a second PTY
      const second = await host.call('POST /api/terminal/sessions', {
        body: { id: 'custom-2', cliId: 'agy', agentId: 'agent-uniq', initialCommand: 'agy' },
      })
      assert.equal(second.statusCode, 200)
      assert.equal((second.responseBody as { session: { id: string } }).session.id, 'custom-1')
      const listedAfterReuse = await host.call('GET /api/terminal/sessions')
      assert.equal((listedAfterReuse.responseBody as { sessions: unknown[] }).sessions.length, 1)

      // 3. POST with a DIFFERENT external CLI (`claude-code`) for agent-uniq destroys `custom-1` and keeps only 1 live PTY
      const switched = await host.call('POST /api/terminal/sessions', {
        body: { id: 'agent-agent-uniq', cliId: 'claude-code', agentId: 'agent-uniq', initialCommand: 'claude' },
      })
      assert.equal(switched.statusCode, 200)
      assert.equal((switched.responseBody as { session: { id: string; cliId: string } }).session.id, 'agent-agent-uniq')
      const listedAfterSwitch = await host.call('GET /api/terminal/sessions')
      const sessionsAfterSwitch = (listedAfterSwitch.responseBody as { sessions: Array<{ id: string; cliId: string }> }).sessions
      assert.equal(sessionsAfterSwitch.length, 1)
      assert.equal(sessionsAfterSwitch[0]!.id, 'agent-agent-uniq')
      assert.equal(sessionsAfterSwitch[0]!.cliId, 'claude-code')

      host.dispose()
    })

    test('registers terminal-cli AgentRuntimeAdapter on agents service, delivers/cancels via PTY, and cleans up on agent/disposed', async () => {
      const routes = new Map<string, (rc: { params: Record<string, string>; req: { headers: Record<string, string> }; json: <T>() => Promise<T>; send: (code: number, body: unknown) => void }) => unknown>()
      const listeners = new Map<string, Set<(payload: unknown) => void>>()
      const cleanups: Array<() => void> = []
      const writtenByPty: string[] = []
      let registeredAdapter: {
        kind: string
        owns(id: string): boolean
        dispatch(agentId: string, input: { text: string; kind: 'wake' | 'inject' | 'steer'; wait: boolean }): Promise<{ text: string; steps: unknown[] }>
        cancel(agentId: string): Promise<boolean>
        release(agentId: string, opts?: { flush?: boolean; reason?: string }): Promise<void>
      } | null = null
      const setAdapter = (a: typeof registeredAdapter) => {
        registeredAdapter = a
      }
      const createdPtys: MockPty[] = []

      const fakeCtx = {
        http: {
          route: (method: string, path: string, handler: never) => {
            routes.set(`${method} ${path}`, handler)
          },
          ws: () => {},
        },
        effect: (fn: () => (() => void) | void) => {
          const dispose = fn()
          if (typeof dispose === 'function') cleanups.push(dispose)
        },
        on: (event: string, fn: (payload: unknown) => void) => {
          let set = listeners.get(event)
          if (!set) {
            set = new Set()
            listeners.set(event, set)
          }
          set.add(fn)
          return () => set!.delete(fn)
        },
        emit: (event: string, payload: unknown) => {
          for (const fn of listeners.get(event) ?? []) fn(payload)
        },
        get: (name: string) => {
          if (name === 'agents') {
            return {
              registerRuntimeAdapter: (adapter: typeof registeredAdapter) => {
                setAdapter(adapter)
                return () => {
                  if (registeredAdapter === adapter) setAdapter(null)
                }
              },
            }
          }
          return undefined
        },
      }

      apply(fakeCtx as unknown as Context, {
        allowDesktopOverride: () => true,
        spawnFn: (_file, _args, opts) => {
          const pty = new MockPty(9100 + createdPtys.length, opts.cols ?? 80, opts.rows ?? 24)
          const origWrite = pty.write.bind(pty)
          pty.write = (data: string) => {
            writtenByPty.push(data)
            origWrite(data)
          }
          createdPtys.push(pty)
          return pty
        },
        initialCommandDelayMs: 0,
        cliBridgeOptions: { submitDelayMs: 0, userInputBackoffMs: 0 },
      })

      const adapter = registeredAdapter as {
        kind: string
        owns(id: string): boolean
        dispatch(agentId: string, input: { text: string; kind: 'wake' | 'inject' | 'steer'; wait: boolean }): Promise<{ text: string; steps: unknown[] }>
        cancel(agentId: string): Promise<boolean>
        release(agentId: string, opts?: { flush?: boolean; reason?: string }): Promise<void>
      } | null
      assert.ok(adapter, 'core-terminal must register terminal-cli AgentRuntimeAdapter on agents')
      assert.equal(adapter.kind, 'terminal-cli')

      const postHandler = routes.get('POST /api/terminal/sessions')!
      let statusCode = 0
      await postHandler({
        params: {},
        req: { headers: {} },
        json: async () => ({ id: 'agent-ag-bridge', cliId: 'agy', agentId: 'ag-bridge', initialCommand: 'agy' }) as never,
        send: (code: number) => {
          statusCode = code
        },
      })
      assert.equal(statusCode, 200)
      assert.equal(adapter.owns('ag-bridge'), true)

      const pendingTurn = adapter.dispatch('ag-bridge', { text: '你好 CLI', kind: 'wake', wait: true })
      await new Promise((r) => setTimeout(r, 10))
      assert.ok(writtenByPty.some((chunk) => chunk.includes('\x1b[200~你好 CLI\x1b[201~')))
      assert.ok(writtenByPty.includes('\r'))

      fakeCtx.emit('agent/event', { agentId: 'ag-bridge', event: { type: 'turn/start' } })
      fakeCtx.emit('agent/event', { agentId: 'ag-bridge', event: { type: 'assistant/message', text: 'CLI 收到回复' } })
      fakeCtx.emit('agent/event', { agentId: 'ag-bridge', event: { type: 'turn/end' } })

      const turn = await pendingTurn
      assert.equal(turn.text, 'CLI 收到回复')

      // cancel() sends Ctrl+C (\x03) and aborts in-flight waiter while keeping terminal alive
      const pendingCancel = adapter.dispatch('ag-bridge', { text: '可中断任务', kind: 'wake', wait: true })
      await new Promise((r) => setTimeout(r, 10))
      assert.equal(await adapter.cancel('ag-bridge'), true)
      await assert.rejects(() => pendingCancel, /cancelled/)
      assert.equal(writtenByPty.at(-1), '\x03')
      assert.equal(adapter.owns('ag-bridge'), true)

      // Spawn a collaborative `biu` terminal and bare shell for same agent: agent/disposed MUST NOT kill them
      await postHandler({
        params: {},
        req: { headers: {} },
        json: async () => ({ id: 'term-biu-keep', cliId: 'biu', agentId: 'ag-bridge', initialCommand: 'biu' }) as never,
        send: () => {},
      })
      await postHandler({
        params: {},
        req: { headers: {} },
        json: async () => ({ id: 'term-bare-keep', agentId: 'ag-bridge' }) as never,
        send: () => {},
      })

      fakeCtx.emit('agent/disposed', { agentId: 'ag-bridge' })
      await new Promise((r) => setTimeout(r, 20))
      assert.equal(adapter.owns('ag-bridge'), false)
      assert.equal(createdPtys[0]!.killed, true, 'bound external CLI PTY must be destroyed on agent/disposed')
      assert.equal(createdPtys[1]!.killed, false, 'biu CLI terminal must NOT be destroyed')
      assert.equal(createdPtys[2]!.killed, false, 'bare shell terminal must NOT be destroyed')

      for (const fn of cleanups) fn()
    })

    test('PTY working->idle without open transcript clears working, biu/bare non-zero exit never contaminates agentState, external exit is atomic, and session/deleted + failed restart clear bindings', async () => {
      const { AgentStateService } = await import('@biu/host-sessions/state')
      const ctx = new Context()
      const agentState = new AgentStateService(ctx)
      const routes = new Map<
        string,
        (rc: {
          params: Record<string, string>
          req: { headers: Record<string, string> }
          json: <T>() => Promise<T>
          send: (code: number, body: unknown) => void
        }) => unknown
      >()
      const createdPtys: MockPty[] = []
      const emittedStates: Array<{ agentId: string; state: string; errorReason?: string; engineKind: string }> = []
      ctx.on('agent/state', (snap) => {
        emittedStates.push({
          agentId: snap.agentId,
          state: snap.state,
          ...(snap.errorReason ? { errorReason: snap.errorReason } : {}),
          engineKind: snap.engine.kind,
        })
      })
      ctx.provide('http' as never)
      ctx.set('http' as never, {
        route: (method: string, path: string, handler: never) => {
          routes.set(`${method} ${path}`, handler)
        },
        ws: () => {},
        broadcast: () => {},
      } as never)

      let failNextSpawn = false
      const fiber = await ctx.plugin({
        name: 'core-terminal-verifier-test',
        inject: ['http'],
        apply: (inner) =>
          apply(inner, {
            allowDesktopOverride: () => true,
            initialCommandDelayMs: 5_000,
            ptySignalIdleDebounceMs: 30,
            ptySignalWaitingDebounceMs: 20,
            ptyActivityThrottleMs: 5,
            spawnFn: (_file, _args, opts) => {
              if (failNextSpawn) {
                failNextSpawn = false
                throw new Error('simulated spawn failure')
              }
              const pty = new MockPty(9500 + createdPtys.length, opts.cols ?? 80, opts.rows ?? 24)
              createdPtys.push(pty)
              return pty
            },
            cliBridgeOptions: { submitDelayMs: 0, userInputBackoffMs: 0 },
            cliSyncOptions: { pollIntervalMs: 600_000 },
          }),
      })

      const call = async (key: string, body?: unknown, params: Record<string, string> = {}) => {
        let statusCode = 0
        let responseBody: unknown = null
        await routes.get(key)!({
          params,
          req: { headers: {} },
          json: async () => (body ?? {}) as never,
          send: (code: number, payload: unknown) => {
            statusCode = code
            responseBody = payload
          },
        })
        return { statusCode, responseBody }
      }

      try {
        // 1. PTY working -> idle without any open transcript turn (e.g. CLI startup spinner or /help) MUST clear working
        await call('POST /api/terminal/sessions', {
          id: 'term-ghost-1',
          agentId: 'ag-ghost',
          cliId: 'agy',
          initialCommand: 'agy',
        })
        assert.equal(agentState.getSnapshot('ag-ghost').state, 'idle')
        createdPtys[0]!.emitData('\x1b]7501;working\x07')
        assert.equal(agentState.getSnapshot('ag-ghost').state, 'working')
        createdPtys[0]!.emitData('\x1b]7501;idle\x07')
        assert.equal(agentState.getSnapshot('ag-ghost').state, 'idle', 'PTY idle without open turn must clear working')

        // 2. Collaborative `biu` CLI tab & bare shell non-zero exit MUST NOT contaminate Native/ACP agentState
        await call('POST /api/terminal/sessions', {
          id: 'term-biu-1',
          agentId: 'ag-native',
          cliId: 'biu',
          initialCommand: 'biu attach ag-native',
        })
        await call('POST /api/terminal/sessions', {
          id: 'term-bare-1',
          agentId: 'ag-native',
        })
        emittedStates.length = 0
        createdPtys[1]!.emitExit(137)
        createdPtys[2]!.emitExit(1)
        assert.equal(agentState.getSnapshot('ag-native').state, 'idle')
        assert.equal(
          emittedStates.some((e) => e.agentId === 'ag-native'),
          false,
          'biu and bare shell exits must never emit error/state updates for Native/ACP agents',
        )

        // 3. External CLI non-zero exit atomically clears binding and transitions straight to error (NO transient idle!)
        emittedStates.length = 0
        createdPtys[0]!.emitData('\x1b]7501;working\x07')
        assert.equal(agentState.getSnapshot('ag-ghost').state, 'working')
        emittedStates.length = 0
        createdPtys[0]!.emitExit(137)
        const ghostAfterExit = emittedStates.filter((e) => e.agentId === 'ag-ghost')
        assert.equal(ghostAfterExit.length, 1, 'external non-zero exit must emit exactly one atomic snapshot')
        assert.equal(ghostAfterExit[0]!.state, 'error')
        assert.equal(ghostAfterExit[0]!.errorReason, 'exit_code_137')
        assert.equal(ghostAfterExit[0]!.engineKind, 'native')

        // 4. session/deleted destroys bound external CLI PTY cleanly
        await call('POST /api/terminal/sessions', {
          id: 'term-del-1',
          agentId: 'ag-del',
          cliId: 'claude-code',
          initialCommand: 'claude',
        })
        assert.equal(agentState.getSnapshot('ag-del').engine.kind, 'terminal-cli')
        const delPty = createdPtys.at(-1)!
        ctx.emit('session/deleted', { agentId: 'ag-del' })
        await new Promise((r) => setTimeout(r, 25))
        assert.equal(delPty.killed, true, 'session/deleted must destroy bound external CLI PTY')

        // 5. Failed POST /api/terminal/sessions/:id/restart clears stale terminalBinding on agentState
        await call('POST /api/terminal/sessions', {
          id: 'term-restart-fail',
          agentId: 'ag-restart-fail',
          cliId: 'claude-code',
          initialCommand: 'claude',
        })
        assert.equal(agentState.getSnapshot('ag-restart-fail').engine.kind, 'terminal-cli')
        failNextSpawn = true
        const restartRes = await call('POST /api/terminal/sessions/:id/restart', {}, { id: 'term-restart-fail' })
        assert.equal(restartRes.statusCode, 500)
        assert.equal(
          agentState.getSnapshot('ag-restart-fail').engine.kind,
          'native',
          'failed terminal restart must clear stale terminal-cli binding on agentState',
        )

        // 6. Idle agy terminal receiving arbitrary non-spinner PTY output (welcome banner, redraws, no prompt match)
        // MUST remain `idle` in AgentStateService instead of getting stuck in `working`
        await call('POST /api/terminal/sessions', {
          id: 'term-agy-idle-banner',
          agentId: 'ag-agy-idle',
          cliId: 'agy',
          initialCommand: 'agy',
        })
        const agyIdlePty = createdPtys.at(-1)!
        agyIdlePty.emitData('Antigravity CLI v1.0\r\nConnected to MCP server\r\nStatus: ready (no idle prompt pattern)\r\n')
        assert.equal(
          agentState.getSnapshot('ag-agy-idle').state,
          'idle',
          'arbitrary non-spinner PTY output must never flip idle agy agent to working',
        )
      } finally {
        await fiber.dispose()
        await ctx.fiber.dispose()
      }
    })
  })
})
