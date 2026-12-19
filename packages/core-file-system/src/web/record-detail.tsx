import { useEffect, useLayoutEffect, useRef, useState, type ReactNode, type Dispatch, type SetStateAction } from 'react'
import { createPortal } from 'react-dom'
import type { CollectionChrome, FsDetailPane } from '@biu/type-file-system/ui'
import type { CollectionSchema, DbRecord, FieldSpec } from '@biu/type-file-system'
import type { EditorContentConflictState, EditorDoc } from '@biu/type-file-system/editor-doc'
import { ChevronDownIcon, ChevronLeftIcon, ChevronUpIcon, ClockIcon, HashtagIcon, ShareIcon } from '@heroicons/react/16/solid'
import { AnchorMenu, RecordEmojiBoard, RecordIconView, isRecordImageIcon } from '@biu/biu-ui'
import { useLocale, useT } from '@biu/public-i18n/react'
import { emitAppEvent, onAppEvent } from '@biu/web-client/app-events'
import { TrashGlyph } from '@biu/web-session-view/trash-glyph'
import { contentFieldKey, fieldHasValue, formatField, resolveFieldType } from './fields.ts'
import { LocalText, type LocalTextHandle } from './controls.tsx'
import { FieldGlyph, FilePreview } from './fsdb-cells.tsx'
import { FS_NAMESPACE } from './locales/index.ts'
import { PropertyRow } from './property-row.tsx'
import { TagFieldsSummary } from './schema-field.tsx'
import { idleTableIconKind } from './nav-glyphs.tsx'
import { DATA_COLLECTION_PATH, PAGES_COLLECTION_PATH, TAGS_COLLECTION_PATH } from './database-path.ts'
import { FSDB_CHANGE_EVENT, PAGE_OUTLINE_EVENT } from './fsdb-events.ts'
import { localizeRecordTitle, normalizeRecordEmoji, recordPreviewEmoji } from './sidebar-preview.ts'
import { FOCUS_RECORD_CONTENT, FOCUS_RECORD_TITLE, isTextareaAtLastVisualLine, shouldLeaveContentForTitle, shouldLeaveTitleForContent, focusRecordTitleNear, scheduleFocusRecordTitle, type FocusRecordContentDetail, type FocusRecordTitleDetail } from './title-content-nav.ts'
import { HeadingOutline } from './heading-outline.tsx'
import { PageBanner } from './page-banner.tsx'
import { fieldPickAttrs, recordSourcePath } from './pick-dom.ts'
import { dismissInspectorPaneMenu } from './inspector-pane-menu.tsx'
import { PaneConfigMenuItem } from './pane-more-menu.tsx'
import { PageContentFailed, PageContentLoading } from './page-content-status.tsx'
import { RecordProperties } from './record-properties.tsx'
import { RecordViewersRail } from './record-viewers-rail.tsx'
import { useRecordContentBody } from './record-content.tsx'
import { isRecordActive } from './browser-row-title.tsx'

export { PageContentFailed, PageContentLoading } from './page-content-status.tsx'

function renderDetailPanes(
  panes: FsDetailPane[] | undefined,
  record: DbRecord,
  openRecord: ((recordId: string, collection?: string) => void) | undefined,
  className: string,
) {
  if (!panes?.length) return null
  return (
    <div className={className}>
      {panes.map((pane) => {
        const Pane = pane.Pane
        const count = pane.badge?.(record)
        return (
          <section key={pane.id} className="fsdb-detail-extra" data-testid={`fsdb-pane-${pane.id}`}>
            <h3 className="fsdb-detail-extra-title">
              {pane.label}
              {count ? <span className="fsdb-detail-extra-count">{count}</span> : null}
            </h3>
            <Pane record={record} openRecord={openRecord} />
          </section>
        )
      })}
    </div>
  )
}

function DetailTitleIcon({
  emoji,
  tableIcon,
  label,
  record,
  resourcePath,
  Icon,
  onChange,
  locked,
}: {
  emoji: string
  tableIcon?: string
  label: string
  record: DbRecord
  resourcePath?: string
  Icon?: CollectionChrome['Icon']
  onChange: (next: string) => void
  locked?: boolean
}) {
  const t = useT(FS_NAMESPACE)
  const [open, setOpen] = useState(false)
  const [anchor, setAnchor] = useState<HTMLElement | null>(null)
  const active = isRecordActive(record)
  const isAvatar = isRecordImageIcon(emoji)
  if (locked) {
    return (
      <span className="fsdb-detail-title-icon-wrap">
        <span className={`fsdb-detail-title-icon ${isAvatar ? 'is-avatar' : ''}`} data-record-active={active ? '' : undefined}>
          {emoji ? (
            <RecordIconView value={emoji} className="fsdb-record-emoji" alt={label} />
          ) : Icon ? (
            <span className="fsdb-record-mark is-lg">
              <Icon record={record} size={78} />
            </span>
          ) : (
            <span className="fsdb-record-mark is-lg" data-icon={idleTableIconKind(tableIcon)} />
          )}
        </span>
      </span>
    )
  }
  return (
    <span className="fsdb-detail-title-icon-wrap">
      <button
        type="button"
        className={`fsdb-detail-title-icon ${isAvatar ? 'is-avatar' : ''}`}
        data-record-active={active ? '' : undefined}
        title={emoji ? t('record.detail.iconChangeTitle') : t('record.detail.iconSetTitle')}
        aria-label={emoji ? t('record.detail.iconChangeAria', { label }) : t('record.detail.iconSetAria', { label })}
        onClick={(event) => {
          const btn = event.currentTarget
          setOpen((prev) => {
            if (prev) {
              setAnchor(null)
              return false
            }
            setAnchor(btn)
            return true
          })
        }}
      >
        {emoji ? (
          <RecordIconView value={emoji} className="fsdb-record-emoji" alt={label} />
        ) : Icon ? (
          <span className="fsdb-record-mark is-lg">
            <Icon record={record} size={78} />
          </span>
        ) : (
          <span className="fsdb-record-mark is-lg" data-icon={idleTableIconKind(tableIcon)} />
        )}
      </button>
      {open && anchor ? (
        <RecordEmojiBoard
          anchor={anchor}
          value={emoji}
          resourcePath={resourcePath}
          onPick={(next) => {
            onChange(normalizeRecordEmoji(next))
            setOpen(false)
            setAnchor(null)
          }}
          onClear={() => {
            onChange('')
            setOpen(false)
            setAnchor(null)
          }}
          onClose={() => {
            setOpen(false)
            setAnchor(null)
          }}
        />
      ) : null}
    </span>
  )
}

function RecordPaneMenu({
  record,
  Tools,
  onDelete,
  deleteLabel,
  onHistory,
  share,
  shareLabel,
}: {
  record: DbRecord
  Tools?: CollectionChrome['DetailTools']
  onDelete?: () => void
  deleteLabel: string
  onHistory?: () => void
  share?: ReactNode
  shareLabel?: string
}) {
  const t = useT(FS_NAMESPACE)
  const [shareItem, setShareItem] = useState<HTMLElement | null>(null)
  const close = () => {
    setShareItem(null)
    dismissInspectorPaneMenu()
  }
  return (
    <>
      {onHistory ? (
        <button
          type="button"
          role="menuitem"
          className="fsdb-detail-more-item"
          data-testid="fsdb-detail-history"
          onClick={() => {
            close()
            onHistory()
          }}
        >
          <ClockIcon aria-hidden />
          {t('record.detail.history')}
        </button>
      ) : null}
      {onDelete ? (
        <button
          type="button"
          role="menuitem"
          className="fsdb-detail-more-item is-danger"
          data-testid="fsdb-detail-delete"
          onClick={() => {
            close()
            onDelete()
          }}
        >
          <TrashGlyph aria-hidden className="size-4" />
          {deleteLabel}
        </button>
      ) : null}
      {share ? (
        <button
          type="button"
          role="menuitem"
          className="fsdb-detail-more-item"
          aria-haspopup="dialog"
          aria-expanded={Boolean(shareItem)}
          data-testid="fsdb-detail-share"
          onClick={(event) => {
            const btn = event.currentTarget
            setShareItem((prev) => (prev ? null : btn))
          }}
        >
          <ShareIcon aria-hidden />
          {shareLabel || t('record.detail.share')}
          <ChevronLeftIcon aria-hidden className="fsdb-detail-more-caret" />
        </button>
      ) : null}
      {Tools ? <Tools record={record} onDone={close} /> : null}
      <PaneConfigMenuItem />
      {share && shareItem ? (
        <AnchorMenu
          anchor={shareItem}
          onClose={() => setShareItem(null)}
          className="fsdb-detail-more-menu has-share"
          role="dialog"
          minWidth={360}
          placement="left"
          zIndex={210}
          inside={(node) => Boolean(shareItem.contains(node))}
        >
          {share}
        </AnchorMenu>
      ) : null}
    </>
  )
}

function RecordFloatNav({
  canPrev,
  canNext,
  onPrev,
  onNext,
}: {
  canPrev?: boolean
  canNext?: boolean
  onPrev?: () => void
  onNext?: () => void
}) {
  const t = useT(FS_NAMESPACE)
  const mark = useRef<HTMLSpanElement>(null)
  const [host, setHost] = useState<HTMLElement | null>(null)
  const active = Boolean(canPrev || canNext)

  useLayoutEffect(() => {
    if (!active) {
      setHost(null)
      return
    }
    const stage = mark.current?.closest('.fsdb-detail-stage')
    const main = stage?.querySelector('.fsdb-detail-main')
    const root =
      (main instanceof HTMLElement
        ? main.closest('.fsdb-right') ?? main.closest('.fsdb-right-body')
        : null) ?? stage
    const nextHost = root instanceof HTMLElement ? root : null
    setHost((prev) => (prev === nextHost ? prev : nextHost))
  }, [active])

  if (!active) return null
  const nav = (
    <div className="fsdb-detail-float-host">
      <nav className="fsdb-detail-float-nav" aria-label={t('record.detail.navAria')}>
        {canPrev ? (
          <button
            type="button"
            className="fsdb-detail-float-btn"
            title={t('record.detail.prev')}
            aria-label={t('record.detail.prev')}
            onClick={onPrev}
          >
            <ChevronUpIcon aria-hidden />
          </button>
        ) : null}
        {canNext ? (
          <button
            type="button"
            className="fsdb-detail-float-btn"
            title={t('record.detail.next')}
            aria-label={t('record.detail.next')}
            onClick={onNext}
          >
            <ChevronDownIcon aria-hidden />
          </button>
        ) : null}
      </nav>
    </div>
  )
  return (
    <>
      <span ref={mark} hidden aria-hidden="true" />
      {host ? createPortal(nav, host) : nav}
    </>
  )
}

export function RecordDetail({
  selected,
  schema,
  chrome,
  draft,
  detailBody,
  detailDoc,
  detailYjsSnapshot,
  collaborativeYjs = false,
  detailConflict,
  onResolveConflict,
  detailBodyStatus = 'ready',
  detailBodyError,
  onRetryBody,
  labelOf,
  renderCell,
  setDraft,
  writeOne,
  writePatch,
  tableIcon,
  onOpenRecord,
  onPrev,
  onNext,
  canPrev,
  canNext,
  headingOutline = true,
  actionProperty,
  share,
  collectionPath,
  localOnly = false,
  recordKind = 'record',
  onDelete,
  onHistory,
  readOnly = false,
  inspectorPaneId,
  visibleColumns,
  onVisibleColumns,
  columnMenu,
}: {
  selected: DbRecord
  schema: CollectionSchema
  chrome?: CollectionChrome
  draft: Record<string, string>
  detailBody: unknown
  detailDoc?: EditorDoc | null
  detailYjsSnapshot?: string | null
  collaborativeYjs?: boolean
  detailConflict?: EditorContentConflictState | null
  onResolveConflict?: (strategy: 'keep-local' | 'take-remote' | 'apply-merged') => void
  detailBodyStatus?: 'loading' | 'ready' | 'failed'
  detailBodyError?: string
  onRetryBody?: () => void
  labelOf: (row: DbRecord) => string
  renderCell: (row: DbRecord, key: string, field: FieldSpec) => ReactNode
  setDraft: Dispatch<SetStateAction<Record<string, string>>>
  writeOne: (row: DbRecord, key: string, field: FieldSpec, raw: string) => Promise<unknown> | void
  writePatch: (row: DbRecord, patch: Record<string, unknown>) => Promise<unknown> | void
  tableIcon?: string
  onOpenRecord?: (recordId: string, collection?: string) => void
  onPrev?: () => void
  onNext?: () => void
  canPrev?: boolean
  canNext?: boolean
  headingOutline?: boolean
  actionProperty?: ReactNode
  share?: ReactNode
  collectionPath?: string
  localOnly?: boolean | null
  recordKind?: string
  onDelete?: () => void
  onHistory?: () => void
  readOnly?: boolean
  inspectorPaneId?: string
  visibleColumns?: string[]
  onVisibleColumns?: (keys: string[]) => void
  columnMenu?: ReactNode
}) {
  const locale = useLocale()
  const t = useT(FS_NAMESPACE)
  const title = labelOf(selected)
  const rawTitleDraft = schema.labelField ? (draft[schema.labelField] ?? '') : ''
  const displayTitleDraft = localizeRecordTitle(selected, rawTitleDraft, collectionPath, locale)
  const { hidden: contentHidden, Body: ContentView } = useRecordContentBody(collectionPath, selected, chrome)
  const recordPath = recordSourcePath(collectionPath, selected.id)
  const propPick = (key: string, field?: FieldSpec, text?: string) =>
    fieldPickAttrs(recordKind, selected.id, key, {
      label: field?.label ?? key,
      title,
      path: recordPath,
      text,
      type: field?.type,
    })
  const mainRef = useRef<HTMLDivElement>(null)
  const titleControlRef = useRef<LocalTextHandle | null>(null)
  const draftRef = useRef(draft)
  useLayoutEffect(() => {
    draftRef.current = draft
  })
  useEffect(() => {
    return onAppEvent(FOCUS_RECORD_TITLE, (rawDetail) => {
      const detail = rawDetail as FocusRecordTitleDetail | undefined
      if (detail?.recordId && detail.recordId !== selected.id) return
      const appendText = detail?.appendText ?? ''
      if (appendText) {
        if (!schema.labelField || !schema.fields[schema.labelField]?.writable || readOnly) {
          if (detail) detail.rejected = true
          return
        }
        const fieldKey = schema.labelField
        const el = mainRef.current?.querySelector<HTMLTextAreaElement | HTMLInputElement>('.fsdb-detail-title-input')
        const cur = el ? el.value : String(draftRef.current[fieldKey] ?? selected[fieldKey] ?? '')
        const joinPos = cur.length
        const nextTitle = `${cur}${appendText}`
        // 0ms 同步写入标题输入框 DOM 与 LocalText 内部状态，保证连按退格不漏字、失焦不回滚。
        titleControlRef.current?.syncValue(nextTitle, joinPos)
        setDraft((prev) => ({ ...prev, [fieldKey]: nextTitle }))
        const trimmed = nextTitle.trim()
        if (trimmed) {
          void writeOne(selected, fieldKey, schema.fields[fieldKey]!, trimmed)
        }
        if (el && document.activeElement !== el) {
          requestAnimationFrame(() => {
            if (document.activeElement !== el) focusRecordTitleNear(mainRef.current, joinPos)
          })
        }
        return
      }
      const go = () => focusRecordTitleNear(mainRef.current)
      go()
      requestAnimationFrame(go)
    })
  }, [readOnly, schema, selected, setDraft, writeOne])

  useEffect(() => {
    const stop = inspectorPaneId ? undefined : scheduleFocusRecordTitle(() => mainRef.current)
    return () => {
      stop?.()
    }
  }, [inspectorPaneId, selected.id])

  const shareLabel = collectionPath === PAGES_COLLECTION_PATH ? t('record.detail.sharePage') : t('record.detail.shareRecord')
  const deleteLabel = collectionPath === PAGES_COLLECTION_PATH ? t('record.detail.deletePage') : t('record.detail.deleteRecord')
  const paneMenu = (
    <RecordPaneMenu
      record={selected}
      Tools={readOnly ? undefined : chrome?.DetailTools}
      onDelete={!readOnly && onDelete ? onDelete : undefined}
      deleteLabel={deleteLabel}
      onHistory={onHistory}
      share={share}
      shareLabel={shareLabel}
    />
  )

  const [openFolds, setOpenFolds] = useState<Record<string, boolean>>({})
  const [openPanes, setOpenPanes] = useState<Record<string, boolean>>({})
  const [visiblePropertyKeys, setVisiblePropertyKeys] = useState<string[] | null>(null)
  const [outlineOn, setOutlineOn] = useState(headingOutline)
  const visibleColumnsKey = visibleColumns?.join('\0') ?? ''
  useEffect(() => {
    const nextVisible = visibleColumnsKey ? visibleColumnsKey.split('\0') : null
    setVisiblePropertyKeys(nextVisible)
    setOutlineOn(headingOutline)
    setOpenPanes({})
    setOpenFolds({})
  }, [selected.id, headingOutline, visibleColumnsKey])
  useEffect(() => onAppEvent(PAGE_OUTLINE_EVENT, () => setOutlineOn((prev) => !prev)), [])

  const propertyEntries = Object.entries(schema.fields)
    .filter(([key, field]) => {
      if (key === 'id' || key === 'emoji' || key === schema.labelField) return false
      if (key === contentFieldKey(schema) && resolveFieldType(field) === 'file') return false
      if (chrome?.panes?.some((pane) => pane.id === key)) return false
      if (key === 'fields' && collectionPath === TAGS_COLLECTION_PATH && String(selected.id).includes('::')) return false
      if (
        (key === 'views' || key === 'propViews' || key === 'layouts') &&
        !(visiblePropertyKeys && visiblePropertyKeys.includes(key))
      ) {
        return false
      }
      const kind = resolveFieldType(field)
      if (kind === 'tag' && !field.writable) return false
      if (field.computed && !fieldHasValue(field, selected[key])) return false
      if (visiblePropertyKeys && !visiblePropertyKeys.includes(key)) return false
      return true
    })
    .sort(([keyA, a], [keyB, b]) => {
      const fold = (_key: string, field: FieldSpec) => resolveFieldType(field) === 'tag'
      return Number(fold(keyA, a)) - Number(fold(keyB, b))
    })

  return (
<div className="fsdb-detail-stage">
          <div className="fsdb-detail-screen" role="main" aria-label={t('record.detail.aria')}>
            <div className="fsdb-detail-split">
              <div className="fsdb-detail-main" ref={mainRef} data-testid="fsdb-detail-main">
                <PageBanner
                  value={selected.banner}
                  writable={!readOnly}
                  path={collectionPath ? `${collectionPath}/${selected.id}` : undefined}
                  title={labelOf(selected)}
                  onChange={(next) => {
                    void Promise.resolve(writePatch(selected, { banner: next })).then(() => {
                      emitAppEvent(FSDB_CHANGE_EVENT)
                    })
                  }}
                />
                <div className="fsdb-detail-icon-slot">
                <DetailTitleIcon
                  emoji={recordPreviewEmoji(selected)}
                  tableIcon={tableIcon}
                  label={labelOf(selected)}
                  record={selected}
                  resourcePath={collectionPath ? `${collectionPath}/${selected.id}` : undefined}
                  Icon={chrome?.Icon}
                  onChange={(next) => {
                    void writePatch(selected, { emoji: next })
                  }}
                  locked={readOnly || !schema.fields.emoji?.writable}
                />
                </div>
                <div className="fsdb-detail-title-row">
                <div
                  className="fsdb-detail-title-block"
                  {...(schema.labelField
                    ? propPick(schema.labelField, schema.fields[schema.labelField], title)
                    : {})}
                >
                {schema.labelField && schema.fields[schema.labelField]?.writable && !readOnly ? (
                  <h1 className="fsdb-detail-title">
                    <LocalText
                      as="textarea"
                      className="fsdb-detail-title-input"
                      controlRef={titleControlRef}
                      value={displayTitleDraft}
                      autoSize
                      onKeyDown={(event) => {
                        const el = event.currentTarget
                        if (!(el instanceof HTMLTextAreaElement)) return
                        if (event.nativeEvent.isComposing) return
                        if (!shouldLeaveTitleForContent(event.key, event.shiftKey, el.value, el.selectionEnd)) return
                        if (event.key === 'ArrowDown' && !isTextareaAtLastVisualLine(el)) return
                        event.preventDefault()
                        if (event.key === 'Enter') {
                          const start = el.selectionStart ?? el.value.length
                          const end = el.selectionEnd ?? el.value.length
                          const before = el.value.slice(0, start)
                          const after = el.value.slice(end)
                          const labelKey = schema.labelField
                          if (after.length > 0 && labelKey) {
                            const nextTitle = before.trim()
                            // 在聚焦切到正文编辑器触发 blur 之前，先同步锁死 LocalText 为拆分后的前半段，防止 onBlur 把旧完整标题写回。
                            titleControlRef.current?.syncValue(before)
                            setDraft((prev) => ({ ...prev, [labelKey]: before }))
                            if (nextTitle) {
                              void writeOne(selected, labelKey, schema.fields[labelKey]!, nextTitle)
                            }
                          }
                          const detail: FocusRecordContentDetail = {
                            recordId: selected.id,
                            mode: 'enter',
                            ...(after.length > 0 ? { insertText: after } : {}),
                          }
                          emitAppEvent(FOCUS_RECORD_CONTENT, detail)
                          return
                        }
                        const detail: FocusRecordContentDetail = {
                          recordId: selected.id,
                          mode: 'move',
                        }
                        emitAppEvent(FOCUS_RECORD_CONTENT, detail)
                      }}
                      onCommit={(raw) => {
                        const labelKey = schema.labelField
                        if (!labelKey) return
                        const next = raw.trim()
                        const currentRaw = String(selected[labelKey] ?? '')
                        const currentDisplay = localizeRecordTitle(selected, currentRaw, collectionPath, locale)
                        if (next === currentDisplay) return
                        setDraft((prev) => ({ ...prev, [labelKey]: next }))
                        if (next && next !== currentRaw) {
                          void writeOne(selected, labelKey, schema.fields[labelKey]!, next)
                        }
                      }}
                    />
                  </h1>
                ) : (
                  <h1 className="fsdb-detail-title">{labelOf(selected)}</h1>
                )}
                </div>
                </div>
                {(() => {
                  const detailSections = (
                    <>
                      {chrome?.DetailBar ? (
                        <chrome.DetailBar
                          record={selected}
                          schema={schema}
                          collectionPath={collectionPath}
                          visiblePropertyKeys={visiblePropertyKeys ?? undefined}
                          onVisiblePropertyKeys={(next) => {
                            setVisiblePropertyKeys(next)
                            onVisibleColumns?.(next)
                          }}
                          columnMenu={columnMenu}
                          onRetry={onRetryBody}
                          onHistory={onHistory}
                          share={share}
                          shareLabel={shareLabel}
                          onPrev={onPrev}
                          onNext={onNext}
                          canPrev={canPrev}
                          canNext={canNext}
                        />
                      ) : null}
                      {(() => {
                        const Properties = chrome?.Properties ?? RecordProperties
                  const table = (
                <div className="fsdb-detail-aside">
                  <table className="tasks-table is-wrap">
                    <thead>
                      <tr>
                        <th>
                          <span className="tasks-th">
                            <span className="tasks-th-ico">
                              <FieldGlyph kind="string" />
                            </span>
                            {t('record.detail.propNameCol')}
                          </span>
                        </th>
                        <th>
                          <span className="tasks-th">
                            <span className="tasks-th-ico">
                              <FieldGlyph kind="string" />
                            </span>
                            {t('record.detail.propValueCol')}
                          </span>
                        </th>
                      </tr>
                    </thead>
                    <tbody>
                  {!visiblePropertyKeys || visiblePropertyKeys.includes('id') ? (
                  <tr className="fsdb-prop" {...propPick('id', { type: 'string', label: 'ID' }, selected.id)}>
                    <td>
                    <span className="fsdb-proprow-k">
                      <HashtagIcon aria-hidden className="size-[14px]" />
                      ID
                    </span>
                    </td>
                    <td>
                    <span className="fsdb-detail-id" title={selected.id}>
                      {selected.id}
                    </span>
                    </td>
                  </tr>
                  ) : null}
                  {propertyEntries.map(([key, field]) => {
                    const kind = resolveFieldType(field)
                    const tag = kind === 'tag'
                    const packFields = key === 'fields' && collectionPath === TAGS_COLLECTION_PATH
                    const fold = tag
                    return (
                      <PropertyRow
                        key={key}
                        table
                        field={field}
                        fieldKey={key}
                        collapsible={fold}
                        expanded={fold ? Boolean(openFolds[key]) : undefined}
                        onToggle={fold ? () => setOpenFolds((prev) => ({ ...prev, [key]: !prev[key] })) : undefined}
                        pick={propPick(key, field, packFields ? undefined : formatField(field, selected[key]))}
                      >
                        <div className={fold ? 'fsdb-prop-val is-schema' : 'fsdb-prop-val'} title={packFields ? undefined : formatField(field, selected[key])}>
                          {packFields ? (
                            <TagFieldsSummary tagId={selected.id} fallbackValue={selected[key]} />
                          ) : (
                            renderCell(selected, key, field)
                          )}
                        </div>
                      </PropertyRow>
                    )
                  })}
                  {actionProperty ? (
                    <PropertyRow table field={{ type: 'action', label: t('record.detail.actionLabel') }} fieldKey="actions">
                      <div className="fsdb-prop-val is-actions">{actionProperty}</div>
                    </PropertyRow>
                  ) : null}
                  {chrome?.panes?.filter((pane) => pane.place === 'properties').map((pane) => {
                    const Pane = pane.Pane
                    const paneOpen = Boolean(openPanes[pane.id])
                    return (
                      <PropertyRow
                        key={pane.id}
                        table
                        collapsible
                        expanded={paneOpen}
                        onToggle={() => setOpenPanes((prev) => ({ ...prev, [pane.id]: !prev[pane.id] }))}
                        field={{ type: 'string', label: pane.label }}
                        fieldKey={pane.id}
                      >
                        <div className="fsdb-prop-val is-pane">
                          <Pane record={selected} openRecord={onOpenRecord} />
                        </div>
                      </PropertyRow>
                    )
                  })}
                    </tbody>
                  </table>
                </div>
                  )
                  if (!Properties) return table
                  return (
                    <Properties
                      record={selected}
                      schema={schema}
                      collectionPath={collectionPath}
                      writable={!readOnly}
                    >
                      {table}
                    </Properties>
                  )
                })()}
                {contentFieldKey(schema) && schema.fields[contentFieldKey(schema)!] && !contentHidden ? (() => {
                  const key = contentFieldKey(schema)!
                  const spec = schema.fields[key]!
                  const contentPath =
                    collectionPath === DATA_COLLECTION_PATH && selected.tablePath && selected.sourceId
                      ? `${String(selected.tablePath)}/${String(selected.sourceId)}`
                      : collectionPath
                        ? `${collectionPath}/${selected.id}`
                        : undefined
                  if (ContentView) {
                    return (
                      <div className="fsdb-fileview">
                        <ContentView
                          record={selected}
                          field={key}
                          spec={spec}
                          schema={schema}
                          value={detailBody}
                          doc={detailDoc}
                          yjsSnapshot={detailYjsSnapshot}
                          collaborativeYjs={Boolean(collaborativeYjs && spec.type === 'file' && contentPath)}
                          conflict={detailConflict}
                          onResolveConflict={onResolveConflict}
                          writable={Boolean(spec.writable) && !readOnly && detailBodyStatus === 'ready'}
                          readOnly={readOnly}
                          path={contentPath}
                          status={detailBodyStatus}
                          onRetry={onRetryBody}
                          onChange={(next) => void writePatch(selected, { [key]: next })}
                        />
                      </div>
                    )
                  }
                  if (detailBodyStatus === 'loading') return <PageContentLoading />
                  if (detailBodyStatus === 'failed') {
                    return <PageContentFailed error={detailBodyError} onRetry={onRetryBody} />
                  }
                  if (spec.writable) {
                    const saved =
                      typeof detailBody === 'string' || detailBody == null
                        ? String(detailBody ?? '')
                        : JSON.stringify(detailBody, null, 2)
                    return (
                      <LocalText
                        as="textarea"
                        className="fsdb-detail-doc"
                        value={draft[key] ?? saved}
                        rows={12}
                        placeholder=""
                        onKeyDown={(event) => {
                          const el = event.currentTarget
                          if (!(el instanceof HTMLTextAreaElement)) return
                          if (
                            !shouldLeaveContentForTitle(
                              event.key,
                              {
                                shiftKey: event.shiftKey,
                                altKey: event.altKey,
                                metaKey: event.metaKey,
                                ctrlKey: event.ctrlKey,
                                isComposing: event.nativeEvent.isComposing,
                              },
                              el.selectionStart ?? 0,
                              el.selectionStart === el.selectionEnd,
                              0,
                            )
                          )
                            return
                          event.preventDefault()
                          if (!focusRecordTitleNear(el)) {
                            emitAppEvent(FOCUS_RECORD_TITLE)
                          }
                        }}
                        onCommit={(next) => {
                          setDraft((prev) => ({ ...prev, [key]: next }))
                          if (next !== saved) void writeOne(selected, key, spec, next)
                        }}
                      />
                    )
                  }
                  return (
                    <div className="fsdb-fileview">
                      <FilePreview value={detailBody} />
                    </div>
                  )
                })() : null}
                      {renderDetailPanes(chrome?.panes?.filter((pane) => pane.place !== 'properties'), selected, onOpenRecord, 'fsdb-detail-extras')}
                    </>
                  )
                  if (chrome?.Board && chrome.boardPlacement === 'top') {
                    return (
                      <chrome.Board record={selected} openRecord={onOpenRecord}>
                        {detailSections}
                      </chrome.Board>
                    )
                  }
                  return (
                    <>
                      {detailSections}
                      {chrome?.Board ? <chrome.Board record={selected} openRecord={onOpenRecord} /> : null}
                    </>
                  )
                })()}
              </div>
            </div>
          </div>
          <HeadingOutline enabled={outlineOn} />
          <RecordViewersRail collectionPath={collectionPath} recordId={selected.id} localOnly={localOnly} />
          <RecordFloatNav canPrev={canPrev} canNext={canNext} onPrev={onPrev} onNext={onNext} />
        </div>
  )
}
