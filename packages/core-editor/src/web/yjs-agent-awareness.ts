import { Extension } from '@tiptap/core'
import type { Fragment, Node as PmNode } from '@tiptap/pm/model'
import { Plugin, PluginKey, type EditorState, type Transaction } from '@tiptap/pm/state'
import { DecorationSet, type EditorView } from '@tiptap/pm/view'
import { yCursorPlugin, yCursorPluginKey, ySyncPluginKey } from '@tiptap/y-tiptap'
import type { Awareness } from 'y-protocols/awareness'
import type * as Y from 'yjs'
import { applyAgentEditMark, type AgentEditRange } from './agent-edit-plugin.ts'
import { tEditor } from './locales/index.ts'

export const YJS_AGENT_HIGHLIGHT_PLUGIN = new PluginKey('yjs-agent-highlight')

export type YjsAwarenessUser = {
  name: string
  color: string
}

export type YjsAgentHighlightOptions = {
  /** Yjs transaction origin tag treated as an Agent edit (default: `'agent'`). */
  agentOrigin?: string
}

/**
 * Returns true if at least one remote client (different from `awareness.clientID`)
 * currently has a non-null awareness state.
 */
export function hasRemoteAwarenessCollaborators(awareness: Awareness): boolean {
  const localId = awareness.clientID
  for (const [clientId, state] of awareness.getStates()) {
    if (clientId !== localId && state != null) {
      return true
    }
  }
  return false
}

function blockIdOf(node: PmNode): string | null {
  const raw = node.attrs?.blockId
  return typeof raw === 'string' && raw.length > 0 ? raw : null
}

function collectBlockDiffRanges(
  oldNode: PmNode,
  newNode: PmNode,
  newNodePos: number,
  out: AgentEditRange[],
): void {
  if (oldNode.eq(newNode)) return

  if (newNode.isTextblock) {
    const contentStart = newNodePos + 1
    const contentEnd = newNodePos + newNode.nodeSize - 1
    if (contentEnd <= contentStart) return

    if (oldNode.type === newNode.type) {
      const diffStart = oldNode.content.findDiffStart(newNode.content)
      if (diffStart !== null) {
        const diffEnd = oldNode.content.findDiffEnd(newNode.content)
        const from = contentStart + diffStart
        const to = diffEnd ? contentStart + diffEnd.b : contentEnd
        if (to > from) {
          out.push({ from, to })
          return
        }
        // Pure deletion inside the block: nothing added to highlight
        return
      }
    }
    // Same text content with changed node type/attrs: highlight the block's text
    out.push({ from: contentStart, to: contentEnd })
    return
  }

  // Container block (e.g. list, blockquote, table, columns): diff children recursively
  if (oldNode.type === newNode.type) {
    collectFragmentDiffRanges(oldNode.content, newNode.content, newNodePos + 1, out)
    return
  }

  if (newNode.nodeSize > 2) {
    out.push({ from: newNodePos, to: newNodePos + newNode.nodeSize })
  }
}

function collectFragmentDiffRanges(
  oldFrag: Fragment,
  newFrag: Fragment,
  baseOffset: number,
  out: AgentEditRange[],
): void {
  const oldCount = oldFrag.childCount
  const newCount = newFrag.childCount

  let start = 0
  let prefixOffset = 0
  while (start < oldCount && start < newCount && oldFrag.child(start).eq(newFrag.child(start))) {
    prefixOffset += newFrag.child(start).nodeSize
    start += 1
  }

  let oldEnd = oldCount
  let newEnd = newCount
  while (
    oldEnd > start &&
    newEnd > start &&
    oldFrag.child(oldEnd - 1).eq(newFrag.child(newEnd - 1))
  ) {
    oldEnd -= 1
    newEnd -= 1
  }

  if (start === oldEnd && start === newEnd) return

  // Index old middle children by blockId when present so disjoint edits skip unchanged blocks
  const oldByBlockId = new Map<string, PmNode>()
  for (let i = start; i < oldEnd; i += 1) {
    const child = oldFrag.child(i)
    const id = blockIdOf(child)
    if (id && !oldByBlockId.has(id)) {
      oldByBlockId.set(id, child)
    }
  }

  const sameLengthMiddle = oldEnd - start === newEnd - start
  let pos = baseOffset + prefixOffset

  for (let i = start; i < newEnd; i += 1) {
    const newChild = newFrag.child(i)
    const id = blockIdOf(newChild)
    const matchedOld =
      (id ? oldByBlockId.get(id) : undefined) ??
      (sameLengthMiddle ? oldFrag.child(i) : undefined)

    if (matchedOld) {
      if (!matchedOld.eq(newChild)) {
        collectBlockDiffRanges(matchedOld, newChild, pos, out)
      }
    } else if (newChild.nodeSize > 0) {
      out.push({ from: pos, to: pos + newChild.nodeSize })
    }
    pos += newChild.nodeSize
  }
}

function extractChangedRangesFromTransaction(tr: Transaction): AgentEditRange[] {
  if (!tr.docChanged) return []
  const ranges: AgentEditRange[] = []
  collectFragmentDiffRanges(tr.before.content, tr.doc.content, 0, ranges)
  return ranges
}

function isYjsSyncOriginTransaction(tr: Transaction): boolean {
  const meta = (tr.getMeta(ySyncPluginKey) ?? tr.getMeta('y-sync$')) as
    | { isChangeOrigin?: boolean }
    | undefined
  return Boolean(meta && meta.isChangeOrigin)
}

/**
 * TipTap extension that bridges Yjs `'agent'`-originated updates directly into
 * `pageAgentEdit` (`applyAgentEditMark`) with exact changed document ranges.
 */
export function createYjsAgentHighlightExtension(opts?: YjsAgentHighlightOptions) {
  const agentOrigin = opts?.agentOrigin ?? 'agent'

  return Extension.create({
    name: 'yjsAgentHighlight',

    addProseMirrorPlugins() {
      const editor = this.editor
      const txStack: Array<{ origin: unknown; ranges: AgentEditRange[] }> = []

      return [
        new Plugin({
          key: YJS_AGENT_HIGHLIGHT_PLUGIN,
          state: {
            init: () => null,
            apply(tr) {
              if (!tr.docChanged) return null
              if (!isYjsSyncOriginTransaction(tr)) return null
              const active = txStack[txStack.length - 1]
              if (!active || active.origin !== agentOrigin) return null

              const changed = extractChangedRangesFromTransaction(tr)
              if (changed.length > 0) {
                active.ranges.push(...changed)
              }
              return null
            },
          },
          view(view) {
            const syncState = ySyncPluginKey.getState(view.state)
            const ydoc = syncState?.doc as Y.Doc | undefined
            if (!ydoc) return {}

            const onBeforeTransaction = (ytr: Y.Transaction) => {
              txStack.push({ origin: ytr.origin, ranges: [] })
            }

            const onAfterTransaction = (_ytr: Y.Transaction) => {
              const frame = txStack.pop()
              if (!frame || frame.origin !== agentOrigin || frame.ranges.length === 0) return
              if (editor.isDestroyed) return
              applyAgentEditMark(editor, frame.ranges)
            }

            ydoc.on('beforeTransaction', onBeforeTransaction)
            ydoc.on('afterTransaction', onAfterTransaction)

            return {
              destroy() {
                ydoc.off('beforeTransaction', onBeforeTransaction)
                ydoc.off('afterTransaction', onAfterTransaction)
                txStack.length = 0
              },
            }
          },
        }),
      ]
    },
  })
}

function buildCollaboratorCursor(user: { name?: string; color?: string }): HTMLElement {
  const color = typeof user.color === 'string' && user.color ? user.color : '#2563eb'
  const name = typeof user.name === 'string' && user.name.trim() ? user.name.trim() : tEditor('collab.collaboratorFallback')
  const cursor = document.createElement('span')
  cursor.classList.add('ProseMirror-yjs-cursor')
  cursor.style.setProperty('--biu-collab-color', color)
  cursor.style.borderColor = color
  const label = document.createElement('div')
  label.className = 'ProseMirror-yjs-cursor-label'
  label.style.backgroundColor = color
  label.textContent = name
  cursor.appendChild(document.createTextNode('\u2060'))
  cursor.appendChild(label)
  cursor.appendChild(document.createTextNode('\u2060'))
  return cursor
}

function buildCollaboratorSelection(user: { color?: string }) {
  const color = typeof user.color === 'string' && user.color ? user.color : '#2563eb'
  return {
    class: 'ProseMirror-yjs-selection',
    style: `--biu-collab-color: ${color}; background-color: color-mix(in srgb, ${color} var(--biu-collab-sel-alpha, 20%), transparent)`,
  }
}

/**
 * TipTap extension wrapping `yCursorPlugin(awareness)` so that remote cursor
 * and selection decorations render ONLY when at least one remote collaborator
 * is present in `awareness` (zero overhead in solo editing mode).
 */
export function createYjsAwarenessCursorExtension(
  awareness: Awareness,
  user?: YjsAwarenessUser,
) {
  return Extension.create({
    name: 'yjsAwarenessCursor',

    onCreate() {
      if (user) {
        awareness.setLocalStateField('user', {
          name: user.name,
          color: user.color,
        })
      }
    },

    addProseMirrorPlugins() {
      const basePlugin = yCursorPlugin(awareness, {
        cursorBuilder: buildCollaboratorCursor,
        selectionBuilder: buildCollaboratorSelection,
      })
      const baseStateSpec = basePlugin.spec.state
      const baseViewSpec = basePlugin.spec.view

      return [
        new Plugin<DecorationSet>({
          key: yCursorPluginKey,
          state: {
            init(config, state) {
              if (!hasRemoteAwarenessCollaborators(awareness) || !baseStateSpec) {
                return DecorationSet.empty
              }
              return baseStateSpec.init(config, state)
            },
            apply(tr, prevState, oldState, newState) {
              if (!hasRemoteAwarenessCollaborators(awareness) || !baseStateSpec) {
                return DecorationSet.empty
              }
              return baseStateSpec.apply(tr, prevState, oldState, newState)
            },
          },
          props: {
            decorations(state) {
              if (!hasRemoteAwarenessCollaborators(awareness)) {
                return DecorationSet.empty
              }
              return yCursorPluginKey.getState(state) ?? DecorationSet.empty
            },
          },
          view(view: EditorView) {
            let remoteActive = hasRemoteAwarenessCollaborators(awareness)
            let activeBaseView: {
              update?: (v: EditorView, prevState: EditorState) => void
              destroy?: () => void
            } | null = null

            const triggerDecorationRefresh = () => {
              if (view.isDestroyed) return
              try {
                view.dispatch(
                  view.state.tr.setMeta(yCursorPluginKey, { awarenessUpdated: true }),
                )
              } catch {
                /* ignore if view is mid-teardown */
              }
            }

            const activateBaseView = () => {
              if (activeBaseView || !baseViewSpec) return
              activeBaseView = baseViewSpec(view) ?? null
              activeBaseView?.update?.(view, view.state)
            }

            const deactivateBaseView = () => {
              if (!activeBaseView) return
              const prev = activeBaseView
              activeBaseView = null
              try {
                prev.destroy?.()
              } catch {
                /* ignore */
              }
            }

            if (remoteActive) {
              activateBaseView()
              queueMicrotask(() => {
                if (remoteActive) triggerDecorationRefresh()
              })
            }

            const onAwarenessChange = () => {
              const nowRemote = hasRemoteAwarenessCollaborators(awareness)
              if (nowRemote && !remoteActive) {
                remoteActive = true
                activateBaseView()
                triggerDecorationRefresh()
              } else if (!nowRemote && remoteActive) {
                remoteActive = false
                deactivateBaseView()
                triggerDecorationRefresh()
              }
            }

            awareness.on('change', onAwarenessChange)

            return {
              update(v, prevState) {
                if (!remoteActive) return
                activeBaseView?.update?.(v, prevState)
              },
              destroy() {
                awareness.off('change', onAwarenessChange)
                remoteActive = false
                deactivateBaseView()
              },
            }
          },
        }),
      ]
    },
  })
}
