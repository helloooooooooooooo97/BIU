import {
  LAYOUT_PHASE_EVENT,
  SPLIT_RESIZE_END_EVENT,
  onAppEvent,
  type LayoutPhase,
} from '@biu/web-client/app-events'

export { LAYOUT_PHASE_EVENT, SPLIT_RESIZE_END_EVENT, type LayoutPhase }

export const RESIZING_LAYOUT_SELECTOR = '.is-resizing, .is-split-resizing, .is-window-resizing'
export const DEFAULT_WRITE_BUDGET_BYTES = 64 * 1024
export const DEFAULT_BURST_BUDGET_BYTES = 512 * 1024
export const DEFAULT_SYNC_MAX_BYTES = 512 * 1024
export const DEFAULT_SYNC_TIMEOUT_MS = 100
export const DEFAULT_MAX_QUEUED_BYTES = 4 * 1024 * 1024

export type TerminalWriteChunk = string | Uint8Array

export interface TerminalWritable {
  write(data: string | Uint8Array, callback?: () => void): void
  reset(): void
}

export interface TerminalWriteQueueOptions {
  container?: Element | null
  maxBytesPerFrame?: number
  burstBudgetBytes?: number
  syncMaxBytes?: number
  syncTimeoutMs?: number
  maxQueuedBytes?: number
  initialHidden?: boolean
  isFrozen?: () => boolean
}

type LayoutPhaseListener = (phase: LayoutPhase) => void

let currentLayoutPhase: LayoutPhase = 'idle'
let layoutWindowListenersAttached = false
const layoutPhaseListeners = new Set<LayoutPhaseListener>()

function handleLayoutPhaseDetail(detail: { phase?: unknown } | undefined): void {
  const phase = detail?.phase
  if (phase !== 'idle' && phase !== 'dragging' && phase !== 'settled') return
  currentLayoutPhase = phase
  for (const listener of Array.from(layoutPhaseListeners)) {
    listener(phase)
  }
}

function handleSplitResizeEndEvent(): void {
  if (currentLayoutPhase === 'dragging') {
    currentLayoutPhase = 'settled'
  }
  for (const listener of Array.from(layoutPhaseListeners)) {
    listener('settled')
  }
}

function ensureLayoutPhaseListeners(): void {
  if (layoutWindowListenersAttached) return
  if (typeof window === 'undefined' || typeof window.addEventListener !== 'function') return
  layoutWindowListenersAttached = true
  onAppEvent(LAYOUT_PHASE_EVENT, (detail) => {
    handleLayoutPhaseDetail(detail)
  })
  onAppEvent(SPLIT_RESIZE_END_EVENT, () => {
    handleSplitResizeEndEvent()
  })
}

export function getCurrentLayoutPhase(): LayoutPhase {
  ensureLayoutPhaseListeners()
  return currentLayoutPhase
}

export function isLayoutFrozen(container?: Element | null): boolean {
  ensureLayoutPhaseListeners()
  if (currentLayoutPhase === 'dragging') return true
  if (container && typeof container.closest === 'function') {
    if (container.closest(RESIZING_LAYOUT_SELECTOR)) return true
  }
  if (typeof document !== 'undefined') {
    const root = document.documentElement
    if (root && typeof root.matches === 'function' && root.matches(RESIZING_LAYOUT_SELECTOR)) {
      return true
    }
    const body = document.body
    if (body && typeof body.matches === 'function' && body.matches(RESIZING_LAYOUT_SELECTOR)) {
      return true
    }
    if (!container && typeof document.querySelector === 'function') {
      return Boolean(document.querySelector(RESIZING_LAYOUT_SELECTOR))
    }
  }
  return false
}

export function subscribeLayoutPhase(listener: LayoutPhaseListener): () => void {
  ensureLayoutPhaseListeners()
  layoutPhaseListeners.add(listener)
  return () => {
    layoutPhaseListeners.delete(listener)
  }
}

export function resetLayoutPhaseForTests(): void {
  currentLayoutPhase = 'idle'
}

const EMPTY_BYTES = new Uint8Array(0)
// DEC Mode 2026 prefix: ESC [ ? 2 0 2 6 (followed by 'h' to start, 'l' to end)
const SYNC_PREFIX = [0x1b, 0x5b, 0x3f, 0x32, 0x30, 0x32, 0x36] as const

function chunkByteLength(chunk: TerminalWriteChunk): number {
  return typeof chunk === 'string' ? chunk.length : chunk.byteLength
}

function sliceUtf8Safe(bytes: Uint8Array, maxBytes: number): [Uint8Array, Uint8Array] {
  if (bytes.byteLength <= maxBytes) return [bytes, EMPTY_BYTES]
  let end = maxBytes
  // Avoid cutting inside a multi-byte UTF-8 sequence (continuation bytes have bits 10xxxxxx).
  let steps = 0
  while (end > 0 && steps < 4 && (bytes[end]! & 0xc0) === 0x80) {
    end -= 1
    steps += 1
  }
  if (end <= 0) {
    end = maxBytes
  }
  return [bytes.subarray(0, end), bytes.subarray(end)]
}

function sliceStringSafe(str: string, maxUnits: number): [string, string] {
  if (str.length <= maxUnits) return [str, '']
  let end = maxUnits
  if (end > 1) {
    const lastCode = str.charCodeAt(end - 1)
    if (lastCode >= 0xd800 && lastCode <= 0xdbff) {
      end -= 1
    }
  }
  return [str.slice(0, end), str.slice(end)]
}

function sliceUtf8TailSafe(bytes: Uint8Array, maxBytes: number): Uint8Array {
  if (bytes.byteLength <= maxBytes) return bytes
  let start = bytes.byteLength - maxBytes
  // Advance past UTF-8 continuation bytes (10xxxxxx) so the kept tail starts on a code-point boundary.
  let steps = 0
  while (start < bytes.byteLength && steps < 4 && (bytes[start]! & 0xc0) === 0x80) {
    start += 1
    steps += 1
  }
  if (start >= bytes.byteLength) return EMPTY_BYTES
  return bytes.subarray(start)
}

function sliceStringTailSafe(str: string, maxUnits: number): string {
  if (str.length <= maxUnits) return str
  let start = str.length - maxUnits
  // Avoid starting on a trailing low surrogate (0xDC00..0xDFFF) of a UTF-16 surrogate pair.
  if (start < str.length) {
    const firstCode = str.charCodeAt(start)
    if (firstCode >= 0xdc00 && firstCode <= 0xdfff) {
      start += 1
    }
  }
  return start >= str.length ? '' : str.slice(start)
}

function sliceChunkTailSafe(chunk: TerminalWriteChunk, maxBytes: number): TerminalWriteChunk {
  return typeof chunk === 'string'
    ? sliceStringTailSafe(chunk, maxBytes)
    : sliceUtf8TailSafe(chunk, maxBytes)
}

function scheduleAnimationFrame(cb: () => void): { id: number; kind: 'raf' | 'timeout' } {
  if (typeof requestAnimationFrame === 'function') {
    return { id: requestAnimationFrame(cb), kind: 'raf' }
  }
  return { id: Number(setTimeout(cb, 16)), kind: 'timeout' }
}

function cancelScheduledFrame(handle: { id: number; kind: 'raf' | 'timeout' }): void {
  if (handle.kind === 'raf' && typeof cancelAnimationFrame === 'function') {
    cancelAnimationFrame(handle.id)
  } else {
    clearTimeout(handle.id)
  }
}

/**
 * Frame-budgeted terminal write queue with:
 * - Drag-freeze and hidden-tab delivery pausing (zero xterm.js parsing while hidden)
 * - xterm.js write-callback backpressure
 * - DEC Mode 2026 synchronized output (`\x1b[?2026h` ... `\x1b[?2026l`) atomic coalescing
 *   with byte-cap and timeout safety so unclosed blocks never stall the terminal
 * - Full-screen clear/redraw (`\x1b[2J`, `\x1b[3J`, `\x1bc`) and snapshot/replay burst
 *   flushing (up to 512KB/write) so TUI redraws paint instantaneously without slow scrolling
 */
export class TerminalWriteQueue {
  private readonly terminal: TerminalWritable
  private readonly container: Element | null
  private readonly maxBytesPerFrame: number
  private readonly burstBudgetBytes: number
  private readonly syncMaxBytes: number
  private readonly syncTimeoutMs: number
  private readonly maxQueuedBytes: number
  private readonly customIsFrozen?: () => boolean

  private queue: TerminalWriteChunk[] = []
  private head = 0
  private queuedBytes = 0
  private droppedByteCount = 0
  private pendingFrame: { id: number; kind: 'raf' | 'timeout' } | null = null
  private inFlight = false
  private generation = 0
  private disposed = false
  private hidden = false
  private inSyncBlock = false
  private syncHoldBytes = 0
  private syncMatchIdx = 0
  private clearMatchState = 0
  private burstFlushActive = false
  private syncTimer: ReturnType<typeof setTimeout> | null = null
  private drainCallbacks: Array<() => void> = []
  private unsubscribePhase: (() => void) | null = null

  constructor(terminal: TerminalWritable, options: TerminalWriteQueueOptions = {}) {
    this.terminal = terminal
    this.container = options.container ?? null
    const rawBudget = options.maxBytesPerFrame ?? DEFAULT_WRITE_BUDGET_BYTES
    this.maxBytesPerFrame = Number.isFinite(rawBudget) && rawBudget > 0 ? Math.floor(rawBudget) : DEFAULT_WRITE_BUDGET_BYTES
    const rawBurst = options.burstBudgetBytes ?? DEFAULT_BURST_BUDGET_BYTES
    const parsedBurst = Number.isFinite(rawBurst) && rawBurst > 0 ? Math.floor(rawBurst) : DEFAULT_BURST_BUDGET_BYTES
    this.burstBudgetBytes = Math.max(this.maxBytesPerFrame, parsedBurst)
    const rawSyncMax = options.syncMaxBytes ?? DEFAULT_SYNC_MAX_BYTES
    this.syncMaxBytes = Number.isFinite(rawSyncMax) && rawSyncMax > 0 ? Math.floor(rawSyncMax) : DEFAULT_SYNC_MAX_BYTES
    const rawSyncTimeout = options.syncTimeoutMs ?? DEFAULT_SYNC_TIMEOUT_MS
    this.syncTimeoutMs =
      Number.isFinite(rawSyncTimeout) && rawSyncTimeout > 0
        ? Math.floor(rawSyncTimeout)
        : DEFAULT_SYNC_TIMEOUT_MS
    const rawMaxQueued = options.maxQueuedBytes ?? DEFAULT_MAX_QUEUED_BYTES
    this.maxQueuedBytes =
      Number.isFinite(rawMaxQueued) && rawMaxQueued > 0
        ? Math.floor(rawMaxQueued)
        : DEFAULT_MAX_QUEUED_BYTES
    this.hidden = Boolean(options.initialHidden)
    this.customIsFrozen = options.isFrozen
    this.unsubscribePhase = subscribeLayoutPhase((phase) => {
      if (phase !== 'dragging') {
        this.resume()
      }
    })
  }

  get pendingBytes(): number {
    return this.queuedBytes
  }

  get droppedBytes(): number {
    return this.droppedByteCount
  }

  get pendingChunks(): number {
    return this.queue.length - this.head
  }

  get isWriting(): boolean {
    return this.inFlight
  }

  get isHidden(): boolean {
    return this.hidden
  }

  get isSyncBuffering(): boolean {
    return this.inSyncBlock
  }

  isFrozen(): boolean {
    if (this.hidden) return true
    if (this.customIsFrozen) return this.customIsFrozen()
    return isLayoutFrozen(this.container)
  }

  setHidden(hidden: boolean): void {
    const next = Boolean(hidden)
    if (this.hidden === next) return
    this.hidden = next
    if (next) {
      this.cancelPendingFrame()
      this.cancelSyncTimer()
      return
    }
    if (this.disposed) return
    if (this.inSyncBlock) {
      this.armSyncTimer()
      return
    }
    this.resume()
  }

  enqueue(chunk: TerminalWriteChunk): void {
    if (this.disposed) return
    const size = chunkByteLength(chunk)
    if (size <= 0) return

    const wasInSync = this.inSyncBlock
    const { completedSync, sawFullClear, enteredSync } = this.scanChunkControlSequences(chunk)

    this.queue.push(chunk)
    this.queuedBytes += size

    if (completedSync || sawFullClear) {
      this.burstFlushActive = true
    }

    if (this.queuedBytes > this.maxQueuedBytes) {
      this.evictToHighWater()
    }

    if (this.inSyncBlock) {
      if (this.syncHoldBytes >= this.syncMaxBytes) {
        this.inSyncBlock = false
        this.syncHoldBytes = 0
        this.burstFlushActive = true
        this.cancelSyncTimer()
      } else {
        this.cancelPendingFrame()
        this.armSyncTimer(!wasInSync || (completedSync && enteredSync))
        return
      }
    } else if (wasInSync || completedSync) {
      this.cancelSyncTimer()
    }

    if (!this.inFlight && !this.isFrozen()) {
      this.scheduleFlush()
    }
  }

  resume(): void {
    if (this.disposed) return
    if (this.pendingChunks > 0 && !this.inFlight && !this.inSyncBlock && !this.isFrozen()) {
      this.scheduleFlush()
    }
  }

  clear(): void {
    this.queue.length = 0
    this.head = 0
    this.queuedBytes = 0
    this.droppedByteCount = 0
    this.generation += 1
    this.inFlight = false
    this.inSyncBlock = false
    this.syncHoldBytes = 0
    this.syncMatchIdx = 0
    this.clearMatchState = 0
    this.burstFlushActive = false
    this.drainCallbacks.length = 0
    this.cancelPendingFrame()
    this.cancelSyncTimer()
  }

  reset(replayData?: TerminalWriteChunk, onSettled?: () => void): void {
    this.clear()
    if (this.disposed) return
    this.terminal.reset()
    if (replayData !== undefined && chunkByteLength(replayData) > 0) {
      if (onSettled) {
        this.drainCallbacks.push(onSettled)
      }
      this.burstFlushActive = true
      this.enqueue(replayData)
      // A replay/snapshot is self-contained; never stall waiting for a future DEC 2026 end marker.
      if (this.inSyncBlock) {
        this.inSyncBlock = false
        this.syncHoldBytes = 0
        this.cancelSyncTimer()
        if (!this.inFlight && !this.isFrozen()) {
          this.scheduleFlush()
        }
      }
    } else {
      onSettled?.()
    }
  }

  dispose(): void {
    this.disposed = true
    this.clear()
    this.unsubscribePhase?.()
    this.unsubscribePhase = null
  }

  private scanChunkControlSequences(chunk: TerminalWriteChunk): {
    completedSync: boolean
    sawFullClear: boolean
    enteredSync: boolean
  } {
    const isStr = typeof chunk === 'string'
    const len = isStr ? chunk.length : chunk.byteLength
    let completedSync = false
    let sawFullClear = false
    let enteredSync = false

    for (let i = 0; i < len; i += 1) {
      const b = isStr ? chunk.charCodeAt(i) : chunk[i]!

      if (this.inSyncBlock) {
        this.syncHoldBytes += 1
      }

      // 1) DEC Mode 2026 synchronized output: \x1b[?2026h (start) / \x1b[?2026l (end)
      if (this.syncMatchIdx === 7) {
        if (b === 0x68) {
          this.inSyncBlock = true
          this.syncHoldBytes = 0
          enteredSync = true
          this.syncMatchIdx = 0
        } else if (b === 0x6c) {
          if (this.inSyncBlock) {
            this.inSyncBlock = false
            this.syncHoldBytes = 0
            completedSync = true
          }
          this.syncMatchIdx = 0
        } else {
          this.syncMatchIdx = b === 0x1b ? 1 : 0
        }
      } else if (b === SYNC_PREFIX[this.syncMatchIdx]) {
        this.syncMatchIdx += 1
      } else {
        this.syncMatchIdx = b === 0x1b ? 1 : 0
      }

      // 2) Full-screen clear / RIS redraw markers: \x1b[2J, \x1b[3J, \x1bc
      if (this.clearMatchState === 0) {
        if (b === 0x1b) this.clearMatchState = 1
      } else if (this.clearMatchState === 1) {
        if (b === 0x63) {
          sawFullClear = true
          this.clearMatchState = 0
        } else if (b === 0x5b) {
          this.clearMatchState = 2
        } else {
          this.clearMatchState = b === 0x1b ? 1 : 0
        }
      } else if (this.clearMatchState === 2) {
        if (b === 0x32 || b === 0x33) {
          this.clearMatchState = 3
        } else {
          this.clearMatchState = b === 0x1b ? 1 : 0
        }
      } else {
        if (b === 0x4a) {
          sawFullClear = true
          this.clearMatchState = 0
        } else {
          this.clearMatchState = b === 0x1b ? 1 : 0
        }
      }
    }

    return { completedSync, sawFullClear, enteredSync }
  }

  private cancelSyncTimer(): void {
    if (this.syncTimer !== null) {
      clearTimeout(this.syncTimer)
      this.syncTimer = null
    }
  }

  private armSyncTimer(restart = false): void {
    if (this.disposed || this.hidden) return
    if (restart) {
      this.cancelSyncTimer()
    } else if (this.syncTimer !== null) {
      return
    }
    this.syncTimer = setTimeout(() => {
      this.syncTimer = null
      if (this.disposed || !this.inSyncBlock) return
      this.inSyncBlock = false
      this.syncHoldBytes = 0
      this.burstFlushActive = true
      if (!this.inFlight && !this.isFrozen() && this.pendingChunks > 0) {
        this.scheduleFlush()
      }
    }, this.syncTimeoutMs)
  }

  private evictToHighWater(): void {
    let evictedAny = false
    while (this.queuedBytes > this.maxQueuedBytes && this.head < this.queue.length) {
      evictedAny = true
      const first = this.queue[this.head]!
      const firstSize = chunkByteLength(first)
      const isLastRemainingChunk = this.head + 1 === this.queue.length

      if (!isLastRemainingChunk) {
        this.queue[this.head] = ''
        this.head += 1
        this.queuedBytes = Math.max(0, this.queuedBytes - firstSize)
        this.droppedByteCount += firstSize
        continue
      }

      const kept = sliceChunkTailSafe(first, this.maxQueuedBytes)
      const keptSize = chunkByteLength(kept)
      this.droppedByteCount += firstSize - keptSize
      if (keptSize > 0) {
        this.queue[this.head] = kept
        this.queuedBytes = keptSize
      } else {
        this.queue[this.head] = ''
        this.head += 1
        this.queuedBytes = 0
      }
      break
    }

    if (evictedAny && this.inSyncBlock) {
      this.inSyncBlock = false
      this.syncHoldBytes = 0
      this.syncMatchIdx = 0
      this.clearMatchState = 0
      this.cancelSyncTimer()
    }

    this.compactQueue()
  }

  private cancelPendingFrame(): void {
    if (this.pendingFrame !== null) {
      cancelScheduledFrame(this.pendingFrame)
      this.pendingFrame = null
    }
  }

  private scheduleFlush(): void {
    if (
      this.disposed ||
      this.pendingFrame !== null ||
      this.inFlight ||
      this.inSyncBlock ||
      this.pendingChunks === 0
    ) {
      return
    }
    this.pendingFrame = scheduleAnimationFrame(() => {
      this.pendingFrame = null
      this.flushOneSlice()
    })
  }

  private compactQueue(): void {
    if (this.head === this.queue.length) {
      this.queue.length = 0
      this.head = 0
      this.queuedBytes = 0
      return
    }
    if (this.head >= 64 && this.head * 2 >= this.queue.length) {
      this.queue = this.queue.slice(this.head)
      this.head = 0
    }
  }

  private dequeueSlice(): TerminalWriteChunk | null {
    if (this.head >= this.queue.length) return null
    const budget = this.burstFlushActive ? this.burstBudgetBytes : this.maxBytesPerFrame
    const first = this.queue[this.head]!
    let result: TerminalWriteChunk

    if (typeof first === 'string') {
      if (first.length > budget) {
        const [slice, rest] = sliceStringSafe(first, budget)
        this.queue[this.head] = rest
        this.queuedBytes = Math.max(0, this.queuedBytes - slice.length)
        result = slice
      } else {
        let total = first.length
        let count = 1
        while (this.head + count < this.queue.length) {
          const next = this.queue[this.head + count]!
          if (typeof next !== 'string') break
          if (total + next.length > budget) break
          total += next.length
          count += 1
        }

        if (count === 1) {
          this.head += 1
          this.queuedBytes = Math.max(0, this.queuedBytes - total)
          this.compactQueue()
          result = first
        } else {
          const parts = this.queue.slice(this.head, this.head + count) as string[]
          this.head += count
          this.queuedBytes = Math.max(0, this.queuedBytes - total)
          this.compactQueue()
          result = parts.join('')
        }
      }
    } else if (first.byteLength > budget) {
      const [slice, rest] = sliceUtf8Safe(first, budget)
      this.queue[this.head] = rest
      this.queuedBytes = Math.max(0, this.queuedBytes - slice.byteLength)
      result = slice
    } else {
      let total = first.byteLength
      let count = 1
      while (this.head + count < this.queue.length) {
        const next = this.queue[this.head + count]!
        if (typeof next === 'string') break
        if (total + next.byteLength > budget) break
        total += next.byteLength
        count += 1
      }

      if (count === 1) {
        this.head += 1
        this.queuedBytes = Math.max(0, this.queuedBytes - total)
        this.compactQueue()
        result = first
      } else {
        const merged = new Uint8Array(total)
        let offset = 0
        for (let i = 0; i < count; i += 1) {
          const item = this.queue[this.head + i] as Uint8Array
          merged.set(item, offset)
          offset += item.byteLength
        }
        this.head += count
        this.queuedBytes = Math.max(0, this.queuedBytes - total)
        this.compactQueue()
        result = merged
      }
    }

    if (this.pendingChunks === 0) {
      this.burstFlushActive = false
    }
    return result
  }

  private flushOneSlice(): void {
    if (this.disposed || this.inFlight || this.inSyncBlock || this.pendingChunks === 0) return
    if (this.isFrozen()) return

    const slice = this.dequeueSlice()
    if (!slice) return

    const gen = this.generation
    this.inFlight = true
    let done = false

    const onWritten = () => {
      if (done) return
      done = true
      if (this.disposed || gen !== this.generation) return
      this.inFlight = false
      if (this.pendingChunks === 0) {
        if (this.drainCallbacks.length > 0) {
          const callbacks = this.drainCallbacks.splice(0)
          for (const cb of callbacks) {
            cb()
          }
        }
        return
      }
      if (!this.inSyncBlock && !this.isFrozen()) {
        this.scheduleFlush()
      }
    }

    try {
      this.terminal.write(slice, onWritten)
    } catch {
      this.inFlight = false
      if (this.pendingChunks === 0 && this.drainCallbacks.length > 0) {
        const callbacks = this.drainCallbacks.splice(0)
        for (const cb of callbacks) {
          cb()
        }
      }
    }
  }
}
