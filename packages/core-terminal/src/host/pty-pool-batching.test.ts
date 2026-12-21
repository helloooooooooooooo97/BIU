import assert from 'node:assert/strict'
import type { IncomingMessage } from 'node:http'
import { afterEach, describe, test, vi } from 'vitest'
import type { Context } from 'cordis'
import type { IPty } from 'node-pty'
import type { WebSocket } from 'ws'
import {
  apply,
  encodeTerminalBinaryFrame,
  TERMINAL_WS_BIN_TAG_OUTPUT,
  TERMINAL_WS_BIN_TAG_REPLAY,
} from './index.ts'
import {
  TerminalPtyPool,
  type PtySignalEvent,
  type PtySpawnFn,
  type TerminalEvent,
} from './pty-pool.ts'

class MockPty implements IPty {
  pid: number
  cols: number
  rows: number
  process = 'mock-shell'
  handleFlowControl = false
  writes: string[] = []
  resizes: Array<{ cols: number; rows: number }> = []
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
    this.resizes.push({ cols: columns, rows })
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
  let pidSeq = 2000
  const spawnFn: PtySpawnFn = (_file, _args, options) => {
    const pty = new MockPty(++pidSeq, options.cols ?? 100, options.rows ?? 30)
    created.push(pty)
    return pty
  }
  return { created, spawnFn }
}

class MockWebSocket {
  readonly OPEN = 1
  readyState = 1
  sent: Array<string | Buffer> = []
  closedWith: { code?: number; reason?: string } | null = null
  private listeners = new Map<string, Set<(...args: unknown[]) => void>>()

  on(event: string, listener: (...args: unknown[]) => void): void {
    let set = this.listeners.get(event)
    if (!set) {
      set = new Set()
      this.listeners.set(event, set)
    }
    set.add(listener)
  }

  send(data: string | Buffer): void {
    this.sent.push(data)
  }

  close(code?: number, reason?: string): void {
    this.readyState = 3
    this.closedWith = { code, reason }
    this.emit('close')
  }

  emit(event: string, ...args: unknown[]): void {
    const set = this.listeners.get(event)
    if (!set) return
    for (const fn of set) fn(...args)
  }
}

afterEach(() => {
  vi.useRealTimers()
})

describe('TerminalPtyPool output micro-batching', () => {
  test('delivers first chunk after idle immediately and coalesces rapid burst within 8ms window', () => {
    vi.useFakeTimers()
    const { created, spawnFn } = createMockSpawn()
    const pool = new TerminalPtyPool({ spawnFn })

    pool.createOrGet({ id: 'burst-1' })
    const frames: string[] = []
    pool.attach('burst-1', (ev) => {
      if (ev.type === 'output') frames.push(ev.data)
    })

    // 100 rapid small chunks simulating `cat` / spinner output
    const expectedParts: string[] = []
    for (let i = 0; i < 100; i++) {
      const chunk = `line-${i}\r\n`
      expectedParts.push(chunk)
      created[0]!.emitData(chunk)
    }

    // Leading-edge chunk emitted immediately; remaining 99 are buffered
    assert.equal(frames.length, 1)
    assert.equal(frames[0], 'line-0\r\n')

    // Still buffered before 8ms elapses
    vi.advanceTimersByTime(7)
    assert.equal(frames.length, 1)

    // At 8ms, all 99 buffered chunks flush in a single coalesced frame
    vi.advanceTimersByTime(1)
    assert.equal(frames.length, 2)
    assert.equal(frames.join(''), expectedParts.join(''))

    // After another 8ms of idle, cooldown resets so next interactive keystroke is instant (0ms)
    vi.advanceTimersByTime(8)
    created[0]!.emitData('a')
    assert.equal(frames.length, 3)
    assert.equal(frames[2], 'a')

    pool.destroyAll()
  })

  test('sustained burst across consecutive 8ms windows stays coalesced', () => {
    vi.useFakeTimers()
    const { created, spawnFn } = createMockSpawn()
    const pool = new TerminalPtyPool({ spawnFn })

    pool.createOrGet({ id: 'sustained-1' })
    const frames: string[] = []
    pool.attach('sustained-1', (ev) => {
      if (ev.type === 'output') frames.push(ev.data)
    })

    // Window 0 (t=0..7ms): 20 chunks
    for (let i = 0; i < 20; i++) created[0]!.emitData(`w0-${i};`)
    assert.equal(frames.length, 1)

    // t=8ms: flush window 0 tail; window 1 starts immediately
    vi.advanceTimersByTime(8)
    assert.equal(frames.length, 2)

    // Window 1 (t=8..15ms): 20 more chunks stay coalesced (no extra leading frame mid-burst)
    for (let i = 0; i < 20; i++) created[0]!.emitData(`w1-${i};`)
    assert.equal(frames.length, 2)

    // t=16ms: flush window 1 in a single frame
    vi.advanceTimersByTime(8)
    assert.equal(frames.length, 3)

    const all = frames.join('')
    for (let i = 0; i < 20; i++) {
      assert.ok(all.includes(`w0-${i};`))
      assert.ok(all.includes(`w1-${i};`))
    }
    pool.destroyAll()
  })

  test('flushes immediately when buffered bytes reach 32KB threshold', () => {
    vi.useFakeTimers()
    const { created, spawnFn } = createMockSpawn()
    const pool = new TerminalPtyPool({ spawnFn })

    pool.createOrGet({ id: 'big-1' })
    const frames: string[] = []
    pool.attach('big-1', (ev) => {
      if (ev.type === 'output') frames.push(ev.data)
    })

    // First chunk opens the 8ms window
    created[0]!.emitData('start:')
    assert.equal(frames.length, 1)

    // Push 32 * 1KB = 32768 bytes without advancing time at all
    const kb = 'x'.repeat(1024)
    for (let i = 0; i < 31; i++) {
      created[0]!.emitData(kb)
    }
    // 31KB < 32KB => still buffered
    assert.equal(frames.length, 1)

    // 32nd KB crosses 32KB => immediate flush!
    created[0]!.emitData(kb)
    assert.equal(frames.length, 2)
    assert.equal(Buffer.byteLength(frames[1]!, 'utf8'), 32 * 1024)

    // Remaining UTF-8 chunks buffer until 8ms timer fires
    created[0]!.emitData('你好世界🚀')
    assert.equal(frames.length, 2)
    vi.advanceTimersByTime(8)
    assert.equal(frames.length, 3)
    assert.equal(frames[2], '你好世界🚀')

    pool.destroyAll()
  })

  test('flushes buffered output immediately before emitting exit and on destroy()', () => {
    vi.useFakeTimers()
    const { created, spawnFn } = createMockSpawn()
    const pool = new TerminalPtyPool({ spawnFn })

    // Case 1: natural PTY exit
    pool.createOrGet({ id: 'exit-flush' })
    const exitEvents: TerminalEvent[] = []
    pool.attach('exit-flush', (ev) => exitEvents.push(ev))

    created[0]!.emitData('first-')
    created[0]!.emitData('second-')
    created[0]!.emitData('final')
    assert.equal(exitEvents.length, 1) // 'second-' + 'final' still buffered

    created[0]!.emitExit(0)
    assert.deepEqual(exitEvents, [
      { type: 'output', data: 'first-' },
      { type: 'output', data: 'second-final' },
      { type: 'exit', exitCode: 0, signal: undefined },
    ])

    // Advancing timer after exit emits nothing further
    vi.advanceTimersByTime(50)
    assert.equal(exitEvents.length, 3)

    // Case 2: explicit destroy()
    pool.createOrGet({ id: 'destroy-flush' })
    const destroyOutputs: string[] = []
    pool.attach('destroy-flush', (ev) => {
      if (ev.type === 'output') destroyOutputs.push(ev.data)
    })

    created[1]!.emitData('a')
    created[1]!.emitData('b')
    created[1]!.emitData('c')
    assert.deepEqual(destroyOutputs, ['a'])

    assert.equal(pool.destroy('destroy-flush'), true)
    assert.deepEqual(destroyOutputs, ['a', 'bc'])

    vi.advanceTimersByTime(50)
    assert.deepEqual(destroyOutputs, ['a', 'bc'])
  })

  test('keeps replay buffer, late attach deduplication, and onPtySignal accurate during bursts', () => {
    vi.useFakeTimers()
    const { created, spawnFn } = createMockSpawn()
    const signals: PtySignalEvent[] = []
    const pool = new TerminalPtyPool({
      spawnFn,
      onPtySignal: (sig) => signals.push(sig),
    })

    pool.createOrGet({ id: 'sig-1' })
    const clientA: string[] = []
    pool.attach('sig-1', (ev) => {
      if (ev.type === 'output') clientA.push(ev.data)
    })

    created[0]!.emitData('boot\r\n')
    created[0]!.emitData('\x1b]7501;working\x07')
    created[0]!.emitData('step-1\r\n')
    created[0]!.emitData('\x1b]7501;idle\x07')

    // Signals are processed immediately even while output chunks are buffered
    assert.ok(signals.some((s) => s.source === 'osc7501' && s.state === 'working'))
    assert.ok(signals.some((s) => s.source === 'osc7501' && s.state === 'idle'))

    // Client B attaches mid-batch: must receive everything once in replay and zero duplicates on timer
    const clientB: string[] = []
    const attachedB = pool.attach('sig-1', (ev) => {
      if (ev.type === 'output') clientB.push(ev.data)
    })
    assert.ok(attachedB)
    assert.equal(
      attachedB.replay,
      'boot\r\n\x1b]7501;working\x07step-1\r\n\x1b]7501;idle\x07',
    )

    // Client A got the flushed batch before B was added
    assert.equal(
      clientA.join(''),
      'boot\r\n\x1b]7501;working\x07step-1\r\n\x1b]7501;idle\x07',
    )

    // Advancing timer does NOT duplicate already-replayed data to Client B
    vi.advanceTimersByTime(20)
    assert.deepEqual(clientB, [])

    // New output after attach goes to both
    created[0]!.emitData('live-after\r\n')
    assert.deepEqual(clientB, ['live-after\r\n'])
    assert.ok(clientA.join('').endsWith('live-after\r\n'))

    pool.destroyAll()
  })
})

describe('TerminalPtyPool trailing-edge SIGWINCH coalescing', () => {
  test('deduplicates identical dimensions, fires immediately after idle, and coalesces rapid bursts at 40ms', () => {
    vi.useFakeTimers()
    const { created, spawnFn } = createMockSpawn()
    const pool = new TerminalPtyPool({ spawnFn })

    pool.createOrGet({ id: 'resize-1', cols: 100, rows: 30 })
    const pty = created[0]!

    // Identical size => no SIGWINCH
    assert.equal(pool.resize('resize-1', 100, 30), true)
    assert.equal(pty.resizes.length, 0)

    // First resize after idle => immediate
    assert.equal(pool.resize('resize-1', 120, 40), true)
    assert.deepEqual(pty.resizes, [{ cols: 120, rows: 40 }])

    // Rapid burst of 15 resizes during panel drag => zero immediate SIGWINCH calls
    for (let i = 1; i <= 15; i++) {
      vi.advanceTimersByTime(2)
      assert.equal(pool.resize('resize-1', 120 + i, 40 + (i % 4)), true)
    }
    assert.equal(pty.resizes.length, 1)
    // Logical session summary reflects the latest requested size immediately
    assert.equal(pool.get('resize-1')?.cols, 135)
    assert.equal(pool.get('resize-1')?.rows, 43)

    // Duplicate of latest requested size does not trigger or reset anything
    assert.equal(pool.resize('resize-1', 135, 43), true)
    assert.equal(pty.resizes.length, 1)

    // Before 40ms trailing quiet window expires => still coalesced
    vi.advanceTimersByTime(39)
    assert.equal(pty.resizes.length, 1)

    // At 40ms => single trailing SIGWINCH with final dimensions
    vi.advanceTimersByTime(1)
    assert.deepEqual(pty.resizes, [
      { cols: 120, rows: 40 },
      { cols: 135, rows: 43 },
    ])

    // After 40ms idle cooldown expires => next resize is immediate again
    vi.advanceTimersByTime(40)
    assert.equal(pool.resize('resize-1', 80, 24), true)
    assert.deepEqual(pty.resizes, [
      { cols: 120, rows: 40 },
      { cols: 135, rows: 43 },
      { cols: 80, rows: 24 },
    ])

    pool.destroyAll()
  })

  test('skips redundant trailing SIGWINCH if dimensions return to already-applied PTY size, and cancels on exit', () => {
    vi.useFakeTimers()
    const { created, spawnFn } = createMockSpawn()
    const pool = new TerminalPtyPool({ spawnFn })

    pool.createOrGet({ id: 'resize-2', cols: 100, rows: 30 })
    const pty = created[0]!

    // Leading resize to 110x35
    pool.resize('resize-2', 110, 35)
    assert.deepEqual(pty.resizes, [{ cols: 110, rows: 35 }])

    // Jitter away and right back to 110x35 within 40ms
    vi.advanceTimersByTime(10)
    pool.resize('resize-2', 112, 35)
    vi.advanceTimersByTime(10)
    pool.resize('resize-2', 110, 35)

    // Trailing timer fires, sees PTY is already 110x35 => skips redundant SIGWINCH
    vi.advanceTimersByTime(40)
    assert.deepEqual(pty.resizes, [{ cols: 110, rows: 35 }])

    // Queue a resize, then exit PTY before 40ms => must not invoke pty.resize after exit
    pool.resize('resize-2', 140, 50) // immediate after idle
    pool.resize('resize-2', 150, 55) // coalesced
    assert.equal(pty.resizes.length, 2)
    pty.emitExit(0)
    vi.advanceTimersByTime(100)
    assert.equal(pty.resizes.length, 2)

    pool.destroyAll()
  })
})

describe('Host WebSocket binary frame protocol (/ws/terminal?id=...&bin=1)', () => {
  function createWsHostHarness() {
    const { created, spawnFn } = createMockSpawn()
    const routes = new Map<string, (rc: unknown) => Promise<void> | void>()
    let wsHandler: ((socket: WebSocket, request: IncomingMessage) => void) | null = null
    const cleanups: Array<() => void> = []

    const fakeCtx = {
      http: {
        route(method: string, path: string, handler: (rc: unknown) => Promise<void> | void) {
          routes.set(`${method} ${path}`, handler)
        },
        ws(path: string, handler: (socket: WebSocket, request: IncomingMessage) => void) {
          if (path === '/ws/terminal') wsHandler = handler
        },
      },
      on() {
        return () => {}
      },
      get() {
        return undefined
      },
      effect(fn: () => (() => void) | void) {
        const teardown = fn()
        if (teardown) cleanups.push(teardown)
      },
    } as unknown as Context

    apply(fakeCtx, {
      useDaemon: false,
      spawnFn,
      allowDesktopOverride: () => true,
      resolveMcpEndpoint: async () => null,
      resolveBiuCliTarget: async () => null,
      initialCommandDelayMs: 60_000,
    })

    const createSession = async (id: string) => {
      let status = 0
      let payload: unknown = null
      await routes.get('POST /api/terminal/sessions')!({
        req: { headers: {}, socket: {} },
        params: {},
        json: async () => ({ id }),
        send(code: number, body: unknown) {
          status = code
          payload = body
        },
      })
      assert.equal(status, 200)
      return payload
    }

    const connectWs = async (url: string) => {
      assert.ok(wsHandler, 'expected /ws/terminal ws handler to be registered')
      const sock = new MockWebSocket()
      wsHandler(sock as unknown as WebSocket, { url } as IncomingMessage)
      // Flush Promise.resolve(localPool.attach(...)).then(...)
      await Promise.resolve()
      await Promise.resolve()
      return sock
    }

    return {
      created,
      createSession,
      connectWs,
      dispose: () => cleanups.forEach((fn) => fn()),
    }
  }

  test('encodeTerminalBinaryFrame encodes tag byte + UTF-8 payload accurately', () => {
    const outBuf = encodeTerminalBinaryFrame(TERMINAL_WS_BIN_TAG_OUTPUT, 'hello 🚀 \x1b[32mgreen\x1b[0m')
    assert.equal(outBuf[0], 0x01)
    assert.equal(outBuf.subarray(1).toString('utf8'), 'hello 🚀 \x1b[32mgreen\x1b[0m')

    const replayBuf = encodeTerminalBinaryFrame(TERMINAL_WS_BIN_TAG_REPLAY, '历史回放\r\n')
    assert.equal(replayBuf[0], 0x02)
    assert.equal(replayBuf.subarray(1).toString('utf8'), '历史回放\r\n')

    const emptyBuf = encodeTerminalBinaryFrame(TERMINAL_WS_BIN_TAG_OUTPUT, '')
    assert.equal(emptyBuf.length, 1)
    assert.equal(emptyBuf[0], 0x01)
  })

  test('sends binary [0x02] replay and [0x01] output frames and JSON control frames when bin=1', async () => {
    vi.useFakeTimers()
    const harness = createWsHostHarness()
    try {
      await harness.createSession('ws-bin-1')
      const pty = harness.created[0]!

      // Produce pre-connect output so replay is populated
      pty.emitData('boot-banner-你好\r\n')

      const sock = await harness.connectWs('/ws/terminal?id=ws-bin-1&bin=1')
      assert.equal(sock.sent.length, 2)

      // Frame 0: JSON `ready` control frame
      assert.equal(typeof sock.sent[0], 'string')
      const ready = JSON.parse(sock.sent[0] as string) as { type: string; session: { id: string } }
      assert.equal(ready.type, 'ready')
      assert.equal(ready.session.id, 'ws-bin-1')

      // Frame 1: Binary `replay` frame [0x02, ...utf8]
      assert.ok(Buffer.isBuffer(sock.sent[1]))
      const replayFrame = sock.sent[1] as Buffer
      assert.equal(replayFrame[0], 0x02)
      assert.equal(replayFrame.subarray(1).toString('utf8'), 'boot-banner-你好\r\n')

      // Live PTY output burst -> binary [0x01, ...utf8] frames (micro-batched!)
      pty.emitData('\x1b]0;build-shell\x07first-')
      pty.emitData('second-')
      pty.emitData('third')
      vi.advanceTimersByTime(8)

      // Control frame `title` must remain JSON text
      const titleFrames = sock.sent
        .filter((m): m is string => typeof m === 'string')
        .map((s) => JSON.parse(s) as { type: string; title?: string })
        .filter((f) => f.type === 'title')
      assert.equal(titleFrames.length, 1)
      assert.equal(titleFrames[0]!.title, 'build-shell')

      // Binary output frames (tag 0x01)
      const outputBuffers = sock.sent.filter((m): m is Buffer => Buffer.isBuffer(m) && m[0] === 0x01)
      assert.equal(outputBuffers.length, 2)
      assert.equal(
        outputBuffers.map((b) => b.subarray(1).toString('utf8')).join(''),
        '\x1b]0;build-shell\x07first-second-third',
      )

      // Ping -> JSON `pong` control frame
      sock.emit('message', JSON.stringify({ type: 'ping', ts: 12345 }))
      const pongFrames = sock.sent
        .filter((m): m is string => typeof m === 'string')
        .map((s) => JSON.parse(s) as { type: string; ts?: number })
        .filter((f) => f.type === 'pong')
      assert.deepEqual(pongFrames, [{ type: 'pong', ts: 12345 }])

      // Exit -> JSON `exit` control frame (and any trailing buffered output flushed as binary BEFORE exit)
      pty.emitData('bye-1')
      pty.emitData('bye-2')
      pty.emitExit(0)
      const lastFrame = sock.sent[sock.sent.length - 1]
      assert.equal(typeof lastFrame, 'string')
      assert.deepEqual(JSON.parse(lastFrame as string), { type: 'exit', exitCode: 0 })
      const prevFrame = sock.sent[sock.sent.length - 2]
      assert.ok(Buffer.isBuffer(prevFrame))
      assert.equal((prevFrame as Buffer)[0], 0x01)
      assert.equal((prevFrame as Buffer).subarray(1).toString('utf8'), 'bye-1bye-2')
    } finally {
      harness.dispose()
    }
  })

  test('preserves legacy JSON text frames for output and replay when bin=1 is absent', async () => {
    vi.useFakeTimers()
    const harness = createWsHostHarness()
    try {
      await harness.createSession('ws-json-1')
      const pty = harness.created[0]!
      pty.emitData('legacy-replay\r\n')

      const sock = await harness.connectWs('/ws/terminal?id=ws-json-1')
      assert.equal(sock.sent.length, 2)
      assert.equal(typeof sock.sent[0], 'string')
      assert.equal(typeof sock.sent[1], 'string')
      assert.equal((JSON.parse(sock.sent[0] as string) as { type: string }).type, 'ready')
      assert.deepEqual(JSON.parse(sock.sent[1] as string), {
        type: 'replay',
        data: 'legacy-replay\r\n',
      })

      pty.emitData('live-chunk-1')
      pty.emitData('live-chunk-2')
      vi.advanceTimersByTime(8)

      // Every single sent message on legacy socket is a JSON string (zero Buffers)
      assert.equal(sock.sent.some((m) => Buffer.isBuffer(m)), false)
      const parsed = sock.sent.map((m) => JSON.parse(m as string) as { type: string; data?: string })
      const outputData = parsed
        .filter((f) => f.type === 'output')
        .map((f) => f.data ?? '')
        .join('')
      assert.equal(outputData, 'live-chunk-1live-chunk-2')

      // bin=0 also stays in legacy JSON mode
      const sockBin0 = await harness.connectWs('/ws/terminal?id=ws-json-1&bin=0')
      assert.equal(sockBin0.sent.some((m) => Buffer.isBuffer(m)), false)
      const replay0 = JSON.parse(sockBin0.sent[1] as string) as { type: string; data: string }
      assert.equal(replay0.type, 'replay')
      assert.equal(replay0.data, 'legacy-replay\r\nlive-chunk-1live-chunk-2')
    } finally {
      harness.dispose()
    }
  })
})
