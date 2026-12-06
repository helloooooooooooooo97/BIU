/** 治愈轻动态小池塘 Canvas 2D 组件：渲染水波光晕、荷叶、岸边钓手、晃动浮标与按斤两/稀有度发光的游鱼，支持点击直选鱼卡。 */
import { useEffect, useRef } from 'react'
import { RARITY_META, type FishRecordView, type PondConfig, type PondRuntimeStats } from '../shared/types.ts'

type SwimSprite = {
  fish: FishRecordView
  x: number
  y: number
  vx: number
  vy: number
  phase: number
  radius: number
}

type HitTarget = {
  path: string
  x: number
  y: number
  r: number
}

export type PondCanvasProps = {
  pond: PondConfig
  stats: PondRuntimeStats | undefined
  fish: FishRecordView[]
  selectedFishPath: string | null
  onSelectFish: (fishPath: string) => void
  onClickAngler?: () => void
}

function hashToUnit(str: string, salt = 0): number {
  let h = 2166136261 ^ salt
  for (let i = 0; i < str.length; i += 1) {
    h ^= str.charCodeAt(i)
    h = Math.imul(h, 16777619)
  }
  return ((h >>> 0) % 1000) / 1000
}

export function PondCanvas({
  pond,
  stats,
  fish,
  selectedFishPath,
  onSelectFish,
  onClickAngler,
}: PondCanvasProps) {
  const canvasRef = useRef<HTMLCanvasElement | null>(null)
  const hitTargetsRef = useRef<HitTarget[]>([])
  const anglerHitRef = useRef<{ x: number; y: number; r: number }>({ x: 84, y: 112, r: 34 })

  const visibleFish = fish.filter((f) => f.pondId === pond.id && f.state !== 'released' && f.state !== 'archived')

  useEffect(() => {
    const canvas = canvasRef.current
    if (!canvas) return
    const ctx = canvas.getContext('2d')
    if (!ctx) return

    let rafId = 0
    const dpr = Math.min(window.devicePixelRatio || 1, 2)

    const resize = () => {
      const rect = canvas.getBoundingClientRect()
      const w = Math.max(320, Math.round(rect.width))
      const h = Math.max(180, Math.round(rect.height))
      if (canvas.width !== w * dpr || canvas.height !== h * dpr) {
        canvas.width = w * dpr
        canvas.height = h * dpr
      }
      return { w, h }
    }

    const { w: initW, h: initH } = resize()
    const sprites: SwimSprite[] = visibleFish.map((f, idx) => {
      const u1 = hashToUnit(f.id, 11 + idx)
      const u2 = hashToUnit(f.id, 37 + idx)
      const scale = Math.min(26, 9 + Math.sqrt(Math.max(1, f.weight)) * 5.2)
      const isHooked = f.state === 'hooked'
      return {
        fish: f,
        x: isHooked ? 185 + (idx % 5) * Math.max(66, (initW - 260) / 5) : 170 + u1 * Math.max(120, initW - 240),
        y: isHooked ? 68 + (idx % 2) * 56 : 42 + u2 * Math.max(80, initH - 84),
        vx: (u1 > 0.5 ? 1 : -1) * (0.28 + u2 * 0.35),
        vy: (u2 - 0.5) * 0.18,
        phase: u1 * Math.PI * 2,
        radius: scale,
      }
    })

    const lilyPads = [
      { rx: 0.88, ry: 0.24, r: 22, rot: 0.5 },
      { rx: 0.93, ry: 0.36, r: 15, rot: 2.1 },
      { rx: 0.84, ry: 0.82, r: 19, rot: -1.1 },
      { rx: 0.27, ry: 0.86, r: 14, rot: 1.4 },
    ]

    const render = (ts: number) => {
      const { w, h } = resize()
      ctx.save()
      ctx.scale(dpr, dpr)
      const t = ts * 0.001

      // 1. 深邃治愈水面渐变（依据池塘主色与肥沃度微调光感）
      const waterGrad = ctx.createLinearGradient(0, 0, w, h)
      waterGrad.addColorStop(0, '#071a26')
      waterGrad.addColorStop(0.55, '#0b293b')
      waterGrad.addColorStop(1, '#081f2e')
      ctx.fillStyle = waterGrad
      ctx.fillRect(0, 0, w, h)

      // 池塘主色柔和光晕
      const glowGrad = ctx.createRadialGradient(w * 0.56, h * 0.48, 12, w * 0.56, h * 0.48, w * 0.46)
      glowGrad.addColorStop(0, `${pond.accentColor}28`)
      glowGrad.addColorStop(1, 'rgba(0,0,0,0)')
      ctx.fillStyle = glowGrad
      ctx.fillRect(0, 0, w, h)

      // 2. 缓缓流动的水波光带
      ctx.strokeStyle = 'rgba(148, 226, 255, 0.07)'
      ctx.lineWidth = 1.2
      for (let i = 0; i < 6; i += 1) {
        const baseY = 26 + i * ((h - 40) / 5)
        ctx.beginPath()
        for (let x = 110; x <= w - 16; x += 24) {
          const y = baseY + Math.sin(x * 0.02 + t * 0.9 + i) * 3.5
          if (x === 110) ctx.moveTo(x, y)
          else ctx.lineTo(x, y)
        }
        ctx.stroke()
      }

      // 3. 荷叶装饰
      for (const pad of lilyPads) {
        const px = pad.rx * w
        const py = pad.ry * h + Math.sin(t * 1.1 + pad.rot) * 1.5
        ctx.save()
        ctx.translate(px, py)
        ctx.rotate(pad.rot + Math.sin(t * 0.4 + pad.rot) * 0.04)
        ctx.beginPath()
        ctx.moveTo(0, 0)
        ctx.arc(0, 0, pad.r, 0.25, Math.PI * 2 - 0.25)
        ctx.closePath()
        ctx.fillStyle = 'rgba(20, 83, 65, 0.72)'
        ctx.fill()
        ctx.strokeStyle = 'rgba(74, 222, 128, 0.24)'
        ctx.lineWidth = 1
        ctx.stroke()
        ctx.restore()
      }

      // 4. 左侧木质栈桥与岸边钓手
      const pierW = 118
      const pierY = h * 0.44
      const pierH = 44
      ctx.fillStyle = '#3b2618'
      ctx.fillRect(0, pierY, pierW, pierH)
      ctx.strokeStyle = '#5c3c24'
      ctx.lineWidth = 1
      for (let px = 14; px < pierW; px += 18) {
        ctx.beginPath()
        ctx.moveTo(px, pierY)
        ctx.lineTo(px, pierY + pierH)
        ctx.stroke()
      }
      ctx.fillStyle = 'rgba(0,0,0,0.35)'
      ctx.fillRect(0, pierY + pierH, pierW + 4, 6)

      // 钓手小人（斗笠 + 鱼竿）
      const ax = 82
      const ay = pierY + 12
      anglerHitRef.current = { x: ax, y: ay, r: 34 }
      const castingBob = stats?.anglerBusy ? Math.sin(t * 5) * 2.5 : Math.sin(t * 1.4) * 0.8

      // 身体
      ctx.fillStyle = stats?.anglerState === 'paused_full' ? '#f59e0b' : '#38bdf8'
      ctx.beginPath()
      ctx.roundRect(ax - 9, ay + 2 + castingBob, 18, 19, 6)
      ctx.fill()
      // 头部 + 斗笠
      ctx.fillStyle = '#fde68a'
      ctx.beginPath()
      ctx.arc(ax, ay - 3 + castingBob, 7, 0, Math.PI * 2)
      ctx.fill()
      ctx.fillStyle = '#d97706'
      ctx.beginPath()
      ctx.moveTo(ax - 15, ay - 6 + castingBob)
      ctx.lineTo(ax, ay - 18 + castingBob)
      ctx.lineTo(ax + 15, ay - 6 + castingBob)
      ctx.closePath()
      ctx.fill()

      // 鱼竿弧线
      const rodTipX = ax + 62
      const rodTipY = ay - 26 + Math.sin(t * (stats?.anglerBusy ? 4.2 : 1.5)) * (stats?.anglerBusy ? 5 : 1.8)
      ctx.strokeStyle = '#e2e8f0'
      ctx.lineWidth = 2
      ctx.beginPath()
      ctx.moveTo(ax + 7, ay + 8 + castingBob)
      ctx.quadraticCurveTo(ax + 34, ay - 16, rodTipX, rodTipY)
      ctx.stroke()

      // 5. 渲染每条鱼 & 浮标，并收集点击命中区域
      const hits: HitTarget[] = []
      const hookedSprites = sprites.filter((s) => s.fish.state === 'hooked')

      // 鱼线连向首个咬钩浮标或水心等待浮标
      if (hookedSprites.length > 0) {
        const first = hookedSprites[0]
        const bobY = first.y + Math.sin(t * 5.2 + first.phase) * 4.5
        ctx.strokeStyle = 'rgba(226, 232, 240, 0.35)'
        ctx.lineWidth = 1
        ctx.beginPath()
        ctx.moveTo(rodTipX, rodTipY)
        ctx.quadraticCurveTo((rodTipX + first.x) / 2, bobY - 12, first.x, bobY - 8)
        ctx.stroke()
      } else {
        const idleX = Math.min(w - 60, ax + 115)
        const idleY = h * 0.54 + Math.sin(t * 2.1) * 2
        ctx.strokeStyle = 'rgba(226, 232, 240, 0.25)'
        ctx.lineWidth = 1
        ctx.beginPath()
        ctx.moveTo(rodTipX, rodTipY)
        ctx.lineTo(idleX, idleY)
        ctx.stroke()
        ctx.fillStyle = stats?.anglerBusy ? '#38bdf8' : '#ef4444'
        ctx.beginPath()
        ctx.arc(idleX, idleY, 4.5, 0, Math.PI * 2)
        ctx.fill()
      }

      for (const sp of sprites) {
        const f = sp.fish
        const rarity = RARITY_META[f.rarity]
        const isSelected = f.path === selectedFishPath

        if (f.state === 'kept') {
          sp.x += sp.vx
          sp.y += sp.vy
          if (sp.x < 145) sp.vx = Math.abs(sp.vx)
          if (sp.x > w - 42) sp.vx = -Math.abs(sp.vx)
          if (sp.y < 32) sp.vy = Math.abs(sp.vy)
          if (sp.y > h - 30) sp.vy = -Math.abs(sp.vy)
        } else if (f.state === 'diving') {
          sp.x = Math.max(160, Math.min(w - 50, sp.x + Math.cos(t * 2 + sp.phase) * 0.45))
          sp.y = Math.max(36, Math.min(h - 34, sp.y + Math.sin(t * 2 + sp.phase) * 0.45))
        }

        const drawY = f.state === 'hooked' ? sp.y + Math.sin(t * 5.2 + sp.phase) * 4.2 : sp.y

        // 水下光晕（稀有/鱼王更亮）
        const aura = ctx.createRadialGradient(sp.x, drawY, 2, sp.x, drawY, sp.radius * 2.1)
        aura.addColorStop(0, rarity.glow)
        aura.addColorStop(1, 'rgba(0,0,0,0)')
        ctx.fillStyle = aura
        ctx.beginPath()
        ctx.arc(sp.x, drawY, sp.radius * 2.1, 0, Math.PI * 2)
        ctx.fill()

        // 鱼影轮廓
        const facing = sp.vx >= 0 ? 1 : -1
        ctx.save()
        ctx.translate(sp.x, drawY)
        ctx.scale(facing, 1)
        const wag = Math.sin(t * (f.state === 'hooked' ? 9 : 4.5) + sp.phase) * 2.6

        // 尾鳍
        ctx.fillStyle = rarity.color
        ctx.globalAlpha = f.state === 'kept' ? 0.85 : 0.95
        ctx.beginPath()
        ctx.moveTo(-sp.radius * 0.65, 0)
        ctx.lineTo(-sp.radius * 1.45, -sp.radius * 0.55 + wag)
        ctx.lineTo(-sp.radius * 1.45, sp.radius * 0.55 + wag)
        ctx.closePath()
        ctx.fill()

        // 鱼身
        ctx.beginPath()
        ctx.ellipse(0, 0, sp.radius, sp.radius * 0.52, 0, 0, Math.PI * 2)
        ctx.fill()

        // 鱼眼
        ctx.fillStyle = '#0f172a'
        ctx.beginPath()
        ctx.arc(sp.radius * 0.45, -sp.radius * 0.12, Math.max(1.5, sp.radius * 0.12), 0, Math.PI * 2)
        ctx.fill()
        ctx.restore()

        // 咬钩状态：画抖动红白浮标 + 扩散水纹
        if (f.state === 'hooked') {
          const ringR = 12 + ((t * 22 + sp.phase * 10) % 22)
          ctx.strokeStyle = `rgba(248, 113, 113, ${Math.max(0, 0.7 - ringR / 36)})`
          ctx.lineWidth = 1.5
          ctx.beginPath()
          ctx.ellipse(sp.x, drawY - 6, ringR, ringR * 0.45, 0, 0, Math.PI * 2)
          ctx.stroke()

          // 红白浮标
          ctx.fillStyle = '#ef4444'
          ctx.beginPath()
          ctx.arc(sp.x, drawY - 12, 6, Math.PI, 0)
          ctx.fill()
          ctx.fillStyle = '#f8fafc'
          ctx.beginPath()
          ctx.arc(sp.x, drawY - 12, 6, 0, Math.PI)
          ctx.fill()
          ctx.strokeStyle = '#fef08a'
          ctx.lineWidth = 1.4
          ctx.beginPath()
          ctx.moveTo(sp.x, drawY - 18)
          ctx.lineTo(sp.x, drawY - 24)
          ctx.stroke()
        }

        // 深挖状态：青色声纳波纹
        if (f.state === 'diving') {
          const sonar = 10 + ((t * 26 + sp.phase * 8) % 28)
          ctx.strokeStyle = `rgba(56, 189, 248, ${Math.max(0, 0.8 - sonar / 38)})`
          ctx.lineWidth = 1.6
          ctx.beginPath()
          ctx.arc(sp.x, drawY, sonar, 0, Math.PI * 2)
          ctx.stroke()
        }

        // 选中高亮圈 + 轻量名称标签
        if (isSelected || f.rarity === 'legendary' || f.state === 'hooked') {
          if (isSelected) {
            ctx.strokeStyle = '#fef08a'
            ctx.lineWidth = 2
            ctx.setLineDash([4, 3])
            ctx.beginPath()
            ctx.arc(sp.x, drawY, sp.radius + 9, 0, Math.PI * 2)
            ctx.stroke()
            ctx.setLineDash([])
          }
          const shortTitle = f.title.length > 12 ? `${f.title.slice(0, 12)}…` : f.title
          const prefix = f.rarity === 'legendary' ? '👑 ' : f.state === 'hooked' ? '🎣 ' : ''
          const label = `${prefix}${shortTitle} (${f.weight}斤)`
          ctx.font = '11px -apple-system, BlinkMacSystemFont, sans-serif'
          const tw = ctx.measureText(label).width
          const lx = Math.max(128, Math.min(w - tw - 16, sp.x - tw / 2))
          const ly = Math.min(h - 10, drawY + sp.radius + 16)
          ctx.fillStyle = isSelected ? 'rgba(250, 204, 21, 0.22)' : 'rgba(15, 23, 42, 0.72)'
          ctx.beginPath()
          ctx.roundRect(lx - 5, ly - 11, tw + 10, 16, 5)
          ctx.fill()
          ctx.fillStyle = isSelected ? '#fef08a' : '#e2e8f0'
          ctx.fillText(label, lx, ly + 1)
        }

        hits.push({ path: f.path, x: sp.x, y: drawY, r: Math.max(20, sp.radius + 10) })
      }

      // 6. 空池塘提示
      if (sprites.length === 0) {
        ctx.fillStyle = 'rgba(203, 213, 225, 0.72)'
        ctx.font = '13px -apple-system, BlinkMacSystemFont, sans-serif'
        ctx.textAlign = 'center'
        ctx.fillText('水面平静 · 点击右上角「抛竿」派 Agent 探索，或点「一键体验预设」投放活鱼', w * 0.56, h * 0.52)
        ctx.textAlign = 'left'
      }

      hitTargetsRef.current = hits
      ctx.restore()
      rafId = requestAnimationFrame(render)
    }

    rafId = requestAnimationFrame(render)
    return () => cancelAnimationFrame(rafId)
  }, [pond.id, pond.accentColor, selectedFishPath, stats?.anglerBusy, stats?.anglerState, visibleFish.map((f) => `${f.id}:${f.state}:${f.weight}:${f.rarity}`).join('|')])

  const handleClick = (e: React.MouseEvent<HTMLCanvasElement>) => {
    const canvas = canvasRef.current
    if (!canvas) return
    const rect = canvas.getBoundingClientRect()
    const mx = e.clientX - rect.left
    const my = e.clientY - rect.top

    // 先检查是否点到了岸边钓手
    const ah = anglerHitRef.current
    if (onClickAngler && Math.hypot(mx - ah.x, my - ah.y) <= ah.r) {
      onClickAngler()
      return
    }

    // 再检查是否点到了鱼或浮标
    let best: HitTarget | null = null
    let bestDist = Infinity
    for (const hit of hitTargetsRef.current) {
      const dist = Math.hypot(mx - hit.x, my - hit.y)
      if (dist <= hit.r && dist < bestDist) {
        best = hit
        bestDist = dist
      }
    }
    if (best) onSelectFish(best.path)
  }

  return (
    <canvas
      ref={canvasRef}
      onClick={handleClick}
      className="ap-pond-canvas"
      title="点击水面浮标或游鱼直接选中对应鱼卡；点击岸边钓手可直达实时 Agent 会话"
    />
  )
}
