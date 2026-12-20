import assert from 'node:assert/strict'
import { appendFileSync, existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, test } from 'vitest'
import type { Context } from 'cordis'
import { apply } from './index.ts'
import { encodeClaudeProjectDir } from './cli-transcript-sync.ts'
import { PtyDaemonClient, shutdownPtyDaemon } from './pty-daemon-client.ts'

const activeSockets: string[] = []
const activeDirs: string[] = []

function makeTempSocket(): { dir: string; sockPath: string } {
  const dir = mkdtempSync(join(tmpdir(), 'biu-pty-'))
  const sockPath = join(dir, 'd.sock')
  activeDirs.push(dir)
  activeSockets.push(sockPath)
  return { dir, sockPath }
}

function isPidAlive(pid: number): boolean {
  try {
    process.kill(pid, 0)
    return true
  } catch {
    return false
  }
}

async function waitFor(predicate: () => boolean | Promise<boolean>, timeoutMs = 6000, label = 'condition'): Promise<void> {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    if (await predicate()) return
    await new Promise((r) => setTimeout(r, 40))
  }
  throw new Error(`Timed out waiting for ${label}`)
}

afterEach(async () => {
  while (activeSockets.length > 0) {
    const sock = activeSockets.pop()!
    try {
      await shutdownPtyDaemon(sock)
    } catch {
      /* ignore */
    }
  }
  while (activeDirs.length > 0) {
    const dir = activeDirs.pop()!
    try {
      rmSync(dir, { recursive: true, force: true })
    } catch {
      /* ignore */
    }
  }
})

describe('biu-pty-daemon detached lifecycle', () => {
  test('real detached daemon keeps shell PTY alive across client disconnect/reconnect and shuts down cleanly', async () => {
    const { sockPath } = makeTempSocket()

    // 1. Client #1 connects (auto-spawns detached daemon) and starts a real shell PTY
    const client1 = new PtyDaemonClient({ socketPath: sockPath, initialCommandDelayMs: 60 })
    const { session: created, existed } = await client1.createOrGet({
      id: 'agent-persist-1',
      agentId: 'persist-1',
      cliId: 'claude-code',
      cols: 80,
      rows: 24,
      initialCommand: 'echo DAEMON_STAGE_1',
    })
    assert.equal(existed, false)
    assert.equal(created.id, 'agent-persist-1')
    assert.equal(created.agentId, 'persist-1')
    assert.equal(created.cliId, 'claude-code')
    assert.ok(created.pid > 0)

    const daemonPid = client1.daemonPid!
    assert.ok(daemonPid > 0 && daemonPid !== process.pid)

    let stage1Out = ''
    const att1 = await client1.attach('agent-persist-1', (ev) => {
      if (ev.type === 'output') stage1Out += ev.data
    })
    assert.ok(att1)
    stage1Out += att1.replay
    await waitFor(() => stage1Out.includes('DAEMON_STAGE_1'), 8000, 'DAEMON_STAGE_1')
    att1.detach()

    // 2. Disconnect Client #1 (simulates Host restart / make rebuild)
    client1.disconnect()
    assert.equal(client1.connected, false)
    await new Promise((r) => setTimeout(r, 100))
    assert.equal(isPidAlive(daemonPid), true)

    // 3. Client #2 connects to the SAME running daemon (no respawn!)
    const client2 = new PtyDaemonClient({ socketPath: sockPath })
    const hello = await client2.connectIfRunning()
    assert.ok(hello)
    assert.equal(hello.pid, daemonPid)
    assert.equal(hello.activeCount, 1)

    const listed = await client2.list()
    assert.equal(listed.length, 1)
    assert.equal(listed[0]!.id, 'agent-persist-1')
    assert.equal(listed[0]!.pid, created.pid)
    assert.equal(listed[0]!.exited, false)

    // 4. Re-attach on Client #2: scrollback is replayed and live interactive I/O continues
    let stage2Out = ''
    const att2 = await client2.attach('agent-persist-1', (ev) => {
      if (ev.type === 'output') stage2Out += ev.data
    })
    assert.ok(att2)
    assert.ok(att2.replay.includes('DAEMON_STAGE_1'), `expected replay to include DAEMON_STAGE_1, got: ${att2.replay}`)

    assert.equal(await client2.resize('agent-persist-1', 100, 32), true)
    const renamed = await client2.rename('agent-persist-1', 'Persistent Shell', true)
    assert.equal(renamed?.title, 'Persistent Shell')

    assert.equal(await client2.write('agent-persist-1', 'echo DAEMON_STAGE_2\r'), true)
    await waitFor(() => stage2Out.includes('DAEMON_STAGE_2'), 8000, 'DAEMON_STAGE_2')
    att2.detach()

    // 5. Explicit shutdown terminates daemon and removes Unix socket
    assert.equal(await client2.shutdown(), true)
    await waitFor(() => !isPidAlive(daemonPid), 5000, 'daemon exit')
    if (process.platform !== 'win32') {
      assert.equal(existsSync(sockPath), false)
    }
  }, 20_000)

  test('Host restart disconnects without killing daemon PTYs and resumes CLI transcript sync with catch-up', async () => {
    const { sockPath } = makeTempSocket()
    const home = mkdtempSync(join(tmpdir(), 'biu-pty-home-'))
    const cwd = mkdtempSync(join(tmpdir(), 'biu-pty-cwd-'))
    activeDirs.push(home, cwd)

    const claudeLine = (obj: unknown) => `${JSON.stringify(obj)}\n`
    const userLine = (uuid: string, text: string) =>
      claudeLine({ type: 'user', uuid, sessionId: 'persist-claude-sid', message: { role: 'user', content: text } })
    const asstLine = (uuid: string, text: string) =>
      claudeLine({
        type: 'assistant',
        uuid,
        sessionId: 'persist-claude-sid',
        message: { id: `m-${uuid}`, stop_reason: 'end_turn', content: [{ type: 'text', text }] },
      })

    const sharedRecord: { config: Record<string, unknown>; events: Array<Record<string, unknown>> } = {
      config: {},
      events: [],
    }

    const mountHost = () => {
      const routes = new Map<string, (rc: unknown) => Promise<void> | void>()
      const cleanups: Array<() => void> = []
      const services: Record<string, unknown> = {
        sessions: {
          get: async () => ({ config: sharedRecord.config, events: sharedRecord.events }),
          append: async (_agentId: string, event: Record<string, unknown>) => {
            const seq = sharedRecord.events.length + 1
            sharedRecord.events.push({ ...event, seq, ts: seq })
            return { seq }
          },
          patchConfig: async (_agentId: string, patch: Record<string, unknown>) => {
            sharedRecord.config = { ...sharedRecord.config, ...patch }
          },
        },
      }
      const fakeCtx = {
        http: {
          route(method: string, path: string, handler: (rc: unknown) => Promise<void> | void) {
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
        daemonSocketPath: sockPath,
        initialCommandDelayMs: 60,
        allowDesktopOverride: () => true,
        resolveMcpEndpoint: async () => null,
        cliSyncOptions: { homeDir: home, pollIntervalMs: 250 },
      })

      const call = async (key: string, body?: unknown, params?: Record<string, string>) => {
        let statusCode = 0
        let responseBody: unknown = null
        await routes.get(key)!({
          req: { headers: {}, socket: {} },
          params: params ?? {},
          json: async () => body ?? {},
          send(code: number, payload: unknown) {
            statusCode = code
            responseBody = payload
          },
        })
        return { statusCode, responseBody }
      }

      return { call, dispose: () => cleanups.forEach((fn) => fn()) }
    }

    // Host #1 creates a daemon-backed CLI session
    const host1 = mountHost()
    const createdRes = await host1.call('POST /api/terminal/sessions', {
      id: 'agent-survive-1',
      agentId: 'survive-1',
      cliId: 'claude-code',
      cwd,
    })
    assert.equal(createdRes.statusCode, 200)
    const session = (createdRes.responseBody as { session: { id: string; pid: number; cwd: string } }).session
    assert.ok(session.pid > 0)

    const projDir = join(home, '.claude', 'projects', encodeClaudeProjectDir(session.cwd))
    mkdirSync(projDir, { recursive: true })
    const transcriptFile = join(projDir, 'persist-claude-sid.jsonl')
    writeFileSync(transcriptFile, userLine('u1', 'turn before restart') + asstLine('a1', 'reply before restart'))

    await waitFor(
      () => sharedRecord.events.some((e) => e.text === 'reply before restart'),
      6000,
      'turn 1 synced before restart',
    )

    // Host #1 shuts down (simulating `make rebuild`): must NOT kill the daemon PTY!
    host1.dispose()

    // While Host is down, CLI produces turn 2 in the transcript
    appendFileSync(transcriptFile, userLine('u2', 'turn during restart') + asstLine('a2', 'reply during restart'))

    // Host #2 boots up: reconnects to daemon, sees live PTY, and catches up turn 2 without duplicating turn 1!
    const host2 = mountHost()
    const listRes = await host2.call('GET /api/terminal/sessions')
    assert.equal(listRes.statusCode, 200)
    const sessions = (listRes.responseBody as { sessions: Array<{ id: string; pid: number; exited: boolean }> }).sessions
    assert.equal(sessions.length, 1)
    assert.equal(sessions[0]!.id, 'agent-survive-1')
    assert.equal(sessions[0]!.pid, session.pid)
    assert.equal(sessions[0]!.exited, false)

    await waitFor(
      () => sharedRecord.events.some((e) => e.text === 'reply during restart'),
      6000,
      'turn 2 caught up after Host restart',
    )
    const userTexts = sharedRecord.events.filter((e) => e.type === 'user/message').map((e) => e.text)
    const asstTexts = sharedRecord.events.filter((e) => e.type === 'assistant/message').map((e) => e.text)
    assert.deepEqual(userTexts, ['turn before restart', 'turn during restart'])
    assert.deepEqual(asstTexts, ['reply before restart', 'reply during restart'])

    host2.dispose()
    await shutdownPtyDaemon(sockPath)
  }, 20_000)

  test('scripts/stop-dev.mjs never selects biu-pty-daemon or its child PTYs for termination', async () => {
    const modPath = '../../../../scripts/stop-dev.mjs'
    const { selectStopPids } = (await import(/* @vite-ignore */ modPath)) as {
      selectStopPids: (input: {
        selfPid: number
        listeners: number[]
        processes: Array<{ pid: number; ppid: number; command: string }>
      }) => number[]
    }
    const pids = selectStopPids({
      selfPid: 9999,
      listeners: [100],
      processes: [
        { pid: 100, ppid: 50, command: 'tsx host/index.ts' },
        { pid: 101, ppid: 100, command: 'node --import tsx packages/core-terminal/src/host/pty-daemon.ts' },
        { pid: 102, ppid: 101, command: '/bin/zsh -l' },
        { pid: 103, ppid: 102, command: 'claude --resume sess-1' },
        { pid: 104, ppid: 100, command: 'node some-other-host-child.js' },
      ],
    })
    assert.equal(pids.includes(100), true)
    assert.equal(pids.includes(104), true)
    assert.equal(pids.includes(101), false)
    assert.equal(pids.includes(102), false)
    assert.equal(pids.includes(103), false)
  })
})
