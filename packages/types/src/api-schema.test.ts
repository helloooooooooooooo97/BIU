import assert from 'node:assert/strict'
import { describe, expectTypeOf, it } from 'vitest'
import {
  formatValidationIssues,
  parse,
  s,
  safeParse,
  SchemaValidationError,
  type Infer,
} from './api-schema.ts'
import {
  ACCOUNT_CONTRACTS,
  API_CONTRACTS,
  CHANNEL_CONTRACTS,
  defineApiContract,
  FSDB_CONTRACTS,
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
  })

  it('exposes frozen contracts for Account, FSDB, Channels, and Sessions domains', () => {
    assert.equal(API_CONTRACTS.account.login.method, 'POST')
    assert.equal(API_CONTRACTS.account.login.path, '/api/account/login')
    assert.equal(API_CONTRACTS.account.getCloudStatus.path, '/api/account/cloud')
    assert.equal(API_CONTRACTS.account.acceptInvite.path, '/api/account/invites/:token/accept')
    assert.equal(API_CONTRACTS.fsdb.create.path, '/api/db/create')
    assert.equal(API_CONTRACTS.fsdb.list.method, 'GET')
    assert.equal(API_CONTRACTS.fsdb.viewBootstrap.path, '/api/db/view-bootstrap')
    assert.equal(API_CONTRACTS.channels.listMessages.path, '/api/channels/:id/messages')
    assert.equal(API_CONTRACTS.channels.createWebhook.path, '/api/channels/:id/webhooks')
    assert.equal(API_CONTRACTS.channels.followThread.path, '/api/channels/:id/threads/:rootMsgId/follow')
    assert.equal(API_CONTRACTS.sessions.list.path, '/api/agents')
    assert.equal(API_CONTRACTS.sessions.sendMessage.path, '/api/agents/:id/messages')
    assert.equal(API_CONTRACTS.sessions.controlGoal.path, '/api/agents/:id/goal')
    assert.equal(API_CONTRACTS.sessions.decideApproval.path, '/api/approvals/:id')
    assert.equal(Object.isFrozen(FSDB_CONTRACTS.groupedList), true)
    assert.equal(Object.isFrozen(SESSION_CONTRACTS.create), true)
    assert.equal(Object.isFrozen(CHANNEL_CONTRACTS.toggleReaction), true)
  })
})
