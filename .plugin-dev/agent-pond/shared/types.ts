/** 灵池垂钓（agent-pond）共享领域类型、池塘模板与超标签定义。 */

export type TagFieldSpec = {
  key: string
  type: 'string' | 'select' | 'number' | 'boolean' | 'url' | 'date'
  enum?: string[]
  required?: boolean
  example?: unknown
}

export type PondTemplateKey = 'requirement' | 'solution' | 'task' | 'custom'
export type PondStatus = 'active' | 'paused' | 'depleted'
export type SourceKind = 'web_search' | 'rss_feed' | 'github_repo' | 'doc_collection' | 'user_seed' | 'upstream_pond'
export type BaitKind = 'instruction' | 'seed_idea' | 'fish_ref'
export type FishState = 'hooked' | 'diving' | 'kept' | 'released' | 'archived'
export type FishRarity = 'common' | 'rare' | 'epic' | 'legendary'
export type AnglerState = 'idle' | 'casting' | 'paused_full' | 'paused_manual' | 'error'
export type FeedbackAction = 'keep' | 'release' | 'dig_deeper' | 'feed_to_pond' | 'export'

export const FISH_STATE_LABEL: Record<FishState, string> = {
  hooked: '咬钩待提',
  diving: '深潜挖掘中',
  kept: '已入篓',
  released: '已放生',
  archived: '已归档',
}

export const FISH_STATE_FROM_LABEL: Record<string, FishState> = {
  咬钩待提: 'hooked',
  hooked: 'hooked',
  深潜挖掘中: 'diving',
  diving: 'diving',
  已入篓: 'kept',
  kept: 'kept',
  已放生: 'released',
  released: 'released',
  已归档: 'archived',
  archived: 'archived',
}

export const RARITY_META: Record<FishRarity, { label: string; color: string; glow: string; rank: number }> = {
  common: { label: '普通', color: '#94a3b8', glow: 'rgba(148,163,184,0.35)', rank: 1 },
  rare: { label: '稀有', color: '#38bdf8', glow: 'rgba(56,189,248,0.45)', rank: 2 },
  epic: { label: '史诗', color: '#c084fc', glow: 'rgba(192,132,252,0.55)', rank: 3 },
  legendary: { label: '鱼王', color: '#fbbf24', glow: 'rgba(251,191,36,0.7)', rank: 4 },
}

export const RELEASE_REASON_TAGS = ['太宽泛', '已做过', '非目标用户', '缺证据', '优先级太低', '重复噪声'] as const

export const SOURCE_KIND_META: Record<SourceKind, { label: string; icon: string; placeholder: string }> = {
  web_search: { label: '外部检索', icon: '🌐', placeholder: '例：多 Agent 协作 痛点 site:reddit.com OR site:v2ex.com' },
  github_repo: { label: 'GitHub 仓库', icon: '🐙', placeholder: '例：owner/repo (Issues / Discussions)' },
  rss_feed: { label: '资讯 / RSS', icon: '📡', placeholder: '例：https://example.com/feed.xml' },
  doc_collection: { label: '工作区文档', icon: '📚', placeholder: '例：/pages 或关键词过滤' },
  user_seed: { label: '用户灵感种子', icon: '🌱', placeholder: '例：把人工审查变成挂机钓鱼，每次只看 5 条高价值需求' },
  upstream_pond: { label: '上游池塘鱼获', icon: '🪣', placeholder: '关联上游池塘 ID，接收投喂过来的鱼饵' },
}

export type PondSourceConfig = {
  id: string
  kind: SourceKind
  name: string
  target: string
  enabled: boolean
  weight: number
}

export type PondAntiPattern = {
  reasonTag: string
  summary: string
  hitCount: number
}

export type PondWaterMemory = {
  goal: string
  constraints: string[]
  tasteProfile: string
  antiPatterns: PondAntiPattern[]
  lastEvolvedAt: number | null
}

export type PondAnglerConfig = {
  id: string
  name: string
  persona: string
  agentId: string
  rodDepth: 'shallow' | 'standard' | 'deep'
  autoMode: 'manual' | 'interval'
  intervalMinutes: number
  enabled: boolean
  activeBaitId: string | null
}

export type PondSubject = {
  projectName: string
  projectPath: string
  topic: string
  targetUsers: string
}

export type PondMapPos = {
  gx: number
  gz: number
}

export type PondConfig = {
  id: string
  name: string
  templateKey: PondTemplateKey
  description: string
  accentColor: string
  mapPos?: PondMapPos
  subject: PondSubject
  maxPendingHooks: number
  downstreamPondId: string | null
  fishSpeciesOptions: string[]
  schemaFields: Array<{ key: string; label: string; hint: string }>
  sources: PondSourceConfig[]
  waterMemory: PondWaterMemory
  angler: PondAnglerConfig
  status: PondStatus
  noiseBlockedCount: number
  createdAt: number
}

export function isPondSubjectConfigured(pond: PondConfig, activeBait?: BaitRecord | null): boolean {
  if (pond.subject?.projectName?.trim() || pond.subject?.topic?.trim()) return true
  if (activeBait?.kind === 'fish_ref' && activeBait.sourceFishPath) return true
  return false
}

export type BaitRecord = {
  id: string
  pondId: string | null
  name: string
  kind: BaitKind
  prompt: string
  sourceFishPath?: string
  sourceFishTitle?: string
  sourcePondId?: string
  timesUsed: number
  fishKept: number
  createdAt: number
}

export type PondFeedbackRecord = {
  id: string
  pondId: string
  fishPath: string
  fishTitle: string
  action: FeedbackAction
  reasonTag?: string
  note?: string
  targetPondId?: string
  createdAt: number
}

export type PondPluginConfig = {
  v: 1
  fishTagId: string
  defaultCollection: string
  ponds: PondConfig[]
  baits: BaitRecord[]
  recentFeedback: PondFeedbackRecord[]
}

export type FishEvidenceItem = {
  sourceTitle: string
  sourceUrl?: string
  excerpt: string
  contentHash: string
  addedAt: number
}

export type FishRecordView = {
  id: string
  path: string
  collection: string
  recordId: string
  pondId: string
  title: string
  summary: string
  content: string
  species: string
  rarity: FishRarity
  weight: number
  state: FishState
  version: number
  corroborationCount: number
  sourceLabel: string
  sourceUrl?: string
  parentFishPath?: string
  releaseReason?: string
  hasUnreadUpdate: boolean
  fedDownstreamCount: number
  exportedCount: number
  evidences: FishEvidenceItem[]
  payload: Record<string, string>
  caughtAt: number
  updatedAt: number
}

export type PondRuntimeStats = {
  pondId: string
  hookedCount: number
  divingCount: number
  keptCount: number
  releasedCount: number
  archivedCount: number
  maxPendingHooks: number
  isFull: boolean
  needsSetup: boolean
  fertilityScore: number
  keepRate: number
  kingFishPath: string | null
  kingFishWeight: number
  anglerState: AnglerState
  anglerBusy: boolean
  nextCastAt: number | null
  activeCastNote?: string
}

export type AgentOption = {
  id: string
  title: string
  emoji?: string
  busy: boolean
}

export type PondLogEntry = {
  id: string
  pondId?: string
  action: string
  tone: 'info' | 'good' | 'warn' | 'error'
  text: string
  sessionId?: string
  at: number
}

export type PondStatePayload = {
  config: PondPluginConfig
  fishTagId: string
  fish: FishRecordView[]
  pondStats: Record<string, PondRuntimeStats>
  agents: AgentOption[]
  logs: PondLogEntry[]
  now: number
}

export type PondTemplateMeta = {
  key: PondTemplateKey
  label: string
  emoji: string
  accentColor: string
  description: string
  defaultGoal: string
  species: string[]
  schemaFields: Array<{ key: string; label: string; hint: string }>
  defaultPersona: string
}

export const POND_TEMPLATES: Record<PondTemplateKey, PondTemplateMeta> = {
  requirement: {
    key: 'requirement',
    label: '需求池塘',
    emoji: '🐟',
    accentColor: '#38bdf8',
    description: '从社区吐槽、竞品动态与灵感种子里捞出真实用户痛点与产品需求。',
    defaultGoal: '持续发现目标用户在核心工作流中的真实高频痛点与未被满足的需求',
    species: ['痛点鱼', '机会鱼', '竞品鱼', '脑洞鱼'],
    schemaFields: [
      { key: 'targetUser', label: '目标用户', hint: '具体角色与使用场景' },
      { key: 'painPoint', label: '核心痛点', hint: '目前哪里卡壳/耗时/易错' },
      { key: 'workaround', label: '现有替代', hint: '用户现在怎么凑合解决' },
    ],
    defaultPersona: '资深产品探索钓手：拒绝空泛宏大叙事，只捞带具体用户原话与场景证据的真实需求。',
  },
  solution: {
    key: 'solution',
    label: '方案池塘',
    emoji: '🐠',
    accentColor: '#a78bfa',
    description: '吃进需求鱼王，钓出多角度产品设计、开源参考与技术落地方案。',
    defaultGoal: '针对投喂进来的核心需求，探索低成本、高杠杆的可行架构与交互方案',
    species: ['架构鱼', '交互鱼', '开源参考鱼', '权衡鱼'],
    schemaFields: [
      { key: 'approach', label: '核心方案', hint: '关键设计与实现路径' },
      { key: 'tradeoff', label: '利弊取舍', hint: '优势与主要风险点' },
      { key: 'effort', label: '预估工期', hint: 'S / M / L / XL' },
    ],
    defaultPersona: '务实架构师钓手：擅长对比不同实现路径的复杂度、维护成本与可验证性。',
  },
  task: {
    key: 'task',
    label: '任务池塘',
    emoji: '🐡',
    accentColor: '#34d399',
    description: '把确定好的方案拆成可交付、可验收的最小任务鱼，一键导出开干。',
    defaultGoal: '将确认后的方案拆解为边界清晰、带明确验收标准的可执行任务卡',
    species: ['开发鱼', '测试鱼', '调研鱼', '文档鱼'],
    schemaFields: [
      { key: 'scope', label: '改动范围', hint: '涉及模块、文件或接口' },
      { key: 'acceptance', label: '验收标准', hint: '可客观验证的完成条件' },
      { key: 'risk', label: '风险点', hint: '需要提前避开的坑' },
    ],
    defaultPersona: '交付导向工程钓手：产出颗粒度适中、可直接交给研发或 Coding Agent 执行的任务卡。',
  },
  custom: {
    key: 'custom',
    label: '自定义池塘',
    emoji: '🪷',
    accentColor: '#f472b6',
    description: '自由定义水域目标、信息源与鱼种，适配任意知识探索与选题工作流。',
    defaultGoal: '按池主设定的主题与数据源持续发掘高价值线索',
    species: ['洞察鱼', '线索鱼', '素材鱼'],
    schemaFields: [
      { key: 'highlight', label: '核心亮点', hint: '为什么值得关注' },
      { key: 'nextStep', label: '建议动作', hint: '下一步怎么用它' },
    ],
    defaultPersona: '通用研究钓手：保持克制，重视来源可追溯与信息密度。',
  },
}

/** 托管在 BIU 空间共享 /tags 的核心超标签定义（#鱼获）。 */
export const FISH_TAG_TEMPLATE = {
  preferredId: 'pond-fish',
  defaultTitle: '鱼获',
  description: '灵池垂钓（agent-pond）原生托管超标签：每条贴标记录即池塘里的一条真实工作鱼获。',
  fields: [
    {
      key: '状态',
      type: 'select',
      enum: ['咬钩待提', '深潜挖掘中', '已入篓', '已放生', '已归档'],
      example: '咬钩待提',
    },
    { key: '池塘', type: 'string', example: 'pond-req' },
    { key: '鱼种', type: 'string', example: '痛点鱼' },
    {
      key: '稀有度',
      type: 'select',
      enum: ['common', 'rare', 'epic', 'legendary'],
      example: 'common',
    },
    { key: '斤两', type: 'number', example: 1 },
    { key: '佐证数', type: 'number', example: 1 },
    { key: '版本', type: 'number', example: 1 },
    { key: '摘要', type: 'string' },
    { key: '来源', type: 'string' },
    { key: '来源链接', type: 'url' },
    { key: '父鱼', type: 'string' },
    { key: '放生原因', type: 'string' },
    { key: '投喂次数', type: 'number', example: 0 },
    { key: '导出次数', type: 'number', example: 0 },
    { key: '未读更新', type: 'boolean', example: false },
  ] as TagFieldSpec[],
}

export function createPondFromTemplate(
  id: string,
  name: string,
  templateKey: PondTemplateKey,
  overrides?: Partial<PondConfig>,
): PondConfig {
  const tpl = POND_TEMPLATES[templateKey] ?? POND_TEMPLATES.custom
  const now = Date.now()
  return {
    id,
    name: name.trim() || tpl.label,
    templateKey,
    description: tpl.description,
    accentColor: tpl.accentColor,
    subject: {
      projectName: '',
      projectPath: '',
      topic: '',
      targetUsers: '',
    },
    maxPendingHooks: 5,
    downstreamPondId: null,
    fishSpeciesOptions: [...tpl.species],
    schemaFields: tpl.schemaFields.map((f) => ({ ...f })),
    sources: [],
    waterMemory: {
      goal: tpl.defaultGoal,
      constraints: ['每条鱼必须附带清晰来源或推理依据', '拒绝空泛口号与重复车轱辘话'],
      tasteProfile: '',
      antiPatterns: [],
      lastEvolvedAt: null,
    },
    angler: {
      id: `angler-${id}`,
      name: `${tpl.label.slice(0, 2)}钓手`,
      persona: tpl.defaultPersona,
      agentId: '',
      rodDepth: 'standard',
      autoMode: 'manual',
      intervalMinutes: 60,
      enabled: true,
      activeBaitId: null,
    },
    status: 'active',
    noiseBlockedCount: 0,
    createdAt: now,
    ...overrides,
  }
}

export function createDefaultPondPluginConfig(): PondPluginConfig {
  const reqPond = createPondFromTemplate('pond-req', '需求池塘', 'requirement', {
    mapPos: { gx: -1, gz: 0 },
    downstreamPondId: 'pond-sol',
    sources: [],
  })

  const solPond = createPondFromTemplate('pond-sol', '方案池塘', 'solution', {
    mapPos: { gx: 0, gz: 0 },
    downstreamPondId: 'pond-task',
    sources: [
      {
        id: 'src-up-req',
        kind: 'upstream_pond',
        name: '来自需求池塘的鱼饵',
        target: 'pond-req',
        enabled: true,
        weight: 1.2,
      },
    ],
  })

  const taskPond = createPondFromTemplate('pond-task', '任务池塘', 'task', {
    mapPos: { gx: 1, gz: 0 },
    sources: [
      {
        id: 'src-up-sol',
        kind: 'upstream_pond',
        name: '来自方案池塘的鱼饵',
        target: 'pond-sol',
        enabled: true,
        weight: 1.2,
      },
    ],
  })

  return {
    v: 1,
    fishTagId: FISH_TAG_TEMPLATE.preferredId,
    defaultCollection: '/pages',
    ponds: [reqPond, solPond, taskPond],
    baits: [],
    recentFeedback: [],
  }
}
