import { Extension } from '@tiptap/core'
import type { Editor } from '@tiptap/core'
import type { Node as PmNode } from '@tiptap/pm/model'
import { Plugin, PluginKey } from '@tiptap/pm/state'
import { Decoration, DecorationSet } from '@tiptap/pm/view'

export const AGENT_EDIT_PLUGIN = new PluginKey('page-agent-edit')

const FADE_MS = 8000

export type AgentEditRange = { from: number; to: number }

type AgentEditMeta = { ranges: AgentEditRange[]; token: number } | { clear: true; token?: number }

function normalizeRanges(ranges: readonly AgentEditRange[], size: number): AgentEditRange[] {
  const sorted = ranges
    .map((r) => ({ from: Math.min(Math.max(0, r.from), size), to: Math.min(Math.max(0, r.to), size) }))
    .filter((r) => r.to > r.from)
    .sort((a, b) => a.from - b.from || a.to - b.to)
  const merged: AgentEditRange[] = []
  for (const r of sorted) {
    const last = merged[merged.length - 1]
    if (last && r.from <= last.to) {
      if (r.to > last.to) last.to = r.to
    } else {
      merged.push(r)
    }
  }
  return merged
}

function rangesDecos(doc: PmNode, ranges: readonly AgentEditRange[]) {
  const size = doc.content.size
  const merged = normalizeRanges(ranges, size)
  if (!merged.length) return DecorationSet.empty
  const decos: Decoration[] = []
  for (const range of merged) {
    doc.nodesBetween(range.from, range.to, (node, pos) => {
      if (!node.isTextblock) return
      const start = Math.max(range.from, pos + 1)
      const end = Math.min(range.to, pos + node.nodeSize - 1)
      if (end > start) decos.push(Decoration.inline(start, end, { class: 'page-agent-edit' }))
    })
  }
  return decos.length ? DecorationSet.create(doc, decos) : DecorationSet.empty
}

export const pageAgentEdit = Extension.create({
  name: 'pageAgentEdit',
  addProseMirrorPlugins() {
    return [
      new Plugin({
        key: AGENT_EDIT_PLUGIN,
        state: {
          init: () => ({ set: DecorationSet.empty, token: 0 }),
          apply(tr, prev: { set: DecorationSet; token: number }) {
            const meta = tr.getMeta(AGENT_EDIT_PLUGIN) as AgentEditMeta | undefined
            if (meta && 'clear' in meta) {
              if (meta.token != null && meta.token !== prev.token) return prev
              return { set: DecorationSet.empty, token: prev.token }
            }
            if (meta && 'ranges' in meta) {
              return { set: rangesDecos(tr.doc, meta.ranges), token: meta.token }
            }
            if (tr.docChanged) return { set: prev.set.map(tr.mapping, tr.doc), token: prev.token }
            return prev
          },
        },
        props: {
          decorations(state) {
            return AGENT_EDIT_PLUGIN.getState(state)?.set
          },
        },
      }),
    ]
  },
})

const fadeTimers = new WeakMap<Editor, number>()

export function applyAgentEditMark(
  editor: Editor,
  input: AgentEditRange | readonly AgentEditRange[] | null,
) {
  if (editor.isDestroyed || !input) return false
  const ranges = (Array.isArray(input) ? input : [input]).filter((r) => r && r.to > r.from)
  if (!ranges.length) return false
  const token = Date.now()
  editor.view.dispatch(editor.state.tr.setMeta(AGENT_EDIT_PLUGIN, { ranges, token }))
  if (typeof window === 'undefined') return true
  const prev = fadeTimers.get(editor)
  if (prev) window.clearTimeout(prev)
  const id = window.setTimeout(() => {
    if (editor.isDestroyed) return
    editor.view.dispatch(editor.state.tr.setMeta(AGENT_EDIT_PLUGIN, { clear: true, token }))
  }, FADE_MS)
  fadeTimers.set(editor, id)
  return true
}
