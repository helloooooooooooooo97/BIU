import { Fragment, Suspense, lazy, memo, useEffect, useRef, useState, type CSSProperties, type MouseEventHandler, type ReactNode } from 'react'
import { createPortal } from 'react-dom'
import { useLocale, useT } from '@biu/public-i18n/react'
import { CheckIcon, ShareIcon } from '@heroicons/react/24/outline'
import { FS_NAMESPACE } from './locales/index.ts'
import { localizeBuiltinActionLabel } from '../shared/locales/index.ts'
import { BoolBox } from '@biu/biu-ui/bool-box'
import { useFloatingPosition } from '@biu/biu-ui/floating-position'
import { HeadlessPopover } from '@biu/biu-ui/headless-popover'
import { overlayPortalRoot, overlayZ } from '@biu/biu-ui/overlay-portal'
import { actionTone } from '@biu/biu-ui/tag-chip'
import type { CollectionActionInfo, CollectionSchema, DbRecord } from '@biu/type-file-system'
import type { CollectionChrome } from '@biu/type-file-system/ui'
import { stampRowOpenTarget } from '../catalog-views.ts'
import { DATA_COLLECTION_PATH, PLUGINS_COLLECTION_PATH, isShareableCollection } from './database-path.ts'
import { actionIcon, placedActions, visibleActions } from './fsdb-cells.tsx'

const LazySharePanel = lazy(() => import('./share-popover.tsx').then((m) => ({ default: m.SharePanel })))

function RowShareAction({
  collection,
  recordId,
  title,
  localOnly,
  disabled,
}: {
  collection: string
  recordId: string
  title: string
  localOnly: boolean
  disabled: boolean
}) {
  const locale = useLocale()
  const t = useT(FS_NAMESPACE)
  const [open, setOpen] = useState(false)
  return (
    <HeadlessPopover
      open={open}
      onOpenChange={setOpen}
      side="bottom"
      align="end"
      exclusiveGroup="fsdb-share-popover"
      trigger={
        <button
          type="button"
          className="fsdb-action-btn"
          style={{ '--biu-tag': actionTone('share') } as CSSProperties}
          aria-label={t('browser.shareTitle', { title })}
          aria-haspopup="dialog"
          aria-expanded={open}
          data-testid={`fsdb-row-share-${recordId}`}
          disabled={disabled}
          onClick={(event) => event.stopPropagation()}
        >
          <ShareIcon aria-hidden className="size-[14px]" />
          <span>{t('browser.share')}</span>
        </button>
      }
    >
      <div onClick={(event) => event.stopPropagation()}>
        <Suspense fallback={null}>
          <LazySharePanel
            target={{ kind: 'record', collection, recordId, title }}
            localOnly={localOnly}
            embedded
          />
        </Suspense>
      </div>
    </HeadlessPopover>
  )
}

export const RowCheck = memo(function RowCheck({
  id,
  ids,
  pickedIdSet,
  onTogglePicked,
}: {
  id?: string
  ids?: string[]
  pickedIdSet: ReadonlySet<string>
  onTogglePicked: (ids: string[], on: boolean) => void
}) {
  const locale = useLocale()
  const t = useT(FS_NAMESPACE)
  const on = id
    ? pickedIdSet.has(id)
    : Boolean(ids && ids.length > 0 && ids.every((item) => pickedIdSet.has(item)))
  const some = id ? on : Boolean(ids && ids.some((item) => pickedIdSet.has(item)))
  const marked = id ? on : some
  const header = !id
  return (
    <button
      type="button"
      data-testid="fsdb-row-check"
      className={`fsdb-boolbtn fsdb-row-check${marked ? ' is-on' : ''}`}
      aria-pressed={marked}
      aria-label={id ? (on ? t('browser.deselectRecord') : t('browser.selectRecord')) : some ? t('browser.deselect') : t('browser.selectAll')}
      title={id ? (on ? t('browser.deselect') : t('browser.select')) : some ? t('browser.deselect') : t('browser.selectAll')}
      onClick={(event) => {
        event.stopPropagation()
        onTogglePicked(id ? [id] : (ids ?? []), header ? !some : !on)
      }}
      onPointerDown={(event) => event.stopPropagation()}
    >
      <BoolBox on={marked}>{marked ? <CheckIcon aria-hidden className="size-3" /> : null}</BoolBox>
    </button>
  )
})

export const RecordActions = memo(function RecordActions({
  row,
  paintSchema,
  chrome,
  useChrome,
  busy,
  busyActionId = null,
  nested,
  labelOf,
  share,
  onRunAction,
}: {
  row: DbRecord
  paintSchema?: CollectionSchema
  chrome?: CollectionChrome
  useChrome: boolean
  busy: boolean
  busyActionId?: string | null
  nested: boolean
  labelOf: (row: DbRecord) => string
  share?: { collectionPath: string; localOnly: boolean } | null
  onRunAction: (row: DbRecord, action: CollectionActionInfo) => void
}) {
  const locale = useLocale()
  const t = useT(FS_NAMESPACE)
  const Actions = useChrome ? chrome?.Actions : undefined
  const Action = useChrome ? chrome?.Action : undefined
  const EmptyActions = useChrome ? chrome?.EmptyActions : undefined
  const placed = placedActions(paintSchema, 'row').filter(
    (action) => !nested || (action.id !== 'open-split' && action.id !== 'open-page'),
  )
  const shareTarget =
    share && row.id
      ? (() => {
          if (share.collectionPath === DATA_COLLECTION_PATH) {
            const stamp = stampRowOpenTarget(row)
            if (!stamp || !isShareableCollection(stamp.collection)) return null
            if (stamp.collection === PLUGINS_COLLECTION_PATH && (row.builtin === true || row.detached === true)) return null
            return { collection: stamp.collection, recordId: stamp.recordId }
          }
          if (share.collectionPath === PLUGINS_COLLECTION_PATH && (row.builtin === true || row.detached === true)) return null
          return { collection: share.collectionPath, recordId: String(row.id) }
        })()
      : null
  const shareButton =
    shareTarget && share ? (
      <RowShareAction
        key="row-share"
        collection={shareTarget.collection}
        recordId={shareTarget.recordId}
        title={labelOf(row)}
        localOnly={share.localOnly}
        disabled={busy}
      />
    ) : null
  const finish = (action: CollectionActionInfo) => {
    onRunAction(row, action)
  }
  const wrap = (body: ReactNode) => (
    <div className="tasks-row-actions" data-biu-ignore onClick={(event) => event.stopPropagation()}>
      {body}
    </div>
  )
  if (Actions) {
    if (!placed.length && !shareButton) return null
    return wrap(
      <>
        {placed.length ? <Actions actions={placed} record={row} busy={busy} place="row" run={finish} /> : null}
        {shareButton}
      </>,
    )
  }
  const allowedActionIds = Array.isArray(row.actionIds) ? new Set(row.actionIds.map(String)) : null
  const rowSource = String(row.tablePath ?? '')
  const candidateActions = allowedActionIds ? placed : visibleActions(paintSchema, row, 'row')
  const rowShown = candidateActions
    .filter((action) => !allowedActionIds || allowedActionIds.has(action.id))
    .filter((action) => !action.collection || !rowSource || action.collection === rowSource)
    .filter((action) => !nested || (action.id !== 'open-split' && action.id !== 'open-page'))
    .filter((action) => Action || actionIcon(action.id) || action.id === 'open-split' || action.id === 'open-page')
  if (!rowShown.length && !shareButton) {
    if (!EmptyActions) return null
    return wrap(<EmptyActions record={row} place="row" />)
  }
  const hasEnableDisablePair =
    rowShown.some((item) => item.id === 'enable') && rowShown.some((item) => item.id === 'disable')
  const hasStartStopPair =
    rowShown.some((item) => item.id === 'start') && rowShown.some((item) => item.id === 'stop')
  const keyOf = (action: CollectionActionInfo) => {
    if (!hasEnableDisablePair && (action.id === 'enable' || action.id === 'disable')) {
      return 'activation-enable-disable'
    }
    if (!hasStartStopPair && (action.id === 'start' || action.id === 'stop')) {
      return 'activation-start-stop'
    }
    return action.id
  }
  const items: ReactNode[] = []
  let shareInserted = false
  for (const action of rowShown) {
    if (shareButton && !shareInserted && action.tone === 'danger') {
      items.push(shareButton)
      shareInserted = true
    }
    const run = () => finish(action)
    const glyph = actionIcon(action.id)
    const isLoading = busyActionId === action.id
    const actionLabel = localizeBuiltinActionLabel(action.id, action.label, locale)
    const displayLabel = isLoading ? t('browser.actionInProgress', { label: actionLabel }) : actionLabel
    const renderDefault = (overrides?: { onClick?: MouseEventHandler<HTMLButtonElement> }) => (
      <button
        type="button"
        className={`fsdb-action-btn${action.tone === 'danger' ? ' is-danger' : ''}${isLoading ? ' is-loading' : ''}`}
        style={{ '--biu-tag': actionTone(action.id, action.tone) } as CSSProperties}
        aria-label={`${displayLabel} ${labelOf(row)}`}
        aria-busy={isLoading || undefined}
        disabled={busy}
        onClick={overrides?.onClick ?? run}
      >
        {isLoading ? <span className="fsdb-action-spinner" aria-hidden /> : glyph}
        <span>{displayLabel}</span>
      </button>
    )
    const key = keyOf(action)
    if (Action) {
      items.push(
        <Action
          key={key}
          action={action}
          record={row}
          busy={busy}
          run={run}
          renderDefault={renderDefault}
        />,
      )
    } else {
      items.push(<Fragment key={key}>{renderDefault()}</Fragment>)
    }
  }
  if (shareButton && !shareInserted) {
    items.push(shareButton)
  }
  return wrap(items)
})

export function RowActionsPopover({
  anchor,
  onClose,
  children,
}: {
  anchor: HTMLElement
  onClose: () => void
  children: ReactNode
}) {
  const menuRef = useRef<HTMLDivElement>(null)
  const pos = useFloatingPosition(anchor, menuRef, {
    placement: 'bottom-end',
    offset: 6,
    padding: 8,
    flip: true,
    shift: true,
    fallbackWidth: 184,
    fallbackHeight: 160,
    enabled: true,
  })

  useEffect(() => {
    const onPointerDown = (event: PointerEvent) => {
      const target = event.target as HTMLElement | null
      if (!target) return
      if (menuRef.current?.contains(target) || anchor.contains(target)) return
      if (target.closest('[data-radix-popper-content-wrapper], .fsdb-share-panel, .biu-act-pop, .biu-headless-pop')) {
        return
      }
      onClose()
    }
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape') onClose()
    }
    document.addEventListener('pointerdown', onPointerDown, true)
    document.addEventListener('keydown', onKeyDown, true)
    return () => {
      document.removeEventListener('pointerdown', onPointerDown, true)
      document.removeEventListener('keydown', onKeyDown, true)
    }
  }, [anchor, onClose])

  if (typeof document === 'undefined' || !children) return null
  return createPortal(
    <div
      ref={menuRef}
      className="fsdb-row-actions-menu"
      role="menu"
      data-testid="record-title-more-menu"
      data-biu-ignore
      style={{
        position: 'fixed',
        top: pos.top,
        left: pos.left,
        maxHeight: pos.maxHeight,
        zIndex: overlayZ(340),
      }}
      onClick={(event) => {
        const btn = (event.target as HTMLElement | null)?.closest('button.fsdb-action-btn')
        if (btn && !btn.hasAttribute('aria-haspopup') && !btn.hasAttribute('aria-expanded')) {
          onClose()
        }
      }}
    >
      {children}
    </div>,
    overlayPortalRoot(anchor) ?? document.body,
  )
}
