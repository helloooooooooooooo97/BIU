import assert from 'node:assert/strict'
import { afterEach, test, vi } from 'vitest'
import { cleanup, fireEvent, render, waitFor } from '@testing-library/react'
import { Editor } from '@tiptap/core'
import { recordEditorExtensions } from './kit.ts'
import {
  classifyPageImportFile,
  extractHtmlTitle,
  htmlBlockKindForUpload,
  importFilesIntoEditor,
  isEditorDocEmpty,
  prepareMarkdownImport,
  textToDocContent,
} from './page-file-import.ts'
import { getLivePageEditor } from './editor-live-instance.ts'
import { handleColumnsDrop } from './columns.ts'
import { beginHandleDrag } from './page-block-handle.ts'
import { RecordEditor } from './record-editor.tsx'

afterEach(() => {
  cleanup()
  vi.unstubAllGlobals()
  vi.restoreAllMocks()
})

test('classifyPageImportFile recognizes markdown, text, and html while ignoring images and binaries', () => {
  assert.equal(classifyPageImportFile({ name: 'notes.md', type: '' }), 'markdown')
  assert.equal(classifyPageImportFile({ name: 'README.MARKDOWN', type: '' }), 'markdown')
  assert.equal(classifyPageImportFile({ name: 'draft.txt', type: '' }), 'text')
  assert.equal(classifyPageImportFile({ name: 'server.log', type: '' }), 'text')
  assert.equal(classifyPageImportFile({ name: 'blog.html', type: '' }), 'html')
  assert.equal(classifyPageImportFile({ name: 'page.htm', type: '' }), 'html')
  assert.equal(classifyPageImportFile({ name: 'unnamed', type: 'text/markdown' }), 'markdown')
  assert.equal(classifyPageImportFile({ name: 'unnamed', type: 'text/html; charset=utf-8' }), 'html')
  assert.equal(classifyPageImportFile({ name: 'unnamed', type: 'text/plain' }), 'text')
  assert.equal(classifyPageImportFile({ name: 'photo.png', type: 'image/png' }), null)
  assert.equal(classifyPageImportFile({ name: 'report.pdf', type: 'application/pdf' }), null)
})

test('prepareMarkdownImport strips BOM and YAML frontmatter while extracting title', () => {
  const raw = '\uFEFF---\ntitle: "架构笔记"\ntags: [a]\n---\n\n# 章节一\n\n正文内容'
  const out = prepareMarkdownImport(raw, 'fallback.md')
  assert.equal(out.title, '架构笔记')
  assert.equal(out.body, '# 章节一\n\n正文内容')

  const noFm = prepareMarkdownImport('# Hello World\n\nBody', 'fallback.md')
  assert.equal(noFm.title, 'Hello World')
  assert.equal(noFm.body, '# Hello World\n\nBody')

  const plain = prepareMarkdownImport('Just text', 'my-note.md')
  assert.equal(plain.title, 'my-note')
})

test('textToDocContent splits paragraphs and preserves single line breaks and literal punctuation', () => {
  const nodes = textToDocContent('# not a heading\nline two\n\nsecond paragraph')
  assert.equal(nodes.length, 2)
  assert.deepEqual(nodes[0], {
    type: 'paragraph',
    content: [
      { type: 'text', text: '# not a heading' },
      { type: 'hardBreak' },
      { type: 'text', text: 'line two' },
    ],
  })
  assert.deepEqual(nodes[1], {
    type: 'paragraph',
    content: [{ type: 'text', text: 'second paragraph' }],
  })
})

test('extractHtmlTitle and htmlBlockKindForUpload pick title and isolation kind', () => {
  const fullDoc = '<!DOCTYPE html><html><head><title>工程博客</title><style>body{margin:0}</style></head><body><h1>Hi</h1></body></html>'
  assert.equal(extractHtmlTitle(fullDoc, 'blog.html'), '工程博客')
  assert.equal(htmlBlockKindForUpload(fullDoc), 'htmlframe')

  const snippet = '<div style="padding:8px">Simple card</div>'
  assert.equal(extractHtmlTitle(snippet, 'card.html'), 'card')
  assert.equal(htmlBlockKindForUpload(snippet), 'html')

  const scripted = '<div>Hi</div><script>console.log(1)</script>'
  assert.equal(htmlBlockKindForUpload(scripted), 'htmlframe')
})

test('importFilesIntoEditor parses markdown, plain text, and uploads html as builtin html block', async () => {
  const editor = new Editor({
    extensions: recordEditorExtensions(),
    content: '',
  })
  const uploaded: Array<{ url: string; method?: string; contentType?: string; body?: string }> = []
  vi.stubGlobal(
    'fetch',
    vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const headers = new Headers(init?.headers)
      uploaded.push({
        url: String(input),
        method: init?.method,
        contentType: headers.get('content-type') ?? undefined,
        body: typeof init?.body === 'string' ? init.body : undefined,
      })
      return new Response(JSON.stringify({ ok: true }), {
        status: 200,
        headers: { 'content-type': 'application/json', etag: '"v1"' },
      })
    }),
  )

  try {
    assert.equal(isEditorDocEmpty(editor), true)

    const mdFile = new File(['---\ntitle: Demo\n---\n\n# 标题\n\n- 条目 A\n- 条目 B'], 'demo.md', { type: 'text/markdown' })
    const mdRes = await importFilesIntoEditor(editor, [mdFile], { resourcePath: '/pages/p1' })
    assert.equal(mdRes.imported, 1)
    assert.equal(mdRes.errors.length, 0)
    assert.equal(isEditorDocEmpty(editor), false)
    assert.match(editor.getText(), /标题/)
    assert.match(editor.getText(), /条目 A/)

    const txtFile = new File(['# 保留井号\n第二行'], 'plain.txt', { type: 'text/plain' })
    const txtRes = await importFilesIntoEditor(editor, [txtFile], { resourcePath: '/pages/p1' })
    assert.equal(txtRes.imported, 1)
    assert.match(editor.getText(), /# 保留井号/)

    const htmlContent = '<!DOCTYPE html><html><head><title>可视化卡片</title><style>body{color:#111}</style></head><body><div>Card</div></body></html>'
    const htmlFile = new File([htmlContent], 'card.html', { type: 'text/html' })
    const htmlRes = await importFilesIntoEditor(editor, [htmlFile], { resourcePath: '/pages/p1' })
    assert.equal(htmlRes.imported, 1)
    assert.equal(htmlRes.errors.length, 0)
    assert.equal(uploaded.length, 1)
    assert.equal(uploaded[0]?.method, 'PUT')
    assert.match(uploaded[0]?.url ?? '', /\/api\/db\/file\/html-[a-z0-9]+\.html\?path=%2Fpages%2Fp1/)
    assert.equal(uploaded[0]?.contentType, 'text/html; charset=utf-8')
    assert.equal(uploaded[0]?.body, htmlContent)

    const json = editor.getJSON()
    const htmlBlock = json.content?.find((node) => node.type === 'editorBlock')
    assert.ok(htmlBlock, 'inserted editorBlock node')
    assert.equal(htmlBlock?.attrs?.kind, 'htmlframe')
    assert.equal(htmlBlock?.attrs?.plugin, 'page-html-blocks')
    assert.equal((htmlBlock?.attrs?.data as Record<string, unknown>)?.title, '可视化卡片')
    assert.match(String((htmlBlock?.attrs?.data as Record<string, unknown>)?.file ?? ''), /^assets\/html-[a-z0-9]+\.html$/)
  } finally {
    editor.destroy()
  }
})

test('RecordEditor shows EmptyPageImportBar on empty writable page and hides it after importing markdown', async () => {
  const changes: unknown[] = []
  const view = render(
    <RecordEditor
      record={{ id: 'p-empty', title: '未命名页面' }}
      field="body"
      spec={{ type: 'file', writable: true }}
      value=""
      writable
      path="/pages/p-empty"
      status="ready"
      onChange={(next) => changes.push(next)}
    />,
  )

  const bar = await view.findByTestId('page-empty-import')
  assert.ok(bar, 'empty page import bar visible on empty page')

  const mdInput = view.getByLabelText('导入 Markdown') as HTMLInputElement
  const mdFile = new File(['# 导入成功\n\n这是导入的正文'], 'hello.md', { type: 'text/markdown' })
  fireEvent.change(mdInput, { target: { files: [mdFile] } })

  await waitFor(() => {
    assert.equal(view.queryByTestId('page-empty-import') === null, true)
  })
  assert.match(view.container.textContent ?? '', /导入成功/)
})

test('RecordEditor hides EmptyPageImportBar when page is read-only or already has content', () => {
  const ro = render(
    <RecordEditor
      record={{ id: 'p-ro', title: '只读页' }}
      field="body"
      spec={{ type: 'file', writable: false }}
      value=""
      writable={false}
      path="/pages/p-ro"
      status="ready"
    />,
  )
  assert.equal(ro.queryByTestId('page-empty-import') === null, true)
  ro.unmount()

  const filled = render(
    <RecordEditor
      record={{ id: 'p-filled', title: '有内容页' }}
      field="body"
      spec={{ type: 'file', writable: true }}
      value="已有正文"
      writable
      path="/pages/p-filled"
      status="ready"
    />,
  )
  assert.equal(filled.queryByTestId('page-empty-import') === null, true)
})

test('EmptyPageImportBar starter block rows replace slide with columns and insert blocks cleanly', async () => {
  const view = render(
    <RecordEditor
      record={{ id: 'p-starter', title: '未命名页面' }}
      field="body"
      spec={{ type: 'file', writable: true }}
      value=""
      writable
      path="/pages/p-starter"
      status="ready"
    />,
  )

  await view.findByTestId('page-empty-block-table')
  assert.equal(view.queryByTestId('page-empty-block-slide'), null)
  const columnsBtn = view.getByTestId('page-empty-block-columns')
  fireEvent.click(columnsBtn)

  await waitFor(() => {
    assert.equal(view.queryByTestId('page-empty-import') === null, true)
  })
  assert.ok(view.container.querySelector('[data-columns]'), 'inserted Notion-style columns into editor')
  const cols = [...view.container.querySelectorAll('[data-column]')] as HTMLElement[]
  assert.equal(cols.length, 2, 'renders 2 interactive columns in DOM')

  // Clicking the 2nd empty column moves caret directly into column index 1
  fireEvent.mouseDown(cols[1]!)
  const live = getLivePageEditor()
  assert.ok(live)
  const $from = live.state.selection.$from
  let colIndex = -1
  for (let d = $from.depth; d > 0; d -= 1) {
    if ($from.node(d).type.name === 'columns') {
      colIndex = $from.index(d)
      break
    }
  }
  assert.equal(colIndex, 1, 'selection moved into 2nd column on mousedown')
})

test('dragging a paragraph into an empty column moves it cleanly and moving sole column block preserves column', async () => {
  const view = render(
    <RecordEditor
      record={{ id: 'p-col-drag', title: '分栏拖拽' }}
      field="body"
      spec={{ type: 'file', writable: true }}
      value=""
      writable
      path="/pages/p-col-drag"
      status="ready"
    />,
  )

  await view.findByTestId('page-empty-block-columns')
  const live = getLivePageEditor()
  assert.ok(live)

  live.commands.setContent({
    type: 'doc',
    content: [
      {
        type: 'columns',
        attrs: { ratios: [1, 1, 1, 1] },
        content: [
          { type: 'column', content: [{ type: 'paragraph', content: [{ type: 'text', text: '好好好的' }] }] },
          { type: 'column', content: [{ type: 'paragraph', content: [{ type: 'text', text: '你好吗？' }] }] },
          { type: 'column', content: [{ type: 'paragraph' }] },
          { type: 'column', content: [{ type: 'paragraph' }] },
        ],
      },
      { type: 'paragraph', content: [{ type: 'text', text: '你好的' }] },
    ],
  })

  await waitFor(() => {
    assert.equal(view.container.querySelectorAll('[data-column]').length, 4)
  })

  // 1. Move bottom paragraph "你好的" into empty Column 3 (index 2)
  let bottomPos = -1
  live.state.doc.forEach((node, pos) => {
    if (node.type.name === 'paragraph' && node.textContent === '你好的') bottomPos = pos
  })
  assert.ok(bottomPos > 0)
  assert.equal(beginHandleDrag(live, bottomPos, null), true)
  const colsBefore = [...view.container.querySelectorAll('[data-column]')] as HTMLElement[]
  const slice1 = live.view.dragging!.slice
  const fakeEvent1 = { target: colsBefore[2], clientX: 0, clientY: 0 } as unknown as DragEvent
  assert.equal(handleColumnsDrop(live.view, fakeEvent1, slice1, true), true)

  const columnsAfter1 = live.state.doc.firstChild!
  assert.equal(columnsAfter1.type.name, 'columns')
  assert.equal(columnsAfter1.childCount, 4)
  assert.equal(columnsAfter1.child(2).childCount, 1, 'replaces empty placeholder paragraph instead of leaving blank line')
  assert.equal(columnsAfter1.child(2).textContent, '你好的')
  const trailingAfter1 = live.state.doc.childCount > 1 ? live.state.doc.child(1) : null
  assert.equal(trailingAfter1 ? trailingAfter1.textContent : '', '', 'removed moved paragraph from below columns')

  // 2. Move sole block "好好好的" from Column 1 (index 0) into empty Column 4 (index 3)
  const col1BlockPos = 2 // columns(0) -> column0(1) -> paragraph(2)
  assert.equal(beginHandleDrag(live, col1BlockPos, null), true)
  const colsMid = [...view.container.querySelectorAll('[data-column]')] as HTMLElement[]
  const slice2 = live.view.dragging!.slice
  const fakeEvent2 = { target: colsMid[3], clientX: 0, clientY: 0 } as unknown as DragEvent
  assert.equal(handleColumnsDrop(live.view, fakeEvent2, slice2, true), true)

  const columnsAfter2 = live.state.doc.firstChild!
  assert.equal(columnsAfter2.childCount, 4, 'preserves all 4 columns when moving sole block out of Column 1')
  assert.equal(columnsAfter2.child(0).textContent, '', 'Column 1 kept intact with clean empty paragraph')
  assert.equal(columnsAfter2.child(3).textContent, '好好好的')
})

test('RecordEditor real DOM dragover/drop moves paragraph below database+columns into empty column and handles divider drop', async () => {
  const view = render(
    <RecordEditor
      record={{ id: 'p-col-real-dnd', title: '真实拖拽分栏' }}
      field="body"
      spec={{ type: 'file', writable: true }}
      value=""
      writable
      path="/pages/p-col-real-dnd"
      status="ready"
    />,
  )

  await view.findByTestId('page-empty-block-columns')
  const live = getLivePageEditor()
  assert.ok(live)

  live.commands.setContent({
    type: 'doc',
    content: [
      {
        type: 'editorBlock',
        attrs: { kind: 'database', plugin: 'page-database', id: 'db112233', data: { title: '未命名数据库' } },
      },
      {
        type: 'columns',
        attrs: { ratios: [1, 1] },
        content: [
          { type: 'column', content: [{ type: 'paragraph' }] },
          { type: 'column', content: [{ type: 'paragraph' }] },
        ],
      },
      { type: 'paragraph', content: [{ type: 'text', text: 'de de de' }] },
      { type: 'paragraph', content: [{ type: 'text', text: 'on divider' }] },
    ],
  })

  await waitFor(() => {
    assert.equal(view.container.querySelectorAll('[data-column]').length, 2)
    assert.ok(view.container.querySelector('[data-testid="columns-divider-0"]'))
  })

  const makeEvent = (type: 'dragenter' | 'dragover' | 'drop', clientX: number, clientY: number) => {
    const ev = new Event(type, { bubbles: true, cancelable: true }) as unknown as DragEvent
    const dt = { dropEffect: 'none', effectAllowed: 'move', files: [], types: ['text/plain'], getData: () => '' }
    Object.defineProperty(ev, 'clientX', { value: clientX })
    Object.defineProperty(ev, 'clientY', { value: clientY })
    Object.defineProperty(ev, 'dataTransfer', { value: dt })
    return { ev, dt }
  }

  // 1. Drag "de de de" into empty Column 1 via real DOM dragenter -> dragover -> drop on inner <p>
  let paraPos = -1
  live.state.doc.forEach((node, pos) => {
    if (node.type.name === 'paragraph' && node.textContent === 'de de de') paraPos = pos
  })
  assert.ok(paraPos > 0)
  assert.equal(beginHandleDrag(live, paraPos, null), true)
  // Collapse selection to simulate real-browser blur/selectionchange during drag
  live.commands.setTextSelection(paraPos + 1)

  const col0 = view.container.querySelectorAll('[data-column]')[0] as HTMLElement
  const col0P = col0.querySelector('p') ?? col0

  const origElementFromPoint = document.elementFromPoint
  document.elementFromPoint = () => null
  try {
    const { ev: enterEv, dt: enterDt } = makeEvent('dragenter', 80, 120)
    col0P.dispatchEvent(enterEv)
    assert.equal(enterEv.defaultPrevented, true)
    assert.equal(enterDt.dropEffect, 'move')

    const { ev: overEv, dt: overDt } = makeEvent('dragover', 80, 120)
    col0P.dispatchEvent(overEv)
    assert.equal(overEv.defaultPrevented, true)
    assert.equal(overDt.dropEffect, 'move')
  } finally {
    document.elementFromPoint = origElementFromPoint
  }

  const { ev: dropEv } = makeEvent('drop', 80, 120)
  col0P.dispatchEvent(dropEv)
  assert.equal(dropEv.defaultPrevented, true)

  const columnsAfter1 = live.state.doc.child(1)
  assert.equal(columnsAfter1.type.name, 'columns')
  assert.equal(columnsAfter1.child(0).textContent, 'de de de')
  assert.equal(
    live.getJSON().content?.some((n) => n.type === 'paragraph' && JSON.stringify(n).includes('de de de')),
    false,
    'moved paragraph removed from top-level doc',
  )

  // 2. Drag "on divider" onto .page-columns-divider ([data-biu-ignore]) near Column 2
  let divParaPos = -1
  live.state.doc.forEach((node, pos) => {
    if (node.type.name === 'paragraph' && node.textContent === 'on divider') divParaPos = pos
  })
  assert.ok(divParaPos > 0)
  assert.equal(beginHandleDrag(live, divParaPos, null), true)

  const colsNow = [...view.container.querySelectorAll('[data-column]')] as HTMLElement[]
  colsNow[0]!.getBoundingClientRect = () =>
    ({ left: 0, right: 200, top: 100, bottom: 200, width: 200, height: 100, x: 0, y: 100, toJSON: () => ({}) }) as DOMRect
  colsNow[1]!.getBoundingClientRect = () =>
    ({ left: 224, right: 424, top: 100, bottom: 200, width: 200, height: 100, x: 224, y: 100, toJSON: () => ({}) }) as DOMRect

  const divider = view.container.querySelector('[data-testid="columns-divider-0"]') as HTMLElement
  const { ev: divDropEv } = makeEvent('drop', 220, 150)
  divider.dispatchEvent(divDropEv)
  assert.equal(divDropEv.defaultPrevented, true)

  const columnsAfter2 = live.state.doc.child(1)
  assert.equal(columnsAfter2.child(1).textContent, 'on divider')
})

test('PageBlockHandle stays mounted through mouseleave during an active dragstart..drop into a column', async () => {
  const view = render(
    <RecordEditor
      record={{ id: 'p-handle-drag-stay', title: '把手拖拽保持挂载' }}
      field="body"
      spec={{ type: 'file', writable: true }}
      value=""
      writable
      path="/pages/p-handle-drag-stay"
      status="ready"
    />,
  )

  await view.findByTestId('page-empty-block-columns')
  const live = getLivePageEditor()
  assert.ok(live)

  live.commands.setContent({
    type: 'doc',
    content: [
      {
        type: 'columns',
        attrs: { ratios: [1, 1] },
        content: [
          { type: 'column', content: [{ type: 'paragraph' }] },
          { type: 'column', content: [{ type: 'paragraph' }] },
        ],
      },
      { type: 'paragraph', content: [{ type: 'text', text: 'drag me' }] },
    ],
  })

  await waitFor(() => {
    assert.equal(view.container.querySelectorAll('[data-column]').length, 2)
  })

  let paraPos = -1
  live.state.doc.forEach((node, pos) => {
    if (node.type.name === 'paragraph' && node.textContent === 'drag me') paraPos = pos
  })
  assert.ok(paraPos > 0)

  const wrap = view.container.querySelector('.page-editor') as HTMLElement
  const origPosAtCoords = live.view.posAtCoords.bind(live.view)
  const origElementFromPoint = document.elementFromPoint
  live.view.posAtCoords = () => ({ pos: paraPos + 1, inside: paraPos })
  document.elementFromPoint = () => live.view.nodeDOM(paraPos) as Element
  try {
    fireEvent.mouseMove(wrap, { clientX: 60, clientY: 200 })
    const grip = await view.findByTestId('page-block-handle-grip')

    // Start dragging from the real grip button
    fireEvent.dragStart(grip, {
      dataTransfer: { effectAllowed: 'none', setData() {} },
    })
    assert.ok(live.view.dragging?.slice)

    // Firing mouseleave on editor wrap while dragging must NOT unmount the handle
    fireEvent.mouseLeave(wrap)
    await new Promise((r) => setTimeout(r, 260))
    assert.ok(view.queryByTestId('page-block-handle-grip'), 'handle grip remains mounted while dragging')

    // Drop onto column 1
    const col0 = view.container.querySelectorAll('[data-column]')[0] as HTMLElement
    const dropEv = new Event('drop', { bubbles: true, cancelable: true }) as unknown as DragEvent
    Object.defineProperty(dropEv, 'clientX', { value: 50 })
    Object.defineProperty(dropEv, 'clientY', { value: 50 })
    Object.defineProperty(dropEv, 'dataTransfer', {
      value: { dropEffect: 'move', effectAllowed: 'move', files: [], types: ['text/plain'], getData: () => '' },
    })
    col0.dispatchEvent(dropEv)
    assert.equal(dropEv.defaultPrevented, true)

    fireEvent.dragEnd(grip)
    assert.equal(live.state.doc.firstChild!.child(0).textContent, 'drag me')
  } finally {
    live.view.posAtCoords = origPosAtCoords
    document.elementFromPoint = origElementFromPoint
  }
})

test('isEditorDocEmpty treats even a single space or extra empty paragraph as non-empty', () => {
  const editor = new Editor({
    extensions: recordEditorExtensions(),
    content: '',
  })
  try {
    assert.equal(isEditorDocEmpty(editor), true)

    editor.commands.insertContent(' ')
    assert.equal(isEditorDocEmpty(editor), false)

    editor.commands.setContent({ type: 'doc', content: [{ type: 'paragraph' }, { type: 'paragraph' }] })
    assert.equal(isEditorDocEmpty(editor), false)

    editor.commands.setContent({ type: 'doc', content: [{ type: 'paragraph' }] })
    assert.equal(isEditorDocEmpty(editor), true)
  } finally {
    editor.destroy()
  }
})

test('RecordEditor hides EmptyPageImportBar when cursor enters editor body or user types whitespace', async () => {
  const view = render(
    <RecordEditor
      record={{ id: 'p-focus', title: '未命名页面' }}
      field="body"
      spec={{ type: 'file', writable: true }}
      value=""
      writable
      path="/pages/p-focus"
      status="ready"
    />,
  )

  await view.findByTestId('page-empty-import')
  const docEl = view.container.querySelector('.page-editor-doc') as HTMLElement
  assert.equal(docEl.getAttribute('data-empty-import'), '1')
  const prose = view.container.querySelector('.ProseMirror') as HTMLElement
  assert.ok(prose, 'ProseMirror DOM exists')

  // Moving cursor / focus into the editor body hides the starter menu immediately
  fireEvent.focus(prose)
  await waitFor(() => {
    assert.equal(view.queryByTestId('page-empty-import') === null, true)
    assert.equal(docEl.getAttribute('data-empty-import'), null)
  })

  // Blurring back out while still completely empty restores it
  fireEvent.blur(prose)
  await view.findByTestId('page-empty-import')
  assert.equal(docEl.getAttribute('data-empty-import'), '1')

  // Typing even a single space hides it permanently (even after blurring out)
  const live = getLivePageEditor()
  assert.ok(live, 'live editor registered')
  fireEvent.focus(prose)
  live.commands.insertContent(' ')
  fireEvent.blur(prose)
  await waitFor(() => {
    assert.equal(view.queryByTestId('page-empty-import') === null, true)
  })
})

test('clicking Ask AI to write opens InlineEditPopover and keeps it open across animation frames', async () => {
  const view = render(
    <RecordEditor
      record={{ id: 'p-ai-write', title: '未命名页面' }}
      field="body"
      spec={{ type: 'file', writable: true }}
      value=""
      writable
      path="/pages/p-ai-write"
      status="ready"
    />,
  )

  const aiBtn = await view.findByTestId('page-empty-import-ai')
  fireEvent.mouseDown(aiBtn)
  fireEvent.click(aiBtn)

  await view.findByTestId('editor-inline-edit')
  assert.equal(view.queryByTestId('page-empty-import') === null, true)

  // Flush animation frames & microtasks to ensure delayed editor focus never dismisses the popover
  await new Promise((resolve) => setTimeout(resolve, 40))
  assert.ok(view.queryByTestId('editor-inline-edit'), 'InlineEditPopover remains open after rAF')
})
