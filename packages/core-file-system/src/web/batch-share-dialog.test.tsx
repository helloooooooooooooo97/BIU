/** @vitest-environment jsdom */
import assert from 'node:assert/strict'
import { afterEach, test, vi } from 'vitest'
import { cleanup, fireEvent, render, waitFor } from '@testing-library/react'
import { BatchShareDialog } from './batch-share-dialog.tsx'
import { resetWorkspaceClientCaches } from './workspace-client-store.ts'

afterEach(() => {
  cleanup()
  resetWorkspaceClientCaches()
  vi.restoreAllMocks()
  vi.unstubAllGlobals()
})

test('BatchShareDialog lists chat groups alongside member views and submits dynamic channel subjects', async () => {
  let appliedBody: Record<string, unknown> | null = null
  const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = new URL(typeof input === 'string' ? input : input.toString(), 'http://localhost')
    if (url.pathname === '/api/db/batch-permissions/preview') {
      return new Response(JSON.stringify({ totalCount: 2, manageableCount: 2, skippedCount: 0 }), { status: 200 })
    }
    if (url.pathname === '/api/db/member-views') {
      return new Response(
        JSON.stringify({
          views: [
            { id: 'mv-1', name: '正式成员', protection: 'locked', isLocked: true, memberCount: 5, grantCount: 1 },
          ],
          channels: [
            { id: 'ch-dev', name: '核心研发群', memberCount: 3, accessMode: 'private', grantCount: 0 },
          ],
        }),
        { status: 200 },
      )
    }
    if (url.pathname === '/api/db/list') {
      return new Response(
        JSON.stringify({
          items: [{ id: 'acc-bob', title: 'Bob', email: 'bob@example.com', membershipKind: 'member' }],
        }),
        { status: 200 },
      )
    }
    if (url.pathname === '/api/db/batch-permissions/apply') {
      appliedBody = JSON.parse(String(init?.body ?? '{}')) as Record<string, unknown>
      return new Response(JSON.stringify({ updatedCount: 2, skippedCount: 0 }), { status: 200 })
    }
    return new Response(JSON.stringify({}), { status: 200 })
  })
  vi.stubGlobal('fetch', fetchMock)

  const view = render(
    <BatchShareDialog
      open
      target={{ collectionPath: '/pages', recordIds: ['p-1', 'p-2'] }}
      onClose={() => {}}
    />,
  )

  const chBtn = await waitFor(() => view.getByTestId('fsdb-batch-channel-ch-dev'))
  assert.ok(chBtn.textContent?.includes('核心研发群'))
  assert.ok(chBtn.textContent?.includes('3 人'))
  fireEvent.click(chBtn)

  const submitBtn = view.getByTestId('fsdb-batch-share-submit')
  await waitFor(() => assert.equal((submitBtn as HTMLButtonElement).disabled, false))
  fireEvent.click(submitBtn)

  await waitFor(() => {
    assert.ok(appliedBody)
    assert.deepEqual(appliedBody?.subjects, [{ type: 'channel', id: 'ch-dev' }])
    assert.equal(appliedBody?.mode, 'grant')
  })
})
