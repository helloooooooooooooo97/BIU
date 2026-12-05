/** @vitest-environment jsdom */
import assert from 'node:assert/strict'
import { afterEach, beforeAll, describe, it, vi } from 'vitest'
import { cleanup, fireEvent, render, waitFor } from '@testing-library/react'
import { REQUIRED_RECORD_FIELDS, type CollectionSchema, type CollectionSchemaPack } from '@biu/type-file-system'
import { TAGS_COLLECTION_PATH } from './database-path.ts'
import { TAG_DETAIL_TAB_EVENT, emitFsdbEvent, onFsdbEvent } from './fsdb-events.ts'
import { RecordDetail } from './record-detail.tsx'
import { TagFieldsSummary } from './schema-field.tsx'
import { loadTags, persistTags } from './tag-catalog.ts'
import { TagCollectBoard } from './tag-collect.tsx'
import { TagFieldsTable } from './tag-fields-table.tsx'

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

afterEach(async () => {
  cleanup()
  await seedCatalog([])
  vi.restoreAllMocks()
})

describe('TagFieldsTable, TagFieldsSummary, and TagCollectBoard tabs', () => {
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

    const received: Array<{ tagId: string; tab: 'fields' | 'collect'; fieldKey?: string }> = []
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

    // Summary chips are rendered directly; legacy collapsible TagPackEditor is NOT mounted
    const summary = view.getByTestId('fsdb-tag-fields-summary')
    assert.ok(summary.textContent?.includes('优先级'))
    assert.ok(summary.textContent?.includes('说明'))
    assert.equal(view.queryByTestId('fsdb-tag-fields'), null)

    // The fields property row must NOT have a fold/expand toggle
    const row = summary.closest('tr')
    assert.ok(row)
    assert.equal(row.classList.contains('is-tag-fold'), false)

    // Clicking a summary chip emits TAG_DETAIL_TAB_EVENT targeting that field
    fireEvent.click(view.getByText('优先级'))
    assert.deepEqual(received, [{ tagId: 'tag-demo', tab: 'fields', fieldKey: 'f1' }])
    stop()
  })

  it('TagFieldsSummary renders empty button and emits jump event when tag has no live fields', async () => {
    await seedCatalog([{ id: 'tag-empty', label: '空标签', fields: [] }])
    const received: Array<{ tagId: string; tab: 'fields' | 'collect'; fieldKey?: string }> = []
    const stop = onFsdbEvent(TAG_DETAIL_TAB_EVENT, (detail) => received.push(detail))

    const view = render(<TagFieldsSummary tagId="tag-empty" />)
    fireEvent.click(view.getByTestId('fsdb-tag-fields-summary'))
    assert.deepEqual(received, [{ tagId: 'tag-empty', tab: 'fields' }])
    stop()
  })

  it('TagFieldsTable supports editing name, description, enum options, views, reordering, adding, and archiving/restoring', async () => {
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

    const view = render(<TagFieldsTable tagId="tag-1" />)
    const table = view.getByTestId('fsdb-tag-fields-table')
    for (const heading of ['字段', '类型', '描述', '选项', '视图', 'Key', '操作']) {
      assert.ok(table.textContent?.includes(heading), `missing column header: ${heading}`)
    }

    // 1. Edit description inline
    const descInput = view.getByLabelText('负责人 描述') as HTMLInputElement
    fireEvent.change(descInput, { target: { value: '跟进人姓名' } })
    fireEvent.blur(descInput)
    await waitFor(() => {
      const updated = loadTags().find((t) => t.id === 'tag-1')?.fields.find((f) => f.key === 'owner')
      assert.equal(updated?.description, '跟进人姓名')
    })

    // 2. Add and remove select options
    fireEvent.click(view.getByLabelText('为 优先级 添加选项'))
    const optInput = view.getByLabelText('添加 优先级 选项') as HTMLInputElement
    fireEvent.change(optInput, { target: { value: 'P2' } })
    fireEvent.keyDown(optInput, { key: 'Enter' })
    await waitFor(() => {
      const updated = loadTags().find((t) => t.id === 'tag-1')?.fields.find((f) => f.key === 'prio')
      assert.deepEqual(updated?.enum, ['P0', 'P1', 'P2'])
    })

    // 3. Add a sandbox view and rename + delete it in the expanded editor row
    fireEvent.click(view.getByLabelText('为 优先级 添加视图'))
    await waitFor(() => {
      const updated = loadTags().find((t) => t.id === 'tag-1')?.fields.find((f) => f.key === 'prio')
      assert.equal(updated?.views?.length, 1)
    })
    const editorRow = await view.findByTestId('fsdb-tag-field-view-editor-prio')
    assert.ok(editorRow)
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

    // 4. Reorder: move '负责人' up above '优先级'
    fireEvent.click(view.getByLabelText('上移 负责人'))
    await waitFor(() => {
      const liveKeys = (loadTags().find((t) => t.id === 'tag-1')?.fields ?? [])
        .filter((f) => !f.deleted)
        .map((f) => f.key)
      assert.deepEqual(liveKeys, ['owner', 'prio'])
    })

    // 5. Add a new field with description
    fireEvent.click(view.getByTestId('fsdb-tag-fields-add'))
    fireEvent.change(view.getByLabelText('新属性名称'), { target: { value: '预计耗时' } })
    fireEvent.change(view.getByLabelText('新属性描述'), { target: { value: '单位小时' } })
    fireEvent.click(view.getByRole('button', { name: '添加' }))
    await waitFor(() => {
      const added = loadTags().find((t) => t.id === 'tag-1')?.fields.find((f) => f.label === '预计耗时')
      assert.ok(added)
      assert.equal(added.description, '单位小时')
    })

    // 6. Archive live field & restore archived field
    fireEvent.click(view.getByLabelText('删除 优先级'))
    await waitFor(() => {
      assert.ok(view.getByTestId('fsdb-type-change-hint').textContent?.includes('已归档字段「优先级」'))
    })
    const archivedSection = view.getByTestId('fsdb-tag-archived-fields')
    fireEvent.click(archivedSection.querySelector('button')!)
    fireEvent.click(view.getByLabelText('恢复 旧字段'))
    await waitFor(() => {
      const restored = loadTags().find((t) => t.id === 'tag-1')?.fields.find((f) => f.key === 'legacy')
      assert.equal(restored?.deleted, undefined)
    })
  })

  it('TagCollectBoard switches between 属性 and 收集 tabs and responds to TAG_DETAIL_TAB_EVENT', async () => {
    await seedCatalog([
      {
        id: 'tag-tab',
        label: '项目',
        fields: [{ key: 'stage', label: '阶段', type: 'select', enum: ['立项', '进行中'], writable: true }],
      },
    ])

    const view = render(
      <TagCollectBoard
        record={{ id: 'tag-tab', title: '项目', fieldCount: 1, stampCount: 5 }}
      />,
    )

    const fieldsTab = view.getByTestId('fsdb-tag-tab-fields')
    const collectTab = view.getByTestId('fsdb-tag-tab-collect')

    // Defaults to 属性 tab with live field count & stamp count badges
    assert.equal(fieldsTab.getAttribute('aria-selected'), 'true')
    assert.equal(collectTab.getAttribute('aria-selected'), 'false')
    assert.ok(fieldsTab.textContent?.includes('1'))
    assert.ok(collectTab.textContent?.includes('5'))
    assert.ok(view.getByTestId('fsdb-tag-fields-panel'))

    // Switch to 收集 tab
    fireEvent.click(collectTab)
    assert.equal(collectTab.getAttribute('aria-selected'), 'true')
    assert.equal(view.queryByTestId('fsdb-tag-fields-panel'), null)

    // Emitting TAG_DETAIL_TAB_EVENT switches back to 属性 tab and highlights the field row
    emitFsdbEvent(TAG_DETAIL_TAB_EVENT, { tagId: 'tag-tab', tab: 'fields', fieldKey: 'stage' })
    await waitFor(() => {
      assert.equal(fieldsTab.getAttribute('aria-selected'), 'true')
      const row = view.getByTestId('fsdb-tag-fields-table').querySelector('tr[data-field-key="stage"]')
      assert.ok(row?.classList.contains('is-highlighted'))
    })
  })
})
