/** @vitest-environment jsdom */
import { test } from 'vitest'
import assert from 'node:assert/strict'
import {
  bindTableDragScroll,
  TABLE_DRAG_SCROLL_EDGE,
  tableDragScrollBand,
  tableDragScrollDelta,
  tableVertScroller,
} from './table-drag-scroll.ts'

test('delta is zero in the middle and grows toward the visible edges', () => {
  const band = { top: 100, bottom: 500 }
  assert.equal(tableDragScrollDelta(300, band), 0)
  assert.ok(tableDragScrollDelta(100 + TABLE_DRAG_SCROLL_EDGE, band) < 0)
  assert.ok(tableDragScrollDelta(band.top, band) < tableDragScrollDelta(band.top + 20, band))
  assert.ok(tableDragScrollDelta(band.bottom, band) > 0)
  assert.ok(tableDragScrollDelta(band.bottom, band) > tableDragScrollDelta(band.bottom - 20, band))
  assert.ok(tableDragScrollDelta(band.bottom + 40, band) > 0)
})

test('sticky head and chat overlay shrink the live band', () => {
  const band = tableDragScrollBand({ top: 0, bottom: 800 }, 80, 720)
  assert.equal(band.top, 80)
  assert.equal(band.bottom, 720)
  assert.equal(tableDragScrollDelta(400, band), 0)
  assert.ok(tableDragScrollDelta(80, band) < 0)
  assert.ok(tableDragScrollDelta(720, band) > 0)
})

test('tableVertScroller prefers the page body scroller', () => {
  const body = document.createElement('div')
  body.className = 'fsdb-right-body'
  const wrap = document.createElement('div')
  wrap.className = 'tasks-table-wrap'
  body.append(wrap)
  document.body.append(body)
  assert.equal(tableVertScroller(wrap), body)
  body.remove()
})

test('bindTableDragScroll arms past drag threshold, reports drag points, and cleans up on pointerup', () => {
  const scroller = document.createElement('div')
  let armed = 0
  let ended = 0
  const dragged: Array<{ x: number; y: number }> = []

  const stop = bindTableDragScroll({
    scroller: () => scroller,
    origin: { x: 100, y: 100 },
    dragPx: 6,
    selectText: false,
    onArmed: () => {
      armed += 1
    },
    onDrag: (ptr) => {
      dragged.push(ptr)
    },
    onEnd: () => {
      ended += 1
    },
  })

  try {
    // Small movement below threshold does not arm
    window.dispatchEvent(new MouseEvent('pointermove', { clientX: 102, clientY: 101, buttons: 1 }))
    assert.equal(armed, 0)
    assert.equal(dragged.length, 0)

    // Movement beyond dragPx arms and emits drag coords
    window.dispatchEvent(new MouseEvent('pointermove', { clientX: 120, clientY: 115, buttons: 1 }))
    assert.equal(armed, 1)
    assert.deepEqual(dragged, [{ x: 120, y: 115 }])

    // Pointerup ends drag and detaches listeners
    window.dispatchEvent(new MouseEvent('pointerup', { clientX: 120, clientY: 115, buttons: 0 }))
    assert.equal(ended, 1)

    window.dispatchEvent(new MouseEvent('pointermove', { clientX: 150, clientY: 160, buttons: 1 }))
    assert.equal(dragged.length, 1)
  } finally {
    stop()
  }
})

test('tableVertScroller skips inner .is-sheet .fsdb-right-body to bind outer page scroller for virtualization', () => {
  const outerPage = document.createElement('div')
  outerPage.className = 'fsdb-page'
  const outerBody = document.createElement('div')
  outerBody.className = 'fsdb-right-body'
  const innerSheet = document.createElement('div')
  innerSheet.className = 'fsdb-page inspector-database-page is-sheet'
  const innerBody = document.createElement('div')
  innerBody.className = 'fsdb-right-body'
  const wrap = document.createElement('div')
  wrap.className = 'tasks-table-wrap'

  innerBody.append(wrap)
  innerSheet.append(innerBody)
  outerBody.append(innerSheet)
  outerPage.append(outerBody)
  document.body.append(outerPage)
  try {
    assert.equal(tableVertScroller(wrap), outerBody)
  } finally {
    outerPage.remove()
  }

  // Standalone .is-sheet (no outer .fsdb-right-body) still falls back to innerBody
  document.body.append(innerSheet)
  try {
    assert.equal(tableVertScroller(wrap), innerBody)
  } finally {
    innerSheet.remove()
  }
})
