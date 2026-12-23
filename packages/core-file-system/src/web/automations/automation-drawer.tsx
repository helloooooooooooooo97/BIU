import { useCallback, useEffect, useState } from 'react'
import { createPortal } from 'react-dom'
import { ArrowLeftIcon, BoltIcon, PlusIcon, XMarkIcon } from '@heroicons/react/16/solid'
import { OVERLAY_Z, overlayPortalRoot, overlayZ } from '@biu/biu-ui/overlay-portal'
import { useT } from '@biu/public-i18n/react'
import type { AutomationRuleView } from '@biu/type-file-system'
import type { FilterGroup } from '../../query-logic.ts'
import { FS_NAMESPACE } from '../locales/index.ts'
import type { QueryField } from '../query-menus.tsx'
import type { SavedView } from '../saved-view.ts'
import {
  createAutomation,
  deleteAutomation,
  fetchAutomations,
  rotateAutomationWebhook,
  testAutomation,
  updateAutomation,
  type SaveAutomationPayload,
} from './api.ts'
import { RuleEditor } from './rule-editor.tsx'
import { RunHistory } from './run-history.tsx'
import './automation-drawer.css'

type DrawerView =
  | { kind: 'list' }
  | { kind: 'edit'; rule: AutomationRuleView | null }
  | { kind: 'runs'; rule: AutomationRuleView }

function ruleStatusTone(rule: AutomationRuleView): 'is-ok' | 'is-warn' | 'is-err' | '' {
  if (rule.status === 'paused_circuit_broken' || rule.lastRunStatus === 'failed' || rule.lastRunStatus === 'dead_letter') {
    return 'is-err'
  }
  if (rule.status === 'paused_view_missing' || rule.status === 'paused_auth_revoked') {
    return 'is-warn'
  }
  if (rule.status === 'enabled') return 'is-ok'
  return ''
}

export function AutomationDrawer({
  open,
  collectionPath,
  activeView,
  currentViewFilterTree,
  filterFields,
  filterValueOptions,
  localData,
  onClose,
  onRulesChanged,
}: {
  open: boolean
  collectionPath: string
  activeView?: SavedView
  currentViewFilterTree: FilterGroup
  filterFields: QueryField[]
  filterValueOptions: (field: QueryField) => Array<{ value: string; label: string }>
  localData: boolean
  onClose: () => void
  onRulesChanged?: (rules: AutomationRuleView[]) => void
}) {
  const t = useT(FS_NAMESPACE)
  const [view, setView] = useState<DrawerView>({ kind: 'list' })
  const [rules, setRules] = useState<AutomationRuleView[]>([])
  const [canCreateWorkspaceRule, setCanCreateWorkspaceRule] = useState(false)
  const [loading, setLoading] = useState(false)
  const [error, setError] = useState('')
  const [listFilter, setListFilter] = useState<'all' | 'view'>('all')

  const reload = useCallback(async () => {
    setLoading(true)
    setError('')
    try {
      const data = await fetchAutomations(collectionPath)
      setRules(data.automations)
      setCanCreateWorkspaceRule(data.canCreateWorkspaceRule)
      onRulesChanged?.(data.automations)
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err))
    } finally {
      setLoading(false)
    }
  }, [collectionPath, onRulesChanged])

  useEffect(() => {
    if (!open) return
    setView({ kind: 'list' })
    void reload()
  }, [open, reload])

  useEffect(() => {
    if (!open) return
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') onClose()
    }
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
  }, [open, onClose])

  if (!open) return null

  const portalRoot = typeof document !== 'undefined' ? overlayPortalRoot() : null
  if (!portalRoot) return null

  const viewBoundRules = activeView
    ? rules.filter((r) => r.conditionMode === 'view_ref' && r.scopeViewId === activeView.id)
    : []
  const displayedRules = listFilter === 'view' ? viewBoundRules : rules
  const selectedRuleId = view.kind === 'edit' || view.kind === 'runs' ? view.rule?.id ?? null : null

  const handleToggleRule = async (rule: AutomationRuleView) => {
    const nextStatus = rule.status === 'enabled' ? 'disabled' : 'enabled'
    try {
      const updated = await updateAutomation(rule.id, { status: nextStatus }, collectionPath)
      setRules((prev) => {
        const next = prev.map((r) => (r.id === updated.id ? updated : r))
        onRulesChanged?.(next)
        return next
      })
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err))
    }
  }

  const handleSaveRule = async (payload: SaveAutomationPayload, existingId?: string) => {
    const saved = existingId
      ? await updateAutomation(existingId, payload, collectionPath)
      : await createAutomation(payload)
    await reload()
    setView({ kind: 'edit', rule: saved })
    return saved
  }

  const handleDeleteRule = async (id: string) => {
    await deleteAutomation(id, collectionPath)
    await reload()
    setView({ kind: 'list' })
  }

  const navigatePath = (targetPath: string) => {
    if (typeof window === 'undefined') return
    window.history.pushState(null, '', targetPath)
    window.dispatchEvent(new PopStateEvent('popstate'))
    onClose()
  }

  return createPortal(
    <div
      className="fsdb-auto-backdrop"
      style={{ zIndex: overlayZ(OVERLAY_Z.modal) }}
      data-testid="fsdb-automation-drawer-backdrop"
      onMouseDown={(e) => {
        if (e.target === e.currentTarget) onClose()
      }}
    >
      <div
        className="fsdb-auto-drawer"
        role="dialog"
        aria-modal="true"
        aria-label={t('automation.drawer.title')}
        data-testid="fsdb-automation-drawer"
      >
        <aside className="fsdb-auto-sidebar">
          <div className="fsdb-auto-sidebar-head">
            <BoltIcon aria-hidden className="fsdb-auto-head-icon size-4" />
            <span className="fsdb-auto-sidebar-title">{t('automation.drawer.title')}</span>
            <span className="fsdb-auto-head-path" title={collectionPath}>{collectionPath}</span>
          </div>

          <div className="fsdb-auto-tabs">
            <button
              type="button"
              className={`fsdb-auto-pill${listFilter === 'all' ? ' is-active' : ''}`}
              onClick={() => setListFilter('all')}
            >
              {t('automation.drawer.filterAll', { count: rules.length })}
            </button>
            {activeView ? (
              <button
                type="button"
                className={`fsdb-auto-pill${listFilter === 'view' ? ' is-active' : ''}`}
                onClick={() => setListFilter('view')}
              >
                {t('automation.drawer.filterView', { count: viewBoundRules.length })}
              </button>
            ) : null}
          </div>

          <div className="fsdb-auto-rule-list">
            {loading && rules.length === 0 ? (
              <div className="fsdb-auto-sidebar-empty">{t('automation.drawer.loading')}</div>
            ) : displayedRules.length === 0 ? (
              <div className="fsdb-auto-sidebar-empty">{t('automation.drawer.empty')}</div>
            ) : (
              displayedRules.map((rule) => {
                const actionSummary = rule.actions
                  .map((a) => t(`automation.action.${a.type}`))
                  .join(' + ')
                const isActive = selectedRuleId === rule.id
                return (
                  <div
                    key={rule.id}
                    className={`fsdb-auto-card is-clickable${isActive ? ' is-active' : ''}`}
                    data-testid={`fsdb-auto-card-${rule.id}`}
                    onClick={() => setView({ kind: 'edit', rule })}
                  >
                    <div className="fsdb-auto-card-top">
                      <div className="fsdb-auto-card-title">
                        <span className="fsdb-auto-card-name">{rule.name}</span>
                      </div>
                      {rule.canManage ? (
                        <button
                          type="button"
                          role="switch"
                          aria-checked={rule.status === 'enabled'}
                          className={`fsdb-auto-switch${rule.status === 'enabled' ? ' is-on' : ''}`}
                          data-testid={`fsdb-auto-toggle-${rule.id}`}
                          onClick={(e) => {
                            e.stopPropagation()
                            void handleToggleRule(rule)
                          }}
                        />
                      ) : null}
                    </div>
                    <div className="fsdb-auto-card-summary">
                      {t(`automation.trigger.${rule.triggerType}`)} → {actionSummary}
                    </div>
                    <div className="fsdb-auto-card-foot">
                      <button
                        type="button"
                        className={`fsdb-auto-badge ${ruleStatusTone(rule)}`}
                        style={{ border: 'none', cursor: 'pointer' }}
                        onClick={(e) => {
                          e.stopPropagation()
                          setView({ kind: 'runs', rule })
                        }}
                      >
                        {t(`automation.status.${rule.status}`)}
                      </button>
                      <span>{t(`automation.scope.${rule.scope}`)}</span>
                    </div>
                  </div>
                )
              })
            )}
          </div>

          <div className="fsdb-auto-sidebar-foot">
            <button
              type="button"
              className="fsdb-auto-btn fsdb-auto-sidebar-new"
              data-testid="fsdb-auto-new-rule-btn"
              onClick={() => setView({ kind: 'edit', rule: null })}
            >
              <PlusIcon aria-hidden className="size-3.5" />
              <span>{t('automation.drawer.newRule')}</span>
            </button>
          </div>
        </aside>

        <section className="fsdb-auto-main">
          <div className="fsdb-auto-head">
            <div className="fsdb-auto-head-left">
              {view.kind !== 'list' ? (
                <button
                  type="button"
                  className="fsdb-auto-btn is-icon"
                  aria-label={t('automation.drawer.back')}
                  title={t('automation.drawer.back')}
                  onClick={() => setView(view.kind === 'runs' ? { kind: 'edit', rule: view.rule } : { kind: 'list' })}
                  data-testid="fsdb-auto-back-btn"
                >
                  <ArrowLeftIcon aria-hidden className="size-3.5" />
                </button>
              ) : null}
              <span className="fsdb-auto-head-title">
                {view.kind === 'list'
                  ? t('automation.drawer.title')
                  : view.kind === 'runs'
                    ? `${view.rule.name} · ${t('automation.runs.title')}`
                    : view.rule?.name || t('automation.drawer.newRule')}
              </span>
            </div>
            <div className="fsdb-auto-head-actions">
              {view.kind === 'edit' && view.rule ? (
                <button
                  type="button"
                  className="fsdb-auto-btn"
                  data-testid="fsdb-auto-open-runs-btn"
                  onClick={() => setView({ kind: 'runs', rule: view.rule! })}
                >
                  {t('automation.runs.title')}
                </button>
              ) : null}
              <button
                type="button"
                className="fsdb-auto-btn is-icon"
                aria-label={t('automation.drawer.close')}
                data-testid="fsdb-auto-close-btn"
                onClick={onClose}
              >
                <XMarkIcon aria-hidden className="size-4" />
              </button>
            </div>
          </div>

          <div className="fsdb-auto-body">
            {error ? <div className="fsdb-auto-banner is-err">{error}</div> : null}

            {view.kind === 'list' ? (
              <div className="fsdb-auto-empty" data-testid="fsdb-auto-empty">
                <span className="fsdb-auto-empty-icon" aria-hidden>
                  <BoltIcon className="size-5" />
                </span>
                <strong className="fsdb-auto-empty-title">{t('automation.drawer.empty')}</strong>
                <span className="fsdb-auto-empty-hint">{t('automation.drawer.emptyHint')}</span>
                <button
                  type="button"
                  className="fsdb-auto-btn is-primary fsdb-auto-empty-cta"
                  onClick={() => setView({ kind: 'edit', rule: null })}
                >
                  <PlusIcon aria-hidden className="size-3.5" />
                  <span>{t('automation.drawer.newRule')}</span>
                </button>
              </div>
            ) : null}

            {view.kind === 'edit' ? (
              <RuleEditor
                collectionPath={collectionPath}
                initialRule={view.rule}
                activeView={activeView}
                currentViewFilterTree={currentViewFilterTree}
                filterFields={filterFields}
                filterValueOptions={filterValueOptions}
                canCreateWorkspaceRule={canCreateWorkspaceRule}
                localData={localData}
                onSave={handleSaveRule}
                onDelete={view.rule?.canManage ? handleDeleteRule : undefined}
                onTest={view.rule?.canManage ? testAutomation : undefined}
                onRotateWebhook={view.rule?.canManage ? rotateAutomationWebhook : undefined}
              />
            ) : null}

            {view.kind === 'runs' ? (
              <RunHistory rule={view.rule} onNavigatePath={navigatePath} />
            ) : null}
          </div>
        </section>
      </div>
    </div>,
    portalRoot,
  )
}
