/** 灵池垂钓（agent-pond）共享领域类型、池塘模板与超标签定义。 */

export type TagFieldSpec = {
  key: string
  type: 'string' | 'select' | 'number' | 'boolean' | 'url' | 'date' | 'ref'
  enum?: string[]
  required?: boolean
  example?: unknown
}

export type PondTemplateKey = 'requirement' | 'solution' | 'task' | 'custom'
export type PondFisheryKey = 'xisha' | 'jiuzhaigou' | 'wuhan' | 'duanqiao' | 'huanghe' | 'sailimu'
export const POND_FISHERY_KEYS: readonly PondFisheryKey[] = [
  'xisha',
  'jiuzhaigou',
  'wuhan',
  'duanqiao',
  'huanghe',
  'sailimu',
] as const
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

export type AnglerHatStyle = 'straw' | 'bucket' | 'goggles' | 'captain'
export type AnglerLivePhase = 'idle' | 'needs_setup' | 'casting' | 'searching' | 'biting' | 'resting'

export const AGENT_MASCOT_SHAPES = [
  'blob',
  'pebble',
  'bean',
  'egg',
  'squircle',
  'tablet',
  'capsule',
  'cylinder',
  'hex',
  'gem',
  'crystal',
  'wedge',
  'shield',
  'dome',
  'arch',
  'cloud',
  'teardrop',
  'leaf',
] as const

export const AGENT_MASCOT_COLORS = [
  'black',
  'brown',
  'red',
  'orange',
  'yellow',
  'green',
  'cyan',
  'blue',
  'violet',
  'magenta',
  'gray',
] as const

export const AGENT_MASCOT_REST_EYES = [1, 2, 3, 10, 11, 19] as const

export type AgentMascotShape = (typeof AGENT_MASCOT_SHAPES)[number]
export type AgentMascotColor = (typeof AGENT_MASCOT_COLORS)[number]

export type AgentMascot = {
  shape: AgentMascotShape
  color: AgentMascotColor
  eye: number
}

/** 与 BIU 主应用 mascot-palette.ts 保持完全一致的 11 色主色板 */
export const AGENT_MASCOT_SWATCH: Record<AgentMascotColor, string> = {
  black: '#27272a',
  brown: '#ea580c',
  red: '#ef4444',
  orange: '#f97316',
  yellow: '#fbbf24',
  green: '#34d399',
  cyan: '#22d3ee',
  blue: '#38bdf8',
  violet: '#a855f7',
  magenta: '#e879f9',
  gray: '#94a3b8',
}

function hashMascotSeed(id: string): number {
  let h = 2166136261
  for (let i = 0; i < id.length; i += 1) {
    h ^= id.charCodeAt(i)
    h = Math.imul(h, 16777619)
  }
  return h >>> 0
}

/** 与 BIU host-sessions/session-mascot.ts 完全一致的稳定回退算法 */
export function deriveAgentMascot(seedId: string): AgentMascot {
  const seed = hashMascotSeed(seedId || 'biu-angler')
  const shape = AGENT_MASCOT_SHAPES[seed % AGENT_MASCOT_SHAPES.length]
  const color = AGENT_MASCOT_COLORS[Math.floor(seed / AGENT_MASCOT_SHAPES.length) % AGENT_MASCOT_COLORS.length]
  const eye =
    AGENT_MASCOT_REST_EYES[
      Math.floor(seed / (AGENT_MASCOT_SHAPES.length * AGENT_MASCOT_COLORS.length)) % AGENT_MASCOT_REST_EYES.length
    ]
  return { shape, color, eye }
}

export function normalizeAgentMascot(raw: unknown, fallbackSeed: string): AgentMascot {
  if (raw && typeof raw === 'object') {
    const obj = raw as { shape?: unknown; color?: unknown; eye?: unknown }
    const shapeOk =
      typeof obj.shape === 'string' && (AGENT_MASCOT_SHAPES as readonly string[]).includes(obj.shape)
    const colorOk =
      typeof obj.color === 'string' && (AGENT_MASCOT_COLORS as readonly string[]).includes(obj.color)
    if (shapeOk && colorOk) {
      const fallback = deriveAgentMascot(fallbackSeed)
      const isCurated =
        typeof obj.eye === 'number' &&
        Number.isInteger(obj.eye) &&
        (AGENT_MASCOT_REST_EYES as readonly number[]).includes(obj.eye)
      const eye = isCurated
        ? (obj.eye as number)
        : typeof obj.eye === 'number' && Number.isInteger(obj.eye) && obj.eye >= 0
          ? AGENT_MASCOT_REST_EYES[(hashMascotSeed(fallbackSeed || 'biu-angler') + obj.eye) % AGENT_MASCOT_REST_EYES.length]
          : fallback.eye
      return {
        shape: obj.shape as AgentMascotShape,
        color: obj.color as AgentMascotColor,
        eye,
      }
    }
  }
  return deriveAgentMascot(fallbackSeed)
}

export function mascotColorHex(color: AgentMascotColor | string | undefined, fallback = '#22d3ee'): string {
  if (color && color in AGENT_MASCOT_SWATCH) {
    return AGENT_MASCOT_SWATCH[color as AgentMascotColor]
  }
  return fallback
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
  hatStyle?: AnglerHatStyle
  outfitColor?: string
}

export type IslandDecorCategory = 'leisure' | 'fishing' | 'trophy'

export type IslandDecorPlacement = {
  slotId: string
  itemId: string
  /** 朝向索引 0..3（每档 90°） */
  rotation: number
}

export type IslandDecorUnlockRule =
  | { kind: 'free' }
  | { kind: 'kept'; minKept: number }
  | { kind: 'legendary'; minLegendary: number }

export type IslandDecorItemSpec = {
  id: string
  name: string
  emoji: string
  category: IslandDecorCategory
  blurb: string
  unlock: IslandDecorUnlockRule
}

export const ISLAND_DECOR_SLOT_IDS = [
  'slot-0',
  'slot-1',
  'slot-2',
  'slot-3',
  'slot-4',
  'slot-5',
  'slot-6',
  'slot-7',
] as const

export const ANGLER_ROLE_PRESETS: Array<{
  name: string
  hatStyle: AnglerHatStyle
  outfitColor: string
  rodDepth: 'shallow' | 'standard' | 'deep'
  persona: string
}> = [
  {
    name: '社区侦察钓手',
    hatStyle: 'straw',
    outfitColor: '#e86f51',
    rodDepth: 'standard',
    persona: '擅长从社区讨论与用户反馈里快速捕捞高频真实痛点与一手原话。',
  },
  {
    name: '深潜考证钓手',
    hatStyle: 'goggles',
    outfitColor: '#2a9d8f',
    rodDepth: 'deep',
    persona: '专注核查竞品、开源仓库与代码现状，专捞带扎实证据的高斤两深水鱼。',
  },
  {
    name: '灵感漫游钓手',
    hatStyle: 'bucket',
    outfitColor: '#e9a83b',
    rodDepth: 'shallow',
    persona: '擅长跨界联想与轻量试探，发现意料之外的高杠杆交互与产品机会。',
  },
  {
    name: '远洋船长钓手',
    hatStyle: 'captain',
    outfitColor: '#3b82f6',
    rodDepth: 'deep',
    persona: '统筹上游投喂与全局视角，擅长把零散线索收敛成可落地的大鱼王。',
  },
  {
    name: '细节巡航钓手',
    hatStyle: 'straw',
    outfitColor: '#a855f7',
    rodDepth: 'standard',
    persona: '专注查漏补缺与边缘场景，善于挖掘被忽略的体验细节与隐性风险。',
  },
]

export const ISLAND_DECOR_CATALOG: IslandDecorItemSpec[] = [
  // 🏖️ 休闲与氛围装饰（8 款免费基础款）
  { id: 'beach_umbrella', name: '条纹遮阳伞', emoji: '⛱️', category: 'leisure', blurb: '红白条纹沙滩伞与木躺椅，给满标歇息的钓手遮阳', unlock: { kind: 'free' } },
  { id: 'hammock', name: '椰林双木吊床', emoji: '🏝️', category: 'leisure', blurb: '微风轻摇的帆布吊床，拉满海岛慢节奏度假氛围', unlock: { kind: 'free' } },
  { id: 'campfire', name: '海滨篝火石圈', emoji: '🔥', category: 'leisure', blurb: '落日与夜海自动燃起跳动火苗与暖橘火光', unlock: { kind: 'free' } },
  { id: 'flower_arch', name: '芙蓉花木拱门', emoji: '🌺', category: 'leisure', blurb: '缠满热带绿藤与粉红芙蓉花的欢迎拱门', unlock: { kind: 'free' } },
  { id: 'string_lights', name: '漂流瓶灯串', emoji: '🏮', category: 'leisure', blurb: '双木桩拉起暖黄玻璃瓶灯串，夜晚氛围极佳', unlock: { kind: 'free' } },
  { id: 'flower_bed', name: '热带花圃', emoji: '🌼', category: 'leisure', blurb: '鹅卵石围成的彩色热带花丛，让沙滩更丰茂', unlock: { kind: 'free' } },
  { id: 'signpost', name: '航海指路木牌', emoji: '🪧', category: 'leisure', blurb: '多向涂鸦风木质路牌，标注环礁航向', unlock: { kind: 'free' } },
  { id: 'surf_rack', name: '冲浪板木架', emoji: '🏄', category: 'leisure', blurb: '三块热带配色冲浪板并排陈列，活力满满', unlock: { kind: 'free' } },

  // ⚓ 渔业与生产联动道具（4 款免费 + 1 款留鱼解锁）
  { id: 'fish_basket', name: '丰收大鱼篓', emoji: '🧺', category: 'fishing', blurb: '留进鱼篓的鱼获越多，篓中闪光鲜鱼堆得越满', unlock: { kind: 'free' } },
  { id: 'drying_rack', name: '海风晒鱼架', emoji: '🐟', category: 'fishing', blurb: '木架随池塘累计留鱼数自动挂满咸香鱼干', unlock: { kind: 'free' } },
  { id: 'bait_barrels', name: '秘制鱼饵桶', emoji: '🪣', category: 'fishing', blurb: '装满秘制鱼饵的橡木桶与盘绳渔具角', unlock: { kind: 'free' } },
  { id: 'sonar_buoy', name: '声呐探测浮标', emoji: '📡', category: 'fishing', blurb: '池塘接入数据源时自动旋转并扩散青色探测波纹', unlock: { kind: 'free' } },
  { id: 'floating_pier', name: '延伸浮桥钓台', emoji: '🪵', category: 'fishing', blurb: '留鱼解锁：扩建水上浮桥钓台，为满编 5 人垂钓小队增添开阔栈道视野', unlock: { kind: 'kept', minKept: 2 } },

  // 👑 稀有纪念雕像（3 款靠真实收菜 / 鱼王解锁）
  { id: 'lighthouse', name: '红白导航灯塔', emoji: '🗼', category: 'trophy', blurb: '留鱼 3 条解锁：夜晚自动旋转扫射柔和航海光束', unlock: { kind: 'kept', minKept: 3 } },
  { id: 'pearl_fountain', name: '珍珠贝壳喷泉', emoji: '⛲', category: 'trophy', blurb: '留鱼 5 条解锁：巨型白贝喷涌晶莹水珠粒子', unlock: { kind: 'kept', minKept: 5 } },
  { id: 'kingfish_statue', name: '黄金鱼王雕像', emoji: '👑', category: 'trophy', blurb: '养出 1 条鱼王解锁：金色跃水鱼王纪念碑，见证项目高光', unlock: { kind: 'legendary', minLegendary: 1 } },
]

export type PondProgression = {
  totalKept: number
  totalLegendary: number
  unlockedItemIds: string[]
}

export function isDecorItemUnlocked(
  item: IslandDecorItemSpec,
  progress: { totalKept: number; totalLegendary: number },
): boolean {
  if (item.unlock.kind === 'free') return true
  if (item.unlock.kind === 'kept') return progress.totalKept >= item.unlock.minKept
  return progress.totalLegendary >= item.unlock.minLegendary
}

export function formatDecorUnlockHint(
  item: IslandDecorItemSpec,
  progress: { totalKept: number; totalLegendary: number },
): string {
  if (item.unlock.kind === 'free') return '免费摆放'
  if (item.unlock.kind === 'kept') {
    return `留鱼 ${Math.min(progress.totalKept, item.unlock.minKept)}/${item.unlock.minKept} 解锁`
  }
  return `鱼王 ${Math.min(progress.totalLegendary, item.unlock.minLegendary)}/${item.unlock.minLegendary} 解锁`
}

export function getPondAnglers(pond: Pick<PondConfig, 'angler' | 'anglers'>): PondAnglerConfig[] {
  if (Array.isArray(pond.anglers) && pond.anglers.length > 0) return pond.anglers
  return [pond.angler]
}

export function getMaxAnglersForPond(_pond: Pick<PondConfig, 'decorations'>): number {
  return 5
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
  /** 对应 BIU 原生 /pages 页面路径（例如 /pages/pond-req） */
  pagePath?: string
  name: string
  templateKey: PondTemplateKey
  /** 所属中国钓场站点（缺省表示 'xisha' 海南·西沙玻璃海，兼容历史数据与默认 3 池） */
  fisheryKey?: PondFisheryKey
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
  /** 同岛驻守的多名钓手（1~4 名，anglers[0] 与 angler 保持同步兼容） */
  anglers?: PondAnglerConfig[]
  /** 岛屿 8 格装饰插槽已摆放的 3D 道具列表 */
  decorations?: IslandDecorPlacement[]
  /** 浮标未满时自动持续续钓，直到钓满 maxPendingHooks 后自动停竿歇息 */
  autoContinue?: boolean
  status: PondStatus
  noiseBlockedCount: number
  createdAt: number
}

export type UpsertPondPayload = Partial<PondConfig> & {
  templateKey?: PondTemplateKey
  fisheryKey?: PondFisheryKey
}

export type ClonePondPayload = {
  name?: string
  mapPos?: PondMapPos
  fisheryKey?: PondFisheryKey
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
  islandTagId: string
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
  /** 钓起这条鱼的钓手槽位 ID */
  anglerId?: string
  /** 钓起这条鱼的钓手名称 */
  anglerName?: string
  /** 钓起这条鱼的 BIU /agents 会话 ID */
  agentId?: string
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

export type AnglerRuntimeView = {
  id: string
  name: string
  persona: string
  agentId: string
  hatStyle: AnglerHatStyle
  outfitColor: string
  /** 与 BIU /agents 一致的真实吉祥物形象（shape + color + eye） */
  mascot: AgentMascot
  phase: AnglerLivePhase
  busy: boolean
  /** 头顶实时动作短文案（如：检索网页 / 读代码中 / 溜鱼中 / 抛竿中 / 待命） */
  actionLabel: string
  note?: string
  seatIndex: number
  startedAt?: number
  targetFishRarity?: FishRarity
  /** 当前绑定在这名钓手名下的咬钩待提鱼数量 */
  hookedCount: number
  /** 该钓手对应 Agent 累计消耗总 token 数（UI 按 1 🪙 = 1,000 tokens 换算为金币展示） */
  tokensUsed?: number
  inputTokens?: number
  outputTokens?: number
  /** 最近一次停竿原因（满标自动停竿 / 连续未发现新鱼 / 手动暂停），便于 UI 清晰解释为何未继续运行 */
  stopReason?: string
}

/** 将累计 token 消耗换算为游戏化「金币」显示文本（1 🪙 = 1,000 tokens） */
export function formatTokenCoins(totalTokens?: number): string {
  const n = Number(totalTokens) || 0
  if (n <= 0) return ''
  const coins = n / 1000
  if (coins < 0.1) return '0.1'
  if (coins < 100) return coins.toFixed(1).replace(/\.0$/, '')
  return String(Math.round(coins))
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
  /** 当前是否开启「未钓满自动续钓」 */
  autoFishing: boolean
  fertilityScore: number
  keepRate: number
  kingFishPath: string | null
  kingFishWeight: number
  anglerState: AnglerState
  anglerBusy: boolean
  nextCastAt: number | null
  activeCastNote?: string
  /** 岛上每名 3D 钓手的实时作业状态 */
  anglers: AnglerRuntimeView[]
  /** 岛屿自动演化等级（1=初始营地, 2=兴旺渔港, 3=璀璨灵池） */
  islandLevel: 1 | 2 | 3
}

export type AgentOption = {
  id: string
  title: string
  emoji?: string
  mascot?: AgentMascot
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
  islandTagId: string
  fishTagId: string
  fish: FishRecordView[]
  pondStats: Record<string, PondRuntimeStats>
  agents: AgentOption[]
  logs: PondLogEntry[]
  progression: PondProgression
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

/** 托管在 BIU 空间共享 /tags 的小岛超标签定义（#小岛）：每座小岛即一篇真实 /pages 页面。 */
export const ISLAND_TAG_TEMPLATE = {
  preferredId: 'pond-island',
  defaultTitle: '小岛',
  description: 'BIU 小岛（agent-pond）原生托管超标签：每篇贴标页面即一座小岛，岛上钓到的鱼以子页面直接挂在本岛下。',
  fields: [
    {
      key: '类型',
      type: 'select',
      enum: ['requirement', 'solution', 'task', 'custom'],
      example: 'requirement',
    },
    {
      key: '状态',
      type: 'select',
      enum: ['active', 'paused', 'depleted'],
      example: 'active',
    },
    { key: '简介', type: 'string' },
    { key: '主色', type: 'string', example: '#38bdf8' },
    { key: '坐标', type: 'string', example: '-1,0' },
    { key: '钓场', type: 'string', example: 'xisha' },
    { key: '目标项目', type: 'string' },
    { key: '项目目录', type: 'string' },
    { key: '聚焦主题', type: 'string' },
    { key: '目标用户', type: 'string' },
    { key: '浮标上限', type: 'number', example: 5 },
    { key: '下游小岛', type: 'ref' },
    { key: '自动续钓', type: 'boolean', example: false },
    { key: '拦截杂鱼数', type: 'number', example: 0 },
    { key: '水域目标', type: 'string' },
    { key: '偏好画像', type: 'string' },
    { key: '鱼种', type: 'string' },
    { key: '结构字段', type: 'string' },
    { key: '数据源', type: 'string' },
    { key: '水质记忆', type: 'string' },
    { key: '钓手编队', type: 'string' },
    { key: '岛屿装饰', type: 'string' },
    { key: '鱼饵', type: 'string' },
  ] as TagFieldSpec[],
}

/** 托管在 BIU 空间共享 /tags 的鱼获超标签定义（#鱼获）：每条鱼为对应小岛页面下的真实子页面。 */
export const FISH_TAG_TEMPLATE = {
  preferredId: 'pond-fish',
  defaultTitle: '鱼获',
  description: 'BIU 小岛（agent-pond）原生托管超标签：每条贴标记录即对应小岛页面下的一条真实工作鱼获。',
  fields: [
    {
      key: '状态',
      type: 'select',
      enum: ['咬钩待提', '深潜挖掘中', '已入篓', '已放生', '已归档'],
      example: '咬钩待提',
    },
    { key: '所属小岛', type: 'ref', example: 'pond-req' },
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
    { key: '钓手', type: 'string' },
    { key: '钓手ID', type: 'string' },
    { key: 'Agent', type: 'string' },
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
    pagePath: `/pages/${id}`,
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
      hatStyle: templateKey === 'requirement' ? 'straw' : templateKey === 'solution' ? 'goggles' : templateKey === 'task' ? 'captain' : 'bucket',
      outfitColor: templateKey === 'requirement' ? '#e86f51' : templateKey === 'solution' ? '#2a9d8f' : templateKey === 'task' ? '#3b82f6' : '#e9a83b',
    },
    anglers: [
      {
        id: `angler-${id}`,
        name: `${tpl.label.slice(0, 2)}钓手`,
        persona: tpl.defaultPersona,
        agentId: '',
        rodDepth: 'standard',
        autoMode: 'manual',
        intervalMinutes: 60,
        enabled: true,
        activeBaitId: null,
        hatStyle: templateKey === 'requirement' ? 'straw' : templateKey === 'solution' ? 'goggles' : templateKey === 'task' ? 'captain' : 'bucket',
        outfitColor: templateKey === 'requirement' ? '#e86f51' : templateKey === 'solution' ? '#2a9d8f' : templateKey === 'task' ? '#3b82f6' : '#e9a83b',
      },
    ],
    decorations: [],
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
    decorations: [],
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
    decorations: [],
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
    decorations: [],
  })

  return {
    v: 1,
    islandTagId: ISLAND_TAG_TEMPLATE.preferredId,
    fishTagId: FISH_TAG_TEMPLATE.preferredId,
    defaultCollection: '/pages',
    ponds: [reqPond, solPond, taskPond],
    baits: [],
    recentFeedback: [],
  }
}
