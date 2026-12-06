/**
 * 灵池环礁 3D 大地图共享布局、光影主题配置与地形坐标纯函数（零 DOM 依赖）。
 * 供 3D 地形、海洋着色器、岛屿模型、交互视图与单元测试共同引用。
 */
import type { PondConfig, PondMapPos, PondTemplateKey } from '../shared/types.ts'

export type WorldMood = 'atoll' | 'sunset' | 'night'
export type IslandArchetype = 'harbour' | 'workshop' | 'shipyard'
export type TownLandmarkKey =
  | 'hall'
  | 'guild'
  | 'farm'
  | 'market'
  | 'cafe'
  | 'post'
  | 'observatory'
  | 'onsen'

export interface TownDistrictSpec {
  id: string
  key: TownLandmarkKey
  kind: 'landmark' | 'construction'
  name: string
  emoji: string
  tagline: string
  description: string
  x: number
  z: number
  radius: number
  peakHeight: number
  accentColor: string
  /** 装修中进度（0-100），已开业地标为 100 */
  progress: number
  /** 已开业地标可跳转的 BIU 原生目标 */
  targetAction?: 'pages' | 'agents' | 'happy-farm' | 'plugins'
  /** 装修中地标的规划能力清单 */
  plannedFeatures: string[]
  /** 施工小 Biu 的趣味口头禅 */
  builderQuote: string
  /** 推荐一键转入需求池塘的鱼饵主题 */
  seedPrompt: string
}

export const BIU_TOWN_DISTRICTS: TownDistrictSpec[] = [
  // === 北环 & 西港：已开业 BIU 核心地标 ===
  {
    id: 'landmark-hall',
    key: 'hall',
    kind: 'landmark',
    name: 'BIU 市政厅',
    emoji: '🏛️',
    tagline: '知识图书馆 · 全岛中枢',
    description: 'BIU 小岛的心脏地标，汇集全工作区文档页面、超标签资产与所有池塘的成长荣誉记录。',
    x: 0,
    z: -26,
    radius: 6.1,
    peakHeight: 1.92,
    accentColor: '#fbbf24',
    progress: 100,
    targetAction: 'pages',
    plannedFeatures: ['一键直达工作区 /pages 文档库', '查看全岛留鱼资产与小 Biu 居民总览', '岛屿成长里程碑陈列'],
    builderQuote: '欢迎回到 BIU 小岛！今天想先巡视哪片海域？',
    seedPrompt: '优化 BIU 市政厅知识图书馆的资产检索与可视化陈列体验',
  },
  {
    id: 'landmark-guild',
    key: 'guild',
    kind: 'landmark',
    name: 'Agent 冒险者公会',
    emoji: '🧭',
    tagline: '小 Biu 军团集结地',
    description: '所有在线与待命的 AI Agent 小 Biu 都在这里报到，你可以随时查看谁在忙碌并直达会话。',
    x: -26,
    z: -24,
    radius: 5.4,
    peakHeight: 1.72,
    accentColor: '#38bdf8',
    progress: 100,
    targetAction: 'agents',
    plannedFeatures: ['实时查看全工作区 /agents 忙碌状态', '一键跳转任意小 Biu 对话会话', '统一招募与分工编队'],
    builderQuote: '小 Biu 们已经戴好装备，随时准备出海执行任务！',
    seedPrompt: '增强 Agent 冒险者公会的分工编排与多代理实时协作看板',
  },
  {
    id: 'landmark-farm',
    key: 'farm',
    kind: 'landmark',
    name: '乐高研发牧场',
    emoji: '🌾',
    tagline: '开心农场 · Bug 与性能守护',
    description: '由小 Biu 农夫照料的研发牧场，把 #BUG、#Issue 与性能压测变成趣味种田巡检。',
    x: 26,
    z: -24,
    radius: 5.4,
    peakHeight: 1.72,
    accentColor: '#34d399',
    progress: 100,
    targetAction: 'happy-farm',
    plannedFeatures: ['直达 BIU 乐高研发星球（happy-farm）', '实时联动研发缺陷与性能基线巡检'],
    builderQuote: '东边麦田长势正好，没有一只漏网 Bug！',
    seedPrompt: '打通灵池垂钓任务鱼与乐高研发牧场 Issue/Bug 闭环',
  },
  {
    id: 'landmark-market',
    key: 'market',
    kind: 'landmark',
    name: '贝壳百货码头',
    emoji: '🏪',
    tagline: '插件集市 · 扩展生态',
    description: '琳琅满目的海港集市，提供各种 BIU 插件、技能包与海岛扩展装扮。',
    x: -44,
    z: -4,
    radius: 4.9,
    peakHeight: 1.58,
    accentColor: '#f472b6',
    progress: 100,
    targetAction: 'plugins',
    plannedFeatures: ['直达 BIU 全部插件市场', '浏览与安装社区扩展能力'],
    builderQuote: '今日新到一批闪亮贝壳与插件货箱，快来看看！',
    seedPrompt: '设计 BIU 贝壳百货码头的插件推荐与主题装扮商店机制',
  },

  // === 东环 & 东南海域：🚧 装修中的未来小镇地标 ===
  {
    id: 'const-cafe',
    key: 'cafe',
    kind: 'construction',
    name: '自动化咖啡馆',
    emoji: '☕',
    tagline: '定时任务 & 工作流编排',
    description: '喝杯海盐拿铁的功夫，让小 Biu 们按每天早晚定时巡逻、汇总简报并自动触发工作流。',
    x: 44,
    z: -4,
    radius: 4.8,
    peakHeight: 1.45,
    accentColor: '#f59e0b',
    progress: 35,
    plannedFeatures: ['可视化 Cron 定时挂机排班表', '早报/周报自动冲泡推送', '多插件流水线串联触发器'],
    builderQuote: '正在搭露台木架！很快就能端出热腾腾的早间自动化简报啦～',
    seedPrompt: '为 BIU 小岛「自动化咖啡馆」设计可视化定时任务与日常工作流编排方案',
  },
  {
    id: 'const-post',
    key: 'post',
    kind: 'construction',
    name: '漂流瓶邮局',
    emoji: '📮',
    tagline: '外部消息 / Webhook 连接器',
    description: '收发来自 GitHub、飞书、Slack、RSS 与邮件的漂流瓶，自动投递给对应岛屿的钓手。',
    x: 34,
    z: 22,
    radius: 4.7,
    peakHeight: 1.42,
    accentColor: '#fb7185',
    progress: 20,
    plannedFeatures: ['飞书 / Slack / 邮件双向漂流瓶收发', 'Webhook 事件自动投喂池塘鱼饵', '高优鱼王即时推送提醒'],
    builderQuote: '大红邮筒地基刚打好，叮叮当当紧锣密鼓施工中！',
    seedPrompt: '设计 BIU「漂流瓶邮局」多渠道外部消息接入与鱼王通知推送方案',
  },
  {
    id: 'const-observatory',
    key: 'observatory',
    kind: 'construction',
    name: '记忆观星台',
    emoji: '🔭',
    tagline: 'AI 长期记忆 & 每日复盘',
    description: '夜晚亮起星图穹顶，把你与小 Biu 们的历史决策、偏好与灵感连成可回溯的星空图谱。',
    x: 10,
    z: 26,
    radius: 4.8,
    peakHeight: 1.55,
    accentColor: '#a78bfa',
    progress: 15,
    plannedFeatures: ['跨项目长期记忆与品味星图', '每日/每周工作亮点自动复盘日记', '相似历史决策智能闪回提示'],
    builderQuote: '望远镜底座运上岛了！建好后就能抬头看你的知识星空～',
    seedPrompt: '为 BIU「记忆观星台」设计跨池塘长期记忆图谱与每日自动复盘体验',
  },
  {
    id: 'const-onsen',
    key: 'onsen',
    kind: 'construction',
    name: '小 Biu 温泉广场',
    emoji: '♨️',
    tagline: '访客串门 & 摸鱼小游戏',
    description: '累了就来泡海景温泉！未来支持好友开艇登岛参观你的岛屿装扮，和小 Biu 们一起篝火晚会。',
    x: -17,
    z: 26,
    radius: 4.7,
    peakHeight: 1.45,
    accentColor: '#2dd4bf',
    progress: 5,
    plannedFeatures: ['一键分享我的 BIU 小岛只读参观链接', '小 Biu 篝火热舞与番茄钟白噪音模式', '海岛钓鱼大赛与成就徽章墙'],
    builderQuote: '温泉泉眼刚勘测完毕！先立块牌子占好黄金海景位～',
    seedPrompt: '规划 BIU「小 Biu 温泉广场」好友串门参观与治愈系番茄钟摸鱼玩法',
  },
]

export interface IslandPlacement {
  id: string
  kind: 'pond' | 'slot' | 'landmark' | 'construction'
  archetype: IslandArchetype
  landmarkKey?: TownLandmarkKey
  /** 3D 世界坐标 X（单位：米） */
  x: number
  /** 3D 世界坐标 Z（单位：米） */
  z: number
  /** 岛屿陆地海平面以上半径（单位：米） */
  radius: number
  /** 水下浅滩裙边外扩半径（决定绿松石浅海与珊瑚礁范围） */
  shoalRadius: number
  /** 岛屿中心最高陆地海拔（水面为 y = 0） */
  peakHeight: number
  /** 确定性随机种子，用于旋转角度、棕榈树位置、珊瑚分布 */
  seed: number
  gx: number
  gz: number
  /** 岛屿标识色（与池塘主题呼应） */
  accentColor: string
}

export interface WorldMoodSpec {
  id: WorldMood
  label: string
  emoji: string
  /** 天空顶部色 */
  skyZenith: string
  /** 天空地平线色（同时作为 FogExp2 颜色，保证海天无缝衔接） */
  skyHorizon: string
  /** 雾浓度 */
  fogDensity: number
  /** 主太阳/月亮方向光色与强度 */
  sunColor: string
  sunIntensity: number
  sunDir: [number, number, number]
  /** 天空/海洋半球环境补光（保证背光面清透不死黑） */
  hemiSky: string
  hemiGround: string
  hemiIntensity: number
  /** 海洋三段色：浅海薄荷绿、中层蔚蓝、深海蓝宝石 */
  waterShallow: string
  waterMid: string
  waterDeep: string
  foamColor: string
  causticColor: string
  /** 建筑灯笼发光强度（夜晚/落日自动点亮） */
  lanternIntensity: number
  /** 曝光度 */
  exposure: number
}

export const WORLD_MOODS: Record<WorldMood, WorldMoodSpec> = {
  atoll: {
    id: 'atoll',
    label: '阳光环礁',
    emoji: '🏝️',
    skyZenith: '#389dd9',
    skyHorizon: '#b6e8f2',
    fogDensity: 0.0038,
    sunColor: '#fff1cc',
    sunIntensity: 2.55,
    sunDir: [-48, 34, 22],
    hemiSky: '#c4ecff',
    hemiGround: '#1f748c',
    hemiIntensity: 0.62,
    waterShallow: '#5ee2ce',
    waterMid: '#159ab8',
    waterDeep: '#084578',
    foamColor: '#f7ffff',
    causticColor: '#b5fff4',
    lanternIntensity: 0.4,
    exposure: 0.96,
  },
  sunset: {
    id: 'sunset',
    label: '落日余晖',
    emoji: '🌅',
    skyZenith: '#3e538c',
    skyHorizon: '#f8b182',
    fogDensity: 0.0048,
    sunColor: '#ffba74',
    sunIntensity: 2.45,
    sunDir: [-52, 24, -26],
    hemiSky: '#ffd3ae',
    hemiGround: '#3d395c',
    hemiIntensity: 0.96,
    waterShallow: '#71d9c8',
    waterMid: '#247d9c',
    waterDeep: '#173664',
    foamColor: '#fff1dc',
    causticColor: '#ffdcb0',
    lanternIntensity: 2.6,
    exposure: 1.04,
  },
  night: {
    id: 'night',
    label: '荧光夜海',
    emoji: '🌙',
    skyZenith: '#07142b',
    skyHorizon: '#14385c',
    fogDensity: 0.0052,
    sunColor: '#9ed8ff',
    sunIntensity: 1.15,
    sunDir: [28, 44, -36],
    hemiSky: '#2e6a9c',
    hemiGround: '#0a243d',
    hemiIntensity: 0.72,
    waterShallow: '#2de6c9',
    waterMid: '#0f5c82',
    waterDeep: '#051c3b',
    foamColor: '#9afef0',
    causticColor: '#4bfce3',
    lanternIntensity: 4.5,
    exposure: 1.0,
  },
}

/** 保持兼容旧测试与面板引用 */
export const OCEAN_MOODS = WORLD_MOODS

export const WORLD_CELL_X = 24.5
export const WORLD_CELL_Z = 20.5

export function hashUnit(str: string, salt = 0): number {
  let h = 2166136261 ^ salt
  for (let i = 0; i < str.length; i += 1) {
    h ^= str.charCodeAt(i)
    h = Math.imul(h, 16777619)
  }
  return ((h >>> 0) % 10000) / 10000
}

/** 网格坐标 -> 3D 世界平面坐标 (x, z)，带有机错位与交错行排列，避免死板棋盘感 */
export function gridToWorld3D(pos: PondMapPos): [number, number] {
  const jx = (hashUnit(`ax:${pos.gx}:${pos.gz}`, 3) - 0.5) * 3.4
  const jz = (hashUnit(`az:${pos.gx}:${pos.gz}`, 7) - 0.5) * 2.8
  const rowStagger = (Math.abs(pos.gz) % 2) * 5.8
  return [pos.gx * WORLD_CELL_X + rowStagger + jx, pos.gz * WORLD_CELL_Z + jz]
}

/** 兼容旧函数名 */
export const gridToWorld2D = gridToWorld3D

export function resolvePondPositions(ponds: readonly PondConfig[]): Map<string, PondMapPos> {
  const occupied = new Set<string>()
  const result = new Map<string, PondMapPos>()

  for (const p of ponds) {
    if (p.mapPos) {
      occupied.add(`${p.mapPos.gx},${p.mapPos.gz}`)
      result.set(p.id, p.mapPos)
    }
  }

  const defaults: PondMapPos[] = [
    { gx: 0, gz: 0 },
    { gx: -1, gz: 0 },
    { gx: 1, gz: 0 },
    { gx: 0, gz: -1 },
    { gx: -1, gz: -1 },
    { gx: 1, gz: -1 },
    { gx: 0, gz: 1 },
    { gx: -1, gz: 1 },
    { gx: 1, gz: 1 },
    { gx: -2, gz: 0 },
    { gx: 2, gz: 0 },
  ]

  for (const p of ponds) {
    if (result.has(p.id)) continue
    const free = defaults.find((d) => !occupied.has(`${d.gx},${d.gz}`)) ?? { gx: result.size, gz: 0 }
    occupied.add(`${free.gx},${free.gz}`)
    result.set(p.id, free)
  }
  return result
}

export function computeEmptyBuildSlots(pondPositions: Map<string, PondMapPos>): PondMapPos[] {
  const occupied = new Set<string>()
  for (const pos of pondPositions.values()) occupied.add(`${pos.gx},${pos.gz}`)

  const slots = new Map<string, PondMapPos>()
  const offsets: Array<[number, number]> = [
    [0, 1],
    [1, 0],
    [-1, 0],
    [0, -1],
    [1, -1],
    [-1, 1],
  ]
  for (const pos of pondPositions.values()) {
    for (const [dx, dz] of offsets) {
      const gx = pos.gx + dx
      const gz = pos.gz + dz
      if (Math.abs(gx) > 3 || Math.abs(gz) > 2) continue
      const k = `${gx},${gz}`
      if (!occupied.has(k) && !slots.has(k)) {
        slots.set(k, { gx, gz })
      }
    }
  }
  return [...slots.values()].slice(0, 5)
}

export function archetypeForPond(templateKey: PondTemplateKey, pondId: string): IslandArchetype {
  if (templateKey === 'requirement') return 'harbour'
  if (templateKey === 'solution') return 'workshop'
  if (templateKey === 'task') return 'shipyard'
  const cycle: IslandArchetype[] = ['harbour', 'workshop', 'shipyard']
  return cycle[Math.floor(hashUnit(pondId, 11) * cycle.length)]
}

/** 兼容旧函数名 */
export const assetKeyForPond = archetypeForPond

/** 从当前池塘配置构建所有 3D 岛屿与可开凿空沙洲的精确空间布局 */
export function buildIslandPlacements(ponds: readonly PondConfig[]): {
  pondPositions: Map<string, PondMapPos>
  emptySlots: PondMapPos[]
  islands: IslandPlacement[]
} {
  const pondPositions = resolvePondPositions(ponds)
  const emptySlots = computeEmptyBuildSlots(pondPositions)
  const islands: IslandPlacement[] = []

  for (const pond of ponds) {
    const pos = pondPositions.get(pond.id) ?? { gx: 0, gz: 0 }
    const [x, z] = gridToWorld3D(pos)
    const seed = hashUnit(pond.id, 31)
    const radius = 5.1 + seed * 0.75
    islands.push({
      id: pond.id,
      kind: 'pond',
      archetype: archetypeForPond(pond.templateKey, pond.id),
      x,
      z,
      radius,
      shoalRadius: radius + 4.4,
      peakHeight: 1.55 + seed * 0.35,
      seed,
      gx: pos.gx,
      gz: pos.gz,
      accentColor: pond.accentColor || '#38bdf8',
    })
  }

  for (const slot of emptySlots) {
    const [x, z] = gridToWorld3D(slot)
    // 避开已规划的小镇核心地标与装修中岛屿，保证航道宽敞零碰撞
    const collidesTown = BIU_TOWN_DISTRICTS.some((d) => Math.hypot(x - d.x, z - d.z) < 15.5)
    if (collidesTown) continue
    const key = `slot:${slot.gx},${slot.gz}`
    const seed = hashUnit(key, 47)
    const radius = 2.6 + seed * 0.35
    islands.push({
      id: key,
      kind: 'slot',
      archetype: 'harbour',
      x,
      z,
      radius,
      shoalRadius: radius + 2.6,
      peakHeight: 0.68 + seed * 0.16,
      seed,
      gx: slot.gx,
      gz: slot.gz,
      accentColor: '#34d399',
    })
  }

  for (const dist of BIU_TOWN_DISTRICTS) {
    const seed = hashUnit(dist.id, 61)
    islands.push({
      id: dist.id,
      kind: dist.kind,
      archetype: 'harbour',
      landmarkKey: dist.key,
      x: dist.x,
      z: dist.z,
      radius: dist.radius,
      shoalRadius: dist.radius + (dist.kind === 'landmark' ? 4.2 : 3.4),
      peakHeight: dist.peakHeight,
      seed,
      gx: 0,
      gz: 0,
      accentColor: dist.accentColor,
    })
  }

  return { pondPositions, emptySlots, islands }
}

// ============================================================================
// 共享解析地形高度场数学（零 Three.js / DOM 依赖，与 GLSL 着色器逐项完全等价）
// ============================================================================

export const SEABED_DEPTH = -4.6

function clampNum(v: number, lo: number, hi: number): number {
  return v < lo ? lo : v > hi ? hi : v
}

function smoothstepNum(edge0: number, edge1: number, x: number): number {
  const t = clampNum((x - edge0) / (edge1 - edge0), 0, 1)
  return t * t * (3 - 2 * t)
}

function sminNum(a: number, b: number, k: number): number {
  const h = clampNum(0.5 + (0.5 * (b - a)) / k, 0, 1)
  return b * (1 - h) + a * h - k * h * (1 - h)
}

function smaxElev(a: number, b: number, k: number): number {
  const ke = Math.min(k, Math.min(a, b) * 1.2)
  if (ke <= 1e-5) return Math.max(a, b)
  const h = clampNum(0.5 + (0.5 * (b - a)) / ke, 0, 1)
  return a * (1 - h) + b * h + ke * h * (1 - h)
}

function evalIslandRadii(
  dx: number,
  dz: number,
  dist: number,
  radius: number,
  shoalRadius: number,
  seed: number,
): { effR: number; effShelf: number } {
  const angle = dist > 1e-4 ? Math.atan2(dz, dx) : 0
  const phi2 = seed * 6.2831853 + 0.7
  const phi3 = seed * 11.31 + 1.9
  const phi4 = seed * 17.13 + 3.1

  const lobe =
    0.095 * Math.cos(2 * angle + phi2) +
    0.068 * Math.sin(3 * angle + phi3) +
    0.028 * Math.cos(4 * angle + phi4)
  const effR = radius * (1 + lobe)

  const shelfBase = Math.max(shoalRadius - radius, 1.2)
  const shoalWarp =
    0.16 * Math.sin(2 * angle + phi2 + 0.8) +
    0.10 * Math.cos(3 * angle + phi3 - 0.5)
  const effShelf = shelfBase * (1 + shoalWarp)

  return { effR, effShelf }
}

/** 采样连续 3D 环礁地形高度（水面为 y = 0） */
export function sampleTerrainHeight(
  x: number,
  z: number,
  islands: readonly IslandPlacement[],
): number {
  let elev = 0

  for (let i = 0; i < islands.length; i += 1) {
    const isl = islands[i]
    const dx = x - isl.x
    const dz = z - isl.z
    const distSq = dx * dx + dz * dz

    const shelfBase = Math.max(isl.shoalRadius - isl.radius, 1.2)
    const maxInfluence = isl.radius * 1.22 + shelfBase * 3.05
    if (distSq >= maxInfluence * maxInfluence) continue

    const dist = Math.sqrt(distSq)
    const { effR, effShelf } = evalIslandRadii(
      dx,
      dz,
      dist,
      isl.radius,
      isl.shoalRadius,
      isl.seed,
    )

    const s = dist - effR
    let h: number
    if (s <= 0) {
      const t = clampNum(-s / Math.max(effR, 0.25), 0, 1)
      const dome = 2 * t - t * t
      if (isl.kind !== 'slot') {
        const crown = smoothstepNum(0.18, 0.92, t)
        h = isl.peakHeight * (0.42 * dome + 0.58 * crown)
      } else {
        const cayCrown = smoothstepNum(0.22, 0.95, t)
        h = isl.peakHeight * (0.66 * dome + 0.34 * cayCrown)
      }
    } else {
      const q = s / Math.max(effShelf, 0.5)
      const qa = clampNum(q, 0, 1)
      const shelfCurve = qa * (0.85 + qa * (1.30 - 1.15 * qa))
      const shelf = -1.50 * shelfCurve
      const drop = -3.10 * smoothstepNum(0.70, 2.35, q)
      h = shelf + drop
    }

    const islandElev = Math.max(0, h - SEABED_DEPTH)
    elev = smaxElev(elev, islandElev, 0.45)
  }

  const deepMask = 1 - smoothstepNum(0, 1.2, elev)
  const seabedWave =
    (Math.sin(x * 0.065 + 0.4) * Math.cos(z * 0.058 - 0.7) * 0.18 +
      Math.sin((x + z) * 0.035) * 0.12) *
    deepMask

  return SEABED_DEPTH + elev + seabedWave
}

/** 采样到最近岛屿有机海岸线的有向距离（<0 陆地，0 岸线，>0 海域） */
export function sampleCoastSignedDistance(
  x: number,
  z: number,
  islands: readonly IslandPlacement[],
): number {
  if (islands.length === 0) return 999

  let sd = 999
  for (let i = 0; i < islands.length; i += 1) {
    const isl = islands[i]
    const dx = x - isl.x
    const dz = z - isl.z
    const dist = Math.sqrt(dx * dx + dz * dz)
    const { effR } = evalIslandRadii(
      dx,
      dz,
      dist,
      isl.radius,
      isl.shoalRadius,
      isl.seed,
    )
    const d = dist - effR
    sd = i === 0 ? d : sminNum(sd, d, 1.4)
  }
  return sd
}
