import './shell-workspace.css'
import { lazy, Suspense, useContext, useEffect, useRef, useState } from 'react'
import { UNSAFE_NavigationContext } from 'react-router-dom'
import { emitAppEvent, onAppEvent } from '@biu/biu-ui/app-events'
import { resetWorkspaceClientCaches } from '@biu/biu-ui/cache'
import { syncWorkspaceEndpoint } from '@biu/biu-ui/workspace-transport'
import { ArrowRightStartOnRectangleIcon, ChevronRightIcon, CloudIcon, Cog6ToothIcon, ComputerDesktopIcon, PlusIcon } from '@heroicons/react/16/solid'
import { AnchorMenu } from '@biu/biu-ui/anchor-menu'
import { AiAvatar } from '@biu/biu-ui/ai-avatar'
import { TagChip } from '@biu/biu-ui/tag-chip'
import { useWorkspaceProfile } from '@biu/biu-ui/use-workspace-profile'
import { clearWorkspaceId, writeWorkspaceId } from './tenant-fetch.ts'
import {
  accountFetch,
  defaultSessionPath,
  readAccountToken,
  refreshShellAccountStore,
  setShellAccountActiveWorkspace,
  useShellAccountStore,
  withSwitchTimeout,
  workspaceRoleLabel,
  writeAccountToken,
  type CollabWorkspace,
} from './shell-account-api.ts'

const ShellDesktopCreateWorkspaceDialog = lazy(() =>
  import('./shell-desktop-cloud-panel.tsx').then((m) => ({ default: m.ShellDesktopCreateWorkspaceDialog })),
)

function useOptionalRouterNavigate(): (to: string) => void {
  const navCtx = useContext(UNSAFE_NavigationContext)
  return (to: string) => {
    if (navCtx?.navigator) {
      navCtx.navigator.push(to)
      return
    }
    if (typeof window !== 'undefined' && window.history && window.location.pathname !== to) {
      window.history.pushState({}, '', to)
      window.dispatchEvent(new PopStateEvent('popstate'))
    }
  }
}

export function ShellWorkspaceSwitcher({ onWorkspaceSettings }: { onWorkspaceSettings?: () => void }) {
  const workspaceProfile = useWorkspaceProfile()
  const navigateInApp = useOptionalRouterNavigate()
  const workspaces = useShellAccountStore((s) => s.workspaces)
  const active = useShellAccountStore((s) => s.activeWorkspaceId)
  const me = useShellAccountStore((s) => s.me)
  const cloudAccounts = useShellAccountStore((s) => s.cloudAccounts)
  const localAccount = me ? String(me.name || me.email || '') : ''
  const localAvatar = me?.avatar ?? ''
  const localAccountId = me?.id ?? ''
  const hostOnline = me?.online === true

  const [open, setOpen] = useState(false)
  const [creating, setCreating] = useState(false)
  const [creatingLocation, setCreatingLocation] = useState<'device' | 'cloud' | null>(null)
  const [createError, setCreateError] = useState('')
  const [cloudMenuOpen, setCloudMenuOpen] = useState(false)
  const [triggerEl, setTriggerEl] = useState<HTMLButtonElement | null>(null)
  const [cloudExpandEl, setCloudExpandEl] = useState<HTMLButtonElement | null>(null)
  const switchingRef = useRef(false)

  useEffect(() => {
    const load = (fresh = false) => {
      const token = readAccountToken()
      if (!token) return
      void refreshShellAccountStore({ token, fresh, includeCloud: true })
    }
    load(false)
    const offAccount = onAppEvent('biu:account-token', () => load(true))
    return () => {
      offAccount()
    }
  }, [])

  if (!workspaces.length) return null
  const current = workspaces.find((workspace) => workspace.id === active) ?? workspaces[0]!
  const switchTo = (workspaceId: string) => {
    const token = readAccountToken()
    setOpen(false)
    if (!token || !workspaceId || workspaceId === active || switchingRef.current) return
    switchingRef.current = true
    setShellAccountActiveWorkspace(workspaceId)
    writeWorkspaceId(workspaceId)
    void withSwitchTimeout(
      accountFetch(token, '/api/account/active', {
        method: 'POST',
        body: JSON.stringify({ workspaceId }),
      })
        .then(() => syncWorkspaceEndpoint(workspaceId, { force: true }))
        .then(() => {
          resetWorkspaceClientCaches()
          setShellAccountActiveWorkspace(workspaceId)
          return accountFetch(token, '/api/agents')
        }),
    )
      .then((body) => {
        const sessions = (body as { sessions?: Array<{ id?: string; updatedAt?: number }> }).sessions ?? []
        const targetPath = defaultSessionPath(sessions)
        emitAppEvent('biu:workspace-switch', { workspaceId })
        navigateInApp(targetPath)
      })
      .catch(() => {
        resetWorkspaceClientCaches()
        emitAppEvent('biu:workspace-switch', { workspaceId })
        navigateInApp('/')
      })
      .finally(() => {
        switchingRef.current = false
      })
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
        await syncWorkspaceEndpoint(created.id, { force: true })
        resetWorkspaceClientCaches()
        const listed = (await accountFetch(token, '/api/agents')) as {
          sessions?: Array<{ id?: string; updatedAt?: number }>
        }
        setCreatingLocation(null)
        setCreating(false)
        setOpen(false)
        emitAppEvent('biu:workspace-switch', { workspaceId: created.id })
        navigateInApp(defaultSessionPath(listed.sessions ?? []))
        void refreshShellAccountStore({ token, fresh: true, includeCloud: true })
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
                          .then(async () => {
                            if (wasCloud) {
                              clearWorkspaceId()
                              await syncWorkspaceEndpoint('', { force: true })
                              resetWorkspaceClientCaches()
                              setOpen(false)
                            }
                            emitAppEvent('biu:account-token', undefined)
                            if (wasCloud) {
                              emitAppEvent('biu:workspace-switch', { workspaceId: '' })
                              navigateInApp('/')
                            }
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
                  .then(async () => {
                    clearWorkspaceId()
                    await syncWorkspaceEndpoint('', { force: true })
                    resetWorkspaceClientCaches()
                    setCloudMenuOpen(false)
                    setOpen(false)
                    emitAppEvent('biu:account-token', undefined)
                    emitAppEvent('biu:workspace-switch', { workspaceId: '' })
                    navigateInApp('/')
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
      {creating && !hostOnline && typeof document !== 'undefined' ? (
        <Suspense fallback={null}>
          <ShellDesktopCreateWorkspaceDialog
            creatingLocation={creatingLocation}
            createError={createError}
            onClose={() => setCreating(false)}
            onCreate={createWorkspace}
          />
        </Suspense>
      ) : null}
    </div>
  )
}

