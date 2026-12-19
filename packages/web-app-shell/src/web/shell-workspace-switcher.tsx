import './shell-workspace.css'
import './locales/index.ts'
import { lazy, Suspense, useContext, useEffect, useRef, useState } from 'react'
import * as DropdownMenu from '@radix-ui/react-dropdown-menu'
import { UNSAFE_NavigationContext } from 'react-router-dom'
import { translateApiError } from '@biu/web-client/api-client'
import { emitAppEvent, onAppEvent } from '@biu/web-client/app-events'
import { useT } from '@biu/public-i18n/react'
import { resetWorkspaceClientCaches } from '@biu/web-client/cache'
import { overlayPortalRoot, overlayZ } from '@biu/biu-ui/overlay-portal'
import { syncWorkspaceEndpoint } from '@biu/web-client/workspace-transport'
import { ArrowRightStartOnRectangleIcon, ChevronRightIcon, CloudIcon, Cog6ToothIcon, ComputerDesktopIcon, PlusIcon } from '@heroicons/react/24/outline'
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
  const t = useT('shell')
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
  const pointerToggleRef = useRef(false)
  const cloudPointerToggleRef = useRef(false)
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
    const name = location === 'device' ? t('workspaceSwitcher.defaultDeviceName') : t('workspaceSwitcher.defaultCloudName')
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
        setCreateError(translateApiError(error, t('workspaceSwitcher.createFailed')))
      })
  }
  return (
    <div className="shell-workspace-switch-wrap">
      <DropdownMenu.Root
        open={open}
        onOpenChange={(next) => {
          setOpen(next)
          if (!next) setCloudMenuOpen(false)
        }}
        modal={false}
      >
        <DropdownMenu.Trigger asChild>
          <button
            type="button"
            className={`shell-workspace-switcher${open ? ' is-open' : ''}`}
            aria-label={t('workspaceSwitcher.switchAria')}
            data-testid="shell-workspace-switcher"
            onPointerDown={(event) => {
              if (event.button === 0 && !event.ctrlKey) {
                pointerToggleRef.current = true
              }
            }}
            onClick={() => {
              if (pointerToggleRef.current) {
                pointerToggleRef.current = false
                return
              }
              setOpen((value) => {
                const next = !value
                if (!next) setCloudMenuOpen(false)
                return next
              })
            }}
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
        </DropdownMenu.Trigger>
        <DropdownMenu.Portal container={overlayPortalRoot() ?? undefined}>
          <DropdownMenu.Content
            align="start"
            side="bottom"
            sideOffset={4}
            collisionPadding={8}
            className="shell-workspace-menu"
            aria-label={t('workspaceSwitcher.selectAria')}
            data-testid="shell-workspace-menu"
            style={{ minWidth: 240, zIndex: overlayZ(100) }}
            onCloseAutoFocus={(event) => event.preventDefault()}
          >
            <DropdownMenu.RadioGroup
              value={active}
              onValueChange={switchTo}
              className="shell-workspace-menu-list"
            >
              {workspaces.map((workspace) => (
                <DropdownMenu.RadioItem
                  key={workspace.id}
                  value={workspace.id}
                  className={`shell-workspace-menu-item${workspace.id === active ? ' is-active' : ''}`}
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
                </DropdownMenu.RadioItem>
              ))}
            </DropdownMenu.RadioGroup>
            <div className="shell-workspace-menu-actions">
              <DropdownMenu.Item
                className="shell-workspace-menu-action"
                disabled={Boolean(creatingLocation)}
                onSelect={(event) => {
                  setCreateError('')
                  if (hostOnline) {
                    event.preventDefault()
                    createWorkspace('cloud')
                    return
                  }
                  setOpen(false)
                  setCreating(true)
                }}
              >
                <PlusIcon className="size-4" />
                <span>{hostOnline && creatingLocation ? t('workspaceSwitcher.creating') : t('workspaceSwitcher.createWorkspace')}</span>
              </DropdownMenu.Item>
              {hostOnline && createError ? <p className="shell-workspace-create-error" role="alert">{createError}</p> : null}
              <DropdownMenu.Item
                className="shell-workspace-menu-action"
                onSelect={() => {
                  setOpen(false)
                  onWorkspaceSettings?.()
                }}
              >
                <Cog6ToothIcon className="size-4" />
                <span>{t('workspaceSwitcher.workspaceSettings')}</span>
              </DropdownMenu.Item>
              {hostOnline ? null : (() => {
                const isDeviceActive = current.location !== 'cloud'
                const localShownName = isDeviceActive
                  ? (workspaceProfile.name || workspaceProfile.fallbackName || localAccount || t('workspaceSwitcher.localAccount'))
                  : (localAccount || t('workspaceSwitcher.localAccount'))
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
                    aria-label={t('workspaceSwitcher.logout')}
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
                  ? (workspaceProfile.name || workspaceProfile.fallbackName || activeCloud?.name || activeCloud?.email || t('workspaceSwitcher.noAccount'))
                  : (activeCloud?.name || activeCloud?.email || t('workspaceSwitcher.noAccount'))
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
                        {hostOnline ? (shownName || t('workspaceSwitcher.cloudAccount')) : cloudShownName}
                      </strong>
                    </span>
                    <span className="shell-workspace-menu-account-actions">
                      <button
                        type="button"
                        aria-label={t('workspaceSwitcher.logout')}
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
                        <DropdownMenu.Sub open={cloudMenuOpen} onOpenChange={setCloudMenuOpen}>
                          <DropdownMenu.SubTrigger asChild>
                            <button
                              type="button"
                              aria-label={t('workspaceSwitcher.moreOnlineAccounts')}
                              aria-expanded={cloudMenuOpen}
                              data-testid="shell-workspace-cloud-expand"
                              onPointerDown={(event) => {
                                if (event.button === 0 && !event.ctrlKey) {
                                  cloudPointerToggleRef.current = true
                                }
                              }}
                              onClick={(event) => {
                                event.stopPropagation()
                                if (cloudPointerToggleRef.current) {
                                  cloudPointerToggleRef.current = false
                                  return
                                }
                                setCloudMenuOpen((value) => !value)
                              }}
                            >
                              <ChevronRightIcon aria-hidden />
                            </button>
                          </DropdownMenu.SubTrigger>
                          <DropdownMenu.Portal container={overlayPortalRoot() ?? undefined}>
                            <DropdownMenu.SubContent
                              sideOffset={8}
                              collisionPadding={8}
                              className="shell-workspace-menu shell-workspace-cloud-accounts"
                              aria-label={t('workspaceSwitcher.onlineAccounts')}
                              data-testid="shell-workspace-cloud-accounts"
                              style={{ minWidth: 220, zIndex: overlayZ(120) }}
                            >
                              {cloudAccounts.length ? cloudAccounts.map((item) => (
                                <DropdownMenu.Item
                                  key={`${item.origin ?? ''} ${item.id}`}
                                  className={`shell-workspace-menu-item${item.active ? ' is-active' : ''}`}
                                  onSelect={() => {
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
                                    <strong>{item.name || item.email || t('workspaceSwitcher.onlineAccountFallback')}</strong>
                                  </span>
                                </DropdownMenu.Item>
                              )) : <p className="shell-workspace-cloud-empty">{t('workspaceSwitcher.noOnlineAccounts')}</p>}
                            </DropdownMenu.SubContent>
                          </DropdownMenu.Portal>
                        </DropdownMenu.Sub>
                      )}
                    </span>
                  </div>
                )
              })()}
            </div>
          </DropdownMenu.Content>
        </DropdownMenu.Portal>
      </DropdownMenu.Root>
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

