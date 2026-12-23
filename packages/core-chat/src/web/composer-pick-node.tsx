import { Node, mergeAttributes } from '@tiptap/core'
import { createRoot, type Root } from 'react-dom/client'
import { PickChip, pickRefFromAttrs, type PickRef } from '@biu/core-pick/web'

function refFromAttrs(attrs: Record<string, unknown>): PickRef {
  return pickRefFromAttrs(attrs) ?? { kind: '', id: '', label: '', route: '' }
}

function PickChipView({ attrs, onRemove }: { attrs: Record<string, unknown>; onRemove?: () => void }) {
  return <PickChip pick={refFromAttrs(attrs)} onRemove={onRemove} />
}

export const PickChipNode = Node.create({
  name: 'pickChip',
  group: 'inline',
  inline: true,
  atom: true,
  selectable: true,
  addAttributes() {
    return {
      kind: { default: '' },
      id: { default: '' },
      action: { default: null },
      label: { default: '' },
      route: { default: '' },
      path: { default: null },
      title: { default: null },
      field: { default: null },
      type: { default: null },
      name: { default: null },
      plugin: { default: null },
      start_line: { default: null },
      end_line: { default: null },
      block_id: { default: null },
      parent_block_id: { default: null },
      text: { default: null },
      selection: { default: null },
      insert: { default: null },
      element: { default: null },
      cells: { default: null },
    }
  },
  parseHTML() {
    return [{ tag: 'span[data-pick-chip]' }]
  },
  renderHTML({ HTMLAttributes }) {
    return [
      'span',
      mergeAttributes(HTMLAttributes, {
        'data-pick-chip': '',
        'data-testid': 'user-pick-chip',
        class: 'composer-tool-chip is-pick',
      }),
    ]
  },
  addNodeView() {
    return ({ editor, getPos, node }) => {
      const dom = document.createElement('span')
      dom.className = 'composer-inline-chip'
      dom.setAttribute('data-pick-chip', '')
      dom.contentEditable = 'false'
      let attrs = node.attrs as Record<string, unknown>
      let root: Root | null = createRoot(dom)
      let paintQueued = false
      const remove = () => {
        const pos = typeof getPos === 'function' ? getPos() : undefined
        if (typeof pos !== 'number') return
        const size = editor.state.doc.nodeAt(pos)?.nodeSize ?? 1
        editor.chain().focus(undefined, { scrollIntoView: false }).deleteRange({ from: pos, to: pos + size }).run()
      }
      const paint = () => {
        paintQueued = false
        root?.render(<PickChipView attrs={attrs} onRemove={remove} />)
      }
      const schedulePaint = () => {
        if (paintQueued || !root) return
        paintQueued = true
        queueMicrotask(paint)
      }
      schedulePaint()
      return {
        dom,
        update(updated) {
          if (updated.type.name !== 'pickChip') return false
          attrs = updated.attrs as Record<string, unknown>
          schedulePaint()
          return true
        },
        destroy() {
          const current = root
          root = null
          queueMicrotask(() => current?.unmount())
        },
        stopEvent(event) {
          const type = event.type
          return type === 'mousedown' || type === 'mouseup' || type === 'click' || type === 'pointerdown'
        },
      }
    }
  },
})
