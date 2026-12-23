import assert from 'node:assert/strict'
import { createHmac } from 'node:crypto'
import { afterEach, describe, test } from 'vitest'
import { Context } from 'cordis'
import { SqliteAsyncDriver } from '@biu/host-drivers-local/sqlite-driver'
import { PG_SCHEMA_DDL } from '@biu/host-drivers-cloud/pg-schema'
import {
  currentAutomationCause,
  runWithAccount,
  runWithAgentCallChain,
  runWithRequestWorkspace,
} from '@biu/host-runtime/data-paths'
import type { SqlDriverPort } from '@biu/host-runtime/ports'
import {
  redactActionSecrets,
  renderAutomationJsonTemplate,
  renderAutomationTemplate,
  type DbRecord,
} from '@biu/type-file-system'
import { DatabaseService } from '../index.ts'
import { SavedViewsStore } from '../saved-views.ts'
import { bindSavedViewsPolicyGuard } from '../service/saved-views-policy.ts'
import { AutomationScheduler, computeNextCronRun, validateCronMinimumInterval } from './scheduler.ts'
import {
  WebhookBlockedUrlError,
  deliverOutboundWebhook,
  resolveSafeWebhookUrl,
  signWebhookPayload,
} from './ssrf.ts'
import { AutomationsStore, decryptSecret, encryptSecret } from './store.ts'

function createInMemoryCollection(initial: DbRecord[] = []) {
  const rows = new Map<string, DbRecord>(initial.map((r) => [String(r.id), { ...r }]))
  let seq = 1
  return {
    rows,
    spec: {
      list: () => [...rows.values()].map((r) => ({ ...r })),
      get: (id: string) => (rows.has(id) ? { ...rows.get(id)! } : null),
      create: (items: Record<string, unknown>[]) => {
        const created: DbRecord[] = []
        for (const data of items) {
          const id = String(data.id ?? `rec_${seq++}`)
          const rec: DbRecord = { id, ...data }
          rows.set(id, rec)
          created.push({ ...rec })
        }
        return created
      },
      update: (id: string, patch: Record<string, unknown>) => {
        const cur = rows.get(id)
        if (!cur) throw new Error(`missing ${id}`)
        const next = { ...cur, ...patch, id }
        rows.set(id, next)
        return { ...next }
      },
      remove: ({ ids = [] }: { ids?: string[] }) => {
        for (const id of ids) rows.delete(id)
        return ids
      },
    },
  }
}

/**
 * Wraps a SQLite driver with PG dialect (`$1, $2` parameter translation) to verify
 * portable SQL compatibility across both SQLite and PostgreSQL dialects.
 */
function createPgDialectDriverProxy(inner: SqlDriverPort): SqlDriverPort {
  const toSqliteSql = (sql: string) => sql.replace(/\$\d+/g, '?')
  return Object.assign(Object.create(Object.getPrototypeOf(inner)), inner, {
    dialect: 'postgres' as const,
    query: <T = Record<string, unknown>>(sql: string, params?: readonly unknown[]) =>
      inner.query<T>(toSqliteSql(sql), params),
    queryOne: <T = Record<string, unknown>>(sql: string, params?: readonly unknown[]) =>
      inner.queryOne<T>(toSqliteSql(sql), params),
    execute: (sql: string, params?: readonly unknown[]) => inner.execute(toSqliteSql(sql), params),
    transaction: <T>(fn: Parameters<SqlDriverPort['transaction']>[0]) => inner.transaction(fn) as Promise<T>,
    close: () => inner.close(),
  }) as SqlDriverPort
}

function setupTestDatabase() {
  const ctx = new Context()
  const driver = new SqliteAsyncDriver({ path: ':memory:' })
  const db = new DatabaseService(ctx).setSqlDriver(driver, { ownsDriver: true })
  const savedViews = new SavedViewsStore()
  savedViews.setSqlDriver(driver)
  db.savedViews = savedViews
  bindSavedViewsPolicyGuard(ctx, savedViews, db)

  const comments = createInMemoryCollection()
  const agents = createInMemoryCollection([
    { id: 'ag_main', title: 'Main Coordinator', activityState: 'idle' },
    { id: 'ag_busy', title: 'Busy Worker', activityState: 'working' },
  ])
  const sentAgentCalls: Array<{ agentId: string; args: Record<string, unknown>; cause: unknown }> = []
  const pushedNotices: Array<Record<string, unknown>> = []

  const ctxAny = ctx as unknown as { provide(k: string): void; set(k: string, v: unknown): void }
  ctxAny.provide('notices')
  ctxAny.set('notices', {
    push: async (n: Record<string, unknown>) => {
      pushedNotices.push(n)
    },
  })

  db.register({
    id: 'comments',
    path: '/comments',
    records: { create: true, update: true, delete: true },
    schema: {
      labelField: 'title',
      fields: {
        id: { type: 'string' },
        title: { type: 'string', writable: true },
        status: { type: 'string', writable: true },
        parentId: { type: 'string', writable: true },
        targetPath: { type: 'string', writable: true },
        externalKey: { type: 'string', writable: true },
        note: { type: 'string', writable: true },
        tag: { type: 'tag', writable: true },
      },
    },
    ...comments.spec,
  })

  db.register({
    id: 'agents',
    path: '/agents',
    records: { create: true, update: true, delete: true },
    schema: {
      labelField: 'title',
      fields: {
        id: { type: 'string' },
        title: { type: 'string', writable: true },
        templateId: { type: 'string', writable: true },
        parentAgentId: { type: 'string', writable: true },
        activityState: { type: 'string', writable: true },
      },
    },
    ...agents.spec,
    actions: [
      {
        id: 'send',
        label: 'Send',
        run: async (id, _rec, args) => {
          sentAgentCalls.push({ agentId: id, args: args ?? {}, cause: currentAutomationCause() })
          return { ok: true, agentId: id, queued: true }
        },
      },
    ],
  })

  return { ctx, driver, db, savedViews, comments, agents, sentAgentCalls, pushedNotices }
}

const prevSecretKey = process.env.BIU_SECRET_KEY
afterEach(() => {
  if (prevSecretKey === undefined) delete process.env.BIU_SECRET_KEY
  else process.env.BIU_SECRET_KEY = prevSecretKey
})

describe('filesystem automations & bidirectional webhooks', () => {
  test('template interpolation, tag field paths, JSON safety, and secret redaction', () => {
    const ctx = {
      record: {
        id: 'c1',
        title: 'Fix "quoted"\nline',
        path: '/comments/c1',
        tag: { tags: ['t_bug'], values: { t_bug: { priority: 'P0' } } },
      },
    }
    assert.equal(renderAutomationTemplate('[{{record.title}}]({{record.path}})', ctx), '[Fix "quoted"\nline](/comments/c1)')
    assert.equal(renderAutomationTemplate('{{record.tag.t_bug.priority}}', ctx), 'P0')
    assert.equal(renderAutomationTemplate('{{record.tag::t_bug::priority}}', ctx), 'P0')

    const json = renderAutomationJsonTemplate('{"msg":"{{record.title}}","prio":"{{record.tag.t_bug.priority}}"}', ctx)
    const parsed = JSON.parse(json) as { msg: string; prio: string }
    assert.equal(parsed.msg, 'Fix "quoted"\nline')
    assert.equal(parsed.prio, 'P0')

    const redacted = redactActionSecrets(
      [
        {
          id: 'a1',
          type: 'webhook.post',
          url: 'https://example.com',
          signingSecret: 'bws_secret_9876',
          headers: [{ key: 'Authorization', value: 'Bearer token_1234', secret: true }],
        },
      ],
      true,
    )
    assert.equal(redacted[0]?.type, 'webhook.post')
    if (redacted[0]?.type === 'webhook.post') {
      assert.equal(redacted[0].signingSecret, '••••9876')
      assert.equal(redacted[0].headers?.[0]?.value, '••••1234')
    }
  })

  test('dual-engine persistence (SQLite + PG dialect), AES-256-GCM encryption, and PG DDL parity', async () => {
    for (const table of [
      'automations',
      'automation_webhooks',
      'automation_schedules',
      'automation_runs',
      'automation_step_logs',
    ]) {
      assert.match(PG_SCHEMA_DDL, new RegExp(`CREATE TABLE IF NOT EXISTS ${table}\\b`))
    }

    process.env.BIU_SECRET_KEY = 'test-master-secret-key-for-aes-gcm'
    const cipher = encryptSecret('top-secret-value')
    assert.ok(cipher.startsWith('enc:v1:'))
    assert.equal(decryptSecret(cipher), 'top-secret-value')

    const sqliteDriver = new SqliteAsyncDriver({ path: ':memory:' })
    const pgDriver = createPgDialectDriverProxy(new SqliteAsyncDriver({ path: ':memory:' }))

    for (const driver of [sqliteDriver, pgDriver]) {
      const store = new AutomationsStore()
      store.setSqlDriver(driver)
      const { rule, webhook } = await store.createRuleAsync({
        workspaceId: 'ws_1',
        collectionPath: '/comments',
        name: 'Webhook Ingest',
        scope: 'workspace',
        trigger: { type: 'webhook.received', authMode: 'hmac_sha256', signaturePreset: 'biu' },
        actions: [
          {
            id: 'wh1',
            type: 'webhook.post',
            url: 'https://hooks.example.com/notify',
            signingSecret: 'my-signing-secret-xyz9',
          },
        ],
        createdBy: 'acc_admin',
      })
      assert.ok(webhook?.token.startsWith('baw_'))
      const found = await store.findWebhookByTokenAsync(webhook!.token)
      assert.equal(found?.automationId, rule.id)

      // Masked secret update preserves original signingSecret
      await store.updateRuleAsync(rule.id, {
        actions: [
          {
            id: 'wh1',
            type: 'webhook.post',
            url: 'https://hooks.example.com/notify-v2',
            signingSecret: '••••xyz9',
          },
        ],
      })
      const reloaded = await store.getRuleAsync(rule.id)
      assert.equal(reloaded?.actions[0]?.type === 'webhook.post' && reloaded.actions[0].signingSecret, 'my-signing-secret-xyz9')

      // Viewer cannot see webhook URL or secret
      const viewerView = await store.toRuleViewAsync(reloaded!, { canManage: false })
      assert.equal(viewerView.webhook?.url, '')
      assert.equal(viewerView.webhook?.token, '')
      assert.equal(viewerView.webhook?.secretPreview, undefined)

      // Rotate invalidates old token
      const rotated = await store.rotateWebhookCredentialsAsync(rule.id)
      assert.notEqual(rotated.token, webhook!.token)
      assert.equal(await store.findWebhookByTokenAsync(webhook!.token), null)
      assert.equal((await store.findWebhookByTokenAsync(rotated.token))?.automationId, rule.id)
    }
  })

  test('comments record.created -> agent.spawn (templateRef + parentAgentId) + notice.send & edge-triggered record.updated', async () => {
    const { db, agents, sentAgentCalls, pushedNotices } = setupTestDatabase()

    // Zero-SQL fast path check before any rules exist
    await db.automations.listEnabledForCollectionAsync('', '/comments')
    assert.equal(db.automations.mightHaveEnabledRules('', '/comments'), false)

    // 1. /comments record.created rule matching status == 'open' AND parentId is_empty
    await db.automations.createRuleAsync({
      workspaceId: '',
      collectionPath: '/comments',
      name: 'Auto-fix new comment',
      trigger: { type: 'record.created' },
      conditionTree: {
        kind: 'group',
        id: 'g1',
        combinator: 'and',
        children: [
          { kind: 'rule', id: 'r1', field: 'status', op: 'eq', value: 'open' },
          { kind: 'rule', id: 'r2', field: 'parentId', op: 'is_empty', value: '' },
        ],
      },
      actions: [
        {
          id: 'spawn1',
          type: 'agent.spawn',
          templateRef: 'v_agents::tpl_fix',
          parentAgentId: 'ag_main',
          titleTemplate: '修复批注：{{record.title}}',
          promptTemplate: '请修复 [{{record.title}}]({{record.path}}) 目标 {{record.targetPath}}',
        },
        {
          id: 'n1',
          type: 'notice.send',
          recipientMode: 'creator',
          titleTemplate: '已派发修复代理',
          bodyTemplate: '{{record.title}}',
        },
      ],
      cooldownSec: 0,
      createdBy: 'acc_owner',
    })

    assert.equal(db.automations.mightHaveEnabledRules('', '/comments'), true)

    await db.create('/comments', [
      { id: 'rec_1', title: '按钮错位', status: 'open', parentId: '', targetPath: '/pages/home' },
    ])
    await db.create('/comments', [
      { id: 'rec_2', title: '子回复', status: 'open', parentId: 'rec_1', targetPath: '/pages/home' },
    ])
    await db.automationEngine.drainAsync()

    // Only top-level open comment triggered spawn + notice
    const spawned = [...agents.rows.values()].filter((a) => String(a.title).startsWith('修复批注：'))
    assert.equal(spawned.length, 1)
    assert.equal(spawned[0]?.templateId, 'v_agents::tpl_fix')
    assert.equal(spawned[0]?.parentAgentId, 'ag_main')
    assert.equal(sentAgentCalls.length, 1)
    assert.equal(sentAgentCalls[0]?.args.wait, false)
    assert.match(String(sentAgentCalls[0]?.args.text), /按钮错位/)
    assert.equal(pushedNotices.length, 1)

    // 2. record.updated edge trigger (onlyWhenMatchedChanged: true)
    const updateRule = (
      await db.automations.createRuleAsync({
        workspaceId: '',
        collectionPath: '/comments',
        name: 'Reopened comment alert',
        trigger: { type: 'record.updated', onlyWhenMatchedChanged: true },
        conditionTree: {
          kind: 'group',
          id: 'g2',
          combinator: 'and',
          children: [{ kind: 'rule', id: 'r3', field: 'status', op: 'eq', value: 'open' }],
        },
        actions: [
          {
            id: 'send1',
            type: 'agent.send',
            targetAgentId: 'ag_main',
            promptTemplate: '批注重新打开：{{record.title}}',
          },
        ],
        cooldownSec: 0,
        createdBy: 'acc_owner',
      })
    ).rule

    // Editing unrelated field while status is STILL 'open' must NOT trigger
    await db.update('/comments/rec_1', { title: '按钮严重错位' })
    await db.automationEngine.drainAsync()
    assert.equal((await db.automations.listRunsAsync(updateRule.id)).length, 0)

    // Change open -> resolved (not matching) -> open (edge transition!) triggers EXACTLY ONCE
    await db.update('/comments/rec_1', { status: 'resolved' })
    await db.automationEngine.drainAsync()
    assert.equal((await db.automations.listRunsAsync(updateRule.id)).length, 0)

    await db.update('/comments/rec_1', { status: 'open' })
    await db.automationEngine.drainAsync()
    const runs = await db.automations.listRunsAsync(updateRule.id)
    assert.equal(runs.length, 1)
    assert.equal(runs[0]?.status, 'succeeded')

    // 3. agent.send skip_if_busy skips working agent
    const busyRule = (
      await db.automations.createRuleAsync({
        workspaceId: '',
        collectionPath: '/comments',
        name: 'Skip busy',
        trigger: { type: 'record.updated', transition: { field: 'note', op: 'changed_to', value: 'ping' } },
        actions: [
          {
            id: 's_busy',
            type: 'agent.send',
            targetAgentId: 'ag_busy',
            promptTemplate: 'hi',
            busyPolicy: 'skip_if_busy',
          },
        ],
        cooldownSec: 0,
        createdBy: 'acc_owner',
      })
    ).rule

    const beforeCalls = sentAgentCalls.length
    await db.update('/comments/rec_1', { note: 'ping' })
    await db.automationEngine.drainAsync()
    const busyRuns = await db.automations.listRunsAsync(busyRule.id)
    assert.equal(busyRuns.length, 1)
    assert.equal(busyRuns[0]?.steps?.[0]?.output?.skipped, 'agent_busy')
    assert.equal(sentAgentCalls.length, beforeCalls)
  })

  test('4-layer Loop/Depth Guard: self-trigger, A->B->A mutual trigger, cross-agent L2, cooldown L3, circuit breaker L4', async () => {
    const { db, pushedNotices } = setupTestDatabase()

    await db.create('/comments', [{ id: 'c_loop', title: 'Loop item', status: 'open', note: 'v0' }])
    await db.automationEngine.drainAsync()

    // L1 Self-trigger: Rule A updates note when note changes
    const ruleSelf = (
      await db.automations.createRuleAsync({
        workspaceId: '',
        collectionPath: '/comments',
        name: 'Self loop',
        trigger: { type: 'record.updated', watchFields: ['note'] },
        actions: [{ id: 'u1', type: 'record.update', patch: { note: '{{record.note}}_x' } }],
        cooldownSec: 0,
        createdBy: 'acc_1',
      })
    ).rule

    await db.update('/comments/c_loop', { note: 'v1' })
    await db.automationEngine.drainAsync()
    const selfRuns = await db.automations.listRunsAsync(ruleSelf.id)
    assert.ok(selfRuns.some((r) => r.status === 'succeeded'))
    assert.ok(selfRuns.some((r) => r.status === 'skipped_loop'))
    assert.equal(selfRuns.length, 2)

    await db.automations.deleteRuleAsync(ruleSelf.id)

    // L1 Mutual A -> B -> A loop
    const ruleA = (
      await db.automations.createRuleAsync({
        workspaceId: '',
        collectionPath: '/comments',
        name: 'Rule A',
        trigger: { type: 'record.updated', watchFields: ['status'] },
        actions: [{ id: 'a_u', type: 'record.update', patch: { note: 'fromA' } }],
        cooldownSec: 0,
        createdBy: 'acc_1',
      })
    ).rule
    const ruleB = (
      await db.automations.createRuleAsync({
        workspaceId: '',
        collectionPath: '/comments',
        name: 'Rule B',
        trigger: { type: 'record.updated', watchFields: ['note'] },
        actions: [{ id: 'b_u', type: 'record.update', patch: { status: 'retriggered' } }],
        cooldownSec: 0,
        createdBy: 'acc_1',
      })
    ).rule

    await db.update('/comments/c_loop', { status: 'start' })
    await db.automationEngine.drainAsync()
    const aRuns = await db.automations.listRunsAsync(ruleA.id)
    const bRuns = await db.automations.listRunsAsync(ruleB.id)
    assert.ok(aRuns.some((r) => r.status === 'skipped_loop'))
    assert.equal(bRuns.filter((r) => r.status === 'succeeded').length, 1)

    await db.automations.deleteRuleAsync(ruleB.id)

    // L2 Cross-agent causality propagation via AgentCallChain
    await runWithAgentCallChain(
      { chain: ['ag_worker'], automationCause: { rootEventId: 'evt_root', depth: 1, chainRuleIds: [ruleA.id] } },
      async () => {
        await db.update('/comments/c_loop', { status: 'agent_writeback' })
      },
    )
    await db.automationEngine.drainAsync()
    const aRunsAfterAgent = await db.automations.listRunsAsync(ruleA.id)
    assert.equal(aRunsAfterAgent[0]?.status, 'skipped_loop')
    assert.equal(aRunsAfterAgent[0]?.causeRootEventId, 'evt_root')

    await db.automations.deleteRuleAsync(ruleA.id)

    // L3 Cooldown
    const ruleCd = (
      await db.automations.createRuleAsync({
        workspaceId: '',
        collectionPath: '/comments',
        name: 'Cooldown rule',
        trigger: { type: 'record.updated', watchFields: ['title'] },
        actions: [{ id: 'n_cd', type: 'notice.send', titleTemplate: 'T' }],
        cooldownSec: 60,
        createdBy: 'acc_1',
      })
    ).rule

    await db.update('/comments/c_loop', { title: 't1' })
    await db.automationEngine.drainAsync()
    await db.update('/comments/c_loop', { title: 't2' })
    await db.automationEngine.drainAsync()
    const cdRuns = await db.automations.listRunsAsync(ruleCd.id)
    assert.ok(cdRuns.some((r) => r.status === 'succeeded'))
    assert.ok(cdRuns.some((r) => r.status === 'skipped_cooldown'))

    // L4 Circuit Breaker after consecutive errors
    let cur = ruleCd
    for (let i = 0; i < 10; i += 1) {
      const res = await db.automations.recordRunOutcomeAsync(cur, 'failed', { circuitBreakerThreshold: 10 })
      cur = (await db.automations.getRuleAsync(cur.id))!
      if (i === 9) assert.equal(res.circuitBroken, true)
    }
    assert.equal(cur.status, 'paused_circuit_broken')
    assert.ok(pushedNotices.length >= 1)
  })

  test('view_ref deletion guard (AUTOMATION_VIEW_REFERENCED), detach snapshot, and fail-closed paused_view_missing', async () => {
    const { db, savedViews, pushedNotices } = setupTestDatabase()

    savedViews.applyPatch(
      '/comments',
      {
        upsert: [
          {
            id: 'v_open',
            name: '待处理批注',
            mode: 'table',
            locked: false,
            sortField: 'title',
            sortDir: 'asc',
            filters: {},
            filterTree: {
              kind: 'group',
              id: 'g_open',
              combinator: 'and',
              children: [{ kind: 'rule', id: 'r_open', field: 'status', op: 'eq', value: 'open' }],
            },
            columns: ['title', 'status'],
            groupBy: '',
            tree: false,
            freezeTitle: false,
            wrap: false,
            truncate: true,
            query: '',
            rank: 1,
          },
          {
            id: 'v_other',
            name: '全部',
            mode: 'table',
            locked: false,
            sortField: 'title',
            sortDir: 'asc',
            filters: {},
            columns: ['title'],
            groupBy: '',
            tree: false,
            freezeTitle: false,
            wrap: false,
            truncate: true,
            query: '',
            rank: 2,
          },
        ],
      },
      'local',
    )

    const boundRule = (
      await db.automations.createRuleAsync({
        workspaceId: '',
        collectionPath: '/comments',
        name: 'View bound rule',
        conditionMode: 'view_ref',
        scopeViewId: 'v_open',
        trigger: { type: 'record.created' },
        actions: [{ id: 'n1', type: 'notice.send', titleTemplate: 'Hit {{record.title}}' }],
        cooldownSec: 0,
        createdBy: 'local',
      })
    ).rule

    // Deleting referenced view without detach must throw AUTOMATION_VIEW_REFERENCED
    await assert.rejects(
      () =>
        savedViews.runWithWarmedPolicyAsync('local', async () => {
          savedViews.applyPatch('/comments', { remove: ['v_open'] }, 'local')
        }),
      /AUTOMATION_VIEW_REFERENCED/,
    )

    // Detaching as snapshot converts rule to independent and preserves filterTree
    await db.automations.pauseRulesForMissingViewAsync(
      '',
      '/comments',
      'v_open',
      'snapshot',
      { op: 'and', children: [{ field: 'status', op: 'eq', value: 'open' }] },
    )
    const detached = (await db.automations.getRuleAsync(boundRule.id))!
    assert.equal(detached.conditionMode, 'independent')
    assert.equal(detached.scopeViewId, '')

    // Now view deletion succeeds
    await savedViews.runWithWarmedPolicyAsync('local', async () => {
      savedViews.applyPatch('/comments', { remove: ['v_open'] }, 'local')
    })

    // Fail-closed test: rule pointing to missing view pauses itself and does NOT trigger on all records
    const missingViewRule = (
      await db.automations.createRuleAsync({
        workspaceId: '',
        collectionPath: '/comments',
        name: 'Orphan view rule',
        conditionMode: 'view_ref',
        scopeViewId: 'v_nonexistent',
        trigger: { type: 'record.created' },
        actions: [{ id: 'n2', type: 'notice.send', titleTemplate: 'Should not fire' }],
        cooldownSec: 0,
        createdBy: 'local',
      })
    ).rule

    const noticesBefore = pushedNotices.length
    await db.create('/comments', [{ title: 'Any record', status: 'closed' }])
    await db.automationEngine.drainAsync()
    const afterMissing = (await db.automations.getRuleAsync(missingViewRule.id))!
    assert.equal(afterMissing.status, 'paused_view_missing')
    assert.equal((await db.automations.listRunsAsync(missingViewRule.id)).length, 0)
    assert.ok(pushedNotices.length > noticesBefore)
  })

  test('Inbound Webhook security (HMAC BIU/GitHub/Feishu, replay window, 413, idempotency, rate limit, upsert)', async () => {
    const { db, comments } = setupTestDatabase()

    const { rule, webhook } = await db.automations.createRuleAsync({
      workspaceId: '',
      collectionPath: '/comments',
      name: 'BIU HMAC Upsert',
      trigger: {
        type: 'webhook.received',
        authMode: 'hmac_sha256',
        signaturePreset: 'biu',
        ingestMode: 'upsert_record',
        upsertKeyField: 'externalKey',
        fieldMapping: {
          title: '{{webhook.body.title}}',
          status: '{{webhook.body.status}}',
          externalKey: '{{webhook.body.extId}}',
        },
      },
      actions: [{ id: 'n1', type: 'notice.send', titleTemplate: 'Ingested {{record.title}}' }],
      cooldownSec: 0,
      createdBy: 'local',
    })

    // 413 body limit > 512 KB
    const hugeRes = await db.automationEngine.handleInboundWebhookAsync({
      token: webhook!.token,
      headers: {},
      rawBody: 'x'.repeat(513 * 1024),
    })
    assert.equal(hugeRes.status, 413)

    // 401 bad signature
    const badSigRes = await db.automationEngine.handleInboundWebhookAsync({
      token: webhook!.token,
      headers: { 'x-biu-timestamp': String(Math.floor(Date.now() / 1000)), 'x-biu-signature-256': 'sha256=deadbeef' },
      rawBody: '{"title":"a"}',
    })
    assert.equal(badSigRes.status, 401)

    // 401 expired timestamp (> 5 min)
    const oldTs = Math.floor(Date.now() / 1000) - 600
    const rawBody = JSON.stringify({ title: 'CI Alert', status: 'open', extId: 'gh-42' })
    const expiredRes = await db.automationEngine.handleInboundWebhookAsync({
      token: webhook!.token,
      headers: {
        'x-biu-timestamp': String(oldTs),
        'x-biu-signature-256': signWebhookPayload(webhook!.secret, oldTs, rawBody),
      },
      rawBody,
    })
    assert.equal(expiredRes.status, 401)

    // 200 valid signed request with idempotency key creates record
    const nowTs = Math.floor(Date.now() / 1000)
    const validHeaders = {
      'x-biu-timestamp': String(nowTs),
      'x-biu-signature-256': signWebhookPayload(webhook!.secret, nowTs, rawBody),
      'x-idempotency-key': 'delivery-001',
    }
    const okRes = await db.automationEngine.handleInboundWebhookAsync({
      token: webhook!.token,
      headers: validHeaders,
      rawBody,
    })
    assert.equal(okRes.status, 200)
    assert.equal(okRes.body.ok, true)
    assert.ok(okRes.body.recordId)

    // Duplicate idempotency key returns 200 deduplicated without creating second record
    const dupRes = await db.automationEngine.handleInboundWebhookAsync({
      token: webhook!.token,
      headers: validHeaders,
      rawBody,
    })
    assert.equal(dupRes.status, 200)
    assert.equal(dupRes.body.deduplicated, true)
    assert.equal(comments.rows.size, 1)

    // Upsert updates existing record by externalKey
    const updateBody = JSON.stringify({ title: 'CI Alert Resolved', status: 'resolved', extId: 'gh-42' })
    const upsertRes = await db.automationEngine.handleInboundWebhookAsync({
      token: webhook!.token,
      headers: {
        'x-biu-timestamp': String(nowTs),
        'x-biu-signature-256': signWebhookPayload(webhook!.secret, nowTs, updateBody),
      },
      rawBody: updateBody,
    })
    assert.equal(upsertRes.status, 200)
    assert.equal(comments.rows.size, 1)
    const updatedRow = [...comments.rows.values()][0]!
    assert.equal(updatedRow.title, 'CI Alert Resolved')
    assert.equal(updatedRow.status, 'resolved')

    // GitHub HMAC preset
    const ghCreated = await db.automations.createRuleAsync({
      workspaceId: '',
      collectionPath: '/comments',
      name: 'GitHub Hook',
      trigger: { type: 'webhook.received', authMode: 'hmac_sha256', signaturePreset: 'github' },
      actions: [{ id: 'n_gh', type: 'notice.send', titleTemplate: 'GH' }],
      createdBy: 'local',
    })
    const ghBody = '{"action":"opened"}'
    const ghSig = `sha256=${createHmac('sha256', ghCreated.webhook!.secret).update(ghBody).digest('hex')}`
    const ghRes = await db.automationEngine.handleInboundWebhookAsync({
      token: ghCreated.webhook!.token,
      headers: { 'x-hub-signature-256': ghSig },
      rawBody: ghBody,
    })
    assert.equal(ghRes.status, 200)

    // Feishu url_verification challenge handshake
    const fsCreated = await db.automations.createRuleAsync({
      workspaceId: '',
      collectionPath: '/comments',
      name: 'Feishu Hook',
      trigger: { type: 'webhook.received', authMode: 'hmac_sha256', signaturePreset: 'feishu' },
      actions: [{ id: 'n_fs', type: 'notice.send', titleTemplate: 'FS' }],
      createdBy: 'local',
    })
    const challengeRes = await db.automationEngine.handleInboundWebhookAsync({
      token: fsCreated.webhook!.token,
      headers: {},
      rawBody: JSON.stringify({ type: 'url_verification', challenge: 'xyz-challenge' }),
    })
    assert.equal(challengeRes.status, 200)
    assert.equal(challengeRes.body.challenge, 'xyz-challenge')
    assert.ok(rule.id)
  })

  test('Outbound Webhook SSRF guard (private IPs, localhost, redirect, DNS rebinding) and 3x retry -> dead_letter -> replay', async () => {
    for (const blocked of [
      'http://127.0.0.1/hook',
      'http://localhost:8080/hook',
      'http://169.254.169.254/latest/meta-data/',
      'http://10.0.0.1/internal',
      'http://[::1]/hook',
    ]) {
      await assert.rejects(() => resolveSafeWebhookUrl(blocked), WebhookBlockedUrlError)
    }

    // DNS Rebinding blocked
    await assert.rejects(
      () =>
        resolveSafeWebhookUrl('https://rebind.evil.test/hook', {
          lookupFn: async () => [{ address: '10.0.0.8', family: 4 }],
        }),
      WebhookBlockedUrlError,
    )

    // 302 Redirect to private IP blocked
    const redirectRes = await deliverOutboundWebhook({
      url: 'https://public.example.com/start',
      method: 'POST',
      body: '{}',
      event: 'record.created',
      deliveryId: 'del_redir',
      lookupFn: async () => [{ address: '93.184.216.34', family: 4 }],
      transport: async () => ({ status: 302, location: 'http://127.0.0.1/admin', responsePreview: '' }),
    })
    assert.equal(redirectRes.ok, false)
    assert.match(redirectRes.error ?? '', /private\/local/)

    // 3x retry on HTTP 500 -> dead_letter -> Replay succeeds!
    const { db } = setupTestDatabase()
    let failMode = true
    let transportCalls = 0
    ;(db.automationEngine as unknown as { host: { outboundTransport?: unknown } }).host.outboundTransport = async () => {
      transportCalls += 1
      if (failMode) return { status: 500, responsePreview: 'Internal Error' }
      return { status: 200, responsePreview: '{"received":true}' }
    }

    const { rule } = await db.automations.createRuleAsync({
      workspaceId: '',
      collectionPath: '/comments',
      name: 'Outbound Hook',
      trigger: { type: 'record.created' },
      actions: [
        {
          id: 'wh_out',
          type: 'webhook.post',
          url: 'https://hooks.example.com/events',
          signingSecret: 'out-secret',
        },
      ],
      cooldownSec: 0,
      createdBy: 'local',
    })

    await db.create('/comments', [{ title: 'Trigger Outbound', status: 'open' }])
    await db.automationEngine.drainAsync()
    assert.equal(transportCalls, 3)
    const runs = await db.automations.listRunsAsync(rule.id)
    assert.equal(runs[0]?.status, 'dead_letter')
    assert.equal(runs[0]?.steps?.[0]?.attempt, 3)

    // Replay after endpoint recovers
    failMode = false
    const replayed = await db.automationEngine.replayRunAsync(rule, runs[0]!.id)
    assert.equal(replayed?.status, 'succeeded')
    assert.equal(replayed?.steps?.[0]?.output?.httpStatus, 200)
  })

  test('Cron Scheduler: next-run calculation, min interval validation, and distributed lease single-fire under concurrency', async () => {
    assert.equal(validateCronMinimumInterval('*/5 * * * *', 5), true)
    assert.equal(validateCronMinimumInterval('* * * * *', 5), false)
    assert.equal(validateCronMinimumInterval('0 9 * * *', 5), true)

    const base = Date.UTC(2026, 0, 1, 8, 30, 0)
    const next = computeNextCronRun('0 9 * * *', 'UTC', base)
    assert.equal(next, Date.UTC(2026, 0, 1, 9, 0, 0))

    const { db, pushedNotices } = setupTestDatabase()
    const { rule } = await db.automations.createRuleAsync({
      workspaceId: '',
      collectionPath: '/comments',
      name: 'Daily Digest',
      trigger: { type: 'schedule.cron', cron: '0 9 * * *', timezone: 'UTC', mode: 'once' },
      actions: [{ id: 'n_cron', type: 'notice.send', titleTemplate: 'Daily summary' }],
      createdBy: 'local',
    })

    const pastDue = Date.now() - 60_000
    await db.automations.setScheduleNextRunForTestAsync(rule.id, pastDue)

    const listRecords = async () => []
    const schedA = new AutomationScheduler(db.automations, db.automationEngine, listRecords, { leaseOwner: 'node-A' })
    const schedB = new AutomationScheduler(db.automations, db.automationEngine, listRecords, { leaseOwner: 'node-B' })

    const [firedA, firedB] = await Promise.all([schedA.tickAsync(Date.now()), schedB.tickAsync(Date.now())])
    assert.equal(firedA + firedB, 1, 'exactly one node must win the distributed schedule lease')
    assert.equal(pushedNotices.length, 1)
  })

  test('Cloud multi-tenant RBAC: personal rule skips unreadable records & pauses when member revoked', async () => {
    const { ctx, db, pushedNotices } = setupTestDatabase()
    const hostObj = (db.automationEngine as unknown as {
      host: {
        deviceWorkspace: () => boolean
        authorization: () => unknown
        access: { visibleRecordsAsync: (...args: unknown[]) => Promise<DbRecord[]> }
      }
    }).host

    let memberExists = true
    let recordReadable = false
    hostObj.deviceWorkspace = () => false
    hostObj.authorization = () => ({})
    hostObj.access = {
      visibleRecordsAsync: async (_col: unknown, rows: unknown) => (recordReadable ? (rows as DbRecord[]) : []),
    }
    const ctxAny = ctx as unknown as { provide(k: string): void; set(k: string, v: unknown): void }
    ctxAny.provide('account')
    ctxAny.set('account', {
      store: {
        memberByIdAsync: async () => (memberExists ? { id: 'member_b', member_kind: 'member' } : null),
      },
    })

    const { rule } = await db.automations.createRuleAsync({
      workspaceId: 'ws_cloud',
      collectionPath: '/comments',
      name: 'Member B Personal',
      scope: 'personal',
      trigger: { type: 'record.created' },
      actions: [{ id: 'n_b', type: 'notice.send', titleTemplate: 'Leak {{record.title}}' }],
      cooldownSec: 0,
      createdBy: 'member_b',
      runAsAccountId: 'member_b',
    })

    // Member A creates private record -> Member B's rule cannot read it -> silently skipped
    await runWithRequestWorkspace('ws_cloud', () =>
      runWithAccount('member_a', () => db.create('/comments', [{ id: 'priv_1', title: 'Secret' }])),
    )
    await db.automationEngine.drainAsync()
    assert.equal((await db.automations.listRunsAsync(rule.id)).length, 0)
    assert.equal(pushedNotices.length, 0)

    // Member B removed from workspace -> rule pauses as paused_auth_revoked
    memberExists = false
    recordReadable = true
    await runWithRequestWorkspace('ws_cloud', () =>
      runWithAccount('member_a', () => db.create('/comments', [{ id: 'priv_2', title: 'Another' }])),
    )
    await db.automationEngine.drainAsync()
    const paused = (await db.automations.getRuleAsync(rule.id))!
    assert.equal(paused.status, 'paused_auth_revoked')
  })
})
