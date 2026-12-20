/** @vitest-environment jsdom */
import assert from 'node:assert/strict'
import { afterEach, beforeAll, describe, it, vi } from 'vitest'
import { cleanup, fireEvent, render, waitFor } from '@testing-library/react'
import { AtSymbolIcon, ChartBarIcon, LinkIcon } from '@heroicons/react/16/solid'
import type { FsDetailTab } from '@biu/type-file-system/ui'
import {
  RecordMentionsTable,
  RecordRelationsTable,
  resetBacklinksStore,
} from './backlinks-tables.tsx'
import { fsT } from './locales/index.ts'
import { memberChrome } from './member-chrome.tsx'
import { PageBacklinksBoard } from './page-backlinks-board.tsx'
import { PageBacklinksBoard as PageBacklinksBoardExport, pagesChrome } from './page-chrome.tsx'
import type { RecordBacklinksResult } from './db-client.ts'

beforeAll(() => {
  if (typeof window.matchMedia !== 'function') {
    Object.defineProperty(window, 'matchMedia', {
      writable: true,
      value: () => ({
        matches: false,
        media: '',
        onchange: null,
        addEventListener: () => undefined,
        removeEventListener: () => undefined,
        addListener: () => undefined,
        removeListener: () => undefined,
        dispatchEvent: () => false,
      }),
    })
  }
  if (typeof globalThis.ResizeObserver !== 'function') {
    class MockResizeObserver {
      observe() {}
      unobserve() {}
      disconnect() {}
    }
    Object.defineProperty(globalThis, 'ResizeObserver', {
      writable: true,
      value: MockResizeObserver,
    })
  }
  if (typeof globalThis.CSS?.escape !== 'function') {
    Object.defineProperty(globalThis, 'CSS', {
      writable: true,
      value: { ...(globalThis.CSS ?? {}), escape: (s: string) => s },
    })
  }
  Object.defineProperty(HTMLElement.prototype, 'clientWidth', { configurable: true, value: 1200 })
  Object.defineProperty(HTMLElement.prototype, 'clientHeight', { configurable: true, value: 600 })
})

afterEach(() => {
  cleanup()
  resetBacklinksStore()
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

function getDetailTabs(chrome: unknown): FsDetailTab[] {
  return ((chrome as { detailTabs?: FsDetailTab[] }).detailTabs ?? [])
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

describe('RecordMentionsTable & RecordRelationsTable', () => {
  it('RecordMentionsTable renders grouped mentions table with highlighted @chip and opens source record on click', async () => {
    const opened: Array<{ id: string; collection?: string }> = []
    const view = render(
      <RecordMentionsTable
        collectionPath="/pages/p-arch/mentions"
        title="架构方案"
        highlightId="page/p-arch"
        items={[
          {
            sourceCollection: '/pages',
            sourceCollectionLabel: '页面',
            sourceId: 'p-weekly',
            sourceTitle: '2026-W50 周报',
            sourceEmoji: '📝',
            updatedAt: 1796800000000,
            snippets: [
              { blockId: 'b1', text: '本周评审了 [@ id="page/p-arch" label="架构方案"] 的索引设计' },
              { blockId: 'b2', text: '补充了 [@ id="page/p-arch" label="架构方案"] 的容量评估' },
            ],
          },
          {
            sourceCollection: '/pages',
            sourceCollectionLabel: '页面',
            sourceId: 'p-plan',
            sourceTitle: '季度规划',
            updatedAt: 1796800100000,
            snippets: [{ blockId: 'b3', text: '对齐 [@ id="page/p-arch" label="架构方案"] 里程碑' }],
          },
        ]}
        openRecord={(id, collection) => opened.push({ id, collection })}
      />,
    )

    await waitFor(() => {
      assert.ok(view.container.querySelector('.fsdb-page.is-sheet[data-list-ready="1"]'))
      assert.equal(view.container.querySelector('.tasks-viewdd-name')?.textContent, '默认视图')
      const table = view.container.querySelector('.tasks-table')
      assert.ok(table)
      assert.ok(table.textContent?.includes('提及内容'))
      assert.ok(table.textContent?.includes('来源'))
      assert.ok(table.textContent?.includes('更新时间'))
      // Grouped by source page
      assert.ok(table.textContent?.includes('📝 2026-W50 周报'))
      assert.ok(table.textContent?.includes('季度规划'))
      // Highlighted target @mention chip
      const chip = table.querySelector('.fsdb-backlink-chip.is-target')
      assert.ok(chip)
      assert.equal(chip.textContent, '@架构方案')
    })

    const firstCell = view.container.querySelector('tbody tr[data-record-id] td[data-col-key="title"]')!
    assert.ok(firstCell)
    fireEvent.click(firstCell)
    assert.equal(opened.length, 1)
    assert.equal(opened[0]!.collection, '/pages')
    assert.ok(opened[0]!.id === 'p-weekly' || opened[0]!.id === 'p-plan')
  })

  it('RecordRelationsTable renders relations database table with emoji title, tag·field label, source, and opens source record on click', async () => {
    const opened: Array<{ id: string; collection?: string }> = []
    const view = render(
      <RecordRelationsTable
        collectionPath="/pages/p-arch/relations"
        title="架构方案"
        items={[
          {
            sourceCollection: '/pages',
            sourceCollectionLabel: '页面',
            sourceId: 'p-task-1',
            sourceTitle: '实现倒排索引',
            sourceEmoji: '🚀',
            fieldKey: 'dependsOn',
            fieldLabel: '依赖',
            tagId: 'tag-dev',
            tagLabel: '研发任务',
            updatedAt: 1796800200000,
          },
          {
            sourceCollection: '/pages',
            sourceCollectionLabel: '页面',
            sourceId: 'p-task-2',
            sourceTitle: '基准测试',
            fieldKey: 'parent',
            fieldLabel: '关联文档',
            updatedAt: 1796800000000,
          },
        ]}
        openRecord={(id, collection) => opened.push({ id, collection })}
      />,
    )

    await waitFor(() => {
      assert.ok(view.container.querySelector('.fsdb-page.is-sheet[data-list-ready="1"]'))
      assert.equal(view.container.querySelector('.tasks-viewdd-name')?.textContent, '默认视图')
      const table = view.container.querySelector('.tasks-table')
      assert.ok(table)
      assert.ok(table.textContent?.includes('页面'))
      assert.ok(table.textContent?.includes(fsT('backlinks.col.field')))
      assert.ok(table.textContent?.includes('来源'))
      assert.ok(table.textContent?.includes('更新时间'))
      assert.ok(table.textContent?.includes('🚀 实现倒排索引'))
      assert.ok(table.textContent?.includes('研发任务 · 依赖'))
      assert.ok(table.textContent?.includes('基准测试'))
      assert.ok(table.textContent?.includes('关联文档'))
    })

    const firstCell = view.container.querySelector('tbody tr[data-record-id] td[data-col-key="title"]')!
    assert.ok(firstCell)
    fireEvent.click(firstCell)
    assert.deepEqual(opened, [{ id: 'p-task-1', collection: '/pages' }])
  })
})

describe('pagesChrome.detailTabs', () => {
  it('migrates pagesChrome to detailTabs while keeping PageBacklinksBoard exported, and shares one fetch across badges and panels', async () => {
    assert.equal(typeof PageBacklinksBoardExport, 'function')
    assert.equal(pagesChrome.Board, undefined)

    const tabs = getDetailTabs(pagesChrome)
    assert.equal(tabs.length, 2)

    const [mentionsTab, relationsTab] = tabs
    assert.equal(mentionsTab!.id, 'mentions')
    assert.equal(
      typeof mentionsTab!.label === 'function' ? mentionsTab!.label({ id: 'p-shared' }) : mentionsTab!.label,
      '被提及',
    )
    assert.equal(mentionsTab!.Icon, AtSymbolIcon)
    assert.equal(mentionsTab!.kind, 'browser')
    assert.equal(typeof mentionsTab!.Badge, 'function')

    assert.equal(relationsTab!.id, 'relations')
    assert.equal(
      typeof relationsTab!.label === 'function' ? relationsTab!.label({ id: 'p-shared' }) : relationsTab!.label,
      '字段关联',
    )
    assert.equal(relationsTab!.Icon, LinkIcon)
    assert.equal(relationsTab!.kind, 'browser')
    assert.equal(typeof relationsTab!.Badge, 'function')

    mockBacklinksFetch({
      path: '/pages/p-shared',
      collection: '/pages',
      recordId: 'p-shared',
      mentions: [
        {
          sourceCollection: '/pages',
          sourceCollectionLabel: '页面',
          sourceId: 'p-note',
          sourceTitle: '架构评审记录',
          updatedAt: 1796800000000,
          snippets: [{ blockId: 'b1', text: '参考 [@ id="page/p-shared" label="共享页面"] 方案' }],
        },
      ],
      relations: [
        {
          sourceCollection: '/pages',
          sourceCollectionLabel: '页面',
          sourceId: 'p-rel',
          sourceTitle: '关联需求',
          fieldKey: 'spec',
          fieldLabel: '设计文档',
          updatedAt: 1796800000000,
        },
      ],
      counts: { mentions: 1, relations: 2, total: 3 },
    })

    const MentionsBadge = mentionsTab!.Badge!
    const RelationsBadge = relationsTab!.Badge!
    const MentionsPanel = mentionsTab!.Panel
    const RelationsPanel = relationsTab!.Panel
    const opened: Array<{ id: string; col?: string }> = []
    const record = { id: 'p-shared', title: '共享页面' }

    const view = render(
      <div>
        <MentionsBadge record={record} collectionPath="/pages" />
        <RelationsBadge record={record} collectionPath="/pages" />
        <MentionsPanel
          record={record}
          collectionPath="/pages"
          openRecord={(id, col) => opened.push({ id, col })}
          active
        />
        <RelationsPanel
          record={record}
          collectionPath="/pages"
          openRecord={(id, col) => opened.push({ id, col })}
          active
        />
      </div>,
    )

    await waitFor(() => {
      assert.equal(view.getByTestId('fsdb-page-mentions-count').textContent, '1')
      assert.equal(view.getByTestId('fsdb-page-relations-count').textContent, '2')
      const mentionsTable = view.getByTestId('fsdb-page-mentions-table')
      assert.ok(mentionsTable.textContent?.includes('架构评审记录'))
      assert.ok(mentionsTable.querySelector('.fsdb-backlink-chip.is-target')?.textContent === '@共享页面')
      const relationsTable = view.getByTestId('fsdb-page-relations-table')
      assert.ok(relationsTable.textContent?.includes('关联需求'))
      assert.ok(relationsTable.textContent?.includes('设计文档'))
    })

    // Shared per-path cache guarantees only a single network request across both badges and both panels
    assert.equal((globalThis.fetch as unknown as ReturnType<typeof vi.fn>).mock.calls.length, 1)

    const relCell = view
      .getByTestId('fsdb-page-relations-table')
      .querySelector('tbody tr[data-record-id] td[data-col-key="title"]')!
    fireEvent.click(relCell)
    assert.deepEqual(opened, [{ id: 'p-rel', col: '/pages' }])
  })
})

describe('memberChrome.detailTabs', () => {
  it('migrates memberChrome to activity detailTab while keeping EmptyMemberContent', async () => {
    assert.equal(memberChrome.Board, undefined)
    assert.equal(typeof memberChrome.Content, 'function')

    const EmptyContent = memberChrome.Content!
    const emptyView = render(
      <EmptyContent
        record={{ id: 'm-1' }}
        field="content"
        spec={{ type: 'file' }}
        value=""
      />,
    )
    assert.equal(emptyView.container.innerHTML, '')
    cleanup()

    const tabs = getDetailTabs(memberChrome)
    assert.equal(tabs.length, 1)
    const [activityTab] = tabs
    assert.equal(activityTab!.id, 'activity')
    assert.equal(
      typeof activityTab!.label === 'function' ? activityTab!.label({ id: 'm-1' }) : activityTab!.label,
      fsT('member.tabActivity'),
    )
    assert.equal(activityTab!.Icon, ChartBarIcon)
    assert.equal(activityTab!.kind, 'custom')

    globalThis.fetch = vi.fn(async () =>
      new Response(
        JSON.stringify({
          member: {
            id: 'm-1',
            name: 'alice',
            displayName: 'Alice',
            email: 'alice@example.com',
            role: 'admin',
            memberKind: 'member',
            status: 'active',
            joinedAt: 1796000000000,
            lastActiveAt: 1796800000000,
          },
          stats: {
            totalEvents: 3,
            activeDays: 2,
            currentStreak: 1,
            last30Days: 3,
            byCategory: { data: 3, access: 0, member: 0, session: 0, automation: 0 },
            byVia: { user: 3, agent: 0, mcp: 0 },
          },
          heatmap: [],
          recent: [],
          grants: { records: [], views: [] },
        }),
        { status: 200, headers: { 'content-type': 'application/json' } },
      ),
    ) as unknown as typeof fetch

    const ActivityPanel = activityTab!.Panel

    // Inactive tab panel does not mount lazy pane or fetch
    const inactiveView = render(<ActivityPanel record={{ id: 'm-1' }} active={false} />)
    assert.equal(inactiveView.container.innerHTML, '')
    assert.equal((globalThis.fetch as unknown as ReturnType<typeof vi.fn>).mock.calls.length, 0)
    cleanup()

    // Active tab panel renders lazy MemberActivityPane and fetches activity
    const activeView = render(<ActivityPanel record={{ id: 'm-1', title: 'Alice' }} active />)
    await waitFor(() => {
      assert.equal((globalThis.fetch as unknown as ReturnType<typeof vi.fn>).mock.calls.length, 1)
      assert.ok(activeView.getByTestId('fsdb-member-activity'))
    })
  })
})
