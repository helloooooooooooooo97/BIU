import { createExternalStore } from '@biu/web-client/external-store'

/** 全局彩蛋：所有 session 的 mascot 一起跳舞。 */
export const MASCOT_DANCE_MIN_MS = 1500
export const MASCOT_DANCE_MAX_MS = 60_000
export const MASCOT_DANCE_DEFAULT_MS = 8000

export function clampMascotDanceDurationMs(durationMs: unknown): number {
  if (typeof durationMs !== 'number' || !Number.isFinite(durationMs)) {
    return MASCOT_DANCE_DEFAULT_MS
  }
  return Math.min(MASCOT_DANCE_MAX_MS, Math.max(MASCOT_DANCE_MIN_MS, Math.round(durationMs)))
}

export type MascotDanceShape = 'heart' | 'circle' | 'square' | 'row' | 'biu'

type MascotDanceState = {
  until: number
  shape: MascotDanceShape
}

const danceStore = createExternalStore<MascotDanceState>({ until: 0, shape: 'circle' })
let danceTimer: ReturnType<typeof setTimeout> | null = null

/**
 * 触发一场全局 mascot 跳舞。由 snapshot 收到 host 的 'mascot' 广播时调用。
 * 多次触发会延长/重置剩余时长，但不会叠加新定时器。
 */
export function startMascotDance(
  durationMs = MASCOT_DANCE_DEFAULT_MS,
  shape: MascotDanceShape = 'circle',
) {
  if (!shape || !['heart', 'circle', 'square', 'row', 'biu'].includes(shape)) shape = 'circle'
  const now = Date.now()
  const until = now + clampMascotDanceDurationMs(durationMs)
  const prev = danceStore.getSnapshot()
  // 取较晚的结束点，让连续触发顺延结束
  const nextUntil = Math.max(prev.until, until)
  if (danceTimer) clearTimeout(danceTimer)
  const left = Math.max(0, nextUntil - now)
  danceStore.set({ until: nextUntil, shape })
  danceTimer = setTimeout(() => {
    danceTimer = null
    danceStore.set((cur) => ({ ...cur, until: 0 }))
  }, left)
}

export function mascotDanceShape(): MascotDanceShape {
  return danceStore.getSnapshot().shape
}

/** 仍在跳舞窗口内返回剩余毫秒，否则 0。 */
export function remainingMascotDanceMs(): number {
  const until = danceStore.getSnapshot().until
  if (!until) return 0
  const left = until - Date.now()
  if (left <= 0) {
    danceStore.set((cur) => (cur.until ? { ...cur, until: 0 } : cur))
    return 0
  }
  return left
}

export function isMascotDancing(): boolean {
  return remainingMascotDanceMs() > 0
}

export function subscribeMascotDance(fn: () => void): () => void {
  return danceStore.subscribe(fn)
}
