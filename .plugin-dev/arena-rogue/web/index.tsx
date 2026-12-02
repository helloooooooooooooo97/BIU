import { ReUI } from '@biu/reui'
import { useEffect, useRef } from 'react'
import { ArenaGame } from './game.ts'
import { WEAPONS } from './weapons.ts'

export const name = 'arena-rogue'
export const inject = ['slots']

function isEditableTarget(target: EventTarget | null) {
  if (!target || typeof (target as HTMLElement).tagName !== 'string') return false
  const el = target as HTMLElement
  const tag = el.tagName.toUpperCase()
  return tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT' || el.isContentEditable
}

function ArenaApp({ active = true }: { active?: boolean }) {
  const canvasRef = useRef<HTMLCanvasElement | null>(null)
  const gameRef = useRef<ArenaGame | null>(null)
  const activeRef = useRef(active)
  const resumeRef = useRef<(() => void) | null>(null)

  useEffect(() => {
    activeRef.current = active
    const g = gameRef.current
    if (!active && g) {
      g.keys.clear()
      g.mouse.down = false
      return
    }
    if (active) {
      resumeRef.current?.()
    }
  }, [active])

  useEffect(() => {
    const canvas = canvasRef.current
    if (!canvas) return
    const g = new ArenaGame()
    gameRef.current = g
    g.start()
    const parent = canvas.parentElement
    let raf = 0
    let last = performance.now()

    const fit = () => {
      const w = parent?.clientWidth || 1080
      const h = parent?.clientHeight || 720
      const dpr = Math.min(2, window.devicePixelRatio || 1)
      canvas.width = Math.max(1, Math.floor(w * dpr))
      canvas.height = Math.max(1, Math.floor(h * dpr))
      canvas.style.width = `${w}px`
      canvas.style.height = `${h}px`
      g.w = w
      g.h = h
      g.dpr = dpr
      const ctx = canvas.getContext('2d')
      if (ctx) ctx.setTransform(dpr, 0, 0, dpr, 0, 0)
    }
    fit()
    const ro = new ResizeObserver(fit)
    if (parent) ro.observe(parent)

    const toWorld = (clientX: number, clientY: number) => {
      const r = canvas.getBoundingClientRect()
      return { x: clientX - r.left - g.w / 2, y: clientY - r.top - g.h / 2 }
    }

    const onKey = (event: KeyboardEvent, down: boolean) => {
      if (!activeRef.current) return
      if (down && isEditableTarget(event.target)) return
      const k = event.key.toLowerCase()
      if (down) {
        if (k === 'r' && g.over) g.start()
        if (k === 'q') g.weapon = (g.weapon + WEAPONS.length - 1) % WEAPONS.length
        if (k === 'e') g.weapon = (g.weapon + 1) % WEAPONS.length
        if (k >= '1' && k <= '9') g.weapon = Number(k) - 1
        if (k === '0') g.weapon = 9
        if (k === '-') g.weapon = 10
        if (k === '=') g.weapon = 11
        if (g.pick && k >= '1' && k <= '3') {
          g.pick[Number(k) - 1]?.apply()
          g.pick = null
        }
      }
      if (down) g.keys.add(k)
      else g.keys.delete(k)
      if ([' ', 'arrowup', 'arrowdown', 'arrowleft', 'arrowright'].includes(k)) event.preventDefault()
    }
    const down = (e: KeyboardEvent) => onKey(e, true)
    const up = (e: KeyboardEvent) => onKey(e, false)
    const move = (e: PointerEvent) => {
      if (!activeRef.current) return
      const p = toWorld(e.clientX, e.clientY)
      g.mouse.x = p.x
      g.mouse.y = p.y
    }
    const press = (e: PointerEvent) => {
      if (!activeRef.current) return
      canvas.focus()
      const p = toWorld(e.clientX, e.clientY)
      g.mouse.x = p.x
      g.mouse.y = p.y
      g.mouse.down = true
      g.clickPick(e.clientX - canvas.getBoundingClientRect().left, e.clientY - canvas.getBoundingClientRect().top)
    }
    const release = () => {
      g.mouse.down = false
    }

    window.addEventListener('keydown', down)
    window.addEventListener('keyup', up)
    canvas.addEventListener('pointermove', move)
    canvas.addEventListener('pointerdown', press)
    window.addEventListener('pointerup', release)

    const loop = (now: number) => {
      if (!activeRef.current) {
        raf = 0
        return
      }
      const dt = Math.min(0.033, (now - last) / 1000)
      last = now
      g.step(dt)
      const ctx = canvas.getContext('2d')
      if (ctx) g.draw(ctx)
      raf = requestAnimationFrame(loop)
    }

    const startLoop = () => {
      if (!activeRef.current) return
      fit()
      last = performance.now()
      if (!raf) raf = requestAnimationFrame(loop)
    }
    resumeRef.current = startLoop
    startLoop()

    return () => {
      resumeRef.current = null
      if (raf) cancelAnimationFrame(raf)
      ro.disconnect()
      window.removeEventListener('keydown', down)
      window.removeEventListener('keyup', up)
      canvas.removeEventListener('pointermove', move)
      canvas.removeEventListener('pointerdown', press)
      window.removeEventListener('pointerup', release)
    }
  }, [])

  return (
    <ReUI>
      <div
        data-testid="arena-rogue-root"
        className="rui-card"
        style={{
          position: 'absolute',
          inset: 0,
          width: '100%',
          height: '100%',
          minHeight: 0,
          background: '#07080c',
          overflow: 'hidden',
          padding: 0,
        }}
      >
        <canvas
          ref={canvasRef}
          tabIndex={0}
          data-testid="arena-rogue-canvas"
          style={{
            position: 'absolute',
            inset: 0,
            display: 'block',
            width: '100%',
            height: '100%',
            outline: 'none',
            cursor: 'crosshair',
          }}
        />
      </div>
    </ReUI>
  )
}

export function apply(ctx: {
  slots: {
    place: (
      slot: string,
      Comp: unknown,
      opt: { key: string; props?: () => Record<string, unknown> },
    ) => void
  }
}) {
  ctx.slots.place('workbench-tabs', ArenaApp, {
    key: 'plugin:arena-rogue',
    props: () => ({
      tabId: 'plugin:arena-rogue',
      tabLabel: '枪火',
      tabDescription: '2D 枪战：十多种武器、冲刺、清屏爆炸。WASD 移动，鼠标瞄准开火。',
      pluginId: 'arena-rogue',
      requiresSession: false,
    }),
  })
}
