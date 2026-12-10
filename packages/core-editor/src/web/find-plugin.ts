import { Extension } from '@tiptap/core'
import type { Editor } from '@tiptap/core'
import type { Node } from '@tiptap/pm/model'
import { Plugin, PluginKey, NodeSelection, TextSelection } from '@tiptap/pm/state'
import { Decoration, DecorationSet } from '@tiptap/pm/view'
import { scrollOutlineTarget } from './scroll-outline.ts'
import { resolveOutlineBlock } from './content-jump.ts'
import { findInPmDoc, wrapFindIndex } from './find-ranges.ts'

export const FIND_PLUGIN = new PluginKey('page-find')

type FindMeta = {
  query: string
  index: number
  hits?: ReturnType<typeof findInPmDoc>
  refresh?: boolean
}

type FindPluginState = {
  query: string
  index: number
  set: DecorationSet
  stale: boolean
}

/** 超过该顶层块数时，文档编辑期间先 map 既有高亮装饰，再防抖重搜，避免大文档打字每键全扫。 */
const LARGE_FIND_DEBOUNCE_BLOCKS = 40
const FIND_REFRESH_DEBOUNCE_MS = 120
/** 单次最多渲染的查找高亮装饰数量（围绕当前命中窗口裁剪，避免万级命中拖慢查找与键入 map）。 */
const MAX_FIND_DECORATIONS = 200

function decorationsFromHits(doc: Node, hits: ReturnType<typeof findInPmDoc>, index: number) {
  if (!hits.length) return DecorationSet.empty
  const current = wrapFindIndex(index, hits.length)
  let sliceStart = 0
  let sliceEnd = hits.length
  if (hits.length > MAX_FIND_DECORATIONS) {
    const half = Math.floor(MAX_FIND_DECORATIONS / 2)
    sliceStart = Math.max(0, Math.min(hits.length - MAX_FIND_DECORATIONS, current - half))
    sliceEnd = sliceStart + MAX_FIND_DECORATIONS
  }
  const decos: Decoration[] = []
  for (let i = sliceStart; i < sliceEnd; i += 1) {
    const hit = hits[i]!
    const cls = i === current ? 'page-find-hit is-current' : 'page-find-hit'
    decos.push(hit.node ? Decoration.node(hit.from, hit.to, { class: cls }) : Decoration.inline(hit.from, hit.to, { class: cls }))
  }
  return DecorationSet.create(doc, decos)
}

export const pageFind = Extension.create({
  name: 'pageFind',
  addProseMirrorPlugins() {
    return [
      new Plugin<FindPluginState>({
        key: FIND_PLUGIN,
        state: {
          init: () => ({ query: '', index: 0, set: DecorationSet.empty, stale: false }),
          apply(tr, prev) {
            const meta = tr.getMeta(FIND_PLUGIN) as FindMeta | undefined
            if (!meta && !tr.docChanged) return prev
            const query = meta?.query ?? prev.query
            if (!query.trim()) {
              if (!prev.query && prev.set === DecorationSet.empty && !prev.stale) return prev
              return { query: '', index: 0, set: DecorationSet.empty, stale: false }
            }
            if (!meta && tr.docChanged && tr.doc.childCount > LARGE_FIND_DEBOUNCE_BLOCKS) {
              return {
                query,
                index: prev.index,
                set: prev.set.map(tr.mapping, tr.doc),
                stale: true,
              }
            }
            const hits = meta?.hits ?? findInPmDoc(tr.doc, query)
            const index = wrapFindIndex(meta?.index ?? prev.index, hits.length)
            return { query, index, set: decorationsFromHits(tr.doc, hits, index), stale: false }
          },
        },
        view(editorView) {
          let timer: ReturnType<typeof setTimeout> | null = null
          const clear = () => {
            if (timer != null) {
              clearTimeout(timer)
              timer = null
            }
          }
          return {
            update(view) {
              const state = FIND_PLUGIN.getState(view.state)
              if (!state?.stale || !state.query.trim()) {
                clear()
                return
              }
              clear()
              timer = setTimeout(() => {
                timer = null
                if (editorView.isDestroyed) return
                const latest = FIND_PLUGIN.getState(editorView.state)
                if (!latest?.stale || !latest.query.trim()) return
                editorView.dispatch(
                  editorView.state.tr.setMeta(FIND_PLUGIN, {
                    query: latest.query,
                    index: latest.index,
                    refresh: true,
                  } satisfies FindMeta),
                )
              }, FIND_REFRESH_DEBOUNCE_MS)
            },
            destroy() {
              clear()
            },
          }
        },
        props: {
          decorations(state) {
            return FIND_PLUGIN.getState(state)?.set
          },
          handleScrollToSelection(view) {
            const query = FIND_PLUGIN.getState(view.state)?.query
            return Boolean(String(query ?? '').trim())
          },
        },
      }),
    ]
  },
})

export function applyEditorFind(editor: Editor, query: string, index: number) {
  if (!query.trim()) {
    const prev = FIND_PLUGIN.getState(editor.state)
    if (!prev || (!prev.query && prev.set === DecorationSet.empty && !prev.stale)) {
      return { total: 0, index: 0 }
    }
  }
  const hits = findInPmDoc(editor.state.doc, query)
  const total = hits.length
  const i = wrapFindIndex(index, total)
  const tr = editor.state.tr.setMeta(FIND_PLUGIN, { query, index: i, hits } satisfies FindMeta)
  if (total) {
    const hit = hits[i]!
    if (hit.node) tr.setSelection(NodeSelection.create(editor.state.doc, hit.from))
    else tr.setSelection(TextSelection.create(editor.state.doc, hit.from))
  }
  editor.view.dispatch(tr)
  if (total) scrollFindLikeOutline(editor, hits[i]!.from)
  return { total, index: i }
}

/** 和悬浮目录 / content-jump 一样：滚详情里的块，而不是 PM 自带的 scrollIntoView。 */
function scrollFindLikeOutline(editor: Editor, pos: number) {
  try {
    const block = resolveOutlineBlock(editor, pos)
    if (!block) return
    const run = () => scrollOutlineTarget(block)
    run()
    if (typeof requestAnimationFrame === 'function') {
      requestAnimationFrame(() => requestAnimationFrame(run))
    }
  } catch {
    /* jsdom 没有 layout */
  }
}
