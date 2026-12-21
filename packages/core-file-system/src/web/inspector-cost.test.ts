import assert from 'node:assert/strict'
import { act, createElement } from 'react'
import { createRoot } from 'react-dom/client'
import { afterEach, test } from 'vitest'
import { DockHoverTip } from './browser-row-title.tsx'
import { historyNavigationSubscribers, subscribeHistoryNavigation } from './history-nav.ts'
import {
  inspectorPaneAcceptsKeys,
  isElementInInactivePane,
  listReloadInterval,
  observePaneActive,
} from './inspector-pane-cost.ts'

afterEach(() => {
  while (historyNavigationSubscribers()) {
    // subscribers uninstall themselves; tests below always unsubscribe
    break
  }
})

test('eight open pages: history, keys, and list poll before vs after', () => {
  const pages = 8
  let legacyHistory = 0
  let currentHistory = 0
  const wraps: Array<History['pushState']> = []
  let native = history.pushState
  for (let i = 0; i < pages; i += 1) {
    const orig = history.pushState
    history.pushState = ((...args: Parameters<History['pushState']>) => {
      legacyHistory += 1
      return orig.apply(history, args)
    }) as History['pushState']
    wraps.push(history.pushState)
  }
  history.pushState({}, '', '/pages')
  history.pushState = native

  const stops = Array.from({ length: pages }, () =>
    subscribeHistoryNavigation(() => {
      currentHistory += 1
    }),
  )
  assert.equal(historyNavigationSubscribers(), pages)
  const shared = history.pushState
  history.pushState({}, '', '/pages')
  for (const stop of stops) stop()
  assert.equal(history.pushState, native)
  assert.deepEqual(
    { legacyWrappersRun: legacyHistory, sharedNotify: currentHistory, wrappersInstalled: shared === native ? 0 : 1 },
    { legacyWrappersRun: 8, sharedNotify: 8, wrappersInstalled: 1 },
  )

  const stages = Array.from({ length: pages }, (_, index) => {
    const stage = document.createElement('div')
    stage.className = `inspector-stage-pane${index === 0 ? ' is-active' : ''}`
    const page = document.createElement('div')
    stage.append(page)
    document.body.append(stage)
    return page
  })
  let legacyKeys = 0
  let currentKeys = 0
  const onKey = () => {
    for (const page of stages) {
      legacyKeys += 1
      if (inspectorPaneAcceptsKeys(true, page)) currentKeys += 1
    }
  }
  window.addEventListener('keydown', onKey)
  window.dispatchEvent(new KeyboardEvent('keydown', { key: 'a' }))
  window.removeEventListener('keydown', onKey)
  for (const page of stages) page.parentElement?.remove()
  assert.deepEqual({ legacyKeys, currentKeys }, { legacyKeys: 8, currentKeys: 1 })

  const legacyPolls = pages
  const currentPolls = Array.from({ length: pages }, () => listReloadInterval(true)).filter((ms) => ms > 0).length
  assert.deepEqual({ legacyPolls, currentPolls }, { legacyPolls: 8, currentPolls: 0 })
})

test('isElementInInactivePane and observePaneActive wake only when a hidden pane becomes active', async () => {
  const pane = document.createElement('div')
  pane.className = 'inspector-stage-pane'
  const child = document.createElement('div')
  pane.append(child)
  document.body.append(pane)

  assert.equal(isElementInInactivePane(child), true)
  let wakes = 0
  const stop = observePaneActive(child, () => {
    wakes += 1
  })

  pane.classList.add('is-active')
  await Promise.resolve()
  assert.equal(isElementInInactivePane(child), false)
  assert.equal(wakes, 1)

  // Deactivating should not trigger wake callback.
  pane.classList.remove('is-active')
  await Promise.resolve()
  assert.equal(isElementInInactivePane(child), true)
  assert.equal(wakes, 1)

  stop()
  pane.remove()
})

test('DockHoverTip mounts a single active listener across multiple keep-alive browsers and hands off on unmount', () => {
  const prevActEnv = (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT
  ;(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true
  try {
    const page = document.createElement('div')
    page.className = 'fsdb-page'
    const trigger = document.createElement('button')
    trigger.setAttribute('data-dock-tip', '刷新列表')
    page.append(trigger)
    document.body.append(page)

    const hosts = Array.from({ length: 3 }, () => {
      const el = document.createElement('div')
      document.body.append(el)
      return el
    })
    const roots = hosts.map((el) => createRoot(el))

    act(() => {
      for (const root of roots) root.render(createElement(DockHoverTip))
    })

    act(() => {
      trigger.dispatchEvent(new Event('pointerover', { bubbles: true }))
    })
    assert.equal(document.querySelectorAll('.fsdb-dock-tip').length, 1)
    assert.equal(document.querySelector('.fsdb-dock-tip')?.textContent, '刷新列表')

    // Unmount the initial owner; ownership hands off to a remaining mounted DockHoverTip.
    act(() => {
      roots[0]!.unmount()
    })
    act(() => {
      trigger.dispatchEvent(new Event('pointerover', { bubbles: true }))
    })
    assert.equal(document.querySelectorAll('.fsdb-dock-tip').length, 1)
    assert.equal(document.querySelector('.fsdb-dock-tip')?.textContent, '刷新列表')

    act(() => {
      roots[1]!.unmount()
      roots[2]!.unmount()
    })
    for (const el of hosts) el.remove()
    page.remove()
  } finally {
    ;(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = prevActEnv
  }
})

test('DatabaseInspectorBrowse, CollectionBrowser, and DataOverview are memoized against tab-switch prop churn', async () => {
  const [{ DatabaseInspectorBrowse }, { CollectionBrowser }, { DataOverview }] = await Promise.all([
    import('./inspector-database.tsx'),
    import('./browser.tsx'),
    import('./data-overview.tsx'),
  ])
  const memoSymbol = Symbol.for('react.memo')
  assert.equal((DatabaseInspectorBrowse as unknown as { $$typeof?: symbol }).$$typeof, memoSymbol)
  assert.equal((CollectionBrowser as unknown as { $$typeof?: symbol }).$$typeof, memoSymbol)
  assert.equal((DataOverview as unknown as { $$typeof?: symbol }).$$typeof, memoSymbol)

  const compare = (
    DatabaseInspectorBrowse as unknown as { compare?: (a: Record<string, unknown>, b: Record<string, unknown>) => boolean }
  ).compare
  assert.equal(typeof compare, 'function')
  assert.equal(
    compare?.(
      { paneId: 'database:/pages', seedCollection: '/pages', active: false, focused: false },
      { paneId: 'database:/pages', seedCollection: '/pages', active: true, focused: true },
    ),
    true,
  )
  assert.equal(
    compare?.(
      { paneId: 'database:/pages', seedCollection: '/pages', active: true },
      { paneId: 'database:/agents', seedCollection: '/agents', active: true },
    ),
    false,
  )
})
