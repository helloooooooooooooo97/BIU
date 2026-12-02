import { createExternalStore } from '@biu/biu-ui/external-store'

/** 全局彩蛋：所有 session 的 mascot 一起跳舞。 */
export const MASCOT_DANCE_DEFAULT_MS = 8000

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
  const until = Date.now() + Math.max(1500, durationMs)
  const prev = danceStore.getSnapshot()
  // 取较晚的结束点，让连续触发顺延结束
  const nextUntil = Math.max(prev.until, until)
  if (danceTimer) clearTimeout(danceTimer)
  const left = nextUntil - Date.now()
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

export function useMascotDancing(): boolean {
  return danceStore.useSnapshot((state) => state.until > Date.now())
}

export function useMascotDanceShape(): MascotDanceShape {
  return danceStore.useSnapshot((state) => state.shape)
}
