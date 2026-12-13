/** @vitest-environment jsdom */
import assert from 'node:assert/strict'
import { afterEach, beforeEach, describe, it, vi } from 'vitest'
import { act, renderHook } from '@testing-library/react'
import { DRAFT_DEBOUNCE_MS, readDraftMap, writeDraft } from './composer-helpers.ts'
import { useComposerTimers } from './use-composer-timers.ts'

describe('useComposerTimers', () => {
  beforeEach(() => {
    localStorage.clear()
    vi.useFakeTimers()
  })

  afterEach(() => {
    vi.useRealTimers()
    localStorage.clear()
  })

  it('persists pending draft on unmount before debounce fires', () => {
    const { result, unmount } = renderHook(() => useComposerTimers())

    act(() => {
      result.current.scheduleDraftWrite('sess-1', 'unsaved message')
    })
    assert.equal(readDraftMap()['sess-1'], undefined)

    unmount()
    assert.equal(readDraftMap()['sess-1'], 'unsaved message')
  })

  it('clears stored draft on flushDraftTimer when pending text is blank', () => {
    writeDraft('sess-2', 'old draft')
    const { result } = renderHook(() => useComposerTimers())

    act(() => {
      result.current.scheduleDraftWrite('sess-2', '   ')
      result.current.flushDraftTimer()
    })
    assert.equal(readDraftMap()['sess-2'], undefined)
  })

  it('drops pending draft without writing when cancelDraftTimer is called', () => {
    const { result, unmount } = renderHook(() => useComposerTimers())

    act(() => {
      result.current.scheduleDraftWrite('sess-3', 'should not persist')
      result.current.cancelDraftTimer()
    })
    vi.advanceTimersByTime(DRAFT_DEBOUNCE_MS + 50)
    unmount()
    assert.equal(readDraftMap()['sess-3'], undefined)
  })

  it('flushes previous session draft when scheduling a write for a different session', () => {
    const { result } = renderHook(() => useComposerTimers())

    act(() => {
      result.current.scheduleDraftWrite('sess-a', 'draft A')
      result.current.scheduleDraftWrite('sess-b', 'draft B')
    })
    assert.equal(readDraftMap()['sess-a'], 'draft A')
    assert.equal(readDraftMap()['sess-b'], undefined)

    vi.advanceTimersByTime(DRAFT_DEBOUNCE_MS)
    assert.equal(readDraftMap()['sess-b'], 'draft B')
  })
})
