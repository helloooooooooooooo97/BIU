import assert from 'node:assert/strict'
import { cleanup, render } from '@testing-library/react'
import { afterEach, beforeEach, describe, it } from 'vitest'
import { withBuiltinFields, type CollectionSchema } from '@biu/type-file-system'
import { RecordDetail } from './record-detail.tsx'

beforeEach(() => {
  Object.defineProperty(window, 'matchMedia', {
    writable: true,
    configurable: true,
    value: () => ({
      matches: false,
      media: '',
      onchange: null,
      addListener: () => {},
      removeListener: () => {},
      addEventListener: () => {},
      removeEventListener: () => {},
      dispatchEvent: () => false,
    }),
  })
})

afterEach(() => {
  cleanup()
})

describe('RecordDetail for /notices', () => {
  it('omits body from the property table and renders notice content below it', () => {
    const schema: CollectionSchema = {
      labelField: 'title',
      builtins: ['content'],
      columns: ['title', 'kind', 'read', 'body', 'href', 'updatedAt', 'createdAt'],
      fields: withBuiltinFields(
        {
          title: { type: 'string', label: '标题' },
          body: { type: 'string', label: '摘要' },
          kind: { type: 'select', label: '类型', enum: ['approval', 'task', 'session', 'channel', 'system'] },
          read: { type: 'boolean', label: '已读', writable: true },
          href: { type: 'string', label: '跳转' },
        },
        undefined,
        'title',
        ['content'],
      ),
    }

    const view = render(
      <RecordDetail
        collectionPath="/notices"
        selected={{
          id: 'n-3008',
          title: 'PR #3008 已合并',
          body: '详情见 https://github.com/org/repo/pull/3008',
          kind: 'task',
          read: true,
          href: '',
        }}
        schema={schema}
        chrome={{
          Content: ({ record, value }) => (
            <div data-testid="notice-body">{String(record.body ?? value ?? '')}</div>
          ),
        }}
        draft={{}}
        detailBody="详情见 https://github.com/org/repo/pull/3008"
        headingOutline={false}
        labelOf={(row) => String(row.title ?? '')}
        renderCell={(row, key) => <span>{String(row[key] ?? '')}</span>}
        setDraft={() => {}}
        writeOne={() => {}}
        writePatch={() => {}}
      />,
    )

    // Property table must not duplicate the long body row
    assert.equal(view.container.querySelector('.fsdb-detail-aside')?.textContent?.includes('摘要'), false)
    assert.equal(view.container.querySelector('.fsdb-detail-aside')?.textContent?.includes('https://github.com'), false)
    // Content area below the property table must render the full notice body
    const bodyEl = view.getByTestId('notice-body')
    assert.equal(bodyEl.textContent, '详情见 https://github.com/org/repo/pull/3008')
  })
})
