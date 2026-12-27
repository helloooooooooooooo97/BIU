/** @vitest-environment jsdom */
import { createElement } from 'react'
import { cleanup, fireEvent, render, screen } from '@testing-library/react'
import { afterEach, test } from 'vitest'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { Context } from 'cordis'
import * as slots from '@biu/web-slots'
import * as appModules from '@biu/web-slots/app-modules'
import * as snapshot from './snapshot/index.ts'
import * as sessionView from '@biu/web-session-view'
import * as projectView from '@biu/web-slots/project-view'
import { SessionConfigDialog } from '../../../web-session-view/src/web/session-config-dialog.tsx'
import { ShellDataService, type ShellShareTarget } from './data-bridge.ts'
import { applyTheme, readTheme } from './theme.ts'
import { ShellSettingsNav } from './shell-settings-panes.tsx'
import { ShellSettingsMcp, ShellSettingsShortcuts } from './shell-settings-tools.tsx'
import { ChatSessionShare } from './chat-session-title.tsx'
import * as shell from './index.tsx'

afterEach(() => {
  cleanup()
  applyTheme('light')
})

function loadShellCss() {
  const cssDir = resolve(import.meta.dirname, '../../../../web')
  return (
    readFileSync(resolve(cssDir, 'style.css'), 'utf8') +
    readFileSync(resolve(cssDir, 'sidebar.css'), 'utf8') +
    readFileSync(resolve(import.meta.dirname, './shell-settings.css'), 'utf8') +
    readFileSync(resolve(import.meta.dirname, './shell-settings-panes.css'), 'utf8') +
    readFileSync(resolve(import.meta.dirname, './shell-search.css'), 'utf8') +
    readFileSync(resolve(import.meta.dirname, '../../../core-chat/src/web/chat-thread.css'), 'utf8')
  )
}

test('declares generic module slots, not plugin ids', async () => {
  const ctx = new Context()
  await ctx.plugin(slots)
  await ctx.plugin(appModules)
  await ctx.plugin(sessionView)
  await ctx.plugin(projectView)
  await ctx.plugin(snapshot)
  await ctx.plugin(shell)
  assert.equal(ctx.slots.specOf('sidebar')?.kind, 'single')
  assert.equal(ctx.slots.specOf('module-sidebar')?.kind, 'single')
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

test('center stage keeps modules mounted without a page fade and sidebar folds cleanly', () => {
  const css = loadShellCss()
  assert.match(css, /\.app-stage-pane\.is-active[\s\S]*?opacity:\s*1/)
  assert.match(css, /\.app-stage-pane[\s\S]*?content-visibility:\s*hidden/)
  assert.match(css, /\.app-stage-pane\[data-stage="agent"\][\s\S]*?content-visibility:\s*visible/)
  assert.doesNotMatch(css, /\.app-stage-pane\s*\{[^}]*transition:\s*[\s\S]*opacity 220ms/s)
  assert.doesNotMatch(css, /@keyframes app-pane-in/)
  assert.doesNotMatch(css, /\.app-pane-in\s*\{[^}]*animation:\s*app-pane-in/s)
  assert.match(css, /\.app-side-actions\s*\{[^}]*gap:\s*1px/s)
  assert.match(css, /\.chat-session-row::before[\s\S]*?transition:\s*background-color/)
})

test('settings and session config floats match search chrome and use icon close buttons', () => {
  const css = loadShellCss()
  assert.match(css, /--biu-color-bg-elevated:\s*[^;]+;/)
  assert.match(css, /\.biu-float-close/)
  assert.match(css, /\.shell-search-dialog[\s\S]*background:\s*var\(--biu-color-bg-elevated\)/)
  assert.match(css, /\.settings-float\s*\{[^}]*font-size:\s*var\(--biu-font-size-4\)/)
  assert.match(css, /\.settings-rail\s*\{/)
  assert.match(css, /\.settings-theme-card/)
  assert.match(css, /\.settings-muted\s*\{[^}]*color:\s*var\(--biu-color-text-subtle\)/)
  assert.match(css, /\.biu-float-overlay\s*\{[^}]*z-index:\s*240/)

  const prevFetch = globalThis.fetch
  globalThis.fetch = (async () =>
    new Response(
      JSON.stringify({
        agentId: 's-cfg',
        agentMode: 'standard',
        extraTools: [],
        sources: [],
        tools: [],
      }),
      { status: 200 },
    )) as typeof fetch

  try {
    const state = { agentId: 's-cfg', sessions: [{ id: 's-cfg', title: 'Demo' }] } as unknown as sessionView.SessionViewState
    const svc = {
      subscribe: () => () => undefined,
      get: () => state,
    } as unknown as sessionView.SessionViewService
    const view = render(
      createElement(SessionConfigDialog, {
        open: true,
        onClose: () => undefined,
        sessionView: svc as never,
        useSessionView: sessionView.bindSessionView(svc) as never,
      }),
    )
    const floatEl = view.container.querySelector('.biu-float')
    assert.ok(floatEl)
    const closeBtn = view.container.querySelector<HTMLButtonElement>('.biu-float-close')
    assert.ok(closeBtn)
    assert.ok(closeBtn.querySelector('svg'))
    assert.equal(closeBtn.textContent?.trim(), '')
  } finally {
    globalThis.fetch = prevFetch
  }
})

test('settings nav lists core tabs, omits deprecated tabs, and theme toggles light/dark cleanly', () => {
  const css = loadShellCss()
  const html = readFileSync(resolve(import.meta.dirname, '../../../../index.html'), 'utf8')

  const selectedTabs: string[] = []
  const navView = render(
    createElement(ShellSettingsNav, {
      settingsTab: 'account',
      onSelectTab: (tab: string) => selectedTabs.push(tab),
      workspaceLocation: 'cloud',
      isSuperAdmin: false,
    }),
  )
  const navButtons = [...navView.container.querySelectorAll<HTMLButtonElement>('button.settings-nav-btn')]
  const navLabels = navButtons.map((btn) => btn.textContent?.trim() ?? '')
  for (const label of ['账户', '空间', '成员', 'MCP', '样式', '快捷键']) {
    const btn = navButtons.find((b) => (b.textContent?.trim() ?? '') === label)
    assert.ok(btn, `missing settings nav tab: ${label}`)
    fireEvent.click(btn)
  }
  assert.deepEqual(selectedTabs, ['account', 'workspace', 'members', 'mcp', 'style', 'shortcuts'])
  for (const deprecated of ['关于', '路由', '事件', '更新']) {
    assert.equal(navLabels.includes(deprecated), false, `deprecated tab should not exist: ${deprecated}`)
  }

  // applyTheme toggles html.dark class and persists mode
  applyTheme('dark')
  assert.equal(document.documentElement.classList.contains('dark'), true)
  assert.equal(readTheme(), 'dark')
  applyTheme('light')
  assert.equal(document.documentElement.classList.contains('dark'), false)
  assert.equal(readTheme(), 'light')

  assert.match(css, /\.settings-page-prefs\.fsdb-layout-menu/)
  assert.match(css, /\.settings-account-avatar-veil\s*\{/)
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
  assert.match(css, /:root \{[^}]*--biu-color-icon-dot: var\(--biu-color-emphasis\)/)
  assert.match(css, /\.app-side-bar \.chat-session-row\s*>\s*span svg \{\s*color: var\(--biu-color-icon\)/)
  assert.match(css, /\.sidebar-trail-icon[\s\S]{0,200}\{[^}]*opacity: 0/)
  assert.match(css, /\.sidebar-trail-icon:focus-within[\s\S]{0,400}\{[^}]*opacity: 1/)
  assert.match(css, /\.sidebar-chat-count \{[^}]*opacity: 0/)
  assert.match(css, /\.sidebar-section-head:hover \.sidebar-chat-count/)
  assert.match(css, /\.sidebar-section-head:hover \.sidebar-chat-count[\s\S]*?min-width: 24px/)
  assert.match(css, /:is\(\.app-side-bar, \.chat-sidebar-popover\) \.sidebar-group-head \.sidebar-chat-count \{[^}]*min-width: 24px;[^}]*padding: 0;[^}]*opacity: 1;/s)
  assert.match(css, /:is\(\.app-side-bar, \.chat-sidebar-popover\) \.sidebar-group-head\.sidebar-worktree-head \.sidebar-chat-count \{[^}]*width: 0;[^}]*min-width: 0;[^}]*padding: 0;[^}]*opacity: 0;[^}]*overflow: hidden;/s)
  assert.match(css, /:is\(\.app-side-bar, \.chat-sidebar-popover\) \.sidebar-group-head\.sidebar-worktree-head:hover \.sidebar-chat-count,[\s\S]*?\.sidebar-worktree-head\.is-menu-open \.sidebar-chat-count,[\s\S]*?\.sidebar-worktree-head:focus-within \.sidebar-chat-count \{[^}]*width: auto;[^}]*min-width: 24px;[^}]*opacity: 1;/s)
  assert.match(css, /\.app-side-bar \[data-chat-scroll\]\.is-scrolling \.sidebar-worktree-head:not\(\.is-menu-open\):not\(:focus-within\):hover \.sidebar-chat-count \{[^}]*width: 0;[^}]*min-width: 0;[^}]*opacity: 0;/s)
  const sessionRowSrc = readFileSync(resolve(import.meta.dirname, './chat-sidebar-session-row.tsx'), 'utf8')
  assert.match(sessionRowSrc, /className="sidebar-runtime-badge inline-grid size-6 shrink-0 place-items-center m-0 p-0"\s*data-testid="sidebar-session-acp-badge"/)
  assert.match(sessionRowSrc, /className="sidebar-runtime-badge inline-grid size-6 shrink-0 place-items-center m-0 p-0"\s*data-testid="sidebar-session-native-badge"/)
  const chatSidebarSrc = readFileSync(resolve(import.meta.dirname, './chat-sidebar.tsx'), 'utf8')
  assert.doesNotMatch(chatSidebarSrc, /<span className="grid size-6 shrink-0 place-items-center" aria-hidden>/)
  // Uniform 16px-step project tree indentation (16/32/48/64px, no extra .sidebar-pipeline-steps double-indent) with opt-in tree guides centered on parent 16px icons and hidden in narrow rail
  assert.doesNotMatch(css, /:is\(\.app-side-bar, \.chat-sidebar-popover\)\s+\.sidebar-tree-branch[^>]*>\s*\.sidebar-fold-inner::before/)
  assert.doesNotMatch(css, /\.sidebar-pipeline-steps\s+\.chat-session-row\s*>\s*\.chat-session-row-main\s*\{[^}]*padding-left:/s)
  assert.match(css, /\.has-tree-guides \.sidebar-tree-branch\.is-open > \.sidebar-fold-inner::before\s*\{[^}]*left:\s*15\.5px;[^}]*width:\s*1px;[^}]*pointer-events:\s*none;/s)
  assert.match(css, /\.has-tree-guides \.sidebar-tree-branch\.is-depth-2\.is-open > \.sidebar-fold-inner::before\s*\{[^}]*left:\s*31\.5px;/s)
  assert.match(css, /\.has-tree-guides \.sidebar-tree-branch\.is-depth-3\.is-open > \.sidebar-fold-inner::before\s*\{[^}]*left:\s*47\.5px;/s)
  assert.match(css, /\.has-tree-guides \.sidebar-tree-branch\.is-depth-4\.is-open > \.sidebar-fold-inner::before\s*\{[^}]*left:\s*63\.5px;/s)
  assert.match(css, /\.app-side-bar\.is-narrow \.has-tree-guides \.sidebar-tree-branch > \.sidebar-fold-inner::before\s*\{[^}]*display:\s*none;/s)
  assert.match(css, /\.sidebar-tree-branch\.is-depth-1 > \.sidebar-fold-inner \.chat-session-row > \.chat-session-row-main[\s\S]*?padding-left: 16px;/)
  assert.match(css, /\.sidebar-tree-branch\.is-depth-2 > \.sidebar-fold-inner \.chat-session-row > \.chat-session-row-main[\s\S]*?padding-left: 32px;/)
  assert.match(css, /\.sidebar-tree-branch\.is-depth-3 > \.sidebar-fold-inner \.chat-session-row > \.chat-session-row-main[\s\S]*?padding-left: 48px;/)
  assert.match(css, /\.sidebar-tree-branch\.is-depth-4 > \.sidebar-fold-inner \.chat-session-row > \.chat-session-row-main \{[^}]*padding-left: 64px;/s)
  assert.match(css, /\.sidebar-race-status-dot \{/)
  // Generic row button reset must not override pipeline step badge button sizing, pill fill, or left spacing
  assert.match(
    css,
    /\.chat-session-row>button:not\(\.sidebar-pipeline-step-badge\)\s*\{/,
  )
  assert.match(
    css,
    /\.sidebar-pipeline-step-badge,\s*\nbutton\.sidebar-pipeline-step-badge\s*\{[^}]*box-sizing:\s*border-box;[^}]*display:\s*inline-flex;[^}]*align-items:\s*center;[^}]*justify-content:\s*center;[^}]*min-width:\s*16px;[^}]*height:\s*16px;[^}]*margin:\s*0 4px;[^}]*padding:\s*0;[^}]*border:\s*1\.5px solid [^;]+;[^}]*border-radius:\s*9999px;[^}]*background:\s*color-mix\(in srgb, currentColor 12%, transparent\);[^}]*font-family:\s*inherit;[^}]*font-size:\s*10px;[^}]*font-weight:\s*var\(--biu-font-weight-semibold, 600\);[^}]*line-height:\s*1;/s,
  )
  assert.doesNotMatch(css, /\.sidebar-pipeline-step-zap\s*\{/)
  const channelSidebarRowSrc = readFileSync(
    resolve(import.meta.dirname, '../../../core-channels/src/web/channel-sidebar-row.tsx'),
    'utf8',
  )
  assert.match(channelSidebarRowSrc, /className="relative grid size-4 shrink-0 place-items-center" aria-hidden/)
  assert.match(channelSidebarRowSrc, /className="group\/fold relative grid size-4 shrink-0 cursor-pointer/)
  const channelSidebarSrc = readFileSync(
    resolve(import.meta.dirname, '../../../core-channels/src/web/channel-sidebar.tsx'),
    'utf8',
  )
  assert.doesNotMatch(channelSidebarSrc, /<span className="grid size-6 shrink-0 place-items-center" aria-hidden>/)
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
  assert.match(html, /biu\.theme\.mode/)
  assert.match(html, /data-shell-layout/)
})

test('settings MCP pane loads /api/mcp/info and renders copyable client config', async () => {
  const css = loadShellCss()
  assert.match(css, /\.settings-mcp-card/)
  assert.match(css, /\.settings-mcp-grid/)

  const prevFetch = globalThis.fetch
  const requested: string[] = []
  globalThis.fetch = (async (input: RequestInfo | URL) => {
    const url = String(input)
    requested.push(url)
    if (url.includes('/api/mcp/info')) {
      return new Response(
        JSON.stringify({
          url: 'http://192.168.1.9:3151/api/mcp',
          localUrl: 'http://127.0.0.1:3151/api/mcp',
          bind: '0.0.0.0',
          token: 'mcp_tok_123',
          tools: ['read_file'],
          online: false,
        }),
        { status: 200 },
      )
    }
    return new Response(JSON.stringify({ ok: true }), { status: 200 })
  }) as typeof fetch

  try {
    render(createElement(ShellSettingsMcp))
    assert.ok(screen.getByTestId('settings-mcp'))
    await new Promise((r) => setTimeout(r, 30))
    assert.equal(requested.some((u) => u.includes('/api/mcp/info')), true)
    assert.ok(screen.getByTestId('settings-mcp-copy-config'))
    assert.ok(screen.getByTestId('settings-mcp').textContent?.includes('复制配置'))
    assert.ok(screen.getByTestId('settings-mcp').textContent?.includes('局域网地址'))
  } finally {
    globalThis.fetch = prevFetch
  }
})

test('settings shortcuts pane lists search, pick, and table keyboard shortcuts', () => {
  render(createElement(ShellSettingsShortcuts))
  const section = screen.getByTestId('settings-shortcuts')
  const text = section.textContent ?? ''
  assert.ok(text.includes('正文查找'))
  assert.ok(text.includes('⌘⇧F 仍打开全局搜索'))
  assert.equal(text.includes('⌘K'), false)
  assert.equal(text.includes('就地编辑选区'), false)
  assert.ok(text.includes('编辑器内送到会话'))
  assert.ok(text.includes('左右栏切换'))
  assert.ok(text.includes('表格'))
  assert.ok(text.includes('移动格子'))
  assert.ok(text.includes('展开 / 收起子记录'))
  assert.ok(text.includes('新建'))
  assert.ok(text.includes('面包屑上一级'))
  assert.ok(text.includes('标题在当前页打开'))
  assert.ok(text.includes('标题在右侧打开'))
  assert.ok(text.includes('动作列进入'))
  assert.ok(text.includes('动作列执行'))
  assert.ok(text.includes('文字 / 数字直接编辑'))
  assert.ok(text.includes('清空单元格'))
  assert.ok(text.includes('退出编辑'))
  assert.ok(section.querySelector('kbd[data-kbd="backslash"]'))
  assert.ok(section.querySelector('kbd[data-kbd="L"]'))
  assert.ok(section.querySelector('kbd[data-kbd="2"]'))
  assert.ok(section.querySelector('kbd[data-kbd="M"]'))
})

test('chip horizontal padding and flyout spacing are global CSS tokens', () => {
  const css = loadShellCss()
  assert.match(css, /--biu-pad-chip-x: var\(--biu-space-2\)/)
  assert.match(css, /--biu-pad-flyout: var\(--biu-space-2\)/)
  assert.match(css, /--biu-gap-flyout: var\(--biu-space-1\)/)
  assert.match(css, /--biu-pad-flyout-item: 6px var\(--biu-space-2\)/)
})

test('ChatSessionShare renders nothing without active session and passes /agents target to ShareButton when active', () => {
  const ctx = new Context()
  const shellData = new ShellDataService(ctx)
  const seenTargets: Array<ShellShareTarget | null> = []
  shellData.register({
    ShareButton: ({ target }) => {
      seenTargets.push(target)
      return createElement('button', { type: 'button', 'data-testid': 'stub-share-btn' }, target?.collection ?? '')
    },
  })

  const emptyState = { agentId: null, sessions: [] } as unknown as sessionView.SessionViewState
  const emptySvc = { subscribe: () => () => undefined, get: () => emptyState } as unknown as sessionView.SessionViewService
  const emptyView = render(
    createElement(slots.CordisProvider, {
      ctx,
      children: createElement(ChatSessionShare, {
        useSessionView: sessionView.bindSessionView(emptySvc),
        localOnly: false,
      }),
    }),
  )
  assert.equal(emptyView.container.firstChild, null)
  cleanup()

  const activeState = {
    agentId: 's-share',
    sessions: [{ id: 's-share', title: 'Shared Agent' }],
  } as unknown as sessionView.SessionViewState
  const activeSvc = { subscribe: () => () => undefined, get: () => activeState } as unknown as sessionView.SessionViewService
  render(
    createElement(slots.CordisProvider, {
      ctx,
      children: createElement(ChatSessionShare, {
        useSessionView: sessionView.bindSessionView(activeSvc),
        localOnly: false,
      }),
    }),
  )
  assert.equal(screen.getByTestId('stub-share-btn').textContent, '/agents')
  assert.equal(seenTargets.at(-1)?.collection, '/agents')
  assert.equal(seenTargets.at(-1)?.recordId, 's-share')
})
