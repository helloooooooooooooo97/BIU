import { useRef } from 'react'

const EDITOR_COMMIT_DEBOUNCE_MS = 400
const EDITOR_COMMIT_MAX_WAIT_MS = 2_000

export function useLocalCommitScheduler() {
  const timerRef = useRef<ReturnType<typeof setTimeout> | null>(null)
  const maxCommitTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null)
  const idleCommitRef = useRef<number | null>(null)
  const pendingMicrotaskSeqRef = useRef(0)
  const pendingMicrotaskActiveRef = useRef(false)
  const typedAtRef = useRef(0)

  const hasPendingLocalCommit = () =>
    timerRef.current !== null ||
    maxCommitTimerRef.current !== null ||
    idleCommitRef.current !== null ||
    pendingMicrotaskActiveRef.current

  const cancelScheduledCommit = () => {
    let hadPending = false
    if (timerRef.current) {
      clearTimeout(timerRef.current)
      timerRef.current = null
      hadPending = true
    }
    if (maxCommitTimerRef.current) {
      clearTimeout(maxCommitTimerRef.current)
      maxCommitTimerRef.current = null
      hadPending = true
    }
    if (idleCommitRef.current != null) {
      if (typeof window !== 'undefined' && typeof window.cancelIdleCallback === 'function') {
        window.cancelIdleCallback(idleCommitRef.current)
      }
      idleCommitRef.current = null
      hadPending = true
    }
    if (pendingMicrotaskActiveRef.current) {
      pendingMicrotaskSeqRef.current += 1
      pendingMicrotaskActiveRef.current = false
      hadPending = true
    }
    return hadPending
  }

  const scheduleCommit = (run: () => void) => {
    typedAtRef.current = Date.now()
    if (timerRef.current) {
      clearTimeout(timerRef.current)
      timerRef.current = null
    }
    if (idleCommitRef.current != null) {
      if (typeof window !== 'undefined' && typeof window.cancelIdleCallback === 'function') {
        window.cancelIdleCallback(idleCommitRef.current)
      }
      idleCommitRef.current = null
    }
    if (pendingMicrotaskActiveRef.current) {
      pendingMicrotaskSeqRef.current += 1
      pendingMicrotaskActiveRef.current = false
    }
    const flushNow = () => {
      if (timerRef.current) {
        clearTimeout(timerRef.current)
        timerRef.current = null
      }
      if (maxCommitTimerRef.current) {
        clearTimeout(maxCommitTimerRef.current)
        maxCommitTimerRef.current = null
      }
      const runCommit = () => {
        idleCommitRef.current = null
        run()
      }
      if (typeof window !== 'undefined' && typeof window.requestIdleCallback === 'function') {
        idleCommitRef.current = window.requestIdleCallback(runCommit, { timeout: 250 })
      } else {
        const seq = ++pendingMicrotaskSeqRef.current
        pendingMicrotaskActiveRef.current = true
        queueMicrotask(() => {
          if (pendingMicrotaskSeqRef.current !== seq) return
          pendingMicrotaskActiveRef.current = false
          runCommit()
        })
      }
    }
    timerRef.current = setTimeout(flushNow, EDITOR_COMMIT_DEBOUNCE_MS)
    // Guarantee bounded commit latency even under sustained continuous typing (prevents save starvation)
    if (maxCommitTimerRef.current === null) {
      maxCommitTimerRef.current = setTimeout(flushNow, EDITOR_COMMIT_MAX_WAIT_MS)
    }
  }

  const scheduleMicrotaskCommit = (run: () => void) => {
    cancelScheduledCommit()
    const seq = ++pendingMicrotaskSeqRef.current
    pendingMicrotaskActiveRef.current = true
    queueMicrotask(() => {
      if (pendingMicrotaskSeqRef.current !== seq) return
      pendingMicrotaskActiveRef.current = false
      run()
    })
  }

  return {
    typedAtRef,
    hasPendingLocalCommit,
    cancelScheduledCommit,
    scheduleCommit,
    scheduleMicrotaskCommit,
  }
}
