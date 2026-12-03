/** @vitest-environment jsdom */
import { createElement } from 'react'
import { afterEach, test } from 'vitest'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { cleanup, fireEvent, render } from '@testing-library/react'
import { blockElBySnippet, headingsFromRoot } from './heading-outline.ts'
import { HeadingOutline } from './heading-outline.tsx'

afterEach(() => {
  cleanup()
})

test('headingsFromRoot extracts h1–h3 and skips chrome titles', () => {
  const root = document.createElement('div')
  root.innerHTML = `
    <h1 class="fsdb-detail-title">Record title</h1>
    <div class="page-editor">
      <h1>Intro</h1>
      <p>body</p>
      <h2>Section</h2>
      <h3>Detail</h3>
      <h2></h2>
      <h4>ignored</h4>
    </div>
    <h3 class="fsdb-detail-extra-title">Related</h3>
  `
  assert.deepEqual(
    headingsFromRoot(root).map((item) => [item.id, item.text, item.level]),
    [
      ['heading-0', 'Intro', 1],
      ['heading-1', 'Section', 2],
      ['heading-2', 'Detail', 3],
    ],
  )
})

test('headingsFromRoot is read-only so TipTap headings do not trip MutationObserver', () => {
  const root = document.createElement('div')
  root.innerHTML = '<div class="tiptap"><h1>A</h1><h2>B</h2><h3>C</h3></div>'
  let fires = 0
  const mo = new MutationObserver(() => {
    fires += 1
    headingsFromRoot(root)
  })
  mo.observe(root, { subtree: true, childList: true, characterData: true, attributes: true })
  const items = headingsFromRoot(root)
  assert.deepEqual(
    items.map((item) => [item.id, item.text, item.level]),
    [
      ['heading-0', 'A', 1],
      ['heading-1', 'B', 2],
      ['heading-2', 'C', 3],
    ],
  )
  assert.equal(fires, 0)
  mo.disconnect()
})

test('session outline is one tick per user bubble, never reply headings', () => {
  const root = document.createElement('div')
  root.innerHTML = `
    <h1 class="fsdb-detail-title">Session title</h1>
    <div data-testid="session-record-chat">
      <div data-chat-kind="user" data-node-id="u-1">
        <div data-testid="user-bubble">hello from me</div>
        <div>回复栏</div>
      </div>
      <div data-chat-kind="reply"><h2>Section in reply</h2></div>
      <div data-chat-kind="user" data-node-id="u-2">
        <div data-testid="user-bubble">second question</div>
      </div>
    </div>
  `
  assert.deepEqual(
    headingsFromRoot(root).map((item) => [item.id, item.text, item.level]),
    [
      ['u-1', 'hello from me', 2],
      ['u-2', 'second question', 2],
    ],
  )
})

test('page and task outlines still use headings when no session chat', () => {
  const root = document.createElement('div')
  root.innerHTML = `
    <h1 class="fsdb-detail-title">Task</h1>
    <div class="page-editor"><h1>Goal</h1><h2>Step</h2></div>
  `
  assert.deepEqual(
    headingsFromRoot(root).map((item) => [item.id, item.text, item.level]),
    [
      ['heading-0', 'Goal', 1],
      ['heading-1', 'Step', 2],
    ],
  )
})

test('blockElBySnippet prefers the rendered heading like the outline', () => {
  const root = document.createElement('div')
  root.innerHTML = `
    <div class="fsdb-detail-main">
      <h1 class="fsdb-detail-title">Record</h1>
      <div class="page-editor"><div class="tiptap"><h2>改动标题</h2><p>body</p></div></div>
    </div>
  `
  const found = blockElBySnippet(root, '改动标题')
  assert.equal(found?.tagName, 'H2')
  assert.equal(found?.textContent, '改动标题')
})

test('share phone outline is a tap button, not a side rail', () => {
  const prevMatchMedia = window.matchMedia
  window.matchMedia = ((query: string) => ({
    matches: query.includes('max-width:720px'),
    media: query,
    onchange: null,
    addEventListener: () => undefined,
    removeEventListener: () => undefined,
    addListener: () => undefined,
    removeListener: () => undefined,
    dispatchEvent: () => false,
  })) as typeof window.matchMedia

  try {
    const view = render(
      createElement(
        'div',
        { className: 'fsdb-share-page' },
        createElement(
          'div',
          { className: 'fsdb-detail-stage' },
          createElement(
            'div',
            { className: 'fsdb-detail-main' },
            createElement('div', { className: 'page-editor' }, createElement('h1', null, '章节一'), createElement('h2', null, '章节二')),
          ),
          createElement(HeadingOutline, { enabled: true }),
        ),
      ),
    )

    const host = view.container.querySelector('.heading-outline-host.is-sheet')
    assert.ok(host, 'share phone should render .heading-outline-host.is-sheet')
    const toggle = view.getByTestId('heading-outline-toggle')
    assert.equal(toggle.getAttribute('aria-expanded'), 'false')
    assert.equal(view.container.querySelector('.chat-outline-panel'), null)

    fireEvent.click(toggle)
    assert.equal(toggle.getAttribute('aria-expanded'), 'true')
    const panel = view.container.querySelector('nav.chat-outline-panel')
    assert.ok(panel)
    const items = panel.querySelectorAll('.chat-outline-item')
    assert.equal(items.length, 2)
    assert.equal(items[0]?.textContent, '章节一')
    assert.equal(panel.querySelector('.fsdb-share-outline-item'), null)
  } finally {
    window.matchMedia = prevMatchMedia
  }

  const css = readFileSync(resolve(import.meta.dirname, './fsdb.css'), 'utf8')
  assert.doesNotMatch(css, /html\.share \.fsdb-detail-float-nav,html\.share \.heading-outline-host/)
})

test('page outline hot zone is a 12px edge strip, not a 64px gutter', () => {
  const css = readFileSync(resolve(import.meta.dirname, './fsdb.css'), 'utf8')
  const global =
    readFileSync(resolve(import.meta.dirname, '../../../../web/style.css'), 'utf8') +
    readFileSync(resolve(import.meta.dirname, '../../../biu-ui/src/outline-nav.css'), 'utf8')
  assert.match(css, /\.heading-outline-host\{[^}]*width:12px/)
  assert.match(css, /scroll-margin-top:calc\(var\(--biu-size-control-md\) \+ 20px\)/)
  assert.match(css, /\.heading-outline-host \.chat-outline::before\{[^}]*width:12px/)
  assert.match(global, /\.chat-outline::before\s*\{[^}]*width:\s*12px/s)
  assert.match(global, /\.chat-outline-rail\s*\{[^}]*pointer-events:\s*none/s)
  assert.doesNotMatch(css, /\.heading-outline-host \.chat-outline::before\{[^}]*width:64px/)
})
