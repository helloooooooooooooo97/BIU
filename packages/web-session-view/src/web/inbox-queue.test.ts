import { afterEach, describe, expect, test, vi } from 'vitest'
import { Context } from 'cordis'
import { applyHostAgentState, clearAgentStatusesForTests } from '@biu/web-client/agent-status'
import { SessionViewService, resetSessionsListGet, type SessionViewState } from './index.ts'

function patchView(view: SessionViewService, patch: Partial<SessionViewState>) {
  ;(view as unknown as { replace(patch: Partial<SessionViewState>): void }).replace(patch)
}

function createView() {
  const ctx = new Context()
  const view = new SessionViewService(ctx)
  patchView(view, {
    agentId: 'sess-1',
    inbox: [],
    error: undefined,
  })
  applyHostAgentState({
    agentId: 'sess-1',
    revision: 1,
    state: 'working',
    engine: { kind: 'native' },
    updatedAt: 100,
  })
  return view
}

afterEach(() => {
  clearAgentStatusesForTests()
  resetSessionsListGet()
  vi.useRealTimers()
  vi.restoreAllMocks()
})

describe('inbox optimistic queue & 404 unknown inbox item recovery', () => {
  test('inject clears optimistic local item when server already claimed it (no ghost duplicate)', async () => {
    const view = createView()
    vi.spyOn(globalThis, 'fetch').mockResolvedValueOnce(
      new Response(JSON.stringify({ ok: true, inbox: [] }), { status: 200 }),
    )
    await view.send('排查一下bug', 'inject')
    expect(view.get().inbox).toEqual([])
    expect(view.get().error).toBeUndefined()
  })

  test('setInbox deduplicates local optimistic item even when server flips wake/inject kind', () => {
    const view = createView()
    patchView(view, {
      inbox: [{ id: 'local-abc', kind: 'wake', text: '排查一下bug' }],
    })
    view.setInbox([{ id: 'inb-1', kind: 'inject', text: '排查一下bug' }], 'sess-1')
    expect(view.get().inbox).toEqual([{ id: 'inb-1', kind: 'inject', text: '排查一下bug' }])
  })

  test('dropInboxItem removes local-* items locally without calling server', async () => {
    const view = createView()
    const spy = vi.spyOn(globalThis, 'fetch')
    patchView(view, {
      inbox: [{ id: 'local-1', kind: 'inject', text: 'ghost' }],
    })
    const ok = await view.dropInboxItem('local-1')
    expect(ok).toBe(true)
    expect(spy).not.toHaveBeenCalled()
    expect(view.get().inbox).toEqual([])
    expect(view.get().error).toBeUndefined()
  })

  test('dropInboxItem handles 404 unknown inbox item silently by resyncing inbox instead of showing error banner', async () => {
    const view = createView()
    patchView(view, {
      inbox: [
        { id: 'inb-stale', kind: 'inject', text: 'already claimed' },
        { id: 'inb-live', kind: 'wake', text: 'still queued' },
      ],
    })
    vi.spyOn(globalThis, 'fetch').mockResolvedValueOnce(
      new Response(
        JSON.stringify({
          error: 'unknown inbox item',
          agentId: 'sess-1',
          inbox: [{ id: 'inb-live', kind: 'wake', text: 'still queued' }],
        }),
        { status: 404 },
      ),
    )
    const ok = await view.dropInboxItem('inb-stale')
    expect(ok).toBe(false)
    expect(view.get().error).toBeUndefined()
    expect(view.get().inbox).toEqual([{ id: 'inb-live', kind: 'wake', text: 'still queued' }])
  })

  test('coalesces /w/default mount bursts (+7ms, +474ms, +1002ms) for empty sessions into 1 GET /api/agents/:id and 1 GET /api/agents/:id/inbox while refreshing on reconnect/mutations', async () => {
    vi.useFakeTimers()
    resetSessionsListGet()

    let detailHits = 0
    let inboxHits = 0
    let serverInbox: Array<{ id: string; kind: 'wake' | 'inject'; text: string }> = []

    const origFetch = globalThis.fetch
    globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input)
      const method = (init?.method ?? 'GET').toUpperCase()
      if (url.endsWith('/api/agents') && method === 'GET') {
        return new Response(
          JSON.stringify({
            sessions: [{ id: 'sess-empty', title: 'Default', eventCount: 0, updatedAt: 10 }],
          }),
          { status: 200, headers: { 'content-type': 'application/json' } },
        )
      }
      if (url.endsWith('/api/approvals')) {
        return new Response(JSON.stringify({ mode: 'auto', pending: [] }), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        })
      }
      if (url.includes('/api/agents/sess-empty?turns=')) {
        detailHits += 1
        return new Response(
          JSON.stringify({ id: 'sess-empty', events: [], hasMore: false, totalTurns: 0, busy: false }),
          { status: 200, headers: { 'content-type': 'application/json' } },
        )
      }
      if (url.endsWith('/api/agents/sess-empty/inbox') && method === 'GET') {
        inboxHits += 1
        return new Response(JSON.stringify({ agentId: 'sess-empty', inbox: serverInbox }), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        })
      }
      if (url.endsWith('/api/agents/sess-empty/inbox/drop') && method === 'POST') {
        serverInbox = []
        return new Response(JSON.stringify({ ok: true, agentId: 'sess-empty', inbox: [] }), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        })
      }
      return new Response(JSON.stringify({ ok: true }), { status: 200 })
    }) as typeof fetch

    try {
      const ctx = new Context()
      const view = new SessionViewService(ctx)

      // Wave 1 (+7ms): concurrent applyRoute('/w/default') + overlayOpen ensureSessionThread + activeModule ensureSessionThread
      await Promise.all([
        view.applyRoute({ kind: 'workbench', workbenchId: 'default' } as Parameters<SessionViewService['applyRoute']>[0]),
        view.ensureSessionThread(),
        view.ensureSessionThread(),
        view.refreshInbox('sess-empty'),
      ])
      await vi.advanceTimersByTimeAsync(20)

      expect(view.get().agentId).toBe('sess-empty')
      expect(detailHits).toBe(1)
      expect(inboxHits).toBe(1)

      // Wave 2 (+474ms, past 400ms turns hold window): plugin module version bump re-invoking applyRoute / ensureSessionThread
      await vi.advanceTimersByTimeAsync(470)
      await view.applyRoute({ kind: 'workbench', workbenchId: 'default' } as Parameters<SessionViewService['applyRoute']>[0])
      await view.ensureSessionThread()
      expect(detailHits).toBe(1)
      expect(inboxHits).toBe(1)

      // Wave 3 (+1002ms, past 800ms inbox hold window): navReady flip re-invoking applyRoute / ensureSessionThread
      await vi.advanceTimersByTimeAsync(530)
      await view.applyRoute({ kind: 'workbench', workbenchId: 'default' } as Parameters<SessionViewService['applyRoute']>[0])
      await view.ensureSessionThread()
      expect(detailHits).toBe(1)
      expect(inboxHits).toBe(1)

      // Live updates still work immediately on socket reconnect or inbox mutation!
      serverInbox = [{ id: 'inb-reconnect', kind: 'wake', text: 'queued while offline' }]
      view.onSocketReconnect()
      await vi.advanceTimersByTimeAsync(20)
      expect(detailHits).toBe(2)
      // Empty session unchanged tail fast-paths revalidate, and explicit refreshInbox after reconnect fetches fresh serverInbox
      await view.refreshInbox('sess-empty')
      expect(inboxHits).toBe(2)
      expect(view.get().inbox).toEqual([{ id: 'inb-reconnect', kind: 'wake', text: 'queued while offline' }])
    } finally {
      globalThis.fetch = origFetch
    }
  })
})
