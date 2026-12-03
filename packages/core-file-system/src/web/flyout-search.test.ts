/** @vitest-environment jsdom */
import assert from 'node:assert/strict'
import { createElement } from 'react'
import { cleanup, fireEvent, render, screen } from '@testing-library/react'
import { afterEach, test } from 'vitest'
import { FlyoutEmpty, FlyoutSearch, flyoutQueryMatch, SearchableFlyout } from './flyout-search.tsx'

afterEach(() => {
  cleanup()
})

test('flyoutQueryMatch performs case-insensitive trimmed substring matching', () => {
  assert.equal(flyoutQueryMatch('更新时间', ''), true)
  assert.equal(flyoutQueryMatch('更新时间', '   '), true)
  assert.equal(flyoutQueryMatch('CreatedAt', '  created '), true)
  assert.equal(flyoutQueryMatch('标题', '状态'), false)
})

test('SearchableFlyout renders search field, filters items live, shows FlyoutEmpty, and clears query on Escape', () => {
  const items = ['标题', '状态', '创建时间']
  const view = render(
    createElement(SearchableFlyout, {
      className: 'tasks-sort-menu fsdb-col-menu',
      children: (q: string) => {
        const matched = items.filter((item) => flyoutQueryMatch(item, q))
        if (!matched.length) return createElement(FlyoutEmpty)
        return matched.map((item) =>
          createElement('button', { key: item, type: 'button', role: 'menuitem' }, item),
        )
      },
    }),
  )

  const menu = view.container.querySelector('.fsdb-tool-flyout.tasks-sort-menu.fsdb-col-menu')
  assert.ok(menu)
  assert.equal(menu.getAttribute('role'), 'menu')

  const input = screen.getByTestId('tasks-sort-search') as HTMLInputElement
  assert.equal(input.getAttribute('placeholder'), '搜索…')
  assert.equal(view.container.querySelector('.tasks-sort-head'), null)
  assert.equal(screen.getAllByRole('menuitem').length, 3)

  // Filtering narrows to matching items
  fireEvent.change(input, { target: { value: '时间' } })
  assert.deepEqual(
    screen.getAllByRole('menuitem').map((el) => el.textContent),
    ['创建时间'],
  )

  // Non-matching query displays FlyoutEmpty
  fireEvent.change(input, { target: { value: '不存在' } })
  assert.equal(screen.getByTestId('tasks-sort-empty').textContent, '没有匹配项')

  // Pressing Escape clears the non-empty query
  fireEvent.keyDown(input, { key: 'Escape' })
  assert.equal(input.value, '')
  assert.equal(screen.getAllByRole('menuitem').length, 3)
})

test('FlyoutSearch forwards non-Escape keys to onListKeyDown', () => {
  const keys: string[] = []
  render(
    createElement(FlyoutSearch, {
      value: '',
      onChange: () => undefined,
      onListKeyDown: (e) => keys.push(e.key),
    }),
  )
  const input = screen.getByTestId('tasks-sort-search')
  fireEvent.keyDown(input, { key: 'ArrowDown' })
  fireEvent.keyDown(input, { key: 'Enter' })
  assert.deepEqual(keys, ['ArrowDown', 'Enter'])
})
