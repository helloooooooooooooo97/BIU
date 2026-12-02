import { describe, expect, it } from 'vitest'
import {
  buildWorkbenchSyncKey,
  resolveUrlToWorkbenchIntent,
  resolveWorkbenchToUrlAction,
} from './workbench-url-sync.ts'

describe('workbench-url-sync unidirectional state machine', () => {
  it('never bounces URL back to stale sessionId when follow mode switches to another agent', () => {
    const prevKey = buildWorkbenchSyncKey({
      inspectorMode: 'follow',
      activeWorkbenchId: 'default',
      sessionId: 'agent-a',
      tab: 'catalog',
    })
    const action = resolveWorkbenchToUrlAction({
      open: true,
      hydrating: false,
      urlHydrating: false,
      locationPathname: '/agents/agent-b',
      inspectorMode: 'follow',
      activeWorkbenchId: 'default',
      sessionId: 'agent-a',
      tab: 'catalog',
      lastWorkbenchKey: prevKey,
    })
    expect(action).toEqual({ kind: 'noop' })
  })

  it('does not reset agent A active database tab when navigating to agent B', () => {
    const intent = resolveUrlToWorkbenchIntent({
      pathname: '/agents/agent-b',
      lastSyncedUrl: '/agents/agent-a/w/pages',
      didInit: true,
      inspectorMode: 'follow',
      activeWorkbenchId: 'default',
      knownWorkbenchIds: ['default'],
      currentSessionId: 'agent-a',
      activeTabId: 'database:/pages',
    })
    expect(intent).toEqual({ kind: 'noop', syncedPath: '/agents/agent-b' })
  })

  it('resets active database tab back to catalog when going back to same session root', () => {
    const intent = resolveUrlToWorkbenchIntent({
      pathname: '/agents/agent-a',
      lastSyncedUrl: '/agents/agent-a/w/pages',
      didInit: true,
      inspectorMode: 'follow',
      activeWorkbenchId: 'default',
      knownWorkbenchIds: ['default'],
      currentSessionId: 'agent-a',
      activeTabId: 'database:/pages',
    })
    expect(intent).toEqual({
      kind: 'reset-to-catalog',
      suppressUrlSync: true,
      syncedPath: '/agents/agent-a',
    })
  })

  it('falls back unknown workbench IDs to default and replaces URL cleanly without loops', () => {
    const intent = resolveUrlToWorkbenchIntent({
      pathname: '/w/missing-wb/pages/record/r-1',
      lastSyncedUrl: null,
      didInit: false,
      inspectorMode: 'follow',
      activeWorkbenchId: 'default',
      knownWorkbenchIds: ['default'],
      currentSessionId: 'agent-a',
      activeTabId: 'catalog',
    })
    expect(intent).toEqual({
      kind: 'switch-workbench',
      workbenchId: 'default',
      pendingContent: { collection: '/pages', recordId: 'r-1' },
      suppressUrlSync: false,
      syncedPath: '/w/missing-wb/pages/record/r-1',
    })

    const nav = resolveWorkbenchToUrlAction({
      open: true,
      hydrating: false,
      urlHydrating: false,
      locationPathname: '/w/missing-wb/pages/record/r-1',
      inspectorMode: 'independent',
      activeWorkbenchId: 'default',
      sessionId: 'agent-a',
      tab: 'database:/pages',
      content: { collection: '/pages', recordId: 'r-1' },
      lastWorkbenchKey: '',
    })
    expect(nav.kind).toBe('navigate')
    if (nav.kind === 'navigate') {
      expect(nav.url).toBe('/w/default/pages/record/r-1')
      expect(nav.replace).toBe(true)
    }

    // Re-evaluating with normalized URL produces noop
    const steady = resolveWorkbenchToUrlAction({
      open: true,
      hydrating: false,
      urlHydrating: false,
      locationPathname: '/w/default/pages/record/r-1',
      inspectorMode: 'independent',
      activeWorkbenchId: 'default',
      sessionId: 'agent-a',
      tab: 'database:/pages',
      content: { collection: '/pages', recordId: 'r-1' },
      lastWorkbenchKey: nav.kind === 'navigate' ? nav.nextWorkbenchKey : '',
    })
    expect(steady.kind).toBe('noop')
  })

  it('respects channel routes until user actively changes workbench state', () => {
    const idle = resolveWorkbenchToUrlAction({
      open: true,
      hydrating: false,
      urlHydrating: false,
      locationPathname: '/channels/ch-1',
      inspectorMode: 'follow',
      activeWorkbenchId: 'default',
      sessionId: 'agent-a',
      tab: 'catalog',
      lastWorkbenchKey: '',
    })
    expect(idle.kind).toBe('noop')

    const active = resolveWorkbenchToUrlAction({
      open: true,
      hydrating: false,
      urlHydrating: false,
      locationPathname: '/channels/ch-1',
      inspectorMode: 'follow',
      activeWorkbenchId: 'default',
      sessionId: 'agent-a',
      tab: 'database:/pages',
      content: { collection: '/pages' },
      lastWorkbenchKey: idle.nextWorkbenchKey ?? '',
    })
    expect(active.kind).toBe('navigate')
    if (active.kind === 'navigate') {
      expect(active.url).toBe('/agents/agent-a/w/pages')
      expect(active.replace).toBe(false)
    }
  })

  it('preserves ?view=trajectory query on follow-mode session routes without content', () => {
    const action = resolveWorkbenchToUrlAction({
      open: true,
      hydrating: false,
      urlHydrating: false,
      locationPathname: '/agents/agent-a/w/pages',
      locationSearch: '?view=trajectory',
      inspectorMode: 'follow',
      activeWorkbenchId: 'default',
      sessionId: 'agent-a',
      tab: 'catalog',
      lastWorkbenchKey: 'follow|default|agent-a|database:/pages|/pages||',
    })
    expect(action.kind).toBe('navigate')
    if (action.kind === 'navigate') {
      expect(action.url).toBe('/agents/agent-a?view=trajectory')
    }
  })
})
