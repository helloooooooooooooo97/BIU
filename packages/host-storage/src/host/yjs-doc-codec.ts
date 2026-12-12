import type { Node as PmNode } from '@tiptap/pm/model'
import {
  createEditorBlockId,
  isEditorDoc,
  normalizeEditorDoc,
  type EditorDoc,
  type EditorMark,
  type EditorNode,
} from '@biu/type-file-system/editor-doc'
import { editorSchema } from '@biu/type-file-system/editor-schema'
import * as Y from 'yjs'
import {
  prosemirrorToYXmlFragment,
  updateYFragment,
  yXmlFragmentToProseMirrorRootNode,
} from 'y-prosemirror'

/**
 * Default Yjs XmlFragment name.
 * Must stay `'default'` to match `@tiptap/extension-collaboration`'s default `field: 'default'`.
 */
export const YJS_DOC_FIELD = 'default'

export type YDocMutationResult = {
  changed: boolean
  update: Uint8Array | null
}

export type YDocDedupResult = {
  changed: boolean
  reassigned: number
  update: Uint8Array | null
}

const INLINE_NODE_TYPES = new Set(['text', 'hardBreak', 'inlineMath', 'mention'])
const NON_EMPTY_BLOCK_CONTAINERS = new Set(['blockquote', 'column', 'slideCell', 'tableCell', 'tableHeader'])
const SCHEMA_BLOCK_TYPES = new Set(
  Object.entries(editorSchema.nodes)
    .filter(([, nodeType]) => typeof nodeType.spec.group === 'string' && nodeType.spec.group.split(/\s+/).includes('block'))
    .map(([name]) => name),
)

function cloneAttrValue<T>(value: T): T {
  if (value === null || value === undefined || typeof value !== 'object') return value
  if (typeof structuredClone === 'function') return structuredClone(value)
  return JSON.parse(JSON.stringify(value)) as T
}

function deepEqualValue(a: unknown, b: unknown): boolean {
  if (Object.is(a, b)) return true
  if (a === null || b === null || typeof a !== 'object' || typeof b !== 'object') return false
  if (Array.isArray(a) || Array.isArray(b)) {
    if (!Array.isArray(a) || !Array.isArray(b) || a.length !== b.length) return false
    for (let i = 0; i < a.length; i += 1) {
      if (!deepEqualValue(a[i], b[i])) return false
    }
    return true
  }
  const recA = a as Record<string, unknown>
  const recB = b as Record<string, unknown>
  const keysA = Object.keys(recA).filter((k) => recA[k] !== undefined)
  const keysB = Object.keys(recB).filter((k) => recB[k] !== undefined)
  if (keysA.length !== keysB.length) return false
  for (const key of keysA) {
    if (!(key in recB) || !deepEqualValue(recA[key], recB[key])) return false
  }
  return true
}

function deepEqualNodeAttrs(
  yAttrs: Record<string, unknown>,
  pmAttrs: Record<string, unknown>,
): boolean {
  for (const key of Object.keys(pmAttrs)) {
    if (key === 'ychange') continue
    const pv = pmAttrs[key]
    const yv = yAttrs[key]
    if (pv === null || pv === undefined) {
      if (yv !== undefined && yv !== null) return false
    } else if (!deepEqualValue(yv, pv)) {
      return false
    }
  }
  for (const key of Object.keys(yAttrs)) {
    if (key === 'ychange') continue
    const yv = yAttrs[key]
    if (yv === undefined || yv === null) continue
    if (!(key in pmAttrs) || pmAttrs[key] === null || pmAttrs[key] === undefined) {
      return false
    }
  }
  return true
}

function hasSchemaBlockIdAttr(nodeName: string): boolean {
  const spec = editorSchema.nodes[nodeName]?.spec
  return Boolean(spec?.attrs && 'blockId' in spec.attrs)
}

function normalizeNonEmptyId(raw: unknown): string {
  if (typeof raw !== 'string') return ''
  return raw.trim()
}

function getYElementBlockId(el: Y.XmlElement): string {
  if (el.nodeName === 'editorBlock') {
    const id = normalizeNonEmptyId(el.getAttribute('id'))
    if (id) return id
  }
  return normalizeNonEmptyId(el.getAttribute('blockId'))
}

function getPmNodeBlockId(node: PmNode): string {
  const attrs = node.attrs as Record<string, unknown>
  if (node.type.name === 'editorBlock') {
    const id = normalizeNonEmptyId(attrs.id)
    if (id) return id
  }
  return normalizeNonEmptyId(attrs.blockId)
}

function collectExistingDocIds(node: EditorNode, out: Set<string>): void {
  if (node.attrs && typeof node.attrs === 'object') {
    const bid = normalizeNonEmptyId(node.attrs.blockId)
    if (bid) out.add(bid)
    if (node.type === 'editorBlock') {
      const id = normalizeNonEmptyId(node.attrs.id)
      if (id) out.add(id)
    }
  }
  if (Array.isArray(node.content)) {
    for (const child of node.content) {
      if (child && typeof child === 'object') collectExistingDocIds(child, out)
    }
  }
}

function sanitizeMarksForSchema(marks: EditorMark[] | undefined, inCodeBlock: boolean): EditorMark[] | undefined {
  if (inCodeBlock || !Array.isArray(marks) || marks.length === 0) return undefined
  const out: EditorMark[] = []
  const seen = new Set<string>()
  for (const mark of marks) {
    if (!mark || typeof mark !== 'object' || typeof mark.type !== 'string') continue
    const markType = editorSchema.marks[mark.type]
    if (!markType) continue
    // Code mark excludes all other marks in editorSchema; preserve schema mark specs cleanly
    if (seen.has(mark.type)) continue
    seen.add(mark.type)
    const specAttrs = markType.spec.attrs
    if (specAttrs && mark.attrs && typeof mark.attrs === 'object') {
      const cleanAttrs: Record<string, unknown> = {}
      for (const key of Object.keys(specAttrs)) {
        if (key in mark.attrs && mark.attrs[key] !== undefined) {
          cleanAttrs[key] = cloneAttrValue(mark.attrs[key])
        }
      }
      out.push(Object.keys(cleanAttrs).length > 0 ? { type: mark.type, attrs: cleanAttrs } : { type: mark.type })
    } else {
      out.push({ type: mark.type })
    }
  }
  // If `code` mark is present, it excludes all other marks (`excludes: '_'`).
  const codeMark = out.find((m) => m.type === 'code')
  if (codeMark) return [codeMark]
  return out.length > 0 ? out : undefined
}

/**
 * Normalize an `EditorDoc` and guarantee strict conformance with `editorSchema`
 * (including `doc: block+`, non-empty `column`/`slideCell`/`listItem`/`tableCell`/`tableHeader`/`blockquote`,
 * `listItem: paragraph block*`, non-empty text nodes, and valid marks/attrs).
 */
function preparePmDoc(rawDoc: EditorDoc): PmNode {
  const normalized = normalizeEditorDoc(isEditorDoc(rawDoc) ? rawDoc : { type: 'doc', content: [] }).doc
  const seenIds = new Set<string>()
  collectExistingDocIds(normalized, seenIds)

  const allocId = (): string => {
    let id = createEditorBlockId()
    while (seenIds.has(id)) id = createEditorBlockId()
    seenIds.add(id)
    return id
  }

  const makeEmptyParagraph = (): EditorNode => ({
    type: 'paragraph',
    attrs: { blockId: allocId() },
  })

  const wrapInlineRunsAsParagraphs = (nodes: EditorNode[]): EditorNode[] => {
    const out: EditorNode[] = []
    let inlineRun: EditorNode[] = []
    const flush = () => {
      if (inlineRun.length === 0) return
      out.push({
        type: 'paragraph',
        attrs: { blockId: allocId() },
        content: inlineRun,
      })
      inlineRun = []
    }
    for (const child of nodes) {
      if (INLINE_NODE_TYPES.has(child.type)) {
        inlineRun.push(child)
      } else {
        flush()
        out.push(child)
      }
    }
    flush()
    return out
  }

  const sanitizeNode = (rawNode: EditorNode, inCodeBlock: boolean): EditorNode | null => {
    if (!rawNode || typeof rawNode !== 'object' || typeof rawNode.type !== 'string') return null

    if (rawNode.type === 'text') {
      if (typeof rawNode.text !== 'string' || rawNode.text.length === 0) return null
      const marks = sanitizeMarksForSchema(rawNode.marks, inCodeBlock)
      return marks ? { type: 'text', text: rawNode.text, marks } : { type: 'text', text: rawNode.text }
    }

    const nodeTypeName = rawNode.type

    const pmType = editorSchema.nodes[nodeTypeName]
    if (!pmType) return null

    const spec = pmType.spec
    let attrs: Record<string, unknown> | undefined
    if (spec.attrs) {
      const nextAttrs: Record<string, unknown> = {}
      const rawAttrs = rawNode.attrs && typeof rawNode.attrs === 'object' ? rawNode.attrs : {}
      for (const key of Object.keys(spec.attrs)) {
        if (key in rawAttrs && rawAttrs[key] !== undefined) {
          nextAttrs[key] = cloneAttrValue(rawAttrs[key])
        }
      }
      if (nodeTypeName === 'editorBlock') {
        const syncedId =
          normalizeNonEmptyId(nextAttrs.id) ||
          normalizeNonEmptyId(nextAttrs.blockId) ||
          allocId()
        nextAttrs.id = syncedId
        nextAttrs.blockId = syncedId
      } else if ('blockId' in spec.attrs && !normalizeNonEmptyId(nextAttrs.blockId)) {
        nextAttrs.blockId = allocId()
      }
      attrs = nextAttrs
    }

    // Leaf / atom nodes have no content
    if (!spec.content) {
      return attrs ? { type: nodeTypeName, attrs } : { type: nodeTypeName }
    }

    const childInCode = nodeTypeName === 'codeBlock'
    const rawChildren = Array.isArray(rawNode.content) ? rawNode.content : []
    const sanitizedChildren: EditorNode[] = []
    for (const child of rawChildren) {
      const nextChild = sanitizeNode(child, childInCode)
      if (nextChild) sanitizedChildren.push(nextChild)
    }

    let content: EditorNode[] = sanitizedChildren

    if (nodeTypeName === 'doc') {
      content = wrapInlineRunsAsParagraphs(content).filter((c) => SCHEMA_BLOCK_TYPES.has(c.type))
      if (content.length === 0) content = [makeEmptyParagraph()]
    } else if (NON_EMPTY_BLOCK_CONTAINERS.has(nodeTypeName)) {
      content = wrapInlineRunsAsParagraphs(content).filter((c) => SCHEMA_BLOCK_TYPES.has(c.type))
      if (content.length === 0) content = [makeEmptyParagraph()]
    } else if (nodeTypeName === 'listItem' || nodeTypeName === 'taskItem') {
      if (nodeTypeName === 'taskItem' && attrs) {
        attrs.checked = Boolean(attrs.checked)
      }
      content = wrapInlineRunsAsParagraphs(content).filter((c) => SCHEMA_BLOCK_TYPES.has(c.type))
      if (content.length === 0 || content[0]!.type !== 'paragraph') {
        content = [makeEmptyParagraph(), ...content]
      }
    } else if (nodeTypeName === 'taskList') {
      const items: EditorNode[] = []
      for (const child of wrapInlineRunsAsParagraphs(content)) {
        if (child.type === 'taskItem') {
          items.push(child)
        } else if (child.type === 'listItem') {
          items.push({
            type: 'taskItem',
            attrs: { blockId: normalizeNonEmptyId(child.attrs?.blockId) || allocId(), checked: Boolean(child.attrs?.checked) },
            content: child.content && child.content.length > 0 ? child.content : [makeEmptyParagraph()],
          })
        } else if (SCHEMA_BLOCK_TYPES.has(child.type)) {
          items.push({
            type: 'taskItem',
            attrs: { blockId: allocId(), checked: false },
            content: child.type === 'paragraph' ? [child] : [makeEmptyParagraph(), child],
          })
        }
      }
      if (items.length === 0) {
        items.push({
          type: 'taskItem',
          attrs: { blockId: allocId(), checked: false },
          content: [makeEmptyParagraph()],
        })
      }
      content = items
    } else if (nodeTypeName === 'bulletList' || nodeTypeName === 'orderedList') {
      const items: EditorNode[] = []
      for (const child of wrapInlineRunsAsParagraphs(content)) {
        if (child.type === 'listItem') {
          items.push(child)
        } else if (SCHEMA_BLOCK_TYPES.has(child.type)) {
          items.push({
            type: 'listItem',
            attrs: { blockId: allocId() },
            content: child.type === 'paragraph' ? [child] : [makeEmptyParagraph(), child],
          })
        }
      }
      if (items.length === 0) {
        items.push({
          type: 'listItem',
          attrs: { blockId: allocId() },
          content: [makeEmptyParagraph()],
        })
      }
      content = items
    } else if (nodeTypeName === 'columns') {
      const cols: EditorNode[] = []
      for (const child of wrapInlineRunsAsParagraphs(content)) {
        if (child.type === 'column') {
          cols.push(child)
        } else if (SCHEMA_BLOCK_TYPES.has(child.type)) {
          cols.push({
            type: 'column',
            attrs: { blockId: allocId() },
            content: [child],
          })
        }
      }
      if (cols.length === 0) {
        cols.push({
          type: 'column',
          attrs: { blockId: allocId() },
          content: [makeEmptyParagraph()],
        })
      }
      content = cols
    } else if (nodeTypeName === 'slide') {
      const cells: EditorNode[] = []
      for (const child of wrapInlineRunsAsParagraphs(content)) {
        if (child.type === 'slideCell') {
          cells.push(child)
        } else if (SCHEMA_BLOCK_TYPES.has(child.type)) {
          cells.push({
            type: 'slideCell',
            content: [child],
          })
        }
      }
      if (cells.length === 0) {
        cells.push({
          type: 'slideCell',
          content: [makeEmptyParagraph()],
        })
      }
      content = cells
    } else if (nodeTypeName === 'table') {
      const rows = content.filter((c) => c.type === 'tableRow')
      if (rows.length === 0) {
        const fallbackBlocks = wrapInlineRunsAsParagraphs(content).filter((c) => SCHEMA_BLOCK_TYPES.has(c.type))
        rows.push({
          type: 'tableRow',
          attrs: { blockId: allocId() },
          content: [
            {
              type: 'tableCell',
              attrs: { blockId: allocId() },
              content: fallbackBlocks.length > 0 ? fallbackBlocks : [makeEmptyParagraph()],
            },
          ],
        })
      }
      content = rows
    } else if (nodeTypeName === 'tableRow') {
      content = content.filter((c) => c.type === 'tableCell' || c.type === 'tableHeader')
    } else if (nodeTypeName === 'codeBlock') {
      content = content.filter((c) => c.type === 'text')
    } else if (nodeTypeName === 'paragraph' || nodeTypeName === 'heading') {
      content = content.filter((c) => INLINE_NODE_TYPES.has(c.type))
    }

    const result: EditorNode = { type: nodeTypeName }
    if (attrs) result.attrs = attrs
    if (content.length > 0) result.content = content
    return result
  }

  const sanitizedDoc = sanitizeNode(normalized, false) ?? {
    type: 'doc',
    content: [makeEmptyParagraph()],
  }
  const pmDoc = editorSchema.nodeFromJSON(sanitizedDoc)
  pmDoc.check()
  return pmDoc
}

type NormalizedPmChildRun = PmNode | PmNode[]

function normalizePmChildren(pmNode: PmNode): NormalizedPmChildRun[] {
  const runs: NormalizedPmChildRun[] = []
  const count = pmNode.content.childCount
  let i = 0
  while (i < count) {
    const child = pmNode.content.child(i)
    if (child.isText) {
      const textRun: PmNode[] = [child]
      i += 1
      while (i < count && pmNode.content.child(i).isText) {
        textRun.push(pmNode.content.child(i))
        i += 1
      }
      runs.push(textRun)
    } else {
      runs.push(child)
      i += 1
    }
  }
  return runs
}

function equalYTextAndPmTexts(yText: Y.XmlText, pmTexts: PmNode[]): boolean {
  const deltas = yText.toDelta() as Array<{ insert: unknown; attributes?: Record<string, unknown> }>
  if (deltas.length !== pmTexts.length) return false
  for (let i = 0; i < deltas.length; i += 1) {
    const delta = deltas[i]!
    const pmText = pmTexts[i]!
    if (delta.insert !== pmText.text) return false
    const yMarkAttrs = delta.attributes ?? {}
    const yMarkKeys = Object.keys(yMarkAttrs)
    if (yMarkKeys.length !== pmText.marks.length) return false
    for (const mark of pmText.marks) {
      if (!(mark.type.name in yMarkAttrs)) return false
      if (!deepEqualNodeAttrs(
        (yMarkAttrs[mark.type.name] as Record<string, unknown>) ?? {},
        mark.attrs as Record<string, unknown>,
      )) {
        return false
      }
    }
  }
  return true
}

function isYChildrenEqualToPmNode(
  yContainer: Y.XmlFragment,
  pmNode: PmNode,
): boolean {
  const yChildren = yContainer.toArray()
  const pmRuns = normalizePmChildren(pmNode)
  if (yChildren.length !== pmRuns.length) return false
  for (let i = 0; i < pmRuns.length; i += 1) {
    const yChild = yChildren[i]
    const pmRun = pmRuns[i]!
    if (Array.isArray(pmRun)) {
      if (!(yChild instanceof Y.XmlText)) return false
      if (!equalYTextAndPmTexts(yChild, pmRun)) return false
    } else {
      if (!(yChild instanceof Y.XmlElement)) return false
      if (!isYElementEqualToPmNode(yChild, pmRun)) return false
    }
  }
  return true
}

function isYElementEqualToPmNode(yEl: Y.XmlElement, pmNode: PmNode): boolean {
  if (yEl.nodeName !== pmNode.type.name) return false
  if (!deepEqualNodeAttrs(yEl.getAttributes() as Record<string, unknown>, pmNode.attrs as Record<string, unknown>)) {
    return false
  }
  return isYChildrenEqualToPmNode(yEl, pmNode)
}

function createYXmlTextFromPmTexts(pmTexts: PmNode[]): Y.XmlText {
  const yText = new Y.XmlText()
  const delta = pmTexts.map((pmText) => {
    const attributes: Record<string, unknown> = {}
    for (const mark of pmText.marks) {
      if (mark.type.name === 'ychange') continue
      attributes[mark.type.name] = cloneAttrValue(mark.attrs)
    }
    return Object.keys(attributes).length > 0
      ? { insert: pmText.text ?? '', attributes }
      : { insert: pmText.text ?? '' }
  })
  yText.applyDelta(delta)
  return yText
}

function createYXmlElementFromPmNode(pmNode: PmNode): Y.XmlElement {
  const yEl = new Y.XmlElement(pmNode.type.name)
  const attrs = pmNode.attrs as Record<string, unknown>
  for (const key of Object.keys(attrs)) {
    if (key === 'ychange') continue
    const val = attrs[key]
    if (val !== null && val !== undefined) {
      yEl.setAttribute(key, cloneAttrValue(val) as unknown as string)
    }
  }
  const runs = normalizePmChildren(pmNode)
  if (runs.length > 0) {
    const yChildren: Array<Y.XmlElement | Y.XmlText> = runs.map((run) =>
      Array.isArray(run) ? createYXmlTextFromPmTexts(run) : createYXmlElementFromPmNode(run),
    )
    yEl.insert(0, yChildren)
  }
  return yEl
}

function syncYElementAttrs(yEl: Y.XmlElement, pmNode: PmNode): void {
  const yAttrs = yEl.getAttributes() as Record<string, unknown>
  const pmAttrs = pmNode.attrs as Record<string, unknown>
  for (const key of Object.keys(pmAttrs)) {
    if (key === 'ychange') continue
    const nextVal = pmAttrs[key]
    if (nextVal === null || nextVal === undefined) {
      if (key in yAttrs) {
        yEl.removeAttribute(key)
      }
    } else if (!deepEqualValue(yAttrs[key], nextVal)) {
      yEl.setAttribute(key, cloneAttrValue(nextVal) as unknown as string)
    }
  }
  for (const key of Object.keys(yAttrs)) {
    if (key === 'ychange') continue
    if (!(key in pmAttrs)) {
      yEl.removeAttribute(key)
    }
  }
}

type MatchPair = { nextIndex: number; oldIndex: number }

/**
 * Longest Increasing Subsequence over `oldIndex` to minimize delete+insert moves
 * while keeping maximal stationary blocks untouched in-place.
 */
function longestIncreasingOldIndices(pairs: MatchPair[]): MatchPair[] {
  if (pairs.length <= 1) return pairs.slice()
  const n = pairs.length
  const tails: number[] = [] // indices into `pairs`
  const prev = new Int32Array(n).fill(-1)

  for (let i = 0; i < n; i += 1) {
    const target = pairs[i]!.oldIndex
    let lo = 0
    let hi = tails.length
    while (lo < hi) {
      const mid = (lo + hi) >>> 1
      if (pairs[tails[mid]!]!.oldIndex < target) lo = mid + 1
      else hi = mid
    }
    if (lo > 0) prev[i] = tails[lo - 1]!
    tails[lo] = i
  }

  const out: MatchPair[] = new Array(tails.length)
  let k = tails[tails.length - 1]!
  for (let idx = tails.length - 1; idx >= 0; idx -= 1) {
    out[idx] = pairs[k]!
    k = prev[k]!
  }
  return out
}

function reconcileYXmlElementInPlace(
  ydoc: Y.Doc,
  yEl: Y.XmlElement,
  pmNode: PmNode,
  meta: { mapping: Map<unknown, unknown>; isOMark: Map<unknown, boolean> },
): void {
  if (isYElementEqualToPmNode(yEl, pmNode)) return
  syncYElementAttrs(yEl, pmNode)
  if (pmNode.isAtom || pmNode.isLeaf) {
    if (yEl.length > 0) yEl.delete(0, yEl.length)
    return
  }
  if (isYChildrenEqualToPmNode(yEl, pmNode)) return
  if (pmNode.isTextblock) {
    // Textblocks (`paragraph`, `heading`, `codeBlock`) have primitive attrs already synced above;
    // `updateYFragment` performs character-level `simpleDiff` on `Y.XmlText` to preserve inline CRDT items.
    updateYFragment(ydoc, yEl, pmNode, meta as never)
    return
  }
  reconcileYXmlBlockChildren(ydoc, yEl, pmNode, meta)
}

function reconcileYXmlBlockChildren(
  ydoc: Y.Doc,
  yContainer: Y.XmlFragment,
  nextPmParent: PmNode,
  meta: { mapping: Map<unknown, unknown>; isOMark: Map<unknown, boolean> },
): void {
  const nextChildren: PmNode[] = []
  for (let i = 0; i < nextPmParent.content.childCount; i += 1) {
    nextChildren.push(nextPmParent.content.child(i))
  }
  const yChildren = yContainer.toArray()

  // Fast path: if container children have no blockId (e.g. `slideCell` inside `slide`), match positionally.
  const anyNextHasBlockId = nextChildren.some((c) => Boolean(getPmNodeBlockId(c)))
  if (!anyNextHasBlockId) {
    const minLen = Math.min(yChildren.length, nextChildren.length)
    for (let i = 0; i < minLen; i += 1) {
      const yChild = yChildren[i]
      const nextChild = nextChildren[i]!
      if (yChild instanceof Y.XmlElement && yChild.nodeName === nextChild.type.name) {
        reconcileYXmlElementInPlace(ydoc, yChild, nextChild, meta)
      } else {
        yContainer.delete(i, 1)
        yContainer.insert(i, [createYXmlElementFromPmNode(nextChild)])
      }
    }
    if (yChildren.length > nextChildren.length) {
      yContainer.delete(nextChildren.length, yChildren.length - nextChildren.length)
    } else if (nextChildren.length > yChildren.length) {
      const toInsert = nextChildren.slice(yChildren.length).map((n) => createYXmlElementFromPmNode(n))
      yContainer.insert(yChildren.length, toInsert)
    }
    return
  }

  // Index existing elements by first occurrence of their `blockId`
  const oldIndexById = new Map<string, number>()
  for (let yi = 0; yi < yChildren.length; yi += 1) {
    const yChild = yChildren[yi]
    if (!(yChild instanceof Y.XmlElement)) continue
    const id = getYElementBlockId(yChild)
    if (id && !oldIndexById.has(id)) {
      oldIndexById.set(id, yi)
    }
  }

  // Collect candidate same-id + same-nodeName matches
  const candidatePairs: MatchPair[] = []
  for (let ni = 0; ni < nextChildren.length; ni += 1) {
    const nextChild = nextChildren[ni]!
    const id = getPmNodeBlockId(nextChild)
    if (!id) continue
    const yi = oldIndexById.get(id)
    if (yi === undefined) continue
    const yChild = yChildren[yi]
    if (yChild instanceof Y.XmlElement && yChild.nodeName === nextChild.type.name) {
      candidatePairs.push({ nextIndex: ni, oldIndex: yi })
    }
  }

  const keptPairs = longestIncreasingOldIndices(candidatePairs)
  const keptOldIndices = new Set<number>(keptPairs.map((p) => p.oldIndex))
  const keptNextIndices = new Set<number>(keptPairs.map((p) => p.nextIndex))

  // Pass A: delete unkept old elements right-to-left (batching contiguous runs)
  let yi = yChildren.length - 1
  while (yi >= 0) {
    if (keptOldIndices.has(yi)) {
      yi -= 1
      continue
    }
    const runEnd = yi
    while (yi > 0 && !keptOldIndices.has(yi - 1)) {
      yi -= 1
    }
    yContainer.delete(yi, runEnd - yi + 1)
    yi -= 1
  }

  // Pass B: walk `nextChildren` in order; reconcile kept elements in-place and insert missing ones
  let curPos = 0
  let ni = 0
  while (ni < nextChildren.length) {
    if (keptNextIndices.has(ni)) {
      const yChild = yContainer.get(curPos)
      const nextChild = nextChildren[ni]!
      if (yChild instanceof Y.XmlElement && yChild.nodeName === nextChild.type.name) {
        reconcileYXmlElementInPlace(ydoc, yChild, nextChild, meta)
      } else {
        // Defensive fallback if concurrent structure differed unexpectedly
        yContainer.delete(curPos, 1)
        yContainer.insert(curPos, [createYXmlElementFromPmNode(nextChild)])
      }
      curPos += 1
      ni += 1
    } else {
      const batch: Y.XmlElement[] = []
      while (ni < nextChildren.length && !keptNextIndices.has(ni)) {
        batch.push(createYXmlElementFromPmNode(nextChildren[ni]!))
        ni += 1
      }
      yContainer.insert(curPos, batch)
      curPos += batch.length
    }
  }
}

function captureTransactionUpdate(
  ydoc: Y.Doc,
  origin: string,
  fn: () => void,
): YDocMutationResult {
  let captured: Uint8Array | null = null
  const onUpdate = (update: Uint8Array, txOrigin: unknown) => {
    if (txOrigin !== origin) return
    captured = captured ? Y.mergeUpdates([captured, update]) : update
  }
  ydoc.on('update', onUpdate)
  try {
    ydoc.transact(fn, origin)
  } finally {
    ydoc.off('update', onUpdate)
  }
  const hasChange = captured !== null && (captured as Uint8Array).byteLength > 0
  return {
    changed: hasChange,
    update: hasChange ? captured : null,
  }
}

/**
 * Convert an `EditorDoc` into a `Y.Doc` (or populate an existing `opts.ydoc`) under `XmlFragment('default')`.
 *
 * Always validates through `normalizeEditorDoc` + `editorSchema.nodeFromJSON` (auto-filling an empty doc
 * with a single empty `paragraph` to satisfy `doc: block+`).
 * Always uses Yjs's standard random `clientID` (`new Y.Doc({ gc: true })`) — NEVER hardcodes `clientID = 0`.
 */
export function editorDocToYDoc(
  doc: EditorDoc,
  opts?: { ydoc?: Y.Doc; origin?: string },
): Y.Doc {
  const pmDoc = preparePmDoc(doc)
  const ydoc = opts?.ydoc ?? new Y.Doc({ gc: true })
  const origin = opts?.origin ?? 'genesis'
  const fragment = ydoc.getXmlFragment(YJS_DOC_FIELD)

  if (fragment.length === 0) {
    ydoc.transact(() => {
      prosemirrorToYXmlFragment(pmDoc as never, fragment)
    }, origin)
  } else {
    ydoc.transact(() => {
      reconcileYXmlBlockChildren(ydoc, fragment, pmDoc, { mapping: new Map(), isOMark: new Map() })
    }, origin)
  }
  return ydoc
}

/**
 * Read `Y.Doc`'s `'default'` XmlFragment back into an `EditorDoc` via `editorSchema`.
 * Returns `{ type: 'doc', content: [] }` when the fragment is empty.
 */
export function yDocToEditorDoc(ydoc: Y.Doc): EditorDoc {
  const fragment = ydoc.getXmlFragment(YJS_DOC_FIELD)
  if (fragment.length === 0) {
    return { type: 'doc', content: [] }
  }
  const pmRoot = yXmlFragmentToProseMirrorRootNode(fragment, editorSchema as never) as unknown as PmNode
  const json = pmRoot.toJSON() as { type?: string; content?: EditorNode[] }
  return {
    type: 'doc',
    content: Array.isArray(json.content) ? json.content : [],
  }
}

/**
 * Reconcile a full target `EditorDoc` into an existing `Y.Doc` inside a single `ydoc.transact(..., origin)`.
 *
 * Matches top-level and nested blocks by `blockId` (using LIS to minimize moves) so unchanged blocks
 * retain their exact Yjs CRDT identity and only mutated blocks/text ranges emit updates.
 */
export function reconcileEditorDocIntoYDoc(
  ydoc: Y.Doc,
  nextDocRaw: EditorDoc,
  origin = 'server',
): YDocMutationResult {
  const pmDoc = preparePmDoc(nextDocRaw)
  const fragment = ydoc.getXmlFragment(YJS_DOC_FIELD)
  return captureTransactionUpdate(ydoc, origin, () => {
    reconcileYXmlBlockChildren(ydoc, fragment, pmDoc, { mapping: new Map(), isOMark: new Map() })
  })
}

/**
 * Deterministically deduplicate `blockId` across the entire `Y.Doc` in document pre-order.
 *
 * - The first occurrence of any `blockId` in document order is preserved untouched.
 * - Any subsequent duplicate (or empty `blockId` on an addressable block) is assigned a fresh unique ID.
 * - Every `editorBlock` is kept strictly synchronized with `attrs.id === attrs.blockId`.
 * - Executes in a single transaction and is strictly idempotent.
 */
export function deduplicateYDocBlockIds(
  ydoc: Y.Doc,
  origin = 'server-dedup',
): YDocDedupResult {
  const fragment = ydoc.getXmlFragment(YJS_DOC_FIELD)
  if (fragment.length === 0) {
    return { changed: false, reassigned: 0, update: null }
  }

  // Pass 0: collect all pre-existing IDs so newly allocated IDs can never collide with later blocks
  const allKnownIds = new Set<string>()
  const collectIds = (container: Y.XmlFragment) => {
    for (const child of container.toArray()) {
      if (!(child instanceof Y.XmlElement)) continue
      if (hasSchemaBlockIdAttr(child.nodeName)) {
        const bid = normalizeNonEmptyId(child.getAttribute('blockId'))
        if (bid) allKnownIds.add(bid)
        if (child.nodeName === 'editorBlock') {
          const eid = normalizeNonEmptyId(child.getAttribute('id'))
          if (eid) allKnownIds.add(eid)
        }
      }
      if (child.length > 0) collectIds(child)
    }
  }
  collectIds(fragment)

  const seen = new Set<string>()
  let reassigned = 0

  const allocUniqueId = (): string => {
    let id = createEditorBlockId()
    while (seen.has(id) || allKnownIds.has(id)) {
      id = createEditorBlockId()
    }
    seen.add(id)
    allKnownIds.add(id)
    return id
  }

  const walkAndDedup = (container: Y.XmlFragment) => {
    for (const child of container.toArray()) {
      if (!(child instanceof Y.XmlElement)) continue
      if (hasSchemaBlockIdAttr(child.nodeName)) {
        const isEditorBlock = child.nodeName === 'editorBlock'
        const rawBlockId = normalizeNonEmptyId(child.getAttribute('blockId'))
        const rawId = isEditorBlock ? normalizeNonEmptyId(child.getAttribute('id')) : ''
        const candidate = isEditorBlock ? (rawId || rawBlockId) : rawBlockId

        if (!candidate || seen.has(candidate)) {
          const nextId = allocUniqueId()
          child.setAttribute('blockId', nextId)
          if (isEditorBlock) {
            child.setAttribute('id', nextId)
          }
          reassigned += 1
        } else {
          seen.add(candidate)
          if (child.getAttribute('blockId') !== candidate) {
            child.setAttribute('blockId', candidate)
          }
          if (isEditorBlock && child.getAttribute('id') !== candidate) {
            child.setAttribute('id', candidate)
          }
        }
      }
      if (child.length > 0) {
        walkAndDedup(child)
      }
    }
  }

  const res = captureTransactionUpdate(ydoc, origin, () => {
    walkAndDedup(fragment)
  })

  return {
    changed: res.changed,
    reassigned,
    update: res.update,
  }
}
