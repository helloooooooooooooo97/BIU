import { afterEach, describe, expect, it, vi } from 'vitest'
import { runWithFinally } from './async-utils.ts'
import {
  collectClipboardFiles,
  collectClipboardImages,
  collectImageFiles,
  exactFileFingerprint,
  uniqueFiles,
  uniqueImageFiles,
} from './clipboard-files.ts'
import { ensureStyleTag } from './style-tag.ts'
import { formatRelativeTime, formatShortDateTime } from './time-format.ts'
import { isDocStartSelection, shouldLeaveContentForTitle, slugTagId } from './ui-utils.ts'

describe('runWithFinally', () => {
  it('runs onFinally on resolve and returns task result', async () => {
    const onFinally = vi.fn()
    const res = await runWithFinally(async () => 42, onFinally)
    expect(res).toBe(42)
    expect(onFinally).toHaveBeenCalledTimes(1)
  })

  it('runs onFinally even when task rejects', async () => {
    const onFinally = vi.fn()
    await expect(
      runWithFinally(async () => {
        throw new Error('boom')
      }, onFinally),
    ).rejects.toThrow('boom')
    expect(onFinally).toHaveBeenCalledTimes(1)
  })
})

describe('ensureStyleTag', () => {
  afterEach(() => {
    document.head.innerHTML = ''
  })

  it('injects once, updates on CSS change, and re-injects if detached', () => {
    ensureStyleTag('test-style-id', '.a{color:red}')
    ensureStyleTag('test-style-id', '.a{color:red}')
    expect(document.querySelectorAll('#test-style-id')).toHaveLength(1)
    expect(document.getElementById('test-style-id')?.textContent).toBe('.a{color:red}')

    ensureStyleTag('test-style-id', '.a{color:blue}')
    expect(document.querySelectorAll('#test-style-id')).toHaveLength(1)
    expect(document.getElementById('test-style-id')?.textContent).toBe('.a{color:blue}')

    document.getElementById('test-style-id')?.remove()
    ensureStyleTag('test-style-id', '.a{color:blue}')
    expect(document.querySelectorAll('#test-style-id')).toHaveLength(1)
  })
})

describe('time-format', () => {
  it('formats relative time for today, yesterday, same year, and prior year', () => {
    const now = new Date(2026, 4, 15, 14, 30).getTime()
    expect(formatRelativeTime(undefined, now)).toBe('')
    expect(formatRelativeTime(0, now)).toBe('')
    expect(formatRelativeTime(new Date(2026, 4, 15, 9, 5).getTime(), now)).toBe('09:05')
    expect(formatRelativeTime(new Date(2026, 4, 14, 23, 59).getTime(), now)).toBe('昨天')
    expect(formatRelativeTime(new Date(2026, 0, 7, 8, 0).getTime(), now)).toBe('01/07')
    expect(formatRelativeTime(new Date(2025, 11, 31, 8, 0).getTime(), now)).toBe('2025/12/31')
  })

  it('formats short date-time for same day and other days', () => {
    const now = new Date(2026, 4, 15, 14, 30).getTime()
    expect(formatShortDateTime(undefined, now)).toBe('')
    expect(formatShortDateTime(new Date(2026, 4, 15, 9, 5).getTime(), now)).toBe('09:05')
    const prev = formatShortDateTime(new Date(2026, 4, 10, 9, 5).getTime(), now)
    expect(prev).toContain('09:05')
    expect(prev).not.toBe('09:05')
  })
})

describe('clipboard-files', () => {
  const mkFile = (name: string, type: string, size: number, lastModified = 100) =>
    new File([new Uint8Array(size)], name, { type, lastModified })

  it('deduplicates images by type+size by default and supports custom options', () => {
    const a = mkFile('a.png', 'image/png', 16, 1)
    const twin = mkFile('b.png', 'image/png', 16, 2)
    const svg = mkFile('c.svg', 'image/svg+xml', 16, 3)
    const txt = mkFile('d.txt', 'text/plain', 16, 4)

    expect(uniqueImageFiles([a, twin, svg, txt])).toEqual([a])
    expect(collectImageFiles([a, twin])).toEqual([a])
    expect(
      uniqueImageFiles([a, twin, svg, txt], {
        accept: (f) => f.type.startsWith('image/'),
        fingerprint: exactFileFingerprint,
      }),
    ).toEqual([a, twin, svg])
    expect(uniqueFiles([a, a, txt])).toEqual([a, txt])
  })

  it('collects from clipboard files first, falling back to items', () => {
    const shot = mkFile('shot.png', 'image/png', 24)
    const fromFiles = {
      files: [shot] as unknown as FileList,
      items: [{ kind: 'file' as const, getAsFile: () => mkFile('x.png', 'image/png', 24) }],
    } as unknown as DataTransfer
    expect(collectClipboardImages(fromFiles)).toEqual([shot])

    const fromItems = {
      files: [] as unknown as FileList,
      items: [{ kind: 'file' as const, getAsFile: () => shot }],
    } as unknown as DataTransfer
    expect(collectClipboardFiles(fromItems)).toEqual([shot])
  })
})

describe('ui-utils', () => {
  it('generates collision-free slug tag IDs', () => {
    const used = new Set(['hello', 'f-123'])
    expect(slugTagId('Hello', used)).toBe('hello-2')
    expect(slugTagId('123', used)).toBe('f-123-2')
    expect(slugTagId('   ', new Set())).toBe('tag')
  })

  it('checks title/content navigation predicates', () => {
    expect(isDocStartSelection(0, true, 0)).toBe(true)
    expect(shouldLeaveContentForTitle('ArrowUp', { shiftKey: false }, 0, true, 0)).toBe(true)
    expect(shouldLeaveContentForTitle('Backspace', { shiftKey: false }, 0, true, 0, true)).toBe(false)
    expect(shouldLeaveContentForTitle('Backspace', { shiftKey: false, isComposing: true }, 0, true, 0)).toBe(false)
  })
})
