/** 侧栏头像 intro：新建 session 后短暂可播放动画。 */
export const SIDEBAR_MASCOT_INTRO_MS = 3000

const freshUntilById = new Map<string, number>()

export function markSidebarMascotFresh(agentId: string, ms = SIDEBAR_MASCOT_INTRO_MS) {
  if (!agentId) return
  freshUntilById.set(agentId, Date.now() + ms)
}

export function remainingSidebarMascotIntroMs(agentId: string | undefined) {
  if (!agentId) return 0
  const until = freshUntilById.get(agentId)
  if (!until) return 0
  const left = until - Date.now()
  if (left <= 0) {
    freshUntilById.delete(agentId)
    return 0
  }
  return left
}

export function clearSidebarMascotFresh(agentId: string) {
  freshUntilById.delete(agentId)
}
