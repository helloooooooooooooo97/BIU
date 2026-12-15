import type { CloudBridgePort, SqlTx } from '@biu/host-runtime/ports'
import type { RouteContext } from '@biu/types/http'
import { ACCOUNT_ERROR_CODES } from './error-codes.ts'
import { CollabError } from './store.ts'
import type { AccountService } from './index.ts'

function safeDecodeCookieValue(raw: string): string {
  try {
    return decodeURIComponent(raw)
  } catch {
    return ''
  }
}

export function asJsonObject<T extends Record<string, unknown> = Record<string, unknown>>(raw: unknown): T {
  return (raw && typeof raw === 'object' && !Array.isArray(raw) ? raw : {}) as T
}

export function bearer(route: RouteContext): string {
  const header = String(route.req.headers.authorization ?? '')
  const match = /^Bearer\s+(\S+)$/i.exec(header)
  if (match?.[1]) return match[1]
  const cookie = String(route.req.headers.cookie ?? '')
  const parts = cookie.split(';').map((part) => part.trim())
  const primary = parts.find((part) => part.startsWith('biu_account='))
  if (primary) return safeDecodeCookieValue(primary.slice('biu_account='.length))
  const legacy = parts.find((part) => part.startsWith('biu_legacy_account='))
  return legacy ? safeDecodeCookieValue(legacy.slice('biu_legacy_account='.length)) : ''
}

export function fail(route: RouteContext, error: unknown): void {
  if (error instanceof CollabError) {
    route.send(error.status, { error: error.message, code: error.code })
    return
  }
  route.send(500, {
    error: String(error instanceof Error ? error.message : error),
    code: ACCOUNT_ERROR_CODES.INTERNAL_ERROR,
  })
}

export async function cacheWorkspaceListAsync(
  account: AccountService,
  accountId: string,
  payload: Record<string, unknown>,
  cloudBridge?: Pick<CloudBridgePort, 'markCloudWorkspace'> &
    Partial<Pick<CloudBridgePort, 'workspaceLocation'>> & {
      invalidateWorkspacePlaceCache?: (workspaceId?: string) => void
      markCloudWorkspaceInTxAsync?: (workspaceId: string, tx: SqlTx) => Promise<void>
    },
): Promise<number> {
  const workspaces = Array.isArray(payload.workspaces) ? payload.workspaces : []
  if (workspaces.length === 0) return 0

  const [homeId, existingWorkspaces] = await Promise.all([
    account.store.homeWorkspaceIdAsync(),
    account.store.listWorkspacesAsync(accountId),
  ])
  const existingById = new Map(existingWorkspaces.map((ws) => [ws.id, ws]))

  type PendingSync = {
    id: string
    name: string
    avatar?: string
    ownerId?: string
    role?: string
    createdAt?: number
    needsWorkspaceUpsert: boolean
    needsPlaceMark: boolean
  }
  const pending: PendingSync[] = []

  for (const item of workspaces) {
    if (!item || typeof item !== 'object') continue
    const row = item as {
      id?: string
      name?: string
      avatar?: string
      ownerId?: string
      role?: string
      createdAt?: number
    }
    const cleanId = String(row.id ?? '').trim()
    if (!cleanId) continue
    const desiredName = String(row.name ?? '').trim() || '在线'
    const desiredRole = row.role === 'owner' || row.role === 'admin' || row.role === 'viewer' ? row.role : 'member'
    const hasAvatar = typeof row.avatar === 'string'
    const existing = existingById.get(cleanId)
    const isHome = Boolean(homeId && cleanId === homeId)
    const workspaceUnchanged =
      isHome ||
      Boolean(
        existing &&
          existing.name === desiredName &&
          existing.role === desiredRole &&
          (!hasAvatar || (existing.avatar ?? '') === row.avatar),
      )
    const placeUnchanged =
      !cloudBridge ||
      (typeof cloudBridge.workspaceLocation === 'function' && cloudBridge.workspaceLocation(cleanId) === 'cloud')

    if (workspaceUnchanged && placeUnchanged) continue
    pending.push({
      id: cleanId,
      name: String(row.name ?? ''),
      ...(hasAvatar ? { avatar: row.avatar } : {}),
      ownerId: row.ownerId,
      role: row.role,
      createdAt: row.createdAt,
      needsWorkspaceUpsert: !workspaceUnchanged,
      needsPlaceMark: !placeUnchanged,
    })
  }

  if (pending.length === 0) return 0

  try {
    await account.store.sql.transaction(async (tx) => {
      for (const item of pending) {
        if (item.needsWorkspaceUpsert) {
          await account.store.upsertPulledWorkspaceAsync(
            {
              accountId,
              id: item.id,
              name: item.name,
              ...(item.avatar !== undefined ? { avatar: item.avatar } : {}),
              ownerId: item.ownerId,
              role: item.role,
              createdAt: item.createdAt,
            },
            tx,
          )
        }
        if (item.needsPlaceMark) {
          if (cloudBridge?.markCloudWorkspaceInTxAsync) {
            await cloudBridge.markCloudWorkspaceInTxAsync(item.id, tx)
          } else {
            cloudBridge?.markCloudWorkspace(item.id)
          }
        }
      }
    })
    return pending.length
  } catch (error) {
    account.store.clearCaches()
    for (const item of pending) {
      if (item.needsPlaceMark) cloudBridge?.invalidateWorkspacePlaceCache?.(item.id)
    }
    throw error
  }
}
