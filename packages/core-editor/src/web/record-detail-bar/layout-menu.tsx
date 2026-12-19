import { useEffect, useRef, useState } from 'react'
import { HeadlessDismiss } from '@biu/biu-ui/headless-dismiss'
import type { FsDetailBarProps } from '@biu/type-file-system/ui'
import type { RecordSandboxView } from '@biu/type-file-system/record-views'
import {
  ArrowUpOnSquareIcon,
  PencilSquareIcon,
  PlusIcon,
  Square2StackIcon,
  Squares2X2Icon,
} from '@heroicons/react/24/outline'
import { TrashGlyph } from '@biu/web-session-view/trash-glyph'
import { useT } from '@biu/public-i18n/react'
import { copyRecordLayout, setRecordInheritExternalView } from '@biu/core-file-system/record-layouts'
import {
  clearDetailSessionOverride,
  syncRecordLayoutToExternalView,
} from '@biu/core-file-system/view-detail-template'
import { copyViewCatalog, createViewCatalog, deleteViewCatalog, renameViewCatalog } from '@biu/core-file-system/view-catalog'
import { EDITOR_I18N_NS } from '../locales/index.ts'
import {
  ExternalViewBadge,
  runSettled,
  type DetailLayoutItem,
  type EffectiveDetailViews,
} from './detail-bar-shared.tsx'

export interface LayoutMenuProps {
  path: string
  record: FsDetailBarProps['record']
  fallback: string
  layouts: EffectiveDetailViews['layouts']
  activeLayout: EffectiveDetailViews['activeLayout']
  externalView: EffectiveDetailViews['externalView']
  inheritExternalView: boolean
  canEditExternalView: boolean
  propViewId: string
  contentId: string
  recordPropViews: RecordSandboxView[]
  recordContentViews: RecordSandboxView[]
  open: boolean
  onToggle: () => void
  onClose: () => void
  onSelectLayout: (item: DetailLayoutItem) => void
}

export function LayoutMenu({
  path,
  record,
  fallback,
  layouts,
  activeLayout,
  externalView,
  inheritExternalView,
  canEditExternalView,
  propViewId,
  contentId,
  recordPropViews,
  recordContentViews,
  open,
  onToggle,
  onClose,
  onSelectLayout,
}: LayoutMenuProps) {
  const t = useT(EDITOR_I18N_NS)
  const viewRef = useRef<HTMLDivElement>(null)
  const [creatingLayout, setCreatingLayout] = useState(false)
  const [renamingView, setRenamingView] = useState('')
  const [renameDraft, setRenameDraft] = useState('')
  const [syncingToView, setSyncingToView] = useState(false)
  const [syncMessage, setSyncMessage] = useState('')
  const externalReadOnly = Boolean(inheritExternalView && externalView && !canEditExternalView)
  const externalReadOnlyTip =
    externalReadOnly && externalView
      ? externalView.locked
        ? t('detailBar.externalLockedTip', { view: externalView.viewName })
        : t('detailBar.externalReadOnlyTip', { view: externalView.viewName })
      : undefined

  useEffect(() => {
    setSyncMessage('')
  }, [path, record.id])

  async function syncLayoutToView(
    targetLayout = activeLayout,
    targetPropId = propViewId,
    targetContentId = contentId,
  ) {
    if (!externalView?.canEdit || syncingToView) return
    setSyncingToView(true)
    setSyncMessage('')
    await runSettled(
      async () => {
        try {
          const result = await syncRecordLayoutToExternalView({
            collectionPath: path,
            record,
            externalView,
            layout: targetLayout,
            propViewId: targetPropId,
            contentViewId: targetContentId,
            recordPropViews,
            recordContentViews,
            fallbackContent: fallback,
          })
          setSyncMessage(t('detailBar.syncSuccess', { layout: result.layoutName, view: externalView.viewName }))
        } catch (error) {
          console.warn('[record-detail-bar] sync layout to external view failed', error)
          setSyncMessage(t('detailBar.syncFailed'))
        }
      },
      () => setSyncingToView(false),
    )
  }

  return (
    <div className="tasks-viewdd-wrap" ref={viewRef}>
      <div className="tasks-viewtabs">
        <button
          type="button"
          className={`tasks-viewdd-btn tasks-viewtab is-active${open ? ' is-menu' : ''}`}
          aria-haspopup="menu"
          aria-expanded={open}
          data-testid="page-layout-tab"
          onClick={onToggle}
        >
          <Squares2X2Icon aria-hidden className="size-[14px]" />
          <span className="tasks-viewdd-name">{activeLayout.name}</span>
        </button>
      </div>
      {open ? (
        <HeadlessDismiss onDismiss={onClose} insideRef={viewRef}>
          <div className="fsdb-tool-flyout tasks-viewdd-menu" role="menu">
            {externalView ? (
              <div
                className="fsdb-group-panel-row"
                data-testid="page-layout-inherit-row"
                style={{
                  padding: '6px 10px',
                  borderBottom: '1px solid var(--biu-color-border, rgba(255,255,255,0.08))',
                  marginBottom: 4,
                }}
                title={t('detailBar.inheritExternalTitle', { view: externalView.viewName })}
              >
                <span className="fsdb-group-panel-label" style={{ display: 'flex', flexDirection: 'column', gap: 1 }}>
                  <span>{t('detailBar.inheritExternal')}</span>
                  <span style={{ fontSize: 11, color: 'var(--text-muted, #9aa0a6)', fontWeight: 400 }}>
                    {externalView.viewName}
                  </span>
                </span>
                <button
                  type="button"
                  role="switch"
                  aria-checked={inheritExternalView}
                  aria-label={t('detailBar.inheritExternal')}
                  data-testid="page-layout-inherit-toggle"
                  className={`fsdb-group-switch${inheritExternalView ? ' is-on' : ''}`}
                  onClick={() => {
                    clearDetailSessionOverride(externalView.viewId, path, record.id)
                    void setRecordInheritExternalView(path, record.id, !inheritExternalView)
                  }}
                >
                  <span className="fsdb-group-switch-thumb" />
                </button>
              </div>
            ) : null}
            {externalReadOnly && externalView ? (
              <div
                role="status"
                data-testid="page-layout-readonly-hint"
                style={{
                  padding: '6px 10px',
                  margin: '0 6px 6px',
                  borderRadius: 6,
                  background: 'var(--bg-subtle, rgba(255,255,255,0.04))',
                  fontSize: 11,
                  lineHeight: 1.45,
                  color: 'var(--text-muted, #9aa0a6)',
                }}
              >
                {externalView.locked
                  ? t('detailBar.externalLockedNotice', { view: externalView.viewName })
                  : t('detailBar.externalReadOnlyNotice', { view: externalView.viewName })}
              </div>
            ) : null}
            <div className="tasks-sort-list">
              {layouts.map((item) => {
                const isViewTemplate = item.source === 'view'
                return (
                  <div key={item.id} className={`tasks-viewdd-item${item.id === activeLayout.id ? ' is-active' : ''}`}>
                    {renamingView === item.id && !isViewTemplate ? (
                      <div className="tasks-viewdd-item-main fsdb-tool-row">
                        <Squares2X2Icon aria-hidden className="tasks-viewdd-item-ico" />
                        <input
                          className="tasks-viewdd-item-name"
                          aria-label={t('detailBar.viewNameAria', { name: item.name })}
                          value={renameDraft}
                          autoFocus
                          onChange={(event) => setRenameDraft(event.target.value)}
                          onKeyDown={(event) => {
                            if (event.key === 'Enter') {
                              event.preventDefault()
                              void Promise.resolve(renameViewCatalog(path, record, 'layouts', item.id, renameDraft)).catch((error) => {
                                console.warn('[record-detail-bar] rename layout failed', item.id, error)
                              })
                              setRenamingView('')
                            }
                            if (event.key === 'Escape') setRenamingView('')
                          }}
                          onBlur={() => {
                            void Promise.resolve(renameViewCatalog(path, record, 'layouts', item.id, renameDraft)).catch((error) => {
                              console.warn('[record-detail-bar] rename layout failed', item.id, error)
                            })
                            setRenamingView('')
                          }}
                        />
                      </div>
                    ) : (
                      <button
                        type="button"
                        role="menuitemradio"
                        aria-checked={item.id === activeLayout.id}
                        className="tasks-viewdd-item-main fsdb-tool-row"
                        data-testid={`page-layout-${item.id}`}
                        disabled={Boolean(externalReadOnly && isViewTemplate && item.id !== activeLayout.id)}
                        title={externalReadOnly && isViewTemplate && item.id !== activeLayout.id ? externalReadOnlyTip : undefined}
                        onClick={() => {
                          if (externalReadOnly && isViewTemplate && item.id !== activeLayout.id) return
                          onSelectLayout(item)
                          onClose()
                        }}
                      >
                        <Squares2X2Icon aria-hidden className="tasks-viewdd-item-ico" />
                        <span className="tasks-viewdd-item-name">{item.name}</span>
                        {isViewTemplate && externalView ? (
                          <ExternalViewBadge
                            testId={`page-layout-view-badge-${item.id}`}
                            title={t('detailBar.fromExternalTitle', { view: externalView.viewName })}
                            label={t('detailBar.fromExternalBadge', { view: externalView.viewName })}
                            maxWidth={112}
                          />
                        ) : null}
                      </button>
                    )}
                    <span className="tasks-viewdd-item-actions">
                      {externalView?.canEdit && !isViewTemplate && !item.builtin ? (
                        <button
                          type="button"
                          className="tasks-viewdd-act"
                          title={t('detailBar.syncToViewTitle', { view: externalView.viewName })}
                          aria-label={t('detailBar.syncLayoutAria', { name: item.name })}
                          data-testid={`page-layout-sync-${item.id}`}
                          disabled={syncingToView}
                          onMouseDown={(event) => event.preventDefault()}
                          onClick={(event) => {
                            event.preventDefault()
                            event.stopPropagation()
                            void syncLayoutToView(item, item.propViewId, item.contentViewId)
                          }}
                        >
                          <ArrowUpOnSquareIcon aria-hidden className="size-[14px]" />
                        </button>
                      ) : null}
                      <button
                        type="button"
                        className="tasks-viewdd-act"
                        title={t('detailBar.copyView')}
                        onMouseDown={(event) => event.preventDefault()}
                        onClick={(event) => {
                          event.preventDefault()
                          event.stopPropagation()
                          if (isViewTemplate) {
                            void copyRecordLayout(path, record.id, item, fallback)
                            return
                          }
                          copyViewCatalog(path, record, 'layouts', item.id)
                        }}
                      >
                        <Square2StackIcon aria-hidden className="size-[14px]" />
                      </button>
                      {isViewTemplate ? null : (
                        <button
                          type="button"
                          className="tasks-viewdd-act"
                          title={t('detailBar.rename')}
                          aria-label={t('detailBar.renameTargetAria', { name: item.name })}
                          onMouseDown={(event) => event.preventDefault()}
                          onClick={(event) => {
                            event.preventDefault()
                            event.stopPropagation()
                            setRenamingView(item.id)
                            setRenameDraft(item.name)
                          }}
                        >
                          <PencilSquareIcon aria-hidden className="size-[14px]" />
                        </button>
                      )}
                      {item.builtin || isViewTemplate ? null : (
                        <button
                          type="button"
                          className="tasks-viewdd-act is-danger"
                          title={t('handle.delete')}
                          aria-label={t('detailBar.deleteTargetAria', { name: item.name })}
                          data-testid={`page-layout-delete-${item.id}`}
                          onMouseDown={(event) => event.preventDefault()}
                          onClick={(event) => {
                            event.preventDefault()
                            event.stopPropagation()
                            deleteViewCatalog(path, record, 'layouts', item.id)
                          }}
                        >
                          <TrashGlyph aria-hidden className="size-[14px]" />
                        </button>
                      )}
                    </span>
                  </div>
                )
              })}
            </div>
            {syncMessage ? (
              <div
                role="status"
                data-testid="page-layout-sync-status"
                style={{
                  padding: '4px 10px',
                  fontSize: 11,
                  color: 'var(--text-muted, #9aa0a6)',
                }}
              >
                {syncMessage}
              </div>
            ) : null}
            <div className="tasks-viewdd-foot">
              {externalView?.canEdit ? (
                <button
                  type="button"
                  role="menuitem"
                  className="tasks-viewdd-saveas fsdb-tool-row font-medium"
                  data-testid="page-layout-sync-to-view"
                  disabled={syncingToView}
                  onClick={() => {
                    void syncLayoutToView(activeLayout, propViewId, contentId)
                  }}
                >
                  <ArrowUpOnSquareIcon aria-hidden className="size-[14px]" />
                  {syncingToView ? t('detailBar.syncing') : t('detailBar.syncToViewTitle', { view: externalView.viewName })}
                </button>
              ) : null}
              <button
                type="button"
                role="menuitem"
                className="tasks-viewdd-saveas fsdb-tool-row font-medium"
                data-testid="page-layout-create"
                disabled={creatingLayout}
                onClick={() => {
                  if (creatingLayout) return
                  setCreatingLayout(true)
                  void Promise.resolve(createViewCatalog(path, record, 'layouts'))
                    .then(() => {
                      if (externalView && inheritExternalView) {
                        clearDetailSessionOverride(externalView.viewId, path, record.id)
                        return setRecordInheritExternalView(path, record.id, false)
                      }
                      return undefined
                    })
                    .catch((error) => {
                      console.warn('[record-detail-bar] create layout failed', path, error)
                    })
                    .finally(() => {
                      setCreatingLayout(false)
                      onClose()
                    })
                }}
              >
                <PlusIcon aria-hidden className="size-[14px]" />
                {creatingLayout ? t('detailBar.creating') : t('detailBar.addView')}
              </button>
            </div>
          </div>
        </HeadlessDismiss>
      ) : null}
    </div>
  )
}
