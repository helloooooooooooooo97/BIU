import { afterEach, expect, test, vi } from 'vitest'
import { fitToolbarTools } from './toolbar-overflow.ts'

afterEach(() => { document.body.replaceChildren(); vi.restoreAllMocks() })

test.each(['fsdb-refresh-wrap', 'tasks-refresh'])('tools disappear from the right and return when the toolbar grows (%s)', (refreshClass) => {
  const toolbar = document.createElement('div')
  toolbar.style.columnGap = '12px'
  toolbar.innerHTML = `
    <div class="tasks-toolbar-left"></div>
    <div class="tasks-toolbar-right" style="column-gap:2px">
      <div class="tasks-search-wrap"></div>
      <div class="tasks-sort-wrap"></div>
      <div class="tasks-filter-btn-wrap"></div>
      <div class="${refreshClass}"></div>
      <div class="fsdb-create-group"></div>
    </div>`
  document.body.append(toolbar)
  let availableWidth = 340
  let titleWidth = 120
  Object.defineProperty(toolbar, 'clientWidth', { get: () => availableWidth })
  vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect').mockImplementation(function (this: HTMLElement) {
    const width = this === toolbar ? availableWidth
      : this.classList.contains('tasks-toolbar-left') ? Math.min(titleWidth, parseFloat(this.style.maxWidth) || titleWidth)
      : this.classList.contains('fsdb-create-group') ? 70 : 30
    return { left: 0, right: width, width, top: 0, bottom: 32, height: 32, x: 0, y: 0, toJSON() {} }
  })
  const hidden = () => [...toolbar.querySelectorAll('[data-toolbar-hidden]')].map((node) => node.className)
  fitToolbarTools(toolbar)
  expect(hidden()).toEqual([])

  availableWidth = 270
  fitToolbarTools(toolbar)
  expect(hidden()).toEqual(['tasks-filter-btn-wrap', refreshClass])

  titleWidth = 160
  fitToolbarTools(toolbar)
  expect(hidden()).toEqual(['tasks-search-wrap', 'tasks-sort-wrap', 'tasks-filter-btn-wrap', refreshClass])
  expect(toolbar.querySelector('.fsdb-create-group')!.hasAttribute('data-toolbar-hidden')).toBe(false)

  availableWidth = 400
  fitToolbarTools(toolbar)
  expect(hidden()).toEqual([])
})

test('fitToolbarTools skips inactive keep-alive panes and batches reads before writes', () => {
  const pane = document.createElement('div')
  pane.className = 'inspector-stage-pane'
  const toolbar = document.createElement('div')
  toolbar.style.columnGap = '12px'
  toolbar.innerHTML = `
    <div class="tasks-toolbar-left"></div>
    <div class="tasks-toolbar-right" style="column-gap:2px">
      <div class="tasks-search-wrap"></div>
      <div class="tasks-sort-wrap"></div>
      <div class="tasks-filter-btn-wrap"></div>
      <div class="fsdb-refresh-wrap"></div>
      <div class="fsdb-create-group"></div>
    </div>`
  pane.append(toolbar)
  document.body.append(pane)

  Object.defineProperty(toolbar, 'clientWidth', { get: () => 260 })
  const events: string[] = []
  const origSetAttr = Element.prototype.setAttribute
  vi.spyOn(Element.prototype, 'setAttribute').mockImplementation(function (this: Element, name: string, value: string) {
    if (name === 'data-toolbar-hidden') events.push('hide')
    return origSetAttr.call(this, name, value)
  })
  const rectSpy = vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect').mockImplementation(function (this: HTMLElement) {
    events.push('read')
    const width = this === toolbar ? 260
      : this.classList.contains('tasks-toolbar-left') ? 120
      : this.classList.contains('fsdb-create-group') ? 70 : 30
    return { left: 0, right: width, width, top: 0, bottom: 32, height: 32, x: 0, y: 0, toJSON() {} }
  })

  // Hidden keep-alive pane should perform zero layout reads.
  fitToolbarTools(toolbar)
  expect(rectSpy).not.toHaveBeenCalled()

  // Once active, all getBoundingClientRect reads must finish before any data-toolbar-hidden write.
  pane.classList.add('is-active')
  fitToolbarTools(toolbar)
  const firstHide = events.indexOf('hide')
  expect(firstHide).toBeGreaterThan(0)
  expect(events.slice(firstHide).every((ev) => ev === 'hide')).toBe(true)
})

test('fitToolbarTools accounts for GPU translate3d visual inset on resting sticky toolbars', () => {
  const toolbar = document.createElement('div')
  toolbar.style.columnGap = '12px'
  toolbar.style.paddingLeft = '12px'
  toolbar.style.paddingRight = '12px'
  toolbar.innerHTML = `
    <div class="tasks-toolbar-left"></div>
    <div class="tasks-toolbar-right" style="column-gap:2px">
      <div class="tasks-search-wrap"></div>
      <div class="tasks-sort-wrap"></div>
      <div class="tasks-filter-btn-wrap"></div>
      <div class="fsdb-refresh-wrap"></div>
      <div class="fsdb-create-group"></div>
    </div>`
  document.body.append(toolbar)

  // Full-width outer toolbar is 440px (12px padding each side), while resting GPU shift insets each side by 68px.
  // Effective visual width = 440 - 24 - 136 = 280px (not 416px).
  let shift = 68
  Object.defineProperty(toolbar, 'clientWidth', { get: () => 440 })
  vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect').mockImplementation(function (this: HTMLElement) {
    if (this === toolbar) return { left: 0, right: 440, width: 440, top: 0, bottom: 32, height: 32, x: 0, y: 0, toJSON() {} }
    if (this.classList.contains('tasks-toolbar-left')) {
      const left = 12 + shift
      const width = Math.min(120, parseFloat(this.style.maxWidth) || 120)
      return { left, right: left + width, width, top: 0, bottom: 32, height: 32, x: left, y: 0, toJSON() {} }
    }
    const width = this.classList.contains('fsdb-create-group') ? 70 : 30
    return { left: 0, right: width, width, top: 0, bottom: 32, height: 32, x: 0, y: 0, toJSON() {} }
  })

  const hidden = () => [...toolbar.querySelectorAll('[data-toolbar-hidden]')].map((node) => node.className)
  fitToolbarTools(toolbar)
  expect(hidden()).toEqual(['tasks-filter-btn-wrap', 'fsdb-refresh-wrap'])

  // Once stuck (shift = 0), all tools fit across the expanded 416px bar.
  shift = 0
  fitToolbarTools(toolbar)
  expect(hidden()).toEqual([])
})
