import { useEffect, useMemo, useState } from 'react'
import { ArrowDownIcon, ArrowUpIcon, PlusIcon, XMarkIcon } from '@heroicons/react/16/solid'
import { RecordIconView } from '@biu/biu-ui/record-icon'
import { useT } from '@biu/public-i18n/react'
import { resolveSessionMascot, SidebarMascot } from '@biu/public-mascot'
import {
  AUTOMATION_ACTION_TYPES,
  AUTOMATION_TRIGGER_TYPES,
  MAX_AUTOMATION_ACTIONS,
  type AutomationAction,
  type AutomationActionType,
  type AutomationConditionMode,
  type AutomationRuleView,
  type AutomationRunView,
  type AutomationScope,
  type AutomationTrigger,
  type AutomationTriggerType,
  type FieldTransitionOp,
} from '@biu/type-file-system'
import { emptyFilterGroup, normalizeFilterGroup, type FilterGroup } from '../../query-logic.ts'
import { FS_NAMESPACE } from '../locales/index.ts'
import { FilterQueryMenu, type QueryField } from '../query-menus.tsx'
import type { SavedView } from '../saved-view.ts'
import {
  fetchAgentOptions,
  fetchAgentTemplateOptions,
  type AgentOptionItem,
  type AgentTemplateOption,
  type SaveAutomationPayload,
} from './api.ts'
import { AutoSelect, type AutoSelectOption } from './auto-select.tsx'
import { WebhookSection } from './webhook-section.tsx'

const VARIABLE_CHIPS = [
  { label: '记录标题', token: '{{record.title}}' },
  { label: '记录链接', token: '[{{record.title}}]({{record.path}})' },
  { label: '记录路径', token: '{{record.path}}' },
  { label: '变更摘要', token: '{{diff.summary}}' },
  { label: '操作人', token: '{{actor.name}}' },
  { label: 'Webhook Body', token: '{{webhook.body}}' },
]

const WEBHOOK_BODY_PRESETS: Record<string, string> = {
  biu: JSON.stringify(
    {
      event: '{{trigger.type}}',
      recordId: '{{record.id}}',
      title: '{{record.title}}',
      path: '{{record.path}}',
      diff: '{{diff.summary}}',
    },
    null,
    2,
  ),
  feishu: JSON.stringify(
    {
      msg_type: 'text',
      content: { text: '[BIU] {{automation.name}}: {{record.title}} ({{record.path}})' },
    },
    null,
    2,
  ),
  slack: JSON.stringify(
    {
      text: '*{{automation.name}}* — {{record.title}} (`{{record.path}}`)',
    },
    null,
    2,
  ),
}

function defaultTrigger(type: AutomationTriggerType): AutomationTrigger {
  switch (type) {
    case 'record.updated':
      return { type: 'record.updated', onlyWhenMatchedChanged: true }
    case 'record.deleted':
      return { type: 'record.deleted', mode: 'any' }
    case 'record.restored':
      return { type: 'record.restored' }
    case 'webhook.received':
      return { type: 'webhook.received', authMode: 'hmac_sha256', signaturePreset: 'biu', ingestMode: 'passthrough' }
    case 'schedule.cron':
      return { type: 'schedule.cron', cron: '0 9 * * *', timezone: 'Asia/Shanghai', mode: 'once', maxRecords: 50 }
    case 'record.created':
    default:
      return { type: 'record.created' }
  }
}

function defaultAction(type: AutomationActionType, idx: number, collectionPath: string): AutomationAction {
  const id = `act_${Date.now().toString(36)}_${idx}`
  switch (type) {
    case 'agent.send':
      return {
        id,
        type: 'agent.send',
        targetAgentId: '',
        promptTemplate: '请处理记录：[{{record.title}}]({{record.path}})\n变更摘要：{{diff.summary}}',
        busyPolicy: 'queue',
      }
    case 'agent.spawn':
      return {
        id,
        type: 'agent.spawn',
        templateRef: 'standard',
        titleTemplate: '处理：{{record.title}}',
        promptTemplate: '请处理新记录：[{{record.title}}]({{record.path}})',
        recordScope: 'personal',
      }
    case 'webhook.post':
      return {
        id,
        type: 'webhook.post',
        url: 'https://example.com/webhook',
        method: 'POST',
        bodyTemplate: WEBHOOK_BODY_PRESETS.biu,
        timeoutMs: 10_000,
      }
    case 'record.update':
      return { id, type: 'record.update', patch: { status: 'resolved' } }
    case 'record.create':
      return {
        id,
        type: 'record.create',
        targetCollection: collectionPath === '/pages' ? '/pages' : collectionPath,
        fields: { title: '由自动化创建：{{record.title}}' },
        recordScope: 'personal',
      }
    case 'notice.send':
    default:
      return {
        id,
        type: 'notice.send',
        recipientMode: 'creator',
        titleTemplate: '自动化触发：{{record.title}}',
        bodyTemplate: '{{automation.name}} 已执行（{{record.path}}）',
        hrefTemplate: '{{record.path}}',
      }
  }
}

function renderAgentAvatar(agent: AgentOptionItem) {
  const emoji = agent.emoji?.trim()
  if (emoji) {
    return <RecordIconView value={emoji} className="fsdb-record-emoji" />
  }
  return (
    <SidebarMascot
      size={16}
      agentId={agent.id}
      identity={resolveSessionMascot(agent.id, agent.mascot)}
      animate={false}
      title=""
    />
  )
}

export function RuleEditor({
  collectionPath,
  initialRule,
  activeView,
  currentViewFilterTree,
  filterFields,
  filterValueOptions,
  canCreateWorkspaceRule,
  localData,
  embedded = false,
  onSave,
  onDelete,
  onTest,
  onRotateWebhook,
}: {
  collectionPath: string
  initialRule: AutomationRuleView | null
  activeView?: SavedView
  currentViewFilterTree: FilterGroup
  filterFields: QueryField[]
  filterValueOptions: (field: QueryField) => Array<{ value: string; label: string }>
  canCreateWorkspaceRule: boolean
  localData: boolean
  /** 嵌入记录详情页时隐藏与上方标题/属性表重复的名称、描述与归属输入。 */
  embedded?: boolean
  onSave: (payload: SaveAutomationPayload, existingId?: string) => Promise<AutomationRuleView>
  onDelete?: (id: string) => Promise<void>
  onTest?: (
    id: string,
    opts?: { samplePayload?: Record<string, unknown>; dryRun?: boolean },
  ) => Promise<AutomationRunView | null>
  onRotateWebhook?: (id: string) => Promise<AutomationRuleView>
}) {
  const t = useT(FS_NAMESPACE)
  const [name, setName] = useState(initialRule?.name ?? '')
  const [description, setDescription] = useState(initialRule?.description ?? '')
  const [scope, setScope] = useState<AutomationScope>(initialRule?.scope ?? 'personal')
  const [conditionMode, setConditionMode] = useState<AutomationConditionMode>(
    initialRule?.conditionMode ?? 'independent',
  )
  const [scopeViewId, setScopeViewId] = useState(initialRule?.scopeViewId ?? '')
  const [trigger, setTrigger] = useState<AutomationTrigger>(
    initialRule?.trigger ?? defaultTrigger('record.created'),
  )
  const [conditionTree, setConditionTree] = useState<FilterGroup>(() =>
    normalizeFilterGroup(initialRule?.conditionTree ?? emptyFilterGroup()),
  )
  const [actions, setActions] = useState<AutomationAction[]>(
    initialRule?.actions?.length
      ? initialRule.actions
      : [defaultAction('notice.send', 1, collectionPath)],
  )
  const [cooldownSec, setCooldownSec] = useState<number>(initialRule?.cooldownSec ?? 10)
  const [webhookInfo, setWebhookInfo] = useState(initialRule?.webhook)

  const [agents, setAgents] = useState<AgentOptionItem[]>([])
  const [templates, setTemplates] = useState<AgentTemplateOption[]>([])
  const [saving, setSaving] = useState(false)
  const [testing, setTesting] = useState(false)
  const [error, setError] = useState('')
  const [testResult, setTestResult] = useState<AutomationRunView | null>(null)
  const [addActionType, setAddActionType] = useState<AutomationActionType>('agent.spawn')

  const agentSelectOptions = useMemo<AutoSelectOption[]>(
    () =>
      agents.map((ag) => ({
        value: ag.id,
        label: ag.title || ag.id,
        icon: renderAgentAvatar(ag),
      })),
    [agents],
  )

  useEffect(() => {
    let alive = true
    void Promise.all([fetchAgentOptions(), fetchAgentTemplateOptions()]).then(([a, tpls]) => {
      if (!alive) return
      setAgents(a)
      setTemplates(tpls)
    })
    return () => {
      alive = false
    }
  }, [])

  const updateActionAt = (index: number, next: AutomationAction) => {
    setActions((prev) => prev.map((item, i) => (i === index ? next : item)))
  }

  const moveAction = (index: number, delta: -1 | 1) => {
    setActions((prev) => {
      const target = index + delta
      if (target < 0 || target >= prev.length) return prev
      const copy = [...prev]
      const [picked] = copy.splice(index, 1)
      copy.splice(target, 0, picked!)
      return copy
    })
  }

  const handleSave = async () => {
    setError('')
    if (!name.trim()) {
      setError('自动化名称不能为空')
      return
    }
    if (!actions.length) {
      setError('至少需要配置一个有效动作')
      return
    }
    setSaving(true)
    try {
      const saved = await onSave(
        {
          collectionPath,
          name: name.trim(),
          description: description.trim(),
          scope,
          status: initialRule?.status ?? 'enabled',
          conditionMode,
          scopeViewId: conditionMode === 'view_ref' ? scopeViewId || activeView?.id || '' : '',
          trigger,
          conditionTree: conditionTree as unknown as Record<string, unknown>,
          actions,
          cooldownSec,
        },
        initialRule?.id,
      )
      setWebhookInfo(saved.webhook)
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err))
    } finally {
      setSaving(false)
    }
  }

  const handleTest = async (samplePayload?: Record<string, unknown>) => {
    if (!initialRule?.id || !onTest) return
    setError('')
    setTesting(true)
    try {
      const res = await onTest(initialRule.id, { dryRun: true, ...(samplePayload ? { samplePayload } : {}) })
      setTestResult(res)
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err))
    } finally {
      setTesting(false)
    }
  }

  const importCurrentViewFilters = () => {
    setConditionMode('independent')
    setScopeViewId('')
    setConditionTree(normalizeFilterGroup(JSON.parse(JSON.stringify(currentViewFilterTree))))
  }

  return (
    <div className="fsdb-auto-editor">
      <div className="fsdb-auto-editor-scroll">
      {error ? <div className="fsdb-auto-banner is-err">{error}</div> : null}

      {!embedded ? (
        <>
          <div className="fsdb-auto-field">
            <input
              type="text"
              className="fsdb-auto-input"
              placeholder={t('automation.editor.namePlaceholder')}
              value={name}
              onChange={(e) => setName(e.target.value)}
              data-testid="fsdb-auto-name-input"
            />
            <input
              type="text"
              className="fsdb-auto-input"
              placeholder={t('automation.editor.descPlaceholder')}
              value={description}
              onChange={(e) => setDescription(e.target.value)}
            />
          </div>

          <div className="fsdb-auto-editor-actions">
            <div className="fsdb-auto-tabs is-inline">
              <button
                type="button"
                className={`fsdb-auto-pill${scope === 'personal' ? ' is-active' : ''}`}
                onClick={() => setScope('personal')}
              >
                {t('automation.scope.personal')}
              </button>
              {canCreateWorkspaceRule ? (
                <button
                  type="button"
                  className={`fsdb-auto-pill${scope === 'workspace' ? ' is-active' : ''}`}
                  onClick={() => setScope('workspace')}
                >
                  {t('automation.scope.workspace')}
                </button>
              ) : null}
            </div>
          </div>
        </>
      ) : null}

      {testResult ? (
        <div className={`fsdb-auto-banner ${testResult.status === 'succeeded' ? 'is-ok' : 'is-warn'}`}>
          <span>
            Dry-Run: <strong>{testResult.status}</strong> ({testResult.durationMs}ms)
            {testResult.errorMessage ? ` — ${testResult.errorMessage}` : ''}
          </span>
          <button type="button" className="fsdb-auto-btn is-icon" onClick={() => setTestResult(null)} aria-label="Close">
            <XMarkIcon aria-hidden className="size-3.5" />
          </button>
        </div>
      ) : null}

      {/* SECTION 1: WHEN (TRIGGER) */}
      <div className="fsdb-auto-section">
        <div className="fsdb-auto-section-head">
          <span>{t('automation.editor.when')}</span>
        </div>

        <AutoSelect
          value={trigger.type}
          testId="fsdb-auto-trigger-select"
          options={AUTOMATION_TRIGGER_TYPES.map((tt) => ({
            value: tt,
            label: t(`automation.trigger.${tt}`),
          }))}
          onChange={(next) => setTrigger(defaultTrigger(next as AutomationTriggerType))}
        />

        {trigger.type === 'record.updated' ? (
          <div style={{ display: 'flex', flexDirection: 'column', gap: 8 }}>
            <div className="fsdb-auto-field">
              <span className="fsdb-auto-label">{t('automation.editor.watchFields')}</span>
              <div className="fsdb-auto-chips">
                {filterFields.slice(0, 16).map((f) => {
                  const watched = trigger.watchFields ?? []
                  const active = watched.includes(f.key)
                  return (
                    <button
                      key={f.key}
                      type="button"
                      className={`fsdb-auto-chip${active ? ' is-selected' : ''}`}
                      onClick={() => {
                        const next = active ? watched.filter((k) => k !== f.key) : [...watched, f.key]
                        setTrigger({ ...trigger, watchFields: next.length ? next : undefined })
                      }}
                    >
                      {f.field.label || f.key}
                    </button>
                  )
                })}
              </div>
            </div>

            <div className="fsdb-auto-field">
              <span className="fsdb-auto-label">{t('automation.editor.transition')}</span>
              <div className="fsdb-auto-row">
                <AutoSelect
                  value={trigger.transition?.field ?? ''}
                  placeholder={t('automation.editor.transitionNone')}
                  options={[
                    { value: '', label: t('automation.editor.transitionNone') },
                    ...filterFields.map((f) => ({ value: f.key, label: f.field.label || f.key })),
                  ]}
                  onChange={(field) =>
                    setTrigger({
                      ...trigger,
                      transition: field
                        ? { field, op: trigger.transition?.op ?? 'changed_to', value: trigger.transition?.value ?? '' }
                        : undefined,
                    })
                  }
                />
                {trigger.transition ? (
                  <>
                    <AutoSelect
                      value={trigger.transition.op}
                      options={[
                        { value: 'any_change', label: 'any_change' },
                        { value: 'changed_to', label: 'changed_to' },
                        { value: 'changed_from', label: 'changed_from' },
                        { value: 'tag_added', label: 'tag_added' },
                        { value: 'tag_removed', label: 'tag_removed' },
                      ]}
                      onChange={(next) =>
                        setTrigger({
                          ...trigger,
                          transition: { ...trigger.transition!, op: next as FieldTransitionOp },
                        })
                      }
                    />
                    {trigger.transition.op !== 'any_change' ? (
                      <input
                        type="text"
                        className="fsdb-auto-input"
                        placeholder={t('automation.editor.transitionValue')}
                        value={trigger.transition.value ?? ''}
                        onChange={(e) =>
                          setTrigger({
                            ...trigger,
                            transition: { ...trigger.transition!, value: e.target.value },
                          })
                        }
                      />
                    ) : null}
                  </>
                ) : null}
              </div>
            </div>

            <label className="fsdb-auto-row" style={{ fontSize: 12, cursor: 'pointer' }}>
              <input
                type="checkbox"
                checked={trigger.onlyWhenMatchedChanged !== false}
                onChange={(e) => setTrigger({ ...trigger, onlyWhenMatchedChanged: e.target.checked })}
              />
              <span>{t('automation.editor.onlyWhenMatchedChanged')}</span>
            </label>
          </div>
        ) : null}

        {trigger.type === 'record.deleted' ? (
          <div className="fsdb-auto-field">
            <span className="fsdb-auto-label">{t('automation.editor.deleteMode')}</span>
            <AutoSelect
              value={trigger.mode ?? 'any'}
              options={[
                { value: 'any', label: t('automation.editor.deleteAny') },
                { value: 'trash', label: t('automation.editor.deleteTrash') },
                { value: 'purge', label: t('automation.editor.deletePurge') },
              ]}
              onChange={(next) => setTrigger({ ...trigger, mode: next as 'any' | 'trash' | 'purge' })}
            />
          </div>
        ) : null}

        {trigger.type === 'webhook.received' ? (
          <WebhookSection
            trigger={trigger}
            webhook={webhookInfo}
            ruleId={initialRule?.id}
            onChange={(next) => setTrigger(next)}
            onRotate={
              initialRule?.id && onRotateWebhook
                ? async () => {
                    const rotated = await onRotateWebhook(initialRule.id)
                    setWebhookInfo(rotated.webhook)
                  }
                : undefined
            }
            onSimulatedTest={initialRule?.id && onTest ? (sample) => handleTest(sample) : undefined}
          />
        ) : null}

        {trigger.type === 'schedule.cron' ? (
          <div style={{ display: 'flex', flexDirection: 'column', gap: 8 }}>
            <div className="fsdb-auto-row">
              <label className="fsdb-auto-field">
                <span className="fsdb-auto-label">{t('automation.editor.cronExpr')}</span>
                <input
                  type="text"
                  className="fsdb-auto-input fsdb-auto-mono"
                  value={trigger.cron}
                  onChange={(e) => setTrigger({ ...trigger, cron: e.target.value })}
                />
              </label>
              <label className="fsdb-auto-field">
                <span className="fsdb-auto-label">{t('automation.editor.cronTimezone')}</span>
                <input
                  type="text"
                  className="fsdb-auto-input"
                  value={trigger.timezone ?? 'Asia/Shanghai'}
                  onChange={(e) => setTrigger({ ...trigger, timezone: e.target.value })}
                />
              </label>
            </div>
            <div className="fsdb-auto-chips">
              {[
                ['每小时', '0 * * * *'],
                ['每天 09:00', '0 9 * * *'],
                ['工作日 09:00', '0 9 * * 1-5'],
                ['每 15 分钟', '*/15 * * * *'],
              ].map(([label, expr]) => (
                <button
                  key={expr}
                  type="button"
                  className="fsdb-auto-chip"
                  onClick={() => setTrigger({ ...trigger, cron: expr })}
                >
                  {label}
                </button>
              ))}
            </div>
            <div className="fsdb-auto-row">
              <div className="fsdb-auto-field">
                <span className="fsdb-auto-label">{t('automation.editor.cronMode')}</span>
                <AutoSelect
                  value={trigger.mode ?? 'once'}
                  options={[
                    { value: 'once', label: t('automation.editor.cronOnce') },
                    { value: 'per_matching_record', label: t('automation.editor.cronPerRecord') },
                  ]}
                  onChange={(next) => setTrigger({ ...trigger, mode: next as 'once' | 'per_matching_record' })}
                />
              </div>
              {trigger.mode === 'per_matching_record' ? (
                <label className="fsdb-auto-field">
                  <span className="fsdb-auto-label">{t('automation.editor.cronMaxRecords')}</span>
                  <input
                    type="number"
                    min={1}
                    max={200}
                    className="fsdb-auto-input"
                    value={trigger.maxRecords ?? 50}
                    onChange={(e) => setTrigger({ ...trigger, maxRecords: Number(e.target.value) || 50 })}
                  />
                </label>
              ) : null}
            </div>
          </div>
        ) : null}

        <label className="fsdb-auto-field">
          <span className="fsdb-auto-label">{t('automation.editor.cooldownSec')}</span>
          <input
            type="number"
            min={0}
            max={86400}
            className="fsdb-auto-input"
            value={cooldownSec}
            onChange={(e) => setCooldownSec(Math.max(0, Number(e.target.value) || 0))}
          />
        </label>
      </div>

      {/* SECTION 2: IF (CONDITION) */}
      <div className="fsdb-auto-section">
        <div className="fsdb-auto-section-head">
          <span>{t('automation.editor.if')}</span>
          {activeView ? (
            <button
              type="button"
              className="fsdb-auto-btn"
              data-testid="fsdb-auto-import-view-filters"
              onClick={importCurrentViewFilters}
            >
              {t('automation.editor.importCurrentView')}
            </button>
          ) : null}
        </div>

        <div className="fsdb-auto-tabs is-inline">
          <button
            type="button"
            className={`fsdb-auto-pill${conditionMode === 'independent' ? ' is-active' : ''}`}
            onClick={() => {
              setConditionMode('independent')
              setScopeViewId('')
            }}
          >
            {t('automation.editor.scopeIndependent')}
          </button>
          {activeView && !activeView.ephemeral ? (
            <button
              type="button"
              className={`fsdb-auto-pill${conditionMode === 'view_ref' ? ' is-active' : ''}`}
              onClick={() => {
                setConditionMode('view_ref')
                setScopeViewId(activeView.id)
              }}
            >
              {t('automation.editor.scopeViewRef')}
            </button>
          ) : null}
        </div>

        {conditionMode === 'view_ref' ? (
          <div className="fsdb-auto-banner is-warn">
            <span>
              {t('automation.editor.viewRefWarning')} ({activeView?.name || scopeViewId})
            </span>
            <button type="button" className="fsdb-auto-btn" onClick={importCurrentViewFilters}>
              {t('automation.editor.detachToSnapshot')}
            </button>
          </div>
        ) : (
          <div className="fsdb-page fsdb-auto-filter-host">
            <FilterQueryMenu
              bare
              tree={conditionTree}
              fields={filterFields}
              valueOptions={filterValueOptions}
              onChange={(next) => setConditionTree(next)}
            />
          </div>
        )}
      </div>

      {/* SECTION 3: THEN (ACTIONS) */}
      <div className="fsdb-auto-section">
        <div className="fsdb-auto-section-head">
          <span>{t('automation.editor.then')}</span>
        </div>

        {actions.map((action, idx) => (
          <div key={action.id} className="fsdb-auto-action-card" data-testid={`fsdb-auto-action-${idx}`}>
            <div className="fsdb-auto-row is-between">
              <strong>
                #{idx + 1} · {t(`automation.action.${action.type}`)}
              </strong>
              <div className="fsdb-auto-row" style={{ gap: 2 }}>
                <button
                  type="button"
                  className="fsdb-auto-btn is-icon"
                  disabled={idx === 0}
                  aria-label="Move up"
                  onClick={() => moveAction(idx, -1)}
                >
                  <ArrowUpIcon aria-hidden className="size-3.5" />
                </button>
                <button
                  type="button"
                  className="fsdb-auto-btn is-icon"
                  disabled={idx === actions.length - 1}
                  aria-label="Move down"
                  onClick={() => moveAction(idx, 1)}
                >
                  <ArrowDownIcon aria-hidden className="size-3.5" />
                </button>
                <button
                  type="button"
                  className="fsdb-auto-btn is-icon is-danger"
                  disabled={actions.length <= 1}
                  aria-label="Remove action"
                  onClick={() => setActions((prev) => prev.filter((_, i) => i !== idx))}
                >
                  <XMarkIcon aria-hidden className="size-3.5" />
                </button>
              </div>
            </div>

            {action.type === 'agent.send' ? (
              <>
                <div className="fsdb-auto-row">
                  <div className="fsdb-auto-field">
                    <span className="fsdb-auto-label">{t('automation.editor.targetAgent')}</span>
                    <AutoSelect
                      value={action.targetAgentId}
                      placeholder="选择代理"
                      testId={`fsdb-auto-target-agent-${idx}`}
                      options={[
                        { value: '', label: '选择代理' },
                        ...agentSelectOptions,
                      ]}
                      onChange={(next) => updateActionAt(idx, { ...action, targetAgentId: next })}
                    />
                  </div>
                  <div className="fsdb-auto-field">
                    <span className="fsdb-auto-label">{t('automation.editor.busyPolicy')}</span>
                    <AutoSelect
                      value={action.busyPolicy ?? 'queue'}
                      options={[
                        { value: 'queue', label: t('automation.editor.busyQueue') },
                        { value: 'skip_if_busy', label: t('automation.editor.busySkip') },
                      ]}
                      onChange={(next) =>
                        updateActionAt(idx, { ...action, busyPolicy: next as 'queue' | 'skip_if_busy' })
                      }
                    />
                  </div>
                </div>
                <label className="fsdb-auto-field">
                  <span className="fsdb-auto-label">{t('automation.editor.promptTemplate')}</span>
                  <textarea
                    className="fsdb-auto-textarea"
                    value={action.promptTemplate}
                    onChange={(e) => updateActionAt(idx, { ...action, promptTemplate: e.target.value })}
                  />
                </label>
                <div className="fsdb-auto-chips">
                  <span className="fsdb-auto-label">{t('automation.editor.varChips')}</span>
                  {VARIABLE_CHIPS.map((c) => (
                    <button
                      key={c.token}
                      type="button"
                      className="fsdb-auto-chip"
                      onClick={() =>
                        updateActionAt(idx, { ...action, promptTemplate: `${action.promptTemplate} ${c.token}` })
                      }
                    >
                      + {c.label}
                    </button>
                  ))}
                </div>
              </>
            ) : null}

            {action.type === 'agent.spawn' ? (
              <>
                <div className="fsdb-auto-row">
                  <div className="fsdb-auto-field">
                    <span className="fsdb-auto-label">{t('automation.editor.templateRef')}</span>
                    <AutoSelect
                      value={action.templateRef ?? 'standard'}
                      options={templates.map((tpl) => ({
                        value: tpl.ref,
                        label: tpl.label,
                      }))}
                      onChange={(next) => updateActionAt(idx, { ...action, templateRef: next || undefined })}
                    />
                  </div>
                  <div className="fsdb-auto-field">
                    <span className="fsdb-auto-label">{t('automation.editor.parentAgent')}</span>
                    <AutoSelect
                      value={action.parentAgentId ?? ''}
                      placeholder="无"
                      testId={`fsdb-auto-parent-agent-${idx}`}
                      options={[
                        { value: '', label: '无' },
                        ...agentSelectOptions,
                      ]}
                      onChange={(next) => updateActionAt(idx, { ...action, parentAgentId: next || undefined })}
                    />
                  </div>
                </div>
                <label className="fsdb-auto-field">
                  <span className="fsdb-auto-label">{t('automation.editor.titleTemplate')}</span>
                  <input
                    type="text"
                    className="fsdb-auto-input"
                    value={action.titleTemplate}
                    onChange={(e) => updateActionAt(idx, { ...action, titleTemplate: e.target.value })}
                  />
                </label>
                <label className="fsdb-auto-field">
                  <span className="fsdb-auto-label">{t('automation.editor.promptTemplate')}</span>
                  <textarea
                    className="fsdb-auto-textarea"
                    value={action.promptTemplate}
                    onChange={(e) => updateActionAt(idx, { ...action, promptTemplate: e.target.value })}
                  />
                </label>
                <div className="fsdb-auto-chips">
                  <span className="fsdb-auto-label">{t('automation.editor.varChips')}</span>
                  {VARIABLE_CHIPS.map((c) => (
                    <button
                      key={c.token}
                      type="button"
                      className="fsdb-auto-chip"
                      onClick={() =>
                        updateActionAt(idx, { ...action, promptTemplate: `${action.promptTemplate} ${c.token}` })
                      }
                    >
                      + {c.label}
                    </button>
                  ))}
                </div>
              </>
            ) : null}

            {action.type === 'webhook.post' ? (
              <>
                <div className="fsdb-auto-row">
                  <label className="fsdb-auto-field" style={{ flex: 3 }}>
                    <span className="fsdb-auto-label">{t('automation.editor.webhookUrl')}</span>
                    <input
                      type="url"
                      className="fsdb-auto-input fsdb-auto-mono"
                      placeholder="https://hooks.example.com/..."
                      value={action.url}
                      onChange={(e) => updateActionAt(idx, { ...action, url: e.target.value })}
                    />
                  </label>
                  <div className="fsdb-auto-field" style={{ flex: 1 }}>
                    <span className="fsdb-auto-label">{t('automation.editor.webhookMethod')}</span>
                    <AutoSelect
                      value={action.method ?? 'POST'}
                      options={[
                        { value: 'POST', label: 'POST', mono: true },
                        { value: 'PUT', label: 'PUT', mono: true },
                      ]}
                      mono
                      onChange={(next) => updateActionAt(idx, { ...action, method: next as 'POST' | 'PUT' })}
                    />
                  </div>
                </div>

                <label className="fsdb-auto-field">
                  <span className="fsdb-auto-label">{t('automation.editor.webhookSecret')}</span>
                  <input
                    type="text"
                    className="fsdb-auto-input fsdb-auto-mono"
                    placeholder="bws_..."
                    value={action.signingSecret ?? ''}
                    onChange={(e) => updateActionAt(idx, { ...action, signingSecret: e.target.value || undefined })}
                  />
                </label>

                <div className="fsdb-auto-field">
                  <div className="fsdb-auto-row" style={{ justifyContent: 'space-between' }}>
                    <span className="fsdb-auto-label">{t('automation.editor.webhookHeaders')}</span>
                    <button
                      type="button"
                      className="fsdb-auto-btn"
                      onClick={() =>
                        updateActionAt(idx, {
                          ...action,
                          headers: [...(action.headers ?? []), { key: 'Authorization', value: '', secret: true }],
                        })
                      }
                    >
                      <PlusIcon aria-hidden className="size-3.5" />
                      <span>{t('automation.editor.webhookAddHeader')}</span>
                    </button>
                  </div>
                  {(action.headers ?? []).map((h, hIdx) => (
                    <div key={hIdx} className="fsdb-auto-row">
                      <input
                        type="text"
                        className="fsdb-auto-input fsdb-auto-mono"
                        placeholder="Header-Key"
                        value={h.key}
                        onChange={(e) => {
                          const nextHeaders = [...(action.headers ?? [])]
                          nextHeaders[hIdx] = { ...h, key: e.target.value }
                          updateActionAt(idx, { ...action, headers: nextHeaders })
                        }}
                      />
                      <input
                        type="text"
                        className="fsdb-auto-input fsdb-auto-mono"
                        placeholder="Value"
                        value={h.value}
                        onChange={(e) => {
                          const nextHeaders = [...(action.headers ?? [])]
                          nextHeaders[hIdx] = { ...h, value: e.target.value }
                          updateActionAt(idx, { ...action, headers: nextHeaders })
                        }}
                      />
                      <label style={{ display: 'flex', alignItems: 'center', gap: 3, fontSize: 11, flex: 'none' }}>
                        <input
                          type="checkbox"
                          checked={h.secret === true}
                          onChange={(e) => {
                            const nextHeaders = [...(action.headers ?? [])]
                            nextHeaders[hIdx] = { ...h, secret: e.target.checked }
                            updateActionAt(idx, { ...action, headers: nextHeaders })
                          }}
                        />
                        Secret
                      </label>
                      <button
                        type="button"
                        className="fsdb-auto-btn is-icon is-danger"
                        aria-label="Remove header"
                        onClick={() =>
                          updateActionAt(idx, {
                            ...action,
                            headers: (action.headers ?? []).filter((_, i) => i !== hIdx),
                          })
                        }
                      >
                        <XMarkIcon aria-hidden className="size-3.5" />
                      </button>
                    </div>
                  ))}
                </div>

                <div className="fsdb-auto-field">
                  <div className="fsdb-auto-row" style={{ justifyContent: 'space-between' }}>
                    <span className="fsdb-auto-label">{t('automation.editor.webhookBody')}</span>
                    <div className="fsdb-auto-chips">
                      {(['biu', 'feishu', 'slack'] as const).map((presetKey) => (
                        <button
                          key={presetKey}
                          type="button"
                          className="fsdb-auto-chip"
                          onClick={() => updateActionAt(idx, { ...action, bodyTemplate: WEBHOOK_BODY_PRESETS[presetKey] })}
                        >
                          {presetKey}
                        </button>
                      ))}
                    </div>
                  </div>
                  <textarea
                    className="fsdb-auto-textarea fsdb-auto-mono"
                    value={action.bodyTemplate ?? ''}
                    onChange={(e) => updateActionAt(idx, { ...action, bodyTemplate: e.target.value || undefined })}
                  />
                </div>

                {localData ? (
                  <label className="fsdb-auto-row" style={{ fontSize: 12, cursor: 'pointer' }}>
                    <input
                      type="checkbox"
                      checked={action.allowPrivateUrl === true}
                      onChange={(e) => updateActionAt(idx, { ...action, allowPrivateUrl: e.target.checked })}
                    />
                    <span>{t('automation.editor.webhookAllowPrivate')}</span>
                  </label>
                ) : null}
              </>
            ) : null}

            {action.type === 'record.update' ? (
              <div className="fsdb-auto-field">
                <div className="fsdb-auto-row" style={{ justifyContent: 'space-between' }}>
                  <span className="fsdb-auto-label">{t('automation.editor.patchFields')}</span>
                  <button
                    type="button"
                    className="fsdb-auto-btn"
                    onClick={() =>
                      updateActionAt(idx, { ...action, patch: { ...action.patch, status: 'resolved' } })
                    }
                  >
                    <PlusIcon aria-hidden className="size-3.5" />
                    <span>{t('automation.editor.addField')}</span>
                  </button>
                </div>
                {Object.entries(action.patch).map(([k, v], pIdx) => (
                  <div key={pIdx} className="fsdb-auto-row">
                    <input
                      type="text"
                      className="fsdb-auto-input fsdb-auto-mono"
                      value={k}
                      onChange={(e) => {
                        const entries = Object.entries(action.patch)
                        entries[pIdx] = [e.target.value, v]
                        updateActionAt(idx, { ...action, patch: Object.fromEntries(entries) })
                      }}
                    />
                    <input
                      type="text"
                      className="fsdb-auto-input"
                      value={String(v ?? '')}
                      onChange={(e) => {
                        const entries = Object.entries(action.patch)
                        entries[pIdx] = [k, e.target.value]
                        updateActionAt(idx, { ...action, patch: Object.fromEntries(entries) })
                      }}
                    />
                    <button
                      type="button"
                      className="fsdb-auto-btn is-icon is-danger"
                      aria-label="Remove field"
                      onClick={() => {
                        const entries = Object.entries(action.patch).filter((_, i) => i !== pIdx)
                        updateActionAt(idx, { ...action, patch: Object.fromEntries(entries) })
                      }}
                    >
                      <XMarkIcon aria-hidden className="size-3.5" />
                    </button>
                  </div>
                ))}
              </div>
            ) : null}

            {action.type === 'record.create' ? (
              <>
                <label className="fsdb-auto-field">
                  <span className="fsdb-auto-label">{t('automation.editor.targetCollection')}</span>
                  <input
                    type="text"
                    className="fsdb-auto-input fsdb-auto-mono"
                    value={action.targetCollection}
                    onChange={(e) => updateActionAt(idx, { ...action, targetCollection: e.target.value })}
                  />
                </label>
                <div className="fsdb-auto-field">
                  <div className="fsdb-auto-row" style={{ justifyContent: 'space-between' }}>
                    <span className="fsdb-auto-label">{t('automation.editor.patchFields')}</span>
                    <button
                      type="button"
                      className="fsdb-auto-btn"
                      onClick={() =>
                        updateActionAt(idx, {
                          ...action,
                          fields: { ...action.fields, title: '{{record.title}}' },
                        })
                      }
                    >
                      <PlusIcon aria-hidden className="size-3.5" />
                      <span>{t('automation.editor.addField')}</span>
                    </button>
                  </div>
                  {Object.entries(action.fields).map(([k, v], pIdx) => (
                    <div key={pIdx} className="fsdb-auto-row">
                      <input
                        type="text"
                        className="fsdb-auto-input fsdb-auto-mono"
                        value={k}
                        onChange={(e) => {
                          const entries = Object.entries(action.fields)
                          entries[pIdx] = [e.target.value, v]
                          updateActionAt(idx, { ...action, fields: Object.fromEntries(entries) })
                        }}
                      />
                      <input
                        type="text"
                        className="fsdb-auto-input"
                        value={String(v ?? '')}
                        onChange={(e) => {
                          const entries = Object.entries(action.fields)
                          entries[pIdx] = [k, e.target.value]
                          updateActionAt(idx, { ...action, fields: Object.fromEntries(entries) })
                        }}
                      />
                      <button
                        type="button"
                        className="fsdb-auto-btn is-icon is-danger"
                        aria-label="Remove field"
                        onClick={() => {
                          const entries = Object.entries(action.fields).filter((_, i) => i !== pIdx)
                          updateActionAt(idx, { ...action, fields: Object.fromEntries(entries) })
                        }}
                      >
                        <XMarkIcon aria-hidden className="size-3.5" />
                      </button>
                    </div>
                  ))}
                </div>
              </>
            ) : null}

            {action.type === 'notice.send' ? (
              <>
                <div className="fsdb-auto-field">
                  <span className="fsdb-auto-label">{t('automation.editor.noticeRecipients')}</span>
                  <AutoSelect
                    value={action.recipientMode ?? 'creator'}
                    options={[
                      { value: 'creator', label: t('automation.editor.noticeCreator') },
                      { value: 'record_owner', label: t('automation.editor.noticeRecordOwner') },
                    ]}
                    onChange={(next) =>
                      updateActionAt(idx, {
                        ...action,
                        recipientMode: next as 'creator' | 'record_owner' | 'specific_accounts',
                      })
                    }
                  />
                </div>
                <label className="fsdb-auto-field">
                  <span className="fsdb-auto-label">{t('automation.editor.noticeTitle')}</span>
                  <input
                    type="text"
                    className="fsdb-auto-input"
                    value={action.titleTemplate}
                    onChange={(e) => updateActionAt(idx, { ...action, titleTemplate: e.target.value })}
                  />
                </label>
                <label className="fsdb-auto-field">
                  <span className="fsdb-auto-label">{t('automation.editor.noticeBody')}</span>
                  <textarea
                    className="fsdb-auto-textarea"
                    value={action.bodyTemplate ?? ''}
                    onChange={(e) => updateActionAt(idx, { ...action, bodyTemplate: e.target.value || undefined })}
                  />
                </label>
                <label className="fsdb-auto-field">
                  <span className="fsdb-auto-label">{t('automation.editor.noticeHref')}</span>
                  <input
                    type="text"
                    className="fsdb-auto-input fsdb-auto-mono"
                    value={action.hrefTemplate ?? ''}
                    onChange={(e) => updateActionAt(idx, { ...action, hrefTemplate: e.target.value || undefined })}
                  />
                </label>
              </>
            ) : null}
          </div>
        ))}

        {actions.length < MAX_AUTOMATION_ACTIONS ? (
          <div className="fsdb-auto-row">
            <div style={{ flex: 1, minWidth: 0 }}>
              <AutoSelect
                value={addActionType}
                options={AUTOMATION_ACTION_TYPES.map((at) => ({
                  value: at,
                  label: t(`automation.action.${at}`),
                }))}
                onChange={(next) => setAddActionType(next as AutomationActionType)}
              />
            </div>
            <button
              type="button"
              className="fsdb-auto-btn"
              data-testid="fsdb-auto-add-action-btn"
              onClick={() =>
                setActions((prev) => [...prev, defaultAction(addActionType, prev.length + 1, collectionPath)])
              }
            >
              <PlusIcon aria-hidden className="size-3.5" />
              <span>{t('automation.editor.addAction')}</span>
            </button>
          </div>
        ) : null}
      </div>
      </div>

      <div className="fsdb-auto-editor-footer">
        <div>
          {initialRule?.id && onDelete ? (
            <button
              type="button"
              className="fsdb-auto-btn is-danger"
              data-testid="fsdb-auto-delete-btn"
              onClick={() => void onDelete(initialRule.id)}
            >
              {t('automation.editor.delete')}
            </button>
          ) : null}
        </div>
        <div className="fsdb-auto-row">
          {initialRule?.id && onTest ? (
            <button
              type="button"
              className="fsdb-auto-btn"
              disabled={testing}
              data-testid="fsdb-auto-test-btn"
              onClick={() => void handleTest()}
            >
              {testing ? t('automation.editor.testing') : t('automation.editor.test')}
            </button>
          ) : null}
          <button
            type="button"
            className="fsdb-auto-btn is-primary"
            disabled={saving}
            data-testid="fsdb-auto-save-btn"
            onClick={() => void handleSave()}
          >
            {saving ? t('automation.editor.saving') : t('automation.editor.save')}
          </button>
        </div>
      </div>
    </div>
  )
}
