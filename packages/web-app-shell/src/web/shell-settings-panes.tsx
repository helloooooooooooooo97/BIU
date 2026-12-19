import { lazy, Suspense, useCallback, useEffect, useState } from 'react'
import './shell-settings.css'
import './locales/index.ts'
import { t as globalT } from '@biu/public-i18n'
import { useI18n, useT } from '@biu/public-i18n/react'
import {
  CloudIcon,
  CommandLineIcon,
  CircleStackIcon,
  CpuChipIcon,
  GlobeAltIcon,
  LanguageIcon,
  LinkIcon,
  LockClosedIcon,
  ShieldCheckIcon,
  SwatchIcon,
  UserCircleIcon,
  UserGroupIcon,
} from '@heroicons/react/24/outline'
import { emitAppEvent, onAppEvent, onAppEvents } from '@biu/web-client/app-events'
import { stashPendingObservabilityTarget, type OpenObservabilityTabDetail } from '@biu/web-diagnostics/target'
import type { SlotProps, SlotsService } from '@biu/web-slots'
import { chromeIcon } from './chrome-icon.ts'
import { getWorkspaceProfile } from './data-bridge.ts'
import { getAccountMe, readAccountToken } from './shell-account-api.ts'

export const OBSERVABILITY_WORKBENCH_TAB_ID = 'observability'

export const ShellSettingsAccount = lazy(() =>
  import('./shell-settings-account.tsx').then((m) => ({ default: m.ShellSettingsAccount })),
)
export const ShellSettingsConnections = lazy(() =>
  import('./shell-settings-account.tsx').then((m) => ({ default: m.ShellSettingsConnections })),
)
export const ShellSettingsSecurity = lazy(() =>
  import('./shell-settings-account.tsx').then((m) => ({ default: m.ShellSettingsSecurity })),
)
export const ShellSettingsWorkspace = lazy(() =>
  import('./shell-settings-collab.tsx').then((m) => ({ default: m.ShellSettingsWorkspace })),
)
export const ShellSettingsMembers = lazy(() =>
  import('./shell-settings-collab.tsx').then((m) => ({ default: m.ShellSettingsMembers })),
)
export const ShellSettingsPermissions = lazy(() =>
  import('./shell-settings-collab.tsx').then((m) => ({ default: m.ShellSettingsPermissions })),
)
export const ShellSettingsLanguage = lazy(() =>
  import('./shell-settings-tools.tsx').then((m) => ({ default: m.ShellSettingsLanguage })),
)
export const ShellSettingsAppearance = lazy(() =>
  import('./shell-settings-tools.tsx').then((m) => ({ default: m.ShellSettingsAppearance })),
)
export const ShellSettingsMcp = lazy(() =>
  import('./shell-settings-tools.tsx').then((m) => ({ default: m.ShellSettingsMcp })),
)
export const ShellSettingsShortcuts = lazy(() =>
  import('./shell-settings-tools.tsx').then((m) => ({ default: m.ShellSettingsShortcuts })),
)
export const ShellSettingsPublicPlugins = lazy(() =>
  import('./shell-settings-public-plugins.tsx').then((m) => ({ default: m.ShellSettingsPublicPlugins })),
)
export const ShellSettingsDiagnostics = lazy(() =>
  import('@biu/web-diagnostics').then((m) => ({ default: m.ShellSettingsDiagnostics })),
)
export const LazyObservabilityWorkbenchTab = lazy(() =>
  import('@biu/web-diagnostics').then((m) => ({ default: m.ObservabilityWorkbenchTab })),
)

export function ObservabilityWorkbenchSlotPane(tabProps: SlotProps & { paneId?: string; active?: boolean }) {
  return (
    <div
      className="relative flex h-full min-h-0 w-full min-w-0 flex-1 overflow-hidden"
      data-testid="workbench-tab-observability"
    >
      <Suspense fallback={null}>
        <LazyObservabilityWorkbenchTab paneId={tabProps.paneId} active={tabProps.active} mode="workbench" />
      </Suspense>
    </div>
  )
}

export function useRegisterObservabilityWorkbenchTab(
  slots: SlotsService | null | undefined,
  hasOpsAccess: boolean,
): void {
  const { locale } = useI18n('shell')
  useEffect(() => {
    if (!slots || !hasOpsAccess) return
    const dispose = slots.place('workbench-tabs', ObservabilityWorkbenchSlotPane, {
      key: 'builtin:observability',
      order: 55,
      props: () => ({
        tabId: OBSERVABILITY_WORKBENCH_TAB_ID,
        tabLabel: globalT('shell:workbench.tabs.observability'),
        tabDescription: globalT('shell:workbench.tabs.observabilityDesc'),
        tabIcon: CpuChipIcon,
        requiresSession: false,
        repeatable: true,
      }),
    })
    return () => {
      void dispose()
    }
  }, [slots, hasOpsAccess, locale])
}

export function useObservabilityWorkbenchBridge({
  hasOpsAccess,
  setSettingsOpen,
}: {
  hasOpsAccess: boolean
  setSettingsOpen: (open: boolean) => void
}): void {
  useEffect(() => {
    if (!hasOpsAccess) return
    return onAppEvent('biu:open-observability-tab', (detail: OpenObservabilityTabDetail | undefined) => {
      stashPendingObservabilityTarget(detail)
      setSettingsOpen(false)
      emitAppEvent('biu:workbench-open')
      emitAppEvent(
        'biu:workbench-tab',
        detail?.split === 'right'
          ? { tabId: OBSERVABILITY_WORKBENCH_TAB_ID, split: 'right' }
          : OBSERVABILITY_WORKBENCH_TAB_ID,
      )
    })
  }, [hasOpsAccess, setSettingsOpen])
}

export function useShellSettings() {
  const [settingsOpen, setSettingsOpen] = useState(false)
  const [settingsTab, setSettingsTab] = useState<string>('account')
  const [workspaceLocation, setWorkspaceLocation] = useState<'device' | 'cloud'>('device')
  const [isSuperAdmin, setIsSuperAdmin] = useState(false)

  const openSettings = useCallback((tab?: string) => {
    if (tab) setSettingsTab(tab)
    setSettingsOpen(true)
  }, [])

  const syncProfileAndAdmin = useCallback((isLive: () => boolean) => {
    void getWorkspaceProfile()
      .then((profile) => {
        if (!isLive()) return
        const next = profile?.dataLocation === 'cloud' ? 'cloud' : 'device'
        setWorkspaceLocation(next)
        if (next === 'device') setSettingsTab((current) => (current === 'members' ? 'workspace' : current))
      })
      .catch(() => {
        if (isLive()) setWorkspaceLocation('device')
      })
    void getAccountMe(readAccountToken())
      .then((raw) => {
        if (!isLive() || !raw) return
        const me = raw as { isSuperAdmin?: boolean; online?: boolean }
        const nextAdmin = Boolean(me.isSuperAdmin || me.online === false)
        setIsSuperAdmin(nextAdmin)
        if (!nextAdmin) {
          setSettingsTab((current) =>
            current === 'public-plugins' || current === 'diagnostics' ? 'account' : current,
          )
        }
      })
      .catch(() => undefined)
  }, [])

  useEffect(() => {
    let live = true
    const isLive = () => live
    syncProfileAndAdmin(isLive)
    const stop = onAppEvents(['biu:account-token', 'biu:workspace-profile'], () => {
      syncProfileAndAdmin(isLive)
    })
    return () => {
      live = false
      stop()
    }
  }, [syncProfileAndAdmin])

  useEffect(() => {
    if (!settingsOpen) return
    let live = true
    syncProfileAndAdmin(() => live)
    return () => {
      live = false
    }
  }, [settingsOpen, syncProfileAndAdmin])

  return {
    settingsOpen,
    setSettingsOpen,
    settingsTab,
    setSettingsTab,
    workspaceLocation,
    isSuperAdmin,
    openSettings,
  }
}

export function ShellSettingsNav({
  settingsTab,
  onSelectTab,
  workspaceLocation,
  isSuperAdmin,
}: {
  settingsTab: string
  onSelectTab: (tab: string) => void
  workspaceLocation: 'device' | 'cloud'
  isSuperAdmin: boolean
}) {
  const t = useT('shell')
  const mcpItem = { key: 'mcp', label: t('settings.nav.item.mcp') }
  const shortcutsItem = { key: 'shortcuts', label: t('settings.nav.item.shortcuts') }
  const sections = [
    {
      group: t('settings.nav.group.account'),
      items: [
        { key: 'account', label: t('settings.nav.item.account'), Icon: UserCircleIcon },
        { key: 'connections', label: t('settings.nav.item.connections'), Icon: CloudIcon },
        { key: 'security', label: t('settings.nav.item.security'), Icon: ShieldCheckIcon },
      ],
    },
    {
      group: t('settings.nav.group.workspace'),
      items: [
        { key: 'workspace', label: t('settings.nav.item.workspace'), Icon: CircleStackIcon },
        { key: 'members', label: t('settings.nav.item.members'), Icon: UserGroupIcon },
        { key: mcpItem.key, label: mcpItem.label, Icon: LinkIcon },
        { key: 'permissions', label: t('settings.nav.item.permissions'), Icon: LockClosedIcon },
      ].filter((item) => item.key !== 'members' || workspaceLocation === 'cloud'),
    },
    {
      group: t('settings.nav.group.preferences'),
      items: [
        { key: 'style', label: t('settings.nav.item.style'), Icon: SwatchIcon },
        { key: 'language', label: t('settings.nav.item.language'), Icon: LanguageIcon },
        { key: shortcutsItem.key, label: shortcutsItem.label, Icon: CommandLineIcon },
      ],
    },
    ...(isSuperAdmin
      ? [
          {
            group: t('settings.nav.group.platform'),
            items: [
              { key: 'public-plugins', label: t('settings.nav.item.publicPlugins'), Icon: GlobeAltIcon },
              { key: 'diagnostics', label: t('settings.nav.item.diagnostics'), Icon: CpuChipIcon },
            ],
          },
        ]
      : []),
  ]
  return (
    <nav className="settings-rail" aria-label={t('settings.nav.ariaLabel')}>
      {sections.map((section) => (
        <div key={section.group} className="settings-rail-group">
          <div className="settings-rail-heading">{section.group}</div>
          <ul className="settings-rail-list">
            {section.items.map((item) => (
              <li key={item.key}>
                <button
                  type="button"
                  className={`settings-nav-btn${settingsTab === item.key ? ' is-on' : ''}`}
                  onClick={() => onSelectTab(item.key)}
                >
                  <item.Icon {...chromeIcon} />
                  {item.label}
                </button>
              </li>
            ))}
          </ul>
        </div>
      ))}
    </nav>
  )
}

export function ShellSettingsOtherPane({
  settingsTab,
  workspaceLocation,
  isSuperAdmin,
}: {
  settingsTab: string
  workspaceLocation: 'device' | 'cloud'
  isSuperAdmin: boolean
}) {
  return (
    <>
      {settingsTab === 'account' ? <ShellSettingsAccount /> : null}
      {settingsTab === 'connections' ? <ShellSettingsConnections /> : null}
      {settingsTab === 'security' ? <ShellSettingsSecurity /> : null}
      {settingsTab === 'workspace' ? <ShellSettingsWorkspace /> : null}
      {settingsTab === 'members' && workspaceLocation === 'cloud' ? <ShellSettingsMembers /> : null}
      {settingsTab === 'language' ? <ShellSettingsLanguage /> : null}
      {settingsTab === 'style' ? <ShellSettingsAppearance /> : null}
      {settingsTab === 'permissions' ? <ShellSettingsPermissions /> : null}
      {settingsTab === 'public-plugins' && isSuperAdmin ? <ShellSettingsPublicPlugins /> : null}
      {settingsTab === 'diagnostics' && isSuperAdmin ? <ShellSettingsDiagnostics /> : null}
    </>
  )
}
