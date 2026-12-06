/** 月夜禅意锦鲤池 Canvas 2D：多段摆尾锦鲤、木栈道暖灯倒影、荷叶粉莲、编号立漂（严格避让 HUD 安全区）。 */
import { useEffect, useRef } from 'react'
import { RARITY_META, type FishRarity, type FishRecordView, type PondConfig, type PondRuntimeStats } from '../shared/types.ts'

type KoiSprite = {
  fish: FishRecordView
  slotIndex: number | null // 1..N 对应下方咬钩列表序号
  x: number
  y: number
  vx: number
  vy: number
  angle: number
  phase: number
  size: number
}

type HitTarget = {
  path: string
  x: number
  y: number
  r: number
}

type Firefly = {
  rx: number
  ry: number
  phase: number
  speed: number
  size: number
}

export type PondCanvasProps = {
  pond: PondConfig
  stats: PondRuntimeStats | undefined
  hookedOrdered: FishRecordView[]
  keptFish: FishRecordView[]
  selectedFishPath: string | null
  onSelectFish: (fishPath: string) => void
  onClickAngler?: () => void
}

const KOI_PALETTE: Record<FishRarity, { body: string; accent: string; fin: string; glow: string }> = {
  common: { body: '#d8e4ec', accent: '#64748b', fin: 'rgba(203,213,225,0.45)', glow: 'rgba(148,163,184,0.22)' },
  rare: { body: '#e0f2fe', accent: '#38bdf8', fin: 'rgba(125,211,252,0.52)', glow: 'rgba(56,189,248,0.34)' },
  epic: { body: '#f3e8ff', accent: '#c084fc', fin: 'rgba(216,180,254,0.55)', glow: 'rgba(192,132,252,0.42)' },
  legendary: { body: '#fef3c7', accent: '#f59e0b', fin: 'rgba(253,224,71,0.65)', glow: 'rgba(251,191,36,0.58)' },
}

function hashUnit(str: string, salt = 0): number {
  let h = 2166136261 ^ salt
  for (let i = 0; i < str.length; i += 1) {
    h ^= str.charCodeAt(i)
    h = Math.imul(h, 16777619)
  }
  return ((h >>> 0) % 1000) / 1000
}

/** 绘制流线型多段摆尾锦鲤（俯视角，含半透明胸鳍、斑纹与流动尾鳍）。 */
function drawKoi(
  ctx: CanvasRenderingContext2D,
  x: number,
  y: number,
  angle: number,
  size: number,
  t: number,
  phase: number,
  rarity: FishRarity,
  alpha: number,
) {
  const pal = KOI_PALETTE[rarity]
  const wag = Math.sin(t * 4.2 + phase)
  const wag2 = Math.sin(t * 4.2 + phase - 0.9)

  ctx.save()
  ctx.translate(x, y)
  ctx.rotate(angle)
  ctx.globalAlpha = alpha

  // 柔和水中倒影（偏下一点）
  ctx.save()
  ctx.translate(2, 6)
  ctx.fillStyle = 'rgba(2, 8, 16, 0.34)'
  ctx.beginPath()
  ctx.ellipse(0, 0, size * 1.15, size * 0.42, 0, 0, Math.PI * 2)
  ctx.fill()
  ctx.restore()

  // 水下灵光
  const aura = ctx.createRadialGradient(0, 0, 2, 0, 0, size * 2.15)
  aura.addColorStop(0, pal.glow)
  aura.addColorStop(1, 'rgba(0,0,0,0)')
  ctx.fillStyle = aura
  ctx.beginPath()
  ctx.arc(0, 0, size * 2.15, 0, Math.PI * 2)
  ctx.fill()

  // 纱状左右胸鳍
  const finWave = wag * 0.18
  ctx.fillStyle = pal.fin
  ctx.beginPath()
  ctx.ellipse(size * 0.16, -size * 0.48, size * 0.52, size * 0.2, -0.55 + finWave, 0, Math.PI * 2)
  ctx.fill()
  ctx.beginPath()
  ctx.ellipse(size * 0.16, size * 0.48, size * 0.52, size * 0.2, 0.55 - finWave, 0, Math.PI * 2)
  ctx.fill()

  // 流动双瓣尾鳍
  const tailX = -size * 1.05
  const tailY = wag2 * size * 0.28
  ctx.fillStyle = pal.fin
  ctx.beginPath()
  ctx.moveTo(tailX + size * 0.22, wag * size * 0.08)
  ctx.quadraticCurveTo(tailX - size * 0.35, tailY - size * 0.55, tailX - size * 0.72, tailY - size * 0.42)
  ctx.quadraticCurveTo(tailX - size * 0.32, tailY, tailX - size * 0.72, tailY + size * 0.42)
  ctx.quadraticCurveTo(tailX - size * 0.35, tailY + size * 0.55, tailX + size * 0.22, wag * size * 0.08)
  ctx.fill()

  // 锦鲤流线身躯（贝塞尔水滴形）
  ctx.fillStyle = pal.body
  ctx.beginPath()
  ctx.moveTo(size * 1.05, 0)
  ctx.bezierCurveTo(size * 0.85, -size * 0.48, -size * 0.15, -size * 0.44, tailX + size * 0.12, wag * size * 0.12)
  ctx.bezierCurveTo(-size * 0.15, size * 0.44, size * 0.85, size * 0.48, size * 1.05, 0)
  ctx.closePath()
  ctx.fill()

  // 锦鲤脊背斑纹（丹顶 + 背斑）
  ctx.fillStyle = pal.accent
  ctx.beginPath()
  ctx.ellipse(size * 0.46, 0, size * 0.26, size * 0.2, 0, 0, Math.PI * 2)
  ctx.fill()
  ctx.beginPath()
  ctx.ellipse(-size * 0.18, wag * size * 0.06, size * 0.32, size * 0.16, 0.1, 0, Math.PI * 2)
  ctx.fill()

  // 背鳍高光细线
  ctx.strokeStyle = 'rgba(255,255,255,0.42)'
  ctx.lineWidth = 1
  ctx.beginPath()
  ctx.moveTo(size * 0.35, 0)
  ctx.quadraticCurveTo(-size * 0.2, wag * size * 0.1, -size * 0.72, wag2 * size * 0.14)
  ctx.stroke()

  ctx.restore()
}

/** 绘制精致莲叶与粉荷花。 */
function drawLotusPad(
  ctx: CanvasRenderingContext2D,
  x: number,
  y: number,
  r: number,
  rot: number,
  hasFlower: boolean,
  t: number,
) {
  ctx.save()
  ctx.translate(x, y + Math.sin(t * 0.9 + rot) * 1.2)
  ctx.rotate(rot + Math.sin(t * 0.35 + rot) * 0.03)

  // 叶片阴影
  ctx.fillStyle = 'rgba(2, 10, 16, 0.35)'
  ctx.beginPath()
  ctx.arc(2, 4, r, 0.22, Math.PI * 2 - 0.22)
  ctx.lineTo(2, 4)
  ctx.closePath()
  ctx.fill()

  // 翡翠渐变莲叶
  const g = ctx.createRadialGradient(-r * 0.2, -r * 0.2, 2, 0, 0, r)
  g.addColorStop(0, '#1f5f4f')
  g.addColorStop(1, '#0e352d')
  ctx.fillStyle = g
  ctx.beginPath()
  ctx.moveTo(0, 0)
  ctx.arc(0, 0, r, 0.22, Math.PI * 2 - 0.22)
  ctx.closePath()
  ctx.fill()

  ctx.strokeStyle = 'rgba(110, 231, 183, 0.2)'
  ctx.lineWidth = 0.9
  ctx.stroke()

  // 叶脉
  for (let i = 0; i < 6; i += 1) {
    const a = 0.6 + i * 0.9
    ctx.beginPath()
    ctx.moveTo(0, 0)
    ctx.lineTo(Math.cos(a) * r * 0.78, Math.sin(a) * r * 0.78)
    ctx.stroke()
  }

  if (hasFlower) {
    ctx.rotate(-rot)
    for (let i = 0; i < 7; i += 1) {
      const a = (i / 7) * Math.PI * 2 + t * 0.05
      ctx.save()
      ctx.rotate(a)
      ctx.fillStyle = i % 2 === 0 ? 'rgba(251, 207, 232, 0.9)' : 'rgba(244, 114, 182, 0.78)'
      ctx.beginPath()
      ctx.ellipse(5.5, 0, 6.2, 2.8, 0, 0, Math.PI * 2)
      ctx.fill()
      ctx.restore()
    }
    ctx.fillStyle = '#fde68a'
    ctx.beginPath()
    ctx.arc(0, 0, 2.8, 0, Math.PI * 2)
    ctx.fill()
  }

  ctx.restore()
}

export function PondCanvas({
  pond,
  stats,
  hookedOrdered,
  keptFish,
  selectedFishPath,
  onSelectFish,
  onClickAngler,
}: PondCanvasProps) {
  const canvasRef = useRef<HTMLCanvasElement | null>(null)
  const hitTargetsRef = useRef<HitTarget[]>([])
  const anglerHitRef = useRef<{ x: number; y: number; r: number }>({ x: 76, y: 120, r: 36 })

  const fishSignature = [
    ...hookedOrdered.map((f) => `h:${f.id}:${f.state}:${f.weight}:${f.rarity}`),
    ...keptFish.map((f) => `k:${f.id}:${f.weight}:${f.rarity}`),
  ].join('|')

  useEffect(() => {
    const canvas = canvasRef.current
    if (!canvas) return
    const ctx = canvas.getContext('2d')
    if (!ctx) return

    let rafId = 0
    const dpr = Math.min(window.devicePixelRatio || 1, 2)

    const resize = () => {
      const rect = canvas.getBoundingClientRect()
      const w = Math.max(360, Math.round(rect.width))
      const h = Math.max(196, Math.round(rect.height))
      if (canvas.width !== w * dpr || canvas.height !== h * dpr) {
        canvas.width = w * dpr
        canvas.height = h * dpr
      }
      return { w, h }
    }

    const { w: initW, h: initH } = resize()

    // 给右上角 HUD 严格留出安全区（y >= 84），绝不让任何浮标/鱼撞进 HUD
    const safeLeft = 158
    const safeRight = Math.max(safeLeft + 180, initW - 44)
    const safeTop = 88
    const safeBottom = initH - 28

    const hookedCount = Math.max(1, hookedOrdered.length)
    const sprites: KoiSprite[] = [
      ...hookedOrdered.map((f, idx) => {
        const u = hashUnit(f.id, 13 + idx)
        const frac = hookedCount === 1 ? 0.5 : idx / (hookedCount - 1)
        const span = safeRight - safeLeft - 48
        const x = safeLeft + 24 + frac * Math.max(80, span)
        const rowOffset = hookedCount >= 3 ? (idx % 2 === 0 ? 0 : 46) : 22
        const y = Math.min(safeBottom - 12, safeTop + 10 + rowOffset)
        return {
          fish: f,
          slotIndex: idx + 1,
          x,
          y,
          vx: 0,
          vy: 0,
          angle: idx % 2 === 0 ? -0.12 : 0.14,
          phase: u * Math.PI * 2,
          size: Math.min(20, 12 + Math.sqrt(Math.max(1, f.weight)) * 2.8),
        }
      }),
      ...keptFish.slice(0, 8).map((f, idx) => {
        const u1 = hashUnit(f.id, 41 + idx)
        const u2 = hashUnit(f.id, 73 + idx)
        const vx = (u1 > 0.5 ? 1 : -1) * (0.22 + u2 * 0.25)
        const vy = (u2 - 0.5) * 0.14
        return {
          fish: f,
          slotIndex: null,
          x: safeLeft + u1 * Math.max(100, safeRight - safeLeft),
          y: safeTop + u2 * Math.max(40, safeBottom - safeTop),
          vx,
          vy,
          angle: Math.atan2(vy, vx),
          phase: u1 * Math.PI * 2,
          size: Math.min(23, 11 + Math.sqrt(Math.max(1, f.weight)) * 3.4),
        }
      }),
    ]

    const fireflies: Firefly[] = Array.from({ length: 12 }, (_, i) => ({
      rx: 0.14 + hashUnit(`ff-${i}`, 1) * 0.82,
      ry: 0.15 + hashUnit(`ff-${i}`, 2) * 0.72,
      phase: hashUnit(`ff-${i}`, 3) * Math.PI * 2,
      speed: 0.5 + hashUnit(`ff-${i}`, 4) * 0.7,
      size: 1.2 + hashUnit(`ff-${i}`, 5) * 1.4,
    }))

    const render = (ts: number) => {
      const { w, h } = resize()
      ctx.save()
      ctx.scale(dpr, dpr)
      const t = ts * 0.001

      // 1. 深邃月夜青黛水面（多层次径向光感）
      const bg = ctx.createLinearGradient(0, 0, w, h)
      bg.addColorStop(0, '#07131a')
      bg.addColorStop(0.5, '#0b1e28')
      bg.addColorStop(1, '#08151d')
      ctx.fillStyle = bg
      ctx.fillRect(0, 0, w, h)

      // 月影与池塘主题色柔和弥散
      const moon = ctx.createRadialGradient(w * 0.48, h * 0.32, 8, w * 0.48, h * 0.32, w * 0.42)
      moon.addColorStop(0, `${pond.accentColor}26`)
      moon.addColorStop(0.55, `${pond.accentColor}0c`)
      moon.addColorStop(1, 'rgba(0,0,0,0)')
      ctx.fillStyle = moon
      ctx.fillRect(0, 0, w, h)

      // 2. 极细动态水波纹丝线
      ctx.lineWidth = 1
      for (let i = 0; i < 7; i += 1) {
        const by = 28 + i * ((h - 44) / 6)
        ctx.strokeStyle = i % 2 === 0 ? 'rgba(186, 230, 253, 0.045)' : 'rgba(94, 234, 212, 0.035)'
        ctx.beginPath()
        for (let x = 96; x <= w - 12; x += 28) {
          const wy = by + Math.sin(x * 0.016 + t * 0.7 + i * 1.1) * 3
          if (x === 96) ctx.moveTo(x, wy)
          else ctx.lineTo(x, wy)
        }
        ctx.stroke()
      }

      // 3. 角落荷叶与粉荷（留白构图）
      drawLotusPad(ctx, w - 42, h - 30, 22, -0.6, true, t)
      drawLotusPad(ctx, w - 74, h - 18, 13, 1.4, false, t)
      drawLotusPad(ctx, 134, h - 22, 16, 0.8, false, t)
      drawLotusPad(ctx, 162, 34, 14, 2.2, true, t)

      // 4. 左侧庭院木栈道 + 温暖灯笼倒影 + 禅意钓手
      const pierW = 108
      const pierY = h * 0.48
      const pierH = 48

      // 灯笼水面倒影光晕
      const lanternX = pierW - 14
      const lanternY = pierY - 14
      const lanternGlow = ctx.createRadialGradient(lanternX, lanternY + 26, 2, lanternX, lanternY + 26, 68)
      lanternGlow.addColorStop(0, 'rgba(251, 191, 36, 0.24)')
      lanternGlow.addColorStop(1, 'rgba(251, 191, 36, 0)')
      ctx.fillStyle = lanternGlow
      ctx.beginPath()
      ctx.arc(lanternX, lanternY + 26, 68, 0, Math.PI * 2)
      ctx.fill()

      // 木栈桥
      const woodGrad = ctx.createLinearGradient(0, pierY, 0, pierY + pierH)
      woodGrad.addColorStop(0, '#362720')
      woodGrad.addColorStop(1, '#221814')
      ctx.fillStyle = woodGrad
      ctx.beginPath()
      ctx.roundRect(-6, pierY, pierW + 6, pierH, [0, 6, 6, 0])
      ctx.fill()
      ctx.strokeStyle = 'rgba(255,255,255,0.06)'
      for (let px = 16; px < pierW; px += 18) {
        ctx.beginPath()
        ctx.moveTo(px, pierY + 2)
        ctx.lineTo(px, pierY + pierH - 2)
        ctx.stroke()
      }

      // 木柱小灯笼
      ctx.strokeStyle = '#574236'
      ctx.lineWidth = 2
      ctx.beginPath()
      ctx.moveTo(lanternX, pierY + 4)
      ctx.lineTo(lanternX, lanternY)
      ctx.stroke()
      ctx.fillStyle = '#fbbf24'
      ctx.beginPath()
      ctx.roundRect(lanternX - 5, lanternY - 7, 10, 11, 3)
      ctx.fill()

      // 岸边钓手（极简东方剪影风）
      const ax = 68
      const ay = pierY + 12
      anglerHitRef.current = { x: ax, y: ay, r: 36 }
      const bob = stats?.anglerBusy ? Math.sin(t * 4.5) * 2.2 : Math.sin(t * 1.3) * 0.7

      ctx.fillStyle = stats?.needsSetup ? '#475569' : stats?.isFull ? '#d97706' : '#0f766e'
      ctx.beginPath()
      ctx.roundRect(ax - 9, ay + 2 + bob, 18, 20, 7)
      ctx.fill()
      ctx.fillStyle = '#f5d0a9'
      ctx.beginPath()
      ctx.arc(ax, ay - 3 + bob, 6.2, 0, Math.PI * 2)
      ctx.fill()
      // 斗笠
      ctx.fillStyle = '#a16207'
      ctx.beginPath()
      ctx.moveTo(ax - 15, ay - 6 + bob)
      ctx.quadraticCurveTo(ax, ay - 20 + bob, ax + 15, ay - 6 + bob)
      ctx.closePath()
      ctx.fill()

      // 细竹钓竿
      const rodTipX = ax + 64
      const rodTipY = ay - 28 + Math.sin(t * (stats?.anglerBusy ? 3.8 : 1.4)) * (stats?.anglerBusy ? 4.2 : 1.5)
      ctx.strokeStyle = '#cbd5e1'
      ctx.lineWidth = 1.6
      ctx.beginPath()
      ctx.moveTo(ax + 7, ay + 8 + bob)
      ctx.quadraticCurveTo(ax + 36, ay - 16, rodTipX, rodTipY)
      ctx.stroke()

      // 5. 先绘已入篓自由游动的锦鲤（水下深层）
      const hits: HitTarget[] = []
      const dynSafeRight = Math.max(safeLeft + 160, w - 36)
      const dynSafeBottom = h - 24

      for (const sp of sprites) {
        if (sp.slotIndex !== null) continue
        sp.x += sp.vx
        sp.y += sp.vy
        if (sp.x < safeLeft) sp.vx = Math.abs(sp.vx)
        if (sp.x > dynSafeRight) sp.vx = -Math.abs(sp.vx)
        if (sp.y < safeTop) sp.vy = Math.abs(sp.vy)
        if (sp.y > dynSafeBottom) sp.vy = -Math.abs(sp.vy)
        sp.angle = Math.atan2(sp.vy, sp.vx)

        drawKoi(ctx, sp.x, sp.y, sp.angle, sp.size, t, sp.phase, sp.fish.rarity, 0.72)

        if (sp.fish.path === selectedFishPath || sp.fish.rarity === 'legendary') {
          const isSel = sp.fish.path === selectedFishPath
          if (isSel) {
            ctx.strokeStyle = 'rgba(253, 224, 71, 0.85)'
            ctx.lineWidth = 1.5
            ctx.setLineDash([4, 3])
            ctx.beginPath()
            ctx.arc(sp.x, sp.y, sp.size + 10, 0, Math.PI * 2)
            ctx.stroke()
            ctx.setLineDash([])
          }
          const tag = `${sp.fish.rarity === 'legendary' ? '👑 ' : ''}${sp.fish.weight}斤`
          ctx.font = '500 10.5px -apple-system, BlinkMacSystemFont, sans-serif'
          const tw = ctx.measureText(tag).width
          ctx.fillStyle = 'rgba(7, 19, 26, 0.76)'
          ctx.beginPath()
          ctx.roundRect(sp.x - tw / 2 - 5, sp.y + sp.size + 4, tw + 10, 15, 4)
          ctx.fill()
          ctx.fillStyle = sp.fish.rarity === 'legendary' ? '#fde68a' : '#cbd5e1'
          ctx.fillText(tag, sp.x - tw / 2, sp.y + sp.size + 15)
        }
        hits.push({ path: sp.fish.path, x: sp.x, y: sp.y, r: Math.max(20, sp.size + 10) })
      }

      // 6. 再绘咬钩/深挖的锦鲤与精致编号立漂（严格位于 HUD 下方安全区）
      const hookedSprites = sprites.filter((s) => s.slotIndex !== null)
      const hCount = hookedSprites.length
      if (hCount > 0) {
        const span = Math.max(80, dynSafeRight - safeLeft - 56)
        hookedSprites.forEach((sp, idx) => {
          const frac = hCount === 1 ? 0.5 : idx / (hCount - 1)
          sp.x = safeLeft + 28 + frac * span
          const rowOff = hCount >= 3 ? (idx % 2 === 0 ? 4 : 46) : 24
          sp.y = Math.min(dynSafeBottom - 16, safeTop + 10 + rowOff)
        })

        // 鱼线连到选中浮标或 1 号浮标
        const lineTarget = hookedSprites.find((s) => s.fish.path === selectedFishPath) ?? hookedSprites[0]
        const ly = lineTarget.y + Math.sin(t * 4.6 + lineTarget.phase) * 3.2
        ctx.strokeStyle = 'rgba(226, 232, 240, 0.28)'
        ctx.lineWidth = 1
        ctx.beginPath()
        ctx.moveTo(rodTipX, rodTipY)
        ctx.quadraticCurveTo((rodTipX + lineTarget.x) * 0.5, Math.min(rodTipY, ly) + 14, lineTarget.x, ly - 16)
        ctx.stroke()
      } else {
        const ix = Math.min(w - 80, ax + 112)
        const iy = h * 0.62 + Math.sin(t * 1.8) * 1.8
        ctx.strokeStyle = 'rgba(226, 232, 240, 0.2)'
        ctx.lineWidth = 1
        ctx.beginPath()
        ctx.moveTo(rodTipX, rodTipY)
        ctx.lineTo(ix, iy)
        ctx.stroke()
        ctx.fillStyle = stats?.needsSetup ? '#64748b' : '#38bdf8'
        ctx.beginPath()
        ctx.arc(ix, iy, 3.5, 0, Math.PI * 2)
        ctx.fill()
      }

      for (const sp of hookedSprites) {
        const f = sp.fish
        const isSel = f.path === selectedFishPath
        const isDiving = f.state === 'diving'
        const dy = sp.y + Math.sin(t * 4.6 + sp.phase) * 3.2

        // 扩散涟漪
        const ringR = 12 + ((t * 18 + sp.phase * 9) % 24)
        ctx.strokeStyle = isDiving
          ? `rgba(56, 189, 248, ${Math.max(0, 0.65 - ringR / 38)})`
          : `rgba(253, 224, 71, ${Math.max(0, 0.52 - ringR / 38)})`
        ctx.lineWidth = 1.2
        ctx.beginPath()
        ctx.ellipse(sp.x, dy, ringR, ringR * 0.42, 0, 0, Math.PI * 2)
        ctx.stroke()

        // 锦鲤本体
        drawKoi(ctx, sp.x, dy + 4, sp.angle + Math.sin(t * 2 + sp.phase) * 0.08, sp.size, t, sp.phase, f.rarity, 0.94)

        // 精致中式细长立漂
        ctx.strokeStyle = '#f8fafc'
        ctx.lineWidth = 1.6
        ctx.beginPath()
        ctx.moveTo(sp.x, dy - 22)
        ctx.lineTo(sp.x, dy - 5)
        ctx.stroke()
        ctx.fillStyle = isDiving ? '#38bdf8' : RARITY_META[f.rarity].color
        ctx.beginPath()
        ctx.ellipse(sp.x, dy - 13, 3.2, 5.5, 0, 0, Math.PI * 2)
        ctx.fill()
        ctx.fillStyle = '#fb7185'
        ctx.beginPath()
        ctx.arc(sp.x, dy - 22, 2.2, 0, Math.PI * 2)
        ctx.fill()

        // 选中光环
        if (isSel) {
          ctx.strokeStyle = '#fde047'
          ctx.lineWidth = 1.8
          ctx.setLineDash([4, 3])
          ctx.beginPath()
          ctx.arc(sp.x, dy + 2, sp.size + 11, 0, Math.PI * 2)
          ctx.stroke()
          ctx.setLineDash([])
        }

        // 清晰序号胶囊标签（#1 简短标题）
        const short = f.title.length > 10 ? `${f.title.slice(0, 10)}…` : f.title
        const label = `#${sp.slotIndex} ${short}`
        ctx.font = '500 11px -apple-system, BlinkMacSystemFont, sans-serif'
        const tw = ctx.measureText(label).width
        const lx = Math.max(122, Math.min(w - tw - 16, sp.x - tw / 2))
        const ly = Math.min(h - 8, dy + sp.size + 17)
        ctx.fillStyle = isSel ? 'rgba(250, 204, 21, 0.22)' : 'rgba(7, 19, 26, 0.82)'
        ctx.strokeStyle = isSel ? 'rgba(253, 224, 71, 0.65)' : 'rgba(255, 255, 255, 0.1)'
        ctx.lineWidth = 1
        ctx.beginPath()
        ctx.roundRect(lx - 6, ly - 11, tw + 12, 17, 6)
        ctx.fill()
        ctx.stroke()
        ctx.fillStyle = isSel ? '#fef08a' : '#e2e8f0'
        ctx.fillText(label, lx, ly + 1)

        hits.push({ path: f.path, x: sp.x, y: dy, r: Math.max(24, sp.size + 14) })
      }

      // 7. 漂浮萤火微光粒子
      for (const ff of fireflies) {
        const fx = ff.rx * w + Math.sin(t * ff.speed + ff.phase) * 10
        const fy = ff.ry * h + Math.cos(t * ff.speed * 0.8 + ff.phase) * 6
        const alpha = 0.18 + 0.35 * (0.5 + 0.5 * Math.sin(t * 2.1 + ff.phase))
        ctx.fillStyle = `rgba(253, 230, 138, ${alpha.toFixed(2)})`
        ctx.beginPath()
        ctx.arc(fx, fy, ff.size, 0, Math.PI * 2)
        ctx.fill()
      }

      // 8. 无鱼 / 未立题时的诗意水印提示
      if (sprites.length === 0) {
        ctx.fillStyle = 'rgba(203, 213, 225, 0.68)'
        ctx.font = '13px -apple-system, BlinkMacSystemFont, sans-serif'
        ctx.textAlign = 'center'
        const hint = stats?.needsSetup
          ? '先在下方告诉钓手这是哪个项目、聚焦什么主题，池水便会为你蓄满鱼群'
          : '月色清池待开竿 · 点右上角「抛竿」派 Agent 围绕本项目探索'
        ctx.fillText(hint, w * 0.55, Math.max(122, h * 0.62))
        ctx.textAlign = 'left'
      }

      hitTargetsRef.current = hits
      ctx.restore()
      rafId = requestAnimationFrame(render)
    }

    rafId = requestAnimationFrame(render)
    return () => cancelAnimationFrame(rafId)
  }, [pond.id, pond.accentColor, selectedFishPath, stats?.anglerBusy, stats?.isFull, stats?.needsSetup, fishSignature])

  const handleClick = (e: React.MouseEvent<HTMLCanvasElement>) => {
    const canvas = canvasRef.current
    if (!canvas) return
    const rect = canvas.getBoundingClientRect()
    const mx = e.clientX - rect.left
    const my = e.clientY - rect.top

    const ah = anglerHitRef.current
    if (onClickAngler && Math.hypot(mx - ah.x, my - ah.y) <= ah.r) {
      onClickAngler()
      return
    }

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
      title="点击立漂或锦鲤自动定位并展开对应鱼卡；点击岸边钓手直达实时 Agent 会话"
    />
  )
}
