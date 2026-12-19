import { memo, useEffect, useState } from 'react'
import {
  SIDEBAR_MASCOT_INTRO_MS,
  clearSidebarMascotFresh,
  remainingSidebarMascotIntroMs,
  type AgentRingStatus,
} from '@biu/web-session-view'
import { GrokBotAvatar } from './grok-bot-avatar.tsx'
import { StaticMascotMark } from './static-mascot-mark.tsx'
import type { SessionMascotIdentity } from './grok-bot-types.ts'
import { DEFAULT_SESSION_MASCOT } from './session-mascot.ts'

export { SIDEBAR_MASCOT_INTRO_MS, markSidebarMascotFresh, type AgentRingStatus } from '@biu/web-session-view'

export type SidebarMascotProps = {
  size?: number
  busy?: boolean
  /**
   * 外环状态：waiting > error > working > unread > idle。
   * 未显式传入时按 busy ? 'working' : 'idle' 回退。
   */
  status?: AgentRingStatus
  /**
   * 是否挂完整 GrokCharacter 动画。默认仅 busy/intro 时开。
   * 侧栏非当前会话请传 false：只渲染外环状态，避免多 bot 抢 RAF。
   */
  animate?: boolean
  /** 彩蛋：所有 mascot 一起跳舞。即使 animate=false 也强开完整动画并进入 celebrate 循环。 */
  dancing?: boolean
  playNonce?: number
  /** 用于匹配 markSidebarMascotFresh；有剩余 intro 时才播放动画 */
  agentId?: string
  className?: string
  title?: string
  /** Per-chat role; defaults to brand mascot when omitted. */
  identity?: SessionMascotIdentity
  paused?: boolean
  followPointer?: boolean
}

/**
 * 侧栏头像：空闲用静态描边（轻）；有状态时外侧统一套状态圆环。
 * 仅 intro 窗口允许挂完整动画。
 */
export const SidebarMascot = memo(function SidebarMascot({
  size = 44,
  busy = false,
  status,
  animate,
  dancing = false,
  playNonce = 0,
  agentId,
  className,
  title = 'BIU',
  identity = DEFAULT_SESSION_MASCOT,
  paused = false,
  followPointer = false,
}: SidebarMascotProps) {
  const [introMs, setIntroMs] = useState(() => remainingSidebarMascotIntroMs(agentId))

  useEffect(() => {
    const left = remainingSidebarMascotIntroMs(agentId)
    setIntroMs(left)
    if (left <= 0) return
    const timer = window.setTimeout(() => {
      if (agentId) clearSidebarMascotFresh(agentId)
      setIntroMs(0)
    }, left)
    return () => window.clearTimeout(timer)
  }, [agentId])

  const resolvedStatus: AgentRingStatus = status ?? (busy ? 'working' : 'idle')
  const isBusy = busy || resolvedStatus === 'working'
  const allowMotion = animate !== false || dancing
  const animated = allowMotion && (isBusy || introMs > 0 || dancing)

  if (!animated) {
    return (
      <StaticMascotMark
        identity={identity}
        size={size}
        busy={isBusy}
        status={resolvedStatus}
        className={className}
        title={title}
      />
    )
  }

  return (
    <GrokBotAvatar
      shape={identity.shape}
      color={identity.color}
      size={size}
      busy={isBusy}
      status={resolvedStatus}
      introMs={introMs}
      dancing={dancing}
      playNonce={playNonce}
      paused={paused}
      followPointer={followPointer}
      className={className}
      title={title}
    />
  )
})
