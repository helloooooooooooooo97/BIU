import { Extension } from '@tiptap/core'
import type { Node as PmNode } from '@tiptap/pm/model'
import { Plugin, PluginKey, type EditorState } from '@tiptap/pm/state'
import { ADDRESSABLE_BLOCK_TYPES } from '@biu/type-file-system/editor-doc'
import { isPageBlockId } from '../page-block-fence.ts'
import { getBlockIdCounts, nodeBlockId } from './block-id.ts'

export const invariantCheckerPluginKey = new PluginKey('editor-invariant-checker')

const NON_EMPTY_CONTAINERS = new Set([
  'column',
  'slideCell',
  'listItem',
  'taskItem',
  'tableCell',
  'tableHeader',
  'blockquote',
])

const BLOCK_TYPES = new Set<string>(ADDRESSABLE_BLOCK_TYPES)

export type InvariantCheckOptions = {
  /** Whether to verify `getBlockIdCounts(state)` matches the full document multiset (default: true). */
  checkIdCounts?: boolean
  /** Whether to require `editorBlock` nodes to satisfy `attrs.id === attrs.blockId` (default: true). */
  checkEditorBlockIdSync?: boolean
  /** Optional label prepended to failure messages for easier debugging. */
  label?: string
}

export type InvariantCheckerExtensionOptions = InvariantCheckOptions & {
  /** Optional toggle to enable/disable runtime checks dynamically (default: true). */
  enabled?: boolean
}

function formatPrefix(code: 'I1' | 'I2' | 'I3', label?: string): string {
  return label ? `[invariant ${code}][${label}]` : `[invariant ${code}]`
}

function isAddressablePmNode(node: PmNode): boolean {
  if (!BLOCK_TYPES.has(node.type.name)) return false
  return node.type.name === 'editorBlock' || 'blockId' in node.attrs
}

function assertStructuralAndSelectionInvariants(state: EditorState, label?: string): void {
  // I1: ProseMirror schema closure & non-empty structural containers
  try {
    state.doc.check()
  } catch (err) {
    const detail = err instanceof Error ? err.message : String(err)
    throw new Error(`${formatPrefix('I1', label)} ProseMirror schema check failed: ${detail}`, {
      cause: err,
    })
  }

  state.doc.descendants((node, pos) => {
    if (NON_EMPTY_CONTAINERS.has(node.type.name) && node.childCount <= 0) {
      throw new Error(
        `${formatPrefix('I1', label)} Non-empty container "${node.type.name}" at pos ${pos} has childCount=${node.childCount}`,
      )
    }
    if (node.isTextblock || node.isLeaf) return false
    return true
  })

  // I3: Valid selection bounds within document content size
  const docSize = state.doc.content.size
  const { from, to, anchor, head } = state.selection
  if (
    !Number.isInteger(from) ||
    !Number.isInteger(to) ||
    !Number.isInteger(anchor) ||
    !Number.isInteger(head) ||
    from < 0 ||
    from > to ||
    to > docSize ||
    anchor < 0 ||
    anchor > docSize ||
    head < 0 ||
    head > docSize
  ) {
    throw new Error(
      `${formatPrefix('I3', label)} Invalid selection {from:${from}, to:${to}, anchor:${anchor}, head:${head}} for doc.content.size=${docSize}`,
    )
  }
}

/**
 * Runtime fail-fast invariant assertion for ProseMirror / TipTap `EditorState`.
 *
 * - **I1 (Schema closure & non-empty containers)**: `state.doc.check()` passes and every
 *   `column` / `slideCell` / `listItem` / `tableCell` / `tableHeader` / `blockquote` has `childCount > 0`.
 * - **I2 (Global `blockId` uniqueness, `editorBlock` dual-attr sync, exact incremental counts)**:
 *   Every addressable block (including nested blocks) has a non-empty, globally unique `blockId`;
 *   every `editorBlock` satisfies `attrs.id === attrs.blockId`; and when `getBlockIdCounts(state)`
 *   is present, its map matches the full document scan multiset 100% (zero extra/missing keys, all counts = 1).
 * - **I3 (Valid selection)**: `0 <= sel.from <= sel.to <= state.doc.content.size`.
 */
export function assertEditorInvariants(state: EditorState, opts?: InvariantCheckOptions): void {
  const checkIdCounts = opts?.checkIdCounts !== false
  const checkEditorBlockIdSync = opts?.checkEditorBlockIdSync !== false
  const label = opts?.label

  assertStructuralAndSelectionInvariants(state, label)

  // I2: Global blockId uniqueness, editorBlock dual-attribute sync, incremental idCounts exactness
  const seenPos = new Map<string, number>()
  const actualCounts = new Map<string, number>()

  state.doc.descendants((node, pos) => {
    if (isAddressablePmNode(node)) {
      const id = nodeBlockId(node)
      if (!id) {
        throw new Error(
          `${formatPrefix('I2', label)} Addressable "${node.type.name}" at pos ${pos} is missing a valid blockId (attrs.blockId=${JSON.stringify(node.attrs.blockId)}, attrs.id=${JSON.stringify(node.attrs.id)})`,
        )
      }

      if (checkEditorBlockIdSync && node.type.name === 'editorBlock') {
        const rawId = isPageBlockId(node.attrs.id) ? String(node.attrs.id).trim() : ''
        const rawBlockId = isPageBlockId(node.attrs.blockId) ? String(node.attrs.blockId).trim() : ''
        if (!rawId || !rawBlockId || rawId !== rawBlockId) {
          throw new Error(
            `${formatPrefix('I2', label)} editorBlock at pos ${pos} has unsynced dual IDs: attrs.id=${JSON.stringify(node.attrs.id)} !== attrs.blockId=${JSON.stringify(node.attrs.blockId)}`,
          )
        }
      }

      const firstPos = seenPos.get(id)
      if (firstPos !== undefined) {
        throw new Error(
          `${formatPrefix('I2', label)} Duplicate blockId "${id}" on "${node.type.name}" at pos ${pos} (already seen at pos ${firstPos})`,
        )
      }
      seenPos.set(id, pos)
      actualCounts.set(id, 1)
    }

    if (node.isTextblock || node.isLeaf) return false
    return true
  })

  if (checkIdCounts) {
    const pluginCounts = getBlockIdCounts(state)
    if (pluginCounts !== null) {
      const extraKeys: string[] = []
      const missingKeys: string[] = []
      const badCounts: string[] = []

      for (const [id, count] of pluginCounts.entries()) {
        if (!actualCounts.has(id)) {
          extraKeys.push(`${id}:${count}`)
        } else if (count !== 1) {
          badCounts.push(`${id}:${count} (expected 1)`)
        }
      }

      for (const id of actualCounts.keys()) {
        if (!pluginCounts.has(id)) {
          missingKeys.push(id)
        }
      }

      if (extraKeys.length > 0 || missingKeys.length > 0 || badCounts.length > 0) {
        throw new Error(
          `${formatPrefix('I2', label)} Incremental getBlockIdCounts mismatch (plugin.size=${pluginCounts.size}, actual.size=${actualCounts.size})` +
            (extraKeys.length ? ` extra=[${extraKeys.join(', ')}]` : '') +
            (missingKeys.length ? ` missing=[${missingKeys.join(', ')}]` : '') +
            (badCounts.length ? ` badCounts=[${badCounts.join(', ')}]` : ''),
        )
      }
    }
  }
}

/**
 * TipTap Extension wrapping a ProseMirror Plugin that fails fast on any invariant violation
 * after every transaction is applied (intended for dev/test environments).
 *
 * - During `Plugin.state.apply`, enforces I1 (`doc.check()` + non-empty containers) and I3
 *   (selection bounds) on every intermediate step.
 * - After the full ProseMirror `applyTransaction` fixed-point loop settles (including multi-pass
 *   repair plugins such as `trailingNode` -> `pageBlockIds`, `columnsNav`, `slideNav`), enforces
 *   the complete `assertEditorInvariants(state)` (I1 + I2 + I3) synchronously via `Plugin.view.update`
 *   and TipTap's `onTransaction` (which also covers headless editors without a DOM view), plus
 *   `appendTransaction` fallback when `pageBlockIds` is not installed.
 */
export function createInvariantCheckerExtension(opts?: InvariantCheckerExtensionOptions) {
  const enabled = opts?.enabled !== false
  const checkOpts: InvariantCheckOptions = {
    checkIdCounts: opts?.checkIdCounts,
    checkEditorBlockIdSync: opts?.checkEditorBlockIdSync,
    label: opts?.label,
  }

  let lastCheckedState: EditorState | null = null
  const assertSettled = (state: EditorState) => {
    if (!enabled || state === lastCheckedState) return
    lastCheckedState = state
    assertEditorInvariants(state, checkOpts)
  }

  return Extension.create({
    name: 'invariantChecker',
    priority: 1,
    onTransaction({ editor }) {
      assertSettled(editor.state)
    },
    addProseMirrorPlugins() {
      return [
        new Plugin({
          key: invariantCheckerPluginKey,
          state: {
            init: () => null,
            apply(_tr, prev, _oldState, newState) {
              if (enabled) {
                assertStructuralAndSelectionInvariants(newState, checkOpts.label)
              }
              return prev
            },
          },
          appendTransaction(_transactions, _oldState, newState) {
            // When pageBlockIds is absent (e.g. raw EditorState.apply unit tests without TipTap Editor),
            // fail fast directly inside appendTransaction. When pageBlockIds is present, defer full I2
            // checking until view.update / onTransaction so multi-pass plugins (e.g. trailingNode -> pageBlockIds)
            // complete their fixed-point convergence first.
            if (enabled && getBlockIdCounts(newState) === null) {
              assertSettled(newState)
            }
            return null
          },
          view() {
            return {
              update(view) {
                assertSettled(view.state)
              },
            }
          },
        }),
      ]
    },
  })
}
