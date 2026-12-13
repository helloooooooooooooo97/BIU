import { useCallback, useEffect, useRef, useState } from 'react'
import { DRAFT_DEBOUNCE_MS, INPUT_DEBOUNCE_MS, clearDraft, writeDraft } from './composer-helpers.ts'

export function useComposerTimers() {
  const debounceRef = useRef<ReturnType<typeof setTimeout> | null>(null)
  const draftTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null)
  const pendingDraftRef = useRef<{ targetId: string; text: string } | null>(null)
  const canSubmitRef = useRef(false)
  const [canSubmit, setCanSubmit] = useState(false)

  const cancelCanSubmitTimer = useCallback(() => {
    if (debounceRef.current != null) {
      clearTimeout(debounceRef.current)
      debounceRef.current = null
    }
  }, [])

  const cancelDraftTimer = useCallback(() => {
    if (draftTimerRef.current != null) {
      clearTimeout(draftTimerRef.current)
      draftTimerRef.current = null
    }
    pendingDraftRef.current = null
  }, [])

  const flushDraftTimer = useCallback(() => {
    if (draftTimerRef.current != null) {
      clearTimeout(draftTimerRef.current)
      draftTimerRef.current = null
    }
    const pending = pendingDraftRef.current
    pendingDraftRef.current = null
    if (!pending) return
    if (pending.text.trim()) writeDraft(pending.targetId, pending.text)
    else clearDraft(pending.targetId)
  }, [])

  const resetCanSubmit = useCallback(() => {
    cancelCanSubmitTimer()
    canSubmitRef.current = false
    setCanSubmit(false)
  }, [cancelCanSubmitTimer])

  const scheduleCanSubmitValue = useCallback(
    (next: boolean) => {
      cancelCanSubmitTimer()
      if (next === canSubmitRef.current) {
        if (next) {
          canSubmitRef.current = true
          setCanSubmit(true)
        }
        return
      }
      debounceRef.current = setTimeout(() => {
        debounceRef.current = null
        canSubmitRef.current = next
        setCanSubmit(next)
      }, INPUT_DEBOUNCE_MS)
    },
    [cancelCanSubmitTimer],
  )

  const scheduleDraftWrite = useCallback(
    (targetId: string, text: string) => {
      if (pendingDraftRef.current && pendingDraftRef.current.targetId !== targetId) {
        flushDraftTimer()
      } else if (draftTimerRef.current != null) {
        clearTimeout(draftTimerRef.current)
        draftTimerRef.current = null
      }
      pendingDraftRef.current = { targetId, text }
      draftTimerRef.current = setTimeout(() => {
        draftTimerRef.current = null
        const pending = pendingDraftRef.current
        pendingDraftRef.current = null
        if (!pending) return
        if (pending.text.trim()) writeDraft(pending.targetId, pending.text)
        else clearDraft(pending.targetId)
      }, DRAFT_DEBOUNCE_MS)
    },
    [flushDraftTimer],
  )

  useEffect(
    () => () => {
      cancelCanSubmitTimer()
      flushDraftTimer()
    },
    [cancelCanSubmitTimer, flushDraftTimer],
  )

  return {
    canSubmit,
    cancelCanSubmitTimer,
    cancelDraftTimer,
    flushDraftTimer,
    resetCanSubmit,
    scheduleCanSubmitValue,
    scheduleDraftWrite,
  }
}
