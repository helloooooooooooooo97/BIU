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

test('Image defaults to loading=lazy and decoding=async, allows overrides, and syncs cached complete images without skeleton flash', () => {
  const { rerender } = render(<Image src="/lazy.png" alt="lazy-pic" />)
  const img = screen.getByAltText('lazy-pic') as HTMLImageElement
  assert.equal(img.getAttribute('loading'), 'lazy')
  assert.equal(img.getAttribute('decoding'), 'async')

  rerender(<Image src="/eager.png" alt="eager-pic" loading="eager" decoding="sync" />)
  const eagerImg = screen.getByAltText('eager-pic') as HTMLImageElement
  assert.equal(eagerImg.getAttribute('loading'), 'eager')
  assert.equal(eagerImg.getAttribute('decoding'), 'sync')

  // Simulate already-cached browser image where complete=true & naturalWidth>0 before layout effect runs
  const origComplete = Object.getOwnPropertyDescriptor(HTMLImageElement.prototype, 'complete')
  const origNaturalWidth = Object.getOwnPropertyDescriptor(HTMLImageElement.prototype, 'naturalWidth')
  Object.defineProperty(HTMLImageElement.prototype, 'complete', { configurable: true, get: () => true })
  Object.defineProperty(HTMLImageElement.prototype, 'naturalWidth', { configurable: true, get: () => 120 })
  try {
    cleanup()
    render(<Image src="/cached.png" alt="cached-pic" />)
    assert.equal(document.querySelector('.biu-image-skeleton'), null)
    const cachedImg = screen.getByAltText('cached-pic')
    assert.match(cachedImg.className, /opacity-100/)
  } finally {
    if (origComplete) Object.defineProperty(HTMLImageElement.prototype, 'complete', origComplete)
    else delete (HTMLImageElement.prototype as unknown as Record<string, unknown>).complete
    if (origNaturalWidth) Object.defineProperty(HTMLImageElement.prototype, 'naturalWidth', origNaturalWidth)
    else delete (HTMLImageElement.prototype as unknown as Record<string, unknown>).naturalWidth
  }
})
