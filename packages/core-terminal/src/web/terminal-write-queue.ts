export type LayoutPhase = 'idle' | 'dragging' | 'settled'

export const LAYOUT_PHASE_EVENT = 'biu:layout-phase'
export const SPLIT_RESIZE_END_EVENT = 'biu:split-resize-end'
export const RESIZING_LAYOUT_SELECTOR = '.is-resizing, .is-split-resizing, .is-window-resizing'
export const DEFAULT_WRITE_BUDGET_BYTES = 64 * 1024

export type TerminalWriteChunk = string | Uint8Array

export interface TerminalWritable {
  write(data: string | Uint8Array, callback?: () => void): void
  reset(): void
}

export interface TerminalWriteQueueOptions {
  container?: Element | null
  maxBytesPerFrame?: number
  isFrozen?: () => boolean
}

type LayoutPhaseListener = (phase: LayoutPhase) => void

let currentLayoutPhase: LayoutPhase = 'idle'
let layoutWindowListenersAttached = false
const layoutPhaseListeners = new Set<LayoutPhaseListener>()

function handleLayoutPhaseEvent(event: Event): void {
  const detail = (event as CustomEvent<{ phase?: unknown }>).detail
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
  window.addEventListener(LAYOUT_PHASE_EVENT, handleLayoutPhaseEvent)
  window.addEventListener(SPLIT_RESIZE_END_EVENT, handleSplitResizeEndEvent)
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
 * Frame-budgeted terminal write queue with drag-freeze pausing and xterm.js write-callback backpressure.
 * Buffers incoming string or Uint8Array chunks while layout is frozen and flushes <= 64KB slices
 * per animation frame once layout settles.
 */
export class TerminalWriteQueue {
  private readonly terminal: TerminalWritable
  private readonly container: Element | null
  private readonly maxBytesPerFrame: number
  private readonly customIsFrozen?: () => boolean

  private queue: TerminalWriteChunk[] = []
  private head = 0
  private queuedBytes = 0
  private pendingFrame: { id: number; kind: 'raf' | 'timeout' } | null = null
  private inFlight = false
  private generation = 0
  private disposed = false
  private unsubscribePhase: (() => void) | null = null

  constructor(terminal: TerminalWritable, options: TerminalWriteQueueOptions = {}) {
    this.terminal = terminal
    this.container = options.container ?? null
    const rawBudget = options.maxBytesPerFrame ?? DEFAULT_WRITE_BUDGET_BYTES
    this.maxBytesPerFrame = Number.isFinite(rawBudget) && rawBudget > 0 ? Math.floor(rawBudget) : DEFAULT_WRITE_BUDGET_BYTES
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

  get pendingChunks(): number {
    return this.queue.length - this.head
  }

  get isWriting(): boolean {
    return this.inFlight
  }

  isFrozen(): boolean {
    if (this.customIsFrozen) return this.customIsFrozen()
    return isLayoutFrozen(this.container)
  }

  enqueue(chunk: TerminalWriteChunk): void {
    if (this.disposed) return
    const size = chunkByteLength(chunk)
    if (size <= 0) return
    this.queue.push(chunk)
    this.queuedBytes += size
    if (!this.inFlight && !this.isFrozen()) {
      this.scheduleFlush()
    }
  }

  resume(): void {
    if (this.disposed) return
    if (this.pendingChunks > 0 && !this.inFlight && !this.isFrozen()) {
      this.scheduleFlush()
    }
  }

  clear(): void {
    this.queue.length = 0
    this.head = 0
    this.queuedBytes = 0
    this.generation += 1
    this.inFlight = false
    this.cancelPendingFrame()
  }

  reset(replayData?: TerminalWriteChunk): void {
    this.clear()
    if (this.disposed) return
    this.terminal.reset()
    if (replayData !== undefined) {
      this.enqueue(replayData)
    }
  }

  dispose(): void {
    this.disposed = true
    this.clear()
    this.unsubscribePhase?.()
    this.unsubscribePhase = null
  }

  private cancelPendingFrame(): void {
    if (this.pendingFrame !== null) {
      cancelScheduledFrame(this.pendingFrame)
      this.pendingFrame = null
    }
  }

  private scheduleFlush(): void {
    if (this.disposed || this.pendingFrame !== null || this.inFlight || this.pendingChunks === 0) return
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
    const budget = this.maxBytesPerFrame
    const first = this.queue[this.head]!

    if (typeof first === 'string') {
      if (first.length > budget) {
        const [slice, rest] = sliceStringSafe(first, budget)
        this.queue[this.head] = rest
        this.queuedBytes = Math.max(0, this.queuedBytes - slice.length)
        return slice
      }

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
        return first
      }

      const parts = this.queue.slice(this.head, this.head + count) as string[]
      this.head += count
      this.queuedBytes = Math.max(0, this.queuedBytes - total)
      this.compactQueue()
      return parts.join('')
    }

    // Uint8Array path
    if (first.byteLength > budget) {
      const [slice, rest] = sliceUtf8Safe(first, budget)
      this.queue[this.head] = rest
      this.queuedBytes = Math.max(0, this.queuedBytes - slice.byteLength)
      return slice
    }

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
      return first
    }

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
    return merged
  }

  private flushOneSlice(): void {
    if (this.disposed || this.inFlight || this.pendingChunks === 0) return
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
      if (this.pendingChunks > 0 && !this.isFrozen()) {
        this.scheduleFlush()
      }
    }

    try {
      this.terminal.write(slice, onWritten)
    } catch {
      this.inFlight = false
    }
  }
}
