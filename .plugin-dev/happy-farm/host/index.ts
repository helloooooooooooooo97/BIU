/** 开心农场 Host 入口：空间共享超标签底座 + 多租户 Agent Loop 编排与 HTTP API。 */
import type { FarmConfig, FarmDispatchRequest, FarmItemKind } from '../shared/types.ts'
import type { FarmHostContext, HttpRouteLike } from './db-types.ts'
import { AUTO_SCOUT_TICK_MS, HappyFarmOrchestrator } from './orchestrator.ts'

export const name = 'happy-farm'
export const inject = ['http', 'database', 'tools']

function workspaceIdFromRoute(route: HttpRouteLike): string {
  const raw = route.req?.headers?.['x-biu-workspace']
  if (typeof raw === 'string' && raw.trim()) return raw.trim()
  if (Array.isArray(raw) && raw[0]?.trim()) return raw[0].trim()
  const q = route.query?.get('workspaceId')?.trim()
  return q || 'local'
}

export function apply(ctx: FarmHostContext) {
  const orchestrator = new HappyFarmOrchestrator()

  ctx.http.route('GET', '/api/happy-farm/state', async (route) => {
    try {
      const wsId = workspaceIdFromRoute(route)
      const bootFlag = route.query?.get('bootstrap') ?? route.url?.searchParams?.get('bootstrap')
      const autoBootstrap = bootFlag !== '0'
      const state = await orchestrator.readState(ctx, { autoBootstrap, wsId })
      route.send(200, state)
    } catch (error) {
      route.send(500, { error: String(error) })
    }
  })

  ctx.http.route('POST', '/api/happy-farm/bootstrap', async (route) => {
    try {
      const wsId = workspaceIdFromRoute(route)
      const res = await orchestrator.bootstrap(ctx, wsId)
      const state = await orchestrator.readState(ctx, { autoBootstrap: false, wsId })
      route.send(200, { ...res, state })
    } catch (error) {
      route.send(500, { error: String(error) })
    }
  })

  ctx.http.route('PUT', '/api/happy-farm/config', async (route) => {
    try {
      const wsId = workspaceIdFromRoute(route)
      const patch = await route.json<Partial<FarmConfig>>()
      const config = await orchestrator.updateConfig(ctx, patch, wsId)
      route.send(200, { config })
    } catch (error) {
      route.send(400, { error: String(error) })
    }
  })

  ctx.http.route('POST', '/api/happy-farm/plant', async (route) => {
    try {
      const wsId = workspaceIdFromRoute(route)
      const body = await route.json<{
        kind?: FarmItemKind
        collection?: string
        recordId?: string
        title?: string
        content?: string
        values?: Record<string, unknown>
      }>()
      const kind: FarmItemKind = body.kind === 'bug' || body.kind === 'perf' ? body.kind : 'issue'
      const result = await orchestrator.plant(
        ctx,
        {
          kind,
          collection: body.collection,
          recordId: body.recordId,
          title: body.title,
          content: body.content,
          values: body.values,
        },
        wsId,
      )
      route.send(200, result)
    } catch (error) {
      route.send(400, { error: String(error) })
    }
  })

  ctx.http.route('POST', '/api/happy-farm/update-item', async (route) => {
    try {
      const wsId = workspaceIdFromRoute(route)
      const body = await route.json<{ path?: string; tagId?: string; values?: Record<string, unknown> }>()
      if (!body.path || !body.tagId || !body.values) {
        route.send(400, { error: '缺少 path / tagId / values' })
        return
      }
      const updated = await orchestrator.updateItem(
        ctx,
        {
          path: body.path,
          tagId: body.tagId,
          values: body.values,
        },
        wsId,
      )
      route.send(200, { ok: true, record: updated })
    } catch (error) {
      route.send(400, { error: String(error) })
    }
  })

  ctx.http.route('POST', '/api/happy-farm/dispatch', async (route) => {
    try {
      const wsId = workspaceIdFromRoute(route)
      const body = await route.json<FarmDispatchRequest>()
      if (!body.action) {
        route.send(400, { error: '缺少 action' })
        return
      }
      const result = await orchestrator.dispatch(ctx, body, { wsId })
      route.send(200, result)
    } catch (error) {
      route.send(400, { error: String(error) })
    }
  })

  ctx.http.route('POST', '/api/happy-farm/preset', async (route) => {
    try {
      const wsId = workspaceIdFromRoute(route)
      const result = await orchestrator.applyStarterPreset(ctx, wsId)
      const state = await orchestrator.readState(ctx, { autoBootstrap: false, wsId })
      route.send(200, { ...result, state })
    } catch (error) {
      route.send(500, { error: String(error) })
    }
  })

  // 注册给 Agent 使用的轻量工具：允许验收/巡检农夫直接执行 #性能测试 水井并自动回写指标
  ctx.tools?.register?.({
    name: 'farm_run_perf',
    description:
      '执行乐高研发星球中某条 #性能测试 记录配置的命令，采集耗时或 FARM_METRIC 数值并自动写回标签属性；若不达标可自动生成 #BUG 虫子。',
    parameters: {
      type: 'object',
      properties: {
        path: { type: 'string', description: '目标记录路径，例如 /pages/p-123' },
        spawnBugOnFail: { type: 'boolean', description: '不达标时是否自动生成 #BUG（默认 true）' },
      },
      required: ['path'],
    },
    execute: async (args) => {
      const targetPath = String(args.path ?? '').trim()
      if (!targetPath) return { ok: false, error: 'path is required' }
      return orchestrator.runPerfItem(ctx, targetPath, {
        spawnBugOnFail: args.spawnBugOnFail !== false,
      })
    },
  })

  // 监听原生数据库变更（始终异步隔离并吞掉异常，绝不向 Cordis emit 同步抛错）
  const offDbChange = ctx.on?.('database/change', (changedPath: unknown) => {
    const pathStr = typeof changedPath === 'string' ? changedPath : undefined
    void Promise.resolve()
      .then(() => orchestrator.onDatabaseChange(ctx, pathStr))
      .catch(() => undefined)
  })

  ctx.effect?.(() => {
    const scoutTimer = setInterval(() => {
      void orchestrator.tickAutoScout(ctx).catch(() => undefined)
    }, AUTO_SCOUT_TICK_MS)
    scoutTimer.unref?.()
    return () => {
      clearInterval(scoutTimer)
      offDbChange?.()
      orchestrator.dispose()
    }
  }, 'happy-farm.cleanup')
}
