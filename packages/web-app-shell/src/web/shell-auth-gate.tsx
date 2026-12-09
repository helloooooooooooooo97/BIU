import './shell-auth.css'
import './locales/index.ts'
import { lazy, Suspense, useEffect, useState, type ReactNode } from 'react'
import { getApiErrorCode, translateApiError } from '@biu/web-client/api-client'
import { onAppEvent } from '@biu/web-client/app-events'
import { syncWorkspaceEndpoint } from '@biu/web-client/workspace-transport'
import { useT } from '@biu/public-i18n/react'
import { BrandPrint, useBrandConfig } from '@biu/web-marketing-site/brand-mark'
import { clearWorkspaceId, writeWorkspaceId } from './tenant-fetch.ts'
import {
  VERIFY_RETRY_DELAYS,
  accountFetch,
  ensureShellAccountStore,
  getAccountMe,
  isAuthFailure,
  isLandingPreview,
  readAccountToken,
  refreshShellAccountStore,
  useShellAccountStore,
  writeAccountToken,
} from './shell-account-api.ts'

const MarketingSite = lazy(() => import('@biu/web-marketing-site').then((m) => ({ default: m.MarketingSite })))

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
  const t = useT('shell')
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
          const code = getApiErrorCode(err)
          if (
            code === 'NOT_IN_WORKSPACE' ||
            code === 'WORKSPACE_NOT_FOUND' ||
            (err instanceof Error && err.message === '不在这个空间')
          ) {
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
            setError(translateApiError(err, t('auth.sessionExpired')))
            return
          }
          // 非凭证问题：保留 token，退避后重试，不踢出登录态。
          if (round < VERIFY_RETRY_DELAYS.length) {
            setError(t('auth.networkRetrying'))
            timer = setTimeout(() => attempt(round + 1), VERIFY_RETRY_DELAYS[round])
            return
          }
          setError(t('auth.networkVerifyFailed'))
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
        if (live) setError(translateApiError(err, t('auth.joinWorkspaceFailed')))
      })
      .finally(() => {
        if (live) setJoining(false)
      })
    return () => {
      live = false
    }
  }, [token, verified, workspaceInvite, t])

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
          <p className="auth-status">{t('auth.login')}</p>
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
        <p className="auth-status">{t('auth.verifying')}</p>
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
              .catch((err) => setError(translateApiError(err, t('auth.guestLinkInvalid'))))
              .finally(() => setJoining(false))
          }}
        >
          <h2>{t('auth.guestTitle')}</h2>
          {error ? <p className="auth-error">{error}</p> : null}
          <label className="auth-label">
            {t('auth.guestName')}
            <input
              className="auth-field"
              value={guestName}
              maxLength={40}
              placeholder={t('auth.guestNamePlaceholder')}
              data-testid="auth-guest-name"
              onChange={(event) => setGuestName(event.target.value)}
            />
          </label>
          <button type="submit" className="auth-go" disabled={joining}>
            {joining ? t('auth.entering') : t('auth.enter')}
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
              .catch((err) => setError(translateApiError(err, t('auth.loginFailed'))))
          }}
        >
          <h2>{mode === 'register' ? t('auth.register') : t('auth.login')}</h2>
          {workspaceInvite ? <p className="auth-lead">{t('auth.inviteLead')}</p> : null}
          {error ? <p className="auth-error">{error}</p> : null}
          {mode === 'register' ? (
            <label className="auth-label">
              {t('auth.accountName')}
              <input
                className="auth-field"
                value={accountName}
                maxLength={40}
                placeholder={t('auth.accountNamePlaceholder')}
                data-testid="auth-account-name"
                onChange={(event) => setAccountName(event.target.value)}
              />
            </label>
          ) : null}
          <label className="auth-label">
            {t('auth.email')}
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
            {t('auth.password')}
            <input
              className="auth-field"
              type="password"
              value={password}
              placeholder={mode === 'register' ? t('auth.passwordPlaceholderRegister') : t('auth.passwordPlaceholderLogin')}
              autoComplete={mode === 'register' ? 'new-password' : 'current-password'}
              data-testid="auth-password"
              onChange={(event) => setPassword(event.target.value)}
            />
          </label>
          <button type="submit" className="auth-go" data-testid="auth-submit">
            {mode === 'register' ? t('auth.register') : t('auth.login')}
          </button>
          <p className="auth-panel-footer">
            <button
              type="button"
              className="auth-switch"
              data-testid="auth-switch"
              onClick={() => goAuth(mode === 'login' ? 'register' : 'login')}
            >
              {mode === 'register' ? t('auth.switchToLogin') : t('auth.switchToRegister')}
            </button>
          </p>
          {workspaceInvite ? null : (
            <button type="button" className="auth-back" onClick={leaveAuth}>{t('auth.back')}</button>
          )}
        </form>
      )}
    </div>
  )
}

export function useActiveWorkspaceLocation(): 'device' | 'cloud' {
  const activeLocation = useShellAccountStore((s) => s.activeLocation)
  useEffect(() => {
    const load = (fresh = false) => {
      const token = readAccountToken()
      if (!token) return
      if (fresh) void refreshShellAccountStore({ token, fresh: true })
      else void ensureShellAccountStore()
    }
    load(false)
    return onAppEvent('biu:account-token', () => load(true))
  }, [])
  return activeLocation ?? 'device'
}

export function useActiveWorkspaceAvatar(): string {
  const workspaces = useShellAccountStore((s) => s.workspaces)
  const activeWorkspaceId = useShellAccountStore((s) => s.activeWorkspaceId)
  useEffect(() => {
    const load = (fresh = false) => {
      const token = readAccountToken()
      if (!token) return
      if (fresh) void refreshShellAccountStore({ token, fresh: true })
      else void ensureShellAccountStore()
    }
    load(false)
    return onAppEvent('biu:account-token', () => load(true))
  }, [])
  const current = workspaces.find((item) => item.id === activeWorkspaceId) ?? workspaces[0]
  return current?.avatar?.trim() ?? ''
}
