// @vitest-environment jsdom
import { afterEach, describe, expect, test, vi } from 'vitest'
import {
  LAYOUT_PHASE_EVENT as APP_LAYOUT_PHASE_EVENT,
  SPLIT_RESIZE_END_EVENT as APP_SPLIT_RESIZE_END_EVENT,
  emitAppEvent,
} from '@biu/web-client/app-events'
import {
  DEFAULT_MAX_WEBGL_CONTEXTS,
  TerminalWebGLPool,
  type WebglAddonLike,
  type WebglTerminalLike,
} from './terminal-webgl-pool.ts'
import {
  DEFAULT_BURST_BUDGET_BYTES,
  DEFAULT_MAX_QUEUED_BYTES,
  DEFAULT_SYNC_MAX_BYTES,
  DEFAULT_SYNC_TIMEOUT_MS,
  DEFAULT_WRITE_BUDGET_BYTES,
  LAYOUT_PHASE_EVENT,
  SPLIT_RESIZE_END_EVENT,
  TerminalWriteQueue,
  resetLayoutPhaseForTests,
  type TerminalWritable,
} from './terminal-write-queue.ts'
import {
  TerminalFitScheduler,
  type FitScheduleTarget,
} from './terminal-fit-scheduler.ts'
import {
  TERMINAL_BIN_TAG_OUTPUT,
  TERMINAL_BIN_TAG_REPLAY,
  TERMINAL_BIN_TAG_SNAPSHOT,
  decodeBinaryTerminalFrame,
} from './terminal-canvas.tsx'

afterEach(() => {
  vi.useRealTimers()
  resetLayoutPhaseForTests()
  document.documentElement.classList.remove('is-resizing', 'is-split-resizing', 'is-window-resizing')
  document.body.innerHTML = ''
  vi.restoreAllMocks()
})

describe('TerminalWebGLPool', () => {
  function createMockAddonFactory() {
    const addons: Array<{
      id: number
      disposed: boolean
      contextLost: () => void
      clearTextureAtlas: ReturnType<typeof vi.fn>
      dispose: ReturnType<typeof vi.fn>
    }> = []
    let seq = 0

    const factory = (): WebglAddonLike => {
      let lossListener: (() => void) | null = null
      const record = {
        id: ++seq,
        disposed: false,
        contextLost: () => {
          lossListener?.()
        },
        clearTextureAtlas: vi.fn(),
        dispose: vi.fn(() => {
          record.disposed = true
        }),
      }
      addons.push(record)
      return {
        activate() {},
        onContextLoss(listener: () => void) {
          lossListener = listener
          return {
            dispose() {
              lossListener = null
            },
          }
        },
        clearTextureAtlas: record.clearTextureAtlas,
        dispose: record.dispose,
      }
    }

    return { addons, factory }
  }

  function createMockTerm() {
    const loadAddon = vi.fn((_addon: unknown) => {})
    const term: WebglTerminalLike & { loadAddon: typeof loadAddon } = {
      loadAddon,
    }
    return term
  }

  test('enforces global LRU cap of 4 contexts and evicts least-recently-used context cleanly', () => {
    expect(DEFAULT_MAX_WEBGL_CONTEXTS).toBe(4)
    const { addons, factory } = createMockAddonFactory()
    const pool = new TerminalWebGLPool({ createAddon: factory })

    const terms = Array.from({ length: 5 }, () => createMockTerm())
    expect(pool.acquire('t1', terms[0]!)).toBe(true)
    expect(pool.acquire('t2', terms[1]!)).toBe(true)
    expect(pool.acquire('t3', terms[2]!)).toBe(true)
    expect(pool.acquire('t4', terms[3]!)).toBe(true)
    expect(pool.size).toBe(4)
    expect(pool.getActiveIds()).toEqual(['t1', 't2', 't3', 't4'])

    // Touch t1 so t2 becomes LRU
    expect(pool.touch('t1')).toBe(true)
    expect(pool.getActiveIds()).toEqual(['t2', 't3', 't4', 't1'])

    // Acquiring t5 evicts t2 (not t1!) and disposes t2's WebglAddon
    expect(pool.acquire('t5', terms[4]!)).toBe(true)
    expect(pool.size).toBe(4)
    expect(pool.has('t2')).toBe(false)
    expect(pool.getActiveIds()).toEqual(['t3', 't4', 't1', 't5'])
    expect(addons[1]!.dispose).toHaveBeenCalledTimes(1)
    expect(addons[0]!.dispose).not.toHaveBeenCalled()

    // Releasing a hidden tab disposes its addon immediately
    expect(pool.release('t3')).toBe(true)
    expect(pool.size).toBe(3)
    expect(addons[2]!.dispose).toHaveBeenCalledTimes(1)
  })

  test('handles onContextLoss and constructor/loadAddon errors gracefully without throwing', () => {
    const { addons, factory } = createMockAddonFactory()
    const pool = new TerminalWebGLPool({ createAddon: factory })
    const term1 = createMockTerm()

    expect(pool.acquire('ctx-loss', term1)).toBe(true)
    expect(pool.has('ctx-loss')).toBe(true)

    // Trigger WebGL context loss: pool releases and disposes addon cleanly once
    addons[0]!.contextLost()
    expect(pool.has('ctx-loss')).toBe(false)
    expect(pool.size).toBe(0)
    expect(addons[0]!.dispose).toHaveBeenCalledTimes(1)

    // Constructor throws (e.g. headless / unsupported browser)
    const throwingPool = new TerminalWebGLPool({
      createAddon: () => {
        throw new Error('WebGL2 unavailable')
      },
    })
    expect(throwingPool.acquire('headless', term1)).toBe(false)
    expect(throwingPool.size).toBe(0)

    // loadAddon throws: constructed addon is still disposed cleanly
    const brokenTerm: WebglTerminalLike = {
      loadAddon() {
        throw new Error('activate failed')
      },
    }
    const { addons: loadFailAddons, factory: loadFailFactory } = createMockAddonFactory()
    const loadFailPool = new TerminalWebGLPool({ createAddon: loadFailFactory })
    expect(loadFailPool.acquire('broken', brokenTerm)).toBe(false)
    expect(loadFailPool.size).toBe(0)
    expect(loadFailAddons[0]!.dispose).toHaveBeenCalledTimes(1)
  })

  test('allowEvict: false prevents WebGL2 LRU eviction thrash across 5+ visible panes and claims freed slots', () => {
    const { addons, factory } = createMockAddonFactory()
    const pool = new TerminalWebGLPool({ maxContexts: 4, createAddon: factory })
    const terms = Array.from({ length: 6 }, () => createMockTerm())

    for (let i = 0; i < 4; i += 1) {
      expect(pool.acquire(`p${i + 1}`, terms[i]!, { allowEvict: false })).toBe(true)
    }
    expect(pool.getActiveIds()).toEqual(['p1', 'p2', 'p3', 'p4'])

    // Clicking 5th & 6th visible panes with allowEvict: false MUST NOT evict any existing pane
    expect(pool.acquire('p5', terms[4]!, { allowEvict: false })).toBe(false)
    expect(pool.acquire('p6', terms[5]!, { allowEvict: false })).toBe(false)
    expect(pool.getActiveIds()).toEqual(['p1', 'p2', 'p3', 'p4'])
    expect(addons.every((a) => a.dispose.mock.calls.length === 0)).toBe(true)

    // Clicking an already-pooled pane still promotes it to MRU without creating a new addon
    expect(pool.acquire('p1', terms[0]!, { allowEvict: false })).toBe(true)
    expect(pool.getActiveIds()).toEqual(['p2', 'p3', 'p4', 'p1'])
    expect(addons).toHaveLength(4)

    // Once a slot is freed (e.g. a split pane closes or hides), clicking p5 claims the free slot
    expect(pool.release('p2')).toBe(true)
    expect(pool.acquire('p5', terms[4]!, { allowEvict: false })).toBe(true)
    expect(pool.getActiveIds()).toEqual(['p3', 'p4', 'p1', 'p5'])
  })
})

describe('TerminalWriteQueue', () => {
  test('slices high-throughput output to <= 64KB per frame with write(chunk, cb) backpressure and UTF-8 boundary safety', () => {
    vi.useFakeTimers()
    expect(DEFAULT_WRITE_BUDGET_BYTES).toBe(64 * 1024)

    const written: Array<string | Uint8Array> = []
    const pendingCallbacks: Array<() => void> = []
    const terminal: TerminalWritable = {
      write: vi.fn((data: string | Uint8Array, cb?: () => void) => {
        written.push(data)
        if (cb) pendingCallbacks.push(cb)
      }),
      reset: vi.fn(),
    }

    const queue = new TerminalWriteQueue(terminal)
    // Build > 140KB of 3-byte UTF-8 characters ('€' = 0xE2 0x82 0xAC)
    const euroText = '€'.repeat(50_000) // 150,000 UTF-8 bytes
    const rawBytes = new TextEncoder().encode(euroText)
    queue.enqueue(rawBytes)

    // Frame 1: writes first slice <= 64KB
    vi.advanceTimersByTime(20)
    expect(written).toHaveLength(1)
    expect((written[0] as Uint8Array).byteLength).toBeLessThanOrEqual(64 * 1024)
    expect(queue.isWriting).toBe(true)

    // Backpressure: advancing multiple frames BEFORE cb() fires MUST NOT write another slice
    vi.advanceTimersByTime(100)
    expect(written).toHaveLength(1)

    // Complete frame 1 callback -> schedules frame 2
    pendingCallbacks.shift()!()
    vi.advanceTimersByTime(20)
    expect(written).toHaveLength(2)
    expect((written[1] as Uint8Array).byteLength).toBeLessThanOrEqual(64 * 1024)

    // Complete frame 2 callback -> schedules frame 3 (remainder)
    pendingCallbacks.shift()!()
    vi.advanceTimersByTime(20)
    expect(written).toHaveLength(3)
    expect((written[2] as Uint8Array).byteLength).toBeLessThanOrEqual(64 * 1024)

    pendingCallbacks.shift()!()
    expect(queue.pendingBytes).toBe(0)

    // Every individual slice decodes cleanly without U+FFFD replacement chars, and concatenated output matches exactly
    const decoder = new TextDecoder('utf-8', { fatal: true })
    const reconstructed = written.map((chunk) => decoder.decode(chunk as Uint8Array)).join('')
    expect(reconstructed).toBe(euroText)
    queue.dispose()
  })

  test('pauses flushing while frozen by DOM resize classes or biu:layout-phase dragging and resumes when settled', () => {
    vi.useFakeTimers()
    const wrapper = document.createElement('div')
    const container = document.createElement('div')
    wrapper.appendChild(container)
    document.body.appendChild(wrapper)

    const written: Array<string | Uint8Array> = []
    const terminal: TerminalWritable = {
      write: vi.fn((data: string | Uint8Array, cb?: () => void) => {
        written.push(data)
        cb?.()
      }),
      reset: vi.fn(),
    }

    const queue = new TerminalWriteQueue(terminal, { container })

    // 1) Frozen by biu:layout-phase = 'dragging'
    window.dispatchEvent(new CustomEvent('biu:layout-phase', { detail: { phase: 'dragging' } }))
    expect(queue.isFrozen()).toBe(true)
    queue.enqueue('chunk-1')
    queue.enqueue('chunk-2')
    vi.advanceTimersByTime(100)
    expect(written).toEqual([])
    expect(queue.pendingBytes).toBe('chunk-1chunk-2'.length)

    // Settled -> resumes and coalesces into 1 write on next rAF
    window.dispatchEvent(new CustomEvent('biu:layout-phase', { detail: { phase: 'settled' } }))
    expect(queue.isFrozen()).toBe(false)
    vi.advanceTimersByTime(20)
    expect(written).toEqual(['chunk-1chunk-2'])

    // 2) Frozen by .is-window-resizing class
    written.length = 0
    wrapper.classList.add('is-window-resizing')
    expect(queue.isFrozen()).toBe(true)
    queue.enqueue('during-window-resize')
    vi.advanceTimersByTime(100)
    expect(written).toEqual([])

    wrapper.classList.remove('is-window-resizing')
    window.dispatchEvent(new CustomEvent('biu:split-resize-end'))
    vi.advanceTimersByTime(20)
    expect(written).toEqual(['during-window-resize'])

    queue.dispose()
  })

  test('reset() immediately clears buffered chunks, invalidates stale callbacks, calls term.reset(), and enqueues replay', () => {
    vi.useFakeTimers()
    const written: Array<string | Uint8Array> = []
    const callbacks: Array<() => void> = []
    const terminal: TerminalWritable = {
      write: vi.fn((data: string | Uint8Array, cb?: () => void) => {
        written.push(data)
        if (cb) callbacks.push(cb)
      }),
      reset: vi.fn(),
    }

    const queue = new TerminalWriteQueue(terminal, { maxBytesPerFrame: 16 })
    queue.enqueue('1234567890abcdef-OLD-TAIL')
    vi.advanceTimersByTime(20)
    expect(written).toEqual(['1234567890abcdef'])
    expect(queue.isWriting).toBe(true)

    // Replay arrives while old write is still in-flight
    queue.reset('FRESH-REPLAY')
    expect(terminal.reset).toHaveBeenCalledTimes(1)
    expect(queue.isWriting).toBe(false)

    // Stale callback from old write is ignored
    callbacks.shift()!()

    vi.advanceTimersByTime(20)
    expect(written).toEqual(['1234567890abcdef', 'FRESH-REPLAY'])
    queue.dispose()
  })

  test('integrates with @biu/web-client/app-events emitAppEvent for biu:layout-phase and biu:split-resize-end', () => {
    vi.useFakeTimers()
    expect(LAYOUT_PHASE_EVENT).toBe(APP_LAYOUT_PHASE_EVENT)
    expect(SPLIT_RESIZE_END_EVENT).toBe(APP_SPLIT_RESIZE_END_EVENT)

    const written: Array<string | Uint8Array> = []
    const terminal: TerminalWritable = {
      write: vi.fn((data: string | Uint8Array, cb?: () => void) => {
        written.push(data)
        cb?.()
      }),
      reset: vi.fn(),
    }

    const queue = new TerminalWriteQueue(terminal)
    emitAppEvent('biu:layout-phase', { phase: 'dragging' })
    expect(queue.isFrozen()).toBe(true)

    queue.enqueue('buffered-during-drag')
    vi.advanceTimersByTime(100)
    expect(written).toEqual([])

    emitAppEvent('biu:layout-phase', { phase: 'settled' })
    expect(queue.isFrozen()).toBe(false)
    vi.advanceTimersByTime(20)
    expect(written).toEqual(['buffered-during-drag'])

    written.length = 0
    emitAppEvent('biu:layout-phase', { phase: 'dragging' })
    queue.enqueue('resumed-by-split-end')
    vi.advanceTimersByTime(100)
    expect(written).toEqual([])

    emitAppEvent('biu:split-resize-end')
    expect(queue.isFrozen()).toBe(false)
    vi.advanceTimersByTime(20)
    expect(written).toEqual(['resumed-by-split-end'])

    queue.dispose()
  })

  test('enforces high-water maxQueuedBytes cap with head eviction, UTF-8/UTF-16-safe oversized slicing, and droppedBytes accounting', () => {
    vi.useFakeTimers()
    expect(DEFAULT_MAX_QUEUED_BYTES).toBe(4 * 1024 * 1024)

    const written: Array<string | Uint8Array> = []
    const terminal: TerminalWritable = {
      write: vi.fn((data: string | Uint8Array, cb?: () => void) => {
        written.push(data)
        cb?.()
      }),
      reset: vi.fn(),
    }

    const queue = new TerminalWriteQueue(terminal, {
      maxQueuedBytes: 10,
      maxBytesPerFrame: 10,
    })

    emitAppEvent('biu:layout-phase', { phase: 'dragging' })

    // 1) Multi-chunk head eviction while frozen
    queue.enqueue('aaaa') // 4 bytes
    queue.enqueue('bbbb') // 8 bytes
    queue.enqueue('cccc') // 12 -> evicts 'aaaa' (4), keeps 'bbbb'+'cccc' (8 <= 10)
    expect(queue.pendingBytes).toBe(8)
    expect(queue.droppedBytes).toBe(4)

    // 2) Single oversized UTF-8 chunk ('€' = 3 bytes x 10 = 30 bytes > 10)
    // Evicts remaining 'bbbb'+'cccc' (8 bytes) and keeps newest UTF-8-safe tail (9 bytes = '€€€'), dropping 21 bytes
    const euroBytes = new TextEncoder().encode('€'.repeat(10))
    queue.enqueue(euroBytes)
    expect(queue.pendingBytes).toBe(9)
    expect(queue.pendingBytes).toBeLessThanOrEqual(10)
    expect(queue.droppedBytes).toBe(4 + 8 + 21)

    emitAppEvent('biu:layout-phase', { phase: 'settled' })
    vi.advanceTimersByTime(20)
    expect(written).toHaveLength(1)
    const decoded = new TextDecoder('utf-8', { fatal: true }).decode(written[0] as Uint8Array)
    expect(decoded).toBe('€€€')
    expect(queue.droppedBytes).toBe(33)

    // clear() resets droppedBytes
    queue.clear()
    expect(queue.droppedBytes).toBe(0)

    // 3) Single oversized UTF-16 string with surrogate pairs ('😀' = 2 UTF-16 units)
    written.length = 0
    emitAppEvent('biu:layout-phase', { phase: 'dragging' })
    const smallQueue = new TerminalWriteQueue(terminal, {
      maxQueuedBytes: 5,
      maxBytesPerFrame: 10,
    })
    // '😀😀😀' has length 6; maxQueuedBytes = 5 -> start=1 lands on low surrogate, advances to 2 -> keeps '😀😀' (4 units)
    smallQueue.enqueue('😀😀😀')
    expect(smallQueue.pendingBytes).toBe(4)
    expect(smallQueue.droppedBytes).toBe(2)

    emitAppEvent('biu:layout-phase', { phase: 'settled' })
    vi.advanceTimersByTime(20)
    expect(written).toEqual(['😀😀'])
    const firstCode = (written[0] as string).charCodeAt(0)
    expect(firstCode < 0xdc00 || firstCode > 0xdfff).toBe(true)

    // reset() resets droppedBytes
    smallQueue.reset()
    expect(smallQueue.droppedBytes).toBe(0)

    queue.dispose()
    smallQueue.dispose()
  })

  test('coalesces DEC Mode 2026 synchronized output atomically across chunk boundaries (>64KB in one write)', () => {
    vi.useFakeTimers()
    expect(DEFAULT_BURST_BUDGET_BYTES).toBe(512 * 1024)
    expect(DEFAULT_SYNC_MAX_BYTES).toBe(512 * 1024)
    expect(DEFAULT_SYNC_TIMEOUT_MS).toBe(100)

    const written: Array<string | Uint8Array> = []
    const terminal: TerminalWritable = {
      write: vi.fn((data: string | Uint8Array, cb?: () => void) => {
        written.push(data)
        cb?.()
      }),
      reset: vi.fn(),
    }

    const queue = new TerminalWriteQueue(terminal)
    const enc = new TextEncoder()

    // Split \x1b[?2026h across chunks and exceed 64KB (140KB payload)
    queue.enqueue(enc.encode('\x1b[?202'))
    queue.enqueue(enc.encode('6h' + 'A'.repeat(70_000)))
    expect(queue.isSyncBuffering).toBe(true)

    // Still inside sync block: advancing one rAF MUST NOT flush partial frame
    vi.advanceTimersByTime(32)
    expect(written).toHaveLength(0)

    // Split \x1b[?2026l across chunks
    queue.enqueue(enc.encode('B'.repeat(70_000) + '\x1b[?2026'))
    vi.advanceTimersByTime(32)
    expect(written).toHaveLength(0)

    queue.enqueue(enc.encode('l'))
    expect(queue.isSyncBuffering).toBe(false)

    // Next rAF flushes the entire 140KB+ sync frame in ONE atomic term.write() call
    vi.advanceTimersByTime(20)
    expect(written).toHaveLength(1)
    const decoded = new TextDecoder().decode(written[0] as Uint8Array)
    expect(decoded).toBe(`\x1b[?2026h${'A'.repeat(70_000)}${'B'.repeat(70_000)}\x1b[?2026l`)
    expect(queue.pendingBytes).toBe(0)

    queue.dispose()
  })

  test('DEC Mode 2026 safety timeout and byte cap prevent unclosed sync blocks from stalling the terminal', () => {
    vi.useFakeTimers()

    const written: Array<string | Uint8Array> = []
    const terminal: TerminalWritable = {
      write: vi.fn((data: string | Uint8Array, cb?: () => void) => {
        written.push(data)
        cb?.()
      }),
      reset: vi.fn(),
    }

    // 1) Timeout safety (100ms)
    const queue = new TerminalWriteQueue(terminal, { syncTimeoutMs: 100, syncMaxBytes: 1024 })
    queue.enqueue('\x1b[?2026hunclosed-frame')
    expect(queue.isSyncBuffering).toBe(true)

    vi.advanceTimersByTime(80)
    expect(written).toEqual([])

    vi.advanceTimersByTime(40) // crosses 100ms timeout + rAF
    expect(queue.isSyncBuffering).toBe(false)
    expect(written).toEqual(['\x1b[?2026hunclosed-frame'])

    // 2) Byte cap safety: exceeding syncMaxBytes flushes immediately on next rAF without waiting 100ms
    written.length = 0
    queue.enqueue('\x1b[?2026h' + 'X'.repeat(1200))
    expect(queue.isSyncBuffering).toBe(false)
    vi.advanceTimersByTime(20)
    expect(written).toEqual(['\x1b[?2026h' + 'X'.repeat(1200)])

    queue.dispose()
  })

  test('flushes full-screen clear redraws and reset() snapshots with 512KB burst budget instead of 64KB slow-scrolling', () => {
    vi.useFakeTimers()

    const written: Array<string | Uint8Array> = []
    const terminal: TerminalWritable = {
      write: vi.fn((data: string | Uint8Array, cb?: () => void) => {
        written.push(data)
        cb?.()
      }),
      reset: vi.fn(),
    }

    const queue = new TerminalWriteQueue(terminal)

    // 1) Full-screen clear (\x1b[2J\x1b[3J\x1b[H) + 180KB TUI redraw flushes in ONE write
    const redraw = `\x1b[2J\x1b[3J\x1b[H${'R'.repeat(180_000)}`
    queue.enqueue(redraw)
    vi.advanceTimersByTime(20)
    expect(written).toHaveLength(1)
    expect(written[0]).toBe(redraw)

    // 2) Subsequent normal output (150KB without clear/sync) returns to 64KB/frame budget
    written.length = 0
    queue.enqueue('N'.repeat(150_000))
    vi.advanceTimersByTime(20)
    expect(written).toHaveLength(1)
    expect((written[0] as string).length).toBe(DEFAULT_WRITE_BUDGET_BYTES)

    // 3) reset(snapshot) flushes 200KB snapshot in ONE write, even if snapshot ends with unclosed \x1b[?2026h
    written.length = 0
    const onSettled = vi.fn()
    const snapshot = `${'S'.repeat(200_000)}\x1b[?2026h`
    queue.reset(snapshot, onSettled)
    expect(terminal.reset).toHaveBeenCalledTimes(1)
    expect(queue.isSyncBuffering).toBe(false)
    vi.advanceTimersByTime(20)
    expect(written).toHaveLength(1)
    expect(written[0]).toBe(snapshot)
    expect(onSettled).toHaveBeenCalledTimes(1)

    queue.dispose()
  })

  test('setHidden(true/false) pauses all xterm writes while hidden and resumes cleanly when visible', () => {
    vi.useFakeTimers()

    const written: Array<string | Uint8Array> = []
    const terminal: TerminalWritable = {
      write: vi.fn((data: string | Uint8Array, cb?: () => void) => {
        written.push(data)
        cb?.()
      }),
      reset: vi.fn(),
    }

    const queue = new TerminalWriteQueue(terminal, { initialHidden: true })
    expect(queue.isHidden).toBe(true)
    expect(queue.isFrozen()).toBe(true)

    queue.enqueue('while-mounted-hidden')
    vi.advanceTimersByTime(100)
    expect(written).toEqual([])

    // Layout settled event MUST NOT wake a hidden write queue
    emitAppEvent('biu:layout-phase', { phase: 'settled' })
    vi.advanceTimersByTime(50)
    expect(written).toEqual([])

    // Unhiding flushes buffered writes on next rAF
    queue.setHidden(false)
    expect(queue.isHidden).toBe(false)
    vi.advanceTimersByTime(20)
    expect(written).toEqual(['while-mounted-hidden'])

    // Re-hiding pauses new writes immediately
    written.length = 0
    queue.setHidden(true)
    queue.enqueue('hidden-again')
    vi.advanceTimersByTime(100)
    expect(written).toEqual([])

    queue.setHidden(false)
    vi.advanceTimersByTime(20)
    expect(written).toEqual(['hidden-again'])

    queue.dispose()
  })
})

describe('TerminalFitScheduler', () => {
  function makeFitTarget(opts: {
    id: string
    active: boolean
    focused: boolean
    width?: number
    height?: number
    cols?: number
    rows?: number
    cellWidth?: number
    cellHeight?: number
    inInactivePane?: boolean
  }) {
    const parent = document.createElement('div')
    if (opts.inInactivePane) {
      parent.className = 'inspector-stage-pane'
    }
    const container = document.createElement('div')
    parent.appendChild(container)
    document.body.appendChild(parent)

    let width = opts.width ?? 1000
    let height = opts.height ?? 500
    Object.defineProperty(container, 'clientWidth', { get: () => width, configurable: true })
    Object.defineProperty(container, 'clientHeight', { get: () => height, configurable: true })

    let active = opts.active
    let focused = opts.focused
    const fitOrder: string[] = []
    const terminal = {
      cols: opts.cols ?? 80,
      rows: opts.rows ?? 24,
      options: {
        fontFamily: 'monospace',
        fontSize: 12,
        lineHeight: 1.35,
        scrollback: 2500,
      },
      _core:
        opts.cellWidth && opts.cellHeight
          ? {
              _renderService: {
                dimensions: {
                  css: {
                    cell: { width: opts.cellWidth, height: opts.cellHeight },
                  },
                },
              },
            }
          : undefined,
    }

    const fitFn = vi.fn(() => {
      if (opts.cellWidth && opts.cellHeight) {
        terminal.cols = Math.max(2, Math.floor((width - 14) / opts.cellWidth))
        terminal.rows = Math.max(1, Math.floor(height / opts.cellHeight))
      }
    })
    const onFitted = vi.fn()

    const target: FitScheduleTarget = {
      id: opts.id,
      container,
      terminal,
      fitAddon: { fit: fitFn },
      isActive: () => active,
      isFocused: () => focused,
      onFitted,
    }

    return {
      target,
      terminal,
      fitFn,
      onFitted,
      fitOrder,
      setSize(w: number, h: number) {
        width = w
        height = h
      },
      setActive(v: boolean) {
        active = v
        if (opts.inInactivePane) {
          parent.className = v ? 'inspector-stage-pane is-active' : 'inspector-stage-pane'
        }
      },
      setFocused(v: boolean) {
        focused = v
      },
    }
  }

  test('processes at most 1 dirty terminal per rAF, prioritizing focused active first and deferring hidden tabs', () => {
    vi.useFakeTimers()
    const scheduler = new TerminalFitScheduler()
    const fitSequence: string[] = []

    const t1 = makeFitTarget({ id: 'visible-1', active: true, focused: false })
    const t2 = makeFitTarget({ id: 'focused-2', active: true, focused: true })
    const t3 = makeFitTarget({ id: 'visible-3', active: true, focused: false })
    const tHidden = makeFitTarget({ id: 'hidden-4', active: false, focused: false, inInactivePane: true })

    for (const item of [t1, t2, t3, tHidden]) {
      item.fitFn.mockImplementation(() => {
        fitSequence.push(item.target.id)
      })
      scheduler.register(item.target)
    }

    // Freeze during drag and mark all 4 dirty
    window.dispatchEvent(new CustomEvent('biu:layout-phase', { detail: { phase: 'dragging' } }))
    scheduler.markDirty('visible-1')
    scheduler.markDirty('focused-2')
    scheduler.markDirty('visible-3')
    scheduler.markDirty('hidden-4')

    vi.advanceTimersByTime(100)
    expect(fitSequence).toEqual([])

    // Layout settles -> staggered fits (0 sync on event, then strictly 1 per rAF, focused first!)
    window.dispatchEvent(new CustomEvent('biu:layout-phase', { detail: { phase: 'settled' } }))
    expect(fitSequence).toEqual([])

    // Frame 1: focused-2 first!
    vi.advanceTimersByTime(16)
    expect(fitSequence).toEqual(['focused-2'])

    // Frame 2: visible-1 (oldest unfocused dirty)
    vi.advanceTimersByTime(16)
    expect(fitSequence).toEqual(['focused-2', 'visible-1'])

    // Frame 3: visible-3
    vi.advanceTimersByTime(16)
    expect(fitSequence).toEqual(['focused-2', 'visible-1', 'visible-3'])

    // Hidden tab stays deferred across subsequent frames
    vi.advanceTimersByTime(64)
    expect(fitSequence).toEqual(['focused-2', 'visible-1', 'visible-3'])
    expect(scheduler.isDirty('hidden-4')).toBe(true)

    // Activating hidden-4 flushes its deferred fit on the next rAF
    tHidden.setActive(true)
    scheduler.activate('hidden-4')
    vi.advanceTimersByTime(16)
    expect(fitSequence).toEqual(['focused-2', 'visible-1', 'visible-3', 'hidden-4'])

    scheduler.dispose()
  })

  test('caches cell metrics to skip redundant fitAddon.fit() storms when (cols, rows) grid is unchanged', () => {
    vi.useFakeTimers()
    const scheduler = new TerminalFitScheduler()

    // Cell size 10x20, initial width 1014 -> cols = floor((1014-14)/10) = 100, height 400 -> rows = 20
    const item = makeFitTarget({
      id: 'cached-metrics',
      active: true,
      focused: true,
      width: 1014,
      height: 400,
      cellWidth: 10,
      cellHeight: 20,
    })
    scheduler.register(item.target)

    // First fit populates cell metrics cache
    expect(scheduler.fitImmediateIfReady('cached-metrics')).toBe(true)
    expect(item.fitFn).toHaveBeenCalledTimes(1)
    expect(item.terminal.cols).toBe(100)
    expect(item.terminal.rows).toBe(20)
    expect(scheduler.getCachedMetrics('cached-metrics')).toMatchObject({
      cellWidth: 10,
      cellHeight: 20,
    })

    // Small 4px resize that stays inside the exact same 100x20 cell grid -> skips fitAddon.fit()!
    item.setSize(1018, 405)
    scheduler.markDirty('cached-metrics')
    vi.advanceTimersByTime(20)
    expect(item.fitFn).toHaveBeenCalledTimes(1)

    // Larger resize crossing cell boundary (width 1114 -> 110 cols) -> runs fitAddon.fit()!
    item.setSize(1114, 420)
    scheduler.markDirty('cached-metrics')
    vi.advanceTimersByTime(20)
    expect(item.fitFn).toHaveBeenCalledTimes(2)
    expect(item.terminal.cols).toBe(110)
    expect(item.terminal.rows).toBe(21)

    // Font change invalidates cached metrics and forces fitAddon.fit() even at same pixel size
    item.terminal.options.fontFamily = '"Fira Code", monospace'
    scheduler.markDirty('cached-metrics')
    vi.advanceTimersByTime(20)
    expect(item.fitFn).toHaveBeenCalledTimes(3)

    scheduler.dispose()
  })

  test('uses .session-inspector width for paddingStable fast-path in split panes and invalidates when crossing <= 960px', () => {
    vi.useFakeTimers()
    const scheduler = new TerminalFitScheduler()

    const inspector = document.createElement('div')
    inspector.className = 'session-inspector'
    let inspectorWidth = 1200
    Object.defineProperty(inspector, 'clientWidth', {
      get: () => inspectorWidth,
      configurable: true,
    })
    document.body.appendChild(inspector)

    // Split pane width is 514 (<= 960px), inside a wide 1200px (> 960px) .session-inspector
    const item = makeFitTarget({
      id: 'split-pane-wide-inspector',
      active: true,
      focused: true,
      width: 514,
      height: 400,
      cellWidth: 10,
      cellHeight: 20,
    })
    inspector.appendChild(item.target.container.parentElement!)
    scheduler.register(item.target)

    // Initial fit: cols = floor((514 - 14) / 10) = 50, rows = 20
    expect(scheduler.fitImmediateIfReady('split-pane-wide-inspector')).toBe(true)
    expect(item.fitFn).toHaveBeenCalledTimes(1)
    expect(item.terminal.cols).toBe(50)
    expect(item.terminal.rows).toBe(20)

    // Both split pane (514 -> 518, still <= 960) and inspector (1200 -> 1140, still > 960) resize slightly
    // without changing (cols, rows): fast-path MUST hit and skip fitAddon.fit()
    inspectorWidth = 1140
    item.setSize(518, 405)
    scheduler.markDirty('split-pane-wide-inspector')
    vi.advanceTimersByTime(20)
    expect(item.fitFn).toHaveBeenCalledTimes(1)

    // .session-inspector crosses <= 960px breakpoint (1140 -> 900): @container padding may change,
    // so fast-path MUST invalidate and call fitAddon.fit() even if projected grid is unchanged
    inspectorWidth = 900
    item.setSize(516, 405)
    scheduler.markDirty('split-pane-wide-inspector')
    vi.advanceTimersByTime(20)
    expect(item.fitFn).toHaveBeenCalledTimes(2)

    // While .session-inspector remains unchanged at 900px, an internal split drag that keeps the same
    // (cols, rows) grid still hits the fast-path (inspectorWidth === lastInspectorWidth)
    item.setSize(518, 405)
    scheduler.markDirty('split-pane-wide-inspector')
    vi.advanceTimersByTime(20)
    expect(item.fitFn).toHaveBeenCalledTimes(2)

    // Resizing .session-inspector while <= 960px (900 -> 840) changes clamp(..., 100cqi, ...) padding,
    // so fast-path MUST invalidate and call fitAddon.fit()
    inspectorWidth = 840
    scheduler.markDirty('split-pane-wide-inspector')
    vi.advanceTimersByTime(20)
    expect(item.fitFn).toHaveBeenCalledTimes(3)

    scheduler.dispose()
  })

  test('prefers nearest .inspector-split-leaf width over wide .session-inspector for @container inspector-pane padding stability', () => {
    vi.useFakeTimers()
    const scheduler = new TerminalFitScheduler()

    const inspector = document.createElement('div')
    inspector.className = 'session-inspector'
    Object.defineProperty(inspector, 'clientWidth', { get: () => 1400, configurable: true })

    const splitLeaf = document.createElement('div')
    splitLeaf.className = 'inspector-split-leaf'
    let leafWidth = 700
    Object.defineProperty(splitLeaf, 'clientWidth', {
      get: () => leafWidth,
      configurable: true,
    })
    inspector.appendChild(splitLeaf)
    document.body.appendChild(inspector)

    const item = makeFitTarget({
      id: 'split-leaf-narrow',
      active: true,
      focused: true,
      width: 514,
      height: 400,
      cellWidth: 10,
      cellHeight: 20,
    })
    splitLeaf.appendChild(item.target.container.parentElement!)
    scheduler.register(item.target)

    expect(scheduler.fitImmediateIfReady('split-leaf-narrow')).toBe(true)
    expect(item.fitFn).toHaveBeenCalledTimes(1)

    // .session-inspector is still 1400px (> 960px), but .inspector-split-leaf (700 -> 740, <= 960px)
    // changed its 100cqi padding, so fast-path MUST invalidate and re-run fitAddon.fit()!
    leafWidth = 740
    item.setSize(518, 405)
    scheduler.markDirty('split-leaf-narrow')
    vi.advanceTimersByTime(20)
    expect(item.fitFn).toHaveBeenCalledTimes(2)

    scheduler.dispose()
  })

  test('preserves bottom anchor after fit() when at bottom on normal buffer, clears stale _latestYDisp on all resizes, and does not scrollToBottom when scrolled up or on alternate buffer', () => {
    vi.useFakeTimers()
    const scheduler = new TerminalFitScheduler()

    const container = document.createElement('div')
    document.body.appendChild(container)
    Object.defineProperty(container, 'clientWidth', { get: () => 800, configurable: true })
    Object.defineProperty(container, 'clientHeight', { get: () => 400, configurable: true })

    const activeBuffer = { type: 'normal', viewportY: 50, baseY: 50 }
    const scrollToBottom = vi.fn()
    const viewportSync = vi.fn()
    const viewport = {
      _latestYDisp: 50 as number | undefined,
      _sync: viewportSync,
      scrollToLine: vi.fn((line: number, disableSmoothScroll?: boolean) => {
        // Mirror real xterm 6.0.0 Viewport.scrollToLine(line, true) setting _latestYDisp = line
        if (disableSmoothScroll) {
          viewport._latestYDisp = line
        }
      }),
    }
    const viewportScrollToLine = viewport.scrollToLine

    const terminal = {
      cols: 100,
      rows: 24,
      buffer: { active: activeBuffer },
      scrollToBottom,
      options: { fontFamily: 'monospace', fontSize: 12, lineHeight: 1.35, scrollback: 2500 },
      _core: {
        _viewport: viewport,
      },
    }

    const fitFn = vi.fn(() => {
      // Simulate xterm _reflowSmaller narrowing cols and increasing baseY from 50 -> 85
      terminal.cols = 70
      activeBuffer.baseY = 85
      activeBuffer.viewportY = 85
    })

    scheduler.register({
      id: 'anchor-term',
      container,
      terminal,
      fitAddon: { fit: fitFn },
      isActive: () => true,
      isFocused: () => true,
    })

    // 1) Normal buffer at bottom (viewportY >= baseY) -> calls scrollToBottom(), syncs viewport to new baseY (85),
    // and leaves _latestYDisp cleared (undefined) so future output/resizes never get stuck on stale ydisp
    expect(scheduler.fitImmediateIfReady('anchor-term')).toBe(true)
    expect(fitFn).toHaveBeenCalledTimes(1)
    expect(scrollToBottom).toHaveBeenCalledTimes(1)
    expect(viewportSync).toHaveBeenCalledWith(85)
    expect(viewportScrollToLine).toHaveBeenCalledWith(85, true)
    expect(viewport._latestYDisp).toBeUndefined()

    // 2) Normal buffer scrolled up in history (viewportY < baseY) -> MUST NOT call scrollToBottom(),
    // MUST still clear stale _latestYDisp so xterm's queued resize sync updates scrollTop to reflowed ydisp
    scrollToBottom.mockClear()
    viewportSync.mockClear()
    viewportScrollToLine.mockClear()
    viewport._latestYDisp = 30
    activeBuffer.type = 'normal'
    activeBuffer.baseY = 85
    activeBuffer.viewportY = 30
    scheduler.markDirty('anchor-term', { force: true })
    vi.advanceTimersByTime(20)
    expect(fitFn).toHaveBeenCalledTimes(2)
    expect(scrollToBottom).not.toHaveBeenCalled()
    expect(viewportSync).not.toHaveBeenCalled()
    expect(viewportScrollToLine).not.toHaveBeenCalled()
    expect(viewport._latestYDisp).toBeUndefined()

    // 3) Alternate buffer (vim/htop/TUI) -> MUST NOT call scrollToBottom(), still clears stale _latestYDisp
    scrollToBottom.mockClear()
    viewport._latestYDisp = 12
    activeBuffer.type = 'alternate'
    activeBuffer.baseY = 0
    activeBuffer.viewportY = 0
    scheduler.markDirty('anchor-term', { force: true })
    vi.advanceTimersByTime(20)
    expect(fitFn).toHaveBeenCalledTimes(3)
    expect(scrollToBottom).not.toHaveBeenCalled()
    expect(viewport._latestYDisp).toBeUndefined()

    scheduler.dispose()
  })
})

describe('decodeBinaryTerminalFrame', () => {
  test('decodes 0x01 output, 0x02 replay, 0x03 snapshot, empty frames, and ignores invalid frames', () => {
    const encoder = new TextEncoder()
    const payload = encoder.encode('hello world')

    const out = new Uint8Array(1 + payload.byteLength)
    out[0] = TERMINAL_BIN_TAG_OUTPUT
    out.set(payload, 1)
    const decodedOut = decodeBinaryTerminalFrame(out.buffer)
    expect(decodedOut?.type).toBe('output')
    expect(new TextDecoder().decode(decodedOut?.data)).toBe('hello world')

    const replay = new Uint8Array(1 + payload.byteLength)
    replay[0] = TERMINAL_BIN_TAG_REPLAY
    replay.set(payload, 1)
    const decodedReplay = decodeBinaryTerminalFrame(replay)
    expect(decodedReplay?.type).toBe('replay')
    expect(new TextDecoder().decode(decodedReplay?.data)).toBe('hello world')

    const snapshot = new Uint8Array(1 + payload.byteLength)
    snapshot[0] = TERMINAL_BIN_TAG_SNAPSHOT
    snapshot.set(payload, 1)
    const decodedSnapshot = decodeBinaryTerminalFrame(snapshot.buffer)
    expect(decodedSnapshot?.type).toBe('snapshot')
    expect(new TextDecoder().decode(decodedSnapshot?.data)).toBe('hello world')

    const emptyReplay = decodeBinaryTerminalFrame(new Uint8Array([TERMINAL_BIN_TAG_REPLAY]))
    expect(emptyReplay?.type).toBe('replay')
    expect(emptyReplay?.data.byteLength).toBe(0)

    const emptySnapshot = decodeBinaryTerminalFrame(new Uint8Array([TERMINAL_BIN_TAG_SNAPSHOT]))
    expect(emptySnapshot?.type).toBe('snapshot')
    expect(emptySnapshot?.data.byteLength).toBe(0)

    expect(decodeBinaryTerminalFrame(new Uint8Array(0))).toBeNull()
    expect(decodeBinaryTerminalFrame(new Uint8Array([0x99, 1, 2]))).toBeNull()
  })
})
