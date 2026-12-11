/** @vitest-environment jsdom */
import { createElement } from 'react'
import { afterEach, test } from 'vitest'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { cleanup, fireEvent, render } from '@testing-library/react'
import { Editor } from '@tiptap/core'
import { EditorContent } from '@tiptap/react'
import { collectClipboardImages, insertClipboardImages, pageImageMarkdown, stripPastedDataImages, uploadPageImage } from './editor-image.ts'
import { recordEditorExtensions } from './kit.ts'

afterEach(() => {
  cleanup()
})

test('uploadPageImage PUTs to hash storage and returns the asset href', async () => {
  const calls: Array<{ url: string; method: string; headers?: HeadersInit }> = []
  const prev = globalThis.fetch
  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input)
    calls.push({ url, method: String(init?.method ?? 'GET'), headers: init?.headers })
    return new Response(JSON.stringify({ name: 'ab'.repeat(32) + '.png', href: '/api/db/file/' + 'ab'.repeat(32) + '.png' }), {
      status: 200,
      headers: { 'content-type': 'application/json' },
    })
  }) as typeof fetch
  try {
    const href = await uploadPageImage(new File([new Uint8Array([0x89, 0x50])], 'shot.png', { type: 'image/png' }), '/pages/p1')
    assert.match(calls[0]?.url ?? '', /\/api\/db\/file\/hash\/.*[?&]path=%2Fpages%2Fp1/)
    assert.equal(calls[0]?.method, 'PUT')
    assert.equal(new Headers(calls[0]?.headers).get('x-biu-resource-path'), '/pages/p1')
    assert.match(href, /^\/api\/db\/file\/[a-f0-9]+\.png$/i)
  } finally {
    globalThis.fetch = prev
  }
})

test('insertClipboardImages writes an asset href, not a data URL', async () => {
  const prev = globalThis.fetch
  globalThis.fetch = (async () =>
    new Response(
      JSON.stringify({ href: '/api/db/file/deadbeefdeadbeefdeadbeefdeadbeefdeadbeefdeadbeefdeadbeefdeadbeef.png' }),
      { status: 200, headers: { 'content-type': 'application/json' } },
    )) as typeof fetch
  const editor = new Editor({
    extensions: recordEditorExtensions(),
    content: 'hello',
    contentType: 'markdown',
  })
  try {
    const file = new File([new Uint8Array([0x89, 0x50, 0x4e, 0x47])], 'paste.png', { type: 'image/png' })
    await insertClipboardImages(editor, [file], editor.state.selection.from)
    const md = editor.getMarkdown()
    assert.match(md, /!\[paste\.png\]\(\/api\/db\/file\/deadbeefdeadbeefdeadbeefdeadbeefdeadbeefdeadbeefdeadbeefdeadbeef\.png\)/)
    assert.doesNotMatch(md, /data:image/)
  } finally {
    editor.destroy()
    globalThis.fetch = prev
  }
})

test('pageImageMarkdown keeps simple images and writes html when sized or aligned', () => {
  assert.equal(pageImageMarkdown({ src: '/a.png', alt: '封面' }), '![封面](/a.png)')
  assert.match(pageImageMarkdown({ src: '/a.png', alt: '封面', width: 240, align: 'center' }), /<img /)
  assert.match(pageImageMarkdown({ src: '/a.png', alt: '封面', width: 240, align: 'center' }), /width="240"/)
  assert.match(pageImageMarkdown({ src: '/a.png', alt: '封面', width: 240, align: 'center' }), /data-align="center"/)
})

test('image size and align persist through markdown', () => {
  const first = new Editor({
    extensions: recordEditorExtensions(),
    content: '![封面](/api/db/file/cover.png)',
    contentType: 'markdown',
  })
  try {
    first.state.doc.descendants((node, pos) => {
      if (node.type.name === 'image') first.commands.setNodeSelection(pos)
    })
    first.commands.updateAttributes('image', { width: 240, align: 'center' })
    const md = first.getMarkdown()
    assert.match(md, /<img /)
    const second = new Editor({
      extensions: recordEditorExtensions(),
      content: md,
      contentType: 'markdown',
    })
    try {
      const found: { attrs: Record<string, unknown> | null } = { attrs: null }
      second.state.doc.descendants((node) => {
        if (node.type.name === 'image') found.attrs = node.attrs as Record<string, unknown>
      })
      assert.equal(found.attrs?.alt, '封面')
      assert.equal(Number(found.attrs?.width), 240)
      assert.equal(found.attrs?.align, 'center')
    } finally {
      second.destroy()
    }
  } finally {
    first.destroy()
  }
})

test('image chrome uses the same top slide bar as html and slide', () => {
  const editor = new Editor({
    extensions: recordEditorExtensions(),
    content: '![封面](/api/db/file/cover.png)',
    contentType: 'markdown',
  })
  try {
    const { container } = render(createElement(EditorContent, { editor }))
    const slideBar = container.querySelector('.page-image .page-slide-bar')
    assert.ok(slideBar, 'expected image node view to render .page-slide-bar')
    assert.equal(container.querySelector('.page-image-bar'), null)
    const zoomBtn = slideBar.querySelector('button[aria-label="放大"]')
    assert.ok(zoomBtn, 'expected expand/zoom icon button in .page-slide-bar')
    assert.ok(zoomBtn.querySelector('svg.page-slide-ico'))

    fireEvent.click(zoomBtn)
    assert.ok(document.body.querySelector('[data-testid="page-image-lightbox"][role="dialog"]'))
    assert.ok(slideBar.querySelector('button[aria-label="退出放大"]'))
    fireEvent.keyDown(window, { key: 'Escape' })
    assert.equal(document.body.querySelector('[data-testid="page-image-lightbox"][role="dialog"]'), null)
  } finally {
    editor.destroy()
  }
  const css = readFileSync(resolve(import.meta.dirname, './editor.css'), 'utf8')
  assert.match(css, /\.page-editor \.tiptap \.page-image \.page-slide-bar\{top:8px;right:8px;left:auto\}/)
})

test('collectClipboardImages keeps image files and stripPastedDataImages drops inline data URLs', () => {
  const file = new File([new Uint8Array([1, 2, 3])], 'a.png', { type: 'image/png' })
  const clipboard = {
    files: [file],
    items: [] as DataTransferItem[],
  } as unknown as DataTransfer
  assert.equal(collectClipboardImages(clipboard).length, 1)
  assert.equal(stripPastedDataImages('<p>x</p><img src="data:image/png;base64,QQ==">'), '<p>x</p>')
})

test('image resize cleans up window listeners and pending RAF on unmount without touching destroyed editor', () => {
  const editor = new Editor({
    extensions: recordEditorExtensions(),
    content: '![封面](/api/db/file/cover.png)',
    contentType: 'markdown',
  })
  const origRaf = globalThis.requestAnimationFrame
  const origCancelRaf = globalThis.cancelAnimationFrame
  const pendingRafs = new Map<number, FrameRequestCallback>()
  let nextRafId = 1
  const cancelledIds: number[] = []
  globalThis.requestAnimationFrame = (cb) => {
    const id = nextRafId++
    pendingRafs.set(id, cb)
    return id
  }
  globalThis.cancelAnimationFrame = (id) => {
    cancelledIds.push(id)
    pendingRafs.delete(id)
  }
  try {
    const { container, unmount } = render(createElement(EditorContent, { editor }))
    const handle = container.querySelector<HTMLElement>('.page-image-resize')
    assert.ok(handle, 'expected resize handle in editable PageImageView')

    fireEvent.mouseDown(handle, { clientX: 100 })
    window.dispatchEvent(new MouseEvent('pointermove', { clientX: 220 }))
    assert.equal(pendingRafs.size, 1, 'expected resize move to schedule requestAnimationFrame')

    // Unmount and destroy mid-drag
    unmount()
    editor.destroy()

    assert.equal(cancelledIds.length, 1, 'unmount should cancel pending RAF')
    assert.equal(pendingRafs.size, 0)

    // Subsequent pointer events on window must be no-ops and must not throw
    assert.doesNotThrow(() => {
      window.dispatchEvent(new MouseEvent('pointermove', { clientX: 260 }))
      window.dispatchEvent(new MouseEvent('pointerup', { clientX: 260 }))
      window.dispatchEvent(new MouseEvent('pointercancel', { clientX: 260 }))
    })
  } finally {
    globalThis.requestAnimationFrame = origRaf
    globalThis.cancelAnimationFrame = origCancelRaf
    if (!editor.isDestroyed) editor.destroy()
  }
})
