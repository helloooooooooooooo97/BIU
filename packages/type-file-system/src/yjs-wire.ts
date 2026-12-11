import * as decoding from 'lib0/decoding'
import * as encoding from 'lib0/encoding'

/**
 * Shared multiplexed binary wire protocol for `/ws/yjs`.
 *
 * Frame layout:
 *   [msgType: varUint] [docPath: varString] [payload: varUint8Array]
 *
 * A single WebSocket connection per workspace multiplexes all open document
 * sessions cleanly by `docPath`, eliminating per-record WS handshakes and
 * `POST /api/ws-ticket` storms on rapid navigation.
 */
export const YJS_WIRE_MSG = {
  /** Client -> Server: subscribe to docPath with client's Yjs SyncStep1 stateVector payload. */
  SUBSCRIBE: 0,
  /** Client -> Server: unsubscribe from docPath. */
  UNSUBSCRIBE: 1,
  /** Bidirectional: Yjs sync update (or SyncStep2 diff payload). */
  SYNC_UPDATE: 2,
  /** Bidirectional: y-protocols/awareness binary update payload. */
  AWARENESS: 3,
  /** Server -> Client: permission/access control event for docPath (UTF-8 JSON payload). */
  PERMISSION_ERROR: 4,
  /** Server -> Client: initial SyncStep2 + server SyncStep1 + writable flag. */
  SUBSCRIBED: 5,
  /** Server -> Client: explicit server update acknowledgement (optional headSeq). */
  SYNC_ACK: 6,
  /** Server -> Client: server-originated update carrying explicit origin tag (e.g. 'agent'). */
  ORIGIN_UPDATE: 7,
} as const

export type YjsWireMsgType = (typeof YJS_WIRE_MSG)[keyof typeof YJS_WIRE_MSG]

export type YjsPermissionErrorCode = 'forbidden' | 'read-only' | 'revoked' | 'not-found' | 'invalid-doc'

export type YjsWireFrame =
  | { type: typeof YJS_WIRE_MSG.SUBSCRIBE; docPath: string; stateVector: Uint8Array }
  | { type: typeof YJS_WIRE_MSG.UNSUBSCRIBE; docPath: string }
  | { type: typeof YJS_WIRE_MSG.SYNC_UPDATE; docPath: string; update: Uint8Array }
  | { type: typeof YJS_WIRE_MSG.AWARENESS; docPath: string; payload: Uint8Array }
  | { type: typeof YJS_WIRE_MSG.PERMISSION_ERROR; docPath: string; code: YjsPermissionErrorCode; message?: string }
  | {
      type: typeof YJS_WIRE_MSG.SUBSCRIBED
      docPath: string
      writable: boolean
      headSeq: number
      diffUpdate: Uint8Array
      serverStateVector: Uint8Array
    }
  | { type: typeof YJS_WIRE_MSG.SYNC_ACK; docPath: string; headSeq: number }
  | { type: typeof YJS_WIRE_MSG.ORIGIN_UPDATE; docPath: string; origin: string; update: Uint8Array }

export function encodeYjsWireFrame(frame: YjsWireFrame): Uint8Array {
  const enc = encoding.createEncoder()
  encoding.writeVarUint(enc, frame.type)
  encoding.writeVarString(enc, frame.docPath)
  switch (frame.type) {
    case YJS_WIRE_MSG.SUBSCRIBE:
      encoding.writeVarUint8Array(enc, frame.stateVector)
      break
    case YJS_WIRE_MSG.UNSUBSCRIBE:
      break
    case YJS_WIRE_MSG.SYNC_UPDATE:
      encoding.writeVarUint8Array(enc, frame.update)
      break
    case YJS_WIRE_MSG.AWARENESS:
      encoding.writeVarUint8Array(enc, frame.payload)
      break
    case YJS_WIRE_MSG.PERMISSION_ERROR:
      encoding.writeVarString(enc, frame.code)
      encoding.writeVarString(enc, frame.message ?? '')
      break
    case YJS_WIRE_MSG.SUBSCRIBED:
      encoding.writeVarUint(enc, frame.writable ? 1 : 0)
      encoding.writeVarUint(enc, Math.max(0, Math.floor(frame.headSeq)))
      encoding.writeVarUint8Array(enc, frame.diffUpdate)
      encoding.writeVarUint8Array(enc, frame.serverStateVector)
      break
    case YJS_WIRE_MSG.SYNC_ACK:
      encoding.writeVarUint(enc, Math.max(0, Math.floor(frame.headSeq)))
      break
    case YJS_WIRE_MSG.ORIGIN_UPDATE:
      encoding.writeVarString(enc, frame.origin)
      encoding.writeVarUint8Array(enc, frame.update)
      break
  }
  return encoding.toUint8Array(enc)
}

export function decodeYjsWireFrame(raw: Uint8Array): YjsWireFrame | null {
  try {
    if (!raw || raw.byteLength === 0) return null
    const dec = decoding.createDecoder(raw)
    const type = decoding.readVarUint(dec)
    const docPath = decoding.readVarString(dec)
    if (!docPath) return null
    switch (type) {
      case YJS_WIRE_MSG.SUBSCRIBE:
        return { type, docPath, stateVector: decoding.readVarUint8Array(dec) }
      case YJS_WIRE_MSG.UNSUBSCRIBE:
        return { type, docPath }
      case YJS_WIRE_MSG.SYNC_UPDATE:
        return { type, docPath, update: decoding.readVarUint8Array(dec) }
      case YJS_WIRE_MSG.AWARENESS:
        return { type, docPath, payload: decoding.readVarUint8Array(dec) }
      case YJS_WIRE_MSG.PERMISSION_ERROR: {
        const code = decoding.readVarString(dec) as YjsPermissionErrorCode
        const message = decoding.hasContent(dec) ? decoding.readVarString(dec) : ''
        return { type, docPath, code, ...(message ? { message } : {}) }
      }
      case YJS_WIRE_MSG.SUBSCRIBED: {
        const writable = decoding.readVarUint(dec) === 1
        const headSeq = decoding.readVarUint(dec)
        const diffUpdate = decoding.readVarUint8Array(dec)
        const serverStateVector = decoding.readVarUint8Array(dec)
        return { type, docPath, writable, headSeq, diffUpdate, serverStateVector }
      }
      case YJS_WIRE_MSG.SYNC_ACK: {
        const headSeq = decoding.readVarUint(dec)
        return { type, docPath, headSeq }
      }
      case YJS_WIRE_MSG.ORIGIN_UPDATE: {
        const origin = decoding.readVarString(dec)
        const update = decoding.readVarUint8Array(dec)
        return { type, docPath, origin, update }
      }
      default:
        return null
    }
  } catch {
    return null
  }
}

export function uint8ToBase64(bytes: Uint8Array): string {
  if (typeof Buffer !== 'undefined') {
    return Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength).toString('base64')
  }
  let binary = ''
  const chunk = 0x8000
  for (let i = 0; i < bytes.length; i += chunk) {
    binary += String.fromCharCode(...bytes.subarray(i, i + chunk))
  }
  return btoa(binary)
}

export function base64ToUint8(raw: string): Uint8Array | null {
  try {
    const trimmed = String(raw ?? '').trim()
    if (!trimmed) return null
    if (typeof Buffer !== 'undefined') {
      const buf = Buffer.from(trimmed, 'base64')
      return new Uint8Array(buf.buffer, buf.byteOffset, buf.byteLength)
    }
    const binary = atob(trimmed)
    const out = new Uint8Array(binary.length)
    for (let i = 0; i < binary.length; i += 1) {
      out[i] = binary.charCodeAt(i)
    }
    return out
  } catch {
    return null
  }
}

export type AwarenessClientClockEntry = {
  clientId: number
  clock: number
  removed: boolean
}

/**
 * Parses a standard `y-protocols/awareness` binary update frame and returns the
 * list of `(clientId, clock, removed)` entries without instantiating an Awareness
 * object on the server.
 */
export function extractAwarenessClientClocks(payload: Uint8Array): AwarenessClientClockEntry[] {
  const out: AwarenessClientClockEntry[] = []
  if (!payload || payload.byteLength === 0) return out
  try {
    const dec = decoding.createDecoder(payload)
    const len = decoding.readVarUint(dec)
    for (let i = 0; i < len && decoding.hasContent(dec); i += 1) {
      const clientId = decoding.readVarUint(dec)
      const clock = decoding.readVarUint(dec)
      const stateJson = decoding.readVarString(dec)
      out.push({ clientId, clock, removed: stateJson === 'null' })
    }
  } catch {
    return []
  }
  return out
}

/**
 * Encodes a standard `y-protocols/awareness` removal update (`stateJson = "null"`,
 * `clock = lastClock + 1`) so peers immediately clear cursors for a disconnected client.
 */
export function encodeAwarenessRemoveUpdate(
  entries: ReadonlyArray<{ clientId: number; clock: number }>,
): Uint8Array {
  const enc = encoding.createEncoder()
  encoding.writeVarUint(enc, entries.length)
  for (const entry of entries) {
    encoding.writeVarUint(enc, entry.clientId)
    encoding.writeVarUint(enc, entry.clock + 1)
    encoding.writeVarString(enc, 'null')
  }
  return encoding.toUint8Array(enc)
}
