import { cleanup, fireEvent, render, screen } from '@testing-library/react'
import assert from 'node:assert/strict'
import { afterEach, test, vi } from 'vitest'
import { Image, ImageLightbox } from './image.tsx'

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

test('ImageLightbox supports onPrev/onNext, caption, keyboard arrows, and Escape close', () => {
  const onPrev = vi.fn()
  const onNext = vi.fn()
  const onClose = vi.fn()

  render(
    <ImageLightbox
      src="/shot-1.png"
      alt="diagram"
      caption="图 1 / 2"
      onPrev={onPrev}
      onNext={onNext}
      onClose={onClose}
    />,
  )

  assert.ok(screen.getByRole('dialog', { name: '图片预览' }))
  assert.ok(screen.getByText('图 1 / 2'))
  fireEvent.click(screen.getByRole('button', { name: '上一张' }))
  fireEvent.click(screen.getByRole('button', { name: '下一张' }))
  assert.equal(onPrev.mock.calls.length, 1)
  assert.equal(onNext.mock.calls.length, 1)

  window.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowRight', bubbles: true }))
  assert.equal(onNext.mock.calls.length, 2)

  fireEvent.keyDown(document, { key: 'Escape' })
  assert.equal(onClose.mock.calls.length, 1)
})
