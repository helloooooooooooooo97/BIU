import { useEffect, useRef, useState, type CSSProperties } from 'react'
import { useLocale } from '@biu/public-i18n/react'
import { emitAppEvent } from '@biu/web-client/app-events'
import {
  ArchiveBoxArrowDownIcon,
  ArrowPathIcon,
  ChatBubbleLeftRightIcon,
  CpuChipIcon,
  CursorArrowRaysIcon,
  DocumentIcon,
  PaperAirplaneIcon,
  PencilSquareIcon,
  PlayIcon,
  PuzzlePieceIcon,
  SparklesIcon,
  Squares2X2Icon,
  StopIcon,
  TableCellsIcon,
  TagIcon,
  UsersIcon,
} from '@heroicons/react/16/solid'
import { ConfirmDialog, RecordIconView, TagChip, TagChips } from '@biu/biu-ui'
import { AiAvatar } from '@biu/biu-ui/ai-avatar'
import { actionTone } from '@biu/biu-ui/tag-chip'
import { SidebarMascot, resolveSessionMascot } from '@biu/public-mascot'
import { TrashGlyph } from '@biu/web-session-view/trash-glyph'
import type { CollectionActionInfo, DbRecord } from '@biu/type-file-system'
import { getDatabaseUi, loadTags } from '../data-bridge.ts'
import type { SearchAction, SearchHit, SearchHitKind } from './types.ts'
import {
  displaySearchHitTitle,
  placedRowActions,
  pluginRecordEnabled,
  recordEmoji,
  recordMascot,
  searchCollection,
  visibleRowActions,
} from './record-utils.ts'
import { postSearchHitAction } from './data-sources.ts'

function actionGlyph(id: string) {
  const cls = 'size-4'
  if (id === 'start' || id === 'play' || id === 'run' || id === 'open' || id === 'enable') return <PlayIcon aria-hidden className={cls} />
  if (id === 'stop' || id === 'close' || id === 'pause' || id === 'disable') return <StopIcon aria-hidden className={cls} />
  if (id === 'pack') return <ArchiveBoxArrowDownIcon aria-hidden className={cls} />
  if (id === 'uninstall' || id === 'delete' || id === 'remove') return <TrashGlyph aria-hidden className={cls} />
  if (id === 'edit') return <PencilSquareIcon aria-hidden className={cls} />
  if (id === 'rename') return <SparklesIcon aria-hidden className={cls} />
  if (id === 'refresh') return <ArrowPathIcon aria-hidden className={cls} />
  if (id === 'deliver') return <PaperAirplaneIcon aria-hidden className={cls} />
  return null
}

function tagChipLabel(id: string) {
  return loadTags().find((tag) => tag.id === id)?.label || id
}

function HitRecordTags({ tags }: { tags?: string[] }) {
  const list = (tags ?? []).map((tag) => tag.trim()).filter(Boolean)
  if (!list.length) return null
  const shown = list.slice(0, 2)
  const extra = list.length - shown.length
  return (
    <TagChips>
      {shown.map((tag) => (
        <TagChip key={tag} id={tag} label={tagChipLabel(tag)} />
      ))}
      {extra > 0 ? <TagChip id={`+${extra}`} label={`+${extra}`} /> : null}
    </TagChips>
  )
}

function HitActions({ hit }: { hit: SearchHit }) {
  const [record, setRecord] = useState(hit.record ?? { id: hit.id })
  const [pendingAction, setPendingAction] = useState<SearchAction | null>(null)
  const acting = useRef(false)
  const Actions = getDatabaseUi()?.chrome(searchCollection(hit.kind))?.Actions
  const placed = placedRowActions(hit.actions)
  const actions = visibleRowActions(hit.actions, record).filter((action) => actionGlyph(action.id))
  useEffect(() => {
    setRecord(hit.record ?? { id: hit.id })
  }, [hit.id, hit.record])
  const execute = (action: SearchAction) => {
    if (acting.current) return
    acting.current = true
    void postSearchHitAction(hit, action)
      .then((ok) => {
        if (ok) emitAppEvent('fsdb:change')
      })
      .finally(() => {
        acting.current = false
      })
  }
  const run = (action: SearchAction) => {
    if (action.confirm) {
      setPendingAction(action)
      return
    }
    execute(action)
  }
  let controls = null
  if (Actions) {
    if (placed.length) controls = (
      <span className="shell-search-hit-actions" data-biu-ignore onClick={(event) => event.stopPropagation()}>
        <Actions
          actions={placed as CollectionActionInfo[]}
          record={record as DbRecord}
          busy={false}
          place="row"
          run={(action) => run(action)}
        />
      </span>
    )
  } else if (actions.length) {
    controls = (
      <span className="shell-search-hit-actions" data-biu-ignore>
        {actions.map((action) => (
          <button
            key={action.id}
            type="button"
            className={`shell-search-hit-action${action.tone === 'danger' ? ' is-danger' : ''}`}
            style={{ '--biu-tag': actionTone(action.id, action.tone) } as CSSProperties}
            aria-label={action.label}
            onClick={(event) => {
              event.preventDefault()
              event.stopPropagation()
              run(action)
            }}
          >
            {actionGlyph(action.id)}
            <span>{action.label}</span>
          </button>
        ))}
      </span>
    )
  }
  return (
    <>
      {controls}
      {pendingAction ? (
        <ConfirmDialog
          title={pendingAction.label}
          message={pendingAction.confirm}
          confirmLabel={pendingAction.label}
          danger={pendingAction.tone === 'danger'}
          testId="shell-search-action-dialog"
          onCancel={() => setPendingAction(null)}
          onConfirm={() => {
            const action = pendingAction
            setPendingAction(null)
            execute(action)
          }}
        />
      ) : null}
    </>
  )
}

export function KindGlyph({ kind, compact }: { kind: SearchHitKind | 'all'; compact?: boolean }) {
  const className = compact ? 'size-3 shrink-0' : 'size-4 shrink-0'
  if (kind === 'all') return <Squares2X2Icon className={className} />
  if (kind === 'command') return <CpuChipIcon className={className} />
  if (kind === 'view') return <TableCellsIcon className={className} />
  if (kind === 'session') return <CursorArrowRaysIcon className={className} />
  if (kind === 'member') return <UsersIcon className={className} />
  if (kind === 'message') return <ChatBubbleLeftRightIcon className={className} />
  if (kind === 'page') return <DocumentIcon className={className} />
  if (kind === 'plugin') return <PuzzlePieceIcon className={className} />
  return <TagIcon className={className} />
}

function HitMark({ hit }: { hit: SearchHit }) {
  const emoji = (hit.emoji || recordEmoji(hit.record ?? {})).trim()
  if (emoji) return <RecordIconView value={emoji} className="fsdb-record-emoji" />
  if (hit.kind === 'session') {
    const identity = resolveSessionMascot(hit.id, hit.mascot ?? recordMascot(hit.record ?? {}))
    return <SidebarMascot size={20} sessionId={hit.id} identity={identity} animate={false} title="" />
  }
  if (hit.kind === 'member') {
    const avatar = typeof hit.record?.avatar === 'string' ? hit.record.avatar.trim() : ''
    if (avatar) return <img src={avatar} alt="" className="size-5 rounded-full object-cover" />
    return <AiAvatar seed={hit.id} size={20} className="rounded-full" />
  }
  return <KindGlyph kind={hit.kind} />
}

export function SearchHitRow({
  item,
  index,
  active,
  onHover,
  onSelect,
}: {
  item: SearchHit
  index: number
  active: boolean
  onHover: (index: number) => void
  onSelect: (item: SearchHit, side: 'right' | 'left') => void
}) {
  const locale = useLocale()
  const displayTitle = displaySearchHitTitle(item, locale)
  const tags = (item.kind === 'session' || item.kind === 'page' || item.kind === 'plugin')
    ? item.tags
    : undefined
  const actions = visibleRowActions(item.actions, item.record ?? { id: item.id })
  const hasGlyphActions = (item.actions ?? []).some((action) => actionGlyph(action.id))
  return (
    <div
      role="option"
      aria-selected={active}
      data-search-hit={index}
      className={`shell-search-hit${active ? ' is-active' : ''}`}
      onMouseEnter={() => onHover(index)}
      onClick={(event) => onSelect(item, event.shiftKey ? 'left' : 'right')}
    >
      <span
        className={`shell-search-hit-icon${item.kind === 'plugin' && pluginRecordEnabled(item.record) ? ' is-enabled' : ''}`}
        aria-hidden
      >
        <HitMark hit={item} />
      </span>
      <span className="shell-search-hit-title">
        <span className="shell-search-hit-title-text">{displayTitle}</span>
      </span>
      {tags?.length || actions.length || hasGlyphActions ? (
        <span className="shell-search-hit-aside">
          {tags?.length ? (
            <span className="shell-search-hit-tags">
              <HitRecordTags tags={tags} />
            </span>
          ) : null}
          {hasGlyphActions ? <HitActions hit={item} /> : null}
        </span>
      ) : null}
    </div>
  )
}
