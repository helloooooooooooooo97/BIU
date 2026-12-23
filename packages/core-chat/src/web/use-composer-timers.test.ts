/** @vitest-environment jsdom */
import assert from 'node:assert/strict'
import { afterEach, beforeEach, describe, it, vi } from 'vitest'
import { act, renderHook } from '@testing-library/react'
import { DRAFT_DEBOUNCE_MS, handleComposerEditorKeyDown, readDraftMap, writeDraft } from './composer-helpers.ts'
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

  it('ignores key-repeat Enter events in handleComposerEditorKeyDown without double submitting', () => {
    let submits = 0
    const dummyView = { state: { doc: { textContent: '', descendants: () => {} } } } as unknown as Parameters<
      typeof handleComposerEditorKeyDown
    >[0]['view']

    const first = new KeyboardEvent('keydown', { key: 'Enter', repeat: false, cancelable: true, bubbles: true })
    const stopFirst = vi.spyOn(first, 'stopPropagation')
    const handledFirst = handleComposerEditorKeyDown({
      view: dummyView,
      event: first,
      mentionOpen: false,
      slashOpen: false,
      slashHasItems: false,
      hasPendingImages: false,
      requestSubmit: () => {
        submits += 1
      },
      popLastImage: () => {},
    })
    assert.equal(handledFirst, true)
    assert.equal(first.defaultPrevented, true)
    assert.equal(stopFirst.mock.calls.length, 1, 'Enter keydown must stop propagation')
    assert.equal(submits, 1)

    const repeated = new KeyboardEvent('keydown', { key: 'Enter', repeat: true, cancelable: true, bubbles: true })
    const stopRepeat = vi.spyOn(repeated, 'stopPropagation')
    const handledRepeat = handleComposerEditorKeyDown({
      view: dummyView,
      event: repeated,
      mentionOpen: false,
      slashOpen: false,
      slashHasItems: false,
      hasPendingImages: false,
      requestSubmit: () => {
        submits += 1
      },
      popLastImage: () => {},
    })
    assert.equal(handledRepeat, true)
    assert.equal(repeated.defaultPrevented, true)
    assert.equal(stopRepeat.mock.calls.length, 1, 'repeated Enter keydown must stop propagation')
    assert.equal(submits, 1, 'repeated Enter keydown must not call requestSubmit a second time')
  })
})
