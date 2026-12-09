import { memo, useEffect, useState } from 'react'
import './mascot-dance.css'
import { useT } from '@biu/public-i18n/react'
import type { SessionListItem } from '@biu/web-session-view'
import { MASCOT_I18N_NS, ensureMascotLocales } from './locales/index.ts'
import type { MascotDanceShape } from './mascot-dance.ts'
import type { SessionMascotIdentity } from './grok-bot-types.ts'
import { resolveSessionMascot } from './session-mascot.ts'
import { SidebarMascot } from './sidebar-mascot.tsx'

ensureMascotLocales()

export const DANCER_POP_DURATION_MS = 520

export function dancerAnimationDelay(index: number): string {
  const popDelay = (index % 10) * 20
  return `${popDelay}ms, ${popDelay + DANCER_POP_DURATION_MS}ms`
}

type Dancer = {
  id: string
  identity: SessionMascotIdentity
}

/**
 * 产品名「biu」的 5×5 方块点阵（宽 5、高 5）。'#' 为像素。
 * 相比原 3×7（瘦高），改用宽高比 1:1 的方块点阵，横向更舒展、纵向更矮，
 * 再配合 danceSlot 里 scaleX>scaleY 的横拉，整体观感"扁、宽、块面感强"。
 */
const BIU_GLYPHS: string[][] = [
  // B
  [
    '####.',
    '#...#',
    '####.',
    '#...#',
    '####.',
  ],
  // I（小写 i：头顶一点 + 空行 + 一竖 3 点）
  [
    '..#..',
    '.....',
    '..#..',
    '..#..',
    '..#..',
  ],
  // U
  [
    '#...#',
    '#...#',
    '#...#',
    '#...#',
    '.####',
  ],
]

/**
 * 把「B-I-U」拼成一行像素点序列（按列→行、字母从左到右），返回每个像素的 (x, y)。
 * 全局列号跨字母连续推进（含间隙），行从顶部向下。
 */
function biuPixels(): { x: number; y: number }[] {
  const pts: { x: number; y: number }[] = []
  let colOffset = 0
  for (const glyph of BIU_GLYPHS) {
    for (let r = 0; r < glyph.length; r++) {
      for (let c = 0; c < glyph[r].length; c++) {
        if (glyph[r][c] === '#') pts.push({ x: colOffset + c, y: r })
      }
    }
    colOffset += 5 + 1 // 字母宽 5，间隙 1（更紧凑、横向更宽）
  }
  return pts
}

const BIU_SCALE_X = 46 // 横向格距：≥ 单个 mascot 直径，相邻不重叠又能拉开字母宽度
const BIU_SCALE_Y = 38 // 纵向格距：比横向略小，整体矮胖块面感
const BIU_HALO_RING_CAPACITY = 32
const BIU_HALO_PAD_X = 72
const BIU_HALO_PAD_Y = 84
const BIU_HALO_RING_STEP = 48
const BIU_VIEWPORT_MARGIN = 28

function biuLayoutMetrics(pts: { x: number; y: number }[], n: number) {
  const maxY = Math.max(...pts.map((p) => p.y), 0)
  const minY = Math.min(...pts.map((p) => p.y), 0)
  const maxX = Math.max(...pts.map((p) => p.x), 0)
  const minX = Math.min(...pts.map((p) => p.x), 0)
  const centerX = (minX + maxX) / 2
  const centerY = (minY + maxY) / 2
  const halfW = ((maxX - minX) / 2) * BIU_SCALE_X
  const halfH = ((maxY - minY) / 2) * BIU_SCALE_Y
  const extraCount = Math.max(0, Math.floor(n) - pts.length)
  const maxRing = extraCount > 0 ? Math.floor((extraCount - 1) / BIU_HALO_RING_CAPACITY) : -1
  const unscaledHalfSpan =
    maxRing >= 0 ? halfW + BIU_HALO_PAD_X + maxRing * BIU_HALO_RING_STEP : halfW
  return { centerX, centerY, halfW, halfH, extraCount, unscaledHalfSpan }
}

function computeBiuFitScale(unscaledHalfSpan: number, viewportWidth?: number): number {
  if (
    typeof viewportWidth !== 'number' ||
    !Number.isFinite(viewportWidth) ||
    viewportWidth <= 0 ||
    unscaledHalfSpan <= 0
  ) {
    return 1
  }
  const availableHalf = Math.max(40, viewportWidth / 2 - BIU_VIEWPORT_MARGIN)
  return Math.min(1, availableHalf / unscaledHalfSpan)
}

function rawSquareSlot(i: number, n: number): { x: number; y: number } {
  // 沿正方形周长均分分布，若点极少则稳定落在顶点
  const half = 150
  const seg = i % 4 // 哪条边（上、右、下、左）
  const along = ((Math.floor(i / 4) + 1) / Math.max(1, Math.ceil(n / 4))) * 2 - 1 // -1..1
  if (seg === 0) return { x: along * half, y: -half }
  if (seg === 1) return { x: half, y: along * half }
  if (seg === 2) return { x: -along * half, y: half }
  return { x: -half, y: -along * half }
}

/** 计算某 shape 队形下第 i 个 dancer（共 n 个）的 (x, y) 偏移（px，中心为锚点）。 */
export function danceSlot(
  shape: MascotDanceShape,
  i: number,
  n: number,
  viewportWidth?: number,
): { x: number; y: number } {
  if (shape === 'biu') {
    const pts = biuPixels()
    const totalCount = Math.max(Math.floor(n), i + 1)
    const { centerX, centerY, halfW, halfH, extraCount, unscaledHalfSpan } = biuLayoutMetrics(
      pts,
      totalCount,
    )
    const fitScale = computeBiuFitScale(unscaledHalfSpan, viewportWidth)
    // 前 32 个 mascot 依次落位构成「biu」字形，用实际像素范围中心做锚点
    if (i < pts.length) {
      const p = pts[i]
      return {
        x: (p.x - centerX) * BIU_SCALE_X * fitScale,
        y: (p.y - centerY) * BIU_SCALE_Y * fitScale,
      }
    }
    // 超出 32 个的 dancer 均匀分布在外圈椭圆光环上，避免坐标重叠
    const extraIdx = i - pts.length
    const ring = Math.floor(extraIdx / BIU_HALO_RING_CAPACITY)
    const posInRing = extraIdx % BIU_HALO_RING_CAPACITY
    const ringCount = Math.max(
      1,
      Math.min(BIU_HALO_RING_CAPACITY, extraCount - ring * BIU_HALO_RING_CAPACITY),
    )
    const theta = -Math.PI / 2 + (posInRing / ringCount) * Math.PI * 2 + ring * 0.25
    const rx = (halfW + BIU_HALO_PAD_X + ring * BIU_HALO_RING_STEP) * fitScale
    const ry = (halfH + BIU_HALO_PAD_Y + ring * BIU_HALO_RING_STEP) * fitScale
    return {
      x: Math.cos(theta) * rx,
      y: Math.sin(theta) * ry,
    }
  }
  if (shape === 'heart') {
    // 心形参数方程，但沿轮廓「弧长均匀」采样——否则点在凹槽/顶点分布不均会被误认成圆形。
    const heartPt = (t: number) => {
      const hx = 16 * Math.pow(Math.sin(t), 3)
      const hy = 13 * Math.cos(t) - 5 * Math.cos(2 * t) - 2 * Math.cos(3 * t) - Math.cos(4 * t)
      return { x: hx, y: -hy }
    }
    // 密集采样累计弧长
    const STEPS = 600
    const cum: number[] = [0]
    let prev = heartPt(0)
    for (let k = 1; k <= STEPS; k++) {
      const p = heartPt((k / STEPS) * Math.PI * 2)
      cum.push(cum[k - 1] + Math.hypot(p.x - prev.x, p.y - prev.y))
      prev = p
    }
    const total = cum[STEPS]
    // 按弧长等分取第 i 个
    const target = (i / Math.max(1, n)) * total
    let k = 0
    while (k < STEPS && cum[k + 1] < target) k++
    const t = ((k + (target - cum[k]) / Math.max(1e-9, cum[k + 1] - cum[k])) / STEPS) * Math.PI * 2
    const p = heartPt(t)
    // 放大心形；agent 极少时用更大比例铺满屏幕，多时略收避免溢出
    const s = 18 - Math.min(6, Math.max(0, (n - 4) / 6))
    return { x: p.x * s, y: p.y * s }
  }
  if (shape === 'circle') {
    const t = (i / Math.max(1, n)) * Math.PI * 2
    const r = Math.min(180, 60 + Math.min(40, n) * 4)
    return { x: Math.cos(t) * r, y: Math.sin(t) * r }
  }
  if (shape === 'square') {
    const count = Math.max(1, Math.floor(n))
    let sumX = 0
    let sumY = 0
    for (let k = 0; k < count; k++) {
      const pt = rawSquareSlot(k, count)
      sumX += pt.x
      sumY += pt.y
    }
    const avgX = sumX / count
    const avgY = sumY / count
    const pt = rawSquareSlot(i, count)
    const x = pt.x - avgX
    const y = pt.y - avgY
    return {
      x: Math.abs(x) < 1e-9 ? 0 : x,
      y: Math.abs(y) < 1e-9 ? 0 : y,
    }
  }
  // row：默认一排，多行换行
  const perRow = 8
  const row = Math.floor(i / perRow)
  const col = i % perRow
  const rowCount = Math.ceil(n / perRow)
  const x = (col - (Math.min(perRow, n - row * perRow) - 1) / 2) * 100
  const y = (row - (rowCount - 1) / 2) * 118 + Math.sin((i % 5) * 1.7) * 10
  return { x, y }
}

/**
 * 全屏跳舞舞台：所有 session 的 mascot 从侧栏弹进屏幕中央一起跳舞（按 shape 排队形）。
 * 仅在入场到结束期间挂一层 overlay（pointer-events 忽略，不挡操作）。
 */
export const DanceStage = memo(function DanceStage({
  sessions,
  on = false,
  size = 72,
  shape = 'circle',
}: {
  sessions: SessionListItem[]
  on: boolean
  size?: number
  shape?: MascotDanceShape
}) {
  const t = useT(MASCOT_I18N_NS)
  const [viewportWidth, setViewportWidth] = useState<number | undefined>(() =>
    typeof window !== 'undefined' ? window.innerWidth : undefined,
  )

  useEffect(() => {
    if (typeof window === 'undefined') return
    const onResize = () => setViewportWidth(window.innerWidth)
    onResize()
    window.addEventListener('resize', onResize)
    return () => window.removeEventListener('resize', onResize)
  }, [])

  if (!on || sessions.length === 0) return null

  const dancers: Dancer[] = []
  for (const item of sessions) {
    dancers.push({ id: item.id, identity: resolveSessionMascot(item.id, item.mascot) })
  }

  const biuScale =
    shape === 'biu'
      ? computeBiuFitScale(biuLayoutMetrics(biuPixels(), dancers.length).unscaledHalfSpan, viewportWidth)
      : 1

  return (
    <div
      className={`mascot-dance-stage${on ? ' is-on' : ''}`}
      data-shape={shape}
      aria-hidden
    >
      {dancers.map((d, i) => {
        const { x, y } = danceSlot(shape, i, dancers.length, viewportWidth)
        // 拼字母（biu）时仍追求可读的字形，窄视口下随整体缩放避免溢出
        const dancerSize =
          shape === 'biu' ? Math.max(20, Math.round(Math.min(size, 46) * biuScale)) : size
        return (
          <span
            key={d.id}
            className="mascot-dancer"
            style={
              {
                '--dancer-x': `${x}px`,
                '--dancer-y': `${y}px`,
                animationDelay: dancerAnimationDelay(i),
              } as React.CSSProperties
            }
          >
            <SidebarMascot
              size={dancerSize}
              identity={d.identity}
              dancing
              animate={false}
              title={shape === 'biu' ? 'biu 🎉' : t('danceStage.dancing')}
            />
          </span>
        )
      })}
    </div>
  )
})
