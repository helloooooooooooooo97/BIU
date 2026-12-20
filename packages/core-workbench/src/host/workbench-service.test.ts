import { Context } from 'cordis'
import { describe, expect, it } from 'vitest'
import { runWithAccount, runWithAgent, runWithRequestWorkspace } from '@biu/host-runtime/data-paths'
import type { SqlDriverPort } from '@biu/host-runtime/ports'
import { runWithToolPolicy, ToolsService } from '@biu/host-tools'
import { WORKBENCH_CONTRACTS } from '@biu/types/api-contracts'
import type { SessionRecord } from '@biu/types/session'
import {
  buildWorkbenchLayoutView,
  WORKBENCH_PRESETS,
  type WorkbenchCommand,
} from '@biu/types/workbench'
import {
  apply as applyWorkbench,
  DEFAULT_WORKBENCH_ID,
  workbenchesCollection,
  WorkbenchesStore,
  type WorkbenchCommandResult,
  type WorkbenchService,
} from './index.ts'
import { applyOpToBind } from './workbench-helpers.ts'

type RouteHandler = (route: {
  req: { headers: Record<string, string> }
  params: Record<string, string>
  query: URLSearchParams
  json: () => Promise<unknown>
  send: (status: number, body: unknown) => void
}) => Promise<void> | void

function createMockSqlDriver(): SqlDriverPort & { kv: Map<string, string> } {
  const kv = new Map<string, string>()
  const driver: SqlDriverPort & { kv: Map<string, string> } = {
    driver: 'mock-sql',
    dialect: 'sqlite',
    isDistributed: false,
    kv,
    async query<T = Record<string, unknown>>(sql: string, params: readonly unknown[] = []): Promise<T[]> {
      if (sql.includes('FROM collab_state WHERE key LIKE')) {
        const pattern = String(params[0] ?? '')
        const prefix = pattern.replace(/%$/, '').replace(/\\_/g, '_').replace(/\\%/g, '%').replace(/\\\\/g, '\\')
        const out: Array<{ key: string; value: string }> = []
        for (const [k, v] of kv.entries()) {
          if (k.startsWith(prefix)) out.push({ key: k, value: v })
        }
        return out as T[]
      }
      return []
    },
    async queryOne<T = Record<string, unknown>>(sql: string, params: readonly unknown[] = []): Promise<T | null> {
      if (sql.includes('FROM collab_state WHERE key =')) {
        const key = String(params[0] ?? '')
        const val = kv.get(key)
        return val !== undefined ? ({ value: val } as T) : null
      }
      return null
    },
    async execute(sql: string, params: readonly unknown[] = []) {
      if (sql.includes('INSERT INTO collab_state')) {
        const key = String(params[0] ?? '')
        const val = String(params[1] ?? '')
        kv.set(key, val)
        return { changes: 1 }
      }
      if (sql.includes('DELETE FROM collab_state WHERE key =')) {
        const key = String(params[0] ?? '')
        return { changes: kv.delete(key) ? 1 : 0 }
      }
      if (sql.includes('DELETE FROM collab_state WHERE key LIKE')) {
        const pattern = String(params[0] ?? '')
        const prefix = pattern.replace(/%$/, '').replace(/\\_/g, '_').replace(/\\%/g, '%').replace(/\\\\/g, '\\')
        let changes = 0
        for (const k of [...kv.keys()]) {
          if (k.startsWith(prefix)) {
            kv.delete(k)
            changes += 1
          }
        }
        return { changes }
      }
      return { changes: 0 }
    },
    async execRaw() {},
    async transaction(fn) {
      return fn(driver)
    },
    forWorkspace() {
      return driver
    },
    forEvents() {
      return driver
    },
    async hasWorkspace() {
      return true
    },
    async dropWorkspace() {},
    async healthCheck() {
      return { ok: true, dialect: 'sqlite', latencyMs: 1 }
    },
    async close() {},
  }
  return driver
}

async function setupWorkbenchHarness(opts: {
  ackTimeoutMs?: number
  withSql?: boolean
  withHttp?: boolean
  withRealtime?: boolean
  records?: Record<string, { value?: Record<string, unknown>; deny?: string }>
  collections?: Array<{ id: string; path: string; label?: string; view?: Record<string, unknown>; denyList?: string }>
  plugins?: Array<{ id: string; name: string; enabled: boolean }>
} = {}) {
  const ctx = new Context()
  const tools = new ToolsService(ctx)
  const routes = new Map<string, RouteHandler>()
  const broadcasts: Array<{ type: string; payload: unknown; workspaceId?: string; accountId?: string }> = []
  const realtimePublishes: Array<{ channel: string; payload: unknown }> = []
  const sessionsMap = new Map<string, SessionRecord>()
  const registeredCollections = new Map<string, unknown>()

  const provideMock = (name: string, value: unknown) => {
    ctx.provide(name as never)
    ctx.set(name as never, value as never)
  }

  if (opts.withSql !== false) {
    provideMock('sqlDriver', createMockSqlDriver())
  }

  if (opts.withHttp !== false) {
    provideMock('http', {
      route(method: string, path: string, handler: RouteHandler) {
        routes.set(`${method.toUpperCase()} ${path}`, handler)
      },
      broadcast(type: string, payload: unknown, workspaceId?: string, accountId?: string) {
        broadcasts.push({ type, payload, workspaceId, accountId })
      },
    })
  }

  if (opts.withRealtime) {
    provideMock('realtime', {
      driver: 'memory',
      nodeId: 'test-node',
      publish(channel: string, payload: unknown) {
        realtimePublishes.push({ channel, payload })
      },
    })
  }

  const colDefs = opts.collections ?? [
    { id: 'pages', path: '/pages', label: '页面', view: { title: '页面', icon: 'file' } },
    { id: 'tasks', path: '/tasks', label: '任务', view: { title: '任务', icon: 'check' } },
  ]
  const recordMap = opts.records ?? {
    '/pages/p1': { value: { id: 'p1', title: 'Doc 1' } },
    '/pages/p2': { value: { id: 'p2', title: 'Doc 2' } },
  }

  provideMock('database', {
    register(spec: { path: string }) {
      registeredCollections.set(spec.path, spec)
    },
    collectionsList() {
      return colDefs
    },
    collection(path: string) {
      return colDefs.find((c) => c.path === path)
    },
    async read(path: string) {
      const hit = recordMap[path]
      if (!hit) throw new Error(`record not found: ${path}`)
      if (hit.deny) throw new Error(hit.deny)
      return { value: hit.value }
    },
    async list(path: string) {
      const col = colDefs.find((c) => c.path === path)
      if (!col) throw new Error(`unknown collection: ${path}`)
      if (col.denyList) throw new Error(col.denyList)
      return { items: [] }
    },
  })

  provideMock('pluginStore', {
    async list() {
      return (
        opts.plugins ?? [
          { id: 'agent-pond', name: 'Agent Pond', enabled: true },
          { id: 'disabled-mod', name: 'Disabled Mod', enabled: false },
        ]
      )
    },
  })

  provideMock('sessions', {
    async get(id: string) {
      return sessionsMap.get(id)
    },
    peek(id: string) {
      return sessionsMap.get(id)
    },
    async patchConfig(id: string, patch: { inspector?: SessionRecord['config'] extends infer C ? C extends { inspector?: infer I } ? I : never : never }) {
      const prev = sessionsMap.get(id) ?? { id, version: 1, events: [], config: {} }
      const next: SessionRecord = {
        ...prev,
        config: {
          ...(prev.config ?? {}),
          ...(patch.inspector !== undefined ? { inspector: patch.inspector ?? undefined } : {}),
        },
      }
      sessionsMap.set(id, next)
      return next
    },
  })

  await ctx.plugin({ name: 'core-workbench', apply: applyWorkbench }, { ackTimeoutMs: opts.ackTimeoutMs ?? 40 })

  const service = ctx.get('workbench' as never) as unknown as WorkbenchService

  async function callRoute(
    method: string,
    pathPattern: string,
    args: { body?: unknown; params?: Record<string, string>; query?: Record<string, string> } = {},
  ): Promise<{ status: number; body: unknown }> {
    const handler = routes.get(`${method.toUpperCase()} ${pathPattern}`)
    if (!handler) throw new Error(`missing route ${method} ${pathPattern}`)
    let status = 0
    let responseBody: unknown
    await handler({
      req: { headers: {} },
      params: args.params ?? {},
      query: new URLSearchParams(args.query ?? {}),
      json: async () => args.body,
      send: (s, b) => {
        status = s
        responseBody = b
      },
    })
    return { status, body: responseBody }
  }

  return {
    ctx,
    tools,
    service,
    broadcasts,
    realtimePublishes,
    sessionsMap,
    registeredCollections,
    callRoute,
  }
}

describe('core-workbench service, tools, collection, and HTTP routes', () => {
  it('registers /workbenches collection and supports full CRUD + default seeding', async () => {
    const { registeredCollections, service } = await setupWorkbenchHarness()
    expect(registeredCollections.has('/workbenches')).toBe(true)

    const col = workbenchesCollection(service.store)
    const initial = await runWithRequestWorkspace('ws-1', () => col.list!())
    expect(initial).toHaveLength(1)
    expect(initial[0]!.id).toBe(DEFAULT_WORKBENCH_ID)
    expect(initial[0]!.kind).toBe('general')

    const created = await runWithRequestWorkspace('ws-1', () =>
      col.create!([{ title: '研发台', kind: 'coding', description: '写代码用' }]),
    )
    expect(created).toHaveLength(1)
    expect(created[0]!.kind).toBe('coding')
    const id = created[0]!.id

    const updated = await runWithRequestWorkspace('ws-1', () =>
      col.update!(id, { title: '核心研发台', icon: '🚀' }),
    )
    expect(updated.title).toBe('核心研发台')
    expect(updated.icon).toBe('🚀')

    const fetched = await runWithRequestWorkspace('ws-1', () => col.get!(id))
    expect(fetched?.title).toBe('核心研发台')

    // Cannot delete default workbench
    await expect(
      runWithRequestWorkspace('ws-1', () => col.remove!({ ids: [DEFAULT_WORKBENCH_ID] })),
    ).rejects.toThrow(/default workbench/)

    // Delete custom workbench succeeds
    await runWithRequestWorkspace('ws-1', () => col.remove!({ ids: [id] }))
    expect(await runWithRequestWorkspace('ws-1', () => col.get!(id))).toBeNull()
  })

  it('handles live ACK success for workbench_open and routes targetClientId from chat liveContext', async () => {
    const { ctx, tools, service, broadcasts, sessionsMap } = await setupWorkbenchHarness({ ackTimeoutMs: 500 })

    // Simulate chat-http-routes notifying WorkbenchService of user's browser tab
    service.recordAgentClientContext({
      agentId: 'agent-1',
      clientId: 'tab-browser-42',
      workspaceId: 'ws-alpha',
      accountId: 'acc-alice',
      workbenchMode: 'follow',
      workbenchId: 'agent:agent-1',
      workbenchOpen: true,
    })

    // Intercept broadcast and immediately ACK as the matching browser tab
    const http = ctx.get('http' as never) as unknown as {
      broadcast: (type: string, payload: unknown, workspaceId?: string, accountId?: string) => void
    }
    const origBroadcast = http.broadcast
    http.broadcast = (type, payload, workspaceId, accountId) => {
      origBroadcast(type, payload, workspaceId, accountId)
      if (type === 'workbench') {
        const cmd = payload as WorkbenchCommand
        const computed = applyOpToBind(undefined, cmd.op)
        if (computed.ok) {
          const layout = buildWorkbenchLayoutView({
            workbenchId: cmd.workbenchId ?? 'agent:agent-1',
            mode: cmd.mode ?? 'follow',
            name: 'Agent 1',
            bind: computed.bind,
          })
          runWithAccount('acc-alice', () =>
            runWithRequestWorkspace('ws-alpha', () =>
              service.handleAck({
                commandId: cmd.commandId,
                clientId: 'tab-browser-42',
                ok: true,
                windowId: computed.windowId,
                paneId: computed.paneId,
                workbenchId: cmd.workbenchId,
                mode: cmd.mode,
                layout,
                bind: computed.bind,
              }),
            ),
          )
        }
      }
    }

    const res = (await runWithAccount('acc-alice', () =>
      runWithRequestWorkspace('ws-alpha', () =>
        runWithAgent('agent-1', () =>
          tools.invoke('workbench_open', {
            target: '/pages/p1',
            placement: 'right',
            ratio: 0.45,
          }),
        ),
      ),
    )) as WorkbenchCommandResult

    expect(res.ok).toBe(true)
    expect(res.applied).toBe('live')
    expect(res.windowId).toBeTruthy()
    expect(res.layout?.panes).toHaveLength(2)

    // Verify broadcast carried targetClientId and tenant isolation params
    expect(broadcasts).toHaveLength(1)
    expect(broadcasts[0]!.workspaceId).toBe('ws-alpha')
    expect(broadcasts[0]!.accountId).toBe('acc-alice')
    expect((broadcasts[0]!.payload as WorkbenchCommand).targetClientId).toBe('tab-browser-42')

    // Verify ACK persisted bind into session.config.inspector
    const savedSession = sessionsMap.get('agent-1')
    expect(savedSession?.config?.inspector?.splitTree?.kind).toBe('split')
    expect(Object.values(savedSession?.config?.inspector?.dbPaths ?? {})).toContain('/database/pages/record/p1')

    // Subsequent workbench_get returns live cached snapshot + catalog
    const got = (await runWithAccount('acc-alice', () =>
      runWithRequestWorkspace('ws-alpha', () =>
        runWithAgent('agent-1', () =>
          tools.invoke('workbench_get', { includeCatalog: true, includeAllWorkbenches: true }),
        ),
      ),
    )) as {
      source: string
      layout: { panes: unknown[] }
      catalog: { collections: unknown[]; plugins: unknown[]; presets: unknown[] }
      workbenches: unknown[]
    }
    expect(got.source).toBe('live')
    expect(got.layout.panes).toHaveLength(2)
    expect(got.catalog.collections.length).toBeGreaterThanOrEqual(2)
    expect(got.catalog.plugins).toHaveLength(1) // only enabled plugin
    expect(got.catalog.presets.length).toBe(Object.keys(WORKBENCH_PRESETS).length)
    expect(got.workbenches.length).toBeGreaterThanOrEqual(1)
  })

  it('falls back to server-side headless persistence when browser ACK times out (follow & independent modes)', async () => {
    const { tools, service, sessionsMap } = await setupWorkbenchHarness({ ackTimeoutMs: 20 })

    // 1. Follow mode (agent context, no browser ACK)
    const followRes = (await runWithRequestWorkspace('ws-headless', () =>
      runWithAgent('agent-cli', () =>
        tools.invoke('workbench_open', {
          target: '/pages/p1',
          placement: 'right',
        }),
      ),
    )) as WorkbenchCommandResult

    expect(followRes.ok).toBe(true)
    expect(followRes.applied).toBe('persisted_only')
    expect(followRes.note).toBeTruthy()
    expect(followRes.layout?.panes).toHaveLength(2)
    expect(sessionsMap.get('agent-cli')?.config?.inspector?.splitTree?.kind).toBe('split')

    // 2. Independent mode (explicit workbenchId, no browser ACK)
    const indepRes = (await runWithRequestWorkspace('ws-headless', () =>
      tools.invoke('workbench_open', {
        target: 'terminal',
        placement: 'bottom',
        workbenchId: DEFAULT_WORKBENCH_ID,
      }),
    )) as WorkbenchCommandResult

    expect(indepRes.ok).toBe(true)
    expect(indepRes.applied).toBe('persisted_only')
    expect(indepRes.layout?.panes).toHaveLength(2)

    const savedWb = await runWithRequestWorkspace('ws-headless', () =>
      service.store.getAsync(DEFAULT_WORKBENCH_ID),
    )
    expect(savedWb?.bind.splitTree?.kind).toBe('split')
    expect(savedWb?.bind.opened).toContain('terminal')
  })

  it('falls back to realtime.publish when http.broadcast is unavailable', async () => {
    const { tools, realtimePublishes } = await setupWorkbenchHarness({
      ackTimeoutMs: 20,
      withHttp: false,
      withRealtime: true,
    })

    const res = (await runWithRequestWorkspace('ws-rt', () =>
      tools.invoke('workbench_open', { target: 'directory', placement: 'right' }),
    )) as WorkbenchCommandResult

    expect(res.ok).toBe(true)
    expect(res.applied).toBe('persisted_only')
    expect(realtimePublishes).toHaveLength(1)
    expect(realtimePublishes[0]!.channel).toBe('biu:ws:broadcast')
  })

  it('enforces permission guard before opening records, collections, plugins, or apply_layout', async () => {
    const { tools, broadcasts } = await setupWorkbenchHarness({
      ackTimeoutMs: 20,
      records: {
        '/pages/ok': { value: { id: 'ok', title: 'Readable' } },
        '/pages/secret': { deny: '无权访问该记录' },
      },
      collections: [
        { id: 'pages', path: '/pages', label: '页面' },
        { id: 'private', path: '/private', label: '私有', denyList: '禁止访问集合 /private' },
      ],
    })

    // Nonexistent record denied before broadcast
    await expect(
      tools.invoke('workbench_open', { target: '/pages/missing' }),
    ).rejects.toThrow(/record not found/)

    // Unauthorized record denied before broadcast
    await expect(
      tools.invoke('workbench_open', { target: '/pages/secret' }),
    ).rejects.toThrow(/无权访问该记录/)

    // Nonexistent collection denied
    await expect(
      tools.invoke('workbench_open', { target: '/unknown-col' }),
    ).rejects.toThrow(/集合不存在/)

    // Unauthorized collection denied
    await expect(
      tools.invoke('workbench_open', { target: '/private' }),
    ).rejects.toThrow(/禁止访问集合/)

    // Disabled plugin denied
    await expect(
      tools.invoke('workbench_open', { target: 'plugin:disabled-mod' }),
    ).rejects.toThrow(/插件未启用/)

    // apply_layout with unauthorized record denied
    await expect(
      tools.invoke('workbench_manage', {
        action: 'apply_layout',
        layout: { kind: 'leaf', windows: ['/pages/secret'] },
      }),
    ).rejects.toThrow(/无权访问该记录/)

    // Zero WS broadcasts sent for any denied target!
    expect(broadcasts).toHaveLength(0)

    // Readable record succeeds
    const okRes = (await tools.invoke('workbench_open', { target: '/pages/ok' })) as WorkbenchCommandResult
    expect(okRes.ok).toBe(true)
  })

  it('executes all workbench_manage actions including multi-workbench CRUD and fromCurrent', async () => {
    const { tools } = await setupWorkbenchHarness({ ackTimeoutMs: 20 })

    await runWithRequestWorkspace('ws-manage', async () => {
      // apply_layout
      const applied = (await tools.invoke('workbench_manage', {
        action: 'apply_layout',
        layout: {
          kind: 'split',
          direction: 'row',
          ratio: 0.55,
          first: { kind: 'leaf', focused: true, windows: ['/pages/p1'] },
          second: { kind: 'leaf', windows: ['terminal'] },
        },
      })) as WorkbenchCommandResult
      expect(applied.ok).toBe(true)
      expect(applied.layout?.panes).toHaveLength(2)

      // create_workbench fromCurrent
      const saved = (await tools.invoke('workbench_manage', {
        action: 'create_workbench',
        name: '我的研发快照',
        fromCurrent: true,
        switchTo: true,
      })) as WorkbenchCommandResult
      expect(saved.ok).toBe(true)
      expect(saved.workbench?.name).toBe('我的研发快照')
      expect(saved.workbench?.bind.splitTree?.kind).toBe('split')
      const customId = saved.workbench!.id

      // create_workbench from preset
      const opsWb = (await tools.invoke('workbench_manage', {
        action: 'create_workbench',
        name: '运维台',
        kind: 'ops',
      })) as WorkbenchCommandResult
      expect(opsWb.workbench?.kind).toBe('ops')
      expect(opsWb.workbench?.bind.opened).toContain('observability')

      // list_workbenches
      const listed = (await tools.invoke('workbench_manage', {
        action: 'list_workbenches',
      })) as { ok: boolean; workbenches: Array<{ id: string }> }
      expect(listed.workbenches.length).toBe(3)

      // update_workbench
      const updated = (await tools.invoke('workbench_manage', {
        action: 'update_workbench',
        workbenchId: customId,
        name: '重命名工作台',
        icon: '🛠️',
      })) as WorkbenchCommandResult
      expect(updated.workbench?.name).toBe('重命名工作台')
      expect(updated.workbench?.icon).toBe('🛠️')

      // update_workbench preserves long SVG / image RecordIconView icon values without 32-char truncation
      const longImageIcon = 'img:rounded:/api/db/file/hash/avatar-workbench-custom-icon-1234567890.png'
      const updatedImg = (await tools.invoke('workbench_manage', {
        action: 'update_workbench',
        workbenchId: customId,
        icon: longImageIcon,
      })) as WorkbenchCommandResult
      expect(updatedImg.workbench?.icon).toBe(longImageIcon)

      // switch_workbench & set_mode
      const switched = (await tools.invoke('workbench_manage', {
        action: 'switch_workbench',
        workbenchId: customId,
      })) as WorkbenchCommandResult
      expect(switched.ok).toBe(true)
      expect(switched.workbenchId).toBe(customId)

      const modeSwitched = (await tools.invoke('workbench_manage', {
        action: 'set_mode',
        mode: 'follow',
      })) as WorkbenchCommandResult
      expect(modeSwitched.ok).toBe(true)
      expect(modeSwitched.mode).toBe('follow')

      // delete_workbench
      const deleted = (await tools.invoke('workbench_manage', {
        action: 'delete_workbench',
        workbenchId: customId,
      })) as WorkbenchCommandResult
      expect(deleted.ok).toBe(true)
      expect(deleted.workbenches?.some((w) => w.id === customId)).toBe(false)
    })
  })

  it('enforces multi-tenant workspace and account isolation across live state, ACKs, and store', async () => {
    const { ctx, service } = await setupWorkbenchHarness({ ackTimeoutMs: 200 })

    // Store isolation across workspaces and accounts
    const wbAlice = await runWithAccount('acc-alice', () =>
      runWithRequestWorkspace('ws-a', () => service.store.createAsync({ name: 'Alice Private', kind: 'writing' })),
    )
    // Bob in ws-a cannot see Alice's private workbench
    const bobRead = await runWithAccount('acc-bob', () =>
      runWithRequestWorkspace('ws-a', () => service.store.getAsync(wbAlice.id)),
    )
    expect(bobRead).toBeNull()

    // Alice in ws-b cannot see ws-a workbench
    const wsBRead = await runWithAccount('acc-alice', () =>
      runWithRequestWorkspace('ws-b', () => service.store.getAsync(wbAlice.id)),
    )
    expect(wsBRead).toBeNull()

    // Live state isolation across workspaces and accounts
    const layoutA = buildWorkbenchLayoutView({
      workbenchId: 'default',
      mode: 'independent',
      name: 'WS A',
    })
    runWithAccount('acc-alice', () =>
      runWithRequestWorkspace('ws-a', () =>
        service.reportLiveState({
          clientId: 'client-1',
          mode: 'independent',
          workbenchId: 'default',
          layout: layoutA,
        }),
      ),
    )

    expect(
      runWithAccount('acc-alice', () => runWithRequestWorkspace('ws-b', () => service.getLiveState())),
    ).toBeNull()
    expect(
      runWithAccount('acc-bob', () => runWithRequestWorkspace('ws-a', () => service.getLiveState())),
    ).toBeNull()
    expect(
      runWithAccount('acc-alice', () => runWithRequestWorkspace('ws-a', () => service.getLiveState()))?.clientId,
    ).toBe('client-1')

    // Cross-tenant ACK spoofing must NOT resolve pending command
    const http = ctx.get('http' as never) as unknown as {
      broadcast: (type: string, payload: unknown, workspaceId?: string, accountId?: string) => void
    }
    let spoofMatched: boolean | undefined
    http.broadcast = (type, payload) => {
      if (type === 'workbench') {
        const cmd = payload as WorkbenchCommand
        // Attacker in ws-b tries to spoof ACK
        const spoof = runWithAccount('acc-bob', () =>
          runWithRequestWorkspace('ws-b', () =>
            service.handleAck({ commandId: cmd.commandId, ok: true }),
          ),
        )
        spoofMatched = spoof.matched
      }
    }

    const res = await runWithAccount('acc-alice', () =>
      runWithRequestWorkspace('ws-a', () =>
        service.dispatchCommand({ action: 'collapse_splits' }),
      ),
    )
    expect(spoofMatched).toBe(false)
    expect(res.applied).toBe('persisted_only')
  })

  it('matches WORKBENCH_CONTRACTS HTTP schemas end-to-end', async () => {
    const { callRoute } = await setupWorkbenchHarness({ ackTimeoutMs: 20 })

    await runWithRequestWorkspace('ws-http', async () => {
      const catRes = await callRoute('GET', '/api/workbench/catalog')
      expect(catRes.status).toBe(200)
      expect(() => WORKBENCH_CONTRACTS.catalog.response.parse(catRes.body)).not.toThrow()

      const layout = buildWorkbenchLayoutView({
        workbenchId: DEFAULT_WORKBENCH_ID,
        mode: 'independent',
        name: 'Default',
      })
      const putLive = await callRoute('PUT', '/api/workbench/live-state', {
        body: {
          clientId: 'tab-http-1',
          mode: 'independent',
          workbenchId: DEFAULT_WORKBENCH_ID,
          layout,
          workbenchOpen: true,
        },
      })
      expect(putLive.status).toBe(200)
      expect(() => WORKBENCH_CONTRACTS.reportLiveState.response.parse(putLive.body)).not.toThrow()

      const getLive = await callRoute('GET', '/api/workbench/live-state', {
        query: { clientId: 'tab-http-1' },
      })
      expect(getLive.status).toBe(200)
      expect(() => WORKBENCH_CONTRACTS.getLiveState.response.parse(getLive.body)).not.toThrow()

      const ackRes = await callRoute('POST', '/api/workbench/ack', {
        body: { commandId: 'unmatched-cmd', ok: true },
      })
      expect(ackRes.status).toBe(200)
      expect(() => WORKBENCH_CONTRACTS.ack.response.parse(ackRes.body)).not.toThrow()

      const listRes = await callRoute('GET', '/api/workbenches')
      expect(listRes.status).toBe(200)
      expect(() => WORKBENCH_CONTRACTS.list.response.parse(listRes.body)).not.toThrow()

      const createRes = await callRoute('POST', '/api/workbenches', {
        body: { name: 'HTTP Coding', kind: 'coding' },
      })
      expect(createRes.status).toBe(201)
      expect(() => WORKBENCH_CONTRACTS.create.response.parse(createRes.body)).not.toThrow()
      const createdId = (createRes.body as { workbench: { id: string } }).workbench.id

      const getRes = await callRoute('GET', '/api/workbenches/:id', { params: { id: createdId } })
      expect(getRes.status).toBe(200)
      expect(() => WORKBENCH_CONTRACTS.get.response.parse(getRes.body)).not.toThrow()

      const patchRes = await callRoute('PATCH', '/api/workbenches/:id', {
        params: { id: createdId },
        body: { name: 'HTTP Coding V2' },
      })
      expect(patchRes.status).toBe(200)
      expect(() => WORKBENCH_CONTRACTS.update.response.parse(patchRes.body)).not.toThrow()

      const delRes = await callRoute('DELETE', '/api/workbenches/:id', { params: { id: createdId } })
      expect(delRes.status).toBe(200)
      expect(() => WORKBENCH_CONTRACTS.remove.response.parse(delRes.body)).not.toThrow()
    })
  })

  it('enforces Plan Mode, File Mode, Standard Mode, and dynamic destructive annotations', async () => {
    const { tools } = await setupWorkbenchHarness({ ackTimeoutMs: 20 })

    // Annotations check
    expect(tools.annotationsOf('workbench_get')).toEqual({ readOnly: true, idempotent: true })
    expect(tools.annotationsOf('workbench_open')).toEqual({ readOnly: false, destructive: false })
    expect(tools.annotationsOf('workbench_manage', { action: 'focus' }).destructive).toBe(false)
    expect(tools.annotationsOf('workbench_manage', { action: 'delete_workbench' }).destructive).toBe(true)

    // Plan Mode: workbench_get allowed, workbench_open & workbench_manage blocked
    await runWithToolPolicy({ mode: 'plan' }, async () => {
      const getRes = await tools.invoke('workbench_get', {})
      expect(getRes).toBeTruthy()
      await expect(tools.invoke('workbench_open', { target: 'home' })).rejects.toThrow(/Plan Mode/)
      await expect(tools.invoke('workbench_manage', { action: 'collapse_splits' })).rejects.toThrow(/Plan Mode/)
    })

    // File Mode: workbench_get & workbench_open allowed, workbench_manage blocked
    await runWithToolPolicy({ mode: 'file' }, async () => {
      const names = await tools.namesAsync()
      expect(names).toContain('workbench_get')
      expect(names).toContain('workbench_open')
      expect(names).not.toContain('workbench_manage')
      const openRes = (await tools.invoke('workbench_open', { target: '/pages/p1' })) as WorkbenchCommandResult
      expect(openRes.ok).toBe(true)
      await expect(tools.invoke('workbench_manage', { action: 'collapse_splits' })).rejects.toThrow(/not available in file mode/)
    })

    // Standard Mode: all 3 allowed
    await runWithToolPolicy({ mode: 'standard' }, async () => {
      const names = await tools.namesAsync()
      expect(names).toContain('workbench_get')
      expect(names).toContain('workbench_open')
      expect(names).toContain('workbench_manage')
    })
  })

  it('works cleanly with WorkbenchesStore in pure in-memory mode (no SQL driver)', async () => {
    const store = new WorkbenchesStore()
    const list = await store.listAsync({ workspaceId: 'mem-ws' })
    expect(list).toHaveLength(1)
    expect(list[0]!.id).toBe(DEFAULT_WORKBENCH_ID)
    const created = await store.createAsync({ name: 'InMem', kind: 'research' }, { workspaceId: 'mem-ws' })
    expect(created.kind).toBe('research')
    await store.purgeWorkspaceAsync('mem-ws')
    const afterPurge = await store.getAsync(created.id, { workspaceId: 'mem-ws' })
    expect(afterPurge).toBeNull()
    store.dispose()
  })

  it('does not overwrite persisted target workbench bind or session inspector on switch_workbench / set_mode ACK', async () => {
    const { ctx, tools, service, sessionsMap } = await setupWorkbenchHarness({ ackTimeoutMs: 500 })

    await runWithRequestWorkspace('ws-switch-safe', async () => {
      // Seed target custom workbench with a distinct coding split layout
      const targetWb = await service.store.createAsync({ name: 'Coding WB', kind: 'coding' })
      const originalTargetOpened = [...(targetWb.bind.opened ?? [])]
      expect(originalTargetOpened).toContain('terminal')

      // Seed agent session with a distinct inspector bind
      const sessions = ctx.get('sessions' as never) as unknown as {
        patchConfig: (id: string, patch: { inspector: { tab: string; opened: string[] } }) => Promise<void>
      }
      await sessions.patchConfig('agent-keep', {
        inspector: { tab: 'observability', opened: ['observability'] },
      })

      // Simulate a stale browser ACK carrying old layout/bind during switch_workbench and set_mode
      const staleBind = { tab: 'catalog', opened: ['catalog'] }
      const staleLayout = buildWorkbenchLayoutView({
        workbenchId: targetWb.id,
        mode: 'independent',
        name: 'Stale',
        bind: staleBind,
      })

      const http = ctx.get('http' as never) as unknown as {
        broadcast: (type: string, payload: unknown) => void
      }
      http.broadcast = (type, payload) => {
        if (type === 'workbench') {
          const cmd = payload as WorkbenchCommand
          runWithRequestWorkspace('ws-switch-safe', () =>
            service.handleAck({
              commandId: cmd.commandId,
              clientId: 'tab-1',
              ok: true,
              workbenchId: cmd.workbenchId,
              mode: cmd.mode,
              layout: staleLayout,
              bind: staleBind,
            }),
          )
        }
      }

      // 1. switch_workbench ACK must NOT overwrite targetWb.bind
      const swRes = (await runWithAgent('agent-keep', () =>
        tools.invoke('workbench_manage', { action: 'switch_workbench', workbenchId: targetWb.id }),
      )) as WorkbenchCommandResult
      expect(swRes.ok).toBe(true)
      expect(swRes.applied).toBe('live')

      const reloadedWb = await service.store.getAsync(targetWb.id)
      expect(reloadedWb?.bind.opened).toEqual(originalTargetOpened)

      // 2. set_mode('follow') ACK must NOT overwrite agent-keep's session.config.inspector
      const modeRes = (await runWithAgent('agent-keep', () =>
        tools.invoke('workbench_manage', { action: 'set_mode', mode: 'follow' }),
      )) as WorkbenchCommandResult
      expect(modeRes.ok).toBe(true)
      expect(modeRes.applied).toBe('live')

      expect(sessionsMap.get('agent-keep')?.config?.inspector?.opened).toEqual(['observability'])
    })
  })
})
