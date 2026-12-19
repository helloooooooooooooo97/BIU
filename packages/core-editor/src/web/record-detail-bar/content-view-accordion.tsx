import { useState } from 'react'
import type { FsDetailBarProps } from '@biu/type-file-system/ui'
import {
  CheckIcon,
  ChevronRightIcon,
  EyeSlashIcon,
  PlusIcon,
  SparklesIcon,
  Square2StackIcon,
} from '@heroicons/react/24/outline'
import { TrashGlyph } from '@biu/web-session-view/trash-glyph'
import { SandboxKindIcon } from '@biu/web-sandbox/kind-icon'
import { HIDDEN_CONTENT_VIEW_ID } from '@biu/type-file-system/record-views'
import { useT } from '@biu/public-i18n/react'
import { copyViewCatalog, createViewCatalog, deleteViewCatalog } from '@biu/core-file-system/view-catalog'
import {
  askAgentEditExternalDetailSandbox,
  createExternalDetailSlotSandbox,
  deleteExternalDetailSlotSandbox,
} from '@biu/core-file-system/view-detail-template'
import { EDITOR_I18N_NS } from '../locales/index.ts'
import {
  ExternalViewBadge,
  type DetailContentModeItem,
  type EffectiveDetailViews,
} from './detail-bar-shared.tsx'

export interface ContentViewAccordionProps {
  path: string
  record: FsDetailBarProps['record']
  fallback: string
  activeLayoutId: string
  contentId: string
  activeContentLabel: string
  builtinModes: DetailContentModeItem[]
  listedContentViews: EffectiveDetailViews['contentViews']
  externalView: EffectiveDetailViews['externalView']
  editingExternalLayout: boolean
  canEditExternalView: boolean
  readOnly: boolean
  isOpen: boolean
  onToggleOpen: () => void
  onCloseAcc: () => void
  onCloseSettings: () => void
  onSelectContentView: (next: string) => void
}

export function ContentViewAccordion({
  path,
  record,
  fallback,
  activeLayoutId,
  contentId,
  activeContentLabel,
  builtinModes,
  listedContentViews,
  externalView,
  editingExternalLayout,
  canEditExternalView,
  readOnly,
  isOpen,
  onToggleOpen,
  onCloseAcc,
  onCloseSettings,
  onSelectContentView,
}: ContentViewAccordionProps) {
  const t = useT(EDITOR_I18N_NS)
  const [creatingView, setCreatingView] = useState(false)
  const readOnlyTip =
    readOnly && externalView
      ? externalView.locked
        ? t('detailBar.externalLockedTip', { view: externalView.viewName })
        : t('detailBar.externalReadOnlyTip', { view: externalView.viewName })
      : undefined

  return (
    <div className="fsdb-group-acc-row" data-testid="fsdb-detail-content-acc">
      <button
        type="button"
        className={`fsdb-group-acc-btn${isOpen ? ' is-open' : ''}`}
        aria-expanded={isOpen}
        onClick={onToggleOpen}
      >
        <span className="fsdb-group-panel-label">{t('detailBar.contentView')}</span>
        <span className="fsdb-group-acc-val">
          <span className="fsdb-group-acc-val-text">{activeContentLabel}</span>
          <ChevronRightIcon
            aria-hidden
            className={`size-3.5 fsdb-col-menu-chev sidebar-chevron${isOpen ? ' is-open' : ''}`}
          />
        </span>
      </button>
      <div className={`fsdb-inline-fold${isOpen ? ' is-open' : ''}`} aria-hidden={!isOpen}>
        <div className="fsdb-inline-fold-inner">
          <div className="fsdb-inline-sub" role="menu">
            {builtinModes.map((item) => {
              const Icon = item.Icon ?? EyeSlashIcon
              const active = item.id === contentId
              return (
                <div key={item.id} className={`tasks-viewdd-item${active ? ' is-active' : ''}`}>
                  <button
                    type="button"
                    role="menuitemradio"
                    aria-checked={active}
                    className="tasks-viewdd-item-main fsdb-tool-row"
                    data-testid={item.id === HIDDEN_CONTENT_VIEW_ID ? 'page-view-hidden' : undefined}
                    disabled={readOnly}
                    title={readOnlyTip}
                    onClick={() => {
                      if (readOnly) return
                      onSelectContentView(item.id)
                      onCloseAcc()
                    }}
                  >
                    <Icon aria-hidden className="tasks-viewdd-item-ico" />
                    <span className="tasks-viewdd-item-name">{item.label}</span>
                    {active ? <CheckIcon aria-hidden className="size-3.5 fsdb-col-menu-check ml-auto" /> : null}
                  </button>
                </div>
              )
            })}
            {listedContentViews.map((item) => {
              const active = item.id === contentId
              const isViewTemplate = item.source === 'view'
              const canMutateExternalItem = Boolean(isViewTemplate && editingExternalLayout && canEditExternalView && externalView)
              return (
                <div key={item.id} className={`tasks-viewdd-item${active ? ' is-active' : ''}`}>
                  <button
                    type="button"
                    role="menuitemradio"
                    aria-checked={active}
                    className="tasks-viewdd-item-main fsdb-tool-row"
                    data-testid={`page-view-${item.id}`}
                    disabled={readOnly}
                    title={readOnlyTip}
                    onClick={() => {
                      if (readOnly) return
                      onSelectContentView(item.id)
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
                  {canMutateExternalItem && externalView ? (
                    <span className="tasks-viewdd-item-actions">
                      <button
                        type="button"
                        className="tasks-viewdd-act"
                        title={t('detailBar.askAgentEditSandbox')}
                        aria-label={t('detailBar.askAgentEditSandbox')}
                        data-testid={`page-view-ask-agent-${item.id}`}
                        onMouseDown={(event) => event.preventDefault()}
                        onClick={(event) => {
                          event.preventDefault()
                          event.stopPropagation()
                          askAgentEditExternalDetailSandbox(externalView, 'content', item)
                          onCloseSettings()
                        }}
                      >
                        <SparklesIcon aria-hidden className="size-[14px]" />
                      </button>
                      <button
                        type="button"
                        className="tasks-viewdd-act is-danger"
                        title={t('handle.delete')}
                        aria-label={t('detailBar.deleteTargetAria', { name: item.name })}
                        data-testid={`page-view-delete-${item.id}`}
                        onMouseDown={(event) => event.preventDefault()}
                        onClick={(event) => {
                          event.preventDefault()
                          event.stopPropagation()
                          deleteExternalDetailSlotSandbox(externalView, 'content', item.id, fallback)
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
                          copyViewCatalog(path, record, 'views', item.id)
                        }}
                      >
                        <Square2StackIcon aria-hidden className="size-[14px]" />
                      </button>
                      <button
                        type="button"
                        className="tasks-viewdd-act is-danger"
                        title={t('handle.delete')}
                        aria-label={t('detailBar.deleteTargetAria', { name: item.name })}
                        data-testid={`page-view-delete-${item.id}`}
                        onMouseDown={(event) => event.preventDefault()}
                        onClick={(event) => {
                          event.preventDefault()
                          event.stopPropagation()
                          deleteViewCatalog(path, record, 'views', item.id)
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
                data-testid="page-view-create"
                disabled={creatingView}
                onClick={() => {
                  if (creatingView || readOnly) return
                  setCreatingView(true)
                  const task =
                    editingExternalLayout && canEditExternalView && externalView
                      ? createExternalDetailSlotSandbox({
                          externalView,
                          layoutId: activeLayoutId,
                          kind: 'content',
                          fallbackContent: fallback,
                        })
                      : Promise.resolve(createViewCatalog(path, record, 'views'))
                  void task
                    .catch((error) => {
                      console.warn('[record-detail-bar] create content view failed', path, error)
                    })
                    .finally(() => {
                      setCreatingView(false)
                      onCloseSettings()
                    })
                }}
              >
                <PlusIcon aria-hidden className="size-[14px]" />
                {creatingView ? t('detailBar.creating') : t('detailBar.createContentView')}
              </button>
            )}
          </div>
        </div>
      </div>
    </div>
  )
}
