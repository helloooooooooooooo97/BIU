/**
 * 灵池环礁 · 2.5D 高精 3D 预渲染岛屿 + 实时 WebGL2 SDF 流体大洋双层合成画布
 * - 底层 WebGL2：全屏 2 三角形 SDF 连续大洋（浅金沙滩 -> 透亮薄荷青 -> 深海蓝 + Voronoi 日光焦散 + 海岸呼吸白浪 + 船尾 V 形浪花尾迹）
 * - 顶层 Retina 2D：水下多彩珊瑚礁、跨岛流光航道、摆尾游鱼与鱼王、高精 3D 预渲染岛屿、咬钩跃水浮标、可 WASD 驾驶的 3D 白绿小渔船与高空海鸥
 */
import { useEffect, useRef, useState } from 'react'
import { RARITY_META, type FishRarity, type FishRecordView, type PondConfig, type PondMapPos, type PondRuntimeStats } from '../shared/types.ts'
import { ATOLL_ASSETS, type AtollAssetKey } from './atoll-assets.ts'
import { assetKeyForPond, computeEmptyBuildSlots, gridToWorld2D, hashUnit, resolvePondPositions } from './atoll-layout.ts'
import {
  OCEAN_MOODS,
  TropicalOceanRenderer,
  type OceanIslandUniform,
  type OceanWakePoint,
  type WorldMood,
} from './ocean-shader.ts'

export type Camera2D = {
  panX: number
  panY: number
  zoom: number // pixels per world unit
}

export type Boat2D = {
  x: number
  y: number
  yaw: number // 0 = 朝上(北), 顺时针增大
  speed: number
  steerLean: number
  manualUntil: number
}

export type WorldOverlayTag = {
  id: string
  kind: 'pond' | 'build-plot' | 'fish'
  sx: number
  sy: number
  title: string
  subtitle?: string
  badge?: string
  accent?: string
  isSelected?: boolean
  isFull?: boolean
  needsSetup?: boolean
  payload: unknown
}

export type AtollWorldProps = {
  ponds: PondConfig[]
  fish: FishRecordView[]
  pondStats: Record<string, PondRuntimeStats>
  activePondId: string
  selectedFishPath: string | null
  mood: WorldMood
  cameraTargetRef: React.MutableRefObject<Camera2D>
  pondWorldCentersRef: React.MutableRefObject<Map<string, [number, number]>>
  onSelectPond: (pondId: string) => void
  onSelectFish: (pondId: string, fishPath: string) => void
  onClickBuildPlot: (pos: PondMapPos) => void
  onClickAngler: (pondId: string, agentId?: string) => void
}

type HitCircle = {
  id: string
  kind: 'pond' | 'build-plot' | 'fish' | 'angler'
  wx: number
  wy: number
  wr: number
  payload: unknown
}

type SplashDrop = {
  wx: number
  wy: number
  vx: number
  vy: number
  life: number
  maxLife: number
  size: number
}

const FISH_COLORS: Record<FishRarity, { body: string; accent: string; glow: string }> = {
  common: { body: '#d8ecf5', accent: '#38bdf8', glow: 'rgba(125,211,252,0.28)' },
  rare: { body: '#cffafe', accent: '#06b6d4', glow: 'rgba(34,211,238,0.42)' },
  epic: { body: '#f3e8ff', accent: '#c084fc', glow: 'rgba(192,132,252,0.52)' },
  legendary: { body: '#fef3c7', accent: '#f59e0b', glow: 'rgba(251,191,36,0.68)' },
}

/** 绘制俯视柔美 S 曲线摆尾游鱼（带水底柔和阴影与灵光）。 */
function drawSwimmingFish(
  ctx: CanvasRenderingContext2D,
  sx: number,
  sy: number,
  angle: number,
  sizePx: number,
  rarity: FishRarity,
  t: number,
  phase: number,
  alpha = 0.88,
) {
  const pal = FISH_COLORS[rarity]
  const wag = Math.sin(t * 6.4 + phase)
  ctx.save()
  ctx.translate(sx, sy)
  ctx.rotate(angle)
  ctx.globalAlpha = alpha

  // 柔和海底鱼影（偏左下，与岛屿阳光方向一致！）
  ctx.save()
  ctx.translate(-sizePx * 0.25, sizePx * 0.42)
  ctx.fillStyle = 'rgba(4, 28, 44, 0.28)'
  ctx.beginPath()
  ctx.ellipse(0, 0, sizePx * 1.15, sizePx * 0.42, 0, 0, Math.PI * 2)
  ctx.fill()
  ctx.restore()

  // 水下柔和光晕
  const g = ctx.createRadialGradient(0, 0, 1, 0, 0, sizePx * 1.9)
  g.addColorStop(0, pal.glow)
  g.addColorStop(1, 'rgba(0,0,0,0)')
  ctx.fillStyle = g
  ctx.beginPath()
  ctx.arc(0, 0, sizePx * 1.9, 0, Math.PI * 2)
  ctx.fill()

  // 胸鳍
  ctx.fillStyle = pal.accent
  ctx.globalAlpha = alpha * 0.65
  ctx.beginPath()
  ctx.ellipse(sizePx * 0.14, -sizePx * 0.45, sizePx * 0.46, sizePx * 0.18, -0.5 + wag * 0.16, 0, Math.PI * 2)
  ctx.fill()
  ctx.beginPath()
  ctx.ellipse(sizePx * 0.14, sizePx * 0.45, sizePx * 0.46, sizePx * 0.18, 0.5 - wag * 0.16, 0, Math.PI * 2)
  ctx.fill()

  // 流动尾鳍
  const tx = -sizePx * 0.95
  const ty = wag * sizePx * 0.26
  ctx.beginPath()
  ctx.moveTo(tx + sizePx * 0.2, 0)
  ctx.quadraticCurveTo(tx - sizePx * 0.3, ty - sizePx * 0.5, tx - sizePx * 0.68, ty - sizePx * 0.36)
  ctx.quadraticCurveTo(tx - sizePx * 0.3, ty, tx - sizePx * 0.68, ty + sizePx * 0.36)
  ctx.quadraticCurveTo(tx - sizePx * 0.3, ty + sizePx * 0.5, tx + sizePx * 0.2, 0)
  ctx.fill()

  // 流线鱼身
  ctx.globalAlpha = alpha
  ctx.fillStyle = pal.body
  ctx.beginPath()
  ctx.moveTo(sizePx * 1.0, 0)
  ctx.bezierCurveTo(sizePx * 0.78, -sizePx * 0.44, -sizePx * 0.18, -sizePx * 0.4, tx + sizePx * 0.12, ty * 0.35)
  ctx.bezierCurveTo(-sizePx * 0.18, sizePx * 0.4, sizePx * 0.78, sizePx * 0.44, sizePx * 1.0, 0)
  ctx.closePath()
  ctx.fill()

  // 脊背彩斑
  ctx.fillStyle = pal.accent
  ctx.beginPath()
  ctx.ellipse(sizePx * 0.38, 0, sizePx * 0.26, sizePx * 0.18, 0, 0, Math.PI * 2)
  ctx.fill()
  ctx.beginPath()
  ctx.ellipse(-sizePx * 0.2, ty * 0.2, sizePx * 0.28, sizePx * 0.14, 0, 0, Math.PI * 2)
  ctx.fill()

  ctx.restore()
}

export function AtollWorld({
  ponds,
  fish,
  pondStats,
  activePondId,
  selectedFishPath,
  mood,
  cameraTargetRef,
  pondWorldCentersRef,
  onSelectPond,
  onSelectFish,
  onClickBuildPlot,
  onClickAngler,
}: AtollWorldProps) {
  const glCanvasRef = useRef<HTMLCanvasElement | null>(null)
  const uiCanvasRef = useRef<HTMLCanvasElement | null>(null)
  const containerRef = useRef<HTMLDivElement | null>(null)

  const propsRef = useRef({ ponds, fish, pondStats, activePondId, selectedFishPath, mood })
  propsRef.current = { ponds, fish, pondStats, activePondId, selectedFishPath, mood }

  const camCurRef = useRef<Camera2D>({ ...cameraTargetRef.current })
  const boatRef = useRef<Boat2D>({ x: -8.2, y: 3.4, yaw: 1.05, speed: 0, steerLean: 0, manualUntil: 0 })
  const wakeRef = useRef<OceanWakePoint[]>([])
  const splashesRef = useRef<SplashDrop[]>([])
  const hitCirclesRef = useRef<HitCircle[]>([])
  const hoveredIdRef = useRef<string | null>(null)
  const keysRef = useRef<Set<string>>(new Set())
  const dragRef = useRef<{ active: boolean; moved: boolean; startX: number; startY: number; lastX: number; lastY: number }>({
    active: false,
    moved: false,
    startX: 0,
    startY: 0,
    lastX: 0,
    lastY: 0,
  })

  const [cursorStyle, setCursorStyle] = useState<'grab' | 'grabbing' | 'pointer'>('grab')
  const [overlayTags, setOverlayTags] = useState<WorldOverlayTag[]>([])

  // 预加载全部 6 张高精透明 WebP 精灵
  const imagesRef = useRef<Partial<Record<AtollAssetKey, HTMLImageElement>>>({})
  useEffect(() => {
    const keys = Object.keys(ATOLL_ASSETS) as AtollAssetKey[]
    for (const k of keys) {
      const img = new Image()
      img.decoding = 'async'
      img.src = ATOLL_ASSETS[k].src
      imagesRef.current[k] = img
    }
  }, [])

  // WASD / 方向键实时驾驶白绿小渔船
  useEffect(() => {
    const isInput = (target: EventTarget | null) => {
      const el = target as HTMLElement | null
      if (!el) return false
      return el.tagName === 'INPUT' || el.tagName === 'TEXTAREA' || el.tagName === 'SELECT' || el.isContentEditable
    }
    const onDown = (e: KeyboardEvent) => {
      if (isInput(e.target)) return
      const k = e.key.toLowerCase()
      if (['w', 'a', 's', 'd', 'arrowup', 'arrowdown', 'arrowleft', 'arrowright', ' '].includes(k)) {
        keysRef.current.add(k)
      }
    }
    const onUp = (e: KeyboardEvent) => keysRef.current.delete(e.key.toLowerCase())
    window.addEventListener('keydown', onDown)
    window.addEventListener('keyup', onUp)
    return () => {
      window.removeEventListener('keydown', onDown)
      window.removeEventListener('keyup', onUp)
    }
  }, [])

  // 主 60fps 渲染循环（WebGL2 SDF 海水 + Retina 2D 高精 3D 岛屿与动感生态）
  useEffect(() => {
    const glCanvas = glCanvasRef.current
    const uiCanvas = uiCanvasRef.current
    const container = containerRef.current
    if (!glCanvas || !uiCanvas || !container) return

    let ocean: TropicalOceanRenderer | null = null
    try {
      ocean = new TropicalOceanRenderer(glCanvas)
    } catch {
      ocean = null
    }
    const ctx = uiCanvas.getContext('2d')
    if (!ctx) return

    let rafId = 0
    let lastTs = performance.now()
    let wakeAccum = 0
    let tagFrame = 0

    const toScreen = (wx: number, wy: number, w: number, h: number, cam: Camera2D): [number, number] => [
      (wx - cam.panX) * cam.zoom + w * 0.5,
      (wy - cam.panY) * cam.zoom + h * 0.5,
    ]

    const frame = (nowTs: number) => {
      const dt = Math.min(0.05, Math.max(0.001, (nowTs - lastTs) * 0.001))
      lastTs = nowTs
      const t = nowTs * 0.001

      const rect = container.getBoundingClientRect()
      const w = Math.max(320, Math.round(rect.width))
      const h = Math.max(240, Math.round(rect.height))
      const dpr = Math.min(window.devicePixelRatio || 1, 2)
      if (uiCanvas.width !== w * dpr || uiCanvas.height !== h * dpr) {
        uiCanvas.width = w * dpr
        uiCanvas.height = h * dpr
      }

      // 1. 丝滑阻尼相机
      const cur = camCurRef.current
      const dst = cameraTargetRef.current
      const lerp = 1 - Math.exp(-9 * dt)
      cur.panX += (dst.panX - cur.panX) * lerp
      cur.panY += (dst.panY - cur.panY) * lerp
      cur.zoom += (dst.zoom - cur.zoom) * lerp

      const { ponds: curPonds, fish: curFish, pondStats: curStats, activePondId: curActiveId, selectedFishPath: curSelFish, mood: curMood } =
        propsRef.current

      const posMap = resolvePondPositions(curPonds)
      const emptySlots = computeEmptyBuildSlots(posMap)

      const pondCenters = new Map<string, [number, number]>()
      const oceanIslands: OceanIslandUniform[] = []
      for (const p of curPonds) {
        const gp = posMap.get(p.id) ?? { gx: 0, gz: 0 }
        const [wx, wy] = gridToWorld2D(gp)
        pondCenters.set(p.id, [wx, wy])
        oceanIslands.push({ x: wx, y: wy + 0.35, radius: 2.55, isEmpty: false })
      }
      for (const slot of emptySlots) {
        const [wx, wy] = gridToWorld2D(slot)
        oceanIslands.push({ x: wx, y: wy + 0.18, radius: 1.55, isEmpty: true })
      }
      pondWorldCentersRef.current = pondCenters

      // 2. 更新可驾驶 / 自动巡航 3D 白绿小渔船 + 尾迹
      const boat = boatRef.current
      const keys = keysRef.current
      const fwd = (keys.has('w') || keys.has('arrowup') ? 1 : 0) - (keys.has('s') || keys.has('arrowdown') ? 1 : 0)
      const turn = (keys.has('d') || keys.has('arrowright') ? 1 : 0) - (keys.has('a') || keys.has('arrowleft') ? 1 : 0)
      const brake = keys.has(' ')

      if (fwd !== 0 || turn !== 0 || brake) {
        boat.manualUntil = t + 7
        if (brake) {
          boat.speed *= Math.exp(-6 * dt)
        } else {
          boat.speed = Math.max(-2.4, Math.min(5.8, boat.speed + fwd * 8.5 * dt))
          if (fwd === 0) boat.speed *= Math.exp(-2.2 * dt)
        }
        boat.yaw += turn * 2.4 * dt
        boat.steerLean += (turn * 0.14 - boat.steerLean) * 8 * dt
        boat.x = Math.max(-34, Math.min(34, boat.x + Math.sin(boat.yaw) * boat.speed * dt))
        boat.y = Math.max(-24, Math.min(24, boat.y - Math.cos(boat.yaw) * boat.speed * dt))
      } else if (t > boat.manualUntil) {
        const focus = pondCenters.get(curActiveId) ?? [0, 0]
        const oa = t * 0.25
        const gx = focus[0] + Math.cos(oa) * 4.85
        const gy = focus[1] + Math.sin(oa) * 3.85
        const dx = gx - boat.x
        const dy = gy - boat.y
        const dist = Math.hypot(dx, dy)
        const targetYaw = Math.atan2(dx, -dy)
        let diff = targetYaw - boat.yaw
        while (diff > Math.PI) diff -= Math.PI * 2
        while (diff < -Math.PI) diff += Math.PI * 2
        boat.yaw += diff * Math.min(1, 2.4 * dt)
        boat.speed = Math.min(2.9, dist * 0.85)
        boat.steerLean += (Math.max(-0.1, Math.min(0.1, diff * 0.25)) - boat.steerLean) * 5 * dt
        boat.x += Math.sin(boat.yaw) * boat.speed * dt
        boat.y -= Math.cos(boat.yaw) * boat.speed * dt
      } else {
        boat.speed *= Math.exp(-2.6 * dt)
        boat.steerLean *= Math.exp(-4 * dt)
        boat.x += Math.sin(boat.yaw) * boat.speed * dt
        boat.y -= Math.cos(boat.yaw) * boat.speed * dt
      }

      // 更新船尾 V 形浪花尾迹（直接送入 WebGL2 大洋 Shader 融合！）
      const wake = wakeRef.current
      for (let i = wake.length - 1; i >= 0; i -= 1) {
        wake[i].age += dt * 0.52
        if (wake[i].age >= 1) wake.splice(i, 1)
      }
      wakeAccum += dt * (0.7 + Math.abs(boat.speed) * 2.1)
      if (wakeAccum >= 0.14 && Math.abs(boat.speed) > 0.25) {
        wakeAccum = 0
        wake.unshift({
          x: boat.x - Math.sin(boat.yaw) * 0.65,
          y: boat.y + Math.cos(boat.yaw) * 0.65,
          age: 0,
          radius: 0.42 + Math.min(0.28, Math.abs(boat.speed) * 0.05),
        })
        if (wake.length > 24) wake.length = 24
      }

      // 3. 渲染底层全屏 WebGL2 SDF 热带大洋（0.5ms 极速）
      if (ocean) {
        ocean.render({
          width: w,
          height: h,
          t,
          panX: cur.panX,
          panY: cur.panY,
          zoom: cur.zoom,
          mood: curMood,
          islands: oceanIslands,
          boat,
          wake,
        })
      }

      // 4. 渲染顶层 2.5D 高精 3D 预渲染岛屿、珊瑚礁、流光航道、鱼群与小渔船
      ctx.save()
      ctx.scale(dpr, dpr)
      ctx.clearRect(0, 0, w, h)
      const moodMeta = OCEAN_MOODS[curMood]
      const imgs = imagesRef.current
      const hits: HitCircle[] = []
      const nextTags: WorldOverlayTag[] = []

      // --- 4a. 跨岛流光航道（需求池 → 方案池 → 任务池） ---
      for (const pond of curPonds) {
        if (!pond.downstreamPondId) continue
        const from = pondCenters.get(pond.id)
        const to = pondCenters.get(pond.downstreamPondId)
        if (!from || !to) continue
        const [x1, y1] = toScreen(from[0], from[1] + 0.6, w, h, cur)
        const [x2, y2] = toScreen(to[0], to[1] + 0.6, w, h, cur)
        const mx = (x1 + x2) * 0.5
        const my = (y1 + y2) * 0.5 + cur.zoom * 0.9

        ctx.save()
        ctx.strokeStyle = curMood === 'night' ? 'rgba(94, 234, 212, 0.34)' : 'rgba(255, 248, 220, 0.34)'
        ctx.lineWidth = Math.max(1.5, cur.zoom * 0.045)
        ctx.setLineDash([6, 8])
        ctx.lineDashOffset = -t * 18
        ctx.beginPath()
        ctx.moveTo(x1, y1)
        ctx.quadraticCurveTo(mx, my, x2, y2)
        ctx.stroke()
        ctx.setLineDash([])

        // 流动光珠
        for (let k = 0; k < 3; k += 1) {
          const u = ((t * 0.16 + k / 3) % 1)
          const inv = 1 - u
          const px = inv * inv * x1 + 2 * inv * u * mx + u * u * x2
          const py = inv * inv * y1 + 2 * inv * u * my + u * u * y2
          ctx.fillStyle = '#fef08a'
          ctx.beginPath()
          ctx.arc(px, py, Math.max(2.5, cur.zoom * 0.075), 0, Math.PI * 2)
          ctx.fill()
        }
        ctx.restore()
      }

      // --- 4b. 水下彩色珊瑚礁群（清晰透视于浅海碧蓝水中！） ---
      const coralImg = imgs.coral
      if (coralImg && coralImg.complete && coralImg.naturalWidth > 0) {
        ctx.save()
        ctx.globalAlpha = curMood === 'night' ? 0.68 : 0.84
        for (const p of curPonds) {
          const c = pondCenters.get(p.id)
          if (!c) continue
          const seed = hashUnit(p.id, 29)
          const reefAngles = [2.35, 2.95, 3.65, 0.72, 1.55]
          reefAngles.forEach((ang, rIdx) => {
            const dist = 3.15 + (rIdx % 2) * 0.85
            const rwx = c[0] + Math.cos(ang + seed * 0.5) * dist
            const rwy = c[1] + 0.35 + Math.sin(ang + seed * 0.5) * dist * 0.8
            const [rsx, rsy] = toScreen(rwx, rwy, w, h, cur)
            const rSize = cur.zoom * (1.25 + (rIdx % 3) * 0.24)
            const sway = Math.sin(t * 1.4 + rIdx + seed * 6) * 0.025
            ctx.save()
            ctx.translate(rsx, rsy)
            ctx.rotate(sway)
            // 水下轻柔碧蓝阴影融合
            ctx.filter = curMood === 'night' ? 'brightness(0.7) saturate(1.2) hue-rotate(12deg)' : 'saturate(1.06) brightness(0.96)'
            ctx.drawImage(coralImg, -rSize * 0.5, -rSize * 0.5, rSize, rSize)
            ctx.restore()
          })
        }
        ctx.restore()
      }

      // --- 4c. 水下自由巡游的鱼篓鱼群（带 S 曲线摆尾 + 鱼王金光） ---
      for (const p of curPonds) {
        const c = pondCenters.get(p.id)
        if (!c) continue
        const seed = hashUnit(p.id, 13)
        const kept = curFish.filter((f) => f.pondId === p.id && f.state === 'kept').slice(0, 8)
        kept.forEach((f, idx) => {
          const r = 3.0 + (idx % 3) * 0.75
          const spd = 0.28 + (idx % 3) * 0.09
          const th = t * spd + idx * 1.5 + seed * 5
          const fwx = c[0] + Math.cos(th) * r
          const fwy = c[1] + 0.35 + Math.sin(th) * r * 0.82
          const [fsx, fsy] = toScreen(fwx, fwy, w, h, cur)
          const ang = Math.atan2(Math.cos(th) * 0.82, -Math.sin(th))
          const sz = Math.max(7, cur.zoom * (0.22 + Math.sqrt(Math.max(1, f.weight)) * 0.09))
          drawSwimmingFish(ctx, fsx, fsy, ang, sz, f.rarity, t, idx * 2.1, 0.9)
          hits.push({
            id: `fish:${f.path}`,
            kind: 'fish',
            wx: fwx,
            wy: fwy,
            wr: 0.75,
            payload: { pondId: p.id, fishPath: f.path },
          })
        })
      }

      // --- 4d. 空白可开凿沙滩沙洲（高精 3D 预渲染 sandbar 精灵！） ---
      const sandImg = imgs.sandbar
      for (const slot of emptySlots) {
        const [swx, swy] = gridToWorld2D(slot)
        const [ssx, ssy] = toScreen(swx, swy, w, h, cur)
        const plotId = `plot:${slot.gx},${slot.gz}`
        const isHov = hoveredIdRef.current === plotId
        const drawW = cur.zoom * (isHov ? 3.95 : 3.72)

        if (isHov) {
          ctx.save()
          ctx.strokeStyle = 'rgba(254, 240, 138, 0.85)'
          ctx.lineWidth = 2
          ctx.setLineDash([6, 4])
          ctx.beginPath()
          ctx.ellipse(ssx, ssy + drawW * 0.06, drawW * 0.56, drawW * 0.42, 0, 0, Math.PI * 2)
          ctx.stroke()
          ctx.restore()
        }

        if (sandImg && sandImg.complete && sandImg.naturalWidth > 0) {
          const drawH = (drawW * sandImg.naturalHeight) / sandImg.naturalWidth
          ctx.save()
          ctx.filter = moodMeta.islandFilter
          ctx.drawImage(sandImg, ssx - drawW * 0.5, ssy - drawH * 0.55, drawW, drawH)
          ctx.restore()
        }

        hits.push({ id: plotId, kind: 'build-plot', wx: swx, wy: swy, wr: 1.9, payload: slot })
        nextTags.push({
          id: plotId,
          kind: 'build-plot',
          sx: ssx,
          sy: ssy - drawW * 0.36,
          title: '＋ 开凿新池塘',
          isSelected: isHov,
          payload: slot,
        })
      }

      // --- 4e. 高精 3D 预渲染池塘主岛 + 咬钩浮标 + 暖灯微光 ---
      // 按 Y 坐标从上到下排序，确保 2.5D 遮挡关系 100% 正确
      const sortedPonds = [...curPonds].sort((a, b) => {
        const ya = pondCenters.get(a.id)?.[1] ?? 0
        const yb = pondCenters.get(b.id)?.[1] ?? 0
        return ya - yb
      })

      for (const pond of sortedPonds) {
        const c = pondCenters.get(pond.id)
        if (!c) continue
        const [pwx, pwy] = c
        const [psx, psy] = toScreen(pwx, pwy, w, h, cur)
        const stats = curStats[pond.id]
        const isActive = pond.id === curActiveId
        const isHov = hoveredIdRef.current === `pond:${pond.id}`
        const assetKey = assetKeyForPond(pond.templateKey, pond.id)
        const img = imgs[assetKey]
        const drawW = cur.zoom * (isActive ? 6.25 : isHov ? 6.12 : 5.95)

        // 选中岛屿的柔和金色水环高亮
        if (isActive || isHov) {
          ctx.save()
          ctx.strokeStyle = isActive ? 'rgba(253, 224, 71, 0.72)' : 'rgba(255, 255, 255, 0.45)'
          ctx.lineWidth = isActive ? 2.2 : 1.5
          ctx.beginPath()
          ctx.ellipse(psx, psy + drawW * 0.08, drawW * 0.52, drawW * 0.41, 0, 0, Math.PI * 2)
          ctx.stroke()
          ctx.restore()
        }

        if (img && img.complete && img.naturalWidth > 0) {
          const drawH = (drawW * img.naturalHeight) / img.naturalWidth
          // 轻微海风呼吸微动，让整座岛屿有生命力
          const breathe = 1 + Math.sin(t * 1.4 + hashUnit(pond.id, 5) * 6) * 0.004
          ctx.save()
          ctx.translate(psx, psy)
          ctx.scale(breathe, breathe)
          ctx.filter = moodMeta.islandFilter
          ctx.drawImage(img, -drawW * 0.5, -drawH * 0.56, drawW, drawH)
          ctx.restore()

          // 落日/夜海模式下叠加栈桥暖灯柔和光晕
          if (curMood !== 'atoll') {
            const lx = psx + drawW * 0.24
            const ly = psy + drawH * 0.16
            const lg = ctx.createRadialGradient(lx, ly, 2, lx, ly, drawW * 0.28)
            lg.addColorStop(0, curMood === 'night' ? 'rgba(255, 212, 102, 0.62)' : 'rgba(255, 198, 92, 0.36)')
            lg.addColorStop(1, 'rgba(255, 198, 92, 0)')
            ctx.fillStyle = lg
            ctx.beginPath()
            ctx.arc(lx, ly, drawW * 0.28, 0, Math.PI * 2)
            ctx.fill()
          }
        }

        hits.push({ id: `pond:${pond.id}`, kind: 'pond', wx: pwx, wy: pwy, wr: 2.7, payload: { pondId: pond.id } })

        // 码头前方垂钓湾的咬钩浮标与水下鱼影（#1..#5）
        const hooked = curFish
          .filter((f) => f.pondId === pond.id && (f.state === 'hooked' || f.state === 'diving'))
          .sort((a, b) => RARITY_META[b.rarity].rank - RARITY_META[a.rarity].rank || b.weight - a.weight)

        const pierTipWx = pwx + 2.1
        const pierTipWy = pwy + 1.85
        const [pierSx, pierSy] = toScreen(pierTipWx, pierTipWy, w, h, cur)

        hooked.forEach((f, idx) => {
          const ang = 0.25 + (idx / Math.max(1, hooked.length)) * 1.65
          const dist = 1.65 + (idx % 2) * 0.65
          const fwx = pierTipWx + Math.cos(ang) * dist
          const fwy = pierTipWy + Math.sin(ang) * dist * 0.78
          const [fsx, fsy] = toScreen(fwx, fwy, w, h, cur)
          const isDiving = f.state === 'diving'
          const isSel = f.path === curSelFish
          const bobPx = Math.sin(t * 4.8 + idx * 1.5) * 2.6

          // 极细柔和钓线连到 1 号或选中浮标
          if (idx === 0 || isSel) {
            ctx.save()
            ctx.strokeStyle = 'rgba(255, 252, 238, 0.45)'
            ctx.lineWidth = 1.2
            ctx.beginPath()
            ctx.moveTo(pierSx, pierSy - 6)
            ctx.quadraticCurveTo((pierSx + fsx) * 0.5, Math.min(pierSy, fsy) + 10, fsx, fsy - 4 + bobPx)
            ctx.stroke()
            ctx.restore()
          }

          // 扩散水纹涟漪
          const rPhase = (t * 0.9 + idx * 0.45) % 1
          const ripR = (8 + rPhase * 20) * (cur.zoom / 52)
          ctx.save()
          ctx.strokeStyle = isDiving
            ? `rgba(125, 211, 252, ${(1 - rPhase) * 0.8})`
            : `rgba(255, 255, 255, ${(1 - rPhase) * 0.78})`
          ctx.lineWidth = 1.6
          ctx.beginPath()
          ctx.ellipse(fsx, fsy + 2, ripR, ripR * 0.65, 0, 0, Math.PI * 2)
          ctx.stroke()
          ctx.restore()

          // 水下清晰咬钩鱼影
          const fSz = Math.max(8, cur.zoom * (0.24 + Math.sqrt(Math.max(1, f.weight)) * 0.08))
          drawSwimmingFish(ctx, fsx, fsy + 6, ang + Math.sin(t * 2 + idx) * 0.25, fSz, f.rarity, t, idx * 1.9, 0.94)

          // 立体精致红白浮标（深潜态为青色声纳气泡）
          if (isDiving) {
            ctx.fillStyle = '#38bdf8'
            ctx.beginPath()
            ctx.arc(fsx, fsy - 4 + bobPx, 4.5, 0, Math.PI * 2)
            ctx.fill()
          } else {
            ctx.save()
            ctx.translate(fsx, fsy - 4 + bobPx)
            ctx.fillStyle = '#ef4444'
            ctx.beginPath()
            ctx.arc(0, 0, 5.2, Math.PI, 0)
            ctx.fill()
            ctx.fillStyle = '#ffffff'
            ctx.beginPath()
            ctx.arc(0, 0, 5.2, 0, Math.PI)
            ctx.fill()
            ctx.strokeStyle = '#fef08a'
            ctx.lineWidth = 1.6
            ctx.beginPath()
            ctx.moveTo(0, -5)
            ctx.lineTo(0, -10)
            ctx.stroke()
            ctx.restore()
          }

          hits.push({
            id: `fish:${f.path}`,
            kind: 'fish',
            wx: fwx,
            wy: fwy,
            wr: 0.85,
            payload: { pondId: pond.id, fishPath: f.path },
          })

          if (isActive || isSel) {
            nextTags.push({
              id: `fish:${f.path}`,
              kind: 'fish',
              sx: fsx,
              sy: fsy - 16,
              title: f.title.length > 10 ? `${f.title.slice(0, 10)}…` : f.title,
              badge: `#${idx + 1}`,
              accent: RARITY_META[f.rarity].color,
              isSelected: isSel,
              payload: { pondId: pond.id, fishPath: f.path },
            })
          }
        })

        // 岛屿悬浮名牌（位于岛屿正上方，干净不遮房屋）
        nextTags.push({
          id: `pond:${pond.id}`,
          kind: 'pond',
          sx: psx,
          sy: psy - drawW * 0.48,
          title: pond.name,
          subtitle: pond.subject.projectName || (stats?.needsSetup ? '点击立题' : pond.subject.topic),
          badge: `${stats?.hookedCount ?? 0}/${pond.maxPendingHooks}`,
          accent: pond.accentColor,
          isSelected: isActive,
          isFull: stats?.isFull,
          needsSetup: stats?.needsSetup,
          payload: { pondId: pond.id },
        })
      }

      // --- 4f. 高精 3D 白绿小渔船精灵（可 WASD 驾驶 + 浪花摇摆 + 水面阴影） ---
      const boatImg = imgs.boat
      const [bsx, bsy] = toScreen(boat.x, boat.y, w, h, cur)
      if (boatImg && boatImg.complete && boatImg.naturalWidth > 0) {
        const bH = Math.max(36, cur.zoom * 1.85)
        const bW = (bH * boatImg.naturalWidth) / boatImg.naturalHeight
        const bobScale = 1 + Math.sin(t * 3.1) * 0.018
        ctx.save()
        ctx.translate(bsx, bsy)
        ctx.rotate(boat.yaw + boat.steerLean)
        ctx.scale(bobScale, bobScale)
        // 水面柔和船影
        ctx.fillStyle = 'rgba(4, 24, 38, 0.28)'
        ctx.beginPath()
        ctx.ellipse(-bW * 0.14, bH * 0.08, bW * 0.44, bH * 0.44, 0, 0, Math.PI * 2)
        ctx.fill()
        ctx.filter = moodMeta.islandFilter
        ctx.drawImage(boatImg, -bW * 0.5, -bH * 0.5, bW, bH)
        ctx.restore()
      }

      // --- 4g. 水花飞溅粒子 ---
      const drops = splashesRef.current
      for (let i = drops.length - 1; i >= 0; i -= 1) {
        const d = drops[i]
        d.life -= dt
        if (d.life <= 0) {
          drops.splice(i, 1)
          continue
        }
        d.wx += d.vx * dt
        d.wy += d.vy * dt
        const [dsx, dsy] = toScreen(d.wx, d.wy, w, h, cur)
        const a = Math.max(0, d.life / d.maxLife)
        ctx.fillStyle = `rgba(255, 255, 255, ${a * 0.85})`
        ctx.beginPath()
        ctx.arc(dsx, dsy, d.size * (cur.zoom / 50) * (0.5 + a * 0.6), 0, Math.PI * 2)
        ctx.fill()
      }

      // --- 4h. 高空悠然滑翔的小白海鸥（2 只，极强的活世界空气感） ---
      for (let b = 0; b < 2; b += 1) {
        const bx = ((t * (28 + b * 10) + b * 480) % (w + 180)) - 90
        const by = 95 + b * 110 + Math.sin(t * 0.9 + b * 2) * 28
        const flap = Math.sin(t * 6.5 + b * 3) * 4
        // 海面淡淡鸟影
        ctx.strokeStyle = 'rgba(4, 26, 42, 0.14)'
        ctx.lineWidth = 2
        ctx.beginPath()
        ctx.moveTo(bx - 16, by + 34)
        ctx.quadraticCurveTo(bx - 12, by + 30 + flap * 0.5, bx - 8, by + 34)
        ctx.quadraticCurveTo(bx - 4, by + 30 + flap * 0.5, bx, by + 34)
        ctx.stroke()
        // 白羽海鸥
        ctx.strokeStyle = curMood === 'night' ? 'rgba(203, 213, 225, 0.5)' : 'rgba(255, 253, 245, 0.86)'
        ctx.lineWidth = 2
        ctx.beginPath()
        ctx.moveTo(bx - 7, by + flap)
        ctx.quadraticCurveTo(bx - 3, by - 3, bx, by)
        ctx.quadraticCurveTo(bx + 3, by - 3, bx + 7, by + flap)
        ctx.stroke()
      }

      ctx.restore()
      hitCirclesRef.current = hits

      tagFrame = (tagFrame + 1) % 2
      if (tagFrame === 0) {
        setOverlayTags(nextTags)
      }

      rafId = requestAnimationFrame(frame)
    }

    rafId = requestAnimationFrame(frame)
    return () => {
      cancelAnimationFrame(rafId)
      ocean?.dispose()
    }
  }, [cameraTargetRef, pondWorldCentersRef])

  const screenToWorld = (clientX: number, clientY: number): [number, number] => {
    const rect = containerRef.current?.getBoundingClientRect()
    if (!rect) return [0, 0]
    const cam = camCurRef.current
    const sx = clientX - rect.left
    const sy = clientY - rect.top
    return [(sx - rect.width * 0.5) / cam.zoom + cam.panX, (sy - rect.height * 0.5) / cam.zoom + cam.panY]
  }

  const pickAt = (clientX: number, clientY: number): HitCircle | null => {
    const [wx, wy] = screenToWorld(clientX, clientY)
    const prio = (k: HitCircle['kind']) => (k === 'fish' || k === 'angler' ? 0 : k === 'pond' ? 1 : 2)
    let best: { h: HitCircle; d: number; p: number } | null = null
    for (const h of hitCirclesRef.current) {
      const d = Math.hypot(wx - h.wx, (wy - h.wy) / 0.86)
      if (d <= h.wr) {
        const p = prio(h.kind)
        if (!best || p < best.p || (p === best.p && d < best.d)) best = { h, d, p }
      }
    }
    return best?.h ?? null
  }

  const spawnBurst = (wx: number, wy: number) => {
    for (let i = 0; i < 12; i += 1) {
      const a = (i / 12) * Math.PI * 2 + Math.random() * 0.3
      const sp = 1.2 + Math.random() * 1.8
      splashesRef.current.push({
        wx,
        wy,
        vx: Math.cos(a) * sp,
        vy: Math.sin(a) * sp * 0.8,
        life: 0.55,
        maxLife: 0.55,
        size: 3 + Math.random() * 3,
      })
    }
  }

  const handlePointerDown = (e: React.PointerEvent<HTMLCanvasElement>) => {
    ;(e.currentTarget as HTMLCanvasElement).setPointerCapture(e.pointerId)
    dragRef.current = {
      active: true,
      moved: false,
      startX: e.clientX,
      startY: e.clientY,
      lastX: e.clientX,
      lastY: e.clientY,
    }
    setCursorStyle('grabbing')
  }

  const handlePointerMove = (e: React.PointerEvent<HTMLCanvasElement>) => {
    const drag = dragRef.current
    if (drag.active) {
      const dx = e.clientX - drag.lastX
      const dy = e.clientY - drag.lastY
      drag.lastX = e.clientX
      drag.lastY = e.clientY
      if (Math.hypot(e.clientX - drag.startX, e.clientY - drag.startY) > 5) drag.moved = true
      const dst = cameraTargetRef.current
      dst.panX = Math.max(-34, Math.min(34, dst.panX - dx / Math.max(12, dst.zoom)))
      dst.panY = Math.max(-24, Math.min(24, dst.panY - dy / Math.max(12, dst.zoom)))
      return
    }
    const hit = pickAt(e.clientX, e.clientY)
    hoveredIdRef.current = hit?.id ?? null
    setCursorStyle(hit ? 'pointer' : 'grab')
  }

  const handlePointerUp = (e: React.PointerEvent<HTMLCanvasElement>) => {
    const drag = dragRef.current
    drag.active = false
    setCursorStyle('grab')
    if (drag.moved) return
    const hit = pickAt(e.clientX, e.clientY)
    if (!hit) return
    spawnBurst(hit.wx, hit.wy)
    if (hit.kind === 'build-plot') {
      onClickBuildPlot(hit.payload as PondMapPos)
    } else if (hit.kind === 'pond') {
      const { pondId } = hit.payload as { pondId: string }
      onSelectPond(pondId)
    } else if (hit.kind === 'fish') {
      const { pondId, fishPath } = hit.payload as { pondId: string; fishPath: string }
      onSelectFish(pondId, fishPath)
    } else if (hit.kind === 'angler') {
      const { pondId, agentId } = hit.payload as { pondId: string; agentId?: string }
      onClickAngler(pondId, agentId)
    }
  }

  const handleWheel = (e: React.WheelEvent<HTMLCanvasElement>) => {
    const dst = cameraTargetRef.current
    const factor = 1 - e.deltaY * 0.0011
    dst.zoom = Math.max(24, Math.min(98, dst.zoom * factor))
  }

  return (
    <div ref={containerRef} className="ap3-world-wrap">
      <canvas ref={glCanvasRef} className="ap3-canvas" />
      <canvas
        ref={uiCanvasRef}
        className="ap3-canvas"
        style={{ cursor: cursorStyle }}
        onPointerDown={handlePointerDown}
        onPointerMove={handlePointerMove}
        onPointerUp={handlePointerUp}
        onWheel={handleWheel}
        onContextMenu={(e) => e.preventDefault()}
      />
      <div className="ap3-labels-layer">
        {overlayTags.map((lb) => {
          if (lb.kind === 'pond') {
            const { pondId } = lb.payload as { pondId: string }
            return (
              <button
                key={lb.id}
                type="button"
                className={`ap3-world-tag is-pond${lb.isSelected ? ' is-selected' : ''}${lb.needsSetup ? ' is-setup' : ''}`}
                style={{ transform: `translate(${lb.sx}px, ${lb.sy}px) translate(-50%, -100%)` }}
                onClick={() => onSelectPond(pondId)}
              >
                <span className="ap3-tag-dot" style={{ background: lb.accent }} />
                <span className="ap3-tag-main">
                  <strong>{lb.title}</strong>
                  {lb.subtitle && <small>{lb.subtitle}</small>}
                </span>
                <span className={`ap3-tag-count${lb.isFull ? ' is-full' : ''}`}>{lb.badge}</span>
              </button>
            )
          }
          if (lb.kind === 'build-plot') {
            const pos = lb.payload as PondMapPos
            return (
              <button
                key={lb.id}
                type="button"
                className={`ap3-world-tag is-plot${lb.isSelected ? ' is-selected' : ''}`}
                style={{ transform: `translate(${lb.sx}px, ${lb.sy}px) translate(-50%, -100%)` }}
                onClick={() => onClickBuildPlot(pos)}
              >
                {lb.title}
              </button>
            )
          }
          const { pondId, fishPath } = lb.payload as { pondId: string; fishPath: string }
          return (
            <button
              key={lb.id}
              type="button"
              className={`ap3-world-tag is-fish${lb.isSelected ? ' is-selected' : ''}`}
              style={{
                transform: `translate(${lb.sx}px, ${lb.sy}px) translate(-50%, -100%)`,
                borderColor: lb.isSelected ? '#fde047' : lb.accent,
              }}
              onClick={() => onSelectFish(pondId, fishPath)}
            >
              <span className="ap3-fish-num">{lb.badge}</span>
              <span>{lb.title}</span>
            </button>
          )
        })}
      </div>
    </div>
  )
}
