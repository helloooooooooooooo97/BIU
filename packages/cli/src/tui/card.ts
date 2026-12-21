import type { HostAgentState } from '../events.ts'
import type { Palette } from '../io.ts'

export interface SessionCardInfo {
  version: string
  title: string
  agentId: string
  host: string
  workspaceId?: string
  model?: string
  effort?: string
  engine?: string
  projectPath?: string
  agentState?: HostAgentState
  width?: number
}

const ANSI_RE = /\x1b\[[0-9;?]*[A-Za-z]/g

export function stripAnsi(text: string): string {
  return text.replace(ANSI_RE, '')
}

function charWidth(cp: number): number {
  if (cp === 0 || cp < 32 || (cp >= 0x7f && cp < 0xa0)) return 0
  // combining marks / zero-width
  if ((cp >= 0x300 && cp <= 0x36f) || (cp >= 0x200b && cp <= 0x200f) || cp === 0xfe0f || cp === 0x200d) return 0
  if (
    (cp >= 0x1100 && cp <= 0x115f) ||
    (cp >= 0x2e80 && cp <= 0xa4cf) ||
    (cp >= 0xac00 && cp <= 0xd7a3) ||
    (cp >= 0xf900 && cp <= 0xfaff) ||
    (cp >= 0xfe30 && cp <= 0xfe6f) ||
    (cp >= 0xff00 && cp <= 0xff60) ||
    (cp >= 0xffe0 && cp <= 0xffe6) ||
    (cp >= 0x1f300 && cp <= 0x1f64f) ||
    (cp >= 0x1f900 && cp <= 0x1f9ff) ||
    (cp >= 0x20000 && cp <= 0x3fffd)
  ) {
    return 2
  }
  return 1
}

/** Terminal display width of `text` (ANSI stripped; CJK / fullwidth / emoji count as 2 columns). */
export function displayWidth(text: string): number {
  let width = 0
  for (const ch of stripAnsi(text)) width += charWidth(ch.codePointAt(0) ?? 0)
  return width
}

/** Clip plain text to at most `max` display columns, appending `…` when clipped. */
export function clipWidth(text: string, max: number): string {
  if (max <= 0) return ''
  if (displayWidth(text) <= max) return text
  let out = ''
  let width = 0
  for (const ch of text) {
    const w = charWidth(ch.codePointAt(0) ?? 0)
    if (width + w > max - 1) break
    out += ch
    width += w
  }
  return `${out}…`
}

export function formatElapsed(ms: number): string {
  const safe = Number.isFinite(ms) && ms > 0 ? ms : 0
  if (safe < 10_000) return `${(Math.floor(safe / 100) / 10).toFixed(1)}s`
  const total = Math.floor(safe / 1000)
  if (total < 60) return `${total}s`
  const minutes = Math.floor(total / 60)
  const seconds = total % 60
  if (minutes < 60) return `${minutes}m ${String(seconds).padStart(2, '0')}s`
  return `${Math.floor(minutes / 60)}h ${String(minutes % 60).padStart(2, '0')}m`
}

export function isLocalHost(host: string): boolean {
  const value = host.toLowerCase().replace(/^[a-z]+:\/\//, '')
  return /^(localhost|127\.[\d.]+|0\.0\.0\.0|\[?::1\]?|[^:/]*\.local)(:\d+)?(\/|$)/.test(value)
}

const HINT = 'Esc interrupt · Ctrl+O expand · /switch · /model · /help'

function stateBadge(state: HostAgentState | undefined, pal: Palette): { text: string; width: number } {
  switch (state) {
    case 'working': {
      const text = ` ${pal.yellow('● working')}`
      return { text, width: displayWidth(text) }
    }
    case 'waiting': {
      const text = ` ${pal.cyan('● waiting')}`
      return { text, width: displayWidth(text) }
    }
    case 'error': {
      const text = ` ${pal.red('● error')}`
      return { text, width: displayWidth(text) }
    }
    default:
      return { text: '', width: 0 }
  }
}

/** Render the session banner as a rounded box (no trailing newline). */
export function renderSessionCard(info: SessionCardInfo, pal: Palette): string {
  const width = Math.max(28, Math.floor(info.width ?? 72))
  const inner = width - 2
  const contentWidth = inner - 2
  const labelWidth = 10

  const row = (label: string, value: string, color?: (t: string) => string): string => {
    const plain = clipWidth(value, contentWidth - labelWidth)
    const shown = color ? color(plain) : plain
    return `${pal.dim(label.padEnd(labelWidth))}${shown}`
  }
  const box = (content: string): string => {
    const pad = Math.max(0, contentWidth - displayWidth(content))
    return `${pal.dim('│')} ${content}${' '.repeat(pad)} ${pal.dim('│')}`
  }

  const titleText = ` BIU CLI v${info.version} `
  const topFill = Math.max(0, inner - 1 - displayWidth(titleText))
  const top = pal.dim('╭─') + pal.bold(pal.cyan(titleText)) + pal.dim(`${'─'.repeat(topFill)}╮`)

  const local = isLocalHost(info.host)
  const hostTag = local ? pal.green('● local') : pal.cyan('● cloud')
  const hostPlain = clipWidth(info.host, Math.max(4, contentWidth - labelWidth - 9))

  const badge = stateBadge(info.agentState, pal)
  const agentTitle = clipWidth(info.title || 'BIU CLI', Math.max(8, contentWidth - labelWidth - displayWidth(info.agentId) - 4 - badge.width))
  const lines: string[] = []
  lines.push(
    box(
      `${pal.dim('Agent'.padEnd(labelWidth))}${pal.bold(agentTitle)} ${pal.dim(`(${info.agentId})`)}${badge.text}`,
    ),
  )
  const modelParts = [info.model, info.effort].filter((p): p is string => Boolean(p))
  const modelText = modelParts.join(' · ')
  if (modelText || info.engine) {
    const engine = info.engine ? `${modelText ? '  ' : ''}[${info.engine}]` : ''
    lines.push(box(row('Model', `${modelText}${engine}`)))
  }
  lines.push(box(`${pal.dim('Host'.padEnd(labelWidth))}${hostTag} ${hostPlain}`))
  if (info.workspaceId) lines.push(box(row('Workspace', info.workspaceId)))
  if (info.projectPath) lines.push(box(row('Project', info.projectPath)))
  lines.push(box(''))
  lines.push(box(pal.dim(clipWidth(HINT, contentWidth))))
  const bottom = pal.dim(`╰${'─'.repeat(inner)}╯`)
  return [top, ...lines, bottom].join('\n')
}
