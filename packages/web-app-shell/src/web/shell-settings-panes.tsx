import { lazy, useCallback, useEffect, useState } from 'react'
import './shell-settings.css'
import {
  CloudIcon,
  CommandLineIcon,
  CircleStackIcon,
  CpuChipIcon,
  GlobeAltIcon,
  LinkIcon,
  LockClosedIcon,
  ShieldCheckIcon,
  SwatchIcon,
  UserCircleIcon,
  UserGroupIcon,
} from '@heroicons/react/16/solid'
import { apiFetch } from '@biu/biu-ui/api-client'
import { onAppEvents } from '@biu/biu-ui/app-events'
import { chromeIcon } from './chrome-icon.ts'
import { getWorkspaceProfile } from './data-bridge.ts'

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
  import('./diagnostics/index.tsx').then((m) => ({ default: m.ShellSettingsDiagnostics })),
)

export function useShellSettings() {
  const [settingsOpen, setSettingsOpen] = useState(false)
  const [settingsTab, setSettingsTab] = useState<string>('account')
  const [workspaceLocation, setWorkspaceLocation] = useState<'device' | 'cloud'>('device')
  const [isSuperAdmin, setIsSuperAdmin] = useState(false)

  const openSettings = useCallback((tab?: string) => {
    if (tab) setSettingsTab(tab)
    setSettingsOpen(true)
  }, [])

  useEffect(() => {
    let live = true
    const syncLocation = () => {
      void getWorkspaceProfile()
        .then((profile) => {
          if (!live) return
          const next = profile?.dataLocation === 'cloud' ? 'cloud' : 'device'
          setWorkspaceLocation(next)
          if (next === 'device') setSettingsTab((current) => (current === 'members' ? 'workspace' : current))
        })
        .catch(() => {
          if (live) setWorkspaceLocation('device')
        })
    }
    syncLocation()
    const syncAdmin = () => {
      void apiFetch('/api/account/me')
        .then(async (res) => {
          if (!res.ok) return null
          return (await res.json().catch(() => null)) as { isSuperAdmin?: boolean; online?: boolean } | null
        })
        .then((me) => {
          if (!live || !me) return
          const nextAdmin = Boolean(me.isSuperAdmin || me.online === false)
          setIsSuperAdmin(nextAdmin)
          if (!nextAdmin) {
            setSettingsTab((current) =>
              current === 'public-plugins' || current === 'diagnostics' ? 'account' : current,
            )
          }
        })
        .catch(() => undefined)
    }
    if (settingsOpen) syncAdmin()
    const stop = onAppEvents(['biu:account-token', 'biu:workspace-profile'], () => {
      syncLocation()
      if (settingsOpen) syncAdmin()
    })
    return () => {
      live = false
      stop()
    }
  }, [settingsOpen])

  useEffect(() => {
    if (!settingsOpen) return
    const onKey = (event: KeyboardEvent) => {
      if (event.key !== 'Escape') return
      event.preventDefault()
      setSettingsOpen(false)
    }
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
  }, [settingsOpen])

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
  extraLabels,
}: {
  settingsTab: string
  onSelectTab: (tab: string) => void
  workspaceLocation: 'device' | 'cloud'
  isSuperAdmin: boolean
  extraLabels?: { mcp?: { key: string; label: string }; shortcuts?: { key: string; label: string } }
}) {
  const mcpItem = extraLabels?.mcp ?? { key: 'mcp', label: 'MCP' }
  const shortcutsItem = extraLabels?.shortcuts ?? { key: 'shortcuts', label: '快捷键' }
  const sections = [
    {
      group: '账户',
      items: [
        { key: 'account', label: '账户', Icon: UserCircleIcon },
        { key: 'connections', label: '连接', Icon: CloudIcon },
        { key: 'security', label: '安全', Icon: ShieldCheckIcon },
      ],
    },
    {
      group: '工作区',
      items: [
        { key: 'workspace', label: '空间', Icon: CircleStackIcon },
        { key: 'members', label: '成员', Icon: UserGroupIcon },
        { key: mcpItem.key, label: mcpItem.label, Icon: LinkIcon },
        { key: 'permissions', label: '权限', Icon: LockClosedIcon },
      ].filter((item) => item.key !== 'members' || workspaceLocation === 'cloud'),
    },
    {
      group: '偏好设置',
      items: [
        { key: 'style', label: '样式', Icon: SwatchIcon },
        { key: shortcutsItem.key, label: shortcutsItem.label, Icon: CommandLineIcon },
      ],
    },
    ...(isSuperAdmin
      ? [
          {
            group: '平台管理',
            items: [
              { key: 'public-plugins', label: '公共插件', Icon: GlobeAltIcon },
              { key: 'diagnostics', label: '系统诊断', Icon: CpuChipIcon },
            ],
          },
        ]
      : []),
  ]
  return (
    <nav className="settings-rail" aria-label="设置分类">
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
      {settingsTab === 'style' ? <ShellSettingsAppearance /> : null}
      {settingsTab === 'permissions' ? <ShellSettingsPermissions /> : null}
      {settingsTab === 'public-plugins' && isSuperAdmin ? <ShellSettingsPublicPlugins /> : null}
      {settingsTab === 'diagnostics' && isSuperAdmin ? <ShellSettingsDiagnostics /> : null}
    </>
  )
}
