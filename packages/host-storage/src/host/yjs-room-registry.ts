import type { SqliteDbHandle } from '@biu/host-runtime/sqlite-bridge'

type DatabaseSync = SqliteDbHandle

import type { SqlDriverPort, SqlTx } from '@biu/host-runtime/ports'
import type { EditorDoc } from '@biu/type-file-system/editor-doc'
import type * as Y from 'yjs'
import { unwrapHandle as unwrapSqliteHandle } from './bridge-helpers.ts'

export type YjsRoomUpdateEvent = {
  collection: string
  recordId: string
  updates: Uint8Array[]
  origin: string
  docSeq: number
  headSeq: number
  deduped?: boolean
}

export type YjsRoomListener = (event: YjsRoomUpdateEvent) => void

export type YjsRoom = {
  key: string
  dbRawKey: string
  collection: string
  recordId: string
  ydoc: Y.Doc
  headSeq: number
  compactedSeq: number
  projectedSeq: number
  lastAccessAt: number
  listeners: Set<YjsRoomListener>
}

export type ReconcileExternalWriteResult = {
  changed: boolean
  docSeq: number
  headSeq: number
  projectedSeq: number
  update: Uint8Array | null
  broadcastUpdates: Uint8Array[]
}

export type DeferredExternalWriteReconcileResult = ReconcileExternalWriteResult & {
  mutatedRoom: boolean
  notify: () => void
}

export interface YjsRoomManagerRegistryHandle {
  readonly compactionThreshold: number
  hasRoom(db: DatabaseSync, collection: string, recordId: string): boolean
  getRoom(db: DatabaseSync, collection: string, recordId: string): YjsRoom | null
  getEncodedState(
    db: DatabaseSync,
    collection: string,
    recordId: string,
  ): { state: Uint8Array; stateVector: Uint8Array; headSeq: number }
  reconcileActiveRoomFromExternalWriteInTx(
    db: DatabaseSync,
    collection: string,
    recordId: string,
    nextDoc: EditorDoc,
    origin: string,
  ): DeferredExternalWriteReconcileResult | null
  evictRoom(
    db: DatabaseSync,
    collection: string,
    recordId: string,
    opts?: { skipFlush?: boolean },
  ): boolean
  hasRoomAsync?(driver: SqlDriverPort, collection: string, recordId: string): boolean
  getRoomAsync?(driver: SqlDriverPort, collection: string, recordId: string): YjsRoom | null
  getEncodedStateAsync?(
    driver: SqlDriverPort,
    collection: string,
    recordId: string,
  ): Promise<{ state: Uint8Array; stateVector: Uint8Array; headSeq: number }>
  reconcileActiveRoomFromExternalWriteInTxAsync?(
    driver: SqlDriverPort,
    tx: SqlTx,
    collection: string,
    recordId: string,
    nextDoc: EditorDoc,
    origin: string,
  ): Promise<DeferredExternalWriteReconcileResult | null>
  evictRoomAsync?(
    driver: SqlDriverPort,
    collection: string,
    recordId: string,
    opts?: { skipFlush?: boolean },
  ): Promise<boolean>
}

const roomManagersByRawDb = new WeakMap<DatabaseSync, YjsRoomManagerRegistryHandle>()
const roomManagersByDriver = new WeakMap<SqlDriverPort, YjsRoomManagerRegistryHandle>()

export function registerYjsRoomManagerHandle(
  db: DatabaseSync,
  manager: YjsRoomManagerRegistryHandle | null,
): void {
  const raw = unwrapSqliteHandle(db)
  if (!manager) {
    roomManagersByRawDb.delete(raw)
    return
  }
  roomManagersByRawDb.set(raw, manager)
}

export function getYjsRoomManagerHandle(db: DatabaseSync): YjsRoomManagerRegistryHandle | null {
  const raw = unwrapSqliteHandle(db)
  return roomManagersByRawDb.get(raw) ?? null
}

export function registerYjsRoomManagerForDriverHandle(
  driver: SqlDriverPort,
  manager: YjsRoomManagerRegistryHandle | null,
): void {
  if (!manager) {
    roomManagersByDriver.delete(driver)
    return
  }
  roomManagersByDriver.set(driver, manager)
}

export function getYjsRoomManagerForDriverHandle(
  driver: SqlDriverPort,
): YjsRoomManagerRegistryHandle | null {
  return roomManagersByDriver.get(driver) ?? null
}
