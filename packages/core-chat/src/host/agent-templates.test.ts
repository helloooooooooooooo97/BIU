import assert from 'node:assert/strict'
import { describe, expect, test } from 'vitest'
import { Context } from 'cordis'
import {
  FILE_TOOL_NAMES,
  MINIMAL_TOOL_NAMES,
  ToolsService,
  runWithToolOrigin,
  runWithToolPolicy,
} from '@biu/host-tools'
import type { SqlDriverPort } from '@biu/host-runtime/ports'
import type { ViewRecordTemplate } from '@biu/type-file-system'
import { mergeSessionConfig, type SessionConfig, type SessionRecord } from '@biu/types/session'
import {
  AgentTemplatesStore,
  BUILTIN_AGENT_TEMPLATE_IDS,
  ChatService,
  type ViewTemplateSource,
  type ViewTemplatesBackend,
} from './index.ts'
import { defaults, applyChatConfigPatch, mergePersisted, persistedChatConfig } from './chat-config.ts'
import { buildChatPublicView, resolveEffectiveSessionConfig } from './chat-runtime.ts'
import { buildInspectorTools, isToolActiveForSession, registerChatInspectorRoutes } from './inspector.ts'
import { registerChatHttpRoutes } from './chat-http-routes.ts'

/** Minimal in-memory SQL driver implementing collab_state queries for legacy migration tests. */
function createFakeCollabSqlDriver(initial: Record<string, string> = {}): SqlDriverPort & {
  rows: Map<string, string>
} {
  const rows = new Map<string, string>(Object.entries(initial))
  return {
    dialect: 'sqlite',
    rows,
    async query<T>(sql: string, params: unknown[] = []): Promise<T[]> {
      if (/SELECT key, value FROM collab_state WHERE key LIKE/i.test(sql)) {
        const pattern = String(params[0] ?? '')
        const prefix = pattern.replace(/%$/, '').replace(/\\([%_\\])/g, '$1')
        const out: Array<{ key: string; value: string }> = []
        for (const [key, value] of rows.entries()) {
          if (key.startsWith(prefix)) out.push({ key, value })
        }
        return out as T[]
      }
      return []
    },
    async queryOne<T>(sql: string, params: unknown[] = []): Promise<T | undefined> {
      if (/SELECT value FROM collab_state WHERE key =/i.test(sql)) {
        const key = String(params[0] ?? '')
        const value = rows.get(key)
        return value !== undefined ? ({ value } as T) : undefined
      }
      return undefined
    },
    async execute(sql: string, params: unknown[] = []): Promise<{ changes: number }> {
      if (/INSERT INTO collab_state/i.test(sql)) {
        const key = String(params[0] ?? '')
        const value = String(params[1] ?? '')
        rows.set(key, value)
        return { changes: 1 }
      }
      if (/DELETE FROM collab_state WHERE key =/i.test(sql)) {
        const key = String(params[0] ?? '')
        return { changes: rows.delete(key) ? 1 : 0 }
      }
      if (/DELETE FROM collab_state WHERE key LIKE/i.test(sql)) {
        const pattern = String(params[0] ?? '')
        const prefix = pattern.replace(/%$/, '').replace(/\\([%_\\])/g, '$1')
        let changes = 0
        for (const key of [...rows.keys()]) {
          if (key.startsWith(prefix)) {
            rows.delete(key)
            changes += 1
          }
        }
        return { changes }
      }
      return { changes: 0 }
    },
    async close() {},
  } as unknown as SqlDriverPort & { rows: Map<string, string> }
}

/** In-memory ViewTemplatesBackend simulating /views/agents::<viewId> with view permissions & locked status. */
function createInMemoryViewBackend(
  initialViews: ViewTemplateSource[] = [{ id: 'all', name: '全部代理', locked: false, viewRole: 'owner', recordTemplates: [] }],
) {
  const views = new Map<string, ViewTemplateSource>()
  for (const v of initialViews) {
    views.set(v.id, structuredClone(v))
  }
  const backend: ViewTemplatesBackend = {
    async listAgentViewsAsync() {
      return [...views.values()].map((v) => structuredClone(v))
    },
    async saveAgentViewTemplatesAsync(viewId, templates, opts) {
      const cur = views.get(viewId)
      if (!cur) throw new Error(`unknown view: ${viewId}`)
      if (!opts?.systemMigration) {
        if (cur.locked) throw new Error('permission denied: VIEW_LOCKED')
        if (opts?.accountId === 'viewer-1' || cur.viewRole === 'viewer' || cur.viewRole === 'commenter') {
          throw new Error('permission denied: VIEW_EDIT_REQUIRED')
        }
      }
      const next: ViewTemplateSource = {
        ...cur,
        recordTemplates: structuredClone(templates) as ViewRecordTemplate[],
      }
      views.set(viewId, next)
      return structuredClone(next)
    },
  }
  return { backend, views }
}

function createToolsFixture() {
  const ctx = new Context()
  const tools = new ToolsService(ctx)
  const registerTool = (
    name: string,
    opts?: { origin?: 'core' | 'store'; readOnly?: boolean },
  ) => {
    const doReg = () =>
      tools.register({
        name,
        description: `tool ${name}`,
        parameters: { type: 'object', properties: {}, additionalProperties: true },
        annotations: opts?.readOnly !== undefined ? { readOnly: opts.readOnly } : undefined,
        execute: async (args) => ({ ok: true, name, args }),
      })
    if (opts?.origin) runWithToolOrigin(opts.origin, doReg)
    else doReg()
  }
  registerTool('bash', { readOnly: false })
  registerTool('str_replace_editor')
  registerTool('db_list', { readOnly: true })
  registerTool('db_read', { readOnly: true })
  registerTool('db_update', { readOnly: false })
  registerTool('workbench_open', { readOnly: false })
  registerTool('web_search', { readOnly: true })
  registerTool('fs_write', { readOnly: false })
  registerTool('store_game_move', { origin: 'store', readOnly: false })
  return { ctx, tools }
}

describe('View-owned AgentTemplatesStore, permissions & legacy migration', () => {
  test('lists built-in read-only templates minimal/file/standard/plan with BIU官方 author and builtin=true', async () => {
    const { backend } = createInMemoryViewBackend()
    const store = new AgentTemplatesStore(null, { viewBackend: backend })
    const list = await store.listAsync()
    const ids = list.map((t) => t.id)
    expect(ids).toEqual([...BUILTIN_AGENT_TEMPLATE_IDS])
    for (const tpl of list) {
      expect(tpl.builtin).toBe(true)
      expect(tpl.author).toBeTruthy()
    }
    const minimal = list.find((t) => t.id === 'minimal')!
    expect(minimal.baseMode).toBe('minimal')
    expect(minimal.tools).toEqual([...MINIMAL_TOOL_NAMES])

    const file = list.find((t) => t.id === 'file')!
    expect(file.baseMode).toBe('file')
    expect(file.tools).toEqual([...FILE_TOOL_NAMES])

    const standard = list.find((t) => t.id === 'standard')!
    expect(standard.baseMode).toBe('standard')
    expect(standard.tools).toEqual([])

    const plan = list.find((t) => t.id === 'plan')!
    expect(plan.baseMode).toBe('plan')
    expect(plan.tools).toEqual([])
  })

  test('rejects reserved builtin IDs and modifying/deleting built-in templates; duplicates built-in into view', async () => {
    const { backend, views } = createInMemoryViewBackend()
    const store = new AgentTemplatesStore(null, { viewBackend: backend })

    for (const builtinId of BUILTIN_AGENT_TEMPLATE_IDS) {
      await expect(store.createAsync({ id: builtinId, title: 'Override' })).rejects.toMatchObject({
        status: 400,
      })
      await expect(store.updateAsync(builtinId, { title: 'Hacked' })).rejects.toMatchObject({
        status: 403,
      })
      await expect(store.removeAsync(builtinId)).rejects.toMatchObject({
        status: 403,
      })
    }

    const cloned = await store.duplicateAsync('minimal')
    expect(cloned.builtin).toBe(false)
    expect(cloned.id).toMatch(/^tpl_/)
    expect(cloned.viewId).toBe('all')
    expect(cloned.baseMode).toBe('minimal')
    expect(cloned.tools).toEqual([...MINIMAL_TOOL_NAMES])
    expect(views.get('all')?.recordTemplates?.map((item) => item.id)).toEqual([cloned.id])

    const updated = await store.updateAsync(cloned.id, {
      title: '极简审查官',
      extraTools: ['db_read'],
      skills: ['biu-orchestrate'],
      systemPrompt: '只做最小改动审查。',
    })
    expect(updated.title).toBe('极简审查官')
    expect(updated.extraTools).toEqual(['db_read'])
    expect(updated.skills).toEqual(['biu-orchestrate'])
    expect(updated.systemPrompt).toBe('只做最小改动审查。')

    await store.removeAsync(cloned.id)
    expect(await store.getAsync(cloned.id)).toBeNull()
    expect(views.get('all')?.recordTemplates).toEqual([])
  })

  test('enforces view permissions: read-only viewer and locked view cannot mutate templates', async () => {
    const { backend, views } = createInMemoryViewBackend([
      { id: 'all', name: '全部代理', locked: false, viewRole: 'editor', recordTemplates: [] },
      { id: 'locked-view', name: '锁定视图', locked: true, viewRole: 'owner', recordTemplates: [] },
      { id: 'readonly-view', name: '只读视图', locked: false, viewRole: 'viewer', recordTemplates: [] },
    ])
    const store = new AgentTemplatesStore(null, { viewBackend: backend })

    // Editor can create in unlocked editable view
    const created = await store.createAsync(
      { title: '可写模板', baseMode: 'standard', systemPrompt: 'v1' },
      { viewId: 'all' },
    )
    expect(created.viewId).toBe('all')

    // Viewer cannot create/update/delete
    await expect(
      store.createAsync({ title: 'Denied' }, { viewId: 'readonly-view' }),
    ).rejects.toMatchObject({ status: 403 })
    await expect(
      store.updateAsync(created.id, { title: 'Denied' }, { viewId: 'all', accountId: 'viewer-1' }),
    ).rejects.toMatchObject({ status: 403 })
    await expect(
      store.removeAsync(created.id, { viewId: 'all', accountId: 'viewer-1' }),
    ).rejects.toMatchObject({ status: 403 })

    // Locked view rejects create/duplicate/update/delete
    await expect(
      store.createAsync({ title: 'Locked' }, { viewId: 'locked-view' }),
    ).rejects.toMatchObject({ status: 403 })
    await expect(
      store.duplicateAsync('standard', { viewId: 'locked-view' }),
    ).rejects.toMatchObject({ status: 403 })

    // Lock the 'all' view -> editing existing template fails with 403
    views.get('all')!.locked = true
    await expect(
      store.updateAsync(created.id, { systemPrompt: 'v2' }, { viewId: 'all' }),
    ).rejects.toMatchObject({ status: 403 })
    await expect(store.removeAsync(created.id, { viewId: 'all' })).rejects.toMatchObject({
      status: 403,
    })
  })

  test('migrates legacy collab_state agent_template:* rows into /agents default view without data loss', async () => {
    const legacyTpl = {
      id: 'tpl_legacy_sec',
      workspaceId: 'default',
      title: '历史安全审计模板',
      emoji: '🛡️',
      description: '从 collab_state 自动迁移',
      builtin: false,
      baseMode: 'minimal',
      tools: ['bash', 'db_read'],
      extraTools: ['db_read'],
      skills: ['biu-orchestrate'],
      runtime: 'acp',
      provider: '',
      model: '',
      acpCommand: 'agy acp',
      acpModel: 'gemini-helium',
      acpConfigOptions: '{"thought_level":"high"}',
      systemPrompt: '# 安全审计\n严禁泄漏密钥。',
      createdAt: 1000,
      updatedAt: 2000,
    }
    const driver = createFakeCollabSqlDriver({
      'agent_template:default:tpl_legacy_sec': JSON.stringify(legacyTpl),
    })
    const { backend, views } = createInMemoryViewBackend()
    const store = new AgentTemplatesStore(driver, { viewBackend: backend })

    // First hydrate/list triggers idempotent migration
    const list = await store.listAsync()
    const migrated = list.find((t) => t.id === 'tpl_legacy_sec')
    expect(migrated).toBeTruthy()
    expect(migrated?.title).toBe('历史安全审计模板')
    expect(migrated?.emoji).toBe('🛡️')
    expect(migrated?.baseMode).toBe('minimal')
    expect(migrated?.tools).toEqual(['bash', 'db_read'])
    expect(migrated?.skills).toEqual(['biu-orchestrate'])
    expect(migrated?.acpCommand).toBe('agy acp')
    expect(migrated?.acpModel).toBe('gemini-helium')
    expect(migrated?.acpConfigOptions).toBe('{"thought_level":"high"}')
    expect(migrated?.systemPrompt).toBe('# 安全审计\n严禁泄漏密钥。')
    expect(migrated?.viewId).toBe('all')

    // Persisted into view's recordTemplates AND legacy collab_state key removed
    expect(views.get('all')?.recordTemplates?.map((item) => item.id)).toEqual(['tpl_legacy_sec'])
    expect(driver.rows.has('agent_template:default:tpl_legacy_sec')).toBe(false)

    // Deleting the migrated template does NOT resurrect it on fresh store restart
    await store.removeAsync('tpl_legacy_sec')
    const store2 = new AgentTemplatesStore(driver, { viewBackend: backend })
    expect(await store2.getAsync('tpl_legacy_sec')).toBeNull()
  })

  test('ChatService does NOT register standalone /agent-templates FSDB collection', async () => {
    const registeredPaths: string[] = []
    const ctx = new Context()
    new ToolsService(ctx)
    ctx.provide('hub' as never)
    ctx.set('hub' as never, { emit: () => {} } as never)
    ctx.provide('agents' as never)
    ctx.set('agents' as never, { configure: () => {}, isBusy: () => false } as never)
    ctx.provide('sessions' as never)
    ctx.set('sessions' as never, { peek: () => undefined } as never)
    ctx.provide('systemPrompt' as never)
    ctx.set('systemPrompt' as never, { register: () => () => {} } as never)
    ctx.provide('llm' as never)
    ctx.set('llm' as never, {} as never)
    ctx.provide('database' as never)
    ctx.set(
      'database' as never,
      {
        register: (spec: { path: string }) => {
          registeredPaths.push(spec.path)
        },
        list: async () => ({ items: [] }),
        update: async () => ({ value: {} }),
      } as never,
    )
    const svc = new ChatService(ctx)
    await new Promise((r) => setTimeout(r, 0))
    expect(registeredPaths).not.toContain('/agent-templates')
    expect(svc.templatesStore.viewBackendPort()).toBeTruthy()
    svc.templatesStore.dispose()
  })
})

describe('Tool policy allowTools & hard guardrails (AC-05)', () => {
  test('AC-05: allowTools restricts visible & invokable tools; plan/file hard guardrails cannot be bypassed', async () => {
    const { tools } = createToolsFixture()

    // 1. Custom whitelist restricts names() and invoke()
    const allowedNames = runWithToolPolicy(
      { mode: 'standard', allowTools: ['db_list', 'db_read'] },
      () => tools.names().sort(),
    )
    expect(allowedNames).toEqual(['db_list', 'db_read'])

    const okRes = await runWithToolPolicy(
      { mode: 'standard', allowTools: ['db_list', 'db_read'] },
      () => tools.invoke('db_read', {}),
    )
    expect((okRes as { ok: boolean }).ok).toBe(true)

    await expect(
      runWithToolPolicy({ mode: 'standard', allowTools: ['db_list', 'db_read'] }, () =>
        tools.invoke('bash', {}),
      ),
    ).rejects.toThrow(/not available/)

    // 2. Plan mode ALWAYS blocks mutating tools even if allowTools lists bash and db_update
    const planNames = runWithToolPolicy(
      { mode: 'plan', allowTools: ['bash', 'db_update', 'db_read'] },
      () => tools.names().sort(),
    )
    expect(planNames).toEqual(['db_read'])

    await expect(
      runWithToolPolicy({ mode: 'plan', allowTools: ['bash', 'db_update'] }, () =>
        tools.invoke('bash', {}),
      ),
    ).rejects.toThrow(/Plan Mode/)

    await expect(
      runWithToolPolicy({ mode: 'plan', allowTools: ['bash', 'db_update'] }, () =>
        tools.invoke('db_update', {}),
      ),
    ).rejects.toThrow(/Plan Mode/)

    // 3. File mode intersects allowTools with FILE_TOOL_NAMES and still blocks workbench_open terminal
    const fileNames = runWithToolPolicy(
      { mode: 'file', allowTools: ['db_list', 'workbench_open', 'bash', 'store_game_move'] },
      () => tools.names().sort(),
    )
    expect(fileNames).toEqual(['db_list', 'workbench_open'])

    await expect(
      runWithToolPolicy({ mode: 'file', allowTools: ['db_list', 'workbench_open'] }, () =>
        tools.invoke('workbench_open', { target: 'terminal' }),
      ),
    ).rejects.toThrow(/File Mode/)

    const openPageRes = await runWithToolPolicy(
      { mode: 'file', allowTools: ['db_list', 'workbench_open'] },
      () => tools.invoke('workbench_open', { target: '/pages/abc' }),
    )
    expect((openPageRes as { ok: boolean }).ok).toBe(true)

    // 4. Inspector tool activity matches allowTools and plan/file guardrails
    expect(
      isToolActiveForSession({
        name: 'db_list',
        mode: 'standard',
        pinnedExtras: [],
        allowTools: ['db_list', 'db_read'],
      }),
    ).toBe(true)
    expect(
      isToolActiveForSession({
        name: 'bash',
        mode: 'standard',
        pinnedExtras: [],
        allowTools: ['db_list', 'db_read'],
      }),
    ).toBe(false)
    expect(
      isToolActiveForSession({
        name: 'bash',
        mode: 'plan',
        pinnedExtras: [],
        allowTools: ['bash'],
      }),
    ).toBe(false)
    const rows = buildInspectorTools(tools.catalog(), {
      mode: 'file',
      pinnedExtras: [],
      allowTools: ['db_list', 'bash'],
    })
    expect(rows.find((r) => r.name === 'db_list')?.active).toBe(true)
    expect(rows.find((r) => r.name === 'db_read')?.active).toBe(false)
    expect(rows.find((r) => r.name === 'bash')?.active).toBe(false)
  })
})

describe('Effective config resolution, HTTP routes & backward compatibility (AC-06)', () => {
  test('AC-06: legacy sessions work without templateId; view-owned templates resolve dynamically and fallback when deleted', async () => {
    const { backend } = createInMemoryViewBackend()
    const store = new AgentTemplatesStore(null, { viewBackend: backend })
    const cfg = defaults()
    const records = new Map<string, SessionRecord>()
    const ctx = {
      sessions: {
        peek: (id: string) => records.get(id),
      },
      tools: createToolsFixture().tools,
    } as unknown as Context

    // Legacy session with only agentMode='minimal' and no templateId
    records.set('s-legacy', {
      id: 's-legacy',
      version: 1,
      events: [],
      config: { agentMode: 'minimal', extraTools: ['web_search'] },
    })
    const legacy = resolveEffectiveSessionConfig(ctx, cfg, 's-legacy', store)
    expect(legacy.effective.agentMode).toBe('minimal')
    expect(legacy.effective.templateId).toBe('minimal')
    expect(legacy.effective.templateMissing).toBe(false)
    expect(legacy.effective.extraTools).toEqual(['web_search'])
    expect(legacy.effective.tools).toEqual([])

    // Custom view-owned template referenced by session
    const tpl = await store.createAsync({
      title: '架构规划师',
      baseMode: 'plan',
      tools: ['db_read'],
      extraTools: ['web_search'],
      skills: ['biu-orchestrate'],
      systemPrompt: '你是架构师。',
      provider: 'openai',
      model: 'gpt-4o',
    })
    records.set('s-tpl', {
      id: 's-tpl',
      version: 1,
      events: [],
      config: { templateId: tpl.id, agentMode: tpl.baseMode, provider: 'deepseek', model: 'deepseek-chat' },
    })
    const res1 = resolveEffectiveSessionConfig(ctx, cfg, 's-tpl', store)
    expect(res1.effective.templateId).toBe(tpl.id)
    expect(res1.effective.templateMissing).toBe(false)
    expect(res1.effective.agentMode).toBe('plan')
    expect(res1.effective.systemPrompt).toBe('你是架构师。')
    expect(res1.effective.tools).toEqual(['db_read'])
    expect(res1.effective.extraTools).toEqual(['web_search'])
    expect(res1.effective.skills).toEqual(['biu-orchestrate'])
    // Snapshot semantics: session's existing model is NOT overridden by template's model
    expect(res1.effective.provider).toBe('deepseek')
    expect(res1.effective.model).toBe('deepseek-chat')

    // Editing view template dynamically updates referencing session
    await store.updateAsync(tpl.id, { systemPrompt: '新版架构师提示词', skills: ['biu-orchestrate', 'design'] })
    const res2 = resolveEffectiveSessionConfig(ctx, cfg, 's-tpl', store)
    expect(res2.effective.systemPrompt).toBe('新版架构师提示词')
    expect(res2.effective.skills).toEqual(['biu-orchestrate', 'design'])

    // Explicit session override wins over template value
    records.set('s-override', {
      id: 's-override',
      version: 1,
      events: [],
      config: {
        templateId: tpl.id,
        agentMode: 'plan',
        systemPrompt: '会话专属提示词',
        skills: ['local-skill'],
        tools: ['db_list'],
      },
    })
    const resOverride = resolveEffectiveSessionConfig(ctx, cfg, 's-override', store)
    expect(resOverride.effective.systemPrompt).toBe('会话专属提示词')
    expect(resOverride.effective.skills).toEqual(['local-skill'])
    expect(resOverride.effective.tools).toEqual(['db_list'])

    // Deleting referenced custom template falls back gracefully to agentMode without crashing
    await store.removeAsync(tpl.id)
    const resMissing = resolveEffectiveSessionConfig(ctx, cfg, 's-tpl', store)
    expect(resMissing.effective.templateMissing).toBe(true)
    expect(resMissing.effective.agentMode).toBe('plan')
    expect(resMissing.effective.systemPrompt).toBe(cfg.systemPrompt)
    expect(resMissing.effective.tools).toEqual([])
    expect(resMissing.effective.skills).toEqual([])
  })

  test('chat-config persists templateId and syncs agentMode on builtin template switch', () => {
    const cfg = defaults()
    applyChatConfigPatch(cfg, { templateId: 'file' })
    expect(cfg.templateId).toBe('file')
    expect(cfg.agentMode).toBe('file')

    const persisted = persistedChatConfig(cfg, false)
    expect(persisted.templateId).toBe('file')
    const restored = mergePersisted(defaults(), persisted)
    expect(restored.templateId).toBe('file')
    expect(restored.agentMode).toBe('file')

    const view = buildChatPublicView({ tools: createToolsFixture().tools } as unknown as Context, cfg)
    expect(view.templateId).toBe('file')
    expect(view.agentMode).toBe('file')
  })

  test('HTTP routes POST /api/agents (biu spawn --template), PATCH /api/agents/:id/config, GET /api/agents/:id/inspector integrate view-owned templates', async () => {
    const { backend } = createInMemoryViewBackend()
    const store = new AgentTemplatesStore(null, { viewBackend: backend })
    const tpl = await store.createAsync({
      title: '数据助手',
      baseMode: 'file',
      tools: ['db_list', 'db_read'],
      skills: ['biu-orchestrate'],
      systemPrompt: '专注查表。',
      provider: 'openai',
      model: 'gpt-4o-mini',
    })

    const routes = new Map<string, (route: any) => Promise<void>>()
    const records = new Map<string, SessionRecord>()
    const chatConfig = defaults()
    const { tools } = createToolsFixture()

    const ctx = {
      http: {
        route: (method: string, path: string, handler: (route: any) => Promise<void>) => {
          routes.set(`${method} ${path}`, handler)
        },
      },
      sessions: {
        create: async (id: string, opts?: { title?: string; config?: SessionConfig }) => {
          const rec: SessionRecord = {
            id: id || 'agent-1',
            version: 1,
            events: [],
            config: {
              ...(opts?.config ?? {}),
              ...(opts?.title ? { title: opts.title } : {}),
            },
          }
          records.set(rec.id, rec)
          return rec
        },
        get: async (id: string) => records.get(id),
        peek: (id: string) => records.get(id),
        inWorkspace: (id: string) => records.has(id),
        patchConfig: async (id: string, patch: any) => {
          const cur = records.get(id)!
          const nextConfig = mergeSessionConfig(cur.config, patch)
          const updated = { ...cur, config: nextConfig }
          records.set(id, updated)
          return updated
        },
      },
      tools,
      chat: null as any,
      get: () => undefined,
    } as unknown as Context

    const chatMock = {
      templatesStore: store,
      activateAccount: async () => {},
      publicView: () => buildChatPublicView(ctx, chatConfig, store),
      patch: async (next: any) => {
        applyChatConfigPatch(chatConfig, next)
        return buildChatPublicView(ctx, chatConfig, store)
      },
      resolveEffective: (id?: string | null) => resolveEffectiveSessionConfig(ctx, chatConfig, id, store),
      resolveEffectiveAsync: async (id?: string | null) => {
        await store.hydrateAsync()
        return resolveEffectiveSessionConfig(ctx, chatConfig, id, store)
      },
      contextWindowFor: () => '200k' as const,
      getDefaultAcpRuntime: () => ({ runtime: 'native' as const }),
    }
    ;(ctx as any).chat = chatMock

    const { visibleSession } = registerChatHttpRoutes(ctx, chatMock as any)
    registerChatInspectorRoutes(ctx, visibleSession)

    const callRoute = async (key: string, opts?: { params?: Record<string, string>; body?: unknown }) => {
      const handler = routes.get(key)
      assert.ok(handler, `missing route ${key}`)
      let status = 0
      let data: any
      await handler({
        params: opts?.params ?? {},
        query: new URLSearchParams(),
        req: { headers: {} },
        json: async () => opts?.body ?? {},
        send: (s: number, b: unknown) => {
          status = s
          data = b
        },
      })
      return { status, data }
    }

    // 1. POST /api/agents with templateId snapshots baseMode + provider/model
    const created = await callRoute('POST /api/agents', {
      body: { id: 'ag_tpl_1', title: '测试代理', templateId: tpl.id },
    })
    expect(created.status).toBe(201)
    expect(created.data.config.templateId).toBe(tpl.id)
    expect(created.data.config.agentMode).toBe('file')
    expect(created.data.config.provider).toBe('openai')
    expect(created.data.config.model).toBe('gpt-4o-mini')

    // 2. GET /api/agents/:id/inspector returns templateId, skills, toolsWhitelist, systemPrompt, and filtered active tools
    const insp = await callRoute('GET /api/agents/:id/inspector', { params: { id: 'ag_tpl_1' } })
    expect(insp.status).toBe(200)
    expect(insp.data.templateId).toBe(tpl.id)
    expect(insp.data.templateMissing).toBe(false)
    expect(insp.data.skills).toEqual(['biu-orchestrate'])
    expect(insp.data.toolsWhitelist).toEqual(['db_list', 'db_read'])
    expect(insp.data.effective.systemPrompt).toBe('专注查表。')
    const inspTools = insp.data.tools as Array<{ name: string; active: boolean }>
    expect(inspTools.find((t) => t.name === 'db_list')?.active).toBe(true)
    expect(inspTools.find((t) => t.name === 'db_read')?.active).toBe(true)
    expect(inspTools.find((t) => t.name === 'db_update')?.active).toBe(false)
    expect(inspTools.find((t) => t.name === 'bash')?.active).toBe(false)

    // 3. PATCH /api/agents/:id/config with templateId & applyTemplateDefaults snapshots engine/model
    const tpl2 = await store.createAsync({
      title: '极简代码手',
      baseMode: 'minimal',
      provider: 'anthropic',
      model: 'claude-3-5-sonnet-20241022',
    })
    const patched = await callRoute('PATCH /api/agents/:id/config', {
      params: { id: 'ag_tpl_1' },
      body: { templateId: tpl2.id, applyTemplateDefaults: true },
    })
    expect(patched.status).toBe(200)
    expect(patched.data.config.templateId).toBe(tpl2.id)
    expect(patched.data.config.agentMode).toBe('minimal')
    expect(patched.data.config.provider).toBe('anthropic')
    expect(patched.data.config.model).toBe('claude-3-5-sonnet-20241022')

    // 4. Delete tpl2 -> inspector reports templateMissing=true and falls back cleanly
    await store.removeAsync(tpl2.id)
    const inspAfterDel = await callRoute('GET /api/agents/:id/inspector', { params: { id: 'ag_tpl_1' } })
    expect(inspAfterDel.status).toBe(200)
    expect(inspAfterDel.data.templateMissing).toBe(true)
    expect(inspAfterDel.data.agentMode).toBe('minimal')
  })

  test('AgentLoop.run awaits resolveEffectiveAsync and passes allowTools into runWithToolPolicy', async () => {
    const { AgentLoop } = await import('@biu/host-sessions/loop')
    const { tools } = createToolsFixture()
    let seenSchemas: string[] = []
    let resolveAsyncCalled = false
    const sessions = {
      get: async () => ({ id: 'ag-loop-1', version: 1, events: [] }),
      peek: () => ({ id: 'ag-loop-1', version: 1, events: [] }),
      append: async () => ({ seq: 1, ts: Date.now() }),
      appendBatch: async () => [],
      allowLlmImages: async () => {},
      llmImagesBlocked: () => false,
      deriveMessages: () => [{ role: 'user' as const, content: 'hi' }],
      statInputComposition: () => ({ histPct: 0 }),
    }
    const ctx = {
      tools,
      sessions,
      systemPrompt: {
        assemble: () => 'sys',
        assembleAsync: async () => 'sys',
      },
      waterfall: (_name: string, val: unknown) => val,
      emit: () => {},
      get: (name: string) => {
        if (name === 'chat') {
          return {
            resolveEffectiveAsync: async () => {
              resolveAsyncCalled = true
              return {
                effective: {
                  agentMode: 'standard',
                  tools: ['db_list', 'db_read'],
                  extraTools: ['web_search'],
                },
              }
            },
          }
        }
        return undefined
      },
    } as unknown as Context
    const llm = {
      chat: async (_messages: unknown[], schemas: Array<{ function: { name: string } }>) => {
        seenSchemas = schemas.map((s) => s.function.name).sort()
        return { content: 'done', toolCalls: [] }
      },
    }
    const loop = new AgentLoop(ctx, llm as any, 'ag-loop-1', new AbortController().signal)
    const turn = await loop.run([{ text: 'check db', kind: 'wake' }])
    expect(resolveAsyncCalled).toBe(true)
    expect(turn.text).toBe('done')
    expect(seenSchemas).toEqual(['db_list', 'db_read', 'web_search'])
  })
})

describe('PERF-09: AgentTemplatesStore hydrateAsync cache & invalidation', () => {
  test('caches hydrateAsync by (workspaceId, accountId, viewsVersion), deduplicates concurrent calls, and invalidates on mutation/version/TTL', async () => {
    let listCalls = 0
    let viewsVer = 1
    const { backend: inner, views } = createInMemoryViewBackend()
    const countingBackend: ViewTemplatesBackend = {
      listAgentViewsAsync: async (opts) => {
        listCalls += 1
        return inner.listAgentViewsAsync(opts)
      },
      saveAgentViewTemplatesAsync: async (viewId, templates, opts) => {
        const saved = await inner.saveAgentViewTemplatesAsync(viewId, templates, opts)
        viewsVer += 1
        return saved
      },
      viewsVersion: () => viewsVer,
    }

    const store = new AgentTemplatesStore(null, { viewBackend: countingBackend, hydrateCacheTtlMs: 60_000 })

    // 1. Concurrent hydrateAsync() calls share one backend read
    const [a, b, c] = await Promise.all([
      store.hydrateAsync({ workspaceId: 'ws-a', accountId: 'acc-1' }),
      store.hydrateAsync({ workspaceId: 'ws-a', accountId: 'acc-1' }),
      store.hydrateAsync({ workspaceId: 'ws-a', accountId: 'acc-1' }),
    ])
    expect(listCalls).toBe(1)
    expect(a.length).toBe(b.length)
    expect(b.length).toBe(c.length)

    // 2. Repeated sequential hydrateAsync() calls hit cache with 0 backend queries (simulating repeated /inspector calls)
    for (let i = 0; i < 5; i += 1) {
      await store.hydrateAsync({ workspaceId: 'ws-a', accountId: 'acc-1' })
    }
    expect(listCalls).toBe(1)

    // 3. Different workspaceId or accountId uses distinct cache key
    await store.hydrateAsync({ workspaceId: 'ws-a', accountId: 'acc-2' })
    expect(listCalls).toBe(2)
    await store.hydrateAsync({ workspaceId: 'ws-b', accountId: 'acc-1' })
    expect(listCalls).toBe(3)

    // 4. Bumping viewsVersion invalidates immediately without waiting for TTL
    viewsVer += 1
    await store.hydrateAsync({ workspaceId: 'ws-a', accountId: 'acc-1' })
    expect(listCalls).toBe(4)
    await store.hydrateAsync({ workspaceId: 'ws-a', accountId: 'acc-1' })
    expect(listCalls).toBe(4)

    // 5. Mutation via createAsync invalidates cache so next hydrateAsync sees new template
    const created = await store.createAsync(
      { title: '缓存测试模板', baseMode: 'file' },
      { workspaceId: 'ws-a', accountId: 'acc-1' },
    )
    const afterCreateCalls = listCalls
    const hydratedAfterCreate = await store.hydrateAsync({ workspaceId: 'ws-a', accountId: 'acc-1' })
    expect(hydratedAfterCreate.some((t) => t.id === created.id)).toBe(true)
    expect(listCalls).toBe(afterCreateCalls + 1)

    // Subsequent hydrateAsync hits cache again
    await store.hydrateAsync({ workspaceId: 'ws-a', accountId: 'acc-1' })
    expect(listCalls).toBe(afterCreateCalls + 1)

    // 6. Explicit invalidateCache() and force: true bypass cache
    store.invalidateCache('ws-a')
    await store.hydrateAsync({ workspaceId: 'ws-a', accountId: 'acc-1' })
    expect(listCalls).toBe(afterCreateCalls + 2)
    await store.hydrateAsync({ workspaceId: 'ws-a', accountId: 'acc-1', force: true })
    expect(listCalls).toBe(afterCreateCalls + 3)

    // 7. Rollback env BIU_AGENT_TEMPLATES_CACHE=0 disables cache
    const prevEnv = process.env.BIU_AGENT_TEMPLATES_CACHE
    process.env.BIU_AGENT_TEMPLATES_CACHE = '0'
    try {
      const beforeRollback = listCalls
      await store.hydrateAsync({ workspaceId: 'ws-a', accountId: 'acc-1' })
      await store.hydrateAsync({ workspaceId: 'ws-a', accountId: 'acc-1' })
      expect(listCalls).toBe(beforeRollback + 2)
    } finally {
      if (prevEnv === undefined) delete process.env.BIU_AGENT_TEMPLATES_CACHE
      else process.env.BIU_AGENT_TEMPLATES_CACHE = prevEnv
    }

    // 8. Short TTL expires and refreshes external view change even without viewsVersion bump
    const shortStore = new AgentTemplatesStore(null, {
      viewBackend: {
        listAgentViewsAsync: async (opts) => {
          listCalls += 1
          return inner.listAgentViewsAsync(opts)
        },
        saveAgentViewTemplatesAsync: inner.saveAgentViewTemplatesAsync,
      },
      hydrateCacheTtlMs: 30,
    })
    const beforeShort = listCalls
    await shortStore.hydrateAsync({ workspaceId: 'ws-ttl' })
    await shortStore.hydrateAsync({ workspaceId: 'ws-ttl' })
    expect(listCalls).toBe(beforeShort + 1)
    await new Promise((r) => setTimeout(r, 45))
    expect(views.size).toBeGreaterThan(0)
    await shortStore.hydrateAsync({ workspaceId: 'ws-ttl' })
    expect(listCalls).toBe(beforeShort + 2)
  })
})
