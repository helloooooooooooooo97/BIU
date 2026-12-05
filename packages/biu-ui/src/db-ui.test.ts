import assert from 'node:assert/strict'
import { createElement } from 'react'
import { cleanup, fireEvent, render, screen } from '@testing-library/react'
import { afterEach, test } from 'vitest'
import { CellDateTime, CellMulti, CellSelect } from './db-ui.ts'

afterEach(() => cleanup())

test('CellSelect opens shared DbSearchMenu, filters options, supports keyboard navigation and chip rendering', () => {
  const picked: string[] = []
  render(
    createElement(CellSelect, {
      value: 'open',
      chips: true,
      allowCreate: true,
      options: [
        { value: 'open', label: '进行中' },
        { value: 'done', label: '已完成' },
        { value: '', label: '空项应被过滤' },
      ],
      onSelect: (next) => picked.push(next),
    }),
  )

  const trigger = screen.getByRole('button')
  assert.equal(trigger.getAttribute('aria-haspopup'), 'listbox')
  assert.equal(trigger.getAttribute('aria-expanded'), 'false')
  assert.ok(trigger.querySelector('.biu-tag'))

  fireEvent.click(trigger)
  assert.equal(trigger.getAttribute('aria-expanded'), 'true')
  const searchInput = document.querySelector('.db-search-field input') as HTMLInputElement
  assert.ok(searchInput)
  assert.equal(document.querySelector('.db-search-menu')?.classList.contains('fsdb-page'), true)
  // Empty-value options must not appear in the menu
  assert.equal(screen.queryByText('空项应被过滤'), null)

  // Combobox / listbox ARIA semantics from cmdk
  assert.equal(searchInput.getAttribute('role'), 'combobox')
  assert.ok(searchInput.getAttribute('aria-controls'))
  assert.ok(document.querySelector('[role="listbox"]'))
  assert.ok(document.querySelectorAll('[role="option"]').length === 2)

  // ArrowDown moves selection from first option ('open') to second ('done'), ArrowUp moves back, Escape closes
  fireEvent.keyDown(searchInput, { key: 'ArrowDown' })
  const optionsAfterDown = Array.from(document.querySelectorAll('[role="option"]'))
  assert.equal(optionsAfterDown[1]?.getAttribute('aria-selected'), 'true')
  fireEvent.keyDown(searchInput, { key: 'ArrowUp' })
  assert.equal(optionsAfterDown[0]?.getAttribute('aria-selected'), 'true')

  // Filtering and pressing Enter selects the matched option
  fireEvent.change(searchInput, { target: { value: '完成' } })
  fireEvent.keyDown(searchInput, { key: 'Enter' })
  assert.deepEqual(picked, ['done'])

  // Re-open and verify Escape dismisses the menu
  fireEvent.click(trigger)
  const reopenInput = document.querySelector('.db-search-field input') as HTMLInputElement
  assert.ok(reopenInput)
  fireEvent.keyDown(reopenInput, { key: 'Escape' })
  assert.equal(document.querySelector('.db-search-menu'), null)
})

test('CellMulti displays TagChips without inline text input and toggles/creates tags inside DbMenu', () => {
  const changes: string[][] = []
  const { container, rerender } = render(
    createElement(CellMulti, {
      values: [],
      options: [
        { value: 'ui', label: '界面' },
        { value: 'api', label: '接口' },
      ],
      onChange: (next) => changes.push(next),
    }),
  )

  const root = container.querySelector('.db-cell-multi') as HTMLElement
  const box = container.querySelector('.db-cell-multi-box') as HTMLElement
  assert.equal(root.classList.contains('is-empty'), true)
  assert.equal(box.classList.contains('is-empty'), true)
  assert.equal(container.querySelector('input'), null)

  fireEvent.click(box)
  assert.equal(box.getAttribute('aria-expanded'), 'true')
  fireEvent.click(screen.getByText('界面'))
  assert.deepEqual(changes, [['ui']])

  rerender(
    createElement(CellMulti, {
      values: ['ui'],
      options: [
        { value: 'ui', label: '界面' },
        { value: 'api', label: '接口' },
      ],
      onChange: (next) => changes.push(next),
    }),
  )
  assert.equal(root.classList.contains('is-empty'), false)
  // Remove chip via TagChip close button
  const removeButtons = screen.getAllByRole('button', { name: '移除 界面' })
  fireEvent.click(removeButtons[0]!)
  assert.deepEqual(changes.at(-1), [])
})

test('CellDateTime renders Calendar + time input in popover, supports clear, and flags unparseable values', () => {
  const changes: Array<number | null> = []
  const initial = new Date(2026, 9, 12, 14, 30, 0, 0).getTime()
  const { rerender } = render(
    createElement(CellDateTime, {
      value: initial,
      onChange: (next) => changes.push(next),
    }),
  )

  const trigger = document.querySelector('.db-datetime-trigger') as HTMLButtonElement
  assert.equal(trigger.textContent, '2026/10/12 14:30')

  fireEvent.click(trigger)
  // Uses biu-ui Calendar + time input, never datetime-local
  assert.equal(document.querySelector('input[type="datetime-local"]'), null)
  const timeInput = screen.getByLabelText('时间') as HTMLInputElement
  assert.equal(timeInput.type, 'time')
  assert.equal(timeInput.value, '14:30')

  fireEvent.click(screen.getByRole('button', { name: '2026-10-20' }))
  assert.equal(typeof changes[0], 'number')
  assert.equal(new Date(changes[0]!).getDate(), 20)
  assert.equal(new Date(changes[0]!).getHours(), 14)

  fireEvent.click(screen.getByRole('button', { name: '清除' }))
  assert.equal(changes.at(-1), null)

  rerender(
    createElement(CellDateTime, {
      value: 'not-a-timestamp',
      writable: false,
      onChange: () => {},
    }),
  )
  assert.equal(document.querySelector('.db-datetime-label')?.textContent, '⚠️ 无法解析')
})
