/** 乐高研发星球：前后端共享的类型定义、默认空间标签模板与默认配置。 */

export type AutomationMode = 'manual' | 'semi-auto' | 'auto'

export type FarmerRole = 'scout' | 'fixer' | 'verifier' | 'harvester'

export type FarmItemKind = 'bug' | 'issue' | 'perf'

export type TagFieldSpec = {
  key: string
  label?: string
  type: 'string' | 'number' | 'boolean' | 'select' | 'multi-select' | 'datetime' | 'url'
  enum?: string[]
  example?: unknown
}

export type BuiltinTagTemplate = {
  slot: FarmItemKind
  defaultTitle: string
  preferredId: string
  description: string
  fields: TagFieldSpec[]
}

export const DEFAULT_BUG_STATES = {
  todo: '待排查',
  fixing: '修复中',
  verifying: '待验收',
  done: '已消灭',
} as const

export const DEFAULT_ISSUE_STATES = {
  seed: '种子',
  growing: '生长中',
  verifying: '待验收',
  ripe: '已成熟',
} as const

export const BUILTIN_TAG_TEMPLATES: BuiltinTagTemplate[] = [
  {
    slot: 'bug',
    defaultTitle: 'BUG',
    preferredId: 'bug',
    description: '乐高研发星球空间共享标签：记录真实 Bug / 异常，映射为田地里的虫子。',
    fields: [
      { key: '状态', type: 'select', enum: ['待排查', '修复中', '待验收', '已消灭'], example: '待排查' },
      { key: '严重度', type: 'select', enum: ['P0', 'P1', 'P2'], example: 'P1' },
      { key: '来源', type: 'select', enum: ['巡检', '性能测试', '单测', '人工'], example: '巡检' },
      { key: '负责农夫', type: 'string' },
      { key: '关联会话', type: 'string' },
      { key: '重试次数', type: 'number', example: 0 },
      { key: '失败摘要', type: 'string' },
    ],
  },
  {
    slot: 'issue',
    defaultTitle: 'Issue',
    preferredId: 'issue',
    description: '乐高研发星球空间共享标签：记录需求与任务，映射为田地里生长的作物。',
    fields: [
      { key: '状态', type: 'select', enum: ['种子', '生长中', '待验收', '已成熟'], example: '种子' },
      { key: '优先级', type: 'select', enum: ['高', '中', '低'], example: '中' },
      { key: '负责农夫', type: 'string' },
      { key: '关联会话', type: 'string' },
      { key: '进度', type: 'number', example: 0 },
    ],
  },
  {
    slot: 'perf',
    defaultTitle: '性能测试',
    preferredId: 'xing-neng-ce-shi',
    description: '乐高研发星球空间共享标签：记录性能基准或质检命令，映射为水井浇水验收基准。',
    fields: [
      { key: '指标名', type: 'string', example: '耗时(ms)' },
      { key: '命令或目标', type: 'string', example: 'npm run build' },
      { key: '基线值', type: 'number', example: 10000 },
      { key: '最新值', type: 'number', example: 0 },
      { key: '阈值', type: 'number', example: 15000 },
      { key: '是否达标', type: 'boolean', example: true },
      { key: '上次运行', type: 'datetime' },
    ],
  },
]

export type TagMappingConfig = {
  bugTagId: string
  issueTagId: string
  perfTagId: string
  bugStates: {
    todo: string
    fixing: string
    verifying: string
    done: string
  }
  issueStates: {
    seed: string
    growing: string
    verifying: string
    ripe: string
  }
}

export type FarmerBinding = {
  role: FarmerRole
  agentId: string
  enabled: boolean
  prompt: string
}

export type SafetyGuardConfig = {
  maxRetries: number
  recordCooldownSec: number
  scoutIntervalMin: number
  maxConcurrent: number
}

export type FarmProjectBinding = {
  name: string
  cwd: string
  defaultCollection: string
}

export type FarmConfig = {
  v: 2
  mode: AutomationMode
  project: FarmProjectBinding
  tags: TagMappingConfig
  farmers: Record<FarmerRole, FarmerBinding>
  safety: SafetyGuardConfig
  toolPlugins: string[]
}

export const FARMER_ROLE_META: Record<
  FarmerRole,
  { label: string; emoji: string; blurb: string; defaultPrompt: string }
> = {
  scout: {
    label: '巡检造虫',
    emoji: '🔭',
    blurb: '定时或手动扫描代码、日志、性能基准或页面待办，发现问题自动贴 #BUG / #Issue。',
    defaultPrompt: [
      '你是乐高研发星球的「巡检造虫」农夫。',
      '目标绑定项目：{{projectName}}（目录：{{projectPath}}）。',
      '请检查该绑定项目或当前工作区（代码、近期改动、未完成页面或性能测试结果），如果发现真实 Bug、性能退化或待跟进问题：',
      '1. 使用 db_create 在 {{defaultCollection}} 创建记录（或 db_update 更新已有记录），并给它贴上标签 {{bugTagId}}（状态={{bugTodo}}，严重度=P0/P1/P2，来源=巡检，失败摘要写清复现线索）。',
      '2. 如发现新需求/待办，可贴上标签 {{issueTagId}}（状态={{issueSeed}}）。',
      '3. 若一切健康，简短回报巡检结论即可，不要编造假 Bug。',
    ].join('\n'),
  },
  fixer: {
    label: '除虫修复',
    emoji: '🪓',
    blurb: '认领 #BUG（虫子）与 #Issue（作物），定位问题、推进改动并提交待验收。',
    defaultPrompt: [
      '你是乐高研发星球的「除虫修复」农夫。',
      '目标绑定项目：{{projectName}}（目录：{{projectPath}}）。',
      '请处理目标记录：{{path}}（标题：{{title}}，标签：{{tagId}}，当前重试：{{retry}}）。',
      '补充上下文：{{summary}}',
      '执行要求：',
      '1. 先用 db_read / db_content 读取该记录详情与正文，定位根因并在绑定项目内完成修复或推进。',
      '2. 完成后使用 db_update 更新该记录的标签属性：把「状态」改为「{{nextStatus}}」，并在正文补充改动与验证证据。',
    ].join('\n'),
  },
  verifier: {
    label: '浇水验收',
    emoji: '💧',
    blurb: '对「待验收」的虫子/作物执行回归测试、性能压测或审查；通过则成熟，不通过则打回重试。',
    defaultPrompt: [
      '你是乐高研发星球的「浇水验收」农夫。',
      '目标绑定项目：{{projectName}}（目录：{{projectPath}}）。',
      '请验收目标记录：{{path}}（标题：{{title}}，标签：{{tagId}}，当前重试：{{retry}}）。',
      '执行要求：',
      '1. 用 db_read / db_content 查看修复证据，并在绑定项目内运行相关单测或性能检查（也可调用 farm_run_perf）。',
      '2. 若验收通过：用 db_update 把该记录标签的「状态」更新为「{{passStatus}}」。',
      '3. 若验收未通过：用 db_update 把「状态」改回「{{failStatus}}」，「重试次数」加 1，并在「失败摘要」写明失败原因。',
    ].join('\n'),
  },
  harvester: {
    label: '收获整理',
    emoji: '🌾',
    blurb: '对「已消灭 / 已成熟」的记录生成复盘摘要到 /pages 并整理基线。',
    defaultPrompt: [
      '你是乐高研发星球的「收获整理」农夫。',
      '目标绑定项目：{{projectName}}（目录：{{projectPath}}）。',
      '目标记录 {{path}}（标题：{{title}}）已经完成闭环。',
      '请读取该记录的最终结果，在 /pages 生成或追加一份简短的「农场收获复盘」，记录问题根因、修复要点与性能指标变化。',
    ].join('\n'),
  },
}

export const DEFAULT_TOOL_PLUGINS = [
  'page-browser',
  'page-excalidraw',
  'pages-dungeon',
]

export function createDefaultFarmConfig(): FarmConfig {
  return {
    v: 2,
    mode: 'semi-auto',
    project: {
      name: '',
      cwd: '',
      defaultCollection: '/pages',
    },
    tags: {
      bugTagId: 'bug',
      issueTagId: 'issue',
      perfTagId: 'xing-neng-ce-shi',
      bugStates: { ...DEFAULT_BUG_STATES },
      issueStates: { ...DEFAULT_ISSUE_STATES },
    },
    farmers: {
      scout: { role: 'scout', agentId: '', enabled: true, prompt: FARMER_ROLE_META.scout.defaultPrompt },
      fixer: { role: 'fixer', agentId: '', enabled: true, prompt: FARMER_ROLE_META.fixer.defaultPrompt },
      verifier: { role: 'verifier', agentId: '', enabled: true, prompt: FARMER_ROLE_META.verifier.defaultPrompt },
      harvester: { role: 'harvester', agentId: '', enabled: false, prompt: FARMER_ROLE_META.harvester.defaultPrompt },
    },
    safety: {
      maxRetries: 3,
      recordCooldownSec: 300,
      scoutIntervalMin: 30,
      maxConcurrent: 2,
    },
    toolPlugins: [...DEFAULT_TOOL_PLUGINS],
  }
}

export type FarmPerfTrend = 'up' | 'down' | 'flat'

export type FarmPerfSnapshot = {
  metric: string
  command: string
  baseline: number | null
  latest: number | null
  threshold: number | null
  passed: boolean | null
  lastRunAt: number | null
  history?: number[]
  trend?: FarmPerfTrend
}

export type FarmItem = {
  stampId: string
  collection: string
  recordId: string
  path: string
  table: string
  title: string
  kind: FarmItemKind
  tagId: string
  values: Record<string, unknown>
  status: string
  stage: 'todo' | 'active' | 'verifying' | 'done'
  progress: number
  severity?: string
  priority?: string
  source?: string
  assignee?: string
  sessionId?: string
  retries: number
  failureSummary?: string
  fused: boolean
  busy: boolean
  perf?: FarmPerfSnapshot
}

export type FarmActivityLog = {
  id: string
  at: number
  role?: FarmerRole
  action: string
  targetPath?: string
  targetTitle?: string
  sessionId?: string
  tone: 'info' | 'good' | 'warn' | 'bad'
  text: string
}

export type FarmAgentSummary = {
  id: string
  title: string
  emoji?: string
  busy: boolean
}

export type FarmPluginSummary = {
  id: string
  name: string
  running: boolean
  hasWeb: boolean
  headless: boolean
  tabId?: string
}

export type FarmCollectionOption = {
  path: string
  label: string
}

export type FarmTagOption = {
  id: string
  title: string
  stampCount: number
}

export type FarmActiveTask = {
  path: string
  role: FarmerRole
  agentId: string
  startedAt: number
  toolName?: string
  stepSummary?: string
  elapsedSec?: number
}

export type FarmPlanetProgress = {
  level: number
  xp: number
  nextLevelXp: number
  resolvedTotal: number
  milestoneCount: number
}

export type FarmStatePayload = {
  config: FarmConfig
  tagsReady: boolean
  availableTags: FarmTagOption[]
  bugs: FarmItem[]
  issues: FarmItem[]
  perfs: FarmItem[]
  agents: FarmAgentSummary[]
  plugins: FarmPluginSummary[]
  collections: FarmCollectionOption[]
  logs: FarmActivityLog[]
  runtime: {
    activeLocks: string[]
    activeTasks?: FarmActiveTask[]
    mode: AutomationMode
    nextScoutAt: number | null
    fusedCount: number
    planet?: FarmPlanetProgress
  }
}

export type FarmDispatchAction =
  | 'scout'
  | 'fix'
  | 'verify'
  | 'harvest'
  | 'reset-fuse'
  | 'run-perf'
  | 'spawn-agent'
  | 'batch-fix'

export type FarmDispatchRequest = {
  action: FarmDispatchAction
  targetPath?: string
  targetPaths?: string[]
  kind?: FarmItemKind
  role?: FarmerRole
  agentId?: string
  note?: string
  spawnBugOnFail?: boolean
}

export type FarmBatchDispatchItemResult = {
  path: string
  ok: boolean
  message: string
  sessionId?: string
}

export type FarmDispatchResponse = {
  ok: boolean
  message: string
  sessionId?: string
  spawnedBugPath?: string
  detail?: unknown
  results?: FarmBatchDispatchItemResult[]
  dispatchedCount?: number
  skippedCount?: number
}
