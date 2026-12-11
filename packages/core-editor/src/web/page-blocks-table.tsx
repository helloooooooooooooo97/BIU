import { apiFetch } from '@biu/web-client/api-client'
import { useEffect, useLayoutEffect, useMemo, useRef, useState, type ComponentType, type SVGProps } from 'react'
import type { Editor } from '@tiptap/core'
import type { Node } from '@tiptap/pm/model'
import { EditorContent, useEditor } from '@tiptap/react'
import { pageEmbedExtensions } from './kit.ts'
import {
  Bars3BottomLeftIcon,
  ChatBubbleBottomCenterTextIcon,
  ChevronDownIcon,
  ChevronRightIcon,
  CodeBracketIcon,
  CubeIcon,
  DocumentTextIcon,
  HashtagIcon,
  ListBulletIcon,
  MinusIcon,
  PhotoIcon,
  RectangleStackIcon,
  TableCellsIcon,
  TagIcon,
  VariableIcon,
} from '@heroicons/react/16/solid'
import { HeadlessPopover } from '@biu/biu-ui/headless-popover'
import { TagChip, TagChips } from '@biu/biu-ui/tag-chip'
import { normalizeSchemaValue, retagSchemaValue, type SchemaFieldValue } from '@biu/type-file-system'
import { pageBlockRecordId, parsePageBlockRecordId } from '../page-block-fence.ts'
import { kindLabel, nodeBlockId } from './block-id.ts'
import { comparePageBlocks } from './filter-plugin.ts'
import { useActiveRecordLayout } from '@biu/core-file-system/record-layouts'
import { recordContentFallback } from '@biu/core-file-system/database-ui'
import { useT } from '@biu/public-i18n/react'
import { getBlockEditor, useBlockEditorVersion } from './service.ts'
import { rememberedPageBlocks, useSlashCatalogVersion } from './slash-memory.ts'
import { EDITOR_I18N_NS, tEditor } from './locales/index.ts'

type Hero = ComponentType<SVGProps<SVGSVGElement>>

function kindIcon(type: string, heading = 0): Hero {
  if (type === 'heading' || heading) return HashtagIcon
  if (type === 'blockquote') return ChatBubbleBottomCenterTextIcon
  if (type === 'bulletList' || type === 'orderedList') return ListBulletIcon
  if (type === 'codeBlock') return CodeBracketIcon
  if (type === 'horizontalRule') return MinusIcon
  if (type === 'table') return TableCellsIcon
  if (type === 'editorBlock') return CubeIcon
  if (type === 'slide' || type === 'columns') return RectangleStackIcon
  if (type === 'blockMath') return VariableIcon
  if (type === 'image') return PhotoIcon
  return Bars3BottomLeftIcon
}

export function pageBlockKindLabel(node: Node) {
  const raw = String(node.attrs.kind ?? '').trim()
  if (!raw) return kindLabel('editorBlock')
  const spec = getBlockEditor()?.block(raw)
  if (spec?.label) return spec.label
  const remembered = rememberedPageBlocks().find((item) => item.kind === raw)
  if (remembered?.label) return remembered.label
  return raw
}

function blockTitle(node: Node) {
  const data = node.attrs.data
  if (data && typeof data === 'object' && !Array.isArray(data)) {
    const title = (data as { title?: unknown }).title
    if (typeof title === 'string' && title.trim()) return title.trim()
  }
  return ''
}

export function listPageTableBlocks(doc: Node) {
  const out: { id: string; kind: string; type: string; label: string; pos: number }[] = []
  doc.forEach((node, pos) => {
    const type = node.type.name
    const heading = type === 'heading' ? Math.min(3, Math.max(1, Number(node.attrs.level) || 1)) : 0
    const kind = heading ? tEditor('kind.headingLevel', { level: heading }) : type === 'editorBlock' ? pageBlockKindLabel(node) : kindLabel(type)
    const imageName = type === 'image' ? String(node.attrs.alt ?? '').trim() : ''
    const label = node.textContent.replace(/\s+/g, ' ').trim() || imageName || blockTitle(node) || kind
    out.push({ id: nodeBlockId(node), kind, type, label, pos })
  })
  return out
}

export function findTopLevelBlockPosById(doc: Node, blockId: string): number {
  const target = String(blockId ?? '').trim()
  if (!target) return -1
  let found = -1
  doc.forEach((node, pos) => {
    if (found >= 0) return
    if (nodeBlockId(node) === target) found = pos
  })
  return found
}

function resolveTopLevelBlockPos(doc: Node, blockId: string | undefined, fallbackPos: number): number {
  const targetId = String(blockId ?? '').trim()
  if (targetId) {
    const byId = findTopLevelBlockPosById(doc, targetId)
    if (byId >= 0) return byId
  }
  if (!Number.isInteger(fallbackPos) || fallbackPos < 0 || fallbackPos >= doc.content.size) return -1
  if (doc.resolve(fallbackPos).depth !== 0) return -1
  const candidate = doc.nodeAt(fallbackPos)
  if (!candidate || fallbackPos + candidate.nodeSize > doc.content.size) return -1
  if (targetId) {
    const candidateId = nodeBlockId(candidate)
    if (candidateId && candidateId !== targetId) return -1
  }
  return fallbackPos
}

function firstTextRange(doc: Node, pos: number) {
  if (!Number.isInteger(pos) || pos < 0 || pos >= doc.content.size) return null
  const node = doc.nodeAt(pos)
  if (!node) return null
  if (node.isTextblock) return { from: pos + 1, to: pos + node.nodeSize - 1 }
  let range: { from: number; to: number } | null = null
  node.descendants((inner, innerPos) => {
    if (range || !inner.isTextblock) return
    const abs = pos + 1 + innerPos
    range = { from: abs + 1, to: abs + inner.nodeSize - 1 }
    return false
  })
  return range
}

function isEditorAlive(editor: Editor | null | undefined): editor is Editor {
  if (!editor) return false
  if ((editor as unknown as { destroyed?: boolean }).destroyed) return false
  if (!editor.schema) return false
  try {
    return !editor.view.isDestroyed
  } catch {
    return false
  }
}

export function replaceBlockPlainText(editor: Editor, pos: number, text: string, blockId?: string) {
  if (!isEditorAlive(editor)) return false
  const targetPos = resolveTopLevelBlockPos(editor.state.doc, blockId, pos)
  if (targetPos < 0) return false
  const range = firstTextRange(editor.state.doc, targetPos)
  if (!range) return false
  editor
    .chain()
    .command(({ tr }) => {
      tr.insertText(text, range.from, range.to)
      return true
    })
    .run()
  return true
}

export function writeBackTableBlock(
  editor: Editor,
  pos: number,
  nextJson: Record<string, unknown> | Record<string, unknown>[],
  blockId?: string,
) {
  if (!isEditorAlive(editor)) return false
  const targetPos = resolveTopLevelBlockPos(editor.state.doc, blockId, pos)
  if (targetPos < 0) return false
  const current = editor.state.doc.nodeAt(targetPos)
  if (!current || targetPos + current.nodeSize > editor.state.doc.content.size) return false
  const items = Array.isArray(nextJson) ? nextJson : [nextJson]
  let nodes: Node[]
  try {
    nodes = items.map((json) => editor.schema.nodeFromJSON(json))
  } catch {
    return false
  }
  if (!nodes.length) return false
  const first = nodes[0]
  if (first.type === current.type) {
    const attrs = { ...first.attrs }
    if (current.attrs.blockId && !attrs.blockId) attrs.blockId = current.attrs.blockId
    if (current.attrs.id && !attrs.id) attrs.id = current.attrs.id
    nodes[0] = first.type.create(attrs, first.content, first.marks)
  }
  if (nodes.length === 1 && current.eq(nodes[0])) return false
  editor.view.dispatch(editor.state.tr.replaceWith(targetPos, targetPos + current.nodeSize, nodes))
  return true
}

function flushEmbed(editor: Editor, pos: number, child: Editor | null, blockId?: string) {
  if (!isEditorAlive(editor)) return
  const doc = child?.state.doc
  if (!doc?.childCount) return
  const next: Record<string, unknown>[] = []
  doc.forEach((node) => next.push(node.toJSON() as Record<string, unknown>))
  writeBackTableBlock(editor, pos, next, blockId)
}

function BlockEmbed({ editor, pos, blockId }: { editor: Editor; pos: number; blockId: string }) {
  const targetRef = useRef({ pos, blockId })
  useLayoutEffect(() => {
    targetRef.current = { pos, blockId }
  })
  const childRef = useRef<Editor | null>(null)
  const extensions = useMemo(() => pageEmbedExtensions(), [])
  const [initialContent] = useState(() => {
    const targetPos = resolveTopLevelBlockPos(editor.state.doc, blockId, pos)
    const json = targetPos >= 0 ? editor.state.doc.nodeAt(targetPos)?.toJSON() : undefined
    return json ? { type: 'doc', content: [json] } : { type: 'doc', content: [] }
  })
  const embed = useEditor(
    {
      extensions,
      content: initialContent,
      editable: editor.isEditable,
      immediatelyRender: false,
      shouldRerenderOnTransaction: false,
      editorProps: { attributes: { class: 'tiptap' } },
      onCreate: ({ editor: child }) => {
        childRef.current = child
      },
      onUpdate: ({ editor: child }) => {
        childRef.current = child
      },
      onBlur: ({ editor: child, event }) => {
        const next = event?.relatedTarget
        if (next instanceof Element && next.closest('.page-slash,.page-bubble,.page-math-pop,.page-block-handle-menu,.layout-picker-menu')) return
        flushEmbed(editor, targetRef.current.pos, child, targetRef.current.blockId)
      },
    },
    [],
  )

  useEffect(() => {
    embed?.setEditable(editor.isEditable)
  }, [embed, editor.isEditable])

  useEffect(
    () => () => {
      flushEmbed(editor, targetRef.current.pos, childRef.current, targetRef.current.blockId)
    },
    [editor],
  )

  return (
    <div
      className="page-blocks-table-embed"
      onMouseDown={(event) => event.stopPropagation()}
      onKeyDown={(event) => event.stopPropagation()}
    >
      <EditorContent editor={embed} />
    </div>
  )
}

type TagOption = { id: string; label: string }

function collectionFromPath(path?: string) {
  const raw = String(path ?? '').trim()
  if (!raw.startsWith('/')) return ''
  const name = raw.split('/').filter(Boolean)[0]
  return name ? `/${name}` : ''
}

function useTagCatalog() {
  const [tags, setTags] = useState<TagOption[]>([])
  useEffect(() => {
    let gone = false
    void apiFetch('/api/db/list?path=/tags&limit=200')
      .then((res) => res.json())
      .then((body) => {
        if (gone) return
        const items = Array.isArray(body?.items) ? body.items : []
        setTags(
          items.map((item: { id?: unknown; label?: unknown; title?: unknown }) => {
            const id = String(item.id ?? '').trim()
            return { id, label: String(item.label || item.title || id).trim() || id }
          }).filter((item: TagOption) => item.id),
        )
      })
      .catch(() => {})
    return () => {
      gone = true
    }
  }, [])
  return tags
}

export function pageBlockTagPath(collection: string, pageId: string, blockId: string) {
  const id = pageBlockRecordId(collection, pageId, blockId)
  if (!parsePageBlockRecordId(id)) return null
  return `/editor-blocks/${id}`
}

const EMPTY_TAG_VALUE: SchemaFieldValue = { tags: [], values: {} }
const BLOCK_TAG_BATCH_SIZE = 100

function useBlockTagValues(collection: string, pageId: string, blockIds: string[]) {
  const [tagsByPath, setTagsByPath] = useState<Map<string, SchemaFieldValue>>(() => new Map())
  const loadedPathsRef = useRef<Set<string>>(new Set())

  const recordEntries = useMemo(() => {
    const seen = new Set<string>()
    const entries: Array<{ id: string; path: string }> = []
    for (const blockId of blockIds) {
      if (!blockId) continue
      const id = pageBlockRecordId(collection, pageId, blockId)
      if (!parsePageBlockRecordId(id)) continue
      const path = `/editor-blocks/${id}`
      if (seen.has(path)) continue
      seen.add(path)
      entries.push({ id, path })
    }
    return entries
  }, [collection, pageId, blockIds])

  const entriesKey = useMemo(() => recordEntries.map((item) => item.id).join('\0'), [recordEntries])

  useEffect(() => {
    const missing = recordEntries.filter((item) => !loadedPathsRef.current.has(item.path))
    if (!missing.length) return
    for (const item of missing) loadedPathsRef.current.add(item.path)
    let gone = false
    const chunks: Array<Array<{ id: string; path: string }>> = []
    for (let i = 0; i < missing.length; i += BLOCK_TAG_BATCH_SIZE) {
      chunks.push(missing.slice(i, i + BLOCK_TAG_BATCH_SIZE))
    }
    void Promise.all(
      chunks.map(async (chunk) => {
        const ids = chunk.map((item) => item.id)
        const params = new URLSearchParams({
          path: '/editor-blocks',
          limit: String(ids.length),
          offset: '0',
          q: '',
          sort: 'id',
          dir: 'asc',
          filter: JSON.stringify({ $ids: ids }),
          columns: 'id,tag',
        })
        const res = await apiFetch(`/api/db/list?${params}`)
        const body = (await res.json()) as { items?: Array<{ id?: unknown; tag?: unknown }> }
        return Array.isArray(body?.items) ? body.items : []
      }),
    )
      .then((results) => {
        if (gone) return
        setTagsByPath((prev) => {
          const next = new Map(prev)
          for (const items of results) {
            for (const item of items) {
              const id = String(item.id ?? '').trim()
              if (!id) continue
              next.set(`/editor-blocks/${id}`, normalizeSchemaValue(item.tag))
            }
          }
          return next
        })
      })
      .catch(() => {
        for (const item of missing) loadedPathsRef.current.delete(item.path)
      })
    return () => {
      gone = true
    }
  }, [entriesKey, recordEntries])

  const updateTagValue = (recordPath: string, next: SchemaFieldValue) => {
    loadedPathsRef.current.add(recordPath)
    setTagsByPath((prev) => {
      const updated = new Map(prev)
      updated.set(recordPath, next)
      return updated
    })
    void apiFetch('/api/db/update', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ path: recordPath, content: { tag: next } }),
    }).catch(() => {})
  }

  return { tagsByPath, updateTagValue }
}

function BlockTagCell({
  collection,
  pageId,
  blockId,
  writable,
  catalog,
  catalogById,
  value,
  onSave,
}: {
  collection: string
  pageId: string
  blockId: string
  writable: boolean
  catalog: TagOption[]
  catalogById: Map<string, string>
  value: SchemaFieldValue
  onSave: (recordPath: string, next: SchemaFieldValue) => void
}) {
  const t = useT(EDITOR_I18N_NS)
  const recordPath = pageBlockTagPath(collection, pageId, blockId)
  const [open, setOpen] = useState(false)

  const save = (nextIds: string[]) => {
    if (!recordPath) return
    onSave(recordPath, retagSchemaValue(value, nextIds))
  }

  const toggle = (id: string) => {
    save(value.tags.includes(id) ? value.tags.filter((item) => item !== id) : [...value.tags, id])
  }

  if (!recordPath) return <div className="fsdb-cell">—</div>
  return (
    <div className="page-blocks-table-tag" onMouseDown={(event) => event.stopPropagation()}>
      {value.tags.length ? (
        <TagChips>
          {value.tags.map((id) => (
            <TagChip
              key={id}
              id={id}
              label={catalogById.get(id) || id}
              icon={<TagIcon aria-hidden className="size-3.5" />}
              onRemove={writable ? () => toggle(id) : undefined}
            />
          ))}
        </TagChips>
      ) : null}
      {writable ? (
        <HeadlessPopover
          open={open}
          onOpenChange={setOpen}
          trigger={
            <button type="button" className="page-blocks-table-tag-add" aria-label={t('blocksTable.addTag')}>
              {t('blocksTable.addTag')}
            </button>
          }
        >
          <div className="page-blocks-table-tag-menu" role="listbox">
            {catalog.length ? (
              catalog.map((item) => (
                <button
                  key={item.id}
                  type="button"
                  className={`page-blocks-table-tag-option${value.tags.includes(item.id) ? ' is-on' : ''}`}
                  onClick={() => toggle(item.id)}
                >
                  {item.label}
                </button>
              ))
            ) : (
              <div className="page-blocks-table-tag-empty">{t('blocksTable.noTags')}</div>
            )}
          </div>
        </HeadlessPopover>
      ) : null}
    </div>
  )
}

function Th({ Icon, children }: { Icon: Hero; children: string }) {
  return (
    <span className="tasks-th">
      <span className="tasks-th-ico">
        <Icon aria-hidden className="size-[14px]" />
      </span>
      {children}
    </span>
  )
}

function KindCell({
  type,
  kind,
  open,
  onToggle,
}: {
  type: string
  kind: string
  open: boolean
  onToggle: () => void
}) {
  const t = useT(EDITOR_I18N_NS)
  const Icon = kindIcon(type)
  return (
    <button
      type="button"
      className="page-blocks-table-kind"
      aria-expanded={open}
      aria-label={open ? t('blocksTable.collapseKind', { kind }) : t('blocksTable.expandKind', { kind })}
      onMouseDown={(event) => event.stopPropagation()}
      onClick={(event) => {
        event.stopPropagation()
        onToggle()
      }}
    >
      <span className="page-blocks-table-kind-swap" aria-hidden>
        <Icon className="page-blocks-table-kind-type" />
        {open ? <ChevronDownIcon className="page-blocks-table-kind-expand" /> : <ChevronRightIcon className="page-blocks-table-kind-expand" />}
      </span>
      <span>{kind}</span>
    </button>
  )
}

export function PageBlocksTable({
  editor,
  recordId,
  path,
  writable = true,
}: {
  editor: Editor
  recordId: string
  path?: string
  writable?: boolean
}) {
  const t = useT(EDITOR_I18N_NS)
  useBlockEditorVersion()
  useSlashCatalogVersion()
  const collection = collectionFromPath(path)
  const fallback = recordContentFallback(collection)
  const view = useActiveRecordLayout(collection, recordId, fallback)
  const catalog = useTagCatalog()
  const catalogById = useMemo(() => new Map(catalog.map((item) => [item.id, item.label])), [catalog])
  const [openIds, setOpenIds] = useState<string[]>([])
  const openRef = useRef(openIds)
  useLayoutEffect(() => {
    openRef.current = openIds
  })
  const [, setTick] = useState(0)
  useEffect(() => {
    const bump = () => {
      if (openRef.current.length) return
      setTick((n) => n + 1)
    }
    editor.on('update', bump)
    return () => {
      editor.off('update', bump)
    }
  }, [editor])

  const allow = view.filterKinds.length ? new Set(view.filterKinds) : null
  let rows = listPageTableBlocks(editor.state.doc)
  if (allow) rows = rows.filter((item) => allow.has(item.type))
  if (view.sort !== 'doc') {
    rows = rows
      .slice()
      .sort((a, b) => comparePageBlocks({ kind: a.type, label: a.label }, { kind: b.type, label: b.label }, view.sort) || a.id.localeCompare(b.id) || a.pos - b.pos)
  }

  const rowBlockIds = useMemo(() => rows.map((row) => row.id), [rows])
  const { tagsByPath, updateTagValue } = useBlockTagValues(collection, recordId, rowBlockIds)

  const toggle = (key: string) => {
    setOpenIds((cur) => (cur.includes(key) ? cur.filter((id) => id !== key) : [...cur, key]))
  }

  return (
    <div className="page-blocks-table-wrap" data-testid="page-blocks-table">
      <table className="tasks-table is-wrap">
        <thead>
          <tr>
            <th>
              <Th Icon={Bars3BottomLeftIcon}>{t('blocksTable.colType')}</Th>
            </th>
            <th>
              <Th Icon={HashtagIcon}>ID</Th>
            </th>
            <th>
              <Th Icon={DocumentTextIcon}>{t('blocksTable.colContent')}</Th>
            </th>
            <th>
              <Th Icon={TagIcon}>{t('blocksTable.colTag')}</Th>
            </th>
          </tr>
        </thead>
        <tbody>
          {rows.length ? (
            rows.map((row, index) => {
              const key = row.id || `i-${index}`
              const open = openIds.includes(key)
              const tagPath = pageBlockTagPath(collection, recordId, row.id)
              const tagValue = (tagPath ? tagsByPath.get(tagPath) : undefined) ?? EMPTY_TAG_VALUE
              return (
                <FragmentRow
                  key={key}
                  row={row}
                  open={open}
                  editor={editor}
                  collection={collection}
                  pageId={recordId}
                  writable={writable}
                  catalog={catalog}
                  catalogById={catalogById}
                  tagValue={tagValue}
                  onUpdateTag={updateTagValue}
                  onToggle={() => toggle(key)}
                />
              )
            })
          ) : (
            <tr>
              <td colSpan={4}>
                <div className="fsdb-cell">{t('blocksTable.empty')}</div>
              </td>
            </tr>
          )}
        </tbody>
      </table>
    </div>
  )
}

function FragmentRow({
  row,
  open,
  editor,
  collection,
  pageId,
  writable,
  catalog,
  catalogById,
  tagValue,
  onUpdateTag,
  onToggle,
}: {
  row: { id: string; kind: string; type: string; label: string; pos: number }
  open: boolean
  editor: Editor
  collection: string
  pageId: string
  writable: boolean
  catalog: TagOption[]
  catalogById: Map<string, string>
  tagValue: SchemaFieldValue
  onUpdateTag: (recordPath: string, next: SchemaFieldValue) => void
  onToggle: () => void
}) {
  return (
    <>
      <tr className={open ? 'is-open' : undefined}>
        <td>
          <KindCell type={row.type} kind={row.kind} open={open} onToggle={onToggle} />
        </td>
        <td>
          <div className="fsdb-cell page-blocks-table-id">{row.id || '—'}</div>
        </td>
        <td>
          <div className="page-blocks-table-content">{row.label}</div>
        </td>
        <td>
          <BlockTagCell
            collection={collection}
            pageId={pageId}
            blockId={row.id}
            writable={writable}
            catalog={catalog}
            catalogById={catalogById}
            value={tagValue}
            onSave={onUpdateTag}
          />
        </td>
      </tr>
      {open ? (
        <tr className="page-blocks-table-expand">
          <td colSpan={4}>
            <div className="page-blocks-table-preview" data-testid="page-blocks-table-editor">
              <BlockEmbed editor={editor} pos={row.pos} blockId={row.id} />
            </div>
          </td>
        </tr>
      ) : null}
    </>
  )
}
