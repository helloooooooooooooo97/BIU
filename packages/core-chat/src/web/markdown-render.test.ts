import { afterEach, describe, expect, it } from 'vitest'
import {
  ensureMarkdownHighlight,
  getCachedMarkdownHtml,
  parseMarkdownLive,
  parseMarkdownSync,
  resetMarkdownRenderForTests,
  sanitizeMarkdownHtml,
  splitStreamingMarkdown,
  stabilizeStreamingMarkdown,
} from './markdown-render.ts'

afterEach(() => {
  resetMarkdownRenderForTests()
})

describe('markdown-render', () => {
  it('parses GFM sync and caches sanitized html', () => {
    const html = parseMarkdownSync('**bold** and `code`\n\n- a\n- b')
    expect(html).toContain('<strong>bold</strong>')
    expect(html).toContain('<code>code</code>')
    expect(html).toContain('<li>')
    expect(getCachedMarkdownHtml('**bold** and `code`\n\n- a\n- b')).toBe(html)
  })

  it('strips script tags via DOMPurify', () => {
    const html = parseMarkdownSync('hi<script>alert(1)</script>')
    expect(html).not.toContain('<script')
    expect(html).toContain('hi')
  })

  it('second ensure is cache hit (virtual list remount path)', () => {
    const text = 'remount **me**'
    const first = parseMarkdownSync(text)
    const second = getCachedMarkdownHtml(text)
    expect(second).toBe(first)
  })

  it('live parse does not fill the LRU and still renders GFM', () => {
    const text = 'hello **world**'
    const html = parseMarkdownLive(text)
    expect(html).toContain('<strong>world</strong>')
    expect(getCachedMarkdownHtml(text)).toBeUndefined()
  })

  it('live parse closes an odd fence', () => {
    expect(stabilizeStreamingMarkdown('```js\nconst x = 1')).toMatch(/\n```$/)
    expect(stabilizeStreamingMarkdown('```js\nconst x = 1\n```')).toBe('```js\nconst x = 1\n```')
    const html = parseMarkdownLive('```js\nconst x = 1')
    expect(html).toContain('<pre>')
    expect(html).toContain('const x = 1')
    expect(html).not.toContain('hljs')
  })

  it('splits at the last open fence so closed blocks can freeze', () => {
    const open = 'intro\n```js\nconst x = 1'
    expect(splitStreamingMarkdown(open)).toEqual({
      frozen: 'intro\n',
      live: '```js\nconst x = 1',
    })
    const closed = 'intro\n```js\nconst x = 1\n```\nmore **text**'
    expect(splitStreamingMarkdown(closed)).toEqual({
      frozen: 'intro\n```js\nconst x = 1\n```\n',
      live: 'more **text**',
    })
  })

  it('highlights a code block as soon as its fence closes', async () => {
    await ensureMarkdownHighlight()
    const closed = '```js\nconst n = 1\n```\nstill **streaming**'
    const html = parseMarkdownLive(closed)
    expect(html).toContain('hljs')
    expect(html).toContain('language-js')
    expect(html).toContain('<strong>streaming</strong>')
    expect(getCachedMarkdownHtml(closed)).toBeUndefined()
    expect(getCachedMarkdownHtml('```js\nconst n = 1\n```\n')).toBeTruthy()
  })

  it('stabilizes unclosed inline bold, inline code, and strikethrough without flashing raw delimiters', () => {
    expect(stabilizeStreamingMarkdown('这是 **重点')).toBe('这是 **重点**')
    expect(stabilizeStreamingMarkdown('这是 **')).toBe('这是 ')
    expect(stabilizeStreamingMarkdown('调用 `parseMarkdown')).toBe('调用 `parseMarkdown`')
    expect(stabilizeStreamingMarkdown('调用 `')).toBe('调用 ')
    expect(stabilizeStreamingMarkdown('旧逻辑 ~~废弃')).toBe('旧逻辑 ~~废弃~~')
    expect(stabilizeStreamingMarkdown('**已闭合** 正常')).toBe('**已闭合** 正常')
    expect(parseMarkdownLive('这是 **重点')).toContain('<strong>重点</strong>')
    expect(parseMarkdownLive('调用 `foo')).toContain('<code>foo</code>')
  })

  it('upgrades titled internal markdown links to clickable biu-ref-chip without data-needs-title', () => {
    const html = parseMarkdownSync(
      '查看 [规划书](/pages/jap8veq06fue)、[1. 规划](/agents/jcfzg4ybk5bz)、[编排](/w/ws1/skills/biu-orchestrate)、[任务](/database/tasks/record/task-01)、[通知](/notices/n123456789ab)',
    )
    expect(html).toContain(
      '<a class="biu-ref-chip" href="/pages/jap8veq06fue" data-biu-ref="/pages/jap8veq06fue" data-kind="page"><span class="biu-ref-chip-label">规划书</span></a>',
    )
    expect(html).toContain(
      '<a class="biu-ref-chip" href="/agents/jcfzg4ybk5bz" data-biu-ref="/agents/jcfzg4ybk5bz" data-kind="agent"><span class="biu-ref-chip-label">1. 规划</span></a>',
    )
    expect(html).toContain(
      '<a class="biu-ref-chip" href="/skills/biu-orchestrate" data-biu-ref="/skills/biu-orchestrate" data-kind="skill"><span class="biu-ref-chip-label">编排</span></a>',
    )
    expect(html).toContain(
      '<a class="biu-ref-chip" href="/tasks/task-01" data-biu-ref="/tasks/task-01" data-kind="task"><span class="biu-ref-chip-label">任务</span></a>',
    )
    expect(html).toContain(
      '<a class="biu-ref-chip" href="/notices/n123456789ab" data-biu-ref="/notices/n123456789ab" data-kind="notice"><span class="biu-ref-chip-label">通知</span></a>',
    )
    expect(html).not.toContain('data-needs-title')
    expect(html).not.toContain('target="_blank"')
  })

  it('upgrades bare paths and inline code refs with data-needs-title while preserving surrounding punctuation', () => {
    const html = parseMarkdownSync(
      '见 /pages/jap8veq06fue、`/agents/jcfzg4ybk5bz`、(/skills/biu-orchestrate)、See /w/default/tasks/task_42. 以及 `/notices/n123456789ab`。',
    )
    expect(html).toContain(
      '<a class="biu-ref-chip" href="/pages/jap8veq06fue" data-biu-ref="/pages/jap8veq06fue" data-kind="page" data-needs-title="1"><span class="biu-ref-chip-label">jap8veq06fue</span></a>',
    )
    expect(html).toContain(
      '<a class="biu-ref-chip" href="/agents/jcfzg4ybk5bz" data-biu-ref="/agents/jcfzg4ybk5bz" data-kind="agent" data-needs-title="1"><span class="biu-ref-chip-label">jcfzg4ybk5bz</span></a>',
    )
    expect(html).toContain(
      '(<a class="biu-ref-chip" href="/skills/biu-orchestrate" data-biu-ref="/skills/biu-orchestrate" data-kind="skill" data-needs-title="1"><span class="biu-ref-chip-label">biu-orchestrate</span></a>)',
    )
    expect(html).toContain(
      'See <a class="biu-ref-chip" href="/tasks/task_42" data-biu-ref="/tasks/task_42" data-kind="task" data-needs-title="1"><span class="biu-ref-chip-label">task_42</span></a>.',
    )
    expect(html).toContain(
      '<a class="biu-ref-chip" href="/notices/n123456789ab" data-biu-ref="/notices/n123456789ab" data-kind="notice" data-needs-title="1"><span class="biu-ref-chip-label">n123456789ab</span></a>',
    )
    // Inline code ref was upgraded to chip instead of staying <code>
    expect(html).not.toContain('<code>/agents/jcfzg4ybk5bz</code>')
  })

  it('never transforms fenced <pre> code blocks, file paths, commands, collection-only paths, or external URLs', () => {
    const md = [
      '```bash',
      'biu read /pages/jap8veq06fue',
      'echo [规划书](/pages/jap8veq06fue)',
      '```',
      '',
      '普通路径 packages/foo/bar.ts、src/pages/home.tsx、`/pages/index.ts`、`/skills/SKILL.md`、/pages/a/b、`/pages`、`/agents/<id>`、`/pages/view`、`biu ls /pages/jap8veq06fue`',
      '',
      '外链 https://example.com/pages/jap8veq06fue 与 [外部](https://example.com/pages/jap8veq06fue)',
    ].join('\n')
    const html = parseMarkdownSync(md)
    expect(html).not.toContain('biu-ref-chip')
    expect(html).not.toContain('data-biu-ref')
    expect(html).toContain('<pre>')
    expect(html).toContain('<code>/pages</code>')
    expect(html).toContain('<code>biu ls /pages/jap8veq06fue</code>')
    expect(html).toContain('target="_blank"')
  })

  it('blocks XSS and forged data-biu-ref attributes via DOMPurify sanitization', () => {
    const xssLink = parseMarkdownSync('[点我](javascript:alert(1))')
    expect(xssLink).not.toContain('javascript:')
    expect(xssLink).not.toContain('data-biu-ref')
    expect(xssLink).not.toContain('biu-ref-chip')

    const forgedJs = parseMarkdownSync(
      '<a class="biu-ref-chip" href="javascript:alert(1)" data-biu-ref="/pages/jap8veq06fue" data-kind="page">evil</a>',
    )
    expect(forgedJs).not.toContain('javascript:')
    expect(forgedJs).not.toContain('data-biu-ref')
    expect(forgedJs).not.toContain('biu-ref-chip')

    const forgedExternal = parseMarkdownSync(
      '<a class="biu-ref-chip" href="https://evil.example/phish" data-biu-ref="/pages/jap8veq06fue" data-kind="page">phish</a>',
    )
    expect(forgedExternal).not.toContain('data-biu-ref')
    expect(forgedExternal).not.toContain('biu-ref-chip')
    expect(forgedExternal).toContain('target="_blank"')

    const mismatched = sanitizeMarkdownHtml(
      '<a class="biu-ref-chip" href="/pages/jap8veq06fue" data-biu-ref="/agents/jcfzg4ybk5bz" data-kind="agent">spoof</a>',
    )
    expect(mismatched).not.toContain('data-biu-ref')
    expect(mismatched).not.toContain('biu-ref-chip')

    const parsedSpoof = parseMarkdownSync(
      '<a class="biu-ref-chip" href="/pages/jap8veq06fue" data-biu-ref="/agents/jcfzg4ybk5bz" data-kind="agent">spoof</a>',
    )
    expect(parsedSpoof).toContain('data-biu-ref="/pages/jap8veq06fue"')
    expect(parsedSpoof).not.toContain('/agents/jcfzg4ybk5bz')

    const xssInsideLabel = parseMarkdownSync('[标题 <img src=x onerror=alert(1)>](/pages/jap8veq06fue)')
    expect(xssInsideLabel).toContain('data-biu-ref="/pages/jap8veq06fue"')
    expect(xssInsideLabel).not.toContain('onerror')
  })
})
