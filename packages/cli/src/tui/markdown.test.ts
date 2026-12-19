import { describe, expect, it } from 'vitest'
import type { Palette } from '../io.ts'
import { TurnRenderer } from '../session.ts'
import { displayWidth, formatElapsed, renderSessionCard } from './card.ts'
import { createMarkdownState, looksLikeDiff, renderMarkdown, renderMarkdownLine, StreamingMarkdownWriter } from './markdown.ts'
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

  it('renders a box whose lines all have equal display width, even with CJK', () => {
    const card = renderSessionCard(
      { version: '0.1.6', title: '修复登录页面的问题', agentId: 'a1b2', host: 'http://127.0.0.1:3000', model: 'gpt-5', effort: 'high', engine: 'codex', workspaceId: 'ws-1', projectPath: '/Users/a97/项目/biu', width: 60 },
      { ...pal, dim: (t) => t, bold: (t) => t, cyan: (t) => t, green: (t) => t, yellow: (t) => t },
    )
    const lines = card.split('\n')
    expect(lines[0].startsWith('╭─ BIU CLI v0.1.6 ')).toBe(true)
    expect(lines.at(-1)).toMatch(/^╰─+╯$/)
    expect(new Set(lines.map((l) => displayWidth(l))).size).toBe(1)
    expect(card).toContain('local')
    expect(card).toContain('Esc interrupt')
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
