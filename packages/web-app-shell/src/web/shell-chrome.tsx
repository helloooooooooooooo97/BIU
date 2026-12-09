/**
 * Shell Chrome 模块聚合入口（向后兼容 re-export 桶）。
 * 内部实现已按职责拆分至独立子模块，便于按需懒加载与独立维护：
 * - shell-account-api.ts: 账号令牌、请求拦截器、singleflight 缓存与共享工具
 * - shell-auth-gate.tsx: 登录鉴权门禁与当前工作区位置/头像 Hook
 * - shell-workspace-switcher.tsx: 侧栏工作区切换器与云端连接
 * - shell-settings-account.tsx: 账号、AI 连接与安全设置（懒加载）
 * - shell-settings-collab.tsx: 工作区、成员与权限策略设置（懒加载）
 * - shell-settings-tools.tsx: 外观、快捷键与 MCP 设置（懒加载）
 * - shell-notices.tsx: 通知铃铛、侧栏入口与账号底栏
 */
export {
  defaultSessionPath,
  getAccountMe,
  isAuthFailure,
  readAccountToken,
  resetAccountMeGet,
  writeAccountToken,
  type AccountFetchError,
} from './shell-account-api.ts'
export { AuthGate, useActiveWorkspaceAvatar, useActiveWorkspaceLocation } from './shell-auth-gate.tsx'
export { ShellWorkspaceSwitcher } from './shell-workspace-switcher.tsx'
export { ShellSettingsAccount, ShellSettingsConnections, ShellSettingsSecurity } from './shell-settings-account.tsx'
export {
  ShellSettingsCollab,
  ShellSettingsMembers,
  ShellSettingsPermissions,
  ShellSettingsWorkspace,
} from './shell-settings-collab.tsx'
export { ShellSettingsAppearance, ShellSettingsLanguage, ShellSettingsMcp, ShellSettingsShortcuts } from './shell-settings-tools.tsx'
export { ShellSidePlaces, ShellSidebarAccount } from './shell-notices.tsx'
