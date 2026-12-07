import { test } from 'vitest'
import assert from 'node:assert/strict'
import hljs from 'highlight.js'
import { Editor } from '@tiptap/core'
import { ensureEditorLowlight } from './editor-lowlight.ts'
import { uploadPageImage } from './editor-image.ts'
import { recordEditorExtensions } from './kit.ts'
import {
  applyStoredBlockIds,
  encodeBlankParagraphsForParse,
  markdownWithBlockIds,
  restoreBlankParagraphs,
  stripBlockIdStamps,
} from './block-id.ts'
import { filterSlashItems, SLASH_ITEMS } from './slash.ts'

test('slash filter matches chinese labels and aliases', async () => {
  assert.ok(filterSlashItems('标题').some((item) => item.id === 'h1'))
  assert.ok(filterSlashItems('code').some((item) => item.id === 'code'))
  assert.ok(filterSlashItems('图片').some((item) => item.id === 'image'))
  const urls: string[] = []
  const prevFetch = globalThis.fetch
  globalThis.fetch = (async (input: RequestInfo | URL) => {
    urls.push(String(input))
    return new Response(JSON.stringify({ href: '/api/db/file/hash-img.png' }), {
      status: 200,
      headers: { 'content-type': 'application/json' },
    })
  }) as typeof fetch
  try {
    const href = await uploadPageImage(new File([new Uint8Array([0x89, 0x50])], 'a.png', { type: 'image/png' }))
    assert.match(urls[0] ?? '', /\/api\/db\/file\/hash\//)
    assert.doesNotMatch(href, /^data:/)
  } finally {
    globalThis.fetch = prevFetch
  }
  assert.ok(filterSlashItems('表格').some((item) => item.id === 'table'))
  assert.ok(filterSlashItems('公式').some((item) => item.id === 'math'))
  assert.ok(filterSlashItems('latex').some((item) => item.id === 'math'))
  assert.equal(filterSlashItems('zzz').length, 0)
  assert.equal(filterSlashItems('').length, SLASH_ITEMS.length)
})

test('http and unknown code fences do not crash the page editor', () => {
  assert.ok(hljs.getLanguage('http'), 'full highlight.js registers http globally')
  const editor = new Editor({
    extensions: recordEditorExtensions(),
    content: '```http\nGET /api HTTP/1.1\n\n```\n\n```not-a-lang\nhello\n```\n',
    contentType: 'markdown',
  })
  const html = editor.getHTML()
  assert.match(html, /GET \/api HTTP\/1\.1/)
  assert.match(html, /hello/)
  editor.destroy()
})

test('markdown roundtrips headings lists quote and code', () => {
  const src = `# 大标题

一段 **粗** 和 *斜*。

- 苹果
- 梨

1. 先
2. 后

> 引用

\`\`\`ts
const a = 1
\`\`\`
`
  const editor = new Editor({
    extensions: recordEditorExtensions(),
    content: src,
    contentType: 'markdown',
  })
  const html = editor.getHTML()
  const out = editor.getMarkdown()
  assert.match(html, /<h1>大标题<\/h1>/)
  assert.match(html, /<strong>粗<\/strong>/)
  assert.match(html, /<ul>/)
  assert.match(html, /<ol>/)
  assert.match(out, /^# 大标题/m)
  assert.match(out, /\*\*粗\*\*/)
  assert.match(out, /苹果/)
  assert.match(out, /先/)
  assert.match(out, /引用/)
  assert.match(out, /:::code \{lang=ts/)
  assert.match(out, /const a = 1/)
  editor.destroy()
})

test('heading stays a native h1 without node-view wrappers', () => {
  const editor = new Editor({
    extensions: recordEditorExtensions(),
    content: '# 标题\n\n正文',
    contentType: 'markdown',
  })
  const html = editor.getHTML()
  assert.match(html, /<h1>标题<\/h1>/)
  assert.doesNotMatch(html, /data-node-view/)
  editor.destroy()
})

test('empty paragraphs serialize as blank lines, not &nbsp;', () => {
  const editor = new Editor({
    extensions: recordEditorExtensions(),
    content: {
      type: 'doc',
      content: [
        { type: 'paragraph' },
        { type: 'paragraph' },
        { type: 'paragraph', content: [{ type: 'text', text: 'hi' }] },
        { type: 'paragraph' },
        { type: 'paragraph' },
      ],
    },
  })
  const md = editor.getMarkdown()
  assert.doesNotMatch(md, /&nbsp;/)
  assert.match(md, /hi/)
  editor.destroy()
  const loaded = new Editor({
    extensions: recordEditorExtensions(),
    content: 'a\n\n&nbsp;\n\n&nbsp;\n\nb',
    contentType: 'markdown',
  })
  assert.doesNotMatch(loaded.getMarkdown(), /&nbsp;/)
  assert.match(loaded.getHTML(), /<p>a<\/p>/)
  assert.match(loaded.getHTML(), /<p>b<\/p>/)
  loaded.destroy()
})

test('empty paragraphs and leading spaces survive markdownWithBlockIds reload without becoming code blocks', () => {
  const editor = new Editor({
    extensions: recordEditorExtensions(),
    content: {
      type: 'doc',
      content: [
        { type: 'paragraph', content: [{ type: 'text', text: '第一段' }] },
        { type: 'paragraph' },
        { type: 'paragraph' },
        { type: 'paragraph', content: [{ type: 'text', text: '    滕王高阁临江渚，佩玉鸣鸾罢歌舞。' }] },
        { type: 'paragraph' },
        { type: 'paragraph', content: [{ type: 'text', text: '  两空格缩进' }] },
      ],
    },
  })
  const saved = markdownWithBlockIds(editor)
  assert.doesNotMatch(saved, /&nbsp;/)
  editor.destroy()

  const reloaded = new Editor({
    extensions: recordEditorExtensions(),
    content: '',
    contentType: 'markdown',
  })
  const { text, ids } = stripBlockIdStamps(saved)
  reloaded.commands.setContent(encodeBlankParagraphsForParse(text), { contentType: 'markdown', emitUpdate: false })
  restoreBlankParagraphs(reloaded)
  applyStoredBlockIds(reloaded, ids)

  const nodes: Array<{ type: string; text: string }> = []
  reloaded.state.doc.forEach((n) => nodes.push({ type: n.type.name, text: n.textContent }))
  assert.deepEqual(nodes, [
    { type: 'paragraph', text: '第一段' },
    { type: 'paragraph', text: '' },
    { type: 'paragraph', text: '' },
    { type: 'paragraph', text: '    滕王高阁临江渚，佩玉鸣鸾罢歌舞。' },
    { type: 'paragraph', text: '' },
    { type: 'paragraph', text: '  两空格缩进' },
  ])
  reloaded.destroy()
})

test('slash suggestion uses a fixed high stacking context', async () => {
  const { readFile } = await import('node:fs/promises')
  const { resolve } = await import('node:path')
  const src = await readFile(resolve(import.meta.dirname, './slash.ts'), 'utf8')
  const css = await readFile(resolve(import.meta.dirname, './editor.css'), 'utf8')
  assert.match(src, /slashMayOpen\(editor\)/)
  assert.match(src, /strategy: 'fixed'/)
  assert.match(src, /from '@floating-ui\/dom'/)
  assert.match(src, /offset\(4\)/)
  assert.match(src, /flip\(\{ padding: 8/)
  assert.match(src, /shift\(\{ padding: 8 \}\)/)
  assert.match(src, /overlayZ\(OVERLAY_Z\.expandLift/)
  assert.match(css, /\.page-slash\{[^}]*z-index:var\(--biu-z-toast\)/)
  assert.match(css, /\.page-slash\{[^}]*width:240px/)
  assert.match(css, /\.page-slash-icon\{[^}]*width:18px/)
  assert.doesNotMatch(css, /\.page-slash-icon\{[^}]*width:46px/)
  assert.match(css, /\.page-slash-foot\{/)
  assert.match(css, /\.page-slash\{[^}]*border:var\(--biu-stroke-width\) solid/)
  assert.doesNotMatch(css, /\.page-slash\{[^}]*0 0 0 1px/)
  assert.match(css, /\.page-slash-item\{[^}]*color:var\(--biu-color-text-muted\)/)
  assert.match(css, /\.page-slash-icon\{[^}]*color:var\(--biu-color-icon\)/)
  assert.match(css, /html:not\(\.dark\) \.page-slash-item[\s\S]*color:var\(--biu-color-text-muted\)/)
  assert.match(css, /html:not\(\.dark\) \.page-slash-icon[\s\S]*color:var\(--biu-color-icon\)/)
  assert.match(src, /SUGGESTION_MENU_MAX_HEIGHT = 280|Math\.min\(280/)
  assert.match(css, /\.page-editor\{[^}]*font-family:var\(--font-sans\)/)
  assert.match(css, /\.page-editor\{[^}]*font-size:var\(--fsdb-body-size,15px\)/)
  assert.match(css, /\.page-editor \.react-renderer\.node-editorBlock\{[^}]*overflow:hidden/)
  assert.match(css, /\.page-editor \.page-block\[data-page-block\]\{[^}]*isolation:isolate/)
  assert.match(css, /\.page-editor \.page-block\[data-page-block=sandbox\]\{margin:0\}/)
  assert.match(css, /\.page-editor \.page-block-idle\{[^}]*min-height:200px/)
  assert.match(css, /\.page-editor \.page-block\[data-page-block=excalidraw\],\.page-editor \.react-renderer\.node-editorBlock:has\(\[data-page-block=excalidraw\]\)\{overflow:visible\}/)
  assert.match(css, /\.page-editor \.page-block\[data-page-block=excalidraw\] img(?:,\[data-testid=page-excalidraw\] img)?\{[^}]*margin:0/)
  assert.match(css, /\.page-editor \.page-block\[data-page-block=excalidraw\] \.welcome-screen-center(?:,\[data-testid=page-excalidraw\] \.welcome-screen-center)?\{display:none\}/)
  assert.match(css, /\[data-testid=page-excalidraw\] img/)
  assert.match(css, /\.page-editor \.page-block\[data-page-block=terminal\] \.pt-scroll-rail\{/)
  assert.match(css, /\.ProseMirror\[contenteditable=false\] \.page-block iframe[^{]*\{[^}]*pointer-events:auto/)
  assert.match(css, /\.page-outline-block\.is-empty::before[\s\S]*?top:0;bottom:0/)
  assert.match(css, /\.page-outline-block\.is-empty::before[\s\S]*?--page-outline-icon\)\/2\)/)
  assert.match(css, /\.page-outline-block\.is-empty::after[\s\S]*?content:attr\(data-placeholder\)/)
  assert.doesNotMatch(css, /\.page-outline-block::before\{[^}]*top:-1\.1em/)
  assert.match(css, /\.page-outline-heading\.has-fold:not\(\[data-outline-folded=true\]\)\{[^}]*background-size:1px/)
  assert.match(css, /\.page-editor \.tiptap li\.has-fold:not\(\[data-list-folded=true\]\)\{[^}]*background-size:1px/)
  assert.match(css, /\.page-editor\.is-outline \.tiptap>pre\.page-outline-block\{[^}]*overflow-x:visible;padding:0/)
  assert.match(css, /\.page-editor\.is-outline \.tiptap>blockquote\.page-outline-block\{[^}]*border-left:0/)
  assert.match(css, /\.page-editor \.tiptap ul,\.page-editor \.tiptap ol\{[^}]*list-style:none/)
  assert.match(css, /\.page-editor \.tiptap ol>li::after\{content:counter\(page-ol\)/)
  assert.match(css, /\.page-editor \.tiptap li\.has-fold::after[\s\S]*pointer-events:auto/)
  assert.match(css, /\.page-editor \.tiptap li\.has-fold:hover:not\(:has\(:hover\)\)::after[\s\S]*--page-outline-chevron/)
  assert.match(css, /\.page-editor \.tiptap li\.is-folded>ul,\.page-editor \.tiptap li\.is-folded>ol\{display:none\}/)
  assert.match(css, /div\[data-type=block-math\]\.tiptap-mathematics-render\{[^}]*margin:8px 0/)
  assert.match(css, /span\[data-type=inline-math\]\{[^}]*display:inline/)
  assert.match(css, /span\[data-type=inline-math\]\{[^}]*vertical-align:baseline/)
  assert.doesNotMatch(css, /\.tiptap \.tiptap-mathematics-render\{margin:8px 0/)
  assert.doesNotMatch(css, /span\[data-type=inline-math\]\{[^}]*display:inline-block/)
})

test('markdown roundtrips image and table', () => {
  const src = `![封面](/api/db/file/cover.png)

| 甲 | 乙 |
| --- | --- |
| 1 | 2 |
`
  const editor = new Editor({
    extensions: recordEditorExtensions(),
    content: src,
    contentType: 'markdown',
  })
  const html = editor.getHTML()
  const out = editor.getMarkdown()
  assert.match(html, /<img[^>]+src="\/api\/db\/file\/cover.png"/)
  assert.match(html, /<table/)
  assert.match(out, /!\[封面\]\(\/api\/db\/file\/cover\.png\)/)
  assert.match(out, /\|/)
  editor.destroy()
})

test('slash command inserts a table', () => {
  const editor = new Editor({
    extensions: recordEditorExtensions(),
    content: '/',
    contentType: 'markdown',
  })
  const from = editor.state.selection.from - 1
  const table = SLASH_ITEMS.find((item) => item.id === 'table')
  assert.ok(table)
  table!.command({ editor, range: { from: Math.max(1, from), to: editor.state.selection.from } })
  assert.equal(editor.isActive('table'), true)
  editor.chain().focus().addRowAfter().run()
  editor.chain().focus().addColumnAfter().run()
  let rows = 0
  let cells = 0
  editor.state.doc.descendants((node) => {
    if (node.type.name === 'tableRow') rows += 1
    if (node.type.name === 'tableCell' || node.type.name === 'tableHeader') cells += 1
  })
  assert.equal(rows, 4)
  assert.equal(cells, 16)
  editor.destroy()
})

test('markdown roundtrips inline and block latex', () => {
  const src = `行内 $E = mc^2$ 公式。

$$\\sum_{i=1}^{n} x_i$$
`
  const editor = new Editor({
    extensions: recordEditorExtensions(),
    content: src,
    contentType: 'markdown',
  })
  const html = editor.getHTML()
  const out = editor.getMarkdown()
  assert.match(html, /data-type="inline-math"/)
  assert.match(html, /data-type="block-math"/)
  assert.match(out, /\$E = mc\^2\$/)
  assert.match(out, /\\sum_\{i=1\}\^\{n\} x_i/)
  editor.destroy()
})

test('latex markdown does not accumulate backslashes across reloads', () => {
  let md = '的 $a_b$ 的\n\n$$\\sum_{i=1}^{n} x_i$$\n'
  const counts: number[] = []
  for (let i = 0; i < 4; i++) {
    const editor = new Editor({
      extensions: recordEditorExtensions(),
      content: md,
      contentType: 'markdown',
    })
    md = editor.getMarkdown()
    counts.push((md.match(/\\/g) ?? []).length)
    editor.destroy()
  }
  assert.equal(counts[0], counts[3])
  const again = new Editor({
    extensions: recordEditorExtensions(),
    content: md,
    contentType: 'markdown',
  })
  assert.equal(again.getMarkdown(), md)
  again.destroy()
})

test('slash command inserts inline math into the current paragraph', () => {
  const editor = new Editor({
    extensions: recordEditorExtensions(),
    content: '/',
    contentType: 'markdown',
  })
  const from = editor.state.selection.from - 1
  const math = SLASH_ITEMS.find((item) => item.id === 'math-inline')
  assert.ok(math)
  math!.command({ editor, range: { from: Math.max(1, from), to: editor.state.selection.from } })
  assert.match(editor.getHTML(), /data-type="inline-math"/)
  assert.match(editor.getHTML(), /x\^2/)
  assert.match(editor.getMarkdown(), /\$x\^2\$/)
  editor.destroy()
})

test('slash command inserts block math', () => {
  const editor = new Editor({
    extensions: recordEditorExtensions(),
    content: '/',
    contentType: 'markdown',
  })
  const from = editor.state.selection.from - 1
  const math = SLASH_ITEMS.find((item) => item.id === 'math')
  assert.ok(math)
  math!.command({ editor, range: { from: Math.max(1, from), to: editor.state.selection.from } })
  assert.match(editor.getHTML(), /data-type="block-math"/)
  assert.match(editor.getHTML(), /E = mc\^2/)
  editor.destroy()
})

test('slash command turns the current block into a heading', () => {
  const editor = new Editor({
    extensions: recordEditorExtensions(),
    content: '/',
    contentType: 'markdown',
  })
  const from = editor.state.selection.from - 1
  const heading = SLASH_ITEMS.find((item) => item.id === 'h1')
  assert.ok(heading)
  heading!.command({ editor, range: { from: Math.max(1, from), to: editor.state.selection.from } })
  assert.equal(editor.isActive('heading', { level: 1 }), true)
  editor.destroy()
})

test('fenced code keeps language on the block and highlights tokens', async () => {
  await ensureEditorLowlight()
  const host = document.createElement('div')
  document.body.appendChild(host)
  const editor = new Editor({
    element: host,
    extensions: recordEditorExtensions(),
    content: ':::code {lang=ts}\nconst a = 1\n:::\n',
    contentType: 'markdown',
  })
  const pre = host.querySelector('pre')
  assert.equal(pre?.getAttribute('data-language'), 'ts')
  assert.ok(host.querySelector('.hljs-keyword, .hljs-attr, .hljs-number, [class^="hljs-"]'))
  assert.match(editor.getMarkdown(), /:::code \{lang=ts/)
  editor.destroy()
  host.remove()
})

test('code fence without language still auto-highlights', async () => {
  await ensureEditorLowlight()
  const host = document.createElement('div')
  document.body.appendChild(host)
  const editor = new Editor({
    element: host,
    extensions: recordEditorExtensions(),
    content: '```\nfunction hello() { return 1 }\n```\n',
    contentType: 'markdown',
  })
  assert.equal(host.querySelector('pre')?.hasAttribute('data-language'), false)
  assert.ok(host.querySelector('[class^="hljs-"], [class*=" hljs-"]'))
  editor.destroy()
  host.remove()
})

test('mixed text and block images in paragraphs, headings, lists, blockquotes, and tables do not crash setContent or block-id', () => {
  const cases = [
    '{{![图 1：Run 10 Track A](/api/db/file/a.png)}}\n\n{{![图 2：Run 10 Track B](/api/db/file/b.png)}}',
    '前文说明 ![图 1](/api/db/file/a.png) 后文说明',
    '![图 1](/api/db/file/a.png) ![图 2](/api/db/file/b.png)',
    '[![链接图](/api/db/file/a.png)](https://example.com)\n\n**![粗体图](/api/db/file/b.png)**',
    '## 标题 ![图](/api/db/file/a.png)',
    '- ![列表图](/api/db/file/a.png) 说明\n- {{![列表图2](/api/db/file/b.png)}}',
    '> {{![引用图](/api/db/file/a.png)}}',
    '| 列1 | 列2 |\n| --- | --- |\n| ![表图](/api/db/file/a.png) | 文本 ![表图2](/api/db/file/b.png) |',
  ]

  for (const md of cases) {
    // 1. Direct mount with contentType: 'markdown'
    const mounted = new Editor({
      extensions: recordEditorExtensions(),
      content: encodeBlankParagraphsForParse(md),
      contentType: 'markdown',
    })
    mounted.state.doc.check()
    mounted.destroy()

    // 2. Hydration via setContent (triggers pageBlockIds appendTransaction -> setNodeMarkup)
    const editor = new Editor({
      extensions: recordEditorExtensions(),
      content: '',
      contentType: 'markdown',
    })
    const { text, ids } = stripBlockIdStamps(md)
    editor.commands.setContent(encodeBlankParagraphsForParse(text), { contentType: 'markdown', emitUpdate: false })
    restoreBlankParagraphs(editor)
    applyStoredBlockIds(editor, ids)
    editor.state.doc.check()

    const images: string[] = []
    editor.state.doc.descendants((node) => {
      if (node.type.name === 'image') images.push(String(node.attrs.src ?? ''))
    })
    assert.ok(images.length >= 1, `expected image(s) preserved for: ${md}`)
    editor.destroy()
  }

  // Inline raw HTML <img> mixed with text in a paragraph must also hydrate cleanly without throwing
  const htmlImgEditor = new Editor({
    extensions: recordEditorExtensions(),
    content: '',
    contentType: 'markdown',
  })
  htmlImgEditor.commands.setContent('前文 <img src="/api/db/file/a.png" width="240" alt="html图"> 后文', {
    contentType: 'markdown',
    emitUpdate: false,
  })
  htmlImgEditor.state.doc.check()
  htmlImgEditor.destroy()
})
