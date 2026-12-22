import assert from 'node:assert/strict'
import { describe, expectTypeOf, it } from 'vitest'
import {
  formatValidationIssues,
  parse,
  safeParse,
  SchemaValidationError,
  toJsonSchema,
  z,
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
  WORKBENCH_CONTRACTS,
  type ContractBody,
  type ContractParams,
  type ContractQuery,
  type ContractResponse,
} from './api-contracts.ts'

describe('@biu/types/api-schema', () => {
  it('validates native zod/mini schemas, infers types, and formats structured issue paths', () => {
    const userSchema = z.object({
      id: z.string().check(z.minLength(1)),
      email: z.string(),
      tags: z.array(z.string()).check(z.minLength(1)),
      meta: z.optional(z.record(z.string(), z.number())),
      nickname: z.optional(z.nullable(z.string())),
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
    assert.deepEqual(valid, { id: 'u1', email: 'ada@biu.dev', tags: ['core'], meta: { score: 10 } })
    assert.equal('nickname' in valid, false)

    const invalid = safeParse(userSchema, { id: '', email: 123, tags: ['ok', 42], meta: { bad: 'nope' } })
    assert.equal(invalid.ok, false)
    if (!invalid.ok) {
      assert.deepEqual(
        invalid.issues.map((i) => i.path),
        ['id', 'email', 'tags[1]', 'meta.bad'],
      )
      assert.match(formatValidationIssues(invalid.issues), /tags\[1\]:/)
    }

    assert.equal(safeParse(z.strictObject({ a: z.string() }), { a: 'ok', b: 1 }).ok, false)
    assert.deepEqual(safeParse(z.looseObject({ a: z.string() }), { a: 'ok', extra: 42 }), {
      ok: true,
      data: { a: 'ok', extra: 42 },
    })
  })

  it('throws SchemaValidationError with INVALID_REQUEST code from parse()', () => {
    const schema = z.object({ count: z.int() })
    assert.throws(
      () => parse(schema, { count: 'ten' }),
      (err: unknown) =>
        err instanceof SchemaValidationError &&
        err.code === 'INVALID_REQUEST' &&
        err.issues.length === 1 &&
        err.issues[0]?.path === 'count',
    )
  })

  it('exports standard JSON Schema via toJsonSchema()', () => {
    const schema = z.object({
      id: z.string().check(z.minLength(1)),
      role: z.enum(['owner', 'admin', 'member']),
      tags: z.array(z.string()).check(z.minLength(1), z.maxLength(5)),
      nickname: z.optional(z.nullable(z.string())),
    })
    const jsonSchema = toJsonSchema(schema) as Record<string, unknown>
    assert.equal(jsonSchema.type, 'object')
    assert.deepEqual(jsonSchema.required, ['id', 'role', 'tags'])
    const props = jsonSchema.properties as Record<string, Record<string, unknown>>
    assert.equal(props.id?.minLength, 1)
    assert.deepEqual(props.role?.enum, ['owner', 'admin', 'member'])
    assert.equal(props.tags?.minItems, 1)
    assert.equal(props.tags?.maxItems, 5)
    assert.deepEqual(props.nickname?.type, ['string', 'null'])

    const fsdbListQueryJson = toJsonSchema(FSDB_CONTRACTS.list.query!) as Record<string, unknown>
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
      query: z.object({ dryRun: z.optional(z.boolean()) }),
      body: z.object({ title: z.string(), priority: z.optional(z.number()) }),
      response: z.object({ id: z.string(), saved: z.boolean() }),
    })

    expectTypeOf<ContractParams<typeof custom>>().toEqualTypeOf<Record<'workspaceId' | 'itemId', string>>()
    expectTypeOf<ContractQuery<typeof custom>>().toEqualTypeOf<{ dryRun?: boolean }>()
    expectTypeOf<ContractBody<typeof custom>>().toEqualTypeOf<{ title: string; priority?: number }>()
    expectTypeOf<ContractResponse<typeof custom>>().toEqualTypeOf<{ id: string; saved: boolean }>()

    expectTypeOf<ContractParams<typeof ACCOUNT_CONTRACTS.me>>().toEqualTypeOf<undefined>()
    expectTypeOf<ContractParams<typeof CHANNEL_CONTRACTS.removeMember>>().toEqualTypeOf<
      Record<'id' | 'type' | 'memberId', string>
    >()
    expectTypeOf<ContractBody<typeof SESSION_CONTRACTS.controlGoal>>().toEqualTypeOf<{
      action: 'pause' | 'resume' | 'clear'
    }>()
    expectTypeOf<ContractQuery<typeof DIAGNOSTICS_CONTRACTS.getSnapshot>>().toEqualTypeOf<{
      window?: '5m' | '15m' | '60m'
    }>()
    expectTypeOf<ContractBody<typeof AUTHZ_CONTRACTS.releaseMemberView>>().toEqualTypeOf<{
      action: 'unlock' | 'delete'
      mode: string
    }>()
  })

  it('exposes frozen contracts and validates domain payloads at runtime', () => {
    assert.equal(API_CONTRACTS.account.login.path, '/api/account/login')
    assert.equal(API_CONTRACTS.fsdb.list.path, '/api/db/list')
    assert.equal(API_CONTRACTS.channels.listMessages.path, '/api/channels/:id/messages')
    assert.equal(API_CONTRACTS.sessions.controlGoal.path, '/api/agents/:id/goal')
    assert.equal(API_CONTRACTS.sessions.switchEngine.path, '/api/agents/:id/engine')
    assert.equal(
      safeParse(SESSION_CONTRACTS.switchEngine.body!, { kind: 'native', model: 'deepseek-chat' }).ok,
      true,
    )
    assert.equal(
      safeParse(SESSION_CONTRACTS.switchEngine.body!, {
        kind: 'acp',
        acp: { preset: 'agy', command: 'agy', args: ['acp'], configOptions: { model: 'gemini-4' } },
        setAsDefault: true,
      }).ok,
      true,
    )
    assert.equal(
      safeParse(SESSION_CONTRACTS.switchEngine.body!, { kind: 'terminal-cli', cliId: 'claude-code' }).ok,
      true,
    )
    assert.equal(
      safeParse(SESSION_CONTRACTS.switchEngine.body!, { kind: 'release-terminal' }).ok,
      true,
    )
    assert.equal(
      safeParse(SESSION_CONTRACTS.switchEngine.body!, { kind: 'invalid-kind' }).ok,
      false,
    )
    assert.equal(API_CONTRACTS.config.testChatConfig.path, '/api/chat/config/test')
    assert.equal(API_CONTRACTS.plugins.reviewPublicSubmission.path, '/api/plugin-store/admin/public-submissions/:submissionId/review')
    assert.equal(API_CONTRACTS.diagnostics.getSnapshot.path, '/api/ops/diagnostics')
    assert.equal(API_CONTRACTS.authz.decideAccessRequest.path, '/api/account/access-requests/:id/decide')
    assert.equal(API_CONTRACTS.notices.markAllRead.path, '/api/db/notices/read-all')
    assert.equal(API_CONTRACTS.notices.notify.path, '/api/db/notices/notify')
    assert.equal(API_CONTRACTS.notices.notify.method, 'POST')
    assert.equal(safeParse(NOTICE_CONTRACTS.notify.body!, { title: '专注完成', level: 'success', channel: 'both' }).ok, true)
    assert.equal(safeParse(NOTICE_CONTRACTS.notify.body!, { title: 'x', level: 'loud' }).ok, false)
    assert.equal(API_CONTRACTS.workbench.ack.path, '/api/workbench/ack')
    assert.equal(API_CONTRACTS.workbench.reportLiveState.path, '/api/workbench/live-state')
    assert.equal(API_CONTRACTS.workbench.catalog.path, '/api/workbench/catalog')
    assert.equal(API_CONTRACTS.workbench.list.path, '/api/workbenches')
    assert.equal(API_CONTRACTS.workbench.get.path, '/api/workbenches/:id')
    for (const c of [
      FSDB_CONTRACTS.groupedList,
      SESSION_CONTRACTS.create,
      CHANNEL_CONTRACTS.toggleReaction,
      CONFIG_CONTRACTS.testChatConfig,
      PLUGIN_CONTRACTS.reviewPublicSubmission,
      DIAGNOSTICS_CONTRACTS.getSnapshot,
      AUTHZ_CONTRACTS.grantRecordAccess,
      NOTICE_CONTRACTS.markAllRead,
      NOTICE_CONTRACTS.notify,
      WORKBENCH_CONTRACTS.ack,
      WORKBENCH_CONTRACTS.reportLiveState,
      WORKBENCH_CONTRACTS.catalog,
      WORKBENCH_CONTRACTS.get,
      WORKBENCH_CONTRACTS.create,
    ]) {
      assert.equal(Object.isFrozen(c), true)
    }

    assert.equal(
      safeParse(WORKBENCH_CONTRACTS.ack.body!, {
        commandId: 'cmd-1',
        ok: true,
        windowId: 'database:/pages::1',
        paneId: 'leaf-root',
      }).ok,
      true,
    )
    assert.equal(
      safeParse(WORKBENCH_CONTRACTS.create.body!, {
        name: 'Coding',
        kind: 'coding',
      }).ok,
      true,
    )
    assert.equal(
      safeParse(WORKBENCH_CONTRACTS.create.body!, {
        name: 'Bad',
        kind: 'nonexistent',
      }).ok,
      false,
    )

    assert.equal(
      safeParse(AUTHZ_CONTRACTS.createAccessRequest.body!, {
        collection: '/pages',
        recordId: 'p1',
        requestedRole: 'editor',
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

    // Typed CHANNEL_CONTRACTS & CONFIG_CONTRACTS runtime validation (preserving loose extra fields)
    const parsedChannelList = safeParse(CHANNEL_CONTRACTS.list.response, {
      channels: [
        {
          id: 'ch-1',
          workspaceId: 'ws-1',
          kind: 'dm',
          dmKey: 'u1:u2',
          name: 'Ada',
          topic: '',
          accessMode: 'private',
          createdBy: 'u1',
          createdAt: 1000,
          updatedAt: 2000,
          memberCount: 2,
          agentCount: 0,
          lastMessageAt: 2000,
          lastMessageText: 'hi',
          futureField: 'preserved',
        },
      ],
    })
    assert.equal(parsedChannelList.ok, true)
    if (parsedChannelList.ok) {
      expectTypeOf(parsedChannelList.data.channels[0]!.kind).toEqualTypeOf<'channel' | 'dm' | 'announcement' | 'forum'>()
      assert.equal((parsedChannelList.data.channels[0] as Record<string, unknown>).futureField, 'preserved')
    }

    const parsedChatCfg = safeParse(CONFIG_CONTRACTS.getChatConfig.response, {
      endpointId: 'deepseek',
      provider: 'deepseek',
      model: 'deepseek-chat',
      configured: true,
      hint: 'sk-***',
      providers: {
        deepseek: { label: 'DeepSeek', configured: true, hint: 'sk-***' },
      },
      endpoints: [
        {
          id: 'deepseek',
          label: 'DeepSeek',
          group: 'official',
          protocol: 'openai-compat',
          provider: 'deepseek',
          baseUrl: 'https://api.deepseek.com',
          defaultBaseUrl: 'https://api.deepseek.com',
          configured: true,
          hint: 'sk-***',
          placeholder: 'sk-…',
          builtin: true,
        },
      ],
      modelCatalog: [
        {
          id: 'deepseek:deepseek-chat',
          label: 'DeepSeek V3',
          provider: 'deepseek',
          endpointId: 'deepseek',
          model: 'deepseek-chat',
          builtin: true,
        },
      ],
      tools: ['bash'],
    })
    assert.equal(parsedChatCfg.ok, true)
    if (parsedChatCfg.ok) {
      expectTypeOf(parsedChatCfg.data.endpoints?.[0]?.provider).toEqualTypeOf<
        'deepseek' | 'openai' | 'anthropic' | undefined
      >()
      expectTypeOf(parsedChatCfg.data.modelCatalog?.[0]?.model).toEqualTypeOf<string | undefined>()
    }
  })
})
