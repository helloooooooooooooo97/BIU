import { Extension, type Editor } from '@tiptap/core'
import { Plugin, PluginKey } from '@tiptap/pm/state'
import type { Node } from '@tiptap/pm/model'
import { Decoration, DecorationSet, type EditorView } from '@tiptap/pm/view'
import { nodeBlockId } from './block-id.ts'
import type { PageSort } from './editor-view-state.ts'
import { getActiveRecordLayout } from '@biu/core-file-system/record-layouts'
import { subscribeRecordViewCatalog } from '@biu/core-file-system/record-view-catalog'
import {
  createMountedHostViewTracker,
  EDITOR_RECORD_CONTEXT_META,
  EMPTY_RECORD_CONTEXT,
  isEditorAlive,
  normalizeRecordContext,
  readHostFromMountedView,
  resolvePluginRecordContext,
  type EditorRecordContext,
} from './editor-record-context.ts'

export { EDITOR_RECORD_CONTEXT_META, type EditorRecordContext }

type FilterMeta = true | { refresh?: boolean; context?: Partial<EditorRecordContext> | null }

type FilterPluginState = {
  decos: DecorationSet
  context: EditorRecordContext
  explicit: boolean
  resolved: boolean
}

const key = new PluginKey<FilterPluginState>('page-filter')

export function tryReadHostFromMountedView(editor: Editor | null | undefined): EditorRecordContext {
  const storage = (editor?.storage as { pageFilter?: { mountedView?: EditorView | null } } | undefined)?.pageFilter
  return readHostFromMountedView(editor, storage?.mountedView)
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
    const offCatalog = subscribeRecordViewCatalog(onView)
    this.storage.stop = () => {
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
            context: EMPTY_RECORD_CONTEXT,
            explicit: false,
            resolved: false,
          }),
          apply(tr, old, _oldState, state): FilterPluginState {
            const meta = tr.getMeta(key) as FilterMeta | undefined
            const sharedCtx = tr.getMeta(EDITOR_RECORD_CONTEXT_META) as
              | Partial<EditorRecordContext>
              | null
              | undefined

            const { context, explicit, resolved } = resolvePluginRecordContext(
              old,
              meta,
              sharedCtx,
              storage.mountedView?.dom,
            )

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
          return createMountedHostViewTracker(editor, storage, key, editorView)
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
