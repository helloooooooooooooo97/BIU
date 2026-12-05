import assert from 'node:assert/strict'
import { describe, expectTypeOf, it } from 'vitest'
import {
  formatValidationIssues,
  parse,
  s,
  safeParse,
  SchemaValidationError,
  toJsonSchema,
  type Infer,
} from './api-schema.ts'
import {
  ACCOUNT_CONTRACTS,
  API_CONTRACTS,
  AUTHZ_CONTRACTS,
  CHANNEL_CONTRACTS,
  CONFIG_CONTRACTS,
  defineApiContract,
  DIAGNOSTICS_CONTRACTS,
  FSDB_CONTRACTS,
  NOTICE_CONTRACTS,
  PLUGIN_CONTRACTS,
  SESSION_CONTRACTS,
  type ContractBody,
  type ContractParams,
  type ContractQuery,
  type ContractResponse,
} from './api-contracts.ts'

describe('@biu/types/api-schema', () => {
  it('validates string, number, boolean, literal, and unknown primitives', () => {
    assert.deepEqual(safeParse(s.string({ trim: true, nonEmpty: true, minLength: 2, maxLength: 5 }), '  hi  '), {
      ok: true,
      data: 'hi',
    })
    assert.equal(safeParse(s.string({ nonEmpty: true }), '   ').ok, false)
    assert.equal(safeParse(s.string({ minLength: 3 }), 'ab').ok, false)
    assert.equal(safeParse(s.string({ maxLength: 2 }), 'abc').ok, false)
    assert.equal(safeParse(s.string({ pattern: /^[a-z]+$/ }), 'abc1').ok, false)
    assert.equal(safeParse(s.string(), 42).ok, false)

    assert.deepEqual(safeParse(s.number({ int: true, min: 1, max: 10 }), 5), { ok: true, data: 5 })
    assert.equal(safeParse(s.number({ int: true }), 1.5).ok, false)
    assert.equal(safeParse(s.number({ min: 10 }), 9).ok, false)
    assert.equal(safeParse(s.number({ max: 10 }), 11).ok, false)
    assert.equal(safeParse(s.number(), Number.NaN).ok, false)
    assert.equal(safeParse(s.number(), Number.POSITIVE_INFINITY).ok, false)
    assert.deepEqual(safeParse(s.number({ coerce: true, int: true }), '42'), { ok: true, data: 42 })
    assert.equal(safeParse(s.number({ coerce: true }), '').ok, false)

    assert.deepEqual(safeParse(s.boolean(), true), { ok: true, data: true })
    assert.equal(safeParse(s.boolean(), 'true').ok, false)
    assert.deepEqual(safeParse(s.boolean({ coerce: true }), '1'), { ok: true, data: true })
    assert.deepEqual(safeParse(s.boolean({ coerce: true }), '0'), { ok: true, data: false })
    assert.deepEqual(safeParse(s.boolean({ coerce: true }), 'false'), { ok: true, data: false })

    assert.deepEqual(safeParse(s.literal('grouped'), 'grouped'), { ok: true, data: 'grouped' })
    assert.equal(safeParse(s.literal('grouped'), 'list').ok, false)

    assert.deepEqual(safeParse(s.unknown(), { anything: [1, null] }), {
      ok: true,
      data: { anything: [1, null] },
    })
  })

  it('validates enum, union, optional, and nullable combinators', () => {
    const roleSchema = s.enum(['owner', 'admin', 'member'])
    assert.deepEqual(safeParse(roleSchema, 'admin'), { ok: true, data: 'admin' })
    const badRole = safeParse(roleSchema, 'guest')
    assert.equal(badRole.ok, false)

    const idSchema = s.union([s.string({ nonEmpty: true }), s.number({ int: true })])
    assert.deepEqual(safeParse(idSchema, 'rec_1'), { ok: true, data: 'rec_1' })
    assert.deepEqual(safeParse(idSchema, 99), { ok: true, data: 99 })
    assert.equal(safeParse(idSchema, false).ok, false)

    const optStr = s.optional(s.string())
    assert.deepEqual(safeParse(optStr, undefined), { ok: true, data: undefined })
    assert.deepEqual(safeParse(optStr, 'ok'), { ok: true, data: 'ok' })
    assert.equal(safeParse(optStr, null).ok, false)

    const nullStr = s.nullable(s.string())
    assert.deepEqual(safeParse(nullStr, null), { ok: true, data: null })
    assert.deepEqual(safeParse(nullStr, 'ok'), { ok: true, data: 'ok' })
    assert.equal(safeParse(nullStr, undefined).ok, false)
  })

  it('validates arrays, records, nested objects, strict & passthrough modes, and structured issue paths', () => {
    const userSchema = s.object({
      id: s.string({ nonEmpty: true }),
      email: s.string(),
      tags: s.array(s.string(), { minLength: 1 }),
      meta: s.optional(s.record(s.number())),
      nickname: s.optional(s.nullable(s.string())),
    })

    type User = Infer<typeof userSchema>
    expectTypeOf<User>().toEqualTypeOf<{
      id: string
      email: string
      tags: string[]
      meta?: Record<string, number>
      nickname?: string | null
    }>()

    const valid = parse(userSchema, {
      id: 'u1',
      email: 'ada@biu.dev',
      tags: ['core'],
      meta: { score: 10 },
      extraIgnored: true,
    })
    assert.deepEqual(valid, {
      id: 'u1',
      email: 'ada@biu.dev',
      tags: ['core'],
      meta: { score: 10 },
    })
    assert.equal('nickname' in valid, false)

    const invalid = safeParse(userSchema, {
      id: '',
      email: 123,
      tags: ['ok', 42],
      meta: { bad: 'nope' },
    })
    assert.equal(invalid.ok, false)
    if (!invalid.ok) {
      assert.deepEqual(
        invalid.issues.map((i) => i.path),
        ['id', 'email', 'tags[1]', 'meta.bad'],
      )
      assert.match(formatValidationIssues(invalid.issues), /tags\[1\]: expected string/)
    }

    const strictSchema = s.object({ a: s.string() }, { strict: true })
    const strictFail = safeParse(strictSchema, { a: 'ok', b: 1 })
    assert.equal(strictFail.ok, false)
    if (!strictFail.ok) {
      assert.deepEqual(strictFail.issues, [{ path: 'b', message: 'unrecognized key' }])
    }

    const passSchema = s.object({ a: s.string() }, { passthrough: true })
    assert.deepEqual(safeParse(passSchema, { a: 'ok', extra: 42 }), {
      ok: true,
      data: { a: 'ok', extra: 42 },
    })
  })

  it('throws SchemaValidationError with INVALID_REQUEST code and structured issues from parse()', () => {
    const schema = s.object({ count: s.number({ int: true }) })
    assert.throws(
      () => parse(schema, { count: 'ten' }),
      (err: unknown) =>
        err instanceof SchemaValidationError &&
        err.code === 'INVALID_REQUEST' &&
        err.issues.length === 1 &&
        err.issues[0]?.path === 'count',
    )
  })

  it('normalizes array type errors, multiple strict unrecognized keys, and custom base paths', () => {
    const boundedArr = s.array(s.string(), { minLength: 1, maxLength: 2 })
    const nonArr = safeParse(boundedArr, 'too-long-string')
    assert.equal(nonArr.ok, false)
    if (!nonArr.ok) {
      assert.deepEqual(nonArr.issues, [{ path: '', message: 'expected array' }])
    }

    const strictSchema = s.object({ a: s.string() }, { strict: true })
    const multiStrict = strictSchema.parse({ a: 'ok', b: 1, c: 2 }, 'payload')
    assert.equal(multiStrict.ok, false)
    if (!multiStrict.ok) {
      assert.deepEqual(multiStrict.issues, [
        { path: 'payload.b', message: 'unrecognized key' },
        { path: 'payload.c', message: 'unrecognized key' },
      ])
    }

    const nested = s.object({ items: s.array(s.number({ int: true })) })
    const prefixed = nested.parse({ items: [1, 2.5] }, 'req')
    assert.equal(prefixed.ok, false)
    if (!prefixed.ok) {
      assert.deepEqual(prefixed.issues, [{ path: 'req.items[1]', message: 'expected integer' }])
    }
  })

  it('exports standard JSON Schema via Zod v4 toJsonSchema() helper', () => {
    const schema = s.object({
      id: s.string({ nonEmpty: true }),
      role: s.enum(['owner', 'admin', 'member']),
      limit: s.optional(s.number({ coerce: true, int: true, min: 1, max: 100 })),
      enabled: s.optional(s.boolean({ coerce: true })),
      tags: s.array(s.string(), { minLength: 1, maxLength: 5 }),
      nickname: s.optional(s.nullable(s.string())),
    })
    assert.equal(typeof schema._zod.safeParse, 'function')

    const jsonSchema = toJsonSchema(schema) as Record<string, unknown>
    assert.equal(jsonSchema.type, 'object')
    assert.deepEqual(jsonSchema.required, ['id', 'role', 'tags'])
    const props = jsonSchema.properties as Record<string, Record<string, unknown>>
    assert.equal(props.id?.type, 'string')
    assert.equal(props.id?.minLength, 1)
    assert.deepEqual(props.role?.enum, ['owner', 'admin', 'member'])
    assert.equal(props.limit?.type, 'integer')
    assert.equal(props.limit?.minimum, 1)
    assert.equal(props.limit?.maximum, 100)
    assert.equal(props.enabled?.type, 'boolean')
    assert.equal(props.tags?.type, 'array')
    assert.equal(props.tags?.minItems, 1)
    assert.equal(props.tags?.maxItems, 5)
    assert.deepEqual(props.nickname?.type, ['string', 'null'])

    // Works directly on API_CONTRACTS schemas as well
    const fsdbListQueryJson = toJsonSchema(FSDB_CONTRACTS.list.query!) as Record<string, unknown>
    assert.equal(fsdbListQueryJson.type, 'object')
    const queryProps = fsdbListQueryJson.properties as Record<string, Record<string, unknown>>
    assert.equal(queryProps.limit?.type, 'integer')
    assert.equal(queryProps.limit?.minimum, 0)
  })
})

describe('@biu/types/api-contracts', () => {
  it('infers params, query, body, and response types from defineApiContract', () => {
    const custom = defineApiContract({
      method: 'POST',
      path: '/api/workspaces/:workspaceId/items/:itemId',
      query: s.object({ dryRun: s.optional(s.boolean({ coerce: true })) }),
      body: s.object({ title: s.string(), priority: s.optional(s.number()) }),
      response: s.object({ id: s.string(), saved: s.boolean() }),
    })

    expectTypeOf<ContractParams<typeof custom>>().toEqualTypeOf<Record<'workspaceId' | 'itemId', string>>()
    expectTypeOf<ContractQuery<typeof custom>>().toEqualTypeOf<{ dryRun?: boolean }>()
    expectTypeOf<ContractBody<typeof custom>>().toEqualTypeOf<{ title: string; priority?: number }>()
    expectTypeOf<ContractResponse<typeof custom>>().toEqualTypeOf<{ id: string; saved: boolean }>()

    expectTypeOf<ContractParams<typeof ACCOUNT_CONTRACTS.me>>().toEqualTypeOf<undefined>()
    expectTypeOf<ContractParams<typeof CHANNEL_CONTRACTS.sendMessage>>().toEqualTypeOf<Record<'id', string>>()
    expectTypeOf<ContractParams<typeof CHANNEL_CONTRACTS.updateWebhook>>().toEqualTypeOf<
      Record<'id' | 'webhookId', string>
    >()
    expectTypeOf<ContractParams<typeof CHANNEL_CONTRACTS.removeMember>>().toEqualTypeOf<
      Record<'id' | 'type' | 'memberId', string>
    >()
    expectTypeOf<ContractParams<typeof SESSION_CONTRACTS.eventRequest>>().toEqualTypeOf<
      Record<'id' | 'seq', string>
    >()
    expectTypeOf<ContractBody<typeof SESSION_CONTRACTS.controlGoal>>().toEqualTypeOf<{
      action: 'pause' | 'resume' | 'clear'
    }>()
    expectTypeOf<ContractParams<typeof ACCOUNT_CONTRACTS.acceptInvite>>().toEqualTypeOf<Record<'token', string>>()
    expectTypeOf<ContractParams<typeof PLUGIN_CONTRACTS.reviewPublicSubmission>>().toEqualTypeOf<
      Record<'submissionId', string>
    >()
    expectTypeOf<ContractParams<typeof DIAGNOSTICS_CONTRACTS.getTrace>>().toEqualTypeOf<Record<'traceId', string>>()
    expectTypeOf<ContractParams<typeof AUTHZ_CONTRACTS.resolveMemberView>>().toEqualTypeOf<Record<'viewId', string>>()
    expectTypeOf<ContractParams<typeof AUTHZ_CONTRACTS.decideAccessRequest>>().toEqualTypeOf<Record<'id', string>>()
    expectTypeOf<ContractQuery<typeof DIAGNOSTICS_CONTRACTS.getSnapshot>>().toEqualTypeOf<{
      window?: '5m' | '15m' | '60m'
    }>()
    expectTypeOf<ContractBody<typeof AUTHZ_CONTRACTS.releaseMemberView>>().toEqualTypeOf<{
      action: 'unlock' | 'delete'
      mode: string
    }>()
    expectTypeOf<ContractParams<typeof SESSION_CONTRACTS.inspector>>().toEqualTypeOf<Record<'id', string>>()
  })

  it('exposes frozen contracts for Account, FSDB, Channels, Sessions, Config, Plugins, Diagnostics, Authz, and Notices domains', () => {
    assert.equal(API_CONTRACTS.account.login.method, 'POST')
    assert.equal(API_CONTRACTS.account.login.path, '/api/account/login')
    assert.equal(API_CONTRACTS.account.getWorkspaceProfile.method, 'GET')
    assert.equal(API_CONTRACTS.account.getWorkspaceProfile.path, '/api/account/workspace-profile')
    assert.equal(API_CONTRACTS.account.getCloudStatus.path, '/api/account/cloud')
    assert.equal(API_CONTRACTS.account.acceptInvite.path, '/api/account/invites/:token/accept')
    assert.equal(API_CONTRACTS.fsdb.create.path, '/api/db/create')
    assert.equal(API_CONTRACTS.fsdb.list.method, 'GET')
    assert.equal(API_CONTRACTS.fsdb.viewBootstrap.path, '/api/db/view-bootstrap')
    assert.equal(API_CONTRACTS.fsdb.previewStatus.path, '/api/db/preview-status')
    assert.equal(API_CONTRACTS.fsdb.getTags.path, '/api/db/tags')
    assert.equal(API_CONTRACTS.fsdb.saveTags.method, 'POST')
    assert.equal(API_CONTRACTS.channels.listMessages.path, '/api/channels/:id/messages')
    assert.equal(API_CONTRACTS.channels.createWebhook.path, '/api/channels/:id/webhooks')
    assert.equal(API_CONTRACTS.channels.followThread.path, '/api/channels/:id/threads/:rootMsgId/follow')
    assert.equal(API_CONTRACTS.sessions.list.path, '/api/agents')
    assert.equal(API_CONTRACTS.sessions.detail.path, '/api/agents/:id')
    assert.equal(API_CONTRACTS.sessions.inspector.path, '/api/agents/:id/inspector')
    assert.equal(API_CONTRACTS.sessions.sendMessage.path, '/api/agents/:id/messages')
    assert.equal(API_CONTRACTS.sessions.controlGoal.path, '/api/agents/:id/goal')
    assert.equal(API_CONTRACTS.sessions.decideApproval.path, '/api/approvals/:id')
    assert.equal(API_CONTRACTS.config.getChatConfig.path, '/api/chat/config')
    assert.equal(API_CONTRACTS.config.updateChatConfig.method, 'POST')
    assert.equal(API_CONTRACTS.config.testChatConfig.path, '/api/chat/config/test')
    assert.equal(API_CONTRACTS.plugins.listAdminPublicPlugins.path, '/api/plugin-store/admin/public-plugins')
    assert.equal(
      API_CONTRACTS.plugins.reviewPublicSubmission.path,
      '/api/plugin-store/admin/public-submissions/:submissionId/review',
    )
    assert.equal(API_CONTRACTS.plugins.revokePublicPlugin.path, '/api/plugin-store/admin/public-plugins/:id/revoke')
    assert.equal(API_CONTRACTS.plugins.download.path, '/api/plugin-store/:id/download')
    assert.equal(API_CONTRACTS.plugins.uploadZip.path, '/api/plugin-store/upload-zip')
    assert.equal(API_CONTRACTS.plugins.importGithub.path, '/api/plugin-store/import-github')
    assert.equal(API_CONTRACTS.diagnostics.getSnapshot.path, '/api/ops/diagnostics')
    assert.equal(API_CONTRACTS.diagnostics.getTrace.path, '/api/ops/traces/:traceId')
    assert.equal(API_CONTRACTS.diagnostics.exportBundle.path, '/api/ops/diagnostics/export')
    assert.equal(API_CONTRACTS.diagnostics.captureCpuProfile.path, '/api/ops/profile/cpu')
    assert.equal(API_CONTRACTS.diagnostics.resetMetrics.path, '/api/ops/reset')
    assert.equal(API_CONTRACTS.authz.getShare.path, '/api/db/shares')
    assert.equal(API_CONTRACTS.authz.grantRecordAccess.path, '/api/account/access')
    assert.equal(API_CONTRACTS.authz.createGuestInvite.path, '/api/account/access/guest-invite')
    assert.equal(API_CONTRACTS.authz.explainAccess.path, '/api/db/access-explain')
    assert.equal(API_CONTRACTS.authz.resolveMemberView.path, '/api/db/member-views/:viewId/resolve')
    assert.equal(API_CONTRACTS.authz.previewBatchPermissions.path, '/api/db/batch-permissions/preview')
    assert.equal(API_CONTRACTS.authz.decideAccessRequest.path, '/api/account/access-requests/:id/decide')
    assert.equal(API_CONTRACTS.notices.markAllRead.path, '/api/db/notices/read-all')
    assert.equal(Object.isFrozen(FSDB_CONTRACTS.groupedList), true)
    assert.equal(Object.isFrozen(SESSION_CONTRACTS.create), true)
    assert.equal(Object.isFrozen(CHANNEL_CONTRACTS.toggleReaction), true)
    assert.equal(Object.isFrozen(CONFIG_CONTRACTS.testChatConfig), true)
    assert.equal(Object.isFrozen(PLUGIN_CONTRACTS.reviewPublicSubmission), true)
    assert.equal(Object.isFrozen(DIAGNOSTICS_CONTRACTS.getSnapshot), true)
    assert.equal(Object.isFrozen(AUTHZ_CONTRACTS.grantRecordAccess), true)
    assert.equal(Object.isFrozen(NOTICE_CONTRACTS.markAllRead), true)

    // Runtime validation checks for newly added domain schemas
    assert.equal(
      safeParse(AUTHZ_CONTRACTS.createAccessRequest.body!, {
        collection: '/pages',
        recordId: 'p1',
        requestedRole: 'editor',
        note: 'please grant',
      }).ok,
      true,
    )
    assert.equal(
      safeParse(AUTHZ_CONTRACTS.createAccessRequest.body!, {
        collection: '/pages',
        recordId: 'p1',
        requestedRole: 'superadmin',
      }).ok,
      false,
    )
    assert.equal(safeParse(DIAGNOSTICS_CONTRACTS.getSnapshot.query!, { window: '15m' }).ok, true)
    assert.equal(safeParse(DIAGNOSTICS_CONTRACTS.getSnapshot.query!, { window: '24h' }).ok, false)
    assert.equal(
      safeParse(PLUGIN_CONTRACTS.reviewPublicSubmission.body!, { approve: true, promoteBuiltin: false }).ok,
      true,
    )
  })
})
