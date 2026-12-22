import {
  recordBuiltinValues,
  type CollectionListQuery,
  type CollectionSpec,
  type DbRecord,
} from '@biu/type-file-system'
import {
  isBuiltinTemplateId,
  type AgentTemplate,
  type AgentTemplatesStore,
} from './agent-templates-store.ts'

export const AGENT_TEMPLATES_COLLECTION_PATH = '/agent-templates'

export interface AgentTemplatesCollectionHooks {
  onMutate?: () => void
}

export function agentTemplateToRecord(tpl: AgentTemplate): DbRecord {
  return {
    id: tpl.id,
    title: tpl.title,
    emoji: tpl.emoji,
    description: tpl.description,
    builtin: tpl.builtin,
    baseMode: tpl.baseMode,
    tools: [...tpl.tools],
    extraTools: [...tpl.extraTools],
    skills: [...tpl.skills],
    runtime: tpl.runtime,
    provider: tpl.provider,
    model: tpl.model,
    acpCommand: tpl.acpCommand,
    acpModel: tpl.acpModel,
    acpConfigOptions: tpl.acpConfigOptions,
    systemPrompt: tpl.systemPrompt,
    ...recordBuiltinValues({
      createdAt: tpl.createdAt,
      updatedAt: tpl.updatedAt,
      emoji: tpl.emoji,
    }),
  }
}

function forbiddenBuiltinError(id: string, op: 'modify' | 'delete'): Error & { status: number } {
  const err = new Error(
    op === 'modify'
      ? `built-in template "${id}" is read-only and cannot be modified`
      : `built-in template "${id}" is read-only and cannot be deleted`,
  ) as Error & { status: number }
  err.status = 403
  return err
}

export function agentTemplatesCollection(
  store: AgentTemplatesStore,
  hooks?: AgentTemplatesCollectionHooks,
): CollectionSpec {
  return {
    id: 'agent-templates',
    path: AGENT_TEMPLATES_COLLECTION_PATH,
    label: '代理模板',
    view: {
      moduleId: 'agent-templates',
      route: '/agent-templates',
      title: '代理模板',
      inspector: true,
      sidebar: false,
      icon: 'sparkles',
      blurb:
        '代理模板集合 /agent-templates：包含只读内置模式（minimal / file / standard / plan）与自定义代理模板。' +
        '正文（systemPrompt）为系统提示词，支持 biu content /agent-templates/<id> 读写，也支持 db_create 传 systemPrompt / content / notes。' +
        '内置模板不可删改，可使用 duplicate 动作一键复制为自定义模板。',
      order: 52,
    },
    records: { create: true, update: true, delete: true, allocateId: false },
    schema: {
      builtins: ['appearance', 'audit'],
      contentField: 'systemPrompt',
      contentBackend: 'file',
      columns: ['title', 'baseMode', 'builtin', 'description', 'skills', 'tools', 'runtime', 'model'],
      fields: {
        title: { type: 'string', label: '名称', writable: true },
        emoji: { type: 'string', label: '图标', writable: true },
        description: {
          type: 'string',
          label: '简介',
          writable: true,
          description: '一句话简介，用于模式菜单 hover 提示与列表展示。',
        },
        builtin: {
          type: 'boolean',
          label: '内置',
          writable: false,
          description: '只读内置模板为 true，自定义模板为 false。',
        },
        baseMode: {
          type: 'select',
          label: '底座模式',
          enum: ['standard', 'file', 'minimal', 'plan'],
          writable: true,
          description: '底座工具策略：决定默认工具池与调用期硬边界（plan 强只读、file 强仅 DB 且禁终端）。',
        },
        tools: {
          type: 'multi-select',
          label: '工具白名单',
          writable: true,
          description: '显式工具白名单。空数组表示遵循 baseMode 默认规则；非空时只开放白名单与追加工具。',
        },
        extraTools: {
          type: 'multi-select',
          label: '追加工具',
          writable: true,
          description: '追加工具列表（兼容极简模式常驻额外工具语义）。',
        },
        skills: {
          type: 'multi-select',
          label: '绑定技能',
          writable: true,
          description: '绑定技能 ID 列表（引用 /skills/<id>），引用此模板的代理会自动载入这些技能摘要。',
        },
        runtime: {
          type: 'select',
          label: '执行引擎',
          enum: ['', 'native', 'acp'],
          writable: true,
          description: '可选默认执行引擎；留空表示不覆盖会话或全局默认。',
        },
        provider: {
          type: 'select',
          label: '服务商',
          enum: ['', 'deepseek', 'openai', 'anthropic'],
          writable: true,
          description: '可选默认原生服务商。',
        },
        model: { type: 'string', label: '模型', writable: true },
        acpCommand: { type: 'string', label: 'ACP 命令', writable: true },
        acpModel: { type: 'string', label: 'ACP 子模型', writable: true },
        acpConfigOptions: {
          type: 'string',
          label: 'ACP 配置项',
          writable: true,
          description: '可选默认 ACP 动态配置项（JSON 对象字符串）。',
        },
        systemPrompt: {
          type: 'file',
          label: '系统提示词',
          writable: true,
          description: '模板的系统提示词正文（Markdown）。',
        },
      },
    },
    list: async (query?: CollectionListQuery) => {
      let rows = (await store.listAsync()).map(agentTemplateToRecord)
      if (query?.ids?.length) {
        const want = new Set(query.ids)
        rows = rows.filter((row) => want.has(row.id))
      }
      if (query?.filter?.baseMode && typeof query.filter.baseMode === 'string') {
        rows = rows.filter((row) => row.baseMode === query.filter!.baseMode)
      }
      if (typeof query?.filter?.builtin === 'boolean') {
        rows = rows.filter((row) => row.builtin === query.filter!.builtin)
      }
      const q = query?.q?.trim().toLowerCase() ?? ''
      if (q) {
        rows = rows.filter((row) =>
          `${row.id} ${row.title} ${row.baseMode} ${row.description ?? ''}`.toLowerCase().includes(q),
        )
      }
      return rows
    },
    get: async (id) => {
      const tpl = await store.getAsync(id)
      return tpl ? agentTemplateToRecord(tpl) : null
    },
    create: async (rows) => {
      const out: DbRecord[] = []
      for (const rawFields of rows) {
        const fields = rawFields ?? {}
        const title = String(fields.title ?? fields.name ?? '').trim() || '自定义模板'
        const rawPrompt = fields.systemPrompt ?? fields.content ?? fields.notes
        const created = await store.createAsync({
          ...(typeof fields.id === 'string' && fields.id.trim() ? { id: fields.id.trim() } : {}),
          title,
          ...(typeof fields.emoji === 'string' ? { emoji: fields.emoji } : {}),
          ...(typeof fields.description === 'string' ? { description: fields.description } : {}),
          ...(fields.baseMode !== undefined ? { baseMode: String(fields.baseMode) } : {}),
          ...(fields.tools !== undefined ? { tools: fields.tools as string[] | string } : {}),
          ...(fields.extraTools !== undefined ? { extraTools: fields.extraTools as string[] | string } : {}),
          ...(fields.skills !== undefined ? { skills: fields.skills as string[] | string } : {}),
          ...(fields.runtime !== undefined ? { runtime: String(fields.runtime) } : {}),
          ...(fields.provider !== undefined ? { provider: String(fields.provider) } : {}),
          ...(typeof fields.model === 'string' ? { model: fields.model } : {}),
          ...(typeof fields.acpCommand === 'string' ? { acpCommand: fields.acpCommand } : {}),
          ...(typeof fields.acpModel === 'string' ? { acpModel: fields.acpModel } : {}),
          ...(fields.acpConfigOptions !== undefined
            ? { acpConfigOptions: fields.acpConfigOptions as string | Record<string, unknown> }
            : {}),
          ...(typeof rawPrompt === 'string' ? { systemPrompt: rawPrompt } : {}),
        })
        out.push(agentTemplateToRecord(created))
      }
      hooks?.onMutate?.()
      return out
    },
    update: async (id, patch) => {
      if (isBuiltinTemplateId(id)) {
        throw forbiddenBuiltinError(id, 'modify')
      }
      const rawPrompt =
        patch.systemPrompt !== undefined
          ? patch.systemPrompt
          : patch.content !== undefined
            ? patch.content
            : patch.notes
      const updated = await store.updateAsync(id, {
        ...(patch.title !== undefined ? { title: String(patch.title ?? '') } : {}),
        ...(patch.emoji !== undefined ? { emoji: patch.emoji === null ? null : String(patch.emoji) } : {}),
        ...(patch.description !== undefined
          ? { description: patch.description === null ? null : String(patch.description) }
          : {}),
        ...(patch.baseMode !== undefined ? { baseMode: String(patch.baseMode) } : {}),
        ...(patch.tools !== undefined
          ? { tools: patch.tools === null ? null : (patch.tools as string[] | string) }
          : {}),
        ...(patch.extraTools !== undefined
          ? { extraTools: patch.extraTools === null ? null : (patch.extraTools as string[] | string) }
          : {}),
        ...(patch.skills !== undefined
          ? { skills: patch.skills === null ? null : (patch.skills as string[] | string) }
          : {}),
        ...(patch.runtime !== undefined
          ? { runtime: patch.runtime === null ? null : String(patch.runtime) }
          : {}),
        ...(patch.provider !== undefined
          ? { provider: patch.provider === null ? null : String(patch.provider) }
          : {}),
        ...(patch.model !== undefined ? { model: patch.model === null ? null : String(patch.model) } : {}),
        ...(patch.acpCommand !== undefined
          ? { acpCommand: patch.acpCommand === null ? null : String(patch.acpCommand) }
          : {}),
        ...(patch.acpModel !== undefined
          ? { acpModel: patch.acpModel === null ? null : String(patch.acpModel) }
          : {}),
        ...(patch.acpConfigOptions !== undefined
          ? {
              acpConfigOptions:
                patch.acpConfigOptions === null
                  ? null
                  : (patch.acpConfigOptions as string | Record<string, unknown>),
            }
          : {}),
        ...(rawPrompt !== undefined
          ? { systemPrompt: rawPrompt === null ? null : String(rawPrompt) }
          : {}),
      })
      hooks?.onMutate?.()
      return agentTemplateToRecord(updated)
    },
    remove: async (query) => {
      const ids = (query.ids ?? []).map(String).filter(Boolean)
      for (const id of ids) {
        if (isBuiltinTemplateId(id)) {
          throw forbiddenBuiltinError(id, 'delete')
        }
      }
      for (const id of ids) {
        await store.removeAsync(id)
      }
      if (ids.length) hooks?.onMutate?.()
      return ids
    },
    actions: [
      {
        id: 'duplicate',
        label: '复制为自定义模板',
        for: 'both',
        placement: ['row', 'detail'],
        requiredAction: 'resource:read',
        description: '一键复制任意模板（含内置只读模板）为新的自定义模板，返回新模板 id 与 path。',
        parameters: {
          title: { type: 'string', description: '可选：新模板标题，默认在原名称后追加「副本」。' },
        },
        run: async (id, _record, args) => {
          const title = typeof args?.title === 'string' && args.title.trim() ? args.title.trim() : undefined
          const copy = await store.duplicateAsync(id, { title })
          hooks?.onMutate?.()
          return {
            ok: true,
            id: copy.id,
            path: `${AGENT_TEMPLATES_COLLECTION_PATH}/${copy.id}`,
            title: copy.title,
          }
        },
      },
      {
        id: 'delete',
        label: '删除',
        for: 'both',
        placement: ['row', 'detail'],
        when: { builtin: false },
        tone: 'danger',
        requiredAction: 'resource:delete',
        description: '删除自定义模板（内置模板不可删除）。',
      },
    ],
  }
}
