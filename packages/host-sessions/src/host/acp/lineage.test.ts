import assert from 'node:assert/strict'
import { EventEmitter } from 'node:events'
import { Readable } from 'node:stream'
import type { IncomingMessage, ServerResponse } from 'node:http'
import { afterEach, describe, test } from 'vitest'
import { Context } from 'cordis'
import {
  bindAgentTokenContext,
  currentAgentCallChain,
  currentAgentId,
  currentAgentTokenContext,
  resolveAgentTokenContext,
  runWithAgent,
  runWithAgentCallChain,
  runWithAgentTokenContext,
  unbindAgentTokenContext,
  unbindAgentTokenContextsByAgent,
} from '@biu/host-runtime/data-paths'
import { HttpRouter } from '../../../../host-http/src/host/http-router.ts'
import type { SessionConfig, SessionSummary } from '@biu/types/session'
import { sessionsCollection } from '../sessions-collection.ts'
import {
  AgentGuardError,
  DEFAULT_AGENT_MAX_ACTIVE_CHILDREN,
  DEFAULT_AGENT_MAX_SPAWN_DEPTH,
  agentMaxActiveChildren,
  agentMaxSpawnDepth,
  assertCanSendToAgent,
  assertCanSpawnChildAgent,
  buildAgentTokenContextForSession,
  isReadOnlyPlanTokenBlockedRequest,
  reconstructAgentAncestorChain,
} from './lineage.ts'

const boundTokensToCleanup: string[] = []

function trackToken(token: string) {
  boundTokensToCleanup.push(token)
  return token
}

afterEach(() => {
  while (boundTokensToCleanup.length) {
    unbindAgentTokenContext(boundTokensToCleanup.pop()!)
  }
})

function createMockReqRes(opts: {
  method: string
  url: string
  headers?: Record<string, string>
  body?: unknown
}) {
  const chunks =
    opts.body !== undefined
      ? [Buffer.from(typeof opts.body === 'string' ? opts.body : JSON.stringify(opts.body), 'utf8')]
      : []
  const stream = Readable.from(chunks) as unknown as Record<string, unknown>
  stream.method = opts.method
  stream.url = opts.url
  stream.headers = { ...(opts.headers ?? {}) }
  stream.socket = {}
  stream.aborted = false
  const req = stream as unknown as IncomingMessage

  const headers = new Map<string, string | string[]>()
  let statusCode = 200
  const bodyChunks: Buffer[] = []
  let finished = false

  const resEmitter = new EventEmitter() as unknown as Record<string, unknown>
  resEmitter.statusCode = 200
  resEmitter.headersSent = false
  resEmitter.writableEnded = false
  resEmitter.destroyed = false
  resEmitter.setHeader = (k: string, v: string | number | readonly string[]) => {
    headers.set(k.toLowerCase(), Array.isArray(v) ? [...v] : String(v))
    return resEmitter
  }
  resEmitter.getHeader = (k: string) => headers.get(k.toLowerCase())
  resEmitter.writeHead = (code: number, h?: Record<string, string | string[] | number | undefined>) => {
    statusCode = code
    resEmitter.statusCode = code
    resEmitter.headersSent = true
    if (h) {
      for (const [k, v] of Object.entries(h)) {
        if (v !== undefined) headers.set(k.toLowerCase(), Array.isArray(v) ? [...v] : String(v))
      }
    }
    return resEmitter
  }
  resEmitter.end = (chunk?: string | Buffer) => {
    if (chunk !== undefined) {
      bodyChunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk))
    }
    finished = true
    resEmitter.writableEnded = true
    ;(resEmitter as unknown as EventEmitter).emit('finish')
    return resEmitter
  }
  const res = resEmitter as unknown as ServerResponse

  return {
    req,
    res,
    getResult: () => ({
      status: statusCode,
      finished,
      bodyText: Buffer.concat(bodyChunks).toString('utf8'),
      json: () => JSON.parse(Buffer.concat(bodyChunks).toString('utf8')),
    }),
  }
}

describe('agent lineage env readers and token context registry', () => {
  test('reads default and overridden spawn depth / max active children', () => {
    assert.equal(agentMaxSpawnDepth({}), DEFAULT_AGENT_MAX_SPAWN_DEPTH)
    assert.equal(agentMaxSpawnDepth({ BIU_AGENT_MAX_SPAWN_DEPTH: '5' }), 5)
    assert.equal(agentMaxSpawnDepth({ BIU_AGENT_MAX_SPAWN_DEPTH: '0' }), 0)
    assert.equal(agentMaxSpawnDepth({ BIU_AGENT_MAX_SPAWN_DEPTH: '-2' }), DEFAULT_AGENT_MAX_SPAWN_DEPTH)
    assert.equal(agentMaxSpawnDepth({ BIU_AGENT_MAX_SPAWN_DEPTH: 'abc' }), DEFAULT_AGENT_MAX_SPAWN_DEPTH)

    assert.equal(agentMaxActiveChildren({}), DEFAULT_AGENT_MAX_ACTIVE_CHILDREN)
    assert.equal(agentMaxActiveChildren({ BIU_AGENT_MAX_ACTIVE_CHILDREN: '9' }), 9)
    assert.equal(agentMaxActiveChildren({ BIU_AGENT_MAX_ACTIVE_CHILDREN: 'invalid' }), DEFAULT_AGENT_MAX_ACTIVE_CHILDREN)
  })

  test('binds, resolves, expires, and unbinds agent token contexts', () => {
    const tok1 = trackToken('tok-lineage-1')
    const tok2 = trackToken('tok-lineage-2')
    const tokExpired = trackToken('tok-lineage-expired')

    const ctx1 = buildAgentTokenContextForSession({
      agentId: 'agent-b',
      sessionConfig: { spawnDepth: 1, spawnedBy: 'agent-a', agentMode: 'standard' },
      parentCallChain: ['agent-a'],
      ttlMs: 60_000,
    })
    bindAgentTokenContext(tok1, ctx1)
    bindAgentTokenContext(tok2, {
      callerAgentId: 'agent-b',
      spawnDepth: 1,
      callChain: ['agent-a', 'agent-b'],
      templateBaseMode: 'plan',
      expiresAt: Date.now() + 60_000,
    })
    bindAgentTokenContext(tokExpired, {
      callerAgentId: 'agent-old',
      spawnDepth: 1,
      callChain: ['agent-old'],
      expiresAt: Date.now() - 1_000,
    })

    const resolved1 = resolveAgentTokenContext(tok1)
    assert.ok(resolved1)
    assert.equal(resolved1.callerAgentId, 'agent-b')
    assert.equal(resolved1.spawnDepth, 1)
    assert.deepEqual(resolved1.callChain, ['agent-a', 'agent-b'])
    assert.equal(resolved1.templateBaseMode, 'standard')

    // Expired token returns null and is pruned
    assert.equal(resolveAgentTokenContext(tokExpired), null)

    // Unbind single token
    unbindAgentTokenContext(tok1)
    assert.equal(resolveAgentTokenContext(tok1), null)
    assert.ok(resolveAgentTokenContext(tok2))

    // Unbind all tokens by agent
    unbindAgentTokenContextsByAgent('agent-b')
    assert.equal(resolveAgentTokenContext(tok2), null)
  })

  test('reconstructs ancestor chain safely across multi-hop spawnedBy links', async () => {
    const configs: Record<string, SessionConfig> = {
      'agent-a': { spawnDepth: 0 },
      'agent-b': { spawnDepth: 1, spawnedBy: 'agent-a' },
      'agent-c': { spawnDepth: 2, spawnedBy: 'agent-b' },
      'agent-d': { spawnDepth: 3, spawnedBy: 'agent-c' },
    }
    const chain = await reconstructAgentAncestorChain('agent-d', (id) => configs[id])
    assert.deepEqual(chain, ['agent-a', 'agent-b', 'agent-c', 'agent-d'])

    // Handles corrupted cycle in spawnedBy without infinite loop
    const cyclic: Record<string, SessionConfig> = {
      x: { spawnedBy: 'y' },
      y: { spawnedBy: 'x' },
    }
    const cyclicChain = await reconstructAgentAncestorChain('x', (id) => cyclic[id])
    assert.deepEqual(cyclicChain, ['y', 'x'])
  })
})

describe('AC-16 & AC-17: spawn depth, fan-out, self-send, and cycle guards', () => {
  test('AC-17: allows depth 0 -> 1 -> 2 -> 3 and blocks 3 -> 4 with 403 AGENT_SPAWN_DEPTH_EXCEEDED', () => {
    // Human caller: unrestricted
    assert.deepEqual(assertCanSpawnChildAgent({}), {})

    // Depth 0 -> 1
    assert.deepEqual(
      assertCanSpawnChildAgent({
        callerTokenCtx: { callerAgentId: 'a0', spawnDepth: 0, callChain: ['a0'] },
      }),
      { spawnedBy: 'a0', spawnDepth: 1 },
    )
    // Depth 1 -> 2
    assert.deepEqual(
      assertCanSpawnChildAgent({
        callerTokenCtx: { callerAgentId: 'a1', spawnDepth: 1, callChain: ['a0', 'a1'] },
      }),
      { spawnedBy: 'a1', spawnDepth: 2 },
    )
    // Depth 2 -> 3
    assert.deepEqual(
      assertCanSpawnChildAgent({
        callerTokenCtx: { callerAgentId: 'a2', spawnDepth: 2, callChain: ['a0', 'a1', 'a2'] },
      }),
      { spawnedBy: 'a2', spawnDepth: 3 },
    )
    // Depth 3 -> 4 blocked!
    assert.throws(
      () =>
        assertCanSpawnChildAgent({
          callerTokenCtx: { callerAgentId: 'a3', spawnDepth: 3, callChain: ['a0', 'a1', 'a2', 'a3'] },
        }),
      (err: unknown) => {
        assert.ok(err instanceof AgentGuardError)
        assert.equal(err.status, 403)
        assert.equal(err.code, 'AGENT_SPAWN_DEPTH_EXCEEDED')
        return true
      },
    )
  })

  test('AC-17: enforces active child fan-out cap and plan mode deny on spawn', () => {
    assert.throws(
      () =>
        assertCanSpawnChildAgent({
          callerTokenCtx: { callerAgentId: 'parent', spawnDepth: 0, callChain: ['parent'] },
          activeChildCount: 6,
        }),
      (err: unknown) => {
        assert.ok(err instanceof AgentGuardError)
        assert.equal(err.status, 403)
        assert.equal(err.code, 'AGENT_MAX_CHILDREN_EXCEEDED')
        return true
      },
    )

    assert.throws(
      () =>
        assertCanSpawnChildAgent({
          callerTokenCtx: {
            callerAgentId: 'planner',
            spawnDepth: 0,
            callChain: ['planner'],
            templateBaseMode: 'plan',
          },
        }),
      (err: unknown) => {
        assert.ok(err instanceof AgentGuardError)
        assert.equal(err.status, 403)
        assert.equal(err.code, 'AGENT_READONLY_PLAN_DENIED')
        return true
      },
    )
  })

  test('AC-16: blocks self-send (400) and A -> B -> A cycle (400) and enforces maxHops', () => {
    // Human allowed
    assert.deepEqual(assertCanSendToAgent({ targetAgentId: 'agent-a' }), { nextChain: ['agent-a'] })

    // Self-send denied
    assert.throws(
      () =>
        assertCanSendToAgent({
          targetAgentId: 'agent-b',
          callerTokenCtx: { callerAgentId: 'agent-b', spawnDepth: 1, callChain: ['agent-a', 'agent-b'] },
        }),
      (err: unknown) => {
        assert.ok(err instanceof AgentGuardError)
        assert.equal(err.status, 400)
        assert.equal(err.code, 'AGENT_SELF_SEND_DENIED')
        assert.match(err.message, /cannot send message to self/)
        return true
      },
    )

    // Cycle A -> B -> A denied
    assert.throws(
      () =>
        assertCanSendToAgent({
          targetAgentId: 'agent-a',
          callerTokenCtx: { callerAgentId: 'agent-b', spawnDepth: 1, callChain: ['agent-a', 'agent-b'] },
        }),
      (err: unknown) => {
        assert.ok(err instanceof AgentGuardError)
        assert.equal(err.status, 400)
        assert.equal(err.code, 'AGENT_CALL_CYCLE_DETECTED')
        return true
      },
    )

    // Valid downstream send B -> C allowed
    assert.deepEqual(
      assertCanSendToAgent({
        targetAgentId: 'agent-c',
        callerTokenCtx: { callerAgentId: 'agent-b', spawnDepth: 1, callChain: ['agent-a', 'agent-b'] },
      }),
      { nextChain: ['agent-a', 'agent-b', 'agent-c'] },
    )

    // Exceeding maxHops denied
    assert.throws(
      () =>
        assertCanSendToAgent({
          targetAgentId: 'agent-d',
          callerTokenCtx: { callerAgentId: 'agent-c', spawnDepth: 2, callChain: ['agent-a', 'agent-b', 'agent-c'] },
          maxHops: 2,
        }),
      (err: unknown) => {
        assert.ok(err instanceof AgentGuardError)
        assert.equal(err.status, 400)
        assert.equal(err.code, 'AGENT_MAX_HOPS_EXCEEDED')
        return true
      },
    )
  })

  test('sessionsCollection create/update/send enforces lineage, persists spawnDepth/spawnedBy & templateId', async () => {
    const records = new Map<string, SessionSummary>()
    const busySet = new Set<string>()
    let seq = 0

    const spec = sessionsCollection({
      listSummaries: async () => [...records.values()],
      peekSummary: (id) => records.get(id) ?? null,
      rename: async (id, title) => {
        const cur = records.get(id)
        if (cur) cur.title = title
      },
      patchConfig: async (id, patch) => {
        const cur = records.get(id)
        if (!cur) return
        cur.config = { ...(cur.config ?? {}), ...(patch as SessionConfig) }
      },
      delete: async (id) => records.delete(id),
      create: async (opts) => {
        const id = opts?.id ?? `agent-${++seq}`
        records.set(id, {
          id,
          version: 1,
          title: opts?.title ?? id,
          eventCount: 0,
          updatedAt: Date.now(),
          config: opts?.config ? { ...opts.config } : {},
        })
        return { id }
      },
      require: async (id) => {
        const cur = records.get(id)
        if (!cur) throw new Error(`unknown session: ${id}`)
        return { id: cur.id, events: [], config: cur.config }
      },
      isBusy: (id) => busySet.has(id),
      sendMessage: async () => ({ text: 'pong', steps: [] }),
    })

    // Human creates root agent A with templateId
    const [aRec] = await spec.create!([{ id: 'A', title: 'Root', templateId: 'tpl_reviewer' }])
    assert.equal(aRec?.id, 'A')
    assert.equal(aRec?.templateId, 'tpl_reviewer')
    assert.equal(records.get('A')?.config?.spawnDepth, undefined)
    assert.equal(records.get('A')?.config?.spawnedBy, undefined)

    // Update templateId
    const updated = await spec.update!('A', { templateId: 'minimal' })
    assert.equal(updated.templateId, 'minimal')

    // A (depth 0) spawns B -> B gets spawnDepth=1, spawnedBy='A', and agent createdBy record value
    const tokA = { callerAgentId: 'A', spawnDepth: 0, callChain: ['A'] }
    const [bRec] = await runWithAgentTokenContext(tokA, () => spec.create!([{ id: 'B', title: 'Child B' }]))
    assert.equal(records.get('B')?.config?.spawnDepth, 1)
    assert.equal(records.get('B')?.config?.spawnedBy, 'A')
    assert.equal(bRec?.spawnedBy, 'A')
    assert.equal(bRec?.spawnDepth, 1)
    assert.deepEqual(bRec?.createdBy, { kind: 'agent', agentId: 'A', name: 'Root' })
    // Human-created root A has no spawnedBy and null fallback createdBy (overlaid as user by DB)
    assert.equal(aRec?.spawnedBy, '')
    assert.equal(aRec?.spawnDepth, 0)
    assert.equal(aRec?.createdBy, null)

    // B (depth 1, callChain: ['A', 'B']) spawns C -> depth 2
    const tokB = { callerAgentId: 'B', spawnDepth: 1, callChain: ['A', 'B'] }
    await runWithAgentTokenContext(tokB, () => spec.create!([{ id: 'C', title: 'Child C' }]))
    assert.equal(records.get('C')?.config?.spawnDepth, 2)
    assert.equal(records.get('C')?.config?.spawnedBy, 'B')

    // C (depth 2) spawns D -> depth 3
    const tokC = { callerAgentId: 'C', spawnDepth: 2, callChain: ['A', 'B', 'C'] }
    await runWithAgentTokenContext(tokC, () => spec.create!([{ id: 'D', title: 'Child D' }]))
    assert.equal(records.get('D')?.config?.spawnDepth, 3)

    // D (depth 3) tries to spawn E -> blocked with 403 AGENT_SPAWN_DEPTH_EXCEEDED
    const tokD = { callerAgentId: 'D', spawnDepth: 3, callChain: ['A', 'B', 'C', 'D'] }
    await assert.rejects(
      async () => runWithAgentTokenContext(tokD, () => spec.create!([{ id: 'E', title: 'Too Deep' }])),
      (err: unknown) => {
        assert.ok(err instanceof AgentGuardError)
        assert.equal(err.status, 403)
        assert.equal(err.code, 'AGENT_SPAWN_DEPTH_EXCEEDED')
        return true
      },
    )

    // AC-16 via send action: B cannot send to self or back to A
    const sendAction = spec.actions?.find((a) => a.id === 'send')
    assert.ok(sendAction?.run)
    await assert.rejects(
      async () =>
        runWithAgentTokenContext(tokB, () =>
          runWithAgent('B', () =>
            runWithAgentCallChain({ chain: tokB.callChain }, () =>
              sendAction.run!('B', { id: 'B' }, { text: 'hi self' }),
            ),
          ),
        ),
      (err: unknown) => err instanceof AgentGuardError && err.status === 400 && err.code === 'AGENT_SELF_SEND_DENIED',
    )
    await assert.rejects(
      async () =>
        runWithAgentTokenContext(tokB, () =>
          runWithAgent('B', () =>
            runWithAgentCallChain({ chain: tokB.callChain }, () =>
              sendAction.run!('A', { id: 'A' }, { text: 'ping parent' }),
            ),
          ),
        ),
      (err: unknown) => err instanceof AgentGuardError && err.status === 400 && err.code === 'AGENT_CALL_CYCLE_DETECTED',
    )

    // Active children cap: mark 6 busy children of A -> next spawn from A is blocked
    for (let i = 1; i <= 6; i += 1) {
      const cid = `busy-${i}`
      records.set(cid, {
        id: cid,
        version: 1,
        title: cid,
        eventCount: 0,
        updatedAt: Date.now(),
        config: { spawnedBy: 'A', spawnDepth: 1 },
      })
      busySet.add(cid)
    }
    await assert.rejects(
      async () => runWithAgentTokenContext(tokA, () => spec.create!([{ id: 'overflow', title: 'Too Many' }])),
      (err: unknown) => err instanceof AgentGuardError && err.status === 403 && err.code === 'AGENT_MAX_CHILDREN_EXCEEDED',
    )
  })
})

describe('AC-18: read-only plan mode HTTP blocking & HttpRouter token context bridge', () => {
  test('isReadOnlyPlanTokenBlockedRequest classifies mutating vs read-only routes accurately', () => {
    // Blocked mutations
    assert.equal(isReadOnlyPlanTokenBlockedRequest('POST', '/api/agents'), true)
    assert.equal(isReadOnlyPlanTokenBlockedRequest('PATCH', '/api/agents/a1/config'), true)
    assert.equal(isReadOnlyPlanTokenBlockedRequest('DELETE', '/api/agents/a1'), true)
    assert.equal(isReadOnlyPlanTokenBlockedRequest('POST', '/api/db/create'), true)
    assert.equal(isReadOnlyPlanTokenBlockedRequest('POST', '/api/db/update'), true)
    assert.equal(isReadOnlyPlanTokenBlockedRequest('POST', '/api/db/delete'), true)
    assert.equal(isReadOnlyPlanTokenBlockedRequest('POST', '/api/db/content'), true)
    assert.equal(isReadOnlyPlanTokenBlockedRequest('POST', '/api/db/action', { action: 'send' }), true)
    assert.equal(isReadOnlyPlanTokenBlockedRequest('POST', '/api/db/action', { action: 'delete' }), true)
    assert.equal(isReadOnlyPlanTokenBlockedRequest('POST', '/api/db/action', { action: 'cancel' }), true)
    assert.equal(
      isReadOnlyPlanTokenBlockedRequest('POST', '/api/mcp', {
        method: 'tools/call',
        params: { name: 'db_create', arguments: {} },
      }),
      true,
    )

    // Allowed read-only requests
    assert.equal(isReadOnlyPlanTokenBlockedRequest('GET', '/api/db/list'), false)
    assert.equal(isReadOnlyPlanTokenBlockedRequest('GET', '/api/agents/a1/inspector'), false)
    assert.equal(isReadOnlyPlanTokenBlockedRequest('POST', '/api/db/grouped-list'), false)
    assert.equal(isReadOnlyPlanTokenBlockedRequest('POST', '/api/db/action', { action: 'progress' }), false)
    assert.equal(isReadOnlyPlanTokenBlockedRequest('POST', '/api/db/action', { action: 'inspect' }), false)
    assert.equal(isReadOnlyPlanTokenBlockedRequest('POST', '/api/db/action', { action: 'status' }), false)
    assert.equal(isReadOnlyPlanTokenBlockedRequest('POST', '/api/mcp', { method: 'tools/list' }), false)
    assert.equal(
      isReadOnlyPlanTokenBlockedRequest('POST', '/api/mcp', {
        method: 'tools/call',
        params: { name: 'db_read', arguments: { path: '/pages/p1' } },
      }),
      false,
    )
  })

  test('HttpRouter blocks plan token writes with 403, allows read-only actions, and bridges ALS + 4xx errors', async () => {
    const ctx = new Context()
    const router = new HttpRouter()
    let createCalls = 0
    let seenActionBody: unknown = null
    let seenAls: { agentId?: string; chain?: readonly string[]; depth?: number } | null = null

    router.addRoute(ctx, 'POST', '/api/db/create', async (route) => {
      createCalls += 1
      route.send(200, { ok: true })
    })
    router.addRoute(ctx, 'POST', '/api/db/action', async (route) => {
      seenActionBody = await route.json()
      seenAls = {
        agentId: currentAgentId(),
        chain: currentAgentCallChain()?.chain,
        depth: currentAgentTokenContext()?.spawnDepth,
      }
      route.send(200, { ok: true, body: seenActionBody })
    })
    router.addRoute(ctx, 'POST', '/api/agents', async () => {
      assertCanSpawnChildAgent({ callerTokenCtx: currentAgentTokenContext() })
    })

    const planToken = trackToken('tok-plan-agent')
    bindAgentTokenContext(planToken, {
      callerAgentId: 'agent-plan',
      spawnDepth: 1,
      callChain: ['root', 'agent-plan'],
      templateBaseMode: 'plan',
      expiresAt: Date.now() + 60_000,
    })

    // 1. Plan token blocked on POST /api/db/create
    const req1 = createMockReqRes({
      method: 'POST',
      url: '/api/db/create',
      headers: { authorization: `Bearer ${planToken}` },
      body: { path: '/pages', records: [{ title: 'Forbidden' }] },
    })
    await router.dispatch(ctx, req1.req, req1.res, false, '/tmp')
    assert.equal(req1.getResult().status, 403)
    assert.equal(req1.getResult().json().code, 'AGENT_READONLY_PLAN_DENIED')
    assert.equal(createCalls, 0)

    // 2. Plan token blocked on POST /api/db/action with action='send'
    const req2 = createMockReqRes({
      method: 'POST',
      url: '/api/db/action',
      headers: { authorization: `Bearer ${planToken}` },
      body: { path: '/agents/other', action: 'send', args: { text: 'hi' } },
    })
    await router.dispatch(ctx, req2.req, req2.res, false, '/tmp')
    assert.equal(req2.getResult().status, 403)
    assert.equal(req2.getResult().json().code, 'AGENT_READONLY_PLAN_DENIED')

    // 3. Plan token allowed on POST /api/db/action with action='progress' AND body is still readable by handler
    const req3 = createMockReqRes({
      method: 'POST',
      url: '/api/db/action',
      headers: { authorization: `Bearer ${planToken}` },
      body: { path: '/agents/other', action: 'progress', args: { afterSeq: 5 } },
    })
    await router.dispatch(ctx, req3.req, req3.res, false, '/tmp')
    assert.equal(req3.getResult().status, 200)
    assert.deepEqual(seenActionBody, { path: '/agents/other', action: 'progress', args: { afterSeq: 5 } })
    assert.deepEqual(seenAls, {
      agentId: 'agent-plan',
      chain: ['root', 'agent-plan'],
      depth: 1,
    })

    // 4. Deep agent token (depth 3) hitting POST /api/agents gets 403 AGENT_SPAWN_DEPTH_EXCEEDED via catch block
    const deepToken = trackToken('tok-deep-agent')
    bindAgentTokenContext(deepToken, {
      callerAgentId: 'agent-d3',
      spawnDepth: 3,
      callChain: ['a0', 'a1', 'a2', 'agent-d3'],
      templateBaseMode: 'standard',
      expiresAt: Date.now() + 60_000,
    })
    const req4 = createMockReqRes({
      method: 'POST',
      url: '/api/agents',
      headers: { authorization: `Bearer ${deepToken}` },
      body: { title: 'Too deep' },
    })
    await router.dispatch(ctx, req4.req, req4.res, false, '/tmp')
    assert.equal(req4.getResult().status, 403)
    assert.equal(req4.getResult().json().code, 'AGENT_SPAWN_DEPTH_EXCEEDED')
  })
})
