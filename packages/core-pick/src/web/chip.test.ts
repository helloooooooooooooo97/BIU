/** @vitest-environment jsdom */
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { createElement } from 'react'
import { afterEach, test, vi } from 'vitest'
import { cleanup, fireEvent, render } from '@testing-library/react'
import * as lu from '@heroicons/react/24/outline'
import { tagTone } from '@biu/biu-ui'
import {
  PickChip,
  PickChipLabel,
  PickKindGlyph,
  inspectPathTarget,
  pickInspectCard,
  pickKindIcon,
  pickKindTone,
  revealInspectPath,
} from './chip.tsx'

afterEach(() => {
  cleanup()
})

test('kind maps to distinct heroicons', () => {
  const needed = [
    'CircleStackIcon',
    'StopCircleIcon',
    'HashtagIcon',
    'Square3Stack3DIcon',
    'ClipboardDocumentCheckIcon',
    'CheckCircleIcon',
    'DocumentTextIcon',
    'Bars3BottomLeftIcon',
    'ChatBubbleLeftIcon',
    'CursorArrowRaysIcon',
    'PuzzlePieceIcon',
    'TagIcon',
    'WrenchScrewdriverIcon',
    'DocumentIcon',
    'AcademicCapIcon',
    'LinkIcon',
    'BellIcon',
    'UserGroupIcon',
    'RectangleGroupIcon',
    'ArrowTopRightOnSquareIcon',
  ] as const
  for (const name of needed) {
    assert.ok(name in lu, `${name} missing`)
  }
  assert.equal(pickKindIcon('agent'), lu.CursorArrowRaysIcon)
  assert.equal(pickKindIcon('session'), lu.CursorArrowRaysIcon)
  assert.equal(pickKindIcon('message'), lu.ChatBubbleLeftIcon)
  assert.equal(pickKindIcon('text'), lu.Bars3BottomLeftIcon)
  assert.equal(pickKindIcon('block'), lu.DocumentTextIcon)
  assert.equal(pickKindIcon('html'), lu.DocumentIcon)
  assert.equal(pickKindIcon('file'), lu.DocumentIcon)
  assert.notEqual(pickKindIcon('text'), pickKindIcon('session'))
  assert.equal(pickKindIcon('task'), lu.CheckCircleIcon)
  assert.equal(pickKindIcon('tasks'), lu.CheckCircleIcon)
  assert.equal(pickKindIcon('page'), lu.DocumentIcon)
  assert.notEqual(pickKindIcon('collection'), pickKindIcon('usage'))
  assert.equal(pickKindIcon('plugin'), lu.PuzzlePieceIcon)
  assert.equal(pickKindIcon('plugins'), lu.PuzzlePieceIcon)
  assert.equal(pickKindIcon('tag'), lu.TagIcon)
  assert.equal(pickKindIcon('tags'), lu.TagIcon)
  assert.equal(pickKindIcon('collection'), lu.TagIcon)
  assert.equal(pickKindIcon('collection', '/agents'), lu.CursorArrowRaysIcon)
  assert.equal(pickKindIcon('collection', '/tasks'), lu.CheckCircleIcon)
  assert.equal(pickKindIcon('collection', '/plugins'), lu.PuzzlePieceIcon)
  assert.equal(pickKindIcon('collection', '/pages'), lu.DocumentIcon)
  assert.equal(pickKindIcon('collection', '/skills'), lu.AcademicCapIcon)
  assert.equal(pickKindIcon('view', '/plugins::builtin-all:/plugins'), lu.PuzzlePieceIcon)
  assert.equal(pickKindIcon('unknown'), lu.TagIcon)
})

test('cell pick chips use the field-type glyph, not the record kind', () => {
  const dateView = render(createElement(PickKindGlyph, { kind: 'page', type: 'datetime' }))
  const dateGlyph = dateView.getByTestId('pick-kind-icon')
  assert.equal(dateGlyph.tagName, 'SPAN')
  assert.equal(dateGlyph.className, 'fsdb-field-glyph pick-kind-icon')
  assert.equal(dateGlyph.getAttribute('data-kind'), 'date')
  assert.equal(dateGlyph.getAttribute('data-pick-type'), 'datetime')
  cleanup()

  const personView = render(createElement(PickKindGlyph, { kind: 'page', type: 'person' }))
  const personGlyph = personView.getByTestId('pick-kind-icon')
  assert.equal(personGlyph.className, 'fsdb-field-glyph pick-kind-icon')
  assert.equal(personGlyph.getAttribute('data-kind'), 'person')
  cleanup()

  const stringView = render(createElement(PickKindGlyph, { kind: 'page', type: 'string' }))
  const stringGlyph = stringView.getByTestId('pick-kind-icon')
  assert.equal(stringGlyph.tagName.toLowerCase(), 'svg')
  assert.equal(stringGlyph.getAttribute('data-pick-type'), 'string')

  assert.equal(lu.Bars3BottomLeftIcon, pickKindIcon('text'))
  assert.notEqual(pickKindIcon('page'), lu.Bars3BottomLeftIcon)
})

test('pick kind maps to the tag palette by string', () => {
  assert.equal(pickKindTone('agent'), tagTone('agent'))
  assert.equal(pickKindTone('session'), tagTone('agent'))
  assert.equal(pickKindTone('task'), tagTone('task'))
  assert.equal(pickKindTone('tasks'), tagTone('task'))
  assert.notEqual(pickKindTone('agent'), pickKindTone('task'))
})

test('pick chips render label structure, close mark, and inspect popover with flat subtle styling', () => {
  const onRemove = vi.fn()
  const pick = {
    kind: 'page',
    id: 'p147',
    text: '状态',
    title: '产品方案',
    field: 'status',
    label: '状态',
    route: '/database/pages/record/p147',
    type: 'select',
    path: '/pages/p147',
    start_line: 3,
    end_line: 9,
  }

  const labelView = render(createElement(PickChipLabel, { pick }))
  assert.ok(labelView.container.querySelector('.pick-chip-name'))
  assert.equal(labelView.container.querySelector('.pick-chip-host')?.textContent, '产品方案')
  assert.equal(labelView.container.querySelector('.pick-chip-field')?.textContent, ' · 状态')
  cleanup()

  const lineView = render(
    createElement(PickChipLabel, {
      pick: { kind: 'page', id: 'p147', text: '产品方案', label: '产品方案', route: '/database/pages/record/p147', title: '产品方案', start_line: 3, end_line: 9 },
    }),
  )
  assert.equal(lineView.container.querySelector('.pick-chip-lines')?.textContent, '(3-9)')
  cleanup()

  const view = render(createElement(PickChip, { pick, onRemove }))
  const chip = view.getByTestId('user-pick-chip')
  assert.equal(chip.getAttribute('type'), 'button')
  const closeMark = chip.querySelector('.biu-tag-x')
  assert.ok(closeMark)

  // Open inspect popover by clicking the chip
  fireEvent.click(chip)
  const dialog = document.body.querySelector('[data-testid="pick-chip-data"]')
  assert.ok(dialog)
  assert.equal(dialog.getAttribute('role'), 'dialog')
  assert.ok(dialog.querySelector('.pick-chip-data-head'))
  assert.ok(dialog.querySelector('.pick-chip-data-fields'))
  assert.equal(dialog.querySelector('.pick-chip-data-quote'), null)
  assert.equal(dialog.querySelector('.pick-chip-data-mark'), null)
  const pathValue = Array.from(dialog.querySelectorAll('.pick-chip-data-v')).find(
    (el) => el.getAttribute('title') === '/pages/p147',
  )
  assert.ok(pathValue)
  assert.ok(dialog.querySelector('.pick-chip-data-jump svg'))

  // Static pick-overlay.css enforces flat subtle popover styling without mutating document.head during render
  assert.equal(document.getElementById('biu-pick-chip-data'), null)
  const styleText = readFileSync(resolve(import.meta.dirname, './pick-overlay.css'), 'utf8')
  assert.match(styleText, /z-index:300/)
  assert.match(styleText, /pick-chip-data-head\{[^}]*color-mix\(in srgb,var\(--biu-tag,var\(--biu-color-emphasis\)\) 22%,transparent\)/)
  assert.match(styleText, /box-shadow:none/)
  assert.doesNotMatch(styleText, /box-shadow:var\(--biu-shadow-md\)/)
  assert.match(styleText, /width:min\(360px/)
  assert.match(styleText, /pick-chip-data\{[^}]*background:var\(--biu-color-bg-subtle/)
  assert.match(styleText, /pick-chip-data\{[^}]*border:0/)
  assert.match(styleText, /72px minmax\(0,1fr\)/)
  assert.match(styleText, /pick-chip-data-v\{[^}]*background:transparent/)
  assert.match(styleText, /pick-chip-data-v\{[^}]*border:0/)
  assert.match(styleText, /pick-chip-data-v-text\{[^}]*-webkit-line-clamp:2/)
  assert.match(styleText, /min-height:28px/)

  // Clicking the close mark invokes onRemove and closes the popover
  fireEvent.click(closeMark)
  assert.equal(onRemove.mock.calls.length, 1)
  assert.equal(document.body.querySelector('[data-testid="pick-chip-data"]'), null)
})

test('inspect card lists every stored field without a quote preview', () => {
  const card = pickInspectCard({
    kind: 'sandbox',
    id: 'sandbox:0-x:0/0',
    label: '能做什么',
    route: '/p/p002',
    title: '能力边界',
    path: '/pages/p002',
    plugin: 'page-sandbox',
    selection: '能做什么，不能做什么',
    element: '<h1>能做什么</h1>',
  })
  assert.equal(card.kind, 'sandbox')
  assert.equal(card.title, '能做什么')
  assert.equal('quote' in card, false)
  assert.equal(card.fields.find((item) => item.key === 'selection')?.value, '能做什么，不能做什么')
  assert.deepEqual(
    card.fields.map((item) => item.key),
    ['kind', 'id', 'label', 'title', 'path', 'plugin', 'route', 'selection', 'element'],
  )
  assert.equal(card.fields.find((item) => item.key === 'path')?.value, '/pages/p002')
  assert.equal(card.fields.find((item) => item.key === 'path')?.jump, true)
  assert.equal(card.fields.find((item) => item.key === 'route')?.jump, false)
  assert.equal(card.fields.find((item) => item.key === 'element')?.value, '<h1>能做什么</h1>')
  assert.equal(card.fields.find((item) => item.key === 'id')?.label, 'ID')
  assert.equal(card.fields.find((item) => item.key === 'element')?.stack, false)
  assert.equal(card.fields.find((item) => item.key === 'id')?.stack, false)
  const wrapped = pickInspectCard({
    kind: 'sandbox',
    id: 'x',
    label: 'x',
    text: 'line one\nline two',
    route: '/s/655414355-47600-4f3dd-a9338-512fa6e34c26-this-is-long-but-one-line',
  })
  assert.equal(wrapped.fields.find((item) => item.key === 'text')?.stack, true)
  assert.equal(wrapped.fields.find((item) => item.key === 'route')?.stack, false)
})

test('path jump button in inspect popover opens the record in the inspector', () => {
  assert.deepEqual(inspectPathTarget('/pages/p147'), {
    collection: '/pages',
    recordId: 'p147',
    unique: true,
  })
  assert.equal(inspectPathTarget('/pages'), null)
  assert.equal(inspectPathTarget(''), null)

  const seen: unknown[] = []
  const opened: string[] = []
  const onReveal = (event: Event) => seen.push((event as CustomEvent).detail)
  const onOpen = () => opened.push('open')
  window.addEventListener('biu:inspector-reveal', onReveal)
  window.addEventListener('biu:inspector-open', onOpen)
  try {
    assert.deepEqual(revealInspectPath('/pages/p147'), {
      collection: '/pages',
      recordId: 'p147',
      unique: true,
    })
    assert.deepEqual(opened, ['open'])
    assert.deepEqual(seen, [{ collection: '/pages', recordId: 'p147', unique: true }])

    opened.length = 0
    seen.length = 0

    const view = render(
      createElement(PickChip, {
        pick: { id: 'p147', text: 'P147', kind: 'page', label: 'P147', route: '/database/pages/record/p147', path: '/pages/p147' },
      }),
    )
    fireEvent.click(view.getByTestId('user-pick-chip'))
    const jumpBtn = document.body.querySelector('[data-testid="pick-chip-path-jump"]')
    assert.ok(jumpBtn)
    assert.match(jumpBtn.getAttribute('aria-label') ?? '', /在检查器打开 \/pages\/p147/)
    fireEvent.pointerDown(jumpBtn)
    assert.deepEqual(opened, ['open'])
    assert.deepEqual(seen, [{ collection: '/pages', recordId: 'p147', unique: true }])
  } finally {
    window.removeEventListener('biu:inspector-reveal', onReveal)
    window.removeEventListener('biu:inspector-open', onOpen)
  }
})

test('range pick ref roundtrips cells through formatPicks, parsePicks, attrs, and inspect card', async () => {
  const { formatPicks, parsePicks, pickChipAttrs, pickRefFromAttrs, chipLabel } = await import('./types.ts')
  const rangeRef = {
    kind: 'page',
    id: 'range:abc123',
    label: '页面 · 3 行 × 2 列',
    title: '页面 · 3 行 × 2 列',
    path: '/pages',
    route: '/database/pages',
    text: 'A\t进行中\nB\t已完成\nC\t待开始',
    cells: [
      { path: '/pages/p1', id: 'p1', title: 'A', field: 'title', label: '标题', type: 'string', text: 'A' },
      { path: '/pages/p1', id: 'p1', title: 'A', field: 'status', label: '状态', type: 'select', text: '进行中' },
    ],
  }
  assert.equal(chipLabel(rangeRef), '页面 · 3 行 × 2 列')
  const serialized = formatPicks([rangeRef])
  const parsed = parsePicks(serialized)
  assert.equal(parsed.refs.length, 1)
  assert.deepEqual(parsed.refs[0]?.cells, rangeRef.cells)

  const fromAttrs = pickRefFromAttrs(pickChipAttrs(rangeRef))
  assert.deepEqual(fromAttrs?.cells, rangeRef.cells)

  const card = pickInspectCard(rangeRef)
  assert.equal(card.title, '页面 · 3 行 × 2 列')
  assert.equal(card.fields.find((item) => item.key === 'cells')?.value, '2 格')
})
