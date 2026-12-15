import type { SqlDriverPort, SqlTx } from '@biu/host-runtime/ports'
import type { EditorDoc } from '@biu/type-file-system/editor-doc'
import type * as Y from 'yjs'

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
  hasRoomAsync(driver: SqlDriverPort, collection: string, recordId: string): boolean
  getRoomAsync(driver: SqlDriverPort, collection: string, recordId: string): YjsRoom | null
  getEncodedStateAsync(
    driver: SqlDriverPort,
    collection: string,
    recordId: string,
  ): Promise<{ state: Uint8Array; stateVector: Uint8Array; headSeq: number }>
  reconcileActiveRoomFromExternalWriteInTxAsync(
    driver: SqlDriverPort,
    tx: SqlTx,
    collection: string,
    recordId: string,
    nextDoc: EditorDoc,
    origin: string,
  ): Promise<DeferredExternalWriteReconcileResult | null>
  evictRoomAsync(
    driver: SqlDriverPort,
    collection: string,
    recordId: string,
    opts?: { skipFlush?: boolean },
  ): Promise<boolean>
}

const roomManagersByDriver = new WeakMap<SqlDriverPort, YjsRoomManagerRegistryHandle>()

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
