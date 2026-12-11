import { test } from 'vitest'
import assert from 'node:assert/strict'
import { Editor } from '@tiptap/core'
import { Context } from 'cordis'
import { recordEditorExtensions } from './kit.ts'
import { filterSlashItems, slashGroups } from './slash.ts'
import { BASIC_BLOCK_TYPE, BlockEditorService } from './service.ts'
import { assignPageBlockIds, duplicateAssetPath } from './page-block.ts'
import { pageTextBubbleOpen } from './record-editor.tsx'

test('registerBlock adds a slash item and inserts pageBlock', async () => {
  const ctx = new Context()
  new BlockEditorService(ctx)
  const fiber = ctx.plugin({
    name: 'algo',
    inject: ['blockEditor'],
    apply(inner) {
      inner.blockEditor.registerBlock({
        kind: 'algorithm',
        plugin: 'page-algorithm',
        label: '算法题',
        aliases: ['leetcode'],
        defaults: { title: 'Two Sum' },
        View: () => null,
      })
    },
  })
  await fiber
  const item = filterSlashItems('leetcode').find((entry) => entry.id === 'algorithm')
  assert.equal(item?.label, '算法题')
  const editor = new Editor({
    extensions: recordEditorExtensions(),
    content: '/',
    contentType: 'markdown',
  })
  const from = editor.state.selection.from - 1
  item!.command({ editor, range: { from: Math.max(1, from), to: editor.state.selection.from } })
  const json = editor.getJSON()
  const block = json.content?.find((node) => node.type === 'editorBlock')
  assert.equal(block?.attrs?.kind, 'algorithm')
  assert.equal(block?.attrs?.plugin, 'page-algorithm')
  assert.match(String(block?.attrs?.id ?? ''), /^[a-z0-9]{8}$/i)
  assert.equal((block?.attrs?.data as { title?: string })?.title, 'Two Sum')
  const md = editor.getMarkdown()
  assert.match(md, /:::editorBlock \{kind=algorithm plugin=page-algorithm id=[a-z0-9]+\}/)
  assert.match(md, /Two Sum/)
  editor.destroy()
  await fiber.dispose()
  assert.equal(filterSlashItems('leetcode').some((entry) => entry.id === 'algorithm'), false)
})

test('pageBlock markdown roundtrips kind, plugin, id and data', () => {
  const src = `:::editorBlock {kind=algorithm plugin=page-algorithm id=ab12cd34}
{"title":"Two Sum","lang":"python"}
:::
`
  const editor = new Editor({
    extensions: recordEditorExtensions(),
    content: src,
    contentType: 'markdown',
  })
  const json = editor.getJSON()
  const block = json.content?.find((node) => node.type === 'editorBlock')
  assert.equal(block?.attrs?.kind, 'algorithm')
  assert.equal(block?.attrs?.plugin, 'page-algorithm')
  assert.equal(block?.attrs?.id, 'ab12cd34')
  assert.equal((block?.attrs?.data as { title?: string })?.title, 'Two Sum')
  const out = editor.getMarkdown()
  assert.match(out, /:::editorBlock \{kind=algorithm plugin=page-algorithm id=ab12cd34\}/)
  assert.match(out, /Two Sum/)
  editor.destroy()
})

test('sandbox pageBlock markdown keeps raw source and deck on the fence', () => {
  const src = `:::editorBlock {kind=sandbox plugin=page-sandbox deck=true}
<div style="color:#fff">爱乐之城</div>
:::
`
  const editor = new Editor({
    extensions: recordEditorExtensions(),
    content: src,
    contentType: 'markdown',
  })
  const block = editor.getJSON().content?.find((node) => node.type === 'editorBlock')
  assert.equal(block?.attrs?.kind, 'sandbox')
  assert.equal((block?.attrs?.data as { source?: string; deck?: boolean })?.source, '<div style="color:#fff">爱乐之城</div>')
  assert.equal((block?.attrs?.data as { deck?: boolean })?.deck, true)
  const out = editor.getMarkdown()
  assert.match(out, /:::editorBlock \{kind=sandbox plugin=page-sandbox id=[a-z0-9]+\}/)
  assert.doesNotMatch(out, /\bdeck=/)
  assert.match(out, /<div style="color:#fff">爱乐之城<\/div>/)
  assert.doesNotMatch(out, /"html":/)
  editor.destroy()
})

test('video pageBlock markdown keeps the tag script, not JSON', () => {
  const src = `:::editorBlock {kind=video plugin=page-video id=viddemo1}
<timeline fps=30 size=1280x720>
  <track><title dur=2s>Biu</title></track>
</timeline>
:::
`
  const editor = new Editor({
    extensions: recordEditorExtensions(),
    content: src,
    contentType: 'markdown',
  })
  const data = editor.getJSON().content?.find((node) => node.type === 'editorBlock')?.attrs?.data as { script?: string }
  assert.match(String(data?.script), /<title dur=2s>Biu<\/title>/)
  const out = editor.getMarkdown()
  assert.match(out, /:::editorBlock \{kind=video plugin=page-video id=viddemo1\}/)
  assert.match(out, /<timeline fps=30 size=1280x720>/)
  assert.doesNotMatch(out, /"script":/)
  editor.destroy()
})

test('video pageBlock still reads the old JSON body', () => {
  const src = `:::editorBlock {kind=video plugin=page-video}
{"script":"<timeline fps=24>\\n  <track><scene dur=1s>Hi</scene></track>\\n</timeline>"}
:::
`
  const editor = new Editor({
    extensions: recordEditorExtensions(),
    content: src,
    contentType: 'markdown',
  })
  const data = editor.getJSON().content?.find((node) => node.type === 'editorBlock')?.attrs?.data as { script?: string }
  assert.match(String(data?.script), /<scene dur=1s>Hi<\/scene>/)
  const out = editor.getMarkdown()
  assert.match(out, /<timeline fps=24>/)
  assert.doesNotMatch(out, /"script":/)
  editor.destroy()
})

test('sandbox pageBlock still reads the old JSON body as source', () => {
  const src = `:::editorBlock {kind=sandbox plugin=page-sandbox}
{"html":"<div>旧写法</div>","deck":true}
:::
`
  const editor = new Editor({
    extensions: recordEditorExtensions(),
    content: src,
    contentType: 'markdown',
  })
  const data = editor.getJSON().content?.find((node) => node.type === 'editorBlock')?.attrs?.data as {
    source?: string
    deck?: boolean
  }
  assert.equal(data?.source, '<div>旧写法</div>')
  assert.equal(data?.deck, true)
  const out = editor.getMarkdown()
  assert.doesNotMatch(out, /\bdeck=/)
  assert.match(out, /<div>旧写法<\/div>/)
  assert.doesNotMatch(out, /\\"/)
  editor.destroy()
})

test('pageBlock markdown keeps old fences without plugin id', () => {
  const src = `:::editorBlock {kind=excalidraw}
{"file":"assets/excalidraw-demo.json"}
:::
`
  const editor = new Editor({
    extensions: recordEditorExtensions(),
    content: src,
    contentType: 'markdown',
  })
  const json = editor.getJSON()
  const block = json.content?.find((node) => node.type === 'editorBlock')
  assert.equal(block?.attrs?.kind, 'excalidraw')
  assert.equal(block?.attrs?.plugin, '')
  assert.deepEqual(block?.attrs?.data, { file: 'assets/excalidraw-demo.json' })
  const out = editor.getMarkdown()
  assert.match(out, /:::editorBlock \{kind=excalidraw id=[a-z0-9]+\}/)
  assert.match(out, /"file": "assets\/excalidraw-demo.json"/)
  assert.doesNotMatch(out, /"elements"/)
  assert.doesNotMatch(out, /"height"/)
  editor.destroy()
})

test('slash insert for excalidraw only puts a file pointer in the node', async () => {
  const ctx = new Context()
  new BlockEditorService(ctx)
  const fiber = ctx.plugin({
    name: 'draw',
    inject: ['blockEditor'],
    apply(inner) {
      inner.blockEditor.registerBlock({
        kind: 'excalidraw',
        plugin: 'page-excalidraw',
        label: '画板',
        defaults: () => ({ file: 'assets/excalidraw-new.json' }),
        View: () => null,
      })
    },
  })
  await fiber
  const item = filterSlashItems('画板').find((entry) => entry.id === 'excalidraw')
  const editor = new Editor({
    extensions: recordEditorExtensions(),
    content: '/',
    contentType: 'markdown',
  })
  const from = editor.state.selection.from - 1
  item!.command({ editor, range: { from: Math.max(1, from), to: editor.state.selection.from } })
  const block = editor.getJSON().content?.find((node) => node.type === 'editorBlock')
  const data = block?.attrs?.data as { file?: string; title?: string }
  assert.equal(block?.attrs?.plugin, 'page-excalidraw')
  assert.equal(data?.file, 'assets/excalidraw-new.json')
  assert.equal(data?.title, '画板')
  assert.doesNotMatch(editor.getMarkdown(), /elements/)
  editor.destroy()
  await fiber.dispose()
})

test('duplicate pageBlock file pointers get a cloneFrom copy', () => {
  assert.match(duplicateAssetPath('assets/画板.json'), /^assets\/画板-copy-[0-9a-f]{8}\.json$/)
  const editor = new Editor({
    extensions: recordEditorExtensions(),
    content: { type: 'doc', content: [{ type: 'paragraph' }] },
  })
  editor.commands.setContent({
    type: 'doc',
    content: [
      { type: 'editorBlock', attrs: { kind: 'excalidraw', data: { file: 'assets/board.json' } } },
      { type: 'editorBlock', attrs: { kind: 'excalidraw', data: { file: 'assets/board.json' } } },
    ],
  })
  const blocks = editor.getJSON().content?.filter((node) => node.type === 'editorBlock') ?? []
  assert.equal(blocks.length, 2)
  const first = blocks[0]?.attrs?.data as { file?: string; cloneFrom?: string }
  const second = blocks[1]?.attrs?.data as { file?: string; cloneFrom?: string }
  assert.equal(first.file, 'assets/board.json')
  assert.ok(second.file && second.file !== first.file)
  assert.equal(second.cloneFrom, 'assets/board.json')
  editor.destroy()
})

test('editor assigns a stable id when inserting or loading a pageBlock without one', async () => {
  const editor = new Editor({
    extensions: recordEditorExtensions(),
    content: `:::editorBlock {kind=sandbox plugin=page-sandbox}\n<div>x</div>\n:::\n`,
    contentType: 'markdown',
  })
  await Promise.resolve()
  const block = editor.getJSON().content?.find((node) => node.type === 'editorBlock')
  assert.match(String(block?.attrs?.id ?? ''), /^[a-z0-9]{8}$/i)
  assert.match(editor.getMarkdown(), /:::editorBlock \{kind=sandbox plugin=page-sandbox id=[a-z0-9]+\}/)
  editor.destroy()
})

test('setContent from agent without id or with a bad id gets a valid id', () => {
  const editor = new Editor({
    extensions: recordEditorExtensions(),
    content: 'hello',
    contentType: 'markdown',
  })
  editor.commands.setContent(
    `:::editorBlock {kind=sandbox plugin=page-sandbox}\n<div>a</div>\n:::\n\n:::editorBlock {kind=sandbox plugin=page-sandbox id=no}\n<div>b</div>\n:::\n`,
    { contentType: 'markdown', emitUpdate: false },
  )
  const ids = (editor.getJSON().content ?? [])
    .filter((node) => node.type === 'editorBlock')
    .map((node) => String(node.attrs?.id ?? ''))
  assert.equal(ids.length, 2)
  assert.match(ids[0]!, /^[a-z0-9]{8}$/i)
  assert.match(ids[1]!, /^[a-z0-9]{8}$/i)
  assert.notEqual(ids[0], ids[1])
  editor.destroy()
})

test('copied pageBlocks do not share an id', () => {
  const editor = new Editor({
    extensions: recordEditorExtensions(),
    content: { type: 'doc', content: [{ type: 'paragraph' }] },
  })
  editor.commands.setContent({
    type: 'doc',
    content: [
      { type: 'editorBlock', attrs: { kind: 'sandbox', id: 'ab12cd34', data: { html: '<div>a</div>' } } },
      { type: 'editorBlock', attrs: { kind: 'sandbox', id: 'ab12cd34', data: { html: '<div>b</div>' } } },
    ],
  })
  const ids = (editor.getJSON().content ?? [])
    .filter((node) => node.type === 'editorBlock')
    .map((node) => String(node.attrs?.id ?? ''))
  assert.equal(ids.length, 2)
  assert.equal(ids[0], 'ab12cd34')
  assert.notEqual(ids[1], ids[0])
  assert.match(ids[1]!, /^[a-z0-9]{8}$/i)
  editor.destroy()
})

test('pasted pageBlocks with the same id are rewritten immediately', () => {
  const editor = new Editor({
    extensions: recordEditorExtensions(),
    content: {
      type: 'doc',
      content: [{ type: 'editorBlock', attrs: { kind: 'sandbox', id: 'ab12cd34', data: { html: '<div>a</div>' } } }],
    },
  })
  editor.commands.insertContentAt(editor.state.doc.content.size, {
    type: 'editorBlock',
    attrs: { kind: 'sandbox', id: 'ab12cd34', data: { html: '<div>b</div>' } },
  })
  const live = (editor.getJSON().content ?? [])
    .filter((node) => node.type === 'editorBlock')
    .map((node) => String(node.attrs?.id ?? ''))
  assert.equal(live.length, 2)
  assert.equal(live[0], 'ab12cd34')
  assert.notEqual(live[1], live[0])
  assert.match(live[1]!, /^[a-z0-9]{8}$/i)
  editor.destroy()
})

test('pageBlock node view still updates when only node selection changes', async () => {
  const { readFile } = await import('node:fs/promises')
  const { resolve } = await import('node:path')
  const src = await readFile(resolve(import.meta.dirname, './page-block.ts'), 'utf8')
  const view = await readFile(resolve(import.meta.dirname, './page-block-view.tsx'), 'utf8')
  assert.match(src, /update\(\{ updateProps \}\)/)
  assert.match(src, /updateProps\(\)/)
  assert.match(view, /prev\.selected === next\.selected/)
  assert.match(view, /selected=\{selected\}/)
})

test('pageBlock capture includes every registered block shell', async () => {
  const { readFile } = await import('node:fs/promises')
  const { resolve } = await import('node:path')
  const src = await readFile(resolve(import.meta.dirname, './page-block.ts'), 'utf8')
  const view = await readFile(resolve(import.meta.dirname, './page-block-view.tsx'), 'utf8')
  const host = await readFile(resolve(import.meta.dirname, './page-plugin-host.tsx'), 'utf8')
  assert.match(src, /closest\('\.page-block/)
  assert.match(src, /data-page-block-capture/)
  assert.match(host, /'data-page-block-capture': ''/)
  assert.match(view, /contentEditable=\{false\}/)
  assert.doesNotMatch(view, /contentEditable="false"/)
  assert.doesNotMatch(view, /page-block-html-preview/)
  assert.doesNotMatch(view, /kind === 'html'/)
  assert.match(view, /memo\(function PageBlockView/)
  assert.match(view, /samePageBlockProps/)
  assert.match(view, /useBindPagePlugin/)
  assert.match(host, /'data-biu-kind': 'plugin'/)
  assert.match(host, /'data-page-block-id': blockId \|\| undefined/)
  assert.match(host, /pagePluginPickId/)
  assert.match(view, /pagePluginHostAttrs/)
  assert.match(view, /PagePluginSurface/)
  assert.match(view, /setNodeSelection\(pos\)/)
  assert.match(view, /classList\.contains\('pick-mode'\)/)
  assert.doesNotMatch(view, /data-page-block-idle/)
  assert.doesNotMatch(view, /IntersectionObserver/)
  assert.doesNotMatch(view, /schedulePageBlockMount/)
  assert.doesNotMatch(view, /PageBlockIdle/)
  assert.doesNotMatch(view, /data-plugin-phase="loading"/)
  assert.doesNotMatch(src, /addKeyboardShortcuts/)
  assert.match(src, /handlePageBlockArrow/)
  assert.doesNotMatch(src, /deleteSelection/)
  assert.doesNotMatch(view, /onKeyDownCapture/)
})

test('Enter on a selected pageBlock does not delete it', () => {
  const editor = new Editor({
    extensions: recordEditorExtensions(),
    content: `hello\n\n:::editorBlock {kind=excalidraw plugin=page-excalidraw}\n{"file":"assets/x.json"}\n:::\n`,
    contentType: 'markdown',
  })
  let pos = -1
  editor.state.doc.descendants((node, p) => {
    if (node.type.name === 'editorBlock') pos = p
  })
  assert.ok(pos >= 0)
  editor.chain().setNodeSelection(pos).run()
  editor.commands.keyboardShortcut('Enter')
  const types = editor.getJSON().content?.map((node) => node.type) ?? []
  assert.equal(types.includes('editorBlock'), true)
  assert.match(editor.getMarkdown(), /hello/)
  assert.match(editor.getMarkdown(), /editorBlock/)
  editor.destroy()
})

test('text style bubble stays closed when the cursor is on a pageBlock', () => {
  const editor = new Editor({
    extensions: recordEditorExtensions(),
    content: `hello\n\n:::editorBlock {kind=sandbox plugin=page-sandbox}\nexport default function App(){return <div/>}\n:::\n`,
    contentType: 'markdown',
  })
  let pos = -1
  editor.state.doc.descendants((node, p) => {
    if (node.type.name === 'editorBlock') pos = p
  })
  editor.chain().setNodeSelection(pos).run()
  const { from, to } = editor.state.selection
  assert.notEqual(from, to)
  assert.equal(pageTextBubbleOpen(editor, from, to), false)
  editor.chain().setTextSelection(1).run()
  editor.commands.setTextSelection({ from: 1, to: 5 })
  assert.equal(pageTextBubbleOpen(editor, editor.state.selection.from, editor.state.selection.to), true)
  editor.destroy()
})

test('text style bubble opens for text selected inside a table cell while table bar yields', async () => {
  const { pageTableBarOpen } = await import('./editor-table-bar.tsx')
  const editor = new Editor({
    extensions: recordEditorExtensions(),
    content: '| A | B |\n| --- | --- |\n| hello | world |\n',
    contentType: 'markdown',
  })
  let helloPos = -1
  editor.state.doc.descendants((node, pos) => {
    if (node.isText && node.text === 'hello') helloPos = pos
  })
  assert.ok(helloPos > 0)
  // Caret in cell -> table bar opens, text bubble stays closed
  editor.commands.setTextSelection(helloPos + 1)
  assert.equal(pageTextBubbleOpen(editor, helloPos + 1, helloPos + 1), false)
  assert.equal(pageTableBarOpen(editor, helloPos + 1, helloPos + 1), true)
  // Text selected in cell -> text bubble opens (bold/color/highlight), table bar hides
  editor.commands.setTextSelection({ from: helloPos, to: helloPos + 5 })
  assert.equal(pageTextBubbleOpen(editor, helloPos, helloPos + 5), true)
  assert.equal(pageTableBarOpen(editor, helloPos, helloPos + 5), false)
  editor.destroy()
})

test('registerBlock requires plugin id, kind, and View function', () => {
  const ctx = new Context()
  new BlockEditorService(ctx)
  assert.throws(
    () =>
      ctx.blockEditor.registerBlock({
        kind: 'algorithm',
        plugin: '',
        label: '算法题',
        View: () => null,
      }),
    /plugin id/,
  )
  assert.throws(
    () =>
      ctx.blockEditor.registerBlock({
        type: 'reading-meter',
        plugin: 'page-reading-meter',
        label: '阅读时长',
        render: () => null,
      } as unknown as Parameters<BlockEditorService['registerBlock']>[0]),
    /kind.*type/,
  )
  assert.throws(
    () =>
      ctx.blockEditor.registerBlock({
        kind: 'reading-meter',
        plugin: 'page-reading-meter',
        label: '阅读时长',
        render: () => null,
      } as unknown as Parameters<BlockEditorService['registerBlock']>[0]),
    /View.*render/,
  )
})

test('saving an old fence backfills plugin from the running spec', async () => {
  const ctx = new Context()
  new BlockEditorService(ctx)
  const fiber = ctx.plugin({
    name: 'draw',
    inject: ['blockEditor'],
    apply(inner) {
      inner.blockEditor.registerBlock({
        kind: 'excalidraw',
        plugin: 'page-excalidraw',
        label: '画板',
        View: () => null,
      })
    },
  })
  await fiber
  const editor = new Editor({
    extensions: recordEditorExtensions(),
    content: `:::editorBlock {kind=excalidraw}\n{"file":"assets/excalidraw-demo.json"}\n:::\n`,
    contentType: 'markdown',
  })
  assert.match(editor.getMarkdown(), /plugin=page-excalidraw/)
  editor.destroy()
  await fiber.dispose()
})

test('registerBlock puts custom kinds in their own slash group', async () => {
  const ctx = new Context()
  new BlockEditorService(ctx)
  const fiber = ctx.plugin({
    name: 'draw',
    inject: ['blockEditor'],
    apply(inner) {
      inner.blockEditor.registerBlock({
        kind: 'excalidraw',
        plugin: 'page-excalidraw',
        label: '画板',
        blockType: 'excalidraw',
        blockTypeLabel: '画板',
        View: () => null,
      })
      inner.blockEditor.registerBlock({
        kind: 'algorithm',
        plugin: 'page-algorithm',
        label: '算法题',
        blockType: 'algorithm',
        View: () => null,
      })
    },
  })
  await fiber
  const groups = slashGroups(filterSlashItems(''))
  assert.equal(groups[0]?.id, BASIC_BLOCK_TYPE)
  assert.equal(groups[0]?.label, '基础模块')
  assert.equal(groups.find((group) => group.id === 'excalidraw')?.label, '画板')
  assert.equal(groups.find((group) => group.id === 'algorithm')?.label, '算法题')
  assert.equal(groups[0]?.items.some((item) => item.id === 'excalidraw' || item.id === 'algorithm'), false)
  await fiber.dispose()
})

test('page blocks are not HTML-draggable; only the handle moves the atom', async () => {
  const { readFile } = await import('node:fs/promises')
  const { resolve } = await import('node:path')
  const spec = await readFile(resolve(import.meta.dirname, './page-block.ts'), 'utf8')
  const view = await readFile(resolve(import.meta.dirname, './page-block-view.tsx'), 'utf8')
  assert.match(spec, /draggable: false/)
  assert.match(spec, /event\.type === 'dragstart'/)
  assert.doesNotMatch(view, /event\.target !== event\.currentTarget/)
  assert.match(view, /page-slide-bar/)
})

test('pageBlock has no async microtask ID dispatch or redundant assignIdsKey plugin', async () => {
  const { readFile } = await import('node:fs/promises')
  const { resolve } = await import('node:path')
  const src = await readFile(resolve(import.meta.dirname, './page-block.ts'), 'utf8')
  assert.doesNotMatch(src, /assignIdsKey/)
  assert.doesNotMatch(src, /assignPageBlockIds\(editor\.state\)/)
})

test('assignPageBlockIds aligns both id and blockId on editorBlock nodes', () => {
  const editor = new Editor({
    extensions: recordEditorExtensions(),
    content: {
      type: 'doc',
      content: [
        { type: 'editorBlock', attrs: { kind: 'sandbox', id: 'aa11bb22', data: { source: 'a' } } },
        { type: 'editorBlock', attrs: { kind: 'sandbox', id: 'aa11bb22', data: { source: 'b' } } },
      ],
    },
  })
  try {
    const tr = assignPageBlockIds(editor.state)
    assert.ok(tr)
    editor.view.dispatch(tr)
    const blocks = (editor.getJSON().content ?? []).filter((n) => n.type === 'editorBlock')
    assert.equal(blocks.length, 2)
    assert.equal(blocks[0]?.attrs?.id, 'aa11bb22')
    assert.equal(blocks[0]?.attrs?.blockId, 'aa11bb22')
    assert.notEqual(blocks[1]?.attrs?.id, 'aa11bb22')
    assert.equal(blocks[1]?.attrs?.blockId, blocks[1]?.attrs?.id)
  } finally {
    editor.destroy()
  }
})

test('uniqueFilesKey skips cloning duplicate asset pointers on remote y-sync$ transactions', () => {
  const editor = new Editor({
    extensions: recordEditorExtensions(),
    content: {
      type: 'doc',
      content: [
        {
          type: 'editorBlock',
          attrs: { kind: 'excalidraw', id: 'ex111111', blockId: 'ex111111', data: { file: 'assets/board.json' } },
        },
      ],
    },
  })
  try {
    const dupe = editor.state.schema.nodes.editorBlock!.create({
      kind: 'excalidraw',
      id: 'ex222222',
      blockId: 'ex222222',
      data: { file: 'assets/board.json' },
    })
    const tr = editor.state.tr
      .insert(editor.state.doc.content.size, dupe)
      .setMeta('y-sync$', { isChangeOrigin: true })
    editor.view.dispatch(tr)

    const blocks = (editor.getJSON().content ?? []).filter((n) => n.type === 'editorBlock')
    assert.equal(blocks.length, 2)
    assert.equal((blocks[0]?.attrs?.data as { file?: string })?.file, 'assets/board.json')
    assert.equal((blocks[1]?.attrs?.data as { file?: string })?.file, 'assets/board.json')
    assert.equal((blocks[1]?.attrs?.data as { cloneFrom?: string })?.cloneFrom, undefined)
  } finally {
    editor.destroy()
  }
})

