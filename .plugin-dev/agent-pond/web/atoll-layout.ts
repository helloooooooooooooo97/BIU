/**
 * 灵池环礁 3D 大地图共享布局、光影主题配置与地形坐标纯函数（零 DOM 依赖）。
 * 供 3D 地形、海洋着色器、岛屿模型、交互视图与单元测试共同引用。
 */
import {
  POND_FISHERY_KEYS,
  type PondConfig,
  type PondFisheryKey,
  type PondMapPos,
  type PondTemplateKey,
} from '../shared/types.ts'

export type WorldMood = 'atoll' | 'sunset' | 'night'
export type IslandArchetype = 'harbour' | 'workshop' | 'shipyard'
export type TownLandmarkKey =
  | 'jiuzhaigou'
  | 'wuhan'
  | 'duanqiao'
  | 'huanghe'
  | 'sailimu'

export type FisheryKey = PondFisheryKey

/** 当前已正式对外开放进入的钓场白名单（其余中国与海外钓场统一锁定展示预告） */
export const OPEN_FISHERY_KEYS: ReadonlySet<FisheryKey> = new Set<FisheryKey>(['xisha'])

export function isFisheryUnlocked(key: FisheryKey): boolean {
  return OPEN_FISHERY_KEYS.has(key)
}

const VALID_FISHERY_KEY_SET = new Set<string>(POND_FISHERY_KEYS)

/** 解析池塘归属钓场键名（缺省或非法回退为 'xisha' 西沙玻璃海，100% 兼容历史数据）。 */
export function resolvePondFisheryKey(
  pond: Pick<PondConfig, 'fisheryKey'> | null | undefined,
): FisheryKey {
  const key = pond?.fisheryKey
  if (typeof key === 'string' && VALID_FISHERY_KEY_SET.has(key)) {
    return key as FisheryKey
  }
  return 'xisha'
}

export type IslandScene =
  | { kind: 'fishing' }
  | { kind: 'construction'; districtId: string }

export interface OverseasFogFisherySpec {
  id: string
  name: string
  shortName: string
  emoji: string
  flag: string
  region: string
  coordinates: string
  climateLabel: string
  teaser: string
  unlockHint: string
  worldMapX: number
  worldMapY: number
  accentColor: string
}

export interface FisheryCameraPreset {
  azimuth: number
  polar: number
  distance: number
  targetX: number
  targetY: number
  targetZ: number
}

export interface FisheryBiomeOverride {
  shoreColor: string
  uplandColor: string
  waterShallow: string
  waterMid: string
  waterDeep: string
  causticColor: string
  foamColor: string
  skyZenith: string
  skyHorizon: string
  fogDensity?: number
  sunColor: string
  hemiSky: string
  hemiGround: string
  climateLabel: string
  /** 可选区域氛围微调（灯笼暖光、星辰与日照强度） */
  lanternIntensity?: number
  sunIntensity?: number
  hemiIntensity?: number
  exposure?: number
  starOpacity?: number
  /** 东方水体着色器专属风格参数（热带珊瑚海默认 1.0 / 1.0 / 1.0 / [0, 0]） */
  causticStrength?: number
  foamRingStrength?: number
  waveScale?: number
  flowSpeed?: [number, number]
  /** 电影级风景低仰角构图机位预设（全宽屏居中构图） */
  cameraPreset?: FisheryCameraPreset
  /** 中国大山水场景前景开阔水域小船出生点 [x, z] 与初始朝向（弧度） */
  boatSpawn?: [number, number]
  boatHeading?: number
}

export interface FisheryLocalFishSpec {
  emoji: string
  name: string
  trait: string
}

export interface FisheryLocalDecorSpec {
  emoji: string
  name: string
}

export interface TownDistrictSpec {
  id: string
  key: TownLandmarkKey
  kind: 'landmark' | 'construction'
  name: string
  shortName: string
  emoji: string
  flag: string
  region: string
  coordinates: string
  climateLabel: string
  mascotOutfit: string
  boatLabel: string
  tagline: string
  description: string
  /** 🇨🇳 聚焦中国舆图归一化坐标（0–100 百分比） */
  mapX: number
  mapY: number
  /** 🌍 全球航图归一化坐标（0–100 百分比） */
  worldMapX: number
  worldMapY: number
  /** 3D 场景参数 */
  x: number
  z: number
  radius: number
  peakHeight: number
  accentColor: string
  /** 区域地貌/水域/天空大气覆写 */
  biome: FisheryBiomeOverride
  /** 当地特色鱼种与生灵彩蛋预览（3 种） */
  localFish: readonly FisheryLocalFishSpec[]
  /** 可带回的当地旅游伴手礼/限定装扮（4 种） */
  localDecor: readonly FisheryLocalDecorSpec[]
  /** 筹备勘探进度（0-100） */
  progress: number
  /** 本地专属玩法规划清单 */
  plannedFeatures: string[]
  /** 当地施工小 Biu 的趣味口头禅 */
  builderQuote: string
  /** 推荐一键转入需求池塘的鱼饵主题 */
  seedPrompt: string
}

/** 海南 · 西沙玻璃海旗舰钓场（当前唯一已开业核心钓场） */
export const FISHING_COVE_MAP_META = {
  id: 'fishing-cove',
  name: '海南 · 西沙玻璃海',
  shortName: '西沙玻璃海',
  emoji: '🏝️',
  flag: '🇨🇳',
  region: '🇨🇳 海南 · 三沙西沙群岛',
  coordinates: '16.8°N, 112.3°E',
  climateLabel: '玻璃薄荷浅海 · 热带晴空',
  mascotOutfit: '👒 热带草帽小 Biu',
  boatLabel: '🚤 热带木质快艇',
  tagline: '南海玻璃海旗舰钓场 · AI 钓手挂机垂钓与海岛装扮',
  description:
    'BIU 环球钓场首批唯一已开业的南海玻璃海环礁：派出 3D 珠光果冻小 Biu 钓手在薄荷绿浅海与拖尾白沙滩间异步垂钓、提竿收菜沉淀知识，并用收获扩建和装扮群岛。',
  mapX: 61.9,
  mapY: 81.4,
  worldMapX: 76.2,
  worldMapY: 46.2,
  accentColor: '#34d399',
  localFish: [
    { emoji: '🐠', name: '热带蓝倒吊', trait: '珊瑚玻璃浅海高频咬钩' },
    { emoji: '🐡', name: '金蝴蝶鱼 / 小丑鱼', trait: '双倍贝壳灵感掉落' },
    { emoji: '🦈', name: '滑翔蝠鲼', trait: '南海荧光夜海传说生灵' },
  ] as readonly FisheryLocalFishSpec[],
  localDecor: [
    { emoji: '🌴', name: '海风椰林吊床' },
    { emoji: '🔥', name: '白沙篝火营地' },
    { emoji: '🪵', name: '玻璃海浮桥栈道' },
    { emoji: '🗼', name: '西沙珊瑚灯塔' },
  ] as readonly FisheryLocalDecorSpec[],
} as const

/**
 * BIU 环球钓场 · 🇨🇳 首批中国六大绝美钓场（其余 5 座覆盖西南/华中/华东/黄土高原/西北，画风极致反差！）
 */
export const BIU_TOWN_DISTRICTS: TownDistrictSpec[] = [
  {
    id: 'fishery-jiuzhaigou',
    key: 'jiuzhaigou',
    kind: 'construction',
    name: '四川 · 九寨沟钓场',
    shortName: '九寨彩池',
    emoji: '💧',
    flag: '🇨🇳',
    region: '🇨🇳 四川 · 阿坝九寨沟',
    coordinates: '33.2°N, 103.9°E',
    climateLabel: '孔雀蓝钙华彩池 · 山谷薄雾',
    mascotOutfit: '🎩 藏式红檐毡帽小 Biu',
    boatLabel: '🛶 彩绘藏风木舟',
    tagline: '珍珠滩叠水瀑布 · 五彩经幡亭与秋日彩林',
    description:
      '孔雀蓝与翡翠绿交织的童话钙华玻璃彩池：金黄浅埂与水底沉木历历可见，珍珠滩叠水倾泻而下，藏式彩绘木栈道穿行红枫金桦秋林，还有探头围观的呆萌小熊猫！',
    mapX: 51.4,
    mapY: 48.6,
    worldMapX: 73.6,
    worldMapY: 35.5,
    x: 0,
    z: 0,
    radius: 5.8,
    peakHeight: 1.72,
    accentColor: '#06b6d4',
    biome: {
      shoreColor: '#dfb868',
      uplandColor: '#487d4a',
      waterShallow: '#4ef2d8',
      waterMid: '#0ea5b5',
      waterDeep: '#094f6b',
      causticColor: '#b9fff4',
      foamColor: '#effef9',
      skyZenith: '#3a82b8',
      skyHorizon: '#cfece6',
      fogDensity: 0.0056,
      sunColor: '#fff5d8',
      hemiSky: '#d4f4ef',
      hemiGround: '#1f6468',
      climateLabel: '孔雀蓝钙华彩池 · 山谷薄雾',
      lanternIntensity: 1.6,
      sunIntensity: 2.28,
      hemiIntensity: 0.78,
      exposure: 0.97,
      causticStrength: 0.45,
      foamRingStrength: 0.08,
      waveScale: 0.5,
      flowSpeed: [0.0, 0.36],
      cameraPreset: {
        azimuth: 0.14,
        polar: 1.0,
        distance: 25.0,
        targetX: 0.0,
        targetY: 1.65,
        targetZ: -0.8,
      },
      boatSpawn: [0.4, 6.4],
      boatHeading: Math.PI,
    },
    localFish: [
      { emoji: '🐟', name: '高原裸鲤', trait: '清澈钙华池高频巡游' },
      { emoji: '🐠', name: '翡翠虹鳟', trait: '叠水瀑布氧吧连竿' },
      { emoji: '🦊', name: '呆萌小熊猫', trait: '彩林岸边探头惊喜彩蛋' },
    ],
    localDecor: [
      { emoji: '💧', name: '钙华瀑布小景' },
      { emoji: '🎏', name: '五彩经幡木门' },
      { emoji: '🍁', name: '秋日彩林红枫' },
      { emoji: '🪵', name: '藏式彩绘木栈道' },
    ],
    progress: 100,
    plannedFeatures: [
      '珍珠滩阶梯钙华池水质折射，晴雨雾气越灵动，高价值深度思考鱼获越高',
      '泛舟彩绘藏风木舟漫游五花海，岸边偶遇呆萌小熊猫投喂互动彩蛋',
      '解锁钙华瀑布小景、五彩经幡门与秋日彩林红枫伴手礼，可带回西沙混搭',
    ],
    builderQuote: '珍珠滩彩池正式开竿迎客啦！戴好藏式毡帽，小熊猫陪你边赏红枫边钓高原裸鲤～',
    seedPrompt: '为 BIU 环球钓场「四川 · 九寨沟钓场」设计钙华玻璃彩池、高原裸鲤虹鳟垂钓与小熊猫彩蛋玩法',
  },
  {
    id: 'fishery-wuhan',
    key: 'wuhan',
    kind: 'construction',
    name: '湖北 · 武汉长江钓场',
    shortName: '武汉长江',
    emoji: '🌉',
    flag: '🇨🇳',
    region: '🇨🇳 湖北 · 武汉两江交汇',
    coordinates: '30.5°N, 114.3°E',
    climateLabel: '苍青开阔江潮 · 江城落日霓虹',
    mascotOutfit: '🧢 渔夫帽墨镜小 Biu',
    boatLabel: '⛴️ 复古长江小轮渡',
    tagline: '黄鹤楼 · 武大樱花 · 长江大桥与鹦鹉洲橙红长虹',
    description:
      '大江大湖的武汉三镇全景：蛇山黄鹤楼金顶飞檐与珞珈山武大樱花大道隔坡呼应，双层长江大桥上跑双层巴士下跑绿皮小火车，汉口江汉关钟楼、知音号游轮与汉阳晴川阁、户部巷热干面分列两岸，远望水墨青山、国际橘红鹦鹉洲大桥与龟山电视塔，江心跃出微笑江豚！',
    mapX: 64.4,
    mapY: 54.0,
    worldMapX: 76.4,
    worldMapY: 37.2,
    x: 0,
    z: 0,
    radius: 5.9,
    peakHeight: 1.7,
    accentColor: '#f97316',
    biome: {
      shoreColor: '#a6a08f',
      uplandColor: '#568d5c',
      waterShallow: '#58b8b8',
      waterMid: '#247f94',
      waterDeep: '#124663',
      causticColor: '#c9f3f2',
      foamColor: '#f2fafc',
      skyZenith: '#2e84cf',
      skyHorizon: '#cbe7f4',
      fogDensity: 0.0042,
      sunColor: '#fff6e2',
      hemiSky: '#d6eefc',
      hemiGround: '#2f5c6e',
      climateLabel: '澄澈晴空碧江 · 两江落日与江城夜景',
      lanternIntensity: 1.15,
      sunIntensity: 2.38,
      hemiIntensity: 0.9,
      exposure: 1.0,
      causticStrength: 0.28,
      foamRingStrength: 0.16,
      waveScale: 0.46,
      flowSpeed: [1.35, 0.18],
      cameraPreset: {
        azimuth: 0.16,
        polar: 1.08,
        distance: 32.5,
        targetX: 0.0,
        targetY: 2.3,
        targetZ: 0.0,
      },
      boatSpawn: [-0.8, 8.6],
      boatHeading: 2.95,
    },
    localFish: [
      { emoji: '🐟', name: '长江武昌鱼', trait: '江城名产高频稳收' },
      { emoji: '🐠', name: '江心大青鱼 / 翘嘴', trait: '大桥急流大物爆护' },
      { emoji: '🐬', name: '微笑江豚跃水', trait: '钓遇触发保护放归勋章' },
    ],
    localDecor: [
      { emoji: '🏯', name: '迷你黄鹤楼灯座' },
      { emoji: '🌸', name: '武大樱花牌坊小景' },
      { emoji: '🍜', name: '户部巷热干面小推车' },
      { emoji: '🌉', name: '鹦鹉洲橙红大桥模型' },
    ],
    progress: 100,
    plannedFeatures: [
      '黄鹤楼、武大樱花大道、江汉关钟楼、晴川阁与知音号齐聚武汉三镇，日落与两江灯光秀轮替',
      '乘双层白绿复古长江小轮渡穿梭大桥与江心，看绿皮小火车、双层巴士同框与微笑江豚跃水',
      '远眺水墨远山、国际橘红鹦鹉洲长江大桥与龟山电视塔，户部巷热干面烟火气拉满',
    ],
    builderQuote: '黄鹤楼、武大樱花、江汉关与鹦鹉洲大桥全齐啦！坐上复古小轮渡，来碗户部巷热干面看江豚跃水吧～',
    seedPrompt: '为 BIU 环球钓场「湖北 · 武汉长江钓场」设计黄鹤楼江景、微笑江豚保护放归勋章与长江小轮渡玩法',
  },
  {
    id: 'fishery-duanqiao',
    key: 'duanqiao',
    kind: 'construction',
    name: '杭州 · 断桥残雪钓场',
    shortName: '断桥残雪',
    emoji: '❄️',
    flag: '🇨🇳',
    region: '🇨🇳 浙江 · 杭州西湖',
    coordinates: '30.3°N, 120.1°E',
    climateLabel: '淡墨青碧静水 · 江南慢飘细雪',
    mascotOutfit: '🎋 宋风斗笠小 Biu',
    boatLabel: '🛶 江南手摇乌篷画舫',
    tagline: '半雪半青断桥石拱 · 三潭印月发光石塔与傲雪红梅',
    description:
      '水墨宋韵的西湖冬日绝景：向阳青石与背阴残雪交错断桥石拱，远景雷峰塔剪影入雾，水中三潭印月石塔泛起暖光，红梅傲雪盛开、残荷旁成双鸳鸯悠然划水。',
    mapX: 71.6,
    mapY: 54.4,
    worldMapX: 77.9,
    worldMapY: 37.4,
    x: 0,
    z: 0,
    radius: 5.8,
    peakHeight: 1.66,
    accentColor: '#93c5fd',
    biome: {
      shoreColor: '#8e9ba8',
      uplandColor: '#dce8f0',
      waterShallow: '#80cbc0',
      waterMid: '#3a8485',
      waterDeep: '#194954',
      causticColor: '#dbf6f2',
      foamColor: '#f7fcff',
      skyZenith: '#7896ac',
      skyHorizon: '#e2eef4',
      fogDensity: 0.0062,
      sunColor: '#f6f3e8',
      hemiSky: '#dfeef5',
      hemiGround: '#325a60',
      climateLabel: '淡墨青碧静水 · 江南慢飘细雪',
      lanternIntensity: 2.15,
      sunIntensity: 2.02,
      hemiIntensity: 0.82,
      exposure: 0.98,
      causticStrength: 0.12,
      foamRingStrength: 0.04,
      waveScale: 0.42,
      flowSpeed: [0.12, 0.08],
      cameraPreset: {
        azimuth: 0.1,
        polar: 1.12,
        distance: 25.2,
        targetX: 0.0,
        targetY: 1.5,
        targetZ: -0.3,
      },
      boatSpawn: [-0.2, 5.4],
      boatHeading: Math.PI,
    },
    localFish: [
      { emoji: '🎏', name: '西湖红白锦鲤', trait: '断桥静水幸运连竿' },
      { emoji: '🐟', name: '宋嫂鳜鱼', trait: '细雪慢飘品质加成' },
      { emoji: '🦆', name: '残荷成双鸳鸯', trait: '西湖诗意双栖彩蛋' },
    ],
    localDecor: [
      { emoji: '🏮', name: '三潭印月石灯' },
      { emoji: '🌺', name: '傲雪红梅盆景' },
      { emoji: '🕯️', name: '宋韵石灯笼' },
      { emoji: '🛶', name: '江南乌篷画舫' },
    ],
    progress: 100,
    plannedFeatures: [
      '江南细雪与晨雾水墨氛围：漫天飞雪时点亮水中三潭印月石灯，沉淀深度长文鱼获',
      '手摇乌篷画舫穿行断桥残雪与残荷鸳鸯群，独享宋风静谧慢钓节奏',
      '三潭印月石灯、傲雪红梅与宋韵石灯笼限定伴手礼可自由摆放到西沙主岛',
    ],
    builderQuote: '西湖断桥残雪雅集正式开竿！戴好宋风斗笠，泛舟穿桥洞、赏红梅与成双鸳鸯吧～',
    seedPrompt: '为 BIU 环球钓场「杭州 · 断桥残雪钓场」设计西湖细雪水墨氛围、三潭印月夜灯与乌篷画舫玩法',
  },
  {
    id: 'fishery-huanghe',
    key: 'huanghe',
    kind: 'construction',
    name: '陕晋 · 黄河钓场',
    shortName: '黄河壶口',
    emoji: '🐉',
    flag: '🇨🇳',
    region: '🇨🇳 陕西 / 山西 · 黄河大河湾',
    coordinates: '36.1°N, 110.4°E',
    climateLabel: '琥珀熔金奔腾水 · 壶口水雾彩虹',
    mascotOutfit: '🧣 白羊肚手巾小 Biu',
    boatLabel: '🛟 非遗羊皮筏子',
    tagline: '壶口瀑布阶梯跌水 · 旋转黄河古水车与鲤鱼跃龙门',
    description:
      '气势磅礴的母亲河熔金峡谷：红褐黄土崖壁间壶口瀑布奔涌生虹，巨型木质黄河古水车吱呀旋转，红灯笼窑洞守望龙门石牌坊，金鳞红尾黄河大鲤鱼凌空跃龙门！',
    mapX: 59.5,
    mapY: 42.8,
    worldMapX: 75.2,
    worldMapY: 33.6,
    x: 0,
    z: 0,
    radius: 5.9,
    peakHeight: 1.8,
    accentColor: '#f59e0b',
    biome: {
      shoreColor: '#c98045',
      uplandColor: '#a85a2d',
      waterShallow: '#f2bc52',
      waterMid: '#c68024',
      waterDeep: '#7a4412',
      causticColor: '#ffeaa8',
      foamColor: '#fff6da',
      skyZenith: '#467cb8',
      skyHorizon: '#f6d49f',
      fogDensity: 0.0046,
      sunColor: '#ffdc8f',
      hemiSky: '#ffe4ba',
      hemiGround: '#6b421c',
      climateLabel: '琥珀熔金奔腾水 · 壶口水雾彩虹',
      lanternIntensity: 2.35,
      sunIntensity: 2.48,
      hemiIntensity: 0.84,
      exposure: 1.0,
      causticStrength: 0.28,
      foamRingStrength: 0.14,
      waveScale: 1.15,
      flowSpeed: [0.0, 2.2],
      cameraPreset: {
        azimuth: 0.22,
        polar: 1.06,
        distance: 29.0,
        targetX: 0.0,
        targetY: 2.1,
        targetZ: -1.0,
      },
      boatSpawn: [0.0, 6.2],
      boatHeading: Math.PI,
    },
    localFish: [
      { emoji: '🐉', name: '金鳞黄河大鲤鱼', trait: '定时触发「鲤鱼跃龙门」奇观' },
      { emoji: '🐟', name: '黄河大鲶鱼', trait: '深潭急流重量级大物' },
      { emoji: '👑', name: '赤尾龙门鱼王', trait: '壶口彩虹传说鱼王' },
    ],
    localDecor: [
      { emoji: '🎡', name: '旋转黄河古水车' },
      { emoji: '⛩️', name: '跃龙门石牌坊' },
      { emoji: '🛟', name: '非遗羊皮筏子' },
      { emoji: '🏮', name: '陕北红灯笼窑洞' },
    ],
    progress: 100,
    plannedFeatures: [
      '「鲤鱼跃龙门」定时奇观事件：金鳞大鲤鱼飞跃壶口彩虹时提竿触发传说升阶',
      '乘坐非遗羊皮筏子顺流飘荡黄土峡谷，巨型古水车带动自动挂机提效',
      '解锁旋转古水车、跃龙门牌坊与羊皮筏子非遗伴手礼',
    ],
    builderQuote: '黄河壶口大峡谷豪迈开竿啦！扎紧白羊肚手巾，乘舟看金鳞大鲤鱼腾空跃龙门！',
    seedPrompt: '为 BIU 环球钓场「陕晋 · 黄河钓场」设计鲤鱼跃龙门传说事件、非遗羊皮筏子与壶口彩虹古水车玩法',
  },
  {
    id: 'fishery-sailimu',
    key: 'sailimu',
    kind: 'construction',
    name: '新疆 · 赛里木湖钓场',
    shortName: '赛里木湖',
    emoji: '💎',
    flag: '🇨🇳',
    region: '🇨🇳 新疆 · 博尔塔拉天山',
    coordinates: '44.6°N, 81.2°E',
    climateLabel: '蓝宝石镜面圣湖 · 天山雪峰野花',
    mascotOutfit: '🧢 新疆花帽小 Biu',
    boatLabel: '⛵ 高原轻舟',
    tagline: '大西洋最后一滴眼泪 · 哈萨克毡房与白天鹅圣湖',
    description:
      '纯净得令人屏息的“大西洋最后一滴眼泪”：蓝宝石镜面湖水倒映天山雪峰，草原盛放金黄野花与苍翠天山云杉，白色哈萨克毡房与 S 弯木栈道灯塔旁，白天鹅优雅划水。',
    mapX: 23.0,
    mapY: 25.8,
    worldMapX: 67.3,
    worldMapY: 28.0,
    x: 0,
    z: 0,
    radius: 5.9,
    peakHeight: 1.78,
    accentColor: '#38bdf8',
    biome: {
      shoreColor: '#d0be8e',
      uplandColor: '#679c4c',
      waterShallow: '#48c8fa',
      waterMid: '#126cd8',
      waterDeep: '#072f85',
      causticColor: '#c4f1ff',
      foamColor: '#ffffff',
      skyZenith: '#1665cc',
      skyHorizon: '#bfe6ff',
      fogDensity: 0.003,
      sunColor: '#fff9e8',
      hemiSky: '#d2f0ff',
      hemiGround: '#1a589c',
      climateLabel: '蓝宝石镜面圣湖 · 天山雪峰野花',
      lanternIntensity: 1.55,
      sunIntensity: 2.62,
      hemiIntensity: 0.76,
      exposure: 0.96,
      causticStrength: 0.16,
      foamRingStrength: 0.04,
      waveScale: 0.38,
      flowSpeed: [0.14, -0.06],
      cameraPreset: {
        azimuth: -0.16,
        polar: 1.15,
        distance: 23.6,
        targetX: 0.0,
        targetY: 1.4,
        targetZ: 0.5,
      },
      boatSpawn: [-0.8, 6.4],
      boatHeading: Math.PI * 0.9,
    },
    localFish: [
      { emoji: '🐟', name: '赛里木湖高白鲑', trait: '冰川冷水银白透亮名鱼' },
      { emoji: '🐠', name: '天山金鳟', trait: 'S 弯灯塔晴空高产' },
      { emoji: '🦢', name: '圣湖白天鹅', trait: '镜面湖优雅游弋彩蛋' },
    ],
    localDecor: [
      { emoji: '⛺', name: '哈萨克毡房暖灯' },
      { emoji: '🦢', name: '天鹅湖白玉石雕' },
      { emoji: '❄️', name: '蓝冰气泡水晶球' },
      { emoji: '🗼', name: 'S 弯环湖灯塔' },
    ],
    progress: 100,
    plannedFeatures: [
      '极净高原晴空与冬夜蓝冰气泡奇观，夜海模式下湖面浮现梦幻发光冰泡',
      '哈萨克毡房营地与 S 弯木栈道观景台，伴随白天鹅群静心垂钓高白鲑',
      '解锁哈萨克毡房灯、蓝冰水晶球与新疆花帽限定装扮伴手礼',
    ],
    builderQuote: '大西洋最后一滴眼泪正式迎客啦！戴上新疆花帽，与白天鹅同游蓝宝石圣湖开竿吧～',
    seedPrompt: '为 BIU 环球钓场「新疆 · 赛里木湖钓场」设计高白鲑天山金鳟垂钓、白天鹅生态与冬夜蓝冰气泡玩法',
  },
]

/** 🌍 全球航图海外远航迷雾预告钓场（V2–V3 分季揭雾，点击弹出探索预告） */
export const OVERSEAS_FOG_FISHERIES: readonly OverseasFogFisherySpec[] = [
  {
    id: 'fog-setouchi',
    name: '日本 · 濑户内海樱花渔港',
    shortName: '濑户内海',
    emoji: '⛩️',
    flag: '🇯🇵',
    region: '🇯🇵 日本 · 濑户内海',
    coordinates: '34.3°N, 133.2°E',
    climateLabel: '春樱蔚蓝海 · 落樱纷飞',
    teaser: '海上朱红大鸟居、满开吉野樱吹雪与蓝鳍金枪鱼祭典渔港，海外远航首站筹划中。',
    unlockHint: '累计留鱼 10 条或解锁国内 3 座钓场揭开迷雾',
    worldMapX: 83.3,
    worldMapY: 34.0,
    accentColor: '#f472b6',
  },
  {
    id: 'fog-lofoten',
    name: '挪威 · 罗弗敦极光峡湾',
    shortName: '罗弗敦极光湾',
    emoji: '🌌',
    flag: '🇳🇴',
    region: '🇳🇴 挪威 · 北极圈',
    coordinates: '68.2°N, 14.5°E',
    climateLabel: '北极光幕 · 冰海鳕鱼',
    teaser: '北纬 68° 翡翠极光幕、红木高脚渔屋与巡游深海虎鲸的奇观钓场。',
    unlockHint: '捕获 1 条传说鱼王解锁北极圈航线',
    worldMapX: 50.1,
    worldMapY: 12.4,
    accentColor: '#38bdf8',
  },
  {
    id: 'fog-santorini',
    name: '希腊 · 圣托里尼爱琴海崖港',
    shortName: '圣托里尼',
    emoji: '🏛️',
    flag: '🇬🇷',
    region: '🇬🇷 希腊 · 爱琴海',
    coordinates: '36.4°N, 25.4°E',
    climateLabel: '宝石蓝爱琴海 · 白崖风车',
    teaser: '悬崖蓝顶白教堂、白帆爱琴海风车与地中海章鱼寻宝暗礁。',
    unlockHint: '点亮地中海航海图签揭开迷雾',
    worldMapX: 53.0,
    worldMapY: 33.5,
    accentColor: '#60a5fa',
  },
  {
    id: 'fog-floridakeys',
    name: '美国 · 佛罗里达落日海明威港',
    shortName: '佛罗里达礁岛',
    emoji: '⛵',
    flag: '🇺🇸',
    region: '🇺🇸 美国 · 佛罗里达',
    coordinates: '24.6°N, 81.8°W',
    climateLabel: '加勒比落日海 · 大蓝枪鱼',
    teaser: '红白螺旋灯塔、复古飞桥海钓游艇与跃浪大西洋蓝枪鱼挑战赛。',
    unlockHint: '跨大西洋远洋航线（V2 季揭雾）',
    worldMapX: 24.9,
    worldMapY: 41.1,
    accentColor: '#f59e0b',
  },
  {
    id: 'fog-alaska',
    name: '美国 · 阿拉斯加基奈河',
    shortName: '阿拉斯加基奈河',
    emoji: '🐻',
    flag: '🇺🇸',
    region: '🇺🇸 美国 · 阿拉斯加',
    coordinates: '60.5°N, 151.0°W',
    climateLabel: '冰川鲑鱼河 · 棕熊蹭鱼',
    teaser: '帝王鲑洄游季与河岸憨态可掬的阿拉斯加棕熊蹭鱼奇遇。',
    unlockHint: '北太平洋远航季（V3 季揭雾）',
    worldMapX: 8.8,
    worldMapY: 17.6,
    accentColor: '#34d399',
  },
  {
    id: 'fog-iceland',
    name: '冰岛 · 维克黑沙滩',
    shortName: '冰岛黑沙滩',
    emoji: '🌋',
    flag: '🇮🇸',
    region: '🇮🇸 冰岛 · 北大西洋',
    coordinates: '64.0°N, 19.0°W',
    climateLabel: '玄武岩黑沙 · 火山温泉海',
    teaser: '柱状玄武岩峭壁、海鹦栖息地与北大西洋火山暖流神秘鱼群。',
    unlockHint: '北大西洋极地航线（V3 季揭雾）',
    worldMapX: 41.8,
    worldMapY: 15.3,
    accentColor: '#a78bfa',
  },
  {
    id: 'fog-gbr',
    name: '澳大利亚 · 大堡礁凯恩斯',
    shortName: '大堡礁',
    emoji: '🪸',
    flag: '🇦🇺',
    region: '🇦🇺 澳大利亚 · 珊瑚海',
    coordinates: '17.0°S, 146.5°E',
    climateLabel: '南半球珊瑚海 · 巨型苏眉',
    teaser: '连绵千里的七彩珊瑚堡礁、绿海龟与巨型黑枪鱼深海钓场。',
    unlockHint: '南半球珊瑚航线（V2 季揭雾）',
    worldMapX: 85.3,
    worldMapY: 68.3,
    accentColor: '#2dd4bf',
  },
] as const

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

export interface ResolvedWorldAtmosphere {
  skyZenith: string
  skyHorizon: string
  fogDensity: number
  sunColor: string
  sunIntensity: number
  sunDir: [number, number, number]
  hemiSky: string
  hemiGround: string
  hemiIntensity: number
  waterShallow: string
  waterMid: string
  waterDeep: string
  foamColor: string
  causticColor: string
  lanternIntensity: number
  exposure: number
  starOpacity: number
  causticStrength: number
  foamRingStrength: number
  waveScale: number
  flowSpeed: [number, number]
}

function parseHexRgb(hex: string): [number, number, number] {
  const clean = hex.startsWith('#') ? hex.slice(1) : hex
  const full =
    clean.length === 3
      ? `${clean[0]}${clean[0]}${clean[1]}${clean[1]}${clean[2]}${clean[2]}`
      : clean
  const n = Number.parseInt(full.slice(0, 6), 16)
  if (!Number.isFinite(n)) return [128, 128, 128]
  return [(n >> 16) & 255, (n >> 8) & 255, n & 255]
}

function mixHexColor(a: string, b: string, t: number): string {
  const k = t < 0 ? 0 : t > 1 ? 1 : t
  const [ar, ag, ab] = parseHexRgb(a)
  const [br, bg, bb] = parseHexRgb(b)
  const r = Math.round(ar + (br - ar) * k)
  const g = Math.round(ag + (bg - ag) * k)
  const bl = Math.round(ab + (bb - ab) * k)
  return `#${((1 << 24) | (r << 16) | (g << 8) | bl).toString(16).slice(1)}`
}

/** 结合当前昼夜情绪与区域钓场 Biome 覆写，解析无缝一致的天空、雾效、光照与水体调色板 */
export function resolveWorldAtmosphere(
  mood: WorldMood,
  biome?: FisheryBiomeOverride | null,
): ResolvedWorldAtmosphere {
  const base = WORLD_MOODS[mood]
  if (!biome) {
    return {
      skyZenith: base.skyZenith,
      skyHorizon: base.skyHorizon,
      fogDensity: base.fogDensity,
      sunColor: base.sunColor,
      sunIntensity: base.sunIntensity,
      sunDir: base.sunDir,
      hemiSky: base.hemiSky,
      hemiGround: base.hemiGround,
      hemiIntensity: base.hemiIntensity,
      waterShallow: base.waterShallow,
      waterMid: base.waterMid,
      waterDeep: base.waterDeep,
      foamColor: base.foamColor,
      causticColor: base.causticColor,
      lanternIntensity: base.lanternIntensity,
      exposure: base.exposure,
      starOpacity: mood === 'night' ? 0.9 : 0,
      causticStrength: 1.0,
      foamRingStrength: 1.0,
      waveScale: 1.0,
      flowSpeed: [0, 0],
    }
  }

  const biomeFog = biome.fogDensity ?? base.fogDensity
  const waterStyle = {
    causticStrength: biome.causticStrength ?? 1.0,
    foamRingStrength: biome.foamRingStrength ?? 1.0,
    waveScale: biome.waveScale ?? 1.0,
    flowSpeed: (biome.flowSpeed ?? [0, 0]) as [number, number],
  }

  if (mood === 'atoll') {
    return {
      skyZenith: biome.skyZenith,
      skyHorizon: biome.skyHorizon,
      fogDensity: biomeFog,
      sunColor: biome.sunColor,
      sunIntensity: biome.sunIntensity ?? base.sunIntensity,
      sunDir: base.sunDir,
      hemiSky: biome.hemiSky,
      hemiGround: biome.hemiGround,
      hemiIntensity: biome.hemiIntensity ?? base.hemiIntensity,
      waterShallow: biome.waterShallow,
      waterMid: biome.waterMid,
      waterDeep: biome.waterDeep,
      foamColor: biome.foamColor,
      causticColor: biome.causticColor,
      lanternIntensity: biome.lanternIntensity ?? base.lanternIntensity,
      exposure: biome.exposure ?? base.exposure,
      starOpacity: biome.starOpacity ?? 0,
      ...waterStyle,
    }
  }

  if (mood === 'sunset') {
    return {
      skyZenith: mixHexColor(biome.skyZenith, base.skyZenith, 0.45),
      skyHorizon: mixHexColor(biome.skyHorizon, base.skyHorizon, 0.5),
      fogDensity: biomeFog * 0.55 + base.fogDensity * 0.45,
      sunColor: mixHexColor(biome.sunColor, base.sunColor, 0.55),
      sunIntensity: (biome.sunIntensity ?? base.sunIntensity) * 0.45 + base.sunIntensity * 0.55,
      sunDir: base.sunDir,
      hemiSky: mixHexColor(biome.hemiSky, base.hemiSky, 0.5),
      hemiGround: mixHexColor(biome.hemiGround, base.hemiGround, 0.45),
      hemiIntensity: (biome.hemiIntensity ?? base.hemiIntensity) * 0.4 + base.hemiIntensity * 0.6,
      waterShallow: mixHexColor(biome.waterShallow, base.waterShallow, 0.35),
      waterMid: mixHexColor(biome.waterMid, base.waterMid, 0.35),
      waterDeep: mixHexColor(biome.waterDeep, base.waterDeep, 0.35),
      foamColor: mixHexColor(biome.foamColor, base.foamColor, 0.45),
      causticColor: mixHexColor(biome.causticColor, base.causticColor, 0.45),
      lanternIntensity: Math.max(base.lanternIntensity, biome.lanternIntensity ?? 0),
      exposure: base.exposure,
      starOpacity: (biome.starOpacity ?? 0) * 0.45,
      ...waterStyle,
    }
  }

  // mood === 'night': 保留各钓场标志性深水色相，同时保留荧光夜海的生物发光浪花与焦散！
  return {
    skyZenith: mixHexColor(biome.skyZenith, base.skyZenith, 0.72),
    skyHorizon: mixHexColor(biome.skyHorizon, base.skyHorizon, 0.68),
    fogDensity: Math.max(base.fogDensity, biomeFog * 0.85),
    sunColor: mixHexColor(biome.sunColor, base.sunColor, 0.72),
    sunIntensity: base.sunIntensity,
    sunDir: base.sunDir,
    hemiSky: mixHexColor(biome.hemiSky, base.hemiSky, 0.65),
    hemiGround: mixHexColor(biome.hemiGround, base.hemiGround, 0.7),
    hemiIntensity: base.hemiIntensity,
    waterShallow: mixHexColor(biome.waterShallow, base.waterShallow, 0.55),
    waterMid: mixHexColor(biome.waterMid, base.waterMid, 0.58),
    waterDeep: mixHexColor(biome.waterDeep, base.waterDeep, 0.62),
    foamColor: mixHexColor(biome.foamColor, base.foamColor, 0.76),
    causticColor: mixHexColor(biome.causticColor, base.causticColor, 0.78),
    lanternIntensity: Math.max(base.lanternIntensity, biome.lanternIntensity ?? 0),
    exposure: base.exposure,
    starOpacity: Math.max(0.9, biome.starOpacity ?? 0),
    ...waterStyle,
  }
}

export const WORLD_CELL_X = 28.5
export const WORLD_CELL_Z = 24.0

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

/** 从当前池塘配置构建「🎣 灵池垂钓湾」独立场景的所有 3D 池塘岛屿与可开凿空沙洲（彻底清爽，不混入其他小镇建筑） */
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
    const radius = 6.8 + seed * 0.75
    islands.push({
      id: pond.id,
      kind: 'pond',
      archetype: archetypeForPond(pond.templateKey, pond.id),
      x,
      z,
      radius,
      shoalRadius: radius + 5.2,
      peakHeight: 1.7 + seed * 0.35,
      seed,
      gx: pos.gx,
      gz: pos.gz,
      accentColor: pond.accentColor || '#38bdf8',
    })
  }

  for (const slot of emptySlots) {
    const [x, z] = gridToWorld3D(slot)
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

  return { pondPositions, emptySlots, islands }
}

/** 构建单个「🚧 装修中」规划地点的独立居中 3D 施工现场布局 */
export function buildConstructionScenePlacements(district: TownDistrictSpec): IslandPlacement[] {
  const seed = hashUnit(district.id, 61)
  return [
    {
      id: district.id,
      kind: 'construction',
      archetype: 'harbour',
      landmarkKey: district.key,
      x: 0,
      z: 0,
      radius: district.radius,
      shoalRadius: district.radius + 4.8,
      peakHeight: district.peakHeight,
      seed,
      gx: 0,
      gz: 0,
      accentColor: district.accentColor,
    },
  ]
}

const FISHERY_RING_POSITIONS: readonly PondMapPos[] = [
  { gx: 1, gz: 0 },
  { gx: -1, gz: 0 },
  { gx: 0, gz: 1 },
  { gx: -1, gz: 1 },
  { gx: 1, gz: 1 },
  { gx: 0, gz: -1 },
  { gx: -1, gz: -1 },
  { gx: 1, gz: -1 },
  { gx: 2, gz: 0 },
  { gx: -2, gz: 0 },
]

/**
 * 构建任意中国钓场的 3D 场景群岛布局：
 * - `'xisha'`：100% 沿用西沙玻璃海原逻辑（`buildIslandPlacements`）；
 * - 其余 5 座中国名胜钓场：中心 `(0, 0)` 保留名胜主景节点，周围环绕格位排布本钓场独立池塘岛与最多 4 个可点击 `+` 空湖心洲/沙洲。
 */
export function buildFisheryScenePlacements(
  fisheryKey: FisheryKey,
  scenePonds: readonly PondConfig[],
): {
  pondPositions: Map<string, PondMapPos>
  emptySlots: PondMapPos[]
  islands: IslandPlacement[]
} {
  if (fisheryKey === 'xisha') {
    return buildIslandPlacements(scenePonds)
  }

  const dist = BIU_TOWN_DISTRICTS.find((d) => d.key === fisheryKey)
  if (!dist) {
    return buildIslandPlacements(scenePonds)
  }

  const islands: IslandPlacement[] = [...buildConstructionScenePlacements(dist)]
  const occupied = new Set<string>(['0,0'])
  const pondPositions = new Map<string, PondMapPos>()

  // 优先尊重有效且不与中央名胜 (0,0) 或其他池塘重叠的显式网格坐标
  for (const pond of scenePonds) {
    if (!pond.mapPos) continue
    const key = `${pond.mapPos.gx},${pond.mapPos.gz}`
    if (key === '0,0' || occupied.has(key)) continue
    occupied.add(key)
    pondPositions.set(pond.id, pond.mapPos)
  }

  // 缺失坐标或恰好位于 (0,0) / 发生碰撞的池塘，自动顺延到首个空闲环绕格位
  for (const pond of scenePonds) {
    if (pondPositions.has(pond.id)) continue
    let free = FISHERY_RING_POSITIONS.find((pos) => !occupied.has(`${pos.gx},${pos.gz}`))
    if (!free) {
      for (let r = 2; r <= 6 && !free; r += 1) {
        for (let gz = -r; gz <= r && !free; gz += 1) {
          for (let gx = -r; gx <= r && !free; gx += 1) {
            if (!occupied.has(`${gx},${gz}`)) {
              free = { gx, gz }
            }
          }
        }
      }
      free ??= { gx: pondPositions.size + 1, gz: 0 }
    }
    occupied.add(`${free.gx},${free.gz}`)
    pondPositions.set(pond.id, free)
  }

  for (const pond of scenePonds) {
    const pos = pondPositions.get(pond.id) ?? { gx: 1, gz: 0 }
    const [x, z] = gridToWorld3D(pos)
    const seed = hashUnit(pond.id, 31)
    const radius = 6.8 + seed * 0.75
    islands.push({
      id: pond.id,
      kind: 'pond',
      archetype: archetypeForPond(pond.templateKey, pond.id),
      x,
      z,
      radius,
      shoalRadius: radius + 5.2,
      peakHeight: 1.7 + seed * 0.35,
      seed,
      gx: pos.gx,
      gz: pos.gz,
      accentColor: pond.accentColor || dist.accentColor || '#38bdf8',
    })
  }

  // 选取最多 4 个避开 (0,0) 与已有池塘的可点击 '+' 空湖心洲/沙洲格位
  const slotMap = new Map<string, PondMapPos>()
  for (const candidate of FISHERY_RING_POSITIONS) {
    if (slotMap.size >= 4) break
    const key = `${candidate.gx},${candidate.gz}`
    if (!occupied.has(key) && !slotMap.has(key)) {
      slotMap.set(key, candidate)
    }
  }
  if (slotMap.size < 4) {
    const neighborOffsets: Array<[number, number]> = [
      [0, 1],
      [1, 0],
      [-1, 0],
      [0, -1],
      [1, -1],
      [-1, 1],
    ]
    for (const pos of pondPositions.values()) {
      if (slotMap.size >= 4) break
      for (const [dx, dz] of neighborOffsets) {
        if (slotMap.size >= 4) break
        const gx = pos.gx + dx
        const gz = pos.gz + dz
        if (Math.abs(gx) > 3 || Math.abs(gz) > 2) continue
        const key = `${gx},${gz}`
        if (!occupied.has(key) && !slotMap.has(key)) {
          slotMap.set(key, { gx, gz })
        }
      }
    }
  }

  const emptySlots = [...slotMap.values()].slice(0, 4)
  for (const slot of emptySlots) {
    const [x, z] = gridToWorld3D(slot)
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
      accentColor: dist.accentColor || '#34d399',
    })
  }

  return { pondPositions, emptySlots, islands }
}

// ============================================================================
// 共享解析地形高度场数学（零 Three.js / DOM 依赖，与 GLSL 着色器逐项完全等价）
// ============================================================================

export const SEABED_DEPTH = -14.0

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
      const drop = -(Math.abs(SEABED_DEPTH) - 1.50) * smoothstepNum(0.55, 2.25, q)
      h = shelf + drop
    }

    const islandElev = Math.max(0, h - SEABED_DEPTH)
    elev = smaxElev(elev, islandElev, 0.75)
  }

  const deepMask = 1 - smoothstepNum(0, 2.6, elev)
  const seabedWave =
    (Math.sin(x * 0.075 + 0.4) * Math.cos(z * 0.068 - 0.7) * 0.65 +
      Math.sin((x + z) * 0.042) * 0.48 +
      Math.cos((x - z) * 0.095 + 1.2) * 0.24) *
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
