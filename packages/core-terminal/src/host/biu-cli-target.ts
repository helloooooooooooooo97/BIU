import type { IncomingMessage } from 'node:http'
import type { CloudBridgePort } from '@biu/host-runtime/ports'
import { normalizeBiuHostUrl, type TerminalBiuCliTarget } from './shell-env.ts'

/**
 * Host-side dependencies used to resolve which BIU workspace a freshly opened built-in terminal
 * should point the `biu` CLI at. Everything is optional so the resolver degrades to "inject
 * nothing" instead of guessing.
 */
export interface BiuCliTargetDeps {
  /** Validate a local desktop session token (`AccountStorePort.accountByTokenAsync`). */
  accountByToken?: (token: string) => Promise<{ id: string } | null | undefined>
  /** Desktop-only cloud bridge (`desktop-cloud-link`): absent in cloud profiles. */
  cloudBridge?: Pick<CloudBridgePort, 'workspaceLocation' | 'resolveCloudTarget'> | null
  /** Host active workspace pointer, used when the browser did not name a workspace. */
  activeWorkspaceId?: (accountId?: string) => Promise<string | null | undefined> | string | null | undefined
  /**
   * Local workspace membership check (`AccountStorePort.isMemberAsync`). Used to drop stale/invalid
   * requested ids (e.g. a legacy client sending `"default"`) instead of injecting them and hitting
   * `403` later. Never consulted for cloud-linked workspaces (they live on the remote origin).
   */
  isMember?: (accountId: string, workspaceId: string) => Promise<boolean> | boolean
  /** Port the local host listens on (from `http/ready`), used when the request socket has none. */
  localPort?: () => number | undefined
}

/** Extract the local session token from `Authorization: Bearer …` or the `biu_account` cookie. */
export function requestBearerToken(req: Pick<IncomingMessage, 'headers'> | undefined): string {
  const headers = req?.headers ?? {}
  const rawAuth = headers.authorization
  const auth = String((Array.isArray(rawAuth) ? rawAuth[0] : rawAuth) ?? '')
  const match = /^Bearer\s+(\S+)$/i.exec(auth.trim())
  if (match?.[1]) return match[1]
  const rawCookie = headers.cookie
  const cookie = String((Array.isArray(rawCookie) ? rawCookie.join(';') : rawCookie) ?? '')
  for (const name of ['biu_account', 'biu_legacy_account']) {
    const part = cookie
      .split(';')
      .map((item) => item.trim())
      .find((item) => item.startsWith(`${name}=`))
    if (!part) continue
    try {
      const value = decodeURIComponent(part.slice(name.length + 1)).trim()
      if (value) return value
    } catch {
      /* malformed cookie value */
    }
  }
  return ''
}

function requestLocalPort(req: Pick<IncomingMessage, 'socket'> | undefined): number | undefined {
  const port = req?.socket?.localPort
  return typeof port === 'number' && Number.isInteger(port) && port > 0 && port < 65536 ? port : undefined
}

function isCloudWorkspace(bridge: BiuCliTargetDeps['cloudBridge'], workspaceId: string): boolean {
  try {
    return Boolean(bridge && workspaceId && bridge.workspaceLocation(workspaceId) === 'cloud')
  } catch {
    return false
  }
}

/** Cloud-linked ids are always accepted (checked first); local ids must pass `isMember` when it is available. */
async function isUsableWorkspace(accountId: string, workspaceId: string, deps: BiuCliTargetDeps): Promise<boolean> {
  if (!workspaceId) return false
  if (isCloudWorkspace(deps.cloudBridge, workspaceId)) return true
  if (!accountId || !deps.isMember) return true
  try {
    return Boolean(await deps.isMember(accountId, workspaceId))
  } catch {
    return false
  }
}

async function pickWorkspaceId(
  accountId: string,
  requestedWorkspaceId: string | undefined,
  deps: BiuCliTargetDeps,
): Promise<string> {
  const requested = requestedWorkspaceId?.trim() ?? ''
  if (requested && (await isUsableWorkspace(accountId, requested, deps))) return requested
  if (!deps.activeWorkspaceId) return ''
  let active = ''
  try {
    active = String((await deps.activeWorkspaceId(accountId || undefined)) ?? '').trim()
  } catch {
    active = ''
  }
  return active && (await isUsableWorkspace(accountId, active, deps)) ? active : ''
}

/**
 * Validate the workspace id a terminal request names: returns it when usable (cloud-linked, or a
 * local workspace the requester is a member of), else the requester's active workspace when usable,
 * else `undefined` so downstream consumers default to the account's active workspace.
 */
export async function resolveValidatedWorkspaceId(
  req: Pick<IncomingMessage, 'headers'> | undefined,
  requestedWorkspaceId: string | undefined,
  deps: BiuCliTargetDeps,
): Promise<string | undefined> {
  try {
    const token = requestBearerToken(req)
    let accountId = ''
    if (token && deps.accountByToken) {
      try {
        accountId = (await deps.accountByToken(token))?.id?.trim() ?? ''
      } catch {
        accountId = ''
      }
    }
    return (await pickWorkspaceId(accountId, requestedWorkspaceId, deps)) || undefined
  } catch {
    return undefined
  }
}

/**
 * Resolve the `{ hostUrl, token, workspaceId }` a built-in terminal session should inject:
 *
 * - **Cloud workspace** (desktop viewing a workspace linked through `desktop-cloud-link`): the linked
 *   cloud origin, the cloud session token stored by the bridge for the requesting local account, and
 *   the cloud workspace id. Requires an authenticated local session; otherwise nothing is injected.
 * - **Local workspace**: `http://127.0.0.1:<port>` of this host, the requester's own validated local
 *   session token (omitted when unauthenticated), and the workspace id.
 *
 * Never throws; returns `null` when no trustworthy target can be derived.
 */
export async function resolveBiuCliTarget(
  req: Pick<IncomingMessage, 'headers' | 'socket'> | undefined,
  requestedWorkspaceId: string | undefined,
  deps: BiuCliTargetDeps,
): Promise<TerminalBiuCliTarget | null> {
  try {
    const token = requestBearerToken(req)
    let accountId = ''
    if (token && deps.accountByToken) {
      try {
        accountId = (await deps.accountByToken(token))?.id?.trim() ?? ''
      } catch {
        accountId = ''
      }
    }
    const workspaceId = await pickWorkspaceId(accountId, requestedWorkspaceId, deps)

    const bridge = deps.cloudBridge
    if (workspaceId && bridge && isCloudWorkspace(bridge, workspaceId)) {
      if (!accountId) return null
      const remote = bridge.resolveCloudTarget(workspaceId, accountId)
      const hostUrl = normalizeBiuHostUrl(remote?.origin)
      const remoteToken = remote?.token?.trim()
      if (!remote || !hostUrl || !remoteToken) return null
      return { mode: 'cloud', hostUrl, token: remoteToken, workspaceId: remote.workspaceId?.trim() || workspaceId }
    }

    const port = requestLocalPort(req) ?? deps.localPort?.()
    if (!port) return null
    return {
      mode: 'local',
      hostUrl: `http://127.0.0.1:${port}`,
      ...(accountId ? { token } : {}),
      ...(workspaceId ? { workspaceId } : {}),
    }
  } catch {
    return null
  }
}
