import { describe, expect, it } from 'vitest'
import { palette, type Palette } from '../io.ts'
import { formatToolResultDetail, TurnRenderer } from '../session.ts'
import { displayWidth, formatElapsed, renderSessionCard, stripAnsi } from './card.ts'
import { createMarkdownState, looksLikeDiff, renderMarkdown, renderMarkdownLine, StreamingMarkdownWriter, wrapAnsiLine } from './markdown.ts'
import { StatusSpinner } from './spinner.ts'

const tag = (name: string) => (text: string) => `<${name}>${text}</${name}>`
const pal: Palette = {
  dim: tag('d'),
  bold: tag('b'),
  red: tag('r'),
  green: tag('g'),
  yellow: tag('y'),
  cyan: tag('c'),
  magenta: tag('m'),
}

function sink() {
  const chunks: string[] = []
  return { write: (c: string) => void chunks.push(c), text: () => chunks.join('') }
}

describe('renderMarkdownLine', () => {
  it('renders headings, bullets, quotes, rules and inline styles', () => {
    const state = createMarkdownState()
    expect(renderMarkdownLine('# Title', pal, state)).toBe('<b><c>Title</c></b>')
    expect(renderMarkdownLine('### Sub', pal, state)).toBe('<b>Sub</b>')
    expect(renderMarkdownLine('- item `x` and **y**', pal, state)).toBe('<d>•</d> item <c>x</c> and <b>y</b>')
    expect(renderMarkdownLine('> quoted', pal, state)).toBe('<d>│</d> <d>quoted</d>')
    expect(renderMarkdownLine('---', pal, state)).toBe(`<d>${'─'.repeat(40)}</d>`)
  })

  it('tracks fenced code blocks and colors diffs', () => {
    const out = renderMarkdown('```diff\n@@ -1 +1 @@\n-old\n+new\n```\nafter', pal)
    expect(out.split('\n')).toEqual([
      '<d>╭─ diff</d>',
      '<d>│</d> <c>@@ -1 +1 @@</c>',
      '<d>│</d> <r>-old</r>',
      '<d>│</d> <g>+new</g>',
      '<d>╰─</d>',
      'after',
    ])
  })

  it('does not treat list dashes in code or prose as diffs', () => {
    const state = createMarkdownState()
    renderMarkdownLine('```ts', pal, state)
    expect(renderMarkdownLine('- not a diff', pal, state)).toBe('<d>│</d> - not a diff')
  })
})

describe('StreamingMarkdownWriter', () => {
  it('passes text through untouched when disabled', () => {
    const out = sink()
    const writer = new StreamingMarkdownWriter(out, pal, false)
    writer.write('# raw `x`')
    writer.write('\n')
    expect(out.text()).toBe('# raw `x`\n')
  })

  it('buffers partial lines across chunks and flushes the remainder', () => {
    const out = sink()
    const writer = new StreamingMarkdownWriter(out, pal, true)
    writer.write('## He')
    expect(out.text()).toBe('')
    writer.write('llo\nplain `a')
    writer.write('b`')
    writer.flush()
    expect(out.text()).toBe('<b><c>Hello</c></b>\nplain <c>ab</c>')
  })
})

describe('card helpers', () => {
  it('formats elapsed times', () => {
    expect(formatElapsed(400)).toBe('0.4s')
    expect(formatElapsed(12_300)).toBe('12s')
    expect(formatElapsed(65_000)).toBe('1m 05s')
  })

  it('renders a box whose lines all have equal display width, even with CJK and agentState badges', () => {
    const plainPal = { ...pal, dim: (t: string) => t, bold: (t: string) => t, cyan: (t: string) => t, green: (t: string) => t, yellow: (t: string) => t, red: (t: string) => t }
    const card = renderSessionCard(
      { version: '0.1.6', title: '修复登录页面的问题', agentId: 'a1b2', host: 'http://127.0.0.1:3000', model: 'gpt-5', effort: 'high', engine: 'codex', workspaceId: 'ws-1', projectPath: '/Users/a97/项目/biu', width: 60 },
      plainPal,
    )
    const lines = card.split('\n')
    expect(lines[0].startsWith('╭─ BIU CLI v0.1.6 ')).toBe(true)
    expect(lines.at(-1)).toMatch(/^╰─+╯$/)
    expect(new Set(lines.map((l) => displayWidth(l))).size).toBe(1)
    expect(card).toContain('local')
    expect(card).toContain('Esc interrupt')

    for (const [state, badge] of [
      ['working', '● working'],
      ['waiting', '● waiting'],
      ['error', '● error'],
    ] as const) {
      const stateCard = renderSessionCard(
        { version: '0.1.6', title: 'Long title for state badge', agentId: 'a1b2', host: 'http://127.0.0.1:3000', agentState: state, width: 60 },
        plainPal,
      )
      expect(stateCard).toContain(badge)
      expect(new Set(stateCard.split('\n').map((l) => displayWidth(l))).size).toBe(1)
    }
  })
})

describe('StatusSpinner', () => {
  it('is silent when disabled but tracks elapsed time', () => {
    const out = sink()
    const spinner = new StatusSpinner(out, pal, false)
    spinner.start('Thinking…')
    expect(spinner.active).toBe(true)
    spinner.stop()
    expect(spinner.active).toBe(false)
    expect(out.text()).toBe('')
  })

  it('clears its line on stop when enabled', () => {
    const out = sink()
    const spinner = new StatusSpinner(out, pal, true)
    spinner.start('Working', 'detail')
    spinner.stop()
    expect(out.text()).toContain('Working')
    expect(out.text().endsWith('\r\x1b[2K')).toBe(true)
  })
})

describe('TurnRenderer (tty)', () => {
  it('collapses reasoning and previews tool diffs', () => {
    const out = sink()
    const r = new TurnRenderer(out, pal, { tty: true, maxToolLines: 2 })
    r.render({ kind: 'text', text: 'pondering\n', channel: 'reasoning' })
    r.render({ kind: 'tool_call', id: 't1', name: 'edit', args: '{}', partial: false, first: true })
    r.render({ kind: 'tool_result', id: 't1', name: 'edit', ok: true, detail: 'Edited a.ts\n@@ -1 +1 @@\n-a\n+b\n c' })
    r.render({ kind: 'turn_end', reason: 'complete' })
    const text = out.text()
    expect(text).toMatch(/✻ Thought for \d/)
    expect(text).toContain('Ctrl+O to expand')
    expect(text).not.toContain('pondering\n')
    expect(text).toContain('<c>@@ -1 +1 @@</c>')
    expect(text).toContain('<r>-a</r>')
    expect(text).toContain('… +2 more lines')
    expect(r.getLastThought()).toBe('pondering')
    expect(r.getLastToolDetail()?.name).toBe('edit')
    expect(looksLikeDiff(r.getLastToolDetail()?.detail ?? '')).toBe(true)
  })

  it('labels web-originated user messages', () => {
    const out = sink()
    const r = new TurnRenderer(out, pal)
    r.renderUser('hi', 'web')
    expect(out.text()).toContain('[Web]')
  })
})

describe('markdown tables', () => {
  const table = '| Name | Count |\n|---|---:|\n| `alpha` | 1 |\n| **be** | 22 |'

  it('renders aligned tables when they fit', () => {
    const lines = renderMarkdown(table, pal, 80).split('\n')
    expect(lines).toHaveLength(4)
    expect(lines[0]).toBe('<b>Name</b>   <d>  │  </d><b>Count</b>'.replace('Name</b>   ', 'Name</b> '))
    expect(lines[1]).toContain('┼')
    expect(lines[2]).toContain('<c>alpha</c>')
    expect(lines.join('\n')).not.toContain('|')
  })

  it('falls back to compact key-value rows on narrow widths', () => {
    const wide = '| Name | Description |\n|---|---|\n| alpha | a very long description of alpha that overflows |\n| beta | short |'
    const out = renderMarkdown(wide, pal, 30).split('\n')
    expect(out.join('\n')).not.toContain('|')
    expect(out[0]).toContain('<b>Name:</b> alpha')
    expect(out.some((l) => l.includes('Description:'))).toBe(true)
    expect(out.join('\n')).toContain('beta')
  })

  it('buffers streamed table rows until the table ends', () => {
    const out = sink()
    const writer = new StreamingMarkdownWriter(out, pal, true, 80)
    writer.write('| a | b |\n|---|---|\n')
    writer.write('| 1 | 2 |\n')
    expect(out.text()).toBe('')
    writer.write('after\n')
    expect(out.text()).toContain('┼')
    expect(out.text().endsWith('after\n')).toBe(true)
  })

  it('flushes a trailing table', () => {
    const out = sink()
    const writer = new StreamingMarkdownWriter(out, pal, true, 80)
    writer.write('| a | b |\n|---|---|\n| 1 | 2 |')
    writer.flush()
    expect(out.text()).toContain('┼')
    expect(out.text().endsWith('\n')).toBe(false)
  })

  it('leaves lone pipe lines without a separator as text', () => {
    expect(renderMarkdown('| not a table |', pal)).toBe('| not a table |')
  })
})

describe('formatToolResultDetail', () => {
  it('unpacks bash stdout/stderr JSON', () => {
    const r = formatToolResultDetail('bash', JSON.stringify({ code: 0, stdout: 'a\nb\nc\n', stderr: '' }))
    expect(r.body).toBe('a\nb\nc')
    expect(r.summary).toBe('a (+2 lines)')
    expect(r.exitCode).toBe(0)
  })

  it('reports exit codes and empty output', () => {
    expect(formatToolResultDetail('bash', '{"code":0,"stdout":"","stderr":""}').summary).toBe('(no output)')
    const failed = formatToolResultDetail('bash', '{"code":2,"stdout":"","stderr":"boom\\n"}')
    expect(failed.body).toBe('boom')
    expect(failed.summary).toBe('boom (exit 2)')
    expect(failed.exitCode).toBe(2)
  })

  it('formats error / items payloads and passes plain text through', () => {
    expect(formatToolResultDetail('x', '{"error":"nope"}').summary).toBe('nope')
    expect(formatToolResultDetail('x', '{"items":["a","b"]}')).toMatchObject({ summary: '2 items', body: 'a\nb' })
    expect(formatToolResultDetail('x', '3 records').body).toBe('3 records')
    expect(formatToolResultDetail('x', '{"foo":1}').body).toBe('{"foo":1}')
  })
})

describe('TurnRenderer claude-style chrome', () => {
  it('prints a full-width user band, assistant anchor, unpacked tool output and a done footer', () => {
    const out = sink()
    const acts: Array<string | null> = []
    const r = new TurnRenderer(out, pal, { tty: true, width: 40, onActivity: (label) => void acts.push(label) })
    r.renderUser('hello', 'web')
    r.render({ kind: 'tool_call', id: 't1', name: 'bash', args: '{}', partial: false, first: true })
    r.render({ kind: 'tool_result', id: 't1', name: 'bash', ok: true, detail: '{"code":0,"stdout":"l1\\nl2\\n","stderr":""}' })
    r.render({ kind: 'text', text: 'done\n', channel: 'text' })
    r.render({ kind: 'turn_end', reason: 'complete' })
    const text = out.text()
    expect(text).toContain('\x1b[48;5;236;38;5;252m ❯ [Web] hello')
    expect(text).toMatch(/\x1b\[48;5;236;38;5;252m ❯ \[Web\] hello {26}\x1b\[0m/)
    expect(text).toContain('l1 (+1 lines)')
    expect(text).not.toContain('\\n')
    expect(text).toContain('<b>●</b> done')
    expect(text).toMatch(/<d>\* Done in \d.*· \d\d:\d\d<\/d>/)
    expect(r.getLastToolDetail()?.detail).toBe('l1\nl2')
    expect(acts).toContain('Running bash…')
    expect(acts.at(-1)).toBeNull()
    expect(text).not.toContain('⠋')
  })

  it('shows an interrupted footer when cancelled', () => {
    const out = sink()
    const r = new TurnRenderer(out, pal, { tty: true })
    r.render({ kind: 'text', text: 'x\n', channel: 'text' })
    r.render({ kind: 'turn_end', reason: 'cancelled' })
    expect(out.text()).toMatch(/<y>\* Interrupted \(/)
  })

  it('indents all markdown paragraphs, lists and wrapped CJK lines on a 2-space editorial gutter', () => {
    const out = sink()
    const ansiPal = palette({ stdoutIsTTY: true, env: {} })
    const r = new TurnRenderer(out, ansiPal, { tty: true, renderMarkdown: true, width: 34 })
    r.render({ kind: 'text', text: '## Notion 优秀在哪里\n\n1. 一个数据结构撑起所有产品形态：这是最根本的护城河\n- 所有内容都是 `block` 对象\n', channel: 'text' })
    r.render({ kind: 'turn_end', reason: 'complete' })
    const lines = out.text().split('\n').map((l) => stripAnsi(l))
    expect(lines[0]).toBe('● Notion 优秀在哪里')
    const numIdx = lines.findIndex((l) => l.includes('1.'))
    expect(numIdx).toBeGreaterThan(0)
    expect(lines[numIdx]!.startsWith('  1. ')).toBe(true)
    expect(lines[numIdx + 1]!.startsWith('     ')).toBe(true)
    // Every rendered line stays within width - rightMargin (32 cols)
    for (const line of lines.slice(0, -2)) {
      expect(displayWidth(line)).toBeLessThanOrEqual(32)
    }
    const bulletLine = lines.find((l) => l.includes('•'))
    expect(bulletLine?.startsWith('  • ')).toBe(true)
  })

  it('wraps ANSI-colored text without leaking or losing color across lines', () => {
    const wrapped = wrapAnsiLine('\x1b[1mhello world foo bar\x1b[22m', 14, '● ', '  ')
    expect(wrapped.length).toBeGreaterThan(1)
    expect(wrapped[0]).toMatch(/^● \x1b\[1m.*\x1b\[0m$/)
    expect(wrapped[1]).toMatch(/^  \x1b\[1m/)
  })
})
