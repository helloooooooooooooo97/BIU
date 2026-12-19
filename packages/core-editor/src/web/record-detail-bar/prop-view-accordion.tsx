import { useState } from 'react'
import type { FsDetailBarProps } from '@biu/type-file-system/ui'
import {
  CheckIcon,
  ChevronRightIcon,
  CodeBracketIcon,
  EyeSlashIcon,
  PencilSquareIcon,
  PlusIcon,
  SparklesIcon,
  Square2StackIcon,
  TableCellsIcon,
} from '@heroicons/react/24/outline'
import { TrashGlyph } from '@biu/web-session-view/trash-glyph'
import { SandboxKindIcon } from '@biu/web-sandbox/kind-icon'
import {
  DEFAULT_RECORD_PROP_VIEW_ID,
  HIDDEN_CONTENT_VIEW_ID,
  SOURCE_RECORD_PROP_VIEW_ID,
} from '@biu/type-file-system/record-views'
import { useT } from '@biu/public-i18n/react'
import { copyViewCatalog, createViewCatalog, deleteViewCatalog, renameViewCatalog } from '@biu/core-file-system/view-catalog'
import {
  askAgentEditExternalDetailSandbox,
  createExternalDetailSlotSandbox,
  deleteExternalDetailSlotSandbox,
  renameExternalDetailSlotSandbox,
} from '@biu/core-file-system/view-detail-template'
import { EDITOR_I18N_NS } from '../locales/index.ts'
import { ExternalViewBadge, type EffectiveDetailViews } from './detail-bar-shared.tsx'

export interface PropViewAccordionProps {
  path: string
  record: FsDetailBarProps['record']
  fallback: string
  activeLayoutId: string
  propViewId: string
  activePropLabel: string
  listedPropViews: EffectiveDetailViews['propViews']
  externalView: EffectiveDetailViews['externalView']
  editingExternalLayout: boolean
  canEditExternalView: boolean
  readOnly: boolean
  isOpen: boolean
  onToggleOpen: () => void
  onCloseAcc: () => void
  onCloseSettings: () => void
  onSelectPropView: (next: string) => void | Promise<void>
}

export function PropViewAccordion({
  path,
  record,
  fallback,
  activeLayoutId,
  propViewId,
  activePropLabel,
  listedPropViews,
  externalView,
  editingExternalLayout,
  canEditExternalView,
  readOnly,
  isOpen,
  onToggleOpen,
  onCloseAcc,
  onCloseSettings,
  onSelectPropView,
}: PropViewAccordionProps) {
  const t = useT(EDITOR_I18N_NS)
  const [creatingPropView, setCreatingPropView] = useState(false)
  const [renamingPropView, setRenamingPropView] = useState('')
  const [renamePropDraft, setRenamePropDraft] = useState('')

  const readOnlyTip =
    readOnly && externalView
      ? externalView.locked
        ? t('detailBar.externalLockedTip', { view: externalView.viewName })
        : t('detailBar.externalReadOnlyTip', { view: externalView.viewName })
      : undefined

  async function renamePropView(viewId: string, name: string, isViewTemplate: boolean) {
    const nextName = name.trim()
    if (!nextName) return
    if (isViewTemplate) {
      if (externalView && canEditExternalView) {
        renameExternalDetailSlotSandbox(externalView, 'prop', viewId, nextName)
      }
      return
    }
    await Promise.resolve(renameViewCatalog(path, record, 'propViews', viewId, nextName))
  }

  return (
    <div className="fsdb-group-acc-row" data-testid="fsdb-detail-prop-acc">
      <button
        type="button"
        className={`fsdb-group-acc-btn${isOpen ? ' is-open' : ''}`}
        aria-expanded={isOpen}
        onClick={onToggleOpen}
      >
        <span className="fsdb-group-panel-label">{t('detailBar.propView')}</span>
        <span className="fsdb-group-acc-val">
          <span className="fsdb-group-acc-val-text">{activePropLabel}</span>
          <ChevronRightIcon
            aria-hidden
            className={`size-3.5 fsdb-col-menu-chev sidebar-chevron${isOpen ? ' is-open' : ''}`}
          />
        </span>
      </button>
      <div className={`fsdb-inline-fold${isOpen ? ' is-open' : ''}`} aria-hidden={!isOpen}>
        <div className="fsdb-inline-fold-inner">
          <div className="fsdb-inline-sub" role="menu">
            <div className={`tasks-viewdd-item${propViewId === DEFAULT_RECORD_PROP_VIEW_ID ? ' is-active' : ''}`}>
              <button
                type="button"
                role="menuitemradio"
                aria-checked={propViewId === DEFAULT_RECORD_PROP_VIEW_ID}
                className="tasks-viewdd-item-main fsdb-tool-row"
                data-testid="page-prop-view-table"
                disabled={readOnly}
                title={readOnlyTip}
                onClick={() => {
                  if (readOnly) return
                  void onSelectPropView(DEFAULT_RECORD_PROP_VIEW_ID)
                  onCloseAcc()
                }}
              >
                <TableCellsIcon aria-hidden className="tasks-viewdd-item-ico" />
                <span className="tasks-viewdd-item-name">{t('view.table')}</span>
                {propViewId === DEFAULT_RECORD_PROP_VIEW_ID ? (
                  <CheckIcon aria-hidden className="size-3.5 fsdb-col-menu-check ml-auto" />
                ) : null}
              </button>
            </div>
            <div className={`tasks-viewdd-item${propViewId === SOURCE_RECORD_PROP_VIEW_ID ? ' is-active' : ''}`}>
              <button
                type="button"
                role="menuitemradio"
                aria-checked={propViewId === SOURCE_RECORD_PROP_VIEW_ID}
                className="tasks-viewdd-item-main fsdb-tool-row"
                data-testid="page-prop-view-source"
                disabled={readOnly}
                title={readOnlyTip}
                onClick={() => {
                  if (readOnly) return
                  void onSelectPropView(SOURCE_RECORD_PROP_VIEW_ID)
                  onCloseAcc()
                }}
              >
                <CodeBracketIcon aria-hidden className="tasks-viewdd-item-ico" />
                <span className="tasks-viewdd-item-name">{t('view.source')}</span>
                {propViewId === SOURCE_RECORD_PROP_VIEW_ID ? (
                  <CheckIcon aria-hidden className="size-3.5 fsdb-col-menu-check ml-auto" />
                ) : null}
              </button>
            </div>
            <div className={`tasks-viewdd-item${propViewId === HIDDEN_CONTENT_VIEW_ID ? ' is-active' : ''}`}>
              <button
                type="button"
                role="menuitemradio"
                aria-checked={propViewId === HIDDEN_CONTENT_VIEW_ID}
                className="tasks-viewdd-item-main fsdb-tool-row"
                data-testid="page-prop-view-hidden"
                disabled={readOnly}
                title={readOnlyTip}
                onClick={() => {
                  if (readOnly) return
                  void onSelectPropView(HIDDEN_CONTENT_VIEW_ID)
                  onCloseAcc()
                }}
              >
                <EyeSlashIcon aria-hidden className="tasks-viewdd-item-ico" />
                <span className="tasks-viewdd-item-name">{t('view.hidden')}</span>
                {propViewId === HIDDEN_CONTENT_VIEW_ID ? (
                  <CheckIcon aria-hidden className="size-3.5 fsdb-col-menu-check ml-auto" />
                ) : null}
              </button>
            </div>
            {listedPropViews.map((item) => {
              const active = item.id === propViewId
              const isViewTemplate = item.source === 'view'
              const canMutateExternalItem = Boolean(isViewTemplate && editingExternalLayout && canEditExternalView && externalView)
              const canRenameItem = !isViewTemplate || canMutateExternalItem
              return (
                <div key={item.id} className={`tasks-viewdd-item${active ? ' is-active' : ''}`}>
                  {renamingPropView === item.id && canRenameItem ? (
                    <div className="tasks-viewdd-item-main fsdb-tool-row">
                      <SandboxKindIcon className="tasks-viewdd-item-ico" />
                      <input
                        className="tasks-viewdd-item-name"
                        aria-label={t('detailBar.propViewNameAria', { name: item.name })}
                        value={renamePropDraft}
                        autoFocus
                        onChange={(event) => setRenamePropDraft(event.target.value)}
                        onKeyDown={(event) => {
                          if (event.key === 'Enter') {
                            event.preventDefault()
                            void renamePropView(item.id, renamePropDraft, isViewTemplate).catch((error) => {
                              console.warn('[record-detail-bar] rename prop view failed', item.id, error)
                            })
                            setRenamingPropView('')
                          }
                          if (event.key === 'Escape') setRenamingPropView('')
                        }}
                        onBlur={() => {
                          void renamePropView(item.id, renamePropDraft, isViewTemplate).catch((error) => {
                            console.warn('[record-detail-bar] rename prop view failed', item.id, error)
                          })
                          setRenamingPropView('')
                        }}
                      />
                    </div>
                  ) : (
                    <button
                      type="button"
                      role="menuitemradio"
                      aria-checked={active}
                      className="tasks-viewdd-item-main fsdb-tool-row"
                      data-testid={`page-prop-view-${item.id}`}
                      disabled={readOnly}
                      title={readOnlyTip}
                      onClick={() => {
                        if (readOnly) return
                        void onSelectPropView(item.id)
                        onCloseAcc()
                      }}
                    >
                      <SandboxKindIcon className="tasks-viewdd-item-ico" />
                      <span className="tasks-viewdd-item-name">{item.name}</span>
                      {isViewTemplate && externalView ? (
                        <ExternalViewBadge
                          title={t('detailBar.fromExternalTitle', { view: externalView.viewName })}
                          label={t('detailBar.fromExternalBadge', { view: externalView.viewName })}
                          maxWidth={96}
                        />
                      ) : null}
                      {active ? <CheckIcon aria-hidden className="size-3.5 fsdb-col-menu-check ml-auto" /> : null}
                    </button>
                  )}
                  {canMutateExternalItem && externalView ? (
                    <span className="tasks-viewdd-item-actions">
                      <button
                        type="button"
                        className="tasks-viewdd-act"
                        title={t('detailBar.askAgentEditSandbox')}
                        aria-label={t('detailBar.askAgentEditSandbox')}
                        data-testid={`page-prop-view-ask-agent-${item.id}`}
                        onMouseDown={(event) => event.preventDefault()}
                        onClick={(event) => {
                          event.preventDefault()
                          event.stopPropagation()
                          askAgentEditExternalDetailSandbox(externalView, 'prop', item)
                          onCloseSettings()
                        }}
                      >
                        <SparklesIcon aria-hidden className="size-[14px]" />
                      </button>
                      <button
                        type="button"
                        className="tasks-viewdd-act"
                        title={t('detailBar.rename')}
                        aria-label={t('detailBar.renameTargetAria', { name: item.name })}
                        onMouseDown={(event) => event.preventDefault()}
                        onClick={(event) => {
                          event.preventDefault()
                          event.stopPropagation()
                          setRenamingPropView(item.id)
                          setRenamePropDraft(item.name)
                        }}
                      >
                        <PencilSquareIcon aria-hidden className="size-[14px]" />
                      </button>
                      <button
                        type="button"
                        className="tasks-viewdd-act is-danger"
                        title={t('handle.delete')}
                        aria-label={t('detailBar.deleteTargetAria', { name: item.name })}
                        data-testid={`page-prop-view-delete-${item.id}`}
                        onMouseDown={(event) => event.preventDefault()}
                        onClick={(event) => {
                          event.preventDefault()
                          event.stopPropagation()
                          deleteExternalDetailSlotSandbox(externalView, 'prop', item.id, fallback)
                        }}
                      >
                        <TrashGlyph aria-hidden className="size-[14px]" />
                      </button>
                    </span>
                  ) : isViewTemplate ? null : (
                    <span className="tasks-viewdd-item-actions">
                      <button
                        type="button"
                        className="tasks-viewdd-act"
                        title={t('detailBar.copyView')}
                        onMouseDown={(event) => event.preventDefault()}
                        onClick={(event) => {
                          event.preventDefault()
                          event.stopPropagation()
                          copyViewCatalog(path, record, 'propViews', item.id)
                        }}
                      >
                        <Square2StackIcon aria-hidden className="size-[14px]" />
                      </button>
                      <button
                        type="button"
                        className="tasks-viewdd-act"
                        title={t('detailBar.rename')}
                        aria-label={t('detailBar.renameTargetAria', { name: item.name })}
                        onMouseDown={(event) => event.preventDefault()}
                        onClick={(event) => {
                          event.preventDefault()
                          event.stopPropagation()
                          setRenamingPropView(item.id)
                          setRenamePropDraft(item.name)
                        }}
                      >
                        <PencilSquareIcon aria-hidden className="size-[14px]" />
                      </button>
                      <button
                        type="button"
                        className="tasks-viewdd-act is-danger"
                        title={t('handle.delete')}
                        aria-label={t('detailBar.deleteTargetAria', { name: item.name })}
                        data-testid={`page-prop-view-delete-${item.id}`}
                        onMouseDown={(event) => event.preventDefault()}
                        onClick={(event) => {
                          event.preventDefault()
                          event.stopPropagation()
                          deleteViewCatalog(path, record, 'propViews', item.id)
                        }}
                      >
                        <TrashGlyph aria-hidden className="size-[14px]" />
                      </button>
                    </span>
                  )}
                </div>
              )
            })}
            {readOnly ? null : (
              <button
                type="button"
                role="menuitem"
                className="fsdb-vset-mode-add"
                data-testid="page-prop-view-create"
                disabled={creatingPropView}
                onClick={() => {
                  if (creatingPropView || readOnly) return
                  setCreatingPropView(true)
                  const task =
                    editingExternalLayout && canEditExternalView && externalView
                      ? createExternalDetailSlotSandbox({
                          externalView,
                          layoutId: activeLayoutId,
                          kind: 'prop',
                          fallbackContent: fallback,
                        })
                      : Promise.resolve(createViewCatalog(path, record, 'propViews'))
                  void task
                    .catch((error) => {
                      console.warn('[record-detail-bar] create prop view failed', path, error)
                    })
                    .finally(() => {
                      setCreatingPropView(false)
                      onCloseSettings()
                    })
                }}
              >
                <PlusIcon aria-hidden className="size-[14px]" />
                {creatingPropView ? t('detailBar.creating') : t('detailBar.createPropView')}
              </button>
            )}
          </div>
        </div>
      </div>
    </div>
  )
}
