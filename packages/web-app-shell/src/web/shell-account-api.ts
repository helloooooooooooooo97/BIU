import { readStorageString, removeStorageKey, writeStorageString } from '@biu/biu-ui/client-storage'
import { emitAppEvent } from '@biu/biu-ui/app-events'
import { apiFetch, ApiHttpError, registerApiRequestInterceptor } from '@biu/biu-ui/api-client'
import { callApi, type CallApiOptions } from '@biu/biu-ui/typed-api'
import { KeyedSingleflight, registerWorkspaceCache } from '@biu/biu-ui/cache'
import {
  ACCOUNT_CONTRACTS,
  type ApiContract,
  type ContractBody,
  type ContractResponse,
} from '@biu/types/api-contracts'
import { clearWorkspaceId, readWorkspaceId } from './tenant-fetch.ts'

export const ACCOUNT_KEY = 'biu.account.token'
/** 校验失败后的重试间隔（ms）：退避三次，覆盖 dev server 重启的窗口。 */
export const VERIFY_RETRY_DELAYS = [400, 1200, 3000] as const

export type CollabWorkspace = {
  id: string
  name: string
  avatar?: string
  role: string
  location?: 'device' | 'cloud'
}
export type CollabMember = { id: string; name: string; email?: string; avatar?: string; role: string }
export type CollabPresence = { accountId: string; name: string; collection: string; recordId: string }

export function isLandingPreview() {
  return typeof window !== 'undefined' && new URLSearchParams(window.location.search).get('landingPreview') === '1'
}

if (typeof window !== 'undefined') {
  registerApiRequestInterceptor((_path, init) => {
    const preview = isLandingPreview()
    const token = preview ? '' : (readStorageString(ACCOUNT_KEY) ?? '')
    const workspaceId = preview ? '' : readWorkspaceId()
    if (!token && !workspaceId && !preview) return init
    const headers = new Headers(init.headers)
    if (token && !headers.has('authorization')) headers.set('authorization', `Bearer ${token}`)
    if (workspaceId && !headers.has('x-biu-workspace-id')) headers.set('x-biu-workspace-id', workspaceId)
    return { ...init, credentials: preview ? 'omit' : init.credentials, headers }
  })
}

export async function readAvatarFile(file: File) {
  const url = URL.createObjectURL(file)
  try {
    const image = await new Promise<HTMLImageElement>((resolve, reject) => {
      const img = new Image()
      img.onload = () => resolve(img)
      img.onerror = () => reject(new Error('无法读取图片'))
      img.src = url
    })
    const canvas = document.createElement('canvas')
    const size = 160
    canvas.width = size
    canvas.height = size
    const ctx = canvas.getContext('2d')
    if (!ctx) throw new Error('无法裁切头像')
    const edge = Math.min(image.width, image.height)
    ctx.drawImage(image, (image.width - edge) / 2, (image.height - edge) / 2, edge, edge, 0, 0, size, size)
    return canvas.toDataURL('image/jpeg', 0.84)
  } finally {
    URL.revokeObjectURL(url)
  }
}

function bridgeLegacyAccountCookie() {
  if (typeof localStorage === 'undefined' || typeof document === 'undefined') return
  const token = readStorageString(ACCOUNT_KEY) ?? ''
  if (token) document.cookie = `biu_legacy_account=${encodeURIComponent(token)}; Path=/; SameSite=Strict`
}

bridgeLegacyAccountCookie()

export function readAccountToken() {
  if (typeof localStorage === 'undefined') return ''
  if (isLandingPreview()) return ''
  return readStorageString(ACCOUNT_KEY) ?? ''
}

export function writeAccountToken(next: string) {
  if (!next && typeof window !== 'undefined') {
    void callApi(ACCOUNT_CONTRACTS.logout, { allowEmptyResponse: true }).catch((error) => {
      console.warn('[shell] logout request failed', error)
    })
  }
  if (next) writeStorageString(ACCOUNT_KEY, next)
  else {
    removeStorageKey(ACCOUNT_KEY)
    clearWorkspaceId()
  }
  if (typeof window !== 'undefined') emitAppEvent('biu:account-token', undefined)
}

export function workspaceRoleLabel(role: string) {
  if (role === 'owner') return '所有者'
  if (role === 'admin') return '管理员'
  if (role === 'viewer') return '访客'
  return '成员'
}

export function canManageWorkspaceRole(role: string | undefined) {
  return role === 'owner' || role === 'admin'
}

/** 进入一个空间时打开最近更新的会话。没有会话时回到首页。 */
export function defaultSessionPath(sessions: Array<{ id?: string; updatedAt?: number }>) {
  let best: { id: string; updatedAt: number } | undefined
  for (const item of sessions) {
    if (!item.id) continue
    const updatedAt = Number(item.updatedAt) || 0
    if (!best || updatedAt > best.updatedAt || (updatedAt === best.updatedAt && item.id.localeCompare(best.id) < 0)) {
      best = { id: item.id, updatedAt }
    }
  }
  return best ? `/agents/${encodeURIComponent(best.id)}` : '/'
}

/** 带 HTTP 状态码的请求错误，用于区分「凭证失效」和「网络/服务故障」。 */
export type AccountFetchError = Error & { status?: number }

/** 只有这两个状态码才算凭证真的失效，此时才应该清 token。 */
export function isAuthFailure(err: unknown): boolean {
  const status = (err as AccountFetchError | null)?.status
  return status === 401 || status === 403
}

function buildAccountHeaders(token: string, extra?: HeadersInit): Headers {
  const workspaceId = isLandingPreview() ? '' : readWorkspaceId()
  const headers = new Headers(extra)
  if (!headers.has('content-type')) headers.set('content-type', 'application/json')
  if (token && !headers.has('authorization')) headers.set('authorization', `Bearer ${token}`)
  if (workspaceId && !headers.has('x-biu-workspace-id')) headers.set('x-biu-workspace-id', workspaceId)
  return headers
}

function toAccountFetchError(error: unknown): never {
  if (error instanceof ApiHttpError) {
    const bodyErr = typeof error.body?.error === 'string' && error.body.error ? error.body.error : ''
    const err = new Error(bodyErr || '请求失败') as AccountFetchError
    err.status = error.status
    throw err
  }
  throw error
}

export async function callAccountApi<C extends ApiContract>(
  token: string,
  contract: C,
  opts?: CallApiOptions<C>,
): Promise<ContractResponse<C>> {
  const merged = {
    ...(opts ?? {}),
    headers: buildAccountHeaders(token, opts?.headers),
  } as CallApiOptions<C>
  try {
    return await (callApi as (c: C, o?: CallApiOptions<C>) => Promise<ContractResponse<C>>)(contract, merged)
  } catch (error) {
    toAccountFetchError(error)
  }
}

export async function accountFetch(token: string, path: string, init?: RequestInit) {
  const res = await apiFetch(path, {
    ...init,
    headers: buildAccountHeaders(token, init?.headers),
  })
  const body = (await res.json().catch(() => ({}))) as { error?: string }
  if (!res.ok) {
    // message 保持原样（调用方按文案判断），另附 status 供上层区分。
    const err = new Error(body.error || '请求失败') as AccountFetchError
    err.status = res.status
    throw err
  }
  return body as Record<string, unknown>
}

export async function loginAccountApi(
  body: ContractBody<typeof ACCOUNT_CONTRACTS.login>,
): Promise<ContractResponse<typeof ACCOUNT_CONTRACTS.login>> {
  return callAccountApi('', ACCOUNT_CONTRACTS.login, { body })
}

export async function registerAccountApi(
  body: ContractBody<typeof ACCOUNT_CONTRACTS.register>,
): Promise<ContractResponse<typeof ACCOUNT_CONTRACTS.register>> {
  return callAccountApi('', ACCOUNT_CONTRACTS.register, { body })
}

export async function getActiveWorkspaceApi(
  token: string,
): Promise<ContractResponse<typeof ACCOUNT_CONTRACTS.getActiveWorkspace>> {
  return callAccountApi(token, ACCOUNT_CONTRACTS.getActiveWorkspace)
}

export async function setActiveWorkspaceApi(
  token: string,
  workspaceId: string,
): Promise<ContractResponse<typeof ACCOUNT_CONTRACTS.setActiveWorkspace>> {
  return callAccountApi(token, ACCOUNT_CONTRACTS.setActiveWorkspace, { body: { workspaceId } })
}

export async function listWorkspacesApi(
  token: string,
): Promise<ContractResponse<typeof ACCOUNT_CONTRACTS.listWorkspaces>> {
  return callAccountApi(token, ACCOUNT_CONTRACTS.listWorkspaces)
}

export async function createWorkspaceApi(
  token: string,
  body: ContractBody<typeof ACCOUNT_CONTRACTS.createWorkspace>,
): Promise<ContractResponse<typeof ACCOUNT_CONTRACTS.createWorkspace>> {
  return callAccountApi(token, ACCOUNT_CONTRACTS.createWorkspace, { body })
}

export async function acceptWorkspaceInviteApi(
  token: string,
  inviteToken: string,
): Promise<ContractResponse<typeof ACCOUNT_CONTRACTS.acceptInvite>> {
  return callAccountApi(token, ACCOUNT_CONTRACTS.acceptInvite, { params: { token: inviteToken } })
}

export async function getCloudStatusApi(
  token: string,
): Promise<ContractResponse<typeof ACCOUNT_CONTRACTS.getCloudStatus>> {
  return callAccountApi(token, ACCOUNT_CONTRACTS.getCloudStatus)
}

const ACCOUNT_ME_HOLD_MS = 400
const accountMeSingleflight = new KeyedSingleflight<string, Record<string, unknown>>()

/** One in-flight GET /api/account/me for AuthGate and the workspace switcher. */
export async function getAccountMe(token: string): Promise<Record<string, unknown>> {
  return accountMeSingleflight.run(
    token,
    () => callAccountApi(token, ACCOUNT_CONTRACTS.me) as Promise<Record<string, unknown>>,
    {
      holdMs: ACCOUNT_ME_HOLD_MS,
    },
  )
}

export function resetAccountMeGet() {
  accountMeSingleflight.clear()
}

registerWorkspaceCache('shell-account-me', resetAccountMeGet)

const WORKSPACE_SWITCH_TIMEOUT_MS = 4000

export function withSwitchTimeout<T>(promise: Promise<T>, ms = WORKSPACE_SWITCH_TIMEOUT_MS): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error('workspace switch timeout')), ms)
    promise.then(
      (value) => {
        clearTimeout(timer)
        resolve(value)
      },
      (error) => {
        clearTimeout(timer)
        reject(error)
      },
    )
  })
}
