// @vitest-environment node
import { afterEach, describe, expect, it, vi } from 'vitest'
import { palette, type CliWritable } from '../io.ts'
import { StatusSpinner } from './spinner.ts'

const pal = palette({ stdoutIsTTY: false, env: {} })

function makeOut(columns?: number): CliWritable & { columns?: number; chunks: string[] } {
  const chunks: string[] = []
  return {
    columns,
    chunks,
    write(chunk: string) {
      chunks.push(chunk)
      return true
    },
  }
}

afterEach(() => {
  vi.useRealTimers()
  vi.restoreAllMocks()
})

describe('StatusSpinner', () => {
  it('reads terminal width from this.out.columns instead of hardcoded process.stdout.columns', () => {
    vi.useFakeTimers()
    vi.setSystemTime(new Date('2026-01-01T00:00:00Z'))
    const prevDescriptor = Object.getOwnPropertyDescriptor(process.stdout, 'columns')
    Object.defineProperty(process.stdout, 'columns', { value: 200, configurable: true, writable: true })

    try {
      const detail = 'alpha beta gamma delta epsilon zeta eta theta iota kappa lambda'

      // Narrow stream: even though process.stdout.columns is 200, detail is clipped to out.columns=36.
      const narrow = makeOut(36)
      const narrowSpinner = new StatusSpinner(narrow, pal, true)
      narrowSpinner.start('Thinking', detail)
      narrowSpinner.stop()
      const narrowFrame = narrow.chunks[0]!.replace(/^\r\x1b\[2K/, '')
      expect(narrowFrame.length).toBeLessThanOrEqual(36)
      expect(narrowFrame).toContain('…')

      // Very narrow stream: no room for detail (> 8 required), omits detail cleanly.
      const tiny = makeOut(20)
      const tinySpinner = new StatusSpinner(tiny, pal, true)
      tinySpinner.start('Thinking', detail)
      tinySpinner.stop()
      const tinyFrame = tiny.chunks[0]!.replace(/^\r\x1b\[2K/, '')
      expect(tinyFrame).toBe('⠋ Thinking (0.0s)')

      // Wide stream: fits the full detail even when process.stdout.columns is tiny.
      Object.defineProperty(process.stdout, 'columns', { value: 15, configurable: true, writable: true })
      const wide = makeOut(120)
      const wideSpinner = new StatusSpinner(wide, pal, true)
      wideSpinner.start('Thinking', detail)
      wideSpinner.stop()
      const wideFrame = wide.chunks[0]!.replace(/^\r\x1b\[2K/, '')
      expect(wideFrame).toContain(detail)
    } finally {
      if (prevDescriptor) Object.defineProperty(process.stdout, 'columns', prevDescriptor)
      else delete (process.stdout as { columns?: number }).columns
    }
  })

  it('falls back safely to 100 columns when out.columns is missing or invalid', () => {
    vi.useFakeTimers()
    vi.setSystemTime(new Date('2026-01-01T00:00:00Z'))
    const longDetail = 'x'.repeat(120)

    for (const invalid of [undefined, 0, -20, Number.NaN]) {
      const out = makeOut(invalid)
      const spinner = new StatusSpinner(out, pal, true)
      spinner.start('Working', longDetail)
      spinner.stop()
      const frame = out.chunks[0]!.replace(/^\r\x1b\[2K/, '')
      expect(frame.length).toBeLessThanOrEqual(100)
      expect(frame.endsWith('…')).toBe(true)
    }
  })
})
