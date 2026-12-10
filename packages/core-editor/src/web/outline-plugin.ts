import { Extension } from '@tiptap/core'
import { Plugin, PluginKey, type Transaction } from '@tiptap/pm/state'
import type { Node } from '@tiptap/pm/model'
import { Decoration, DecorationSet } from '@tiptap/pm/view'
import { nodeBlockId } from './block-id.ts'
import { pageOutlineFolded, togglePageOutlineFold } from './source-mode.ts'
import { PAGE_VIEW_EVENT } from './editor-view-state.ts'
import { getRecordViewCatalog, subscribeRecordViewCatalog } from '@biu/core-file-system/record-view-catalog'

const key = new PluginKey('page-outline')

function hostFromDom(view: { dom?: HTMLElement } | null | undefined) {
  const host = view?.dom?.closest('[data-page-record]')
  if (!(host instanceof HTMLElement)) return { id: '', collection: '' }
  const raw = String(host.dataset.pagePath ?? '')
  const rest = raw.replace(/^\/+/, '').replace(/\/+$/, '')
  const slash = rest.indexOf('/')
  const name = slash < 0 ? rest : rest.slice(0, slash)
  return { id: host.dataset.pageRecord ?? '', collection: name ? `/${name}` : '' }
}

function presentOf(collection: string, recordId: string) {
  if (!recordId) return 'doc'
  return getRecordViewCatalog(collection, recordId).contentViewId || 'doc'
}

export function listOutlineBlocks(doc: Node) {
  const out: { pos: number; size: number; id: string; heading: boolean; level: number; depth: number }[] = []
  let nest = 0
  doc.forEach((node, pos) => {
    const heading = node.type.name === 'heading'
    const level = heading ? Math.min(3, Math.max(1, Number(node.attrs.level) || 1)) : 0
    const depth = heading ? level - 1 : nest
    out.push({ pos, size: node.nodeSize, id: nodeBlockId(node), heading, level, depth })
    if (heading) nest = level
  })
  return out
}

export function listFoldableItems(doc: Node) {
  const out: { pos: number; size: number }[] = []
  doc.descendants((node, pos) => {
    if (node.type.name !== 'listItem') return
    let nested = false
    node.forEach((child) => {
      if (child.type.name === 'bulletList' || child.type.name === 'orderedList') nested = true
    })
    if (nested) out.push({ pos, size: node.nodeSize })
  })
  return out
}

export function collapsedOutlineIndices(
  blocks: { heading: boolean; level: number; id: string }[],
  folded: Set<string>,
) {
  const hide = new Set<number>()
  if (!folded.size) return hide
  let hideLevel = 0
  for (let i = 0; i < blocks.length; i += 1) {
    const item = blocks[i]!
    if (hideLevel > 0) {
      if (item.heading && item.level <= hideLevel) {
        hideLevel = 0
      } else {
        hide.add(i)
        continue
      }
    }
    if (item.heading && item.id && folded.has(item.id)) {
      hideLevel = item.level
    }
  }
  return hide
}

/** 点在标题左侧图标槽才折叠，不往正文里插 widget，避免挡住方向键。 */
export function outlineFoldGutterHit(heading: HTMLElement, event: { clientX: number; clientY: number }) {
  const rect = heading.getBoundingClientRect()
  const css = getComputedStyle(heading)
  const icon = Number.parseFloat(css.getPropertyValue('--page-outline-icon')) || 14
  const gap = Number.parseFloat(css.getPropertyValue('--page-outline-gap')) || 8
  const pad = 6
  return (
    event.clientX >= rect.left - icon - gap - pad &&
    event.clientX < rect.left &&
    event.clientY >= rect.top &&
    event.clientY <= rect.top + Math.max(icon + 12, 28)
  )
}

function headingHasChildren(blocks: { heading: boolean; level: number }[], index: number) {
  const item = blocks[index]
  if (!item?.heading) return false
  for (let j = index + 1; j < blocks.length; j += 1) {
    const next = blocks[j]
    if (next.heading && next.level <= item.level) break
    return true
  }
  return false
}

function mapFolded(folded: Set<number>, tr: Transaction, doc: Node) {
  const next = new Set<number>()
  for (const pos of folded) {
    const mapped = tr.mapping.mapResult(pos)
    if (mapped.deleted) continue
    if (doc.nodeAt(mapped.pos)?.type.name === 'listItem') next.add(mapped.pos)
  }
  return next
}

type PluginState = {
  decos: DecorationSet
  folded: Set<number>
  hostKey: string
  mode: string
  resolved: boolean
}

function listItemIsFoldable(node: Node): boolean {
  if (node.type.name !== 'listItem') return false
  let nested = false
  node.forEach((child) => {
    if (child.type.name === 'bulletList' || child.type.name === 'orderedList') nested = true
  })
  return nested
}

function makeListFoldDecoration(pos: number, size: number, shut: boolean): Decoration {
  return Decoration.node(pos, pos + size, {
    class: `has-fold${shut ? ' is-folded' : ''}`,
    'data-list-pos': String(pos),
    'data-list-folded': shut ? 'true' : 'false',
  })
}

function collectFoldableListDecosInNode(
  node: Node,
  nodePos: number,
  folded: Set<number>,
  out: Decoration[],
) {
  if (node.type.name !== 'bulletList' && node.type.name !== 'orderedList' && node.type.name !== 'blockquote') {
    return
  }
  node.descendants((child, relPos) => {
    if (child.type.name !== 'listItem') return
    if (!listItemIsFoldable(child)) return
    const absPos = nodePos + 1 + relPos
    out.push(makeListFoldDecoration(absPos, child.nodeSize, folded.has(absPos)))
  })
}

function topLevelBlockRange(doc: Node, from: number, to: number): { startIdx: number; endIdx: number; startPos: number } {
  const size = doc.content.size
  const clampedFrom = Math.max(0, Math.min(from, size))
  const clampedTo = Math.max(clampedFrom, Math.min(to, size))
  const $from = doc.resolve(clampedFrom)
  const $to = doc.resolve(clampedTo)
  return {
    startIdx: $from.index(0),
    endIdx: $to.indexAfter(0),
    startPos: $from.depth >= 1 ? $from.before(1) : clampedFrom,
  }
}

function collectChangedTopLevelRanges(tr: Transaction, newDoc: Node): Array<{ from: number; to: number }> {
  const ranges: Array<{ from: number; to: number }> = []
  for (let s = 0; s < tr.steps.length; s += 1) {
    const afterMapping = tr.mapping.slice(s + 1)
    tr.steps[s]!.getMap().forEach((_oldStart, _oldEnd, newStart, newEnd) => {
      const a = afterMapping.map(newStart, -1)
      const b = afterMapping.map(newEnd, 1)
      ranges.push({ from: Math.min(a, b), to: Math.max(a, b) })
    })
  }
  return ranges
}

function canIncrementallyUpdateOutline(tr: Transaction, oldDoc: Node, newDoc: Node): boolean {
  if (oldDoc.childCount !== newDoc.childCount) return false
  for (let s = 0; s < tr.steps.length; s += 1) {
    const beforeDoc = tr.docs[s]!
    const afterDoc = s + 1 < tr.docs.length ? tr.docs[s + 1]! : newDoc
    if (beforeDoc.childCount !== afterDoc.childCount) return false
    let structural = false
    tr.steps[s]!.getMap().forEach((oldStart, oldEnd, newStart, newEnd) => {
      if (structural) return
      const oldR = topLevelBlockRange(beforeDoc, oldStart, oldEnd)
      const newR = topLevelBlockRange(afterDoc, newStart, newEnd)
      if (oldR.startIdx !== newR.startIdx || oldR.endIdx !== newR.endIdx) {
        structural = true
        return
      }
      for (let idx = oldR.startIdx; idx < oldR.endIdx; idx += 1) {
        const oldChild = beforeDoc.child(idx)
        const newChild = afterDoc.child(idx)
        if (
          oldChild.type.name === 'heading' ||
          newChild.type.name === 'heading' ||
          nodeBlockId(oldChild) !== nodeBlockId(newChild)
        ) {
          structural = true
          return
        }
      }
    })
    if (structural) return false
  }
  return true
}

function incrementalUpdateListDecos(
  oldDecos: DecorationSet,
  tr: Transaction,
  newDoc: Node,
  folded: Set<number>,
): DecorationSet {
  let decos = oldDecos.map(tr.mapping, newDoc)
  const ranges = collectChangedTopLevelRanges(tr, newDoc)
  if (!ranges.length) return decos
  const visited = new Set<number>()
  const toRemove: Decoration[] = []
  const toAdd: Decoration[] = []
  for (let r = 0; r < ranges.length; r += 1) {
    const { from, to } = ranges[r]!
    const { startIdx, endIdx, startPos } = topLevelBlockRange(newDoc, from, to)
    let pos = startPos
    for (let idx = startIdx; idx < endIdx; idx += 1) {
      const child = newDoc.child(idx)
      const end = pos + child.nodeSize
      if (!visited.has(idx)) {
        visited.add(idx)
        const isListContainer =
          child.type.name === 'bulletList' ||
          child.type.name === 'orderedList' ||
          child.type.name === 'blockquote'
        const existing = decos.find(pos, end)
        for (let k = 0; k < existing.length; k += 1) {
          const d = existing[k]!
          // 在 outline 模式下保留顶层块自身的 .page-outline-block 装饰，只替换内部列表项的折叠装饰
          if (d.from > pos || d.to < end || !isOutlineBlockDeco(d)) {
            toRemove.push(d)
          }
        }
        if (isListContainer) {
          collectFoldableListDecosInNode(child, pos, folded, toAdd)
        }
      }
      pos = end
    }
  }
  if (toRemove.length) decos = decos.remove(toRemove)
  if (toAdd.length) decos = decos.add(newDoc, toAdd)
  return decos
}

function isOutlineBlockDeco(deco: Decoration): boolean {
  const attrs = (deco as unknown as { type?: { attrs?: Record<string, string> } }).type?.attrs
  return Boolean(attrs?.class && attrs.class.includes('page-outline-block'))
}

function decorations(doc: Node, collection: string, recordId: string, folded: Set<number>, resolved: boolean): PluginState {
  const hostKey = `${collection}\0${recordId}`
  const mode = presentOf(collection, recordId)
  const decos: Decoration[] = []
  if (mode === 'outline') {
    const shut = pageOutlineFolded(recordId)
    const blocks = listOutlineBlocks(doc)
    const hidden = collapsedOutlineIndices(blocks, shut)
    blocks.forEach((item, index) => {
      const cls = ['page-outline-block']
      if (item.heading) cls.push('page-outline-heading')
      if (hidden.has(index)) cls.push('page-block-is-hidden')
      const child = Boolean(item.id && headingHasChildren(blocks, index))
      if (child) cls.push('has-fold')
      const attrs: Record<string, string> = {
        class: cls.join(' '),
        style: `--page-outline-depth:${item.depth}`,
      }
      if (item.id) attrs['data-outline-id'] = item.id
      if (child) attrs['data-outline-folded'] = shut.has(item.id) ? 'true' : 'false'
      decos.push(Decoration.node(item.pos, item.pos + item.size, attrs))
    })
  }
  if (mode === 'doc' || mode === 'outline' || mode === 'table') {
    for (const item of listFoldableItems(doc)) {
      const shut = folded.has(item.pos)
      decos.push(makeListFoldDecoration(item.pos, item.size, shut))
    }
  }
  return { decos: DecorationSet.create(doc, decos), folded, hostKey, mode, resolved }
}

function resolveLiveListItemPos(
  view: { state: { doc: Node }; posAtDOM: (node: globalThis.Node, offset: number) => number },
  li: HTMLElement,
): number {
  try {
    const domPos = view.posAtDOM(li, 0)
    const $pos = view.state.doc.resolve(domPos)
    for (let d = $pos.depth; d >= 1; d -= 1) {
      if ($pos.node(d).type.name === 'listItem') return $pos.before(d)
    }
  } catch {
    /* fallback to dataset.listPos in synthetic/jsdom environments */
  }
  return Number(li.dataset.listPos)
}

export const pageOutline = Extension.create({
  name: 'pageOutline',
  addStorage() {
    return { stop: undefined as undefined | (() => void) }
  },
  onCreate() {
    const editor = this.editor
    const onView = () => {
      if (editor.isDestroyed) return
      try {
        editor.view.dispatch(editor.state.tr.setMeta(key, true))
      } catch {
        /* editor view may not be mounted yet */
      }
    }
    window.addEventListener(PAGE_VIEW_EVENT, onView)
    const offCatalog = subscribeRecordViewCatalog(onView)
    this.storage.stop = () => {
      window.removeEventListener(PAGE_VIEW_EVENT, onView)
      offCatalog()
    }
  },
  onDestroy() {
    this.storage.stop?.()
  },
  addProseMirrorPlugins() {
    const editor = this.editor
    return [
      new Plugin({
        key,
        state: {
          init: (_: unknown, state): PluginState => decorations(state.doc, '', '', new Set(), false),
          apply(tr, old, oldState, state) {
            const meta = tr.getMeta(key)
            if (!tr.docChanged && !meta && old.resolved) return old
            const host = hostFromDom(editor.view)
            const hostKey = `${host.collection}\0${host.id}`
            const mode = presentOf(host.collection, host.id)
            const resolved = Boolean(editor.view?.dom?.isConnected)
            if (!tr.docChanged && !meta && old.hostKey === hostKey && old.mode === mode) {
              return resolved === old.resolved ? old : { ...old, resolved }
            }
            let folded = old.folded
            if (tr.docChanged) folded = mapFolded(folded, tr, state.doc)
            if (meta && typeof meta === 'object' && typeof meta.listFold === 'number') {
              const targetPos = meta.listFold as number
              folded = new Set(folded)
              if (folded.has(targetPos)) folded.delete(targetPos)
              else folded.add(targetPos)
              if (!tr.docChanged && old.hostKey === hostKey && old.mode === mode) {
                const node = state.doc.nodeAt(targetPos)
                if (node && node.type.name === 'listItem') {
                  const end = targetPos + node.nodeSize
                  const existing = old.decos.find(targetPos, end, (spec) => spec == null || true).filter((d) => d.from === targetPos && d.to === end && !isOutlineBlockDeco(d))
                  let decos = existing.length ? old.decos.remove(existing) : old.decos
                  if (listItemIsFoldable(node)) {
                    decos = decos.add(state.doc, [makeListFoldDecoration(targetPos, node.nodeSize, folded.has(targetPos))])
                  }
                  return { decos, folded, hostKey, mode, resolved }
                }
              }
              return decorations(state.doc, host.collection, host.id, folded, resolved)
            }
            if (tr.docChanged && !meta && old.hostKey === hostKey && old.mode === mode) {
              if (mode === 'doc' || mode === 'table') {
                const decos = incrementalUpdateListDecos(old.decos, tr, state.doc, folded)
                return { decos, folded, hostKey, mode, resolved }
              }
              if (mode === 'outline' && canIncrementallyUpdateOutline(tr, oldState.doc, state.doc)) {
                const decos = incrementalUpdateListDecos(old.decos, tr, state.doc, folded)
                return { decos, folded, hostKey, mode, resolved }
              }
            }
            return decorations(state.doc, host.collection, host.id, folded, resolved)
          },
        },
        props: {
          decorations(state) {
            return key.getState(state)?.decos
          },
          handleDOMEvents: {
            mousedown(view, event) {
              const host = hostFromDom(view)
              const recordId = host.id
              const target = event.target
              if (!(target instanceof Element)) return false
              const li = target.closest<HTMLElement>('li.has-fold')
              const listPos = li ? resolveLiveListItemPos(view, li) : Number.NaN
              if (li && Number.isFinite(listPos) && outlineFoldGutterHit(li, event)) {
                event.preventDefault()
                event.stopPropagation()
                view.dispatch(view.state.tr.setMeta(key, { listFold: listPos }))
                return true
              }
              if (!recordId || presentOf(host.collection, recordId) !== 'outline') return false
              const heading = target.closest<HTMLElement>('.page-outline-heading.has-fold')
              const id = heading?.dataset.outlineId
              if (!heading || !id || !outlineFoldGutterHit(heading, event)) return false
              event.preventDefault()
              event.stopPropagation()
              togglePageOutlineFold(recordId, id)
              return true
            },
          },
        },
      }),
    ]
  },
})
