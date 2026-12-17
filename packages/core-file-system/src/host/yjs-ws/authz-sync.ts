import type { Context } from 'cordis'
import {
  getAccountPort,
  type AuthorizationPort,
  type RealtimeBusPort,
} from '@biu/host-runtime/ports'
import type { DatabaseService } from '../index.ts'
import {
  WS_OPEN,
  type ClientSession,
  type RevokeDocAccessOptions,
} from './types.ts'
import {
  normalizeDocPath,
  runInTenantContext,
  sendPermissionError,
} from './wire-helpers.ts'

export interface AuthzSyncController {
  revokeLocal: (rawDocPath: string, revokeOpts?: RevokeDocAccessOptions) => number
  disposeAuthz: () => void
}

export function createAuthzSyncController(deps: {
  ctx: Context
  db: DatabaseService
  clients: Set<ClientSession>
  isDisposed: () => boolean
  resolveRealtime: () => RealtimeBusPort | undefined
  removeSubscription: (client: ClientSession, docPath: string) => boolean
}): AuthzSyncController {
  const { ctx, db, clients, isDisposed, resolveRealtime, removeSubscription } = deps

  const revokeLocal = (rawDocPath: string, revokeOpts?: RevokeDocAccessOptions): number => {
    const docPath = normalizeDocPath(rawDocPath)
    const targetAccountId = revokeOpts?.accountId?.trim() || ''
    const targetWorkspaceId = revokeOpts?.workspaceId?.trim() || ''
    let affected = 0

    for (const client of [...clients]) {
      if (client.closed) continue
      if (targetAccountId && client.accountId !== targetAccountId) continue
      if (targetWorkspaceId && client.workspaceId !== targetWorkspaceId) continue
      if (!client.subs.has(docPath)) continue

      removeSubscription(client, docPath)
      sendPermissionError(client.socket, docPath, 'revoked', 'document access revoked')
      affected += 1
    }

    return affected
  }

  const revalidateSubscriptions = (scope?: {
    workspaceId?: string
    collection?: string
    recordId?: string
  }) => {
    if (isDisposed() || clients.size === 0) return
    const targetWorkspace = scope?.workspaceId?.trim() || ''
    const targetCollection = scope?.collection?.trim() || ''
    const targetRecordId = scope?.recordId?.trim() || ''

    for (const client of [...clients]) {
      if (client.closed || client.socket.readyState !== WS_OPEN) continue
      if (targetWorkspace && client.workspaceId !== targetWorkspace) continue
      const matchingSubs = [...client.subs.values()].filter((sub) => {
        if (targetCollection && sub.collection !== targetCollection) return false
        if (targetRecordId && sub.recordId !== targetRecordId) return false
        return true
      })
      if (matchingSubs.length === 0) continue

      client.queue = client.queue
        .then(() =>
          runInTenantContext(client.accountId, client.workspaceId, async () => {
            for (const sub of matchingSubs) {
              if (isDisposed() || client.closed || client.socket.readyState !== WS_OPEN) return
              if (client.subs.get(sub.docPath) !== sub) continue
              let canRead = true
              try {
                await db.requirePath(sub.docPath, 'resource:read')
              } catch {
                canRead = false
              }
              if (isDisposed() || client.closed || client.socket.readyState !== WS_OPEN) return
              if (client.subs.get(sub.docPath) !== sub) continue
              if (!canRead) {
                removeSubscription(client, sub.docPath)
                sendPermissionError(client.socket, sub.docPath, 'revoked', 'document access revoked')
                continue
              }
              const spec = db.collection(sub.collection)
              let canWrite = false
              if (typeof spec?.update === 'function') {
                try {
                  await db.requirePath(sub.docPath, 'resource:update')
                  canWrite = true
                } catch {
                  canWrite = false
                }
              }
              if (isDisposed() || client.closed || client.socket.readyState !== WS_OPEN) return
              if (client.subs.get(sub.docPath) !== sub) continue
              const wasWritable = sub.writable
              sub.writable = canWrite
              if (wasWritable && !canWrite) {
                sendPermissionError(client.socket, sub.docPath, 'read-only', 'document write access revoked')
              }
            }
          }),
        )
        .catch((err) => {
          ctx.logger?.('database')?.warn(`yjs authz revalidation failed: ${String(err)}`)
        })
    }
  }

  let boundAuth: AuthorizationPort | null = null
  let unbindAuth: (() => void) | undefined
  const bindAuthorization = () => {
    const auth = getAccountPort(ctx)?.authorization
    if (!auth || auth === boundAuth || typeof auth.onInvalidate !== 'function') return
    unbindAuth?.()
    boundAuth = auth
    unbindAuth = auth.onInvalidate((scope) => {
      revalidateSubscriptions(scope)
    })
  }
  bindAuthorization()
  ctx.inject(['account'], () => {
    bindAuthorization()
    return () => {
      unbindAuth?.()
      unbindAuth = undefined
      boundAuth = null
    }
  })

  let unsubAuthzRealtime: (() => void) | undefined
  const initialRealtime = resolveRealtime()
  if (initialRealtime && typeof initialRealtime.subscribe === 'function') {
    try {
      unsubAuthzRealtime = initialRealtime.subscribe<{
        workspaceId?: unknown
        collection?: unknown
        recordId?: unknown
      }>('biu:authz:invalidate', (message) => {
        if (isDisposed()) return
        if (boundAuth && message.originNodeId && message.originNodeId === initialRealtime.nodeId) return
        const payload = message?.payload && typeof message.payload === 'object' ? message.payload : {}
        const workspaceId = typeof payload.workspaceId === 'string' ? payload.workspaceId.trim() : ''
        const collection = typeof payload.collection === 'string' ? payload.collection.trim() : ''
        const recordId = typeof payload.recordId === 'string' ? payload.recordId.trim() : ''
        revalidateSubscriptions({
          ...(workspaceId ? { workspaceId } : {}),
          ...(collection ? { collection } : {}),
          ...(recordId ? { recordId } : {}),
        })
      })
    } catch (err) {
      ctx.logger?.('database')?.warn(`yjs authz realtime subscribe failed: ${String(err)}`)
    }
  }

  const disposeAuthz = () => {
    try {
      unbindAuth?.()
    } catch {
      /* ignore */
    }
    unbindAuth = undefined
    boundAuth = null

    try {
      unsubAuthzRealtime?.()
    } catch {
      /* ignore */
    }
    unsubAuthzRealtime = undefined
  }

  return {
    revokeLocal,
    disposeAuthz,
  }
}
