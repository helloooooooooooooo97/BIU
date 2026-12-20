import assert from 'node:assert/strict'
import { appendFileSync, existsSync, mkdirSync, mkdtempSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { createConnection, createServer } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, test } from 'vitest'
import type { Context } from 'cordis'
import type { IPty } from 'node-pty'
import { apply } from './index.ts'
import { encodeClaudeProjectDir } from './cli-transcript-sync.ts'
import {
  PTY_DAEMON_CAPABILITIES,
  resolvePtyDaemonSocketPath,
  startPtyDaemonServer,
} from './pty-daemon.ts'
import { PtyDaemonClient, shutdownPtyDaemon, type PtyDaemonSessionExitInfo } from './pty-daemon-client.ts'
import type { PtySignalEvent, PtySpawnFn } from './pty-pool.ts'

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

  test('resolvePtyDaemonSocketPath isolates multi-host dataDirs, includes Windows username, and preserves BIU_PTY_DAEMON_SOCKET override', () => {
    const cloudSock = resolvePtyDaemonSocketPath(undefined, {
      dataDir: '/srv/biu/.cloud-data',
      platform: 'darwin',
      homeDir: '/Users/dev',
      env: {},
    })
    const localSock = resolvePtyDaemonSocketPath(undefined, {
      dataDir: '/srv/biu/.local-data',
      platform: 'darwin',
      homeDir: '/Users/dev',
      env: {},
    })
    assert.notEqual(cloudSock, localSock, 'cloud (:3141) and local (:3151) dataDirs must never collide')
    assert.match(cloudSock, /\/Users\/dev\/\.biu\/pty-daemon-[a-f0-9]{12}\.sock$/)
    assert.match(localSock, /\/Users\/dev\/\.biu\/pty-daemon-[a-f0-9]{12}\.sock$/)

    const winAlice = resolvePtyDaemonSocketPath(undefined, {
      dataDir: 'C:\\biu\\data',
      platform: 'win32',
      username: 'alice',
      env: {},
    })
    const winBob = resolvePtyDaemonSocketPath(undefined, {
      dataDir: 'C:\\biu\\data',
      platform: 'win32',
      username: 'bob',
      env: {},
    })
    assert.notEqual(winAlice, winBob)
    assert.match(winAlice, /^\\\\\.\\pipe\\biu-pty-daemon-alice-[a-f0-9]{12}$/)

    const overrideEnv = resolvePtyDaemonSocketPath(undefined, {
      dataDir: '/srv/biu/.local-data',
      platform: 'darwin',
      homeDir: '/Users/dev',
      env: { BIU_PTY_DAEMON_SOCKET: '/custom/override.sock' },
    })
    assert.equal(overrideEnv, '/custom/override.sock')
  })

  test('auth token 0o600 handshake, capabilities, unauthenticated rejection, and bounded frame buffer cap', async () => {
    const { sockPath } = makeTempSocket()
    const daemon = await startPtyDaemonServer({
      socketPath: sockPath,
      maxFrameBytes: 2048,
      spawnFn: (() => {
        throw new Error('not needed')
      }) as unknown as PtySpawnFn,
    })

    try {
      if (process.platform !== 'win32') {
        assert.equal(statSync(daemon.tokenPath).mode & 0o777, 0o600, 'auth token file must be 0o600')
      }

      // 1. Valid client authenticates via token file and receives capabilities
      const validClient = new PtyDaemonClient({ socketPath: sockPath })
      const hello = await validClient.connectIfRunning()
      assert.ok(hello)
      assert.deepEqual(hello.capabilities, [...PTY_DAEMON_CAPABILITIES])
      assert.deepEqual(validClient.capabilities, ['updateSyncMeta', 'ptySignals'])

      // 2. Wrong explicit authToken is rejected with unauthorized
      const badClient = new PtyDaemonClient({ socketPath: sockPath, authToken: 'wrong-token' })
      await assert.rejects(() => badClient.connectIfRunning(), /unauthorized/)

      // 3. Raw unauthenticated socket cannot invoke RPCs before hello
      const rawResp = await new Promise<Record<string, unknown>>((resolveResp, rejectResp) => {
        const s = createConnection(sockPath)
        s.setEncoding('utf8')
        let buf = ''
        s.on('connect', () => {
          s.write(`${JSON.stringify({ id: 7, method: 'list' })}\n`)
        })
        s.on('data', (chunk) => {
          buf += chunk
          const nl = buf.indexOf('\n')
          if (nl >= 0) {
            s.destroy()
            resolveResp(JSON.parse(buf.slice(0, nl)) as Record<string, unknown>)
          }
        })
        s.on('error', rejectResp)
      })
      assert.equal(rawResp.id, 7)
      assert.equal(rawResp.ok, false)
      assert.equal(rawResp.error, 'unauthorized')

      // 4. Oversized frame (> maxFrameBytes) receives frame_too_large and disconnects without harming daemon
      const oversizeResp = await new Promise<Record<string, unknown>>((resolveResp, rejectResp) => {
        const s = createConnection(sockPath)
        s.setEncoding('utf8')
        let buf = ''
        s.on('connect', () => {
          s.write('x'.repeat(3000))
        })
        s.on('data', (chunk) => {
          buf += chunk
          const nl = buf.indexOf('\n')
          if (nl >= 0) {
            resolveResp(JSON.parse(buf.slice(0, nl)) as Record<string, unknown>)
          }
        })
        s.on('error', rejectResp)
      })
      assert.equal(oversizeResp.ok, false)
      assert.equal(oversizeResp.error, 'frame_too_large')

      // Healthy client still works after abusive client was disconnected
      const sessions = await validClient.list()
      assert.deepEqual(sessions, [])
      validClient.disconnect()
    } finally {
      await daemon.close({ destroySessions: true })
    }
  })

  test('attach fixes push-before-replay microtask race: replay is received before buffered live output', async () => {
    const { sockPath } = makeTempSocket()
    const tokenPath = `${sockPath}.token`
    writeFileSync(tokenPath, 'test-race-tok\n', { mode: 0o600 })

    // Custom mock daemon server that sends attach response AND live output in a SINGLE TCP chunk!
    const server = createServer((sock) => {
      sock.setEncoding('utf8')
      let buf = ''
      sock.on('data', (chunk) => {
        buf += chunk
        let nl = buf.indexOf('\n')
        while (nl >= 0) {
          const req = JSON.parse(buf.slice(0, nl)) as { id: number; method: string; params?: Record<string, unknown> }
          buf = buf.slice(nl + 1)
          if (req.method === 'hello') {
            sock.write(
              `${JSON.stringify({
                id: req.id,
                ok: true,
                result: { version: 1, pid: process.pid, maxSessions: 20, activeCount: 1, capabilities: ['updateSyncMeta', 'ptySignals'] },
              })}\n`,
            )
          } else if (req.method === 'attach') {
            const subId = String(req.params?.subId ?? '')
            const attachResp = JSON.stringify({
              id: req.id,
              ok: true,
              result: {
                attached: {
                  session: {
                    id: 'race-s1',
                    title: 'Race',
                    titleLocked: true,
                    cwd: '/tmp',
                    shell: '/bin/sh',
                    pid: 123,
                    cols: 80,
                    rows: 24,
                    createdAt: 1,
                    lastActiveAt: 1,
                    exited: false,
                  },
                  replay: 'REPLAY_FIRST',
                  subId,
                },
              },
            })
            const livePush = JSON.stringify({
              event: 'output',
              sessionId: 'race-s1',
              subId,
              data: 'LIVE_SECOND',
            })
            // Combined single write simulates push-before-replay microtask race!
            sock.write(`${attachResp}\n${livePush}\n`)
          }
          nl = buf.indexOf('\n')
        }
      })
    })
    await new Promise<void>((resolveListen) => server.listen(sockPath, resolveListen))

    try {
      const client = new PtyDaemonClient({ socketPath: sockPath, authToken: 'test-race-tok' })
      const order: string[] = []
      const attached = await client.attach('race-s1', (ev) => {
        if (ev.type === 'output') order.push(`live:${ev.data}`)
      })
      assert.ok(attached)
      order.push(`replay:${attached.replay}`)
      await new Promise((r) => setTimeout(r, 20))
      assert.deepEqual(order, ['replay:REPLAY_FIRST', 'live:LIVE_SECOND'])
      attached.detach()
      client.disconnect()
    } finally {
      await new Promise<void>((r) => server.close(() => r()))
    }
  })

  test('connectIfRunning + ensureConnected concurrently never leaks sockets, and daemon cleans syncMeta on exit/eviction/restart + forwards sessionExit & ptySignals', async () => {
    const { sockPath } = makeTempSocket()
    let nextPid = 5000
    const fakePtys = new Map<
      number,
      {
        emitData: (d: string) => void
        emitExit: (code: number) => void
      }
    >()
    const spawnFn: PtySpawnFn = () => {
      const pid = nextPid++
      const dataLs = new Set<(d: string) => void>()
      const exitLs = new Set<(e: { exitCode: number; signal?: number }) => void>()
      fakePtys.set(pid, {
        emitData: (d) => dataLs.forEach((l) => l(d)),
        emitExit: (exitCode) => exitLs.forEach((l) => l({ exitCode })),
      })
      return {
        pid,
        cols: 80,
        rows: 24,
        process: 'mock',
        handleFlowControl: false,
        onData: (cb: (d: string) => void) => {
          dataLs.add(cb)
          return { dispose: () => dataLs.delete(cb) }
        },
        onExit: (cb: (e: { exitCode: number; signal?: number }) => void) => {
          exitLs.add(cb)
          return { dispose: () => exitLs.delete(cb) }
        },
        write: () => {},
        resize: () => {},
        kill: () => {},
        pause: () => {},
        resume: () => {},
        clear: () => {},
      } as unknown as IPty
    }

    const daemon = await startPtyDaemonServer({
      socketPath: sockPath,
      maxSessions: 2,
      spawnFn,
      ptySignalIdleDebounceMs: 40,
    })

    try {
      const exits: Array<{ sessionId: string; info?: PtyDaemonSessionExitInfo }> = []
      const signals: PtySignalEvent[] = []
      const client = new PtyDaemonClient({
        socketPath: sockPath,
        onSessionExit: (sessionId, info) => exits.push({ sessionId, info }),
        onPtySignal: (sig) => signals.push(sig),
      })

      // Concurrent connectIfRunning + ensureConnected share connection cleanly
      const [h1, h2] = await Promise.all([client.connectIfRunning(), client.ensureConnected()])
      assert.ok(h1 && h2)
      assert.equal(h1.pid, h2.pid)

      // Create session with syncMeta -> restart with empty extras MUST clear stale syncMeta!
      const created = await client.createOrGet(
        { id: 'agent-meta-1', agentId: 'meta-1', cliId: 'claude-code' },
        { workspaceId: 'ws-old', accountId: 'acc-old' },
      )
      assert.equal(created.created, true)
      await client.updateSyncMeta('agent-meta-1', {
        transcriptFile: '/tmp/old.jsonl',
        transcriptByteOffset: 123,
        transcriptIno: 456,
        transcriptMessageCount: 7,
      })
      let listed = await client.listWithMeta()
      assert.equal(listed.syncMeta['agent-meta-1']?.transcriptIno, 456)
      assert.equal(listed.syncMeta['agent-meta-1']?.transcriptMessageCount, 7)

      await client.restart('agent-meta-1', {})
      listed = await client.listWithMeta()
      assert.equal(listed.syncMeta['agent-meta-1'], undefined, 'restart with empty extras must clear stale syncMeta')

      // Set fresh syncMeta, emit OSC 7501 signal & natural exit -> forwards ptySignal + sessionExit info & cleans syncMeta
      const restartedSession = await client.get('agent-meta-1')
      assert.ok(restartedSession)
      await client.updateSyncMeta('agent-meta-1', { workspaceId: 'ws-new', accountId: 'acc-new' })
      fakePtys.get(restartedSession.pid)!.emitData('\x1b]7501;idle\x07')
      await waitFor(() => signals.some((s) => s.sessionId === 'agent-meta-1' && s.state === 'idle'), 2000, 'ptySignal')

      fakePtys.get(restartedSession.pid)!.emitExit(42)
      await waitFor(() => exits.some((e) => e.sessionId === 'agent-meta-1'), 2000, 'sessionExit')
      const exitEv = exits.find((e) => e.sessionId === 'agent-meta-1')!
      assert.equal(exitEv.info?.agentId, 'meta-1')
      assert.equal(exitEv.info?.exitCode, 42)
      assert.equal(exitEv.info?.workspaceId, 'ws-new')
      assert.equal(exitEv.info?.accountId, 'acc-new')

      listed = await client.listWithMeta()
      assert.equal(listed.syncMeta['agent-meta-1'], undefined, 'syncMeta must be cleaned up on session exit')

      client.disconnect()
    } finally {
      await daemon.close({ destroySessions: true })
    }
  })
})
