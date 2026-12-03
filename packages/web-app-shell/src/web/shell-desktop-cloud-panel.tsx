import './shell-workspace-create.css'
import { useState } from 'react'
import { createPortal } from 'react-dom'
import { emitAppEvent } from '@biu/biu-ui/app-events'
import { CloudIcon, ComputerDesktopIcon, XMarkIcon } from '@heroicons/react/16/solid'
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
            <h3 className="settings-account-title">连接</h3>
            <p className="settings-muted settings-account-lead">
              本地账号与云端账号相互独立；可添加多个远程连接，每个远程服务器地址仅绑定一个云端账号，同一时间连接其中一个。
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
              添加远程连接
            </button>
          ) : null}
        </div>
      </header>

      {!hasConnections && !addingConnection ? (
        <div className="settings-cloud-empty" data-testid="settings-cloud-empty">
          <div className="settings-account-copy">
            <p className="settings-account-label">暂无远程连接</p>
            <p className="settings-muted settings-account-hint">
              当前未连接远程主机。添加远程连接后，可在连接内配置远程服务器地址并绑定一个云端账号。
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
            添加远程连接
          </button>
        </div>
      ) : null}

      {hasConnections ? (
        <div className="settings-cloud-list" data-testid="settings-cloud-accounts">
          {cloud.accounts.map((item) => (
            <div className="settings-cloud-card" key={`${item.origin ?? ''} ${item.id}`} data-testid="settings-cloud-card">
              <div className="settings-cloud-card-head">
                <div className="settings-cloud-card-title-row">
                  <p className="settings-account-label">{item.origin || '远程连接'}</p>
                  <span className={`settings-cloud-badge${item.active ? ' is-connected' : ''}`}>
                    {item.active ? '已连接' : '未连接'}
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
                            setCloudMessage('已断开当前远程连接。')
                            void onReloadCloud()
                            emitAppEvent('biu:account-token', undefined)
                          })
                          .catch((error) => setCloudMessage(error instanceof Error ? error.message : '断开失败'))
                      }}
                    >
                      断开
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
                            setCloudMessage('已切换远程连接。')
                            void onReloadCloud()
                            emitAppEvent('biu:account-token', undefined)
                          })
                          .catch((error) => setCloudMessage(error instanceof Error ? error.message : '连接失败'))
                      }}
                    >
                      连接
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
                          setCloudMessage('已移除远程连接。')
                          void onReloadCloud()
                          emitAppEvent('biu:account-token', undefined)
                        })
                        .catch((error) => setCloudMessage(error instanceof Error ? error.message : '移除失败'))
                    }}
                  >
                    移除
                  </button>
                </span>
              </div>
              <div className="settings-member-row">
                <span className="settings-member-identity">
                  <strong>{item.name || item.email || '云端账号'}</strong>
                  <small>
                    {item.name && item.email && item.name !== item.email ? item.email : '已绑定云端账号'}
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
              <p className="settings-account-label">新建远程连接</p>
              <span className="settings-cloud-badge">未绑定账号</span>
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
              取消
            </button>
          </div>

          <div className="settings-cloud-section">
            <div className="settings-account-copy">
              <p className="settings-account-label">远程服务器地址</p>
              <p className="settings-muted settings-account-hint">填写远端 BIU 服务地址，每个地址仅绑定一个云端账号。</p>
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
                    setOriginMessage(saved ? `远程服务地址已保存：${saved}` : '已清除自定义远程服务地址。')
                  })
                  .catch((error) => setOriginMessage(error instanceof Error ? error.message : '保存远程服务地址失败'))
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
                保存地址
              </button>
            </form>
            {originMessage ? <p className="settings-muted settings-account-hint">{originMessage}</p> : null}
          </div>

          <div className="settings-cloud-section is-divided">
            <div className="settings-account-copy">
              <p className="settings-account-label">云端账号</p>
              <p className="settings-muted settings-account-hint">
                登录或创建一个云端账号绑定到此远程连接；若该地址已有绑定账号，新绑定会替换原账号。
              </p>
            </div>
            <div className="settings-cloud-connect">
              <div className="settings-cloud-tabs" role="tablist" aria-label="云端账号操作方式">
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
                  登录已有云端账号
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
                  单独创建云端账号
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
                      setCloudMessage(cloudMode === 'register' ? '独立云端账号已创建并绑定。' : '云端账号已登录并绑定。')
                      setAddingConnection(false)
                      void onReloadCloud()
                      emitAppEvent('biu:account-token', undefined)
                    })
                    .catch((error) =>
                      setCloudMessage(error instanceof Error ? error.message : (cloudMode === 'register' ? '云端注册失败' : '云端登录失败')),
                    )
                }}
              >
                {cloudMode === 'register' ? (
                  <input
                    className="settings-account-input"
                    type="text"
                    maxLength={40}
                    placeholder="云端账号名（可选）"
                    value={cloudName}
                    data-testid="settings-cloud-name"
                    onChange={(event) => setCloudName(event.target.value)}
                  />
                ) : null}
                <input
                  className="settings-account-input"
                  type="email"
                  placeholder="云端邮箱"
                  value={cloudEmail}
                  data-testid="settings-cloud-email"
                  onChange={(event) => setCloudEmail(event.target.value)}
                />
                <input
                  className="settings-account-input"
                  type="password"
                  placeholder={cloudMode === 'register' ? '云端密码（至少 6 位）' : '云端密码'}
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
                  {cloudMode === 'register' ? '注册并绑定' : '登录并绑定'}
                </button>
              </form>
              <div className="settings-cloud-sync">
                <p className="settings-muted settings-account-hint">
                  或使用本地邮箱 {accountEmail || '（未设置）'} 和当前登录密码创建并绑定云端账号。创建后两边的密码分别修改。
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
                        setCloudMessage('云端账号已创建并绑定。')
                        setAddingConnection(false)
                        void onReloadCloud()
                        emitAppEvent('biu:account-token', undefined)
                      })
                      .catch((error) => setCloudMessage(error instanceof Error ? error.message : '创建并绑定失败'))
                  }}
                >
                  <button
                    className="settings-account-action"
                    type="submit"
                    data-testid="settings-cloud-sync-create"
                    disabled={!accountEmail}
                  >
                    创建并绑定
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
  if (typeof document === 'undefined') return null
  return createPortal(
    <div
      className="shell-workspace-create-overlay"
      role="presentation"
      onMouseDown={(event) => {
        if (event.target === event.currentTarget && !creatingLocation) onClose()
      }}
    >
      <section className="shell-workspace-create-dialog" role="dialog" aria-modal="true" aria-label="创建新空间">
        <header>
          <div>
            <h2>创建新空间</h2>
            <p>选择数据保存的位置，创建后也可以继续添加其他空间。</p>
          </div>
          <button
            type="button"
            aria-label="关闭"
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
            <strong>本机空间</strong>
            <small>数据只保存在当前设备，不上传云端。可通过局域网链接临时分享。</small>
            <em>{creatingLocation === 'device' ? '正在创建…' : '创建本机空间'}</em>
          </button>
          <button
            type="button"
            className="shell-workspace-create-card"
            disabled={Boolean(creatingLocation)}
            onClick={() => onCreate('cloud')}
          >
            <span className="shell-workspace-create-card-icon"><CloudIcon aria-hidden /></span>
            <strong>云端空间</strong>
            <small>数据保存在云端，可使用成员、权限和在线协作功能。</small>
            <em>{creatingLocation === 'cloud' ? '正在创建…' : '创建云端空间'}</em>
          </button>
        </div>
        {createError ? <p className="shell-workspace-create-error" role="alert">{createError}</p> : null}
      </section>
    </div>,
    document.body,
  )
}
