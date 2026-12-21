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
  TERMINAL_WS_BIN_TAG_SNAPSHOT,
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

  test('Hidden Delivery Gate (binary mode): suppresses output while hidden, keeps title/exit flowing, restores compacted 0x03 snapshot only when missedOutput', async () => {
    vi.useFakeTimers()
    const harness = createWsHostHarness()
    try {
      await harness.createSession('ws-gate-bin')
      const pty = harness.created[0]!

      const sockHidden = await harness.connectWs('/ws/terminal?id=ws-gate-bin&bin=1')
      const sockVisible = await harness.connectWs('/ws/terminal?id=ws-gate-bin&bin=1')
      sockHidden.sent.length = 0
      sockVisible.sent.length = 0

      // 1. Hide -> reveal with NO output in between: must NOT send any snapshot
      sockHidden.emit('message', JSON.stringify({ type: 'visibility', visible: false }))
      sockHidden.emit('message', JSON.stringify({ type: 'visibility', visible: true }))
      assert.equal(sockHidden.sent.length, 0)

      // 2. Hide again, emit theme-notify + pre-clear garbage + spinner burst + OSC title
      sockHidden.emit('message', JSON.stringify({ type: 'visibility', visible: false }))
      pty.emitData('\x1b[?2031h\x1b]0;working-tab\x07old-hidden-output\r\n')
      pty.emitData('\x1b[2J\x1b[3J\x1b[H')
      pty.emitData('⠋ 1%\r⠙ 2%\r⠹ 3%\r✓ Done!\r\n')
      // Intentionally leave the last chunks inside the 8ms micro-batch before revealing!

      // Hidden socket received ZERO binary output frames, but DID receive the JSON title frame
      assert.equal(sockHidden.sent.some((m) => Buffer.isBuffer(m)), false)
      const hiddenTitles = sockHidden.sent
        .filter((m): m is string => typeof m === 'string')
        .map((s) => JSON.parse(s) as { type: string; title?: string })
        .filter((f) => f.type === 'title')
      assert.equal(hiddenTitles.length, 1)
      assert.equal(hiddenTitles[0]!.title, 'working-tab')

      // Visible peer socket continued receiving live output unaffected
      assert.ok(sockVisible.sent.some((m) => Buffer.isBuffer(m) && m[0] === TERMINAL_WS_BIN_TAG_OUTPUT))

      // 3. Reveal hidden socket: must receive ONE compacted binary 0x03 snapshot frame and zero duplicates when batch timer fires
      sockHidden.sent.length = 0
      sockHidden.emit('message', JSON.stringify({ type: 'visibility', visible: true }))

      const snapFrames = sockHidden.sent.filter(
        (m): m is Buffer => Buffer.isBuffer(m) && m[0] === TERMINAL_WS_BIN_TAG_SNAPSHOT,
      )
      assert.equal(snapFrames.length, 1)
      assert.equal(snapFrames[0]!.subarray(1).toString('utf8'), '\x1b[?2031h✓ Done!\r\n')

      // Advancing batch timer must NOT re-deliver already-snapshotted chunks
      vi.advanceTimersByTime(20)
      assert.equal(
        sockHidden.sent.filter((m) => Buffer.isBuffer(m) && m[0] === TERMINAL_WS_BIN_TAG_OUTPUT).length,
        0,
      )

      // 4. Subsequent live output resumes normally via 0x01 frames
      pty.emitData('live-after-reveal\r\n')
      const liveFrames = sockHidden.sent.filter(
        (m): m is Buffer => Buffer.isBuffer(m) && m[0] === TERMINAL_WS_BIN_TAG_OUTPUT,
      )
      assert.equal(liveFrames.length, 1)
      assert.equal(liveFrames[0]!.subarray(1).toString('utf8'), 'live-after-reveal\r\n')

      // 5. Hide again and exit PTY: exit frame MUST still be forwarded while hidden
      sockHidden.sent.length = 0
      sockHidden.emit('message', JSON.stringify({ type: 'visibility', visible: false }))
      pty.emitData('final-hidden-line\r\n')
      pty.emitExit(7)
      assert.equal(sockHidden.sent.some((m) => Buffer.isBuffer(m)), false)
      assert.deepEqual(JSON.parse(sockHidden.sent[sockHidden.sent.length - 1] as string), {
        type: 'exit',
        exitCode: 7,
      })
    } finally {
      harness.dispose()
    }
  })

  test('Hidden Delivery Gate (JSON mode & early visibility=false on connect): suppresses initial replay until revealed', async () => {
    vi.useFakeTimers()
    const harness = createWsHostHarness()
    try {
      await harness.createSession('ws-gate-json')
      const pty = harness.created[0]!
      pty.emitData('pre-connect-1\r\n\x1b[2J\x1b[3J\x1b[Hboot-clean\r\n')

      // Connected in JSON mode: hide, output arrives, reveal -> JSON snapshot frame
      const sockJson = await harness.connectWs('/ws/terminal?id=ws-gate-json')
      assert.equal(sockJson.sent.length, 2)
      assert.deepEqual(JSON.parse(sockJson.sent[1] as string), {
        type: 'replay',
        data: 'boot-clean\r\n',
      })

      sockJson.sent.length = 0
      sockJson.emit('message', JSON.stringify({ type: 'visibility', visible: false }))
      pty.emitData('spin 1\rspin 2\rspin 3\rfinal-json\r\n')
      vi.advanceTimersByTime(20)
      assert.equal(sockJson.sent.length, 0, 'output must be suppressed while hidden in JSON mode')

      sockJson.emit('message', JSON.stringify({ type: 'visibility', visible: true }))
      assert.equal(sockJson.sent.length, 1)
      assert.deepEqual(JSON.parse(sockJson.sent[0] as string), {
        type: 'snapshot',
        data: 'boot-clean\r\nfinal-json\r\n',
      })

      // Live output after reveal resumes as JSON output
      pty.emitData('after-json-reveal\r\n')
      assert.deepEqual(JSON.parse(sockJson.sent[1] as string), {
        type: 'output',
        data: 'after-json-reveal\r\n',
      })
    } finally {
      harness.dispose()
    }
  })

  test('Hidden Delivery Gate honors visibility:false sent before attach completes without pushing initial replay', async () => {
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

    try {
      await routes.get('POST /api/terminal/sessions')!({
        req: { headers: {}, socket: {} },
        params: {},
        json: async () => ({ id: 'ws-early-hide' }),
        send() {},
      })
      created[0]!.emitData('initial-banner\r\n')

      const sock = new MockWebSocket()
      wsHandler!(sock as unknown as WebSocket, { url: '/ws/terminal?id=ws-early-hide&bin=1' } as IncomingMessage)
      // Client sends visibility: false immediately BEFORE attach promise resolves
      sock.emit('message', JSON.stringify({ type: 'visibility', visible: false }))
      await Promise.resolve()
      await Promise.resolve()

      // Only `ready` is sent; initial binary replay is suppressed while hidden!
      assert.equal(sock.sent.length, 1)
      assert.equal((JSON.parse(sock.sent[0] as string) as { type: string }).type, 'ready')

      // Reveal -> sends compacted 0x03 snapshot containing the missed initial banner
      sock.emit('message', JSON.stringify({ type: 'visibility', visible: true }))
      assert.equal(sock.sent.length, 2)
      assert.ok(Buffer.isBuffer(sock.sent[1]))
      assert.equal((sock.sent[1] as Buffer)[0], TERMINAL_WS_BIN_TAG_SNAPSHOT)
      assert.equal((sock.sent[1] as Buffer).subarray(1).toString('utf8'), 'initial-banner\r\n')
    } finally {
      cleanups.forEach((fn) => fn())
    }
  })

  test('Hidden Delivery Gate honors ?visible=0 query param on connect/reconnect before any client frame arrives', async () => {
    const harness = createWsHostHarness()
    try {
      await harness.createSession('ws-query-hidden-1')
      const pty1 = harness.created[0]!
      pty1.emitData('pre-existing-banner\r\n')

      // Connect with visible=0 without sending any client visibility frame:
      // only `ready` is sent; initial replay and early output are suppressed!
      const sock1 = await harness.connectWs('/ws/terminal?id=ws-query-hidden-1&bin=1&visible=0')
      assert.equal(sock1.sent.length, 1)
      assert.equal((JSON.parse(sock1.sent[0] as string) as { type: string }).type, 'ready')

      pty1.emitData('more-hidden-output\r\n')
      assert.equal(sock1.sent.length, 1)

      // Reveal -> receives compacted 0x03 snapshot with both initial banner and hidden output
      sock1.emit('message', JSON.stringify({ type: 'visibility', visible: true }))
      assert.equal(sock1.sent.length, 2)
      assert.ok(Buffer.isBuffer(sock1.sent[1]))
      assert.equal((sock1.sent[1] as Buffer)[0], TERMINAL_WS_BIN_TAG_SNAPSHOT)
      assert.equal(
        (sock1.sent[1] as Buffer).subarray(1).toString('utf8'),
        'pre-existing-banner\r\nmore-hidden-output\r\n',
      )

      // Session with empty replay + visible=0 + no hidden output -> reveal sends NO empty snapshot
      await harness.createSession('ws-query-hidden-empty')
      const sockEmpty = await harness.connectWs('/ws/terminal?id=ws-query-hidden-empty&bin=1&visible=0')
      assert.equal(sockEmpty.sent.length, 1)
      sockEmpty.emit('message', JSON.stringify({ type: 'visibility', visible: true }))
      assert.equal(sockEmpty.sent.length, 1)
    } finally {
      harness.dispose()
    }
  })

  test('throttles synchronous ANSI tail regex scans during PTY bursts while preserving OSC 7501, Interrupted, and debounced prompts', () => {
    vi.useFakeTimers()
    const { created, spawnFn } = createMockSpawn()
    const signals: PtySignalEvent[] = []
    const pool = new TerminalPtyPool({
      spawnFn,
      outputBatchMs: 0,
      ptySignalWaitingDebounceMs: 200,
      ptySignalIdleDebounceMs: 400,
      ptySignalInterruptIdleDebounceMs: 200,
      ptySignalTailThrottleMs: 100,
      ptyActivityThrottleMs: 5000,
      onPtySignal: (sig) => signals.push(sig),
    })

    pool.createOrGet({ id: 'burst-sig-1', cliId: 'claude-code' })
    const pty = created[0]!

    // Emit 100 noisy ANSI chunks in a single tick followed by an idle prompt at the tail
    for (let i = 0; i < 100; i += 1) {
      pty.emitData(`\x1b[32mline-${i}\x1b[0m\r\n`)
    }
    pty.emitData('❯ ')

    // Leading-edge emitted initial output_activity; trailing-edge timer coalesces chunks 2..101
    assert.equal(signals.length, 1)
    assert.equal(signals[0]!.source, 'output_activity')

    // After tail throttle (100ms), trailing analysis runs once and arms idle debounce (400ms)
    vi.advanceTimersByTime(100)
    assert.equal(signals.some((s) => s.state === 'idle'), false)

    vi.advanceTimersByTime(400)
    assert.equal(signals.at(-1)?.state, 'idle')
    assert.equal(signals.at(-1)?.source, 'prompt_debounce')

    // Explicit Interrupted prompt bypasses tail throttle and fires immediately
    signals.length = 0
    pty.emitData('\x1b[2J\x1b[Hstreaming...\r\n')
    pty.emitData('\x1b[2J\x1b[HInterrupted · What should Antigravity CLI do\r\n> \r\n')
    assert.equal(signals.at(-1)?.state, 'idle')
    assert.equal(signals.at(-1)?.source, 'interrupt_prompt')

    // Without onPtySignal configured, OSC 7501 probe is still answered with zero tail timers armed
    const noSignalPool = new TerminalPtyPool({ spawnFn, outputBatchMs: 0 })
    noSignalPool.createOrGet({ id: 'no-sig-1' })
    const pty2 = created[1]!
    pty2.emitData('bulk-output\r\n')
    pty2.emitData('\x1b]7501;?\x07')
    assert.ok(pty2.writes.includes('\x1b]7501;supported\x07'))

    pool.destroyAll()
    noSignalPool.destroyAll()
  })
})
