import * as Y from 'yjs'
import {
  Awareness,
  applyAwarenessUpdate,
  encodeAwarenessUpdate,
  removeAwarenessStates,
} from 'y-protocols/awareness'
import {
  YJS_WIRE_MSG,
  base64ToUint8,
  decodeYjsWireFrame,
  encodeYjsWireFrame,
  type YjsPermissionErrorCode,
  type YjsWireFrame,
} from '@biu/type-file-system/yjs-wire'
import { readActiveWorkspaceId } from '@biu/web-client/storage'
import {
  getWorkspaceEndpoint,
  resolveWorkspaceWsUrl,
  subscribeWorkspaceEndpoint,
} from '@biu/web-client/workspace-transport'
import { appendYjsDraftUpdate, applyDraftSafely, clearYjsDraft } from './yjs-idb-draft.ts'

export type YjsDocSessionStatus =
  | 'connecting'
  | 'synced'
  | 'offline'
  | 'read-only'
  | 'forbidden'
  | 'revoked'

export type YjsDocSessionSnapshot = {
  status: YjsDocSessionStatus
  writable: boolean
  headSeq: number
  hasUnsyncedDraft: boolean
  errorMessage?: string
}

export type YjsOriginUpdateEvent = {
  docPath: string
  origin: string
  update: Uint8Array
}

export interface YjsWebSocketLike {
  readonly readyState: number
  binaryType: string
  send(data: Uint8Array | ArrayBuffer): void
  close(code?: number, reason?: string): void
  addEventListener?(type: string, listener: (event: unknown) => void): void
  removeEventListener?(type: string, listener: (event: unknown) => void): void
  onopen?: ((event: unknown) => void) | null
  onmessage?: ((event: unknown) => void) | null
  onclose?: ((event: unknown) => void) | null
  onerror?: ((event: unknown) => void) | null
}

export type WebSocketFactory = (url: string) => YjsWebSocketLike

export type BiuYjsMultiplexClientOptions = {
  endpointKey?: string
  wsPath?: string
  resolveUrl?: () => Promise<string>
  webSocketFactory?: WebSocketFactory
  idleCloseMs?: number
  reconnectBaseMs?: number
  reconnectMaxMs?: number
}

export type AcquireYjsDocSessionOptions = {
  initialYjsSnapshotBase64?: string | null
  onOriginUpdate?: (event: YjsOriginUpdateEvent) => void
  client?: BiuYjsMultiplexClient
  endpointKey?: string
}

const WS_CONNECTING = 0
const WS_OPEN = 1
const DEFAULT_IDLE_CLOSE_MS = 30_000
const DEFAULT_RECONNECT_BASE_MS = 500
const DEFAULT_RECONNECT_MAX_MS = 15_000
const NON_LOCAL_ORIGINS = new Set<unknown>(['ws-remote', 'agent', 'prefetch', 'idb-draft'])

function isNonEmptyYjsUpdate(update: Uint8Array | null | undefined): boolean {
  if (!update || update.byteLength === 0) return false
  // Yjs encodes an empty diff update as two zero bytes [0, 0].
  if (update.byteLength === 2 && update[0] === 0 && update[1] === 0) return false
  return true
}

export function getCurrentYjsEndpointKey(): string {
  const ep = getWorkspaceEndpoint()
  const wsId = ep.workspaceId || readActiveWorkspaceId()
  return `${ep.mode}:${ep.origin}:${wsId}`
}

export function subscribeYjsEndpointKey(listener: () => void): () => void {
  return subscribeWorkspaceEndpoint(() => {
    listener()
  })
}

function defaultEndpointKey(): string {
  return getCurrentYjsEndpointKey()
}

function defaultWebSocketFactory(url: string): YjsWebSocketLike {
  const WS = globalThis.WebSocket
  if (typeof WS !== 'function') {
    throw new Error('WebSocket is not available in this environment')
  }
  return new WS(url) as unknown as YjsWebSocketLike
}

function extractBinaryMessageSync(data: unknown): Uint8Array | null {
  if (data instanceof Uint8Array) return data
  if (data instanceof ArrayBuffer) return new Uint8Array(data)
  if (ArrayBuffer.isView(data)) {
    return new Uint8Array(data.buffer, data.byteOffset, data.byteLength)
  }
  return null
}

function permissionCodeToStatus(code: YjsPermissionErrorCode): YjsDocSessionStatus {
  if (code === 'read-only') return 'read-only'
  if (code === 'revoked') return 'revoked'
  return 'forbidden'
}

export class BiuYjsDocSession {
  readonly docPath: string
  readonly ydoc: Y.Doc
  readonly awareness: Awareness
  readonly draftReadyPromise: Promise<void>

  private readonly client: BiuYjsMultiplexClient
  private readonly statusListeners = new Set<(snapshot: YjsDocSessionSnapshot) => void>()
  private readonly originUpdateListeners = new Set<(event: YjsOriginUpdateEvent) => void>()

  private currentSnapshot: YjsDocSessionSnapshot
  private refCount = 0
  private destroyed = false
  private subscribed = false
  private readonly activeRemoteOrigins = new Map<unknown, number>()
  private lastServerStateVector: Uint8Array | null = null
  private localWriteSeq = 0
  private lastSentWriteSeq = 0
  private hasDraftOnDisk = false

  private readonly handleDocUpdate: (update: Uint8Array, origin: unknown) => void
  private readonly handleAwarenessUpdate: (
    changes: { added: number[]; updated: number[]; removed: number[] },
    origin: unknown,
  ) => void

  constructor(
    client: BiuYjsMultiplexClient,
    docPath: string,
    opts?: Pick<AcquireYjsDocSessionOptions, 'initialYjsSnapshotBase64' | 'onOriginUpdate'>,
  ) {
    this.client = client
    this.docPath = docPath
    this.ydoc = new Y.Doc({ gc: true })
    this.awareness = new Awareness(this.ydoc)
    this.currentSnapshot = {
      status: 'connecting',
      writable: false,
      headSeq: 0,
      hasUnsyncedDraft: false,
    }

    if (opts?.onOriginUpdate) {
      this.originUpdateListeners.add(opts.onOriginUpdate)
    }

    // 0 RTT first-frame bootstrap from prefetched base64 snapshot
    if (opts?.initialYjsSnapshotBase64) {
      this.applyPrefetchSnapshotSafely(opts.initialYjsSnapshotBase64)
    }

    this.handleDocUpdate = (update: Uint8Array, origin: unknown) => {
      if (this.destroyed) return
      if ((this.activeRemoteOrigins.get(origin) ?? 0) > 0) return
      if (NON_LOCAL_ORIGINS.has(origin)) return

      this.localWriteSeq += 1
      const seqAtWrite = this.localWriteSeq
      this.hasDraftOnDisk = true
      this.updateSnapshot({ hasUnsyncedDraft: true })
      void appendYjsDraftUpdate(this.docPath, update)

      if (
        this.client.isConnected() &&
        this.subscribed &&
        this.currentSnapshot.writable &&
        this.currentSnapshot.status === 'synced'
      ) {
        this.lastSentWriteSeq = seqAtWrite
        this.client.sendFrame({
          type: YJS_WIRE_MSG.SYNC_UPDATE,
          docPath: this.docPath,
          update,
        })
      }
    }

    this.handleAwarenessUpdate = ({ added, updated, removed }, origin) => {
      if (this.destroyed || origin === 'ws-remote') return
      if (!this.client.isConnected() || !this.subscribed) return
      // Only publish this session's own awareness clientID so local 30s timeout sweeps
      // of idle remote peers never broadcast spurious removals or amplify into O(N^2) storms.
      const changedClients = [...added, ...updated, ...removed].filter((id) => id === this.ydoc.clientID)
      if (changedClients.length === 0) return
      try {
        const payload = encodeAwarenessUpdate(this.awareness, changedClients)
        this.client.sendFrame({
          type: YJS_WIRE_MSG.AWARENESS,
          docPath: this.docPath,
          payload,
        })
      } catch {
        /* ignore awareness encode failure */
      }
    }

    this.ydoc.on('update', this.handleDocUpdate)
    this.awareness.on('update', this.handleAwarenessUpdate)

    // Asynchronously load & safely replay IndexedDB draft updates (I10)
    this.draftReadyPromise = this.hydrateDraftSafely()
  }

  get snapshot(): YjsDocSessionSnapshot {
    return this.currentSnapshot
  }

  getStatus(): YjsDocSessionSnapshot {
    return this.currentSnapshot
  }

  subscribeStatus(listener: (snapshot: YjsDocSessionSnapshot) => void): () => void {
    this.statusListeners.add(listener)
    return () => {
      this.statusListeners.delete(listener)
    }
  }

  subscribeOriginUpdate(listener: (event: YjsOriginUpdateEvent) => void): () => void {
    this.originUpdateListeners.add(listener)
    return () => {
      this.originUpdateListeners.delete(listener)
    }
  }

  /** Decrements reference count and releases the session once no callers hold it. */
  release(): void {
    if (this.destroyed || this.refCount <= 0) return
    this.client._releaseSessionRef(this.docPath)
  }

  /** @internal */
  _incrementRef(opts?: Pick<AcquireYjsDocSessionOptions, 'initialYjsSnapshotBase64' | 'onOriginUpdate'>): void {
    this.refCount += 1
    if (opts?.onOriginUpdate) {
      this.originUpdateListeners.add(opts.onOriginUpdate)
    }
    if (opts?.initialYjsSnapshotBase64 && this.ydoc.store.clients.size === 0) {
      this.applyPrefetchSnapshotSafely(opts.initialYjsSnapshotBase64)
    }
  }

  /** @internal */
  _decrementRef(): number {
    this.refCount = Math.max(0, this.refCount - 1)
    return this.refCount
  }

  /** @internal */
  _getRefCount(): number {
    return this.refCount
  }

  /** @internal */
  _sendSubscribe(): void {
    if (this.destroyed) return
    const stateVector = Y.encodeStateVector(this.ydoc)
    this.client.sendFrame({
      type: YJS_WIRE_MSG.SUBSCRIBE,
      docPath: this.docPath,
      stateVector,
    })
  }

  /** @internal */
  _handleDisconnect(): void {
    if (this.destroyed) return
    this.subscribed = false
    if (this.currentSnapshot.status !== 'forbidden' && this.currentSnapshot.status !== 'revoked') {
      this.updateSnapshot({ status: 'offline' })
    }
  }

  /** @internal */
  _handleFrame(frame: YjsWireFrame): void {
    if (this.destroyed) return

    switch (frame.type) {
      case YJS_WIRE_MSG.SUBSCRIBED: {
        this.subscribed = true
        this.lastServerStateVector = frame.serverStateVector

        if (isNonEmptyYjsUpdate(frame.diffUpdate)) {
          this.applyRemoteUpdateSafely(frame.diffUpdate, 'ws-remote')
        }

        let missingOnServer: Uint8Array | null = null
        // Only compute and upload a local diff when this client actually has local edits
        // or a replayed IndexedDB draft; otherwise `Y.encodeStateAsUpdate(ydoc, serverSV)`
        // re-emits the prefetched DeleteSet on every reload even when nothing changed.
        if (this.localWriteSeq > 0 || this.hasDraftOnDisk) {
          try {
            missingOnServer = Y.encodeStateAsUpdate(this.ydoc, frame.serverStateVector)
          } catch {
            missingOnServer = null
          }
        }

        const hasMissing = isNonEmptyYjsUpdate(missingOnServer)
        const nextStatus: YjsDocSessionStatus = frame.writable ? 'synced' : 'read-only'
        const nextHeadSeq = Math.max(this.currentSnapshot.headSeq, frame.headSeq)

        if (hasMissing && frame.writable && missingOnServer) {
          this.lastSentWriteSeq = this.localWriteSeq
          this.client.sendFrame({
            type: YJS_WIRE_MSG.SYNC_UPDATE,
            docPath: this.docPath,
            update: missingOnServer,
          })
          this.updateSnapshot({
            status: nextStatus,
            writable: true,
            headSeq: nextHeadSeq,
            hasUnsyncedDraft: true,
            errorMessage: undefined,
          })
        } else if (!hasMissing) {
          if (this.hasDraftOnDisk || this.currentSnapshot.hasUnsyncedDraft) {
            this.hasDraftOnDisk = false
            void clearYjsDraft(this.docPath)
          }
          this.updateSnapshot({
            status: nextStatus,
            writable: frame.writable,
            headSeq: nextHeadSeq,
            hasUnsyncedDraft: false,
            errorMessage: undefined,
          })
        } else {
          // Server is read-only and local doc has unsynced edits: keep local doc non-destructively
          this.updateSnapshot({
            status: nextStatus,
            writable: false,
            headSeq: nextHeadSeq,
            hasUnsyncedDraft: true,
            errorMessage: undefined,
          })
        }

        // Publish local awareness state if already populated
        if (this.awareness.getLocalState() != null && this.client.isConnected()) {
          try {
            const payload = encodeAwarenessUpdate(this.awareness, [this.ydoc.clientID])
            this.client.sendFrame({
              type: YJS_WIRE_MSG.AWARENESS,
              docPath: this.docPath,
              payload,
            })
          } catch {
            /* ignore */
          }
        }
        break
      }

      case YJS_WIRE_MSG.SYNC_UPDATE: {
        if (isNonEmptyYjsUpdate(frame.update)) {
          this.applyRemoteUpdateSafely(frame.update, 'ws-remote')
        }
        break
      }

      case YJS_WIRE_MSG.ORIGIN_UPDATE: {
        if (isNonEmptyYjsUpdate(frame.update)) {
          const applied = this.applyRemoteUpdateSafely(frame.update, frame.origin)
          if (applied) {
            const event: YjsOriginUpdateEvent = {
              docPath: this.docPath,
              origin: frame.origin,
              update: frame.update,
            }
            for (const listener of this.originUpdateListeners) {
              try {
                listener(event)
              } catch {
                /* isolate listener errors */
              }
            }
          }
        }
        break
      }

      case YJS_WIRE_MSG.SYNC_ACK: {
        const nextHeadSeq = Math.max(this.currentSnapshot.headSeq, frame.headSeq)
        if (this.lastSentWriteSeq >= this.localWriteSeq) {
          if (this.hasDraftOnDisk || this.currentSnapshot.hasUnsyncedDraft) {
            this.hasDraftOnDisk = false
            void clearYjsDraft(this.docPath)
          }
          this.updateSnapshot({
            headSeq: nextHeadSeq,
            hasUnsyncedDraft: false,
          })
        } else {
          this.updateSnapshot({ headSeq: nextHeadSeq })
        }
        break
      }

      case YJS_WIRE_MSG.AWARENESS: {
        try {
          applyAwarenessUpdate(this.awareness, frame.payload, 'ws-remote')
        } catch {
          /* ignore malformed remote awareness frame */
        }
        break
      }

      case YJS_WIRE_MSG.PERMISSION_ERROR: {
        const incomingStatus = permissionCodeToStatus(frame.code)
        const curStatus = this.currentSnapshot.status
        // Never downgrade a terminal 'revoked' / 'forbidden' state back to 'read-only'
        // when a trailing in-flight SYNC_UPDATE gets rejected after revocation.
        const nextStatus =
          incomingStatus === 'read-only' && (curStatus === 'revoked' || curStatus === 'forbidden')
            ? curStatus
            : incomingStatus
        if (nextStatus === 'forbidden' || nextStatus === 'revoked') {
          this.subscribed = false
        }
        // Non-destructive: keep local ydoc content intact so user never loses work
        this.updateSnapshot({
          status: nextStatus,
          writable: false,
          errorMessage: frame.message ?? frame.code,
        })
        break
      }

      default:
        break
    }
  }

  /** @internal */
  _destroy(): void {
    if (this.destroyed) return
    this.destroyed = true

    if (this.client.isConnected() && this.subscribed) {
      try {
        removeAwarenessStates(this.awareness, [this.ydoc.clientID], 'local')
      } catch {
        /* ignore */
      }
      this.client.sendFrame({
        type: YJS_WIRE_MSG.UNSUBSCRIBE,
        docPath: this.docPath,
      })
    }

    this.subscribed = false
    this.ydoc.off('update', this.handleDocUpdate)
    this.awareness.off('update', this.handleAwarenessUpdate)
    this.statusListeners.clear()
    this.originUpdateListeners.clear()
    try {
      this.awareness.destroy()
    } catch {
      /* ignore */
    }
    try {
      this.ydoc.destroy()
    } catch {
      /* ignore */
    }
  }

  private applyPrefetchSnapshotSafely(base64: string): void {
    const bytes = base64ToUint8(base64)
    if (!bytes || !isNonEmptyYjsUpdate(bytes)) return

    const probe = new Y.Doc({ gc: true })
    try {
      Y.decodeUpdate(bytes)
      Y.applyUpdate(probe, bytes, 'prefetch-probe')
      Y.applyUpdate(this.ydoc, bytes, 'prefetch')
    } catch {
      // Corrupt prefetch snapshot: ignore silently without polluting ydoc
    } finally {
      probe.destroy()
    }
  }

  private applyRemoteUpdateSafely(update: Uint8Array, origin: string): boolean {
    this.activeRemoteOrigins.set(origin, (this.activeRemoteOrigins.get(origin) ?? 0) + 1)
    try {
      Y.applyUpdate(this.ydoc, update, origin)
      return true
    } catch {
      return false
    } finally {
      const rem = (this.activeRemoteOrigins.get(origin) ?? 1) - 1
      if (rem <= 0) this.activeRemoteOrigins.delete(origin)
      else this.activeRemoteOrigins.set(origin, rem)
    }
  }

  private async hydrateDraftSafely(): Promise<void> {
    const res = await applyDraftSafely(this.ydoc, this.docPath)
    if (this.destroyed) return
    if (res.applied <= 0) return

    this.hasDraftOnDisk = true
    if (this.subscribed && this.lastServerStateVector) {
      let missingOnServer: Uint8Array | null = null
      try {
        missingOnServer = Y.encodeStateAsUpdate(this.ydoc, this.lastServerStateVector)
      } catch {
        missingOnServer = null
      }
      if (isNonEmptyYjsUpdate(missingOnServer) && missingOnServer) {
        this.updateSnapshot({ hasUnsyncedDraft: true })
        if (this.currentSnapshot.writable && this.client.isConnected()) {
          this.lastSentWriteSeq = this.localWriteSeq
          this.client.sendFrame({
            type: YJS_WIRE_MSG.SYNC_UPDATE,
            docPath: this.docPath,
            update: missingOnServer,
          })
        }
      } else {
        this.hasDraftOnDisk = false
        void clearYjsDraft(this.docPath)
        this.updateSnapshot({ hasUnsyncedDraft: false })
      }
    } else {
      this.updateSnapshot({ hasUnsyncedDraft: true })
    }
  }

  private updateSnapshot(patch: Partial<YjsDocSessionSnapshot>): void {
    const prev = this.currentSnapshot
    const next: YjsDocSessionSnapshot = {
      status: patch.status ?? prev.status,
      writable: patch.writable ?? prev.writable,
      headSeq: patch.headSeq ?? prev.headSeq,
      hasUnsyncedDraft: patch.hasUnsyncedDraft ?? prev.hasUnsyncedDraft,
      ...('errorMessage' in patch
        ? patch.errorMessage !== undefined
          ? { errorMessage: patch.errorMessage }
          : {}
        : prev.errorMessage !== undefined
          ? { errorMessage: prev.errorMessage }
          : {}),
    }

    if (
      next.status === prev.status &&
      next.writable === prev.writable &&
      next.headSeq === prev.headSeq &&
      next.hasUnsyncedDraft === prev.hasUnsyncedDraft &&
      next.errorMessage === prev.errorMessage
    ) {
      return
    }

    this.currentSnapshot = next
    for (const listener of this.statusListeners) {
      try {
        listener(next)
      } catch {
        /* isolate subscriber errors */
      }
    }
  }
}

export class BiuYjsMultiplexClient {
  readonly endpointKey: string

  private readonly wsPath: string
  private readonly resolveUrl: () => Promise<string>
  private readonly webSocketFactory: WebSocketFactory
  private readonly idleCloseMs: number
  private readonly reconnectBaseMs: number
  private readonly reconnectMaxMs: number

  private readonly sessions = new Map<string, BiuYjsDocSession>()
  private ws: YjsWebSocketLike | null = null
  private detachWsListeners: (() => void) | null = null
  private connecting = false
  private disposed = false
  private reconnectAttempt = 0
  private reconnectTimer: ReturnType<typeof setTimeout> | null = null
  private idleTimer: ReturnType<typeof setTimeout> | null = null

  constructor(opts?: BiuYjsMultiplexClientOptions) {
    this.endpointKey = opts?.endpointKey ?? defaultEndpointKey()
    this.wsPath = opts?.wsPath ?? '/ws/yjs'
    this.resolveUrl =
      opts?.resolveUrl ?? (() => resolveWorkspaceWsUrl(this.wsPath, { sameOriginTicket: true }))
    this.webSocketFactory = opts?.webSocketFactory ?? defaultWebSocketFactory
    this.idleCloseMs = opts?.idleCloseMs ?? DEFAULT_IDLE_CLOSE_MS
    this.reconnectBaseMs = opts?.reconnectBaseMs ?? DEFAULT_RECONNECT_BASE_MS
    this.reconnectMaxMs = opts?.reconnectMaxMs ?? DEFAULT_RECONNECT_MAX_MS
  }

  get activeSessionCount(): number {
    return this.sessions.size
  }

  isConnected(): boolean {
    return this.ws !== null && this.ws.readyState === WS_OPEN
  }

  acquireSession(
    docPath: string,
    opts?: Pick<AcquireYjsDocSessionOptions, 'initialYjsSnapshotBase64' | 'onOriginUpdate'>,
  ): BiuYjsDocSession {
    if (this.disposed) {
      throw new Error('Cannot acquire session on a disposed BiuYjsMultiplexClient')
    }

    this.cancelIdleTimer()

    let session = this.sessions.get(docPath)
    if (session) {
      session._incrementRef(opts)
      return session
    }

    session = new BiuYjsDocSession(this, docPath, opts)
    session._incrementRef()
    this.sessions.set(docPath, session)

    if (this.isConnected()) {
      session._sendSubscribe()
    } else {
      this.ensureConnected()
    }

    return session
  }

  /** @internal */
  _releaseSessionRef(docPath: string): void {
    const session = this.sessions.get(docPath)
    if (!session) return
    const remaining = session._decrementRef()
    if (remaining > 0) return

    this.sessions.delete(docPath)
    session._destroy()

    if (this.sessions.size === 0) {
      this.cancelReconnectTimer()
      this.scheduleIdleClose()
    }
  }

  sendFrame(frame: YjsWireFrame): boolean {
    if (!this.ws || this.ws.readyState !== WS_OPEN) return false
    try {
      const encoded = encodeYjsWireFrame(frame)
      this.ws.send(encoded)
      return true
    } catch {
      return false
    }
  }

  dispose(): void {
    if (this.disposed) return
    this.disposed = true
    this.cancelReconnectTimer()
    this.cancelIdleTimer()

    for (const session of this.sessions.values()) {
      session._destroy()
    }
    this.sessions.clear()
    this.closeSocketSilently()
  }

  private ensureConnected(): void {
    if (this.disposed || this.sessions.size === 0) return
    if (this.connecting) return
    if (this.ws && (this.ws.readyState === WS_OPEN || this.ws.readyState === WS_CONNECTING)) {
      return
    }

    this.cancelReconnectTimer()
    this.connecting = true

    void this.openSocket()
  }

  private async openSocket(): Promise<void> {
    let url: string
    try {
      url = await this.resolveUrl()
    } catch {
      this.connecting = false
      this.notifyAllDisconnected()
      this.scheduleReconnect()
      return
    }

    if (this.disposed || this.sessions.size === 0) {
      this.connecting = false
      return
    }

    let socket: YjsWebSocketLike
    try {
      socket = this.webSocketFactory(url)
      socket.binaryType = 'arraybuffer'
    } catch {
      this.connecting = false
      this.notifyAllDisconnected()
      this.scheduleReconnect()
      return
    }

    this.ws = socket
    this.connecting = false

    const onOpen = () => {
      if (this.ws !== socket) return
      this.reconnectAttempt = 0
      this.cancelReconnectTimer()
      if (this.disposed || this.sessions.size === 0) {
        this.scheduleIdleClose()
        return
      }
      for (const session of this.sessions.values()) {
        session._sendSubscribe()
      }
    }

    const dispatchRawBytes = (bytes: Uint8Array) => {
      if (this.ws !== socket || this.disposed) return
      const frame = decodeYjsWireFrame(bytes)
      if (!frame) return
      const session = this.sessions.get(frame.docPath)
      if (session) {
        session._handleFrame(frame)
      }
    }

    const onMessage = (event: unknown) => {
      if (this.ws !== socket || this.disposed) return
      const data = (event as { data?: unknown } | null)?.data
      const syncBytes = extractBinaryMessageSync(data)
      if (syncBytes) {
        dispatchRawBytes(syncBytes)
        return
      }
      if (typeof Blob !== 'undefined' && data instanceof Blob) {
        void data.arrayBuffer().then((buf) => {
          dispatchRawBytes(new Uint8Array(buf))
        })
      }
    }

    const onClose = () => {
      if (this.ws !== socket) return
      this.cleanupSocketRef()
      this.notifyAllDisconnected()
      if (!this.disposed && this.sessions.size > 0) {
        this.scheduleReconnect()
      }
    }

    const onError = () => {
      // Wait for close event or ensure closed if not open
      if (this.ws !== socket) return
      if (socket.readyState !== WS_OPEN && socket.readyState !== WS_CONNECTING) {
        onClose()
      }
    }

    if (typeof socket.addEventListener === 'function') {
      socket.addEventListener('open', onOpen)
      socket.addEventListener('message', onMessage)
      socket.addEventListener('close', onClose)
      socket.addEventListener('error', onError)
      this.detachWsListeners = () => {
        socket.removeEventListener?.('open', onOpen)
        socket.removeEventListener?.('message', onMessage)
        socket.removeEventListener?.('close', onClose)
        socket.removeEventListener?.('error', onError)
      }
    } else {
      socket.onopen = onOpen
      socket.onmessage = onMessage
      socket.onclose = onClose
      socket.onerror = onError
      this.detachWsListeners = () => {
        socket.onopen = null
        socket.onmessage = null
        socket.onclose = null
        socket.onerror = null
      }
    }

    // If a test mock socket is already open synchronously upon construction
    if (socket.readyState === WS_OPEN) {
      onOpen()
    }
  }

  private notifyAllDisconnected(): void {
    for (const session of this.sessions.values()) {
      session._handleDisconnect()
    }
  }

  private scheduleReconnect(): void {
    if (this.disposed || this.sessions.size === 0) return
    if (this.reconnectTimer !== null) return

    const delay = Math.min(
      this.reconnectBaseMs * Math.pow(2, this.reconnectAttempt),
      this.reconnectMaxMs,
    )
    this.reconnectAttempt += 1

    this.reconnectTimer = setTimeout(() => {
      this.reconnectTimer = null
      if (!this.disposed && this.sessions.size > 0) {
        this.ensureConnected()
      }
    }, delay)
  }

  private cancelReconnectTimer(): void {
    if (this.reconnectTimer !== null) {
      clearTimeout(this.reconnectTimer)
      this.reconnectTimer = null
    }
  }

  private scheduleIdleClose(): void {
    this.cancelIdleTimer()
    if (!this.ws && !this.connecting) return
    this.idleTimer = setTimeout(() => {
      this.idleTimer = null
      if (this.sessions.size === 0) {
        this.closeSocketSilently()
      }
    }, this.idleCloseMs)
  }

  private cancelIdleTimer(): void {
    if (this.idleTimer !== null) {
      clearTimeout(this.idleTimer)
      this.idleTimer = null
    }
  }

  private cleanupSocketRef(): void {
    const detach = this.detachWsListeners
    this.detachWsListeners = null
    this.ws = null
    if (detach) {
      try {
        detach()
      } catch {
        /* ignore */
      }
    }
  }

  private closeSocketSilently(): void {
    const socket = this.ws
    this.cleanupSocketRef()
    if (socket) {
      try {
        socket.close(1000, 'idle')
      } catch {
        /* ignore */
      }
    }
  }
}

const clientsByEndpoint = new Map<string, BiuYjsMultiplexClient>()

export function getYjsMultiplexClient(
  opts?: BiuYjsMultiplexClientOptions,
): BiuYjsMultiplexClient {
  const key = opts?.endpointKey ?? defaultEndpointKey()
  let client = clientsByEndpoint.get(key)
  if (!client) {
    client = new BiuYjsMultiplexClient({ ...opts, endpointKey: key })
    clientsByEndpoint.set(key, client)
  }
  return client
}

export function acquireYjsDocSession(
  docPath: string,
  opts?: AcquireYjsDocSessionOptions,
): BiuYjsDocSession {
  const client =
    opts?.client ??
    getYjsMultiplexClient(opts?.endpointKey ? { endpointKey: opts.endpointKey } : undefined)
  return client.acquireSession(docPath, {
    initialYjsSnapshotBase64: opts?.initialYjsSnapshotBase64,
    onOriginUpdate: opts?.onOriginUpdate,
  })
}

export function resetYjsMultiplexClientsForTest(): void {
  for (const client of clientsByEndpoint.values()) {
    client.dispose()
  }
  clientsByEndpoint.clear()
}
