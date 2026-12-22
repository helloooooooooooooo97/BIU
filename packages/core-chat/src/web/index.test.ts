/** @vitest-environment jsdom */
import { createElement } from 'react'
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { afterEach, test } from 'vitest'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { Context } from 'cordis'
import '@biu/types/host-context'
import * as slots from '@biu/web-slots'
import * as appModules from '@biu/web-slots/app-modules'
import * as snapshot from '@biu/web-app-shell/snapshot'
import * as sessionView from '@biu/web-session-view'
import * as projectView from '@biu/web-slots/project-view'
import { emitAppEvent } from '@biu/web-client/app-events'
import * as shell from '@biu/web-app-shell'
import { getChatConfig, resetChatConfigGet, seedChatConfig } from './chat-config.ts'
import { ChatConfigBanner } from './config-banner.tsx'
import { ChatSelectBubble } from './chat-select-bubble.tsx'
import * as chat from './index.ts'

afterEach(() => {
  cleanup()
  resetChatConfigGet()
})

test('one plugin fills thread, trajectory, composer and approvals dock', async () => {
  const ctx = new Context()
  await ctx.plugin(slots)
  await ctx.plugin(appModules)
  await ctx.plugin(sessionView)
  await ctx.plugin(projectView)
  await ctx.plugin(snapshot)
  await ctx.plugin(chat)
  assert.equal(ctx.slots.list('composer').length, 0)
  await ctx.plugin(shell)
  assert.equal(ctx.slots.list('composer')[0]?.id, 'chat')
  assert.equal(ctx.slots.list('stage').some((item) => item.id === 'chat-thread'), true)
  assert.equal(ctx.slots.list('stage-aside').some((item) => item.id === 'chat-outline'), true)
  assert.equal(ctx.slots.list('trajectory').some((item) => item.id === 'trajectory'), true)
  const trajWorkbenchEntry = ctx.slots.list('workbench-tabs').find((item) => item.id === 'trajectory')
  assert.ok(trajWorkbenchEntry, 'expected trajectory tab registered in workbench-tabs')
  const trajWorkbenchProps = trajWorkbenchEntry.props?.() ?? {}
  assert.equal(trajWorkbenchProps.tabId, 'trajectory')
  assert.equal(trajWorkbenchProps.tabLabelKey, 'chat:traj.tabLabel')
  assert.equal(trajWorkbenchProps.tabLeadingMascot, true)
  assert.equal(typeof trajWorkbenchProps.tabIcon, 'function')
  const iconRender = render(createElement(trajWorkbenchProps.tabIcon as React.ComponentType))
  assert.equal(iconRender.container.querySelector('svg')?.getAttribute('data-icon'), 'trajectory-timeline')
  iconRender.unmount()
  assert.equal(trajWorkbenchProps.requiresSession, true)
  assert.equal(trajWorkbenchProps.ensureTrajectory, true)
  assert.equal(trajWorkbenchProps.focusOnCall, true)
  assert.deepEqual(trajWorkbenchProps.centerKinds, ['session'])
  assert.equal(ctx.slots.list('project').length, 0)
  assert.equal(ctx.slots.list('dock').some((item) => item.id === 'approvals'), true)
  assert.equal(ctx.slots.list('dock').some((item) => item.id === 'chat-live-hud'), true)
  assert.equal(ctx.slots.list('models').length, 0)
  assert.equal(ctx.slots.list('inspector-panels').some((item) => item.id === 'chat-traj'), false)
  assert.equal(ctx.slots.list('inspector-panels').some((item) => item.id === 'chat-usage'), false)
  assert.equal(ctx.slots.list('inspector-panels').some((item) => item.id === 'chat-channel-run'), false)
})

test('composer banner and approvals share GET /api/chat/config via singleflight cache and banner opens config dialog', async () => {
  const css =
    readFileSync(resolve(import.meta.dirname, '../../../../web/style.css'), 'utf8') +
    readFileSync(resolve(import.meta.dirname, './composer.css'), 'utf8') +
    readFileSync(resolve(import.meta.dirname, './chat-dock.css'), 'utf8')
  assert.match(css, /\.chat-config-banner\s*\{[^}]*background:\s*var\(--biu-color-bg-subtle\)/s)
  assert.match(css, /\.chat-config-banner\s*\{[^}]*color:\s*var\(--biu-color-text-muted\)/s)
  assert.match(css, /\.chat-config-banner-action\s*\{[^}]*color:\s*var\(--biu-color-text\)/s)
  assert.match(css, /html\.dark \.chat-config-banner\s*\{[^}]*background:\s*#202020/s)
  assert.match(css, /html\.dark \.chat-config-banner\s*\{[^}]*color:\s*#bcbab7/s)
  assert.match(css, /html\.dark \.chat-config-banner-action\s*\{[^}]*color:\s*#d4d4d4/s)
  assert.match(css, /\.composer-model-panel,\s*\n\.composer-model-flyout\s*\{[^}]*background:\s*var\(--biu-color-bg-popover\)/s)

  const prevFetch = globalThis.fetch
  let fetches = 0
  let configured = false
  globalThis.fetch = (async (input: RequestInfo | URL) => {
    const url = String(input)
    if (url === '/api/chat/config') {
      fetches += 1
      return new Response(JSON.stringify({ configured, provider: 'openai', model: 'gpt-4o' }), { status: 200 })
    }
    return new Response(JSON.stringify({ ok: true }), { status: 200 })
  }) as typeof fetch

  try {
    resetChatConfigGet()
    const [a, b] = await Promise.all([getChatConfig<{ configured?: boolean }>(), getChatConfig<{ configured?: boolean }>()])
    assert.equal(fetches, 1)
    assert.equal(a?.configured, false)
    assert.equal(b?.configured, false)

    const view = render(createElement(ChatConfigBanner, { renderSlot: () => null }))
    await waitFor(() => {
      assert.ok(view.container.querySelector('.chat-config-banner'))
    })
    const banner = view.container.querySelector('.chat-config-banner')!
    assert.ok(banner.textContent?.includes('尚未配置 API KEY：消息会本地回声，不会调用模型。'))
    const actionBtn = banner.querySelector<HTMLButtonElement>('.chat-config-banner-action')
    assert.ok(actionBtn)
    assert.equal(actionBtn.textContent, '点击配置模型的API KEY')

    let menuOpened = 0
    const onMenu = () => {
      menuOpened += 1
    }
    window.addEventListener('biu:open-model-menu', onMenu)
    try {
      seedChatConfig({
        endpointId: 'openai',
        provider: 'openai',
        model: 'gpt-4o',
        configured: false,
        hint: '',
        endpoints: [],
        modelCatalog: [],
      })
      fireEvent.click(actionBtn)
      assert.equal(menuOpened, 0)
      const dialog = screen.getByTestId('model-config-dialog')
      assert.ok(dialog)
      fireEvent.click(dialog)
      assert.equal(screen.queryByTestId('model-config-dialog'), null)
    } finally {
      window.removeEventListener('biu:open-model-menu', onMenu)
    }

    // Let ChatConfig's initial mount promise settle before updating config to configured=true
    await new Promise((r) => setTimeout(r, 15))
    configured = true
    seedChatConfig({ configured: true })
    emitAppEvent('biu:chat-config-changed')
    await waitFor(() => {
      assert.equal(Boolean(view.container.querySelector('.chat-config-banner')), false)
    })
  } finally {
    cleanup()
    globalThis.fetch = prevFetch
  }
})

test('chat-ui registers heavy chat panels as lazy slots for fast first paint', async () => {
  const ctx = new Context()
  await ctx.plugin(slots)
  await ctx.plugin(appModules)
  await ctx.plugin(sessionView)
  await ctx.plugin(projectView)
  await ctx.plugin(snapshot)
  await ctx.plugin(shell)
  await ctx.plugin(chat)

  const threadEntry = ctx.slots.list('stage').find((item) => item.id === 'chat-thread')
  const composerEntry = ctx.slots.list('composer').find((item) => item.id === 'chat')
  const approvalsEntry = ctx.slots.list('dock').find((item) => item.id === 'approvals')
  const hudEntry = ctx.slots.list('dock').find((item) => item.id === 'chat-live-hud')
  const trajEntry = ctx.slots.list('trajectory').find((item) => item.id === 'trajectory')
  const bubbleEntry = ctx.slots.list('root-overlays').find((item) => item.id === 'chat-select-bubble')

  assert.equal(threadEntry?.Component.name, 'LazySlot')
  assert.equal(composerEntry?.Component.name, 'LazySlot')
  assert.equal(approvalsEntry?.Component.name, 'LazySlot')
  assert.equal(hudEntry?.Component.name, 'LazySlot')
  assert.equal(trajEntry?.Component.name, 'LazySlot')
  assert.equal(bubbleEntry?.Component, ChatSelectBubble)
})

test('chat-ui decorates /agents with trajectory detailTab via databaseUi', async () => {
  const ctx = new Context()
  await ctx.plugin(slots)
  await ctx.plugin(appModules)
  await ctx.plugin(sessionView)
  await ctx.plugin(projectView)
  await ctx.plugin(snapshot)
  const decorated = new Map<string, { detailTabs?: Array<{ id: string; kind?: string }> }>()
  ctx.provide('databaseUi', {
    decorate(path: string, chrome: { detailTabs?: Array<{ id: string; kind?: string }> }) {
      decorated.set(path, chrome)
      return { dispose: () => undefined }
    },
    registerContentView() {
      return { dispose: () => undefined }
    },
  })
  await ctx.plugin(chat)

  await waitFor(() => {
    assert.ok(decorated.has('/agents'))
  })
  const agentsChrome = decorated.get('/agents')
  assert.deepEqual(
    agentsChrome?.detailTabs?.map((tab) => ({ id: tab.id, kind: tab.kind })),
    [{ id: 'trajectory', kind: 'custom' }],
  )
})
