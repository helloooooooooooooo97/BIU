import { createHmac, timingSafeEqual } from 'node:crypto'
import type { Context } from 'cordis'
import {
  currentAccountId,
  currentAutomationCause,
  runWithAccount,
  runWithAgentCallChain,
  runWithAutomationCause,
  runWithRequestWorkspace,
  type AutomationCauseContext,
} from '@biu/host-runtime/data-paths'
import { getAccountPort, getNoticesPort, type AuthorizationPort } from '@biu/host-runtime/ports'
import { getRuntimeCapabilities, getRuntimePolicy, resolveScopedWorkspaceId } from '@biu/host-runtime/runtime'
import {
  MAX_AUTOMATION_DEPTH,
  allocateRecordId,
  normalizeSchemaValue,
  renderAutomationJsonTemplate,
  renderAutomationTemplate,
  renderAutomationValue,
  type AutomationAction,
  type AutomationRunStatus,
  type AutomationRunView,
  type CollectionSpec,
  type DbRecord,
  type FieldTransitionRule,
} from '@biu/type-file-system'
import {
  countFilterRules,
  matchFilterNode,
  normalizeFilterGroup,
  readTagFieldValue,
  type FilterGroup,
} from '../../query-logic.ts'
import { schemaFor } from '../db-query-helpers.ts'
import type { DatabaseAccessPolicy } from '../access-policy.ts'
import type { SavedViewsStore } from '../saved-views.ts'
import type { TagStore } from '../tags-store.ts'
import type { DatabaseMutationEvent } from '../service/mutation-events.ts'
import { deliverOutboundWebhook, type OutboundWebhookDeliveryInput } from './ssrf.ts'
import type { AutomationsStore, StoredAutomationRule } from './store.ts'

const MAX_WEBHOOK_BODY_BYTES = 512 * 1024
const WEBHOOK_REPLAY_WINDOW_SEC = 300
const DEFAULT_RATE_WINDOW_MS = 60_000
const DEFAULT_MAX_RUNS_PER_RULE_PER_MIN = 30
const DEFAULT_MAX_AGENT_RUNS_PER_RULE_PER_MIN = 10
const DEFAULT_INBOUND_WEBHOOK_RATE_PER_MIN = 60
const IDEMPOTENCY_TTL_MS = 24 * 60 * 60 * 1000

export type AutomationEngineHost = {
  readonly ctx: Context
  readonly store: AutomationsStore
  readonly tags: TagStore
  readonly access: DatabaseAccessPolicy
  getSavedViews(): SavedViewsStore | undefined
  collection(pathOrId: string): CollectionSpec | undefined
  authorization(): AuthorizationPort | undefined
  deviceWorkspace(): boolean
  read(path: string): Promise<unknown>
  list(path: string, filter?: Record<string, unknown>, page?: { limit?: number; offset?: number }): Promise<unknown>
  create(
    path: string,
    content?: unknown,
    options?: { scope?: 'personal' | 'workspace' | 'shared' | 'local' },
  ): Promise<unknown>
  update(path: string, content: unknown): Promise<unknown>
  action(path: string, actionId: string, args?: Record<string, unknown>): Promise<unknown>
  outboundTransport?: OutboundWebhookDeliveryInput['transport']
  inboundRateLimitPerMin?: number
}

function stableEqual(a: unknown, b: unknown): boolean {
  if (a === b) return true
  if (a == null && b == null) return true
  if (a == null || b == null) return false
  if (typeof a === 'object' || typeof b === 'object') {
    try {
      return JSON.stringify(a) === JSON.stringify(b)
    } catch {
      return false
    }
  }
  return String(a) === String(b)
}

function constantTimeEquals(a: string, b: string): boolean {
  const ab = Buffer.from(a, 'utf8')
  const bb = Buffer.from(b, 'utf8')
  if (ab.length !== bb.length) return false
  return timingSafeEqual(ab, bb)
}

function tagIdsOf(record: DbRecord | undefined): Set<string> {
  if (!record) return new Set()
  return new Set(normalizeSchemaValue(record.tag).tags)
}

function diffChangedFields(before: DbRecord | undefined, after: DbRecord | undefined, explicit?: string[]): string[] {
  if (explicit?.length) return explicit
  if (!before || !after) return []
  const keys = new Set([...Object.keys(before), ...Object.keys(after)])
  const changed: string[] = []
  for (const key of keys) {
    if (key === 'updatedAt' || key === 'updatedBy') continue
    if (!stableEqual(before[key], after[key])) changed.push(key)
  }
  return changed
}

function matchesFieldTransition(
  rule: FieldTransitionRule,
  before: DbRecord | undefined,
  after: DbRecord | undefined,
): boolean {
  if (rule.op === 'tag_added' || rule.op === 'tag_removed') {
    const prevTags = tagIdsOf(before)
    const nextTags = tagIdsOf(after)
    const target = String(rule.value ?? '').trim()
    if (rule.op === 'tag_added') {
      if (target) return !prevTags.has(target) && nextTags.has(target)
      for (const id of nextTags) if (!prevTags.has(id)) return true
      return false
    }
    if (target) return prevTags.has(target) && !nextTags.has(target)
    for (const id of prevTags) if (!nextTags.has(id)) return true
    return false
  }
  const prevVal = before ? readTagFieldValue(before, rule.field) : undefined
  const nextVal = after ? readTagFieldValue(after, rule.field) : undefined
  if (stableEqual(prevVal, nextVal)) return false
  if (rule.op === 'any_change') return true
  if (rule.op === 'changed_to') return String(nextVal ?? '') === String(rule.value ?? '')
  if (rule.op === 'changed_from') return String(prevVal ?? '') === String(rule.value ?? '')
  return false
}

function summarizeDiff(before: DbRecord | undefined, after: DbRecord | undefined, changedFields: string[]): string {
  if (!changedFields.length) return ''
  return changedFields
    .slice(0, 8)
    .map((key) => {
      const b = before ? readTagFieldValue(before, key) : undefined
      const a = after ? readTagFieldValue(after, key) : undefined
      return `${key}: ${String(b ?? '(空)')} → ${String(a ?? '(空)')}`
    })
    .join('; ')
}

function buildTemplateContext(opts: {
  rule: StoredAutomationRule
  triggerType: string
  record?: DbRecord
  before?: DbRecord
  changedFields?: string[]
  actor?: { accountId?: string; name?: string }
  webhook?: { headers: Record<string, string>; body: unknown }
  triggeredAt: number
}): Record<string, unknown> {
  const rec: Record<string, unknown> = opts.record ?? {}
  const id = String(rec.id ?? '')
  const path = id ? `${opts.rule.collectionPath}/${id}` : opts.rule.collectionPath
  const changed = opts.changedFields ?? []
  return {
    record: {
      ...rec,
      id,
      path,
      title: String(rec.title ?? rec.name ?? id),
    },
    before: opts.before ?? {},
    diff: {
      changedFields: changed,
      summary: summarizeDiff(opts.before, opts.record, changed),
    },
    trigger: {
      type: opts.triggerType,
      at: opts.triggeredAt,
      iso: new Date(opts.triggeredAt).toISOString(),
    },
    actor: {
      accountId: opts.actor?.accountId ?? '',
      name: opts.actor?.name ?? opts.actor?.accountId ?? '',
    },
    automation: {
      id: opts.rule.id,
      name: opts.rule.name,
      collectionPath: opts.rule.collectionPath,
    },
    ...(opts.webhook ? { webhook: opts.webhook } : {}),
  }
}

export class AutomationEngine {
  private readonly cooldowns = new Map<string, number>()
  private readonly rateBuckets = new Map<string, number[]>()
  private readonly webhookRateBuckets = new Map<string, number[]>()
  private readonly idempotencyCache = new Map<string, number>()
  private readonly inFlight = new Set<Promise<unknown>>()

  constructor(private readonly host: AutomationEngineHost) {}

  async drainAsync(): Promise<void> {
    while (this.inFlight.size > 0) {
      await Promise.allSettled([...this.inFlight])
    }
  }

  private trackAsync(task: Promise<unknown>): void {
    this.inFlight.add(task)
    void task.finally(() => {
      this.inFlight.delete(task)
    })
  }

  handleMutationEvent(event: DatabaseMutationEvent): void {
    if (!this.host.store.hasSqlDriver()) return
    const workspaceId = event.workspaceId || resolveScopedWorkspaceId(this.host.ctx)
    if (!this.host.store.mightHaveEnabledRules(workspaceId, event.collection)) return
    const task = this.dispatchMutationEventAsync({ ...event, workspaceId }).catch(() => undefined)
    this.trackAsync(task)
  }

  private async dispatchMutationEventAsync(event: DatabaseMutationEvent): Promise<void> {
    const workspaceId = event.workspaceId || resolveScopedWorkspaceId(this.host.ctx)
    const rules = await this.host.store.listEnabledForCollectionAsync(workspaceId, event.collection)
    if (!rules.length) return

    const expectedTrigger =
      event.op === 'create'
        ? 'record.created'
        : event.op === 'update'
          ? 'record.updated'
          : event.op === 'delete'
            ? 'record.deleted'
            : 'record.restored'

    for (const rule of rules) {
      if (rule.triggerType !== expectedTrigger) continue
      if (event.op === 'delete' && rule.trigger.type === 'record.deleted') {
        const mode = rule.trigger.mode ?? 'any'
        if (mode === 'trash' && event.hard) continue
        if (mode === 'purge' && !event.hard) continue
      }
      await this.evaluateAndExecuteRuleAsync(rule, {
        triggerType: expectedTrigger,
        eventId: event.eventId,
        record: event.op === 'delete' ? event.before : event.after,
        before: event.before,
        after: event.after,
        changedFields: event.changedFields,
        actor: { accountId: event.actorAccountId, name: event.actorName },
        cause: event.cause,
        at: event.at,
      })
    }
  }

  private checkRateLimit(rule: StoredAutomationRule, now: number): boolean {
    const hasAgentAction = rule.actions.some((a) => a.type === 'agent.send' || a.type === 'agent.spawn')
    const limit = hasAgentAction ? DEFAULT_MAX_AGENT_RUNS_PER_RULE_PER_MIN : DEFAULT_MAX_RUNS_PER_RULE_PER_MIN
    const prev = this.rateBuckets.get(rule.id) ?? []
    const cutoff = now - DEFAULT_RATE_WINDOW_MS
    const recent = prev.filter((ts) => ts > cutoff)
    if (recent.length >= limit) {
      this.rateBuckets.set(rule.id, recent)
      return false
    }
    recent.push(now)
    this.rateBuckets.set(rule.id, recent)
    return true
  }

  private checkInboundWebhookRateLimit(workspaceId: string, webhookId: string, now: number): boolean {
    const limit = Math.max(1, this.host.inboundRateLimitPerMin ?? DEFAULT_INBOUND_WEBHOOK_RATE_PER_MIN)
    const key = `${workspaceId}\t${webhookId}`
    const prev = this.webhookRateBuckets.get(key) ?? []
    const cutoff = now - DEFAULT_RATE_WINDOW_MS
    const recent = prev.filter((ts) => ts > cutoff)
    if (recent.length >= limit) {
      this.webhookRateBuckets.set(key, recent)
      return false
    }
    recent.push(now)
    this.webhookRateBuckets.set(key, recent)
    return true
  }

  private async resolveEffectiveConditionTreeAsync(
    rule: StoredAutomationRule,
  ): Promise<{ ok: true; tree: FilterGroup } | { ok: false; reason: 'view_missing' }> {
    if (rule.conditionMode !== 'view_ref' || !rule.scopeViewId) {
      return { ok: true, tree: normalizeFilterGroup(rule.conditionTree) }
    }
    const savedViews = this.host.getSavedViews()
    if (!savedViews) return { ok: false, reason: 'view_missing' }
    const views = savedViews.clientViewsFor(rule.collectionPath, rule.runAsAccountId || undefined, rule.workspaceId)
    const found = views.find((v) => String(v.id) === rule.scopeViewId)
    if (!found) {
      return { ok: false, reason: 'view_missing' }
    }
    return { ok: true, tree: normalizeFilterGroup(found.filterTree) }
  }

  private async runAsContextAsync<T>(
    rule: StoredAutomationRule,
    nextCause: AutomationCauseContext,
    fn: () => Promise<T>,
  ): Promise<T> {
    const runBody = () =>
      runWithAutomationCause(nextCause, () =>
        runWithAgentCallChain({ chain: [], automationCause: nextCause }, () => fn()),
      )
    const withAccount = () => (rule.runAsAccountId ? runWithAccount(rule.runAsAccountId, runBody) : runBody())
    return rule.workspaceId ? runWithRequestWorkspace(rule.workspaceId, withAccount) : withAccount()
  }

  private async verifyRunAsCanReadRecordAsync(
    rule: StoredAutomationRule,
    record: DbRecord | undefined,
  ): Promise<boolean> {
    if (!record || !record.id) return true
    if (this.host.deviceWorkspace() || !this.host.authorization()) return true
    const account = getAccountPort(this.host.ctx)
    if (rule.workspaceId && rule.runAsAccountId && account?.store?.memberByIdAsync) {
      const member = await account.store.memberByIdAsync(rule.workspaceId, rule.runAsAccountId)
      if (!member) {
        await this.host.store.updateRuleAsync(rule.id, { status: 'paused_auth_revoked' }).catch(() => undefined)
        await this.notifySystemAlertAsync(
          rule,
          `自动化「${rule.name}」因成员权限变更已暂停`,
          `规则执行人 (${rule.runAsAccountId}) 已不在当前工作区中，已自动暂停该规则。`,
        )
        return false
      }
    }
    const visible = await this.host.access.visibleRecordsAsync(rule.collectionPath, [record], 'resource:read')
    return visible.length > 0
  }

  private async notifySystemAlertAsync(rule: StoredAutomationRule, title: string, body: string): Promise<void> {
    const notices = getNoticesPort(this.host.ctx)
    if (!notices?.push) return
    const targetAccount = rule.createdBy || rule.runAsAccountId || currentAccountId()
    try {
      await notices.push({
        kind: 'system',
        title,
        body,
        accountId: targetAccount || undefined,
        workspaceId: rule.workspaceId || undefined,
        sourceKey: `automation-alert:${rule.id}`,
      })
    } catch {
      /* ignore notice failures */
    }
  }

  async evaluateAndExecuteRuleAsync(
    rule: StoredAutomationRule,
    input: {
      triggerType: string
      eventId: string
      record?: DbRecord
      before?: DbRecord
      after?: DbRecord
      changedFields?: string[]
      actor?: { accountId?: string; name?: string }
      webhook?: { headers: Record<string, string>; body: unknown }
      cause?: AutomationCauseContext | null
      at?: number
      bypassCooldown?: boolean
      dryRun?: boolean
    },
  ): Promise<AutomationRunView | null> {
    const now = input.at ?? Date.now()
    const cause = input.cause ?? currentAutomationCause()
    const depth = cause ? cause.depth + 1 : 0
    const rootEventId = cause?.rootEventId || input.eventId
    const recordId = String(input.record?.id ?? '')

    if (cause && (cause.chainRuleIds.includes(rule.id) || depth > MAX_AUTOMATION_DEPTH)) {
      const reason = cause.chainRuleIds.includes(rule.id)
        ? `拦截自触发/环路: ${[...cause.chainRuleIds, rule.id].join(' → ')}`
        : `超过最大级联深度 (${MAX_AUTOMATION_DEPTH})`
      return this.host.store.createRunAsync({
        automationId: rule.id,
        workspaceId: rule.workspaceId,
        collectionPath: rule.collectionPath,
        triggerType: input.triggerType,
        triggerRecordId: recordId,
        triggerPayload: { recordId, chain: [...cause.chainRuleIds, rule.id] },
        causeRootEventId: rootEventId,
        causeDepth: depth,
        status: 'skipped_loop',
        errorMessage: reason,
        startedAt: now,
        finishedAt: now,
        durationMs: 0,
      })
    }

    const nextCause: AutomationCauseContext = {
      rootEventId,
      depth,
      chainRuleIds: [...(cause?.chainRuleIds ?? []), rule.id],
    }

    return this.runAsContextAsync(rule, nextCause, async () => {
      if (!input.dryRun && input.record) {
        const readable = await this.verifyRunAsCanReadRecordAsync(rule, input.record)
        if (!readable) return null
      }

      const resolvedCond = await this.resolveEffectiveConditionTreeAsync(rule)
      if (!resolvedCond.ok) {
        await this.host.store.updateRuleAsync(rule.id, { status: 'paused_view_missing' }).catch(() => undefined)
        await this.notifySystemAlertAsync(
          rule,
          `自动化「${rule.name}」已自动暂停`,
          `绑定的视图 (${rule.scopeViewId}) 已不存在或不可见，为避免全表误触发已暂停该规则。`,
        )
        return null
      }

      const spec = this.host.collection(rule.collectionPath)
      const schema = spec ? schemaFor(spec) : undefined
      const packs = this.host.tags.hasSqlDriver() ? await this.host.tags.listAsync() : this.host.tags.list()
      const condTree = resolvedCond.tree
      const hasCondition = countFilterRules(condTree) > 0

      const changedFields = diffChangedFields(input.before, input.after, input.changedFields)
      if (input.triggerType === 'record.updated' && rule.trigger.type === 'record.updated') {
        if (rule.trigger.watchFields?.length) {
          const watched = rule.trigger.watchFields
          const anyWatchedChanged = watched.some((field) => {
            if (changedFields.includes(field)) return true
            if (field.startsWith('tag::')) {
              return !stableEqual(
                input.before ? readTagFieldValue(input.before, field) : undefined,
                input.after ? readTagFieldValue(input.after, field) : undefined,
              )
            }
            return false
          })
          if (!anyWatchedChanged) return null
        }
        if (rule.trigger.transition) {
          if (!matchesFieldTransition(rule.trigger.transition, input.before, input.after)) {
            return null
          }
        }
        if (hasCondition && input.after) {
          const afterMatched = matchFilterNode(input.after, condTree, schema, packs)
          if (!afterMatched) return null
          if (
            rule.trigger.onlyWhenMatchedChanged !== false &&
            input.before &&
            !rule.trigger.watchFields?.length &&
            !rule.trigger.transition
          ) {
            const beforeMatched = matchFilterNode(input.before, condTree, schema, packs)
            if (beforeMatched) return null
          }
        }
      } else if (hasCondition && input.record) {
        const matched = matchFilterNode(input.record, condTree, schema, packs)
        if (!matched) {
          if (!input.dryRun) return null
          return this.host.store.createRunAsync({
            automationId: rule.id,
            workspaceId: rule.workspaceId,
            collectionPath: rule.collectionPath,
            triggerType: input.triggerType,
            triggerRecordId: recordId,
            triggerPayload: { record: input.record },
            causeRootEventId: rootEventId,
            causeDepth: depth,
            status: 'skipped_condition',
            errorMessage: '测试记录未满足当前筛选条件',
            startedAt: now,
            finishedAt: now,
            durationMs: 0,
          })
        }
      }

      if (!input.bypassCooldown && !input.dryRun && rule.cooldownSec > 0 && recordId) {
        const cdKey = `${rule.id}\t${rule.collectionPath}\t${recordId}`
        const last = this.cooldowns.get(cdKey) ?? 0
        if (now - last < rule.cooldownSec * 1000) {
          return this.host.store.createRunAsync({
            automationId: rule.id,
            workspaceId: rule.workspaceId,
            collectionPath: rule.collectionPath,
            triggerType: input.triggerType,
            triggerRecordId: recordId,
            triggerPayload: { recordId },
            causeRootEventId: rootEventId,
            causeDepth: depth,
            status: 'skipped_cooldown',
            errorMessage: `冷却窗口内跳过 (${rule.cooldownSec}s)`,
            startedAt: now,
            finishedAt: now,
            durationMs: 0,
          })
        }
        this.cooldowns.set(cdKey, now)
      }

      if (!input.dryRun && !this.checkRateLimit(rule, now)) {
        await this.host.store.updateRuleAsync(rule.id, { status: 'paused_circuit_broken' }).catch(() => undefined)
        await this.notifySystemAlertAsync(
          rule,
          `自动化「${rule.name}」触发频率超限已熔断`,
          `规则在 1 分钟内触发过于频繁，已自动暂停以保护工作区资源。请排查是否存在间接循环后重新启用。`,
        )
        return null
      }

      const templateCtx = buildTemplateContext({
        rule,
        triggerType: input.triggerType,
        record: input.record,
        before: input.before,
        changedFields,
        actor: input.actor,
        webhook: input.webhook,
        triggeredAt: now,
      })

      const triggerSnapshot: Record<string, unknown> = {
        triggerType: input.triggerType,
        recordId,
        ...(input.record ? { record: input.record } : {}),
        ...(changedFields.length ? { changedFields } : {}),
        ...(input.webhook ? { webhookBody: input.webhook.body } : {}),
      }

      const run = await this.host.store.createRunAsync({
        automationId: rule.id,
        workspaceId: rule.workspaceId,
        collectionPath: rule.collectionPath,
        triggerType: input.triggerType,
        triggerRecordId: recordId,
        triggerPayload: triggerSnapshot,
        causeRootEventId: rootEventId,
        causeDepth: depth,
        status: 'running',
        startedAt: now,
      })

      const started = Date.now()
      let okCount = 0
      let failCount = 0
      let hasDeadLetter = false
      let firstError = ''
      const stepLogs = []

      for (let i = 0; i < rule.actions.length; i += 1) {
        const action = rule.actions[i]!
        const stepStart = Date.now()
        try {
          const result = await this.executeActionAsync(rule, action, templateCtx, {
            dryRun: Boolean(input.dryRun),
            runId: run.id,
            stepIndex: i,
          })
          const stepDur = Date.now() - stepStart
          const stepLog = await this.host.store.insertStepLogAsync({
            runId: run.id,
            stepIndex: i,
            actionType: action.type,
            status: result.ok ? 'succeeded' : result.deadLetter ? 'dead_letter' : 'failed',
            attempt: result.attempts ?? 1,
            input: result.inputPreview,
            output: result.output,
            errorMessage: result.error ?? '',
            durationMs: stepDur,
          })
          stepLogs.push(stepLog)
          if (result.ok) {
            okCount += 1
          } else {
            failCount += 1
            if (result.deadLetter) hasDeadLetter = true
            if (!firstError && result.error) firstError = result.error
          }
        } catch (err) {
          const msg = err instanceof Error ? err.message : String(err)
          failCount += 1
          if (!firstError) firstError = msg
          const stepLog = await this.host.store.insertStepLogAsync({
            runId: run.id,
            stepIndex: i,
            actionType: action.type,
            status: 'failed',
            attempt: 1,
            input: { type: action.type },
            output: {},
            errorMessage: msg,
            durationMs: Date.now() - stepStart,
          })
          stepLogs.push(stepLog)
        }
      }

      const finalStatus: AutomationRunStatus =
        failCount === 0
          ? 'succeeded'
          : hasDeadLetter
            ? 'dead_letter'
            : okCount > 0
              ? 'partial_failed'
              : 'failed'
      const totalDuration = Date.now() - started
      const finishedAt = Date.now()
      await this.host.store.finishRunAsync(run.id, {
        status: finalStatus,
        errorMessage: firstError,
        durationMs: totalDuration,
        finishedAt,
      })

      if (!input.dryRun) {
        const { circuitBroken } = await this.host.store.recordRunOutcomeAsync(rule, finalStatus)
        if (circuitBroken) {
          await this.notifySystemAlertAsync(
            rule,
            `自动化「${rule.name}」连续失败已熔断`,
            `规则连续多次执行失败（最近错误：${firstError || finalStatus}），已自动暂停。`,
          )
        }
      }

      return {
        ...run,
        status: finalStatus,
        errorMessage: firstError,
        durationMs: totalDuration,
        finishedAt,
        steps: stepLogs,
      }
    })
  }

  private async executeActionAsync(
    rule: StoredAutomationRule,
    action: AutomationAction,
    context: Record<string, unknown>,
    meta: { dryRun: boolean; runId: string; stepIndex: number },
  ): Promise<{
    ok: boolean
    deadLetter?: boolean
    attempts?: number
    inputPreview: Record<string, unknown>
    output: Record<string, unknown>
    error?: string
  }> {
    if (action.type === 'agent.send') {
      const text = renderAutomationTemplate(action.promptTemplate, context).trim()
      const inputPreview = { targetAgentId: action.targetAgentId, text: text.slice(0, 500) }
      if (meta.dryRun) {
        return { ok: true, inputPreview, output: { dryRun: true, targetAgentId: action.targetAgentId } }
      }
      if (action.busyPolicy === 'skip_if_busy') {
        try {
          const current = (await this.host.read(`/agents/${action.targetAgentId}`)) as {
            value?: { activityState?: string }
          }
          if (current?.value?.activityState === 'working') {
            return {
              ok: true,
              inputPreview,
              output: { agentId: action.targetAgentId, skipped: 'agent_busy' },
            }
          }
        } catch {
          /* proceed to send if read check fails */
        }
      }
      const res = await this.host.action(`/agents/${action.targetAgentId}`, 'send', { text, wait: false })
      return {
        ok: true,
        inputPreview,
        output: { agentId: action.targetAgentId, path: `/agents/${action.targetAgentId}`, result: res ?? { ok: true } },
      }
    }

    if (action.type === 'agent.spawn') {
      const title = renderAutomationTemplate(action.titleTemplate, context).trim() || `自动化任务 (${rule.name})`
      const text = renderAutomationTemplate(action.promptTemplate, context).trim()
      const inputPreview = {
        title,
        ...(action.templateRef ? { templateRef: action.templateRef } : {}),
        ...(action.parentAgentId ? { parentAgentId: action.parentAgentId } : {}),
        text: text.slice(0, 500),
      }
      if (meta.dryRun) {
        return { ok: true, inputPreview, output: { dryRun: true, title } }
      }
      const payload: Record<string, unknown> = {
        title,
        ...(action.templateRef ? { templateId: action.templateRef } : {}),
        ...(action.parentAgentId ? { parentAgentId: action.parentAgentId } : {}),
      }
      const created = (await this.host.create('/agents', [payload], {
        scope: action.recordScope ?? 'personal',
      })) as { items?: Array<{ path?: string; value?: { id?: string; title?: string } }> }
      const newId = String(created?.items?.[0]?.value?.id ?? '').trim()
      if (!newId) throw new Error('agent.spawn failed: no agent id returned')
      if (text) {
        await this.host.action(`/agents/${newId}`, 'send', { text, wait: false })
      }
      return {
        ok: true,
        inputPreview,
        output: { agentId: newId, path: `/agents/${newId}`, title },
      }
    }

    if (action.type === 'record.update') {
      const record = (context.record ?? {}) as Record<string, unknown>
      const recordId = String(record.id ?? '').trim()
      if (!recordId) throw new Error('record.update requires a trigger record')
      const renderedPatch = renderAutomationValue(action.patch, context) as Record<string, unknown>
      const targetPath = `${rule.collectionPath}/${recordId}`
      const inputPreview = { targetPath, patch: renderedPatch }
      if (meta.dryRun) {
        return { ok: true, inputPreview, output: { dryRun: true, targetPath } }
      }
      await this.host.update(targetPath, renderedPatch)
      return { ok: true, inputPreview, output: { updatedPath: targetPath } }
    }

    if (action.type === 'record.create') {
      const renderedFields = renderAutomationValue(action.fields, context) as Record<string, unknown>
      const body = action.bodyTemplate ? renderAutomationTemplate(action.bodyTemplate, context) : undefined
      const row = body !== undefined ? { ...renderedFields, content: body } : renderedFields
      const inputPreview = { targetCollection: action.targetCollection, fields: renderedFields }
      if (meta.dryRun) {
        return { ok: true, inputPreview, output: { dryRun: true, targetCollection: action.targetCollection } }
      }
      const created = (await this.host.create(action.targetCollection, [row], {
        scope: action.recordScope ?? 'personal',
      })) as { items?: Array<{ path?: string; value?: { id?: string } }> }
      const first = created?.items?.[0]
      return {
        ok: true,
        inputPreview,
        output: { createdPath: first?.path ?? action.targetCollection, recordId: first?.value?.id ?? '' },
      }
    }

    if (action.type === 'notice.send') {
      const title = renderAutomationTemplate(action.titleTemplate, context).trim() || rule.name
      const body = action.bodyTemplate ? renderAutomationTemplate(action.bodyTemplate, context).trim() : ''
      const href = action.hrefTemplate ? renderAutomationTemplate(action.hrefTemplate, context).trim() : ''
      const recipients = this.resolveNoticeRecipients(rule, action, context)
      const inputPreview = { recipients, title, body: body.slice(0, 300), ...(href ? { href } : {}) }
      if (meta.dryRun) {
        return { ok: true, inputPreview, output: { dryRun: true, recipientsCount: recipients.length } }
      }
      const notices = getNoticesPort(this.host.ctx)
      if (!notices?.push) {
        return { ok: true, inputPreview, output: { delivered: 0, skipped: 'notices_service_unavailable' } }
      }
      let delivered = 0
      for (const accountId of recipients) {
        await notices.push({
          kind: 'system',
          title,
          body,
          ...(href ? { href } : {}),
          accountId: accountId || undefined,
          workspaceId: rule.workspaceId || undefined,
          sourceKey: `automation:${rule.id}:${meta.runId}`,
        })
        delivered += 1
      }
      return { ok: true, inputPreview, output: { delivered } }
    }

    if (action.type === 'webhook.post') {
      const renderedUrl = renderAutomationTemplate(action.url, context).trim()
      const renderedBody = action.bodyTemplate
        ? renderAutomationJsonTemplate(action.bodyTemplate, context)
        : JSON.stringify({
            event: (context.trigger as { type?: string } | undefined)?.type ?? rule.triggerType,
            automation: context.automation,
            record: context.record,
            diff: context.diff,
            trigger: context.trigger,
          })
      const headers: Record<string, string> = {}
      const redactedHeaders: Record<string, string> = {}
      for (const h of action.headers ?? []) {
        const val = renderAutomationTemplate(h.value, context)
        headers[h.key] = val
        redactedHeaders[h.key] = h.secret ? '••••' : val
      }
      const inputPreview = {
        url: renderedUrl,
        method: action.method ?? 'POST',
        headers: redactedHeaders,
        bodyPreview: renderedBody.slice(0, 1000),
      }
      if (meta.dryRun) {
        return { ok: true, inputPreview, output: { dryRun: true, url: renderedUrl } }
      }
      const isCloudMultiTenant = getRuntimeCapabilities().isMultiTenant && !this.host.deviceWorkspace()
      const allowPrivate = !isCloudMultiTenant && action.allowPrivateUrl === true
      const delivery = await deliverOutboundWebhook({
        url: renderedUrl,
        method: action.method ?? 'POST',
        headers,
        body: renderedBody,
        event: rule.triggerType,
        deliveryId: `${meta.runId}_${meta.stepIndex}`,
        workspaceId: rule.workspaceId,
        signingSecret: action.signingSecret,
        timeoutMs: action.timeoutMs,
        allowPrivate,
        requireHttps: isCloudMultiTenant && getRuntimePolicy().enforceTenantQuotas,
        transport: this.host.outboundTransport,
      })
      return {
        ok: delivery.ok,
        deadLetter: !delivery.ok,
        attempts: delivery.attempts,
        inputPreview,
        output: {
          httpStatus: delivery.status,
          attempts: delivery.attempts,
          responsePreview: delivery.responsePreview.slice(0, 1000),
        },
        ...(delivery.error ? { error: delivery.error } : {}),
      }
    }

    return { ok: false, inputPreview: {}, output: {}, error: 'unsupported action type' }
  }

  private resolveNoticeRecipients(
    rule: StoredAutomationRule,
    action: Extract<AutomationAction, { type: 'notice.send' }>,
    context: Record<string, unknown>,
  ): string[] {
    if (action.recipientMode === 'specific_accounts' && action.accountIds?.length) {
      return action.accountIds
    }
    if (action.recipientMode === 'record_owner') {
      const rec = (context.record ?? {}) as { createdBy?: { accountId?: string } }
      const ownerId = String(rec.createdBy?.accountId ?? '').trim()
      if (ownerId) return [ownerId]
    }
    const fallback = rule.createdBy || rule.runAsAccountId || currentAccountId()
    return [fallback]
  }

  async handleInboundWebhookAsync(input: {
    token: string
    headers: Record<string, string | string[] | undefined>
    rawBody: string
  }): Promise<{
    status: number
    body: Record<string, unknown>
  }> {
    if (Buffer.byteLength(input.rawBody, 'utf8') > MAX_WEBHOOK_BODY_BYTES) {
      return { status: 413, body: { error: `payload exceeds limit (${MAX_WEBHOOK_BODY_BYTES} bytes)` } }
    }
    const webhook = await this.host.store.findWebhookByTokenAsync(input.token)
    if (!webhook) {
      return { status: 404, body: { error: 'invalid webhook token' } }
    }
    const rule = await this.host.store.getRuleAsync(webhook.automationId)
    if (!rule || rule.triggerType !== 'webhook.received') {
      return { status: 404, body: { error: 'automation not found' } }
    }
    if (rule.status !== 'enabled') {
      return { status: 403, body: { error: `automation is not enabled (${rule.status})` } }
    }
    if (!this.checkInboundWebhookRateLimit(webhook.workspaceId, webhook.id, Date.now())) {
      return { status: 429, body: { error: 'webhook rate limit exceeded' } }
    }

    const normHeaders: Record<string, string> = {}
    for (const [k, v] of Object.entries(input.headers)) {
      normHeaders[k.toLowerCase()] = Array.isArray(v) ? String(v[0] ?? '') : String(v ?? '')
    }

    let parsedBody: unknown = {}
    if (input.rawBody.trim()) {
      try {
        parsedBody = JSON.parse(input.rawBody) as unknown
      } catch {
        parsedBody = { raw: input.rawBody }
      }
    }

    if (
      webhook.signaturePreset === 'feishu' &&
      parsedBody &&
      typeof parsedBody === 'object' &&
      (parsedBody as Record<string, unknown>).type === 'url_verification' &&
      typeof (parsedBody as Record<string, unknown>).challenge === 'string'
    ) {
      return { status: 200, body: { challenge: (parsedBody as Record<string, unknown>).challenge } }
    }

    if (webhook.authMode === 'bearer_header') {
      const headerName = (
        rule.trigger.type === 'webhook.received' && rule.trigger.headerName
          ? rule.trigger.headerName
          : 'x-webhook-secret'
      ).toLowerCase()
      const provided = normHeaders[headerName] || normHeaders.authorization?.replace(/^Bearer\s+/i, '') || ''
      if (!webhook.secret || !provided || !constantTimeEquals(provided, webhook.secret)) {
        return { status: 401, body: { error: 'invalid webhook secret header' } }
      }
    } else if (webhook.authMode === 'hmac_sha256') {
      const ok = this.verifyInboundHmac(webhook.signaturePreset, webhook.secret, normHeaders, input.rawBody)
      if (!ok.valid) {
        return { status: 401, body: { error: ok.error } }
      }
    }

    const idemKey = normHeaders['x-idempotency-key'] || normHeaders['x-github-delivery'] || ''
    if (idemKey) {
      const now = Date.now()
      const cacheKey = `${webhook.id}\t${idemKey}`
      const exp = this.idempotencyCache.get(cacheKey)
      if (exp && exp > now) {
        return { status: 200, body: { ok: true, deduplicated: true, idempotencyKey: idemKey } }
      }
      this.idempotencyCache.set(cacheKey, now + IDEMPOTENCY_TTL_MS)
      if (this.idempotencyCache.size > 4096) {
        for (const [k, v] of this.idempotencyCache) {
          if (v <= now) this.idempotencyCache.delete(k)
        }
      }
    }

    await this.host.store.touchWebhookUsedAsync(webhook.id)

    const eventId = allocateRecordId()
    const webhookCtx = { headers: normHeaders, body: parsedBody }
    let record: DbRecord | undefined

    if (
      rule.trigger.type === 'webhook.received' &&
      (rule.trigger.ingestMode === 'create_record' || rule.trigger.ingestMode === 'upsert_record')
    ) {
      const tempCtx = buildTemplateContext({
        rule,
        triggerType: 'webhook.received',
        webhook: webhookCtx,
        triggeredAt: Date.now(),
      })
      const mapped: Record<string, unknown> = {}
      for (const [field, tpl] of Object.entries(rule.trigger.fieldMapping ?? {})) {
        mapped[field] = renderAutomationValue(tpl, tempCtx)
      }
      if (rule.trigger.bodyTemplate) {
        mapped.content = renderAutomationTemplate(rule.trigger.bodyTemplate, tempCtx)
      }
      const nextCause: AutomationCauseContext = { rootEventId: eventId, depth: 0, chainRuleIds: [rule.id] }
      record = await this.runAsContextAsync(rule, nextCause, async () => {
        if (
          rule.trigger.type === 'webhook.received' &&
          rule.trigger.ingestMode === 'upsert_record' &&
          rule.trigger.upsertKeyField
        ) {
          const keyField = rule.trigger.upsertKeyField
          const keyVal = mapped[keyField]
          if (keyVal !== undefined && keyVal !== '') {
            const existingList = (await this.host.list(
              rule.collectionPath,
              { [keyField]: String(keyVal) },
              { limit: 1, offset: 0 },
            )) as { items?: DbRecord[] }
            const hit = existingList?.items?.[0]
            if (hit?.id) {
              const updated = (await this.host.update(`${rule.collectionPath}/${hit.id}`, mapped)) as {
                value?: DbRecord
              }
              return updated?.value ?? hit
            }
          }
        }
        const created = (await this.host.create(rule.collectionPath, [mapped], {
          scope: rule.scope === 'workspace' ? 'workspace' : 'personal',
        })) as { items?: Array<{ value?: DbRecord }> }
        return created?.items?.[0]?.value
      })
    }

    const run = await this.evaluateAndExecuteRuleAsync(rule, {
      triggerType: 'webhook.received',
      eventId,
      record,
      webhook: webhookCtx,
      bypassCooldown: true,
    })

    return {
      status: 200,
      body: {
        ok: true,
        runId: run?.id ?? '',
        status: run?.status ?? 'skipped',
        ...(record?.id ? { recordId: record.id, recordPath: `${rule.collectionPath}/${record.id}` } : {}),
      },
    }
  }

  private verifyInboundHmac(
    preset: string,
    secret: string,
    headers: Record<string, string>,
    rawBody: string,
  ): { valid: true } | { valid: false; error: string } {
    if (!secret) return { valid: false, error: 'webhook secret not configured' }
    if (preset === 'github') {
      const sig = headers['x-hub-signature-256'] || ''
      if (!sig.startsWith('sha256=')) return { valid: false, error: 'missing X-Hub-Signature-256' }
      const expected = `sha256=${createHmac('sha256', secret).update(rawBody).digest('hex')}`
      return constantTimeEquals(sig, expected) ? { valid: true } : { valid: false, error: 'invalid github signature' }
    }
    if (preset === 'feishu') {
      const ts = headers['x-lark-request-timestamp'] || ''
      const nonce = headers['x-lark-request-nonce'] || ''
      const sig = headers['x-lark-signature'] || ''
      if (!ts || !sig) return { valid: false, error: 'missing feishu signature headers' }
      const tsNum = Number(ts)
      if (!Number.isFinite(tsNum) || Math.abs(Math.floor(Date.now() / 1000) - tsNum) > WEBHOOK_REPLAY_WINDOW_SEC) {
        return { valid: false, error: 'feishu timestamp out of replay window' }
      }
      const expected = createHmac('sha256', `${ts}${nonce}${secret}`).update(rawBody).digest('hex')
      return constantTimeEquals(sig, expected) ? { valid: true } : { valid: false, error: 'invalid feishu signature' }
    }
    const tsRaw = headers['x-biu-timestamp'] || ''
    const sig = headers['x-biu-signature-256'] || headers['x-webhook-signature'] || ''
    if (!sig) return { valid: false, error: 'missing X-BIU-Signature-256' }
    if (tsRaw) {
      const tsSec = Number(tsRaw)
      if (!Number.isFinite(tsSec) || Math.abs(Math.floor(Date.now() / 1000) - tsSec) > WEBHOOK_REPLAY_WINDOW_SEC) {
        return { valid: false, error: 'webhook timestamp expired' }
      }
      const expected = `sha256=${createHmac('sha256', secret).update(`${tsSec}.${rawBody}`).digest('hex')}`
      return constantTimeEquals(sig, expected) ? { valid: true } : { valid: false, error: 'invalid HMAC signature' }
    }
    const expected = `sha256=${createHmac('sha256', secret).update(rawBody).digest('hex')}`
    return constantTimeEquals(sig, expected) ? { valid: true } : { valid: false, error: 'invalid HMAC signature' }
  }

  async testRuleAsync(
    rule: StoredAutomationRule,
    opts?: { recordId?: string; samplePayload?: Record<string, unknown>; dryRun?: boolean },
  ): Promise<AutomationRunView | null> {
    let record: DbRecord | undefined
    if (opts?.recordId) {
      const got = (await this.host.read(`${rule.collectionPath}/${opts.recordId}`)) as { value?: DbRecord }
      record = got?.value
    } else if (rule.triggerType !== 'webhook.received') {
      const listed = (await this.host.list(rule.collectionPath, undefined, { limit: 1, offset: 0 })) as {
        items?: DbRecord[]
      }
      record = listed?.items?.[0]
    }
    return this.evaluateAndExecuteRuleAsync(rule, {
      triggerType: rule.triggerType,
      eventId: allocateRecordId(),
      record: record ?? { id: 'sample_record', title: '测试示例记录' },
      webhook:
        rule.triggerType === 'webhook.received'
          ? { headers: {}, body: opts?.samplePayload ?? { title: 'Webhook 测试事件', status: 'open' } }
          : undefined,
      bypassCooldown: true,
      dryRun: opts?.dryRun !== false,
    })
  }

  async replayRunAsync(rule: StoredAutomationRule, runId: string): Promise<AutomationRunView | null> {
    const prev = await this.host.store.getRunAsync(runId)
    if (!prev || prev.automationId !== rule.id) {
      throw new Error(`unknown run: ${runId}`)
    }
    const payload = prev.triggerPayload ?? {}
    let record = payload.record as DbRecord | undefined
    if (!record && prev.triggerRecordId) {
      try {
        const got = (await this.host.read(`${rule.collectionPath}/${prev.triggerRecordId}`)) as { value?: DbRecord }
        record = got?.value
      } catch {
        /* record may have been deleted; proceed with snapshot */
      }
    }
    return this.evaluateAndExecuteRuleAsync(rule, {
      triggerType: prev.triggerType || rule.triggerType,
      eventId: allocateRecordId(),
      record,
      webhook: payload.webhookBody !== undefined ? { headers: {}, body: payload.webhookBody } : undefined,
      bypassCooldown: true,
      dryRun: false,
    })
  }
}
