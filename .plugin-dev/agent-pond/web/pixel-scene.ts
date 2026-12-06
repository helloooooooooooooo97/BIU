/** 《Cast n Chill》风格 16-bit 像素画卷核心渲染引擎：Bayer 有序抖动天空 + 三层松林远山 + 实时镜像水面倒影 + 像素木船/钓手/小狗与分层游鱼。 */
import type { FishRarity } from '../shared/types.ts'

export type TimeOfDay = 'sunset' | 'dawn' | 'night'

export const PIXEL_W = 480
export const PIXEL_H = 136
export const HORIZON_Y = 64

type Rgb = [number, number, number]

export type ScenePalette = {
  key: TimeOfDay
  label: string
  icon: string
  sky: [Rgb, Rgb, Rgb, Rgb, Rgb]
  sunCore: Rgb
  sunHalo: Rgb
  cloudLight: Rgb
  cloudMid: Rgb
  cloudDark: Rgb
  farMountain: Rgb
  midMountain: Rgb
  pineFar: Rgb
  pineNear: Rgb
  shoreDark: Rgb
  shoreLight: Rgb
  cabinWall: Rgb
  cabinRoof: Rgb
  cabinWindow: Rgb
  waterDeep: Rgb
  waterShallow: Rgb
  shimmer: Rgb
  weedDark: Rgb
  weedLight: Rgb
  starColor: Rgb | null
  firefly: Rgb
}

/** 4×4 Bayer 有序抖动矩阵（16-bit 像素天空平滑过渡的灵魂）。 */
const BAYER_4X4 = [
  [0, 8, 2, 10],
  [12, 4, 14, 6],
  [3, 11, 1, 9],
  [15, 7, 13, 5],
]

export const SCENE_PALETTES: Record<TimeOfDay, ScenePalette> = {
  sunset: {
    key: 'sunset',
    label: '日暮晚霞',
    icon: '🌅',
    sky: [
      [27, 31, 59],   // 暮蓝天顶
      [62, 52, 92],   // 靛紫过渡
      [134, 72, 102], // 暮玫红
      [212, 116, 94], // 暖橘霞
      [246, 186, 118],// 地平金光
    ],
    sunCore: [255, 241, 194],
    sunHalo: [252, 173, 108],
    cloudLight: [255, 214, 158],
    cloudMid: [198, 108, 106],
    cloudDark: [94, 58, 88],
    farMountain: [72, 58, 94],
    midMountain: [47, 45, 74],
    pineFar: [33, 39, 58],
    pineNear: [20, 29, 41],
    shoreDark: [18, 25, 34],
    shoreLight: [40, 54, 52],
    cabinWall: [58, 41, 44],
    cabinRoof: [36, 28, 38],
    cabinWindow: [255, 215, 116],
    waterShallow: [48, 52, 74],
    waterDeep: [13, 21, 33],
    shimmer: [255, 224, 152],
    weedDark: [14, 34, 38],
    weedLight: [28, 62, 58],
    starColor: [255, 238, 206],
    firefly: [255, 222, 128],
  },
  dawn: {
    key: 'dawn',
    label: '晨雾微光',
    icon: '🌤️',
    sky: [
      [42, 76, 104],
      [74, 118, 138],
      [128, 166, 174],
      [196, 208, 198],
      [244, 224, 186],
    ],
    sunCore: [255, 250, 224],
    sunHalo: [248, 226, 174],
    cloudLight: [252, 246, 232],
    cloudMid: [186, 206, 210],
    cloudDark: [112, 142, 156],
    farMountain: [88, 122, 138],
    midMountain: [56, 88, 104],
    pineFar: [38, 66, 76],
    pineNear: [24, 48, 54],
    shoreDark: [22, 40, 42],
    shoreLight: [48, 82, 68],
    cabinWall: [78, 62, 56],
    cabinRoof: [44, 48, 56],
    cabinWindow: [255, 226, 146],
    waterShallow: [54, 92, 106],
    waterDeep: [16, 36, 46],
    shimmer: [252, 244, 214],
    weedDark: [18, 48, 48],
    weedLight: [36, 84, 72],
    starColor: null,
    firefly: [232, 248, 204],
  },
  night: {
    key: 'night',
    label: '月夜星河',
    icon: '🌙',
    sky: [
      [10, 16, 32],
      [16, 28, 52],
      [24, 44, 74],
      [34, 62, 92],
      [52, 86, 112],
    ],
    sunCore: [238, 246, 255],
    sunHalo: [148, 196, 232],
    cloudLight: [96, 132, 162],
    cloudMid: [46, 68, 96],
    cloudDark: [22, 34, 56],
    farMountain: [26, 44, 68],
    midMountain: [18, 32, 50],
    pineFar: [14, 26, 38],
    pineNear: [9, 18, 28],
    shoreDark: [8, 15, 22],
    shoreLight: [22, 40, 44],
    cabinWall: [34, 30, 38],
    cabinRoof: [18, 22, 32],
    cabinWindow: [255, 198, 96],
    waterShallow: [22, 44, 64],
    waterDeep: [7, 15, 24],
    shimmer: [204, 232, 252],
    weedDark: [10, 26, 32],
    weedLight: [20, 48, 52],
    starColor: [226, 240, 255],
    firefly: [253, 224, 112],
  },
}

const FISH_PIXEL_COLORS: Record<FishRarity, { main: string; belly: string; fin: string; glow: string }> = {
  common: { main: '#8da4b5', belly: '#c9d7e0', fin: '#617a8c', glow: 'rgba(148,163,184,0.22)' },
  rare: { main: '#38bdf8', belly: '#bae6fd', fin: '#0284c7', glow: 'rgba(56,189,248,0.34)' },
  epic: { main: '#c084fc', belly: '#f3e8ff', fin: '#9333ea', glow: 'rgba(192,132,252,0.42)' },
  legendary: { main: '#f59e0b', belly: '#fef3c7', fin: '#fbbf24', glow: 'rgba(251,191,36,0.58)' },
}

export function hashUnit(str: string, salt = 0): number {
  let h = 2166136261 ^ salt
  for (let i = 0; i < str.length; i += 1) {
    h ^= str.charCodeAt(i)
    h = Math.imul(h, 16777619)
  }
  return ((h >>> 0) % 1000) / 1000
}

function rgbStr(c: Rgb, alpha = 1): string {
  return alpha >= 1 ? `rgb(${c[0]},${c[1]},${c[2]})` : `rgba(${c[0]},${c[1]},${c[2]},${alpha})`
}

function px(ctx: CanvasRenderingContext2D, x: number, y: number, w: number, h: number, color: string) {
  ctx.fillStyle = color
  ctx.fillRect(Math.round(x), Math.round(y), Math.round(w), Math.round(h))
}

/** 渲染 Bayer 4×4 有序抖动 16-bit 天空到 ImageData 上半区。 */
function paintDitheredSky(data: Uint8ClampedArray, pal: ScenePalette) {
  const bands = pal.sky
  const segCount = bands.length - 1
  for (let y = 0; y < HORIZON_Y; y += 1) {
    const u = (y / (HORIZON_Y - 1)) * segCount
    const idx = Math.min(segCount - 1, Math.floor(u))
    const frac = u - idx
    const c1 = bands[idx]
    const c2 = bands[idx + 1]
    const bayerRow = BAYER_4X4[y & 3]
    for (let x = 0; x < PIXEL_W; x += 1) {
      const threshold = (bayerRow[x & 3] + 0.5) / 16
      const c = frac > threshold ? c2 : c1
      const off = (y * PIXEL_W + x) * 4
      data[off] = c[0]
      data[off + 1] = c[1]
      data[off + 2] = c[2]
      data[off + 3] = 255
    }
  }
}

/** 将上半区场景实时镜像到下半区水面，并逐行施加正弦波纹折射与水深着色。 */
function paintMirroredWater(data: Uint8ClampedArray, pal: ScenePalette, t: number, sunX: number) {
  const waterH = PIXEL_H - HORIZON_Y
  for (let wy = HORIZON_Y; wy < PIXEL_H; wy += 1) {
    const dy = wy - HORIZON_Y
    const depth = dy / Math.max(1, waterH - 1) // 0 浅水 -> 1 深水
    const srcY = Math.max(0, Math.min(HORIZON_Y - 1, HORIZON_Y - 1 - Math.floor(dy * 0.9)))
    const waveOffset = Math.round(
      Math.sin(dy * 0.36 - t * 2.4 + Math.sin(dy * 0.14 + t * 0.7) * 1.8) * (0.7 + depth * 2.8),
    )

    // 随深度从浅水镜面过渡到深水幽暗
    const tintMix = 0.32 + depth * 0.52
    const wr = pal.waterShallow[0] * (1 - depth) + pal.waterDeep[0] * depth
    const wg = pal.waterShallow[1] * (1 - depth) + pal.waterDeep[1] * depth
    const wb = pal.waterShallow[2] * (1 - depth) + pal.waterDeep[2] * depth

    for (let x = 0; x < PIXEL_W; x += 1) {
      const sx = Math.max(0, Math.min(PIXEL_W - 1, x + waveOffset))
      const srcOff = (srcY * PIXEL_W + sx) * 4
      const dstOff = (wy * PIXEL_W + x) * 4

      let r = data[srcOff] * (1 - tintMix) + wr * tintMix
      let g = data[srcOff + 1] * (1 - tintMix) + wg * tintMix
      let b = data[srcOff + 2] * (1 - tintMix) + wb * tintMix

      // 天光碎金波纹列（在太阳/月亮正下方随水波闪烁）
      const distSun = Math.abs(x - sunX)
      const shimmerWidth = 10 + depth * 26
      if (distSun < shimmerWidth && dy < waterH * 0.76) {
        const spark = Math.sin(x * 0.45 + dy * 0.9 - t * 4.2) * Math.cos(dy * 0.55 + t * 2.1)
        const falloff = 1 - distSun / shimmerWidth
        if (spark > 0.48 - falloff * 0.25 && (wy & 1) === 0) {
          const sMix = 0.55 * falloff * (1 - depth * 0.5)
          r = r * (1 - sMix) + pal.shimmer[0] * sMix
          g = g * (1 - sMix) + pal.shimmer[1] * sMix
          b = b * (1 - sMix) + pal.shimmer[2] * sMix
        }
      }

      data[dstOff] = Math.round(r)
      data[dstOff + 1] = Math.round(g)
      data[dstOff + 2] = Math.round(b)
      data[dstOff + 3] = 255
    }
  }
}

/** 绘制像素风针叶松树。 */
function drawPineTree(ctx: CanvasRenderingContext2D, cx: number, baseY: number, height: number, color: string) {
  ctx.fillStyle = color
  const tiers = Math.max(3, Math.round(height / 4))
  for (let i = 0; i < tiers; i += 1) {
    const ty = baseY - height + Math.floor((i / tiers) * height)
    const halfW = Math.max(1, Math.floor(1 + (i / tiers) * (height * 0.34)))
    ctx.fillRect(Math.round(cx - halfW), Math.round(ty), halfW * 2 + 1, 3)
  }
  // 树顶尖
  ctx.fillRect(Math.round(cx), Math.round(baseY - height - 2), 1, 3)
}

/** 绘制像素蓬松云朵（底边受晚霞/天光染亮）。 */
function drawPixelCloud(ctx: CanvasRenderingContext2D, x: number, y: number, w: number, pal: ScenePalette) {
  const rx = Math.round(x)
  const ry = Math.round(y)
  const rw = Math.round(w)
  px(ctx, rx + 4, ry - 4, rw - 8, 5, rgbStr(pal.cloudDark))
  px(ctx, rx + 2, ry - 2, rw - 4, 5, rgbStr(pal.cloudMid))
  px(ctx, rx, ry, rw, 3, rgbStr(pal.cloudMid))
  px(ctx, rx + Math.floor(rw * 0.2), ry - 6, Math.floor(rw * 0.42), 4, rgbStr(pal.cloudMid))
  // 暖色受光底边
  px(ctx, rx + 2, ry + 2, rw - 4, 2, rgbStr(pal.cloudLight))
  px(ctx, rx + Math.floor(rw * 0.15), ry + 1, Math.floor(rw * 0.65), 1, rgbStr(pal.cloudLight))
}

/** 绘制远岸小木屋（透出温暖的像素窗灯）。 */
function drawFarCabin(ctx: CanvasRenderingContext2D, x: number, y: number, pal: ScenePalette, t: number) {
  px(ctx, x, y - 6, 13, 6, rgbStr(pal.cabinWall))
  // 斜屋顶
  px(ctx, x - 2, y - 8, 17, 2, rgbStr(pal.cabinRoof))
  px(ctx, x, y - 10, 13, 2, rgbStr(pal.cabinRoof))
  px(ctx, x + 3, y - 11, 7, 1, rgbStr(pal.cabinRoof))
  // 烟囱与微烟
  px(ctx, x + 9, y - 13, 2, 3, rgbStr(pal.cabinRoof))
  const smokeX = x + 10 + Math.round(Math.sin(t * 1.6))
  px(ctx, smokeX, y - 16 - (Math.floor(t * 2) % 3), 2, 1, 'rgba(226,232,240,0.28)')
  // 温暖窗灯
  px(ctx, x + 3, y - 4, 3, 2, rgbStr(pal.cabinWindow))
  px(ctx, x + 8, y - 4, 2, 2, rgbStr(pal.cabinWindow))
  // 小码头
  px(ctx, x - 5, y - 1, 20, 1, rgbStr(pal.shoreDark))
}

/** 绘制像素木船 + 垂钓者 + 船头摇尾巴小狗伙伴（Cast n Chill 标志画面！）。 */
function drawCozyBoatAndAngler(
  ctx: CanvasRenderingContext2D,
  bx: number,
  by: number,
  t: number,
  isBusy: boolean,
  hasBite: boolean,
  needsSetup: boolean,
): { rodTipX: number; rodTipY: number; centerX: number; centerY: number } {
  const bob = Math.round(Math.sin(t * 1.9) * 1.1)
  const x = Math.round(bx)
  const y = Math.round(by + bob)

  // 船底水中倒影
  px(ctx, x + 2, y + 8, 34, 2, 'rgba(5, 11, 18, 0.5)')
  px(ctx, x + 5, y + 10, 28, 2, 'rgba(5, 11, 18, 0.3)')
  // 船边细水纹
  const ripOff = Math.floor(t * 3) % 4
  px(ctx, x - 2 - ripOff, y + 7, 4, 1, 'rgba(226, 240, 255, 0.3)')
  px(ctx, x + 36 + ripOff, y + 7, 4, 1, 'rgba(226, 240, 255, 0.3)')

  // 木船船体（暖胡桃木渐变像素层次）
  px(ctx, x + 1, y + 1, 36, 2, '#9a6845') // 船舷高光
  px(ctx, x + 2, y + 3, 34, 2, '#784c31') // 中板
  px(ctx, x + 4, y + 5, 30, 2, '#543320') // 船腹暗部
  px(ctx, x + 7, y + 7, 24, 1, '#361f14') // 吃水线
  // 船首船尾翘起
  px(ctx, x, y, 2, 2, '#b07b54')
  px(ctx, x + 36, y, 3, 2, '#b07b54')
  // 船内横座板
  px(ctx, x + 10, y + 1, 5, 1, '#c49268')
  px(ctx, x + 24, y + 1, 5, 1, '#c49268')

  // 船尾微亮小提灯
  px(ctx, x + 3, y - 3, 1, 4, '#475569')
  px(ctx, x + 2, y - 5, 3, 2, '#fbbf24')
  px(ctx, x + 1, y - 6, 5, 4, 'rgba(251, 191, 36, 0.24)')

  // 垂钓者（针织毛线帽 + 暖色外套）
  const fx = x + 12
  const fy = y - 10
  // 身体外套
  const coat = needsSetup ? '#64748b' : '#2f857b'
  const coatDark = needsSetup ? '#475569' : '#1f5d56'
  px(ctx, fx, fy + 4, 6, 7, coat)
  px(ctx, fx, fy + 4, 2, 7, coatDark)
  // 手臂（持竿）
  px(ctx, fx + 5, fy + 5, 4, 2, '#e2b891')
  // 头部
  px(ctx, fx + 1, fy, 5, 4, '#f1c7a1')
  px(ctx, fx + 5, fy + 1, 1, 1, '#1e293b') // 眼
  // 暖橙渔夫帽/毛线帽
  px(ctx, fx, fy - 2, 6, 2, '#d97706')
  px(ctx, fx + 1, fy - 3, 4, 1, '#f59e0b')

  // 船头小狗伙伴（金毛/柯基剪影，咬钩时兴奋蹦跳摇尾！）
  const dogJump = hasBite && Math.floor(t * 6) % 2 === 0 ? -1 : 0
  const dx = x + 26
  const dy = y - 5 + dogJump
  const tailWag = Math.floor(t * (hasBite ? 9 : 4)) % 2
  px(ctx, dx + 1, dy + 2, 6, 4, '#d99a52') // 身体
  px(ctx, dx + 2, dy + 3, 4, 2, '#f0be7a') // 亮背
  px(ctx, dx + 5, dy - 1, 4, 4, '#e5aa62') // 头
  px(ctx, dx + 5, dy - 2, 2, 2, '#b47434') // 耳朵
  px(ctx, dx + 8, dy, 1, 1, '#1f2937')     // 鼻尖
  px(ctx, dx + 2, dy + 5, 1, 2, '#b47434') // 后腿
  px(ctx, dx + 6, dy + 5, 1, 2, '#b47434') // 前腿
  px(ctx, dx - 1, dy + 1 + tailWag, 2, 1, '#e5aa62') // 摇动的尾巴

  // 像素竹制钓竿
  const rodSway = isBusy ? Math.round(Math.sin(t * 5) * 2) : Math.round(Math.sin(t * 1.4))
  const rodStartX = fx + 8
  const rodStartY = fy + 5
  const rodTipX = rodStartX + 26
  const rodTipY = rodStartY - 15 + rodSway
  const steps = 22
  for (let i = 0; i <= steps; i += 1) {
    const p = i / steps
    const rx = Math.round(rodStartX + (rodTipX - rodStartX) * p)
    const ry = Math.round(rodStartY + (rodTipY - rodStartY) * Math.pow(p, 0.85))
    px(ctx, rx, ry, 1, 1, i < 6 ? '#92400e' : '#e7d5b4')
  }

  return { rodTipX, rodTipY, centerX: x + 19, centerY: y - 2 }
}

/** 绘制 16-bit 像素鱼（含两帧尾鳍摆动、背鳍、腹亮面、鱼王星芒）。 */
function drawPixelFish(
  ctx: CanvasRenderingContext2D,
  cx: number,
  cy: number,
  facingLeft: boolean,
  rarity: FishRarity,
  big: boolean,
  t: number,
  phase: number,
  alpha = 0.9,
) {
  const pal = FISH_PIXEL_COLORS[rarity]
  const tailShift = Math.floor(t * 5 + phase) % 2 === 0 ? 0 : 1
  const dir = facingLeft ? -1 : 1
  const x = Math.round(cx)
  const y = Math.round(cy)

  ctx.save()
  ctx.globalAlpha = alpha

  // 柔和像素水下光晕
  ctx.fillStyle = pal.glow
  ctx.fillRect(x - (big ? 11 : 7), y - (big ? 5 : 4), big ? 22 : 14, big ? 10 : 8)

  if (big) {
    // 大鱼 / 鱼王（16×7 像素）
    px(ctx, x - 5, y - 2, 10, 4, pal.main)
    px(ctx, x - 3, y - 3, 6, 1, pal.fin) // 背鳍
    px(ctx, x - 4, y + 1, 8, 2, pal.belly) // 腹高光
    px(ctx, x + dir * 5, y - 1, 2, 2, pal.main) // 嘴
    px(ctx, x + dir * 3, y - 1, 1, 1, '#0f172a') // 眼
    // 摆动尾鳍
    px(ctx, x - dir * 6, y - 1, 2, 2, pal.fin)
    px(ctx, x - dir * 8, y - 3 + tailShift, 2, 2, pal.fin)
    px(ctx, x - dir * 8, y + 1 + tailShift, 2, 2, pal.fin)
    // 鱼王金色星芒
    if (rarity === 'legendary' && Math.floor(t * 4 + phase) % 2 === 0) {
      px(ctx, x, y - 6, 1, 3, '#fef08a')
      px(ctx, x - 1, y - 5, 3, 1, '#fef08a')
    }
  } else {
    // 常规像素鱼（10×5 像素）
    px(ctx, x - 3, y - 1, 6, 3, pal.main)
    px(ctx, x - 2, y - 2, 4, 1, pal.fin)
    px(ctx, x - 2, y + 1, 4, 1, pal.belly)
    px(ctx, x + dir * 3, y, 1, 1, pal.main)
    px(ctx, x + dir * 2, y - 1, 1, 1, '#0f172a')
    px(ctx, x - dir * 4, y - 2 + tailShift, 1, 2, pal.fin)
    px(ctx, x - dir * 4, y + tailShift, 1, 2, pal.fin)
  }

  ctx.restore()
}

export type PixelFishSpriteInput = {
  id: string
  path: string
  title: string
  rarity: FishRarity
  weight: number
  state: 'hooked' | 'diving' | 'kept'
  slotIndex: number | null
}

export type RenderedHitBox = {
  path: string
  /** 归一化坐标 [0..1]，供外层 Canvas 映射到真实点击坐标与清晰文字标签 */
  nx: number
  ny: number
  nr: number
  slotIndex: number | null
  title: string
  rarity: FishRarity
  weight: number
  state: 'hooked' | 'diving' | 'kept'
}

/** 渲染完整一帧 480×136 的 Cast n Chill 16-bit 像素场景，并返回各鱼与钓手的归一化命中点。 */
export function renderCastAndChillFrame(
  offCtx: CanvasRenderingContext2D,
  params: {
    timeOfDay: TimeOfDay
    t: number
    hooked: PixelFishSpriteInput[]
    kept: PixelFishSpriteInput[]
    selectedPath: string | null
    isBusy: boolean
    needsSetup: boolean
  },
): { hits: RenderedHitBox[]; anglerN: { nx: number; ny: number } } {
  const pal = SCENE_PALETTES[params.timeOfDay]
  const t = params.t

  // 1. 生成 Bayer 抖动天空到像素缓冲区
  const img = offCtx.createImageData(PIXEL_W, PIXEL_H)
  paintDitheredSky(img.data, pal)
  offCtx.putImageData(img, 0, 0)

  // 2. 星星（晚霞/月夜天顶稀疏微星）
  if (pal.starColor) {
    const count = params.timeOfDay === 'night' ? 32 : 10
    for (let i = 0; i < count; i += 1) {
      const sx = Math.floor(hashUnit(`st-${i}`, 1) * PIXEL_W)
      const sy = Math.floor(hashUnit(`st-${i}`, 2) * 32)
      const twinkle = Math.sin(t * 2.2 + i * 1.7) > -0.2
      if (twinkle) {
        px(offCtx, sx, sy, 1, 1, rgbStr(pal.starColor, params.timeOfDay === 'night' ? 0.85 : 0.45))
      }
    }
  }

  // 3. 低垂太阳 / 弯月（放在画面黄金分割点偏右，避开顶部两侧文字胶囊）
  const sunX = 308
  const sunY = params.timeOfDay === 'night' ? 24 : 44
  const haloR = params.timeOfDay === 'night' ? 14 : 22
  offCtx.fillStyle = rgbStr(pal.sunHalo, 0.22)
  offCtx.beginPath()
  offCtx.arc(sunX, sunY, haloR, 0, Math.PI * 2)
  offCtx.fill()
  offCtx.fillStyle = rgbStr(pal.sunHalo, 0.36)
  offCtx.beginPath()
  offCtx.arc(sunX, sunY, Math.floor(haloR * 0.65), 0, Math.PI * 2)
  offCtx.fill()
  offCtx.fillStyle = rgbStr(pal.sunCore)
  offCtx.beginPath()
  offCtx.arc(sunX, sunY, params.timeOfDay === 'night' ? 6 : 8, 0, Math.PI * 2)
  offCtx.fill()
  if (params.timeOfDay === 'night') {
    // 雕出弯月缺口
    offCtx.fillStyle = rgbStr(pal.sky[1])
    offCtx.beginPath()
    offCtx.arc(sunX + 3, sunY - 2, 5, 0, Math.PI * 2)
    offCtx.fill()
  }

  // 4. 缓慢飘动的暖边像素云朵
  const clouds = [
    { baseX: 48, y: 20, w: 46, speed: 1.4 },
    { baseX: 185, y: 16, w: 58, speed: 1.1 },
    { baseX: 356, y: 24, w: 42, speed: 1.6 },
    { baseX: 430, y: 15, w: 36, speed: 0.9 },
  ]
  for (const c of clouds) {
    const cx = ((c.baseX + t * c.speed) % (PIXEL_W + 80)) - 40
    drawPixelCloud(offCtx, cx, c.y, c.w, pal)
  }

  // 5. 远空小飞鸟（2帧扑翅）
  for (let b = 0; b < 3; b += 1) {
    const bx = Math.floor(((110 + b * 14 + t * 7.5) % (PIXEL_W + 40)) - 20)
    const by = 22 + b * 3 + Math.round(Math.sin(t * 2 + b))
    const flap = Math.floor(t * 5 + b) % 2
    px(offCtx, bx, by, 1, 1, rgbStr(pal.farMountain))
    px(offCtx, bx - 1, by - flap, 1, 1, rgbStr(pal.farMountain))
    px(offCtx, bx + 1, by - flap, 1, 1, rgbStr(pal.farMountain))
  }

  // 6. 远山轮廓 + 中景山脉
  offCtx.fillStyle = rgbStr(pal.farMountain)
  for (let x = 0; x < PIXEL_W; x += 2) {
    const hFar =
      14 +
      Math.sin(x * 0.017 + 0.5) * 9 +
      Math.sin(x * 0.041 + 2.1) * 5 +
      Math.cos(x * 0.008) * 6
    offCtx.fillRect(x, Math.round(HORIZON_Y - hFar), 2, Math.round(hFar))
  }

  offCtx.fillStyle = rgbStr(pal.midMountain)
  for (let x = 0; x < PIXEL_W; x += 2) {
    const hMid = 8 + Math.sin(x * 0.025 + 3.2) * 5 + Math.cos(x * 0.052) * 3
    offCtx.fillRect(x, Math.round(HORIZON_Y - hMid), 2, Math.round(hMid))
  }

  // 7. 远岸针叶松林带 + 暖灯小木屋
  for (let x = 2; x < PIXEL_W; x += 7) {
    if (x > 255 && x < 355) continue // 留出开阔湖湾看太阳/月亮倒影
    const hTree = 9 + Math.floor(hashUnit(`pf-${x}`, 3) * 10)
    drawPineTree(offCtx, x, HORIZON_Y, hTree, rgbStr(pal.pineFar))
  }
  drawFarCabin(offCtx, 382, HORIZON_Y, pal, t)
  for (let x = 0; x < 74; x += 9) {
    const hNear = 15 + Math.floor(hashUnit(`pn-${x}`, 7) * 12)
    drawPineTree(offCtx, x, HORIZON_Y, hNear, rgbStr(pal.pineNear))
  }
  for (let x = 412; x < PIXEL_W; x += 8) {
    const hNear = 12 + Math.floor(hashUnit(`pnr-${x}`, 9) * 12)
    drawPineTree(offCtx, x, HORIZON_Y, hNear, rgbStr(pal.pineNear))
  }

  // 8. 左侧近岸礁石与摇曳芦苇
  px(offCtx, 0, HORIZON_Y - 4, 48, 4, rgbStr(pal.shoreDark))
  px(offCtx, 0, HORIZON_Y - 6, 26, 2, rgbStr(pal.shoreLight))
  for (let i = 0; i < 8; i += 1) {
    const rx = 6 + i * 5
    const sway = Math.round(Math.sin(t * 2 + i * 0.8))
    const rh = 7 + (i % 3) * 3
    px(offCtx, rx, HORIZON_Y - rh, 1, rh, rgbStr(pal.shoreLight))
    px(offCtx, rx + sway, HORIZON_Y - rh - 2, 1, 3, '#6b4423') // 芦苇香蒲穗
  }

  // === 核心魔法：把上半区全部风景实时镜像折射进下半区水面！ ===
  const composed = offCtx.getImageData(0, 0, PIXEL_W, PIXEL_H)
  paintMirroredWater(composed.data, pal, t, sunX)
  offCtx.putImageData(composed, 0, 0)

  // 地平线极细水岸高光边
  px(offCtx, 0, HORIZON_Y, PIXEL_W, 1, rgbStr(pal.shimmer, 0.25))

  // 9. 水底摇曳像素水草与鹅卵石（增加水下层次感）
  for (let i = 0; i < 18; i += 1) {
    const wx = 20 + i * 26 + Math.floor(hashUnit(`wd-${i}`, 2) * 10)
    const wh = 6 + (i % 4) * 3
    const sway = Math.round(Math.sin(t * 1.6 + i) * 1.4)
    for (let s = 0; s < wh; s += 1) {
      const ox = Math.round((s / wh) * sway)
      px(offCtx, wx + ox, PIXEL_H - 1 - s, 2, 1, rgbStr(s > wh / 2 ? pal.weedLight : pal.weedDark, 0.72))
    }
  }

  // 10. 左侧木船 + 钓手 + 船头小狗
  const boat = drawCozyBoatAndAngler(
    offCtx,
    58,
    HORIZON_Y + 6,
    t,
    params.isBusy,
    params.hooked.length > 0,
    params.needsSetup,
  )

  const hits: RenderedHitBox[] = []

  // 11. 水下自由巡游的「鱼篓资产」像素鱼（在深水区悠然游动）
  params.kept.slice(0, 8).forEach((f, idx) => {
    const u1 = hashUnit(f.id, 19 + idx)
    const u2 = hashUnit(f.id, 43 + idx)
    const speed = 5 + u1 * 7
    const span = 300
    const raw = (u1 * span + t * speed) % (span * 2)
    const facingLeft = raw > span
    const fx = 148 + (facingLeft ? span * 2 - raw : raw)
    const fy = HORIZON_Y + 26 + u2 * 34 + Math.sin(t * 1.5 + idx) * 2
    const big = f.weight >= 3 || f.rarity === 'epic' || f.rarity === 'legendary'
    drawPixelFish(offCtx, fx, fy, facingLeft, f.rarity, big, t, u1 * 6, 0.85)
    hits.push({
      path: f.path,
      nx: fx / PIXEL_W,
      ny: fy / PIXEL_H,
      nr: big ? 0.04 : 0.03,
      slotIndex: null,
      title: f.title,
      rarity: f.rarity,
      weight: f.weight,
      state: 'kept',
    })
  })

  // 12. 咬钩 / 深挖像素鱼与编号浮标（均匀排布在开阔水面中右区，清晰不重叠）
  const hCount = params.hooked.length
  const hookedCoords: Array<{ fish: PixelFishSpriteInput; x: number; y: number }> = []
  if (hCount > 0) {
    const leftX = 166
    const rightX = 434
    params.hooked.forEach((f, idx) => {
      const frac = hCount === 1 ? 0.45 : idx / (hCount - 1)
      const x = Math.round(leftX + frac * (rightX - leftX))
      const baseRow = f.state === 'diving' ? HORIZON_Y + 42 : HORIZON_Y + 14 + (idx % 2) * 18
      const y = baseRow + Math.round(Math.sin(t * 4.2 + idx * 1.4) * 1.4)
      hookedCoords.push({ fish: f, x, y })
    })
  }

  // 1px 像素钓线（从钓竿尖优雅垂向选中浮标或 1 号浮标）
  const lineTarget =
    hookedCoords.find((c) => c.fish.path === params.selectedPath) ??
    hookedCoords[0] ?? { x: 146, y: HORIZON_Y + 18 }
  const lineSteps = 44
  for (let i = 0; i <= lineSteps; i += 1) {
    const p = i / lineSteps
    const lx = boat.rodTipX + (lineTarget.x - boat.rodTipX) * p
    const sag = Math.sin(p * Math.PI) * 7
    const ly = boat.rodTipY + (lineTarget.y - 4 - boat.rodTipY) * p + sag
    px(offCtx, lx, ly, 1, 1, 'rgba(241, 245, 249, 0.42)')
  }

  // 若无咬钩鱼，在水面画一个安静待命的红色像素浮标
  if (hookedCoords.length === 0) {
    const ix = 146
    const iy = HORIZON_Y + 18 + Math.round(Math.sin(t * 2.2))
    px(offCtx, ix - 3, iy + 2, 7, 1, 'rgba(226, 240, 255, 0.25)')
    px(offCtx, ix, iy - 3, 1, 5, '#f8fafc')
    px(offCtx, ix - 1, iy - 2, 3, 2, params.needsSetup ? '#64748b' : '#ef4444')
  }

  for (const item of hookedCoords) {
    const { fish: f, x, y } = item
    const isSel = f.path === params.selectedPath
    const isDiving = f.state === 'diving'
    const big = f.weight >= 3 || f.rarity === 'epic' || f.rarity === 'legendary'

    // 咬钩扩散像素涟漪
    const ring = 4 + ((Math.floor(t * 10 + (f.slotIndex ?? 1) * 3)) % 11)
    const ringAlpha = Math.max(0.08, 0.62 - ring / 18)
    const ringColor = isDiving ? `rgba(56,189,248,${ringAlpha})` : `rgba(255,232,163,${ringAlpha})`
    px(offCtx, x - ring, y + 1, ring * 2 + 1, 1, ringColor)
    px(offCtx, x - Math.floor(ring * 0.7), y - 1, Math.floor(ring * 1.4), 1, ringColor)
    px(offCtx, x - Math.floor(ring * 0.7), y + 3, Math.floor(ring * 1.4), 1, ringColor)

    // 水下咬钩/深潜像素鱼影
    drawPixelFish(offCtx, x, y + (isDiving ? 6 : 9), false, f.rarity, big, t, (f.slotIndex ?? 1) * 1.3, 0.96)

    // 深潜气泡
    if (isDiving) {
      const bubY = y - ((Math.floor(t * 14) + (f.slotIndex ?? 1) * 5) % 14)
      px(offCtx, x + 2, bubY, 2, 2, 'rgba(125,211,252,0.8)')
      px(offCtx, x - 3, bubY + 5, 1, 1, 'rgba(186,230,253,0.7)')
    } else {
      // 经典红白像素浮标 + 咬钩水花
      px(offCtx, x, y - 6, 1, 7, '#f8fafc')
      px(offCtx, x - 1, y - 4, 3, 2, '#ef4444')
      px(offCtx, x - 1, y - 2, 3, 2, '#f8fafc')
      // 闪烁水花微粒
      if (Math.floor(t * 6 + (f.slotIndex ?? 1)) % 2 === 0) {
        px(offCtx, x - 3, y - 3, 1, 1, '#fef08a')
        px(offCtx, x + 3, y - 4, 1, 1, '#f8fafc')
      }
    }

    // 选中像素方框高亮
    if (isSel) {
      px(offCtx, x - 9, y - 8, 19, 1, '#fde047')
      px(offCtx, x - 9, y + 14, 19, 1, '#fde047')
      px(offCtx, x - 9, y - 8, 1, 22, '#fde047')
      px(offCtx, x + 9, y - 8, 1, 22, '#fde047')
    }

    hits.push({
      path: f.path,
      nx: x / PIXEL_W,
      ny: y / PIXEL_H,
      nr: 0.045,
      slotIndex: f.slotIndex,
      title: f.title,
      rarity: f.rarity,
      weight: f.weight,
      state: f.state,
    })
  }

  // 13. 漂浮萤火 / 湖面微光尘
  for (let i = 0; i < 10; i += 1) {
    const fx = Math.round(hashUnit(`ffx-${i}`, 1) * (PIXEL_W - 20) + 10 + Math.sin(t * 0.9 + i) * 6)
    const fy = Math.round(20 + hashUnit(`ffy-${i}`, 2) * (PIXEL_H - 36) + Math.cos(t * 0.7 + i) * 3)
    const a = 0.25 + 0.55 * (0.5 + 0.5 * Math.sin(t * 2.4 + i * 1.9))
    px(offCtx, fx, fy, 1, 1, rgbStr(pal.firefly, a))
  }

  return {
    hits,
    anglerN: { nx: boat.centerX / PIXEL_W, ny: boat.centerY / PIXEL_H },
  }
}
