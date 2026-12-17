import type { Context } from 'cordis'
import { runWithAccount, runWithRequestWorkspace } from '@biu/host-runtime/data-paths'
import type { RealtimeBusPort } from '@biu/host-runtime/ports'
import {
  YJS_WIRE_MSG,
  encodeYjsWireFrame,
  type YjsPermissionErrorCode,
  type YjsWireFrame,
} from '@biu/type-file-system/yjs-wire'
import { splitPath } from '../db-query-helpers.ts'
import {
  WS_OPEN,
  type YjsGatewaySocket,
  type YjsRealtimeBusPayload,
} from './types.ts'

export function normalizeDocPath(raw: string): string {
  const parts = splitPath(raw)
  return parts.length > 0 ? `/${parts.join('/')}` : '/'
}

export function makeDocChannelKey(workspaceId: string, docPath: string): string {
  return `${workspaceId}\0${docPath}`
}

export function makeRealtimeChannel(workspaceId: string, docPath: string): string {
  return `yjs:${workspaceId}:${docPath}`
}

export function toUint8Array(raw: unknown): Uint8Array | null {
  if (raw instanceof Uint8Array) {
    return new Uint8Array(raw.buffer, raw.byteOffset, raw.byteLength)
  }
  if (raw instanceof ArrayBuffer) {
    return new Uint8Array(raw)
  }
  if (Array.isArray(raw)) {
    const chunks: Buffer[] = []
    for (const part of raw) {
      if (Buffer.isBuffer(part)) {
        chunks.push(part)
      } else if (part instanceof Uint8Array) {
        chunks.push(Buffer.from(part.buffer, part.byteOffset, part.byteLength))
      } else if (part instanceof ArrayBuffer) {
        chunks.push(Buffer.from(part))
      } else {
        return null
      }
    }
    const merged = Buffer.concat(chunks)
    return new Uint8Array(merged.buffer, merged.byteOffset, merged.byteLength)
  }
  if (ArrayBuffer.isView(raw)) {
    return new Uint8Array(raw.buffer, raw.byteOffset, raw.byteLength)
  }
  return null
}

export function sendFrame(socket: YjsGatewaySocket, frame: YjsWireFrame): boolean {
  if (socket.readyState !== WS_OPEN) return false
  try {
    socket.send(encodeYjsWireFrame(frame))
    return true
  } catch {
    return false
  }
}

export function sendPermissionError(
  socket: YjsGatewaySocket,
  docPath: string,
  code: YjsPermissionErrorCode,
  message?: string,
): boolean {
  return sendFrame(socket, {
    type: YJS_WIRE_MSG.PERMISSION_ERROR,
    docPath,
    code,
    ...(message ? { message } : {}),
  })
}

export function runInTenantContext<T>(accountId: string, workspaceId: string, fn: () => T): T {
  return runWithAccount(accountId, () => runWithRequestWorkspace(workspaceId, fn))
}

export function publishRealtime(
  ctx: Context,
  realtime: RealtimeBusPort,
  channel: string,
  payload: YjsRealtimeBusPayload,
): void {
  if (!realtime?.publish) return
  try {
    const pending = realtime.publish(channel, payload)
    if (pending && typeof (pending as Promise<void>).catch === 'function') {
      ;(pending as Promise<void>).catch((err) => {
        ctx.logger?.('database')?.warn(`yjs realtime publish failed (${channel}): ${String(err)}`)
      })
    }
  } catch (err) {
    ctx.logger?.('database')?.warn(`yjs realtime publish failed (${channel}): ${String(err)}`)
  }
}
