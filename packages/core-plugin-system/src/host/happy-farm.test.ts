// @vitest-environment node
import { test } from 'vitest'
import assert from 'node:assert/strict'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { Context } from 'cordis'
import { DatabaseService } from '../../../core-file-system/src/host/index.ts'
import { tagsCollection } from '../../../core-file-system/src/host/tags-collection.ts'
import { REQUIRED_RECORD_FIELDS } from '@biu/type-file-system'
import { bundleStoreEntry } from './plugin-create.ts'
import * as happyFarmHost from '../../../../.plugin-dev/happy-farm/host/index.ts'
import { apply as applyHappyFarm } from '../../../../.plugin-dev/happy-farm/host/index.ts'
import { HappyFarmOrchestrator } from '../../../../.plugin-dev/happy-farm/host/orchestrator.ts'
import type { FarmHostContext, HttpRouteLike } from '../../../../.plugin-dev/happy-farm/host/db-types.ts'

function createPagesCollection() {
  let seq = 0
  const rows = new Map<string, Record<string, unknown>>()
  const bodies = new Map<string, string>()
  return {
    rows,
    bodies,
    spec: {
      id: 'pages',
      path: '/pages',
      label: '页面',
      schema: {
        builtins: ['tag', 'audit'] as const,
        contentField: 'body',
        fields: {
          ...REQUIRED_RECORD_FIELDS,
          title: { type: 'string' as const, label: '标题', writable: true },
        },
      },
      records: { create: true, update: true, delete: false },
      list: (query?: { ids?: string[] }) => {
        if (query?.ids) return query.ids.map((id) => rows.get(id)).filter(Boolean) as { id: string }[]
        return [...rows.values()] as { id: string }[]
      },
      get: (id: string) => rows.get(id) as { id: string } | undefined,
      create: (items: Array<Record<string, unknown>>) =>
        items.map((item) => {
          const id = String(item.id ?? `p-${++seq}`)
          const rec = { ...item, id, title: String(item.title ?? '未命名页面') }
          rows.set(id, rec)
          return rec as { id: string }
        }),
      update: (id: string, patch: Record<string, unknown>) => {
        const prev = rows.get(id)
        if (!prev) throw new Error(`missing page ${id}`)
        const next = { ...prev, ...patch, id }
        rows.set(id, next)
        return next as { id: string }
      },
    },
  }
}

function createFakeAgents(busyIds = new Set<string>()) {
  const sent: Array<{ sessionId: string; text: string }> = []
  return {
    sent,
    agents: {
      isBusy: (id: string) => busyIds.has(id),
      create: async (sessionId?: string) => {
        const id = sessionId || 'agent-1'
        return {
          sessionId: id,
          send: async (text: string) => {
            sent.push({ sessionId: id, text })
            return { text: 'ok', steps: [] }
          },
        }
      },
    },
  }
}

test('happy-farm host & web entries bundle cleanly with zero broken imports', async () => {
  const dir = resolve(import.meta.dirname, '../../../../.plugin-dev/happy-farm')
  const hostCode = await bundleStoreEntry(resolve(dir, 'host/index.ts'), 'host')
  const webCode = await bundleStoreEntry(resolve(dir, 'web/index.tsx'), 'web')
  assert.match(hostCode, /\/api\/happy-farm\/state/)
  assert.match(hostCode, /farm_run_perf/)
  assert.match(webCode, /workbench-tabs/)
  assert.match(webCode, /plugin:happy-farm/)
  assert.match(webCode, /biu:inspector-reveal/)
  assert.match(webCode, /biu:open-session/)
})

test('happy-farm bootstraps 3 workspace-shared tags, preserves existing tags on plant, runs real perf checks, and enforces fuse guard', async () => {
  const tempRoot = await mkdtemp(join(tmpdir(), 'biu-hf-test-'))
  try {
    const ctx = new Context()
    const db = new DatabaseService(ctx)
    const pages = createPagesCollection()
    db.register(pages.spec as never)
    db.register(
      tagsCollection(db.tags, () => [
        { id: 'pages', path: '/pages', label: '页面' },
      ]),
    )
    db.register({
      id: 'agents',
      path: '/agents',
      label: '代理',
      schema: {
        builtins: [],
        fields: { ...REQUIRED_RECORD_FIELDS, title: { type: 'string', writable: true } },
      },
      records: { create: false, update: false },
      list: () => [{ id: 'agent-scout', title: '巡检猫' }, { id: 'agent-fixer', title: '除虫侠' }],
      get: (id) => (id === 'agent-fixer' ? { id, title: '除虫侠' } : id === 'agent-scout' ? { id, title: '巡检猫' } : undefined),
    })

    const scopes: Array<{ collection: string; id: string; scope: string }> = []
    const origRemember = db.rememberScope.bind(db)
    db.rememberScope = (collection, recordId, scope) => {
      scopes.push({ collection, id: recordId, scope })
      origRemember(collection, recordId, scope)
    }

    const { sent, agents } = createFakeAgents()
    const routes = new Map<string, (route: HttpRouteLike) => Promise<void> | void>()
    const farmCtx: FarmHostContext = {
      http: {
        route: (method, path, handler) => {
          routes.set(`${method} ${path}`, handler)
        },
      },
      database: db as unknown as FarmHostContext['database'],
      agents,
      account: {
        currentActor: () => ({ workspaceId: 'ws-alpha', accountId: 'ada' }),
      },
    }

    const orchestrator = new HappyFarmOrchestrator()

    // 1. 幂等初始化 3 个空间共享标签，不创建 #农夫 标签，也不碰 /plugins
    const boot = await orchestrator.bootstrap(farmCtx)
    assert.equal(boot.created.length, 3)
    assert.ok(scopes.every((s) => s.collection === '/tags' && s.scope === 'workspace'))
    assert.equal(scopes.length, 3)

    // 2. 再次 bootstrap 幂等且保留用户自定义字段
    await db.update(`/tags/${boot.config.tags.bugTagId}`, {
      fields: [
        { key: '状态', type: 'select', enum: ['待排查', '修复中', '待验收', '已消灭'] },
        { key: '自定义模块', type: 'string' },
      ],
    })
    const boot2 = await orchestrator.bootstrap(farmCtx)
    assert.equal(boot2.created.length, 0)
    const bugTagRead = await db.read(`/tags/${boot.config.tags.bugTagId}`)
    const bugTagFields = JSON.parse(String(bugTagRead.value?.fields ?? '[]')) as Array<{ key: string }>
    assert.ok(bugTagFields.some((f) => f.key === '自定义模块'))
    assert.ok(bugTagFields.some((f) => f.key === '重试次数'))

    // 3. 在已有页面贴 #BUG 不覆盖它原本已有的标签
    await db.create('/tags', [{ title: '原有标签' }])
    const existingTagId = (await db.list('/tags')).items?.find((t) => t.title === '原有标签')?.id as string
    const createdPage = await db.create('/pages', [{ title: '登录流程说明' }])
    const pageId = String(createdPage.items?.[0]?.value?.id ?? '')
    await db.update(`/pages/${pageId}`, { tag: { tags: [existingTagId], values: {} } })
    await orchestrator.plant(farmCtx, {
      kind: 'bug',
      collection: '/pages',
      recordId: pageId,
      values: { 严重度: 'P0', 来源: '人工' },
    })
    const afterStamp = await db.read(`/pages/${pageId}`)
    const tagData = afterStamp.value?.tag as { tags: string[]; values: Record<string, Record<string, unknown>> }
    assert.ok(tagData.tags.includes(existingTagId))
    assert.ok(tagData.tags.includes(boot.config.tags.bugTagId))
    assert.equal(tagData.values[boot.config.tags.bugTagId]?.['严重度'], 'P0')

    // 4. 配置农夫岗位与熔断阈值（存于当前空间标签 notes，重启可恢复）
    const savedCfg = await orchestrator.updateConfig(farmCtx, {
      mode: 'auto',
      safety: { maxRetries: 2, recordCooldownSec: 5, scoutIntervalMin: 15, maxConcurrent: 2 },
      farmers: {
        ...boot.config.farmers,
        fixer: { ...boot.config.farmers.fixer, agentId: 'agent-fixer', enabled: true },
        scout: { ...boot.config.farmers.scout, agentId: 'agent-scout', enabled: true },
      },
    })
    assert.equal(savedCfg.mode, 'auto')
    assert.equal(savedCfg.farmers.fixer.agentId, 'agent-fixer')

    // 5. 派发除虫任务 -> 真实拉起 agent-fixer 并回写状态与关联会话
    const fixRes = await orchestrator.dispatch(farmCtx, {
      action: 'fix',
      targetPath: `/pages/${pageId}`,
    })
    assert.equal(fixRes.ok, true)
    assert.equal(fixRes.sessionId, 'agent-fixer')
    assert.equal(sent.length, 1)
    assert.match(sent[0]!.text, new RegExp(`/pages/${pageId}`))

    // 6. 达到最大重试上限触发熔断 -> 拒绝继续派发，直到人工解除熔断
    await orchestrator.updateItem(farmCtx, {
      path: `/pages/${pageId}`,
      tagId: boot.config.tags.bugTagId,
      values: { 状态: '待排查', 重试次数: 2 },
    })
    const blocked = await orchestrator.dispatch(farmCtx, {
      action: 'fix',
      targetPath: `/pages/${pageId}`,
    })
    assert.equal(blocked.ok, false)
    assert.match(blocked.message, /熔断/)

    await orchestrator.dispatch(farmCtx, { action: 'reset-fuse', targetPath: `/pages/${pageId}` })
    const stateAfterReset = await orchestrator.readState(farmCtx)
    const bugRow = stateAfterReset.bugs.find((b) => b.path === `/pages/${pageId}`)
    assert.equal(bugRow?.retries, 0)
    assert.equal(bugRow?.fused, false)

    // 7. 性能水井实测：通过时更新指标，超阈值时自动在 /pages 生成一条真实 #BUG
    const perfPass = await orchestrator.plant(farmCtx, {
      kind: 'perf',
      collection: '/pages',
      title: '通过探针',
      values: { 指标名: '得分', 命令或目标: `node -e "console.log('FARM_METRIC=42')"`, 阈值: 100 },
    })
    const passRun = await orchestrator.runPerfItem(farmCtx, perfPass.path)
    assert.equal(passRun.passed, true)
    assert.equal(passRun.run.metricValue, 42)
    assert.equal(passRun.spawnedBugPath, undefined)

    const perfFail = await orchestrator.plant(farmCtx, {
      kind: 'perf',
      collection: '/pages',
      title: '慢接口探针',
      values: { 指标名: '耗时(ms)', 命令或目标: `node -e "console.log('FARM_METRIC=950')"`, 阈值: 200 },
    })
    const failRun = await orchestrator.runPerfItem(farmCtx, perfFail.path)
    assert.equal(failRun.passed, false)
    assert.equal(failRun.run.metricValue, 950)
    assert.ok(failRun.spawnedBugPath?.startsWith('/pages/'))

    const finalState = await orchestrator.readState(farmCtx)
    assert.ok(finalState.bugs.some((b) => b.path === failRun.spawnedBugPath && b.source === '性能测试'))

    // 8. 验证 host apply 注册全部 HTTP 路由
    applyHappyFarm(farmCtx)
    assert.ok(routes.has('GET /api/happy-farm/state'))
    assert.ok(routes.has('POST /api/happy-farm/bootstrap'))
    assert.ok(routes.has('PUT /api/happy-farm/config'))
    assert.ok(routes.has('POST /api/happy-farm/plant'))
    assert.ok(routes.has('POST /api/happy-farm/dispatch'))
    assert.ok(routes.has('POST /api/happy-farm/preset'))
  } finally {
    await rm(tempRoot, { recursive: true, force: true })
  }
})

test('happy-farm mounts cleanly inside a strict Cordis Context and handles GET /api/happy-farm/state via route.query', async () => {
  const ctx = new Context()
  const db = new DatabaseService(ctx)
  const pages = createPagesCollection()
  db.register(pages.spec as never)
  db.register(tagsCollection(db.tags, () => [{ id: 'pages', path: '/pages', label: '页面' }]))

  const routes = new Map<string, (route: HttpRouteLike) => Promise<void> | void>()
  const registeredTools: string[] = []
  ;(ctx as unknown as { provide: (name: string, val: unknown) => void }).provide('http', {
    route: (method: string, path: string, handler: (route: HttpRouteLike) => Promise<void> | void) => {
      routes.set(`${method} ${path}`, handler)
    },
  })
  ;(ctx as unknown as { provide: (name: string, val: unknown) => void }).provide('tools', {
    register: (tool: { name: string }) => {
      registeredTools.push(tool.name)
    },
  })

  await ctx.plugin(happyFarmHost as never)
  assert.ok(registeredTools.includes('farm_run_perf'))
  const handler = routes.get('GET /api/happy-farm/state')
  assert.ok(handler)

  let status = 0
  let body: unknown = null
  await handler!({
    query: new URLSearchParams('bootstrap=1'),
    params: {},
    json: async () => ({}),
    send: (s, b) => {
      status = s
      body = b
    },
  })
  assert.equal(status, 200)
  assert.equal((body as { tagsReady?: boolean })?.tagsReady, true)
})
