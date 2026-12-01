// @vitest-environment jsdom
import assert from 'node:assert/strict'
import { afterEach, describe, test } from 'vitest'
import { cleanup, fireEvent, render } from '@testing-library/react'
import { AppearanceStudioSection } from './appearance-studio.tsx'
import {
  readAccent,
  readAmbientTint,
  readDensity,
  readFont,
  readLayout,
  readSurface,
  readTheme,
  resetAppearance,
} from './theme.ts'

afterEach(() => {
  cleanup()
  localStorage.clear()
  resetAppearance()
})

describe('AppearanceStudioSection', () => {
  test('renders live preview, previews preset on hover, applies preset on click, and resets cleanly', () => {
    localStorage.clear()
    resetAppearance()
    const view = render(<AppearanceStudioSection />)

    const preview = view.getByTestId('settings-studio-preview')
    assert.equal(preview.getAttribute('data-preview-mode'), 'light')
    assert.equal(preview.getAttribute('data-preview-surface'), 'clean')
    assert.equal(view.queryByTestId('settings-appearance-reset'), null)

    // Hovering a preset updates the live mini preview without mutating stored theme yet
    const midnightBtn = view.getByTestId('settings-preset-linear-midnight')
    fireEvent.mouseEnter(midnightBtn)
    assert.equal(preview.getAttribute('data-preview-mode'), 'dark')
    assert.equal(preview.getAttribute('data-preview-surface'), 'slate')
    assert.equal(readTheme(), 'light')

    // Clicking applies the preset and reveals reset button
    fireEvent.click(midnightBtn)
    assert.equal(readTheme(), 'dark')
    assert.equal(readSurface(), 'slate')
    assert.equal(readAccent(), 'blue')
    assert.equal(readAmbientTint(), 'soft')
    assert.ok(view.getByTestId('settings-appearance-reset'))

    // Fine-grained controls update individually
    fireEvent.click(view.getByTestId('settings-font-mono'))
    fireEvent.click(view.getByTestId('settings-density-compact'))
    fireEvent.click(view.getByTestId('settings-ambient-tint-vivid'))
    fireEvent.click(view.getByTestId('settings-layout-default'))
    assert.equal(readFont(), 'mono')
    assert.equal(readDensity(), 'compact')
    assert.equal(readAmbientTint(), 'vivid')
    assert.equal(readLayout(), 'default')

    // Reset restores defaults
    fireEvent.click(view.getByTestId('settings-appearance-reset'))
    assert.equal(readTheme(), 'light')
    assert.equal(readSurface(), 'clean')
    assert.equal(readFont(), 'sans')
    assert.equal(readDensity(), 'comfortable')
    assert.equal(readAmbientTint(), 'off')
    assert.equal(readLayout(), 'inspector-left')
  })
})
