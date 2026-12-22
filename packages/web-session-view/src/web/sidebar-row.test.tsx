/** @vitest-environment jsdom */
import assert from 'node:assert/strict'
import { afterEach, test } from 'vitest'
import { cleanup, fireEvent, render, screen } from '@testing-library/react'
import { SidebarRow } from './sidebar-row.tsx'

afterEach(() => {
  cleanup()
})

test('SidebarRow places more-actions button to the right of star and opens a floating menu for delete', () => {
  let deleted = 0
  let starred = 0
  const { container } = render(
    <SidebarRow
      main={<span>测试会话</span>}
      onStar={() => { starred += 1 }}
      starIcon={<span>★</span>}
      onDelete={() => { deleted += 1 }}
      deleteLabel="删除测试会话"
      deleteIcon={<span>🗑</span>}
    />,
  )

  const row = container.querySelector('.chat-session-row')!
  const buttons = [...row.querySelectorAll('button')]
  assert.equal(buttons.length, 2)
  assert.ok(buttons[0]!.classList.contains('chat-session-row-star'))
  assert.equal(buttons[1]!.getAttribute('data-testid'), 'sidebar-row-more')
  assert.equal(screen.queryByTestId('sidebar-row-menu'), null)

  fireEvent.click(buttons[0]!)
  assert.equal(starred, 1)
  assert.equal(deleted, 0)

  fireEvent.click(buttons[1]!)
  const menu = screen.getByTestId('sidebar-row-menu')
  assert.ok(menu)
  const delItem = screen.getByTestId('sidebar-row-menu-delete')
  assert.equal(delItem.textContent?.includes('删除'), true)

  fireEvent.click(delItem)
  assert.equal(deleted, 1)
  assert.equal(screen.queryByTestId('sidebar-row-menu'), null)
})

test('SidebarRow renders endTrail after both star and more-actions buttons', () => {
  const { container } = render(
    <SidebarRow
      main={<span>ACP 会话</span>}
      trail={<span data-testid="row-trail">T</span>}
      endTrail={<span data-testid="row-end-trail">E</span>}
      onStar={() => undefined}
      starIcon={<span>★</span>}
      onDelete={() => undefined}
      deleteIcon={<span>🗑</span>}
    />,
  )

  const row = container.querySelector('.chat-session-row')!
  const children = [...row.children]
  const trail = screen.getByTestId('row-trail')
  const buttons = [...row.querySelectorAll('button')]
  const endTrail = screen.getByTestId('row-end-trail')

  assert.equal(buttons.length, 2)
  assert.ok(buttons[0]!.classList.contains('chat-session-row-star'))
  assert.equal(buttons[1]!.getAttribute('data-testid'), 'sidebar-row-more')
  assert.ok(children.indexOf(trail) < children.indexOf(buttons[0]!))
  assert.ok(children.indexOf(buttons[1]!) < children.indexOf(endTrail))
  assert.equal(children.at(-1), endTrail)
})

test('SidebarRow renders separator before delete when menuItems exist and skips disabled items', () => {
  let configClicks = 0
  let disabledClicks = 0
  let deleteClicks = 0
  render(
    <SidebarRow
      main={<span>多操作会话</span>}
      menuItems={[
        { id: 'config', label: '配置', onSelect: () => { configClicks += 1 } },
        { id: 'auto-name', label: '命名中…', disabled: true, onSelect: () => { disabledClicks += 1 } },
      ]}
      onDelete={() => { deleteClicks += 1 }}
    />,
  )

  fireEvent.click(screen.getByTestId('sidebar-row-more'))
  const menu = screen.getByTestId('sidebar-row-menu')
  const sep = menu.querySelector('[role="separator"]')
  assert.ok(sep)
  assert.ok(sep.classList.contains('sidebar-row-menu-sep'))

  const autoNameItem = screen.getByTestId('sidebar-row-menu-auto-name') as HTMLButtonElement
  assert.equal(autoNameItem.disabled, true)
  fireEvent.click(autoNameItem)
  assert.equal(disabledClicks, 0)
  assert.ok(screen.getByTestId('sidebar-row-menu'))

  fireEvent.click(screen.getByTestId('sidebar-row-menu-config'))
  assert.equal(configClicks, 1)
  assert.equal(deleteClicks, 0)
  assert.equal(screen.queryByTestId('sidebar-row-menu'), null)
})
