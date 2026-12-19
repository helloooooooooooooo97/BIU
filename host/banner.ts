import { networkInterfaces } from 'node:os'

const reset = '\x1b[0m'
const dim = '\x1b[2m'
const bold = '\x1b[1m'
const cyan = '\x1b[36m'
const green = '\x1b[32m'

type Rgb = readonly [number, number, number]

/**
 * 与官网 BrandMark / public/favicon.svg / BiuOfficialAvatar 同源的深海配色：
 * 白色圆形底板 + 居中 45° 对角 2:1:1（皇室蓝 #1e3a8a / 天青 #0ea5e9 / 深海夜蓝 #0f172a）。
 */
const BIU_PLATE_RGB: Rgb = [255, 255, 255]
const BIU_TOP_RGB: Rgb = [30, 58, 138]
const BIU_RIGHT_RGB: Rgb = [14, 165, 233]
const BIU_BOTTOM_RGB: Rgb = [15, 23, 42]

const fgRgb = ([r, g, b]: Rgb) => `\x1b[38;2;${r};${g};${b}m`
const bgRgb = ([r, g, b]: Rgb) => `\x1b[48;2;${r};${g};${b}m`

function sameRgb(a: Rgb | null, b: Rgb | null): boolean {
  return Boolean(a && b && a[0] === b[0] && a[1] === b[1] && a[2] === b[2])
}

function sampleBiuIconPixel(px: number, py: number, size: number): Rgb | null {
  const center = (size - 1) / 2
  const dx = px - center
  const dy = py - center
  const outerR = size / 2 - 0.2
  const dist = Math.hypot(dx, dy)
  if (dist > outerR) return null
  const innerR = outerR * 0.72
  if (dist > innerR) return BIU_PLATE_RGB
  // 逆时针旋转 45° 还原未旋转坐标系，匹配 SVG rotate(45) 的 2:1:1 扇区分布
  const rx = (dx + dy) * Math.SQRT1_2
  const ry = (-dx + dy) * Math.SQRT1_2
  if (ry >= 0) return BIU_BOTTOM_RGB
  return rx < 0 ? BIU_TOP_RGB : BIU_RIGHT_RGB
}

/**
 * 使用 24-bit TrueColor 半块像素（▀ / ▄ / █）渲染官方圆形 BIU 品牌图标。
 * 12×12 像素 → 12 列 × 6 行，在等宽终端中接近正圆。
 */
export function renderBiuIconLines(size = 12): string[] {
  const rows: string[] = []
  for (let y = 0; y < size; y += 2) {
    let line = ''
    for (let x = 0; x < size; x++) {
      const top = sampleBiuIconPixel(x, y, size)
      const bottom = y + 1 < size ? sampleBiuIconPixel(x, y + 1, size) : null
      if (!top && !bottom) {
        line += ' '
      } else if (top && !bottom) {
        line += `${fgRgb(top)}▀${reset}`
      } else if (!top && bottom) {
        line += `${fgRgb(bottom)}▄${reset}`
      } else if (sameRgb(top, bottom)) {
        line += `${fgRgb(top!)}█${reset}`
      } else {
        line += `${fgRgb(top!)}${bgRgb(bottom!)}▀${reset}`
      }
    }
    rows.push(line)
  }
  return rows
}

const BIU_ICON_SIZE = 12
const BIU_ICON_LINES = renderBiuIconLines(BIU_ICON_SIZE)

/** 官方圆形 BIU 图标（TrueColor 半块像素渲染）。 */
export const BIU_MARK = `\n${BIU_ICON_LINES.map((row) => `  ${row}`).join('\n')}\n`

export function hyperlink(url: string, label = url) {
  return `\x1b]8;;${url}\x1b\\${cyan}${label}${reset}\x1b]8;;\x1b\\`
}

export function lanIPv4() {
  for (const list of Object.values(networkInterfaces())) {
    for (const item of list ?? []) {
      if (String(item.family) !== 'IPv4' && String(item.family) !== '4') continue
      if (item.internal) continue
      return item.address
    }
  }
  return null
}

export type ReadyBanner = {
  ui: string
  api: string
  share?: string
  mode?: string
}

export function formatReadyBanner(urls: ReadyBanner) {
  const arrow = `${green}➜${reset}`
  const infoLines = [
    `${bold}BIU${reset}`,
    `${arrow}  ${dim}Local${reset}   ${hyperlink(urls.ui)}`,
    `${arrow}  ${dim}API${reset}     ${hyperlink(urls.api)}`,
  ]
  if (urls.share) {
    infoLines.push(`${arrow}  ${dim}Share${reset}   ${hyperlink(urls.share)}`)
  }
  if (urls.mode) {
    infoLines.push(`${arrow}  ${dim}Mode${reset}    ${urls.mode}`)
  }

  const totalRows = Math.max(BIU_ICON_LINES.length, infoLines.length)
  const infoOffset = Math.max(0, Math.ceil((totalRows - infoLines.length) / 2))
  const emptyIcon = ' '.repeat(BIU_ICON_SIZE)

  const lines = ['']
  for (let i = 0; i < totalRows; i++) {
    const iconPart = BIU_ICON_LINES[i] ?? emptyIcon
    const infoPart = infoLines[i - infoOffset]
    lines.push(infoPart ? `  ${iconPart}   ${infoPart}` : `  ${iconPart}`)
  }
  lines.push('')
  return lines.join('\n')
}

export function printReadyBanner(urls: ReadyBanner) {
  console.log(formatReadyBanner(urls))
}
