import './shell-workspace-create.css'
import './locales/index.ts'
import { useState } from 'react'
import { translateApiError } from '@biu/web-client/api-client'
import { emitAppEvent } from '@biu/web-client/app-events'
import { useT } from '@biu/public-i18n/react'
import { HeadlessDialog } from '@biu/biu-ui/headless-dialog'
import { CloudIcon, ComputerDesktopIcon, XMarkIcon } from '@heroicons/react/24/outline'
import { accountFetch } from './shell-account-api.ts'

export interface CloudAccountItem {
  id: string
  name?: string
  email?: string
  origin?: string
  active?: boolean
}

export interface DesktopCloudState {
  available: boolean
  connected: boolean
  configuredOrigin: string
  origin?: string
  account?: { id?: string; name?: string; email?: string }
  accounts: CloudAccountItem[]
}

export interface ShellDesktopCloudPanelProps {
  token: string
  accountEmail: string
  cloud: DesktopCloudState
  onReloadCloud: () => Promise<void>
}

export function ShellDesktopCloudPanel({
  token,
  accountEmail,
  cloud,
  onReloadCloud,
}: ShellDesktopCloudPanelProps) {
  const t = useT('shell')
  const [addingConnection, setAddingConnection] = useState(false)
  const [remoteOrigin, setRemoteOrigin] = useState(() => cloud.configuredOrigin || '')
  const [originMessage, setOriginMessage] = useState('')
  const [cloudMode, setCloudMode] = useState<'login' | 'register'>('login')
  const [cloudName, setCloudName] = useState('')
  const [cloudEmail, setCloudEmail] = useState('')
  const [cloudPassword, setCloudPassword] = useState('')
  const [cloudMessage, setCloudMessage] = useState('')

  const hasConnections = cloud.accounts.length > 0

  return (
    <>
      <header className="settings-account-head">
        <div className="settings-cloud-card-head">
          <div>
            <h3 className="settings-account-title">{t('account.connections.title')}</h3>
            <p className="settings-muted settings-account-lead">
              {t('account.connections.lead')}
            </p>
          </div>
          {hasConnections && !addingConnection ? (
            <button
              type="button"
              className="settings-account-action"
              data-testid="settings-cloud-add"
              onClick={() => {
                setOriginMessage('')
                setCloudMessage('')
                setRemoteOrigin('')
                setCloudName('')
                setCloudEmail('')
                setCloudPassword('')
                setAddingConnection(true)
              }}
            >
              {t('cloud.addConnection')}
            </button>
          ) : null}
        </div>
      </header>

      {!hasConnections && !addingConnection ? (
        <div className="settings-cloud-empty" data-testid="settings-cloud-empty">
          <div className="settings-account-copy">
            <p className="settings-account-label">{t('cloud.emptyTitle')}</p>
            <p className="settings-muted settings-account-hint">
              {t('cloud.emptyHint')}
            </p>
          </div>
          <button
            type="button"
            className="settings-account-action"
            data-testid="settings-cloud-add"
            onClick={() => {
              setOriginMessage('')
              setCloudMessage('')
              setRemoteOrigin(cloud.configuredOrigin || '')
              setAddingConnection(true)
            }}
          >
            {t('cloud.addConnection')}
          </button>
        </div>
      ) : null}

      {hasConnections ? (
        <div className="settings-cloud-list" data-testid="settings-cloud-accounts">
          {cloud.accounts.map((item) => (
            <div className="settings-cloud-card" key={`${item.origin ?? ''} ${item.id}`} data-testid="settings-cloud-card">
              <div className="settings-cloud-card-head">
                <div className="settings-cloud-card-title-row">
                  <p className="settings-account-label">{item.origin || t('cloud.remoteConnection')}</p>
                  <span className={`settings-cloud-badge${item.active ? ' is-connected' : ''}`}>
                    {item.active ? t('cloud.connected') : t('cloud.disconnected')}
                  </span>
                </div>
                <span className="settings-member-controls">
                  {item.active ? (
                    <button
                      type="button"
                      className="settings-account-action"
                      data-testid="settings-cloud-disconnect"
                      onClick={() => {
                        setCloudMessage('')
                        void accountFetch(token, '/api/account/cloud', { method: 'DELETE' })
                          .then(() => {
                            setCloudMessage(t('cloud.disconnectedMsg'))
                            void onReloadCloud()
                            emitAppEvent('biu:account-token', undefined)
                          })
                          .catch((error) => setCloudMessage(translateApiError(error, t('cloud.disconnectFailed'))))
                      }}
                    >
                      {t('cloud.disconnect')}
                    </button>
                  ) : (
                    <button
                      type="button"
                      className="settings-account-action"
                      onClick={() => {
                        setCloudMessage('')
                        void accountFetch(token, '/api/account/cloud/active', {
                          method: 'POST',
                          body: JSON.stringify({ remoteAccountId: item.id, origin: item.origin }),
                        })
                          .then(() => {
                            setCloudMessage(t('cloud.switchedMsg'))
                            void onReloadCloud()
                            emitAppEvent('biu:account-token', undefined)
                          })
                          .catch((error) => setCloudMessage(translateApiError(error, t('cloud.connectFailed'))))
                      }}
                    >
                      {t('cloud.connect')}
                    </button>
                  )}
                  <button
                    type="button"
                    className="settings-account-action"
                    data-testid="settings-cloud-remove"
                    onClick={() => {
                      setCloudMessage('')
                      const q = item.origin ? `?origin=${encodeURIComponent(item.origin)}` : ''
                      void accountFetch(token, `/api/account/cloud${q}`, { method: 'DELETE' })
                        .then(() => {
                          setCloudMessage(t('cloud.removedMsg'))
                          void onReloadCloud()
                          emitAppEvent('biu:account-token', undefined)
                        })
                        .catch((error) => setCloudMessage(translateApiError(error, t('cloud.removeFailed'))))
                    }}
                  >
                    {t('cloud.remove')}
                  </button>
                </span>
              </div>
              <div className="settings-member-row">
                <span className="settings-member-identity">
                  <strong>{item.name || item.email || t('cloud.cloudAccount')}</strong>
                  <small>
                    {item.name && item.email && item.name !== item.email ? item.email : t('cloud.boundCloudAccount')}
                  </small>
                </span>
              </div>
            </div>
          ))}
        </div>
      ) : null}

      {addingConnection ? (
        <div className="settings-cloud-card" data-testid="settings-cloud-add-card">
          <div className="settings-cloud-card-head">
            <div className="settings-cloud-card-title-row">
              <p className="settings-account-label">{t('cloud.newConnection')}</p>
              <span className="settings-cloud-badge">{t('cloud.unboundAccount')}</span>
            </div>
            <button
              type="button"
              className="settings-account-action"
              data-testid="settings-cloud-cancel"
              onClick={() => {
                setOriginMessage('')
                setCloudMessage('')
                setRemoteOrigin('')
                setAddingConnection(false)
              }}
            >
              {t('cloud.cancel')}
            </button>
          </div>

          <div className="settings-cloud-section">
            <div className="settings-account-copy">
              <p className="settings-account-label">{t('cloud.remoteOrigin')}</p>
              <p className="settings-muted settings-account-hint">{t('cloud.remoteOriginHint')}</p>
            </div>
            <form
              className="settings-cloud-origin"
              onSubmit={(event) => {
                event.preventDefault()
                setOriginMessage('')
                void accountFetch(token, '/api/account/cloud/config', {
                  method: 'POST',
                  body: JSON.stringify({ origin: remoteOrigin.trim() }),
                })
                  .then((body) => {
                    const saved = typeof body.origin === 'string' ? body.origin : ''
                    setRemoteOrigin(saved)
                    setOriginMessage(saved ? t('cloud.originSaved', { origin: saved }) : t('cloud.originCleared'))
                  })
                  .catch((error) => setOriginMessage(translateApiError(error, t('cloud.originSaveFailed'))))
              }}
            >
              <input
                className="settings-account-input"
                type="url"
                placeholder="https://cloud.example.com"
                value={remoteOrigin}
                data-testid="settings-cloud-origin"
                onChange={(event) => setRemoteOrigin(event.target.value)}
              />
              <button
                className="settings-account-action"
                type="submit"
                data-testid="settings-cloud-save-origin"
              >
                {t('cloud.saveOrigin')}
              </button>
            </form>
            {originMessage ? <p className="settings-muted settings-account-hint">{originMessage}</p> : null}
          </div>

          <div className="settings-cloud-section is-divided">
            <div className="settings-account-copy">
              <p className="settings-account-label">{t('cloud.cloudAccount')}</p>
              <p className="settings-muted settings-account-hint">
                {t('cloud.cloudAccountHint')}
              </p>
            </div>
            <div className="settings-cloud-connect">
              <div className="settings-cloud-tabs" role="tablist" aria-label={t('cloud.tabsAriaLabel')}>
                <button
                  type="button"
                  role="tab"
                  aria-selected={cloudMode === 'login'}
                  className={`settings-cloud-tab${cloudMode === 'login' ? ' is-active' : ''}`}
                  data-testid="settings-cloud-mode-login"
                  onClick={() => {
                    setCloudMode('login')
                    setCloudMessage('')
                  }}
                >
                  {t('cloud.modeLogin')}
                </button>
                <button
                  type="button"
                  role="tab"
                  aria-selected={cloudMode === 'register'}
                  className={`settings-cloud-tab${cloudMode === 'register' ? ' is-active' : ''}`}
                  data-testid="settings-cloud-mode-register"
                  onClick={() => {
                    setCloudMode('register')
                    setCloudMessage('')
                  }}
                >
                  {t('cloud.modeRegister')}
                </button>
              </div>
              <form
                className="settings-cloud-login"
                onSubmit={(event) => {
                  event.preventDefault()
                  setCloudMessage('')
                  const path = cloudMode === 'register' ? '/api/account/cloud/register' : '/api/account/cloud/login'
                  const payload: Record<string, string> = {
                    email: cloudEmail.trim(),
                    password: cloudPassword,
                  }
                  if (remoteOrigin.trim()) payload.origin = remoteOrigin.trim()
                  if (cloudMode === 'register' && cloudName.trim()) payload.name = cloudName.trim()
                  void accountFetch(token, path, {
                    method: 'POST',
                    body: JSON.stringify(payload),
                  })
                    .then(() => {
                      setCloudPassword('')
                      if (cloudMode === 'register') setCloudName('')
                      setCloudMessage(cloudMode === 'register' ? t('cloud.registeredAndBound') : t('cloud.loggedInAndBound'))
                      setAddingConnection(false)
                      void onReloadCloud()
                      emitAppEvent('biu:account-token', undefined)
                    })
                    .catch((error) =>
                      setCloudMessage(translateApiError(error, cloudMode === 'register' ? t('cloud.registerFailed') : t('cloud.loginFailed'))),
                    )
                }}
              >
                {cloudMode === 'register' ? (
                  <input
                    className="settings-account-input"
                    type="text"
                    maxLength={40}
                    placeholder={t('cloud.namePlaceholder')}
                    value={cloudName}
                    data-testid="settings-cloud-name"
                    onChange={(event) => setCloudName(event.target.value)}
                  />
                ) : null}
                <input
                  className="settings-account-input"
                  type="email"
                  placeholder={t('cloud.emailPlaceholder')}
                  value={cloudEmail}
                  data-testid="settings-cloud-email"
                  onChange={(event) => setCloudEmail(event.target.value)}
                />
                <input
                  className="settings-account-input"
                  type="password"
                  placeholder={cloudMode === 'register' ? t('cloud.passwordPlaceholderRegister') : t('cloud.passwordPlaceholderLogin')}
                  value={cloudPassword}
                  data-testid="settings-cloud-password"
                  onChange={(event) => setCloudPassword(event.target.value)}
                />
                <button
                  className="settings-account-action"
                  type="submit"
                  data-testid="settings-cloud-submit"
                  disabled={!cloudEmail.trim() || !cloudPassword}
                >
                  {cloudMode === 'register' ? t('cloud.registerAndBind') : t('cloud.loginAndBind')}
                </button>
              </form>
              <div className="settings-cloud-sync">
                <p className="settings-muted settings-account-hint">
                  {t('cloud.syncCreateHint', { email: accountEmail || t('cloud.notSetParen') })}
                </p>
                <form
                  className="settings-cloud-login"
                  onSubmit={(event) => {
                    event.preventDefault()
                    setCloudMessage('')
                    const body = remoteOrigin.trim() ? { origin: remoteOrigin.trim() } : {}
                    void accountFetch(token, '/api/account/cloud/sync-create', {
                      method: 'POST',
                      body: JSON.stringify(body),
                    })
                      .then(() => {
                        setCloudMessage(t('cloud.createdAndBound'))
                        setAddingConnection(false)
                        void onReloadCloud()
                        emitAppEvent('biu:account-token', undefined)
                      })
                      .catch((error) => setCloudMessage(translateApiError(error, t('cloud.createAndBindFailed'))))
                  }}
                >
                  <button
                    className="settings-account-action"
                    type="submit"
                    data-testid="settings-cloud-sync-create"
                    disabled={!accountEmail}
                  >
                    {t('cloud.createAndBind')}
                  </button>
                </form>
              </div>
            </div>
          </div>
        </div>
      ) : null}

      {cloudMessage ? <p className="settings-muted settings-account-hint">{cloudMessage}</p> : null}
    </>
  )
}

export default ShellDesktopCloudPanel

export interface ShellDesktopCreateWorkspaceDialogProps {
  creatingLocation: 'device' | 'cloud' | null
  createError: string
  onClose: () => void
  onCreate: (location: 'device' | 'cloud') => void
}

export function ShellDesktopCreateWorkspaceDialog({
  creatingLocation,
  createError,
  onClose,
  onCreate,
}: ShellDesktopCreateWorkspaceDialogProps) {
  const t = useT('shell')
  return (
    <HeadlessDialog
      open
      onOpenChange={(next) => {
        if (!next && !creatingLocation) onClose()
      }}
      closeOnEscape={!creatingLocation}
      closeOnOutside={!creatingLocation}
      overlayClassName="shell-workspace-create-overlay"
      contentClassName="shell-workspace-create-dialog"
      zIndex={1000}
      aria-label={t('cloud.createWorkspace.title')}
    >
      <header>
        <div>
          <h2>{t('cloud.createWorkspace.title')}</h2>
          <p>{t('cloud.createWorkspace.lead')}</p>
        </div>
        <button
          type="button"
          aria-label={t('cloud.createWorkspace.close')}
          disabled={Boolean(creatingLocation)}
          onClick={onClose}
        >
          <XMarkIcon className="size-4" />
        </button>
      </header>
      <div className="shell-workspace-create-cards">
        <button
          type="button"
          className="shell-workspace-create-card"
          disabled={Boolean(creatingLocation)}
          onClick={() => onCreate('device')}
        >
          <span className="shell-workspace-create-card-icon"><ComputerDesktopIcon aria-hidden /></span>
          <strong>{t('cloud.createWorkspace.deviceTitle')}</strong>
          <small>{t('cloud.createWorkspace.deviceDesc')}</small>
          <em>{creatingLocation === 'device' ? t('cloud.createWorkspace.creating') : t('cloud.createWorkspace.createDevice')}</em>
        </button>
        <button
          type="button"
          className="shell-workspace-create-card"
          disabled={Boolean(creatingLocation)}
          onClick={() => onCreate('cloud')}
        >
          <span className="shell-workspace-create-card-icon"><CloudIcon aria-hidden /></span>
          <strong>{t('cloud.createWorkspace.cloudTitle')}</strong>
          <small>{t('cloud.createWorkspace.cloudDesc')}</small>
          <em>{creatingLocation === 'cloud' ? t('cloud.createWorkspace.creating') : t('cloud.createWorkspace.createCloud')}</em>
        </button>
      </div>
      {createError ? <p className="shell-workspace-create-error" role="alert">{createError}</p> : null}
    </HeadlessDialog>
  )
}
