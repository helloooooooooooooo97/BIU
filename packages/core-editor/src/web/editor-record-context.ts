import type { Editor } from '@tiptap/core'
import type { PluginKey } from '@tiptap/pm/state'
import type { EditorView } from '@tiptap/pm/view'

export type EditorRecordContext = {
  collection: string
  recordId: string
}

export const EDITOR_RECORD_CONTEXT_META = 'editor-record-context'

export const EMPTY_RECORD_CONTEXT: EditorRecordContext = { collection: '', recordId: '' }

export type ResolvedRecordContextState = {
  context: EditorRecordContext
  explicit: boolean
  resolved: boolean
}

export function normalizeRecordContext(ctx: Partial<EditorRecordContext> | null | undefined): EditorRecordContext {
  if (!ctx || typeof ctx !== 'object') return EMPTY_RECORD_CONTEXT
  return {
    collection: String(ctx.collection ?? ''),
    recordId: String(ctx.recordId ?? ''),
  }
}

export function hostFromElement(dom: unknown): { collection: string; recordId: string; connected: boolean } {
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

export function isEditorAlive(editor: Editor | null | undefined): editor is Editor {
  if (!editor) return false
  if ((editor as unknown as { destroyed?: boolean }).destroyed) return false
  if (!editor.schema) return false
  try {
    return !editor.view.isDestroyed
  } catch {
    return false
  }
}

export function readHostFromMountedView(
  editor: Editor | null | undefined,
  mountedView: EditorView | null | undefined,
): EditorRecordContext {
  if (!isEditorAlive(editor)) return EMPTY_RECORD_CONTEXT
  if (mountedView) {
    const host = hostFromElement(mountedView.dom)
    return { collection: host.collection, recordId: host.recordId }
  }
  if ((editor as { isMounted?: boolean }).isMounted === false) return EMPTY_RECORD_CONTEXT
  try {
    const dom = (editor.view as { dom?: unknown } | null | undefined)?.dom
    const host = hostFromElement(dom)
    return { collection: host.collection, recordId: host.recordId }
  } catch {
    return EMPTY_RECORD_CONTEXT
  }
}

export function resolvePluginRecordContext(
  old: ResolvedRecordContextState,
  meta: unknown,
  sharedCtx: Partial<EditorRecordContext> | null | undefined,
  mountedDom: unknown,
): ResolvedRecordContextState {
  if (meta && typeof meta === 'object' && 'context' in meta) {
    const metaCtx = (meta as { context?: Partial<EditorRecordContext> | null }).context
    if (metaCtx === null) {
      const mounted = hostFromElement(mountedDom)
      return {
        context: { collection: mounted.collection, recordId: mounted.recordId },
        explicit: false,
        resolved: mounted.connected,
      }
    }
    return {
      context: normalizeRecordContext(metaCtx),
      explicit: true,
      resolved: true,
    }
  }
  if (sharedCtx !== undefined) {
    if (sharedCtx === null) {
      const mounted = hostFromElement(mountedDom)
      return {
        context: { collection: mounted.collection, recordId: mounted.recordId },
        explicit: false,
        resolved: mounted.connected,
      }
    }
    return {
      context: normalizeRecordContext(sharedCtx),
      explicit: true,
      resolved: true,
    }
  }
  if (!old.explicit) {
    const mounted = hostFromElement(mountedDom)
    return {
      context: { collection: mounted.collection, recordId: mounted.recordId },
      explicit: false,
      resolved: mounted.connected,
    }
  }
  return {
    context: old.context,
    explicit: old.explicit,
    resolved: old.resolved,
  }
}

export function createMountedHostViewTracker<TState extends ResolvedRecordContextState>(
  editor: Editor,
  storage: { mountedView: EditorView | null },
  pluginKey: PluginKey<TState>,
  editorView: EditorView,
) {
  storage.mountedView = editorView
  let syncScheduled = false
  const scheduleHostSync = (view: EditorView) => {
    if (syncScheduled || editor.isDestroyed) return
    const cur = pluginKey.getState(view.state)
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
        view.dispatch(view.state.tr.setMeta(pluginKey, { refresh: true }))
      } catch {
        /* ignore if view unmounted before microtask ran */
      }
    })
  }
  scheduleHostSync(editorView)
  return {
    update(view: EditorView) {
      storage.mountedView = view
      scheduleHostSync(view)
    },
    destroy() {
      if (storage.mountedView === editorView) storage.mountedView = null
    },
  }
}
