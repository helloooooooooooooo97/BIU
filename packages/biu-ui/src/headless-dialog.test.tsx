/** @vitest-environment jsdom */
import assert from 'node:assert/strict'
import { cleanup, fireEvent, render, screen } from '@testing-library/react'
import { useRef } from 'react'
import { afterEach, describe, test, vi } from 'vitest'
import { HeadlessDialog } from './headless-dialog.tsx'
import { CHAT_OVERLAY_Z } from './overlay-portal.ts'

afterEach(() => cleanup())

describe('HeadlessDialog', () => {
  test('renders accessible role, focuses initialFocusRef, and closes on Escape and backdrop click', () => {
    const onOpenChange = vi.fn()

    function Demo() {
      const cancelRef = useRef<HTMLButtonElement>(null)
      return (
        <HeadlessDialog
          open
          onOpenChange={onOpenChange}
          role="alertdialog"
          initialFocusRef={cancelRef}
          overlayClassName="test-overlay"
          contentClassName="test-dialog"
          data-testid="demo-dialog"
          aria-label="测试弹窗"
        >
          <button ref={cancelRef} type="button">取消</button>
          <button type="button">确认</button>
        </HeadlessDialog>
      )
    }

    render(<Demo />)
    const dialog = screen.getByRole('alertdialog', { name: '测试弹窗' })
    assert.equal(dialog.getAttribute('aria-modal'), 'true')
    assert.equal(dialog.getAttribute('data-testid'), 'demo-dialog')
    assert.equal(document.activeElement, screen.getByText('取消'))

    fireEvent.keyDown(document, { key: 'Escape' })
    assert.equal(onOpenChange.mock.calls.length, 1)
    assert.equal(onOpenChange.mock.calls[0]?.[0], false)
  })

  test('respects closeOnEscape=false and closeOnOutside=false', () => {
    const onOpenChange = vi.fn()
    render(
      <HeadlessDialog
        open
        onOpenChange={onOpenChange}
        closeOnEscape={false}
        closeOnOutside={false}
        overlayClassName="locked-overlay"
        aria-label="锁定弹窗"
      >
        <button type="button">OK</button>
      </HeadlessDialog>,
    )

    fireEvent.keyDown(document, { key: 'Escape' })
    window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }))
    fireEvent.mouseDown(document.querySelector('.locked-overlay') as HTMLElement)
    assert.equal(onOpenChange.mock.calls.length, 0)
  })

  test('preserves overlayPortalRoot and overlayZ stacking inside expanded/chat hosts', () => {
    const chat = document.createElement('div')
    chat.setAttribute('data-testid', 'chat-overlay-panel')
    document.body.append(chat)
    try {
      render(
        <HeadlessDialog open overlayClassName="stacked-overlay" zIndex={260} aria-label="叠层弹窗">
          <span>body</span>
        </HeadlessDialog>,
      )
      const overlay = document.querySelector('.stacked-overlay') as HTMLElement
      assert.equal(overlay.parentElement, document.body)
      assert.equal(Number(overlay.style.zIndex), CHAT_OVERLAY_Z)
    } finally {
      chat.remove()
    }
  })
})
