/** @vitest-environment jsdom */
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { afterEach, beforeAll, beforeEach, describe, it, vi } from 'vitest'
import { cleanup, fireEvent, render, waitFor } from '@testing-library/react'
import { REQUIRED_RECORD_FIELDS, type CollectionSchema, type CollectionSchemaPack } from '@biu/type-file-system'
import type { CollectionChrome } from '@biu/type-file-system/ui'
import { PAGES_COLLECTION_PATH, TAGS_COLLECTION_PATH } from './database-path.ts'
import { DETAIL_TAB_EVENT, TAG_DETAIL_TAB_EVENT, emitFsdbEvent, onFsdbEvent } from './fsdb-events.ts'
import { RecordDetail } from './record-detail.tsx'
import { TagFieldsSummary } from './schema-field.tsx'
import { loadTags, persistTags } from './tag-catalog.ts'
import { tagsChrome } from './tag-chrome.tsx'
import { TagCollectBoard } from './tag-collect.tsx'
import { TagFieldsTable } from './tag-fields-table.tsx'
import { TagMentionsTable } from './tag-mentions-table.tsx'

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

async function seedCatalog(tags: CollectionSchemaPack[]) {
  globalThis.fetch = vi.fn(
    async (_input: RequestInfo | URL, init?: RequestInit) => {
      const url = typeof _input === 'string' ? _input : _input instanceof URL ? _input.href : _input.url
      if (url.includes('/api/db/tags') && init?.method === 'POST' && typeof init.body === 'string') {
        const parsed = JSON.parse(init.body) as { tags?: CollectionSchemaPack[] }
        const incoming = parsed.tags ?? []
        const byId = new Map(loadTags().map((item) => [item.id, item]))
        for (const item of incoming) byId.set(item.id, item)
        return new Response(JSON.stringify({ ok: true, tags: [...byId.values()] }), { status: 200 })
      }
      return new Response(JSON.stringify({ ok: true, tags }), { status: 200 })
    },
  ) as typeof fetch
  await persistTags(tags)
}

beforeEach(() => {
  window.localStorage.clear()
})

afterEach(async () => {
  cleanup()
  window.localStorage.clear()
  await seedCatalog([])
  vi.restoreAllMocks()
})

describe('TagFieldsTable (CollectionBrowser reuse), TagFieldsSummary, and TagCollectBoard tabs', () => {
  it('RecordDetail renders /tags fields row as non-expandable summary chips without TagPackEditor', async () => {
    await seedCatalog([
      {
        id: 'tag-demo',
        label: '需求',
        fields: [
          { key: 'f1', label: '优先级', type: 'select', enum: ['P0', 'P1'], writable: true },
          { key: 'f2', label: '说明', type: 'string', writable: true },
        ],
      },
    ])

    const schema: CollectionSchema = {
      labelField: 'title',
      fields: {
        ...REQUIRED_RECORD_FIELDS,
        title: { type: 'string', label: '标签', writable: true },
        fields: { type: 'string', label: '属性', writable: true },
      },
    }

    const received: Array<{ tagId: string; tab: 'detail' | 'fields' | 'collect' | 'mentions'; fieldKey?: string }> = []
    const stop = onFsdbEvent(TAG_DETAIL_TAB_EVENT, (detail) => received.push(detail))

    const view = render(
      <RecordDetail
        selected={{ id: 'tag-demo', title: '需求', fields: '[]' }}
        schema={schema}
        draft={{ title: '需求' }}
        detailBody=""
        collectionPath={TAGS_COLLECTION_PATH}
        labelOf={(row) => String(row.title ?? row.id)}
        renderCell={() => null}
        setDraft={() => undefined}
        writeOne={() => undefined}
        writePatch={() => undefined}
      />,
    )

    const summary = view.getByTestId('fsdb-tag-fields-summary')
    assert.ok(summary.textContent?.includes('优先级'))
    assert.ok(summary.textContent?.includes('说明'))
    assert.equal(view.queryByTestId('fsdb-tag-fields'), null)

    const row = summary.closest('tr')
    assert.ok(row)
    assert.equal(row.classList.contains('is-tag-fold'), false)

    fireEvent.click(view.getByText('优先级'))
    assert.deepEqual(received, [{ tagId: 'tag-demo', tab: 'fields', fieldKey: 'f1' }])
    stop()
  })

  it('TagFieldsSummary renders empty button and emits jump event when tag has no live fields', async () => {
    await seedCatalog([{ id: 'tag-empty', label: '空标签', fields: [] }])
    const received: Array<{ tagId: string; tab: 'detail' | 'fields' | 'collect' | 'mentions'; fieldKey?: string }> = []
    const stop = onFsdbEvent(TAG_DETAIL_TAB_EVENT, (detail) => received.push(detail))

    const view = render(<TagFieldsSummary tagId="tag-empty" />)
    fireEvent.click(view.getByTestId('fsdb-tag-fields-summary'))
    assert.deepEqual(received, [{ tagId: 'tag-empty', tab: 'fields' }])
    stop()
  })

  it('TagFieldsTable reuses CollectionBrowser and supports creating, viewing/editing sandbox views, and archiving fields', async () => {
    await seedCatalog([
      {
        id: 'tag-1',
        label: '需求',
        fields: [
          {
            key: 'prio',
            label: '优先级',
            type: 'select',
            description: '紧急程度',
            enum: ['P0', 'P1'],
            writable: true,
          },
          {
            key: 'owner',
            label: '负责人',
            type: 'string',
            writable: true,
          },
          {
            key: 'legacy',
            label: '旧字段',
            type: 'number',
            deleted: true,
            writable: true,
          },
        ],
      },
    ])

    const view = render(<TagFieldsTable tagId="tag-1" tagTitle="需求" />)

    // Reuses CollectionBrowser (.fsdb-page.is-sheet) and renders standard table headers
    await waitFor(() => {
      assert.ok(view.container.querySelector('.fsdb-page.is-sheet[data-list-ready="1"]'))
      assert.equal(view.container.querySelector('.tasks-viewdd-name')?.textContent, '默认视图')
      const table = view.container.querySelector('.tasks-table')
      assert.ok(table)
      for (const heading of ['字段', '动作', '类型', '描述', '选项', '视图', 'Key']) {
        assert.ok(table.textContent?.includes(heading), `missing column header: ${heading}`)
      }
      // Default 'live' view shows active fields and filters out archived 'legacy'
      assert.ok(table.querySelector('tr[data-record-id="prio"]'))
      assert.ok(table.querySelector('tr[data-record-id="owner"]'))
      assert.equal(table.querySelector('tr[data-record-id="legacy"]'), null)
    })

    // 1. Add, rename, and delete a field sandbox view via the floating popover editor
    fireEvent.click(view.getByLabelText('为 优先级 添加视图'))
    await waitFor(() => {
      const updated = loadTags().find((t) => t.id === 'tag-1')?.fields.find((f) => f.key === 'prio')
      assert.equal(updated?.views?.length, 1)
    })
    const editorPop = await view.findByTestId('fsdb-tag-field-view-editor-prio')
    assert.equal(editorPop.getAttribute('role'), 'dialog')
    assert.ok(editorPop.classList.contains('fsdb-tag-ft-editor-pop'))
    const viewNameInput = view.getByLabelText('视图名称') as HTMLInputElement
    fireEvent.change(viewNameInput, { target: { value: '徽章视图' } })
    fireEvent.blur(viewNameInput)
    await waitFor(() => {
      const updated = loadTags().find((t) => t.id === 'tag-1')?.fields.find((f) => f.key === 'prio')
      assert.equal(updated?.views?.[0]?.name, '徽章视图')
    })
    fireEvent.click(view.getByLabelText('删除视图 徽章视图'))
    await waitFor(() => {
      const updated = loadTags().find((t) => t.id === 'tag-1')?.fields.find((f) => f.key === 'prio')
      assert.equal(updated?.views, undefined)
    })

    // 2. Create a new field via CollectionBrowser's native 新建 button
    fireEvent.click(view.getByRole('button', { name: '新建记录' }))
    await waitFor(() => {
      const live = (loadTags().find((t) => t.id === 'tag-1')?.fields ?? []).filter((f) => !f.deleted)
      assert.equal(live.length, 3)
      assert.ok(live.some((f) => f.label === '新属性'))
    })

    // 3. Archive a field via CollectionBrowser's native 归档 row action
    const prioRow = view.container.querySelector('tr[data-record-id="prio"]')!
    const archiveBtn = Array.from(prioRow.querySelectorAll('button')).find((b) =>
      b.textContent?.includes('归档'),
    )
    assert.ok(archiveBtn, 'expected native 归档 row action button')
    fireEvent.click(archiveBtn)
    await waitFor(() => {
      const archived = loadTags().find((t) => t.id === 'tag-1')?.fields.find((f) => f.key === 'prio')
      assert.equal(archived?.deleted, true)
    })
  })

  it('RecordDetail unified detailTabs switches top sections (详情, 属性, 已应用, 被提及) without collapse toggle and mounts directly below title', async () => {
    const css = readFileSync(resolve(process.cwd(), 'packages/core-file-system/src/web/fsdb.css'), 'utf8')
    assert.match(css, /\.fsdb-tag-collect\{[^}]*gap:0/)
    assert.match(css, /\.fsdb-tag-collect \.fsdb-page\.is-sheet \.fsdb-main\{[^}]*padding-top:10px/)
    assert.match(css, /\.fsdb-tag-collect \.fsdb-page\.is-sheet \.fsdb-main > \[data-fsdb-stick-mark\]\{[^}]*position:absolute!important/)
    assert.match(css, /\.fsdb-tag-collect \.fsdb-page\.is-sheet \.fsdb-main > \.tasks-toolbar\{[^}]*padding-top:0/)
    assert.match(css, /\.fsdb-detail-main > \.fsdb-tag-collect\.is-tabs-only \+ \[data-fsdb-stick-mark\]\{[^}]*margin:-10px 0 -1px!important/)
    assert.match(css, /\.fsdb-page \.fsdb-detail-main > \.fsdb-tag-collect\.is-tabs-only ~ \.tasks-toolbar:not\(\.is-stuck\)\{[^}]*padding-top:0/)
    assert.match(css, /\.fsdb-tag-collect \.fsdb-page\.is-sheet,\.fsdb-tag-collect \.fsdb-page\.is-sheet \.fsdb-right\{overflow:visible\}/)
    assert.match(css, /\.fsdb-page\.is-sheet \.fsdb-right-body\{scroll-timeline-name:none\}/)
    assert.match(css, /\.fsdb-tag-collect \.fsdb-page\.is-sheet \.fsdb-main > \.tasks-toolbar:not\(\.is-stuck\)::after,\.fsdb-page \.fsdb-detail-main > \.fsdb-tag-collect\.is-tabs-only ~ \.tasks-toolbar:not\(\.is-stuck\)::after\{top:-11px\}/)
    assert.match(css, /\.fsdb-tag-board-panel\.is-custom\{padding:10px 0 24px\}/)

    await seedCatalog([
      {
        id: 'tag-tab',
        label: '项目',
        fields: [{ key: 'stage', label: '阶段', type: 'select', enum: ['立项', '进行中'], writable: true }],
      },
    ])

    const schema: CollectionSchema = {
      labelField: 'title',
      fields: {
        ...REQUIRED_RECORD_FIELDS,
        title: { type: 'string', label: '标签', writable: true },
        fields: { type: 'string', label: '属性', writable: true },
      },
    }

    const view = render(
      <RecordDetail
        selected={{ id: 'tag-tab', title: '项目', fields: '[]', fieldCount: 1, stampCount: 5 }}
        schema={schema}
        draft={{ title: '项目' }}
        detailBody=""
        collectionPath={TAGS_COLLECTION_PATH}
        chrome={tagsChrome}
        labelOf={(row) => String(row.title ?? row.id)}
        renderCell={() => null}
        setDraft={() => undefined}
        writeOne={() => undefined}
        writePatch={() => undefined}
      />,
    )

    const detailTab = view.getByTestId('fsdb-detail-tab-detail')
    const fieldsTab = view.getByTestId('fsdb-detail-tab-fields')
    const collectTab = view.getByTestId('fsdb-detail-tab-collect')
    const mentionsTab = view.getByTestId('fsdb-detail-tab-mentions')

    // No collapse/expand toggle chevron
    assert.equal(view.queryByTestId('fsdb-tag-board-toggle'), null)

    // Placed at the top directly below title-row and above properties table
    const main = view.getByTestId('fsdb-detail-main')
    const titleRow = main.querySelector('.fsdb-detail-title-row')!
    const tabsHost = view.getByTestId('fsdb-detail-tabs')
    const aside = main.querySelector('.fsdb-detail-aside')!
    assert.ok(Boolean(titleRow.compareDocumentPosition(tabsHost) & Node.DOCUMENT_POSITION_FOLLOWING))
    assert.ok(Boolean(tabsHost.compareDocumentPosition(aside) & Node.DOCUMENT_POSITION_FOLLOWING))

    // Defaults to 详情 tab showing tag properties summary
    assert.equal(detailTab.getAttribute('aria-selected'), 'true')
    assert.equal(fieldsTab.getAttribute('aria-selected'), 'false')
    assert.equal(collectTab.getAttribute('aria-selected'), 'false')
    assert.equal(mentionsTab.getAttribute('aria-selected'), 'false')
    assert.ok(detailTab.textContent?.includes('详情'))
    assert.ok(fieldsTab.textContent?.includes('属性'))
    assert.ok(fieldsTab.textContent?.includes('1'))
    assert.ok(collectTab.textContent?.includes('已应用'))
    assert.ok(collectTab.textContent?.includes('5'))
    assert.ok(mentionsTab.textContent?.includes('被提及'))
    assert.ok(view.getByTestId('fsdb-tag-fields-summary'))

    // Clicking active tab does NOT collapse
    fireEvent.click(detailTab)
    assert.equal(detailTab.getAttribute('aria-selected'), 'true')
    assert.ok(view.getByTestId('fsdb-tag-fields-summary'))

    // Clicking 属性 switches top section to TagFieldsTable and hides detail aside
    fireEvent.click(fieldsTab)
    assert.equal(fieldsTab.getAttribute('aria-selected'), 'true')
    assert.ok(await view.findByTestId('fsdb-tag-fields-panel'))
    assert.equal(view.queryByTestId('fsdb-tag-fields-summary'), null)

    // Clicking active 属性 tab stays open (no collapse)
    fireEvent.click(fieldsTab)
    assert.equal(fieldsTab.getAttribute('aria-selected'), 'true')
    assert.ok(view.getByTestId('fsdb-tag-fields-panel'))

    // Switching to 已应用 replaces top content panel cleanly
    fireEvent.click(collectTab)
    assert.equal(collectTab.getAttribute('aria-selected'), 'true')
    assert.equal(view.queryByTestId('fsdb-tag-fields-panel'), null)

    // DETAIL_TAB_EVENT switches tabs by recordId
    emitFsdbEvent(DETAIL_TAB_EVENT, { recordId: 'tag-tab', tab: 'mentions' })
    await waitFor(() => {
      assert.equal(mentionsTab.getAttribute('aria-selected'), 'true')
    })

    // Switching back to 详情 restores properties summary, and clicking a field chip jumps to 属性 and highlights target row
    fireEvent.click(detailTab)
    assert.ok(view.getByTestId('fsdb-tag-fields-summary'))
    emitFsdbEvent(TAG_DETAIL_TAB_EVENT, { tagId: 'tag-tab', tab: 'fields', fieldKey: 'stage' })
    await waitFor(() => {
      assert.equal(fieldsTab.getAttribute('aria-selected'), 'true')
      const row = view.container.querySelector('tr[data-record-id="stage"]')
      assert.ok(row?.classList.contains('fsdb-tag-ft-row-hi'))
    })
  })

  it('RecordDetail persists selected detail tab in localStorage per collection type and supports custom panels', async () => {
    await seedCatalog([
      {
        id: 'tag-a',
        label: '标签A',
        fields: [{ key: 'k1', label: '字段1', type: 'string', writable: true }],
      },
      {
        id: 'tag-b',
        label: '标签B',
        fields: [{ key: 'k2', label: '字段2', type: 'string', writable: true }],
      },
    ])

    const schema: CollectionSchema = {
      labelField: 'title',
      fields: {
        ...REQUIRED_RECORD_FIELDS,
        title: { type: 'string', label: '标题', writable: true },
      },
    }

    const pageChrome: CollectionChrome = {
      detailTabs: [
        {
          id: 'activity',
          label: '活动',
          badge: () => 3,
          kind: 'custom',
          Panel: ({ record }) => <div data-testid="custom-activity-panel">Activity for {record.id}</div>,
        },
        {
          id: 'secret',
          label: '隐藏',
          when: (record) => record.id === 'page-secret',
          kind: 'custom',
          Panel: () => <div data-testid="secret-panel">Secret</div>,
        },
      ],
    }

    const view = render(
      <RecordDetail
        selected={{ id: 'tag-a', title: '标签A', fieldCount: 1, stampCount: 2 }}
        schema={schema}
        draft={{ title: '标签A' }}
        detailBody=""
        collectionPath={TAGS_COLLECTION_PATH}
        chrome={tagsChrome}
        labelOf={(row) => String(row.title ?? row.id)}
        renderCell={() => null}
        setDraft={() => undefined}
        writeOne={() => undefined}
        writePatch={() => undefined}
      />,
    )

    // Select 'fields' tab on /tags -> persisted under biu:detail-tab:/tags
    fireEvent.click(view.getByTestId('fsdb-detail-tab-fields'))
    assert.equal(window.localStorage.getItem('biu:detail-tab:/tags'), 'fields')
    assert.ok(await view.findByTestId('fsdb-tag-fields-panel'))

    // Switching to another record in /tags restores 'fields' tab
    view.rerender(
      <RecordDetail
        selected={{ id: 'tag-b', title: '标签B', fieldCount: 1, stampCount: 0 }}
        schema={schema}
        draft={{ title: '标签B' }}
        detailBody=""
        collectionPath={TAGS_COLLECTION_PATH}
        chrome={tagsChrome}
        labelOf={(row) => String(row.title ?? row.id)}
        renderCell={() => null}
        setDraft={() => undefined}
        writeOne={() => undefined}
        writePatch={() => undefined}
      />,
    )
    assert.equal(view.getByTestId('fsdb-detail-tab-fields').getAttribute('aria-selected'), 'true')

    // Switching to /pages starts on 'detail' (independent per collection)
    view.rerender(
      <RecordDetail
        selected={{ id: 'page-1', title: '页面1' }}
        schema={schema}
        draft={{ title: '页面1' }}
        detailBody=""
        collectionPath={PAGES_COLLECTION_PATH}
        chrome={pageChrome}
        labelOf={(row) => String(row.title ?? row.id)}
        renderCell={() => null}
        setDraft={() => undefined}
        writeOne={() => undefined}
        writePatch={() => undefined}
      />,
    )
    assert.equal(view.getByTestId('fsdb-detail-tab-detail').getAttribute('aria-selected'), 'true')
    const activityTab = view.getByTestId('fsdb-detail-tab-activity')
    assert.ok(activityTab.textContent?.includes('活动'))
    assert.ok(activityTab.textContent?.includes('3'))
    assert.equal(view.queryByTestId('fsdb-detail-tab-secret'), null)

    // Clicking custom tab renders wrapped in .fsdb-tag-board-tabs-wrap > .fsdb-tag-board-panel.is-custom
    fireEvent.click(activityTab)
    assert.equal(window.localStorage.getItem('biu:detail-tab:/pages'), 'activity')
    const customPanel = view.getByTestId('fsdb-detail-panel-activity')
    assert.ok(customPanel.classList.contains('is-custom'))
    assert.ok(customPanel.parentElement?.classList.contains('fsdb-tag-board-tabs-wrap'))
    assert.equal(view.getByTestId('custom-activity-panel').textContent, 'Activity for page-1')

    // Saved tab missing from visibleTabs on a record falls back cleanly to 'detail'
    window.localStorage.setItem('biu:detail-tab:/pages', 'secret')
    view.rerender(
      <RecordDetail
        selected={{ id: 'page-2', title: '页面2' }}
        schema={schema}
        draft={{ title: '页面2' }}
        detailBody=""
        collectionPath={PAGES_COLLECTION_PATH}
        chrome={pageChrome}
        labelOf={(row) => String(row.title ?? row.id)}
        renderCell={() => null}
        setDraft={() => undefined}
        writeOne={() => undefined}
        writePatch={() => undefined}
      />,
    )
    assert.equal(view.getByTestId('fsdb-detail-tab-detail').getAttribute('aria-selected'), 'true')

    // Returning to /tags still restores 'fields'
    view.rerender(
      <RecordDetail
        selected={{ id: 'tag-a', title: '标签A', fieldCount: 1, stampCount: 2 }}
        schema={schema}
        draft={{ title: '标签A' }}
        detailBody=""
        collectionPath={TAGS_COLLECTION_PATH}
        chrome={tagsChrome}
        labelOf={(row) => String(row.title ?? row.id)}
        renderCell={() => null}
        setDraft={() => undefined}
        writeOne={() => undefined}
        writePatch={() => undefined}
      />,
    )
    assert.equal(view.getByTestId('fsdb-detail-tab-fields').getAttribute('aria-selected'), 'true')
  })

  it('RecordDetail and TagCollectBoard collapse top detail tabs into a single dropdown popover trigger on narrow containers', async () => {
    const origGetBoundingClientRect = HTMLElement.prototype.getBoundingClientRect
    HTMLElement.prototype.getBoundingClientRect = function mockRect(this: HTMLElement) {
      if (this.classList.contains('fsdb-tag-board-tabs')) {
        return {
          width: 260,
          height: 36,
          top: 0,
          left: 0,
          right: 260,
          bottom: 36,
          x: 0,
          y: 0,
          toJSON: () => ({}),
        } as DOMRect
      }
      return origGetBoundingClientRect.call(this)
    }
    try {
      const schema: CollectionSchema = {
        labelField: 'title',
        fields: {
          ...REQUIRED_RECORD_FIELDS,
          title: { type: 'string', label: '标题', writable: true },
        },
      }
      const detailView = render(
        <RecordDetail
          selected={{ id: 'tag-narrow', title: '新媒体运营', fieldCount: 16, stampCount: 31 }}
          schema={schema}
          draft={{ title: '新媒体运营' }}
          detailBody=""
          collectionPath={TAGS_COLLECTION_PATH}
          chrome={tagsChrome}
          labelOf={(row) => String(row.title ?? row.id)}
          renderCell={() => null}
          setDraft={() => undefined}
          writeOne={() => undefined}
          writePatch={() => undefined}
        />,
      )

      const detailTrigger = await waitFor(() => detailView.getByTestId('fsdb-detail-tab-dropdown'))
      assert.ok(detailTrigger.textContent?.includes('详情'))
      assert.equal(detailView.queryByTestId('fsdb-detail-tab-fields'), null)
      assert.equal(detailView.queryByTestId('fsdb-detail-tab-menu'), null)

      fireEvent.click(detailTrigger)
      assert.ok(detailView.getByTestId('fsdb-detail-tab-menu'))
      assert.ok(detailView.getByTestId('fsdb-detail-tab-menu-fields').textContent?.includes('属性'))
      assert.ok(detailView.getByTestId('fsdb-detail-tab-menu-collect').textContent?.includes('已应用'))
      assert.ok(detailView.getByTestId('fsdb-detail-tab-menu-mentions').textContent?.includes('被提及'))

      fireEvent.click(detailView.getByTestId('fsdb-detail-tab-menu-fields'))
      await waitFor(() => {
        assert.equal(detailView.queryByTestId('fsdb-detail-tab-menu'), null)
        assert.ok(detailView.getByTestId('fsdb-detail-tab-dropdown').textContent?.includes('属性'))
        assert.ok(detailView.getByTestId('fsdb-tag-fields-panel'))
      })
      detailView.unmount()

      const boardView = render(
        <TagCollectBoard record={{ id: 'tag-narrow', title: '新媒体运营', fieldCount: 16, stampCount: 31 }}>
          <div data-testid="narrow-detail-body">detail body</div>
        </TagCollectBoard>,
      )

      const trigger = await waitFor(() => boardView.getByTestId('fsdb-tag-tab-dropdown'))
      assert.ok(trigger.textContent?.includes('详情'))
      assert.equal(boardView.queryByTestId('fsdb-tag-tab-fields'), null)
      fireEvent.click(trigger)
      fireEvent.click(boardView.getByTestId('fsdb-tag-tab-menu-fields'))
      await waitFor(() => {
        assert.equal(boardView.queryByTestId('fsdb-tag-tab-menu'), null)
        assert.ok(boardView.getByTestId('fsdb-tag-tab-dropdown').textContent?.includes('属性'))
        assert.ok(boardView.getByTestId('fsdb-tag-fields-panel'))
      })
    } finally {
      HTMLElement.prototype.getBoundingClientRect = origGetBoundingClientRect
    }
  })

  it('TagMentionsTable renders mentions as a database table grouped by source page and opens source record on row click', async () => {
    const opened: Array<{ id: string; collection?: string }> = []
    const view = render(
      <TagMentionsTable
        tagId="tag-19"
        tagTitle="新媒体运营"
        highlightId="tag/tag-19"
        items={[
          {
            sourceCollection: '/pages',
            sourceCollectionLabel: '页面',
            sourceId: 'page-a',
            sourceTitle: '内容复盘周报',
            sourceEmoji: '📝',
            updatedAt: 1700000000000,
            snippets: [
              { blockId: 'b1', text: '本周重点跟进 [@ id="tag/tag-19" label="新媒体运营"] 指标' },
              { blockId: 'b2', text: '复盘 [@ id="tag/tag-19" label="新媒体运营"] 转化率' },
            ],
          },
          {
            sourceCollection: '/pages',
            sourceCollectionLabel: '页面',
            sourceId: 'page-b',
            sourceTitle: '运营规划',
            updatedAt: 1700000100000,
            snippets: [{ blockId: 'b3', text: '对齐 [@ id="tag/tag-19" label="新媒体运营"] 排期' }],
          },
        ]}
        onOpenRecord={(id, collection) => opened.push({ id, collection })}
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
      assert.ok(table.textContent?.includes('📝 内容复盘周报'))
      assert.ok(table.textContent?.includes('运营规划'))
      // Highlights @mention chip
      const chip = table.querySelector('.fsdb-backlink-chip.is-target')
      assert.ok(chip)
      assert.equal(chip.textContent, '@新媒体运营')
    })

    const firstCell = view.container.querySelector('tbody tr[data-record-id] td[data-col-key="title"]')!
    assert.ok(firstCell)
    fireEvent.click(firstCell)
    assert.equal(opened.length, 1)
    assert.equal(opened[0]!.collection, '/pages')
    assert.ok(opened[0]!.id === 'page-a' || opened[0]!.id === 'page-b')
  })
})
