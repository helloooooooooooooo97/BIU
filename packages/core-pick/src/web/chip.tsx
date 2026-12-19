import './pick-overlay.css'
import { emitAppEvent } from '@biu/web-client/app-events'
import {
  CircleStackIcon,
  StopCircleIcon,
  HashtagIcon,
  Square3Stack3DIcon,
  DocumentIcon,
  DocumentTextIcon,
  Bars3BottomLeftIcon,
  ClipboardDocumentCheckIcon,
  CheckCircleIcon,
  ChatBubbleLeftIcon,
  ChatBubbleLeftRightIcon,
  CursorArrowRaysIcon,
  PuzzlePieceIcon,
  TagIcon,
  WrenchScrewdriverIcon,
  ArrowTopRightOnSquareIcon,
  AcademicCapIcon,
  LinkIcon,
  BellIcon,
  UserGroupIcon,
  RectangleGroupIcon,
  PhotoIcon,
  PaperClipIcon,
} from '@heroicons/react/24/outline'
import { useState, type ComponentType, type CSSProperties } from 'react'
import { ensureTagChipStyle, HeadlessPopover, TagChipCloseMark, overlayZ, tagTone } from '@biu/biu-ui'
import { useT } from '@biu/public-i18n/react'
import { PICK_I18N_NS, tPick } from './locales/index.ts'
import type { PickRef } from './types.ts'
import { chipCaption, chipLabel } from './types.ts'

/** 注入侧可能写 tasks / sessions-db，芯片按规范 kind 取色和图标。 */
const PICK_KIND_ALIAS: Record<string, string> = {
  tasks: 'task',
  pages: 'page',
  plugins: 'plugin',
  skills: 'skill',
  members: 'member',
  notices: 'notice',
  agents: 'agent',
  session: 'agent',
  sessions: 'agent',
  'sessions-db': 'agent',
  events: 'event',
  'events-db': 'event',
  views: 'view',
  'views-db': 'view',
  tags: 'tag',
  'tags-db': 'tag',
  blocks: 'block',
  'editor-blocks': 'block',
  channels: 'channel',
  threads: 'thread',
}

export function canonicalPickKind(kind: string) {
  const key = String(kind ?? '').trim()
  return PICK_KIND_ALIAS[key] ?? key.replace(/-db$/, '')
}

/** 采集点 kind 字符串映射到分面色板。 */
export function pickKindTone(kind: string) {
  return tagTone(canonicalPickKind(kind))
}

type Glyph = ComponentType<{ className?: string }>

const KIND_ICONS: Record<string, Glyph> = {
  agent: CursorArrowRaysIcon,
  text: Bars3BottomLeftIcon,
  task: CheckCircleIcon,
  page: DocumentIcon,
  collection: TagIcon,
  view: Square3Stack3DIcon,
  plugin: PuzzlePieceIcon,
  channel: HashtagIcon,
  thread: ChatBubbleLeftRightIcon,
  message: ChatBubbleLeftIcon,
  reply: ChatBubbleLeftIcon,
  tool: WrenchScrewdriverIcon,
  step: Square3Stack3DIcon,
  event: StopCircleIcon,
  turn: HashtagIcon,
  usage: CircleStackIcon,
  tag: TagIcon,
  record: ClipboardDocumentCheckIcon,
  html: DocumentIcon,
  sandbox: DocumentTextIcon,
  block: DocumentTextIcon,
  file: DocumentIcon,
  skill: AcademicCapIcon,
  mcp: LinkIcon,
  member: UserGroupIcon,
  notice: BellIcon,
  widgets: RectangleGroupIcon,
}

const COLLECTION_KIND: Record<string, string> = {
  ...PICK_KIND_ALIAS,
  'workspace-members': 'member',
  notifications: 'notice',
  'page-blocks': 'widgets',
  'editor-blocks': 'widgets',
}

/** 侧栏表 / 视图芯片用路径选图标，不要一律标签。 */
export function collectionPickKind(hint?: string) {
  const raw = String(hint ?? '').trim()
  if (!raw) return ''
  const path = raw.includes('::') ? raw.slice(0, raw.indexOf('::')) : raw
  const key = path.replace(/^\//, '').split('/')[0]?.trim().toLowerCase() ?? ''
  if (!key) return ''
  return COLLECTION_KIND[key] ?? canonicalPickKind(key)
}

export function pickKindIcon(kind: string, hint?: string): Glyph {
  const canon = canonicalPickKind(kind)
  if (canon === 'collection' || canon === 'view') {
    const mapped = collectionPickKind(hint)
    if (mapped && KIND_ICONS[mapped]) return KIND_ICONS[mapped]
  }
  return KIND_ICONS[canon] ?? TagIcon
}

const FIELD_TYPE_ICONS: Record<string, Glyph> = {
  boolean: CheckCircleIcon,
  url: LinkIcon,
  image: PhotoIcon,
  attachment: PaperClipIcon,
  document: DocumentIcon,
  file: DocumentTextIcon,
  string: Bars3BottomLeftIcon,
  text: Bars3BottomLeftIcon,
}

function fieldPickGlyphKind(type: string) {
  if (type === 'person') return 'person'
  if (type === 'datetime') return 'date'
  if (type === 'number') return 'num'
  if (type === 'action') return 'play'
  if (type === 'select' || type === 'multi-select') return 'stack'
  if (type === 'tag') return 'tag'
  if (type === 'url') return 'link'
  if (type === 'ref' || type === 'multi-ref') return 'ref'
  if (type === 'image') return 'image'
  if (type === 'attachment') return 'attachment'
  if (type === 'document') return 'document'
  if (type === 'file') return 'file'
  return 'text'
}

export function PickKindGlyph({ kind, hint, type }: { kind: string; hint?: string; type?: string }) {
  const fieldType = String(type ?? '').trim()
  if (fieldType) {
    const Icon = FIELD_TYPE_ICONS[fieldType]
    if (Icon) {
      return <Icon className="pick-kind-icon" aria-hidden data-testid="pick-kind-icon" data-pick-kind={kind} data-pick-type={fieldType} />
    }
    return (
      <span
        className="fsdb-field-glyph pick-kind-icon"
        data-kind={fieldPickGlyphKind(fieldType)}
        aria-hidden
        data-testid="pick-kind-icon"
        data-pick-kind={kind}
        data-pick-type={fieldType}
      />
    )
  }
  const Icon = pickKindIcon(kind, hint)
  return <Icon className="pick-kind-icon" aria-hidden data-testid="pick-kind-icon" data-pick-kind={kind} />
}

export function PickChipLabel({ pick }: { pick: PickRef }) {
  useT(PICK_I18N_NS)
  const { name, span } = chipCaption(pick)
  const field = pick.field ? pick.label?.trim() || pick.field : ''
  const host = pick.field ? pick.title?.trim() ?? '' : ''
  const split = Boolean(field && host && host !== field)
  return (
    <>
      <PickKindGlyph kind={pick.kind} hint={pick.path || pick.id} type={pick.type} />
      <span className="pick-chip-name">
        {split ? (
          <>
            <span className="pick-chip-host">{host}</span>
            <span className="pick-chip-field">{` · ${field}`}</span>
          </>
        ) : (
          <span className="pick-chip-host">{name}</span>
        )}
      </span>
      {span ? <span className="pick-chip-lines">({span})</span> : null}
    </>
  )
}

const INSPECT_FIELDS = [
  ['kind', 'inspect.field.kind', 'tag'],
  ['id', 'inspect.field.id', 'id'],
  ['label', 'inspect.field.label', 'text'],
  ['title', 'inspect.field.title', 'page'],
  ['path', 'inspect.field.path', 'file'],
  ['plugin', 'inspect.field.plugin', 'plugin'],
  ['field', 'inspect.field.field', 'tag'],
  ['action', 'inspect.field.action', 'action'],
  ['route', 'inspect.field.route', 'file'],
  ['selection', 'inspect.field.selection', 'text'],
  ['element', 'inspect.field.element', 'text'],
  ['text', 'inspect.field.text', 'text'],
  ['start_line', 'inspect.field.start_line', 'id'],
  ['end_line', 'inspect.field.end_line', 'id'],
  ['insert', 'inspect.field.insert', 'id'],
  ['block_id', 'inspect.field.block_id', 'id'],
  ['parent_block_id', 'inspect.field.parent_block_id', 'id'],
] as const

function inspectFieldIcon(kind: (typeof INSPECT_FIELDS)[number][2]) {
  const cls = 'size-[14px]'
  if (kind === 'id') return <HashtagIcon aria-hidden className={cls} />
  if (kind === 'page') return <DocumentIcon aria-hidden className={cls} />
  if (kind === 'file') return <DocumentIcon aria-hidden className={cls} />
  if (kind === 'plugin') return <PuzzlePieceIcon aria-hidden className={cls} />
  if (kind === 'action') return <WrenchScrewdriverIcon aria-hidden className={cls} />
  if (kind === 'tag') return <TagIcon aria-hidden className={cls} />
  return <DocumentTextIcon aria-hidden className={cls} />
}

const INSPECTOR_REVEAL = 'biu:inspector-reveal'

/** db_content 路径 `/pages/p002` → 右侧检查器打开该记录。 */
export function inspectPathTarget(path: string) {
  const parts = String(path ?? '').trim().split('/').filter(Boolean)
  if (parts.length < 2) return null
  return { collection: `/${parts[0]}`, recordId: parts.slice(1).join('/'), unique: true as const }
}

export function revealInspectPath(path: string) {
  const detail = inspectPathTarget(path)
  if (!detail || typeof window === 'undefined') return detail
  emitAppEvent('biu:inspector-open')
  emitAppEvent(INSPECTOR_REVEAL, detail)
  return detail
}

export function pickInspectCard(ref: PickRef) {
  const title = chipCaption(ref).name || ref.label || ref.kind
  const fields: {
    key: string
    label: string
    value: string
    glyph: (typeof INSPECT_FIELDS)[number][2]
    stack: boolean
    jump: boolean
  }[] = []
  for (const [key, labelKey, glyph] of INSPECT_FIELDS) {
    const raw = ref[key]
    if (raw == null || raw === '') continue
    const value = String(raw)
    fields.push({
      key,
      label: tPick(labelKey),
      value,
      glyph,
      stack: value.includes('\n'),
      jump: key === 'path' && Boolean(inspectPathTarget(value)),
    })
  }
  if (ref.cells?.length) {
    fields.push({
      key: 'cells',
      label: tPick('inspect.field.cells'),
      value: tPick('inspect.cellsCount', { count: ref.cells.length }),
      glyph: 'tag',
      stack: false,
      jump: false,
    })
  }
  return {
    kind: canonicalPickKind(ref.kind) || ref.kind,
    title,
    fields,
  }
}

function PickChipData({ pick }: { pick: PickRef }) {
  const t = useT(PICK_I18N_NS)
  const card = pickInspectCard(pick)
  return (
    <div
      className="pick-chip-data"
      data-testid="pick-chip-data"
      role="dialog"
      aria-label={card.title}
      style={{ zIndex: overlayZ(500) }}
    >
      <p className="pick-chip-data-head" style={{ '--biu-tag': pickKindTone(pick.kind) } as CSSProperties}>
        <PickKindGlyph kind={pick.kind} hint={pick.path || pick.id} type={pick.type} />
        <span>{card.kind}</span>
      </p>
      <div className="pick-chip-data-fields">
        {card.fields.filter((item) => item.key !== 'kind').map((item) => (
          <div key={item.key} className={item.stack ? 'pick-chip-data-row is-stack' : 'pick-chip-data-row'}>
            <span className="pick-chip-data-k" title={item.label}>
              {inspectFieldIcon(item.glyph)}
              <span>{item.label}</span>
            </span>
            <span
              className={`pick-chip-data-v${item.stack ? ' is-stack' : ''}${item.jump ? ' is-jump' : ''}`}
              title={item.value}
            >
              <span className="pick-chip-data-v-text">{item.value}</span>
              {item.jump ? (
                <button
                  type="button"
                  className="pick-chip-data-jump"
                  data-testid="pick-chip-path-jump"
                  aria-label={t('inspect.openInInspector', { value: item.value })}
                  onPointerDown={(event) => {
                    event.preventDefault()
                    event.stopPropagation()
                    revealInspectPath(item.value)
                  }}
                >
                  <ArrowTopRightOnSquareIcon aria-hidden />
                </button>
              ) : null}
            </span>
          </div>
        ))}
      </div>
    </div>
  )
}

export function PickChip({
  pick,
  onRemove,
  inspect = true,
}: {
  pick: PickRef
  onRemove?: () => void
  inspect?: boolean
}) {
  const t = useT(PICK_I18N_NS)
  ensureTagChipStyle()
  const [open, setOpen] = useState(false)
  const label = chipLabel(pick)
  const chip = (
    <button
      type="button"
      className="biu-tag composer-tool-chip is-pick"
      data-testid="user-pick-chip"
      data-pick-kind={pick.kind}
      title={pick.kind === 'file' && pick.path ? pick.path : `${pick.kind} · ${label}`}
      style={{ '--biu-tag': pickKindTone(pick.kind), cursor: inspect ? 'pointer' : undefined } as CSSProperties}
      contentEditable={false}
      onMouseDown={(event) => {
        if (!inspect) return
        event.preventDefault()
        event.stopPropagation()
      }}
      onPointerDown={(event) => {
        if (!inspect) return
        event.stopPropagation()
      }}
    >
      <PickChipLabel pick={pick} />
      {onRemove ? (
        <span
          role="button"
          tabIndex={-1}
          className="biu-tag-x"
          aria-label={t('chip.remove', { label })}
          contentEditable={false}
          onMouseDown={(event) => event.preventDefault()}
          onClick={(event) => {
            event.preventDefault()
            event.stopPropagation()
            setOpen(false)
            onRemove()
          }}
        >
          <TagChipCloseMark />
        </span>
      ) : null}
    </button>
  )
  if (!inspect) return chip
  return (
    <HeadlessPopover
      open={open}
      onOpenChange={setOpen}
      trigger={chip}
      side="top"
      align="start"
      sideOffset={10}
      container={typeof document === 'undefined' ? null : document.body}
    >
      <PickChipData pick={pick} />
    </HeadlessPopover>
  )
}
