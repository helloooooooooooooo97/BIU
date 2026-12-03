import { cleanup, fireEvent, render, screen } from '@testing-library/react'
import assert from 'node:assert/strict'
import { afterEach, test } from 'vitest'
import { Input } from './input.tsx'

afterEach(() => cleanup())

test('Input renders Tailwind token classes without injecting style tags and forwards className/placeholder', () => {
  const beforeStyles = document.querySelectorAll('style').length
  render(<Input aria-label="search" placeholder="输入关键词" className="extra-field" />)
  const field = screen.getByRole('textbox', { name: 'search' })
  assert.equal(field.classList.contains('biu-input'), true)
  assert.equal(field.classList.contains('extra-field'), true)
  assert.equal(field.getAttribute('placeholder'), '输入关键词')
  assert.match(field.className, /bg-biu-input/)
  assert.match(field.className, /border-biu-border/)
  assert.match(field.className, /focus:border-biu-emphasis/)
  assert.match(field.className, /h-\[var\(--biu-size-control-md\)\]/)
  assert.equal(document.querySelectorAll('style').length, beforeStyles)
})

test('Input types and can be disabled', () => {
  let value = ''
  const { rerender } = render(
    <Input
      aria-label="url"
      value={value}
      onChange={(event) => {
        value = event.currentTarget.value
      }}
    />,
  )
  const field = screen.getByRole('textbox', { name: 'url' })
  assert.equal(field.classList.contains('biu-input'), true)
  fireEvent.change(field, { target: { value: 'https://biu.local' } })
  assert.equal(value, 'https://biu.local')

  rerender(<Input aria-label="url" disabled value="" onChange={() => undefined} />)
  assert.equal(screen.getByRole('textbox', { name: 'url' }).hasAttribute('disabled'), true)
})
