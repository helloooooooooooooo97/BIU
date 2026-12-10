import { create } from 'zustand'
import { readStorageString, removeStorageKey, writeStorageString } from '@biu/web-client/client-storage'
import { emitAppEvent, onAppEvent } from '@biu/web-client/app-events'
import { apiFetch, ApiHttpError, registerApiRequestInterceptor } from '@biu/web-client/api-client'
import { callApi, type CallApiOptions } from '@biu/web-client/typed-api'
import { KeyedSingleflight, registerWorkspaceCache } from '@biu/web-client/cache'
import { t } from '@biu/public-i18n'
import {
  ACCOUNT_CONTRACTS,
  type ApiContract,
  type ContractBody,
  type ContractResponse,
} from '@biu/types/api-contracts'
import './locales/index.ts'
import { clearWorkspaceId, readWorkspaceId, writeSessionWorkspaceId } from './tenant-fetch.ts'

export const ACCOUNT_KEY = 'biu.account.token'
/** 校验失败后的重试间隔（ms）：退避三次，覆盖 dev server 重启的窗口。 */
export const VERIFY_RETRY_DELAYS = [400, 1200, 3000] as const

export type CollabWorkspace = {
  id: string
  name: string
  avatar?: string
  role: string
  location?: 'device' | 'cloud'
  memberKind?: string
}
export type CloudAccountSummary = {
  id: string
  email?: string
  name?: string
  avatar?: string
  origin?: string
  active?: boolean
}
export type ShellAccountMe = {
  id: string
  email: string
  name: string
  avatar: string
  online: boolean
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
      img.onerror = () => reject(new Error(t('shell:error.readImageFailed')))
      img.src = url
    })
    const canvas = document.createElement('canvas')
    const size = 160
    canvas.width = size
    canvas.height = size
    const ctx = canvas.getContext('2d')
    if (!ctx) throw new Error(t('shell:error.cropAvatarFailed'))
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
    resetShellAccountStore()
  }
  if (typeof window !== 'undefined') emitAppEvent('biu:account-token', undefined)
}

export function workspaceRoleLabel(role: string) {
  if (role === 'owner') return t('shell:collab.role.owner')
  if (role === 'admin') return t('shell:collab.role.admin')
  if (role === 'viewer') return t('shell:collab.role.viewer')
  return t('shell:collab.role.member')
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
export type AccountFetchError = Error & {
  status?: number
  code?: string
  body?: { error?: string; code?: string }
}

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
    const err = new Error(bodyErr || t('shell:error.requestFailed')) as AccountFetchError
    err.status = error.status
    const bodyCode = typeof error.body?.code === 'string' && error.body.code ? error.body.code : undefined
    if (bodyCode) err.code = bodyCode
    if (error.body && typeof error.body === 'object') {
      err.body = error.body as { error?: string; code?: string }
    }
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
  const body = (await res.json().catch(() => ({}))) as { error?: string; code?: string }
  if (!res.ok) {
    // message 保持原样（调用方按文案判断），另附 status / code / body 供上层区分与多语言错误翻译。
    const err = new Error(body.error || t('shell:error.requestFailed')) as AccountFetchError
    err.status = res.status
    if (body.code) err.code = body.code
    err.body = body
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
const shellAccountCoreSingleflight = new KeyedSingleflight<string, ShellAccountStoreState>()
const shellAccountCloudSingleflight = new KeyedSingleflight<string, CloudAccountSummary[]>()

export interface ShellAccountStoreState {
  token: string
  workspaceScopeKey: string
  loaded: boolean
  loading: boolean
  cloudLoaded: boolean
  workspaces: CollabWorkspace[]
  activeWorkspaceId: string
  activeLocation: 'device' | 'cloud' | null
  me: ShellAccountMe | null
  cloudAccounts: CloudAccountSummary[]
}

const INITIAL_SHELL_ACCOUNT_STATE: ShellAccountStoreState = {
  token: '',
  workspaceScopeKey: '',
  loaded: false,
  loading: false,
  cloudLoaded: false,
  workspaces: [],
  activeWorkspaceId: '',
  activeLocation: null,
  me: null,
  cloudAccounts: [],
}

export const useShellAccountStore = create<ShellAccountStoreState>(() => ({ ...INITIAL_SHELL_ACCOUNT_STATE }))

let shellAccountStoreGen = 0

function resolveLocationFromState(
  workspaces: CollabWorkspace[],
  activeWorkspaceId: string,
  explicitLocation?: 'device' | 'cloud' | null,
): 'device' | 'cloud' | null {
  if (explicitLocation === 'cloud' || explicitLocation === 'device') return explicitLocation
  const current = workspaces.find((w) => w.id === activeWorkspaceId) ?? workspaces[0]
  if (current?.location === 'cloud') return 'cloud'
  if (current?.location === 'device') return 'device'
  return null
}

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

export function setShellAccountActiveWorkspace(workspaceId: string): void {
  const nextId = workspaceId.trim()
  if (!nextId) return
  useShellAccountStore.setState((prev) => {
    const nextLocation = resolveLocationFromState(prev.workspaces, nextId, null) ?? prev.activeLocation
    if (prev.activeWorkspaceId === nextId && prev.activeLocation === nextLocation) return prev
    return {
      ...prev,
      workspaceScopeKey: nextId,
      activeWorkspaceId: nextId,
      activeLocation: nextLocation,
    }
  })
}

export function patchShellAccountWorkspaceMeta(detail: {
  workspaceId?: string
  name?: string
  avatar?: string
}): void {
  if (!detail?.workspaceId) return
  useShellAccountStore.setState((prev) => {
    let changed = false
    const workspaces = prev.workspaces.map((row) => {
      if (row.id !== detail.workspaceId) return row
      const nextName = detail.name !== undefined ? detail.name : row.name
      const nextAvatar = detail.avatar !== undefined ? detail.avatar : row.avatar
      if (nextName === row.name && nextAvatar === row.avatar) return row
      changed = true
      return {
        ...row,
        ...(detail.name !== undefined ? { name: detail.name } : {}),
        ...(detail.avatar !== undefined ? { avatar: detail.avatar } : {}),
      }
    })
    return changed ? { ...prev, workspaces } : prev
  })
}

export function resetShellAccountStore(): void {
  shellAccountStoreGen += 1
  shellAccountCoreSingleflight.clear()
  shellAccountCloudSingleflight.clear()
  useShellAccountStore.setState({ ...INITIAL_SHELL_ACCOUNT_STATE })
}

/**
 * Unified singleflight loader for `/api/account/workspaces`, `/api/account/active`, `/api/account/me`,
 * and optionally `/api/account/cloud`, shared by `ShellWorkspaceSwitcher`, `DataSidebar`,
 * `useActiveWorkspaceLocation`, and `useActiveWorkspaceAvatar`.
 */
export async function refreshShellAccountStore(opts?: {
  token?: string
  fresh?: boolean
  includeCloud?: boolean
}): Promise<ShellAccountStoreState> {
  const token = (opts?.token ?? readAccountToken()).trim()
  if (!token) {
    if (useShellAccountStore.getState().token || useShellAccountStore.getState().loaded) {
      resetShellAccountStore()
    }
    return useShellAccountStore.getState()
  }
  const scopeWs = readWorkspaceId()
  const flightKey = `${token}\0${scopeWs}`
  const cur = useShellAccountStore.getState()
  const coreReady = !opts?.fresh && cur.loaded && cur.token === token && cur.workspaceScopeKey === scopeWs

  const loadCloud = async (): Promise<CloudAccountSummary[]> => {
    if (!opts?.includeCloud) return useShellAccountStore.getState().cloudAccounts
    const stateNow = useShellAccountStore.getState()
    if (!opts?.fresh && stateNow.cloudLoaded && stateNow.token === token) {
      return stateNow.cloudAccounts
    }
    const startGen = shellAccountStoreGen
    return shellAccountCloudSingleflight.run(
      token,
      async () => {
        const cloud = (await accountFetch(token, '/api/account/cloud').catch(() => ({}))) as {
          accounts?: CloudAccountSummary[]
        }
        const accounts = Array.isArray(cloud.accounts) ? cloud.accounts : []
        if (shellAccountStoreGen === startGen && readAccountToken().trim() === token) {
          useShellAccountStore.setState({ cloudAccounts: accounts, cloudLoaded: true })
        }
        return accounts
      },
      { fresh: opts?.fresh, shareInflightWhenFresh: true, holdMs: ACCOUNT_ME_HOLD_MS },
    )
  }

  const loadCore = async (): Promise<ShellAccountStoreState> => {
    if (coreReady) return useShellAccountStore.getState()
    const startGen = shellAccountStoreGen
    return shellAccountCoreSingleflight.run(
      flightKey,
      async () => {
        useShellAccountStore.setState((prev) => (prev.loading ? prev : { ...prev, loading: true }))
        try {
          const workspacesPromise = accountFetch(token, '/api/account/workspaces') as Promise<{
            workspaces?: CollabWorkspace[]
          }>
          const activePromise = (
            accountFetch(token, '/api/account/active') as Promise<{
              workspaceId?: string
              location?: 'device' | 'cloud'
            }>
          ).then((current) => {
            if (shellAccountStoreGen === startGen) {
              const activeWorkspaceId = String(current.workspaceId ?? '').trim()
              if (activeWorkspaceId) writeSessionWorkspaceId(activeWorkspaceId)
              useShellAccountStore.setState((prev) => {
                const activeLocation =
                  resolveLocationFromState(prev.workspaces, activeWorkspaceId, current.location ?? null) ??
                  prev.activeLocation
                if (prev.activeWorkspaceId === activeWorkspaceId && prev.activeLocation === activeLocation) {
                  return prev
                }
                return {
                  ...prev,
                  token,
                  activeWorkspaceId,
                  activeLocation,
                }
              })
            }
            return current
          })
          const mePromise = (
            getAccountMe(token) as Promise<{
              id?: string
              email?: string
              name?: string
              avatar?: string
              online?: boolean
            }>
          ).then((me) => {
            if (shellAccountStoreGen === startGen) {
              const parsedMe: ShellAccountMe = {
                id: String(me.id ?? ''),
                email: String(me.email ?? ''),
                name: String(me.name ?? ''),
                avatar: String(me.avatar ?? ''),
                online: me.online === true,
              }
              useShellAccountStore.setState((prev) => ({
                ...prev,
                token,
                me: parsedMe,
              }))
            }
            return me
          })
          const [listed, current, me] = await Promise.all([workspacesPromise, activePromise, mePromise])
          if (shellAccountStoreGen !== startGen) return useShellAccountStore.getState()
          const workspaces = Array.isArray(listed.workspaces) ? listed.workspaces : []
          const activeWorkspaceId = String(current.workspaceId ?? '').trim()
          if (activeWorkspaceId) writeSessionWorkspaceId(activeWorkspaceId)
          const activeLocation = resolveLocationFromState(workspaces, activeWorkspaceId, current.location ?? null)
          const parsedMe: ShellAccountMe = {
            id: String(me.id ?? ''),
            email: String(me.email ?? ''),
            name: String(me.name ?? ''),
            avatar: String(me.avatar ?? ''),
            online: me.online === true,
          }
          useShellAccountStore.setState((prev) => ({
            ...prev,
            token,
            workspaceScopeKey: scopeWs,
            loaded: true,
            loading: false,
            workspaces,
            activeWorkspaceId,
            activeLocation,
            me: parsedMe,
          }))
          return useShellAccountStore.getState()
        } catch {
          if (shellAccountStoreGen === startGen) {
            useShellAccountStore.setState((prev) => ({
              ...prev,
              token,
              workspaceScopeKey: scopeWs,
              loaded: true,
              loading: false,
              workspaces: [],
            }))
          }
          return useShellAccountStore.getState()
        }
      },
      { fresh: opts?.fresh, shareInflightWhenFresh: true, holdMs: ACCOUNT_ME_HOLD_MS },
    )
  }

  if (opts?.includeCloud) {
    await Promise.all([loadCore(), loadCloud()])
    return useShellAccountStore.getState()
  }
  return loadCore()
}

export function ensureShellAccountStore(opts?: { includeCloud?: boolean }): Promise<ShellAccountStoreState> {
  return refreshShellAccountStore({ includeCloud: opts?.includeCloud, fresh: false })
}

if (typeof window !== 'undefined') {
  onAppEvent('biu:workspace-meta', (detail) => {
    if (!detail?.workspaceId) {
      void refreshShellAccountStore({ fresh: true })
      return
    }
    patchShellAccountWorkspaceMeta(detail)
  })
}

export function resetAccountMeGet() {
  accountMeSingleflight.clear()
  resetShellAccountStore()
}

registerWorkspaceCache('shell-account-me', () => {
  accountMeSingleflight.clear()
  shellAccountCoreSingleflight.clear()
  shellAccountCloudSingleflight.clear()
})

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
