import { useEffect, useState } from 'react'
import { onAppEvents } from '@biu/web-client/app-events'
import { apiJson } from '@biu/web-client/api-client'
import { buildContractPath, callApi, callApiResult } from '@biu/web-client/typed-api'
import { ACCOUNT_CONTRACTS, AUTHZ_CONTRACTS } from '@biu/types/api-contracts'
import type { AccessExplanation } from '../access-explanation.ts'
import { withClientTabHeaders } from './db-client.ts'
import { registerWorkspaceCache } from './workspace-client-store.ts'

const AUTHZ_DEDUPE_HOLD_MS = 400

export type ViewerIdentity = {
  accountId: string
  name: string
  avatar: string
  isAdmin: boolean
  hostOnline: boolean
}

const EMPTY_VIEWER: ViewerIdentity = {
  accountId: '',
  name: '',
  avatar: '',
  isAdmin: false,
  hostOnline: false,
}

let cachedViewerIdentity: ViewerIdentity | null = null
let viewerIdentityPromise: Promise<ViewerIdentity> | null = null
let viewerIdentityGen = 0

export function invalidateViewerIdentityCache() {
  viewerIdentityGen += 1
  cachedViewerIdentity = null
  viewerIdentityPromise = null
}

registerWorkspaceCache('authz-viewer-identity', invalidateViewerIdentityCache)

export async function loadViewerIdentity(opts: { fresh?: boolean } = {}): Promise<ViewerIdentity> {
  if (!opts.fresh && cachedViewerIdentity) return cachedViewerIdentity
  if (!opts.fresh && viewerIdentityPromise) return viewerIdentityPromise
  const gen = viewerIdentityGen
  const req = Promise.all([
    callApiResult(ACCOUNT_CONTRACTS.me).then((res) => (res.ok ? res.data : null)).catch(() => null),
    callApiResult(ACCOUNT_CONTRACTS.getWorkspaceProfile).then((res) => (res.ok ? res.data : null)).catch(() => null),
  ])
    .then(([me, wp]) => {
      const meObj = me as {
        id?: string
        name?: string
        avatar?: string
        online?: boolean
        account?: { id?: string } | null
        workspace?: { role?: string } | null
      } | null
      const wpObj = wp as {
        accountId?: string
        name?: string
        fallbackName?: string
        avatar?: string
      } | null
      const role = String(meObj?.workspace?.role ?? '')
      const next: ViewerIdentity = {
        accountId: String(wpObj?.accountId ?? meObj?.id ?? meObj?.account?.id ?? '').trim(),
        name: String(wpObj?.name || wpObj?.fallbackName || meObj?.name || '').trim(),
        avatar: wpObj ? String(wpObj.avatar ?? '').trim() : String(meObj?.avatar ?? '').trim(),
        isAdmin: role === 'owner' || role === 'admin',
        hostOnline: meObj?.online === true,
      }
      if (viewerIdentityGen === gen) cachedViewerIdentity = next
      return next
    })
    .catch(() => EMPTY_VIEWER)
    .finally(() => {
      if (viewerIdentityPromise === req) viewerIdentityPromise = null
    })
  viewerIdentityPromise = req
  return req
}

export function useViewerIdentity(enabled = true): ViewerIdentity {
  const [identity, setIdentity] = useState<ViewerIdentity>(() => cachedViewerIdentity ?? EMPTY_VIEWER)

  useEffect(() => {
    if (!enabled) return
    let alive = true
    const sync = (fresh = false) => {
      void loadViewerIdentity({ fresh }).then((next) => {
        if (alive) setIdentity(next)
      })
    }
    sync(false)
    const off = onAppEvents(['biu:account-token', 'biu:workspace-profile', 'biu:workspace-switch'], () => {
      invalidateViewerIdentityCache()
      sync(true)
    })
    return () => {
      alive = false
      off()
    }
  }, [enabled])

  return identity
}

export type MemberViewSummary = {
  id: string
  name: string
  isLocked: boolean
  memberCount: number
  grantCount?: number
}

export type AuthzChannelSummary = {
  id: string
  name: string
  memberCount: number
  accessMode: 'private' | 'workspace'
  grantCount?: number
}

export function fetchRecordShare<T>(
  collection: string,
  recordId: string,
  opts?: { fresh?: boolean; includeStats?: boolean },
): Promise<T> {
  const dedupe = {
    fresh: opts?.fresh,
    dedupeHoldMs: AUTHZ_DEDUPE_HOLD_MS,
    shareInflightWhenFresh: true,
  }
  if (opts?.includeStats) {
    const path = buildContractPath(AUTHZ_CONTRACTS.getShare.path, undefined, {
      kind: 'record',
      collection,
      recordId,
      includeStats: '1',
    })
    return apiJson<T>(path, undefined, dedupe)
  }
  return callApi(AUTHZ_CONTRACTS.getShare, {
    query: { kind: 'record', collection, recordId },
    dedupe,
  }) as Promise<T>
}

export function saveRecordShare<T>(payload: {
  collection: string
  recordId: string
  password?: string | null
  enabled?: boolean
  sharePlugins?: boolean
  allowCopy?: boolean
}): Promise<T> {
  return callApi(AUTHZ_CONTRACTS.saveShare, {
    body: { kind: 'record', ...payload },
    headers: withClientTabHeaders(),
  }) as Promise<T>
}

export function fetchRecordAccess<T>(collection: string, recordId: string): Promise<T> {
  return callApi(AUTHZ_CONTRACTS.getRecordAccess, {
    query: { collection, recordId },
    dedupe: { dedupeHoldMs: AUTHZ_DEDUPE_HOLD_MS },
  }) as Promise<T>
}

export function grantRecordAccess(payload: {
  collection: string
  recordId: string
  role: string
  collaboratorKind?: 'internal' | 'external'
  email?: string
  memberViewId?: string
  channelId?: string
}) {
  return callApi(AUTHZ_CONTRACTS.grantRecordAccess, { body: payload })
}

export function patchRecordAccess(payload: {
  collection: string
  recordId: string
  accessMode?: 'private' | 'members'
  memberDefaultRole?: 'viewer' | 'editor'
  inheritanceMode?: 'inherit' | 'custom'
}) {
  return callApi(AUTHZ_CONTRACTS.patchRecordAccess, { body: payload })
}

export function revokeRecordAccess(payload: {
  collection: string
  recordId: string
  subjectType: 'account' | 'member_view' | 'channel'
  subjectId: string
}) {
  return callApi(AUTHZ_CONTRACTS.revokeRecordAccess, { body: payload })
}

export function createGuestInvite(payload: {
  collection: string
  recordId: string
  role: 'viewer' | 'editor'
  expiresInHours: number
}) {
  return callApi(AUTHZ_CONTRACTS.createGuestInvite, { body: payload })
}

export function fetchAccessExplanation(params: {
  collection: string
  recordId: string
  tableLabel?: string
  roleHint?: string
}): Promise<AccessExplanation> {
  return callApi(AUTHZ_CONTRACTS.explainAccess, {
    query: {
      collection: params.collection,
      recordId: params.recordId,
      ...(params.tableLabel ? { tableLabel: params.tableLabel } : {}),
      ...(params.roleHint ? { role: params.roleHint } : {}),
    },
    dedupe: { fresh: true, dedupeHoldMs: AUTHZ_DEDUPE_HOLD_MS },
  }) as unknown as Promise<AccessExplanation>
}

export function fetchMemberViews(): Promise<{ views?: MemberViewSummary[]; channels?: AuthzChannelSummary[] }> {
  return callApi(AUTHZ_CONTRACTS.listMemberViews, {
    dedupe: { dedupeHoldMs: AUTHZ_DEDUPE_HOLD_MS },
  }) as Promise<{ views?: MemberViewSummary[]; channels?: AuthzChannelSummary[] }>
}

export function resolveMemberView<T = { id: string; name?: string; email?: string; avatar?: string }>(
  viewId: string,
): Promise<{ members?: T[] }> {
  return callApi(AUTHZ_CONTRACTS.resolveMemberView, {
    params: { viewId },
    dedupe: { dedupeHoldMs: AUTHZ_DEDUPE_HOLD_MS },
  }) as Promise<{ members?: T[] }>
}

export async function releaseMemberView(viewId: string, action: 'unlock' | 'delete', mode: string): Promise<boolean> {
  const res = await callApiResult(AUTHZ_CONTRACTS.releaseMemberView, {
    params: { viewId },
    body: { action, mode },
    allowEmptyResponse: true,
  })
  return res.ok
}

export function previewBatchPermissions(payloadJson: string): Promise<{
  totalCount?: number
  manageableCount?: number
  skippedCount?: number
}> {
  return callApi(AUTHZ_CONTRACTS.previewBatchPermissions, {
    body: JSON.parse(payloadJson) as unknown,
    headers: withClientTabHeaders(),
  })
}

export function applyBatchPermissions(payload: Record<string, unknown>): Promise<{
  error?: string
  updatedCount?: number
  skippedCount?: number
}> {
  return callApi(AUTHZ_CONTRACTS.applyBatchPermissions, {
    body: payload,
    headers: withClientTabHeaders(),
  })
}

export type AccessRequestRole = 'viewer' | 'commenter' | 'editor' | 'manager'
export type AccessRequestStatus = 'pending' | 'approved' | 'rejected' | 'cancelled'

export type AccessRequestItem = {
  id: string
  workspaceId: string
  collection: string
  recordId: string
  requesterId: string
  requesterName: string
  requesterEmail: string
  requesterAvatar?: string
  requesterMemberKind: 'member' | 'external' | 'guest'
  requestedRole: AccessRequestRole
  note: string
  status: AccessRequestStatus
  grantedRole?: AccessRequestRole
  handledBy?: string
  handledByName?: string
  handledAt?: number
  decisionNote?: string
  createdAt: number
  updatedAt: number
}

export function createAccessRequest(payload: {
  collection: string
  recordId: string
  requestedRole: AccessRequestRole
  note?: string
}): Promise<{ submitted: boolean; updated?: boolean; request?: AccessRequestItem | null }> {
  return callApi(AUTHZ_CONTRACTS.createAccessRequest, {
    body: payload,
  }) as Promise<{ submitted: boolean; updated?: boolean; request?: AccessRequestItem | null }>
}

export function fetchAccessRequests(params: {
  scope?: 'inbox' | 'mine'
  status?: AccessRequestStatus | 'all'
  collection?: string
  recordId?: string
  limit?: number
} = {}): Promise<{ items: AccessRequestItem[] }> {
  return callApi(AUTHZ_CONTRACTS.listAccessRequests, {
    query: {
      ...(params.scope ? { scope: params.scope } : {}),
      ...(params.status ? { status: params.status } : {}),
      ...(params.collection ? { collection: params.collection } : {}),
      ...(params.recordId ? { recordId: params.recordId } : {}),
      ...(params.limit ? { limit: params.limit } : {}),
    },
    dedupe: { fresh: true, dedupeHoldMs: AUTHZ_DEDUPE_HOLD_MS },
  }) as Promise<{ items: AccessRequestItem[] }>
}

export function decideAccessRequest(
  id: string,
  payload: { decision: 'approve' | 'reject'; grantedRole?: AccessRequestRole; decisionNote?: string },
): Promise<{ request: AccessRequestItem }> {
  return callApi(AUTHZ_CONTRACTS.decideAccessRequest, {
    params: { id },
    body: payload,
  }) as Promise<{ request: AccessRequestItem }>
}

export function cancelAccessRequest(id: string): Promise<{ request: AccessRequestItem }> {
  return callApi(AUTHZ_CONTRACTS.cancelAccessRequest, {
    params: { id },
  }) as Promise<{ request: AccessRequestItem }>
}
