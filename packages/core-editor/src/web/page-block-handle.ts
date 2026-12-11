import type { Editor } from '@tiptap/core'
import { DOMSerializer, Fragment, Slice, type Node as PmNode, type ResolvedPos } from '@tiptap/pm/model'
import { NodeSelection } from '@tiptap/pm/state'

export type HandleBlock = {
  pos: number
  node: PmNode
}

export type HandleDragging = {
  slice: Slice
  move: boolean
  node?: NodeSelection
  from?: number
  to?: number
}

/** 所有块共用一条轨道，不跟列表缩进。 */
export const HANDLE_RAIL = 28

export function handleRailLeft(hostLeft: number, contentLeft: number, rail = HANDLE_RAIL) {
  return contentLeft - hostLeft - rail
}

export function isSlideInnerBlock(doc: { resolve: (pos: number) => ResolvedPos; content: { size: number } }, pos: number, typeName: string) {
  if (typeName === 'slide' || typeName === 'columns') return false
  const $pos = doc.resolve(Math.min(pos + 1, doc.content.size))
  for (let depth = $pos.depth; depth >= 1; depth -= 1) {
    const name = $pos.node(depth).type.name
    if (name === 'slideCell' || name === 'column') return true
  }
  return false
}

export function handleLeftForBlock({
  hostLeft,
  contentLeft,
  boxLeft,
  nested,
}: {
  hostLeft: number
  contentLeft: number
  boxLeft: number
  nested: boolean
}) {
  return nested ? boxLeft - hostLeft - HANDLE_RAIL : handleRailLeft(hostLeft, contentLeft)
}

/** 鼠标位于当前已显示把手的 28px 轨道走廊（含与块左边缘的 2px 过渡区）内时，锁定把手不跳走。 */
export function isPointerInHandleCorridor({
  clientX,
  clientY,
  hostLeft,
  hostTop,
  handleLeft,
  handleTop,
  handleHeight,
  rail = HANDLE_RAIL,
  slop = 2,
}: {
  clientX: number
  clientY: number
  hostLeft: number
  hostTop: number
  handleLeft: number
  handleTop: number
  handleHeight: number
  rail?: number
  slop?: number
}) {
  const left = hostLeft + handleLeft - slop
  const right = hostLeft + handleLeft + rail + slop
  const top = hostTop + handleTop - slop
  const bottom = hostTop + handleTop + handleHeight + slop
  return clientX >= left && clientX <= right && clientY >= top && clientY <= bottom
}

function isContainerBlock(typeName: string) {
  return typeName === 'slide' || typeName === 'columns'
}

function enclosingSlidePos($pos: ResolvedPos) {
  for (let depth = $pos.depth; depth >= 1; depth -= 1) {
    if (isContainerBlock($pos.node(depth).type.name)) return $pos.before(depth)
  }
  return $pos.nodeAfter && isContainerBlock($pos.nodeAfter.type.name) ? $pos.pos : -1
}

/** React 节点视图外层还有一层 renderer，把手要贴真正的块盒子，不然会悬在块上方。 */
export function visibleHandleEl(root: Node | null | undefined): HTMLElement | null {
  const el = root instanceof HTMLElement ? root : root instanceof Node ? root.parentElement : null
  if (!(el instanceof HTMLElement)) return null
  const inner = el.querySelector<HTMLElement>('[data-page-block], [data-slide], [data-columns]')
  return inner ?? el
}

function slideBlockForElement(editor: Editor, el: Element): HandleBlock | null {
  let found: HandleBlock | null = null
  editor.state.doc.descendants((node, pos) => {
    if (found || !isContainerBlock(node.type.name)) return !found
    const dom = editor.view.nodeDOM(pos)
    if (!(dom instanceof Node)) return true
    if (dom === el || el.contains(dom) || (dom instanceof Element && dom.contains(el))) found = { pos, node }
    return !found
  })
  return found
}

/** 列表项单独成块；slide 格子里跟内部块；其余取紧贴文档的顶层块。 */
export function resolveHandleBlock($pos: ResolvedPos): HandleBlock | null {
  for (let depth = $pos.depth; depth >= 1; depth--) {
    const node = $pos.node(depth)
    const parent = $pos.node(depth - 1)
    if (node.type.name === 'listItem') return { pos: $pos.before(depth), node }
    if (parent.type.name === 'slideCell' || parent.type.name === 'column') return { pos: $pos.before(depth), node }
    if (node.type.name === 'slide' || node.type.name === 'columns') return { pos: $pos.before(depth), node }
    if (parent.type.name === 'doc') return { pos: $pos.before(depth), node }
  }
  if ($pos.depth === 0) {
    const after = $pos.nodeAfter
    if (after?.isBlock) return { pos: $pos.pos, node: after }
    const before = $pos.nodeBefore
    if (before?.isBlock) return { pos: $pos.pos - before.nodeSize, node: before }
  }
  return null
}

function blockAtDocPos(editor: Editor, pos: number): HandleBlock | null {
  if (pos < 0 || pos > editor.state.doc.content.size) return null
  const node = editor.state.doc.nodeAt(pos)
  if (node?.type.name === 'slideCell' || node?.type.name === 'column') return resolveHandleBlock(editor.state.doc.resolve(pos + 1))
  if (node?.isBlock) return { pos, node }
  return resolveHandleBlock(editor.state.doc.resolve(pos))
}

/** React 插件块 / iframe：从 DOM 反查 pageBlock。 */
export function handleBlockFromDom(editor: Editor, start: EventTarget | null): HandleBlock | null {
  let el = start instanceof Element ? start : null
  const root = editor.view.dom
  const cell = el?.closest('[data-slide-cell], [data-column]')
  if (cell instanceof HTMLElement && root.contains(cell)) {
    try {
      const pos = editor.view.posAtDOM(el && cell.contains(el) ? el : cell, 0)
      const found = resolveHandleBlock(editor.state.doc.resolve(pos))
      if (found && found.node.type.name !== 'slide' && found.node.type.name !== 'columns') return found
    } catch {
      /* fall through */
    }
  }
  while (el && el !== root) {
    if (
      el instanceof HTMLElement &&
      (el.hasAttribute('data-slide') ||
        el.classList.contains('node-slide') ||
        el.hasAttribute('data-columns') ||
        el.classList.contains('node-columns'))
    ) {
      const container = slideBlockForElement(editor, el)
      if (container) return container
    }
    if (el instanceof HTMLElement && (el.hasAttribute('data-page-block') || el.classList.contains('page-block') || el.hasAttribute('data-node-view-wrapper'))) {
      try {
        const pos = editor.view.posAtDOM(el, 0)
        const found = blockAtDocPos(editor, pos)
        if (found) return found
      } catch {
        /* keep walking */
      }
    }
    el = el.parentElement
  }
  return null
}

/** 鼠标下的顶层块：坐标、atom 的 inside、再退回 DOM。 */
export function handleBlockAtPointer(editor: Editor, clientX: number, clientY: number): HandleBlock | null {
  const view = editor.view
  const fromDom = handleBlockFromDom(editor, document.elementFromPoint(clientX, clientY))
  const content = view.dom.getBoundingClientRect()
  const probeX = Math.min(Math.max(clientX, content.left + 8), content.right - 8)
  const coords = view.posAtCoords({ left: probeX, top: clientY })
  const fromPos = coords ? resolveHandleBlock(editor.state.doc.resolve(coords.pos)) ?? (coords.inside >= 0 ? blockAtDocPos(editor, coords.inside) : null) : null
  if (fromPos && fromDom) {
    const slideFromDom = isContainerBlock(fromDom.node.type.name) ? fromDom.pos : enclosingSlidePos(editor.state.doc.resolve(fromDom.pos + 1))
    const slideFromPos = isContainerBlock(fromPos.node.type.name) ? fromPos.pos : enclosingSlidePos(editor.state.doc.resolve(fromPos.pos + 1))
    if (slideFromDom >= 0 && slideFromDom !== slideFromPos) return fromDom
  }
  if (fromPos && !isContainerBlock(fromPos.node.type.name)) return fromPos
  if (fromDom && !isContainerBlock(fromDom.node.type.name)) return fromDom
  return fromPos ?? fromDom
}

export function deleteHandleBlock(editor: Editor, pos: number, node: PmNode) {
  editor.chain().focus().deleteRange({ from: pos, to: pos + node.nodeSize }).run()
}

export function insertParagraphBefore(editor: Editor, pos: number) {
  editor.chain().focus().insertContentAt(pos, { type: 'paragraph' }).run()
}

export function insertParagraphAfter(editor: Editor, pos: number, node: PmNode) {
  editor.chain().focus().insertContentAt(pos + node.nodeSize, { type: 'paragraph' }).run()
}

export function duplicateHandleBlock(editor: Editor, pos: number, node: PmNode) {
  editor.chain().focus().insertContentAt(pos + node.nodeSize, node.toJSON()).run()
}

function resolveMultiBlockHandleRange(doc: PmNode, pos: number, node: PmNode, selFrom: number, selTo: number) {
  if (selFrom >= selTo) return null
  const nodeEnd = pos + node.nodeSize
  if (pos >= selTo || nodeEnd <= selFrom) return null
  const $pos = doc.resolve(pos)
  const blockDepth = $pos.depth + 1
  const parent = $pos.parent
  const $selFrom = doc.resolve(Math.max(0, Math.min(selFrom, doc.content.size)))
  const $selTo = doc.resolve(Math.max(0, Math.min(selTo, doc.content.size)))
  if ($selFrom.depth < blockDepth || $selTo.depth < blockDepth) return null
  if ($selFrom.node($pos.depth) !== parent || $selTo.node($pos.depth) !== parent) return null
  const startIdx = $selFrom.index($pos.depth)
  const endIdx = $selTo.index($pos.depth)
  if (endIdx <= startIdx) return null
  const rangeFrom = $selFrom.before(blockDepth)
  const rangeTo = $selTo.after(blockDepth)
  const blocks: PmNode[] = []
  for (let i = startIdx; i <= endIdx; i += 1) {
    blocks.push(parent.child(i))
  }
  if (blocks.length < 2) return null
  return {
    from: rangeFrom,
    to: rangeTo,
    slice: new Slice(Fragment.fromArray(blocks), 0, 0),
    text: blocks.map((b) => b.textContent).join('\n'),
  }
}

/**
 * 左侧把手拖块：
 * - 单块走 NodeSelection，跨多段文本选区时保留整组选中块一起移动；
 * - `effectAllowed = 'copyMove'` 对齐 ProseMirror #1156，避免 macOS Chromium/WebKit 的 contenteditable
 *   默认 `copy` 协商与纯 `'move'` 冲突导致松手被系统取消、不派发 `drop` 事件。
 */
export function beginHandleDrag(
  editor: Editor,
  pos: number,
  dataTransfer: {
    effectAllowed: string
    clearData?: () => void
    setData: (type: string, data: string) => void
  } | null,
) {
  const { view } = editor
  const node = view.state.doc.nodeAt(pos)
  if (!node) return false

  const priorSel = view.state.selection
  const multi =
    !priorSel.empty && !(priorSel instanceof NodeSelection)
      ? resolveMultiBlockHandleRange(view.state.doc, pos, node, priorSel.from, priorSel.to)
      : null

  if (multi) {
    const dragging: HandleDragging = {
      slice: multi.slice,
      move: true,
      from: multi.from,
      to: multi.to,
    }
    view.dragging = dragging
    if (dataTransfer) {
      try {
        dataTransfer.clearData?.()
      } catch {
        /* ignore */
      }
      if (typeof document !== 'undefined') {
        try {
          const wrap = document.createElement('div')
          wrap.appendChild(DOMSerializer.fromSchema(view.state.schema).serializeFragment(multi.slice.content))
          dataTransfer.setData('text/html', wrap.innerHTML)
        } catch {
          /* ignore */
        }
      }
      dataTransfer.effectAllowed = 'copyMove'
      dataTransfer.setData('text/plain', multi.text || '\u00a0')
    }
    return true
  }

  let nodeSel: NodeSelection | null = null
  try {
    nodeSel = NodeSelection.create(view.state.doc, pos)
  } catch {
    nodeSel = null
  }
  if (!editor.chain().setNodeSelection(pos).run()) {
    if (!nodeSel) return false
    try {
      view.dispatch(view.state.tr.setSelection(nodeSel))
    } catch {
      return false
    }
  }
  const selection = editor.state.selection
  const activeNodeSel = selection instanceof NodeSelection ? selection : nodeSel
  const slice = activeNodeSel ? activeNodeSel.content() : new Slice(Fragment.from(node), 0, 0)
  const dragging: HandleDragging = {
    slice,
    move: true,
    ...(activeNodeSel ? { node: activeNodeSel } : {}),
    from: activeNodeSel ? activeNodeSel.from : pos,
    to: activeNodeSel ? activeNodeSel.to : pos + node.nodeSize,
  }
  view.dragging = dragging
  if (dataTransfer) {
    try {
      dataTransfer.clearData?.()
    } catch {
      /* ignore */
    }
    if (typeof document !== 'undefined') {
      try {
        const wrap = document.createElement('div')
        wrap.appendChild(DOMSerializer.fromSchema(view.state.schema).serializeFragment(slice.content))
        dataTransfer.setData('text/html', wrap.innerHTML)
      } catch {
        /* ignore */
      }
    }
    dataTransfer.effectAllowed = 'copyMove'
    dataTransfer.setData('text/plain', node.textContent || '\u00a0')
  }
  return true
}
