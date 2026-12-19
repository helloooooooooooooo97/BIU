import { test } from 'vitest'
import assert from 'node:assert/strict'
import { Editor } from '@tiptap/core'
import {
  HANDLE_RAIL,
  beginHandleDrag,
  deleteHandleBlock,
  duplicateHandleBlock,
  handleBlockFromDom,
  handleLeftForBlock,
  handleRailLeft,
  isPointerInHandleCorridor,
  isSlideInnerBlock,
  visibleHandleEl,
  insertParagraphAfter,
  insertParagraphBefore,
  resolveHandleBlock,
} from './page-block-handle.ts'
import { recordEditorExtensions } from './kit.ts'

function editorOf(markdown: string) {
  return new Editor({
    extensions: recordEditorExtensions(),
    content: markdown,
    contentType: 'markdown',
  })
}

test('resolveHandleBlock picks top-level paragraph', () => {
  const editor = editorOf('你好\n\n世界')
  const first = editor.state.doc.child(0)
  const $pos = editor.state.doc.resolve(2)
  const found = resolveHandleBlock($pos)
  assert.ok(found)
  assert.equal(found!.pos, 0)
  assert.equal(found!.node.type.name, 'paragraph')
  assert.equal(found!.node.textContent, first.textContent)
  editor.destroy()
})

test('resolveHandleBlock picks listItem inside a list', () => {
  const editor = editorOf('- 甲\n- 乙')
  let itemPos = -1
  editor.state.doc.descendants((node, pos) => {
    if (itemPos < 0 && node.type.name === 'listItem') itemPos = pos
  })
  assert.ok(itemPos >= 0)
  const $pos = editor.state.doc.resolve(itemPos + 2)
  const found = resolveHandleBlock($pos)
  assert.ok(found)
  assert.equal(found!.node.type.name, 'listItem')
  editor.destroy()
})

test('insert before / after / duplicate / delete a paragraph', () => {
  const editor = editorOf('第一段\n\n第二段')
  const firstText = editor.state.doc.child(0).textContent
  insertParagraphBefore(editor, 0)
  assert.equal(editor.state.doc.child(0).textContent, '')
  assert.equal(editor.state.doc.child(1).textContent, firstText)

  const firstPos = editor.state.doc.child(0).nodeSize
  const firstNode = editor.state.doc.child(1)
  insertParagraphAfter(editor, firstPos, firstNode)
  assert.equal(editor.state.doc.child(2).textContent, '')

  duplicateHandleBlock(editor, firstPos, firstNode)
  const texts: string[] = []
  for (let i = 0; i < editor.state.doc.childCount; i++) texts.push(editor.state.doc.child(i).textContent)
  assert.equal(texts.filter((t) => t === firstText).length, 2)

  deleteHandleBlock(editor, 0, editor.state.doc.child(0))
  assert.notEqual(editor.state.doc.child(0).textContent, '')
  editor.destroy()
})

test('resolveHandleBlock picks pageBlock atom at the gap beside it', () => {
  const editor = editorOf(`:::editorBlock {kind=sandbox plugin=page-sandbox}
{"html":"<p>hi</p>"}
:::
`)
  let blockPos = -1
  let blockSize = 0
  editor.state.doc.descendants((node, pos) => {
    if (node.type.name === 'editorBlock') {
      blockPos = pos
      blockSize = node.nodeSize
    }
  })
  assert.ok(blockPos >= 0)
  const atStart = resolveHandleBlock(editor.state.doc.resolve(blockPos))
  assert.equal(atStart?.node.type.name, 'editorBlock')
  assert.equal(atStart?.pos, blockPos)
  const after = resolveHandleBlock(editor.state.doc.resolve(blockPos + blockSize))
  assert.equal(after?.node.type.name, 'editorBlock')
  assert.equal(after?.pos, blockPos)
  editor.destroy()
})

test('handleBlockFromDom maps a nested iframe back to the pageBlock atom', () => {
  const host = document.createElement('div')
  document.body.append(host)
  const editor = new Editor({
    element: host,
    extensions: recordEditorExtensions(),
    content: `:::editorBlock {kind=sandbox plugin=page-sandbox}
{"html":"<p>hi</p>"}
:::
`,
    contentType: 'markdown',
  })
  const foundHole: { el: HTMLElement | null } = { el: null }
  editor.state.doc.descendants((node, pos) => {
    if (node.type.name !== 'editorBlock' || foundHole.el) return
    const raw = editor.view.nodeDOM(pos)
    foundHole.el = visibleHandleEl(raw instanceof Node ? raw : null)
  })
  const hole = foundHole.el
  assert.ok(hole instanceof HTMLElement)
  hole.classList.add('page-block')
  hole.setAttribute('data-page-block', 'sandbox')
  const iframe = document.createElement('iframe')
  hole.append(iframe)
  const found = handleBlockFromDom(editor, iframe)
  assert.equal(found?.node.type.name, 'editorBlock')
  editor.destroy()
  host.remove()
})

test('beginHandleDrag selects a table as a node and marks move', () => {
  const editor = editorOf(`:::editorBlock {kind=sandbox plugin=page-sandbox id=ab12cd34}
{"file":"assets/a.isx"}
:::
`)
  let blockPos = -1
  editor.state.doc.descendants((node, pos) => {
    if (blockPos < 0 && node.type.name === 'editorBlock') blockPos = pos
  })
  assert.ok(blockPos >= 0)
  const transfer = { effectAllowed: 'copy', setData() {} }
  assert.equal(beginHandleDrag(editor, blockPos, transfer), true)
  assert.equal(editor.state.selection.constructor.name, 'NodeSelection')
  assert.equal(editor.view.dragging?.move, true)
  assert.equal(transfer.effectAllowed, 'copyMove')
  editor.destroy()
})

test('beginHandleDrag on a text paragraph stores NodeSelection, copyMove effectAllowed, and HTML/plain data', () => {
  const editor = editorOf('First\n\nde de de')
  let paraPos = -1
  let paraSize = 0
  editor.state.doc.forEach((node, pos) => {
    if (node.type.name === 'paragraph' && node.textContent === 'de de de') {
      paraPos = pos
      paraSize = node.nodeSize
    }
  })
  assert.ok(paraPos > 0)
  const stored: Record<string, string> = {}
  const transfer = {
    effectAllowed: 'copy',
    setData(type: string, data: string) {
      stored[type] = data
    },
  }
  assert.equal(beginHandleDrag(editor, paraPos, transfer), true)
  const dragging = editor.view.dragging as unknown as {
    slice: { openStart: number; openEnd: number; content: { childCount: number; firstChild: { type: { name: string }; textContent: string } | null } }
    move: boolean
    node?: { from: number; to: number }
    from?: number
    to?: number
  }
  assert.equal(dragging.move, true)
  assert.equal(dragging.slice.openStart, 0)
  assert.equal(dragging.slice.openEnd, 0)
  assert.equal(dragging.slice.content.childCount, 1)
  assert.equal(dragging.slice.content.firstChild?.type.name, 'paragraph')
  assert.equal(dragging.slice.content.firstChild?.textContent, 'de de de')
  assert.equal(dragging.node?.from, paraPos)
  assert.equal(dragging.node?.to, paraPos + paraSize)
  assert.equal(dragging.from, paraPos)
  assert.equal(dragging.to, paraPos + paraSize)
  assert.equal(transfer.effectAllowed, 'copyMove')
  assert.equal(stored['text/plain'], 'de de de')
  assert.match(stored['text/html'] ?? '', /de de de/)
  editor.destroy()
})

test('beginHandleDrag drags all selected blocks together when an active multi-block TextSelection covers the handle block', async () => {
  const { TextSelection } = await import('@tiptap/pm/state')
  const editor = editorOf('的的的的的的\n\n的的的\n\nUnselected')
  const p0 = editor.state.doc.child(0)
  const p1 = editor.state.doc.child(1)
  const sel = TextSelection.create(editor.state.doc, 1, p0.nodeSize + p1.nodeSize - 1)
  editor.view.dispatch(editor.state.tr.setSelection(sel))

  const stored: Record<string, string> = {}
  const transfer = {
    effectAllowed: 'none',
    setData(type: string, data: string) {
      stored[type] = data
    },
  }
  assert.equal(beginHandleDrag(editor, 0, transfer), true)
  const dragging = editor.view.dragging as unknown as {
    slice: { openStart: number; openEnd: number; content: { childCount: number; child: (i: number) => { textContent: string } } }
    move: boolean
    from?: number
    to?: number
  }
  assert.equal(dragging.move, true)
  assert.equal(dragging.slice.openStart, 0)
  assert.equal(dragging.slice.openEnd, 0)
  assert.equal(dragging.slice.content.childCount, 2)
  assert.equal(dragging.slice.content.child(0).textContent, '的的的的的的')
  assert.equal(dragging.slice.content.child(1).textContent, '的的的')
  assert.equal(dragging.from, 0)
  assert.equal(dragging.to, p0.nodeSize + p1.nodeSize)
  assert.equal(transfer.effectAllowed, 'copyMove')
  assert.equal(stored['text/plain'], '的的的的的的\n的的的')
  editor.destroy()
})

test('handleRailLeft is the same for indented list boxes and top-level paragraphs', () => {
  const hostLeft = 40
  const contentLeft = 40
  const paragraphBoxLeft = 40
  const listItemBoxLeft = 64
  assert.equal(handleRailLeft(hostLeft, contentLeft), contentLeft - hostLeft - HANDLE_RAIL)
  assert.equal(handleRailLeft(hostLeft, contentLeft), handleRailLeft(hostLeft, contentLeft))
  assert.notEqual(paragraphBoxLeft - hostLeft - HANDLE_RAIL, listItemBoxLeft - hostLeft - HANDLE_RAIL)
  assert.equal(handleRailLeft(hostLeft, contentLeft), paragraphBoxLeft - hostLeft - HANDLE_RAIL)
  assert.notEqual(handleRailLeft(hostLeft, contentLeft), listItemBoxLeft - hostLeft - HANDLE_RAIL)
})

test('resolveHandleBlock picks the inner slide block, not only the card', () => {
  const editor = editorOf(`:::slide {layout=stack}

:::cell
里面
:::

:::
`)
  let inside = -1
  editor.state.doc.descendants((node, pos) => {
    if (inside < 0 && node.isText && node.text === '里面') inside = pos
  })
  assert.ok(inside >= 0)
  const found = resolveHandleBlock(editor.state.doc.resolve(inside))
  assert.equal(found?.node.type.name, 'paragraph')
  assert.equal(found?.node.textContent, '里面')
  assert.equal(isSlideInnerBlock(editor.state.doc, found!.pos, found!.node.type.name), true)
  assert.equal(handleLeftForBlock({ hostLeft: 0, contentLeft: 40, boxLeft: 120, nested: true }), 120 - HANDLE_RAIL)
  editor.destroy()
})

test('visibleHandleEl prefers the inner page-block, not the renderer shell', () => {
  const outer = document.createElement('div')
  outer.className = 'page-block react-renderer'
  const inner = document.createElement('div')
  inner.className = 'page-block'
  inner.setAttribute('data-page-block', 'sandbox')
  outer.append(inner)
  assert.equal(visibleHandleEl(outer), inner)
  const para = document.createElement('p')
  assert.equal(visibleHandleEl(para), para)
  const shell = document.createElement('div')
  shell.className = 'react-renderer node-slide'
  const card = document.createElement('div')
  card.setAttribute('data-slide', '')
  shell.append(card)
  assert.equal(visibleHandleEl(shell), card)
})

test('page block handle x uses the editor rail, not the node box', async () => {
  const { readFile } = await import('node:fs/promises')
  const { resolve } = await import('node:path')
  const src = await readFile(resolve(import.meta.dirname, './page-block-handle.tsx'), 'utf8')
  assert.match(src, /handleLeftForBlock/)
  assert.match(src, /isSlideInnerBlock/)
  assert.doesNotMatch(src, /coordsAtPos|lineCoords|gripTop/)
})

test('block handle menu puts an icon before each action', async () => {
  const { readFile } = await import('node:fs/promises')
  const { resolve } = await import('node:path')
  const src = await readFile(resolve(import.meta.dirname, './page-block-handle.tsx'), 'utf8')
  const css = await readFile(resolve(import.meta.dirname, './editor.css'), 'utf8')
  assert.match(src, /<ArrowUpIcon[\s\S]*handle\.insertAbove/)
  assert.match(src, /<ArrowDownIcon[\s\S]*handle\.insertBelow/)
  assert.match(src, /<Square2StackIcon[\s\S]*handle\.duplicate/)
  assert.match(src, /<TrashIcon[\s\S]*handle\.delete/)
  assert.match(css, /\.page-block-handle-menu button\{[^}]*display:\s*flex/)
  assert.match(css, /\.page-block-handle-menu button\{[^}]*gap:\s*6px/)
  assert.match(css, /\.page-block-handle-menu button\{[^}]*font-size:var\(--biu-font-size-4\)/)
  assert.match(css, /\.page-block-handle-menu button\{[^}]*font-weight:var\(--biu-font-weight-medium\)/)
  assert.match(css, /\.page-block-handle-menu button\{[^}]*color:var\(--biu-color-text-muted\)/)
  assert.match(css, /\.page-block-handle-menu button svg\{[^}]*width:16px;height:16px/)
  assert.match(css, /\.page-block-handle-menu button svg\{[^}]*color:var\(--biu-color-icon\)/)
  assert.match(css, /html:not\(\.dark\) \.page-block-handle-menu button[\s\S]*color:var\(--biu-color-text-muted\)/)
  assert.match(css, /html:not\(\.dark\) \.page-block-handle-menu button svg[\s\S]*color:var\(--biu-color-icon\)/)
})

test('page block handle grip forwards dragend to editor.view.dom so prosemirror-dropcursor clears immediately', async () => {
  const { readFile } = await import('node:fs/promises')
  const { resolve } = await import('node:path')
  const src = await readFile(resolve(import.meta.dirname, './page-block-handle.tsx'), 'utf8')
  assert.match(src, /editor\.view\.dom\.dispatchEvent\(new Event\('dragend',\s*\{\s*bubbles:\s*false\s*\}\)\)/)
})

test('isPointerInHandleCorridor keeps column 2 handle locked across the gap to the grip button without stealing column 1', async () => {
  // Host starts at x=100, y=50; column 2 paragraph starts at x=428 -> handleLeft = 428 - 100 - 28 = 300
  const base = {
    hostLeft: 100,
    hostTop: 50,
    handleLeft: 300,
    handleTop: 40,
    handleHeight: 26,
  }
  // Moving left from col 2 paragraph (x=428) across the 3px gap (x=426) toward the grip (x=414) stays locked
  assert.equal(isPointerInHandleCorridor({ ...base, clientX: 428, clientY: 100 }), true)
  assert.equal(isPointerInHandleCorridor({ ...base, clientX: 426, clientY: 100 }), true)
  assert.equal(isPointerInHandleCorridor({ ...base, clientX: 414, clientY: 100 }), true)
  assert.equal(isPointerInHandleCorridor({ ...base, clientX: 400, clientY: 100 }), true)
  // Moving past the divider into column 1 (x=395) releases the lock immediately
  assert.equal(isPointerInHandleCorridor({ ...base, clientX: 395, clientY: 100 }), false)
  // Moving vertically onto another block above/below releases the lock immediately
  assert.equal(isPointerInHandleCorridor({ ...base, clientX: 414, clientY: 85 }), false)
  assert.equal(isPointerInHandleCorridor({ ...base, clientX: 414, clientY: 122 }), false)

  // Verify non-first columns reserve 28px total space to the right of the divider (gap/2 = 14px + padding-left = 14px)
  const { readFile } = await import('node:fs/promises')
  const { resolve } = await import('node:path')
  const css = await readFile(resolve(import.meta.dirname, './editor.css'), 'utf8')
  assert.match(css, /\.page-editor \.page-columns-grid\{[^}]*gap:28px/)
  assert.match(css, /\.page-editor \[data-column\]:not\(:first-child\)\{padding-left:14px\}/)
})

test('resolveHandleBlockPick resolves PickRef for editorBlock targets and returns null for regular paragraphs', async () => {
  const { resolveHandleBlockPick } = await import('./page-block-handle.tsx')
  const wrapper = document.createElement('div')
  wrapper.setAttribute('data-biu-path', '/pages/demo-page')
  const host = document.createElement('div')
  wrapper.append(host)
  document.body.append(wrapper)
  const editor = new Editor({
    element: host,
    extensions: recordEditorExtensions(),
    content: [
      '普通段落',
      '',
      ':::editorBlock {kind=sandbox plugin=page-sandbox id=blk12345}',
      '{"title":"自定义视图块"}',
      ':::',
    ].join('\n'),
    contentType: 'markdown',
  })
  try {
    const paraTarget = { pos: 0, node: editor.state.doc.child(0) }
    assert.equal(resolveHandleBlockPick(editor, paraTarget), null)

    let blockTarget: { pos: number; node: typeof paraTarget.node } | null = null
    editor.state.doc.descendants((node, pos) => {
      if (node.type.name === 'editorBlock') blockTarget = { pos, node }
    })
    assert.ok(blockTarget)
    const pick = resolveHandleBlockPick(editor, blockTarget!)
    assert.ok(pick)
    assert.equal(pick!.kind, 'block')
    assert.equal(pick!.label, '自定义视图块')
    assert.equal(pick!.plugin, 'page-sandbox')
    assert.match(pick!.path ?? '', /^\/editor-blocks\//)
    assert.ok(pick!.id.includes('blk12345'))
  } finally {
    editor.destroy()
    wrapper.remove()
  }
})
