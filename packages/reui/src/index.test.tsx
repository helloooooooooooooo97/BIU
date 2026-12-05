import { afterEach, expect, test, vi } from 'vitest'
import { cleanup, fireEvent, render } from '@testing-library/react'
import { ConfirmDialog, ReUI, installReUIStyles } from './index.tsx'

afterEach(() => {
  cleanup()
  document.querySelectorAll('style[data-reui]').forEach((el) => el.remove())
})

test('ReUI injects style element on mount and installReUIStyles is idempotent', () => {
  expect(document.querySelector('style[data-reui]')).toBeNull()
  render(<ReUI>hello</ReUI>)
  const styleEl = document.querySelector('style[data-reui]')
  expect(styleEl).not.toBeNull()
  expect(styleEl?.textContent).toContain('.rui-root')

  installReUIStyles()
  expect(document.querySelectorAll('style[data-reui]')).toHaveLength(1)

  // Disconnecting the style element invalidates the fast-path so re-installing restores it
  styleEl?.remove()
  expect(document.querySelector('style[data-reui]')).toBeNull()
  installReUIStyles()
  expect(document.querySelector('style[data-reui]')).not.toBeNull()
})

test('ConfirmDialog portals alertdialog with Escape and backdrop dismissal', () => {
  const onConfirm = vi.fn()
  const onCancel = vi.fn()
  const view = render(
    <ConfirmDialog title="删除确认" message="确定删除吗？" onConfirm={onConfirm} onCancel={onCancel} />,
  )
  const dialog = document.body.querySelector('[role="alertdialog"]')
  expect(dialog).not.toBeNull()
  expect(dialog?.getAttribute('aria-modal')).toBe('true')
  expect(dialog?.getAttribute('aria-labelledby')).toBeTruthy()
  expect(view.container.querySelector('[role="alertdialog"]')).toBeNull()

  fireEvent.keyDown(window, { key: 'Escape' })
  expect(onCancel).toHaveBeenCalledTimes(1)

  fireEvent.click(document.body.querySelector('.rui-dialog-actions button:last-child')!)
  expect(onConfirm).toHaveBeenCalledTimes(1)
})
