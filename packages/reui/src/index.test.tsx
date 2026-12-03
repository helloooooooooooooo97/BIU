import { afterEach, expect, test } from 'vitest'
import { cleanup, render } from '@testing-library/react'
import { ReUI, installReUIStyles } from './index.tsx'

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
