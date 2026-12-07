/**
 * 灵池环礁 3D 大地图共享布局、光影主题配置与地形坐标纯函数（零 DOM 依赖）。
 * 供 3D 地形、海洋着色器、岛屿模型、交互视图与单元测试共同引用。
 */
import type { PondConfig, PondMapPos, PondTemplateKey } from '../shared/types.ts'

export type WorldMood = 'atoll' | 'sunset' | 'night'
export type IslandArchetype = 'harbour' | 'workshop' | 'shipyard'
export type TownLandmarkKey =
  | 'qiandaohu'
  | 'setouchi'
  | 'lofoten'
  | 'santorini'
  | 'floridakeys'

export type FisheryKey = 'maldives' | TownLandmarkKey

export type IslandScene =
  | { kind: 'fishing' }
  | { kind: 'construction'; districtId: string }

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
  tagline: string
  description: string
  /** 环球垂钓航海图归一化坐标（0–100 百分比） */
  mapX: number
  mapY: number
  /** 3D 场景参数 */
  x: number
  z: number
  radius: number
  peakHeight: number
  accentColor: string
  /** 区域地貌/水域/天空大气覆写 */
  biome: FisheryBiomeOverride
  /** 当地特色鱼种预览（3 种） */
  localFish: readonly FisheryLocalFishSpec[]
  /** 当地限定装扮规划（4 种） */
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

/** 马尔代夫珊瑚环礁旗舰钓场（当前唯一已开业核心钓场） */
export const FISHING_COVE_MAP_META = {
  id: 'fishing-cove',
  name: '马尔代夫 · 珊瑚环礁',
  shortName: '马尔代夫环礁',
  emoji: '🏝️',
  flag: '🇲🇻',
  region: '🇲🇻 马尔代夫 · 印度洋',
  coordinates: '4.17°N, 73.51°E',
  climateLabel: '阳光珊瑚礁 · 薄荷绿浅海',
  mascotOutfit: '👒 热带草帽小 Biu',
  tagline: '印度洋旗舰钓场 · AI 钓手挂机垂钓与海岛装扮',
  description:
    'BIU 环球航线当前唯一已开航的印度洋珊瑚环礁钓场：派出 3D 果冻小 Biu 钓手在薄荷绿浅海异步垂钓、提竿收菜沉淀知识，并用收获扩建和装扮你的群岛。',
  mapX: 65.9,
  mapY: 54.9,
  accentColor: '#34d399',
  localFish: [
    { emoji: '🐠', name: '蓝纹珊瑚鲷', trait: '浅海珊瑚礁高频咬钩' },
    { emoji: '🐡', name: '环礁星点鲀', trait: '双倍贝壳灵感掉落' },
    { emoji: '🦈', name: '月光礁鲨王', trait: '荧光夜海传说鱼王' },
  ] as readonly FisheryLocalFishSpec[],
  localDecor: [
    { emoji: '🌴', name: '海风椰林躺椅' },
    { emoji: '🛖', name: '珊瑚礁水上木屋' },
    { emoji: '🏮', name: '贝壳风铃栈桥灯' },
    { emoji: '👑', name: '传说鱼王金像' },
  ] as readonly FisheryLocalDecorSpec[],
} as const

/**
 * BIU 环球垂钓航海图 5 处真实世界特色钓场（当前处于勘探筹备中，点击世界地图即可启航进入独立区域地貌 3D 现场）
 */
export const BIU_TOWN_DISTRICTS: TownDistrictSpec[] = [
  {
    id: 'fishery-qiandaohu',
    key: 'qiandaohu',
    kind: 'construction',
    name: '千岛湖 · 烟雨江南湾',
    shortName: '烟雨千岛湖',
    emoji: '🏮',
    flag: '🇨🇳',
    region: '🇨🇳 中国 · 浙江',
    coordinates: '29.6°N, 119.0°E',
    climateLabel: '烟雨青碧湖 · 江南晨雾',
    mascotOutfit: '🎋 竹编斗笠小 Biu',
    tagline: '徽派水榭 · 青竹细雨与乌篷慢钓',
    description:
      '群山叠翠、晨雾缭绕的江南淡水明珠：在青苔石岸与竹影垂柳间架起徽派马头墙水榭，摇着乌篷船静候千岛湖有机鳙鱼与烟雨锦鲤咬钩。',
    mapX: 77.3,
    mapY: 38.2,
    x: 0,
    z: 0,
    radius: 5.8,
    peakHeight: 1.68,
    accentColor: '#2dd4bf',
    biome: {
      shoreColor: '#7a8875',
      uplandColor: '#3d7850',
      waterShallow: '#66c9b4',
      waterMid: '#257d76',
      waterDeep: '#114449',
      causticColor: '#a7f3d0',
      foamColor: '#e7f7f2',
      skyZenith: '#6d99a4',
      skyHorizon: '#cfe4df',
      fogDensity: 0.0068,
      sunColor: '#f3f5e4',
      hemiSky: '#d4ece7',
      hemiGround: '#28594f',
      climateLabel: '烟雨青碧湖 · 江南晨雾',
      lanternIntensity: 1.65,
      sunIntensity: 2.05,
      hemiIntensity: 0.78,
      exposure: 0.96,
    },
    localFish: [
      { emoji: '🐟', name: '千岛有机鳙鱼', trait: '晨雾静水高重丰收' },
      { emoji: '🎏', name: '红白烟雨锦鲤', trait: '石桥荷池幸运连竿' },
      { emoji: '🐉', name: '碧潭青鳞王', trait: '江南细雨传说鱼王' },
    ],
    localDecor: [
      { emoji: '🏮', name: '徽派马头墙水榭' },
      { emoji: '🎋', name: '听雨翠竹林径' },
      { emoji: '🛶', name: '黑篷摇橹乌篷船' },
      { emoji: '🪷', name: '石拱桥荷花灯池' },
    ],
    progress: 35,
    plannedFeatures: [
      '晨雾烟雨天气联动：雨雾越浓，淡水大鱼与深度思考灵感咬钩率越高',
      '乌篷船慢速湖心巡航与茶歇挂机模式，边品龙井边异步收菜',
      '徽派马头墙水榭与翠竹庭院限定装扮套装全系列解锁',
    ],
    builderQuote: '竹脚手架刚搭上马头墙水榭！戴好斗笠，烟雨湖湾很快就能开竿品茶啦～',
    seedPrompt: '为 BIU 环球钓场「千岛湖 · 烟雨江南湾」设计江南晨雾淡水垂钓、乌篷船巡航与徽派庭院玩法',
  },
  {
    id: 'fishery-setouchi',
    key: 'setouchi',
    kind: 'construction',
    name: '濑户内海 · 樱花渔港',
    shortName: '濑户樱花港',
    emoji: '⛩️',
    flag: '🇯🇵',
    region: '🇯🇵 日本 · 濑户内海',
    coordinates: '34.3°N, 133.2°E',
    climateLabel: '春樱蔚蓝海 · 暖粉晴空',
    mascotOutfit: '🎌 和风头巾小 Biu',
    tagline: '海上大鸟居 · 落樱纷飞与真鲷渔港',
    description:
      '春风拂过澄澈湛蓝的濑户内海：朱红海上大鸟居矗立浅滩，吉野樱花瓣随海风飘落木造町家渔港，五彩鲤鱼旗在樱粉晴空下猎猎翻飞。',
    mapX: 83.3,
    mapY: 34.0,
    x: 0,
    z: 0,
    radius: 5.8,
    peakHeight: 1.66,
    accentColor: '#f472b6',
    biome: {
      shoreColor: '#dcd4c8',
      uplandColor: '#74a86e',
      waterShallow: '#5ec8e8',
      waterMid: '#2573b8',
      waterDeep: '#133a75',
      causticColor: '#c8f0ff',
      foamColor: '#fff5f8',
      skyZenith: '#5298dc',
      skyHorizon: '#f7d7e2',
      fogDensity: 0.0042,
      sunColor: '#fff0e0',
      hemiSky: '#ffe4ee',
      hemiGround: '#2c6294',
      climateLabel: '春樱蔚蓝海 · 暖粉晴空',
      lanternIntensity: 1.35,
      sunIntensity: 2.38,
      hemiIntensity: 0.72,
      exposure: 0.98,
    },
    localFish: [
      { emoji: '🐠', name: '濑户樱鲷', trait: '落樱飘舞品质飙升' },
      { emoji: '🐟', name: '蓝鳍金枪鱼', trait: '内海急流疾速大物' },
      { emoji: '🐡', name: '绯红真鲷王', trait: '海上鸟居传说鱼王' },
    ],
    localDecor: [
      { emoji: '⛩️', name: '海上朱红大鸟居' },
      { emoji: '🌸', name: '满开吉野樱花树' },
      { emoji: '🎏', name: '海风五彩鲤鱼旗' },
      { emoji: '🏮', name: '町家石灯笼栈桥' },
    ],
    progress: 28,
    plannedFeatures: [
      '樱吹雪季节事件：花瓣满天时触发「樱鲷暴走」高价值线索连竿加成',
      '濑户内海跳岛渡轮航线，串联多座艺术渔港主题知识池塘',
      '海上鸟居、石灯笼与五彩鲤鱼旗和风港町限定装扮收藏',
    ],
    builderQuote: '海上鸟居的朱红漆刚刷完第二遍！系紧和风头巾，等樱花满开就迎客啦～',
    seedPrompt: '为 BIU 环球钓场「濑户内海 · 樱花渔港」设计樱吹雪季事件、真鲷蓝鳍垂钓与和风港町体验',
  },
  {
    id: 'fishery-lofoten',
    key: 'lofoten',
    kind: 'construction',
    name: '罗弗敦 · 极光峡湾',
    shortName: '罗弗敦极光湾',
    emoji: '🌌',
    flag: '🇳🇴',
    region: '🇳🇴 挪威 · 北极圈',
    coordinates: '68.2°N, 14.5°E',
    climateLabel: '冰川深蓝峡湾 · 北极光幕',
    mascotOutfit: '🧶 红白毛线帽小 Biu',
    tagline: '北极圈极光 · 红木高脚渔屋与冰海鳕鱼',
    description:
      '深入北纬 68° 挪威罗弗敦群岛：皑皑雪峰与玄武岩峭壁环抱深钴蓝冰川峡湾，红木高脚渔屋亮起暖灯，绚丽翡翠北极光幕在星空下缓缓流淌。',
    mapX: 50.1,
    mapY: 12.4,
    x: 0,
    z: 0,
    radius: 5.9,
    peakHeight: 1.82,
    accentColor: '#38bdf8',
    biome: {
      shoreColor: '#434d5b',
      uplandColor: '#e7f1fb',
      waterShallow: '#3ba8c7',
      waterMid: '#165382',
      waterDeep: '#071e42',
      causticColor: '#6ef7df',
      foamColor: '#e2f4ff',
      skyZenith: '#0b1b3a',
      skyHorizon: '#24596f',
      fogDensity: 0.0046,
      sunColor: '#b6e3ff',
      hemiSky: '#5da7bd',
      hemiGround: '#102b47',
      climateLabel: '冰川深蓝峡湾 · 北极光幕',
      lanternIntensity: 3.1,
      sunIntensity: 1.45,
      hemiIntensity: 0.82,
      exposure: 1.02,
      starOpacity: 0.72,
    },
    localFish: [
      { emoji: '🐟', name: '北极回游真鳕', trait: '冰海深水稳定高产' },
      { emoji: '🐠', name: '红背峡湾三文鱼', trait: '寒流跃冰丰厚鱼获' },
      { emoji: '🐋', name: '极光虎鲸王', trait: '欧若拉夜空传说鱼王' },
    ],
    localDecor: [
      { emoji: '🏠', name: '挪威红木高脚渔屋' },
      { emoji: '🌌', name: '北极光幕观星台' },
      { emoji: '🌲', name: '覆雪北欧云杉林' },
      { emoji: '🧊', name: '鳕鱼晾架与浮冰群' },
    ],
    progress: 22,
    plannedFeatures: [
      '北极光爆发奇观：极光幕亮度拉满时大幅提升传说级长程深度鱼获概率',
      '挪威红木高脚渔屋（Rorbu）壁炉暖光工坊与鳕鱼干知识风干陈列架',
      '极地浮冰航道与虎鲸巡游生态，解锁全套北欧冰雪针织穿搭',
    ],
    builderQuote: '顶着大雪把红木高脚渔屋的暖灯接通啦！抬头看极光，鳕鱼架马上完工～',
    seedPrompt: '为 BIU 环球钓场「罗弗敦 · 极光峡湾」设计北极光爆发机制、深海鳕鱼垂钓与挪威高脚渔屋玩法',
  },
  {
    id: 'fishery-santorini',
    key: 'santorini',
    kind: 'construction',
    name: '圣托里尼 · 爱琴海崖港',
    shortName: '圣托里尼崖港',
    emoji: '🏛️',
    flag: '🇬🇷',
    region: '🇬🇷 希腊 · 爱琴海',
    coordinates: '36.4°N, 25.4°E',
    climateLabel: '爱琴海宝石蓝 · 洁白石灰岩',
    mascotOutfit: '⚓ 爱琴海水手小 Biu',
    tagline: '蓝顶白教堂 · 爱琴风车与三角梅崖港',
    description:
      '矗立在蓝宝石般爱琴海之上的纯净白崖港湾：层叠洁白石灰岩阶梯点缀炽烈三角梅花瀑，蓝顶教堂与白帆风车在清澈地中海艳阳下熠熠生辉。',
    mapX: 53.0,
    mapY: 33.5,
    x: 0,
    z: 0,
    radius: 5.8,
    peakHeight: 1.78,
    accentColor: '#60a5fa',
    biome: {
      shoreColor: '#b5aba0',
      uplandColor: '#ece5d8',
      waterShallow: '#3bc9ec',
      waterMid: '#1368cf',
      waterDeep: '#082f85',
      causticColor: '#bfefff',
      foamColor: '#ffffff',
      skyZenith: '#1e76d6',
      skyHorizon: '#b4e4ff',
      fogDensity: 0.0032,
      sunColor: '#fff9e6',
      hemiSky: '#cdeeff',
      hemiGround: '#1c5ea8',
      climateLabel: '爱琴海宝石蓝 · 洁白石灰岩',
      lanternIntensity: 0.7,
      sunIntensity: 2.68,
      hemiIntensity: 0.74,
      exposure: 0.95,
    },
    localFish: [
      { emoji: '🐟', name: '爱琴海鲈鱼', trait: '澄澈碧海高频稳产' },
      { emoji: '🐙', name: '地中海紫冠章鱼', trait: '岩崖暗礁稀有寻宝' },
      { emoji: '🐬', name: '蔚蓝海神鱼王', trait: '蓝顶钟楼传说鱼王' },
    ],
    localDecor: [
      { emoji: '🏛️', name: '悬崖蓝顶白教堂' },
      { emoji: '🌀', name: '白帆爱琴海风车' },
      { emoji: '🌺', name: '三角梅石阶花瀑' },
      { emoji: '⛱️', name: '蓝白条纹海岸阳伞' },
    ],
    progress: 18,
    plannedFeatures: [
      '爱琴海白帆风车阵动能加成：海风驱动自动巡检与跨池塘知识整理',
      '悬崖石阶露天咖啡露台与蓝白海港图鉴陈列馆',
      '地中海章鱼寻宝暗礁机制与水手小 Biu 航海徽章体系',
    ],
    builderQuote: '蓝顶教堂刚刷上纯正爱琴海钴蓝，风车白帆也试转成功啦！敬请期待～',
    seedPrompt: '为 BIU 环球钓场「圣托里尼 · 爱琴海崖港」设计爱琴海风车自动巡检、岩礁章鱼寻宝与蓝白崖港体验',
  },
  {
    id: 'fishery-floridakeys',
    key: 'floridakeys',
    kind: 'construction',
    name: '佛罗里达 · 落日海明威港',
    shortName: '佛罗里达落日港',
    emoji: '⛵',
    flag: '🇺🇸',
    region: '🇺🇸 美国 · 佛罗里达礁岛',
    coordinates: '24.6°N, 81.8°W',
    climateLabel: '加勒比落日海 · 珊瑚金沙洲',
    mascotOutfit: '🥽 墨镜船长小 Biu',
    tagline: '红白灯塔 · 复古海钓游艇与大蓝枪鱼',
    description:
      '暖金琥珀落日倾洒加勒比珊瑚沙洲：红白螺旋礁岛灯塔旋转金色光柱，复古海明威飞桥海钓艇整装待发，银蓝大枪鱼在夕阳浪尖跃出完美弧线。',
    mapX: 24.9,
    mapY: 41.1,
    x: 0,
    z: 0,
    radius: 5.8,
    peakHeight: 1.64,
    accentColor: '#f59e0b',
    biome: {
      shoreColor: '#ebd0a0',
      uplandColor: '#6ba84f',
      waterShallow: '#56d8c3',
      waterMid: '#1e869c',
      waterDeep: '#173a63',
      causticColor: '#ffe0a3',
      foamColor: '#fff3de',
      skyZenith: '#4b5390',
      skyHorizon: '#f7a974',
      fogDensity: 0.0044,
      sunColor: '#ffbe73',
      hemiSky: '#ffd4a8',
      hemiGround: '#3b4b63',
      climateLabel: '加勒比落日海 · 珊瑚金沙洲',
      lanternIntensity: 2.35,
      sunIntensity: 2.42,
      hemiIntensity: 0.88,
      exposure: 1.02,
    },
    localFish: [
      { emoji: '🐠', name: '霓虹金绿鬼头刀', trait: '外海拖钓疾速连击' },
      { emoji: '🐟', name: '礁岛银鳞大海鲢', trait: '夕阳浅滩跃水爆仓' },
      { emoji: '🗡️', name: '大西洋蓝枪鱼王', trait: '海明威港传说鱼王' },
    ],
    localDecor: [
      { emoji: '🗼', name: '红白螺旋礁岛灯塔' },
      { emoji: '🛥️', name: '复古飞桥海钓游艇' },
      { emoji: '🌴', name: '夕阳椰影称鱼木架' },
      { emoji: '🦜', name: '码头鹈鹕暖灯桩' },
    ],
    progress: 15,
    plannedFeatures: [
      '深海大物挑战赛：驾驶海钓艇出海追逐高难度长程大蓝枪鱼（Epic/Legendary 任务）',
      '码头称鱼龙门架与传奇渔获排行榜，记录每条大鱼的体重与战绩',
      '红白灯塔旋转光束导航与加勒比落日音乐酒吧装扮',
    ],
    builderQuote: '红白灯塔的旋转光束调好啦！墨镜戴稳，大蓝枪鱼就在前头跃出水面呢～',
    seedPrompt: '为 BIU 环球钓场「佛罗里达 · 落日海明威港」设计大蓝枪鱼深海大物挑战赛、飞桥游艇拖钓与码头称鱼榜',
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
    }
  }

  const biomeFog = biome.fogDensity ?? base.fogDensity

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
