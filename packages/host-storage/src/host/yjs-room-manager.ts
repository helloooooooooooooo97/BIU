import type { SqlDriverPort, SqlTx } from '@biu/host-runtime/ports'
import type { EditorDoc } from '@biu/type-file-system/editor-doc'
import * as Y from 'yjs'
import { writeEditorContentAsync } from './editor-content.ts'
import {
  deduplicateYDocBlockIds,
  reconcileEditorDocIntoYDoc,
  yDocToEditorDoc,
} from './yjs-doc-codec.ts'
import {
  registerYjsRoomManagerForDriverHandle,
  type DeferredExternalWriteReconcileResult,
  type ReconcileExternalWriteResult,
  type YjsRoom,
  type YjsRoomListener,
  type YjsRoomManagerRegistryHandle,
  type YjsRoomUpdateEvent,
} from './yjs-room-registry.ts'
import {
  appendYjsUpdateAsync,
  compactYjsDocAsync,
  hasYjsSnapshotAsync,
  loadYjsDocStateAsync,
  markYjsProjectedAsync,
  readYjsWatermarksAsync,
} from './yjs-storage.ts'

export type {
  ReconcileExternalWriteResult,
  YjsRoom,
  YjsRoomListener,
  YjsRoomUpdateEvent,
}

export type YjsRoomManagerOptions = {
  maxRooms?: number
  idleTtlMs?: number
  compactionThreshold?: number
  now?: () => number
}

export type ApplyYjsUpdateOptions = {
  skipPersist?: boolean
  /** When `skipPersist` is true (e.g. cross-pod `remote-bus`), still persist any follow-up `server-dedup` patch. */
  persistDedupOnly?: boolean
  skipDedup?: boolean
  transaction?: boolean
}

export type ApplyYjsUpdateResult = {
  docSeq: number
  headSeq: number
  broadcastUpdates: Uint8Array[]
  deduped: boolean
}

export type ProjectYjsRoomResult = {
  projected: boolean
  headSeq: number
  projectedSeq: number
  doc?: EditorDoc
}

type InternalRoomEntry = {
  room: YjsRoom
  driver: SqlDriverPort
  /** Set when another pod wrote intervening seqs to storage so `projectRoomAsync` projects authoritative DB state. */
  hasExternalGap: boolean
}

const DEFAULT_MAX_ROOMS = 256
const DEFAULT_IDLE_TTL_MS = 120_000
const DEFAULT_COMPACTION_THRESHOLD = 100

let nextDriverKeySeq = 0
const driverKeyIds = new WeakMap<SqlDriverPort, string>()

function getDriverKey(driver: SqlDriverPort): string {
  let key = driverKeyIds.get(driver)
  if (!key) {
    key = `drv#${++nextDriverKeySeq}`
    driverKeyIds.set(driver, key)
  }
  return key
}

function makeRoomKey(dbRawKey: string, collection: string, recordId: string): string {
  return `${dbRawKey}\0${collection}\0${recordId}`
}

function toUint8Array(raw: Uint8Array): Uint8Array {
  return Uint8Array.from(raw)
}

function notifyRoomListeners(room: YjsRoom, event: YjsRoomUpdateEvent): void {
  if (room.listeners.size === 0) return
  for (const listener of [...room.listeners]) {
    try {
      listener(event)
    } catch {
      /* isolate listener failures from storage and other subscribers */
    }
  }
}

export class YjsRoomManager implements YjsRoomManagerRegistryHandle {
  readonly maxRooms: number
  readonly idleTtlMs: number
  readonly compactionThreshold: number
  private readonly now: () => number
  private readonly rooms = new Map<string, InternalRoomEntry>()
  private readonly pendingAsyncOpens = new Map<string, Promise<YjsRoom>>()

  constructor(opts?: YjsRoomManagerOptions) {
    this.maxRooms = Math.max(1, Math.floor(opts?.maxRooms ?? DEFAULT_MAX_ROOMS))
    this.idleTtlMs = Math.max(0, Math.floor(opts?.idleTtlMs ?? DEFAULT_IDLE_TTL_MS))
    this.compactionThreshold = Math.max(
      1,
      Math.floor(opts?.compactionThreshold ?? DEFAULT_COMPACTION_THRESHOLD),
    )
    this.now = opts?.now ?? Date.now
  }

  get size(): number {
    return this.rooms.size
  }

  private touchEntry(entry: InternalRoomEntry): void {
    entry.room.lastAccessAt = this.now()
    this.rooms.delete(entry.room.key)
    this.rooms.set(entry.room.key, entry)
  }

  private lookupEntryAsync(
    driver: SqlDriverPort,
    collection: string,
    recordId: string,
  ): InternalRoomEntry | null {
    const key = makeRoomKey(getDriverKey(driver), collection, recordId)
    return this.rooms.get(key) ?? null
  }

  hasRoomAsync(driver: SqlDriverPort, collection: string, recordId: string): boolean {
    return this.lookupEntryAsync(driver, collection, recordId) !== null
  }

  getRoomAsync(driver: SqlDriverPort, collection: string, recordId: string): YjsRoom | null {
    return this.lookupEntryAsync(driver, collection, recordId)?.room ?? null
  }

  private async projectRoomInTxAsync(
    tx: SqlTx,
    entry: InternalRoomEntry,
  ): Promise<ProjectYjsRoomResult> {
    const { room } = entry
    const wm = await readYjsWatermarksAsync(tx, room.collection, room.recordId)
    if (!wm || wm.projectedSeq >= wm.headSeq) {
      if (wm) {
        room.headSeq = Math.max(room.headSeq, wm.headSeq)
        room.compactedSeq = Math.max(room.compactedSeq, wm.compactedSeq)
        room.projectedSeq = Math.max(room.projectedSeq, wm.projectedSeq)
      }
      return {
        projected: false,
        headSeq: room.headSeq,
        projectedSeq: room.projectedSeq,
      }
    }
    const targetSeq = wm.headSeq
    if (wm.headSeq > room.headSeq) {
      entry.hasExternalGap = true
    }
    let doc: EditorDoc
    if (entry.hasExternalGap) {
      const loaded = await loadYjsDocStateAsync(tx, room.collection, room.recordId, {
        autoGenesis: false,
      })
      try {
        doc = yDocToEditorDoc(loaded.ydoc)
      } finally {
        loaded.ydoc.destroy()
      }
    } else {
      doc = yDocToEditorDoc(room.ydoc)
    }
    await writeEditorContentAsync(tx, room.collection, room.recordId, '', {
      doc,
      skipYjsSync: true,
      skipMerge: true,
      transaction: false,
    })
    await markYjsProjectedAsync(tx, room.collection, room.recordId, targetSeq)
    room.headSeq = Math.max(room.headSeq, targetSeq)
    room.compactedSeq = Math.max(room.compactedSeq, wm.compactedSeq)
    room.projectedSeq = Math.max(room.projectedSeq, targetSeq)
    return {
      projected: true,
      headSeq: room.headSeq,
      projectedSeq: room.projectedSeq,
      doc,
    }
  }

  private async flushAndDestroyEntryAsync(
    entry: InternalRoomEntry,
    driverOverride?: SqlDriverPort,
    opts?: { skipFlush?: boolean },
  ): Promise<void> {
    const { room } = entry
    this.rooms.delete(room.key)
    room.listeners.clear()
    try {
      if (!opts?.skipFlush) {
        const targetDriver = driverOverride ?? entry.driver
        if (targetDriver) {
          try {
            if (await hasYjsSnapshotAsync(targetDriver, room.collection, room.recordId)) {
              if (room.headSeq > room.projectedSeq) {
                await targetDriver.transaction((tx) => this.projectRoomInTxAsync(tx, entry))
              }
              if (room.headSeq - room.compactedSeq > 0) {
                const cmp = await compactYjsDocAsync(
                  targetDriver,
                  room.collection,
                  room.recordId,
                  { minUpdates: 1 },
                )
                if (cmp.compacted) {
                  room.compactedSeq = cmp.compactedSeq
                }
              }
            }
          } catch {
            /* driver may already be closed during teardown */
          }
        }
      }
    } finally {
      room.ydoc.destroy()
    }
  }

  private async evictOldestIdleIfFullAsync(): Promise<void> {
    if (this.rooms.size < this.maxRooms) return
    for (const entry of this.rooms.values()) {
      if (entry.room.listeners.size === 0) {
        await this.flushAndDestroyEntryAsync(entry)
        return
      }
    }
  }

  async openRoomAsync(
    driver: SqlDriverPort,
    collection: string,
    recordId: string,
  ): Promise<YjsRoom> {
    const dbRawKey = getDriverKey(driver)
    const key = makeRoomKey(dbRawKey, collection, recordId)
    const existing = this.rooms.get(key)
    if (existing) {
      this.touchEntry(existing)
      return existing.room
    }

    const inflight = this.pendingAsyncOpens.get(key)
    if (inflight) {
      return inflight
    }

    const openPromise = (async (): Promise<YjsRoom> => {
      await this.evictOldestIdleIfFullAsync()
      const loaded = await loadYjsDocStateAsync(driver, collection, recordId, { autoGenesis: true })
      const room: YjsRoom = {
        key,
        dbRawKey,
        collection,
        recordId,
        ydoc: loaded.ydoc,
        headSeq: loaded.headSeq,
        compactedSeq: loaded.compactedSeq,
        projectedSeq: loaded.projectedSeq,
        lastAccessAt: this.now(),
        listeners: new Set(),
      }
      const entry: InternalRoomEntry = {
        room,
        driver,
        hasExternalGap: false,
      }
      this.rooms.set(key, entry)
      return room
    })()

    this.pendingAsyncOpens.set(key, openPromise)
    try {
      return await openPromise
    } finally {
      this.pendingAsyncOpens.delete(key)
    }
  }

  async subscribeAsync(
    driver: SqlDriverPort,
    collection: string,
    recordId: string,
    listener: YjsRoomListener,
  ): Promise<() => void> {
    const room = await this.openRoomAsync(driver, collection, recordId)
    room.listeners.add(listener)
    return () => {
      room.listeners.delete(listener)
    }
  }

  async applyUpdateAsync(
    driver: SqlDriverPort,
    collection: string,
    recordId: string,
    updateBlob: Uint8Array,
    origin: string,
    opts?: ApplyYjsUpdateOptions,
  ): Promise<ApplyYjsUpdateResult> {
    const room = await this.openRoomAsync(driver, collection, recordId)
    const blob = toUint8Array(updateBlob)
    if (blob.byteLength === 0) {
      return {
        docSeq: room.headSeq,
        headSeq: room.headSeq,
        broadcastUpdates: [],
        deduped: false,
      }
    }

    const broadcastUpdates: Uint8Array[] = [blob]
    let deduped = false
    let dedupUpdate: Uint8Array | null = null

    const applyInMemory = () => {
      Y.applyUpdate(room.ydoc, blob, origin)
      if (!opts?.skipDedup) {
        const dedup = deduplicateYDocBlockIds(room.ydoc, 'server-dedup')
        if (dedup.changed && dedup.update && dedup.update.byteLength > 0) {
          deduped = true
          dedupUpdate = dedup.update
          broadcastUpdates.push(dedup.update)
        }
      }
    }

    let docSeq = room.headSeq
    const shouldPersistIncoming = !opts?.skipPersist
    if (!shouldPersistIncoming) {
      applyInMemory()
    }
    const shouldPersistDedup = () =>
      Boolean(dedupUpdate && (shouldPersistIncoming || opts?.persistDedupOnly))

    if (shouldPersistIncoming || shouldPersistDedup()) {
      const entry = this.lookupEntryAsync(driver, collection, recordId)
      try {
        const persistInConn = async (conn: SqlDriverPort | SqlTx) => {
          if (shouldPersistIncoming) {
            // Mutate room.ydoc inside the DB transaction so concurrent external writes
            // (e.g. mutateEditorBlockAsync / writeEditorContentAsync) never observe a half-applied
            // in-memory Y.Doc between reading baseDoc and reconciling back into room.ydoc.
            applyInMemory()
            const prevHeadSeq = room.headSeq
            const persisted = await appendYjsUpdateAsync(conn, collection, recordId, blob, origin, {
              transaction: false,
            })
            if (entry && persisted.docSeq > prevHeadSeq + 1) {
              entry.hasExternalGap = true
            }
            docSeq = persisted.docSeq
            room.headSeq = persisted.headSeq
            room.compactedSeq = persisted.compactedSeq
            room.projectedSeq = persisted.projectedSeq
          }

          if (shouldPersistDedup() && dedupUpdate) {
            const prevHeadSeq = room.headSeq
            const dedupPersisted = await appendYjsUpdateAsync(
              conn,
              collection,
              recordId,
              dedupUpdate,
              'server-dedup',
              { transaction: false },
            )
            if (entry && dedupPersisted.docSeq > prevHeadSeq + 1) {
              entry.hasExternalGap = true
            }
            docSeq = dedupPersisted.docSeq
            room.headSeq = dedupPersisted.headSeq
            room.compactedSeq = dedupPersisted.compactedSeq
            room.projectedSeq = dedupPersisted.projectedSeq
          }

          if (room.headSeq - room.compactedSeq >= this.compactionThreshold) {
            const cmp = await compactYjsDocAsync(conn, collection, recordId, {
              minUpdates: 1,
              transaction: false,
            })
            if (cmp.compacted) {
              room.compactedSeq = cmp.compactedSeq
            }
          }
        }

        if (opts?.transaction !== false) {
          await driver.transaction(persistInConn)
        } else {
          await persistInConn(driver)
        }
      } catch (error) {
        await this.evictRoomAsync(driver, collection, recordId, { skipFlush: true })
        throw error
      }
    }

    room.lastAccessAt = this.now()

    notifyRoomListeners(room, {
      collection,
      recordId,
      updates: broadcastUpdates,
      origin,
      docSeq,
      headSeq: room.headSeq,
      deduped,
    })

    return {
      docSeq,
      headSeq: room.headSeq,
      broadcastUpdates,
      deduped,
    }
  }

  async projectRoomAsync(
    driver: SqlDriverPort,
    collection: string,
    recordId: string,
    opts?: { transaction?: boolean },
  ): Promise<ProjectYjsRoomResult> {
    const room = await this.openRoomAsync(driver, collection, recordId)
    const entry = this.lookupEntryAsync(driver, collection, recordId)!
    const wm = await readYjsWatermarksAsync(driver, collection, recordId)
    if (!wm || wm.headSeq <= wm.projectedSeq) {
      if (wm) {
        room.headSeq = Math.max(room.headSeq, wm.headSeq)
        room.compactedSeq = Math.max(room.compactedSeq, wm.compactedSeq)
        room.projectedSeq = Math.max(room.projectedSeq, wm.projectedSeq)
      }
      return {
        projected: false,
        headSeq: room.headSeq,
        projectedSeq: room.projectedSeq,
      }
    }
    if (opts?.transaction !== false) {
      return driver.transaction((tx) => this.projectRoomInTxAsync(tx, entry))
    }
    return this.projectRoomInTxAsync(driver as unknown as SqlTx, entry)
  }

  async getEncodedStateAsync(
    driver: SqlDriverPort,
    collection: string,
    recordId: string,
  ): Promise<{ state: Uint8Array; stateVector: Uint8Array; headSeq: number }> {
    const room = await this.openRoomAsync(driver, collection, recordId)
    return {
      state: Y.encodeStateAsUpdate(room.ydoc),
      stateVector: Y.encodeStateVector(room.ydoc),
      headSeq: room.headSeq,
    }
  }

  async encodeDiffAsync(
    driver: SqlDriverPort,
    collection: string,
    recordId: string,
    remoteStateVector: Uint8Array,
  ): Promise<Uint8Array> {
    const room = await this.openRoomAsync(driver, collection, recordId)
    return Y.encodeStateAsUpdate(room.ydoc, remoteStateVector)
  }

  private async reconcileRoomInTxAsync(
    tx: SqlTx,
    room: YjsRoom,
    nextDoc: EditorDoc,
    origin: string,
  ): Promise<{
    result: ReconcileExternalWriteResult
    event: YjsRoomUpdateEvent | null
  }> {
    const mut = reconcileEditorDocIntoYDoc(room.ydoc, nextDoc, origin)
    if (mut.changed && mut.update && mut.update.byteLength > 0) {
      const persisted = await appendYjsUpdateAsync(tx, room.collection, room.recordId, mut.update, origin, {
        transaction: false,
      })
      await markYjsProjectedAsync(tx, room.collection, room.recordId, persisted.headSeq)
      room.headSeq = persisted.headSeq
      room.compactedSeq = persisted.compactedSeq
      room.projectedSeq = Math.max(room.projectedSeq, persisted.headSeq)

      if (room.headSeq - room.compactedSeq >= this.compactionThreshold) {
        const cmp = await compactYjsDocAsync(tx, room.collection, room.recordId, {
          minUpdates: 1,
          transaction: false,
        })
        if (cmp.compacted) {
          room.compactedSeq = cmp.compactedSeq
        }
      }

      const event: YjsRoomUpdateEvent = {
        collection: room.collection,
        recordId: room.recordId,
        updates: [mut.update],
        origin,
        docSeq: persisted.docSeq,
        headSeq: room.headSeq,
        deduped: false,
      }
      return {
        result: {
          changed: true,
          docSeq: persisted.docSeq,
          headSeq: room.headSeq,
          projectedSeq: room.projectedSeq,
          update: mut.update,
          broadcastUpdates: [mut.update],
        },
        event,
      }
    }

    if (room.headSeq > room.projectedSeq) {
      await markYjsProjectedAsync(tx, room.collection, room.recordId, room.headSeq)
      room.projectedSeq = room.headSeq
    }

    return {
      result: {
        changed: false,
        docSeq: room.headSeq,
        headSeq: room.headSeq,
        projectedSeq: room.projectedSeq,
        update: null,
        broadcastUpdates: [],
      },
      event: null,
    }
  }

  async reconcileActiveRoomFromExternalWriteInTxAsync(
    driver: SqlDriverPort,
    tx: SqlTx,
    collection: string,
    recordId: string,
    nextDoc: EditorDoc,
    origin: string,
  ): Promise<DeferredExternalWriteReconcileResult | null> {
    const entry = this.lookupEntryAsync(driver, collection, recordId)
    if (!entry) return null
    this.touchEntry(entry)
    let out: { result: ReconcileExternalWriteResult; event: YjsRoomUpdateEvent | null }
    try {
      out = await this.reconcileRoomInTxAsync(tx, entry.room, nextDoc, origin)
    } catch (error) {
      await this.evictRoomAsync(driver, collection, recordId, { skipFlush: true })
      throw error
    }
    return {
      ...out.result,
      mutatedRoom: out.result.changed,
      notify: () => {
        if (out.event) notifyRoomListeners(entry.room, out.event)
      },
    }
  }

  async evictRoomAsync(
    driver: SqlDriverPort,
    collection: string,
    recordId: string,
    opts?: { skipFlush?: boolean },
  ): Promise<boolean> {
    const entry = this.lookupEntryAsync(driver, collection, recordId)
    if (!entry) return false
    await this.flushAndDestroyEntryAsync(entry, driver, opts)
    return true
  }

  async evictIdleAsync(now?: number): Promise<number> {
    const cutoff = (now ?? this.now()) - this.idleTtlMs
    const candidates: InternalRoomEntry[] = []
    for (const entry of this.rooms.values()) {
      if (entry.room.listeners.size === 0 && entry.room.lastAccessAt <= cutoff) {
        candidates.push(entry)
      }
    }
    for (const entry of candidates) {
      await this.flushAndDestroyEntryAsync(entry)
    }
    return candidates.length
  }

  async disposeAsync(): Promise<void> {
    const all = [...this.rooms.values()]
    for (const entry of all) {
      await this.flushAndDestroyEntryAsync(entry)
    }
    this.rooms.clear()
  }
}

export function registerYjsRoomManagerForDriver(
  driver: SqlDriverPort,
  manager: YjsRoomManager | null,
): void {
  registerYjsRoomManagerForDriverHandle(driver, manager)
}
