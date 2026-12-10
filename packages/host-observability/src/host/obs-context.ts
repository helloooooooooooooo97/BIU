import { AsyncLocalStorage } from 'node:async_hooks'

const MAX_CONTEXT_LABEL_LEN = 80
const MAX_ACTIVE_TASK_LABELS = 256
const OVERFLOW_TASK_LABEL = '__other__'

const obsContextAls = new AsyncLocalStorage<string>()
const activeTaskCounts = new Map<string, number>()

function normalizeContextLabel(label: string): string {
  const raw = String(label ?? '')
  const bounded = raw.length > MAX_CONTEXT_LABEL_LEN * 2 ? raw.slice(0, MAX_CONTEXT_LABEL_LEN * 2) : raw
  return bounded.trim().slice(0, MAX_CONTEXT_LABEL_LEN)
}

function incrementActiveTask(label: string): string {
  const key = activeTaskCounts.has(label) || activeTaskCounts.size < MAX_ACTIVE_TASK_LABELS ? label : OVERFLOW_TASK_LABEL
  activeTaskCounts.set(key, (activeTaskCounts.get(key) ?? 0) + 1)
  return key
}

function decrementActiveTask(key: string): void {
  const next = (activeTaskCounts.get(key) ?? 0) - 1
  if (next <= 0) {
    activeTaskCounts.delete(key)
  } else {
    activeTaskCounts.set(key, next)
  }
}

/**
 * Runs a synchronous or async background task/operation under an observability
 * context label (propagated via AsyncLocalStorage and tracked while active).
 */
export function runWithObsContext<T>(label: string, fn: () => T): T {
  const clean = normalizeContextLabel(label)
  if (!clean) return fn()

  const trackedKey = incrementActiveTask(clean)
  let isAsync = false
  try {
    const result = obsContextAls.run(clean, fn)
    if (result && typeof (result as unknown as PromiseLike<unknown>).then === 'function') {
      isAsync = true
      return (result as unknown as Promise<unknown>).finally(() => {
        decrementActiveTask(trackedKey)
      }) as unknown as T
    }
    return result
  } finally {
    if (!isAsync) {
      decrementActiveTask(trackedKey)
    }
  }
}

/**
 * Returns the active AsyncLocalStorage observability context label, if any.
 */
export function currentObsContext(): string | null {
  return obsContextAls.getStore() ?? null
}

/**
 * Returns currently running background task labels (deduplicated with count suffix when > 1).
 */
export function getActiveObsContexts(limit = 10): string[] {
  if (activeTaskCounts.size === 0) return []
  return [...activeTaskCounts.entries()]
    .sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))
    .slice(0, limit)
    .map(([label, count]) => (count > 1 ? `${label} (x${count})` : label))
}
