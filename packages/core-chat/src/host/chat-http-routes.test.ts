import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'vitest'
import assert from 'node:assert/strict'
import { Context, Service } from 'cordis'
import { runWithAccount, runWithRequestWorkspace } from '@biu/host-plugin-loader/data-dir'
import type { AgentDispatchPort, BlobStorePort, RealtimeBusPort } from '@biu/host-plugin-loader/ports'
import * as sessionStore from '@biu/host-session-store'
import * as sessions from '@biu/host-sessions'
import { readArtifactFile } from '@biu/host-sessions/artifacts'
import * as tools from '@biu/host-tools'
import { ChannelAccessHelper } from './channel-access.ts'
import type { ChannelDbHandle } from './channel-db.ts'
import { registerChatHttpRoutes } from './chat-http-routes.ts'
import { ChatService } from './index.ts'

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
    create: async (sessionId: string) => {
      localAgentCreateCount += 1
      return {
        sessionId,
        send: async (text: string, opts: unknown) => {
          sentMessages.push({ text, opts })
          return { text: 'ok', steps: [] }
        },
        inject: () => {},
        flush: async () => ({ flushed: 0 }),
        cancel: () => {
          cancelledSessions.push(sessionId)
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

  const dispatched: Array<{ sessionId: string; prompt: string; workspaceId?: string; accountId?: string }> = []
  const remoteCancels: string[] = []

  class AsyncDistributedDispatch extends Service implements AgentDispatchPort {
    readonly driver = 'redis-dispatch-test'
    isDistributed = true
    constructor(c: Context) {
      super(c, 'agentDispatch')
    }
    dispatchSessionTurn(input: { sessionId: string; prompt: string; workspaceId?: string; accountId?: string }) {
      dispatched.push(input)
      return new Promise<{ text: string; sessionId: string; steps?: number }>((resolve) =>
        setTimeout(() => resolve({ text: 'remote-reply', sessionId: input.sessionId, steps: 2 }), 2),
      )
    }
    cancelSessionTurn(sessionId: string) {
      remoteCancels.push(sessionId)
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
    sessionId: record.id,
    prompt: 'hello distributed worker',
    workspaceId: 'ws-cloud-1',
    accountId: 'acc-worker-1',
  })
  assert.equal(sentMessages.length, 0)
  assert.equal(getLocalAgentCreateCount(), 0)

  const cancelRes = await invoke('POST', '/api/agents/:id/cancel', {
    params: { id: record.id },
  })
  assert.equal(cancelRes.status, 200)
  assert.deepEqual(cancelRes.json, { ok: true, cancelled: true })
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
  assert.equal(dispatched.length, 1)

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
  assert.equal(dispatched.length, 2)
  assert.deepEqual(dispatched[1], {
    sessionId: record.id,
    prompt: 'distributed complete',
    workspaceId: 'ws-cloud-2',
    accountId: 'acc-worker-2',
  })
})

test('ChannelAccessHelper catches async RealtimeBusPort.publish rejections without unhandledRejection', async () => {
  const ctx = new Context()
  const unhandled: unknown[] = []
  const onUnhandled = (reason: unknown) => unhandled.push(reason)
  process.on('unhandledRejection', onUnhandled)

  class FailingAsyncRealtime extends Service implements RealtimeBusPort {
    readonly driver = 'redis-fail-test'
    readonly nodeId = 'n1'
    readonly isDistributed = true
    constructor(c: Context) {
      super(c, 'realtime')
    }
    publish() {
      return new Promise<void>((_, reject) => setTimeout(() => reject(new Error('redis down')), 2))
    }
    subscribe() {
      return () => {}
    }
    issueWsTicket() {
      return Promise.resolve({ ticket: 't', exp: 0, workspaceId: 'w' })
    }
    consumeWsTicket() {
      return Promise.resolve(null)
    }
    checkRateLimit() {
      return Promise.resolve({ allowed: true, remaining: 1, retryAfterSec: 0 })
    }
    setEphemeral() {
      return Promise.resolve()
    }
    getEphemeral() {
      return Promise.resolve(null)
    }
    deleteEphemeral() {
      return Promise.resolve()
    }
    acquireLock() {
      return Promise.resolve(true)
    }
    releaseLock() {
      return Promise.resolve(true)
    }
  }

  new FailingAsyncRealtime(ctx)
  const access = new ChannelAccessHelper(ctx, {} as ChannelDbHandle)
  try {
    access.broadcastWorkspace('channel/msg', { ok: true }, 'ws-1', 'acc-1')
    access.broadcastAccount('acc-1', 'channel/msg', { ok: true })
    access.broadcastToAccounts(['acc-1', 'acc-2'], 'ws-1', 'channel/msg', { ok: true })
    await new Promise((r) => setTimeout(r, 20))
    assert.deepEqual(unhandled, [], 'ChannelAccessHelper must catch async publish rejections')
  } finally {
    process.off('unhandledRejection', onUnhandled)
  }
})
