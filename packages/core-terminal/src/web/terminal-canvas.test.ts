// @vitest-environment jsdom
import { afterEach, describe, expect, test } from 'vitest'
import {
  TERMINAL_FONT_SIZE,
  TERMINAL_LINE_HEIGHT,
  resolveTerminalFontFamily,
} from './terminal-canvas.tsx'

afterEach(() => {
  document.documentElement.style.removeProperty('--font-mono')
})

describe('terminal-canvas font configuration', () => {
  test('uses 12px font size so CLI matches chat visual scale', () => {
    expect(TERMINAL_FONT_SIZE).toBe(12)
    expect(TERMINAL_LINE_HEIGHT).toBe(1.35)
  })

  test('resolves --font-mono to a concrete font stack without CSS var()', () => {
    document.documentElement.style.setProperty(
      '--font-mono',
      '"SF Mono", "JetBrains Mono", ui-monospace, monospace',
    )
    const resolved = resolveTerminalFontFamily()
    expect(resolved).toBe('"SF Mono", "JetBrains Mono", ui-monospace, monospace')
    expect(resolved).not.toContain('var(')
  })

  test('falls back to a concrete monospace stack when --font-mono is unset or unresolved', () => {
    const fallbackUnset = resolveTerminalFontFamily()
    expect(fallbackUnset).not.toContain('var(')
    expect(fallbackUnset).toContain('ui-monospace')

    document.documentElement.style.setProperty('--font-mono', 'var(--font-mono)')
    const fallbackRecursive = resolveTerminalFontFamily()
    expect(fallbackRecursive).not.toContain('var(')
    expect(fallbackRecursive).toContain('ui-monospace')
  })
})
