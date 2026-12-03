import { cleanup, fireEvent, render, screen } from '@testing-library/react'
import assert from 'node:assert/strict'
import { afterEach, test } from 'vitest'
import { Image } from './image.tsx'

afterEach(() => cleanup())

test('Image shows skeleton without injecting style tags, opens preview dialog with zoom, and renders error fallback', () => {
  const beforeStyles = document.querySelectorAll('style').length
  const { container, rerender } = render(<Image src="/ok.png" alt="cover" width={56} height={56} />)
  assert.equal(document.querySelectorAll('style').length, beforeStyles)

  const frame = container.firstElementChild as HTMLElement
  assert.match(frame.className, /border-biu-border/)
  assert.match(frame.className, /rounded-\[var\(--biu-radius-md\)\]/)
  assert.ok(document.querySelector('.biu-image-skeleton'))

  const img = screen.getByAltText('cover')
  fireEvent.load(img)
  assert.equal(document.querySelector('.biu-image-skeleton'), null)
  fireEvent.click(img)
  assert.ok(screen.getByRole('dialog', { name: '图片预览' }))
  fireEvent.click(document.querySelector('.biu-image-preview-shot') as HTMLElement)
  assert.equal(document.querySelector('.biu-image-preview-shot')?.classList.contains('scale-150'), true)

  rerender(<Image src="/bad.png" alt="broken" fallback="缺图" />)
  fireEvent.error(screen.getByAltText('broken'))
  assert.match(document.body.textContent ?? '', /缺图/)
})
