import {
  BUILTIN_AGENT_VIEW_TEMPLATE_IDS,
  isBuiltinAgentViewTemplateId,
  parseViewTemplateAcpConfigOptions,
  type BuiltinAgentViewTemplateId,
  type ViewRecordTemplate,
  type ViewTemplateBaseMode,
  type ViewTemplateProvider,
  type ViewTemplateRuntime,
} from '@biu/type-file-system/record-templates'

export const BUILTIN_AGENT_TEMPLATE_IDS = BUILTIN_AGENT_VIEW_TEMPLATE_IDS
export type BuiltinAgentTemplateId = BuiltinAgentViewTemplateId

export type AgentTemplateRuntime = ViewTemplateRuntime
export type AgentTemplateProvider = ViewTemplateProvider
export type AgentTemplateBaseMode = ViewTemplateBaseMode

export const BUILTIN_AGENT_TEMPLATE_AUTHOR_ZH = 'BIU官方'
export const BUILTIN_AGENT_TEMPLATE_AUTHOR_EN = 'BIU Official'

/** Keep aligned with MINIMAL_TOOL_NAMES in @biu/host-tools without pulling host code into web bundles. */
export const BUILTIN_MINIMAL_TOOL_NAMES = ['bash', 'str_replace_editor'] as const

/** Keep aligned with FILE_TOOL_NAMES in @biu/host-tools without pulling host code into web bundles. */
export const BUILTIN_FILE_TOOL_NAMES = [
  'db_list',
  'db_read',
  'db_update',
  'db_create',
  'db_delete',
  'db_restore',
  'db_stat',
  'db_action',
  'db_content',
  'db_file',
  'db_media',
  'notify',
  'workbench_get',
  'workbench_open',
] as const

export interface AgentTemplate {
  id: string
  workspaceId?: string
  /** Owning view ID under `/agents` (e.g. `all`), absent for globally read-only built-ins. */
  viewId?: string
  /** Owning view display name, used for UI context. */
  viewName?: string
  /** Display author badge (e.g. `BIU官方` for built-in read-only templates). */
  author?: string
  title: string
  emoji: string
  description: string
  builtin: boolean
  baseMode: AgentTemplateBaseMode
  tools: string[]
  extraTools: string[]
  skills: string[]
  runtime: AgentTemplateRuntime
  provider: AgentTemplateProvider
  model: string
  acpCommand: string
  acpModel: string
  acpConfigOptions: string
  systemPrompt: string
  createdAt: number
  updatedAt: number
}

export function isBuiltinTemplateId(id: unknown): id is BuiltinAgentTemplateId {
  return isBuiltinAgentViewTemplateId(id)
}

export function parseTemplateAcpConfigOptions(raw: unknown): Record<string, string> | undefined {
  return parseViewTemplateAcpConfigOptions(raw)
}

const BUILTIN_TEMPLATE_DEFS: ReadonlyArray<{
  id: BuiltinAgentTemplateId
  titleZh: string
  titleEn: string
  emoji: string
  descriptionZh: string
  descriptionEn: string
  baseMode: AgentTemplateBaseMode
  tools: readonly string[]
}> = [
  {
    id: 'minimal',
    titleZh: '极简',
    titleEn: 'Minimal',
    emoji: '⚡',
    descriptionZh: '只开放 bash 和文件编辑。上下文更省，适合改一小段、少打扰。',
    descriptionEn: 'Only exposes bash and file editing for minimal context overhead.',
    baseMode: 'minimal',
    tools: BUILTIN_MINIMAL_TOOL_NAMES,
  },
  {
    id: 'file',
    titleZh: '数据',
    titleEn: 'Data',
    emoji: '🗃️',
    descriptionZh: '只开放 BIU 数据表的 db 工具，用来查表、改记录。',
    descriptionEn: 'Only exposes BIU database tools for querying and editing records.',
    baseMode: 'file',
    tools: BUILTIN_FILE_TOOL_NAMES,
  },
  {
    id: 'standard',
    titleZh: '标准',
    titleEn: 'Standard',
    emoji: '✨',
    descriptionZh: '内置 Agent 工具和已安装商店插件全开。',
    descriptionEn: 'Enables all built-in agent tools and installed store plugins.',
    baseMode: 'standard',
    tools: [],
  },
  {
    id: 'plan',
    titleZh: '计划',
    titleEn: 'Plan',
    emoji: '🧭',
    descriptionZh: '只读规划模式，禁止写入。',
    descriptionEn: 'Read-only planning mode; all write operations are blocked.',
    baseMode: 'plan',
    tools: [],
  },
]

const BUILTIN_ORDER = new Map<string, number>(BUILTIN_AGENT_TEMPLATE_IDS.map((id, idx) => [id, idx]))

export function buildBuiltinAgentTemplate(
  id: BuiltinAgentTemplateId,
  locale?: string | null,
): AgentTemplate {
  const def = BUILTIN_TEMPLATE_DEFS.find((item) => item.id === id) ?? BUILTIN_TEMPLATE_DEFS[2]!
  const isEn = locale === 'en-US'
  return {
    id: def.id,
    author: isEn ? BUILTIN_AGENT_TEMPLATE_AUTHOR_EN : BUILTIN_AGENT_TEMPLATE_AUTHOR_ZH,
    title: isEn ? def.titleEn : def.titleZh,
    emoji: def.emoji,
    description: isEn ? def.descriptionEn : def.descriptionZh,
    builtin: true,
    baseMode: def.baseMode,
    tools: [...def.tools],
    extraTools: [],
    skills: [],
    runtime: '',
    provider: '',
    model: '',
    acpCommand: '',
    acpModel: '',
    acpConfigOptions: '',
    systemPrompt: '',
    createdAt: 0,
    updatedAt: 0,
  }
}

export function listBuiltinAgentTemplates(locale?: string | null): AgentTemplate[] {
  return BUILTIN_AGENT_TEMPLATE_IDS.map((id) => buildBuiltinAgentTemplate(id, locale))
}

export function sortAgentTemplates(items: AgentTemplate[]): AgentTemplate[] {
  return items.sort((a, b) => {
    const orderA = BUILTIN_ORDER.get(a.id)
    const orderB = BUILTIN_ORDER.get(b.id)
    if (orderA !== undefined && orderB !== undefined) return orderA - orderB
    if (orderA !== undefined) return -1
    if (orderB !== undefined) return 1
    if (a.updatedAt !== b.updatedAt) return b.updatedAt - a.updatedAt
    return a.id.localeCompare(b.id)
  })
}

export function viewTemplateToAgentTemplate(
  vt: ViewRecordTemplate,
  meta?: { viewId?: string; viewName?: string; workspaceId?: string },
): AgentTemplate {
  const agent = vt.agent
  const createdAt = typeof vt.createdAt === 'number' && vt.createdAt > 0 ? vt.createdAt : 0
  const updatedAt = typeof vt.updatedAt === 'number' && vt.updatedAt > 0 ? vt.updatedAt : createdAt
  return {
    id: vt.id,
    ...(meta?.workspaceId ? { workspaceId: meta.workspaceId } : {}),
    ...(meta?.viewId ? { viewId: meta.viewId } : {}),
    ...(meta?.viewName ? { viewName: meta.viewName } : {}),
    title: vt.title,
    emoji: vt.emoji ?? '',
    description: vt.description ?? '',
    builtin: false,
    baseMode: agent?.baseMode ?? 'standard',
    tools: [...(agent?.tools ?? [])],
    extraTools: [...(agent?.extraTools ?? [])],
    skills: [...(agent?.skills ?? [])],
    runtime: agent?.runtime ?? '',
    provider: agent?.provider ?? '',
    model: agent?.model ?? '',
    acpCommand: agent?.acpCommand ?? '',
    acpModel: agent?.acpModel ?? '',
    acpConfigOptions: agent?.acpConfigOptions ?? '',
    systemPrompt: vt.body ?? '',
    createdAt,
    updatedAt,
  }
}

export function agentTemplateToViewTemplate(tpl: AgentTemplate): ViewRecordTemplate {
  return {
    id: tpl.id,
    title: tpl.title,
    ...(tpl.emoji ? { emoji: tpl.emoji } : {}),
    ...(tpl.description ? { description: tpl.description } : {}),
    ...(tpl.systemPrompt ? { body: tpl.systemPrompt } : {}),
    agent: {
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
    },
    ...(tpl.createdAt > 0 ? { createdAt: tpl.createdAt } : {}),
    ...(tpl.updatedAt > 0 ? { updatedAt: tpl.updatedAt } : {}),
  }
}
