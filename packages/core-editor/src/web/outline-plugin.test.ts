/** @vitest-environment jsdom */
import { createElement } from 'react'
import { afterEach, test } from 'vitest'
import assert from 'node:assert/strict'
import { cleanup, render, waitFor } from '@testing-library/react'
import { Editor } from '@tiptap/core'
import { EditorContent } from '@tiptap/react'
import { patchRecordViewCatalog } from '@biu/core-file-system/record-view-catalog'
import { recordEditorExtensions } from './kit.ts'
import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { PAGE_VIEW_EVENT } from './editor-view-state.ts'
import { PageBlockHandle } from './page-block-handle.tsx'
import {
  EDITOR_RECORD_CONTEXT_META,
  setEditorFilterContext,
  tryReadHostFromMountedView as tryReadFilterHost,
} from './filter-plugin.ts'
import {
  collapsedOutlineIndices,
  listFoldableItems,
  listOutlineBlocks,
  outlineFoldGutterHit,
  setEditorOutlineContext,
  tryReadHostFromMountedView as tryReadOutlineHost,
} from './outline-plugin.ts'

afterEach(() => {
  cleanup()
})

test('outline indents h2/h3 and body under the last heading', () => {
  const editor = new Editor({
    extensions: recordEditorExtensions(),
    content: '# One\n\nbody\n\n## Two\n\nmore\n\n### Three\n\nend',
    contentType: 'markdown',
  })
  const blocks = listOutlineBlocks(editor.state.doc)
  const heads = blocks.filter((item) => item.heading)
  assert.equal(heads[0]?.level, 1)
  assert.equal(heads[0]?.depth, 0)
  assert.equal(heads[1]?.level, 2)
  assert.equal(heads[1]?.depth, 1)
  assert.equal(heads[2]?.level, 3)
  assert.equal(heads[2]?.depth, 2)
  const underH1 = blocks.find((item) => !item.heading && item.depth === 1)
  const underH3 = blocks.find((item) => !item.heading && item.depth === 3)
  assert.ok(underH1)
  assert.ok(underH3)
  editor.destroy()
})

test('outline keeps quote and code at the heading nest depth', () => {
  const editor = new Editor({
    extensions: recordEditorExtensions(),
    content: '## Two\n\n> quote\n\n```\ncode\n```\n',
    contentType: 'markdown',
  })
  const blocks = listOutlineBlocks(editor.state.doc)
  const kinds = [...editor.state.doc.content.content].map((node) => node.type.name)
  const quote = blocks[kinds.indexOf('blockquote')]
  const code = blocks[kinds.indexOf('codeBlock')]
  assert.equal(quote?.heading, false)
  assert.equal(quote?.depth, 2)
  assert.equal(code?.heading, false)
  assert.equal(code?.depth, 2)
  editor.destroy()
})

test('folding a heading hides quote and code until the next heading', () => {
  const editor = new Editor({
    extensions: recordEditorExtensions(),
    content: '## Two\n\n> quote\n\n```\ncode\n```\n\n# Next\n\nkeep',
    contentType: 'markdown',
  })
  const blocks = listOutlineBlocks(editor.state.doc).map((item, index) => ({
    ...item,
    id: item.id || `b${index}`,
  }))
  const head = blocks.find((item) => item.heading && item.level === 2)
  assert.ok(head)
  const hide = collapsedOutlineIndices(blocks, new Set([head.id]))
  const kinds = [...editor.state.doc.content.content].map((node) => node.type.name)
  assert.ok(hide.has(kinds.indexOf('blockquote')))
  assert.ok(hide.has(kinds.indexOf('codeBlock')))
  assert.equal(hide.has(kinds.lastIndexOf('heading')), false)
  editor.destroy()
})

test('folding a heading hides until the next same-or-higher heading', () => {
  const blocks = [
    { heading: true, level: 1, id: 'a' },
    { heading: false, level: 0, id: 'p1' },
    { heading: true, level: 2, id: 'b' },
    { heading: false, level: 0, id: 'p2' },
    { heading: true, level: 1, id: 'c' },
    { heading: false, level: 0, id: 'p3' },
  ]
  const hide = collapsedOutlineIndices(blocks, new Set(['a']))
  assert.deepEqual([...hide], [1, 2, 3])
})

test('nested list items can fold', () => {
  const editor = new Editor({
    extensions: recordEditorExtensions(),
    content: '- a\n  - b\n- c\n\n1. d\n   1. e',
    contentType: 'markdown',
  })
  const items = listFoldableItems(editor.state.doc)
  assert.equal(items.length, 2)
  editor.destroy()
})

test('outline fold lives on the heading node, not an inline widget', async () => {
  const host = document.createElement('div')
  host.dataset.pageRecord = 'outline-node-test'
  host.dataset.pagePath = '/pages/outline-node-test'
  document.body.appendChild(host)
  patchRecordViewCatalog('/pages', 'outline-node-test', { contentViewId: 'outline' })
  const editor = new Editor({
    element: host,
    extensions: recordEditorExtensions(),
    content: '# Section One\n\nBody paragraph',
    contentType: 'markdown',
  })
  try {
    await new Promise((r) => setTimeout(r, 0))
    // Assign a blockId on the heading node so outline fold tracks it, then recalculate decorations
    editor.view.dispatch(editor.state.tr.setNodeMarkup(0, undefined, { ...editor.state.doc.firstChild!.attrs, blockId: 'h1-id' }))
    const heading = host.querySelector<HTMLElement>('h1.page-outline-heading')
    assert.ok(heading, 'heading should carry .page-outline-heading node decoration')
    assert.match(heading.dataset.outlineId ?? '', /^[a-f0-9]{8}$/i)
    assert.equal(heading.dataset.outlineFolded, 'false')
    assert.equal(heading.querySelector('.ProseMirror-widget'), null)

    heading.style.setProperty('--page-outline-icon', '14px')
    heading.style.setProperty('--page-outline-gap', '8px')
    heading.getBoundingClientRect = () =>
      ({ left: 40, top: 10, right: 240, bottom: 34, width: 200, height: 24, x: 40, y: 10, toJSON() {} })
    heading.dispatchEvent(new MouseEvent('mousedown', { bubbles: true, cancelable: true, clientX: 20, clientY: 16 }))
    assert.equal(host.querySelector<HTMLElement>('h1.page-outline-heading')?.dataset.outlineFolded, 'true')
  } finally {
    editor.destroy()
    host.remove()
  }
})

test('fold gutter is left of the heading box', () => {
  const heading = document.createElement('h1')
  heading.style.position = 'absolute'
  heading.style.left = '40px'
  heading.style.top = '10px'
  heading.style.width = '200px'
  heading.style.height = '24px'
  heading.style.setProperty('--page-outline-icon', '14px')
  heading.style.setProperty('--page-outline-gap', '8px')
  document.body.appendChild(heading)
  heading.getBoundingClientRect = () => ({ left: 40, top: 10, right: 240, bottom: 34, width: 200, height: 24, x: 40, y: 10, toJSON() {} })
  assert.equal(outlineFoldGutterHit(heading, { clientX: 20, clientY: 16 }), true)
  assert.equal(outlineFoldGutterHit(heading, { clientX: 48, clientY: 16 }), false)
  heading.remove()
})

test('editor motion styles keep compositor-only transitions and reduced-motion guard', async () => {
  const css = readFileSync(resolve(import.meta.dirname, './editor.css'), 'utf8')
  assert.match(css, /padding:6px 0 max\(120px,24vh\)/)
  assert.match(css, /@keyframes page-placeholder-in/)
  assert.match(css, /animation:page-placeholder-in 120ms ease 40ms both/)
  assert.match(css, /\.page-block-handle\{[^}]*transition:transform 110ms/)
  assert.match(css, /@media \(prefers-reduced-motion:reduce\)/)
  assert.doesNotMatch(css, /\.page-editor \.tiptap p\{[^}]*transition:/)

  const editor = new Editor({
    extensions: recordEditorExtensions(),
    content: 'First paragraph',
    contentType: 'markdown',
  })
  const prevElementFromPoint = document.elementFromPoint
  try {
    const view = render(
      createElement(
        'div',
        { className: 'page-editor' },
        createElement(EditorContent, { editor }),
        createElement(PageBlockHandle, { editor }),
      ),
    )
    const wrap = view.container.querySelector<HTMLElement>('.page-editor')!
    const p = view.container.querySelector<HTMLElement>('p')!
    wrap.getBoundingClientRect = () => new DOMRect(0, 0, 600, 400)
    editor.view.dom.getBoundingClientRect = () => new DOMRect(40, 20, 500, 300)
    p.getBoundingClientRect = () => new DOMRect(40, 20, 500, 28)
    document.elementFromPoint = () => p
    editor.view.posAtCoords = () => ({ pos: 1, inside: 0 })

    wrap.dispatchEvent(new MouseEvent('mousemove', { bubbles: true, clientX: 60, clientY: 30 }))
    await waitFor(() => {
      const handle = view.queryByTestId('page-block-handle')
      assert.ok(handle)
      assert.match(handle.style.transform, /^translate3d\([^,]+px, [^,]+px, 0\)$/)
    })
  } finally {
    document.elementFromPoint = prevElementFromPoint
    editor.destroy()
  }
})

test('headless editor (element: null) executes arbitrary transactions without view.dom crashes', () => {
  const editor = new Editor({
    element: null,
    extensions: recordEditorExtensions(),
    content: {
      type: 'doc',
      content: [{ type: 'paragraph', content: [{ type: 'text', text: 'hi' }] }],
    },
  })
  try {
    assert.deepEqual(tryReadFilterHost(editor), { collection: '', recordId: '' })
    assert.deepEqual(tryReadOutlineHost(editor), { collection: '', recordId: '' })

    // Insert text, delete text, toggle heading, toggle list, insert columns
    assert.equal(editor.commands.insertContent(' world'), true)
    assert.match(editor.state.doc.textContent, /hi world|worldhi/)

    const endPos = editor.state.doc.content.size - 1
    editor.view.dispatch(editor.state.tr.delete(1, Math.min(3, endPos)))

    assert.equal(editor.commands.setHeading({ level: 2 }), true)
    assert.equal(editor.state.doc.firstChild?.type.name, 'heading')

    assert.equal(editor.commands.toggleBulletList(), true)
    assert.equal(editor.state.doc.firstChild?.type.name, 'bulletList')

    assert.equal(editor.commands.insertColumns(2), true)
    let hasColumns = false
    editor.state.doc.descendants((node) => {
      if (node.type.name === 'columns') hasColumns = true
    })
    assert.equal(hasColumns, true)

    // Inject record context via helpers and shared meta, then trigger view/catalog refresh events
    patchRecordViewCatalog('/pages', 'headless-rec-1', { contentViewId: 'outline' })
    assert.equal(setEditorFilterContext(editor, { collection: '/pages', recordId: 'headless-rec-1' }), true)
    assert.equal(setEditorOutlineContext(editor, { collection: '/pages', recordId: 'headless-rec-1' }), true)
    editor.view.dispatch(
      editor.state.tr.setMeta(EDITOR_RECORD_CONTEXT_META, { collection: '/pages', recordId: 'headless-rec-1' }),
    )
    window.dispatchEvent(new Event(PAGE_VIEW_EVENT))
    patchRecordViewCatalog('/pages', 'headless-rec-1', { contentViewId: 'doc' })

    // Clear explicit context back to null without throwing
    assert.equal(setEditorFilterContext(editor, null), true)
    assert.equal(setEditorOutlineContext(editor, null), true)
    assert.equal(editor.commands.insertContent(' ok'), true)
  } finally {
    editor.destroy()
  }
})
