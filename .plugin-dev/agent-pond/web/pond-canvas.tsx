/** 《Cast n Chill》宽屏像素画卷展示组件：低分辨率像素帧缓冲无损放大 + 清晰序号标签叠加 + 点击联动。 */
import { useEffect, useRef } from 'react'
import { RARITY_META, type FishRecordView, type PondConfig, type PondRuntimeStats } from '../shared/types.ts'
import {
  PIXEL_H,
  PIXEL_W,
  renderCastAndChillFrame,
  type RenderedHitBox,
  type TimeOfDay,
} from './pixel-scene.ts'

export type PondCanvasProps = {
  pond: PondConfig
  stats: PondRuntimeStats | undefined
  timeOfDay: TimeOfDay
  hookedOrdered: FishRecordView[]
  keptFish: FishRecordView[]
  selectedFishPath: string | null
  onSelectFish: (fishPath: string) => void
  onClickAngler?: () => void
}

export function PondCanvas({
  pond,
  stats,
  timeOfDay,
  hookedOrdered,
  keptFish,
  selectedFishPath,
  onSelectFish,
  onClickAngler,
}: PondCanvasProps) {
  const canvasRef = useRef<HTMLCanvasElement | null>(null)
  const hitsRef = useRef<RenderedHitBox[]>([])
  const anglerNRef = useRef<{ nx: number; ny: number }>({ nx: 0.16, ny: 0.52 })

  const fishSig = [
    ...hookedOrdered.map((f) => `h:${f.id}:${f.state}:${f.weight}:${f.rarity}`),
    ...keptFish.map((f) => `k:${f.id}:${f.weight}:${f.rarity}`),
  ].join('|')

  useEffect(() => {
    const display = canvasRef.current
    if (!display) return
    const dCtx = display.getContext('2d')
    if (!dCtx) return

    const offscreen = document.createElement('canvas')
    offscreen.width = PIXEL_W
    offscreen.height = PIXEL_H
    const offCtx = offscreen.getContext('2d')
    if (!offCtx) return

    let rafId = 0
    const dpr = Math.min(window.devicePixelRatio || 1, 2)

    const hookedInputs = hookedOrdered.map((f, idx) => ({
      id: f.id,
      path: f.path,
      title: f.title,
      rarity: f.rarity,
      weight: f.weight,
      state: (f.state === 'diving' ? 'diving' : 'hooked') as 'hooked' | 'diving',
      slotIndex: idx + 1,
    }))
    const keptInputs = keptFish.slice(0, 8).map((f) => ({
      id: f.id,
      path: f.path,
      title: f.title,
      rarity: f.rarity,
      weight: f.weight,
      state: 'kept' as const,
      slotIndex: null,
    }))

    const render = (ts: number) => {
      const rect = display.getBoundingClientRect()
      const w = Math.max(360, Math.round(rect.width))
      const h = Math.max(204, Math.round(rect.height))
      if (display.width !== w * dpr || display.height !== h * dpr) {
        display.width = w * dpr
        display.height = h * dpr
      }

      const t = ts * 0.001
      const { hits, anglerN } = renderCastAndChillFrame(offCtx, {
        timeOfDay,
        t,
        hooked: hookedInputs,
        kept: keptInputs,
        selectedPath: selectedFishPath,
        isBusy: Boolean(stats?.anglerBusy),
        needsSetup: Boolean(stats?.needsSetup),
      })
      hitsRef.current = hits
      anglerNRef.current = anglerN

      dCtx.save()
      dCtx.scale(dpr, dpr)
      // 关闭插值，保留原汁原味 16-bit 像素颗粒锐利感
      dCtx.imageSmoothingEnabled = false
      dCtx.drawImage(offscreen, 0, 0, PIXEL_W, PIXEL_H, 0, 0, w, h)

      // 在像素世界之上叠加极清晰可读的 #1~#5 浮标微标签（不糊、不遮挡顶部 HUD）
      dCtx.imageSmoothingEnabled = true
      dCtx.font = '600 11px -apple-system, BlinkMacSystemFont, "PingFang SC", sans-serif'
      for (const hit of hits) {
        const isSel = hit.path === selectedFishPath
        const showLabel = hit.slotIndex !== null || isSel || hit.rarity === 'legendary'
        if (!showLabel) continue

        const cx = hit.nx * w
        const cy = hit.ny * h
        const short = hit.title.length > 9 ? `${hit.title.slice(0, 9)}…` : hit.title
        const label =
          hit.slotIndex !== null
            ? `#${hit.slotIndex} ${short}`
            : `${hit.rarity === 'legendary' ? '👑 ' : ''}${hit.weight}斤`
        const tw = dCtx.measureText(label).width
        const lx = Math.max(12, Math.min(w - tw - 18, cx - tw / 2))
        const ly = Math.min(h - 10, cy + 26)

        dCtx.fillStyle = isSel ? 'rgba(232, 184, 109, 0.28)' : 'rgba(13, 19, 27, 0.82)'
        dCtx.strokeStyle = isSel ? '#f4cf86' : `${RARITY_META[hit.rarity].color}88`
        dCtx.lineWidth = 1
        dCtx.beginPath()
        dCtx.roundRect(lx - 6, ly - 11, tw + 12, 17, 5)
        dCtx.fill()
        dCtx.stroke()
        dCtx.fillStyle = isSel ? '#fef3c7' : '#f3ead8'
        dCtx.fillText(label, lx, ly + 1)
      }

      // 池面平静时的柔和引导文字（置于水心，远离顶部胶囊）
      if (hits.length === 0) {
        dCtx.font = '500 12.5px -apple-system, BlinkMacSystemFont, "PingFang SC", sans-serif'
        dCtx.textAlign = 'center'
        const msg = stats?.needsSetup
          ? '先在下方填写目标项目与主题，钓手便会划船出竿'
          : '湖面静谧 · 点击右上角「抛竿垂钓」让钓手围绕本项目探索'
        const tw = dCtx.measureText(msg).width
        const mx = w * 0.56
        const my = h * 0.74
        dCtx.fillStyle = 'rgba(13, 19, 27, 0.62)'
        dCtx.beginPath()
        dCtx.roundRect(mx - tw / 2 - 12, my - 13, tw + 24, 22, 8)
        dCtx.fill()
        dCtx.fillStyle = '#f3ead8'
        dCtx.fillText(msg, mx, my + 2)
        dCtx.textAlign = 'left'
      }

      dCtx.restore()
      rafId = requestAnimationFrame(render)
    }

    rafId = requestAnimationFrame(render)
    return () => cancelAnimationFrame(rafId)
  }, [pond.id, timeOfDay, selectedFishPath, stats?.anglerBusy, stats?.needsSetup, fishSig])

  const handleClick = (e: React.MouseEvent<HTMLCanvasElement>) => {
    const display = canvasRef.current
    if (!display) return
    const rect = display.getBoundingClientRect()
    const nx = (e.clientX - rect.left) / Math.max(1, rect.width)
    const ny = (e.clientY - rect.top) / Math.max(1, rect.height)

    // 点击木船/钓手直达实时 Agent 会话
    const ang = anglerNRef.current
    if (onClickAngler && Math.hypot(nx - ang.nx, (ny - ang.ny) * 0.5) < 0.09) {
      onClickAngler()
      return
    }

    let best: RenderedHitBox | null = null
    let bestDist = Infinity
    for (const hit of hitsRef.current) {
      const dist = Math.hypot(nx - hit.nx, (ny - hit.ny) * 0.45)
      if (dist <= Math.max(0.06, hit.nr * 1.6) && dist < bestDist) {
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
      title="点击水面浮标或游鱼自动定位并展开对应鱼卡；点击木船钓手直达实时 Agent 会话"
    />
  )
}
