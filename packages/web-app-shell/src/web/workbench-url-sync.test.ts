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

describe('workbench-url-sync chat-primary URL routing state machine', () => {
  it('never hijacks /agents/:id, /channels/:id, or / when operating workbench in independent or follow mode', () => {
    const prevKey = buildWorkbenchSyncKey({
      inspectorMode: 'independent',
      activeWorkbenchId: 'default',
      agentId: 'agent-a',
      tab: 'catalog',
      content: { collection: WORKBENCH_HOME_COLLECTION },
    })

    // Switching tabs, opening pages/records, opening directory, switching workbenches on /agents/:id
    for (const inspectorMode of ['independent', 'follow'] as const) {
      for (const locationPathname of ['/', '/agents/agent-a', '/agents/agent-b', '/channels/ch-1']) {
        for (const open of [true, false]) {
          const action = resolveWorkbenchToUrlAction({
            open,
            hydrating: false,
            urlHydrating: false,
            locationPathname,
            locationSearch: locationPathname.startsWith('/agents/') ? '?view=trajectory' : '',
            primaryChatPathname: locationPathname === '/' ? '/agents/agent-a' : locationPathname,
            inspectorMode,
            activeWorkbenchId: 'wb-custom',
            agentId: 'agent-a',
            tab: 'database:/pages::1',
            content: { collection: '/pages', viewId: 'all', recordId: 'p-1' },
            lastWorkbenchKey: prevKey,
          })
          expect(action.kind).toBe('noop')
        }
      }
    }
  })

  it('never hijacks auth (/login, /register, /signup) or share (/share/...) routes', () => {
    for (const pathname of ['/login', '/register', '/signup', '/share/tok-1', '/share/tok-1/r/p1']) {
      expect(
        resolveUrlToWorkbenchIntent({
          pathname,
          lastSyncedUrl: null,
          didInit: false,
          inspectorMode: 'independent',
          activeWorkbenchId: 'default',
          knownWorkbenchIds: ['default'],
          currentAgentId: 'agent-a',
          activeTabId: 'catalog',
        }),
      ).toEqual({ kind: 'noop' })

      const action = resolveWorkbenchToUrlAction({
        open: true,
        hydrating: false,
        urlHydrating: false,
        locationPathname: pathname,
        primaryChatPathname: '/agents/agent-a',
        inspectorMode: 'independent',
        activeWorkbenchId: 'default',
        agentId: 'agent-a',
        tab: 'database:/pages',
        content: { collection: '/pages', recordId: 'p-1' },
        lastWorkbenchKey: '',
      })
      expect(action.kind).toBe('noop')
    }
  })

  it('never resets active workbench tab when navigating between agents or back to same session root', () => {
    const switchAgent = resolveUrlToWorkbenchIntent({
      pathname: '/agents/agent-b',
      lastSyncedUrl: '/agents/agent-a',
      didInit: true,
      inspectorMode: 'follow',
      activeWorkbenchId: 'default',
      knownWorkbenchIds: ['default'],
      currentAgentId: 'agent-a',
      activeTabId: 'database:/pages',
    })
    expect(switchAgent).toEqual({ kind: 'noop', syncedPath: '/agents/agent-b' })

    const sameAgentAfterNormalize = resolveUrlToWorkbenchIntent({
      pathname: '/agents/agent-a',
      lastSyncedUrl: '/agents/agent-a/w/pages',
      didInit: true,
      inspectorMode: 'follow',
      activeWorkbenchId: 'default',
      knownWorkbenchIds: ['default'],
      currentAgentId: 'agent-a',
      activeTabId: 'database:/pages',
    })
    expect(sameAgentAfterNormalize).toEqual({ kind: 'noop', syncedPath: '/agents/agent-a' })
  })

  it('hydrates legacy /w/:wbId/... deep links (falling back unknown wbId to default) and normalizes URL to primary chat pathname without loops', () => {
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
      openWorkbench: true,
    })

    // While pending content is still waiting for persistence hydration, do not normalize yet
    const waiting = resolveWorkbenchToUrlAction({
      open: true,
      hydrating: false,
      urlHydrating: false,
      hasPendingUrlContent: true,
      locationPathname: '/w/missing-wb/pages/record/r-1',
      primaryChatPathname: '/agents/agent-a',
      inspectorMode: 'independent',
      activeWorkbenchId: 'default',
      agentId: 'agent-a',
      tab: 'catalog',
      lastWorkbenchKey: '',
    })
    expect(waiting.kind).toBe('noop')

    // Once consumed, smoothly normalizes via replace: true to /agents/agent-a
    const nav = resolveWorkbenchToUrlAction({
      open: true,
      hydrating: false,
      urlHydrating: false,
      hasPendingUrlContent: false,
      locationPathname: '/w/missing-wb/pages/record/r-1',
      primaryChatPathname: '/agents/agent-a',
      inspectorMode: 'independent',
      activeWorkbenchId: 'default',
      agentId: 'agent-a',
      tab: 'database:/pages',
      content: { collection: '/pages', recordId: 'r-1' },
      lastWorkbenchKey: '',
    })
    expect(nav.kind).toBe('navigate')
    if (nav.kind === 'navigate') {
      expect(nav.url).toBe('/agents/agent-a')
      expect(nav.replace).toBe(true)
    }

    // Re-evaluating with normalized primary URL produces noop
    const steady = resolveWorkbenchToUrlAction({
      open: true,
      hydrating: false,
      urlHydrating: false,
      locationPathname: '/agents/agent-a',
      primaryChatPathname: '/agents/agent-a',
      inspectorMode: 'independent',
      activeWorkbenchId: 'default',
      agentId: 'agent-a',
      tab: 'database:/pages',
      content: { collection: '/pages', recordId: 'r-1' },
      lastWorkbenchKey: nav.kind === 'navigate' ? nav.nextWorkbenchKey : '',
    })
    expect(steady.kind).toBe('noop')
  })

  it('normalizes legacy /agents/:id/w/... deep links back to /agents/:id while preserving ?view=trajectory', () => {
    const intent = resolveUrlToWorkbenchIntent({
      pathname: '/agents/agent-a/w/pages/view/all/record/r-7',
      lastSyncedUrl: null,
      didInit: false,
      inspectorMode: 'follow',
      activeWorkbenchId: 'default',
      knownWorkbenchIds: ['default'],
      currentAgentId: 'agent-a',
      activeTabId: 'catalog',
    })
    expect(intent).toEqual({
      kind: 'open-content',
      content: { collection: '/pages', viewId: 'all', recordId: 'r-7' },
      suppressUrlSync: true,
      syncedPath: '/agents/agent-a/w/pages/view/all/record/r-7',
      openWorkbench: true,
    })

    const action = resolveWorkbenchToUrlAction({
      open: true,
      hydrating: false,
      urlHydrating: false,
      locationPathname: '/agents/agent-a/w/pages',
      locationSearch: '?view=trajectory',
      inspectorMode: 'follow',
      activeWorkbenchId: 'default',
      agentId: 'agent-a',
      tab: 'database:/pages',
      content: { collection: '/pages' },
      lastWorkbenchKey: 'follow|default|agent-a|catalog|/home||',
    })
    expect(action.kind).toBe('navigate')
    if (action.kind === 'navigate') {
      expect(action.url).toBe('/agents/agent-a?view=trajectory')
      expect(action.replace).toBe(true)
    }
  })

  it('opens direct short collection links (/pages/<id>, /comments/<id>, /automations/<id>, /database/..., custom collections) and normalizes to active chat/channel', () => {
    expect(
      resolveUrlToWorkbenchIntent({
        pathname: '/pages/doc-123',
        lastSyncedUrl: null,
        didInit: false,
        inspectorMode: 'independent',
        activeWorkbenchId: 'default',
        knownWorkbenchIds: ['default'],
        currentAgentId: 'agent-a',
        activeTabId: 'catalog',
      }),
    ).toEqual({
      kind: 'open-content',
      content: { collection: '/pages', recordId: 'doc-123' },
      suppressUrlSync: true,
      syncedPath: '/pages/doc-123',
      openWorkbench: true,
    })

    expect(
      resolveUrlToWorkbenchIntent({
        pathname: '/comments/cmt-42',
        lastSyncedUrl: null,
        didInit: false,
        inspectorMode: 'follow',
        activeWorkbenchId: 'default',
        knownWorkbenchIds: ['default'],
        currentAgentId: 'agent-a',
        activeTabId: 'catalog',
      }),
    ).toEqual({
      kind: 'open-content',
      content: { collection: '/comments', recordId: 'cmt-42' },
      suppressUrlSync: true,
      syncedPath: '/comments/cmt-42',
      openWorkbench: true,
    })

    expect(
      resolveUrlToWorkbenchIntent({
        pathname: '/automations/auto-9',
        lastSyncedUrl: null,
        didInit: false,
        inspectorMode: 'follow',
        activeWorkbenchId: 'default',
        knownWorkbenchIds: ['default'],
        currentAgentId: 'agent-a',
        activeTabId: 'catalog',
      }),
    ).toEqual({
      kind: 'open-content',
      content: { collection: '/automations', recordId: 'auto-9' },
      suppressUrlSync: true,
      syncedPath: '/automations/auto-9',
      openWorkbench: true,
    })

    expect(
      resolveUrlToWorkbenchIntent({
        pathname: '/database/pages/view/board/record/p-9',
        lastSyncedUrl: null,
        didInit: false,
        inspectorMode: 'independent',
        activeWorkbenchId: 'default',
        knownWorkbenchIds: ['default'],
        currentAgentId: 'agent-a',
        activeTabId: 'catalog',
      }),
    ).toEqual({
      kind: 'open-content',
      content: { collection: '/pages', viewId: 'board', recordId: 'p-9' },
      suppressUrlSync: true,
      syncedPath: '/database/pages/view/board/record/p-9',
      openWorkbench: true,
    })

    // Custom dynamic collection is matched when knownCollections contains it, ignored otherwise
    expect(
      resolveUrlToWorkbenchIntent({
        pathname: '/roadmap/item-1',
        lastSyncedUrl: null,
        didInit: false,
        inspectorMode: 'independent',
        activeWorkbenchId: 'default',
        knownWorkbenchIds: ['default'],
        knownCollections: [],
        currentAgentId: 'agent-a',
        activeTabId: 'catalog',
      }),
    ).toEqual({ kind: 'noop' })

    expect(
      resolveUrlToWorkbenchIntent({
        pathname: '/roadmap/item-1',
        lastSyncedUrl: null,
        didInit: false,
        inspectorMode: 'independent',
        activeWorkbenchId: 'default',
        knownWorkbenchIds: ['default'],
        knownCollections: ['/roadmap'],
        currentAgentId: 'agent-a',
        activeTabId: 'catalog',
      }),
    ).toEqual({
      kind: 'open-content',
      content: { collection: '/roadmap', recordId: 'item-1' },
      suppressUrlSync: true,
      syncedPath: '/roadmap/item-1',
      openWorkbench: true,
    })

    // Normalizes back to active channel if user was in a channel
    const backToChannel = resolveWorkbenchToUrlAction({
      open: true,
      hydrating: false,
      urlHydrating: false,
      locationPathname: '/pages/doc-123',
      primaryChatPathname: '/channels/ch-9',
      inspectorMode: 'independent',
      activeWorkbenchId: 'default',
      agentId: 'agent-a',
      tab: 'database:/pages::1',
      content: { collection: '/pages', recordId: 'doc-123' },
      lastWorkbenchKey: '',
    })
    expect(backToChannel.kind).toBe('navigate')
    if (backToChannel.kind === 'navigate') {
      expect(backToChannel.url).toBe('/channels/ch-9')
      expect(backToChannel.replace).toBe(true)
    }
  })

  it('gives 首页 (/home) and 数据目录 (/directory) distinct legacy deep-link intents without mutating primary URL', () => {
    expect(resolveWorkbenchTabContent('catalog', undefined, 'catalog', 'directory')).toEqual({
      collection: WORKBENCH_HOME_COLLECTION,
    })
    expect(resolveWorkbenchTabContent('catalog::2', undefined, 'catalog', 'directory')).toEqual({
      collection: WORKBENCH_HOME_COLLECTION,
    })
    expect(resolveWorkbenchTabContent('directory::1', undefined, 'catalog', 'directory')).toEqual({
      collection: WORKBENCH_DIRECTORY_COLLECTION,
    })

    // Switching to directory tab on /agents/agent-a never hijacks URL to /w/default/directory
    const stayOnAgent = resolveWorkbenchToUrlAction({
      open: true,
      hydrating: false,
      urlHydrating: false,
      locationPathname: '/agents/agent-a',
      inspectorMode: 'independent',
      activeWorkbenchId: 'default',
      agentId: 'agent-a',
      tab: 'directory::1',
      content: { collection: WORKBENCH_DIRECTORY_COLLECTION },
      lastWorkbenchKey: 'independent|default|agent-a|catalog|/home||',
    })
    expect(stayOnAgent.kind).toBe('noop')

    // Legacy /w/default/directory and /w/default/home deep links still resolve to directory/catalog and open workbench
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
      openWorkbench: true,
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
      openWorkbench: true,
    })

    // Already active on directory tab: refreshing /w/default/directory or /agents/:id/w/directory is noop but still opens workbench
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
      openWorkbench: true,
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
      openWorkbench: true,
    })
  })

  it('never traps agent or channel navigation via shouldKeepWorkbenchUrl regardless of mode or pathname', () => {
    expect(shouldKeepWorkbenchUrl('/w/default/home', 'independent')).toBe(false)
    expect(shouldKeepWorkbenchUrl('/w/default/pages/record/r-1', 'independent')).toBe(false)
    expect(shouldKeepWorkbenchUrl('/w/default/home', 'follow')).toBe(false)
    expect(shouldKeepWorkbenchUrl('/channels/ws_default_ch1', 'independent')).toBe(false)
    expect(shouldKeepWorkbenchUrl('/agents/agent-a', 'independent')).toBe(false)
    expect(shouldKeepWorkbenchUrl('/', 'independent')).toBe(false)
  })
})
