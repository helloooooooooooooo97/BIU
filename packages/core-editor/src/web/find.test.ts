/** @vitest-environment jsdom */
import { afterEach, test } from 'vitest'
import assert from 'node:assert/strict'
import { createElement } from 'react'
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react'
import { Editor } from '@tiptap/core'
import { NodeSelection } from '@tiptap/pm/state'
import { findInPmDoc, findRanges, htmlVisibleText, wrapFindIndex } from './find-ranges.ts'
import { applyEditorFind } from './find-plugin.ts'
import { matchesHotkey } from '@biu/biu-ui/hotkeys'
import { recordEditorExtensions } from './kit.ts'
import { EditorDetailSearch } from './editor-detail-search.tsx'
import { EDITOR_DETAIL_TOOLS } from './editor-content-views.ts'
import { patchPageFind } from './editor-view-state.ts'
import { PAGE_EDITOR_STYLE } from './style.ts'
import { TAG_TONE_ROSE } from '@biu/biu-ui/tag-chip'

afterEach(() => {
  cleanup()
  patchPageFind('find-toolbar-1', { open: false, query: '', index: 0, total: 0 })
})

test('findRanges is case-insensitive and walks every hit', () => {
  assert.deepEqual(findRanges('Hello hello HELLO', 'hello'), [
    { from: 0, to: 5 },
    { from: 6, to: 11 },
    { from: 12, to: 17 },
  ])
  assert.deepEqual(findRanges('abc', 'z'), [])
  assert.deepEqual(findRanges('abc', '  '), [])
})

test('wrapFindIndex wraps around', () => {
  assert.equal(wrapFindIndex(0, 3), 0)
  assert.equal(wrapFindIndex(3, 3), 0)
  assert.equal(wrapFindIndex(-1, 3), 2)
  assert.equal(wrapFindIndex(0, 0), 0)
})

test('findInPmDoc matches visible text positions with collapsed cursor selection so style bubble stays down', () => {
  const editor = new Editor({
    extensions: recordEditorExtensions(),
    content: '第一段\n\n你好世界\n\n你好',
    contentType: 'markdown',
  })
  const hits = findInPmDoc(editor.state.doc, '你好')
  assert.equal(hits.length, 2)
  const first = applyEditorFind(editor, '你好', 0)
  assert.equal(first.total, 2)
  assert.equal(editor.state.selection.empty, true)
  assert.equal(editor.state.selection.from, hits[0]!.from)
  assert.equal(editor.state.selection.to, hits[0]!.from)
  applyEditorFind(editor, '你好', 1)
  assert.equal(editor.state.selection.empty, true)
  assert.equal(editor.state.selection.from, hits[1]!.from)
  assert.equal(editor.state.selection.to, hits[1]!.from)
  editor.destroy()
})

test('htmlVisibleText keeps inner copy', () => {
  assert.equal(htmlVisibleText('<div>爱乐之城</div>'), '爱乐之城')
  assert.equal(htmlVisibleText('<script>x()</script><p>海报</p>'), '海报')
})

test('findInPmDoc highlights an html pageBlock once with NodeSelection, not each inner match', () => {
  const editor = new Editor({
    extensions: recordEditorExtensions(),
    content: `正文\n\n:::editorBlock {kind=sandbox plugin=page-sandbox}\n{"html":"<div>爱乐之城海报 爱乐之城</div>"}\n:::\n`,
    contentType: 'markdown',
  })
  const hits = findInPmDoc(editor.state.doc, '爱乐之城')
  assert.equal(hits.length, 1)
  assert.equal(hits[0]?.node, true)
  const next = applyEditorFind(editor, '爱乐之城', 0)
  assert.equal(next.total, 1)
  assert.equal(editor.state.selection instanceof NodeSelection, true)
  if (editor.state.selection instanceof NodeSelection) {
    assert.equal(editor.state.selection.node.type.name, 'editorBlock')
  }
  editor.destroy()
})

test('findInPmDoc matches across marks in one paragraph', () => {
  const editor = new Editor({
    extensions: recordEditorExtensions(),
    content: '前 **你好**世界 后',
    contentType: 'markdown',
  })
  const hits = findInPmDoc(editor.state.doc, '你好世界')
  assert.equal(hits.length, 1)
  applyEditorFind(editor, '你好世界', 0)
  assert.equal(editor.state.selection.empty, true)
  assert.equal(editor.state.selection.from, hits[0]!.from)
  editor.destroy()
})

test('find hotkey Mod+f matches Cmd/Ctrl+F without shift', () => {
  assert.equal(matchesHotkey(new KeyboardEvent('keydown', { key: 'f', metaKey: true }), 'Mod+f'), true)
  assert.equal(matchesHotkey(new KeyboardEvent('keydown', { key: 'f', ctrlKey: true }), 'Mod+f'), true)
  assert.equal(matchesHotkey(new KeyboardEvent('keydown', { key: 'f', metaKey: true, shiftKey: true }), 'Mod+f'), false)
})

test('page find lives inline in the detail toolbar (not a portal) with prev/next navigation', () => {
  assert.equal(EDITOR_DETAIL_TOOLS.Search, EditorDetailSearch)
  const view = render(
    createElement(EditorDetailSearch, {
      record: { id: 'find-toolbar-1', title: '测试页' },
    }),
  )
  assert.ok(view.container.querySelector('.tasks-search-wrap'))
  fireEvent.click(screen.getByRole('button', { name: '搜索' }))
  const input = screen.getByTestId('page-find')
  assert.equal(view.container.contains(input), true)
  fireEvent.change(input, { target: { value: 'hello' } })
  act(() => {
    patchPageFind('find-toolbar-1', { total: 3, index: 0 })
  })
  assert.equal(screen.getByTestId('page-find-count').textContent, '1/3')
  fireEvent.click(screen.getByRole('button', { name: '下一个' }))
  assert.equal(screen.getByTestId('page-find-count').textContent, '2/3')
  fireEvent.click(screen.getByRole('button', { name: '上一个' }))
  assert.equal(screen.getByTestId('page-find-count').textContent, '1/3')
  assert.doesNotMatch(PAGE_EDITOR_STYLE, /\.page-find-slot\{/)
  assert.doesNotMatch(PAGE_EDITOR_STYLE, /\.page-find-box\{/)
})

test('find hits use rose tag text and wash; html blocks only get a pink frame', () => {
  assert.match(PAGE_EDITOR_STYLE, new RegExp(`\\.page-find-hit\\{[^}]*color:${TAG_TONE_ROSE.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}`))
  assert.match(PAGE_EDITOR_STYLE, /color-mix\(in srgb,var\(--biu-color-ink-pink\) 22%,transparent\)/)
  assert.match(PAGE_EDITOR_STYLE, /\.page-find-hit:not\(\.page-block\)/)
  assert.match(PAGE_EDITOR_STYLE, /\.page-block\.page-find-hit\{[^}]*background:transparent/)
  assert.match(PAGE_EDITOR_STYLE, /\.page-block\.page-find-hit/)
})
