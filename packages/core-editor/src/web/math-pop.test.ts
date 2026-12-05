import { test } from 'vitest'
import assert from 'node:assert/strict'
import { waitFor } from '@testing-library/react'
import { Editor } from '@tiptap/core'
import { closeMathPop, openMathPop } from './math-pop.ts'
import { recordEditorExtensions } from './kit.ts'
import { readFile } from 'node:fs/promises'
import { resolve } from 'node:path'

test('math pop opens below the formula and commits on Enter, not via window.prompt', async () => {
  const mathSrc = await readFile(resolve(import.meta.dirname, './page-math.ts'), 'utf8')
  assert.match(mathSrc, /openMathPop/)
  assert.doesNotMatch(mathSrc, /window\.prompt/)
  assert.doesNotMatch(mathSrc, /const editorOf = \(\) => this\.editor/)
  assert.match(mathSrc, /pageMathPopKey/)
  assert.match(mathSrc, /handleDOMEvents/)
  const css = await readFile(resolve(import.meta.dirname, './editor.css'), 'utf8')
  assert.match(css, /\.page-math-pop\{[^}]*position:fixed/)
  assert.match(css, /\.page-math-pop\{[^}]*z-index:var\(--biu-z-toast\)/)

  const anchor = document.createElement('span')
  document.body.appendChild(anchor)
  Object.defineProperty(anchor, 'getBoundingClientRect', {
    value: () => ({ top: 40, bottom: 60, left: 24, right: 80, width: 56, height: 20, x: 24, y: 40, toJSON() {} }),
  })
  let committed = ''
  openMathPop({
    anchor,
    latex: 'x^2',
    onCommit: (next) => {
      committed = next
    },
  })
  const pop = document.querySelector('[data-testid="page-math-pop"]')
  assert.ok(pop instanceof HTMLElement)
  await waitFor(() => {
    assert.equal(pop.style.top, '66px')
  })
  const formulaMid = 24 + 56 / 2
  const left = Number.parseFloat(pop.style.left)
  const popMid = left + (pop.getBoundingClientRect().width || 0) / 2
  assert.ok(Math.abs(popMid - formulaMid) < 1, `pop should sit under the formula, not left-aligned (left=${pop.style.left})`)
  const input = pop.querySelector('textarea')
  assert.ok(input)
  assert.equal(input.value, 'x^2')
  input.value = 'y^2'
  input.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }))
  assert.equal(committed, 'y^2')
  assert.equal(document.querySelector('[data-testid="page-math-pop"]'), null)
  anchor.remove()
})

test('Escape closes the math pop without committing', () => {
  const anchor = document.createElement('span')
  document.body.appendChild(anchor)
  let committed = 'untouched'
  openMathPop({
    anchor,
    latex: 'E=mc^2',
    onCommit: (next) => {
      committed = next
    },
  })
  const input = document.querySelector('.page-math-pop-input')
  assert.ok(input instanceof HTMLTextAreaElement)
  input.value = 'changed'
  input.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }))
  assert.equal(committed, 'untouched')
  assert.equal(document.querySelector('[data-testid="page-math-pop"]'), null)
  closeMathPop()
  anchor.remove()
})

test('clicking inline math opens the latex pop without crashing', () => {
  const host = document.createElement('div')
  document.body.appendChild(host)
  const editor = new Editor({
    element: host,
    extensions: recordEditorExtensions(),
    content: '见 $x^2$ 公式',
    contentType: 'markdown',
  })
  const el = host.querySelector('[data-type="inline-math"]')
  assert.ok(el instanceof HTMLElement)
  el.click()
  const pop = document.querySelector('[data-testid="page-math-pop"]')
  assert.ok(pop, 'click should open the pop under the formula')
  closeMathPop()
  editor.destroy()
  host.remove()
})

test('block math pop sits under the formula, not the left edge of the block', async () => {
  const anchor = document.createElement('div')
  const katex = document.createElement('span')
  katex.className = 'katex-display'
  anchor.appendChild(katex)
  document.body.appendChild(anchor)
  Object.defineProperty(anchor, 'getBoundingClientRect', {
    value: () => ({ top: 80, bottom: 120, left: 40, right: 700, width: 660, height: 40, x: 40, y: 80, toJSON() {} }),
  })
  Object.defineProperty(katex, 'getBoundingClientRect', {
    value: () => ({ top: 80, bottom: 120, left: 200, right: 360, width: 160, height: 40, x: 200, y: 80, toJSON() {} }),
  })
  openMathPop({
    anchor,
    latex: '\\sum x',
    onCommit: () => undefined,
  })
  const pop = document.querySelector('[data-testid="page-math-pop"]')
  assert.ok(pop instanceof HTMLElement)
  Object.defineProperty(pop, 'offsetWidth', { configurable: true, value: 220 })
  Object.defineProperty(pop, 'offsetHeight', { configurable: true, value: 34 })
  Object.defineProperty(pop, 'getBoundingClientRect', {
    configurable: true,
    value: () => {
      const left = Number.parseFloat(pop.style.left) || 0
      return { top: 126, bottom: 160, left, right: left + 220, width: 220, height: 34, x: left, y: 126, toJSON() {} }
    },
  })
  window.dispatchEvent(new Event('resize'))
  await waitFor(() => {
    assert.equal(pop.style.top, '126px')
    assert.equal(pop.style.left, '170px')
  })
  closeMathPop()
  anchor.remove()
})
