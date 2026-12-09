/** @vitest-environment jsdom */
import assert from 'node:assert/strict'
import { afterEach, describe, it, vi } from 'vitest'
import { cleanup, fireEvent, render, waitFor } from '@testing-library/react'
import { PageBacklinksBoard } from './page-backlinks-board.tsx'
import type { RecordBacklinksResult } from './db-client.ts'

afterEach(() => {
  cleanup()
  vi.restoreAllMocks()
})

function mockBacklinksFetch(payload: RecordBacklinksResult) {
  globalThis.fetch = vi.fn(async () =>
    new Response(JSON.stringify(payload), {
      status: 200,
      headers: { 'content-type': 'application/json' },
    }),
  ) as unknown as typeof fetch
}

describe('PageBacklinksBoard', () => {
  it('renders nothing when a page has zero backlinks', async () => {
    mockBacklinksFetch({
      path: '/pages/p-empty',
      collection: '/pages',
      recordId: 'p-empty',
      mentions: [],
      relations: [],
      counts: { mentions: 0, relations: 0, total: 0 },
    })

    const view = render(<PageBacklinksBoard record={{ id: 'p-empty' }} />)
    await waitFor(() => {
      assert.equal((globalThis.fetch as unknown as ReturnType<typeof vi.fn>).mock.calls.length, 1)
    })
    assert.equal(view.queryByTestId('fsdb-page-backlinks'), null)
  })

  it('starts collapsed, expands on tab click, renders highlighted mention chips and relations, and opens source records', async () => {
    mockBacklinksFetch({
      path: '/pages/p-arch',
      collection: '/pages',
      recordId: 'p-arch',
      mentions: [
        {
          sourceCollection: '/pages',
          sourceCollectionLabel: '页面',
          sourceId: 'p-weekly',
          sourceTitle: '2026-W50 周报',
          updatedAt: 1796800000000,
          snippets: [
            {
              blockId: 'blk11111',
              text: '本周评审了 [@ id="page/p-arch" label="架构方案"] 的索引设计。',
            },
          ],
        },
      ],
      relations: [
        {
          sourceCollection: '/pages',
          sourceCollectionLabel: '页面',
          sourceId: 'p-task',
          sourceTitle: '实现倒排索引',
          fieldKey: 'dependsOn',
          fieldLabel: '依赖',
          updatedAt: 1796800000000,
        },
      ],
      counts: { mentions: 1, relations: 1, total: 2 },
    })

    const opened: Array<{ id: string; col?: string }> = []
    const view = render(
      <PageBacklinksBoard
        record={{ id: 'p-arch' }}
        openRecord={(recordId, collection) => opened.push({ id: recordId, col: collection })}
      />,
    )

    const board = await view.findByTestId('fsdb-page-backlinks')
    assert.equal(board.getAttribute('data-collapsed'), 'true')
    const mentionsTab = view.getByTestId('fsdb-page-tab-mentions')
    const relationsTab = view.getByTestId('fsdb-page-tab-relations')
    assert.ok(mentionsTab.textContent?.includes('被提及'))
    assert.ok(mentionsTab.textContent?.includes('1'))
    assert.ok(relationsTab.textContent?.includes('字段关联'))
    assert.ok(relationsTab.textContent?.includes('1'))
    assert.equal(view.queryByTestId('fsdb-page-panel-mentions'), null)

    // Clicking 被提及 expands and renders highlighted @chip
    fireEvent.click(mentionsTab)
    assert.equal(board.getAttribute('data-collapsed'), 'false')
    const mentionsPanel = view.getByTestId('fsdb-page-panel-mentions')
    const chip = mentionsPanel.querySelector('.fsdb-backlink-chip.is-target')
    assert.ok(chip)
    assert.equal(chip?.textContent, '@架构方案')

    // Clicking source card opens record
    fireEvent.click(view.getByText('2026-W50 周报'))
    assert.deepEqual(opened, [{ id: 'p-weekly', col: '/pages' }])

    // Switching to 字段关联 shows relation row and via badge
    fireEvent.click(relationsTab)
    const relPanel = view.getByTestId('fsdb-page-panel-relations')
    assert.ok(relPanel.textContent?.includes('实现倒排索引'))
    assert.ok(relPanel.textContent?.includes('通过「依赖」引用'))
    fireEvent.click(view.getByText('实现倒排索引'))
    assert.deepEqual(opened, [
      { id: 'p-weekly', col: '/pages' },
      { id: 'p-task', col: '/pages' },
    ])

    // Clicking active tab collapses again
    fireEvent.click(relationsTab)
    assert.equal(board.getAttribute('data-collapsed'), 'true')
    assert.equal(view.queryByTestId('fsdb-page-panel-relations'), null)
  })
})
