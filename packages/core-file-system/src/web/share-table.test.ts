/** @vitest-environment jsdom */
import { afterEach, test } from 'vitest'
import assert from 'node:assert/strict'
import { createElement } from 'react'
import { cleanup, fireEvent, render, screen } from '@testing-library/react'
import { REQUIRED_RECORD_FIELDS, type CollectionSchema } from '@biu/type-file-system'
import { ShareListTable, shareTableColumns } from './share-table.tsx'

afterEach(() => {
  cleanup()
})

test('share list table renders host cell chrome, query-highlighted headers, groups, and row click navigation', () => {
  const schema: CollectionSchema = {
    labelField: 'title',
    fields: {
      ...REQUIRED_RECORD_FIELDS,
      title: { type: 'string', label: '标题' },
      status: { type: 'select', label: '状态', enum: ['进行中', '已完成'] },
      tag: { type: 'tag', label: '标签' },
    },
  }
  const records = [
    { id: 'r1', title: '第一条记录', status: '进行中', tag: { tags: ['sec'], values: {} } },
    { id: 'r2', title: '第二条记录', status: '已完成' },
  ]
  const opened: string[] = []

  const view = render(
    createElement(ShareListTable, {
      schema,
      view: { columns: ['title', 'status', 'tag'], groupBy: 'status' },
      records,
      collection: '/pages',
      queryFields: new Set(['status']),
      onOpen: (id) => opened.push(String(id)),
    }),
  )

  assert.ok(view.container.querySelector('.tasks-th'))
  assert.ok(view.container.querySelector('.fsdb-title-host'))
  assert.ok(view.container.querySelector('.fsdb-cell'))
  // Grouped by status renders both group headings
  assert.ok(screen.getAllByText('进行中').length >= 1)
  assert.ok(screen.getAllByText('已完成').length >= 1)

  fireEvent.click(screen.getByText('第一条记录'))
  assert.deepEqual(opened, ['r1'])
})

test('share table keeps custom tag columns from the shared view', () => {
  const schema: CollectionSchema = {
    labelField: 'title',
    contentField: 'notes',
    fields: {
      ...REQUIRED_RECORD_FIELDS,
      title: { type: 'string' },
      notes: { type: 'file' },
      tag: { type: 'tag' },
    },
  }
  const lane = 'tag::security::lane'
  const cols = shareTableColumns(
    schema,
    { columns: ['title', lane, 'tag'] },
    undefined,
    [{
      id: 'security',
      label: '安全项目',
      fields: [{ key: 'lane', label: '赛道', type: 'string', enum: ['AI红队'] }],
    }],
  )
  assert.deepEqual(cols.map((col) => col.key), ['title', lane, 'tag'])
  assert.equal(cols[1]?.field.label, '赛道')
})
