import { LRUCache } from 'lru-cache'
import {
  GLOBAL_RING_KEY,
  WS_SEQ_MAX_WORKSPACES,
  WS_SEQ_RING_CAPACITY,
  WS_SEQ_RING_MAX_BYTES,
  type WsRingFrame,
} from './types.ts'

export class WorkspaceSeqRing {
  seq = 0
  private readonly buffer: Array<WsRingFrame | undefined>
  private head = 0
  private count = 0
  private totalBytes = 0

  constructor(
    private readonly capacity: number = WS_SEQ_RING_CAPACITY,
    private readonly maxBytes: number = WS_SEQ_RING_MAX_BYTES,
  ) {
    this.buffer = new Array(Math.max(1, capacity))
  }

  private evictOldest(): void {
    if (this.count <= 0) return
    const evicted = this.buffer[this.head]
    if (evicted) {
      this.totalBytes = Math.max(0, this.totalBytes - evicted.approxBytes)
    }
    this.buffer[this.head] = undefined
    this.head = (this.head + 1) % this.capacity
    this.count -= 1
  }

  push(frame: Omit<WsRingFrame, 'seq' | 'approxBytes'>): WsRingFrame {
    const seq = ++this.seq
    const approxBytes = frame.serialized ? frame.serialized.length * 2 : 256
    const full: WsRingFrame = { ...frame, seq, approxBytes }
    if (this.count >= this.capacity) {
      this.evictOldest()
    }
    this.buffer[(this.head + this.count) % this.capacity] = full
    this.count += 1
    this.totalBytes += approxBytes
    while (this.count > 1 && this.totalBytes > this.maxBytes) {
      this.evictOldest()
    }
    return full
  }

  noteSerialized(frame: WsRingFrame, serialized: string): void {
    const nextBytes = Math.max(256, serialized.length * 2)
    const delta = nextBytes - frame.approxBytes
    frame.serialized = serialized
    // Free raw payload object graph once JSON string is materialized (replay filter only reads scalar metadata).
    frame.payload = undefined
    frame.approxBytes = nextBytes
    if (delta !== 0) {
      this.totalBytes = Math.max(0, this.totalBytes + delta)
      while (this.count > 1 && this.totalBytes > this.maxBytes) {
        this.evictOldest()
      }
    }
  }

  get oldestSeq(): number {
    if (this.count === 0) return 0
    return this.buffer[this.head]?.seq ?? 0
  }

  get size(): number {
    return this.count
  }

  get bytes(): number {
    return this.totalBytes
  }

  collectAfter(
    afterSeq: number,
  ): { reset: false; frames: WsRingFrame[] } | { reset: true; reason: 'server-restarted' | 'seq-evicted' } {
    if (afterSeq > this.seq) {
      return { reset: true, reason: 'server-restarted' }
    }
    if (afterSeq === this.seq) {
      return { reset: false, frames: [] }
    }
    const oldest = this.oldestSeq
    if (oldest === 0 || afterSeq < oldest - 1) {
      return { reset: true, reason: 'seq-evicted' }
    }
    const frames: WsRingFrame[] = []
    for (let i = 0; i < this.count; i += 1) {
      const item = this.buffer[(this.head + i) % this.capacity]
      if (item && item.seq > afterSeq) {
        frames.push(item)
      }
    }
    return { reset: false, frames }
  }
}

export class SeqRingStore {
  private readonly seqRingCapacity: number
  private readonly seqRings = new LRUCache<string, WorkspaceSeqRing>({ max: WS_SEQ_MAX_WORKSPACES })

  constructor(seqRingCapacity?: number) {
    this.seqRingCapacity = Math.max(1, seqRingCapacity ?? WS_SEQ_RING_CAPACITY)
  }

  get(workspaceId: string): WorkspaceSeqRing | undefined {
    const key = workspaceId || GLOBAL_RING_KEY
    return this.seqRings.get(key)
  }

  getOrCreate(workspaceId: string): WorkspaceSeqRing {
    const key = workspaceId || GLOBAL_RING_KEY
    let ring = this.seqRings.get(key)
    if (!ring) {
      ring = new WorkspaceSeqRing(this.seqRingCapacity)
      this.seqRings.set(key, ring)
    }
    return ring
  }

  getWorkspaceSeq(workspaceId = ''): number {
    const key = workspaceId || GLOBAL_RING_KEY
    return this.seqRings.get(key)?.seq ?? 0
  }

  getStats(): { workspaces: number; maxWorkspaces: number; capacityPerWorkspace: number } {
    return {
      workspaces: this.seqRings.size,
      maxWorkspaces: WS_SEQ_MAX_WORKSPACES,
      capacityPerWorkspace: this.seqRingCapacity,
    }
  }

  getCacheStats(): { size: number; maxSize: number; bytes: number } {
    let bytes = 0
    for (const ring of this.seqRings.values()) {
      bytes += ring.bytes
    }
    return {
      size: this.seqRings.size,
      maxSize: WS_SEQ_MAX_WORKSPACES,
      bytes,
    }
  }

  getTotalFrameCount(): number {
    let seqRingFrames = 0
    for (const ring of this.seqRings.values()) {
      seqRingFrames += ring.size
    }
    return seqRingFrames
  }
}
