/**
 * Shared primitives for the Home "Focus & Health" widgets (focus timer, hydration,
 * stand reminder, move/stretch):
 *
 * - local-date keys and countdown formatting
 * - safe integer clamping for user-configurable durations/goals
 * - a tiny workspace-scoped, localStorage-backed external store (cross-tab aware)
 * - module-level wall-clock alarms that keep firing after the Home view unmounts
 * - a notice helper that writes into the BIU notification inbox via the real
 *   `POST /api/db/notices/notify` endpoint (same path as the `notify` tool / `biu notify`)
 *
 * Pure and React-free so it can be unit tested in isolation.
 */
import { onAppEvent } from '@biu/web-client/app-events'
import { readStorageString, writeStorageString } from '@biu/web-client/client-storage'
import { callApiResult } from '@biu/web-client/typed-api'
import { NOTICE_CONTRACTS } from '@biu/types/api-contracts'

export const MINUTE_MS = 60_000

export function pad2(n: number): string {
  return String(n).padStart(2, '0')
}

export function localDateKey(date: Date): string {
  return `${date.getFullYear()}-${pad2(date.getMonth() + 1)}-${pad2(date.getDate())}`
}

/** Formats a remaining duration as `MM:SS` (or `H:MM:SS` from one hour), rounding seconds up. */
export function formatCountdown(ms: number): string {
  const totalSeconds = Math.max(0, Math.ceil((Number.isFinite(ms) ? ms : 0) / 1000))
  const hours = Math.floor(totalSeconds / 3600)
  const minutes = Math.floor((totalSeconds % 3600) / 60)
  const seconds = totalSeconds % 60
  return hours > 0 ? `${hours}:${pad2(minutes)}:${pad2(seconds)}` : `${pad2(minutes)}:${pad2(seconds)}`
}

/** Formats a wall-clock timestamp as local `HH:MM`. */
export function formatClockTime(ts: number): string {
  const date = new Date(ts)
  return `${pad2(date.getHours())}:${pad2(date.getMinutes())}`
}

export interface IntRange {
  min: number
  max: number
  step?: number
}

/** Rounds and clamps `raw` into `[min, max]`; non-numeric input falls back to `fallback`. */
export function clampInt(raw: unknown, range: IntRange, fallback: number): number {
  const num = typeof raw === 'string' && raw.trim() ? Number(raw) : raw
  if (typeof num !== 'number' || !Number.isFinite(num)) return fallback
  return Math.min(range.max, Math.max(range.min, Math.round(num)))
}

export function clamp01(value: number): number {
  if (!Number.isFinite(value)) return 0
  return Math.min(1, Math.max(0, value))
}

export function asRecord(raw: unknown): Record<string, unknown> {
  return raw && typeof raw === 'object' && !Array.isArray(raw) ? (raw as Record<string, unknown>) : {}
}

export function asTimestamp(raw: unknown): number {
  return typeof raw === 'number' && Number.isFinite(raw) && raw > 0 ? raw : 0
}

export function asDateKey(raw: unknown): string {
  return typeof raw === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(raw) ? raw : ''
}

export function createRunId(now: number): string {
  return `${now.toString(36)}-${Math.random().toString(36).slice(2, 8)}`
}

// ---------------------------------------------------------------------------
// Workspace-scoped persisted store
// ---------------------------------------------------------------------------

const STORAGE_OPTS = { area: 'local', scope: 'workspace' } as const

export interface WellnessStore<T> {
  readonly key: string
  get: () => T
  set: (next: T | ((prev: T) => T)) => T
  subscribe: (listener: () => void) => () => void
}

export interface WellnessStoreOptions<T> {
  key: string
  normalize: (raw: unknown) => T
  /** Invoked after every write and external change (other tab / workspace switch). */
  onChange?: () => void
}

/**
 * localStorage-backed store whose snapshot is cached by raw string, so it is safe to use with
 * `useSyncExternalStore`. Reads always go through storage, which keeps every widget instance,
 * module-level alarm and browser tab consistent (and lets completion checks dedupe reliably).
 */
export function createWellnessStore<T>({ key, normalize, onChange }: WellnessStoreOptions<T>): WellnessStore<T> {
  let hasCache = false
  let cachedRaw: string | null = null
  let cachedValue: T
  let memoryOnly = false
  const listeners = new Set<() => void>()
  let detach: (() => void) | null = null

  const parse = (raw: string | null): T => {
    if (!raw) return normalize(null)
    try {
      return normalize(JSON.parse(raw))
    } catch {
      return normalize(null)
    }
  }

  const get = (): T => {
    const raw = readStorageString(key, STORAGE_OPTS)
    if (raw === null && memoryOnly && hasCache) return cachedValue
    if (hasCache && raw === cachedRaw) return cachedValue
    hasCache = true
    cachedRaw = raw
    cachedValue = parse(raw)
    return cachedValue
  }

  const emit = () => {
    onChange?.()
    for (const listener of [...listeners]) listener()
  }

  const set = (next: T | ((prev: T) => T)): T => {
    const prev = get()
    const value = typeof next === 'function' ? (next as (prev: T) => T)(prev) : next
    if (Object.is(value, prev)) return prev
    const raw = JSON.stringify(value)
    memoryOnly = !writeStorageString(key, raw, STORAGE_OPTS)
    hasCache = true
    cachedRaw = memoryOnly ? null : raw
    cachedValue = value
    emit()
    return value
  }

  const attach = () => {
    if (detach || typeof window === 'undefined') return
    const onStorage = (event: StorageEvent) => {
      if (event.key === null || event.key === key || event.key.startsWith(`${key}::`)) emit()
    }
    window.addEventListener('storage', onStorage)
    // Workspace-scoped keys change physically after a workspace switch; re-read on the next tick.
    const offWorkspace = onAppEvent('biu:workspace-switch', () => {
      setTimeout(emit, 0)
    })
    detach = () => {
      window.removeEventListener('storage', onStorage)
      offWorkspace()
    }
  }

  const subscribe = (listener: () => void) => {
    listeners.add(listener)
    attach()
    return () => {
      listeners.delete(listener)
      if (listeners.size === 0 && detach) {
        detach()
        detach = null
      }
    }
  }

  return { key, get, set, subscribe }
}

// ---------------------------------------------------------------------------
// Wall-clock alarms
// ---------------------------------------------------------------------------

/** setTimeout clamps delays above 2^31-1 ms; re-check periodically instead. */
const MAX_ALARM_DELAY_MS = 6 * 60 * MINUTE_MS
const alarms = new Map<string, ReturnType<typeof setTimeout>>()

/**
 * Schedules (or replaces / clears with `null`) a module-level alarm for `id` at wall-clock `dueAt`.
 * The callback must be idempotent: it re-validates against persisted state, so late or early
 * wake-ups (background-tab throttling, system sleep, clamped delays) are harmless.
 */
export function scheduleWellnessAlarm(
  id: string,
  dueAt: number | null,
  fire: () => void,
  now: number = Date.now(),
): void {
  const prev = alarms.get(id)
  if (prev !== undefined) {
    clearTimeout(prev)
    alarms.delete(id)
  }
  if (!dueAt || !Number.isFinite(dueAt)) return
  const delay = Math.min(MAX_ALARM_DELAY_MS, Math.max(0, dueAt - now) + 40)
  alarms.set(
    id,
    setTimeout(() => {
      alarms.delete(id)
      fire()
    }, delay),
  )
}

export function hasWellnessAlarm(id: string): boolean {
  return alarms.has(id)
}

export function cancelAllWellnessAlarms(): void {
  for (const timer of alarms.values()) clearTimeout(timer)
  alarms.clear()
}

// ---------------------------------------------------------------------------
// Notification inbox
// ---------------------------------------------------------------------------

export type WellnessNoticeLevel = 'info' | 'success' | 'warning'

export interface WellnessNoticeInput {
  title: string
  body?: string
  level?: WellnessNoticeLevel
}

/**
 * Writes a notice into the BIU inbox and pops a toast (`channel: 'both'`). Never throws:
 * network/HTTP failures resolve to `false` so timers and UI keep working.
 */
export async function sendWellnessNotice(input: WellnessNoticeInput): Promise<boolean> {
  const title = input.title.trim()
  if (!title) return false
  try {
    const res = await callApiResult(NOTICE_CONTRACTS.notify, {
      body: {
        title,
        ...(input.body ? { body: input.body } : {}),
        level: input.level ?? 'info',
        kind: 'system',
        channel: 'both',
      },
    })
    return res.ok
  } catch {
    return false
  }
}
