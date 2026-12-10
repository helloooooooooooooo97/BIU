import { AsyncLocalStorage } from 'node:async_hooks'

const MAX_CONTEXT_LABEL_LEN = 80

const obsContextAls = new AsyncLocalStorage<string>()
const activeTaskCounts = new Map<string, number>()

function normalizeContextLabel(label: string): string {
  return String(label ?? '')
    .trim()
    .slice(0, MAX_CONTEXT_LABEL_LEN)
}

function incrementActiveTask(label: string): void {
  activeTaskCounts.set(label, (activeTaskCounts.get(label) ?? 0) + 1)
}

function decrementActiveTask(label: string): void {
  const next = (activeTaskCounts.get(label) ?? 0) - 1
  if (next <= 0) {
    activeTaskCounts.delete(label)
  } else {
    activeTaskCounts.set(label, next)
  }
}

/**
 * Runs a synchronous or async background task/operation under an observability
 * context label (propagated via AsyncLocalStorage and tracked while active).
 */
export function runWithObsContext<T>(label: string, fn: () => T): T {
  const clean = normalizeContextLabel(label)
  if (!clean) return fn()

  incrementActiveTask(clean)
  let isAsync = false
  try {
    const result = obsContextAls.run(clean, fn)
    if (result && typeof (result as unknown as PromiseLike<unknown>).then === 'function') {
      isAsync = true
      return (result as unknown as Promise<unknown>).finally(() => {
        decrementActiveTask(clean)
      }) as unknown as T
    }
    return result
  } finally {
    if (!isAsync) {
      decrementActiveTask(clean)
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
