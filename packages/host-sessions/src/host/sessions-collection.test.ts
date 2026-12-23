import { test } from 'vitest'
import assert from 'node:assert/strict'
import type { SessionEvent } from '@biu/types/session'
import {
  TITLE_FROM_USER_PROMPT,
  TITLE_FROM_USER_PROMPT_EN,
  computeSessionActivityState,
  formatUserMessagesForTitle,
  isCancelledTurnEndReason,
  isErrorTurnEndReason,
  lastUserMessages,
  sanitizeGeneratedTitle,
  sessionsCollection,
  titlePromptForLocale,
} from './sessions-collection.ts'
import { runWithAgent } from './session-scope.ts'
import { runWithAccount, runWithAgentCallChain, runWithPromptLocale } from '@biu/host-runtime/data-paths'
import { Context } from 'cordis'
import { getRecordWarnings } from '@biu/type-file-system'
import * as sessionStore from '@biu/host-sessions/store'
import * as sessionsPlugin from './index.ts'
import { deriveMessages } from './index.ts'

test('sessionsCollection maps summaries and writes title/tag without exposing shared pinned field', async () => {
  const calls: unknown[] = []
  const spec = sessionsCollection({
    listSummaries: async () => [
      {
        id: 's1',
        version: 1,
        eventCount: 3,
        title: 'hello',
        updatedAt: 100,
        mascot: { shape: 'pebble', color: 'orange', eye: 1 },
        config: { tag: { tags: ['a'], values: {} } },
      },
    ],
    rename: async (id, title) => {
      calls.push(['rename', id, title])
    },
    patchConfig: async (id, patch) => {
      calls.push(['patch', id, patch])
    },
    setProject: async (id, project) => {
      calls.push(['project', id, project])
    },
    delete: async (id) => {
      calls.push(['delete', id])
      return true
    },
    require: async (id) => ({
      id,
      events: [{ type: 'user/message', text: 'hi', seq: 0, ts: 1, kind: 'wake' }],
    }),
  })
  assert.equal(spec.schema.contentField, 'events')
  assert.equal(spec.schema.fields.events?.type, 'file')
  assert.equal(spec.view?.moduleId, 'sessions-db')
  assert.equal(spec.label, '代理')
  assert.equal(spec.view?.title, '代理')
  assert.equal(spec.view?.icon, 'cursor')
  assert.deepEqual(spec.records, { update: true, create: false, delete: true, allocateId: true })
  const rows = await spec.list()
  assert.equal(rows[0]?.id, 's1')
  assert.equal(rows[0]?.title, 'hello')
  assert.deepEqual(rows[0]?.mascot, { shape: 'pebble', color: 'orange', eye: 1 })
  assert.equal(rows[0]?.mascotShape, 'pebble')
  assert.equal(rows[0]?.mascotColor, 'orange')
  assert.equal(rows[0]?.mascotEye, 1)
  assert.equal(rows[0]?.mascotName, '橙石美')
  assert.deepEqual((rows[0]?.tag as { tags?: string[] })?.tags, ['a'])
  assert.equal(rows[0]?.createdAt, 100)
  assert.equal(rows[0]?.events, undefined)
  assert.equal(rows[0]?.project, undefined)
  assert.equal(spec.schema.fields.project, undefined)
  assert.equal(spec.schema.fields.pinned, undefined)
  assert.equal(rows[0]?.pinned, undefined)
  assert.equal(spec.schema.fields.projectPath?.type, 'string')
  const got = await spec.get?.('s1')
  assert.equal(Array.isArray(got?.events), true)
  await spec.update?.('s1', {
    title: 'renamed',
    tag: { tags: ['b', 'c'], values: {} },
    model: 'deepseek-reasoner',
    projectPath: '/tmp/app',
  })
  await spec.remove?.({ ids: ['s1'] })
  assert.deepEqual(calls, [
    ['rename', 's1', 'renamed'],
    ['patch', 's1', { tag: { tags: ['b', 'c'], values: {} }, model: 'deepseek-reasoner' }],
    ['project', 's1', { path: '/tmp/app' }],
    ['delete', 's1'],
  ])
  const actionIds = (spec.actions ?? []).map((item) => item.id)
  assert.deepEqual(actionIds, ['chat', 'fork', 'rename', 'send', 'cancel', 'inspect', 'query', 'progress', 'compact', 'clear', 'retrieve', 'status'])
  assert.equal(spec.actions?.find((item) => item.id === 'chat')?.for, 'user')
  assert.equal(spec.actions?.find((item) => item.id === 'chat')?.requiredAction, 'resource:read')
  assert.deepEqual(spec.actions?.find((item) => item.id === 'chat')?.placement, ['row', 'detail'])
  assert.equal(spec.actions?.find((item) => item.id === 'fork')?.for, 'both')
  assert.equal(spec.actions?.find((item) => item.id === 'fork')?.requiredAction, 'resource:read')
  assert.deepEqual(spec.actions?.find((item) => item.id === 'fork')?.placement, ['row', 'detail'])
  assert.equal(spec.actions?.find((item) => item.id === 'rename')?.for, 'both')
  assert.deepEqual(spec.actions?.find((item) => item.id === 'rename')?.placement, ['row', 'detail'])
  assert.equal(spec.actions?.find((item) => item.id === 'send')?.for, 'agent')
  assert.deepEqual(spec.actions?.find((item) => item.id === 'send')?.placement, [])
  assert.equal(spec.actions?.find((item) => item.id === 'send')?.requiredAction, 'resource:manage-permissions')
  assert.equal(spec.actions?.find((item) => item.id === 'progress')?.for, 'agent')
  assert.deepEqual(spec.actions?.find((item) => item.id === 'progress')?.placement, [])
  assert.equal(spec.actions?.find((item) => item.id === 'compact')?.for, 'agent')
  assert.equal(spec.actions?.find((item) => item.id === 'inspect')?.for, 'agent')
})

test('progress is idle when the agent is not busy even if turn/end is missing', async () => {
  const spec = sessionsCollection({
    listSummaries: async () => [],
    rename: async () => undefined,
    patchConfig: async () => undefined,
    delete: async () => true,
    isBusy: () => false,
    require: async (id) => ({
      id,
      events: [
        { type: 'turn/start', turn: 1, seq: 1, ts: 1 },
        { type: 'assistant/message', text: 'done talking', seq: 2, ts: 2 },
      ],
    }),
  })
  const progress = spec.actions?.find((item) => item.id === 'progress')
  const got = (await progress?.run!('s1', { id: 's1' }, {})) as { status: string; turn: number; assistantText: string }
  assert.equal(got.status, 'idle')
  assert.equal(got.turn, 1)
  assert.equal(got.assistantText, 'done talking')
})

test('query reads one session timeline', async () => {
  const spec = sessionsCollection({
    listSummaries: async () => [],
    rename: async () => undefined,
    patchConfig: async () => undefined,
    delete: async () => true,
    require: async (id) => ({
      id,
      events: [
        { type: 'user/message', text: '查一下页面', seq: 1, ts: 1, kind: 'wake' },
        { type: 'tool/call', id: 't1', name: 'db_list', arguments: '{"path":"/pages"}', seq: 2, ts: 2 },
        { type: 'tool/result', id: 't1', name: 'db_list', ok: true, detail: 'pages ok', seq: 3, ts: 3 },
      ],
    }),
  })
  const query = spec.actions?.find((item) => item.id === 'query')
  const found = (await query?.run!('s1', { id: 's1' }, { query: 'db_list' })) as { hits: number; results: Array<{ type?: string; summary?: string }> }
  assert.equal(found.hits, 2)
  assert.equal(found.results[0]?.type, 'tool/call')
  const typed = (await query?.run!('s1', { id: 's1' }, { type: 'user/message' })) as { hits: number; results: Array<{ type?: string; summary?: string }> }
  assert.equal(typed.hits, 1)
  assert.match(String(typed.results[0]?.summary), /查一下页面/)
})

test('rename action titles from the last 100 user messages with timestamps', async () => {
  const calls: unknown[] = []
  const events: SessionEvent[] = []
  const epoch = Date.parse('2026-01-01T00:00:00.000Z')
  for (let i = 1; i <= 102; i += 1) {
    events.push({
      type: 'user/message',
      text: `用户${i}`,
      seq: i * 2 - 1,
      ts: epoch + i * 1000,
      kind: 'wake',
    })
    events.push({ type: 'assistant/message', text: `助手${i} 不该进标题`, seq: i * 2, ts: epoch + i * 1000 })
  }
  const spec = sessionsCollection({
    listSummaries: async () => [],
    rename: async (id, title) => {
      calls.push(['rename', id, title])
    },
    patchConfig: async () => undefined,
    delete: async () => true,
    require: async (id) => ({ id, events }),
    suggestTitle: async (id, messages) => {
      calls.push(['suggest', id, messages])
      return '「页面排查」'
    },
  })
  const messages = lastUserMessages(events, 100)
  assert.equal(messages.length, 100)
  assert.equal(messages[0]?.text, '用户3')
  assert.equal(messages[99]?.text, '用户102')
  assert.equal(messages[0]?.ts, epoch + 3 * 1000)
  const payload = formatUserMessagesForTitle(messages)
  assert.match(payload, /^1\. \[2026-01-01T00:00:03.000Z\] 用户3/)
  assert.match(payload, /100\. \[2026-01-01T00:01:42.000Z\] 用户102/)
  assert.doesNotMatch(payload, /助手/)
  assert.equal(sanitizeGeneratedTitle('「页面排查」\nextra'), '页面排查')
  const rename = spec.actions?.find((item) => item.id === 'rename')
  const got = (await rename?.run!('s1', { id: 's1' }, {})) as { ok: boolean; title: string }
  assert.equal(got.ok, true)
  assert.equal(got.title, '页面排查')
  assert.deepEqual(calls[0], ['suggest', 's1', messages])
  assert.deepEqual(calls[1], ['rename', 's1', '页面排查'])
})

test('rename action fails without user messages', async () => {
  const spec = sessionsCollection({
    listSummaries: async () => [],
    rename: async () => undefined,
    patchConfig: async () => undefined,
    delete: async () => true,
    require: async (id) => ({
      id,
      events: [{ type: 'assistant/message', text: '只有助手', seq: 1, ts: 1 }],
    }),
    suggestTitle: async () => '不该调用',
  })
  const rename = spec.actions?.find((item) => item.id === 'rename')
  await assert.rejects(async () => rename?.run!('s1', { id: 's1' }, {}), /没有用户消息/)
})

test('rename action with onlyIfUnchanged skips overwriting a concurrent manual rename', async () => {
  let currentTitle = '墨方'
  const renamed: string[] = []
  const spec = sessionsCollection({
    listSummaries: async () => [],
    rename: async (_id, title) => {
      currentTitle = title
      renamed.push(title)
    },
    patchConfig: async () => undefined,
    delete: async () => true,
    require: async (id) => ({
      id,
      config: { title: currentTitle },
      events: [{ type: 'user/message', text: '帮我查登录报错', seq: 1, ts: 1000, kind: 'wake' }],
    }),
    suggestTitle: async () => {
      currentTitle = '用户手改名'
      return '登录排查'
    },
  })
  const rename = spec.actions?.find((item) => item.id === 'rename')
  const got = (await rename?.run!('s1', { id: 's1' }, { onlyIfUnchanged: true })) as {
    ok: boolean
    title: string
    skipped?: boolean
  }
  assert.equal(got.ok, true)
  assert.equal(got.skipped, true)
  assert.equal(got.title, '用户手改名')
  assert.deepEqual(renamed, [])
})

test('send action dispatches message to another agent with sender and supports sync/async modes', async () => {
  const sent: Array<{ id: string; text: string; opts?: unknown }> = []
  const spec = sessionsCollection({
    listSummaries: async () => [],
    rename: async () => undefined,
    patchConfig: async () => undefined,
    delete: async () => true,
    require: async (id) => ({ id, events: [] }),
    sendMessage: async (id, text, opts) => {
      sent.push({ id, text, opts })
      return { text: '收到，已经查完了', steps: [{}, {}] }
    },
  })
  const send = spec.actions?.find((item) => item.id === 'send')
  assert.ok(send)
  assert.equal(send.requiredAction, 'resource:manage-permissions')

  const syncRes = (await runWithAgent('caller-1', () =>
    send.run!('target-2', { id: 'target-2' }, { text: '帮我查一下日志' }),
  )) as { ok: boolean; agentId: string; queued: boolean; wait: boolean; text: string; steps: number }
  assert.deepEqual(syncRes, {
    ok: true,
    agentId: 'target-2',
    queued: false,
    wait: true,
    text: '收到，已经查完了',
    steps: 2,
  })
  assert.deepEqual(sent[0], {
    id: 'target-2',
    text: '帮我查一下日志',
    opts: { wait: true, sender: { type: 'session', agentId: 'caller-1' } },
  })

  const asyncRes = (await runWithAgent('caller-1', () =>
    send.run!('target-2', { id: 'target-2' }, { text: '后台跑一下', wait: false }),
  )) as { ok: boolean; agentId: string; queued: boolean; wait: boolean }
  assert.deepEqual(asyncRes, {
    ok: true,
    agentId: 'target-2',
    queued: true,
    wait: false,
  })
  assert.deepEqual(sent[1], {
    id: 'target-2',
    text: '后台跑一下',
    opts: { wait: false, sender: { type: 'session', agentId: 'caller-1' } },
  })

  await assert.rejects(
    async () => runWithAgent('caller-1', () => send.run!('target-2', { id: 'target-2' }, { text: '   ' })),
    /args\.text is required/,
  )
  await assert.rejects(
    async () => runWithAgent('caller-1', () => send.run!('caller-1', { id: 'caller-1' }, { text: 'ping' })),
    /cannot send message to self/,
  )
})

test('fork action clones an agent and only requires resource:read permission', async () => {
  const forked: string[] = []
  const spec = sessionsCollection({
    listSummaries: async () => [],
    rename: async () => undefined,
    patchConfig: async () => undefined,
    delete: async () => true,
    fork: async (id) => {
      forked.push(id)
      return { id: `${id}-copy`, config: { title: '代理的副本' } }
    },
  })
  const fork = spec.actions?.find((item) => item.id === 'fork')
  assert.ok(fork)
  assert.equal(fork.requiredAction, 'resource:read')
  assert.deepEqual(fork.placement, ['row', 'detail'])
  const res = (await fork.run!('s1', { id: 's1' }, {})) as {
    ok: boolean
    agentId: string
    parentId: string
    title?: string
  }
  assert.deepEqual(res, { ok: true, agentId: 's1-copy', parentId: 's1', title: '代理的副本' })
  assert.deepEqual(forked, ['s1'])
})

test('send action detects A->B->A cycles, enforces hop limit, and times out stalled sends', async () => {
  const prevHops = process.env.BIU_AGENT_MAX_HOPS
  const prevTimeout = process.env.BIU_AGENT_SEND_TIMEOUT_MS
  process.env.BIU_AGENT_MAX_HOPS = '2'
  process.env.BIU_AGENT_SEND_TIMEOUT_MS = '40'
  try {
    let hangSend = false
    const spec = sessionsCollection({
      listSummaries: async () => [],
      rename: async () => undefined,
      patchConfig: async () => undefined,
      delete: async () => true,
      sendMessage: async () => {
        if (hangSend) {
          await new Promise(() => undefined)
        }
        return { text: 'ok', steps: [] }
      },
    })
    const send = spec.actions?.find((item) => item.id === 'send')
    assert.ok(send)

    // Cycle A -> B -> A rejected
    await assert.rejects(
      async () =>
        runWithAgent('agent-b', () =>
          runWithAgentCallChain({ chain: ['agent-a', 'agent-b'] }, () =>
            send.run!('agent-a', { id: 'agent-a' }, { text: 'ping back' }),
          ),
        ),
      /死循环/,
    )

    // Hop limit (BIU_AGENT_MAX_HOPS=2: chain already has 3 entries = 2 hops)
    await assert.rejects(
      async () =>
        runWithAgent('agent-c', () =>
          runWithAgentCallChain({ chain: ['agent-a', 'agent-b', 'agent-c'] }, () =>
            send.run!('agent-d', { id: 'agent-d' }, { text: 'too deep' }),
          ),
        ),
      /上限/,
    )

    // Timeout on hanging wait:true send
    hangSend = true
    await assert.rejects(
      async () =>
        runWithAgent('agent-a', () => send.run!('agent-b', { id: 'agent-b' }, { text: 'slow' })),
      /超时/,
    )
  } finally {
    if (prevHops === undefined) delete process.env.BIU_AGENT_MAX_HOPS
    else process.env.BIU_AGENT_MAX_HOPS = prevHops
    if (prevTimeout === undefined) delete process.env.BIU_AGENT_SEND_TIMEOUT_MS
    else process.env.BIU_AGENT_SEND_TIMEOUT_MS = prevTimeout
  }
})

test('SessionsService.deriveMessages incremental cache matches full deriveMessages across tool calls, partials, compact, and image drops', async () => {
  const ctx = new Context()
  await ctx.plugin(sessionStore, { driver: 'memory' })
  await ctx.plugin(sessionsPlugin)
  const created = await ctx.sessions.create()
  const id = created.id

  const checkEq = async () => {
    const rec = await ctx.sessions.require(id)
    const omit = rec.config?.skipLlmImages ? rec.events.map((e) => e.seq) : rec.config?.omitImageSeqs
    assert.deepEqual(ctx.sessions.deriveMessages(id), deriveMessages(rec.events, omit))
  }

  await ctx.sessions.append(id, { type: 'system/prompt', text: 'sys-1' })
  await checkEq()

  await ctx.sessions.append(id, {
    type: 'user/message',
    text: 'hello',
    kind: 'wake',
    images: [{ url: 'data:image/png;base64,AAAA', name: 'a.png', mime: 'image/png' }],
  })
  await checkEq()

  // Assistant with pending tool_calls (unclean tail)
  await ctx.sessions.append(id, {
    type: 'assistant/message',
    text: 'calling tool',
    tool_calls: [{ id: 'c1', name: 'echo', arguments: '{"x":1}' }],
  })
  await checkEq()

  // Partial tool result, then final in-place merged tool result
  await ctx.sessions.append(id, { type: 'tool/result', id: 'c1', name: 'echo', ok: true, detail: 'part', partial: true })
  await checkEq()
  await ctx.sessions.append(id, { type: 'tool/result', id: 'c1', name: 'echo', ok: true, detail: 'part-final' })
  await checkEq()

  // Next clean-tail incremental append (including transient assistant/chunk drop before assistant/message)
  await ctx.sessions.append(id, { type: 'assistant/chunk', text: 'do' })
  await ctx.sessions.append(id, { type: 'assistant/message', text: 'done' })
  await checkEq()

  // Compact point invalidates incremental tail cleanly
  await ctx.sessions.append(id, {
    type: 'tool/call',
    id: 'c2',
    name: 'session_compact',
    arguments: JSON.stringify({ summary: 'compacted summary' }),
  })
  await checkEq()
  await ctx.sessions.append(id, { type: 'user/message', text: 'after compact', kind: 'wake' })
  await checkEq()
})

test('cancel action aborts an active agent and progress reports cumulative token usage', async () => {
  const cancelled: string[] = []
  const spec = sessionsCollection({
    listSummaries: async () => [],
    rename: async () => undefined,
    patchConfig: async () => undefined,
    delete: async () => true,
    require: async (id) => ({
      id,
      events: [
        { type: 'turn/start', turn: 1, seq: 1, ts: 1 },
        {
          type: 'assistant/message',
          text: 'step 1',
          seq: 2,
          ts: 2,
          usage: { inputTokens: 1200, outputTokens: 300, totalTokens: 1500 },
        },
        {
          type: 'assistant/message',
          text: 'step 2',
          seq: 3,
          ts: 3,
          usage: { inputTokens: 2100, outputTokens: 450, totalTokens: 2550 },
        },
      ],
    }),
    cancel: (id) => {
      cancelled.push(id)
      return true
    },
  })

  const cancel = spec.actions?.find((item) => item.id === 'cancel')
  assert.ok(cancel)
  assert.equal(cancel.requiredAction, 'resource:manage-permissions')
  const cancelRes = (await cancel.run!('ag-1', { id: 'ag-1' }, { reason: 'full' })) as {
    ok: boolean
    agentId: string
    cancelled: boolean
    wasBusy: boolean
  }
  assert.deepEqual(cancelRes, { ok: true, agentId: 'ag-1', cancelled: true, wasBusy: true })
  assert.deepEqual(cancelled, ['ag-1'])

  const progress = spec.actions?.find((item) => item.id === 'progress')
  const progRes = (await progress?.run!('ag-1', { id: 'ag-1' }, {})) as {
    usage: { inputTokens: number; outputTokens: number; totalTokens: number }
  }
  assert.deepEqual(progRes.usage, { inputTokens: 3300, outputTokens: 750, totalTokens: 4050 })
})

test('titlePromptForLocale, sanitizeGeneratedTitle, and rename action propagate en-US locale', async () => {
  assert.equal(titlePromptForLocale('en-US'), TITLE_FROM_USER_PROMPT_EN)
  assert.equal(titlePromptForLocale('en-GB'), TITLE_FROM_USER_PROMPT_EN)
  assert.equal(titlePromptForLocale('zh-CN'), TITLE_FROM_USER_PROMPT)
  assert.equal(titlePromptForLocale(null), TITLE_FROM_USER_PROMPT)
  assert.match(TITLE_FROM_USER_PROMPT_EN, /Prefer English/)
  assert.doesNotMatch(TITLE_FROM_USER_PROMPT_EN, /[\u4e00-\u9fff]/)

  assert.equal(sanitizeGeneratedTitle('Title: "Release Helper."'), 'Release Helper')
  assert.equal(sanitizeGeneratedTitle('Name: API Debugger!'), 'API Debugger')
  assert.equal(sanitizeGeneratedTitle('Agent Name: `SQL Inspector`'), 'SQL Inspector')

  const seenLocales: Array<string | null | undefined> = []
  const spec = sessionsCollection({
    listSummaries: async () => [],
    rename: async () => undefined,
    patchConfig: async () => undefined,
    delete: async () => true,
    require: async (id) => ({
      id,
      config: { locale: 'en-US' },
      events: [{ type: 'user/message', text: '???', seq: 1, ts: 1000, kind: 'wake' }],
    }),
    suggestTitle: async (_id, _messages, locale) => {
      seenLocales.push(locale)
      return 'Title: "General Assistant"'
    },
  })
  const rename = spec.actions?.find((item) => item.id === 'rename')
  assert.ok(rename)

  // 1. Explicit args.locale wins over ALS and record.config.locale
  const r1 = (await runWithPromptLocale('en-US', () =>
    rename.run!('s1', { id: 's1' }, { locale: 'zh-CN' }),
  )) as { ok: boolean; title: string }
  assert.equal(r1.title, 'General Assistant')

  // 2. ALS currentPromptLocale() wins over record.config.locale
  await runWithPromptLocale('zh-CN', () => rename.run!('s1', { id: 's1' }, {}))

  // 3. Falls back to record.config.locale when no args.locale or ALS
  await rename.run!('s1', { id: 's1' }, {})

  assert.deepEqual(seenLocales, ['zh-CN', 'zh-CN', 'en-US'])
})

test('sessions.autoRenameOnFirstReply propagates en-US locale to database.action and fallback LLM prompt', async () => {
  const ctx = new Context()
  await ctx.plugin(sessionStore, { driver: 'memory' })
  await ctx.plugin(sessionsPlugin)

  const created = await ctx.sessions.create('en-auto-1', { locale: 'en-US' })
  assert.equal(created.config?.locale, 'en-US')
  await ctx.sessions.append(created.id, { type: 'turn/start', turn: 1 })
  await ctx.sessions.append(created.id, { type: 'user/message', text: '???', kind: 'wake' })
  await ctx.sessions.append(created.id, { type: 'assistant/message', text: 'How can I help?' })
  await ctx.sessions.append(created.id, { type: 'turn/end', turn: 1, reason: 'complete' })

  const seenSystemPrompts: string[] = []
  ctx.provide('chat' as never)
  ctx.set('chat' as never, {
    resolveLlm: () => ({ provider: 'openai', apiKey: 'test-key', model: 'gpt-4o-mini' }),
  } as never)
  ctx.provide('llm' as never)
  ctx.set('llm' as never, {
    forConfig: () => ({
      chat: async (messages: Array<{ role: string; content: string }>) => {
        seenSystemPrompts.push(String(messages[0]?.content ?? ''))
        return { content: 'Title: "Quick Help"' }
      },
    }),
  } as never)

  const renamed = await ctx.sessions.autoRenameOnFirstReply(created.id, 'en-US')
  assert.equal(renamed, 'Quick Help')
  assert.equal(seenSystemPrompts[0], TITLE_FROM_USER_PROMPT_EN)
  assert.equal((await ctx.sessions.get(created.id))?.config?.title, 'Quick Help')

  // Also test database.action forwarding with locale
  const actionCalls: Array<{ path: string; action: string; args: unknown }> = []
  const created2 = await ctx.sessions.create('en-auto-2', { locale: 'en-US' })
  await ctx.sessions.append(created2.id, { type: 'turn/start', turn: 1 })
  await ctx.sessions.append(created2.id, { type: 'user/message', text: 'help me', kind: 'wake' })
  await ctx.sessions.append(created2.id, { type: 'assistant/message', text: 'Sure!' })
  await ctx.sessions.append(created2.id, { type: 'turn/end', turn: 1, reason: 'complete' })
  ctx.provide('database' as never)
  ctx.set('database' as never, {
    register: () => () => {},
    action: async (path: string, action: string, args: unknown) => {
      actionCalls.push({ path, action, args })
      return { result: { ok: true, title: 'Help Desk' } }
    },
  } as never)
  const renamedViaDb = await ctx.sessions.autoRenameOnFirstReply(created2.id, 'en-US')
  assert.equal(renamedViaDb, 'Help Desk')
  assert.deepEqual(actionCalls, [
    { path: `/agents/${created2.id}`, action: 'rename', args: { onlyIfUnchanged: true, locale: 'en-US' } },
  ])
})

test('FSDB /agents schema registers read-only computed activityState and synthesizes live waiting/working/error/review/idle dynamically without persisting ephemeral state', async () => {
  assert.equal(isErrorTurnEndReason('rate_limit'), true)
  assert.equal(isErrorTurnEndReason('timeout'), true)
  assert.equal(isErrorTurnEndReason('cancelled'), false)
  assert.equal(isErrorTurnEndReason('aborted'), false)
  assert.equal(isCancelledTurnEndReason('cancelled'), true)
  assert.equal(isCancelledTurnEndReason('aborted'), true)
  assert.equal(isErrorTurnEndReason('complete'), false)
  assert.equal(computeSessionActivityState({ busy: false, lastTurnEndedAt: 2000, lastTurnEndReason: 'cancelled' }), 'idle')
  assert.equal(computeSessionActivityState({ busy: false, lastTurnEndedAt: 2000, lastTurnEndReason: 'aborted' }), 'idle')
  assert.equal(computeSessionActivityState({ busy: false, lastTurnEndedAt: 2000, lastTurnEndReason: 'timeout' }), 'error')
  assert.equal(computeSessionActivityState({ waitingApprovals: 1, busy: true, lastTurnEndReason: 'failed' }), 'waiting')
  assert.equal(computeSessionActivityState({ waitingApprovals: 0, busy: true, lastTurnEndReason: 'failed' }), 'working')
  assert.equal(computeSessionActivityState({ busy: false, lastTurnEndedAt: 2000, lastTurnEndReason: 'rate_limit' }), 'error')
  assert.equal(
    computeSessionActivityState({ busy: false, lastTurnEndedAt: 2000, lastTurnEndReason: 'rate_limit', reviewedAt: 2000 }),
    'idle',
  )
  assert.equal(
    computeSessionActivityState({ busy: false, lastTurnEndedAt: 3000, lastTurnEndReason: 'complete', reviewedAt: 2000 }),
    'review',
  )
  assert.equal(computeSessionActivityState({ busy: false, lastTurnEndedAt: 3000, lastTurnEndReason: 'complete' }), 'review')
  assert.equal(
    computeSessionActivityState({ busy: false, lastTurnEndedAt: 3000, lastTurnEndReason: 'complete', reviewedAt: 3000 }),
    'idle',
  )
  assert.equal(computeSessionActivityState({ busy: false }), 'idle')

  const summaries = [
    { id: 'ag-wait', version: 1, eventCount: 2, title: 'Waiting', updatedAt: 500 },
    { id: 'ag-work', version: 1, eventCount: 2, title: 'Working', updatedAt: 400 },
    { id: 'ag-err', version: 1, eventCount: 2, title: 'Errored', updatedAt: 300 },
    { id: 'ag-rev', version: 1, eventCount: 2, title: 'Review', updatedAt: 200 },
    { id: 'ag-idle', version: 1, eventCount: 1, title: 'Idle', updatedAt: 100 },
  ]
  const patchCalls: unknown[] = []
  const spec = sessionsCollection({
    listSummaries: async () => summaries,
    peekSummary: (id) => summaries.find((s) => s.id === id) ?? null,
    rename: async () => {},
    patchConfig: async (id, patch) => {
      patchCalls.push([id, patch])
    },
    delete: async () => true,
    isBusy: (id) => id === 'ag-wait' || id === 'ag-work',
    waitingApprovals: (id) => (id === 'ag-wait' ? 2 : 0),
    getLastTurnEnd: (id) => {
      if (id === 'ag-err') return { endedAt: 3000, reason: 'rate_limit' }
      if (id === 'ag-rev') return { endedAt: 4000, reason: 'complete' }
      if (id === 'ag-idle') return { endedAt: 1000, reason: 'complete' }
      return undefined
    },
    getReviewedAt: (id) => (id === 'ag-rev' ? 2000 : id === 'ag-idle' ? 1500 : undefined),
  })

  // Schema registers read-only computed sortable activityState + turn-outcome fields
  assert.deepEqual(spec.schema.fields.activityState, {
    type: 'select',
    label: '状态',
    enum: ['waiting', 'working', 'error', 'review', 'idle'],
    computed: true,
    writable: false,
    sortable: true,
  })
  assert.equal(spec.schema.fields.lastTurnEndedAt?.writable, false)
  assert.equal(spec.schema.fields.lastTurnEndReason?.writable, false)

  // db_list /agents synthesizes all 5 states accurately
  const listed = await spec.list()
  const byId = new Map(listed.map((r) => [r.id, r]))
  assert.equal(byId.get('ag-wait')?.activityState, 'waiting')
  assert.equal(byId.get('ag-work')?.activityState, 'working')
  assert.equal(byId.get('ag-err')?.activityState, 'error')
  assert.equal(byId.get('ag-err')?.lastTurnEndedAt, 3000)
  assert.equal(byId.get('ag-err')?.lastTurnEndReason, 'rate_limit')
  assert.equal(byId.get('ag-rev')?.activityState, 'review')
  assert.equal(byId.get('ag-idle')?.activityState, 'idle')

  // db_read /agents/<id> and sync peek return live computed activityState
  assert.equal((await spec.get?.('ag-wait'))?.activityState, 'waiting')
  assert.equal((await spec.get?.('ag-work'))?.activityState, 'working')
  assert.equal((await spec.get?.('ag-err'))?.activityState, 'error')
  assert.equal(spec.peek('ag-err')?.activityState, 'error')

  // listPage supports filtering by activityState on pre-authorized ID-scoped pages
  const filteredPage = await spec.listPage?.({
    ids: summaries.map((s) => s.id),
    filter: { activityState: 'error' },
    sortField: 'updatedAt',
    sortDir: 'desc',
    offset: 0,
    limit: 20,
  })
  assert.equal(filteredPage?.total, 1)
  assert.equal(filteredPage?.rows[0]?.id, 'ag-err')
  assert.equal(filteredPage?.rows[0]?.activityState, 'error')

  // listPage supports semantic priority sorting by activityState in memory (asc & desc)
  const sortedAsc = await spec.listPage?.({
    ids: summaries.map((s) => s.id),
    sortField: 'activityState',
    sortDir: 'asc',
    offset: 0,
    limit: 20,
  })
  assert.deepEqual(
    sortedAsc?.rows.map((r) => r.activityState),
    ['waiting', 'working', 'error', 'review', 'idle'],
  )
  const sortedDesc = await spec.listPage?.({
    ids: summaries.map((s) => s.id),
    sortField: 'activityState',
    sortDir: 'desc',
    offset: 0,
    limit: 20,
  })
  assert.deepEqual(
    sortedDesc?.rows.map((r) => r.activityState),
    ['idle', 'review', 'error', 'working', 'waiting'],
  )

  // Updating activityState via db_update is ignored (never persisted to config)
  await spec.update?.('ag-idle', { activityState: 'working' })
  assert.equal(patchCalls.length, 0)

  // Full SessionsService integration: wires waitingApprovals + isBusy + getLastTurnEnd into /agents collection
  const ctx = new Context()
  await ctx.plugin(sessionStore, { driver: 'memory' })
  const registeredSpecs: Array<ReturnType<typeof sessionsCollection>> = []
  ctx.provide('database' as never)
  ctx.set('database' as never, {
    register: (s: ReturnType<typeof sessionsCollection>) => {
      registeredSpecs.push(s)
      return () => {}
    },
  } as never)
  let pendingMap: Record<string, number> = {}
  ctx.provide('approvals' as never)
  ctx.set('approvals' as never, {
    pendingCountsByAgent: () => pendingMap,
  } as never)
  await ctx.plugin(sessionsPlugin)

  const liveAgent = await ctx.sessions.create('fsdb-live-1')
  await ctx.sessions.append(liveAgent.id, { type: 'turn/start', turn: 1 })
  const endEv = await ctx.sessions.append(liveAgent.id, { type: 'turn/end', turn: 1, reason: 'cancelled' })

  const registeredSpec = registeredSpecs[0]
  assert.ok(registeredSpec)
  const cancelRec = await registeredSpec.get?.(liveAgent.id)
  assert.equal(cancelRec?.activityState, 'idle')
  assert.equal(cancelRec?.lastTurnEndedAt, endEv.ts)
  assert.equal(cancelRec?.lastTurnEndReason, 'cancelled')

  await ctx.sessions.append(liveAgent.id, { type: 'turn/start', turn: 2 })
  const errEv = await ctx.sessions.append(liveAgent.id, { type: 'turn/end', turn: 2, reason: 'rate_limit' })
  const errRec = await registeredSpec.get?.(liveAgent.id)
  assert.equal(errRec?.activityState, 'error')
  assert.equal(errRec?.lastTurnEndedAt, errEv.ts)
  assert.equal(errRec?.lastTurnEndReason, 'rate_limit')

  ctx.agentState.setTerminalBinding(liveAgent.id, {
    cliId: 'claude-code',
    terminalSessionId: `agent-${liveAgent.id}`,
    fallbackKind: 'native',
  })
  ctx.agentState.reportTerminalState(liveAgent.id, { working: true })
  try {
    assert.equal((await registeredSpec.get?.(liveAgent.id))?.activityState, 'working')
    pendingMap = { [liveAgent.id]: 1 }
    assert.equal((await registeredSpec.get?.(liveAgent.id))?.activityState, 'waiting')
    pendingMap = {}
    ctx.agentState.reportTerminalState(liveAgent.id, { waiting: true })
    assert.equal((await registeredSpec.get?.(liveAgent.id))?.activityState, 'waiting')
    ctx.agentState.reportTerminalState(liveAgent.id, { working: false, waiting: false })
    assert.equal((await registeredSpec.get?.(liveAgent.id))?.activityState, 'idle')
    ctx.agentState.reportTerminalState(liveAgent.id, { exitCode: 1 })
    assert.equal((await registeredSpec.get?.(liveAgent.id))?.activityState, 'error')

    // Never-reviewed completed turn via live AgentStateService snapshot must report 'review' (matching frontend hasHostUnreadReview)
    const revSnapAgent = await ctx.sessions.create('fsdb-live-review-unseen')
    await ctx.sessions.append(revSnapAgent.id, { type: 'turn/start', turn: 1 })
    const revSnapEnd = await ctx.sessions.append(revSnapAgent.id, { type: 'turn/end', turn: 1, reason: 'complete' })
    assert.equal((await registeredSpec.get?.(revSnapAgent.id))?.activityState, 'review')
    await ctx.sessions.markReviewed(revSnapAgent.id, revSnapEnd.ts)
    assert.equal((await registeredSpec.get?.(revSnapAgent.id))?.activityState, 'idle')
  } finally {
    await ctx.fiber.dispose()
  }
})

test('/agents schema and blurb expose writable acpModel and acpConfigOptions with agy acp example', () => {
  const spec = sessionsCollection({
    listSummaries: async () => [],
    rename: async () => {},
    patchConfig: async () => {},
    delete: async () => true,
  })
  assert.equal(spec.schema.fields.acpCommand?.writable, true)
  assert.equal(spec.schema.fields.acpModel?.type, 'string')
  assert.equal(spec.schema.fields.acpModel?.writable, true)
  assert.equal(spec.schema.fields.acpConfigOptions?.type, 'string')
  assert.equal(spec.schema.fields.acpConfigOptions?.writable, true)
  assert.deepEqual(spec.schema.fields.acpConfigOptions?.example, {
    model: 'gemini-helium',
    thought_level: 'high',
  })
  const blurb = spec.view?.blurb ?? ''
  assert.match(blurb, /acpModel/)
  assert.match(blurb, /acpConfigOptions/)
  assert.match(blurb, /\{"model":"gemini-helium","thought_level":"high"\}/)
})

test('/agents db_create persists acpConfigOptions and acpModel into config.acp and exposes them in toRecord and agentState', async () => {
  const ctx = new Context()
  await ctx.plugin(sessionStore, { driver: 'memory' })
  const registeredSpecs: Array<ReturnType<typeof sessionsCollection>> = []
  ctx.provide('database' as never)
  ctx.set('database' as never, {
    register: (s: ReturnType<typeof sessionsCollection>) => {
      registeredSpecs.push(s)
      return () => {}
    },
  } as never)
  await ctx.plugin(sessionsPlugin)

  try {
    const spec = registeredSpecs[0]
    assert.ok(spec?.create)

    // 1. Plain object acpConfigOptions with agy acp
    const createdAgy = await spec.create([
      {
        id: 'agy-create-obj',
        title: 'Agy Helium',
        runtime: 'acp',
        acpCommand: 'agy acp',
        acpConfigOptions: { model: 'gemini-helium', thought_level: 'high' },
      },
    ])
    const agyRec = createdAgy[0]
    assert.ok(agyRec)
    assert.equal(agyRec.runtime, 'acp')
    assert.equal(agyRec.acpCommand, 'agy acp')
    assert.equal(agyRec.acpPreset, 'agy')
    assert.equal(agyRec.acpModel, 'gemini-helium')
    assert.deepEqual(agyRec.acpConfigOptions, { model: 'gemini-helium', thought_level: 'high' })
    const agyState = agyRec.agentState as { engine?: { kind?: string; acp?: Record<string, unknown> } } | undefined
    assert.equal(agyState?.engine?.kind, 'acp')
    assert.deepEqual(agyState?.engine?.acp?.configOptions, { model: 'gemini-helium', thought_level: 'high' })

    const persistedAgy = await ctx.sessions.get('agy-create-obj')
    assert.deepEqual(persistedAgy?.config?.acp, {
      preset: 'agy',
      command: 'agy',
      args: ['acp'],
      configOptions: { model: 'gemini-helium', thought_level: 'high' },
    })

    // 2. JSON string payload (matches DatabaseService schema-coerce stringified object path)
    const createdJson = await spec.create([
      {
        id: 'agy-create-json',
        runtime: 'acp',
        acpCommand: 'agy acp',
        acpConfigOptions: JSON.stringify({ model: 'gemini-helium', thought_level: 'medium' }),
      },
    ])
    assert.deepEqual(createdJson[0]?.acpConfigOptions, { model: 'gemini-helium', thought_level: 'medium' })
    assert.equal(createdJson[0]?.acpModel, 'gemini-helium')
    assert.deepEqual((await ctx.sessions.get('agy-create-json'))?.config?.acp?.configOptions, {
      model: 'gemini-helium',
      thought_level: 'medium',
    })

    // 3. acpModel + acpConfigOptions without configOptions.model (e.g. codex-acp)
    const createdCodex = await spec.create([
      {
        id: 'codex-create',
        runtime: 'acp',
        acpCommand: 'npx -y @zed-industries/codex-acp',
        acpModel: 'gpt-5.4',
        acpConfigOptions: { thought_level: 'high' },
      },
    ])
    assert.equal(createdCodex[0]?.acpPreset, 'codex')
    assert.equal(createdCodex[0]?.acpModel, 'gpt-5.4')
    assert.deepEqual(createdCodex[0]?.acpConfigOptions, { thought_level: 'high' })
    assert.deepEqual((await ctx.sessions.get('codex-create'))?.config?.acp, {
      preset: 'codex',
      command: 'npx',
      args: ['-y', '@zed-industries/codex-acp'],
      model: 'gpt-5.4',
      configOptions: { thought_level: 'high' },
    })
  } finally {
    await ctx.fiber.dispose()
  }
})

test('/agents db_update preserves existing config.acp fields, hot-swaps AcpRuntimeService, and cleans up on engine switch or native fallback', async () => {
  const { AcpRuntimeService } = await import('./acp/runtime.ts')
  const ctx = new Context()
  await ctx.plugin(sessionStore, { driver: 'memory' })
  const registeredSpecs: Array<ReturnType<typeof sessionsCollection>> = []
  ctx.provide('database' as never)
  ctx.set('database' as never, {
    register: (s: ReturnType<typeof sessionsCollection>) => {
      registeredSpecs.push(s)
      return () => {}
    },
  } as never)
  await ctx.plugin(sessionsPlugin)

  const acpRuntime = new AcpRuntimeService(ctx)
  const optionUpdates: Array<[string, string, string]> = []
  const modelUpdates: Array<[string, string]> = []
  const disposed: string[] = []
  acpRuntime.setConfigOption = async (id: string, configId: string, value: string) => {
    optionUpdates.push([id, configId, value])
    return true
  }
  acpRuntime.setModel = async (id: string, model: string) => {
    modelUpdates.push([id, model])
    return true
  }
  acpRuntime.disposeSession = (id: string) => {
    disposed.push(id)
    return true
  }

  try {
    const spec = registeredSpecs[0]
    assert.ok(spec?.update)

    await ctx.sessions.create('agy-upd', {
      config: {
        runtime: 'acp',
        acp: {
          preset: 'agy',
          command: 'agy',
          args: ['acp'],
          env: { AGY_TRACE: '1' },
          remoteSessionId: 'remote-agy-1',
          syncedEventSeq: 42,
          configOptions: { model: 'gemini-neon', thought_level: 'high' },
        },
      },
    })

    // 1. Update only acpConfigOptions -> merges & preserves command/args/preset/env/remoteSessionId/syncedEventSeq
    const afterThought = await spec.update('agy-upd', {
      acpConfigOptions: { thought_level: 'medium' },
    })
    assert.deepEqual(afterThought.acpConfigOptions, { model: 'gemini-neon', thought_level: 'medium' })
    assert.equal(afterThought.acpModel, 'gemini-neon')
    assert.deepEqual((await ctx.sessions.get('agy-upd'))?.config?.acp, {
      preset: 'agy',
      command: 'agy',
      args: ['acp'],
      env: { AGY_TRACE: '1' },
      remoteSessionId: 'remote-agy-1',
      syncedEventSeq: 42,
      configOptions: { model: 'gemini-neon', thought_level: 'medium' },
    })
    assert.deepEqual(optionUpdates, [['agy-upd', 'thought_level', 'medium']])
    assert.deepEqual(modelUpdates, [])
    assert.deepEqual(ctx.agentState.getSnapshot('agy-upd').engine, {
      kind: 'acp',
      acp: {
        preset: 'agy',
        command: 'agy',
        args: ['acp'],
        env: { AGY_TRACE: '1' },
        remoteSessionId: 'remote-agy-1',
        syncedEventSeq: 42,
        configOptions: { model: 'gemini-neon', thought_level: 'medium' },
      },
    })

    // 2. Update only acpModel on an engine using configOptions.model -> updates configOptions.model cleanly
    const afterAcpModel = await spec.update('agy-upd', { acpModel: 'gemini-helium' })
    assert.equal(afterAcpModel.acpModel, 'gemini-helium')
    assert.deepEqual(afterAcpModel.acpConfigOptions, { model: 'gemini-helium', thought_level: 'medium' })
    assert.equal((await ctx.sessions.get('agy-upd'))?.config?.acp?.model, undefined)
    assert.equal((await ctx.sessions.get('agy-upd'))?.config?.acp?.remoteSessionId, 'remote-agy-1')
    assert.deepEqual(optionUpdates.at(-1), ['agy-upd', 'model', 'gemini-helium'])
    assert.deepEqual(modelUpdates, [])

    // 3. Pass the SAME acpCommand + acpConfigOptions -> preserves existing configOptions.model & remoteSessionId
    const afterSameCmd = await spec.update('agy-upd', {
      acpCommand: 'agy acp',
      acpConfigOptions: { thought_level: 'low' },
    })
    assert.deepEqual(afterSameCmd.acpConfigOptions, { model: 'gemini-helium', thought_level: 'low' })
    assert.equal((await ctx.sessions.get('agy-upd'))?.config?.acp?.remoteSessionId, 'remote-agy-1')
    assert.equal((await ctx.sessions.get('agy-upd'))?.config?.acp?.syncedEventSeq, 42)
    assert.deepEqual(optionUpdates.at(-1), ['agy-upd', 'thought_level', 'low'])

    // 4. Single-key deletion via null, then full clear via null / '' / {}
    const afterDelKey = await spec.update('agy-upd', { acpConfigOptions: { thought_level: null } })
    assert.deepEqual(afterDelKey.acpConfigOptions, { model: 'gemini-helium' })
    const afterClearAll = await spec.update('agy-upd', { acpConfigOptions: null })
    assert.equal(afterClearAll.acpConfigOptions, undefined)
    assert.equal(afterClearAll.acpModel, '')
    assert.equal((await ctx.sessions.get('agy-upd'))?.config?.acp?.command, 'agy')
    assert.equal((await ctx.sessions.get('agy-upd'))?.config?.acp?.remoteSessionId, 'remote-agy-1')

    // 5. Switch to a DIFFERENT acpCommand -> starts fresh without leaking old agy env/configOptions/remoteSessionId
    const afterSwitchCmd = await spec.update('agy-upd', {
      acpCommand: 'gemini --acp',
      acpModel: 'gemini-2.5-pro',
    })
    assert.equal(afterSwitchCmd.acpPreset, 'gemini')
    assert.equal(afterSwitchCmd.acpCommand, 'gemini --acp')
    assert.equal(afterSwitchCmd.acpModel, 'gemini-2.5-pro')
    assert.equal(afterSwitchCmd.acpConfigOptions, undefined)
    assert.deepEqual((await ctx.sessions.get('agy-upd'))?.config?.acp, {
      preset: 'gemini',
      command: 'gemini',
      args: ['--acp'],
      model: 'gemini-2.5-pro',
    })

    // 6. Update acpModel on gemini --acp -> hot-swaps via setModel
    await spec.update('agy-upd', { acpModel: 'gemini-2.5-flash' })
    assert.deepEqual(modelUpdates, [['agy-upd', 'gemini-2.5-flash']])

    // 7. Switch back to runtime: 'native' -> cleans up config.acp and agentState reflects native immediately
    const afterNative = await spec.update('agy-upd', { runtime: 'native' })
    assert.equal(afterNative.runtime, 'native')
    assert.equal(afterNative.acpCommand, '')
    assert.equal(afterNative.acpModel, '')
    assert.equal(afterNative.acpPreset, undefined)
    assert.equal(afterNative.acpConfigOptions, undefined)
    assert.equal((await ctx.sessions.get('agy-upd'))?.config?.acp, undefined)
    assert.equal(ctx.agentState.getSnapshot('agy-upd').engine.kind, 'native')
    assert.ok(disposed.includes('agy-upd'))

    // 8. Re-enable ACP then clear via empty acpCommand: '' -> cleans up config.acp and switches to native
    await spec.update('agy-upd', { acpCommand: 'agy acp', acpConfigOptions: { model: 'gemini-helium' } })
    assert.equal(ctx.agentState.getSnapshot('agy-upd').engine.kind, 'acp')
    const afterClearCmd = await spec.update('agy-upd', { acpCommand: '' })
    assert.equal(afterClearCmd.runtime, 'native')
    assert.equal(afterClearCmd.acpCommand, '')
    assert.equal(afterClearCmd.acpConfigOptions, undefined)
    assert.equal((await ctx.sessions.get('agy-upd'))?.config?.acp, undefined)
    assert.equal(ctx.agentState.getSnapshot('agy-upd').engine.kind, 'native')
  } finally {
    await ctx.fiber.dispose()
  }
})

test('/agents validates invalid acpModel and acpConfigOptions inputs and rejects ACP options without an ACP command', async () => {
  const ctx = new Context()
  await ctx.plugin(sessionStore, { driver: 'memory' })
  const registeredSpecs: Array<ReturnType<typeof sessionsCollection>> = []
  ctx.provide('database' as never)
  ctx.set('database' as never, {
    register: (s: ReturnType<typeof sessionsCollection>) => {
      registeredSpecs.push(s)
      return () => {}
    },
  } as never)
  await ctx.plugin(sessionsPlugin)

  try {
    const spec = registeredSpecs[0]
    assert.ok(spec?.create && spec?.update)

    await ctx.sessions.create('native-1')
    await ctx.sessions.create('acp-1', {
      config: { runtime: 'acp', acp: { preset: 'agy', command: 'agy', args: ['acp'] } },
    })

    // Non-object / malformed acpConfigOptions rejected
    await assert.rejects(async () => spec.update!('acp-1', { acpConfigOptions: ['bad'] }), /invalid acpConfigOptions/)
    await assert.rejects(async () => spec.update!('acp-1', { acpConfigOptions: 'not-json' }), /invalid acpConfigOptions/)
    await assert.rejects(async () => spec.update!('acp-1', { acpConfigOptions: '123' }), /invalid acpConfigOptions/)
    await assert.rejects(async () => spec.update!('acp-1', { acpConfigOptions: { model: 123 } }), /invalid acpConfigOptions\.model/)
    await assert.rejects(async () => spec.update!('acp-1', { acpConfigOptions: { '  ': 'high' } }), /invalid acpConfigOptions key/)
    await assert.rejects(async () => spec.update!('acp-1', { acpModel: 42 }), /invalid acpModel/)

    // Setting non-empty acpModel / acpConfigOptions on native agent without acpCommand fails clearly
    await assert.rejects(
      async () => spec.update!('native-1', { acpConfigOptions: { model: 'gemini-helium' } }),
      /without an ACP command/,
    )
    await assert.rejects(
      async () => spec.update!('native-1', { acpModel: 'gemini-2.5-pro' }),
      /without an ACP command/,
    )
    await assert.rejects(
      async () => spec.create!([{ title: 'Bad', acpConfigOptions: { model: 'gemini-helium' } }]),
      /without an ACP command/,
    )

    // Clearing empty values on a native agent is a harmless no-op
    const unchanged = await spec.update!('native-1', { acpConfigOptions: null, acpModel: '' })
    assert.equal(unchanged.runtime, 'native')
    assert.equal(unchanged.acpConfigOptions, undefined)
  } finally {
    await ctx.fiber.dispose()
  }
})

test('/agents emits warnings for mismatched native/acp fields without breaking valid calls', async () => {
  const ctx = new Context()
  await ctx.plugin(sessionStore, { driver: 'memory' })
  const registeredSpecs: Array<ReturnType<typeof sessionsCollection>> = []
  ctx.provide('database' as never)
  ctx.set('database' as never, {
    register: (s: ReturnType<typeof sessionsCollection>) => {
      registeredSpecs.push(s)
      return () => {}
    },
  } as never)
  await ctx.plugin(sessionsPlugin)

  try {
    const spec = registeredSpecs[0]
    assert.ok(spec?.create && spec?.update)

    // 1. create with runtime=acp + top-level native model/provider -> succeeds with warning
    const [createdAcp] = await spec.create([
      {
        id: 'warn-acp-create',
        runtime: 'acp',
        acpCommand: 'agy acp',
        model: 'gpt-5',
        provider: 'openai',
      },
    ])
    assert.ok(createdAcp)
    const createAcpWarnings = getRecordWarnings(createdAcp)
    assert.equal(createAcpWarnings.length, 1)
    assert.match(createAcpWarnings[0]!, /model/)
    assert.match(createAcpWarnings[0]!, /provider/)
    assert.match(createAcpWarnings[0]!, /acpModel/)
    assert.match(createAcpWarnings[0]!, /acpConfigOptions/)
    assert.match(createAcpWarnings[0]!, /\{"model":"gemini-helium","thought_level":"high"\}/)

    // 2. update existing acp agent with native model (runtime omitted) -> succeeds with warning
    const updatedAcp = await spec.update('warn-acp-create', { model: 'deepseek-chat' })
    const updAcpWarnings = getRecordWarnings(updatedAcp)
    assert.equal(updAcpWarnings.length, 1)
    assert.match(updAcpWarnings[0]!, /model/)
    assert.match(updAcpWarnings[0]!, /acpModel/)

    // 3. update switching to acp via acpCommand + native provider -> succeeds with warning
    await ctx.sessions.create('warn-switch-acp')
    const switchedAcp = await spec.update('warn-switch-acp', {
      acpCommand: 'gemini --acp',
      provider: 'anthropic',
    })
    const switchedWarnings = getRecordWarnings(switchedAcp)
    assert.equal(switchedWarnings.length, 1)
    assert.match(switchedWarnings[0]!, /provider/)

    // 4. create with explicit runtime=native + acpModel/acpConfigOptions -> succeeds with warning (no throw)
    const [createdNative] = await spec.create([
      {
        id: 'warn-native-create',
        runtime: 'native',
        acpModel: 'gemini-2.5-pro',
        acpConfigOptions: { thought_level: 'high' },
      },
    ])
    assert.ok(createdNative)
    assert.equal(createdNative.runtime, 'native')
    const createNativeWarnings = getRecordWarnings(createdNative)
    assert.equal(createNativeWarnings.length, 1)
    assert.match(createNativeWarnings[0]!, /acpModel/)
    assert.match(createNativeWarnings[0]!, /acpConfigOptions/)

    // 5. update with explicit runtime=native + acpModel/acpConfigOptions -> clears acp & warns
    const updatedNative = await spec.update('warn-acp-create', {
      runtime: 'native',
      acpModel: 'gemini-helium',
      acpConfigOptions: { model: 'gemini-helium', thought_level: 'high' },
    })
    assert.equal(updatedNative.runtime, 'native')
    assert.equal(updatedNative.acpCommand, '')
    const updNativeWarnings = getRecordWarnings(updatedNative)
    assert.equal(updNativeWarnings.length, 1)
    assert.match(updNativeWarnings[0]!, /acpModel/)
    assert.match(updNativeWarnings[0]!, /acpConfigOptions/)

    // 6. Valid calls and clearing empty values produce zero warnings
    const [cleanAcp] = await spec.create([
      { id: 'warn-clean-acp', runtime: 'acp', acpCommand: 'agy acp', acpConfigOptions: { model: 'gemini-helium' } },
    ])
    assert.deepEqual(getRecordWarnings(cleanAcp), [])
    const clearedModel = await spec.update('warn-clean-acp', { model: '', provider: '' })
    assert.deepEqual(getRecordWarnings(clearedModel), [])
    const [cleanNative] = await spec.create([
      { id: 'warn-clean-native', runtime: 'native', provider: 'openai', model: 'gpt-5' },
    ])
    assert.deepEqual(getRecordWarnings(cleanNative), [])
  } finally {
    await ctx.fiber.dispose()
  }
})

test('/agents query and inspect support seq and raw full event JSON with safe base64 truncation', async () => {
  const bigBase64 = `data:image/png;base64,${'A'.repeat(6000)}`
  const events: SessionEvent[] = [
    {
      type: 'user/message',
      seq: 1,
      ts: 1001,
      kind: 'wake',
      text: '请看这张截图',
      images: [
        {
          name: 'shot.png',
          mime: 'image/png',
          url: bigBase64,
          path: '/tmp/shot.png',
        },
        {
          name: 'small.png',
          mime: 'image/png',
          url: 'https://example.com/small.png',
          path: '/tmp/small.png',
        },
      ],
    },
    {
      type: 'assistant/message',
      seq: 2,
      ts: 1002,
      text: '',
      tool_calls: [{ id: 'tc-1', name: 'db_read', arguments: '{"path":"/agents/s1"}' }],
      usage: { inputTokens: 120, outputTokens: 30, totalTokens: 150 },
    },
    {
      type: 'tool/result',
      seq: 3,
      ts: 1003,
      id: 'tc-1',
      name: 'db_read',
      ok: true,
      detail: JSON.stringify({ ok: true, nested: { a: 1, b: 'full-detail-kept' } }),
    },
  ]

  const spec = sessionsCollection({
    listSummaries: async () => [],
    rename: async () => undefined,
    patchConfig: async () => undefined,
    delete: async () => true,
    require: async (id) => ({ id, events, config: { title: 'Test' } }),
  })

  const query = spec.actions?.find((item) => item.id === 'query')
  const inspect = spec.actions?.find((item) => item.id === 'inspect')
  assert.ok(query?.parameters?.properties && 'seq' in (query.parameters.properties as Record<string, unknown>))
  assert.ok(query?.parameters?.properties && 'raw' in (query.parameters.properties as Record<string, unknown>))
  assert.ok(inspect?.parameters?.properties && 'seq' in (inspect.parameters.properties as Record<string, unknown>))
  assert.match(spec.view?.blurb ?? '', /args\.seq/)
  assert.match(spec.view?.blurb ?? '', /args\.raw/)

  // 1. query default stays compact (no event field)
  const compactList = (await query?.run!('s1', { id: 's1' }, { type: 'user/message' })) as {
    hits: number
    results: Array<Record<string, unknown>>
  }
  assert.equal(compactList.hits, 1)
  assert.equal(compactList.results[0]?.event, undefined)

  // 2. query with seq returns full raw event JSON and protects huge base64 while keeping image metadata
  const bySeqImg = (await query?.run!('s1', { id: 's1' }, { seq: 1 })) as {
    hits: number
    seq: number
    event: { images: Array<{ name: string; mime: string; url: string; path?: string }>; text: string }
    truncatedFields?: string[]
  }
  assert.equal(bySeqImg.hits, 1)
  assert.equal(bySeqImg.seq, 1)
  assert.equal(bySeqImg.event.text, '请看这张截图')
  assert.equal(bySeqImg.event.images[0]?.name, 'shot.png')
  assert.equal(bySeqImg.event.images[0]?.mime, 'image/png')
  assert.equal(bySeqImg.event.images[0]?.path, '/tmp/shot.png')
  assert.match(bySeqImg.event.images[0]?.url ?? '', /truncated from 6022 chars/)
  assert.equal(bySeqImg.event.images[1]?.url, 'https://example.com/small.png')
  assert.ok(bySeqImg.truncatedFields?.some((f) => f.includes('images[0].url')))

  // 3. query with seq on assistant/message preserves tool_calls and usage
  const bySeqTool = (await query?.run!('s1', { id: 's1' }, { seq: 2 })) as {
    hits: number
    event: { tool_calls?: Array<{ id: string; name: string; arguments: string }>; usage?: { totalTokens?: number } }
  }
  assert.equal(bySeqTool.hits, 1)
  assert.deepEqual(bySeqTool.event.tool_calls, [{ id: 'tc-1', name: 'db_read', arguments: '{"path":"/agents/s1"}' }])
  assert.equal(bySeqTool.event.usage?.totalTokens, 150)

  // 4. query with seq + explicit raw: false returns compact summary row
  const bySeqCompact = (await query?.run!('s1', { id: 's1' }, { seq: 3, raw: false })) as {
    hits: number
    event?: unknown
    results: Array<{ seq: number; summary: string; detail?: string }>
  }
  assert.equal(bySeqCompact.hits, 1)
  assert.equal(bySeqCompact.event, undefined)
  assert.equal(bySeqCompact.results[0]?.seq, 3)
  assert.equal(bySeqCompact.results[0]?.detail, undefined)

  // 5. query with raw: true returns full raw events alongside summaries
  const rawList = (await query?.run!('s1', { id: 's1' }, { type: 'tool/result', raw: true })) as {
    hits: number
    results: Array<{ seq: number; summary: string; event: { detail: string; ok: boolean } }>
  }
  assert.equal(rawList.hits, 1)
  assert.equal(rawList.results[0]?.event.ok, true)
  assert.match(rawList.results[0]?.event.detail ?? '', /full-detail-kept/)

  // 6. query with missing seq returns hits=0
  const missing = (await query?.run!('s1', { id: 's1' }, { seq: 999 })) as { hits: number; event: unknown }
  assert.equal(missing.hits, 0)
  assert.equal(missing.event, null)

  // 7. inspect with seq returns full raw event JSON; without seq keeps regular shape
  const inspectedSeq = (await inspect?.run!('s1', { id: 's1' }, { seq: 2 })) as {
    hits: number
    event: { tool_calls?: Array<{ name: string }> }
  }
  assert.equal(inspectedSeq.hits, 1)
  assert.equal(inspectedSeq.event.tool_calls?.[0]?.name, 'db_read')

  const inspectedRegular = (await inspect?.run!('s1', { id: 's1' }, { limit: 2 })) as {
    eventCount: number
    recent: Array<{ role: string; text: string }>
  }
  assert.equal(inspectedRegular.eventCount, 3)
  assert.equal(inspectedRegular.recent.length, 1)
  assert.equal(inspectedRegular.recent[0]?.role, 'user')
})

test('sessionsCollection wires per-account reviewedAt so user A clearing review/error never clears user B', async () => {
  const ctx = new Context()
  await ctx.plugin(sessionStore, { driver: 'memory' })
  const registeredSpecs: Array<ReturnType<typeof sessionsCollection>> = []
  ctx.provide('database' as never)
  ctx.set('database' as never, {
    register: (s: ReturnType<typeof sessionsCollection>) => {
      registeredSpecs.push(s)
      return () => {}
    },
  } as never)
  await ctx.plugin(sessionsPlugin)

  try {
    const spec = registeredSpecs[0]!
    const revAgent = await ctx.sessions.create('ag-review-iso')
    await ctx.sessions.append(revAgent.id, { type: 'turn/start', turn: 1 })
    const endEv = await ctx.sessions.append(revAgent.id, { type: 'turn/end', turn: 1, reason: 'complete' })

    // Both accounts seed an initial cursor before the turn ended
    await ctx.sessions.markReviewed(revAgent.id, endEv.ts - 1000, 'acc-a')
    await ctx.sessions.markReviewed(revAgent.id, endEv.ts - 1000, 'acc-b')

    const beforeA = await runWithAccount('acc-a', () => spec.list())
    const beforeB = await runWithAccount('acc-b', () => spec.list())
    assert.equal(beforeA.find((r) => r.id === revAgent.id)?.activityState, 'review')
    assert.equal(beforeB.find((r) => r.id === revAgent.id)?.activityState, 'review')

    // User A reviews the turn; User B must still see 'review'
    await ctx.sessions.markReviewed(revAgent.id, endEv.ts, 'acc-a')
    const afterA = await runWithAccount('acc-a', () => spec.list())
    const afterB = await runWithAccount('acc-b', () => spec.list())
    assert.equal(afterA.find((r) => r.id === revAgent.id)?.activityState, 'idle')
    assert.equal(afterB.find((r) => r.id === revAgent.id)?.activityState, 'review')

    // Error clearing is also isolated per account
    const errAgent = await ctx.sessions.create('ag-err-iso')
    await ctx.sessions.append(errAgent.id, { type: 'turn/start', turn: 1 })
    const errEnd = await ctx.sessions.append(errAgent.id, { type: 'turn/end', turn: 1, reason: 'rate_limit' })
    await ctx.sessions.markReviewed(errAgent.id, errEnd.ts, 'acc-a')
    assert.equal((await runWithAccount('acc-a', () => spec.get?.(errAgent.id)))?.activityState, 'idle')
    assert.equal((await runWithAccount('acc-b', () => spec.get?.(errAgent.id)))?.activityState, 'error')
  } finally {
    await ctx.fiber.dispose()
  }
})

test('sessionsCollection clear and compact actions append system/compact, clear ACP remote session state, and dispose pooled ACP process', async () => {
  const ctx = new Context()
  await ctx.plugin(sessionStore, { driver: 'memory' })
  const registeredSpecs: Array<ReturnType<typeof sessionsCollection>> = []
  const disposedIds: string[] = []
  ctx.provide('database' as never)
  ctx.set('database' as never, {
    register: (s: ReturnType<typeof sessionsCollection>) => {
      registeredSpecs.push(s)
      return () => {}
    },
  } as never)
  ctx.provide('acpRuntime' as never)
  ctx.set('acpRuntime' as never, {
    disposeSession: (id: string) => {
      disposedIds.push(id)
      return true
    },
  } as never)
  await ctx.plugin(sessionsPlugin)

  try {
    const spec = registeredSpecs[0]!
    const clearAction = spec.actions?.find((a) => a.id === 'clear')
    const compactAction = spec.actions?.find((a) => a.id === 'compact')
    assert.ok(clearAction?.run)
    assert.ok(compactAction?.run)

    const agent = await ctx.sessions.create('ag-acp-reset', {
      config: {
        runtime: 'acp',
        acp: {
          preset: 'gemini',
          command: 'gemini',
          args: ['--acp'],
          remoteSessionId: 'remote-gem-1',
          syncedEventSeq: 12,
        },
        acpRemoteSessions: {
          'gemini --acp': { sessionId: 'remote-gem-1', syncedEventSeq: 12 },
          'claude --acp': { sessionId: 'remote-claude-9', syncedEventSeq: 5 },
        },
      },
    })
    await ctx.sessions.append(agent.id, { type: 'user/message', text: 'old turn', kind: 'wake' })

    // 1. compact without args.text returns guide only and does NOT mutate session or dispose ACP
    const guideRes = (await compactAction.run(agent.id, { id: agent.id }, {})) as { kind?: string }
    assert.equal(guideRes.kind, 'guide')
    assert.equal(disposedIds.length, 0)
    assert.equal((await ctx.sessions.require(agent.id)).config?.acp?.remoteSessionId, 'remote-gem-1')

    // 2. compact with args.text appends system/compact, clears active remoteSessionId/syncedEventSeq & current engine cache, disposes ACP
    const compactRes = (await compactAction.run(agent.id, { id: agent.id }, { text: 'Phase 1 done' })) as {
      ok?: boolean
      acpReset?: boolean
    }
    assert.equal(compactRes.ok, true)
    assert.equal(compactRes.acpReset, true)
    assert.deepEqual(disposedIds, [agent.id])

    const afterCompact = await ctx.sessions.require(agent.id)
    const compactEv = afterCompact.events.at(-1)
    assert.equal(compactEv?.type, 'system/compact')
    assert.equal(compactEv?.type === 'system/compact' ? compactEv.text : null, 'Phase 1 done')
    assert.equal(afterCompact.config?.acp?.remoteSessionId, undefined)
    assert.equal(afterCompact.config?.acp?.syncedEventSeq, undefined)
    assert.equal(afterCompact.config?.acpRemoteSessions?.['gemini --acp'], undefined)
    assert.equal(afterCompact.config?.acpRemoteSessions?.['claude --acp']?.sessionId, 'remote-claude-9')

    // 3. Re-seed remote session and run clear action -> appends empty system/compact & resets ACP again
    await ctx.sessions.patchConfig(agent.id, {
      acp: {
        preset: 'gemini',
        command: 'gemini',
        args: ['--acp'],
        remoteSessionId: 'remote-gem-2',
        syncedEventSeq: 20,
      },
    })
    const clearRes = (await clearAction.run(agent.id, { id: agent.id }, {})) as {
      ok?: boolean
      acpReset?: boolean
    }
    assert.equal(clearRes.ok, true)
    assert.equal(clearRes.acpReset, true)
    assert.deepEqual(disposedIds, [agent.id, agent.id])

    const afterClear = await ctx.sessions.require(agent.id)
    const clearEv = afterClear.events.at(-1)
    assert.equal(clearEv?.type, 'system/compact')
    assert.equal(clearEv?.type === 'system/compact' ? clearEv.text : null, '')
    assert.equal(afterClear.config?.acp?.remoteSessionId, undefined)
    assert.equal(afterClear.config?.acp?.syncedEventSeq, undefined)
    assert.equal(afterClear.config?.acpRemoteSessions?.['gemini --acp'], undefined)
  } finally {
    await ctx.fiber.dispose()
  }
})

test('PERF-09: queryAgentsListPageAsync rejects ineligible filter/sort with 0 SQL queries before touching record_meta', async () => {
  const { queryAgentsListPageAsync } = await import('./sessions-collection.ts')
  const executedSql: string[] = []
  const fakeDriver = {
    dialect: 'sqlite' as const,
    async query<T>(sql: string): Promise<T[]> {
      executedSql.push(sql)
      return []
    },
    async queryOne<T>(sql: string): Promise<T | undefined> {
      executedSql.push(sql)
      return undefined
    },
    async execute(sql: string) {
      executedSql.push(sql)
      return { changes: 0 }
    },
    async transaction<T>(fn: (tx: any) => Promise<T>): Promise<T> {
      return fn(fakeDriver)
    },
    async close() {},
  }

  // Computed activityState filter cannot push down to SQL -> must return null with 0 SQL
  const resFilter = await queryAgentsListPageAsync(fakeDriver as any, {
    filter: { activityState: 'running' },
    sortField: 'updatedAt',
    sortDir: 'desc',
    limit: 20,
    offset: 0,
  })
  assert.equal(resFilter, null)
  assert.equal(executedSql.length, 0, `expected 0 SQL for ineligible filter, got: ${executedSql.join('; ')}`)

  // Computed activityState sort cannot push down to SQL -> must return null with 0 SQL
  const resSort = await queryAgentsListPageAsync(fakeDriver as any, {
    sortField: 'activityState',
    sortDir: 'asc',
    limit: 20,
    offset: 0,
  })
  assert.equal(resSort, null)
  assert.equal(executedSql.length, 0, `expected 0 SQL for ineligible sort, got: ${executedSql.join('; ')}`)
})

test('PERF-09: sessionsCollection listPage skips duplicate hydrateReviewedAts when sessions.listPage already hydrated it', async () => {
  let hydrateCalls = 0
  const spec = sessionsCollection({
    listSummaries: async () => [],
    listPage: async () => ({
      rows: [{ id: 'a1', title: 'Agent 1', updatedAt: 1000, eventCount: 2 }],
      total: 1,
    }),
    hydrateReviewedAts: async () => {
      hydrateCalls += 1
      return new Map()
    },
    rename: async () => {},
    patchConfig: async () => {},
    delete: async () => true,
  })

  const page = await spec.listPage?.({
    sortField: 'updatedAt',
    sortDir: 'desc',
    limit: 20,
    offset: 0,
  })
  assert.equal(page?.rows.length, 1)
  assert.equal(hydrateCalls, 0, 'sessions.listPage path must not invoke hydrateReviewedAts a second time')
})


