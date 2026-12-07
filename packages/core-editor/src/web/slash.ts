import type { ComponentType } from 'react'
import { Extension } from '@tiptap/core'
import { OVERLAY_Z, overlayZ } from '@biu/biu-ui/overlay-portal'
import type { Editor, Range } from '@tiptap/core'
import { ReactRenderer } from '@tiptap/react'
import Suggestion, { type SuggestionOptions, type SuggestionProps } from '@tiptap/suggestion'
import { flip, offset, shift, size, type Middleware } from '@floating-ui/dom'
import { SlashList } from './slash-list.tsx'
import { slashMayOpen } from './editor-live.ts'
import { createPageBlockId } from './page-block.ts'
import { defaultPageBlockTitle } from '../page-block-fence.ts'
import { BASIC_BLOCK_TYPE, getBlockEditor, type EditorBlockSpec, type SlashInsert } from './service.ts'
import { pageResourcePath, uploadPageImage } from './editor-image.ts'
import { clientLog, clientLogErrorText } from '@biu/web-client/event-log'
import {
  pageBlockPluginPhase,
  requestEnablePageBlockPlugin,
  setPageBlockPluginPhase,
  subscribePageBlockPluginPhase,
} from './page-block-meta.ts'
import {
  INSTALLED_PAGE_BLOCK_TYPE,
  installedPageBlocks,
  notifySlashCatalogOpen,
  pluginRecordPath,
  rememberedPageBlocks,
} from './slash-memory.ts'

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

const BASIC_GROUP = { blockType: BASIC_BLOCK_TYPE, blockTypeLabel: '基础模块' } as const

export const SLASH_ITEMS: SlashItem[] = [
  {
    id: 'text',
    label: '文本',
    hint: '普通段落',
    aliases: ['text', 'p', 'paragraph', '正文'],
    command: ({ editor, range }) => {
      editor.chain().focus().deleteRange(range).toggleNode('paragraph', 'paragraph').run()
    },
    ...BASIC_GROUP,
  },
  {
    id: 'h1',
    label: '标题 1',
    hint: '大标题',
    aliases: ['h1', 'heading', 'title', '标题'],
    command: ({ editor, range }) => {
      editor.chain().focus().deleteRange(range).setNode('heading', { level: 1 }).run()
    },
    ...BASIC_GROUP,
  },
  {
    id: 'h2',
    label: '标题 2',
    hint: '中标题',
    aliases: ['h2', 'heading', '标题'],
    command: ({ editor, range }) => {
      editor.chain().focus().deleteRange(range).setNode('heading', { level: 2 }).run()
    },
    ...BASIC_GROUP,
  },
  {
    id: 'h3',
    label: '标题 3',
    hint: '小标题',
    aliases: ['h3', 'heading', '标题'],
    command: ({ editor, range }) => {
      editor.chain().focus().deleteRange(range).setNode('heading', { level: 3 }).run()
    },
    ...BASIC_GROUP,
  },
  {
    id: 'bullet',
    label: '无序列表',
    hint: '项目符号',
    aliases: ['ul', 'list', 'bullet', '列表'],
    command: ({ editor, range }) => {
      editor.chain().focus().deleteRange(range).toggleBulletList().run()
    },
    ...BASIC_GROUP,
  },
  {
    id: 'ordered',
    label: '有序列表',
    hint: '数字编号',
    aliases: ['ol', 'number', 'ordered', '列表'],
    command: ({ editor, range }) => {
      editor.chain().focus().deleteRange(range).toggleOrderedList().run()
    },
    ...BASIC_GROUP,
  },
  {
    id: 'quote',
    label: '引用',
    hint: '引用块',
    aliases: ['quote', 'blockquote', '引用'],
    command: ({ editor, range }) => {
      editor.chain().focus().deleteRange(range).toggleNode('paragraph', 'paragraph').toggleBlockquote().run()
    },
    ...BASIC_GROUP,
  },
  {
    id: 'code',
    label: '代码',
    hint: '代码块',
    aliases: ['code', 'pre', '代码'],
    command: ({ editor, range }) => {
      editor.chain().focus().deleteRange(range).toggleCodeBlock().run()
    },
    ...BASIC_GROUP,
  },
  {
    id: 'divider',
    label: '分割线',
    hint: '分隔内容',
    aliases: ['hr', 'divider', 'line', '分割'],
    command: ({ editor, range }) => {
      editor.chain().focus().deleteRange(range).setHorizontalRule().run()
    },
    ...BASIC_GROUP,
  },
  {
    id: 'image',
    label: '图片',
    hint: '插入图片',
    aliases: ['image', 'img', 'pic', '图片', 'photo'],
    command: ({ editor, range }) => {
      editor.chain().focus().deleteRange(range).run()
      pickLocalImageSrc(editor).then((picked) => {
        if (!picked.src || editor.isDestroyed) return
        editor.chain().focus().setImage({ src: picked.src, alt: picked.alt }).run()
      })
    },
    ...BASIC_GROUP,
  },
  {
    id: 'slide',
    label: 'Slide',
    hint: '一页多栏：格子里可再插画板、表格等块',
    aliases: ['slide', 'deck', 'ppt', 'gamma', '幻灯片', '演示', '卡片'],
    command: ({ editor, range }) => {
      editor.chain().focus().deleteRange(range).insertSlide('split').run()
    },
    ...BASIC_GROUP,
  },
  {
    id: 'table',
    label: '表格',
    hint: '插入表格',
    aliases: ['table', 'grid', '表格'],
    command: ({ editor, range }) => {
      editor.chain().focus().deleteRange(range).insertTable({ rows: 3, cols: 3, withHeaderRow: true }).run()
    },
    ...BASIC_GROUP,
  },
  {
    id: 'math',
    label: '公式',
    hint: '块级 LaTeX',
    aliases: ['math', 'latex', 'katex', 'formula', '公式', '方程'],
    command: ({ editor, range }) => {
      editor.chain().focus().deleteRange(range).insertBlockMath({ latex: 'E = mc^2' }).run()
    },
    ...BASIC_GROUP,
  },
  {
    id: 'math-inline',
    label: '行内公式',
    hint: '行内 LaTeX',
    aliases: ['inline math', 'inline latex', '行内公式', '行内'],
    command: ({ editor, range }) => {
      editor.chain().focus().deleteRange(range).insertInlineMath({ latex: 'x^2' }).run()
    },
    ...BASIC_GROUP,
  },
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
  if (insert === 'code') return chain.toggleCodeBlock().run()
  if (insert === 'image') return chain.setImage({ src: '', alt: '' }).run()
  if (insert === 'table') return chain.insertTable({ rows: 3, cols: 3, withHeaderRow: true }).run()
  if (insert === 'math') return chain.insertBlockMath({ latex: 'E = mc^2' }).run()
  if (insert === 'mathInline') return chain.insertInlineMath({ latex: 'x^2' }).run()
  return chain.setHorizontalRule().run()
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
      reject(new Error(`${plugin} 启动超时`))
    }, timeoutMs)
    const check = () => {
      if (pageBlockPluginPhase(plugin) === 'failed' || pageBlockPluginPhase(plugin) === 'missing') {
        off()
        reject(new Error(`${plugin} 启动失败`))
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
    clientLog('error', 'page-block', `${kind || id}（${id}）斜杠启动失败: ${clientLogErrorText(error)}`)
  }
}

function decorateSlashStatus(item: SlashItem): SlashItem {
  const plugin = item.pluginId?.trim()
  if (!plugin) return item
  const live = getBlockEditor()?.blocks() ?? []
  const hasLive = live.some((block) => block.kind === item.id || (item.id === plugin && block.plugin === plugin))
  if (hasLive) return { ...item, status: undefined, pluginHref: undefined }
  const phase = pageBlockPluginPhase(plugin)
  if (phase === 'loading') return { ...item, status: 'loading', hint: '正在启动' }
  if (phase === 'failed') {
    return { ...item, status: 'failed', hint: '启动失败', pluginHref: pluginRecordPath(plugin) }
  }
  if (phase === 'missing') {
    return { ...item, status: 'failed', hint: '插件不存在', pluginHref: pluginRecordPath(plugin) }
  }
  return item
}

export function slashCatalog(): SlashItem[] {
  const extras = getBlockEditor()?.slashCommands() ?? []
  const blocks = getBlockEditor()?.blocks() ?? []
  const remembered = rememberedPageBlocks()
  const installed = installedPageBlocks()
  if (!extras.length && !blocks.length && !remembered.length && !installed.length) return SLASH_ITEMS
  const map = new Map(SLASH_ITEMS.map((item) => [item.id, item]))
  for (const extra of extras) {
    if (extra.id === 'tag' || extra.id === 'page-tag') continue
    const prev = map.get(extra.id)
    map.set(extra.id, {
      id: extra.id,
      label: extra.label ?? prev?.label ?? extra.id,
      hint: extra.hint ?? prev?.hint ?? '',
      aliases: extra.aliases ?? prev?.aliases ?? [],
      blockType: prev?.blockType ?? BASIC_GROUP.blockType,
      blockTypeLabel: prev?.blockTypeLabel ?? BASIC_GROUP.blockTypeLabel,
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
      hint: block.hint ?? '自定义块',
      aliases: block.aliases ?? [],
      blockType,
      blockTypeLabel: block.blockTypeLabel ?? (blockType === BASIC_BLOCK_TYPE ? '基础模块' : block.label),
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
      hint: block.hint || '自定义块',
      aliases: block.aliases,
      blockType: block.blockType,
      blockTypeLabel: block.blockTypeLabel,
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
      hint: plugin.hint || '页面块',
      aliases: [],
      blockType: INSTALLED_PAGE_BLOCK_TYPE,
      blockTypeLabel: '页面块',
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
  for (const item of items) {
    const id = item.blockType || BASIC_BLOCK_TYPE
    let group = map.get(id)
    if (!group) {
      group = { id, label: item.blockTypeLabel || (id === BASIC_BLOCK_TYPE ? '基础模块' : item.label), items: [] }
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

type SuggestionMenuRenderProps<TItem = unknown, TSelected = unknown> = SuggestionProps<TItem, TSelected> & {
  mount?: (el: HTMLElement) => () => void
}

export function createSuggestionMenuRenderer<TItem, TSelected>(
  ListComponent: ComponentType<any>,
  onBeforeStart?: () => void,
) {
  return () => {
    let component: ReactRenderer | null = null
    let unmount: (() => void) | undefined
    let cancelled = false
    let pending: SuggestionMenuRenderProps<TItem, TSelected> | null = null

    return {
      onStart(props: SuggestionMenuRenderProps<TItem, TSelected>) {
        cancelled = false
        pending = props
        onBeforeStart?.()
        if (!slashMayOpen(props.editor)) return
        // TipTap 文档：事务是同步的，ReactRenderer 的 flushSync 不能落在 React effect 里。
        queueMicrotask(() => {
          if (cancelled || !pending) return
          const renderer = new ReactRenderer(ListComponent, {
            props: pending,
            editor: pending.editor,
          })
          component = renderer
          const el = renderer.element as HTMLElement
          el.style.zIndex = String(overlayZ(OVERLAY_Z.expandLift, pending.editor.view?.dom))
          el.style.maxHeight = `${Math.min(SUGGESTION_MENU_MAX_HEIGHT, Math.max(120, window.innerHeight - 16))}px`
          unmount = pending.mount?.(el)
        })
      },
      onUpdate(props: SuggestionMenuRenderProps<TItem, TSelected>) {
        pending = { ...(pending ?? {}), ...props }
        component?.updateProps(props)
      },
      onKeyDown(props: { event: KeyboardEvent }) {
        if (props.event.key === 'Escape') {
          cancelled = true
          unmount?.()
          return true
        }
        const ref = component?.ref as { onKeyDown?: (props: { event: KeyboardEvent }) => boolean } | null
        return ref?.onKeyDown?.(props) ?? false
      },
      onExit() {
        cancelled = true
        pending = null
        unmount?.()
        unmount = undefined
        component?.destroy()
        component = null
      },
    }
  }
}

export const SUGGESTION_MENU_MAX_HEIGHT = 280

export function createSuggestionFloatingMiddleware(): Middleware[] {
  return [
    offset(4),
    flip({ padding: 8, crossAxis: false }),
    shift({ padding: 8 }),
    size({
      padding: 8,
      apply({ availableHeight, elements }) {
        const maxHeight = Math.max(120, Math.min(SUGGESTION_MENU_MAX_HEIGHT, Math.floor(availableHeight)))
        elements.floating.style.maxHeight = `${maxHeight}px`
      },
    }),
  ]
}

export const slashCommand = Extension.create({
  name: 'slash-command',
  addOptions() {
    return {
      suggestion: {
        char: '/',
        allow: ({ editor }) => slashMayOpen(editor),
        items: ({ query }) => filterSlashItems(query),
        command: ({ editor, range, props }) => {
          props.command({ editor, range })
        },
        placement: 'bottom-start',
        offset: { mainAxis: 0, crossAxis: 0 },
        flip: false,
        floatingUi: {
          strategy: 'fixed',
          middleware: createSuggestionFloatingMiddleware(),
        },
        render: createSuggestionMenuRenderer<SlashItem, SlashItem>(SlashList, notifySlashCatalogOpen),
      } satisfies Partial<SuggestionOptions<SlashItem, SlashItem>>,
    }
  },
  addProseMirrorPlugins() {
    return [
      Suggestion({
        editor: this.editor,
        ...this.options.suggestion,
      }),
    ]
  },
})
