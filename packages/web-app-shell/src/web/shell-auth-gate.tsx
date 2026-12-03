import './shell-auth.css'
import { lazy, Suspense, useEffect, useRef, useState, type ReactNode } from 'react'
import { onAppEvent } from '@biu/biu-ui/app-events'
import { apiFetch } from '@biu/biu-ui/api-client'
import { syncWorkspaceEndpoint } from '@biu/biu-ui/workspace-transport'
import { EyeIcon, EyeSlashIcon } from '@heroicons/react/16/solid'
import { BrandPrint, useBrandConfig } from './marketing-site/brand-mark.tsx'
import { clearWorkspaceId, writeWorkspaceId } from './tenant-fetch.ts'
import {
  VERIFY_RETRY_DELAYS,
  accountFetch,
  getAccountMe,
  isAuthFailure,
  isLandingPreview,
  readAccountToken,
  writeAccountToken,
  type CollabWorkspace,
} from './shell-account-api.ts'

const MarketingSite = lazy(() => import('./marketing-site/index.tsx').then((m) => ({ default: m.MarketingSite })))

function readAuthRoute(): 'login' | 'register' | null {
  if (typeof window === 'undefined') return null
  if (window.location.pathname === '/login') return 'login'
  if (window.location.pathname === '/register' || window.location.pathname === '/signup') return 'register'
  return null
}

function setBrowserPath(path: string, mode: 'push' | 'replace' = 'push') {
  if (typeof window === 'undefined' || window.location.pathname === path) return
  if (mode === 'replace') window.history.replaceState({}, '', path)
  else window.history.pushState({}, '', path)
  window.dispatchEvent(new PopStateEvent('popstate'))
}

export function AuthGate({ children }: { children: ReactNode }) {
  const brand = useBrandConfig()
  const initialRoute = readAuthRoute()
  const [token, setToken] = useState(readAccountToken)
  const [verified, setVerified] = useState(false)
  const [joining, setJoining] = useState(false)
  const [mode, setMode] = useState<'login' | 'register'>(initialRoute ?? 'login')
  const [authRoute, setAuthRoute] = useState<'login' | 'register' | null>(initialRoute)
  const [authOpen, setAuthOpen] = useState(Boolean(initialRoute))
  const [name, setName] = useState('')
  const [accountName, setAccountName] = useState('')
  const [guestName, setGuestName] = useState('')
  const [password, setPassword] = useState('')
  const [error, setError] = useState('')
  const workspaceInvite = typeof window === 'undefined' ? '' : new URLSearchParams(window.location.search).get('workspaceInvite') ?? ''
  const guestInvite = typeof window === 'undefined' ? '' : new URLSearchParams(window.location.search).get('guestInvite') ?? ''

  useEffect(() => {
    const sync = () => setToken(readAccountToken())
    const off = onAppEvent('biu:account-token', sync)
    window.addEventListener('storage', sync)
    return () => {
      off()
      window.removeEventListener('storage', sync)
    }
  }, [])

  useEffect(() => {
    const sync = () => {
      const next = readAuthRoute()
      setAuthRoute(next)
      setAuthOpen(Boolean(next))
      if (next) setMode(next)
    }
    window.addEventListener('popstate', sync)
    return () => window.removeEventListener('popstate', sync)
  }, [])

  function goAuth(next: 'login' | 'register') {
    setMode(next)
    setAuthOpen(true)
    setAuthRoute(next)
    const path = next === 'register' ? '/register' : '/login'
    setBrowserPath(path)
  }

  function leaveAuth() {
    setAuthOpen(false)
    setAuthRoute(null)
    setBrowserPath('/')
  }

  useEffect(() => {
    if (!token) {
      setVerified(false)
      return
    }
    let live = true
    let timer: ReturnType<typeof setTimeout> | undefined
    setVerified(false)
    const confirm = () => getAccountMe(token)

    // 网络类失败（dev server 重启、断网、5xx）退避重试。
    // 凭证失效（401/403）不重试 —— 重试也没用，直接清 token。
    const attempt = (round: number) => {
      void confirm()
        .catch(async (err) => {
          if (err instanceof Error && err.message === '不在这个空间') {
            clearWorkspaceId()
            return confirm()
          }
          throw err
        })
        .then(async () => {
          await syncWorkspaceEndpoint()
          if (live) setVerified(true)
        })
        .catch((err) => {
          if (!live) return
          if (isAuthFailure(err)) {
            // 凭证真的失效，才清 token。
            writeAccountToken('')
            setError(err instanceof Error ? err.message : '登录已失效')
            return
          }
          // 非凭证问题：保留 token，退避后重试，不踢出登录态。
          if (round < VERIFY_RETRY_DELAYS.length) {
            setError('网络异常，正在重试')
            timer = setTimeout(() => attempt(round + 1), VERIFY_RETRY_DELAYS[round])
            return
          }
          setError('网络异常，未能确认登录状态')
        })
    }
    attempt(0)

    return () => {
      live = false
      if (timer) clearTimeout(timer)
    }
  }, [token])

  useEffect(() => {
    if (!token || !verified || !workspaceInvite) return
    let live = true
    setJoining(true)
    void accountFetch(token, `/api/account/invites/${encodeURIComponent(workspaceInvite)}/accept`, { method: 'POST' })
      .then(() => {
        if (!live) return
        const url = new URL(window.location.href)
        url.searchParams.delete('workspaceInvite')
        window.history.replaceState({}, '', `${url.pathname}${url.search}${url.hash}`)
        setError('')
      })
      .catch((err) => {
        if (live) setError(err instanceof Error ? err.message : '无法加入空间')
      })
      .finally(() => {
        if (live) setJoining(false)
      })
    return () => {
      live = false
    }
  }, [token, verified, workspaceInvite])

  useEffect(() => {
    if (!token || !verified) return
    if (window.location.pathname !== '/login' && window.location.pathname !== '/register') return
    setBrowserPath('/', 'replace')
    setAuthRoute(null)
    setAuthOpen(false)
  }, [token, verified])

  if (isLandingPreview()) return children
  // 本地已有 token 就进应用。刷新不必先整页卡在「正在验证登录状态」等 /me。
  if (token && !joining) return children
  if (!token && !guestInvite) {
    return (
      <Suspense fallback={
        <div className="auth-gate" data-testid="auth-gate">
          <p className="auth-status">登录</p>
        </div>
      }>
        <MarketingSite
          onLogin={() => goAuth('login')}
          onStart={() => goAuth('register')}
          auth={{
            mode,
            onModeChange: (next) => {
              setMode(next)
              setAuthOpen(true)
              setAuthRoute(next)
              setBrowserPath(next === 'register' ? '/register' : '/login')
            },
            workspaceInvite: Boolean(workspaceInvite),
            onSubmit: async ({ email, password: secret }) => {
              const path = mode === 'register' ? '/api/account/register' : '/api/account/login'
              const body = await accountFetch('', path, {
                method: 'POST',
                body: JSON.stringify({ email, password: secret }),
              })
              clearWorkspaceId()
              writeAccountToken(String(body.token ?? ''))
              if (body.workspaceId) writeWorkspaceId(String(body.workspaceId))
              setPassword('')
              setError('')
            },
          }}
        />
      </Suspense>
    )
  }
  if (token) {
    return (
      <div className="auth-gate" data-testid="auth-verifying">
        <div className="site-print" aria-hidden>
          <BrandPrint config={brand} />
        </div>
        <p className="auth-status">正在验证登录状态</p>
      </div>
    )
  }

  return (
    <div className="auth-gate" data-testid="auth-gate">
      <div className="site-print" aria-hidden>
        <BrandPrint config={brand} />
      </div>
      {guestInvite ? (
        <form
          className="auth-panel"
          data-testid="auth-guest-invite"
          onSubmit={(event) => {
            event.preventDefault()
            setJoining(true)
            void accountFetch('', `/api/account/guest-invites/${encodeURIComponent(guestInvite)}/accept`, {
              method: 'POST',
              body: JSON.stringify({ name: guestName.trim() }),
            })
              .then((body) => {
                const url = new URL(window.location.href)
                url.searchParams.delete('guestInvite')
                window.history.replaceState({}, '', `${url.pathname}${url.search}${url.hash}`)
                writeAccountToken(String(body.token ?? ''))
                if (body.workspaceId) writeWorkspaceId(String(body.workspaceId))
                setError('')
              })
              .catch((err) => setError(err instanceof Error ? err.message : '临时访客链接无效'))
              .finally(() => setJoining(false))
          }}
        >
          <h2>访客进入</h2>
          {error ? <p className="auth-error">{error}</p> : null}
          <label className="auth-label">
            称呼
            <input
              className="auth-field"
              value={guestName}
              maxLength={40}
              placeholder="可选"
              data-testid="auth-guest-name"
              onChange={(event) => setGuestName(event.target.value)}
            />
          </label>
          <button type="submit" className="auth-go" disabled={joining}>
            {joining ? '正在进入' : '进入'}
          </button>
        </form>
      ) : (
        <form
          className="auth-panel"
          onSubmit={(event) => {
            event.preventDefault()
            const path = mode === 'register' ? '/api/account/register' : '/api/account/login'
            void accountFetch('', path, {
              method: 'POST',
              body: JSON.stringify({
                email: name.trim(),
                password,
                ...(mode === 'register' && accountName.trim() ? { name: accountName.trim() } : {}),
              }),
            })
              .then((body) => {
                clearWorkspaceId()
                writeAccountToken(String(body.token ?? ''))
                if (body.workspaceId) writeWorkspaceId(String(body.workspaceId))
                setPassword('')
                setAccountName('')
                setError('')
                if (window.location.pathname === '/login' || window.location.pathname === '/register') {
                  setBrowserPath('/', 'replace')
                  setAuthRoute(null)
                }
              })
              .catch((err) => setError(err instanceof Error ? err.message : '登录失败'))
          }}
        >
          <h2>{mode === 'register' ? '注册' : '登录'}</h2>
          {workspaceInvite ? <p className="auth-lead">登录或注册后加入这个空间。</p> : null}
          {error ? <p className="auth-error">{error}</p> : null}
          {mode === 'register' ? (
            <label className="auth-label">
              账号名
              <input
                className="auth-field"
                value={accountName}
                maxLength={40}
                placeholder="你的账号名（可选）"
                data-testid="auth-account-name"
                onChange={(event) => setAccountName(event.target.value)}
              />
            </label>
          ) : null}
          <label className="auth-label">
            邮箱
            <input
              className="auth-field"
              value={name}
              maxLength={40}
              placeholder="name@email.com"
              type={mode === 'register' ? 'email' : 'text'}
              autoComplete="username"
              data-testid="auth-name"
              onChange={(event) => setName(event.target.value)}
            />
          </label>
          <label className="auth-label">
            密码
            <input
              className="auth-field"
              type="password"
              value={password}
              placeholder={mode === 'register' ? '至少 6 位' : '密码'}
              autoComplete={mode === 'register' ? 'new-password' : 'current-password'}
              data-testid="auth-password"
              onChange={(event) => setPassword(event.target.value)}
            />
          </label>
          <button type="submit" className="auth-go" data-testid="auth-submit">
            {mode === 'register' ? '注册' : '登录'}
          </button>
          <p className="auth-panel-footer">
            <button
              type="button"
              className="auth-switch"
              data-testid="auth-switch"
              onClick={() => goAuth(mode === 'login' ? 'register' : 'login')}
            >
              {mode === 'register' ? '已有账号，去登录' : '没有账号，去注册'}
            </button>
          </p>
          {workspaceInvite ? null : (
            <button type="button" className="auth-back" onClick={leaveAuth}>返回</button>
          )}
        </form>
      )}
    </div>
  )
}

async function loadActiveWorkspaceLocationSafe(token: string): Promise<'device' | 'cloud'> {
  try {
    const current = (await accountFetch(token, '/api/account/active')) as {
      workspaceId?: string
      location?: 'device' | 'cloud'
    }
    if (current.location === 'cloud' || current.location === 'device') {
      return current.location
    }
    const listed = (await accountFetch(token, '/api/account/workspaces')) as { workspaces?: CollabWorkspace[] }
    const id = String(current.workspaceId ?? '')
    const workspace = (listed.workspaces ?? []).find((item) => item.id === id)
    return workspace?.location === 'cloud' ? 'cloud' : 'device'
  } catch {
    return 'device'
  }
}

async function loadActiveWorkspaceAvatarSafe(token: string): Promise<{ id: string; avatar: string }> {
  try {
    const [listed, current] = await Promise.all([
      accountFetch(token, '/api/account/workspaces') as Promise<{ workspaces?: CollabWorkspace[] }>,
      accountFetch(token, '/api/account/active') as Promise<{ workspaceId?: string }>,
    ])
    const id = String(current.workspaceId ?? '')
    const workspace = (listed.workspaces ?? []).find((item) => item.id === id) ?? (listed.workspaces ?? [])[0]
    return { id, avatar: workspace?.avatar?.trim() ?? '' }
  } catch {
    return { id: '', avatar: '' }
  }
}

export function useActiveWorkspaceLocation(): 'device' | 'cloud' {
  const [location, setLocation] = useState<'device' | 'cloud'>('device')
  useEffect(() => {
    let cancelled = false
    const load = async () => {
      const token = readAccountToken()
      if (!token) return
      const next = await loadActiveWorkspaceLocationSafe(token)
      if (!cancelled) setLocation(next)
    }
    void load()
    const off = onAppEvent('biu:account-token', load)
    return () => {
      cancelled = true
      off()
    }
  }, [])
  return location
}

export function useActiveWorkspaceAvatar(): string {
  const [avatar, setAvatar] = useState('')
  const activeIdRef = useRef('')
  useEffect(() => {
    let cancelled = false
    const load = async () => {
      const token = readAccountToken()
      if (!token) {
        if (!cancelled) {
          activeIdRef.current = ''
          setAvatar('')
        }
        return
      }
      const next = await loadActiveWorkspaceAvatarSafe(token)
      if (cancelled) return
      activeIdRef.current = next.id
      setAvatar(next.avatar)
    }
    void load()
    const offToken = onAppEvent('biu:account-token', load)
    const offMeta = onAppEvent('biu:workspace-meta', (detail) => {
      if (!detail?.workspaceId) {
        void load()
        return
      }
      if (detail.workspaceId === activeIdRef.current && detail.avatar !== undefined) {
        setAvatar(detail.avatar.trim())
      }
    })
    return () => {
      cancelled = true
      offToken()
      offMeta()
    }
  }, [])
  return avatar
}
