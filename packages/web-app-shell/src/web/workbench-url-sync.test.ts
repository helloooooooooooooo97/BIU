import { describe, expect, it } from 'vitest'
import {
  WORKBENCH_DIRECTORY_COLLECTION,
  WORKBENCH_HOME_COLLECTION,
  buildWorkbenchSyncKey,
  resolveUrlToWorkbenchIntent,
  resolveWorkbenchTabContent,
  resolveWorkbenchToUrlAction,
  shouldKeepWorkbenchUrl,
} from './workbench-url-sync.ts'

describe('workbench-url-sync unidirectional state machine', () => {
  it('never bounces URL back to stale agentId when follow mode switches to another agent', () => {
    const prevKey = buildWorkbenchSyncKey({
      inspectorMode: 'follow',
      activeWorkbenchId: 'default',
      agentId: 'agent-a',
      tab: 'catalog',
    })
    const action = resolveWorkbenchToUrlAction({
      open: true,
      hydrating: false,
      urlHydrating: false,
      locationPathname: '/agents/agent-b',
      inspectorMode: 'follow',
      activeWorkbenchId: 'default',
      agentId: 'agent-a',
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
      currentAgentId: 'agent-a',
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
      currentAgentId: 'agent-a',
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
      currentAgentId: 'agent-a',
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
      agentId: 'agent-a',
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
      agentId: 'agent-a',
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
      agentId: 'agent-a',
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
      agentId: 'agent-a',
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

  it('preserves ?view=trajectory query on follow-mode session routes without content or on /home', () => {
    const action = resolveWorkbenchToUrlAction({
      open: true,
      hydrating: false,
      urlHydrating: false,
      locationPathname: '/agents/agent-a/w/pages',
      locationSearch: '?view=trajectory',
      inspectorMode: 'follow',
      activeWorkbenchId: 'default',
      agentId: 'agent-a',
      tab: 'catalog',
      content: { collection: WORKBENCH_HOME_COLLECTION },
      lastWorkbenchKey: 'follow|default|agent-a|database:/pages|/pages||',
    })
    expect(action.kind).toBe('navigate')
    if (action.kind === 'navigate') {
      expect(action.url).toBe('/agents/agent-a/w/home?view=trajectory')
    }
  })

  it('gives 首页 (/home) and 数据目录 (/directory) distinct workbench routes and intents', () => {
    expect(resolveWorkbenchTabContent('catalog', undefined, 'catalog', 'directory')).toEqual({
      collection: WORKBENCH_HOME_COLLECTION,
    })
    expect(resolveWorkbenchTabContent('catalog::2', undefined, 'catalog', 'directory')).toEqual({
      collection: WORKBENCH_HOME_COLLECTION,
    })
    expect(resolveWorkbenchTabContent('directory::1', undefined, 'catalog', 'directory')).toEqual({
      collection: WORKBENCH_DIRECTORY_COLLECTION,
    })

    const toDir = resolveWorkbenchToUrlAction({
      open: true,
      hydrating: false,
      urlHydrating: false,
      locationPathname: '/w/default/home',
      inspectorMode: 'independent',
      activeWorkbenchId: 'default',
      agentId: null,
      tab: 'directory::1',
      content: { collection: WORKBENCH_DIRECTORY_COLLECTION },
      lastWorkbenchKey: 'independent|default||catalog|/home||',
    })
    expect(toDir.kind).toBe('navigate')
    if (toDir.kind === 'navigate') {
      expect(toDir.url).toBe('/w/default/directory')
      expect(toDir.replace).toBe(false)
    }

    expect(
      resolveUrlToWorkbenchIntent({
        pathname: '/w/default/directory',
        lastSyncedUrl: '/w/default/home',
        didInit: true,
        inspectorMode: 'independent',
        activeWorkbenchId: 'default',
        knownWorkbenchIds: ['default'],
        currentAgentId: null,
        activeTabId: 'catalog',
      }),
    ).toEqual({
      kind: 'open-directory',
      suppressUrlSync: true,
      syncedPath: '/w/default/directory',
    })

    expect(
      resolveUrlToWorkbenchIntent({
        pathname: '/w/default/home',
        lastSyncedUrl: '/w/default/directory',
        didInit: true,
        inspectorMode: 'independent',
        activeWorkbenchId: 'default',
        knownWorkbenchIds: ['default'],
        currentAgentId: null,
        activeTabId: 'directory::1',
      }),
    ).toEqual({
      kind: 'reset-to-catalog',
      suppressUrlSync: true,
      syncedPath: '/w/default/home',
    })

    // Already active on directory tab: refreshing /w/default/directory or /agents/:id/w/directory is a noop
    expect(
      resolveUrlToWorkbenchIntent({
        pathname: '/w/default/directory',
        lastSyncedUrl: null,
        didInit: false,
        inspectorMode: 'independent',
        activeWorkbenchId: 'default',
        knownWorkbenchIds: ['default'],
        currentAgentId: null,
        activeTabId: 'directory::1',
      }),
    ).toEqual({
      kind: 'noop',
      syncedPath: '/w/default/directory',
    })

    expect(
      resolveUrlToWorkbenchIntent({
        pathname: '/agents/agent-a/w/directory',
        lastSyncedUrl: null,
        didInit: false,
        inspectorMode: 'follow',
        activeWorkbenchId: 'default',
        knownWorkbenchIds: ['default'],
        currentAgentId: 'agent-a',
        activeTabId: 'directory::1',
      }),
    ).toEqual({
      kind: 'noop',
      syncedPath: '/agents/agent-a/w/directory',
    })
  })

  it('keeps workbench URL only on actual /w/... independent routes, never trapping /channels or /agents routes', () => {
    expect(shouldKeepWorkbenchUrl('/w/default/home', 'independent')).toBe(true)
    expect(shouldKeepWorkbenchUrl('/w/default/pages/record/r-1', 'independent')).toBe(true)
    expect(shouldKeepWorkbenchUrl('/w/default/home', 'follow')).toBe(false)
    expect(shouldKeepWorkbenchUrl('/channels/ws_default_ch1', 'independent')).toBe(false)
    expect(shouldKeepWorkbenchUrl('/agents/agent-a', 'independent')).toBe(false)
    expect(shouldKeepWorkbenchUrl('/', 'independent')).toBe(false)
  })
})
