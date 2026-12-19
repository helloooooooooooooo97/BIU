import { networkInterfaces } from 'node:os'

const reset = '\x1b[0m'
const dim = '\x1b[2m'
const bold = '\x1b[1m'
const cyan = '\x1b[36m'
const green = '\x1b[32m'

/**
 * 与官网 BrandMark / public/favicon.svg 同源的深海配色（xterm 256-color）：
 * 使用纯背景色空格（\x1b[48;5;Nm）而非 24-bit TrueColor 与半块字符：
 * 1) 兼容 macOS Terminal.app 等不支持 38;2;R;G;B 的终端（避免 ;2; / ;42m 被误解析成灰/绿）；
 * 2) 背景色填满整行行高，消除字体 line-height 导致的横条纹缝隙。
 *
 * 12 列 × 6 行严格 2:1:1（28 : 14 : 14 像素）45° 对角圆形几何：
 *   B = 25 (#005faf 皇室蓝，上 90° 扇区)
 *   C = 39 (#00afff 天青色，右 90° 扇区)
 *   N = 17 (#00005f 深海夜蓝，左下 180° 半圆)
 */
const BIU_BG_BY_TOKEN: Record<string, number> = {
  B: 25,
  C: 39,
  N: 17,
}

const BIU_ICON_GRID = [
  '...BBBBBB...',
  '.NNBBBBBBCC.',
  'NNNNNBBCCCCC',
  'NNNNNNNCCCCC',
  '.NNNNNNNNCC.',
  '...NNNNNN...',
] as const

const bg256 = (code: number) => `\x1b[48;5;${code}m`

/**
 * 使用 xterm 256-color 实心背景色块渲染官方圆形 BIU 品牌图标（12 列 × 6 行）。
 */
export function renderBiuIconLines(): string[] {
  return BIU_ICON_GRID.map((row) => {
    let out = ''
    let i = 0
    while (i < row.length) {
      const ch = row[i]!
      let j = i + 1
      while (j < row.length && row[j] === ch) j++
      const span = ' '.repeat(j - i)
      const color = BIU_BG_BY_TOKEN[ch]
      out += color !== undefined ? `${bg256(color)}${span}${reset}` : span
      i = j
    }
    return out
  })
}

const BIU_ICON_COLS = BIU_ICON_GRID[0].length
const BIU_ICON_LINES = renderBiuIconLines()

/** 官方圆形 BIU 图标（256-color 实心背景色块渲染）。 */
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
  const emptyIcon = ' '.repeat(BIU_ICON_COLS)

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
