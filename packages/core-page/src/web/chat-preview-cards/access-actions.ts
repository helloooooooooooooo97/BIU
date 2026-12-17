import { emitAppEvent } from '@biu/web-client/app-events'
import { callApiResult } from '@biu/web-client/typed-api'
import { AUTHZ_CONTRACTS, FSDB_CONTRACTS } from '@biu/types/api-contracts'
import { tPage } from '../locales/index.ts'
import type { GrantRole } from './types.ts'

export async function submitAccessRequest(collection: string, recordId: string, requestedRole: GrantRole = 'editor') {
  const res = await callApiResult(AUTHZ_CONTRACTS.createAccessRequest, {
    body: {
      collection,
      recordId,
      requestedRole,
      note: tPage('accessRequest.noteFromChat'),
    },
    allowEmptyResponse: true,
  })
  if (!res.ok) {
    const errMsg = typeof res.body.error === 'string' && res.body.error ? res.body.error : tPage('accessRequest.submitFailed')
    throw new Error(errMsg)
  }
}

async function resolveWorkspaceMemberContact(
  accountId: string,
): Promise<{ email: string; collaboratorKind: 'internal' | 'external' } | null> {
  const cleanId = accountId.trim()
  if (!cleanId) return null
  const parseRow = (row: Record<string, unknown> | undefined) => {
    const email = String(row?.email ?? '').trim()
    if (!email) return null
    const kind = String(row?.membershipKind ?? row?.member_kind ?? 'member').trim()
    return {
      email,
      collaboratorKind: (kind === 'member' ? 'internal' : 'external') as 'internal' | 'external',
    }
  }
  try {
    const readRes = await callApiResult(FSDB_CONTRACTS.read, {
      query: { path: `/workspace-members/${cleanId}` },
      allowEmptyResponse: true,
    })
    if (readRes.ok) {
      const readBody = readRes.data as { value?: Record<string, unknown> }
      const hit = parseRow(readBody.value)
      if (hit) return hit
    }
  } catch {
    /* fallback to list */
  }
  try {
    const listRes = await callApiResult(FSDB_CONTRACTS.list, {
      query: { path: '/workspace-members', limit: 200 },
      allowEmptyResponse: true,
    })
    if (listRes.ok) {
      const listBody = listRes.data as { items?: Array<Record<string, unknown>> }
      const matched = (listBody.items ?? []).find((item) => String(item.id ?? '').trim() === cleanId)
      const hit = parseRow(matched)
      if (hit) return hit
    }
  } catch {
    /* ignore */
  }
  return null
}

export async function grantRecordFromChat(payload: {
  collection: string
  recordId: string
  role: GrantRole
  channelId?: string
  accountId?: string
}) {
  const res = await callApiResult(AUTHZ_CONTRACTS.grantRecordAccess, {
    body: payload,
    allowEmptyResponse: true,
  })
  if (!res.ok) {
    const errMsg = typeof res.body.error === 'string' && res.body.error ? res.body.error : tPage('grant.failed')
    // 兼容尚未重启/升级到 accountId 路由的后端：自动反查 /workspace-members 邮箱并降级按 email 授权
    if (payload.accountId && res.status === 400 && (errMsg.includes('邮箱') || errMsg.toLowerCase().includes('email'))) {
      const contact = await resolveWorkspaceMemberContact(payload.accountId)
      if (contact) {
        const retryRes = await callApiResult(AUTHZ_CONTRACTS.grantRecordAccess, {
          body: {
            collection: payload.collection,
            recordId: payload.recordId,
            role: payload.role,
            email: contact.email,
            collaboratorKind: contact.collaboratorKind,
          },
          allowEmptyResponse: true,
        })
        if (retryRes.ok) {
          if (typeof window !== 'undefined') {
            emitAppEvent('fsdb:change')
          }
          return
        }
        const retryErr = typeof retryRes.body.error === 'string' && retryRes.body.error ? retryRes.body.error : errMsg
        throw new Error(retryErr)
      }
    }
    throw new Error(errMsg)
  }
  if (typeof window !== 'undefined') {
    emitAppEvent('fsdb:change')
  }
}
