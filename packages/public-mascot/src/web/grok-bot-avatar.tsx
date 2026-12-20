import './agent-status-ring.css'
import { memo, useEffect, useRef, useState } from 'react'
import { AgentStatusRing, resolveMascotStatus, type AgentActivityState } from './agent-status-ring.tsx'
import { loadGrokBot } from './grok-bot-loader.ts'
import {
  applySidebarMood,
  attachSharedTicker,
  detachSharedTicker,
  suppressSidebarTricks,
} from './grok-bot-scheduler.ts'
import type { GrokCharacterLike, GrokColor, GrokShape } from './grok-bot-types.ts'
import { buildMascotMesh } from './mascot-palette.ts'

export type GrokBotAvatarProps = {
  shape: GrokShape
  color: GrokColor
  size?: number
  status?: AgentActivityState
  /** Agent running → thinking + orbital status ring */
  busy?: boolean
  /** 刚创建：播放 intro 动画（毫秒），默认 0 表示不播 */
  introMs?: number
  /** 彩蛋：进入持续庆祝/跳舞动画（spinWild 循环） */
  dancing?: boolean
  /** 递增时补一跳/撒花，方便连点再起一段。 */
  playNonce?: number
  /** Force-pause (e.g. offscreen). Visibility also auto-pauses. */
  paused?: boolean
  followPointer?: boolean
  className?: string
  title?: string
}

export type GrokColorScheme = 'light' | 'dark'

const LIGHT_EYE_COLOR = '#ffffff'
const DARK_EYE_COLOR = '#e2e8f0'

function detectColorScheme(): GrokColorScheme {
  if (typeof document === 'undefined') return 'light'
  return document.documentElement.classList.contains('dark') ? 'dark' : 'light'
}

export function eyeColorForScheme(scheme: GrokColorScheme): string {
  return scheme === 'dark' ? DARK_EYE_COLOR : LIGHT_EYE_COLOR
}

type BotInternal = GrokCharacterLike & {
  paused: boolean
  last: number
  _raf: number
  _tick: (now: number) => void
  setEyeColor?: (color: string | null) => void
  trickAt?: number
  celebrateAt?: number
  trick?: unknown
  hopAt?: number
}

function moodFor(
  busy: boolean,
  intro: boolean,
  dancing: boolean,
): 'static' | 'intro' | 'busy' | 'dancing' {
  if (dancing) return 'dancing'
  if (busy) return 'busy'
  if (intro) return 'intro'
  return 'static'
}

/**
 * Sidebar / hero Grok bot.
 * 默认静止；仅 busy 或 intro 窗口内才跑 shared ticker，减轻侧栏开销。
 */
export const GrokBotAvatar = memo(function GrokBotAvatar({
  shape,
  color,
  size = 44,
  status,
  busy = false,
  introMs = 0,
  dancing = false,
  playNonce = 0,
  paused = false,
  followPointer = false,
  className,
  title = 'Session mascot',
}: GrokBotAvatarProps) {
  const resolved = resolveMascotStatus(status, busy)
  const isWorking = resolved === 'working'
  const wrapRef = useRef<HTMLSpanElement>(null)
  const svgRef = useRef<SVGSVGElement>(null)
  const botRef = useRef<BotInternal | null>(null)
  const [ready, setReady] = useState(false)
  const [visible, setVisible] = useState(true)
  const [introActive, setIntroActive] = useState(introMs > 0)
  const [scheme, setScheme] = useState<GrokColorScheme>(detectColorScheme)
  const shapeRef = useRef(shape)
  const colorRef = useRef(color)
  const schemeRef = useRef(scheme)
  const workingRef = useRef(isWorking)
  const introRef = useRef(introActive)
  const danceRef = useRef(dancing)
  const pausedRef = useRef(paused)
  const visibleRef = useRef(visible)

  useEffect(() => {
    shapeRef.current = shape
    colorRef.current = color
    schemeRef.current = scheme
    workingRef.current = isWorking
    introRef.current = introActive
    danceRef.current = dancing
    pausedRef.current = paused
    visibleRef.current = visible
  }, [shape, color, scheme, isWorking, introActive, dancing, paused, visible])

  useEffect(() => {
    if (typeof document === 'undefined' || typeof MutationObserver === 'undefined') return
    const root = document.documentElement
    const syncScheme = () => {
      const next = detectColorScheme()
      setScheme((prev) => (prev === next ? prev : next))
    }
    syncScheme()
    const observer = new MutationObserver(syncScheme)
    observer.observe(root, { attributes: true, attributeFilter: ['class'] })
    return () => observer.disconnect()
  }, [])

  const shouldAnimate = isWorking || introActive || dancing

  useEffect(() => {
    if (introMs <= 0) {
      setIntroActive(false)
      return
    }
    setIntroActive(true)
    const timer = window.setTimeout(() => setIntroActive(false), introMs)
    return () => window.clearTimeout(timer)
  }, [introMs])

  useEffect(() => {
    const el = wrapRef.current
    if (!el || typeof IntersectionObserver === 'undefined') return
    let root: Element | null = null
    let node: HTMLElement | null = el.parentElement
    while (node) {
      const { overflowY } = getComputedStyle(node)
      if (overflowY === 'auto' || overflowY === 'scroll' || overflowY === 'overlay') {
        root = node
        break
      }
      node = node.parentElement
    }
    const io = new IntersectionObserver(
      (entries) => {
        const entry = entries[0]
        setVisible(Boolean(entry?.isIntersecting))
      },
      { root, rootMargin: '32px 0px', threshold: 0.01 },
    )
    io.observe(el)
    return () => io.disconnect()
  }, [])

  useEffect(() => {
    let cancelled = false
    void loadGrokBot().then(() => {
      if (cancelled || !svgRef.current || !window.GrokCharacter) return
      if (botRef.current) {
        detachSharedTicker(botRef.current)
        botRef.current.destroy()
      }
      const mood = moodFor(workingRef.current, introRef.current, danceRef.current)
      const activeScheme = schemeRef.current
      const bot = new window.GrokCharacter(svgRef.current, {
        shape: shapeRef.current,
        color: colorRef.current,
        scheme: activeScheme,
        loginWrap: true,
        sizePx: size,
        mode: mood === 'intro' ? 'onboarding' : 'hold',
        state: mood === 'busy' ? 'thinking' : 'idle',
        followPointer,
        paused: true,
        eyeColor: eyeColorForScheme(activeScheme),
        meshGradient: buildMascotMesh(colorRef.current, shapeRef.current),
      }) as BotInternal
      applySidebarMood(bot, mood)
      attachSharedTicker(bot)
      const animate = workingRef.current || introRef.current || danceRef.current
      bot.setPaused(pausedRef.current || !visibleRef.current || !animate)
      botRef.current = bot
      setReady(true)
    })
    return () => {
      cancelled = true
      if (botRef.current) {
        detachSharedTicker(botRef.current)
        botRef.current.destroy()
        botRef.current = null
      }
    }
  }, [size, followPointer])

  useEffect(() => {
    const bot = botRef.current
    if (!bot || !ready) return
    bot.setShape(shape)
    bot.setColor(color, scheme)
    bot.setEyeColor?.(eyeColorForScheme(scheme))
    bot.setMeshGradient?.(buildMascotMesh(color, shape))
    suppressSidebarTricks(bot)
    applySidebarMood(bot, moodFor(isWorking, introActive, dancing))
  }, [shape, color, scheme, ready, isWorking, introActive, dancing])

  useEffect(() => {
    const bot = botRef.current
    if (!bot || !ready) return
    applySidebarMood(bot, moodFor(isWorking, introActive, dancing))
  }, [isWorking, introActive, dancing, ready])

  useEffect(() => {
    botRef.current?.setPaused(paused || !visible || !shouldAnimate)
  }, [paused, visible, ready, shouldAnimate])

  useEffect(() => {
    const bot = botRef.current
    if (!bot || !ready || !dancing) return
    const n = playNonce % 3
    if (n === 1) bot.spinOnce?.(1)
    else bot.bounceOnce?.()
    bot.burstOnce?.()
  }, [ready, dancing, playNonce])

  return (
    <span
      ref={wrapRef}
      className={`sidebar-mascot grok-bot-avatar${isWorking ? ' is-busy' : ''}${className ? ` ${className}` : ''}`}
      style={{ width: size, height: size, display: 'inline-grid', placeItems: 'center' }}
      title={title}
      data-busy={isWorking ? 'true' : undefined}
      data-agent-status={resolved}
    >
      <svg
        ref={svgRef}
        role="img"
        aria-label={title}
        width={size}
        height={size}
        style={{
          width: size,
          height: size,
          overflow: 'visible',
          colorScheme: scheme,
          opacity: ready ? 1 : 0.35,
          transform: 'translateZ(0)',
        }}
      />
      <AgentStatusRing status={resolved} size={size} />
    </span>
  )
})
