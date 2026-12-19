import type { CliWritable, Palette } from '../io.ts'

export interface MarkdownStreamState {
  inCodeBlock: boolean
  codeLang: string
}

export function createMarkdownState(): MarkdownStreamState {
  return { inCodeBlock: false, codeLang: '' }
}

const FENCE_RE = /^\s*(`{3,}|~{3,})\s*([\w+-]*)/
const HR_RE = /^\s*([-*_])(?:\s*\1){2,}\s*$/

/** Color one unified-diff line (`+` green, `-` red, `@@` cyan, file headers bold). */
export function renderDiffLine(line: string, pal: Palette): string {
  if (line.startsWith('@@')) return pal.cyan(line)
  if (line.startsWith('+++') || line.startsWith('---') || line.startsWith('diff ') || line.startsWith('index ')) return pal.bold(line)
  if (line.startsWith('+')) return pal.green(line)
  if (line.startsWith('-')) return pal.red(line)
  return line
}

/** Heuristic: does this text contain a unified diff hunk? */
export function looksLikeDiff(text: string): boolean {
  return /^@@ .*@@/m.test(text) && /^[+-][^+-]|^[+-]$/m.test(text)
}

/** Inline markdown: `code` (cyan) and **bold**. */
export function renderInline(text: string, pal: Palette): string {
  return text
    .split(/(`[^`\n]+`)/g)
    .map((part) => {
      if (part.length > 2 && part.startsWith('`') && part.endsWith('`')) return pal.cyan(part.slice(1, -1))
      return part.replace(/\*\*([^*\n]+?)\*\*/g, (_m, inner: string) => pal.bold(inner))
    })
    .join('')
}

/** Render one complete markdown line (no trailing newline), updating the code-fence state. */
export function renderMarkdownLine(line: string, pal: Palette, state: MarkdownStreamState): string {
  const fence = FENCE_RE.exec(line)
  if (state.inCodeBlock) {
    if (/^\s*(`{3,}|~{3,})\s*$/.test(line)) {
      state.inCodeBlock = false
      state.codeLang = ''
      return pal.dim('╰─')
    }
    const body = state.codeLang === 'diff' || state.codeLang === 'patch' ? renderDiffLine(line, pal) : line
    return `${pal.dim('│')} ${body}`
  }
  if (fence) {
    state.inCodeBlock = true
    state.codeLang = fence[2].toLowerCase()
    return pal.dim(`╭─${state.codeLang ? ` ${state.codeLang}` : ''}`)
  }
  const heading = /^(#{1,6})\s+(.*)$/.exec(line)
  if (heading) {
    const text = renderInline(heading[2], pal)
    return heading[1].length <= 2 ? pal.bold(pal.cyan(text)) : pal.bold(text)
  }
  if (HR_RE.test(line)) return pal.dim('─'.repeat(40))
  const quote = /^\s*>\s?(.*)$/.exec(line)
  if (quote) return `${pal.dim('│')} ${pal.dim(renderInline(quote[1], pal))}`
  const bullet = /^(\s*)[-*+]\s+(.*)$/.exec(line)
  if (bullet) return `${bullet[1]}${pal.dim('•')} ${renderInline(bullet[2], pal)}`
  return renderInline(line, pal)
}

/** Render a whole markdown document (lines joined with `\n`, trailing newline preserved). */
export function renderMarkdown(text: string, pal: Palette): string {
  const state = createMarkdownState()
  return text
    .split('\n')
    .map((line) => renderMarkdownLine(line, pal, state))
    .join('\n')
}

/** Line-buffered markdown renderer for streamed chunks; `enabled=false` passes text through untouched. */
export class StreamingMarkdownWriter {
  private readonly out: CliWritable
  private readonly pal: Palette
  private readonly enabled: boolean
  private buffer = ''
  private state = createMarkdownState()

  constructor(out: CliWritable, pal: Palette, enabled: boolean) {
    this.out = out
    this.pal = pal
    this.enabled = enabled
  }

  write(chunk: string): void {
    if (!chunk) return
    if (!this.enabled) {
      this.out.write(chunk)
      return
    }
    this.buffer += chunk
    let index = this.buffer.indexOf('\n')
    while (index >= 0) {
      const line = this.buffer.slice(0, index).replace(/\r$/, '')
      this.buffer = this.buffer.slice(index + 1)
      this.out.write(`${renderMarkdownLine(line, this.pal, this.state)}\n`)
      index = this.buffer.indexOf('\n')
    }
  }

  /** Emit the pending partial line (without a trailing newline). */
  flush(): void {
    if (!this.enabled || !this.buffer) return
    const line = this.buffer
    this.buffer = ''
    this.out.write(renderMarkdownLine(line, this.pal, this.state))
  }

  reset(): void {
    this.buffer = ''
    this.state = createMarkdownState()
  }
}
