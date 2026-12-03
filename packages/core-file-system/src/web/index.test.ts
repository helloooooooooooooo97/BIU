/** @vitest-environment jsdom */
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { createElement } from 'react'
import { afterEach, test } from 'vitest'
import { cleanup, fireEvent, render } from '@testing-library/react'
import { Context, Service } from 'cordis'
import * as slots from '@biu/web-slots'
import { HIDDEN_CONTENT_VIEW_ID } from '@biu/type-file-system/record-views'
import { DEFAULT_CHROME_PATH } from '@biu/type-file-system/ui'
import { RecordDetailBar } from '../../../core-editor/src/web/record-detail-bar.tsx'
import { EDITOR_CONTENT_VIEWS } from '../../../core-editor/src/web/editor-content-views.ts'
import { parseSharePath } from '../share-snapshot.ts'
import { DATA_COLLECTION_PATH, DATA_MODULE_ID, TAGS_COLLECTION_PATH, VIEWS_COLLECTION_PATH } from './database-path.ts'
import { DatabaseUiService } from './database-ui.ts'
import { apply, name } from './index.tsx'
import * as fsdbUi from './index.tsx'
import { getInspectorDbPath, resetInspectorDbPathMemory } from './inspector-db-route.ts'
import { PropertyRow } from './property-row.tsx'
import { contentBodyOf } from './record-content.tsx'
import { RecordProperties } from './record-prop-host.tsx'
import { patchRecordViewCatalog } from './record-view-catalog.ts'
import { SchemaFieldEditor } from './schema-field.tsx'
import { TagCollectBoard, tagsChrome } from './tag-chrome.tsx'
import { OPEN_TAG_EVENT, hydrateTagsFromBootstrap } from './tag-catalog.ts'
import { fetchSavedView, routeViewNeedsFetch } from './view-storage.ts'
import { viewsChrome } from './views-chrome.ts'

afterEach(() => {
  cleanup()
  resetInspectorDbPathMemory()
})

class MockAppModules extends Service {
  registered: Array<Record<string, unknown>> = []
  constructor(ctx: Context) {
    super(ctx, 'appModules')
  }
  register(spec: Record<string, unknown>) {
    this.registered.push(spec)
    return { dispose() {} }
  }
}

class MockBlockEditor extends Service {
  blocksList: Array<Record<string, unknown>> = []
  constructor(ctx: Context) {
    super(ctx, 'blockEditor')
  }
  registerBlock(spec: Record<string, unknown>) {
    this.blocksList.push(spec)
    return { dispose() {} }
  }
  blocks() {
    return this.blocksList
  }
  subscribe() {
    return () => undefined
  }
}

test('file-system web plugin applies cleanly, injects styles, binds open-tag listener, and never registers a page tag block', async () => {
  assert.equal(name, 'core-file-system-ui')
  assert.equal(typeof apply, 'function')

  const extra = { moduleId: DATA_MODULE_ID, tables: [] as never[] }
  assert.equal(String(extra.moduleId ?? 'fsdb-database'), 'database')

  const ctx = new Context()
  await ctx.plugin(slots)
  new MockAppModules(ctx)
  const blockEditor = new MockBlockEditor(ctx)
  await ctx.plugin(fsdbUi)

  // Registers database block, never a page-tag block
  assert.equal(blockEditor.blocksList.some((b) => b.kind === 'database'), true)
  assert.equal(blockEditor.blocksList.some((b) => b.kind === 'tag' || b.plugin === 'page-tag'), false)

  // Default chrome owns RecordProperties across all collections
  const dbUi = ctx.get('databaseUi') as DatabaseUiService
  assert.ok(dbUi)
  assert.equal(dbUi.chrome(DEFAULT_CHROME_PATH).Properties?.name, 'RecordProperties')

  // Tags chrome mounts TagCollectBoard on Board without DetailBar, Content, or panes
  assert.equal(tagsChrome.Board, TagCollectBoard)
  assert.equal(tagsChrome.DetailBar, undefined)
  assert.equal(tagsChrome.Content, undefined)
  assert.equal(tagsChrome.panes, undefined)
  assert.equal(dbUi.chrome(TAGS_COLLECTION_PATH).Board, TagCollectBoard)
  assert.ok(dbUi.chrome(DATA_COLLECTION_PATH))
  assert.equal(typeof viewsChrome.openRow, 'function')

  // listenOpenTag is active after apply
  window.dispatchEvent(new CustomEvent(OPEN_TAG_EVENT, { detail: { id: 'need' } }))
  assert.match(getInspectorDbPath('database:/tags'), /\/tags\/(?:view\/[^/]+\/)?record\/need$/)

  // Custom collection views and row views register and resolve per collection path
  const CustomView = () => createElement('div', null, 'custom')
  const CustomRow = () => createElement('div', null, 'row')
  dbUi.registerView('/tasks', { id: 'kanban', label: '看板', View: CustomView })
  dbUi.registerRowView('/tasks', { id: 'card', label: '卡片', Row: CustomRow })
  assert.equal(dbUi.views('/tasks').some((v) => v.id === 'kanban'), true)
  assert.equal(dbUi.rowViews('/tasks').some((v) => v.id === 'card'), true)

  // Editor detail bar renders 新建 and 属性展示 controls
  patchRecordViewCatalog('/pages', 'p1', { propViewId: 'custom-p' })
  const barView = render(
    createElement(RecordDetailBar, {
      record: {
        id: 'p1',
        title: '页面',
        propViews: [{ id: 'custom-p', name: '自定义属性', kind: 'sandbox', file: 'p.jsx' }],
      },
      collectionPath: '/pages',
    }),
  )
  const bar = barView.getByTestId('fsdb-page-detail-bar')
  assert.ok(bar.querySelector('[aria-label="新建"]'))
  assert.ok(bar.querySelector('[aria-label="属性展示"]'))

  const editorCss = readFileSync(resolve(import.meta.dirname, '../../../core-editor/src/web/editor.css'), 'utf8')
  assert.doesNotMatch(editorCss, /\.page-tag-block /)
})

test('share route parsing and saved-view route fetch helpers stay decoupled from boot', () => {
  assert.deepEqual(parseSharePath('/share/tok_abc'), { token: 'tok_abc', recordId: '' })
  assert.equal(parseSharePath('/database/pages'), null)
  assert.equal(typeof fetchSavedView, 'function')
  assert.equal(typeof routeViewNeedsFetch, 'function')
})

test('hidden content view is a filesystem builtin and hides registered body when selected', () => {
  assert.equal(HIDDEN_CONTENT_VIEW_ID, 'hidden')
  assert.equal(EDITOR_CONTENT_VIEWS.some((v) => v.id === 'hidden'), false)

  const CustomBody = () => createElement('div', null, 'body')
  assert.equal(contentBodyOf('/pages', HIDDEN_CONTENT_VIEW_ID, { Content: CustomBody }), undefined)
  assert.equal(contentBodyOf('/pages', 'doc', { Content: CustomBody }), CustomBody)
})

test('RecordProperties renders default children for table view and sandbox host for custom propViews', () => {
  const rec = {
    id: 'prop-host-1',
    title: '记录',
    propViews: [{ id: 'custom-p', name: '自定义属性', kind: 'sandbox', file: 'missing-prop.jsx' }],
  }
  patchRecordViewCatalog('/pages', 'prop-host-1', { propViewId: 'table' })
  const propSchema = {
    fields: {
      title: { type: 'string' as const, label: '标题' },
      createdAt: { type: 'datetime' as const },
      updatedAt: { type: 'datetime' as const },
    },
  }
  const tableView = render(
    createElement(RecordProperties, {
      record: rec,
      schema: propSchema,
      collectionPath: '/pages',
      writable: true,
      children: createElement('div', { 'data-testid': 'default-props-table' }, '表格属性'),
    }),
  )
  assert.ok(tableView.getByTestId('default-props-table'))
  assert.equal(tableView.queryByTestId('record-prop-host'), null)
  cleanup()

  patchRecordViewCatalog('/pages', 'prop-host-1', { propViewId: 'custom-p' })
  const hostView = render(
    createElement(RecordProperties, {
      record: rec,
      schema: propSchema,
      collectionPath: '/pages',
      writable: true,
      children: createElement('div', { 'data-testid': 'default-props-table' }, '表格属性'),
    }),
  )
  assert.ok(hostView.getByTestId('record-prop-host'))
})

test('detail PropertyRow folds tag packs cleanly and SchemaFieldEditor shows archived orphan restore icons', () => {
  let expanded = false
  const rowView = render(
    createElement(
      'table',
      { className: 'tasks-table is-wrap' },
      createElement(
        'tbody',
        null,
        createElement(PropertyRow, {
          table: true,
          collapsible: true,
          expanded,
          onToggle: () => {
            expanded = !expanded
          },
          field: { type: 'tag', label: '标签' },
          fieldKey: 'tag',
          children: '内容',
        }),
      ),
    ),
  )
  const tr = rowView.container.querySelector('tr.fsdb-prop-tr.is-tag-fold')
  assert.ok(tr)
  assert.equal(tr.classList.contains('is-open'), false)
  const foldBtn = rowView.container.querySelector<HTMLButtonElement>('button.fsdb-proprow-fold[aria-label="展开标签"]')
  assert.ok(foldBtn)
  fireEvent.click(foldBtn)
  assert.equal(expanded, true)
  cleanup()

  // SchemaFieldEditor uses plain Chinese copy (no SuperTag/超级标签) and renders archived field restore icon button
  hydrateTagsFromBootstrap([
    {
      id: 'need',
      title: '需求',
      fields: [{ key: 'old_f', label: '旧字段', type: 'string', deleted: true }],
    },
  ])
  const schemaView = render(
    createElement(SchemaFieldEditor, {
      collectionPath: '/pages',
      record: { id: 'p1', title: '页面' },
      value: { tags: ['need'], values: { need: { old_f: '历史值' } } },
      writable: true,
      onChange: () => undefined,
    }),
  )
  assert.doesNotMatch(schemaView.container.textContent ?? '', /超级标签|SuperTag/)
  assert.ok(schemaView.container.querySelector('.fsdb-schema-prop.is-orphan'))
  const restoreBtn = schemaView.container.querySelector('button.fsdb-schema-prop-restore[data-dock-tip="恢复"]')
  assert.ok(restoreBtn)
  assert.equal(restoreBtn.textContent?.trim(), '')

  const css = readFileSync(resolve(import.meta.dirname, './fsdb.css'), 'utf8')
  assert.match(css, /\.fsdb-plugin-surface\{[^}]*min-height:0/)
  assert.match(css, /\.fsdb-plugin-surface\{[^}]*overflow:hidden/)
  assert.match(css, /\.fsdb-page\.is-sheet \.tasks-main\{[^}]*padding:0;/)
  assert.match(css, /\.fsdb-detail-main > \.fsdb-tag-collect\{[^}]*padding-left:0/)
  assert.match(css, /\.fsdb-detail-main > \.tasks-toolbar::before\{[^}]*biu-color-border/)
  assert.match(css, /\.fsdb-detail-aside \.tasks-table\{border-top:0;border-right:0\}/)
  assert.match(css, /\.fsdb-page\.is-sheet \.tasks-table-wrap\{[^}]*padding-left:0/)
  assert.doesNotMatch(css, /\.fsdb-page\.is-sheet \.tasks-main\{[^}]*padding:0 0 0 var\(--fsdb-check-gutter\)/)
  assert.match(css, /\.fsdb-proprow\.is-tag-fold:hover \.fsdb-proprow-chevron/)
  assert.match(css, /\.fsdb-proprow\.is-tag-fold \.fsdb-schema-pack,\.fsdb-prop-tr\.is-tag-fold \.fsdb-schema-pack\{[^}]*grid-template-rows:0fr/)
  assert.match(css, /\.fsdb-schema-prop-k\.is-rename\{/)
  assert.match(css, /\.fsdb-right-body:has\(> \* > \.fsdb-workspace > \.fsdb-pager\)/)
  assert.match(css, /\.fsdb-right-body:has\(\.fsdb-detail-stage\)\{[^}]*overflow:auto/)
  assert.match(css, /\.fsdb-proprow\.is-tag-fold\{align-items:start\}/)
  assert.match(css, /\.fsdb-proprow\.is-tag-fold:not\(:has\(\.fsdb-schema\)\)\{align-items:center\}/)
  assert.match(css, /\.fsdb-proprow\.is-tag-fold \.fsdb-schema>:first-child[\s\S]*?min-height:22px/)
  assert.match(css, /\.fsdb-proprow\.is-tag-fold \.fsdb-prop-val\.is-schema[\s\S]*?display:flex/)
  assert.match(css, /\.fsdb-proprow\.is-tag-fold \.fsdb-prop-val\.is-schema[\s\S]*?align-items:center/)
  assert.match(css, /\.fsdb-proprow\.is-tag-fold \.fsdb-prop-val\.is-schema>\.fsdb-pop-host[\s\S]*?min-height:22px/)
  assert.match(css, /\.fsdb-proprow\.is-tag-fold \.fsdb-prop-val\.is-schema>\.fsdb-pop-host[\s\S]*?align-content:center/)
  assert.match(css, /\.fsdb-schema-prop\.is-orphan \.fsdb-schema-prop-k\{/)
  assert.match(css, /\.fsdb-schema-prop-restore\{/)
})
