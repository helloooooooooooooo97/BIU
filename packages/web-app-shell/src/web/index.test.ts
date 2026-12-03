import { test } from 'vitest'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { Context } from 'cordis'
import * as slots from '@biu/web-slots'
import * as appModules from '@biu/web-slots/app-modules'
import * as snapshot from '@biu/web-snapshot'
import * as sessionView from '@biu/web-session-view'
import * as projectView from '@biu/web-slots/project-view'
import * as shell from './index.tsx'

test('declares generic module slots, not plugin ids', async () => {
  const ctx = new Context()
  await ctx.plugin(slots)
  await ctx.plugin(appModules)
  await ctx.plugin(sessionView)
  await ctx.plugin(projectView)
  await ctx.plugin(snapshot)
  await ctx.plugin(shell)
  assert.equal(ctx.slots.specOf('sidebar')?.kind, 'single')
  assert.equal(ctx.slots.specOf('demos')?.kind, 'list')
  assert.equal(ctx.slots.specOf('app-modules')?.kind, 'list')
  assert.equal(ctx.slots.specOf('inspector-panels')?.kind, 'list')
  assert.equal(ctx.slots.specOf('header-tools')?.kind, 'list')
  assert.equal(ctx.slots.specOf('stage-aside')?.kind, 'single')
  assert.equal(ctx.slots.specOf('corner-tools')?.kind, 'list')
  assert.equal(ctx.slots.specOf('root-overlays')?.kind, 'list')
  assert.equal(ctx.slots.specOf('tasks'), undefined)
  assert.equal(ctx.slots.specOf('channels'), undefined)
  assert.equal(ctx.slots.specOf('dashboard'), undefined)
  assert.equal(ctx.slots.list('root').length, 1)
  assert.equal(
    ctx.slots.list('inspector-panels').some((item) => item.id === 'common-add-view' || item.id === 'common-copy-view'),
    false,
  )
})

test('update button does not download when already current', () => {
  const chrome = readFileSync(resolve(import.meta.dirname, './shell-settings-account.tsx'), 'utf8')
  const shell = readFileSync(resolve(import.meta.dirname, './index.tsx'), 'utf8')
  assert.match(chrome, /相对于主分支暂时无最新提交版本/)
  assert.match(chrome, /if \(behind <= 0\)/)
  assert.match(chrome, /data-testid="settings-update"/)
  assert.match(shell, /activeModule === 'agent' && getChatOverlay\(\)/)
})

test('agent chat action replaces the current session', () => {
  const shell = readFileSync(resolve(import.meta.dirname, './index.tsx'), 'utf8')
  assert.match(shell, /biu:open-session/)
  assert.match(shell, /sessionView\.load\(sessionId, \{ view: 'chat' \}\)/)
  assert.match(shell, /openOverlayComposer\(\)/)
})

test('refresh does not send unfinished plugin routes home', () => {
  const shell = readFileSync(resolve(import.meta.dirname, './index.tsx'), 'utf8')
  assert.match(shell, /waitingOnNav/)
  assert.match(shell, /biu:session-missing/)
  assert.match(shell, /navigate\('\/', \{ replace: true \}\)/)
})

test('overlay open loads session thread that database routes skipped', () => {
  const shell = readFileSync(resolve(import.meta.dirname, './index.tsx'), 'utf8')
  assert.match(shell, /if \(!overlayOpen\) return\n\s*void sessionView.ensureSessionThread\(\)/)
  assert.match(shell, /if \(activeModule !== 'agent'\) return\n\s*void sessionView.ensureSessionThread\(\)/)
})

test('center stage keeps modules mounted without a page fade', () => {
  const shell = readFileSync(resolve(import.meta.dirname, './index.tsx'), 'utf8')
  const cssDir = resolve(import.meta.dirname, '../../../../web')
  const css =
    readFileSync(resolve(cssDir, 'style.css'), 'utf8') +
    readFileSync(resolve(cssDir, 'sidebar.css'), 'utf8') +
    readFileSync(resolve(import.meta.dirname, './shell-settings.css'), 'utf8') +
    readFileSync(resolve(import.meta.dirname, './shell-settings-panes.css'), 'utf8') +
    readFileSync(resolve(import.meta.dirname, './shell-search.css'), 'utf8')
  assert.match(shell, /className="app-stage"/)
  assert.match(shell, /app-stage-pane/)
  assert.match(shell, /is-window-resizing/)
  assert.match(shell, /classList\.add\('is-window-resizing'\)/)
  assert.match(shell, /requestAnimationFrame\(applyWidth\)/)
  assert.match(shell, /setViewportWidth\(\(prev\) => \(prev === next \? prev : next\)\)/)
  assert.match(shell, /setWindowResizing\(\(prev\) => prev \|\| true\)/)
  assert.match(shell, /onWidthLive=\{onSidebarWidthLive\}/)
  assert.match(shell, /onWidthLive=\{onInspectorWidthLive\}/)
  assert.match(shell, /applyShellColumnCssVars/)
  assert.doesNotMatch(shell, /holdCenterRef/)
  assert.match(shell, /leftDrawerOpen/)
  assert.match(shell, /is-inspector-overlay/)
  assert.match(shell, /--center-col/)
  assert.match(shell, /const PluginModuleStage = memo\(function PluginModuleStage/)
  assert.match(shell, /publishShellLayout/)
  assert.match(shell, /sidebarCollapsedRef\.current/)
  assert.match(shell, /paintColumnDrag/)
  assert.match(shell, /flushColumnDrag/)
  assert.match(shell, /cancelAnimationFrame\(dragPaintRaf\.current\)/)
  assert.match(shell, /endColumnResize/)
  assert.match(shell, /persistInspectorWidth\(cols\.inspector\)/)
  assert.match(shell, /persistSidebar\(/)
  assert.match(shell, /wantRail !== sidebarCollapsedRef\.current/)
  assert.match(shell, /setSidebarCollapsed\(wantRail\)/)
  assert.match(shell, /commitShellLayoutSnap\(layoutSnap\.current, patch\)/)
  assert.match(shell, /layoutSnap\.current\.leftPane = leftPane/)
  assert.doesNotMatch(shell, /layoutSnap\.current = \{ leftPane, inspectorVisible, inspectorWidth, sidebarWidth, sidebarCollapsed \}/)
  assert.match(shell, /commitShellLayoutSnap\(layoutSnap\.current, \{ inspectorWidth: next \}\)/)
  assert.doesNotMatch(shell, /if \(moduleId !== activeId\) return null/)
  assert.match(shell, /visited.current.add\(activeId\)/)
  assert.match(shell, /!visited.current.has\(moduleId\)/)
  assert.match(css, /\.app-stage-pane\.is-active[\s\S]*?opacity:\s*1/)
  assert.match(css, /\.app-stage-pane[\s\S]*?content-visibility:\s*hidden/)
  assert.match(shell, /data-stage="agent"/)
  assert.match(css, /\.app-stage-pane\[data-stage="agent"\][\s\S]*?content-visibility:\s*visible/)
  assert.doesNotMatch(shell, /showCenter \? 'flex' : 'hidden'/)
  assert.doesNotMatch(css, /\.app-stage-pane\s*\{[^}]*transition:\s*[\s\S]*opacity 220ms/s)
  assert.doesNotMatch(css, /@keyframes app-pane-in/)
  assert.doesNotMatch(css, /\.app-pane-in\s*\{[^}]*animation:\s*app-pane-in/s)
})

test('left sidebar keeps chat and database lists mounted and folds smoothly', () => {
  const shell = readFileSync(resolve(import.meta.dirname, './index.tsx'), 'utf8')
  const chat = readFileSync(resolve(import.meta.dirname, './chat-sidebar.tsx'), 'utf8')
  const cssDir = resolve(import.meta.dirname, '../../../../web')
  const css =
    readFileSync(resolve(cssDir, 'style.css'), 'utf8') +
    readFileSync(resolve(cssDir, 'sidebar.css'), 'utf8') +
    readFileSync(resolve(import.meta.dirname, './shell-settings.css'), 'utf8') +
    readFileSync(resolve(import.meta.dirname, './shell-settings-panes.css'), 'utf8') +
    readFileSync(resolve(import.meta.dirname, './shell-search.css'), 'utf8')
  assert.match(shell, /ShellSidebarFrame/)
  assert.doesNotMatch(shell, /id="shell-module-sidebar"/)
  assert.match(shell, /renderSlot\('module-sidebar'\)/)
  assert.match(shell, /'module-sidebar': \{ kind: 'single' \}/)
  assert.match(chat, /SidebarFold/)
  assert.match(chat, /popoverClose/)
  assert.doesNotMatch(chat, /No chats yet/)
  assert.match(chat, /flex min-w-0 flex-col gap-px pt-0.5/)
  assert.doesNotMatch(chat, /sidebar-view-switch/)
  assert.doesNotMatch(chat, /SessionTagBadges/)
  assert.doesNotMatch(chat, /按标签分组/)
  assert.match(chat, /<ChatCount count=\{group\.sessions\.length\} \/>[\s\S]*?sidebar-add/)
  assert.match(chat, /\{group\.label\}<\/span>\s*<\/div>\s*<ChatCount count=\{group\.sessions\.length\}/)
  assert.match(chat, /data-chat-scroll/)
  assert.match(chat, /WindowedSessionList/)
  assert.match(chat, /useVirtualizer/)
  assert.match(chat, /getVirtualItems/)
  assert.doesNotMatch(chat, /sessionWindowSlice/)
  assert.match(chat, /data-session-window/)
  assert.doesNotMatch(chat, /section\.sessions\.map/)
  assert.doesNotMatch(chat, /group\.sessions\.map\(\(item\)/)
  assert.doesNotMatch(chat, /space-y-1.5 pt-0.5/)
  assert.doesNotMatch(chat, /sidebar-group-head mb-0.5/)
  assert.match(css, /\.app-side-actions\s*\{[^}]*gap:\s*1px/s)
  assert.match(css, /\.chat-session-row::before[\s\S]*?transition:\s*background-color/)
})

test('settings and session config floats match search chrome', () => {
  const shell = readFileSync(resolve(import.meta.dirname, './index.tsx'), 'utf8')
  const dialog = readFileSync(resolve(import.meta.dirname, '../../../web-session-view/src/web/session-config-dialog.tsx'), 'utf8')
  const cssDir = resolve(import.meta.dirname, '../../../../web')
  const css =
    readFileSync(resolve(cssDir, 'style.css'), 'utf8') +
    readFileSync(resolve(cssDir, 'sidebar.css'), 'utf8') +
    readFileSync(resolve(import.meta.dirname, './shell-settings.css'), 'utf8') +
    readFileSync(resolve(import.meta.dirname, './shell-settings-panes.css'), 'utf8') +
    readFileSync(resolve(import.meta.dirname, './shell-search.css'), 'utf8')
  // 浮层底色 token 必须存在并有值，具体色值交给主题决定。
  assert.match(css, /--biu-color-bg-elevated:\s*[^;]+;/)
  assert.match(css, /\.biu-float-close/)
  assert.match(css, /\.shell-search-dialog[\s\S]*background:\s*var\(--biu-color-bg-elevated\)/)
  assert.match(shell, /className="biu-float /)
  assert.match(shell, /settings-float/)
  assert.match(shell, /settingsOpen[\s\S]*createPortal/)
  assert.doesNotMatch(shell, /biu-float-overlay\$\{settingsOpen/)
  assert.match(css, /\.settings-float\s*\{[^}]*font-size:\s*var\(--biu-font-size-4\)/)
  assert.match(css, /\.settings-rail\s*\{/)
  assert.match(css, /\.settings-theme-card/)
  assert.match(css, /\.settings-muted\s*\{[^}]*color:\s*var\(--biu-color-text-subtle\)/)
  assert.match(css, /\.biu-float-overlay\s*\{[^}]*z-index:\s*240/)
  assert.match(shell, /biu-float-close/)
  assert.doesNotMatch(shell, />\s*Close\s*</)
  assert.match(dialog, /className="biu-float /)
  assert.match(dialog, /XMarkIcon/)
  assert.doesNotMatch(dialog, />\s*Close\s*</)
})

test('settings appearance toggles day and night themes', () => {
  const shell = readFileSync(resolve(import.meta.dirname, './index.tsx'), 'utf8')
  const chrome = [
    readFileSync(resolve(import.meta.dirname, './shell-settings-account.tsx'), 'utf8'),
    readFileSync(resolve(import.meta.dirname, './shell-settings-collab.tsx'), 'utf8'),
    readFileSync(resolve(import.meta.dirname, './shell-settings-tools.tsx'), 'utf8'),
  ].join('\n')
  const cssDir = resolve(import.meta.dirname, '../../../../web')
  const css =
    readFileSync(resolve(cssDir, 'style.css'), 'utf8') +
    readFileSync(resolve(cssDir, 'sidebar.css'), 'utf8') +
    readFileSync(resolve(import.meta.dirname, './shell-settings.css'), 'utf8') +
    readFileSync(resolve(import.meta.dirname, './shell-settings-panes.css'), 'utf8') +
    readFileSync(resolve(import.meta.dirname, './shell-search.css'), 'utf8')
  const html = readFileSync(resolve(import.meta.dirname, '../../../../index.html'), 'utf8')
  assert.match(shell, /key: 'account'/)
  assert.match(shell, /key: 'workspace'/)
  assert.match(shell, /key: 'members'/)
  assert.match(shell, /ShellSettingsWorkspace/)
  assert.match(shell, /ShellSettingsMembers/)
  assert.match(shell, /key: 'appearance'/)
  assert.match(shell, /ShellSettingsAccount/)
  assert.match(shell, /ShellSettingsAppearance/)
  assert.match(chrome, /data-testid="settings-account"/)
  assert.match(chrome, /本地账号只管理这台设备的数据/)
  assert.match(chrome, /云端账号是独立的可选连接/)
  assert.match(chrome, /\/api\/account\/cloud\/login/)
  assert.match(chrome, /我的成员资料/)
  assert.match(chrome, /data-testid="settings-appearance"/)
  assert.match(chrome, /日间模式/)
  assert.match(chrome, /夜间模式/)
  assert.match(chrome, /LayoutPrefsMenu/)
  assert.match(chrome, /settings-layout/)
  assert.match(chrome, /布局设计/)
  assert.match(css, /\.settings-page-prefs\.fsdb-layout-menu/)
  assert.match(shell, /hydratePagePrefs/)
  assert.match(shell, /hydrateTheme/)
  const theme = readFileSync(resolve(import.meta.dirname, './theme.ts'), 'utf8')
  assert.match(theme, /getWorkspaceProfile/)
  assert.doesNotMatch(theme, /fetch\('\/api\/profile'\)/)
  assert.match(chrome, /getAccountMe/)
  assert.doesNotMatch(shell, /void sessionView.refreshSessions\(\)/)
  assert.match(css, /\.settings-account-avatar-veil\s*\{/)
  assert.match(chrome, /日间模式/)
  assert.match(chrome, /夜间模式/)
  assert.match(chrome, /data-theme-card="light"/)
  assert.match(chrome, /data-theme-card="dark"/)
  assert.match(css, /\.settings-theme-preview\.is-light \{[^}]*background-color: #ffffff/)
  assert.match(css, /\.settings-theme-preview\.is-dark \{[^}]*background-color: #191919/)
  assert.match(css, /\.settings-theme-card \{[^}]*border:\s*0/)
  assert.match(css, /\.settings-theme-card\[data-theme-card="light"\] \{[^}]*--biu-color-text: #2c2c2b/)
  assert.match(css, /\.settings-theme-card\[data-theme-card="light"\] \{[^}]*background: var\(--biu-color-bg\)/)
  assert.match(css, /\.settings-theme-card\[data-theme-card="light"\] \{[^}]*color: var\(--biu-color-text\)/)
  assert.match(css, /\.settings-theme-card\[data-theme-card="dark"\] \{[^}]*--biu-color-text: #d4d4d4/)
  assert.match(css, /\.settings-theme-card\[data-theme-card="dark"\] \{[^}]*background: var\(--biu-color-bg\)/)
  assert.match(css, /\.settings-theme-card\[data-theme-card="dark"\] \{[^}]*color: var\(--biu-color-text\)/)
  assert.doesNotMatch(css, /\.settings-theme-card\[data-theme-card="light"\]\.is-on/)
  assert.doesNotMatch(css, /\.settings-theme-card\[data-theme-card="dark"\]\.is-on/)
  assert.doesNotMatch(css, /\.settings-theme-card\[data-theme-card="light"\] \{[^}]*border-color/)
  assert.doesNotMatch(css, /\.settings-theme-card\[data-theme-card="dark"\] \{[^}]*border-color/)
  assert.doesNotMatch(css, /\.settings-theme-preview\.is-light \{[^}]*var\(--biu/)
  assert.doesNotMatch(css, /\.settings-theme-preview\.is-dark \{[^}]*var\(--biu/)
  assert.match(css, /:root \{[^}]*--biu-color-bg: #ffffff/)
  assert.match(css, /:root \{[^}]*--biu-color-text: #2c2c2b/)
  assert.match(css, /:root \{[^}]*--biu-color-emphasis: var\(--biu-color-ink-blue\)/)
  assert.match(css, /html\.dark \{[^}]*--biu-color-emphasis: var\(--biu-color-ink-blue\)/)
  assert.match(css, /:root \{[^}]*--biu-space-1: 4px/)
  assert.match(css, /:root \{[^}]*--biu-space-7: 28px/)
  assert.match(css, /:root \{[^}]*--biu-font-size-3: 13px/)
  assert.match(css, /:root \{[^}]*--biu-shadow-sm:/)
  assert.match(css, /:root \{[^}]*--biu-duration-slow: 240ms/)
  assert.match(css, /:root \{[^}]*--biu-ease-out:/)
  assert.match(css, /:root \{[^}]*--biu-stroke-width: 1px/)
  assert.match(css, /:root \{[^}]*--biu-z-float: 80/)
  assert.match(css, /:root \{[^}]*--biu-z-modal: 200/)
  assert.match(css, /:root \{[^}]*--biu-z-corner: 400/)
  assert.match(css, /:root \{[^}]*--biu-z-pick: 500/)
  assert.match(css, /:root \{[^}]*--biu-size-control-md: 26px/)
  assert.match(css, /:root \{[^}]*--biu-radius-sm: 4px/)
  assert.match(css, /@theme inline \{/)
  assert.doesNotMatch(css, /@theme \{/)
  assert.match(css, /:root \{[^}]*--font-sans:\s*ui-sans-serif/)
  assert.match(css, /:root \{[^}]*--biu-focus-ring:/)
  assert.match(css, /:root \{[^}]*--biu-color-warning: #d9730d/)
  assert.match(css, /:root \{[^}]*--biu-color-bg-subtle: #f9f8f7/)
  assert.match(css, /:root \{[^}]*--biu-color-border: #f0efed/)
  assert.match(css, /:root \{[^}]*--biu-color-text-muted: color-mix\(in srgb, var\(--biu-color-text\) 72%, var\(--biu-color-bg-subtle\)\)/)
  assert.match(css, /:root \{[^}]*--biu-color-icon: #787773/)
  assert.match(css, /:root \{[^}]*--biu-color-icon-active: #4d4c49/)
  assert.match(css, /\.app-side-bar \.chat-session-row\s*>\s*span svg \{\s*color: var\(--biu-color-icon\)/)
  assert.match(css, /\.sidebar-trail-icon[\s\S]{0,200}\{[^}]*opacity: 0/)
  assert.match(css, /\.sidebar-trail-icon:focus-within[\s\S]{0,400}\{[^}]*opacity: 1/)
  assert.match(css, /\.sidebar-chat-count \{[^}]*opacity: 0/)
  assert.match(css, /\.sidebar-section-head:hover \.sidebar-chat-count/)
  assert.match(css, /\.sidebar-section-head:hover \.sidebar-chat-count[\s\S]*?min-width: 24px/)
  assert.match(css, /\.chat-session-row:hover \.sidebar-trail-icon[\s\S]*?width: 24px/)
  assert.match(css, /\.chat-session-row:hover \.chat-session-row-star/)
  assert.match(css, /\.chat-session-row-star\.is-on:hover/)
  assert.match(css, /\.app-side-bar \.chat-session-row-star\.is-on svg[\s\S]*?var\(--biu-color-warning-on-surface\)/)
  assert.match(css, /\.chat-session-row-star \{[^}]*color:\s*var\(--biu-color-icon-muted\)/s)
  assert.match(css, /\.chat-session-row\s*>\s*\.chat-session-row-delete[\s\S]*?\.chat-session-row\s*>\s*\.chat-session-row-star/)
  assert.match(css, /\.app-side-bar \.chat-session-row-delete svg,\s*\n\.app-side-bar \.chat-session-row-star svg \{[^}]*color:\s*var\(--biu-color-icon-muted\)/s)
  assert.match(css, /:root \{[^}]*--biu-shadow-md: 0 8px 24px/)
  assert.match(css, /:root \{[^}]*--biu-color-ink: var\(--biu-color-text\)/)
  assert.match(css, /:root \{[^}]*--biu-color-ink-blue: #1a54c4/)
  assert.match(css, /:root \{[^}]*--biu-color-wash-peach: #fee3ca/)
  assert.match(css, /html\.dark \{[^}]*--biu-color-ink-blue: #308dbf/)
  assert.match(css, /html\.dark \{[^}]*--biu-color-wash-peach: #3f240f/)
  assert.match(css, /html\.dark \{[^}]*--biu-color-text: #d4d4d4/)
  assert.match(css, /html\.dark \{[^}]*--biu-color-on-emphasis: #ffffff/)
  assert.match(css, /html\.dark \{[^}]*--biu-color-bg: #191919/)
  assert.match(css, /html\.dark \{[^}]*--biu-color-border: #323232/)
  assert.match(css, /html\.dark \{[^}]*--biu-color-border-strong: #323232/)
  assert.match(css, /html:not\(\.dark\) \.hljs/)
  assert.match(html, /color-scheme/)
  assert.doesNotMatch(html, /localStorage/)
  assert.match(html, /biu\.theme\.bootstrap/)
})

test('settings lists an MCP pane for host token and clients', () => {
  const shell = readFileSync(resolve(import.meta.dirname, './index.tsx'), 'utf8')
  const chrome = readFileSync(resolve(import.meta.dirname, './shell-settings-tools.tsx'), 'utf8')
  const cssDir = resolve(import.meta.dirname, '../../../../web')
  const css =
    readFileSync(resolve(cssDir, 'style.css'), 'utf8') +
    readFileSync(resolve(cssDir, 'sidebar.css'), 'utf8') +
    readFileSync(resolve(import.meta.dirname, './shell-settings.css'), 'utf8') +
    readFileSync(resolve(import.meta.dirname, './shell-settings-panes.css'), 'utf8') +
    readFileSync(resolve(import.meta.dirname, './shell-search.css'), 'utf8')
  assert.match(shell, /key: 'mcp'/)
  assert.match(shell, /label: 'MCP'/)
  assert.match(shell, /ShellSettingsMcp/)
  assert.match(chrome, /data-testid="settings-mcp"/)
  assert.match(chrome, /\/api\/mcp\/info/)
  assert.match(chrome, /\/api\/mcp\/rotate/)
  assert.match(chrome, /局域网地址/)
  assert.match(chrome, /0\.0\.0\.0/)
  assert.match(chrome, /settings-mcp-copy-config/)
  assert.match(chrome, /复制配置/)
  assert.match(css, /\.settings-mcp-card/)
  assert.match(css, /\.settings-mcp-grid/)
})

test('settings lists search and pick shortcuts', () => {
  const shell = readFileSync(resolve(import.meta.dirname, './index.tsx'), 'utf8')
  const chrome = readFileSync(resolve(import.meta.dirname, './shell-settings-tools.tsx'), 'utf8')
  assert.match(shell, /key: 'shortcuts'/)
  assert.match(shell, /ShellSettingsShortcuts/)
  assert.match(chrome, /data-testid="settings-shortcuts"/)
  assert.match(chrome, /function SettingsKbd/)
  assert.match(chrome, /keys=\{\['cmd', 'F', '\/', 'cmd', 'shift', 'F'\]\}/)
  assert.match(chrome, /keys=\{\['cmd', '2'\]\}/)
  assert.match(chrome, /正文查找/)
  assert.match(chrome, /⌘⇧F 仍打开全局搜索/)
  assert.doesNotMatch(chrome, /⌘K/)
  assert.doesNotMatch(chrome, /就地编辑选区/)
  assert.match(chrome, /keys=\{\['cmd', 'L'\]\}/)
  assert.match(chrome, /编辑器内送到会话/)
  assert.match(chrome, /左右栏切换/)
  assert.match(chrome, /keys=\{\['cmd', 'backslash'\]\}/)
  assert.doesNotMatch(chrome, /最左格进入侧栏/)
  assert.doesNotMatch(chrome, /侧栏切换入口/)
  assert.match(chrome, />表格</)
  assert.match(chrome, /移动格子/)
  assert.match(chrome, /展开 \/ 收起子记录/)
  assert.match(chrome, /keys=\{\['shift', 'right', '\/', 'shift', 'left'\]\}/)
  assert.match(chrome, /keys=\{\['enter'\]\}/)
  assert.match(chrome, />新建</)
  assert.match(chrome, /keys=\{\['shift', 'enter'\]\}/)
  assert.match(chrome, /面包屑上一级/)
  assert.match(chrome, /keys=\{\['cmd', 'left'\]\}/)
  assert.match(chrome, /标题在当前页打开/)
  assert.match(chrome, /标题在右侧打开/)
  assert.match(chrome, /keys=\{\['cmd', 'enter'\]\}/)
  assert.match(chrome, /keys=\{\['cmd', 'shift', 'enter'\]\}/)
  assert.match(chrome, /动作列进入/)
  assert.match(chrome, /动作列执行/)
  assert.match(chrome, /文字 \/ 数字直接编辑/)
  assert.match(chrome, /清空单元格/)
  assert.match(chrome, /退出编辑/)
})

test('chip horizontal padding is a global token shared with tags', () => {
  const cssDir = resolve(import.meta.dirname, '../../../../web')
  const css =
    readFileSync(resolve(cssDir, 'style.css'), 'utf8') +
    readFileSync(resolve(cssDir, 'sidebar.css'), 'utf8') +
    readFileSync(resolve(import.meta.dirname, './shell-settings.css'), 'utf8') +
    readFileSync(resolve(import.meta.dirname, './shell-settings-panes.css'), 'utf8') +
    readFileSync(resolve(import.meta.dirname, './shell-search.css'), 'utf8')
  assert.match(css, /--biu-pad-chip-x: var\(--biu-space-2\)/)
})

test('flyout item spacing is a global token', () => {
  const cssDir = resolve(import.meta.dirname, '../../../../web')
  const css =
    readFileSync(resolve(cssDir, 'style.css'), 'utf8') +
    readFileSync(resolve(cssDir, 'sidebar.css'), 'utf8') +
    readFileSync(resolve(import.meta.dirname, './shell-settings.css'), 'utf8') +
    readFileSync(resolve(import.meta.dirname, './shell-settings-panes.css'), 'utf8') +
    readFileSync(resolve(import.meta.dirname, './shell-search.css'), 'utf8')
  assert.match(css, /--biu-pad-flyout: var\(--biu-space-2\)/)
  assert.match(css, /--biu-gap-flyout: var\(--biu-space-1\)/)
  assert.match(css, /--biu-pad-flyout-item: 6px var\(--biu-space-2\)/)
})

test('settings nav omits routes, events, and about', () => {
  const shell = readFileSync(resolve(import.meta.dirname, './index.tsx'), 'utf8')
  assert.doesNotMatch(shell, /key: 'about'/)
  assert.doesNotMatch(shell, /key: 'routes'/)
  assert.doesNotMatch(shell, /key: 'events'/)
  assert.doesNotMatch(shell, /key: 'update'/)
  assert.doesNotMatch(shell, /ShellSettingsAbout/)
})

test('chat header renders ChatSessionShare before session config button', () => {
  const shell = readFileSync(resolve(import.meta.dirname, './index.tsx'), 'utf8')
  const titleSrc = readFileSync(resolve(import.meta.dirname, './chat-session-title.tsx'), 'utf8')
  const headerRight = shell.slice(shell.indexOf('const chatHeader = ('), shell.indexOf('const overlayHeader = ('))
  assert.match(headerRight, /<ChatSessionShare[\s\S]*data-testid="header-config-toggle"/)
  assert.match(titleSrc, /collection:\s*'\/agents'/)
  assert.match(titleSrc, /<ShareButton/)
})
