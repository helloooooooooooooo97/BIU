/** 灵池垂钓（agent-pond）Host 入口：HTTP API + pond_catch_fish 代理落鱼工具 + 挂机巡钓。 */
import type { PondConfig, PondPluginConfig, PondTemplateKey } from '../shared/types.ts'
import type { HttpRouteLike, PondHostContext } from './db-types.ts'
import {
  AgentPondOrchestrator,
  AUTO_CAST_TICK_MS,
  type CastLineInput,
  type CatchFishInput,
  type FishActionInput,
  type ManageAnglerInput,
  type UpdateDecorationInput,
} from './orchestrator.ts'

export const name = 'agent-pond'
export const inject = ['http', 'database', 'tools']

function workspaceIdFromRoute(route: HttpRouteLike): string {
  const raw = route.req?.headers?.['x-biu-workspace']
  if (typeof raw === 'string' && raw.trim()) return raw.trim()
  if (Array.isArray(raw) && raw[0]?.trim()) return raw[0].trim()
  const q = route.query?.get('workspaceId')?.trim()
  return q || 'local'
}

export function apply(ctx: PondHostContext) {
  const orchestrator = new AgentPondOrchestrator()

  ctx.http.route('GET', '/api/agent-pond/state', async (route) => {
    try {
      const wsId = workspaceIdFromRoute(route)
      const bootFlag = route.query?.get('bootstrap') ?? route.url?.searchParams?.get('bootstrap')
      const state = await orchestrator.readState(ctx, { autoBootstrap: bootFlag !== '0', wsId })
      route.send(200, state)
    } catch (error) {
      route.send(500, { error: String(error) })
    }
  })

  ctx.http.route('POST', '/api/agent-pond/bootstrap', async (route) => {
    try {
      const wsId = workspaceIdFromRoute(route)
      const booted = await orchestrator.bootstrap(ctx, wsId)
      const state = await orchestrator.readState(ctx, { autoBootstrap: false, wsId })
      route.send(200, { ...booted, state })
    } catch (error) {
      route.send(500, { error: String(error) })
    }
  })

  ctx.http.route('PUT', '/api/agent-pond/config', async (route) => {
    try {
      const wsId = workspaceIdFromRoute(route)
      const patch = await route.json<Partial<PondPluginConfig>>()
      const config = await orchestrator.updateConfig(ctx, patch, wsId)
      route.send(200, { config })
    } catch (error) {
      route.send(400, { error: String(error) })
    }
  })

  ctx.http.route('POST', '/api/agent-pond/ponds', async (route) => {
    try {
      const wsId = workspaceIdFromRoute(route)
      const body = await route.json<Partial<PondConfig> & { templateKey?: PondTemplateKey }>()
      const res = await orchestrator.upsertPond(ctx, body, wsId)
      const state = await orchestrator.readState(ctx, { autoBootstrap: false, wsId })
      route.send(200, { ...res, state })
    } catch (error) {
      route.send(400, { error: String(error) })
    }
  })

  ctx.http.route('POST', '/api/agent-pond/ponds/:pondId/clone', async (route) => {
    try {
      const wsId = workspaceIdFromRoute(route)
      const pondId = route.params.pondId || ''
      if (!pondId) {
        route.send(400, { error: '缺少 pondId' })
        return
      }
      const body = (await route.json<{ name?: string; mapPos?: PondConfig['mapPos'] }>().catch(() => ({}))) ?? {}
      const res = await orchestrator.clonePond(ctx, pondId, body, wsId)
      const state = await orchestrator.readState(ctx, { autoBootstrap: false, wsId })
      route.send(200, { ok: true, ...res, state, message: `📋 已按源池塘拷贝出「${res.pond.name}」！` })
    } catch (error) {
      route.send(400, { error: String(error) })
    }
  })

  ctx.http.route('DELETE', '/api/agent-pond/ponds/:pondId', async (route) => {
    try {
      const wsId = workspaceIdFromRoute(route)
      const pondId = route.params.pondId || ''
      if (!pondId) {
        route.send(400, { error: '缺少 pondId' })
        return
      }
      const config = await orchestrator.deletePond(ctx, pondId, wsId)
      const state = await orchestrator.readState(ctx, { autoBootstrap: false, wsId })
      route.send(200, { config, state })
    } catch (error) {
      route.send(400, { error: String(error) })
    }
  })

  ctx.http.route('POST', '/api/agent-pond/ponds/:pondId/clear-hooked', async (route) => {
    try {
      const wsId = workspaceIdFromRoute(route)
      const pondId = route.params.pondId || ''
      if (!pondId) {
        route.send(400, { error: '缺少 pondId' })
        return
      }
      const res = await orchestrator.clearHookedFish(ctx, pondId, wsId)
      const state = await orchestrator.readState(ctx, { autoBootstrap: false, wsId })
      route.send(200, { ...res, state })
    } catch (error) {
      route.send(400, { error: String(error) })
    }
  })

  ctx.http.route('POST', '/api/agent-pond/ponds/:pondId/stop-fishing', async (route) => {
    try {
      const wsId = workspaceIdFromRoute(route)
      const pondId = route.params.pondId || ''
      if (!pondId) {
        route.send(400, { error: '缺少 pondId' })
        return
      }
      const body: { anglerId?: string } =
        (await route.json<{ anglerId?: string }>().catch(() => ({}))) ?? {}
      const res = await orchestrator.stopFishing(ctx, pondId, wsId, body.anglerId)
      const state = await orchestrator.readState(ctx, { autoBootstrap: false, wsId })
      route.send(200, { ...res, state })
    } catch (error) {
      route.send(400, { error: String(error) })
    }
  })

  ctx.http.route('POST', '/api/agent-pond/ponds/:pondId/anglers', async (route) => {
    try {
      const wsId = workspaceIdFromRoute(route)
      const pondId = route.params.pondId || ''
      if (!pondId) {
        route.send(400, { error: '缺少 pondId' })
        return
      }
      const body = await route.json<ManageAnglerInput>()
      const res = await orchestrator.managePondAngler(ctx, pondId, body, wsId)
      const state = await orchestrator.readState(ctx, { autoBootstrap: false, wsId })
      route.send(200, { ...res, state })
    } catch (error) {
      route.send(400, { error: String(error) })
    }
  })

  ctx.http.route('POST', '/api/agent-pond/ponds/:pondId/decorations', async (route) => {
    try {
      const wsId = workspaceIdFromRoute(route)
      const pondId = route.params.pondId || ''
      if (!pondId) {
        route.send(400, { error: '缺少 pondId' })
        return
      }
      const body = await route.json<UpdateDecorationInput>()
      const res = await orchestrator.updatePondDecoration(ctx, pondId, body, wsId)
      const state = await orchestrator.readState(ctx, { autoBootstrap: false, wsId })
      route.send(200, { ...res, state })
    } catch (error) {
      route.send(400, { error: String(error) })
    }
  })

  ctx.http.route('POST', '/api/agent-pond/baits', async (route) => {
    try {
      const wsId = workspaceIdFromRoute(route)
      const body = await route.json<{
        pondId?: string
        name?: string
        kind?: 'instruction' | 'seed_idea' | 'fish_ref'
        prompt?: string
        equipNow?: boolean
      }>()
      if (!body.pondId || !body.prompt?.trim()) {
        route.send(400, { error: '缺少 pondId 或鱼饵内容 prompt' })
        return
      }
      const res = await orchestrator.addBait(
        ctx,
        {
          pondId: body.pondId,
          name: body.name || '新鱼饵',
          kind: body.kind,
          prompt: body.prompt,
          equipNow: body.equipNow,
        },
        wsId,
      )
      const state = await orchestrator.readState(ctx, { autoBootstrap: false, wsId })
      route.send(200, { ...res, state })
    } catch (error) {
      route.send(400, { error: String(error) })
    }
  })

  ctx.http.route('POST', '/api/agent-pond/cast', async (route) => {
    try {
      const wsId = workspaceIdFromRoute(route)
      const body = await route.json<CastLineInput>()
      if (!body.pondId) {
        route.send(400, { error: '缺少 pondId' })
        return
      }
      const result = await orchestrator.castLine(ctx, { ...body, manual: body.manual !== false }, wsId)
      const state = await orchestrator.readState(ctx, { autoBootstrap: false, wsId })
      route.send(200, { ...result, state })
    } catch (error) {
      route.send(400, { error: String(error) })
    }
  })

  ctx.http.route('POST', '/api/agent-pond/catch', async (route) => {
    try {
      const wsId = workspaceIdFromRoute(route)
      const body = await route.json<CatchFishInput>()
      const result = await orchestrator.catchFish(ctx, body, wsId)
      const state = await orchestrator.readState(ctx, { autoBootstrap: false, wsId })
      route.send(result.ok ? 200 : 400, { ...result, state })
    } catch (error) {
      route.send(400, { error: String(error) })
    }
  })

  ctx.http.route('POST', '/api/agent-pond/fish/action', async (route) => {
    try {
      const wsId = workspaceIdFromRoute(route)
      const body = await route.json<FishActionInput>()
      if (!body.fishPath || !body.action) {
        route.send(400, { error: '缺少 fishPath 或 action' })
        return
      }
      const result = await orchestrator.actOnFish(ctx, body, wsId)
      const state = await orchestrator.readState(ctx, { autoBootstrap: false, wsId })
      route.send(200, { ...result, state })
    } catch (error) {
      route.send(400, { error: String(error) })
    }
  })

  ctx.http.route('POST', '/api/agent-pond/fish/batch-action', async (route) => {
    try {
      const wsId = workspaceIdFromRoute(route)
      const body = await route.json<{
        fishPaths?: string[]
        action?: 'keep' | 'release'
        reasonTag?: string
        note?: string
      }>()
      if (!Array.isArray(body.fishPaths) || body.fishPaths.length === 0 || (body.action !== 'keep' && body.action !== 'release')) {
        route.send(400, { error: '缺少有效的 fishPaths 或 action（仅支持 keep / release）' })
        return
      }
      const result = await orchestrator.batchActOnFish(
        ctx,
        {
          fishPaths: body.fishPaths,
          action: body.action,
          reasonTag: body.reasonTag,
          note: body.note,
        },
        wsId,
      )
      const state = await orchestrator.readState(ctx, { autoBootstrap: false, wsId })
      route.send(200, { ...result, state })
    } catch (error) {
      route.send(400, { error: String(error) })
    }
  })

  ctx.http.route('POST', '/api/agent-pond/preset', async (route) => {
    try {
      const wsId = workspaceIdFromRoute(route)
      const result = await orchestrator.applyStarterPreset(ctx, wsId)
      const state = await orchestrator.readState(ctx, { autoBootstrap: false, wsId })
      route.send(200, { ...result, state })
    } catch (error) {
      route.send(500, { error: String(error) })
    }
  })

  // 注册给 BIU Agent 使用的原生工具：钓手可直接把钓上的需求/方案/任务写入对应池塘，自动过判重、增重与浮标上限
  const KNOWN_CATCH_FISH_ARG_KEYS = new Set([
    'pondId',
    'title',
    'summary',
    'species',
    'rarity',
    'sourceTitle',
    'sourceUrl',
    'excerpt',
    'payload',
    'anglerId',
    'anglerName',
    'agentId',
    'parentFishPath',
    'targetFishPath',
    'userHint',
    'bypassCap',
  ])

  ctx.tools?.register?.({
    name: 'pond_catch_fish',
    description:
      '将钓手 Agent 发现的需求/方案/任务作为一条“鱼获”落入灵池垂钓（自动写入原生 /pages 并贴 #鱼获 超标签，内置浮标上限背压、已放生杂鱼拦截、重复鱼合体增重以及 targetFishPath 深挖原地升级）。',
    parameters: {
      type: 'object',
      additionalProperties: true,
      properties: {
        pondId: { type: 'string', description: '目标池塘 ID，例如 pond-req / pond-sol / pond-task（省略时自动按 anglerId / agentId / 活跃抛竿锁推断）' },
        title: { type: 'string', description: '一句话清晰标题' },
        summary: { type: 'string', description: '高信息密度核心摘要' },
        species: { type: 'string', description: '鱼种标签，如 痛点鱼 / 机会鱼 / 架构鱼' },
        rarity: { type: 'string', enum: ['common', 'rare', 'epic', 'legendary'], description: '初始稀有度评估' },
        sourceTitle: { type: 'string', description: '来源名称，如 GitHub Issue #123 或 社区讨论' },
        sourceUrl: { type: 'string', description: '可选来源链接' },
        excerpt: { type: 'string', description: '关键原文引用或推理依据（建议 <= 250 字）' },
        payload: { type: 'object', description: '符合池塘 schemaFields 的结构化键值对' },
        anglerId: { type: 'string', description: '上报本条鱼获的驻岛钓手槽位 ID（用于绑定归属钓手与浮漂）' },
        anglerName: { type: 'string', description: '可选：钓手名称' },
        agentId: { type: 'string', description: '可选：上报本条鱼获的 /agents 会话 ID' },
        parentFishPath: { type: 'string', description: '若由上游池塘鱼获派生，填写上游鱼页路径如 /pages/p-1' },
        targetFishPath: { type: 'string', description: '深挖模式必填：指向待原地升级的原鱼路径' },
        userHint: { type: 'string', description: '深挖模式可选：本次追问方向摘要' },
      },
      required: ['title', 'summary'],
    },
    execute: async (args) => {
      const pondId = String(args.pondId ?? '').trim()
      const title = String(args.title ?? '').trim()
      const summary = String(args.summary ?? '').trim()
      if (!title) return { ok: false, error: 'title is required' }

      // 容错归一化：把模型不小心平铺在顶层的结构化 schema 字段（如 targetUser / painPoint / workaround）自动折叠进 payload
      const payload: Record<string, string> = {}
      for (const [k, v] of Object.entries(args)) {
        if (KNOWN_CATCH_FISH_ARG_KEYS.has(k)) continue
        if (typeof v === 'string' || typeof v === 'number' || typeof v === 'boolean') {
          payload[k] = String(v)
        }
      }
      const rawPayload =
        args.payload && typeof args.payload === 'object' && !Array.isArray(args.payload)
          ? (args.payload as Record<string, unknown>)
          : {}
      for (const [k, v] of Object.entries(rawPayload)) {
        if (v !== undefined && v !== null) payload[k] = String(v)
      }
      return orchestrator.catchFish(ctx, {
        pondId: pondId || undefined,
        title,
        summary,
        species: typeof args.species === 'string' ? args.species : undefined,
        rarity:
          args.rarity === 'common' || args.rarity === 'rare' || args.rarity === 'epic' || args.rarity === 'legendary'
            ? args.rarity
            : undefined,
        sourceTitle: typeof args.sourceTitle === 'string' ? args.sourceTitle : undefined,
        sourceUrl: typeof args.sourceUrl === 'string' ? args.sourceUrl : undefined,
        excerpt: typeof args.excerpt === 'string' ? args.excerpt : undefined,
        payload,
        anglerId: typeof args.anglerId === 'string' ? args.anglerId : undefined,
        anglerName: typeof args.anglerName === 'string' ? args.anglerName : undefined,
        agentId: typeof args.agentId === 'string' ? args.agentId : undefined,
        parentFishPath: typeof args.parentFishPath === 'string' ? args.parentFishPath : undefined,
        targetFishPath: typeof args.targetFishPath === 'string' ? args.targetFishPath : undefined,
        userHint: typeof args.userHint === 'string' ? args.userHint : undefined,
      })
    },
  })

  const offDbChange = ctx.on?.('database/change', (changedPath: unknown) => {
    const pathStr = typeof changedPath === 'string' ? changedPath : undefined
    void Promise.resolve()
      .then(() => orchestrator.onDatabaseChange(ctx, pathStr))
      .catch(() => undefined)
  })

  ctx.effect?.(() => {
    const timer = setInterval(() => {
      void orchestrator.tickAutoCast(ctx).catch(() => undefined)
    }, AUTO_CAST_TICK_MS)
    timer.unref?.()
    return () => {
      clearInterval(timer)
      offDbChange?.()
      orchestrator.dispose()
    }
  }, 'agent-pond.cleanup')
}
