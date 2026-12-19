import type { Editor, Range } from '@tiptap/core'
import { clientLog, clientLogErrorText } from '@biu/web-client/event-log'
import { defaultPageBlockTitle } from '../page-block-fence.ts'
import { pageResourcePath, uploadPageImage } from './editor-image.ts'
import { IMPORT_ACCEPT_ALL, importFilesIntoEditor, pickImportFiles } from './page-file-import.ts'
import { createPageBlockId } from './page-block.ts'
import {
  pageBlockPluginPhase,
  requestEnablePageBlockPlugin,
  setPageBlockPluginPhase,
  subscribePageBlockPluginPhase,
} from './page-block-meta.ts'
import { BASIC_BLOCK_TYPE, getBlockEditor, type EditorBlockSpec, type SlashInsert } from './service.ts'
import {
  INSTALLED_PAGE_BLOCK_TYPE,
  installedPageBlocks,
  pluginRecordPath,
  rememberedPageBlocks,
} from './slash-memory.ts'
import { tEditor } from './locales/index.ts'
import { ensureTrailingParagraph } from './trailing-paragraph.ts'

export type SlashItem = {
  id: string
  label: string
  hint: string
  aliases: string[]
  blockType: string
  blockTypeLabel: string
  pluginId?: string
  status?: 'loading' | 'failed'
  pluginHref?: string
  command: (props: { editor: Editor; range: Range }) => void
}

function editorPageTitle(editor: Editor) {
  const root = editor.view.dom.closest('.page-editor')
  return root instanceof HTMLElement ? String(root.dataset.liveTitle ?? '').trim() : ''
}

function builtinSlashItem(spec: {
  id: string
  labelKey: string
  hintKey: string
  aliases: string[]
  command: SlashItem['command']
}): SlashItem {
  return {
    id: spec.id,
    get label() {
      return tEditor(spec.labelKey)
    },
    get hint() {
      return tEditor(spec.hintKey)
    },
    aliases: spec.aliases,
    blockType: BASIC_BLOCK_TYPE,
    get blockTypeLabel() {
      return tEditor('slash.basicGroup')
    },
    command: spec.command,
  }
}

export const SLASH_ITEMS: SlashItem[] = [
  builtinSlashItem({
    id: 'text',
    labelKey: 'slash.text.label',
    hintKey: 'slash.text.hint',
    aliases: ['text', 'p', 'paragraph', '文本', '正文'],
    command: ({ editor, range }) => {
      editor.chain().focus().deleteRange(range).toggleNode('paragraph', 'paragraph').run()
    },
  }),
  builtinSlashItem({
    id: 'h1',
    labelKey: 'slash.h1.label',
    hintKey: 'slash.h1.hint',
    aliases: ['h1', 'heading', 'title', '标题', '标题 1'],
    command: ({ editor, range }) => {
      editor.chain().focus().deleteRange(range).setNode('heading', { level: 1 }).run()
    },
  }),
  builtinSlashItem({
    id: 'h2',
    labelKey: 'slash.h2.label',
    hintKey: 'slash.h2.hint',
    aliases: ['h2', 'heading', '标题', '标题 2'],
    command: ({ editor, range }) => {
      editor.chain().focus().deleteRange(range).setNode('heading', { level: 2 }).run()
    },
  }),
  builtinSlashItem({
    id: 'h3',
    labelKey: 'slash.h3.label',
    hintKey: 'slash.h3.hint',
    aliases: ['h3', 'heading', '标题', '标题 3'],
    command: ({ editor, range }) => {
      editor.chain().focus().deleteRange(range).setNode('heading', { level: 3 }).run()
    },
  }),
  builtinSlashItem({
    id: 'bullet',
    labelKey: 'slash.bullet.label',
    hintKey: 'slash.bullet.hint',
    aliases: ['ul', 'list', 'bullet', '无序列表', '列表'],
    command: ({ editor, range }) => {
      editor.chain().focus().deleteRange(range).toggleBulletList().run()
    },
  }),
  builtinSlashItem({
    id: 'ordered',
    labelKey: 'slash.ordered.label',
    hintKey: 'slash.ordered.hint',
    aliases: ['ol', 'number', 'ordered', '有序列表', '列表'],
    command: ({ editor, range }) => {
      editor.chain().focus().deleteRange(range).toggleOrderedList().run()
    },
  }),
  builtinSlashItem({
    id: 'quote',
    labelKey: 'slash.quote.label',
    hintKey: 'slash.quote.hint',
    aliases: ['quote', 'blockquote', '引用'],
    command: ({ editor, range }) => {
      editor.chain().focus().deleteRange(range).toggleNode('paragraph', 'paragraph').toggleBlockquote().run()
    },
  }),
  builtinSlashItem({
    id: 'code',
    labelKey: 'slash.code.label',
    hintKey: 'slash.code.hint',
    aliases: ['code', 'pre', '代码'],
    command: ({ editor, range }) => {
      editor.chain().focus().deleteRange(range).toggleCodeBlock().run()
      ensureTrailingParagraph(editor)
    },
  }),
  builtinSlashItem({
    id: 'divider',
    labelKey: 'slash.divider.label',
    hintKey: 'slash.divider.hint',
    aliases: ['hr', 'divider', 'line', '分割线', '分割'],
    command: ({ editor, range }) => {
      editor.chain().focus().deleteRange(range).setHorizontalRule().run()
      ensureTrailingParagraph(editor)
    },
  }),
  builtinSlashItem({
    id: 'image',
    labelKey: 'slash.image.label',
    hintKey: 'slash.image.hint',
    aliases: ['image', 'img', 'pic', '图片', 'photo'],
    command: ({ editor, range }) => {
      editor.chain().focus().deleteRange(range).run()
      pickLocalImageSrc(editor).then((picked) => {
        if (!picked.src || editor.isDestroyed) return
        editor.chain().focus().setImage({ src: picked.src, alt: picked.alt }).run()
        ensureTrailingParagraph(editor)
      })
    },
  }),
  builtinSlashItem({
    id: 'columns',
    labelKey: 'slash.columns.label',
    hintKey: 'slash.columns.hint',
    aliases: ['columns', 'column', 'col', '2col', 'two columns', '分栏', '双栏', '两栏', '多栏', '列'],
    command: ({ editor, range }) => {
      editor.chain().focus().deleteRange(range).insertColumns(2).run()
      ensureTrailingParagraph(editor)
    },
  }),
  builtinSlashItem({
    id: 'columns3',
    labelKey: 'slash.columns3.label',
    hintKey: 'slash.columns3.hint',
    aliases: ['3col', 'three columns', 'columns3', '三栏', '三列'],
    command: ({ editor, range }) => {
      editor.chain().focus().deleteRange(range).insertColumns(3).run()
      ensureTrailingParagraph(editor)
    },
  }),
  builtinSlashItem({
    id: 'slide',
    labelKey: 'slash.slide.label',
    hintKey: 'slash.slide.hint',
    aliases: ['slide', 'deck', 'ppt', 'gamma', '幻灯片', '演示', '卡片'],
    command: ({ editor, range }) => {
      editor.chain().focus().deleteRange(range).insertSlide('split').run()
      ensureTrailingParagraph(editor)
    },
  }),
  builtinSlashItem({
    id: 'table',
    labelKey: 'slash.table.label',
    hintKey: 'slash.table.hint',
    aliases: ['table', 'grid', '表格'],
    command: ({ editor, range }) => {
      editor.chain().focus().deleteRange(range).insertTable({ rows: 3, cols: 3, withHeaderRow: true }).run()
      ensureTrailingParagraph(editor)
    },
  }),
  builtinSlashItem({
    id: 'math',
    labelKey: 'slash.math.label',
    hintKey: 'slash.math.hint',
    aliases: ['math', 'latex', 'katex', 'formula', '公式', '方程'],
    command: ({ editor, range }) => {
      editor.chain().focus().deleteRange(range).insertBlockMath({ latex: 'E = mc^2' }).run()
      ensureTrailingParagraph(editor)
    },
  }),
  builtinSlashItem({
    id: 'math-inline',
    labelKey: 'slash.mathInline.label',
    hintKey: 'slash.mathInline.hint',
    aliases: ['inline math', 'inline latex', '行内公式', '行内'],
    command: ({ editor, range }) => {
      editor.chain().focus().deleteRange(range).insertInlineMath({ latex: 'x^2' }).run()
    },
  }),
  builtinSlashItem({
    id: 'import-file',
    labelKey: 'slash.importFile.label',
    hintKey: 'slash.importFile.hint',
    aliases: ['import', 'markdown', 'md', 'txt', 'text', 'file', '导入', '导入文件', '上传'],
    command: ({ editor, range }) => {
      const insertPos = range.from
      editor.chain().focus().deleteRange(range).run()
      void pickImportFiles(IMPORT_ACCEPT_ALL).then((files) => {
        if (!files.length || editor.isDestroyed) return
        void importFilesIntoEditor(editor, files, { pos: insertPos })
      })
    },
  }),
]

function pickLocalImageSrc(editor: Editor) {
  return new Promise<{ src: string; alt: string }>((resolve) => {
    const empty = { src: '', alt: '' }
    const input = document.createElement('input')
    input.type = 'file'
    input.accept = 'image/*'
    input.addEventListener('change', () => {
      const file = input.files?.[0]
      if (!file) {
        resolve(empty)
        return
      }
      const alt = file.name.replace(/^.*[/\\]/, '')
      void uploadPageImage(file, pageResourcePath(editor))
        .then((src) => resolve({ src, alt }))
        .catch(() => resolve(empty))
    })
    input.addEventListener('cancel', () => resolve(empty))
    input.click()
  })
}

function runInsert(editor: Editor, range: Range, insert: SlashInsert) {
  const chain = editor.chain().focus().deleteRange(range)
  if (insert === 'paragraph') return chain.toggleNode('paragraph', 'paragraph').run()
  if (insert === 'heading1') return chain.setNode('heading', { level: 1 }).run()
  if (insert === 'heading2') return chain.setNode('heading', { level: 2 }).run()
  if (insert === 'heading3') return chain.setNode('heading', { level: 3 }).run()
  if (insert === 'bullet') return chain.toggleBulletList().run()
  if (insert === 'ordered') return chain.toggleOrderedList().run()
  if (insert === 'quote') return chain.toggleNode('paragraph', 'paragraph').toggleBlockquote().run()
  if (insert === 'code') {
    const ok = chain.toggleCodeBlock().run()
    ensureTrailingParagraph(editor)
    return ok
  }
  if (insert === 'image') {
    const ok = chain.setImage({ src: '', alt: '' }).run()
    ensureTrailingParagraph(editor)
    return ok
  }
  if (insert === 'table') {
    const ok = chain.insertTable({ rows: 3, cols: 3, withHeaderRow: true }).run()
    ensureTrailingParagraph(editor)
    return ok
  }
  if (insert === 'math') {
    const ok = chain.insertBlockMath({ latex: 'E = mc^2' }).run()
    ensureTrailingParagraph(editor)
    return ok
  }
  if (insert === 'mathInline') return chain.insertInlineMath({ latex: 'x^2' }).run()
  const ok = chain.setHorizontalRule().run()
  ensureTrailingParagraph(editor)
  return ok
}

function insertPageBlock(editor: Editor, range: Range, block: EditorBlockSpec) {
  const id = createPageBlockId()
  const defaults = typeof block.defaults === 'function' ? block.defaults() : { ...(block.defaults ?? {}) }
  const pageName = editorPageTitle(editor)
  const title = String(defaults.title ?? '').trim() || defaultPageBlockTitle(pageName, block.label || block.kind)
  editor
    .chain()
    .focus()
    .deleteRange(range)
    .insertContent({
      type: 'editorBlock',
      attrs: {
        kind: block.kind,
        plugin: block.plugin,
        id,
        data: { ...defaults, title },
      },
    })
    .run()
  ensureTrailingParagraph(editor)
}

function livePageBlock(plugin: string, kind?: string) {
  const blocks = getBlockEditor()?.blocks() ?? []
  if (kind) return blocks.find((block) => block.kind === kind && block.plugin === plugin)
  return blocks.find((block) => block.plugin === plugin)
}

export function waitForPageBlock(plugin: string, kind?: string, timeoutMs = 20000) {
  const hit = livePageBlock(plugin, kind)
  if (hit) return Promise.resolve(hit)
  return new Promise<EditorBlockSpec>((resolve, reject) => {
    const editor = getBlockEditor()
    const timer = setTimeout(() => {
      off()
      reject(new Error(tEditor('slash.startTimeout', { plugin })))
    }, timeoutMs)
    const check = () => {
      if (pageBlockPluginPhase(plugin) === 'failed' || pageBlockPluginPhase(plugin) === 'missing') {
        off()
        reject(new Error(tEditor('slash.startFailedError', { plugin })))
        return
      }
      const next = livePageBlock(plugin, kind)
      if (next) {
        off()
        resolve(next)
      }
    }
    const offPhase = subscribePageBlockPluginPhase(check)
    const offEditor = editor?.subscribe(check) ?? (() => undefined)
    const off = () => {
      clearTimeout(timer)
      offPhase()
      offEditor()
    }
    check()
  })
}

export async function activateSlashBlock(editor: Editor, range: Range, plugin: string, kind?: string) {
  const id = plugin.trim()
  if (!id || editor.isDestroyed) return
  if (pageBlockPluginPhase(id) === 'loading') return
  const ready = livePageBlock(id, kind)
  if (ready) {
    insertPageBlock(editor, range, ready)
    return
  }
  const phase = pageBlockPluginPhase(id)
  requestEnablePageBlockPlugin(id, kind || '', { force: phase === 'failed' || phase === 'missing' })
  try {
    const spec = await waitForPageBlock(id, kind, 20000)
    if (editor.isDestroyed) return
    insertPageBlock(editor, range, spec)
  } catch (error) {
    const leftover = (getBlockEditor()?.blocks() ?? []).some((block) => block.plugin === id)
    if (!leftover) setPageBlockPluginPhase(id, 'failed')
    clientLog(
      'error',
      'page-block',
      tEditor('slash.startFailedLog', { name: kind || id, plugin: id, error: clientLogErrorText(error) }),
    )
  }
}

function decorateSlashStatus(item: SlashItem): SlashItem {
  const plugin = item.pluginId?.trim()
  if (!plugin) return item
  const live = getBlockEditor()?.blocks() ?? []
  const hasLive = live.some((block) => block.kind === item.id || (item.id === plugin && block.plugin === plugin))
  if (hasLive) return { ...item, status: undefined, pluginHref: undefined }
  const phase = pageBlockPluginPhase(plugin)
  if (phase === 'loading') return { ...item, status: 'loading', hint: tEditor('slash.starting') }
  if (phase === 'failed') {
    return { ...item, status: 'failed', hint: tEditor('slash.startFailed'), pluginHref: pluginRecordPath(plugin) }
  }
  if (phase === 'missing') {
    return { ...item, status: 'failed', hint: tEditor('plugin.missing'), pluginHref: pluginRecordPath(plugin) }
  }
  return item
}

export function slashCatalog(): SlashItem[] {
  const extras = getBlockEditor()?.slashCommands() ?? []
  const blocks = getBlockEditor()?.blocks() ?? []
  const remembered = rememberedPageBlocks()
  const installed = installedPageBlocks()
  if (!extras.length && !blocks.length && !remembered.length && !installed.length) return SLASH_ITEMS
  const basicGroupLabel = tEditor('slash.basicGroup')
  const map = new Map(SLASH_ITEMS.map((item) => [item.id, item]))
  for (const extra of extras) {
    if (extra.id === 'tag' || extra.id === 'page-tag') continue
    const prev = map.get(extra.id)
    map.set(extra.id, {
      id: extra.id,
      label: extra.label ?? prev?.label ?? extra.id,
      hint: extra.hint ?? prev?.hint ?? '',
      aliases: extra.aliases ?? prev?.aliases ?? [],
      blockType: prev?.blockType ?? BASIC_BLOCK_TYPE,
      blockTypeLabel: prev?.blockTypeLabel ?? basicGroupLabel,
      command: extra.insert
        ? ({ editor, range }) => runInsert(editor, range, extra.insert!)
        : (prev?.command ?? (({ editor, range }) => editor.chain().focus().deleteRange(range).run())),
    })
  }
  const covered = new Set<string>()
  for (const block of blocks) {
    const blockType = block.blockType ?? block.kind
    covered.add(block.plugin)
    if (block.slash === false || block.plugin === 'page-tag' || block.kind === 'tag') continue
    map.set(block.kind, {
      id: block.kind,
      label: block.label,
      hint: block.hint ?? tEditor('slash.customBlock'),
      aliases: block.aliases ?? [],
      blockType,
      blockTypeLabel: block.blockTypeLabel ?? (blockType === BASIC_BLOCK_TYPE ? basicGroupLabel : block.label),
      pluginId: block.plugin,
      command: ({ editor, range }) => {
        insertPageBlock(editor, range, block)
      },
    })
  }
  for (const block of remembered) {
    covered.add(block.plugin)
    if (map.has(block.kind) || block.plugin === 'page-tag' || block.kind === 'tag') continue
    map.set(block.kind, {
      id: block.kind,
      label: block.label,
      hint: block.hint || tEditor('slash.customBlock'),
      aliases: block.aliases,
      blockType: block.blockType,
      blockTypeLabel: block.blockType === BASIC_BLOCK_TYPE ? basicGroupLabel : block.blockTypeLabel,
      pluginId: block.plugin,
      command: ({ editor, range }) => {
        void activateSlashBlock(editor, range, block.plugin, block.kind)
      },
    })
  }
  for (const plugin of installed) {
    if (covered.has(plugin.id) || plugin.id === 'page-tag' || plugin.id === 'tag') continue
    covered.add(plugin.id)
    map.set(plugin.id, {
      id: plugin.id,
      label: plugin.label,
      hint: plugin.hint || tEditor('slash.pageBlock'),
      aliases: [],
      blockType: INSTALLED_PAGE_BLOCK_TYPE,
      blockTypeLabel: tEditor('slash.pageBlock'),
      pluginId: plugin.id,
      command: ({ editor, range }) => {
        void activateSlashBlock(editor, range, plugin.id)
      },
    })
  }
  return [...map.values()].map(decorateSlashStatus)
}

export type SlashGroup = { id: string; label: string; items: SlashItem[] }

export function slashGroups(items: SlashItem[]): SlashGroup[] {
  const order: string[] = []
  const map = new Map<string, SlashGroup>()
  const basicGroupLabel = tEditor('slash.basicGroup')
  for (const item of items) {
    const id = item.blockType || BASIC_BLOCK_TYPE
    let group = map.get(id)
    if (!group) {
      group = { id, label: item.blockTypeLabel || (id === BASIC_BLOCK_TYPE ? basicGroupLabel : item.label), items: [] }
      map.set(id, group)
      order.push(id)
    }
    group.items.push(item)
  }
  const basic = order.filter((id) => id === BASIC_BLOCK_TYPE)
  const rest = order.filter((id) => id !== BASIC_BLOCK_TYPE)
  return [...basic, ...rest].map((id) => map.get(id)!).filter(Boolean)
}

export function filterSlashItems(query: string) {
  const items = slashCatalog()
  const needle = query.trim().toLowerCase()
  if (!needle) return items
  return items.filter((item) => {
    const hay = [item.id, item.label, item.hint, ...item.aliases].join(' ').toLowerCase()
    return hay.includes(needle)
  })
}
