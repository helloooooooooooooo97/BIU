/** @vitest-environment jsdom */
import assert from 'node:assert/strict'
import { afterEach, test, vi } from 'vitest'
import { cleanup, fireEvent, render, waitFor } from '@testing-library/react'
import { writeWorkspaceProfile } from '@biu/biu-ui/workspace-profile'
import { RecordViewersRail } from './record-viewers-rail.tsx'

afterEach(() => {
  cleanup()
  window.localStorage.removeItem('biu.account.token')
  writeWorkspaceProfile({ name: '', avatar: '', accountId: '', hydrated: false })
  vi.unstubAllGlobals()
})

test('RecordViewersRail pulses presence for active record, portals into .fsdb-right, and expands viewer list on hover', async () => {
  window.localStorage.setItem('biu.account.token', 'tok-live')
  writeWorkspaceProfile({ name: '97', avatar: '', accountId: 'acc-97', hydrated: true })

  const now = Date.now()
  const bodies: Array<Record<string, unknown>> = []
  const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input)
    if (url.includes('/api/account/presence')) {
      const parsed = JSON.parse(String(init?.body ?? '{}')) as Record<string, unknown>
      bodies.push(parsed)
      return new Response(
        JSON.stringify({
          presence: [
            { accountId: 'acc-97', name: '97', avatar: '', collection: '/pages', recordId: 'pg-1', seenAt: now },
            { accountId: 'acc-lulu', name: 'lulu', avatar: '', collection: '/pages', recordId: 'pg-1', seenAt: now - 1000 },
            { accountId: 'acc-other', name: 'Bob', avatar: '', collection: '/pages', recordId: 'pg-other', seenAt: now },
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

  // 已通过 portal 挂载到 .fsdb-right，且仅展示当前页面正在观看的 2 位成员（过滤掉 pg-other）
  assert.equal(view.getByTestId('record-viewers-rail').parentElement, view.getByTestId('portal-host'))
  assert.ok(view.getByTestId('record-viewer-avatar-acc-97'))
  assert.ok(view.getByTestId('record-viewer-avatar-acc-lulu'))
  assert.equal(view.queryByTestId('record-viewer-avatar-acc-other'), null)
  assert.equal(bodies[0]?.collection, '/pages')
  assert.equal(bodies[0]?.recordId, 'pg-1')

  // 悬停展开「正在观看」名单
  fireEvent.mouseEnter(view.getByTestId('record-viewers-rail'))
  await waitFor(() => {
    const panel = view.getByTestId('record-viewers-panel')
    assert.ok(panel.textContent?.includes('正在观看'))
    assert.ok(panel.textContent?.includes('2 人'))
    assert.ok(view.getByTestId('record-viewer-item-acc-97').textContent?.includes('你'))
    assert.ok(view.getByTestId('record-viewer-item-acc-lulu').textContent?.includes('lulu'))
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
