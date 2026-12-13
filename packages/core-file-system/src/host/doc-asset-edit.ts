import { readFile } from 'node:fs/promises'
import { isAbsolute, resolve } from 'node:path'
import {
  DATABASE_CHANNEL,
  databaseChannelPayload,
  type CollectionSpec,
  type DbRecord,
} from '@biu/type-file-system'
import {
  blockRowsToDoc,
  cloneEditorNode,
  createEditorBlockId,
  editorNodeBlockId,
  formatBlockTreeOutline,
  isAddressableBlockType,
  isEditorBlockId,
  isEditorDoc,
  normalizeEditorDoc,
  parseMarkdownBlocks,
  serializeDocFallbackMarkdown,
  serializeNodeCleanMarkdown,
  setEditorNodeBlockId,
  stableNodeJson,
  type EditorBlockRow,
  type EditorDoc,
  type EditorNode,
  type StructuredTableCellInput,
} from '@biu/type-file-system/editor-doc'
import type { StructuredColumnsInput, StructuredTableInput } from '@biu/host-storage/editor-content'
import {
  MENTION_KIND_PATH,
  listMentionRefs,
  mentionRefsByCollection,
  projectMentionLabels,
  stripMentionLabels,
} from '../mention-markup.ts'
import { normalizeCollectionPath } from '../paths.ts'

import { splitPath } from './db-query-helpers.ts'
import {
  collectAssetNames,
  isAssetFileName,
  mimeOfAsset,
  type FileSystemAssets,
} from './assets-store.ts'
import {
  asContentText,
  findReplaceText,
  insertText,
  mutationLocus,
  outlineContent,
  replaceLinesText,
  resolveContentCommand,
  strReplaceText,
  viewContent,
  writeContentText,
  type ContentCommand,
} from './content-edit.ts'
import type { MutateContentBlockInput } from './db-content-revisions.ts'
import { isTextDoc } from './schema-coerce.ts'
import type { TagStore } from './tags-store.ts'

export type DocAssetEditHost = {
  collection(pathOrId: string): CollectionSpec | undefined
  content(path: string): Promise<{
    kind: 'content'
    path: string
    field: string
    value: unknown
    version?: number
    doc?: unknown
    format?: string
  }>
  writeContent(
    path: string,
    value: unknown,
    expectedVersion?: number,
    opts?: { skipRevision?: boolean; doc?: unknown; baseDoc?: unknown; force?: boolean },
  ): Promise<unknown>
  listContentBlocks?(path: string): Promise<EditorBlockRow[]>
  mutateContentBlock?(
    path: string,
    input: MutateContentBlockInput,
    expectedVersion?: number,
  ): Promise<{ blockId?: string; parentId?: string; rank?: number; version?: number }>
  contentTitle(path: string): Promise<string>
  assertLiveRecord(
    spec: CollectionSpec,
    id: string,
    action?: 'resource:read' | 'resource:update' | 'resource:list',
    record?: { id?: unknown },
  ): void
  assertLiveRecordAsync?(
    spec: CollectionSpec,
    id: string,
    action?: 'resource:read' | 'resource:update' | 'resource:list',
    record?: { id?: unknown },
  ): Promise<void>
  tags: TagStore
  assets: FileSystemAssets
  recordContentEdit?: (path: string, before: string, after: string, title: string) => Promise<void>
  broadcast?: (type: string, payload: unknown) => void
}

async function readLocalWriteFile(raw: string) {
  const file = isAbsolute(raw) ? raw : resolve(process.cwd(), raw)
  try {
    return await readFile(file)
  } catch {
    throw new Error(`cannot read from: ${raw}`)
  }
}

/**
 * 写入侧正文：短文本用 value/new_str 内联；长文本用 from 读本地文件（工作区或 /tmp）。
 * 两者都可出现在参数里；给了 from 就用文件内容。write 只用 value；
 * insert / str_replace / find_replace / replace_lines 只用 new_str。
 */
async function resolveIncomingText(command: ContentCommand, args: Record<string, unknown>): Promise<string> {
  const rawFrom = String(args.from ?? '').trim()
  if (rawFrom) {
    const bytes = await readLocalWriteFile(rawFrom)
    return bytes.toString('utf8')
  }
  if (command === 'write') {
    if (args.value === undefined) {
      throw new Error(
        'write needs string "value" or "from" (example: {"path":"/pages/<id>","command":"write","value":"# 标题\\n正文"})',
      )
    }
    return asContentText(args.value)
  }
  if (command === 'insert' || command === 'replace_lines') {
    if (typeof args.new_str !== 'string') throw new Error(`${command} needs new_str or from`)
    return args.new_str
  }
  if (command === 'replace_block' || command === 'insert_block') {
    if (typeof args.new_str === 'string') return args.new_str
    if (typeof args.markdown === 'string') return args.markdown
    return ''
  }
  return typeof args.new_str === 'string' ? args.new_str : String(args.new_str ?? '')
}

function parseOptionalJsonObject(raw: unknown, label: string): Record<string, unknown> | undefined {
  if (raw === undefined || raw === null) return undefined
  if (typeof raw === 'string') {
    const trimmed = raw.trim()
    if (!trimmed) return undefined
    let parsed: unknown
    try {
      parsed = JSON.parse(trimmed)
    } catch {
      throw new Error(`${label} must be a valid JSON object`)
    }
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      throw new Error(`${label} must be a JSON object`)
    }
    return parsed as Record<string, unknown>
  }
  if (typeof raw === 'object' && !Array.isArray(raw)) {
    return raw as Record<string, unknown>
  }
  throw new Error(`${label} must be a JSON object`)
}

function parseStructuredColumnsArg(raw: unknown): StructuredColumnsInput | undefined {
  const obj = parseOptionalJsonObject(raw, 'columns')
  if (!obj) return undefined
  if (!Array.isArray(obj.columns)) {
    throw new Error('columns.columns must be an array')
  }
  const ratios = Array.isArray(obj.ratios) ? obj.ratios.map((n) => Number(n)).filter((n) => Number.isFinite(n) && n > 0) : undefined
  const columns = obj.columns.map((item) => {
    if (typeof item === 'string') return stripMentionLabels(item)
    if (Array.isArray(item)) return item as EditorNode[]
    return stripMentionLabels(String(item ?? ''))
  })
  return { ...(ratios && ratios.length ? { ratios } : {}), columns }
}

function parseStructuredTableArg(raw: unknown): StructuredTableInput | undefined {
  const obj = parseOptionalJsonObject(raw, 'table')
  if (!obj) return undefined
  if (!Array.isArray(obj.rows)) {
    throw new Error('table.rows must be a 2D array')
  }
  const rows: Array<Array<StructuredTableCellInput>> = obj.rows.map((row) => {
    if (!Array.isArray(row)) throw new Error('each item in table.rows must be an array')
    return row.map((cell): StructuredTableCellInput => {
      if (typeof cell === 'string') return stripMentionLabels(cell)
      if (cell && typeof cell === 'object' && !Array.isArray(cell)) {
        const rec = cell as Record<string, unknown>
        return {
          ...(typeof rec.text === 'string' ? { text: stripMentionLabels(rec.text) } : {}),
          ...(typeof rec.markdown === 'string' ? { markdown: stripMentionLabels(rec.markdown) } : {}),
          ...(typeof rec.header === 'boolean' ? { header: rec.header } : {}),
          ...(typeof rec.background === 'string' || rec.background === null ? { background: rec.background } : {}),
          ...(rec.align === 'left' || rec.align === 'center' || rec.align === 'right' || rec.align === null
            ? { align: rec.align }
            : {}),
          ...(rec.colspan !== undefined ? { colspan: Number(rec.colspan) } : {}),
          ...(rec.rowspan !== undefined ? { rowspan: Number(rec.rowspan) } : {}),
        }
      }
      return stripMentionLabels(String(cell ?? ''))
    })
  })
  return { rows }
}

function compactBlockAttrs(block: EditorBlockRow): Record<string, unknown> | undefined {
  const a = block.attrs ?? {}
  const out: Record<string, unknown> = {}
  if (block.type === 'columns' && Array.isArray(a.ratios)) {
    out.ratios = a.ratios
  } else if (block.type === 'heading' && a.level != null) {
    out.level = Number(a.level)
  } else if (block.type === 'codeBlock' && typeof a.language === 'string' && a.language.trim()) {
    out.language = a.language.trim()
  } else if (block.type === 'tableCell' || block.type === 'tableHeader') {
    if (typeof a.background === 'string' && a.background.trim()) out.background = a.background.trim()
    if (typeof a.align === 'string' && a.align.trim()) out.align = a.align.trim()
    if (Number(a.colspan) > 1) out.colspan = Number(a.colspan)
    if (Number(a.rowspan) > 1) out.rowspan = Number(a.rowspan)
  } else if (block.type === 'slide') {
    if (typeof a.layout === 'string' && a.layout.trim()) out.layout = a.layout.trim()
    if (typeof a.bg === 'string' && a.bg.trim()) out.bg = a.bg.trim()
  } else if (block.type === 'taskItem' && typeof a.checked === 'boolean') {
    out.checked = a.checked
  } else if (block.type === 'orderedList' && Number(a.start) > 1) {
    out.start = Number(a.start)
  } else if (block.type === 'image') {
    if (typeof a.src === 'string' && a.src) out.src = a.src
    if (typeof a.alt === 'string' && a.alt) out.alt = a.alt
    if (Number(a.width) > 0) out.width = Number(a.width)
    if (typeof a.align === 'string' && a.align && a.align !== 'left') out.align = a.align
  } else if (block.type === 'editorBlock') {
    const data = a.data && typeof a.data === 'object' && !Array.isArray(a.data) ? (a.data as Record<string, unknown>) : null
    if (data && typeof data.title === 'string' && data.title.trim()) out.title = data.title.trim()
  }
  return Object.keys(out).length ? out : undefined
}

const RECONCILE_CONTAINER_TYPES = new Set([
  'columns',
  'column',
  'table',
  'tableRow',
  'tableCell',
  'tableHeader',
  'slide',
  'blockquote',
  'bulletList',
  'orderedList',
  'taskList',
  'listItem',
  'taskItem',
])

function collectSubtreeIds(nodes: readonly EditorNode[] | undefined, out: Set<string>): void {
  if (!Array.isArray(nodes)) return
  for (const node of nodes) {
    const id = editorNodeBlockId(node)
    if (id) out.add(id)
    if (Array.isArray(node.content)) collectSubtreeIds(node.content, out)
  }
}

function claimUniqueId(preferred: string, usedIds: Set<string>, avoidIds?: Set<string>): string {
  const clean = isEditorBlockId(preferred) ? preferred.trim() : ''
  if (clean && !usedIds.has(clean) && !avoidIds?.has(clean)) {
    usedIds.add(clean)
    return clean
  }
  let id = createEditorBlockId()
  while (usedIds.has(id) || avoidIds?.has(id)) id = createEditorBlockId()
  usedIds.add(id)
  return id
}

function cloneAndRegisterSubtree(node: EditorNode, usedIds: Set<string>, avoidIds?: Set<string>): EditorNode {
  const cloned = cloneEditorNode(node)
  const walk = (cur: EditorNode): EditorNode => {
    let next = cur
    if (isAddressableBlockType(cur.type)) {
      const id = claimUniqueId(editorNodeBlockId(cur), usedIds, avoidIds)
      next = setEditorNodeBlockId(cur, id)
    }
    if (Array.isArray(next.content)) {
      next = { ...next, content: next.content.map(walk) }
    }
    return next
  }
  return walk(cloned)
}

function normalizedTableCellAttrs(attrs?: Record<string, unknown>) {
  const a = attrs ?? {}
  return {
    background: typeof a.background === 'string' ? a.background.trim() : '',
    align: a.align === 'left' || a.align === 'center' || a.align === 'right' ? a.align : '',
    colspan: Number(a.colspan) > 1 ? Math.round(Number(a.colspan)) : 1,
    rowspan: Number(a.rowspan) > 1 ? Math.round(Number(a.rowspan)) : 1,
  }
}

function sameNodeMarkdownProjection(oldNode: EditorNode, newNode: EditorNode): boolean {
  if (oldNode.type !== newNode.type) return false
  if (oldNode.type === 'editorBlock') {
    const oa = oldNode.attrs ?? {}
    const na = newNode.attrs ?? {}
    return (
      String(oa.kind ?? 'card') === String(na.kind ?? 'card') &&
      String(oa.plugin ?? '') === String(na.plugin ?? '') &&
      stableNodeJson(oa.data ?? {}) === stableNodeJson(na.data ?? {})
    )
  }
  if (oldNode.type === 'tableRow' || oldNode.type === 'listItem' || oldNode.type === 'column') {
    const ok = Array.isArray(oldNode.content) ? oldNode.content : []
    const nk = Array.isArray(newNode.content) ? newNode.content : []
    if (ok.length !== nk.length) return false
    return ok.every((child, idx) => sameNodeMarkdownProjection(child, nk[idx]!))
  }
  if (oldNode.type === 'tableCell' || oldNode.type === 'tableHeader') {
    const oa = normalizedTableCellAttrs(oldNode.attrs)
    const na = normalizedTableCellAttrs(newNode.attrs)
    if (
      oa.background !== na.background ||
      oa.align !== na.align ||
      oa.colspan !== na.colspan ||
      oa.rowspan !== na.rowspan
    ) {
      return false
    }
    const ok = Array.isArray(oldNode.content) ? oldNode.content : []
    const nk = Array.isArray(newNode.content) ? newNode.content : []
    if (ok.length !== nk.length) return false
    return ok.every((child, idx) => sameNodeMarkdownProjection(child, nk[idx]!))
  }
  if (oldNode.type === 'taskItem') {
    if (Boolean(oldNode.attrs?.checked) !== Boolean(newNode.attrs?.checked)) return false
    const ok = Array.isArray(oldNode.content) ? oldNode.content : []
    const nk = Array.isArray(newNode.content) ? newNode.content : []
    if (ok.length !== nk.length) return false
    return ok.every((child, idx) => sameNodeMarkdownProjection(child, nk[idx]!))
  }
  return serializeNodeCleanMarkdown(oldNode).trim() === serializeNodeCleanMarkdown(newNode).trim()
}

function isCompatibleReconcileType(oldType: string, newType: string): boolean {
  if (oldType === newType) return true
  return (
    (oldType === 'tableCell' || oldType === 'tableHeader') &&
    (newType === 'tableCell' || newType === 'tableHeader')
  )
}

function mergeContainerAttrs(
  oldNode: EditorNode,
  newNode: EditorNode,
  blockId: string,
): Record<string, unknown> {
  const merged: Record<string, unknown> = { ...(oldNode.attrs ?? {}) }
  const nextAttrs = newNode.attrs ?? {}
  for (const [key, val] of Object.entries(nextAttrs)) {
    if (key === 'blockId' || val === undefined) continue
    merged[key] = val
  }
  merged.blockId = blockId
  return merged
}

function reconcileNodeList(
  oldNodes: readonly EditorNode[],
  newNodes: readonly EditorNode[],
  usedIds: Set<string>,
  reservedOldIds: Set<string>,
  isTopLevel: boolean,
): EditorNode[] {
  const matchedOldIndices = new Set<number>()
  const matchForNew = new Array<number>(newNodes.length).fill(-1)

  // Pass 1: Match top-level blocks by explicit `<!-- biu:... -->` blockId stamp
  if (isTopLevel) {
    const oldById = new Map<string, number>()
    for (let oi = 0; oi < oldNodes.length; oi += 1) {
      const id = editorNodeBlockId(oldNodes[oi])
      if (id && !oldById.has(id)) oldById.set(id, oi)
    }
    for (let ni = 0; ni < newNodes.length; ni += 1) {
      const newId = editorNodeBlockId(newNodes[ni])
      if (!newId) continue
      const oi = oldById.get(newId)
      if (oi !== undefined && !matchedOldIndices.has(oi)) {
        matchForNew[ni] = oi
        matchedOldIndices.add(oi)
      }
    }
  }

  // Pass 2a: Exact unchanged Markdown projection at the same index (keeps identical sibling nodes stable)
  for (let ni = 0; ni < newNodes.length; ni += 1) {
    if (matchForNew[ni] !== -1) continue
    if (ni < oldNodes.length && !matchedOldIndices.has(ni) && sameNodeMarkdownProjection(oldNodes[ni]!, newNodes[ni]!)) {
      matchForNew[ni] = ni
      matchedOldIndices.add(ni)
    }
  }

  // Pass 2b: Exact unchanged Markdown projection at shifted indices (e.g., blocks shifted by insert/delete)
  for (let ni = 0; ni < newNodes.length; ni += 1) {
    if (matchForNew[ni] !== -1) continue
    for (let oi = 0; oi < oldNodes.length; oi += 1) {
      if (matchedOldIndices.has(oi)) continue
      if (sameNodeMarkdownProjection(oldNodes[oi]!, newNodes[ni]!)) {
        matchForNew[ni] = oi
        matchedOldIndices.add(oi)
        break
      }
    }
  }

  // Pass 3: Positional type-compatible matching inside gaps between monotonic anchors (for modified blocks)
  const anchors: Array<{ ni: number; oi: number }> = []
  let lastAnchorOi = -1
  for (let ni = 0; ni < newNodes.length; ni += 1) {
    const oi = matchForNew[ni]!
    if (oi > lastAnchorOi) {
      anchors.push({ ni, oi })
      lastAnchorOi = oi
    }
  }
  anchors.push({ ni: newNodes.length, oi: oldNodes.length })

  let startNi = 0
  let startOi = 0
  for (const anchor of anchors) {
    const gapOld: number[] = []
    for (let oi = startOi; oi < anchor.oi; oi += 1) {
      if (!matchedOldIndices.has(oi)) gapOld.push(oi)
    }
    const gapNew: number[] = []
    for (let ni = startNi; ni < anchor.ni; ni += 1) {
      if (matchForNew[ni] === -1) gapNew.push(ni)
    }
    for (const ni of gapNew) {
      const newType = newNodes[ni]!.type
      const posInGap = gapOld.findIndex((oi) => isCompatibleReconcileType(oldNodes[oi]!.type, newType))
      if (posInGap >= 0) {
        const oi = gapOld.splice(posInGap, 1)[0]!
        matchForNew[ni] = oi
        matchedOldIndices.add(oi)
      }
    }
    startNi = anchor.ni + 1
    startOi = anchor.oi + 1
  }

  // Build reconciled nodes
  return newNodes.map((newNode, ni) => {
    const oi = matchForNew[ni]!
    if (oi === -1) {
      return cloneAndRegisterSubtree(newNode, usedIds, reservedOldIds)
    }
    const oldNode = oldNodes[oi]!
    if (sameNodeMarkdownProjection(oldNode, newNode)) {
      return cloneAndRegisterSubtree(oldNode, usedIds)
    }
    const preservedId = claimUniqueId(editorNodeBlockId(oldNode), usedIds)
    if (
      isCompatibleReconcileType(oldNode.type, newNode.type) &&
      RECONCILE_CONTAINER_TYPES.has(newNode.type)
    ) {
      const oldKids = Array.isArray(oldNode.content) ? oldNode.content : []
      const newKids = Array.isArray(newNode.content) ? newNode.content : []
      const reconciledKids = reconcileNodeList(oldKids, newKids, usedIds, reservedOldIds, false)
      return {
        ...cloneEditorNode(newNode),
        attrs: mergeContainerAttrs(oldNode, newNode, preservedId),
        content: reconciledKids,
      }
    }
    const clonedNew = cloneEditorNode(newNode)
    const stamped = setEditorNodeBlockId(clonedNew, preservedId)
    if (Array.isArray(stamped.content)) {
      return {
        ...stamped,
        content: stamped.content.map((child) => cloneAndRegisterSubtree(child, usedIds, reservedOldIds)),
      }
    }
    return stamped
  })
}

/**
 * Reconciles a Markdown text edit (`str_replace` / `find_replace` / `insert` / `replace_lines`)
 * back into an existing `doc-v1` `EditorDoc`, preserving untouched blocks verbatim (with all nested
 * `blockId`s, inline marks, table cell attrs, and `editorBlock` data) and recursively preserving
 * `blockId`s & untouched siblings inside edited containers (`columns`, `table`, `slide`, lists, etc.).
 */
function reconcileMarkdownIntoEditorDoc(currentDoc: EditorDoc, nextText: string): EditorDoc {
  const baseDoc = normalizeEditorDoc(currentDoc).doc
  const parsedNext = parseMarkdownBlocks(nextText).doc
  const reservedOldIds = new Set<string>()
  collectSubtreeIds(baseDoc.content, reservedOldIds)
  const usedIds = new Set<string>()
  const reconciledContent = reconcileNodeList(
    baseDoc.content,
    parsedNext.content,
    usedIds,
    reservedOldIds,
    true,
  )
  return normalizeEditorDoc({ type: 'doc', content: reconciledContent }).doc
}

function resolveFindReplace(text: string, args: Record<string, unknown>) {
  return findReplaceText(text, args.old_str, args.new_str, {
    regex: args.regex,
    all: args.all,
    count: args.count,
  })
}

async function resolveMentionTitles(
  host: Pick<DocAssetEditHost, 'collection'>,
  markdown: string,
): Promise<Record<string, string>> {
  const groups = mentionRefsByCollection(listMentionRefs(markdown))
  const titles: Record<string, string> = {}
  for (const [path, ids] of groups) {
    const spec = host.collection(path)
    if (!spec) continue
    const rows = await spec.list({ ids })
    const kind = (Object.entries(MENTION_KIND_PATH).find(([, item]) => item === path)?.[0] ??
      'page') as keyof typeof MENTION_KIND_PATH
    for (const row of rows) {
      const id = String(row.id ?? '').trim()
      if (!id || !ids.includes(id)) continue
      const title = String(row.title ?? row.name ?? '').trim()
      if (title) titles[`${kind}/${id}`] = title
    }
  }
  return titles
}

export async function executeEditContent(
  host: DocAssetEditHost,
  path: string,
  args: Record<string, unknown> = {},
) {
  const command = resolveContentCommand(args)
  const current = await host.content(path)
  const text = stripMentionLabels(asContentText(current.value))
  if (command === 'outline') {
    const out = outlineContent(text)
    return {
      kind: 'content' as const,
      path: current.path,
      field: current.field,
      command,
      total: out.total,
      headings: out.headings,
      text: out.text,
    }
  }
  if (command === 'blocks') {
    const blocks = host.listContentBlocks ? await host.listContentBlocks(current.path) : []
    const docForTree = isEditorDoc(current.doc)
      ? current.doc
      : blocks.length > 0
        ? blockRowsToDoc(blocks)
        : text
          ? parseMarkdownBlocks(text).doc
          : { type: 'doc' as const, content: [] }
    const tree = formatBlockTreeOutline(docForTree)
    return {
      kind: 'content' as const,
      path: current.path,
      field: current.field,
      command,
      version: current.version,
      tree,
      blocks: blocks.map((b) => {
        const attrs = compactBlockAttrs(b)
        return {
          blockId: b.blockId,
          parentId: b.parentId ?? '',
          rank: b.rank,
          type: b.type,
          ...(b.kind ? { kind: b.kind } : {}),
          ...(b.plugin ? { plugin: b.plugin } : {}),
          ...(attrs ? { attrs } : {}),
          summary: b.textPlain.replace(/\s+/g, ' ').trim().slice(0, 120),
        }
      }),
    }
  }
  if (
    command === 'replace_block' ||
    command === 'insert_block' ||
    command === 'delete_block' ||
    command === 'move_block' ||
    command === 'patch_block'
  ) {
    if (!host.mutateContentBlock) throw new Error(`${command} is not supported on this host`)
    const blockId = String(args.block_id ?? args.blockId ?? '').trim()
    const parentId = String(args.parent_id ?? args.parentId ?? '').trim()
    const targetParentId = String(args.target_parent_id ?? args.targetParentId ?? args.parent_id ?? args.parentId ?? '').trim()
    const hasAfter = args.after_block_id !== undefined || args.afterBlockId !== undefined
    const afterBlockId = hasAfter ? String(args.after_block_id ?? args.afterBlockId ?? '').trim() : undefined

    let incomingMd: string | undefined
    let columnsArg: StructuredColumnsInput | undefined
    let tableArg: StructuredTableInput | undefined
    if (command === 'replace_block' || command === 'insert_block') {
      columnsArg = parseStructuredColumnsArg(args.columns)
      tableArg = parseStructuredTableArg(args.table)
      if (!columnsArg && !tableArg) {
        incomingMd = stripMentionLabels(await resolveIncomingText(command, args))
      }
    }
    const patchAttrs = command === 'patch_block' ? parseOptionalJsonObject(args.attrs, 'patch_block attrs') : undefined
    const patchData = command === 'patch_block' ? parseOptionalJsonObject(args.data, 'patch_block data') : undefined

    const mutated = await host.mutateContentBlock(
      current.path,
      {
        op: command,
        blockId: blockId || undefined,
        parentId: parentId || undefined,
        targetParentId: targetParentId || undefined,
        afterBlockId,
        markdown: incomingMd,
        columns: columnsArg,
        table: tableArg,
        attrs: patchAttrs,
        plugin: typeof args.plugin === 'string' ? args.plugin : undefined,
        data: patchData,
        replace: args.replace === true,
      },
      current.version,
    )
    const written = await host.content(current.path)
    const after = asContentText(written.value)
    const title = await host.contentTitle(current.path)
    await host.recordContentEdit?.(current.path, text, after, title)
    return {
      kind: 'content' as const,
      path: current.path,
      field: current.field,
      command,
      ok: true as const,
      ...(mutated.blockId ? { block_id: mutated.blockId } : {}),
      ...(mutated.parentId ? { parent_id: mutated.parentId } : {}),
      ...(mutated.rank != null ? { rank: mutated.rank } : {}),
      ...(mutated.version != null ? { version: mutated.version } : {}),
      replaced: undefined as number | undefined,
      start_line: undefined as number | undefined,
      end_line: undefined as number | undefined,
      text: undefined as string | undefined,
    }
  }
  if (command === 'view') {
    const viewed = viewContent(text, args.view_range, args.grep)
    const titles = await resolveMentionTitles(host, viewed.text)
    return {
      kind: 'content' as const,
      path: current.path,
      field: current.field,
      command,
      start: viewed.start,
      end: viewed.end,
      total: viewed.total,
      ...(viewed.matched !== undefined ? { matched: viewed.matched } : {}),
      truncated: viewed.truncated,
      text: projectMentionLabels(viewed.text, titles),
    }
  }
  let replaced: number | undefined
  const incoming = stripMentionLabels(await resolveIncomingText(command, args))
  const oldStr = args.old_str != null ? stripMentionLabels(String(args.old_str)) : args.old_str
  const patch = { ...args, old_str: oldStr, new_str: incoming, ...(command === 'write' ? { value: incoming } : {}) }
  const next =
    command === 'write'
      ? writeContentText(incoming)
      : command === 'str_replace'
        ? strReplaceText(text, oldStr, incoming)
        : command === 'find_replace'
          ? resolveFindReplace(text, { ...args, old_str: oldStr, new_str: incoming })
          : command === 'insert'
            ? insertText(text, args.insert_line, incoming)
            : replaceLinesText(text, args.start_line, args.end_line, incoming)
  if (typeof next === 'object') {
    replaced = next.replaced
  }
  const nextText = typeof next === 'object' ? next.text : next
  const reconciledDoc =
    command !== 'write' && isEditorDoc(current.doc)
      ? reconcileMarkdownIntoEditorDoc(current.doc, nextText)
      : null
  const saved = reconciledDoc
    ? await host.writeContent(path, '', current.version, { doc: reconciledDoc })
    : await host.writeContent(path, nextText, current.version)
  const locus = mutationLocus(command === 'find_replace' ? 'str_replace' : command, text, nextText, patch)
  const savedRec = saved && typeof saved === 'object' ? (saved as { value?: unknown }) : null
  const savedValue = savedRec && savedRec.value !== undefined ? asContentText(savedRec.value) : ''
  const after = savedValue
    ? savedValue
    : reconciledDoc
      ? serializeDocFallbackMarkdown(reconciledDoc)
      : savedRec && savedRec.value !== undefined
        ? savedValue
        : asContentText((await host.content(current.path)).value)
  const title = await host.contentTitle(current.path)
  await host.recordContentEdit?.(current.path, text, after, title)
  return {
    kind: 'content' as const,
    path: current.path,
    field: current.field,
    command,
    ok: true as const,
    ...(replaced != null ? { replaced } : {}),
    ...(locus
      ? {
          start_line: locus.start_line,
          end_line: locus.end_line,
          ...(locus.text ? { text: locus.text } : {}),
          ...(locus.hunks?.length ? { hunks: locus.hunks } : {}),
        }
      : {}),
  }
}

function broadcastAssetChange(host: DocAssetEditHost, path: string, name: string, etag: string) {
  host.broadcast?.(DATABASE_CHANNEL, databaseChannelPayload('asset', { asset: { name, etag, path } }))
}

export async function executeEditAsset(
  host: DocAssetEditHost,
  path: string,
  args: Record<string, unknown> = {},
) {
  const parts = splitPath(path)
  if (parts.length !== 2) throw new Error(`cannot asset: ${normalizeCollectionPath(path)}`)
  const spec = host.collection(`/${parts[0]}`)
  if (!spec) throw new Error(`unknown collection: /${parts[0]}`)
  const record = (await spec.get(parts[1]!)) as DbRecord | null
  if (!record) throw new Error(`unknown record: ${spec.path}/${parts[1]}`)
  const from = String(args.from ?? '').trim()
  const command = String(args.command ?? (args.value != null || from ? 'write' : 'view'))
  if (host.assertLiveRecordAsync) {
    await host.assertLiveRecordAsync(spec, record.id, command === 'view' ? 'resource:read' : 'resource:update', record)
  } else {
    host.assertLiveRecord(spec, record.id, command === 'view' ? 'resource:read' : 'resource:update', record)
  }
  const banner = await host.tags.recordBannerAsync(spec.path, record.id)
  const listedNames = await host.tags.listedAttachmentNamesAsync(spec.path, record.id)
  const names = new Set([...collectAssetNames(record, banner), ...listedNames])
  const file = String(args.name ?? '')
    .trim()
    .replace(/^assets\//, '')
    .replace(/^.*[/\\]/, '')
  const recPath = `${spec.path}/${record.id}`
  if (command === 'view' && !file) {
    const assets = []
    for (const name of [...names].sort()) {
      try {
        const read = await host.assets.readAny(name)
        assets.push({ name, etag: read.etag, type: read.type })
      } catch {
        assets.push({ name, missing: true })
      }
    }
    return { kind: 'asset' as const, path: recPath, command: 'view' as const, assets }
  }
  if (!isAssetFileName(file)) throw new Error('invalid asset')
  if (command === 'view') {
    if (!names.has(file)) throw new Error(`asset not referenced: ${file}`)
    try {
      const read = await host.assets.readAny(file)
      const text =
        read.type.startsWith('text/') || read.type.includes('json') ? read.bytes.toString('utf8') : undefined
      return {
        kind: 'asset' as const,
        path: recPath,
        command: 'view' as const,
        name: file,
        etag: read.etag,
        type: read.type,
        ...(text != null ? { text } : {}),
      }
    } catch {
      return {
        kind: 'asset' as const,
        path: recPath,
        command: 'view' as const,
        name: file,
        missing: true,
        etag: '',
      }
    }
  }
  if (command !== 'write') throw new Error(`unknown asset command: ${command}`)
  const body = from ? await readLocalWriteFile(from) : String(args.value ?? '')
  if (!from && args.value == null) throw new Error('write needs value or from')
  const written = await host.assets.write(file, body)
  const kind = String(args.kind ?? '') === 'core' ? 'core' : 'asset'
  const blockId = String(args.block_id ?? args.blockId ?? '').trim()
  const source = String(args.source ?? (blockId ? `block:${blockId}` : 'asset')).trim() || 'asset'
  await host.tags.putAttachmentAsync({
    name: written.name,
    etag: written.etag,
    mime: mimeOfAsset(written.name),
    bytes: written.bytes,
    kind,
    storage: 'hash',
  })
  if (Array.isArray(args.refs)) {
    const refs = args.refs.flatMap((item) => {
      if (!item || typeof item !== 'object' || Array.isArray(item)) return []
      const rec = item as Record<string, unknown>
      const name = String(rec.name ?? '').trim()
      if (!isAssetFileName(name)) return []
      return [{ name, source: String(rec.source ?? source) }]
    })
    if (blockId) {
      await host.tags.replaceBlockRefsAsync(
        spec.path,
        record.id,
        blockId,
        refs.length ? refs : [{ name: written.name, source }],
      )
    }
  } else if (blockId) {
    await host.tags.upsertBlockRefAsync(spec.path, record.id, blockId, written.name, source)
  }
  broadcastAssetChange(host, recPath, written.name, written.etag)
  return { kind: 'asset' as const, ok: true as const, path: recPath, name: written.name, etag: written.etag, storage: 'hash' as const }
}

export async function executeEditDoc(
  host: DocAssetEditHost,
  path: string,
  args: Record<string, unknown> = {},
) {
  const parts = splitPath(path)
  if (parts.length !== 2) throw new Error(`cannot doc: ${normalizeCollectionPath(path)}`)
  const spec = host.collection(`/${parts[0]}`)
  if (!spec) throw new Error(`unknown collection: /${parts[0]}`)
  const record = (await spec.get(parts[1]!)) as DbRecord | null
  if (!record) throw new Error(`unknown record: ${spec.path}/${parts[1]}`)
  const command = resolveContentCommand(args)
  if (host.assertLiveRecordAsync) {
    await host.assertLiveRecordAsync(spec, record.id, command === 'view' ? 'resource:read' : 'resource:update', record)
  } else {
    host.assertLiveRecord(spec, record.id, command === 'view' ? 'resource:read' : 'resource:update', record)
  }
  const banner = await host.tags.recordBannerAsync(spec.path, record.id)
  const listedNames = await host.tags.listedAttachmentNamesAsync(spec.path, record.id)
  const names = new Set([...collectAssetNames(record, banner), ...listedNames])
  const file = String(args.name ?? '')
    .trim()
    .replace(/^assets\//, '')
    .replace(/^.*[/\\]/, '')
  const recPath = `${spec.path}/${record.id}`
  const readOwnedOrAsset = async (name: string) => host.assets.readAny(name)
  if (command === 'view' && !file) {
    const assets = []
    for (const name of [...names].sort()) {
      try {
        const read = await readOwnedOrAsset(name)
        assets.push({
          name,
          etag: read.etag,
          type: read.type,
          ...('storage' in read ? { storage: (read as { storage?: string }).storage } : {}),
        })
      } catch {
        assets.push({ name, missing: true })
      }
    }
    return { kind: 'doc' as const, path: recPath, command: 'view' as const, assets }
  }
  if (!isAssetFileName(file)) throw new Error('invalid asset')
  if (!names.has(file)) throw new Error(`doc not referenced: ${file}`)
  const readDoc = async () => host.assets.readDoc(file)
  let current: { text: string; etag: string; type: string } | null = null
  try {
    const read = await readDoc()
    const raw = Buffer.from(read.bytes).toString('utf8')
    current = { text: raw, etag: read.etag, type: read.type }
  } catch {
    current = null
  }
  if (command === 'outline') {
    if (!current) {
      return { kind: 'doc' as const, path: recPath, command: 'outline' as const, name: file, missing: true, etag: '' }
    }
    const out = outlineContent(current.text)
    return {
      kind: 'doc' as const,
      path: recPath,
      command: 'outline' as const,
      name: file,
      etag: current.etag,
      type: current.type,
      total: out.total,
      headings: out.headings,
      text: out.text,
    }
  }
  if (command === 'view') {
    if (!current) {
      return { kind: 'doc' as const, path: recPath, command: 'view' as const, name: file, missing: true, etag: '' }
    }
    const viewed = viewContent(current.text, args.view_range, args.grep)
    return {
      kind: 'doc' as const,
      path: recPath,
      command: 'view' as const,
      name: file,
      etag: current.etag,
      type: current.type,
      start: viewed.start,
      end: viewed.end,
      total: viewed.total,
      ...(viewed.matched !== undefined ? { matched: viewed.matched } : {}),
      truncated: viewed.truncated,
      text: viewed.text,
    }
  }
  if (command !== 'write' && !current) throw new Error(`doc missing: ${file}`)
  if (command !== 'write' && current && !isTextDoc(file, current.type)) throw new Error(`doc is not text: ${file}`)
  let replaced: number | undefined
  const incoming = await resolveIncomingText(command, args)
  const base = current?.text ?? ''
  const patch = { ...args, new_str: incoming, ...(command === 'write' ? { value: incoming } : {}) }
  const next =
    command === 'write'
      ? writeContentText(incoming)
      : command === 'str_replace'
        ? strReplaceText(base, args.old_str, incoming)
        : command === 'find_replace'
          ? resolveFindReplace(base, { ...args, new_str: incoming })
          : command === 'insert'
            ? insertText(base, args.insert_line, incoming)
            : replaceLinesText(base, args.start_line, args.end_line, incoming)
  if (typeof next === 'object') replaced = next.replaced
  const nextText = typeof next === 'object' ? next.text : next
  const matchEtag = String(args.etag ?? current?.etag ?? '')
  const written = await host.assets.writeDoc(file, nextText, { etag: matchEtag })
  const kind = String(args.kind ?? '') === 'core' ? 'core' : 'asset'
  const blockId = String(args.block_id ?? args.blockId ?? '').trim()
  const source = String(args.source ?? (blockId ? `block:${blockId}` : 'doc')).trim() || 'doc'
  await host.tags.putAttachmentAsync({
    name: written.name,
    etag: written.etag,
    mime: mimeOfAsset(written.name),
    bytes: written.bytes ?? Buffer.byteLength(nextText),
    kind,
    storage: 'name',
  })
  if (blockId) await host.tags.upsertBlockRefAsync(spec.path, record.id, blockId, written.name, source)
  broadcastAssetChange(host, recPath, written.name, written.etag)
  const locus = mutationLocus(command === 'find_replace' ? 'str_replace' : command, base, nextText, patch)
  return {
    kind: 'doc' as const,
    ok: true as const,
    path: recPath,
    name: written.name,
    etag: written.etag,
    storage: 'name' as const,
    command,
    ...(replaced != null ? { replaced } : {}),
    ...(locus
      ? {
          start_line: locus.start_line,
          end_line: locus.end_line,
          ...(locus.text ? { text: locus.text } : {}),
          ...(locus.hunks?.length ? { hunks: locus.hunks } : {}),
        }
      : {}),
  }
}
