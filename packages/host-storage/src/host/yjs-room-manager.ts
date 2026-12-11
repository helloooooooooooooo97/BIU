type DatabaseSync = import('node:sqlite').DatabaseSync

import type { EditorDoc } from '@biu/type-file-system/editor-doc'
import * as Y from 'yjs'
import { writeEditorContent } from './editor-content.ts'
import { unwrapSqliteHandle } from './sqlite-pool.ts'
import {
  deduplicateYDocBlockIds,
  reconcileEditorDocIntoYDoc,
  yDocToEditorDoc,
} from './yjs-doc-codec.ts'
import {
  getYjsRoomManagerHandle,
  registerYjsRoomManagerHandle,
  type DeferredExternalWriteReconcileResult,
  type ReconcileExternalWriteResult,
  type YjsRoom,
  type YjsRoomListener,
  type YjsRoomManagerRegistryHandle,
  type YjsRoomUpdateEvent,
} from './yjs-room-registry.ts'
import {
  appendYjsUpdate,
  compactYjsDoc,
  hasEditorYjsTables,
  hasYjsSnapshot,
  loadYjsDocState,
  markYjsProjected,
  readYjsWatermarks,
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
  rawDb: DatabaseSync
  /** Set when another pod wrote intervening seqs to SQLite so `projectRoom` projects authoritative SQLite state. */
  hasExternalGap: boolean
}

const DEFAULT_MAX_ROOMS = 256
const DEFAULT_IDLE_TTL_MS = 120_000
const DEFAULT_COMPACTION_THRESHOLD = 100

let nextDbRawSeq = 0
const dbRawKeyIds = new WeakMap<DatabaseSync, string>()

function getDbRawKey(db: DatabaseSync): string {
  const raw = unwrapSqliteHandle(db)
  let key = dbRawKeyIds.get(raw)
  if (!key) {
    key = `db#${++nextDbRawSeq}`
    dbRawKeyIds.set(raw, key)
  }
  return key
}

function makeRoomKey(dbRawKey: string, collection: string, recordId: string): string {
  return `${dbRawKey}\0${collection}\0${recordId}`
}

function isSqliteOpen(db: DatabaseSync): boolean {
  try {
    return (db as unknown as { isOpen?: boolean }).isOpen !== false
  } catch {
    return false
  }
}

let roomTxSavepointSeq = 0

function isRawDbInTransaction(db: DatabaseSync): boolean {
  const raw = unwrapSqliteHandle(db)
  try {
    return Boolean((raw as unknown as { isTransaction?: boolean }).isTransaction)
  } catch {
    return false
  }
}

function runRoomSyncTx<T>(db: DatabaseSync, transaction: boolean | undefined, run: () => T): T {
  if (transaction === false) return run()
  if (isRawDbInTransaction(db)) {
    const sp = `biu_yrm_${++roomTxSavepointSeq}`
    db.exec(`SAVEPOINT ${sp}`)
    try {
      const res = run()
      db.exec(`RELEASE SAVEPOINT ${sp}`)
      return res
    } catch (error) {
      try {
        db.exec(`ROLLBACK TO SAVEPOINT ${sp}`)
        db.exec(`RELEASE SAVEPOINT ${sp}`)
      } catch {
        /* ignore */
      }
      throw error
    }
  }
  db.exec('BEGIN IMMEDIATE')
  try {
    const res = run()
    db.exec('COMMIT')
    return res
  } catch (error) {
    try {
      db.exec('ROLLBACK')
    } catch {
      /* ignore */
    }
    throw error
  }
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

  private lookupEntry(
    db: DatabaseSync,
    collection: string,
    recordId: string,
  ): InternalRoomEntry | null {
    const key = makeRoomKey(getDbRawKey(db), collection, recordId)
    return this.rooms.get(key) ?? null
  }

  private touchEntry(entry: InternalRoomEntry): void {
    entry.room.lastAccessAt = this.now()
    this.rooms.delete(entry.room.key)
    this.rooms.set(entry.room.key, entry)
  }

  hasRoom(db: DatabaseSync, collection: string, recordId: string): boolean {
    return this.lookupEntry(db, collection, recordId) !== null
  }

  getRoom(db: DatabaseSync, collection: string, recordId: string): YjsRoom | null {
    return this.lookupEntry(db, collection, recordId)?.room ?? null
  }

  private projectRoomInTx(db: DatabaseSync, entry: InternalRoomEntry): ProjectYjsRoomResult {
    const { room } = entry
    const wm = readYjsWatermarks(db, room.collection, room.recordId)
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
      const loaded = loadYjsDocState(db, room.collection, room.recordId, { autoGenesis: false })
      try {
        doc = yDocToEditorDoc(loaded.ydoc)
      } finally {
        loaded.ydoc.destroy()
      }
    } else {
      doc = yDocToEditorDoc(room.ydoc)
    }
    writeEditorContent(db, room.collection, room.recordId, '', {
      doc,
      skipYjsSync: true,
      skipMerge: true,
      transaction: false,
    })
    markYjsProjected(db, room.collection, room.recordId, targetSeq)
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

  private flushAndDestroyEntry(
    entry: InternalRoomEntry,
    dbOverride?: DatabaseSync,
    opts?: { skipFlush?: boolean },
  ): void {
    const { room } = entry
    this.rooms.delete(room.key)
    room.listeners.clear()
    try {
      if (!opts?.skipFlush) {
        const targetDb = dbOverride ?? entry.rawDb
        if (
          isSqliteOpen(targetDb) &&
          hasEditorYjsTables(targetDb) &&
          hasYjsSnapshot(targetDb, room.collection, room.recordId)
        ) {
          if (room.headSeq > room.projectedSeq) {
            runRoomSyncTx(targetDb, true, () => {
              this.projectRoomInTx(targetDb, entry)
            })
          }
          if (room.headSeq - room.compactedSeq > 0) {
            const cmp = compactYjsDoc(targetDb, room.collection, room.recordId, { minUpdates: 1 })
            if (cmp.compacted) {
              room.compactedSeq = cmp.compactedSeq
            }
          }
        }
      }
    } finally {
      room.ydoc.destroy()
    }
  }

  private evictOldestIdleIfFull(): void {
    if (this.rooms.size < this.maxRooms) return
    for (const entry of this.rooms.values()) {
      if (entry.room.listeners.size === 0) {
        this.flushAndDestroyEntry(entry)
        return
      }
    }
  }

  openRoom(db: DatabaseSync, collection: string, recordId: string): YjsRoom {
    const dbRawKey = getDbRawKey(db)
    const key = makeRoomKey(dbRawKey, collection, recordId)
    const existing = this.rooms.get(key)
    if (existing) {
      this.touchEntry(existing)
      return existing.room
    }

    this.evictOldestIdleIfFull()

    const loaded = loadYjsDocState(db, collection, recordId, { autoGenesis: true })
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
      rawDb: unwrapSqliteHandle(db),
      hasExternalGap: false,
    }
    this.rooms.set(key, entry)
    return room
  }

  subscribe(
    db: DatabaseSync,
    collection: string,
    recordId: string,
    listener: YjsRoomListener,
  ): () => void {
    const room = this.openRoom(db, collection, recordId)
    room.listeners.add(listener)
    return () => {
      room.listeners.delete(listener)
    }
  }

  applyUpdate(
    db: DatabaseSync,
    collection: string,
    recordId: string,
    updateBlob: Uint8Array,
    origin: string,
    opts?: ApplyYjsUpdateOptions,
  ): ApplyYjsUpdateResult {
    const room = this.openRoom(db, collection, recordId)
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

    Y.applyUpdate(room.ydoc, blob, origin)

    if (!opts?.skipDedup) {
      const dedup = deduplicateYDocBlockIds(room.ydoc, 'server-dedup')
      if (dedup.changed && dedup.update && dedup.update.byteLength > 0) {
        deduped = true
        dedupUpdate = dedup.update
        broadcastUpdates.push(dedup.update)
      }
    }

    let docSeq = room.headSeq
    const shouldPersistIncoming = !opts?.skipPersist
    const shouldPersistDedup = Boolean(dedupUpdate && (shouldPersistIncoming || opts?.persistDedupOnly))
    if (shouldPersistIncoming || shouldPersistDedup) {
      const entry = this.lookupEntry(db, collection, recordId)
      try {
        runRoomSyncTx(db, opts?.transaction, () => {
          if (shouldPersistIncoming) {
            const prevHeadSeq = room.headSeq
            const persisted = appendYjsUpdate(db, collection, recordId, blob, origin, {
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

          if (shouldPersistDedup && dedupUpdate) {
            const prevHeadSeq = room.headSeq
            const dedupPersisted = appendYjsUpdate(
              db,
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
            const cmp = compactYjsDoc(db, collection, recordId, {
              minUpdates: 1,
              transaction: false,
            })
            if (cmp.compacted) {
              room.compactedSeq = cmp.compactedSeq
            }
          }
        })
      } catch (error) {
        // Discard mutated in-memory Y.Doc so the next openRoom reloads clean SQLite state
        this.evictRoom(db, collection, recordId, { skipFlush: true })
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

  projectRoom(
    db: DatabaseSync,
    collection: string,
    recordId: string,
    opts?: { transaction?: boolean },
  ): ProjectYjsRoomResult {
    const room = this.openRoom(db, collection, recordId)
    const entry = this.lookupEntry(db, collection, recordId)!
    const wm = readYjsWatermarks(db, collection, recordId)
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
    return runRoomSyncTx(db, opts?.transaction, () => this.projectRoomInTx(db, entry))
  }

  getEncodedState(
    db: DatabaseSync,
    collection: string,
    recordId: string,
  ): { state: Uint8Array; stateVector: Uint8Array; headSeq: number } {
    const room = this.openRoom(db, collection, recordId)
    return {
      state: Y.encodeStateAsUpdate(room.ydoc),
      stateVector: Y.encodeStateVector(room.ydoc),
      headSeq: room.headSeq,
    }
  }

  encodeDiff(
    db: DatabaseSync,
    collection: string,
    recordId: string,
    remoteStateVector: Uint8Array,
  ): Uint8Array {
    const room = this.openRoom(db, collection, recordId)
    return Y.encodeStateAsUpdate(room.ydoc, remoteStateVector)
  }

  private reconcileRoomInTx(
    db: DatabaseSync,
    room: YjsRoom,
    nextDoc: EditorDoc,
    origin: string,
  ): {
    result: ReconcileExternalWriteResult
    event: YjsRoomUpdateEvent | null
  } {
    const mut = reconcileEditorDocIntoYDoc(room.ydoc, nextDoc, origin)
    if (mut.changed && mut.update && mut.update.byteLength > 0) {
      const persisted = appendYjsUpdate(db, room.collection, room.recordId, mut.update, origin, {
        transaction: false,
      })
      markYjsProjected(db, room.collection, room.recordId, persisted.headSeq)
      room.headSeq = persisted.headSeq
      room.compactedSeq = persisted.compactedSeq
      room.projectedSeq = Math.max(room.projectedSeq, persisted.headSeq)

      if (room.headSeq - room.compactedSeq >= this.compactionThreshold) {
        const cmp = compactYjsDoc(db, room.collection, room.recordId, {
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
      markYjsProjected(db, room.collection, room.recordId, room.headSeq)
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

  /**
   * Reconcile an external `EditorDoc` (e.g. `writeEditorContent`, `mutateEditorBlock`, history rollback)
   * into an existing active room inside the caller's SQLite transaction, returning a deferred `notify`
   * callback to fire after transaction commit.
   */
  reconcileActiveRoomFromExternalWriteInTx(
    db: DatabaseSync,
    collection: string,
    recordId: string,
    nextDoc: EditorDoc,
    origin: string,
  ): DeferredExternalWriteReconcileResult | null {
    const entry = this.lookupEntry(db, collection, recordId)
    if (!entry) return null
    this.touchEntry(entry)
    let out: { result: ReconcileExternalWriteResult; event: YjsRoomUpdateEvent | null }
    try {
      out = this.reconcileRoomInTx(db, entry.room, nextDoc, origin)
    } catch (error) {
      this.evictRoom(db, collection, recordId, { skipFlush: true })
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

  reconcileDocFromExternalWrite(
    db: DatabaseSync,
    collection: string,
    recordId: string,
    nextDoc: EditorDoc,
    origin: string,
    opts?: { transaction?: boolean },
  ): ReconcileExternalWriteResult {
    const room = this.openRoom(db, collection, recordId)
    let out: { result: ReconcileExternalWriteResult; event: YjsRoomUpdateEvent | null }
    try {
      out = runRoomSyncTx(db, opts?.transaction, () =>
        this.reconcileRoomInTx(db, room, nextDoc, origin),
      )
    } catch (error) {
      this.evictRoom(db, collection, recordId, { skipFlush: true })
      throw error
    }
    room.lastAccessAt = this.now()
    if (out.event) {
      notifyRoomListeners(room, out.event)
    }
    return out.result
  }

  evictRoom(
    db: DatabaseSync,
    collection: string,
    recordId: string,
    opts?: { skipFlush?: boolean },
  ): boolean {
    const entry = this.lookupEntry(db, collection, recordId)
    if (!entry) return false
    this.flushAndDestroyEntry(entry, db, opts)
    return true
  }

  evictIdle(now?: number): number {
    const cutoff = (now ?? this.now()) - this.idleTtlMs
    const candidates: InternalRoomEntry[] = []
    for (const entry of this.rooms.values()) {
      if (entry.room.listeners.size === 0 && entry.room.lastAccessAt <= cutoff) {
        candidates.push(entry)
      }
    }
    for (const entry of candidates) {
      this.flushAndDestroyEntry(entry)
    }
    return candidates.length
  }

  dispose(): void {
    const all = [...this.rooms.values()]
    for (const entry of all) {
      this.flushAndDestroyEntry(entry)
    }
    this.rooms.clear()
  }
}

export function registerYjsRoomManager(db: DatabaseSync, manager: YjsRoomManager | null): void {
  registerYjsRoomManagerHandle(db, manager)
}

export function getYjsRoomManager(db: DatabaseSync): YjsRoomManager | null {
  return getYjsRoomManagerHandle(db) as YjsRoomManager | null
}
