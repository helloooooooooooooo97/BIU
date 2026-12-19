import { lazy, Suspense, type RefObject } from 'react'
import { createPortal } from 'react-dom'
import { useT } from '@biu/public-i18n/react'
import { FS_NAMESPACE } from './locales/index.ts'
import {
  ArrowDownTrayIcon,
  ChatBubbleLeftRightIcon,
  EllipsisHorizontalIcon,
  ShieldCheckIcon,
  TagIcon,
  TrashIcon,
} from '@heroicons/react/24/outline'
import { HeadlessDismiss } from '@biu/biu-ui/headless-dismiss'
import { overlayPortalRoot, overlayZ } from '@biu/biu-ui/overlay-portal'
import type { DbRecord } from '@biu/type-file-system'
import type { BrowserDialogState } from './browser-dialogs.tsx'
import { PLUGINS_COLLECTION_PATH } from './database-path.ts'

const BatchShareDialog = lazy(() => import('./batch-share-dialog.tsx').then((m) => ({ default: m.BatchShareDialog })))

export interface BrowserToolbarBulkBarProps {
  collectionPath: string
  title: string
  pickedIds: string[]
  setPickedIds: (ids: string[]) => void
  sendPickedRowsToChat: () => void
  canBulkPermissions: boolean
  canBulkDelete: boolean
  inTrash: boolean
  items: DbRecord[]
  setDlg: (dlg: BrowserDialogState | null) => void
  bulkRef: RefObject<HTMLDivElement | null>
  bulkMenuRef: RefObject<HTMLDivElement | null>
  bulkMenuOpen: boolean
  setBulkMenuOpen: (next: boolean | ((open: boolean) => boolean)) => void
  bulkMenuBox: { top: number; left: number }
  canTag: boolean
  setBulkTagIds: (ids: string[]) => void
  exportPicked: () => void
  batchShareOpen: boolean
  setBatchShareOpen: (open: boolean) => void
}

export function BrowserToolbarBulkBar({
  collectionPath,
  title,
  pickedIds,
  setPickedIds,
  sendPickedRowsToChat,
  canBulkPermissions,
  canBulkDelete,
  inTrash,
  items,
  setDlg,
  bulkRef,
  bulkMenuRef,
  bulkMenuOpen,
  setBulkMenuOpen,
  bulkMenuBox,
  canTag,
  setBulkTagIds,
  exportPicked,
  batchShareOpen,
  setBatchShareOpen,
}: BrowserToolbarBulkBarProps) {
  const t = useT(FS_NAMESPACE)
  return (
    <>
      <div className="fsdb-bulk-slot">
        <div className="fsdb-bulk" data-testid="fsdb-bulk-bar">
          <span
            className="fsdb-bulk-count"
            role="button"
            tabIndex={0}
            title={t('browser.deselect')}
            onClick={() => setPickedIds([])}
            onKeyDown={(event) => {
              if (event.key === 'Enter' || event.key === ' ') {
                event.preventDefault()
                setPickedIds([])
              }
            }}
          >
            {t('toolbar.bulkSelected', { count: pickedIds.length })}
          </span>
          <button
            type="button"
            className="tasks-icon-btn"
            data-testid="fsdb-bulk-chat"
            aria-label={t('toolbar.sendToChat')}
            title={t('toolbar.sendToChatShortcut')}
            onClick={() => sendPickedRowsToChat()}
          >
            <ChatBubbleLeftRightIcon aria-hidden className="size-[14px]" />
          </button>
          {canBulkPermissions ? (
            <button
              type="button"
              className="tasks-icon-btn"
              data-testid="fsdb-bulk-permissions"
              aria-label={t('toolbar.batchPermissions')}
              title={t('toolbar.batchPermissionsSelectedTip', { count: pickedIds.length })}
              onClick={() => setBatchShareOpen(true)}
            >
              <ShieldCheckIcon aria-hidden className="size-[14px]" />
            </button>
          ) : null}
          {canBulkDelete &&
          pickedIds.some(
            (id) => !(collectionPath === PLUGINS_COLLECTION_PATH && items.find((row) => row.id === id)?.builtin === true),
          ) ? (
            <button
              type="button"
              className="tasks-icon-btn is-danger"
              data-testid="fsdb-bulk-delete"
              aria-label={inTrash ? t('toolbar.deleteSelectedPermanent') : t('toolbar.deleteSelected')}
              title={
                inTrash
                  ? t('toolbar.deleteSelectedPermanentTip', { count: pickedIds.length })
                  : t('toolbar.deleteSelectedTip', { count: pickedIds.length })
              }
              onClick={() =>
                setDlg({
                  kind: 'delete-records',
                  ids: pickedIds.filter(
                    (id) =>
                      !(
                        collectionPath === PLUGINS_COLLECTION_PATH &&
                        items.find((row) => row.id === id)?.builtin === true
                      ),
                  ),
                })
              }
            >
              <TrashIcon aria-hidden className="size-[14px]" />
            </button>
          ) : null}
          <div className="fsdb-bulk-more" ref={bulkRef}>
            <button
              type="button"
              className={`tasks-icon-btn${bulkMenuOpen ? ' is-active' : ''}`}
              data-testid="fsdb-bulk-more"
              aria-label={t('toolbar.moreActions')}
              aria-expanded={bulkMenuOpen}
              title={t('toolbar.more')}
              onClick={() => setBulkMenuOpen((open) => !open)}
            >
              <EllipsisHorizontalIcon aria-hidden className="size-[14px]" />
            </button>
            {bulkMenuOpen
              ? createPortal(
                  <HeadlessDismiss
                    onDismiss={() => setBulkMenuOpen(false)}
                    inside={(node) =>
                      Boolean(
                        node instanceof Node &&
                          (bulkRef.current?.contains(node) || bulkMenuRef.current?.contains(node)),
                      )
                    }
                  >
                    <div
                      ref={bulkMenuRef}
                      className="fsdb-tool-flyout fsdb-bulk-menu is-fixed"
                      role="menu"
                      style={{ top: bulkMenuBox.top, left: bulkMenuBox.left, zIndex: overlayZ(200) }}
                    >
                      {canTag ? (
                        <button
                          type="button"
                          className="tasks-sort-item fsdb-tool-row"
                          data-testid="fsdb-bulk-tag"
                          onClick={() => {
                            setBulkTagIds([])
                            setDlg({ kind: 'bulk-tag', ids: pickedIds })
                            setBulkMenuOpen(false)
                          }}
                        >
                          <span className="tasks-sort-item-label">
                            <TagIcon aria-hidden className="size-[14px]" />
                            {t('toolbar.tag')}
                          </span>
                        </button>
                      ) : null}
                      <button
                        type="button"
                        className="tasks-sort-item fsdb-tool-row"
                        data-testid="fsdb-bulk-export"
                        onClick={() => {
                          void exportPicked()
                          setBulkMenuOpen(false)
                        }}
                      >
                        <span className="tasks-sort-item-label">
                          <ArrowDownTrayIcon aria-hidden className="size-[14px]" />
                          {t('toolbar.export')}
                        </span>
                      </button>
                    </div>
                  </HeadlessDismiss>,
                  overlayPortalRoot() ?? document.body,
                )
              : null}
          </div>
        </div>
      </div>
      {batchShareOpen && pickedIds.length > 0 ? (
        <Suspense fallback={null}>
          <BatchShareDialog
            open={batchShareOpen}
            target={{
              collectionPath,
              collectionLabel: title,
              recordIds: pickedIds,
            }}
            onClose={() => setBatchShareOpen(false)}
          />
        </Suspense>
      ) : null}
    </>
  )
}
