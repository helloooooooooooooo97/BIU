import { cleanup, fireEvent, render, screen } from '@testing-library/react'
import assert from 'node:assert/strict'
import { afterEach, test } from 'vitest'
import { Button } from './button.tsx'

afterEach(() => cleanup())

test('Button renders Tailwind token classes without injecting style tags and supports variants/sizes', () => {
  const beforeStyles = document.querySelectorAll('style').length
  const { rerender } = render(<Button>默认</Button>)
  const btn = screen.getByRole('button', { name: '默认' })
  assert.equal(btn.getAttribute('type'), 'button')
  assert.equal(btn.classList.contains('biu-btn'), true)
  assert.match(btn.className, /h-\[var\(--biu-size-control-md\)\]/)
  assert.match(btn.className, /rounded-\[var\(--biu-radius-md\)\]/)
  assert.equal(document.querySelectorAll('style').length, beforeStyles)

  rerender(
    <Button variant="ghost" className="custom-btn">
      次要按钮
    </Button>,
  )
  const ghost = screen.getByRole('button', { name: '次要按钮' })
  assert.equal(ghost.classList.contains('custom-btn'), true)
  assert.match(ghost.className, /hover:bg-biu-hover/)
})

test('Button clicks and can be danger or disabled', () => {
  let n = 0
  const { rerender } = render(
    <Button
      onClick={() => {
        n += 1
      }}
    >
      发送
    </Button>,
  )
  const btn = screen.getByRole('button', { name: '发送' })
  assert.equal(btn.classList.contains('biu-btn'), true)
  fireEvent.click(btn)
  assert.equal(n, 1)

  rerender(
    <Button
      danger
      onClick={() => {
        n += 1
      }}
    >
      清空
    </Button>,
  )
  assert.equal(screen.getByRole('button', { name: '清空' }).classList.contains('is-danger'), true)

  rerender(
    <Button
      disabled
      onClick={() => {
        n += 1
      }}
    >
      停
    </Button>,
  )
  fireEvent.click(screen.getByRole('button', { name: '停' }))
  assert.equal(n, 1)
})
