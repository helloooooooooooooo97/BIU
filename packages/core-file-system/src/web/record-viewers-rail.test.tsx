/** @vitest-environment jsdom */
import assert from 'node:assert/strict'
import { afterEach, test, vi } from 'vitest'
import { act, cleanup, fireEvent, render, waitFor } from '@testing-library/react'
import { writeWorkspaceProfile } from '@biu/web-client/workspace-profile'
import { RecordViewersRail, resetRecordViewersWorkspaceCache } from './record-viewers-rail.tsx'

afterEach(() => {
  cleanup()
  resetRecordViewersWorkspaceCache()
  window.localStorage.removeItem('biu.account.token')
  window.localStorage.removeItem('biu.workspaceId')
  window.sessionStorage.removeItem('biu.workspaceId')
  writeWorkspaceProfile({ name: '', avatar: '', accountId: '', hydrated: false })
  vi.unstubAllGlobals()
})

test('RecordViewersRail resolves workspaceId, pulses presence for active record, portals into .fsdb-right, and expands viewer list on hover', async () => {
  window.localStorage.setItem('biu.account.token', 'tok-live')
  writeWorkspaceProfile({ name: '97', avatar: '', accountId: 'acc-97', hydrated: true })

  const now = Date.now()
  const bodies: Array<Record<string, unknown>> = []
  const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input)
    if (url.includes('/api/account/active')) {
      return new Response(JSON.stringify({ workspaceId: 'ws-team-1' }), { status: 200 })
    }
    if (url.includes('/api/account/presence')) {
      const parsed = JSON.parse(String(init?.body ?? '{}')) as Record<string, unknown>
      bodies.push(parsed)
      return new Response(
        JSON.stringify({
          presence: [
            { accountId: 'acc-97', name: '97', avatar: '', collection: '/pages', recordId: 'pg-1', role: 'owner', seenAt: now },
            { accountId: 'acc-lulu', name: 'lulu', avatar: '', collection: '/pages', recordId: 'pg-1', role: 'editor', seenAt: now - 1000 },
            { accountId: 'acc-other', name: 'Bob', avatar: '', collection: '/pages', recordId: 'pg-other', role: 'viewer', seenAt: now },
          ],
        }),
        { status: 200 },
      )
    }
    return new Response(JSON.stringify({}), { status: 404 })
  })
  vi.stubGlobal('fetch', fetchMock)

  const view = render(
    <div className="fsdb-right" data-testid="portal-host">
      <div className="fsdb-right-body">
        <div className="fsdb-detail-stage">
          <div className="fsdb-detail-main" />
          <RecordViewersRail collectionPath="/pages" recordId="pg-1" />
        </div>
      </div>
    </div>,
  )

  await waitFor(() => {
    assert.ok(view.getByTestId('record-viewers-rail'))
    assert.ok(view.getByTestId('record-viewers-capsule'))
  })

  // 已通过 portal 挂载到 .fsdb-right，传递了 workspaceId，且仅展示当前页面正在观看的 2 位成员（过滤掉 pg-other）
  assert.equal(view.getByTestId('record-viewers-rail').parentElement, view.getByTestId('portal-host'))
  assert.equal(view.getByTestId('record-viewers-capsule').classList.contains('is-single'), false)
  assert.ok(view.getByTestId('record-viewer-avatar-acc-97'))
  assert.ok(view.getByTestId('record-viewer-avatar-acc-lulu'))
  assert.equal(view.getByTestId('record-viewer-avatar-acc-97').getAttribute('data-role'), 'owner')
  assert.equal(view.getByTestId('record-viewer-avatar-acc-lulu').getAttribute('data-role'), 'edit')
  // 不再渲染冗余右下角绿点
  assert.equal(view.container.querySelectorAll('.fsdb-viewers-dot').length, 0)
  assert.equal(view.queryByTestId('record-viewer-avatar-acc-other'), null)
  assert.equal(bodies[0]?.workspaceId, 'ws-team-1')
  assert.equal(bodies[0]?.collection, '/pages')
  assert.equal(bodies[0]?.recordId, 'pg-1')

  // 悬停展开「正在观看」名单，展示每个人的权限标签且无冗余绿点
  fireEvent.mouseEnter(view.getByTestId('record-viewers-rail'))
  await waitFor(() => {
    const panel = view.getByTestId('record-viewers-panel')
    assert.ok(panel.textContent?.includes('正在观看'))
    assert.ok(panel.textContent?.includes('2 人'))
    assert.ok(view.getByTestId('record-viewer-item-acc-97').textContent?.includes('你'))
    assert.ok(view.getByTestId('record-viewer-role-acc-97').textContent?.includes('创建者'))
    assert.ok(view.getByTestId('record-viewer-item-acc-lulu').textContent?.includes('lulu'))
    assert.ok(view.getByTestId('record-viewer-role-acc-lulu').textContent?.includes('编辑'))
    assert.equal(panel.querySelectorAll('.fsdb-viewers-dot').length, 0)
    const panelSlot = view.getByTestId('record-viewer-item-acc-97').querySelector('.fsdb-viewers-avatar-slot') as HTMLElement | null
    const panelGraphic = panelSlot?.querySelector('svg, img')
    assert.equal(panelSlot?.style.width, '24px')
    assert.equal(panelGraphic?.getAttribute('width'), '24')
  })
})

test('inactive inspector tab does not pulse presence or clobber active tab until activated', async () => {
  window.localStorage.setItem('biu.account.token', 'tok-live')
  window.sessionStorage.setItem('biu.workspaceId', 'ws-team-2')
  writeWorkspaceProfile({ name: '97', avatar: '', accountId: 'acc-97', hydrated: true })

  const pulsedIds: string[] = []
  const now = Date.now()
  const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input)
    if (url.includes('/api/account/presence')) {
      const parsed = JSON.parse(String(init?.body ?? '{}')) as { recordId?: string }
      if (parsed.recordId) pulsedIds.push(parsed.recordId)
      return new Response(
        JSON.stringify({
          presence: [
            { accountId: 'acc-97', name: '97', avatar: '', collection: '/pages', recordId: parsed.recordId, seenAt: now },
          ],
        }),
        { status: 200 },
      )
    }
    return new Response(JSON.stringify({}), { status: 404 })
  })
  vi.stubGlobal('fetch', fetchMock)

  const view = render(
    <div>
      <div className="inspector-stage-pane" aria-hidden="true" data-testid="hidden-tab">
        <div className="fsdb-right">
          <div className="fsdb-detail-stage">
            <div className="fsdb-detail-main" />
            <RecordViewersRail collectionPath="/pages" recordId="pg-hidden" />
          </div>
        </div>
      </div>
      <div className="inspector-stage-pane is-active" data-testid="active-tab">
        <div className="fsdb-right">
          <div className="fsdb-detail-stage">
            <div className="fsdb-detail-main" />
            <RecordViewersRail collectionPath="/pages" recordId="pg-active" />
          </div>
        </div>
      </div>
    </div>,
  )

  await waitFor(() => {
    assert.ok(view.getByTestId('record-viewers-rail'))
  })
  assert.equal(view.getByTestId('record-viewers-capsule').classList.contains('is-single'), true)
  assert.deepEqual(pulsedIds, ['pg-active'])

  // 切换标签页后，新激活的 tab 才开始上报自身 recordId
  await act(async () => {
    view.getByTestId('active-tab').classList.remove('is-active')
    view.getByTestId('active-tab').setAttribute('aria-hidden', 'true')
    view.getByTestId('hidden-tab').classList.add('is-active')
    view.getByTestId('hidden-tab').removeAttribute('aria-hidden')
  })

  await waitFor(() => {
    assert.equal(pulsedIds.includes('pg-hidden'), true)
  })
})

test('RecordViewersRail stays hidden when localOnly or unauthenticated', () => {
  const fetchMock = vi.fn()
  vi.stubGlobal('fetch', fetchMock)

  const localView = render(
    <div className="fsdb-detail-stage">
      <div className="fsdb-detail-main" />
      <RecordViewersRail collectionPath="/pages" recordId="pg-1" localOnly />
    </div>,
  )
  assert.equal(localView.queryByTestId('record-viewers-rail'), null)
  assert.equal(fetchMock.mock.calls.length, 0)
  localView.unmount()

  const anonView = render(
    <div className="fsdb-detail-stage">
      <div className="fsdb-detail-main" />
      <RecordViewersRail collectionPath="/pages" recordId="pg-1" />
    </div>,
  )
  assert.equal(anonView.queryByTestId('record-viewers-rail'), null)
  assert.equal(fetchMock.mock.calls.length, 0)
})

test('RecordViewersRail waits when localOnly is null (hard refresh before workspace location resolves) and avoids 404 on device workspace', async () => {
  window.localStorage.setItem('biu.account.token', 'tok-live')
  window.sessionStorage.setItem('biu.workspaceId', 'ws-local')
  const fetchMock = vi.fn(async () => new Response(JSON.stringify({ error: 'local' }), { status: 404 }))
  vi.stubGlobal('fetch', fetchMock)

  const view = render(
    <div className="fsdb-detail-stage">
      <div className="fsdb-detail-main" />
      <RecordViewersRail collectionPath="/pages" recordId="pg-1" localOnly={null} />
    </div>,
  )
  assert.equal(fetchMock.mock.calls.length, 0)

  // Workspace profile resolves as device/local -> still zero presence POSTs
  view.rerender(
    <div className="fsdb-detail-stage">
      <div className="fsdb-detail-main" />
      <RecordViewersRail collectionPath="/pages" recordId="pg-1" localOnly={true} />
    </div>,
  )
  view.unmount()
  await new Promise((r) => setTimeout(r, 400))
  assert.equal(fetchMock.mock.calls.length, 0)
})

test('RecordViewersRail does not send leave-heartbeat POST after a 404 response', async () => {
  window.localStorage.setItem('biu.account.token', 'tok-live')
  window.sessionStorage.setItem('biu.workspaceId', 'ws-local')
  const presenceCalls: string[] = []
  const fetchMock = vi.fn(async (input: RequestInfo | URL) => {
    const url = String(input)
    if (url.includes('/api/account/presence')) presenceCalls.push(url)
    return new Response(JSON.stringify({ error: 'local workspace' }), { status: 404 })
  })
  vi.stubGlobal('fetch', fetchMock)

  const view = render(
    <div className="fsdb-detail-stage">
      <div className="fsdb-detail-main" />
      <RecordViewersRail collectionPath="/pages" recordId="pg-1" localOnly={false} />
    </div>,
  )
  await waitFor(() => {
    assert.equal(presenceCalls.length, 1)
  })
  view.unmount()
  await new Promise((r) => setTimeout(r, 420))
  assert.equal(presenceCalls.length, 1)
})

test('RecordViewersRail portals into workbench top-right header slot for both views and details, and suppresses embedded viewMode inside detail stage', async () => {
  window.localStorage.setItem('biu.account.token', 'tok-live')
  window.sessionStorage.setItem('biu.workspaceId', 'ws-team-header')
  writeWorkspaceProfile({ name: '97', avatar: '', accountId: 'acc-97', hydrated: true })

  const now = Date.now()
  const pulsedRecordIds: string[] = []
  const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input)
    if (url.includes('/api/account/presence')) {
      const body = JSON.parse(String(init?.body ?? '{}')) as { recordId?: string; collection?: string }
      if (body.recordId) pulsedRecordIds.push(body.recordId)
      return new Response(
        JSON.stringify({
          presence: [
            {
              accountId: 'acc-97',
              name: '97',
              avatar: '',
              collection: body.collection ?? '/pages',
              recordId: body.recordId ?? 'view:v-pr',
              seenAt: now,
            },
          ],
        }),
        { status: 200, headers: { 'content-type': 'application/json' } },
      )
    }
    return new Response(JSON.stringify({ workspaces: [] }), {
      status: 200,
      headers: { 'content-type': 'application/json' },
    })
  })
  vi.stubGlobal('fetch', fetchMock)

  const view = render(
    <section className="inspector-split-leaf">
      <div className="app-side-bar-head">
        <div className="inspector-pane-presence-slot" data-testid="header-presence-slot" />
      </div>
      <div className="inspector-stage-pane is-active">
        <div className="fsdb-page">
          <RecordViewersRail collectionPath="/pages" recordId="view:v-pr" localOnly={false} viewMode />
        </div>
      </div>
      <div className="inspector-stage-pane" aria-hidden="true">
        <div className="fsdb-detail-stage">
          <RecordViewersRail collectionPath="/pages" recordId="view:embedded-ignore" localOnly={false} viewMode />
        </div>
      </div>
    </section>,
  )

  await waitFor(() => {
    const rail = view.getByTestId('record-viewers-rail')
    assert.equal(rail.parentElement, view.getByTestId('header-presence-slot'))
    assert.equal(rail.getAttribute('data-placement'), 'header')
    assert.ok(view.getByTestId('record-viewers-capsule').classList.contains('is-header-stack'))
  })
  assert.deepEqual(pulsedRecordIds, ['view:v-pr'])

  // Hovering keeps header stack visible and opens floating dropdown panel below
  fireEvent.mouseEnter(view.getByTestId('record-viewers-rail'))
  await waitFor(() => {
    assert.ok(view.getByTestId('record-viewers-capsule'))
    assert.ok(view.getByTestId('record-viewers-panel').classList.contains('is-header-pop'))
  })
})

test('RecordViewersRail remembers non-collaborative workspace (400/403 or local:true) across record navigations without repeated requests', async () => {
  for (const scenario of [
    { status: 403, body: { error: 'local workspace' } },
    { status: 400, body: { error: 'missing collaborative workspace' } },
    { status: 200, body: { presence: [], local: true } },
  ]) {
    resetRecordViewersWorkspaceCache()
    window.localStorage.setItem('biu.account.token', 'tok-local')
    window.sessionStorage.setItem('biu.workspaceId', 'ws-device-only')
    const presenceCalls: string[] = []
    const fetchMock = vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input)
      if (url.includes('/api/account/presence')) presenceCalls.push(url)
      return new Response(JSON.stringify(scenario.body), {
        status: scenario.status,
        headers: { 'content-type': 'application/json' },
      })
    })
    vi.stubGlobal('fetch', fetchMock)

    const view = render(
      <div className="fsdb-detail-stage">
        <div className="fsdb-detail-main" />
        <RecordViewersRail collectionPath="/pages" recordId="pg-1" localOnly={false} />
      </div>,
    )
    await waitFor(() => {
      assert.equal(presenceCalls.length, 1)
    })

    // Navigating across multiple records in the same local/unsupported workspace sends ZERO extra POSTs
    view.rerender(
      <div className="fsdb-detail-stage">
        <div className="fsdb-detail-main" />
        <RecordViewersRail collectionPath="/pages" recordId="pg-2" localOnly={false} />
      </div>,
    )
    view.rerender(
      <div className="fsdb-detail-stage">
        <div className="fsdb-detail-main" />
        <RecordViewersRail collectionPath="/tasks" recordId="tk-9" localOnly={false} />
      </div>,
    )
    window.dispatchEvent(new CustomEvent('biu:workspace-profile'))
    view.unmount()
    await new Promise((r) => setTimeout(r, 400))
    assert.equal(presenceCalls.length, 1, `expected single probe for status=${scenario.status}`)
    cleanup()
  }
})
