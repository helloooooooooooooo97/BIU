import { useCallback, useEffect, useRef, useState } from 'react'
import { createPortal } from 'react-dom'
import { emitAppEvent, onAppEvent } from '@biu/biu-ui/app-events'
import { apiFetch } from '@biu/biu-ui/api-client'
import { resetWorkspaceClientCaches } from '@biu/biu-ui/cache'
import { syncWorkspaceEndpoint } from '@biu/biu-ui/workspace-transport'
import { ArrowRightStartOnRectangleIcon, CheckIcon, ChevronRightIcon, CloudIcon, Cog6ToothIcon, ComputerDesktopIcon, PlusIcon, XMarkIcon } from '@heroicons/react/16/solid'
import { AnchorMenu } from '@biu/biu-ui/anchor-menu'
import { AiAvatar } from '@biu/biu-ui/ai-avatar'
import { TagChip } from '@biu/biu-ui/tag-chip'
import { WorkspaceAvatar } from '@biu/biu-ui/workspace-avatar'
import { resetWorkspaceProfileHydrate } from '@biu/biu-ui/workspace-profile'
import { useWorkspaceProfile } from '@biu/biu-ui/use-workspace-profile'
import { chromeIcon } from './chrome-icon.ts'
import { clearWorkspaceId, writeSessionWorkspaceId, writeWorkspaceId } from './tenant-fetch.ts'
import {
  accountFetch,
  defaultSessionPath,
  getAccountMe,
  readAccountToken,
  withSwitchTimeout,
  workspaceRoleLabel,
  writeAccountToken,
  type CollabWorkspace,
} from './shell-account-api.ts'

async function fetchWorkspaceSwitcherState(token: string) {
  try {
    const [listed, current, me, cloud] = await Promise.all([
      accountFetch(token, '/api/account/workspaces') as Promise<{ workspaces?: CollabWorkspace[] }>,
      accountFetch(token, '/api/account/active') as Promise<{ workspaceId?: string }>,
      getAccountMe(token) as Promise<{ id?: string; email?: string; name?: string; avatar?: string; online?: boolean }>,
      accountFetch(token, '/api/account/cloud').catch(() => ({})) as Promise<{
        accounts?: Array<{ id: string; email?: string; name?: string; avatar?: string; origin?: string; active?: boolean }>
      }>,
    ])
    return {
      ok: true as const,
      workspaces: listed.workspaces ?? [],
      workspaceId: String(current.workspaceId ?? ''),
      localAccount: String(me.name || me.email || ''),
      localAvatar: String(me.avatar ?? ''),
      localAccountId: String(me.id ?? ''),
      hostOnline: me.online === true,
      cloudAccounts: Array.isArray(cloud.accounts) ? cloud.accounts : [],
    }
  } catch {
    return { ok: false as const }
  }
}

export function ShellWorkspaceSwitcher({ onWorkspaceSettings }: { onWorkspaceSettings?: () => void }) {
  const workspaceProfile = useWorkspaceProfile()
  const [workspaces, setWorkspaces] = useState<CollabWorkspace[]>([])
  const [active, setActive] = useState('')
  const [open, setOpen] = useState(false)
  const [creating, setCreating] = useState(false)
  const [creatingLocation, setCreatingLocation] = useState<'device' | 'cloud' | null>(null)
  const [createError, setCreateError] = useState('')
  const [localAccount, setLocalAccount] = useState('')
  const [localAvatar, setLocalAvatar] = useState('')
  const [localAccountId, setLocalAccountId] = useState('')
  const [hostOnline, setHostOnline] = useState(false)
  const [cloudAccounts, setCloudAccounts] = useState<Array<{ id: string; email?: string; name?: string; avatar?: string; origin?: string; active?: boolean }>>([])
  const [cloudMenuOpen, setCloudMenuOpen] = useState(false)
  const [triggerEl, setTriggerEl] = useState<HTMLButtonElement | null>(null)
  const [cloudExpandEl, setCloudExpandEl] = useState<HTMLButtonElement | null>(null)
  const switchingRef = useRef(false)

  useEffect(() => {
    let cancelled = false
    const load = async () => {
      const token = readAccountToken()
      if (!token) return
      const res = await fetchWorkspaceSwitcherState(token)
      if (cancelled) return
      if (!res.ok) {
        setWorkspaces([])
        return
      }
      setWorkspaces(res.workspaces)
      setActive(res.workspaceId)
      if (res.workspaceId) writeSessionWorkspaceId(res.workspaceId)
      setLocalAccount(res.localAccount)
      setLocalAvatar(res.localAvatar)
      setLocalAccountId(res.localAccountId)
      setHostOnline(res.hostOnline)
      setCloudAccounts(res.cloudAccounts)
    }
    void load()
    const offAccount = onAppEvent('biu:account-token', load)
    const offWorkspaceMeta = onAppEvent('biu:workspace-meta', (detail) => {
      if (!detail?.workspaceId) {
        void load()
        return
      }
      setWorkspaces((rows) =>
        rows.map((row) =>
          row.id === detail.workspaceId
            ? {
                ...row,
                ...(detail.name !== undefined ? { name: detail.name } : {}),
                ...(detail.avatar !== undefined ? { avatar: detail.avatar } : {}),
              }
            : row,
        ),
      )
    })
    return () => {
      cancelled = true
      offAccount()
      offWorkspaceMeta()
    }
  }, [])

  if (!workspaces.length) return null
  const current = workspaces.find((workspace) => workspace.id === active) ?? workspaces[0]!
  const switchTo = (workspaceId: string) => {
    const token = readAccountToken()
    setOpen(false)
    if (!token || !workspaceId || workspaceId === active || switchingRef.current) return
    switchingRef.current = true
    setActive(workspaceId)
    writeWorkspaceId(workspaceId)
    resetWorkspaceClientCaches()
    void withSwitchTimeout(
      accountFetch(token, '/api/account/active', {
        method: 'POST',
        body: JSON.stringify({ workspaceId }),
      })
        .then(() => syncWorkspaceEndpoint(workspaceId))
        .then(() => accountFetch(token, '/api/agents')),
    )
      .then((body) => {
        const sessions = (body as { sessions?: Array<{ id?: string; updatedAt?: number }> }).sessions ?? []
        window.location.assign(defaultSessionPath(sessions))
      })
      .catch(() => window.location.assign('/'))
  }
  const createWorkspace = (location: 'device' | 'cloud') => {
    const token = readAccountToken()
    if (!token || creatingLocation) return
    const name = location === 'device' ? '本机空间' : '云端空间'
    setCreateError('')
    setCreatingLocation(location)
    void accountFetch(token, '/api/account/workspaces', {
      method: 'POST',
      body: JSON.stringify({ name, location }),
    })
      .then(async (body) => {
        const created = body as CollabWorkspace
        writeWorkspaceId(created.id)
        await accountFetch(token, '/api/account/active', {
          method: 'POST',
          body: JSON.stringify({ workspaceId: created.id }),
        })
        await syncWorkspaceEndpoint(created.id)
        const listed = await accountFetch(token, '/api/agents') as { sessions?: Array<{ id?: string; updatedAt?: number }> }
        window.location.assign(defaultSessionPath(listed.sessions ?? []))
      })
      .catch((error) => {
        setCreatingLocation(null)
        setCreateError(error instanceof Error ? error.message : '创建失败')
      })
  }
  return (
    <div className="shell-workspace-switch-wrap">
      <button
        ref={setTriggerEl}
        type="button"
        className={`shell-workspace-switcher${open ? ' is-open' : ''}`}
        aria-label="切换空间"
        aria-haspopup="menu"
        aria-expanded={open}
        data-testid="shell-workspace-switcher"
        onClick={() => setOpen((value) => !value)}
      >
        {current.location === 'cloud' ? (
          <CloudIcon
            aria-hidden
            className="shell-workspace-switch-icon"
            data-testid="shell-workspace-switch-icon"
            data-location="cloud"
          />
        ) : (
          <ComputerDesktopIcon
            aria-hidden
            className="shell-workspace-switch-icon"
            data-testid="shell-workspace-switch-icon"
            data-location="device"
          />
        )}
        <span className="shell-workspace-switch-copy">
          <strong>{current.name}</strong>
        </span>
      </button>
      {open ? (
        <AnchorMenu
          anchor={triggerEl}
          onClose={() => {
            setOpen(false)
            setCloudMenuOpen(false)
          }}
          inside={(node) => node instanceof Element && Boolean(node.closest('.shell-workspace-cloud-accounts'))}
          placement="bottom"
          minWidth={240}
          zIndex={100}
          className="shell-workspace-menu"
          role="menu"
          aria-label="选择空间"
          data-testid="shell-workspace-menu"
        >
          <div className="shell-workspace-menu-list">
            {workspaces.map((workspace) => (
              <button
                key={workspace.id}
                type="button"
                role="menuitemradio"
                aria-checked={workspace.id === active}
                className={`shell-workspace-menu-item${workspace.id === active ? ' is-active' : ''}`}
                onClick={() => switchTo(workspace.id)}
              >
                {workspace.location === 'cloud' ? (
                  <CloudIcon aria-hidden className="shell-workspace-menu-icon" data-location="cloud" />
                ) : (
                  <ComputerDesktopIcon aria-hidden className="shell-workspace-menu-icon" data-location="device" />
                )}
                <span className="shell-workspace-menu-copy">
                  <strong>{workspace.name}</strong>
                </span>
                <small className="shell-workspace-menu-role">
                  <TagChip id={workspace.role} label={workspaceRoleLabel(workspace.role)} />
                </small>
              </button>
            ))}
          </div>
          <div className="shell-workspace-menu-actions">
            <button
              type="button"
              className="shell-workspace-menu-action"
              disabled={Boolean(creatingLocation)}
              onClick={() => {
                setCreateError('')
                if (hostOnline) {
                  createWorkspace('cloud')
                  return
                }
                setOpen(false)
                setCreating(true)
              }}
            >
              <PlusIcon className="size-4" />
              <span>{hostOnline && creatingLocation ? '正在创建…' : '创建空间'}</span>
            </button>
            {hostOnline && createError ? <p className="shell-workspace-create-error" role="alert">{createError}</p> : null}
            <button
              type="button"
              className="shell-workspace-menu-action"
              onClick={() => {
                setOpen(false)
                onWorkspaceSettings?.()
              }}
            >
              <Cog6ToothIcon className="size-4" />
              <span>空间设置</span>
            </button>
            {hostOnline ? null : (() => {
              const isDeviceActive = current.location !== 'cloud'
              const localShownName = isDeviceActive
                ? (workspaceProfile.name || workspaceProfile.fallbackName || localAccount || '本机账号')
                : (localAccount || '本机账号')
              const localShownAvatar = isDeviceActive
                ? (workspaceProfile.hydrated ? workspaceProfile.avatar : (workspaceProfile.avatar || localAvatar))
                : localAvatar
              return (
              <div className="shell-workspace-menu-account" data-testid="shell-workspace-local-account">
                <span className="shell-workspace-account-avatar" aria-hidden>
                  {localShownAvatar ? (
                    <img src={localShownAvatar} alt="" />
                  ) : (
                    <AiAvatar seed={(isDeviceActive && workspaceProfile.accountId) || localAccountId || localShownName || 'biu-ai'} />
                  )}
                </span>
                <span className="shell-workspace-menu-copy">
                  <strong>{localShownName}</strong>
                </span>
                <button
                  type="button"
                  aria-label="退出"
                  data-testid="shell-workspace-local-logout"
                  onClick={() => {
                    setOpen(false)
                    writeAccountToken('')
                  }}
                >
                  <ArrowRightStartOnRectangleIcon aria-hidden />
                </button>
              </div>
              )
            })()}
            {(() => {
              const activeCloud = cloudAccounts.find((item) => item.active)
              const isCloudActive = current.location === 'cloud'
              const shownName = workspaceProfile.name || workspaceProfile.fallbackName || localAccount
              const shownAvatar = workspaceProfile.hydrated ? workspaceProfile.avatar : (workspaceProfile.avatar || localAvatar)
              const cloudShownAvatar = isCloudActive
                ? (workspaceProfile.hydrated ? workspaceProfile.avatar : (workspaceProfile.avatar || activeCloud?.avatar || ''))
                : (activeCloud?.avatar || '')
              const cloudShownName = isCloudActive
                ? (workspaceProfile.name || workspaceProfile.fallbackName || activeCloud?.name || activeCloud?.email || '暂时无账号')
                : (activeCloud?.name || activeCloud?.email || '暂时无账号')
              return (
                <div className="shell-workspace-menu-account" data-testid="shell-workspace-cloud-account">
                  {hostOnline ? (
                    <span className="shell-workspace-account-avatar" aria-hidden>
                      {shownAvatar ? (
                        <img src={shownAvatar} alt="" />
                      ) : (
                        <AiAvatar seed={workspaceProfile.accountId || localAccountId || shownName || 'biu-ai'} />
                      )}
                    </span>
                  ) : activeCloud ? (
                    <span className="shell-workspace-account-avatar" aria-hidden>
                      {cloudShownAvatar ? (
                        <img src={cloudShownAvatar} alt="" />
                      ) : (
                        <AiAvatar seed={(isCloudActive && workspaceProfile.accountId) || activeCloud.id || cloudShownName || activeCloud.email || 'biu-ai'} />
                      )}
                    </span>
                  ) : (
                    <CloudIcon aria-hidden />
                  )}
                  <span className="shell-workspace-menu-copy">
                    <strong className={!hostOnline && !activeCloud ? 'is-empty' : ''}>
                      {hostOnline ? (shownName || '云端账号') : cloudShownName}
                    </strong>
                  </span>
                  <span className="shell-workspace-menu-account-actions">
                    <button
                      type="button"
                      aria-label="退出"
                      data-testid="shell-workspace-cloud-logout"
                      onClick={() => {
                        if (hostOnline) {
                          setOpen(false)
                          writeAccountToken('')
                          return
                        }
                        const token = readAccountToken()
                        const wasCloud = current.location === 'cloud'
                        void accountFetch(token, '/api/account/cloud', { method: 'DELETE' })
                          .then(() => {
                            if (wasCloud) {
                              clearWorkspaceId()
                              resetWorkspaceClientCaches()
                              setOpen(false)
                            }
                            emitAppEvent('biu:account-token', undefined)
                            if (wasCloud) window.location.assign('/')
                          })
                          .catch((error) => {
                            console.warn('[shell] cloud logout failed', error)
                          })
                      }}
                    >
                      <ArrowRightStartOnRectangleIcon aria-hidden />
                    </button>
                    {hostOnline ? null : (
                      <button
                        ref={setCloudExpandEl}
                        type="button"
                        aria-label="更多在线账号"
                        aria-expanded={cloudMenuOpen}
                        data-testid="shell-workspace-cloud-expand"
                        onClick={() => setCloudMenuOpen((value) => !value)}
                      >
                        <ChevronRightIcon aria-hidden />
                      </button>
                    )}
                  </span>
                </div>
              )
            })()}
          </div>
        </AnchorMenu>
      ) : null}
      {open && cloudMenuOpen && !hostOnline ? (
        <AnchorMenu
          anchor={cloudExpandEl}
          onClose={() => setCloudMenuOpen(false)}
          placement="right"
          minWidth={220}
          zIndex={120}
          className="shell-workspace-menu shell-workspace-cloud-accounts"
          role="menu"
          aria-label="在线账号"
          data-testid="shell-workspace-cloud-accounts"
        >
          {cloudAccounts.length ? cloudAccounts.map((item) => (
            <button
              key={`${item.origin ?? ''} ${item.id}`}
              type="button"
              className={`shell-workspace-menu-item${item.active ? ' is-active' : ''}`}
              onClick={() => {
                const token = readAccountToken()
                void accountFetch(token, '/api/account/cloud/active', {
                  method: 'POST',
                  body: JSON.stringify({ remoteAccountId: item.id, origin: item.origin }),
                })
                  .then(() => {
                    clearWorkspaceId()
                    resetWorkspaceClientCaches()
                    setCloudMenuOpen(false)
                    setOpen(false)
                    emitAppEvent('biu:account-token', undefined)
                    window.location.assign('/')
                  })
                  .catch((error) => {
                    console.warn('[shell] cloud account switch failed', item.id, error)
                  })
              }}
            >
              <span className="shell-workspace-account-avatar" aria-hidden>
                {item.avatar ? (
                  <img src={item.avatar} alt="" />
                ) : (
                  <AiAvatar seed={item.id || item.name || item.email || 'biu-ai'} />
                )}
              </span>
              <span className="shell-workspace-menu-copy">
                <strong>{item.name || item.email || '在线账号'}</strong>
              </span>
            </button>
          )) : <p className="shell-workspace-cloud-empty">暂无在线账号</p>}
        </AnchorMenu>
      ) : null}
      {creating && typeof document !== 'undefined' ? createPortal(
        <div
          className="shell-workspace-create-overlay"
          role="presentation"
          onMouseDown={(event) => {
            if (event.target === event.currentTarget && !creatingLocation) setCreating(false)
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
                onClick={() => setCreating(false)}
              >
                <XMarkIcon className="size-4" />
              </button>
            </header>
            <div className="shell-workspace-create-cards">
              <button
                type="button"
                className="shell-workspace-create-card"
                disabled={Boolean(creatingLocation)}
                onClick={() => createWorkspace('device')}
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
                onClick={() => createWorkspace('cloud')}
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
      ) : null}
    </div>
  )
}

