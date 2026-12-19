import { useRef, useState, type ReactNode } from 'react'
import { HeadlessDismiss } from '@biu/biu-ui/headless-dismiss'
import { HeadlessPopover } from '@biu/biu-ui/headless-popover'
import type { FsDetailBarProps } from '@biu/type-file-system/ui'
import {
  ArrowPathIcon,
  ChatBubbleBottomCenterTextIcon,
  ChevronDownIcon,
  ClockIcon,
  ShareIcon,
  StarIcon,
} from '@heroicons/react/24/outline'
import { SandboxKindIcon } from '@biu/web-sandbox/kind-icon'
import { useT } from '@biu/public-i18n/react'
import { createViewCatalog } from '@biu/core-file-system/view-catalog'
import {
  isRecordStarred,
  persistStarredRecords,
  toggleStarredRecord,
  useStarredRecords,
} from '@biu/core-file-system/starred-storage'
import { patchEditorCommentsUi, useEditorCommentsUi } from '../editor-view-state.ts'
import { EDITOR_I18N_NS } from '../locales/index.ts'
import { DetailBarRow, runSettled, runWithMinDuration } from './detail-bar-shared.tsx'

export interface ToolbarActionsProps {
  hidden?: boolean
  path: string
  record: FsDetailBarProps['record']
  openMenu: string | null
  onToggleMenu: (name: string) => void
  onCloseMenu: () => void
  share?: ReactNode
  shareLabel?: string
  onHistory?: () => void
  onRetry?: () => void
}

export function ToolbarActions({
  hidden,
  path,
  record,
  openMenu,
  onToggleMenu,
  onCloseMenu,
  share,
  shareLabel,
  onHistory,
  onRetry,
}: ToolbarActionsProps) {
  const t = useT(EDITOR_I18N_NS)
  const commentsUi = useEditorCommentsUi(record.id)
  const starredRecords = useStarredRecords()
  const [refreshing, setRefreshing] = useState(false)
  const [createOpen, setCreateOpen] = useState(false)
  const [createKind, setCreateKind] = useState<'prop' | 'content'>('prop')
  const [creatingAny, setCreatingAny] = useState(false)
  const shareRef = useRef<HTMLDivElement>(null)
  const commentRef = useRef<HTMLDivElement>(null)
  const createRef = useRef<HTMLDivElement>(null)

  if (hidden) return null

  const canStarRecord = Boolean(path && record.id)
  const recordStarred = canStarRecord ? isRecordStarred(starredRecords, path, record.id) : false
  const recordTitle = String(record.title ?? record.name ?? record.label ?? '').trim() || record.id
  const recordEmoji = typeof record.emoji === 'string' ? record.emoji.trim() : ''

  async function createChosen(kind: 'prop' | 'content') {
    setCreateKind(kind)
    setCreateOpen(false)
    if (creatingAny) return
    setCreatingAny(true)
    await runSettled(
      () => Promise.resolve(createViewCatalog(path, record, kind === 'prop' ? 'propViews' : 'views')),
      () => setCreatingAny(false),
    )
  }

  const refreshNow = async () => {
    if (refreshing) return
    setRefreshing(true)
    await runWithMinDuration(
      () => Promise.resolve(onRetry?.()),
      480,
      () => setRefreshing(false),
    )
  }

  return (
    <>
      {canStarRecord ? (
        <button
          type="button"
          className={`tasks-refresh tasks-rbar-btn fsdb-star-btn${recordStarred ? ' is-starred' : ''}`}
          aria-label={recordStarred ? t('detailBar.unstar') : t('detailBar.star')}
          aria-pressed={recordStarred}
          title={recordStarred ? t('detailBar.unstar') : t('detailBar.star')}
          data-testid="fsdb-record-star-btn"
          onClick={() => {
            persistStarredRecords(
              toggleStarredRecord(starredRecords, path, record.id, {
                label: recordTitle,
                ...(recordEmoji ? { emoji: recordEmoji } : {}),
              }),
            )
          }}
        >
          <StarIcon aria-hidden className="size-[14px]" />
        </button>
      ) : null}
      {share ? (
        <div className="tasks-filter-btn-wrap" ref={shareRef}>
          <button
            type="button"
            className={`tasks-refresh tasks-rbar-btn${openMenu === 'share' ? ' is-active' : ''}`}
            aria-label={shareLabel || t('detailBar.share')}
            aria-haspopup="dialog"
            aria-expanded={openMenu === 'share'}
            title={shareLabel || t('detailBar.share')}
            data-testid="fsdb-detail-share"
            onClick={() => onToggleMenu('share')}
          >
            <ShareIcon aria-hidden className="size-[14px]" />
          </button>
          {openMenu === 'share' ? (
            <HeadlessPopover
              open
              anchorRef={shareRef}
              onOpenChange={(next) => {
                if (!next) onCloseMenu()
              }}
              align="end"
              sideOffset={6}
              zIndex={200}
              inside={(node) => Boolean(node instanceof Node && shareRef.current?.contains(node))}
            >
              <div className="fsdb-page fsdb-query-flyout">
                <div className="fsdb-detail-more-menu has-share" role="dialog" style={{ minWidth: 360 }}>
                  {share}
                </div>
              </div>
            </HeadlessPopover>
          ) : null}
        </div>
      ) : null}
      <div className="tasks-filter-btn-wrap" ref={commentRef}>
        <button
          type="button"
          className={`tasks-refresh tasks-rbar-btn editor-comment-trigger${openMenu === 'comments' || commentsUi.open ? ' is-active' : ''}`}
          aria-label={t('detailBar.comments')}
          aria-haspopup="menu"
          aria-expanded={openMenu === 'comments'}
          title={commentsUi.openCount ? t('detailBar.commentsWithCount', { count: commentsUi.openCount }) : t('detailBar.comments')}
          onClick={() => onToggleMenu('comments')}
        >
          <ChatBubbleBottomCenterTextIcon aria-hidden className="size-[14px]" />
          {commentsUi.openCount > 0 ? (
            <span className="editor-comment-badge" data-testid="editor-comment-badge">
              {commentsUi.openCount}
            </span>
          ) : null}
        </button>
        {openMenu === 'comments' ? (
          <HeadlessDismiss onDismiss={onCloseMenu} insideRef={commentRef}>
            <div className="tasks-filter-menu fsdb-tool-flyout" role="menu" data-testid="editor-comment-menu">
              <DetailBarRow
                label={commentsUi.openCount ? t('detailBar.commentsOpenCount', { count: commentsUi.openCount }) : t('detailBar.commentsOpen')}
                on={commentsUi.open && commentsUi.filter === 'open'}
                onToggle={() => {
                  patchEditorCommentsUi(record.id, { open: true, filter: 'open' })
                  onCloseMenu()
                }}
              />
              <DetailBarRow
                label={commentsUi.resolvedCount ? t('detailBar.commentsResolvedCount', { count: commentsUi.resolvedCount }) : t('detailBar.commentsResolved')}
                on={commentsUi.open && commentsUi.filter === 'resolved'}
                onToggle={() => {
                  patchEditorCommentsUi(record.id, { open: true, filter: 'resolved' })
                  onCloseMenu()
                }}
              />
              <DetailBarRow
                label={
                  commentsUi.openCount + commentsUi.resolvedCount > 0
                    ? t('detailBar.commentsAllCount', { count: commentsUi.openCount + commentsUi.resolvedCount })
                    : t('detailBar.all')
                }
                on={commentsUi.open && commentsUi.filter === 'all'}
                onToggle={() => {
                  patchEditorCommentsUi(record.id, { open: true, filter: 'all' })
                  onCloseMenu()
                }}
              />
              <DetailBarRow
                label={t('detailBar.hideComments')}
                on={!commentsUi.open}
                onToggle={() => {
                  patchEditorCommentsUi(record.id, { open: false, draftAnchor: null })
                  onCloseMenu()
                }}
              />
            </div>
          </HeadlessDismiss>
        ) : null}
      </div>
      {onHistory ? (
        <button
          type="button"
          className="tasks-refresh tasks-rbar-btn"
          aria-label={t('detailBar.history')}
          title={t('detailBar.history')}
          data-testid="page-history-toggle"
          onClick={onHistory}
        >
          <ClockIcon aria-hidden className="size-[14px]" />
        </button>
      ) : null}
      <button
        type="button"
        className={`tasks-refresh${refreshing ? ' is-spinning' : ''}`}
        aria-label={t('detailBar.refresh')}
        title={t('detailBar.refresh')}
        disabled={refreshing}
        onClick={() => void refreshNow()}
      >
        <ArrowPathIcon aria-hidden className={`size-[14px]${refreshing ? ' fsdb-spin' : ''}`} />
      </button>
      <div className="fsdb-create-group" ref={createRef}>
        <button
          type="button"
          className="fsdb-create-btn"
          aria-label={t('detailBar.new')}
          title={t('detailBar.new')}
          disabled={creatingAny}
          onClick={() => void createChosen(createKind)}
        >
          {creatingAny ? t('detailBar.creating') : t('detailBar.new')}
        </button>
        <HeadlessDismiss enabled={createOpen} onDismiss={() => setCreateOpen(false)} insideRef={createRef}>
          <div className="fsdb-create-scope-wrap">
            <button
              type="button"
              className="fsdb-create-scope"
              aria-label={t('detailBar.newTypeAria')}
              aria-expanded={createOpen}
              title={t('detailBar.newViewTypeTitle')}
              onClick={() => setCreateOpen((prev) => !prev)}
            >
              <ChevronDownIcon aria-hidden className="size-[14px]" />
            </button>
            {createOpen ? (
              <div className="fsdb-create-scope-menu" role="menu">
                <button type="button" role="menuitem" className={createKind === 'prop' ? 'is-on' : ''} onClick={() => void createChosen('prop')}>
                  <SandboxKindIcon className="size-[14px]" />
                  {t('detailBar.propView')}
                </button>
                <button type="button" role="menuitem" className={createKind === 'content' ? 'is-on' : ''} onClick={() => void createChosen('content')}>
                  <SandboxKindIcon className="size-[14px]" />
                  {t('detailBar.contentView')}
                </button>
              </div>
            ) : null}
          </div>
        </HeadlessDismiss>
      </div>
    </>
  )
}
