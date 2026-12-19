import { lazy, Suspense, useCallback, useEffect, useMemo, useRef, useState } from 'react'
import './shell-settings-panes.css'
import './locales/index.ts'
import { translateApiError } from '@biu/web-client/api-client'
import { emitAppEvent, onAppEvent } from '@biu/web-client/app-events'
import { useI18n, useT } from '@biu/public-i18n/react'
import { ArrowPathIcon, CameraIcon } from '@heroicons/react/24/outline'
import {
  AI_AVATAR_THEMES,
  AiAvatar,
  DEFAULT_AI_AVATAR_THEME_ID,
  buildAiAvatarDataUrl,
  detectAiAvatarTheme,
} from '@biu/biu-ui/ai-avatar'
import { hydrateWorkspaceProfile, resetWorkspaceProfileHydrate, writeWorkspaceProfile } from '@biu/web-client/workspace-profile'
import { useWorkspaceProfile } from '@biu/biu-ui/use-workspace-profile'
import {
  accountFetch,
  getAccountMe,
  readAccountToken,
  readAvatarFile,
  resetAccountMeGet,
} from './shell-account-api.ts'
import type { CloudAccountItem, DesktopCloudState } from './shell-desktop-cloud-panel.tsx'

const ShellDesktopCloudPanel = lazy(() => import('./shell-desktop-cloud-panel.tsx'))

export function ShellSettingsAccount() {
  const t = useT('shell')
  const workspaceProfile = useWorkspaceProfile()
  const [account, setAccount] = useState<{ id: string; name: string; email: string; avatar: string; online: boolean }>({
    id: '',
    name: '',
    email: '',
    avatar: '',
    online: false,
  })
  const [accountName, setAccountName] = useState(() => workspaceProfile.name)
  const [profileMessage, setProfileMessage] = useState('')
  const [savingProfile, setSavingProfile] = useState(false)
  const [aiVariant, setAiVariant] = useState(0)
  const avatarFileRef = useRef<HTMLInputElement>(null)
  const saveSeqRef = useRef(0)
  const token = readAccountToken()
  const currentName = workspaceProfile.name || workspaceProfile.fallbackName || account.name
  const currentAvatar = workspaceProfile.hydrated ? workspaceProfile.avatar : (workspaceProfile.avatar || account.avatar)
  const activeAiTheme = detectAiAvatarTheme(currentAvatar)
  const baseSeed = workspaceProfile.accountId || account.id || currentName || workspaceProfile.email || account.email || 'biu-ai'
  const aiAvatarSwatches = useMemo(
    () =>
      AI_AVATAR_THEMES.map((theme) => ({
        theme,
        previewUrl: buildAiAvatarDataUrl(theme.id, `${baseSeed}:${aiVariant}`),
      })),
    [baseSeed, aiVariant],
  )

  useEffect(() => {
    if (!token) return
    let cancelled = false
    const load = () => {
      resetWorkspaceProfileHydrate()
      void Promise.all([
        getAccountMe(token).catch(() => null),
        hydrateWorkspaceProfile().catch(() => null),
      ]).then(([me, wp]) => {
        if (cancelled) return
        const nextAccount = me
          ? {
              id: String(me.id ?? ''),
              name: String(me.name ?? me.email ?? ''),
              email: String(me.email ?? ''),
              avatar: String(me.avatar ?? ''),
              online: me.online === true,
            }
          : { id: '', name: '', email: '', avatar: '', online: false }
        setAccount(nextAccount)
        setAccountName(wp?.name || wp?.fallbackName || nextAccount.name)
      })
    }
    load()
    const off = onAppEvent('biu:account-token', load)
    return () => {
      cancelled = true
      off()
    }
  }, [token])

  useEffect(() => {
    if (workspaceProfile.name || workspaceProfile.fallbackName) {
      setAccountName(workspaceProfile.name || workspaceProfile.fallbackName || '')
    }
  }, [workspaceProfile.name, workspaceProfile.fallbackName])

  const saveAccountProfile = (patch: { name?: string; avatar?: string }, successText: string) => {
    if (!token) return
    const seq = ++saveSeqRef.current
    const isAvatarOnly = patch.avatar !== undefined && patch.name === undefined
    const previousAccount = account
    const previousWorkspace = {
      name: workspaceProfile.name,
      avatar: currentAvatar,
      accountId: workspaceProfile.accountId,
      email: workspaceProfile.email,
      fallbackName: workspaceProfile.fallbackName,
      hydrated: workspaceProfile.hydrated,
    }
    const nextOptimistic = {
      name: patch.name !== undefined ? patch.name : workspaceProfile.name,
      avatar: patch.avatar !== undefined ? patch.avatar : currentAvatar,
      hydrated: true,
    }
    if (isAvatarOnly) {
      // Optimistically apply avatar without toggling disabled opacity across all swatches (eliminates flash).
      writeWorkspaceProfile(nextOptimistic)
      setAccount((prev) => ({ ...prev, avatar: patch.avatar ?? '' }))
      setProfileMessage(successText)
    } else {
      setSavingProfile(true)
      setProfileMessage('')
    }
    void accountFetch(token, '/api/account/workspace-profile', {
      method: 'POST',
      body: JSON.stringify(patch),
    })
      .then((body) => {
        if (seq !== saveSeqRef.current) return
        resetAccountMeGet()
        resetWorkspaceProfileHydrate()
        const savedName = String(body.name ?? nextOptimistic.name)
        const savedAvatar = String(body.avatar ?? '')
        const savedAccountId = typeof body.accountId === 'string' ? body.accountId : workspaceProfile.accountId
        const savedEmail = typeof body.email === 'string' ? body.email : workspaceProfile.email
        const savedFallbackName = typeof body.fallbackName === 'string' ? body.fallbackName : workspaceProfile.fallbackName
        writeWorkspaceProfile({
          name: savedName,
          avatar: savedAvatar,
          accountId: savedAccountId,
          email: savedEmail,
          fallbackName: savedFallbackName,
          hydrated: true,
        })
        setAccount((prev) => ({
          ...prev,
          email: String(body.email ?? prev.email),
          name: savedName || savedFallbackName || prev.name,
          avatar: savedAvatar,
        }))
        if (!isAvatarOnly) setAccountName(savedName || savedFallbackName || '')
        setProfileMessage(successText)
        emitAppEvent('biu:account-token', undefined)
      })
      .catch((error) => {
        if (seq !== saveSeqRef.current) return
        if (isAvatarOnly) {
          writeWorkspaceProfile(previousWorkspace)
          setAccount(previousAccount)
        }
        setProfileMessage(translateApiError(error, t('account.saveFailed')))
      })
      .finally(() => {
        if (!isAvatarOnly && seq === saveSeqRef.current) setSavingProfile(false)
      })
  }

  return (
    <section className="settings-account" data-testid="settings-account">
      <header className="settings-account-head">
        <h3 className="settings-account-title">{t('account.title')}</h3>
        <p className="settings-muted settings-account-lead">{t('account.lead')}</p>
      </header>
      <form
        className="settings-account-row settings-account-profile-row"
        onSubmit={(event) => {
          event.preventDefault()
          const next = accountName.trim()
          if (!next) {
            setProfileMessage(t('account.nameEmpty'))
            return
          }
          saveAccountProfile({ name: next }, t('account.nameSaved'))
        }}
      >
        <div className="settings-account-photo is-compact">
          <button
            type="button"
            className="settings-account-avatar is-compact"
            data-testid="settings-account-profile-avatar"
            title={t('account.changeAvatar')}
            aria-label={t('account.changeAvatar')}
            disabled={savingProfile}
            onClick={() => avatarFileRef.current?.click()}
          >
            {currentAvatar ? (
              <img src={currentAvatar} alt="" />
            ) : (
              <AiAvatar
                seed={baseSeed}
                className="settings-account-ai-avatar"
                data-testid="settings-account-default-avatar"
              />
            )}
            <span className="settings-account-avatar-veil" aria-hidden>
              <CameraIcon className="size-4" />
            </span>
          </button>
          {currentAvatar ? (
            <button
              type="button"
              className="settings-account-clear"
              data-testid="settings-account-reset-avatar"
              disabled={savingProfile}
              onClick={() => saveAccountProfile({ avatar: '' }, t('account.avatarReset'))}
            >
              {t('account.resetDefault')}
            </button>
          ) : null}
          <input
            ref={avatarFileRef}
            type="file"
            accept="image/*"
            hidden
            data-testid="settings-account-profile-avatar-file"
            onChange={(event) => {
              const file = event.target.files?.[0]
              event.target.value = ''
              if (!file) return
              void readAvatarFile(file)
                .then((avatar) => saveAccountProfile({ avatar }, t('account.avatarUpdated')))
                .catch((error) => setProfileMessage(error instanceof Error ? error.message : t('account.avatarReadFailed')))
            }}
          />
        </div>
        <div className="settings-account-profile-fields">
          <label className="settings-account-label" htmlFor="settings-account-global-name">{t('account.workspaceNickname')}</label>
          <div className="settings-account-field-row">
            <input
              id="settings-account-global-name"
              className="settings-account-input"
              data-testid="settings-account-global-name"
              value={accountName}
              maxLength={40}
              placeholder={t('account.workspaceNicknamePlaceholder')}
              onChange={(event) => setAccountName(event.target.value)}
            />
            <button
              className="settings-account-action"
              type="submit"
              data-testid="settings-account-save-name"
              disabled={savingProfile || !accountName.trim() || accountName.trim() === currentName}
            >
              {t('account.save')}
            </button>
          </div>
          <p className="settings-muted settings-account-hint">
            {profileMessage || t('account.nicknameHint')}
          </p>
        </div>
      </form>
      <div className="settings-account-row is-stacked settings-avatar-studio" data-testid="settings-avatar-studio">
        <div className="settings-avatar-group">
          <div className="settings-avatar-group-head">
            <span className="settings-account-label">{t('account.avatar')}</span>
            <button
              type="button"
              className="settings-avatar-shuffle"
              data-testid="settings-avatar-ai-shuffle"
              disabled={savingProfile}
              title={t('account.shuffleTitle')}
              onClick={() => {
                const nextVariant = aiVariant + 1
                setAiVariant(nextVariant)
                const themeId = activeAiTheme || DEFAULT_AI_AVATAR_THEME_ID
                saveAccountProfile(
                  { avatar: buildAiAvatarDataUrl(themeId, `${baseSeed}:${nextVariant}`) },
                  t('account.avatarSwitched'),
                )
              }}
            >
              <ArrowPathIcon className="size-3.5" />
              <span>{t('account.shuffle')}</span>
            </button>
          </div>
          <div className="settings-avatar-swatches" role="group" aria-label={t('account.presetAvatars')}>
            {aiAvatarSwatches.map(({ theme, previewUrl }) => (
              <button
                key={theme.id}
                type="button"
                className={`settings-avatar-swatch${activeAiTheme === theme.id ? ' is-on' : ''}`}
                data-testid={`settings-avatar-theme-${theme.id}`}
                title={theme.label}
                aria-label={t('account.selectAvatarTheme', { label: theme.label })}
                aria-pressed={activeAiTheme === theme.id}
                disabled={savingProfile}
                onClick={() => saveAccountProfile({ avatar: previewUrl }, t('account.avatarSwitchedTheme', { label: theme.label }))}
              >
                <img src={previewUrl} alt="" />
              </button>
            ))}
          </div>
        </div>
      </div>
      <div className="settings-account-row">
        <div className="settings-account-copy">
          <p className="settings-account-label">{t('account.loginEmail')}</p>
          <p className="settings-muted settings-account-hint" data-testid="settings-account-email">
            {account.email || t('account.notSet')}
          </p>
        </div>
      </div>
    </section>
  )
}

export function ShellSettingsConnections() {
  const t = useT('shell')
  const [account, setAccount] = useState<{ email: string; online: boolean }>({ email: '', online: false })
  const [cloud, setCloud] = useState<DesktopCloudState>({
    available: false,
    connected: false,
    configuredOrigin: '',
    accounts: [],
  })
  const token = readAccountToken()

  const loadCloud = useCallback(
    () =>
      accountFetch(token, '/api/account/cloud')
        .then((body) => {
          const configuredOrigin = typeof body.configuredOrigin === 'string'
            ? body.configuredOrigin
            : (typeof body.origin === 'string' ? body.origin : '')
          const connected = body.connected === true
          setCloud({
            available: body.available === true,
            connected,
            configuredOrigin,
            origin: typeof body.origin === 'string' ? body.origin : undefined,
            account:
              body.account && typeof body.account === 'object'
                ? (body.account as { id?: string; name?: string; email?: string })
                : undefined,
            accounts: Array.isArray(body.accounts)
              ? (body.accounts as CloudAccountItem[])
              : [],
          })
        })
        .catch(() => setCloud({ available: false, connected: false, configuredOrigin: '', accounts: [] })),
    [token],
  )

  useEffect(() => {
    if (!token) return
    let cancelled = false
    void getAccountMe(token)
      .then((body) => {
        if (cancelled) return
        const online = body.online === true
        setAccount({ email: String(body.email ?? ''), online })
        if (!online) void loadCloud()
      })
      .catch(() => {
        if (cancelled) return
        setAccount({ email: '', online: false })
        void loadCloud()
      })
    return () => {
      cancelled = true
    }
  }, [token, loadCloud])

  const allowCloudLinking = !account.online && cloud.available

  return (
    <section className="settings-account" data-testid="settings-connections">
      {allowCloudLinking ? (
        <Suspense fallback={null}>
          <ShellDesktopCloudPanel
            token={token}
            accountEmail={account.email}
            cloud={cloud}
            onReloadCloud={loadCloud}
          />
        </Suspense>
      ) : (
        <>
          <header className="settings-account-head">
            <div className="settings-cloud-card-head">
              <div>
                <h3 className="settings-account-title">{t('account.connections.title')}</h3>
                <p className="settings-muted settings-account-lead">
                  {t('account.connections.lead')}
                </p>
              </div>
            </div>
          </header>
          <div className="settings-account-row">
            <div className="settings-account-copy">
              <p className="settings-account-label">{t('account.connections.cloudLabel')}</p>
              <p className="settings-muted settings-account-hint">
                {account.online ? t('account.connections.onlineHint') : t('account.connections.offlineHint')}
              </p>
            </div>
          </div>
        </>
      )}
    </section>
  )
}

export function ShellSettingsSecurity() {
  const { t, locale } = useI18n('shell')
  const [sessions, setSessions] = useState<Array<Record<string, unknown>>>([])
  const [currentPassword, setCurrentPassword] = useState('')
  const [nextPassword, setNextPassword] = useState('')
  const [message, setMessage] = useState('')
  const token = readAccountToken()

  const loadSessions = () =>
    accountFetch(token, '/api/account/agents')
      .then((body) => setSessions(((body.agents ?? body.sessions) as Array<Record<string, unknown>>) ?? []))
      .catch(() => setSessions([]))

  useEffect(() => {
    if (!token) return
    void loadSessions()
  }, [token])

  return (
    <section className="settings-account" data-testid="settings-security">
      <header className="settings-account-head">
        <h3 className="settings-account-title">{t('account.security.title')}</h3>
        <p className="settings-muted settings-account-lead">{t('account.security.lead')}</p>
      </header>
      <form
        className="settings-account-row is-stacked"
        onSubmit={(event) => {
          event.preventDefault()
          setMessage('')
          void accountFetch(token, '/api/account/password', {
            method: 'POST',
            body: JSON.stringify({ currentPassword, nextPassword }),
          })
            .then(() => {
              setCurrentPassword('')
              setNextPassword('')
              setMessage(t('account.security.passwordChanged'))
              void loadSessions()
            })
            .catch((error) => setMessage(translateApiError(error, t('account.security.changeFailed'))))
        }}
      >
        <div className="settings-account-copy">
          <p className="settings-account-label">{t('account.security.changePassword')}</p>
          <p className="settings-muted settings-account-hint">{t('account.security.changePasswordHint')}</p>
        </div>
        <div className="settings-cloud-login">
          <input
            className="settings-account-input"
            type="password"
            placeholder={t('account.security.currentPasswordPlaceholder')}
            value={currentPassword}
            onChange={(event) => setCurrentPassword(event.target.value)}
          />
          <input
            className="settings-account-input"
            type="password"
            placeholder={t('account.security.newPasswordPlaceholder')}
            value={nextPassword}
            onChange={(event) => setNextPassword(event.target.value)}
          />
          <button className="settings-account-action" type="submit" disabled={!currentPassword || !nextPassword}>
            {t('account.security.changePassword')}
          </button>
        </div>
        {message ? <p className="settings-muted settings-account-hint">{message}</p> : null}
      </form>
      <div className="settings-account-row is-stacked">
        <div className="settings-account-copy">
          <p className="settings-account-label">{t('account.security.devices')}</p>
          <p className="settings-muted settings-account-hint">{t('account.security.devicesHint')}</p>
        </div>
        <div className="settings-account-sessions" data-testid="settings-account-sessions">
          {sessions.map((session) => (
            <div className="settings-member-row" key={String(session.id)}>
              <span>{String(session.device_name || t('account.security.deviceFallback'))}</span>
              <span className="settings-muted">
                {session.revoked_at
                  ? t('account.security.revoked')
                  : t('account.security.deviceMeta', {
                      lastSeen: new Date(Number(session.last_seen_at)).toLocaleString(locale),
                      expires: new Date(Number(session.expires_at)).toLocaleString(locale),
                    })}
              </span>
              {!session.revoked_at ? (
                <button
                  type="button"
                  className="settings-account-action"
                  onClick={() => {
                    void accountFetch(token, `/api/account/agents/${encodeURIComponent(String(session.id))}`, { method: 'DELETE' })
                      .then(loadSessions)
                  }}
                >
                  {t('account.security.remove')}
                </button>
              ) : null}
            </div>
          ))}
        </div>
      </div>
    </section>
  )
}
