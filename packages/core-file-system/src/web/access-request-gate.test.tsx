import assert from 'node:assert/strict'
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { afterEach, test, vi } from 'vitest'
import {
  AccessRequestGate,
  AccessUpgradeBar,
  accessRequestRoleOptions,
  isAccessRequestableCollection,
} from './access-request-gate.tsx'

afterEach(() => {
  cleanup()
  vi.restoreAllMocks()
  vi.unstubAllGlobals()
})

test('isAccessRequestableCollection allows permission-managed collections and excludes personal/system ones', () => {
  for (const path of ['/pages', '/agents', '/tags', '/plugins', '/skills', '/mcp']) {
    assert.equal(isAccessRequestableCollection(path), true)
  }
  for (const path of ['/notices', '/workspace-members', '/trash', '/views', '']) {
    assert.equal(isAccessRequestableCollection(path), false)
  }
})

test('accessRequestRoleOptions omits commenter for /agents and includes viewer/commenter/editor elsewhere', () => {
  assert.deepEqual(
    accessRequestRoleOptions('/agents').map((o) => o.value),
    ['viewer', 'editor'],
  )
  assert.deepEqual(
    accessRequestRoleOptions('/pages').map((o) => o.value),
    ['viewer', 'commenter', 'editor'],
  )
  assert.deepEqual(
    accessRequestRoleOptions('/plugins').map((o) => o.value),
    ['viewer', 'commenter', 'editor'],
  )
})

test('AccessRequestGate renders empty-permission prompt, submits role/note request, and supports cancel & retry', async () => {
  const createdBodies: Array<Record<string, unknown>> = []
  let cancelledId = ''
  let initialGetCount = 0
  vi.stubGlobal(
    'fetch',
    vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = new URL(String(input), 'http://test.local')
      if (url.pathname === '/api/account/access-requests' && (!init?.method || init.method === 'GET')) {
        initialGetCount += 1
        return new Response(JSON.stringify({ items: [] }), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        })
      }
      if (url.pathname === '/api/account/access-requests' && init?.method === 'POST') {
        const body = JSON.parse(String(init.body ?? '{}')) as Record<string, unknown>
        createdBodies.push(body)
        return new Response(
          JSON.stringify({
            request: {
              id: 'req-1',
              collection: body.collection,
              recordId: body.recordId,
              requestedRole: body.requestedRole,
              note: body.note,
              status: 'pending',
            },
          }),
          { status: 200, headers: { 'content-type': 'application/json' } },
        )
      }
      if (url.pathname === '/api/account/access-requests/req-1/cancel' && init?.method === 'POST') {
        cancelledId = 'req-1'
        return new Response(JSON.stringify({ request: { id: 'req-1', status: 'cancelled' } }), { status: 200 })
      }
      return new Response(JSON.stringify({}), { status: 200 })
    }),
  )

  let retried = 0
  let backed = 0
  render(
    <AccessRequestGate
      collection="/pages"
      recordId="p-secret"
      onRetry={() => {
        retried += 1
      }}
      onBack={() => {
        backed += 1
      }}
    />,
  )

  const gate = screen.getByTestId('fsdb-access-request-gate')
  assert.match(gate.textContent ?? '', /暂无访问权限或内容不存在/)
  await waitFor(() => assert.ok(initialGetCount >= 1))
  fireEvent.change(screen.getByTestId('fsdb-access-request-role'), { target: { value: 'commenter' } })
  fireEvent.change(screen.getByTestId('fsdb-access-request-note'), { target: { value: '需要评审文档' } })
  fireEvent.click(screen.getByTestId('fsdb-access-request-submit'))

  const pending = await screen.findByTestId('fsdb-access-request-pending')
  assert.match(pending.textContent ?? '', /已发送权限申请/)
  assert.match(pending.textContent ?? '', /需要评审文档/)
  assert.deepEqual(createdBodies, [
    { collection: '/pages', recordId: 'p-secret', requestedRole: 'commenter', note: '需要评审文档' },
  ])

  fireEvent.click(screen.getByTestId('fsdb-access-request-retry'))
  assert.equal(retried, 1)

  fireEvent.click(screen.getByTestId('fsdb-access-request-cancel'))
  await waitFor(() => {
    assert.equal(cancelledId, 'req-1')
    assert.ok(screen.getByTestId('fsdb-access-request-submit'))
  })

  fireEvent.click(screen.getByRole('button', { name: '返回列表' }))
  assert.equal(backed, 1)
})

test('AccessUpgradeBar lets viewer expand note input, request editor role, and withdraw pending request', async () => {
  const createdBodies: Array<Record<string, unknown>> = []
  let cancelled = false
  let initialGetCount = 0
  vi.stubGlobal(
    'fetch',
    vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = new URL(String(input), 'http://test.local')
      if (url.pathname === '/api/account/access-requests' && (!init?.method || init.method === 'GET')) {
        initialGetCount += 1
        return new Response(JSON.stringify({ items: [] }), { status: 200 })
      }
      if (url.pathname === '/api/account/access-requests' && init?.method === 'POST') {
        const body = JSON.parse(String(init.body ?? '{}')) as Record<string, unknown>
        createdBodies.push(body)
        return new Response(
          JSON.stringify({
            request: {
              id: 'req-up-1',
              collection: body.collection,
              recordId: body.recordId,
              requestedRole: 'editor',
              note: body.note,
              status: 'pending',
            },
          }),
          { status: 200 },
        )
      }
      if (url.pathname === '/api/account/access-requests/req-up-1/cancel' && init?.method === 'POST') {
        cancelled = true
        return new Response(JSON.stringify({ request: { id: 'req-up-1', status: 'cancelled' } }), { status: 200 })
      }
      return new Response(JSON.stringify({}), { status: 200 })
    }),
  )

  render(<AccessUpgradeBar collection="/pages" recordId="p-ro" />)

  const bar = screen.getByTestId('fsdb-access-upgrade-bar')
  assert.match(bar.textContent ?? '', /当前为只读权限/)
  await waitFor(() => assert.ok(initialGetCount >= 1))
  fireEvent.click(screen.getByTestId('fsdb-access-upgrade-trigger'))
  fireEvent.click(screen.getByTestId('fsdb-access-upgrade-submit'))

  const cancelBtn = await screen.findByTestId('fsdb-access-upgrade-cancel')
  assert.equal(createdBodies.length, 1)
  assert.equal(createdBodies[0]?.requestedRole, 'editor')

  fireEvent.click(cancelBtn)
  await waitFor(() => {
    assert.equal(cancelled, true)
    assert.ok(screen.getByTestId('fsdb-access-upgrade-trigger'))
  })
})
