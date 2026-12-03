import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { emitAppEvent, onAppEvent } from '@biu/biu-ui/app-events'
import { apiFetch } from '@biu/biu-ui/api-client'
import { ArrowPathIcon, CameraIcon, CheckIcon, ChevronDownIcon, ChevronRightIcon } from '@heroicons/react/16/solid'
import { AI_AVATAR_THEMES, AiAvatar, buildAiAvatarDataUrl, detectAiAvatarTheme } from '@biu/biu-ui/ai-avatar'
import { hydrateWorkspaceProfile, resetWorkspaceProfileHydrate, writeWorkspaceProfile } from '@biu/biu-ui/workspace-profile'
import { useWorkspaceProfile } from '@biu/biu-ui/use-workspace-profile'
import { chromeIcon } from './chrome-icon.ts'
import {
  accountFetch,
  getAccountMe,
  readAccountToken,
  readAvatarFile,
  resetAccountMeGet,
} from './shell-account-api.ts'

export function ShellSettingsAccount() {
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
        setProfileMessage(error instanceof Error ? error.message : '保存失败')
      })
      .finally(() => {
        if (!isAvatarOnly && seq === saveSeqRef.current) setSavingProfile(false)
      })
  }

  return (
    <section className="settings-account" data-testid="settings-account">
      <header className="settings-account-head">
        <h3 className="settings-account-title">账户</h3>
        <p className="settings-muted settings-account-lead">管理你在当前空间的昵称、头像与登录信息。</p>
      </header>
      <form
        className="settings-account-row settings-account-profile-row"
        onSubmit={(event) => {
          event.preventDefault()
          const next = accountName.trim()
          if (!next) {
            setProfileMessage('空间昵称不能为空')
            return
          }
          saveAccountProfile({ name: next }, '空间昵称已保存。')
        }}
      >
        <div className="settings-account-photo is-compact">
          <button
            type="button"
            className="settings-account-avatar is-compact"
            data-testid="settings-account-profile-avatar"
            title="更换头像"
            aria-label="更换头像"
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
              onClick={() => saveAccountProfile({ avatar: '' }, '已恢复默认头像。')}
            >
              恢复默认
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
                .then((avatar) => saveAccountProfile({ avatar }, '头像已更新。'))
                .catch((error) => setProfileMessage(error instanceof Error ? error.message : '头像读取失败'))
            }}
          />
        </div>
        <div className="settings-account-profile-fields">
          <label className="settings-account-label" htmlFor="settings-account-global-name">空间昵称</label>
          <div className="settings-account-field-row">
            <input
              id="settings-account-global-name"
              className="settings-account-input"
              data-testid="settings-account-global-name"
              value={accountName}
              maxLength={40}
              placeholder="设置空间昵称"
              onChange={(event) => setAccountName(event.target.value)}
            />
            <button
              className="settings-account-action"
              type="submit"
              data-testid="settings-account-save-name"
              disabled={savingProfile || !accountName.trim() || accountName.trim() === currentName}
            >
              保存
            </button>
          </div>
          <p className="settings-muted settings-account-hint">
            {profileMessage || '仅用于当前空间，切换不同空间会展示对应空间的昵称与头像。'}
          </p>
        </div>
      </form>
      <div className="settings-account-row is-stacked settings-avatar-studio" data-testid="settings-avatar-studio">
        <div className="settings-avatar-group">
          <div className="settings-avatar-group-head">
            <span className="settings-account-label">头像</span>
            <button
              type="button"
              className="settings-avatar-shuffle"
              data-testid="settings-avatar-ai-shuffle"
              disabled={savingProfile}
              title="重新生成头像光晕构图"
              onClick={() => {
                const nextVariant = aiVariant + 1
                setAiVariant(nextVariant)
                const themeId = activeAiTheme || AI_AVATAR_THEMES[0]!.id
                saveAccountProfile(
                  { avatar: buildAiAvatarDataUrl(themeId, `${baseSeed}:${nextVariant}`) },
                  '已切换为新头像。',
                )
              }}
            >
              <ArrowPathIcon className="size-3.5" />
              <span>换一版</span>
            </button>
          </div>
          <div className="settings-avatar-swatches" role="group" aria-label="预设头像">
            {aiAvatarSwatches.map(({ theme, previewUrl }) => (
              <button
                key={theme.id}
                type="button"
                className={`settings-avatar-swatch${activeAiTheme === theme.id ? ' is-on' : ''}`}
                data-testid={`settings-avatar-theme-${theme.id}`}
                title={theme.label}
                aria-label={`选择${theme.label}头像`}
                aria-pressed={activeAiTheme === theme.id}
                disabled={savingProfile}
                onClick={() => saveAccountProfile({ avatar: previewUrl }, `已切换为${theme.label}头像。`)}
              >
                <img src={previewUrl} alt="" />
              </button>
            ))}
          </div>
        </div>
      </div>
      <div className="settings-account-row">
        <div className="settings-account-copy">
          <p className="settings-account-label">登录邮箱</p>
          <p className="settings-muted settings-account-hint" data-testid="settings-account-email">
            {account.email || '未设置'}
          </p>
        </div>
      </div>
    </section>
  )
}

export function ShellSettingsConnections() {
  const [account, setAccount] = useState<{ email: string; online: boolean }>({ email: '', online: false })
  const [cloud, setCloud] = useState<{
    available: boolean
    connected: boolean
    configuredOrigin: string
    origin?: string
    account?: { id?: string; name?: string; email?: string }
    accounts: Array<{ id: string; name?: string; email?: string; origin?: string; active?: boolean }>
  }>({ available: false, connected: false, configuredOrigin: '', accounts: [] })
  const [addingConnection, setAddingConnection] = useState(false)
  const [remoteOrigin, setRemoteOrigin] = useState('')
  const [originMessage, setOriginMessage] = useState('')
  const [cloudMode, setCloudMode] = useState<'login' | 'register'>('login')
  const [cloudName, setCloudName] = useState('')
  const [cloudEmail, setCloudEmail] = useState('')
  const [cloudPassword, setCloudPassword] = useState('')
  const [cloudMessage, setCloudMessage] = useState('')
  const token = readAccountToken()

  const loadCloud = () =>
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
            ? (body.accounts as Array<{ id: string; name?: string; email?: string; origin?: string; active?: boolean }>)
            : [],
        })
        setRemoteOrigin((prev) => prev || configuredOrigin)
        if (connected || configuredOrigin) setAddingConnection(false)
      })
      .catch(() => setCloud({ available: false, connected: false, configuredOrigin: '', accounts: [] }))

  useEffect(() => {
    if (!token) return
    void getAccountMe(token)
      .then((body) => setAccount({ email: String(body.email ?? ''), online: body.online === true }))
      .catch(() => setAccount({ email: '', online: false }))
    void loadCloud()
  }, [token])

  const hasConnections = cloud.accounts.length > 0

  return (
    <section className="settings-account" data-testid="settings-connections">
      <header className="settings-account-head">
        <div className="settings-cloud-card-head">
          <div>
            <h3 className="settings-account-title">连接</h3>
            <p className="settings-muted settings-account-lead">
              本地账号与云端账号相互独立；可添加多个远程连接，每个远程服务器地址仅绑定一个云端账号，同一时间连接其中一个。
            </p>
          </div>
          {!account.online && cloud.available && hasConnections && !addingConnection ? (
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
      {!account.online && cloud.available ? (
        <>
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
                                void loadCloud()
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
                                void loadCloud()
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
                              void loadCloud()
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
                          void loadCloud()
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
                      或使用本地邮箱 {account.email || '（未设置）'} 和当前登录密码创建并绑定云端账号。创建后两边的密码分别修改。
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
                            void loadCloud()
                            emitAppEvent('biu:account-token', undefined)
                          })
                          .catch((error) => setCloudMessage(error instanceof Error ? error.message : '创建并绑定失败'))
                      }}
                    >
                      <button
                        className="settings-account-action"
                        type="submit"
                        data-testid="settings-cloud-sync-create"
                        disabled={!account.email}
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
      ) : (
        <div className="settings-account-row">
          <div className="settings-account-copy">
            <p className="settings-account-label">云端连接</p>
            <p className="settings-muted settings-account-hint">
              {account.online ? '当前已在云端服务模式运行。' : '当前没有配置中心服务，单机功能可以完整使用。'}
            </p>
          </div>
        </div>
      )}
    </section>
  )
}

export function ShellSettingsSecurity() {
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
        <h3 className="settings-account-title">安全</h3>
        <p className="settings-muted settings-account-lead">管理当前账号的登录密码与已登录设备。</p>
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
              setMessage('密码已修改，其他设备已退出。')
              void loadSessions()
            })
            .catch((error) => setMessage(error instanceof Error ? error.message : '修改失败'))
        }}
      >
        <div className="settings-account-copy">
          <p className="settings-account-label">修改密码</p>
          <p className="settings-muted settings-account-hint">修改密码后，其他已登录设备会自动退出。</p>
        </div>
        <div className="settings-cloud-login">
          <input
            className="settings-account-input"
            type="password"
            placeholder="当前密码"
            value={currentPassword}
            onChange={(event) => setCurrentPassword(event.target.value)}
          />
          <input
            className="settings-account-input"
            type="password"
            placeholder="新密码（至少 6 位）"
            value={nextPassword}
            onChange={(event) => setNextPassword(event.target.value)}
          />
          <button className="settings-account-action" type="submit" disabled={!currentPassword || !nextPassword}>
            修改密码
          </button>
        </div>
        {message ? <p className="settings-muted settings-account-hint">{message}</p> : null}
      </form>
      <div className="settings-account-row is-stacked">
        <div className="settings-account-copy">
          <p className="settings-account-label">登录设备</p>
          <p className="settings-muted settings-account-hint">查看并移除已授权的登录会话。</p>
        </div>
        <div className="settings-account-sessions" data-testid="settings-account-sessions">
          {sessions.map((session) => (
            <div className="settings-member-row" key={String(session.id)}>
              <span>{String(session.device_name || '设备')}</span>
              <span className="settings-muted">
                {session.revoked_at
                  ? '已退出'
                  : `最近使用：${new Date(Number(session.last_seen_at)).toLocaleString()} · 到期：${new Date(Number(session.expires_at)).toLocaleString()}`}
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
                  移除
                </button>
              ) : null}
            </div>
          ))}
        </div>
      </div>
    </section>
  )
}
