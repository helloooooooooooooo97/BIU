import { mkdir, mkdtemp, realpath, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'vitest'
import assert from 'node:assert/strict'
import { Context, Service } from 'cordis'
import {
  currentPromptLocale,
  runWithAccount,
  runWithAgent,
  runWithAgentTokenContext,
  runWithRequestWorkspace,
} from '@biu/host-runtime/data-paths'
import type { AgentDispatchPort, BlobStorePort } from '@biu/host-runtime/ports'
import * as agents from '@biu/host-sessions/agents'
import * as agentLoop from '@biu/host-sessions/loop'
import * as sessionStore from '@biu/host-sessions/store'
import * as sessions from '@biu/host-sessions'
import * as systemPrompt from '@biu/host-sessions/system-prompt'
import { readArtifactFile } from '@biu/host-sessions/artifacts'
import * as tools from '@biu/host-tools'
import { registerChatHttpRoutes } from './chat-http-routes.ts'
import * as chatModule from './index.ts'
import { ChatService, DEFAULT_CHAT_SYSTEM_PROMPT_EN, DEFAULT_CHAT_SYSTEM_PROMPT_ZH } from './index.ts'

const TINY_PNG = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==',
  'base64',
)

type RouteHandler = (route: {
  params: Record<string, string>
  query: URLSearchParams
  req: { headers: Record<string, string> }
  res: {
    headersSent: boolean
    statusCode: number
    headers: Record<string, string | number>
    body: Buffer | null
    writeHead: (status: number, headers: Record<string, string | number>) => void
    end: (data?: Buffer | string) => void
  }
  json: () => Promise<unknown>
  bytes: () => Promise<Buffer>
  send: (status: number, body: unknown) => void
}) => Promise<void> | void

function createMemoryBlobService(ctx: Context) {
  const store = new Map<string, Buffer>()
  const calls: Array<{ op: 'put' | 'get' | 'list'; key: string; rootDir?: string }> = []
  const fullKey = (key: string, rootDir?: string) => `${rootDir ?? ''}::${key}`

  class MemoryBlob extends Service implements BlobStorePort {
    readonly driver = 'memory-test'
    constructor(c: Context) {
      super(c, 'blob')
    }
    async put(key: string, data: Buffer | Uint8Array | string, opts?: { contentType?: string; rootDir?: string }) {
      const buf = typeof data === 'string' ? Buffer.from(data) : Buffer.from(data)
      calls.push({ op: 'put', key, rootDir: opts?.rootDir })
      store.set(fullKey(key, opts?.rootDir), buf)
      return { key, size: buf.byteLength, contentType: opts?.contentType }
    }
    async get(key: string, opts?: { rootDir?: string }) {
      calls.push({ op: 'get', key, rootDir: opts?.rootDir })
      return store.get(fullKey(key, opts?.rootDir)) ?? null
    }
    async head() {
      return null
    }
    async delete() {
      return false
    }
    async list(prefix = '', opts?: { rootDir?: string }) {
      calls.push({ op: 'list', key: prefix, rootDir: opts?.rootDir })
      const scope = `${opts?.rootDir ?? ''}::`
      const out: string[] = []
      for (const k of store.keys()) {
        if (!k.startsWith(scope)) continue
        const rel = k.slice(scope.length)
        if (!prefix || rel.startsWith(prefix)) out.push(rel)
      }
      return out
    }
    async putCas() {
      return { hash: '', name: '', size: 0 }
    }
    async getCas() {
      return null
    }
    signAssetTicket() {
      return { uid: '', ws: '', exp: 0, sig: '' }
    }
    verifyAssetTicket() {
      return null
    }
    resolveDownloadUrl(name: string) {
      return name
    }
  }

  new MemoryBlob(ctx)
  return { store, calls }
}

async function setupRoutesHarness() {
  const ctx = new Context()
  const routes = new Map<string, RouteHandler>()
  ctx.provide('http' as never)
  ctx.set('http' as never, {
    route(method: string, path: string, handler: RouteHandler) {
      routes.set(`${method} ${path}`, handler)
    },
  } as never)

  const sentMessages: Array<{ text: string; opts: unknown }> = []
  const cancelledSessions: string[] = []
  let localAgentCreateCount = 0
  ctx.provide('agents' as never)
  ctx.set('agents' as never, {
    isBusy: () => false,
    listInbox: () => [],
    create: async (agentId: string) => {
      localAgentCreateCount += 1
      return {
        agentId,
        send: async (text: string, opts: unknown) => {
          sentMessages.push({ text, opts })
          return { text: 'ok', steps: [] }
        },
        inject: () => {},
        flush: async () => ({ flushed: 0 }),
        cancel: () => {
          cancelledSessions.push(agentId)
        },
      }
    },
  } as never)

  await ctx.plugin(sessionStore, { driver: 'memory' })
  await ctx.plugin(sessions)
  await ctx.plugin(tools)
  const blob = createMemoryBlobService(ctx)

  const stubChat = {
    activateAccount: async () => {},
    patch: async () => ({}),
    publicView: () => ({}),
    resolveEffective: () => ({ defaults: {}, effective: {} }),
    contextWindowFor: () => '200k',
    testConnection: async () => ({ ok: true, endpointId: 'default' }),
    markEndpointReachable: async () => ({}),
    invalidateEndpoint: async () => ({}),
    complete: async () => ({ text: '' }),
  } as unknown as ChatService

  registerChatHttpRoutes(ctx, stubChat)

  async function invoke(
    method: string,
    pattern: string,
    opts: {
      params?: Record<string, string>
      query?: Record<string, string>
      headers?: Record<string, string>
      json?: unknown
      bytes?: Buffer
    } = {},
  ) {
    const handler = routes.get(`${method} ${pattern}`)
    assert.ok(handler, `route not registered: ${method} ${pattern}`)
    let status = 0
    let jsonBody: unknown = undefined
    const res = {
      headersSent: false,
      statusCode: 0,
      headers: {} as Record<string, string | number>,
      body: null as Buffer | null,
      writeHead(s: number, headers: Record<string, string | number>) {
        res.statusCode = s
        status = s
        res.headers = headers
      },
      end(data?: Buffer | string) {
        res.headersSent = true
        if (data !== undefined) {
          res.body = typeof data === 'string' ? Buffer.from(data) : Buffer.from(data)
        }
      },
    }
    await handler({
      params: opts.params ?? {},
      query: new URLSearchParams(opts.query ?? {}),
      req: { headers: opts.headers ?? {} },
      res,
      json: async () => opts.json ?? {},
      bytes: async () => opts.bytes ?? Buffer.alloc(0),
      send: (s, body) => {
        status = s
        jsonBody = body
      },
    })
    return { status, json: jsonBody, binary: res.body, headers: res.headers }
  }

  return {
    ctx,
    blob,
    routes,
    invoke,
    sentMessages,
    cancelledSessions,
    getLocalAgentCreateCount: () => localAgentCreateCount,
  }
}

test('chat-http-routes routes dropped files, artifact downloads, pasted images, and request image lifting through BlobStorePort', async () => {
  const base = await mkdtemp(join(tmpdir(), 'biu-chat-routes-blob-'))
  const prevCwd = process.cwd()
  process.chdir(base)
  try {
    const { ctx, blob, invoke } = await setupRoutesHarness()
    const record = await ctx.sessions.create()

    // 1. POST /api/agents/:id/artifacts -> persistDroppedFile -> blob.put
    const upload = await invoke('POST', '/api/agents/:id/artifacts', {
      params: { id: record.id },
      query: { name: 'drop.png' },
      headers: { 'content-type': 'image/png' },
      bytes: TINY_PNG,
    })
    assert.equal(upload.status, 200)
    assert.ok(blob.calls.some((c) => c.op === 'put' && c.key === 'drop.png'))
    assert.equal(await readArtifactFile(record.id, 'drop.png', base), null)

    // 2. GET /api/agents/:id/artifacts/:name -> readArtifactFile -> blob.get
    const download = await invoke('GET', '/api/agents/:id/artifacts/:name', {
      params: { id: record.id, name: 'drop.png' },
    })
    assert.equal(download.status, 200)
    assert.deepEqual(download.binary, TINY_PNG)
    assert.ok(blob.calls.some((c) => c.op === 'get' && c.key === 'drop.png'))

    // 3. POST /api/agents/:id/messages with pasted image -> persistPastedImages -> blob.put
    const dataUrl = `data:image/png;base64,${TINY_PNG.toString('base64')}`
    const msgRes = await invoke('POST', '/api/agents/:id/messages', {
      params: { id: record.id },
      json: {
        text: 'look',
        images: [{ name: 'clip.png', mime: 'image/png', url: dataUrl }],
      },
    })
    assert.equal(msgRes.status, 200)
    assert.ok(blob.calls.some((c) => c.op === 'put' && c.key === 'clip.png'))
    assert.equal(await readArtifactFile(record.id, 'clip.png', base), null)

    // 4. GET /api/agents/:id/events/:seq/request -> liftToolImages -> blob.get
    await ctx.sessions.append(record.id, { type: 'user/message', text: 'check', kind: 'wake' })
    await ctx.sessions.append(record.id, {
      type: 'assistant/message',
      text: '',
      tool_calls: [{ id: 'tc1', name: 'bash', arguments: '{}' }],
    })
    await ctx.sessions.append(record.id, {
      type: 'tool/result',
      id: 'tc1',
      name: 'bash',
      ok: true,
      detail: JSON.stringify({ artifacts: [{ name: 'drop.png', mime: 'image/png' }] }),
    })
    const finalEvt = await ctx.sessions.append(record.id, {
      type: 'assistant/message',
      text: 'done',
    })

    const getCallsBefore = blob.calls.filter((c) => c.op === 'get' && c.key === 'drop.png').length
    const reqRes = await invoke('GET', '/api/agents/:id/events/:seq/request', {
      params: { id: record.id, seq: String(finalEvt.seq) },
    })
    assert.equal(reqRes.status, 200)
    const getCallsAfter = blob.calls.filter((c) => c.op === 'get' && c.key === 'drop.png').length
    assert.equal(getCallsAfter, getCallsBefore + 1)

    const payload = reqRes.json as { messages: Array<{ role: string; content: unknown }> }
    const toolMsg = payload.messages.find((m) => m.role === 'tool')
    assert.ok(Array.isArray(toolMsg?.content), 'tool message should be lifted with image_url from BlobStorePort')
    const imgPart = (toolMsg!.content as Array<{ type: string; image_url?: { url: string } }>).find(
      (p) => p.type === 'image_url',
    )
    assert.equal(imgPart?.image_url?.url, dataUrl)
  } finally {
    process.chdir(prevCwd)
    await rm(base, { recursive: true, force: true })
  }
})

test('chat-http-routes dispatches turns & cancels via distributed async AgentDispatchPort when isDistributed=true and preserves local execution when false', async () => {
  const { ctx, invoke, sentMessages, cancelledSessions, getLocalAgentCreateCount } = await setupRoutesHarness()
  const record = await ctx.sessions.create()

  const dispatched: Array<{ agentId: string; prompt: string; workspaceId?: string; accountId?: string }> = []
  const remoteCancels: string[] = []

  class AsyncDistributedDispatch extends Service implements AgentDispatchPort {
    readonly driver = 'redis-dispatch-test'
    isDistributed = true
    constructor(c: Context) {
      super(c, 'agentDispatch')
    }
    dispatchSessionTurn(input: { agentId: string; prompt: string; workspaceId?: string; accountId?: string }) {
      dispatched.push(input)
      return new Promise<{ text: string; agentId: string; steps?: number }>((resolve) =>
        setTimeout(() => resolve({ text: 'remote-reply', agentId: input.agentId, steps: 2 }), 2),
      )
    }
    cancelSessionTurn(agentId: string) {
      remoteCancels.push(agentId)
      return new Promise<boolean>((resolve) => setTimeout(() => resolve(true), 2))
    }
  }

  const dispatchSvc = new AsyncDistributedDispatch(ctx)

  // 1. Distributed mode: messages & cancel route to AgentDispatchPort, never local ctx.agents
  const msgRes = await runWithAccount('acc-worker-1', () =>
    runWithRequestWorkspace('ws-cloud-1', () =>
      invoke('POST', '/api/agents/:id/messages', {
        params: { id: record.id },
        json: { text: 'hello distributed worker', wait: true },
      }),
    ),
  )
  assert.equal(msgRes.status, 200)
  assert.equal((msgRes.json as { text?: string }).text, 'remote-reply')
  assert.equal((msgRes.json as { steps?: number }).steps, 2)
  assert.equal((msgRes.json as { queued?: boolean }).queued, false)
  assert.equal(dispatched.length, 1)
  assert.deepEqual(dispatched[0], {
    agentId: record.id,
    prompt: 'hello distributed worker',
    workspaceId: 'ws-cloud-1',
    accountId: 'acc-worker-1',
  })
  assert.equal(sentMessages.length, 0)
  assert.equal(getLocalAgentCreateCount(), 0)

  // Distributed inject must NOT execute a full turn via dispatchSessionTurn
  const injectDistRes = await invoke('POST', '/api/agents/:id/messages', {
    params: { id: record.id },
    json: { text: 'do not run turn', kind: 'inject' },
  })
  assert.equal(injectDistRes.status, 501)
  assert.equal(dispatched.length, 1, 'distributed inject must not trigger dispatchSessionTurn')

  // Distributed turn preserves extraTools on session config and embeds liveContext in prompt
  const richDistRes = await invoke('POST', '/api/agents/:id/messages', {
    params: { id: record.id },
    json: {
      text: 'inspect page',
      wait: true,
      extraTools: ['db_read'],
      liveContext: { agentId: record.id, route: '/database/pages' },
    },
  })
  assert.equal(richDistRes.status, 200)
  assert.equal(dispatched.length, 2)
  assert.match(dispatched[1]!.prompt, /inspect page/)
  assert.match(dispatched[1]!.prompt, /\/database\/pages/)
  assert.deepEqual((await ctx.sessions.require(record.id)).config?.extraTools, ['db_read'])

  const cancelRes = await invoke('POST', '/api/agents/:id/cancel', {
    params: { id: record.id },
  })
  assert.equal(cancelRes.status, 200)
  assert.equal((cancelRes.json as { ok: boolean }).ok, true)
  assert.equal((cancelRes.json as { cancelled: boolean }).cancelled, true)
  assert.equal((cancelRes.json as { agentState: { state: string } }).agentState.state, 'idle')
  assert.deepEqual(remoteCancels, [record.id])
  assert.equal(cancelledSessions.length, 0)
  assert.equal(getLocalAgentCreateCount(), 0)

  // 2. Local mode (isDistributed = false): preserves exact in-process execution
  dispatchSvc.isDistributed = false
  const localMsgRes = await invoke('POST', '/api/agents/:id/messages', {
    params: { id: record.id },
    json: { text: 'hello local' },
  })
  assert.equal(localMsgRes.status, 200)
  assert.equal(sentMessages.length, 1)
  assert.equal(sentMessages[0]!.text, 'hello local')
  assert.equal(dispatched.length, 2)

  const localCancelRes = await invoke('POST', '/api/agents/:id/cancel', {
    params: { id: record.id },
  })
  assert.equal(localCancelRes.status, 200)
  assert.deepEqual(cancelledSessions, [record.id])
  assert.equal(remoteCancels.length, 1)

  // 3. ChatService.complete also routes through distributed AgentDispatchPort when isDistributed=true
  ctx.provide('systemPrompt' as never)
  ctx.set('systemPrompt' as never, { register: () => () => {} } as never)
  ;(ctx.agents as unknown as { configure: () => void }).configure = () => {}
  const chatSvc = new ChatService(ctx)
  dispatchSvc.isDistributed = true
  const completeRes = await runWithAccount('acc-worker-2', () =>
    runWithRequestWorkspace('ws-cloud-2', () =>
      chatSvc.complete([{ role: 'user', content: 'distributed complete' }], record.id),
    ),
  )
  assert.equal(completeRes.text, 'remote-reply')
  assert.equal(dispatched.length, 3)
  assert.deepEqual(dispatched[2], {
    agentId: record.id,
    prompt: 'distributed complete',
    workspaceId: 'ws-cloud-2',
    accountId: 'acc-worker-2',
  })
})

test('chat.persona and chat.goal prompt sections localize in en-US while preserving custom overrides', async () => {
  const ctx = new Context()
  await ctx.plugin(tools)
  await ctx.plugin(sessionStore, { driver: 'memory' })
  await ctx.plugin(sessions)
  await ctx.plugin(systemPrompt)
  ctx.provide('hub' as never)
  ctx.set('hub' as never, {} as never)
  ctx.provide('llm' as never)
  ctx.set('llm' as never, {} as never)
  ctx.provide('agents' as never)
  ctx.set('agents' as never, { configure: () => {} } as never)

  const chat = new ChatService(ctx)
  const session = await ctx.sessions.create('locale-persona-1', {
    config: {
      goal: { id: 'g-1', objective: 'Ship v2 release', status: 'pursuing', turns: 0 },
    },
  })

  // Default Chinese chat persona translates to English in en-US mode
  const enDefault = runWithAgent(session.id, () => ctx.systemPrompt.assemble(undefined, { locale: 'en-US' }))
  assert.ok(enDefault.includes(DEFAULT_CHAT_SYSTEM_PROMPT_EN))
  assert.match(enDefault, /The user attached an active goal via \/goal/)
  assert.match(enDefault, /Objective: Ship v2 release/)
  assert.doesNotMatch(enDefault, /[\u4e00-\u9fff]/)

  // zh-CN keeps Chinese persona and goal sections
  const zhDefault = runWithAgent(session.id, () => ctx.systemPrompt.assemble(undefined, { locale: 'zh-CN' }))
  assert.ok(zhDefault.includes(DEFAULT_CHAT_SYSTEM_PROMPT_ZH))
  assert.match(zhDefault, /用户用 \/goal 挂上了当前目标/)

  // Explicit custom session systemPrompt is preserved verbatim in en-US mode
  await ctx.sessions.patchConfig(session.id, { systemPrompt: 'Custom specialist instructions.' })
  const enCustom = runWithAgent(session.id, () => ctx.systemPrompt.assemble(undefined, { locale: 'en-US' }))
  assert.match(enCustom, /Custom specialist instructions\./)

  // Explicit chat config patch overrides default persona too
  await chat.patch({ systemPrompt: 'Global custom persona.' }, { persist: false })
  await ctx.sessions.patchConfig(session.id, { systemPrompt: '' })
  const enGlobalCustom = runWithAgent(session.id, () => ctx.systemPrompt.assemble(undefined, { locale: 'en-US' }))
  assert.match(enGlobalCustom, /Global custom persona\./)
})

test('POST /api/agents/:id/messages forwards X-Biu-Locale / Accept-Language to local agent turn, distributed dispatch, and assembled system/prompt', async () => {
  // 1. Mock harness: verify headers propagate to sendOpts, inject, flush, /api/chat, and distributed dispatch
  const ctx = new Context()
  const routes = new Map<string, RouteHandler>()
  ctx.provide('http' as never)
  ctx.set('http' as never, {
    route(method: string, path: string, handler: RouteHandler) {
      routes.set(`${method} ${path}`, handler)
    },
  } as never)

  const seen: {
    send?: { opts: unknown; als?: string }
    inject?: { opts: unknown; als?: string }
    flushAls?: string
    chatComplete?: { opts: unknown; als?: string }
    dispatched?: unknown
  } = {}

  ctx.provide('agents' as never)
  ctx.set('agents' as never, {
    isBusy: () => false,
    listInbox: () => [],
    create: async (agentId: string) => ({
      agentId,
      send: async (_text: string, opts: unknown) => {
        seen.send = { opts, als: currentPromptLocale() }
        return { text: 'ok', steps: [] }
      },
      inject: (_text: string, opts: unknown) => {
        seen.inject = { opts, als: currentPromptLocale() }
      },
      flush: async () => {
        seen.flushAls = currentPromptLocale()
        return { flushed: true }
      },
      cancel: () => {},
    }),
  } as never)

  await ctx.plugin(sessionStore, { driver: 'memory' })
  await ctx.plugin(sessions)
  await ctx.plugin(tools)

  const stubChat = {
    activateAccount: async () => {},
    patch: async () => ({}),
    publicView: () => ({}),
    resolveEffective: () => ({ defaults: {}, effective: {} }),
    contextWindowFor: () => '200k',
    testConnection: async () => ({ ok: true, endpointId: 'default' }),
    markEndpointReachable: async () => ({}),
    invalidateEndpoint: async () => ({}),
    complete: async (_messages: unknown, _agentId?: string, opts?: unknown) => {
      seen.chatComplete = { opts, als: currentPromptLocale() }
      return { text: 'hi', agentId: 's1' }
    },
  } as unknown as ChatService

  registerChatHttpRoutes(ctx, stubChat)
  const record = await ctx.sessions.create()

  const callRoute = async (
    method: string,
    pattern: string,
    opts: { params?: Record<string, string>; headers?: Record<string, string>; json?: unknown },
  ) => {
    const handler = routes.get(`${method} ${pattern}`)!
    let status = 0
    let body: unknown
    await handler({
      params: opts.params ?? {},
      query: new URLSearchParams(),
      req: { headers: opts.headers ?? {} },
      res: {
        headersSent: false,
        statusCode: 0,
        headers: {},
        body: null,
        writeHead() {},
        end() {},
      },
      json: async () => opts.json ?? {},
      bytes: async () => Buffer.alloc(0),
      send: (s, b) => {
        status = s
        body = b
      },
    })
    return { status, body }
  }

  const msgRes = await callRoute('POST', '/api/agents/:id/messages', {
    params: { id: record.id },
    headers: { 'x-biu-locale': 'en-US' },
    json: { text: '???', wait: true },
  })
  assert.equal(msgRes.status, 200)
  assert.equal((seen.send?.opts as { locale?: string })?.locale, 'en-US')
  assert.equal(seen.send?.als, 'en-US')

  const injectRes = await callRoute('POST', '/api/agents/:id/messages', {
    params: { id: record.id },
    headers: { 'accept-language': 'en-GB,en;q=0.9' },
    json: { text: 'follow up', kind: 'inject' },
  })
  assert.equal(injectRes.status, 200)
  assert.equal((seen.inject?.opts as { locale?: string })?.locale, 'en-US')
  assert.equal(seen.inject?.als, 'en-US')

  const flushRes = await callRoute('POST', '/api/agents/:id/inbox/flush', {
    params: { id: record.id },
    headers: { 'x-biu-locale': 'en-US' },
  })
  assert.equal(flushRes.status, 200)
  assert.equal(seen.flushAls, 'en-US')

  const chatRes = await callRoute('POST', '/api/chat', {
    headers: { 'x-biu-locale': 'en-US' },
    json: { text: '???' },
  })
  assert.equal(chatRes.status, 200)
  assert.deepEqual(seen.chatComplete, { opts: { locale: 'en-US' }, als: 'en-US' })

  class DistributedLocaleDispatch extends Service implements AgentDispatchPort {
    readonly driver = 'test-dist'
    isDistributed = true
    constructor(c: Context) {
      super(c, 'agentDispatch')
    }
    async dispatchSessionTurn(input: {
      agentId: string
      prompt: string
      workspaceId?: string
      accountId?: string
      locale?: string
    }) {
      seen.dispatched = input
      return { text: 'ok', agentId: input.agentId, steps: 0 }
    }
  }
  new DistributedLocaleDispatch(ctx)

  const distRes = await callRoute('POST', '/api/agents/:id/messages', {
    params: { id: record.id },
    headers: { 'x-biu-locale': 'en-US' },
    json: { text: '???', wait: true },
  })
  assert.equal(distRes.status, 200)
  assert.equal((seen.dispatched as { locale?: string })?.locale, 'en-US')

  // 2. Real end-to-end agent turn: POST /api/agents/:id/messages with X-Biu-Locale: en-US
  //    produces an English system/prompt event inside the session log
  const e2eCtx = new Context()
  const e2eRoutes = new Map<string, RouteHandler>()
  e2eCtx.provide('http' as never)
  e2eCtx.set('http' as never, {
    route(method: string, path: string, handler: RouteHandler) {
      e2eRoutes.set(`${method} ${path}`, handler)
    },
  } as never)
  e2eCtx.provide('hub' as never)
  e2eCtx.set('hub' as never, {} as never)
  e2eCtx.provide('llm' as never)
  e2eCtx.set('llm' as never, {
    forConfig: () => ({
      chat: async () => ({ content: 'How can I help?', toolCalls: [] }),
    }),
  } as never)

  await e2eCtx.plugin(sessionStore, { driver: 'memory' })
  await e2eCtx.plugin(sessions)
  await e2eCtx.plugin(tools)
  await e2eCtx.plugin(systemPrompt)
  await e2eCtx.plugin(agentLoop)
  await e2eCtx.plugin(agents)
  await e2eCtx.plugin(chatModule)

  const e2eSession = await e2eCtx.sessions.create('e2e-en-1', { locale: 'en-US' })
  const handler = e2eRoutes.get('POST /api/agents/:id/messages')!
  let e2eStatus = 0
  let e2eBody: unknown
  await handler({
    params: { id: e2eSession.id },
    query: new URLSearchParams(),
    req: { headers: { 'x-biu-locale': 'en-US' } },
    res: {
      headersSent: false,
      statusCode: 0,
      headers: {},
      body: null,
      writeHead() {},
      end() {},
    },
    json: async () => ({
      text: '???',
      wait: true,
      liveContext: { agentId: e2eSession.id, sessionTitle: 'Helper', route: '/database/pages' },
    }),
    bytes: async () => Buffer.alloc(0),
    send: (s, b) => {
      e2eStatus = s
      e2eBody = b
    },
  })
  assert.equal(e2eStatus, 200, JSON.stringify(e2eBody))
  const persisted = await e2eCtx.sessions.require(e2eSession.id)
  const sysPromptEvent = persisted.events.find((event) => event.type === 'system/prompt')
  assert.equal(sysPromptEvent?.type, 'system/prompt')
  if (sysPromptEvent?.type === 'system/prompt') {
    assert.match(sysPromptEvent.text, /You are an assistant in the BIU workspace/)
    assert.ok(sysPromptEvent.text.includes(DEFAULT_CHAT_SYSTEM_PROMPT_EN))
    assert.match(sysPromptEvent.text, /Available tools change as plugins load or unload/)
    assert.match(sysPromptEvent.text, /Reply language preference: .*English \(en-US\)/)
    assert.doesNotMatch(sysPromptEvent.text, /Current UI/)
    assert.doesNotMatch(sysPromptEvent.text, /[\u4e00-\u9fff]/)
  }
  const userMsgEvent = persisted.events.find((event) => event.type === 'user/message')
  assert.equal(userMsgEvent?.type, 'user/message')
  if (userMsgEvent?.type === 'user/message') {
    assert.equal(userMsgEvent.text, '???')
    assert.match(userMsgEvent.liveContext ?? '', /Current UI/)
    assert.match(userMsgEvent.liveContext ?? '', /Route: \/database\/pages/)
    assert.doesNotMatch(userMsgEvent.liveContext ?? '', /[\u4e00-\u9fff]/)
  }
})

test('GET /api/agents/:id/inbox does not allocate LiveAgent and malformed JSON bodies return 400', async () => {
  const harness = await setupRoutesHarness()
  const session = await harness.ctx.sessions.create('inbox-read-only')

  const inboxRes = await harness.invoke('GET', '/api/agents/:id/inbox', { params: { id: session.id } })
  assert.equal(inboxRes.status, 200)
  assert.equal(harness.getLocalAgentCreateCount(), 0)

  for (const key of [
    'POST /api/chat/config',
    'PUT /api/agents/:id/project',
    'POST /api/agents/:id/messages',
    'POST /api/chat',
  ]) {
    const handler = harness.routes.get(key)!
    let status = 0
    await handler({
      params: { id: session.id },
      query: new URLSearchParams(),
      req: { headers: {} },
      res: {
        headersSent: false,
        statusCode: 0,
        headers: {},
        body: null,
        writeHead() {},
        end() {},
      },
      json: async () => {
        throw new SyntaxError('Unexpected token')
      },
      bytes: async () => Buffer.alloc(0),
      send: (s: number) => {
        status = s
      },
    })
    assert.equal(status, 400, `${key} should return 400 on malformed JSON`)

    let nullStatus = 0
    await handler({
      params: { id: session.id },
      query: new URLSearchParams(),
      req: { headers: {} },
      res: {
        headersSent: false,
        statusCode: 0,
        headers: {},
        body: null,
        writeHead() {},
        end() {},
      },
      json: async () => null,
      bytes: async () => Buffer.alloc(0),
      send: (s: number) => {
        nullStatus = s
      },
    })
    assert.equal(nullStatus, 400, `${key} should return 400 on null JSON body`)
  }
})

test('PATCH /api/agents/:id/config persists defaultRuntime/defaultAcp (without remoteSessionId) for subsequent POST /api/agents', async () => {
  const { applyChatConfigPatch, defaults, mergePersisted, persistedChatConfig } = await import('./chat-config.ts')
  const base = defaults()
  applyChatConfigPatch(base, {
    defaultRuntime: 'acp',
    defaultAcp: { preset: 'agy', command: 'agy', args: ['acp'], model: 'gemini-4-neon-high', remoteSessionId: 'drop-me' },
  })
  const saved = persistedChatConfig(base, false)
  assert.deepEqual(saved.defaultAcp, { preset: 'agy', command: 'agy', args: ['acp'], model: 'gemini-4-neon-high' })
  const restored = mergePersisted(defaults(), saved as never)
  assert.equal(restored.defaultRuntime, 'acp')
  assert.deepEqual(restored.defaultAcp, { preset: 'agy', command: 'agy', args: ['acp'], model: 'gemini-4-neon-high' })

  const routes = new Map<string, RouteHandler>()
  const records = new Map<string, { id: string; version: number; config: Record<string, unknown>; events: unknown[] }>()
  let defaultState: { runtime: 'native' | 'acp'; acp?: Record<string, unknown> } = { runtime: 'native' }

  const fakeCtx = {
    http: {
      route: (method: string, path: string, handler: RouteHandler) => {
        routes.set(`${method} ${path}`, handler)
      },
    },
    sessions: {
      create: async (id: string, opts: { title?: string; config?: Record<string, unknown> } = {}) => {
        const rec = { id: id || `agent-${records.size + 1}`, version: 1, config: { ...(opts.config ?? {}) }, events: [] }
        records.set(rec.id, rec)
        return rec
      },
      peek: (id: string) => records.get(id),
      get: async (id: string) => records.get(id) ?? null,
      inWorkspace: () => true,
      patchConfig: async (id: string, patch: Record<string, unknown>) => {
        const rec = records.get(id)!
        rec.config = { ...rec.config, ...patch }
        return rec
      },
    },
  }
  const fakeChat = {
    activateAccount: async () => undefined,
    resolveEffective: (id: string) => ({ defaults: {}, effective: records.get(id)?.config ?? {} }),
    getDefaultAcpRuntime: () => defaultState,
    patch: async (next: { defaultRuntime?: 'native' | 'acp'; defaultAcp?: Record<string, unknown> }) => {
      if (next.defaultRuntime) defaultState.runtime = next.defaultRuntime
      if (next.defaultAcp) defaultState.acp = next.defaultAcp
    },
  }

  registerChatHttpRoutes(fakeCtx as never, fakeChat as never)
  const callRoute = async (method: string, path: string, id = '', body: unknown = {}) => {
    const handler = routes.get(`${method} ${path}`)!
    let status = 0
    let payload: Record<string, unknown> = {}
    await handler({
      params: id ? { id } : {},
      query: new URLSearchParams(),
      req: { headers: {} },
      res: {
        headersSent: false,
        statusCode: 0,
        headers: {},
        body: null,
        writeHead() {},
        end() {},
      },
      json: async () => body,
      bytes: async () => Buffer.alloc(0),
      send: (s, b) => {
        status = s
        payload = (b ?? {}) as Record<string, unknown>
      },
    })
    return { status, payload }
  }

  const created1 = await callRoute('POST', '/api/agents')
  assert.equal(created1.status, 201)
  const agent1Id = String(created1.payload.id)

  // Without setAsDefault: true, PATCH /api/agents/:id/config does NOT mutate global defaultRuntime
  const patchedNoDefault = await callRoute('PATCH', '/api/agents/:id/config', agent1Id, {
    runtime: 'acp',
    acp: { preset: 'agy', command: 'agy', args: ['acp'], model: 'gemini-4-neon-high', remoteSessionId: 'old-remote-1' },
  })
  assert.equal(patchedNoDefault.status, 200)
  assert.equal(defaultState.runtime, 'native')

  // With setAsDefault: true, PATCH /api/agents/:id/config updates global defaultRuntime (without remoteSessionId)
  const patched = await callRoute('PATCH', '/api/agents/:id/config', agent1Id, {
    runtime: 'acp',
    acp: { preset: 'agy', command: 'agy', args: ['acp'], model: 'gemini-4-neon-high', remoteSessionId: 'old-remote-1' },
    setAsDefault: true,
  })
  assert.equal(patched.status, 200)
  assert.equal(defaultState.runtime, 'acp')
  assert.deepEqual(defaultState.acp, { preset: 'agy', command: 'agy', args: ['acp'], model: 'gemini-4-neon-high' })

  const created2 = await callRoute('POST', '/api/agents')
  assert.equal(created2.status, 201)
  assert.deepEqual(created2.payload.config, {
    runtime: 'acp',
    acp: { preset: 'agy', command: 'agy', args: ['acp'], model: 'gemini-4-neon-high' },
  })

  await callRoute('PATCH', '/api/agents/:id/config', agent1Id, { runtime: 'native', setAsDefault: true })
  const created3 = await callRoute('POST', '/api/agents')
  assert.equal(created3.status, 201)
  assert.deepEqual(created3.payload.config, {})
})

test('POST /api/chat/acp/models reads agentLoop via ctx.get without requiring inject', async () => {
  const ctx = new Context()
  const probed: Array<{ command: string; args?: string[] }> = []
  ctx.provide('agentLoop' as never, {
    probeAcpModels: async (acp: { command: string; args?: string[] }) => {
      probed.push(acp)
      return {
        availableModels: [{ modelId: 'gemini-helium-high', name: 'Gemini Helium (High)' }],
        configOptions: [
          {
            id: 'model',
            name: 'Model',
            category: 'model',
            currentValue: 'gemini-helium',
            options: [{ value: 'gemini-helium', name: 'Gemini Helium' }],
          },
        ],
      }
    },
  } as never)

  const routes = new Map<string, RouteHandler>()
  const fakeHttp = {
    route: (method: string, path: string, handler: RouteHandler) => {
      routes.set(`${method} ${path}`, handler)
    },
  }
  ctx.provide('http' as never, fakeHttp as never)
  // 模拟一个未声明 inject: ['agentLoop'] 的 Cordis 派生上下文，确认不会抛出 "cannot get property agentLoop without inject"
  ctx.inject(['http'], (httpCtx) => {
    registerChatHttpRoutes(httpCtx, {
      activateAccount: async () => undefined,
      resolveEffective: () => ({ defaults: {}, effective: {} }),
    } as never)
  })
  await new Promise((r) => setTimeout(r, 20))

  const handler = routes.get('POST /api/chat/acp/models')!
  assert.ok(handler)
  let status = 0
  let body: Record<string, unknown> = {}
  await handler({
    params: {},
    query: new URLSearchParams(),
    req: { headers: {} },
    res: { headersSent: false, statusCode: 0, headers: {}, body: null, writeHead() {}, end() {} },
    json: async () => ({ preset: 'agy', command: 'agy', args: ['acp'] }),
    bytes: async () => Buffer.alloc(0),
    send: (s, b) => {
      status = s
      body = (b ?? {}) as Record<string, unknown>
    },
  })
  assert.equal(status, 200)
  assert.equal(body.ok, true)
  assert.equal(probed.length, 1)
  assert.equal(probed[0]?.command, 'agy')
})

test('PATCH /api/agents/:id/config updates defaultRuntime across codex -> native -> claude-code with real SessionsService', async () => {
  const ctx = new Context()
  const disposed: string[] = []
  ctx.provide('agentLoop' as never, {
    disposeAcpSession: (id: string) => disposed.push(id),
  } as never)
  await ctx.plugin(sessionStore, { driver: 'memory' })
  await ctx.plugin(sessions)

  const routes = new Map<string, RouteHandler>()
  ctx.provide('http' as never, {
    route: (method: string, path: string, handler: RouteHandler) => {
      routes.set(`${method} ${path}`, handler)
    },
  } as never)

  let defaultRuntime: 'native' | 'acp' = 'native'
  let defaultAcp: { preset?: string; command: string; args?: string[] } | undefined
  const fakeChat = {
    activateAccount: async () => undefined,
    getDefaultAcpRuntime: () => (defaultAcp ? { runtime: defaultRuntime, acp: defaultAcp } : { runtime: defaultRuntime }),
    patch: async (next: { defaultRuntime?: 'native' | 'acp'; defaultAcp?: { preset?: string; command: string; args?: string[] } | null }) => {
      if (next.defaultRuntime) defaultRuntime = next.defaultRuntime
      if (next.defaultAcp === null) defaultAcp = undefined
      else if (next.defaultAcp) defaultAcp = next.defaultAcp
      return {}
    },
    resolveEffective: () => ({ defaults: {}, effective: {} }),
  }

  ctx.inject(['http', 'sessions'], (routeCtx) => {
    registerChatHttpRoutes(routeCtx, fakeChat as never)
  })
  await new Promise((r) => setTimeout(r, 20))

  async function call(key: string, params: Record<string, string>, payload: Record<string, unknown>) {
    let status = 0
    let body: Record<string, unknown> = {}
    const handler = routes.get(key)!
    assert.ok(handler, `missing route ${key}`)
    await handler({
      params,
      query: new URLSearchParams(),
      req: { headers: {} },
      res: { headersSent: false, statusCode: 0, headers: {}, body: null, writeHead() {}, end() {} },
      json: async () => payload,
      bytes: async () => Buffer.alloc(0),
      send: (s, b) => {
        status = s
        body = (b ?? {}) as Record<string, unknown>
      },
    })
    return { status, body }
  }

  // 1. Create initial agent -> native, then switch it to codex (with setAsDefault: true)
  const a1 = await call('POST /api/agents', {}, {})
  assert.equal(a1.status, 201)
  const a1Id = String(a1.body.id)
  const pCodex = await call('PATCH /api/agents/:id/config', { id: a1Id }, {
    runtime: 'acp',
    acp: { preset: 'codex', command: 'npx', args: ['-y', '@zed-industries/codex-acp'] },
    setAsDefault: true,
  })
  assert.equal(pCodex.status, 200)
  assert.equal(defaultRuntime, 'acp')
  assert.equal(defaultAcp?.preset, 'codex')

  // 2. Create a2 -> inherits codex, then switch a2 to native (with setAsDefault: true)
  const a2 = await call('POST /api/agents', {}, {})
  assert.equal(a2.status, 201)
  assert.equal((a2.body.config as { acp?: { preset?: string } })?.acp?.preset, 'codex')
  const a2Id = String(a2.body.id)
  const pNative = await call('PATCH /api/agents/:id/config', { id: a2Id }, { runtime: 'native', setAsDefault: true })
  assert.equal(pNative.status, 200)
  assert.equal(defaultRuntime, 'native')

  // 3. Create a3 -> must inherit native (NOT stuck on codex!)
  const a3 = await call('POST /api/agents', {}, {})
  assert.equal(a3.status, 201)
  assert.equal((a3.body.config as { runtime?: string } | undefined)?.runtime, undefined)

  // 4. Switch a3 to claude-code (with setAsDefault: true) -> a4 inherits claude-code
  const a3Id = String(a3.body.id)
  const pClaude = await call('PATCH /api/agents/:id/config', { id: a3Id }, {
    runtime: 'acp',
    acp: { preset: 'claude-code', command: 'npx', args: ['-y', '@zed-industries/claude-code-acp'] },
    setAsDefault: true,
  })
  assert.equal(pClaude.status, 200)
  const a4 = await call('POST /api/agents', {}, {})
  assert.equal(a4.status, 201)
  assert.equal((a4.body.config as { acp?: { preset?: string } })?.acp?.preset, 'claude-code')
})


test('POST /api/agents/:id/messages kind=steer steers a busy agent and falls back to send when idle', async () => {
  const ctx = new Context()
  const routes = new Map<string, RouteHandler>()
  ctx.provide('http' as never)
  ctx.set('http' as never, {
    route(method: string, path: string, handler: RouteHandler) {
      routes.set(`${method} ${path}`, handler)
    },
  } as never)

  const calls: string[] = []
  let busy = true
  ctx.provide('agents' as never)
  ctx.set('agents' as never, {
    isBusy: () => busy,
    listInbox: () => [],
    create: async (agentId: string) => ({
      agentId,
      send: async (text: string) => {
        calls.push(`send:${text}`)
        return { text: 'ok', steps: [] }
      },
      inject: (text: string) => calls.push(`inject:${text}`),
      steer: (text: string) => calls.push(`steer:${text}`),
      flush: async () => ({ flushed: true }),
      cancel: () => {},
    }),
  } as never)

  await ctx.plugin(sessionStore, { driver: 'memory' })
  await ctx.plugin(sessions)
  await ctx.plugin(tools)
  const stubChat = {
    activateAccount: async () => {},
    resolveEffective: () => ({ defaults: {}, effective: {} }),
  } as unknown as ChatService
  registerChatHttpRoutes(ctx, stubChat)
  const record = await ctx.sessions.create()

  const post = async (json: unknown) => {
    let status = 0
    let body: unknown
    await routes.get('POST /api/agents/:id/messages')!({
      params: { id: record.id },
      query: new URLSearchParams(),
      req: { headers: {} },
      res: { headersSent: false, statusCode: 0, headers: {}, body: null, writeHead() {}, end() {} },
      json: async () => json,
      bytes: async () => Buffer.alloc(0),
      send: (s: number, b: unknown) => {
        status = s
        body = b
      },
    } as never)
    return { status, body: body as { queued?: boolean } }
  }

  ctx.agentState.reportWorking(record.id, true)
  const running = await post({ text: 'nudge', kind: 'steer' })
  assert.equal(running.status, 200)
  assert.equal(running.body.queued, true)
  assert.deepEqual(calls, ['steer:nudge'])

  busy = false
  ctx.agentState.reportWorking(record.id, false)
  const idle = await post({ text: 'nudge-idle', kind: 'steer' })
  assert.equal(idle.status, 200)
  assert.deepEqual(calls, ['steer:nudge', 'send:nudge-idle'])
})

test('GET /api/agents exposes per-agent waitingApprovals from ctx.approvals in-memory map', async () => {
  const ctx = new Context()
  const routes = new Map<string, RouteHandler>()
  ctx.provide('http' as never)
  ctx.set('http' as never, {
    route(method: string, path: string, handler: RouteHandler) {
      routes.set(`${method} ${path}`, handler)
    },
  } as never)
  ctx.provide('agents' as never)
  ctx.set('agents' as never, {
    isBusy: () => false,
    listInbox: () => [],
  } as never)

  await ctx.plugin(sessionStore, { driver: 'memory' })
  await ctx.plugin(sessions)
  await ctx.plugin(tools)
  const s1 = await ctx.sessions.create('agent-wait-1')
  const s2 = await ctx.sessions.create('agent-idle-2')

  ctx.provide('approvals' as never)
  ctx.set('approvals' as never, {
    pendingCountsByAgent: () => ({ [s1.id]: 2 }),
  } as never)

  const stubChat = {
    activateAccount: async () => {},
    resolveEffective: () => ({ defaults: {}, effective: {} }),
  } as unknown as ChatService
  registerChatHttpRoutes(ctx, stubChat)

  let status = 0
  let body: {
    sessions?: Array<{ id: string; agentState?: { state: string; waitingCount?: number; waitingSource?: string } }>
  } = {}
  await routes.get('GET /api/agents')!({
    params: {},
    query: new URLSearchParams(),
    req: { headers: {} },
    res: { headersSent: false, statusCode: 0, headers: {}, body: null, writeHead() {}, end() {} },
    json: async () => ({}),
    bytes: async () => Buffer.alloc(0),
    send: (s: number, b: unknown) => {
      status = s
      body = b as typeof body
    },
  } as never)

  assert.equal(status, 200)
  const item1 = body.sessions?.find((row) => row.id === s1.id)
  const item2 = body.sessions?.find((row) => row.id === s2.id)
  assert.equal(item1?.agentState?.state, 'waiting')
  assert.equal(item1?.agentState?.waitingCount, 2)
  assert.equal(item1?.agentState?.waitingSource, 'approval')
  assert.equal(item2?.agentState?.state, 'idle')
  assert.equal(item2?.agentState?.waitingCount, undefined)
})

test('GET /api/agents and GET /api/agents/:id (full & incremental) expose Host-authoritative agentState across terminal-cli working/waiting/idle', async () => {
  const { ctx, invoke } = await setupRoutesHarness()
  const active = await ctx.sessions.create('agent-ext-busy')
  const idle = await ctx.sessions.create('agent-ext-idle')
  await ctx.sessions.append(active.id, { type: 'turn/start', turn: 1 })

  ctx.agentState.setTerminalBinding(active.id, {
    cliId: 'claude-code',
    terminalSessionId: `agent-${active.id}`,
    fallbackKind: 'native',
  })
  ctx.agentState.reportTerminalState(active.id, { working: true })

  const listRes = await invoke('GET', '/api/agents')
  assert.equal(listRes.status, 200)
  const sessionsList = (
    listRes.json as {
      sessions: Array<{
        id: string
        agentState: { state: string; waitingSource?: string; engine: { kind: string; terminal?: { cliId: string } } }
      }>
    }
  ).sessions
  const activeRow = sessionsList.find((s) => s.id === active.id)
  assert.equal(activeRow?.agentState.state, 'working')
  assert.equal(activeRow?.agentState.engine.kind, 'terminal-cli')
  assert.equal(activeRow?.agentState.engine.terminal?.cliId, 'claude-code')
  assert.equal(sessionsList.find((s) => s.id === idle.id)?.agentState.state, 'idle')

  const detailRes = await invoke('GET', '/api/agents/:id', { params: { id: active.id } })
  assert.equal(detailRes.status, 200)
  assert.equal((detailRes.json as { agentState: { state: string } }).agentState.state, 'working')

  // PTY waiting approval prompt transitions state to waiting with waitingSource='terminal-prompt'
  ctx.agentState.reportTerminalState(active.id, { waiting: true })
  const deltaRes = await invoke('GET', '/api/agents/:id', {
    params: { id: active.id },
    query: { afterSeq: '0' },
  })
  assert.equal(deltaRes.status, 200)
  const deltaState = (deltaRes.json as { agentState: { state: string; waitingSource?: string } }).agentState
  assert.equal(deltaState.state, 'waiting')
  assert.equal(deltaState.waitingSource, 'terminal-prompt')

  // Once external CLI turn ends and terminal releases, all endpoints report idle + native
  ctx.agentState.setTerminalBinding(active.id, null)
  const listAfter = await invoke('GET', '/api/agents')
  assert.equal(
    (listAfter.json as { sessions: Array<{ id: string; agentState: { state: string } }> }).sessions.find(
      (s) => s.id === active.id,
    )?.agentState.state,
    'idle',
  )
  const detailAfter = await invoke('GET', '/api/agents/:id', { params: { id: active.id } })
  assert.equal((detailAfter.json as { agentState: { state: string } }).agentState.state, 'idle')
  const deltaAfter = await invoke('GET', '/api/agents/:id', {
    params: { id: active.id },
    query: { afterSeq: '0' },
  })
  assert.equal((deltaAfter.json as { agentState: { state: string } }).agentState.state, 'idle')
})

test('POST /api/agents/:id/messages forwards liveContext clientId and workbench metadata to WorkbenchService', async () => {
  const { ctx, invoke } = await setupRoutesHarness()
  const record = await ctx.sessions.create('agent-wb-route')
  const recorded: Array<Record<string, unknown>> = []
  ctx.provide('workbench' as never)
  ctx.set('workbench' as never, {
    recordAgentClientContext(input: Record<string, unknown>) {
      recorded.push(input)
    },
  } as never)

  const res = await runWithAccount('acc-wb', () =>
    runWithRequestWorkspace('ws-wb', () =>
      invoke('POST', '/api/agents/:id/messages', {
        params: { id: record.id },
        json: {
          text: '在右边打开一个终端',
          liveContext: {
            clientId: 'tab-99',
            workbenchMode: 'independent',
            workbenchId: 'coding-1',
            workbenchOpen: true,
          },
        },
      }),
    ),
  )

  assert.equal(res.status, 200)
  assert.equal(recorded.length, 1)
  assert.deepEqual(recorded[0], {
    agentId: record.id,
    clientId: 'tab-99',
    workspaceId: 'ws-wb',
    accountId: 'acc-wb',
    workbenchMode: 'independent',
    workbenchId: 'coding-1',
    workbenchOpen: true,
  })
})

test('GET /api/agents exposes lastTurnEndedAt and lastTurnEndReason for completed/errored sessions and omits while busy', async () => {
  const { ctx, invoke } = await setupRoutesHarness()
  const okAgent = await ctx.sessions.create('agent-review-persist')
  const errAgent = await ctx.sessions.create('agent-error-persist')
  const busyAgent = await ctx.sessions.create('agent-running-now')

  await ctx.sessions.append(okAgent.id, { type: 'turn/start', turn: 1 })
  const okEnd = await ctx.sessions.append(okAgent.id, { type: 'turn/end', turn: 1, reason: 'complete' })

  await ctx.sessions.append(errAgent.id, { type: 'turn/start', turn: 1 })
  const errEnd = await ctx.sessions.append(errAgent.id, { type: 'turn/end', turn: 1, reason: 'rate_limit' })

  await ctx.sessions.append(busyAgent.id, { type: 'turn/start', turn: 1 })
  await ctx.sessions.append(busyAgent.id, { type: 'turn/end', turn: 1, reason: 'cancelled' })
  await ctx.sessions.append(busyAgent.id, { type: 'turn/start', turn: 2 })

  ctx.agentState.setTerminalBinding(busyAgent.id, {
    cliId: 'claude-code',
    terminalSessionId: `agent-${busyAgent.id}`,
    fallbackKind: 'native',
  })
  ctx.agentState.reportTerminalState(busyAgent.id, { working: true })
  const res = await invoke('GET', '/api/agents')
  assert.equal(res.status, 200)
  const rows = (
    res.json as {
      sessions: Array<{
        id: string
        agentState: {
          state: string
          errorReason?: string
          lastTurnEndedAt?: number
          lastTurnEndReason?: string
        }
      }>
    }
  ).sessions

  const okRow = rows.find((r) => r.id === okAgent.id)
  assert.equal(okRow?.agentState.state, 'idle')
  assert.equal(okRow?.agentState.lastTurnEndedAt, okEnd.ts)
  assert.equal(okRow?.agentState.lastTurnEndReason, 'complete')

  const errRow = rows.find((r) => r.id === errAgent.id)
  assert.equal(errRow?.agentState.state, 'error')
  assert.equal(errRow?.agentState.errorReason, 'rate_limit')
  assert.equal(errRow?.agentState.lastTurnEndedAt, errEnd.ts)
  assert.equal(errRow?.agentState.lastTurnEndReason, 'rate_limit')

  const busyRow = rows.find((r) => r.id === busyAgent.id)
  assert.equal(busyRow?.agentState.state, 'working')
  assert.equal(busyRow?.agentState.lastTurnEndedAt, undefined)
  assert.equal(busyRow?.agentState.lastTurnEndReason, undefined)
})

test('POST /api/agents/:id/engine switches engine atomically via AgentEngineCoordinator and returns authoritative agentState', async () => {
  const ctx = new Context()
  const routes = new Map<string, RouteHandler>()
  ctx.provide('http' as never)
  ctx.set('http' as never, {
    route(method: string, path: string, handler: RouteHandler) {
      routes.set(`${method} ${path}`, handler)
    },
  } as never)
  await ctx.plugin(sessionStore, { driver: 'memory' })
  await ctx.plugin(sessions)
  await ctx.plugin(tools)
  await ctx.plugin(systemPrompt)
  ctx.provide('llm' as never)
  ctx.set('llm' as never, {} as never)
  await ctx.plugin(agentLoop)
  await ctx.plugin(agents)

  const defaultChanges: Array<{ runtime?: string }> = []
  const stubChat = {
    activateAccount: async () => {},
    patch: async (next: { defaultRuntime?: string }) => {
      defaultChanges.push({ runtime: next.defaultRuntime })
      return {}
    },
    resolveEffective: () => ({ defaults: {}, effective: {} }),
  } as unknown as ChatService
  registerChatHttpRoutes(ctx, stubChat)

  const rec = await ctx.sessions.create('agent-engine-route')
  const callEngine = async (payload: unknown) => {
    let status = 0
    let body: Record<string, unknown> = {}
    await routes.get('POST /api/agents/:id/engine')!({
      params: { id: rec.id },
      query: new URLSearchParams(),
      req: { headers: {} },
      res: { headersSent: false, statusCode: 0, headers: {}, body: null, writeHead() {}, end() {} },
      json: async () => payload,
      bytes: async () => Buffer.alloc(0),
      send: (s: number, b: unknown) => {
        status = s
        body = (b ?? {}) as Record<string, unknown>
      },
    } as never)
    return { status, body }
  }

  try {
    const toAcp = await callEngine({
      kind: 'acp',
      acp: { preset: 'agy', command: 'agy', args: ['acp'], model: 'gemini-4' },
    })
    assert.equal(toAcp.status, 200)
    assert.equal(toAcp.body.ok, true)
    assert.equal((toAcp.body.agentState as { engine: { kind: string } }).engine.kind, 'acp')
    assert.equal(defaultChanges.length, 0)

    const toNativeDefault = await callEngine({
      kind: 'native',
      provider: 'deepseek',
      model: 'deepseek-chat',
      setAsDefault: true,
    })
    assert.equal(toNativeDefault.status, 200)
    assert.equal((toNativeDefault.body.agentState as { engine: { kind: string } }).engine.kind, 'native')
    assert.deepEqual(defaultChanges, [{ runtime: 'native' }])

    const invalid = await callEngine({ kind: 'bogus' })
    assert.equal(invalid.status, 400)
  } finally {
    await ctx.fiber.dispose()
  }
})

test('POST /api/agents/:id/inbox/steer when idle with >=2 queued wakes starts Turn A without double-flushing or aborting it', async () => {
  const ctx = new Context()
  const routes = new Map<string, RouteHandler>()
  ctx.provide('http' as never)
  ctx.set('http' as never, {
    route(method: string, path: string, handler: RouteHandler) {
      routes.set(`${method} ${path}`, handler)
    },
  } as never)
  await ctx.plugin(sessionStore, { driver: 'memory' })
  await ctx.plugin(sessions)
  await ctx.plugin(tools)
  await ctx.plugin(systemPrompt)
  ctx.provide('llm' as never)
  ctx.set('llm' as never, {} as never)
  await ctx.plugin(agentLoop)
  await ctx.plugin(agents)

  const stubChat = {
    activateAccount: async () => {},
    resolveEffective: () => ({ defaults: {}, effective: {} }),
  } as unknown as ChatService
  registerChatHttpRoutes(ctx, stubChat)

  const gate = () => {
    let release!: () => void
    const promise = new Promise<void>((resolve) => {
      release = resolve
    })
    return { promise, release }
  }
  const g0 = gate()
  const gA = gate()
  const runs: Array<{ text: string; aborted: boolean }> = []
  ctx.agentLoop.create = ((_cfg: unknown, _id: string, signal: AbortSignal) => ({
    run: async (claimed: Array<{ text: string }>) => {
      const idx = runs.length
      const entry = { text: claimed.map((c) => c.text).join('+'), aborted: false }
      runs.push(entry)
      if (idx === 0) {
        signal.addEventListener('abort', () => {
          entry.aborted = true
          g0.release()
        })
        await g0.promise
        if (signal.aborted) throw new Error('cancelled')
      } else if (idx === 1) {
        signal.addEventListener('abort', () => {
          entry.aborted = true
          gA.release()
        })
        await gA.promise
        if (signal.aborted) throw new Error('cancelled')
      }
      return { text: `ok:${entry.text}`, steps: [] }
    },
  })) as unknown as typeof ctx.agentLoop.create

  try {
    const rec = await ctx.sessions.create('agent-steer-idle-multi-wake')
    const agent = await ctx.agents.create(rec.id)

    // 先起一轮并排队两条消息，再取消当前轮 -> 空闲但 inbox 残留 [wake-1, inject-2]
    void agent.send('turn-0', { wait: false })
    for (let i = 0; i < 100 && !ctx.agents.isBusy(rec.id); i += 1) await new Promise((r) => setTimeout(r, 10))
    await agent.send('wake-1', { wait: false })
    await agent.send('wake-2', { wait: false })
    agent.cancel()
    for (let i = 0; i < 100 && ctx.agents.isBusy(rec.id); i += 1) await new Promise((r) => setTimeout(r, 10))

    assert.equal(ctx.agents.isBusy(rec.id), false)
    const rows = ctx.agents.listInbox(rec.id)
    assert.equal(rows.length, 2)
    // 对第二条调用 POST /api/agents/:id/inbox/steer：会将其置顶升级为 wake，队列变为 [wake-2, wake-1]
    // steerInbox 启动 Turn A (wake-2) 后 inbox 仍剩 [wake-1]，路由绝不能再补一次 flush 把刚起的 Turn A abort 掉
    let status = 0
    let body: { ok?: boolean; steered?: boolean; inbox?: Array<{ text: string }> } = {}
    await routes.get('POST /api/agents/:id/inbox/steer')!({
      params: { id: rec.id },
      query: new URLSearchParams(),
      req: { headers: {} },
      res: { headersSent: false, statusCode: 0, headers: {}, body: null, writeHead() {}, end() {} },
      json: async () => ({ id: rows[1]!.id }),
      bytes: async () => Buffer.alloc(0),
      send: (s: number, b: unknown) => {
        status = s
        body = (b ?? {}) as typeof body
      },
    } as never)

    assert.equal(status, 200)
    assert.equal(body.ok, true)
    assert.equal(body.steered, true)
    assert.deepEqual(
      (body.inbox ?? []).map((row) => row.text),
      ['wake-1'],
    )

    await new Promise((r) => setTimeout(r, 25))
    assert.equal(runs.length, 2)
    assert.equal(runs[1]!.text, 'wake-2')
    assert.equal(runs[1]!.aborted, false, 'Turn A started by idle steerInbox must NOT be aborted by a second flush')

    // 放开 Turn A，Turn B (wake-1) 随后自然顺序跑完
    gA.release()
    for (let i = 0; i < 100 && (runs.length < 3 || ctx.agents.isBusy(rec.id)); i += 1) {
      await new Promise((r) => setTimeout(r, 10))
    }
    assert.equal(runs.length, 3)
    assert.equal(runs[1]!.aborted, false)
    assert.equal(runs[2]!.text, 'wake-1')
    assert.equal(runs[2]!.aborted, false)
  } finally {
    await ctx.fiber.dispose()
  }
})

test('GET /api/agents enriches legacy project records with git worktree repoRoot and branch metadata', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'biu-route-wt-'))
  const mainRepo = join(dir, 'biu')
  const wtDir = join(mainRepo, '.worktrees', 'fix-sidebar')
  const wtAdmin = join(mainRepo, '.git', 'worktrees', 'fix-sidebar')
  const plainDir = join(dir, 'plain')
  await mkdir(wtAdmin, { recursive: true })
  await mkdir(wtDir, { recursive: true })
  await mkdir(plainDir, { recursive: true })
  await writeFile(join(mainRepo, '.git', 'HEAD'), 'ref: refs/heads/main\n', 'utf8')
  await writeFile(join(wtDir, '.git'), `gitdir: ${wtAdmin}\n`, 'utf8')
  await writeFile(join(wtAdmin, 'commondir'), '../..\n', 'utf8')
  await writeFile(join(wtAdmin, 'HEAD'), 'ref: refs/heads/fix/sidebar\n', 'utf8')

  const realMain = await realpath(mainRepo)
  const realWt = await realpath(wtDir)
  const realPlain = await realpath(plainDir)

  const routes = new Map<string, RouteHandler>()
  const fakeCtx = {
    http: {
      route: (method: string, path: string, handler: RouteHandler) => {
        routes.set(`${method} ${path}`, handler)
      },
    },
    get: () => undefined,
    sessions: {
      ensureDefaultSession: async () => 's-main',
      listSummaries: async () => [
        {
          id: 's-main',
          version: 1,
          eventCount: 1,
          title: 'Main',
          updatedAt: 20,
          project: { name: 'biu', path: realMain, boundAt: 1 },
        },
        {
          id: 's-wt',
          version: 1,
          eventCount: 1,
          title: 'Worktree',
          updatedAt: 30,
          project: { name: 'fix-sidebar', path: realWt, boundAt: 2 },
        },
        {
          id: 's-plain',
          version: 1,
          eventCount: 1,
          title: 'Plain',
          updatedAt: 10,
          project: { name: 'plain', path: realPlain, boundAt: 3 },
        },
      ],
    },
  }

  registerChatHttpRoutes(fakeCtx as never, {
    activateAccount: async () => undefined,
    resolveEffective: () => ({ defaults: {}, effective: {} }),
  } as never)

  try {
    let status = 0
    let body: { sessions?: Array<{ id: string; project?: Record<string, unknown> }> } = {}
    await routes.get('GET /api/agents')!({
      params: {},
      query: new URLSearchParams(),
      req: { headers: {} },
      res: { headersSent: false, statusCode: 0, headers: {}, body: null, writeHead() {}, end() {} },
      json: async () => ({}),
      bytes: async () => Buffer.alloc(0),
      send: (s, b) => {
        status = s
        body = (b ?? {}) as typeof body
      },
    })
    assert.equal(status, 200)
    const byId = new Map((body.sessions ?? []).map((item) => [item.id, item]))
    assert.deepEqual(byId.get('s-main')?.project, {
      name: 'biu',
      path: realMain,
      boundAt: 1,
      repoRoot: realMain,
      isWorktree: false,
      branch: 'main',
    })
    assert.deepEqual(byId.get('s-wt')?.project, {
      name: 'fix-sidebar',
      path: realWt,
      boundAt: 2,
      repoRoot: realMain,
      isWorktree: true,
      worktreeName: 'fix-sidebar',
      branch: 'fix/sidebar',
    })
    assert.deepEqual(byId.get('s-plain')?.project, {
      name: 'plain',
      path: realPlain,
      boundAt: 3,
    })
  } finally {
    sessions.clearGitWorktreeCache()
    await rm(dir, { recursive: true, force: true }).catch(() => undefined)
  }
})

test('POST /api/agents/:id/review persists per-account monotonic cursors and GET /api/agents exposes reviewedAt', async () => {
  const ctx = new Context()
  await ctx.plugin(sessionStore, { driver: 'memory' })
  await ctx.plugin(sessions)
  const routes = new Map<string, (route: unknown) => Promise<void> | void>()
  ctx.provide('http' as never)
  ctx.set('http' as never, {
    route: (method: string, path: string, handler: (route: unknown) => Promise<void> | void) => {
      routes.set(`${method} ${path}`, handler)
    },
  } as never)
  const stubChat = {
    activateAccount: async () => {},
    syncRuntimeLlm: () => {},
    resolveEffective: () => ({ defaults: {}, effective: {} }),
    complete: async () => ({ text: 'ok' }),
  } as unknown as ChatService
  registerChatHttpRoutes(ctx, stubChat)

  const invoke = async (
    method: string,
    path: string,
    opts: { params?: Record<string, string>; body?: unknown; headers?: Record<string, string>; accountId?: string } = {},
  ) => {
    const handler = routes.get(`${method} ${path}`)
    assert.ok(handler, `missing route ${method} ${path}`)
    let status = 0
    let json: Record<string, unknown> = {}
    const route = {
      params: opts.params ?? {},
      query: new URLSearchParams(),
      req: { headers: opts.headers ?? {} },
      json: async () => opts.body,
      send: (s: number, body: Record<string, unknown>) => {
        status = s
        json = body
      },
    }
    if (opts.accountId) {
      await runWithAccount(opts.accountId, () => handler(route))
    } else {
      await handler(route)
    }
    return { status, json }
  }

  try {
    const rec = await ctx.sessions.create('rev-http-1')
    await ctx.sessions.append(rec.id, { type: 'turn/start', turn: 1 })
    const endEv = await ctx.sessions.append(rec.id, { type: 'turn/end', turn: 1, reason: 'complete' })

    // Missing session -> 404
    const missing = await invoke('POST', '/api/agents/:id/review', {
      params: { id: 'no-such-agent' },
      body: { reviewedAt: endEv.ts },
      accountId: 'acc-a',
    })
    assert.equal(missing.status, 404)

    // Invalid reviewedAt -> 400
    const bad = await invoke('POST', '/api/agents/:id/review', {
      params: { id: rec.id },
      body: { reviewedAt: -5 },
      accountId: 'acc-a',
    })
    assert.equal(bad.status, 400)

    // Account A marks reviewed; older write does not regress; Account B remains isolated
    const r1 = await invoke('POST', '/api/agents/:id/review', {
      params: { id: rec.id },
      body: { reviewedAt: endEv.ts },
      accountId: 'acc-a',
    })
    assert.equal(r1.status, 200)
    assert.equal(r1.json.ok, true)
    assert.equal(r1.json.reviewedAt, endEv.ts)

    const rOlder = await invoke('POST', '/api/agents/:id/review', {
      params: { id: rec.id },
      body: { reviewedAt: Math.max(1, endEv.ts - 5000) },
      accountId: 'acc-a',
    })
    assert.equal(rOlder.status, 200)
    assert.equal(rOlder.json.reviewedAt, endEv.ts)

    const listA = await invoke('GET', '/api/agents', { accountId: 'acc-a' })
    const listB = await invoke('GET', '/api/agents', { accountId: 'acc-b' })
    const itemA = ((listA.json.sessions as Array<{ id: string; reviewedAt?: number }>) ?? []).find((s) => s.id === rec.id)
    const itemB = ((listB.json.sessions as Array<{ id: string; reviewedAt?: number }>) ?? []).find((s) => s.id === rec.id)
    assert.equal(itemA?.reviewedAt, endEv.ts)
    assert.equal(itemB?.reviewedAt, undefined)

    // Empty body defaults to current timestamp (>= previous)
    const rDefault = await invoke('POST', '/api/agents/:id/review', {
      params: { id: rec.id },
      accountId: 'acc-b',
    })
    assert.equal(rDefault.status, 200)
    assert.ok(Number(rDefault.json.reviewedAt) > 0)
  } finally {
    await ctx.fiber.dispose()
  }
})

test('worktree HTTP routes list candidates, persist biuBase, refresh status, and reject unbound paths', async () => {
  const { execFileSync } = await import('node:child_process')
  const git = (cwd: string, args: string[]) =>
    execFileSync('git', ['-c', 'commit.gpgsign=false', '-c', 'tag.gpgsign=false', ...args], {
      cwd,
      encoding: 'utf8',
      env: {
        ...process.env,
        GIT_AUTHOR_NAME: 'Test',
        GIT_AUTHOR_EMAIL: 't@test.local',
        GIT_COMMITTER_NAME: 'Test',
        GIT_COMMITTER_EMAIL: 't@test.local',
      },
    }).trim()

  const dir = await mkdtemp(join(tmpdir(), 'biu-route-wt-status-'))
  const mainRepo = join(dir, 'repo')
  const wtDir = join(mainRepo, '.worktrees', 'feat-status')
  await mkdir(mainRepo, { recursive: true })
  git(mainRepo, ['init', '-b', 'main'])
  await writeFile(join(mainRepo, 'a.txt'), 'init\n', 'utf8')
  git(mainRepo, ['add', '.'])
  git(mainRepo, ['commit', '-m', 'init'])
  git(mainRepo, ['branch', 'release/v1', 'main'])
  git(mainRepo, ['worktree', 'add', '-b', 'feat/status', wtDir, 'main'])
  await writeFile(join(wtDir, 'b.txt'), 'feature\n', 'utf8')
  git(wtDir, ['add', '.'])
  git(wtDir, ['commit', '-m', 'feat: change'])
  // Merge into release/v1 only
  git(mainRepo, ['checkout', 'release/v1'])
  git(mainRepo, ['merge', '--no-ff', 'feat/status', '-m', 'merge into release'])
  git(mainRepo, ['checkout', 'main'])

  const realWt = await realpath(wtDir)
  const routes = new Map<string, RouteHandler>()
  const fakeCtx = {
    http: {
      route: (method: string, path: string, handler: RouteHandler) => {
        routes.set(`${method} ${path}`, handler)
      },
    },
    get: () => undefined,
    sessions: {
      ensureDefaultSession: async () => 's-wt',
      listSummaries: async () => [
        {
          id: 's-wt',
          version: 1,
          eventCount: 1,
          title: 'WT Agent',
          updatedAt: 50,
          project: { name: 'feat-status', path: realWt, boundAt: 1 },
        },
      ],
    },
  }

  registerChatHttpRoutes(fakeCtx as never, {
    activateAccount: async () => undefined,
    resolveEffective: () => ({ defaults: {}, effective: {} }),
  } as never)

  const callRoute = async (
    method: string,
    path: string,
    opts: { query?: Record<string, string>; body?: unknown } = {},
  ) => {
    let status = 0
    let body: Record<string, unknown> = {}
    await routes.get(`${method} ${path}`)!({
      params: {},
      query: new URLSearchParams(opts.query ?? {}),
      req: { headers: {} },
      res: { headersSent: false, statusCode: 0, headers: {}, body: null, writeHead() {}, end() {} },
      json: async () => opts.body ?? {},
      bytes: async () => Buffer.alloc(0),
      send: (s, b) => {
        status = s
        body = (b ?? {}) as Record<string, unknown>
      },
    })
    return { status, body }
  }

  try {
    // 1. GET /api/agents reports live unmerged status vs `main`
    const listed = await callRoute('GET', '/api/agents')
    assert.equal(listed.status, 200)
    const wtSession = ((listed.body.sessions as Array<{ id: string; project?: Record<string, unknown> }>) ?? [])[0]
    assert.equal(wtSession?.project?.worktreeStatus, 'unmerged')
    assert.equal(wtSession?.project?.targetBranch, 'main')
    assert.equal(wtSession?.project?.aheadCount, 1)

    // 2. GET /api/worktrees/branches lists candidates
    const branchRes = await callRoute('GET', '/api/worktrees/branches', {
      query: { worktreePath: realWt },
    })
    assert.equal(branchRes.status, 200)
    assert.equal(branchRes.body.currentTarget, 'main')
    assert.ok((branchRes.body.branches as string[]).includes('release/v1'))

    // 3. POST /api/worktrees/base switches target to `release/v1` -> `merged`
    const setBase = await callRoute('POST', '/api/worktrees/base', {
      body: { worktreePath: realWt, targetBranch: 'release/v1' },
    })
    assert.equal(setBase.status, 200)
    assert.equal(setBase.body.targetBranch, 'release/v1')
    assert.equal(setBase.body.worktreeStatus, 'merged')

    // 4. Making worktree dirty + POST /api/worktrees/refresh reflects `dirty`
    await writeFile(join(wtDir, 'wip.txt'), 'uncommitted\n', 'utf8')
    const refreshed = await callRoute('POST', '/api/worktrees/refresh', {
      body: { worktreePath: realWt },
    })
    assert.equal(refreshed.status, 200)
    assert.equal(refreshed.body.worktreeStatus, 'dirty')
    assert.equal(refreshed.body.targetBranch, 'release/v1')

    // 5. Unbound host path is rejected with 403
    const forbidden = await callRoute('POST', '/api/worktrees/refresh', {
      body: { worktreePath: dir },
    })
    assert.equal(forbidden.status, 403)
  } finally {
    sessions.clearGitWorktreeCache()
    await rm(dir, { recursive: true, force: true }).catch(() => undefined)
  }
}, 60_000)

test('POST /api/agents and GET /api/agents persist and expose spawnedBy and createdByAgent for spawned agents', async () => {
  const { ctx, invoke } = await setupRoutesHarness()
  try {
    // 1. Human creates root parent agent -> no spawnedBy / createdByAgent
    const parentRes = await invoke('POST', '/api/agents', {
      json: { id: 'ag-parent', title: 'Parent Orchestrator' },
    })
    assert.equal(parentRes.status, 201)
    const parentBody = parentRes.json as Record<string, unknown>
    assert.equal(parentBody.spawnedBy, undefined)
    assert.equal(parentBody.createdByAgent, undefined)

    // 2. Agent spawns child via bound AgentTokenContext (biu spawn from ACP)
    const childRes = await runWithAgentTokenContext(
      { callerAgentId: 'ag-parent', spawnDepth: 0, callChain: ['ag-parent'] },
      () =>
        runWithAgent('ag-parent', () =>
          invoke('POST', '/api/agents', {
            json: { id: 'ag-child', title: 'Spawned Worker' },
          }),
        ),
    )
    assert.equal(childRes.status, 201)
    const childBody = childRes.json as {
      id: string
      spawnedBy?: string
      spawnDepth?: number
      createdByAgent?: { kind: string; agentId: string; name?: string; mascot?: { shape: string; color: string } }
      config?: { spawnedBy?: string; spawnDepth?: number }
    }
    assert.equal(childBody.spawnedBy, 'ag-parent')
    assert.equal(childBody.spawnDepth, 1)
    assert.equal(childBody.config?.spawnedBy, 'ag-parent')
    assert.equal(childBody.config?.spawnDepth, 1)
    assert.equal(childBody.createdByAgent?.kind, 'agent')
    assert.equal(childBody.createdByAgent?.agentId, 'ag-parent')
    assert.equal(childBody.createdByAgent?.name, 'Parent Orchestrator')
    assert.ok(childBody.createdByAgent?.mascot?.shape)

    // 3. Child spawns grandchild via ALS runWithAgent
    const grandRes = await runWithAgent('ag-child', () =>
      invoke('POST', '/api/agents', {
        json: { id: 'ag-grand', title: 'Grandchild Worker' },
      }),
    )
    assert.equal(grandRes.status, 201)
    const grandBody = grandRes.json as {
      spawnedBy?: string
      spawnDepth?: number
      createdByAgent?: { kind: string; agentId: string; name?: string }
    }
    assert.equal(grandBody.spawnedBy, 'ag-child')
    assert.equal(grandBody.spawnDepth, 2)
    assert.equal(grandBody.createdByAgent?.agentId, 'ag-child')
    assert.equal(grandBody.createdByAgent?.name, 'Spawned Worker')

    // 4. GET /api/agents exposes lineage fields for children and omits them for human-created root
    const listRes = await invoke('GET', '/api/agents')
    assert.equal(listRes.status, 200)
    const sessionsList = (listRes.json as {
      sessions: Array<{
        id: string
        spawnedBy?: string
        spawnDepth?: number
        createdByAgent?: { kind: string; agentId: string; name?: string; mascot?: { shape: string; color: string } }
      }>
    }).sessions
    const listedParent = sessionsList.find((s) => s.id === 'ag-parent')
    const listedChild = sessionsList.find((s) => s.id === 'ag-child')
    const listedGrand = sessionsList.find((s) => s.id === 'ag-grand')
    assert.ok(listedParent)
    assert.equal(listedParent.spawnedBy, undefined)
    assert.equal(listedParent.createdByAgent, undefined)

    assert.ok(listedChild)
    assert.equal(listedChild.spawnedBy, 'ag-parent')
    assert.equal(listedChild.spawnDepth, 1)
    assert.equal(listedChild.createdByAgent?.kind, 'agent')
    assert.equal(listedChild.createdByAgent?.agentId, 'ag-parent')
    assert.equal(listedChild.createdByAgent?.name, 'Parent Orchestrator')
    assert.ok(listedChild.createdByAgent?.mascot?.shape)

    assert.ok(listedGrand)
    assert.equal(listedGrand.spawnedBy, 'ag-child')
    assert.equal(listedGrand.spawnDepth, 2)
    assert.equal(listedGrand.createdByAgent?.agentId, 'ag-child')
    assert.equal(listedGrand.createdByAgent?.name, 'Spawned Worker')
  } finally {
    await ctx.fiber.dispose()
  }
})
