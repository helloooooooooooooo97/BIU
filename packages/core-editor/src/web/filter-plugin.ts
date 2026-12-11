import { Extension, type Editor } from '@tiptap/core'
import { Plugin, PluginKey } from '@tiptap/pm/state'
import type { Node } from '@tiptap/pm/model'
import { Decoration, DecorationSet, type EditorView } from '@tiptap/pm/view'
import { nodeBlockId } from './block-id.ts'
import { PAGE_VIEW_EVENT, type PageSort } from './editor-view-state.ts'
import { getActiveRecordLayout } from '@biu/core-file-system/record-layouts'
import { subscribeRecordViewCatalog } from '@biu/core-file-system/record-view-catalog'

export type EditorRecordContext = {
  collection: string
  recordId: string
}

export const EDITOR_RECORD_CONTEXT_META = 'editor-record-context'

type FilterMeta = true | { refresh?: boolean; context?: Partial<EditorRecordContext> | null }

type FilterPluginState = {
  decos: DecorationSet
  context: EditorRecordContext
  explicit: boolean
  resolved: boolean
}

const EMPTY_CONTEXT: EditorRecordContext = { collection: '', recordId: '' }
const key = new PluginKey<FilterPluginState>('page-filter')

function normalizeRecordContext(ctx: Partial<EditorRecordContext> | null | undefined): EditorRecordContext {
  if (!ctx || typeof ctx !== 'object') return EMPTY_CONTEXT
  return {
    collection: String(ctx.collection ?? ''),
    recordId: String(ctx.recordId ?? ''),
  }
}

function hostFromElement(dom: unknown): { collection: string; recordId: string; connected: boolean } {
  if (typeof HTMLElement === 'undefined' || !(dom instanceof HTMLElement)) {
    return { collection: '', recordId: '', connected: false }
  }
  const connected = dom.isConnected
  const host = dom.closest('[data-page-record]')
  if (!(host instanceof HTMLElement)) return { collection: '', recordId: '', connected }
  const raw = String(host.dataset.pagePath ?? '')
  const rest = raw.replace(/^\/+/, '').replace(/\/+$/, '')
  const slash = rest.indexOf('/')
  const name = slash < 0 ? rest : rest.slice(0, slash)
  return {
    recordId: host.dataset.pageRecord ?? '',
    collection: name ? `/${name}` : '',
    connected,
  }
}

function isEditorAlive(editor: Editor | null | undefined): editor is Editor {
  if (!editor) return false
  if ((editor as unknown as { destroyed?: boolean }).destroyed) return false
  if (!editor.schema) return false
  try {
    return !editor.view.isDestroyed
  } catch {
    return false
  }
}

export function tryReadHostFromMountedView(editor: Editor | null | undefined): EditorRecordContext {
  if (!isEditorAlive(editor)) return EMPTY_CONTEXT
  const storage = (editor.storage as { pageFilter?: { mountedView?: EditorView | null } } | undefined)?.pageFilter
  if (storage?.mountedView) {
    const host = hostFromElement(storage.mountedView.dom)
    return { collection: host.collection, recordId: host.recordId }
  }
  if ((editor as { isMounted?: boolean }).isMounted === false) return EMPTY_CONTEXT
  try {
    const dom = (editor.view as { dom?: unknown } | null | undefined)?.dom
    const host = hostFromElement(dom)
    return { collection: host.collection, recordId: host.recordId }
  } catch {
    return EMPTY_CONTEXT
  }
}

export function setEditorFilterContext(
  editor: Editor | null | undefined,
  ctx: Partial<EditorRecordContext> | null,
): boolean {
  if (!isEditorAlive(editor)) return false
  try {
    const next = ctx === null ? null : normalizeRecordContext(ctx)
    editor.view.dispatch(editor.state.tr.setMeta(key, { context: next } satisfies FilterMeta))
    return true
  } catch {
    return false
  }
}

function blockLabel(node: Node) {
  return node.textContent.replace(/\s+/g, ' ').trim() || node.type.name
}

export function comparePageBlocks(
  a: { kind: string; label: string },
  b: { kind: string; label: string },
  sort: PageSort,
) {
  if (sort === 'title-desc') return b.label.localeCompare(a.label, 'zh')
  if (sort === 'title-asc') return a.label.localeCompare(b.label, 'zh')
  if (sort === 'kind') return a.kind.localeCompare(b.kind) || a.label.localeCompare(b.label, 'zh')
  return 0
}

function decorations(doc: Node, collection: string, recordId: string) {
  const view = getActiveRecordLayout(collection, recordId)
  const kinds = view.filterKinds
  const allow = kinds.length ? new Set(kinds) : null
  if (!allow && view.sort === 'doc') return DecorationSet.empty
  const decos: Decoration[] = []
  const ranked: { pos: number; size: number; kind: string; label: string; id: string }[] = []
  doc.forEach((node, pos) => {
    if (allow && !allow.has(node.type.name)) {
      decos.push(Decoration.node(pos, pos + node.nodeSize, { class: 'page-block-is-hidden' }))
    }
    ranked.push({
      pos,
      size: node.nodeSize,
      kind: node.type.name,
      label: blockLabel(node),
      id: nodeBlockId(node),
    })
  })
  if (view.sort !== 'doc') {
    ranked.sort((a, b) => comparePageBlocks(a, b, view.sort) || a.id.localeCompare(b.id) || a.pos - b.pos)
    ranked.forEach((item, index) => {
      decos.push(
        Decoration.node(item.pos, item.pos + item.size, {
          class: 'page-block-is-sorted',
          style: `order:${index}`,
        }),
      )
    })
  }
  if (!decos.length) return DecorationSet.empty
  return DecorationSet.create(doc, decos)
}

export const pageFilter = Extension.create({
  name: 'pageFilter',
  addStorage() {
    return {
      stop: undefined as undefined | (() => void),
      mountedView: null as EditorView | null,
    }
  },
  onCreate() {
    const editor = this.editor
    const onView = () => {
      if (!isEditorAlive(editor)) return
      try {
        editor.view.dispatch(editor.state.tr.setMeta(key, { refresh: true } satisfies FilterMeta))
      } catch {
        /* editor view may not be mounted yet */
      }
    }
    if (typeof window !== 'undefined') window.addEventListener(PAGE_VIEW_EVENT, onView)
    const offCatalog = subscribeRecordViewCatalog(onView)
    this.storage.stop = () => {
      if (typeof window !== 'undefined') window.removeEventListener(PAGE_VIEW_EVENT, onView)
      offCatalog()
    }
  },
  onDestroy() {
    this.storage.mountedView = null
    this.storage.stop?.()
  },
  addProseMirrorPlugins() {
    const editor = this.editor
    const storage = this.storage
    return [
      new Plugin<FilterPluginState>({
        key,
        state: {
          init: (): FilterPluginState => ({
            decos: DecorationSet.empty,
            context: EMPTY_CONTEXT,
            explicit: false,
            resolved: false,
          }),
          apply(tr, old, _oldState, state): FilterPluginState {
            const meta = tr.getMeta(key) as FilterMeta | undefined
            const sharedCtx = tr.getMeta(EDITOR_RECORD_CONTEXT_META) as
              | Partial<EditorRecordContext>
              | null
              | undefined

            let context = old.context
            let explicit = old.explicit
            let resolved = old.resolved

            if (meta && typeof meta === 'object' && 'context' in meta) {
              if (meta.context === null) {
                explicit = false
                const mounted = hostFromElement(storage.mountedView?.dom)
                context = { collection: mounted.collection, recordId: mounted.recordId }
                resolved = mounted.connected
              } else {
                explicit = true
                context = normalizeRecordContext(meta.context)
                resolved = true
              }
            } else if (sharedCtx !== undefined) {
              if (sharedCtx === null) {
                explicit = false
                const mounted = hostFromElement(storage.mountedView?.dom)
                context = { collection: mounted.collection, recordId: mounted.recordId }
                resolved = mounted.connected
              } else {
                explicit = true
                context = normalizeRecordContext(sharedCtx)
                resolved = true
              }
            } else if (!old.explicit) {
              const mounted = hostFromElement(storage.mountedView?.dom)
              context = { collection: mounted.collection, recordId: mounted.recordId }
              resolved = mounted.connected
            }

            const contextChanged =
              context.collection !== old.context.collection || context.recordId !== old.context.recordId

            if (tr.docChanged || meta || sharedCtx !== undefined || contextChanged) {
              return {
                decos: decorations(state.doc, context.collection, context.recordId),
                context,
                explicit,
                resolved,
              }
            }

            const decos = old.decos === DecorationSet.empty ? old.decos : old.decos.map(tr.mapping, tr.doc)
            if (decos === old.decos && resolved === old.resolved && explicit === old.explicit) return old
            return { decos, context, explicit, resolved }
          },
        },
        view(editorView) {
          storage.mountedView = editorView
          let syncScheduled = false
          const scheduleHostSync = (view: EditorView) => {
            if (syncScheduled || editor.isDestroyed) return
            const cur = key.getState(view.state)
            if (!cur || cur.explicit) return
            const mounted = hostFromElement(view.dom)
            if (
              mounted.recordId === cur.context.recordId &&
              mounted.collection === cur.context.collection &&
              mounted.connected === cur.resolved
            ) {
              return
            }
            syncScheduled = true
            queueMicrotask(() => {
              syncScheduled = false
              if (editor.isDestroyed || storage.mountedView !== view) return
              try {
                view.dispatch(view.state.tr.setMeta(key, { refresh: true } satisfies FilterMeta))
              } catch {
                /* ignore if view unmounted before microtask ran */
              }
            })
          }
          scheduleHostSync(editorView)
          return {
            update(view) {
              storage.mountedView = view
              scheduleHostSync(view)
            },
            destroy() {
              if (storage.mountedView === editorView) storage.mountedView = null
            },
          }
        },
        props: {
          decorations(state) {
            return key.getState(state)?.decos ?? DecorationSet.empty
          },
        },
      }),
    ]
  },
})
