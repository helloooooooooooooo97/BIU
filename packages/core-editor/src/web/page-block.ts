import { mergeAttributes, Node } from '@tiptap/core'
import { ReactNodeViewRenderer } from '@tiptap/react'
import { Plugin, PluginKey, type EditorState, type Transaction } from '@tiptap/pm/state'
import type { Node as PmNode } from '@tiptap/pm/model'
import { handlePageBlockArrow } from './page-block-arrow.ts'
import { PageBlockView } from './page-block-view.tsx'
import { getBlockEditor } from './service.ts'
import { formatPageBlockFence, parsePageBlockData, parsePageBlockMeta, takePageBlockFence } from './page-block-meta.ts'
import { createPageBlockId, isPageBlockId } from '../page-block-fence.ts'

export { createPageBlockId, isPageBlockId }

const metaKey = new PluginKey('page-block-meta')
const uniqueFilesKey = new PluginKey('page-block-unique-files')
const arrowKey = new PluginKey('page-block-arrow')

function parseData(raw: string | null) {
  if (!raw) return {}
  try {
    return JSON.parse(decodeURIComponent(raw)) as Record<string, unknown>
  } catch {
    try {
      return JSON.parse(raw) as Record<string, unknown>
    } catch {
      return {}
    }
  }
}

function blockFile(node: PmNode) {
  const data = node.attrs.data
  if (!data || typeof data !== 'object' || Array.isArray(data)) return ''
  const file = (data as { file?: unknown }).file
  return typeof file === 'string' ? file : ''
}

/** 复制块时换一个 assets 文件名，内容由 View 按 cloneFrom 再拷一份。 */
export function duplicateAssetPath(file: string) {
  const raw = file.replace(/^assets\//, '')
  const dot = raw.lastIndexOf('.')
  const ext = dot >= 0 ? raw.slice(dot) : '.json'
  let stem = dot >= 0 ? raw.slice(0, dot) : raw
  stem = stem.replace(/-copy-[0-9a-f]{8}$/i, '')
  const id = createPageBlockId()
  return `assets/${stem}-copy-${id}${ext}`
}

function isRemoteSyncTransaction(tr: Transaction): boolean {
  if (tr.getMeta('y-sync$')) return true
  const root = tr.getMeta('appendedTransaction') as Transaction | undefined
  return Boolean(root?.getMeta('y-sync$'))
}

function nodePageBlockId(node: PmNode) {
  if (isPageBlockId(node.attrs.id)) return String(node.attrs.id).trim()
  return isPageBlockId(node.attrs.blockId) ? String(node.attrs.blockId).trim() : ''
}

/** 粘贴、插入、整篇写入：缺 id / 坏 id / 重复 id / 双属性不一致时同步对齐 id 与 blockId。 */
export function assignPageBlockIds(state: EditorState): Transaction | null {
  const seen = new Set<string>()
  const patch: { pos: number; node: PmNode; keepId?: string }[] = []
  state.doc.descendants((node, pos) => {
    if (node.type.name !== 'editorBlock') return
    const rawId = isPageBlockId(node.attrs.id) ? String(node.attrs.id).trim() : ''
    const rawBlockId = isPageBlockId(node.attrs.blockId) ? String(node.attrs.blockId).trim() : ''
    const id = rawId || rawBlockId
    if (!id || seen.has(id)) {
      patch.push({ pos, node })
      return
    }
    seen.add(id)
    if (rawId !== id || rawBlockId !== id || node.attrs.id !== id || node.attrs.blockId !== id) {
      patch.push({ pos, node, keepId: id })
    }
  })
  if (!patch.length) return null
  let tr = state.tr
  for (const { pos, node, keepId } of patch.slice().sort((a, b) => b.pos - a.pos)) {
    let next = keepId ?? createPageBlockId()
    if (!keepId) {
      while (seen.has(next)) next = createPageBlockId()
      seen.add(next)
    }
    tr = tr.setNodeMarkup(pos, undefined, { ...node.attrs, id: next, blockId: next })
  }
  return tr
}

export const pageBlock = Node.create({
  name: 'editorBlock',
  group: 'block',
  atom: true,
  selectable: true,
  draggable: false,

  addAttributes() {
    return {
      kind: { default: 'card' },
      plugin: { default: '' },
      id: { default: '' },
      data: { default: {}, rendered: false },
    }
  },

  parseHTML() {
    return [
      {
        tag: 'div[data-page-block]',
        getAttrs: (el) => {
          if (!(el instanceof HTMLElement)) return false
          const rawId = el.getAttribute('data-page-block-id') || ''
          const id = isPageBlockId(rawId) ? rawId.trim() : rawId
          return {
            kind: el.getAttribute('data-page-block') || 'card',
            plugin: el.getAttribute('data-page-block-plugin') || '',
            id,
            ...(isPageBlockId(id) ? { blockId: id } : {}),
            data: parseData(el.getAttribute('data-page-block-data')),
          }
        },
      },
    ]
  },

  renderHTML({ node, HTMLAttributes }) {
    return [
      'div',
      mergeAttributes(HTMLAttributes, {
        'data-page-block': String(node.attrs.kind ?? 'card'),
        'data-page-block-plugin': String(node.attrs.plugin ?? ''),
        'data-page-block-id': String(node.attrs.id ?? ''),
        'data-page-block-data': encodeURIComponent(JSON.stringify(node.attrs.data ?? {})),
      }),
    ]
  },

  parseMarkdown: (token, helpers) => {
    const attrs = (token.attributes ?? {}) as Record<string, unknown>
    const kind = String(attrs.kind ?? 'card')
    const plugin = String(attrs.plugin ?? '')
    const id = isPageBlockId(attrs.id) ? String(attrs.id).trim() : createPageBlockId()
    const extras: Record<string, unknown> = {}
    if (typeof attrs.title === 'string' && attrs.title.trim()) extras.title = attrs.title.trim()
    if (typeof attrs.deck === 'boolean') extras.deck = attrs.deck
    if (typeof attrs.width === 'number' || (typeof attrs.width === 'string' && attrs.width.trim())) {
      extras.width = attrs.width
    }
    if (typeof attrs.height === 'number' || (typeof attrs.height === 'string' && attrs.height.trim())) {
      extras.height = attrs.height
    }
    const data = parsePageBlockData(kind, String(token.content ?? ''), extras)
    return helpers.createNode('editorBlock', { kind, plugin, id, blockId: id, data })
  },

  renderMarkdown: (node) => {
    const kind = String(node.attrs?.kind ?? 'card')
    const stored = String(node.attrs?.plugin ?? '').trim()
    const plugin = stored || getBlockEditor()?.block(kind)?.plugin || ''
    const id = nodePageBlockId(node as unknown as PmNode)
    const data = { ...((node.attrs?.data && typeof node.attrs.data === 'object' ? node.attrs.data : {}) as Record<string, unknown>) }
    return formatPageBlockFence(kind, plugin, data, id)
  },

  markdownTokenizer: {
    name: 'editorBlock',
    level: 'block',
    start(src) {
      return src.match(/^:{3,}(?:editorBlock|pageBlock)/m)?.index ?? -1
    },
    tokenize(src) {
      const taken = takePageBlockFence(src)
      if (!taken) return undefined
      const { kind, plugin, extras, id } = parsePageBlockMeta(taken.header)
      return {
        type: 'editorBlock',
        raw: taken.raw,
        attributes: { kind, plugin, id, ...extras },
        content: taken.body,
      }
    },
  },

  addStorage() {
    return { stop: undefined as undefined | (() => void) }
  },

  addNodeView() {
    return ReactNodeViewRenderer(PageBlockView, {
      className: 'page-block',
      update({ updateProps }) {
        updateProps()
        return true
      },
      stopEvent: ({ event }) => {
        const target = event.target as HTMLElement | null
        if (target?.closest('.page-block-handle, .page-block-handle-grip, [data-drag-handle]')) return false
        if ((event.type === 'dragenter' || event.type === 'dragover' || event.type === 'drop') && this.editor.view.dragging) {
          return false
        }
        if (event.type === 'dragstart' || event.type === 'drag' || event.type === 'dragend') return true
        return Boolean(target?.closest('.page-block, [data-page-block-capture], [data-sandbox], [data-html-sandbox], textarea, input, select, button, canvas, .excalidraw, .cm-editor'))
      },
    })
  },

  addProseMirrorPlugins() {
    return [
      new Plugin({
        key: arrowKey,
        props: {
          handleKeyDown(view, event) {
            return handlePageBlockArrow(view, event)
          },
        },
      }),
      new Plugin({
        key: uniqueFilesKey,
        appendTransaction(transactions, _old, state) {
          if (transactions.some((item) => isRemoteSyncTransaction(item))) return null
          if (!transactions.some((item) => item.docChanged)) return null
          const seen = new Set<string>()
          const dupes: { pos: number; node: PmNode }[] = []
          state.doc.descendants((node, pos) => {
            if (node.type.name !== 'editorBlock') return
            const file = blockFile(node)
            if (!file) return
            const owner = `${String(node.attrs.kind ?? '')}:${file}`
            if (!seen.has(owner)) {
              seen.add(owner)
              return
            }
            dupes.push({ pos, node })
          })
          if (!dupes.length) return null
          let tr = state.tr
          for (const { pos, node } of dupes.slice().sort((a, b) => b.pos - a.pos)) {
            const data = {
              ...((node.attrs.data && typeof node.attrs.data === 'object' ? node.attrs.data : {}) as Record<string, unknown>),
            }
            const from = String(data.file)
            data.file = duplicateAssetPath(from)
            data.cloneFrom = from
            if (typeof data.dataFile === 'string' && data.dataFile.trim()) {
              const fromData = data.dataFile
              data.dataFile = duplicateAssetPath(fromData)
              data.cloneDataFrom = fromData
            }
            tr = tr.setNodeMarkup(pos, undefined, { ...node.attrs, data })
          }
          return tr
        },
      }),
    ]
  },

  onCreate() {
    const editor = this.editor
    let refreshQueued = false
    const stop = getBlockEditor()?.subscribe(() => {
      if (refreshQueued || editor.isDestroyed) return
      refreshQueued = true
      queueMicrotask(() => {
        refreshQueued = false
        if (editor.isDestroyed) return
        editor.view.dispatch(editor.state.tr.setMeta(metaKey, true))
      })
    })
    this.storage.stop = stop
  },

  onDestroy() {
    this.storage.stop?.()
  },
})
