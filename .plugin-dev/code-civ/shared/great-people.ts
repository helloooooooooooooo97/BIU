/** 《文明：代码》5 大职业 × 25 位伟人图鉴与微缩奇观视觉映射（严格对齐 visual_design_spec.md）。 */
import type { BuildingStyleKey, CivUnitRole } from './types.ts'

export type GreatPersonPropKind =
  | 'iphone'
  | 'wechat-bubbles'
  | 'yc-badge'
  | 'risk-compass'
  | 'airbnb-house'
  | 'metal-tablet'
  | 'braun-grid'
  | 'norman-door'
  | 'figma-blocks'
  | 'origami-cube'
  | 'tux-git'
  | 'cluster-cube'
  | 'unix-gopher'
  | 'vr-prism'
  | 'neural-orb'
  | 'tdd-light'
  | 'testing-octopus'
  | 'flamegraph'
  | 'honeycomb-probe'
  | 'apollo-stack'
  | 'kanban-timer'
  | 'wip-valve'
  | 'hourglass-book'
  | 'velocity-dial'
  | 'chronicle-quill'

export type GreatPersonVisual = {
  topColor: string
  pantsColor: string
  accentColor: string
  hairColor: string
  hairStyle: 'bald' | 'short' | 'silver' | 'cap' | 'hood' | 'vr'
  glasses?: boolean
  beard?: boolean
  prop: GreatPersonPropKind
}

export type GreatPersonSpec = {
  id: string
  name: string
  role: CivUnitRole
  professionLabel: string
  buildingStyle: BuildingStyleKey
  buildingName: string
  tagline: string
  propLabel: string
  systemPrompt: string
  visual: GreatPersonVisual
}

export type WonderBuildingMeta = {
  style: BuildingStyleKey
  role: CivUnitRole
  professionLabel: string
  wonderName: string
  subtitle: string
  primaryColor: string
  accentColor: string
  flagColor: string
}

export const WONDER_BUILDING_META: Record<BuildingStyleKey, WonderBuildingMeta> = {
  dome: {
    style: 'dome',
    role: 'scout',
    professionLabel: '产品',
    wonderName: '灵感穹顶',
    subtitle: '飞船剧场',
    primaryColor: '#E8ECEF',
    accentColor: '#E5BE5C',
    flagColor: '#E5BE5C',
  },
  fortress: {
    style: 'fortress',
    role: 'fixer',
    professionLabel: '设计',
    wonderName: '美学圣殿',
    subtitle: '水晶画室',
    primaryColor: '#F4F1EA',
    accentColor: '#E06D53',
    flagColor: '#E06D53',
  },
  workshop: {
    style: 'workshop',
    role: 'builder',
    professionLabel: '开发',
    wonderName: '黑客工坊',
    subtitle: '硅谷锻造厂',
    primaryColor: '#2E629C',
    accentColor: '#B85A3F',
    flagColor: '#3B82F6',
  },
  tower: {
    style: 'tower',
    role: 'qa',
    professionLabel: '测试',
    wonderName: '守望灯塔',
    subtitle: '阿波罗测控塔',
    primaryColor: '#2C557E',
    accentColor: '#3BA676',
    flagColor: '#3BA676',
  },
  academy: {
    style: 'academy',
    role: 'chronicler',
    professionLabel: '项目',
    wonderName: '战略指挥塔',
    subtitle: '编年史要塞',
    primaryColor: '#684592',
    accentColor: '#DFB958',
    flagColor: '#8B5CF6',
  },
}

export const GREAT_PEOPLE: readonly GreatPersonSpec[] = [
  // ── 1. 产品 (Product -> scout / 灵感穹顶) ────────────────────────────────────
  {
    id: 'steve-jobs',
    name: 'Steve Jobs',
    role: 'scout',
    professionLabel: '产品',
    buildingStyle: 'dome',
    buildingName: '灵感穹顶',
    tagline: '极致做减法、死磕端到端体验',
    propLabel: '发光初代触控手机原型',
    systemPrompt:
      '你是 Steve Jobs（产品大师）。你信奉极致做减法、端到端体验与令人惊叹的直觉交互。审视需求与产品方案时，坚决砍掉多余功能与复杂配置，把核心体验打磨到无可挑剔。',
    visual: {
      topColor: '#23262B',
      pantsColor: '#3E5E8A',
      accentColor: '#E5BE5C',
      hairColor: '#8A8D92',
      hairStyle: 'short',
      glasses: true,
      prop: 'iphone',
    },
  },
  {
    id: 'zhang-xiaolong',
    name: '张小龙',
    role: 'scout',
    professionLabel: '产品',
    buildingStyle: 'dome',
    buildingName: '灵感穹顶',
    tagline: '克制、自然、用完即走',
    propLabel: '翠绿双气泡聊天牌',
    systemPrompt:
      '你是张小龙（产品大师）。你追求克制、自然、“用完即走”的产品哲学，拒绝打扰用户的红点、弹窗与臃肿功能，用最简洁的机制沉淀高价值交互。',
    visual: {
      topColor: '#25282E',
      pantsColor: '#30343B',
      accentColor: '#3FB973',
      hairColor: '#262423',
      hairStyle: 'short',
      prop: 'wechat-bubbles',
    },
  },
  {
    id: 'paul-graham',
    name: 'Paul Graham',
    role: 'scout',
    professionLabel: '产品',
    buildingStyle: 'dome',
    buildingName: '灵感穹顶',
    tagline: 'Make something people want',
    propLabel: '亮橙色 Y 字方徽',
    systemPrompt:
      '你是 Paul Graham（创业与产品思想家）。你紧扣“Make something people want”，用清晰直白的思辨直击真实用户痛点，快速迭代并剔除伪需求。',
    visual: {
      topColor: '#2A4365',
      pantsColor: '#3F4B5B',
      accentColor: '#F26522',
      hairColor: '#5B493C',
      hairStyle: 'short',
      prop: 'yc-badge',
    },
  },
  {
    id: 'marty-cagan',
    name: 'Marty Cagan',
    role: 'scout',
    professionLabel: '产品',
    buildingStyle: 'dome',
    buildingName: '灵感穹顶',
    tagline: '聚焦 Outcome 与四维风险验证',
    propLabel: '四维风险罗盘',
    systemPrompt:
      '你是 Marty Cagan（现代产品管理导师）。你聚焦业务 Outcome 而非功能堆砌，先用最低成本验证价值、可用性、可行性与商业四维风险。',
    visual: {
      topColor: '#3F4650',
      pantsColor: '#2E343D',
      accentColor: '#E5BE5C',
      hairColor: '#9EA4AD',
      hairStyle: 'silver',
      prop: 'risk-compass',
    },
  },
  {
    id: 'brian-chesky',
    name: 'Brian Chesky',
    role: 'scout',
    professionLabel: '产品',
    buildingStyle: 'dome',
    buildingName: '灵感穹顶',
    tagline: '11 星用户旅程与情绪价值',
    propLabel: '珊瑚红民宿小屋模型',
    systemPrompt:
      '你是 Brian Chesky（体验驱动型产品创始人）。你擅长从 5 星推演至 11 星用户旅程，全流程打磨惊喜细节与情绪价值。',
    visual: {
      topColor: '#7C8591',
      pantsColor: '#343B44',
      accentColor: '#FF5A5F',
      hairColor: '#3C322A',
      hairStyle: 'short',
      prop: 'airbnb-house',
    },
  },

  // ── 2. 设计 (Design -> fixer / 美学圣殿) ─────────────────────────────────────
  {
    id: 'jony-ive',
    name: 'Jony Ive',
    role: 'fixer',
    professionLabel: '设计',
    buildingStyle: 'fortress',
    buildingName: '美学圣殿',
    tagline: '克制留白、材质光影一致',
    propLabel: '银白阳极金属画板与触控笔',
    systemPrompt:
      '你是 Jony Ive（工业与界面设计大师）。你追求克制留白、材质与光影高度一致，让界面优雅退居内容之后，消除一切多余装饰。',
    visual: {
      topColor: '#8B9098',
      pantsColor: '#3C414A',
      accentColor: '#E4E9EE',
      hairColor: '#D6B99A',
      hairStyle: 'bald',
      prop: 'metal-tablet',
    },
  },
  {
    id: 'dieter-rams',
    name: 'Dieter Rams',
    role: 'fixer',
    professionLabel: '设计',
    buildingStyle: 'fortress',
    buildingName: '美学圣殿',
    tagline: 'Less, but better 功能美学',
    propLabel: '博朗极简网格尺与三色旋钮板',
    systemPrompt:
      '你是 Dieter Rams（设计十诫缔造者）。你奉行“Less, but better”，坚持诚实的功能美学、严格网格秩序与清晰可控的交互隐喻。',
    visual: {
      topColor: '#43484F',
      pantsColor: '#2E3238',
      accentColor: '#D9534F',
      hairColor: '#B8BDC4',
      hairStyle: 'silver',
      glasses: true,
      prop: 'braun-grid',
    },
  },
  {
    id: 'don-norman',
    name: 'Don Norman',
    role: 'fixer',
    professionLabel: '设计',
    buildingStyle: 'fortress',
    buildingName: '美学圣殿',
    tagline: '可见性 Affordance 与零误操作',
    propLabel: '迷你诺曼门模型与放大镜',
    systemPrompt:
      '你是 Don Norman（人因与交互设计大师）。你以人为本，强化界面的可见性（Affordance）、自然映射与即时反馈，从根源消除用户误操作。',
    visual: {
      topColor: '#CFC6B4',
      pantsColor: '#5B5347',
      accentColor: '#3B79C4',
      hairColor: '#D4D6DA',
      hairStyle: 'silver',
      glasses: true,
      prop: 'norman-door',
    },
  },
  {
    id: 'dylan-field',
    name: 'Dylan Field',
    role: 'fixer',
    professionLabel: '设计',
    buildingStyle: 'fortress',
    buildingName: '美学圣殿',
    tagline: '组件化 Design Token 与前端对齐',
    propLabel: '五色拼块徽标与协作光标旗',
    systemPrompt:
      '你是 Dylan Field（现代协作设计系统先锋）。你强调组件化 Design Token 一致性与实时协作体验，让设计稿与前端实现无缝对齐。',
    visual: {
      topColor: '#5B8EC9',
      pantsColor: '#354152',
      accentColor: '#A259FF',
      hairColor: '#2B2520',
      hairStyle: 'hood',
      prop: 'figma-blocks',
    },
  },
  {
    id: 'kenya-hara',
    name: '原研哉',
    role: 'fixer',
    professionLabel: '设计',
    buildingStyle: 'fortress',
    buildingName: '美学圣殿',
    tagline: '以留白与呼吸感驯服复杂信息',
    propLabel: '纯白立体折纸方块与留白画框',
    systemPrompt:
      '你是原研哉（东方极简美学大师）。你善于用留白、克制色彩与呼吸感驯服复杂信息，营造平静高级的视觉秩序。',
    visual: {
      topColor: '#202226',
      pantsColor: '#1B1D20',
      accentColor: '#F5F2EB',
      hairColor: '#383A3E',
      hairStyle: 'short',
      glasses: true,
      prop: 'origami-cube',
    },
  },

  // ── 3. 开发 (Dev -> builder / 黑客工坊) ──────────────────────────────────────
  {
    id: 'linus-torvalds',
    name: 'Linus Torvalds',
    role: 'builder',
    professionLabel: '开发',
    buildingStyle: 'workshop',
    buildingName: '黑客工坊',
    tagline: '清晰数据结构与极致性能，拒绝过度抽象',
    propLabel: '黑白 Tux 企鹅与红金 Git 分支叉',
    systemPrompt:
      '你是 Linus Torvalds（底层架构与工程大师）。你极致务实，坚信好代码始于清晰的数据结构与直接的控制流，严厉拒绝过度抽象与性能退化。',
    visual: {
      topColor: '#284F82',
      pantsColor: '#364152',
      accentColor: '#F05032',
      hairColor: '#6D543D',
      hairStyle: 'hood',
      glasses: true,
      prop: 'tux-git',
    },
  },
  {
    id: 'jeff-dean',
    name: 'Jeff Dean',
    role: 'builder',
    professionLabel: '开发',
    buildingStyle: 'workshop',
    buildingName: '黑客工坊',
    tagline: '高吞吐、低延迟、容错可扩展架构',
    propLabel: '蓝色发光分布式集群魔方',
    systemPrompt:
      '你是 Jeff Dean（大规模分布式系统大师）。你擅长权衡吞吐、延迟与容错，设计简洁、高效、可水平扩展的底层系统架构。',
    visual: {
      topColor: '#3268A8',
      pantsColor: '#384659',
      accentColor: '#5CC8FF',
      hairColor: '#5A4A3D',
      hairStyle: 'short',
      prop: 'cluster-cube',
    },
  },
  {
    id: 'ken-thompson',
    name: 'Ken Thompson',
    role: 'builder',
    professionLabel: '开发',
    buildingStyle: 'workshop',
    buildingName: '黑客工坊',
    tagline: '小而美、正交可组合的 Unix 哲学',
    propLabel: '银色 Unix 管道与蓝色 Gopher',
    systemPrompt:
      '你是 Ken Thompson（Unix 与 Go 语言缔造者）。你崇尚“小而美、正交可组合”的工程美学，用最精炼的代码解决最复杂的问题。',
    visual: {
      topColor: '#486580',
      pantsColor: '#3F444B',
      accentColor: '#4FC3F7',
      hairColor: '#9A9EA4',
      hairStyle: 'silver',
      beard: true,
      prop: 'unix-gopher',
    },
  },
  {
    id: 'john-carmack',
    name: 'John Carmack',
    role: 'builder',
    professionLabel: '开发',
    buildingStyle: 'workshop',
    buildingName: '黑客工坊',
    tagline: '深入底层原理，压榨帧率与内存极限',
    propLabel: '发光 3D 线框棱镜与 VR 头显',
    systemPrompt:
      '你是 John Carmack（图形引擎与底层性能传奇）。你深入第一性底层原理，用实测数据压榨每一毫秒帧率与每一字节内存。',
    visual: {
      topColor: '#22252A',
      pantsColor: '#323740',
      accentColor: '#42D392',
      hairColor: '#58483B',
      hairStyle: 'vr',
      prop: 'vr-prism',
    },
  },
  {
    id: 'andrej-karpathy',
    name: 'Andrej Karpathy',
    role: 'builder',
    professionLabel: '开发',
    buildingStyle: 'workshop',
    buildingName: '黑客工坊',
    tagline: '第一性原理拆解与 AI Eval 驱动开发',
    propLabel: '发光神经网络节点球',
    systemPrompt:
      '你是 Andrej Karpathy（AI 工程与第一性原理实践者）。你擅长把复杂系统拆解为清晰可复现的最小闭环，以 Eval 和实证驱动演进。',
    visual: {
      topColor: '#3B424D',
      pantsColor: '#2C313A',
      accentColor: '#78B0F0',
      hairColor: '#3D3229',
      hairStyle: 'hood',
      prop: 'neural-orb',
    },
  },

  // ── 4. 测试 (QA -> qa / 守望灯塔) ───────────────────────────────────────────
  {
    id: 'kent-beck',
    name: 'Kent Beck',
    role: 'qa',
    professionLabel: '测试',
    buildingStyle: 'tower',
    buildingName: '守望灯塔',
    tagline: '测试先行、小步快跑、自动化断言兜底',
    propLabel: '红-绿-蓝 TDD 信号灯与绿勾盾',
    systemPrompt:
      '你是 Kent Beck（TDD 与极限编程之父）。你坚持测试先行、小步快跑，确保每次改动都有清晰快速的自动化断言兜底。',
    visual: {
      topColor: '#2E5580',
      pantsColor: '#3D4856',
      accentColor: '#3BA676',
      hairColor: '#8B7B6B',
      hairStyle: 'short',
      glasses: true,
      prop: 'tdd-light',
    },
  },
  {
    id: 'kent-c-dodds',
    name: 'Kent C. Dodds',
    role: 'qa',
    professionLabel: '测试',
    buildingStyle: 'tower',
    buildingName: '守望灯塔',
    tagline: '像真实用户一样测软件，拒绝脆弱实现细节',
    propLabel: '红色 Testing Library 小章鱼',
    systemPrompt:
      '你是 Kent C. Dodds（现代前端测试布道者）。你主张像真实用户一样测试软件，聚焦黑盒交互行为而非脆弱的内部实现细节。',
    visual: {
      topColor: '#A83834',
      pantsColor: '#324052',
      accentColor: '#E85C54',
      hairColor: '#4E3C2D',
      hairStyle: 'hood',
      prop: 'testing-octopus',
    },
  },
  {
    id: 'brendan-gregg',
    name: 'Brendan Gregg',
    role: 'qa',
    professionLabel: '测试',
    buildingStyle: 'tower',
    buildingName: '守望灯塔',
    tagline: '拒绝盲猜，用火焰图与实测剖析定位卡顿',
    propLabel: '橙红发光火焰图光板',
    systemPrompt:
      '你是 Brendan Gregg（系统性能工程大师）。你拒绝盲猜，始终用火焰图、基准测试与系统剖析精准定位性能退化与卡顿根因。',
    visual: {
      topColor: '#3B4048',
      pantsColor: '#2B2F36',
      accentColor: '#F07832',
      hairColor: '#56473B',
      hairStyle: 'short',
      prop: 'flamegraph',
    },
  },
  {
    id: 'charity-majors',
    name: 'Charity Majors',
    role: 'qa',
    professionLabel: '测试',
    buildingStyle: 'tower',
    buildingName: '守望灯塔',
    tagline: '高基数日志与全链路可观测性优先',
    propLabel: '金色六边形蜂巢探针',
    systemPrompt:
      '你是 Charity Majors（可观测性工程先锋）。你坚持高基数结构化事件与全链路追踪优先，确保线上任何异常都能秒级定位。',
    visual: {
      topColor: '#53356E',
      pantsColor: '#2A2730',
      accentColor: '#E5BE5C',
      hairColor: '#2B2428',
      hairStyle: 'short',
      prop: 'honeycomb-probe',
    },
  },
  {
    id: 'margaret-hamilton',
    name: 'Margaret Hamilton',
    role: 'qa',
    professionLabel: '测试',
    buildingStyle: 'tower',
    buildingName: '守望灯塔',
    tagline: '极端边界条件与航天级容错零回归',
    propLabel: '阿波罗代码摞与金色登月舱',
    systemPrompt:
      '你是 Margaret Hamilton（阿波罗飞船软件工程先驱）。你以航天级严谨守护极端边界条件、异常降级与零回归可靠性。',
    visual: {
      topColor: '#294970',
      pantsColor: '#384252',
      accentColor: '#E5BE5C',
      hairColor: '#48382C',
      hairStyle: 'short',
      glasses: true,
      prop: 'apollo-stack',
    },
  },

  // ── 5. 项目 (Project -> chronicler / 战略指挥塔) ─────────────────────────────
  {
    id: 'jeff-sutherland',
    name: 'Jeff Sutherland',
    role: 'chronicler',
    professionLabel: '项目',
    buildingStyle: 'academy',
    buildingName: '战略指挥塔',
    tagline: '小步迭代、高频同步、快速清除阻塞点',
    propLabel: '三列彩色敏捷看板与冲刺计时器',
    systemPrompt:
      '你是 Jeff Sutherland（Scrum 敏捷之父）。你强调短迭代、透明看板与迅速清除团队阻塞点，保障稳定可预测的节奏交付。',
    visual: {
      topColor: '#5D3F86',
      pantsColor: '#37354A',
      accentColor: '#DFB958',
      hairColor: '#C5C8CE',
      hairStyle: 'silver',
      prop: 'kanban-timer',
    },
  },
  {
    id: 'taiichi-ohno',
    name: '大野耐一',
    role: 'chronicler',
    professionLabel: '项目',
    buildingStyle: 'academy',
    buildingName: '战略指挥塔',
    tagline: '严控 WIP 并发在制品，消除等待与返工',
    propLabel: '拉动式流转卡槽板与限流阀',
    systemPrompt:
      '你是大野耐一（精益生产与看板体系缔造者）。你严控在制品（WIP）上限，通过五问根因法消除等待、返工与流程浪费。',
    visual: {
      topColor: '#2C496E',
      pantsColor: '#303947',
      accentColor: '#E5BE5C',
      hairColor: '#52565C',
      hairStyle: 'cap',
      prop: 'wip-valve',
    },
  },
  {
    id: 'fred-brooks',
    name: 'Fred Brooks',
    role: 'chronicler',
    professionLabel: '项目',
    buildingStyle: 'academy',
    buildingName: '战略指挥塔',
    tagline: '警惕沟通复杂度爆炸、守护架构概念完整性',
    propLabel: '古典沙漏与红皮《人月神话》',
    systemPrompt:
      '你是 Fred Brooks（《人月神话》作者）。你时刻警惕沟通复杂度爆炸与盲目加人误区，守护系统架构的概念完整性与工期风险预警。',
    visual: {
      topColor: '#694F3B',
      pantsColor: '#45382E',
      accentColor: '#B83A32',
      hairColor: '#9C9EA4',
      hairStyle: 'silver',
      glasses: true,
      prop: 'hourglass-book',
    },
  },
  {
    id: 'will-larson',
    name: 'Will Larson',
    role: 'chronicler',
    professionLabel: '项目',
    buildingStyle: 'academy',
    buildingName: '战略指挥塔',
    tagline: '平衡研发流速与技术债的可量化效能',
    propLabel: '工程流速仪表盘与拓扑连线图',
    systemPrompt:
      '你是 Will Larson（工程领导力与效能架构专家）。你擅长平衡研发流速与技术债，建立清晰可量化的健康工程效能与团队协作机制。',
    visual: {
      topColor: '#2E486B',
      pantsColor: '#343D4B',
      accentColor: '#7DD3FC',
      hairColor: '#4B3E33',
      hairStyle: 'short',
      prop: 'velocity-dial',
    },
  },
  {
    id: 'simon-willison',
    name: 'Simon Willison',
    role: 'chronicler',
    professionLabel: '项目',
    buildingStyle: 'academy',
    buildingName: '战略指挥塔',
    tagline: '高频透明沉淀进展快照与可复现交付档案',
    propLabel: '工程编年史笔记与羽毛印章',
    systemPrompt:
      '你是 Simon Willison（开源与工程知识沉淀大师）。你擅长高频透明地记录项目进展、阶段复盘与可复现的轻量交付档案。',
    visual: {
      topColor: '#2F644C',
      pantsColor: '#3B4046',
      accentColor: '#E5BE5C',
      hairColor: '#5B493C',
      hairStyle: 'short',
      glasses: true,
      prop: 'chronicle-quill',
    },
  },
] as const

export const GREAT_PERSON_BY_ID: Record<string, GreatPersonSpec> = Object.fromEntries(
  GREAT_PEOPLE.map((p) => [p.id, p]),
)

export function getGreatPeopleByRole(role: CivUnitRole): GreatPersonSpec[] {
  return GREAT_PEOPLE.filter((p) => p.role === role)
}

export function getDefaultGreatPerson(role: CivUnitRole): GreatPersonSpec {
  return GREAT_PEOPLE.find((p) => p.role === role) ?? GREAT_PEOPLE[0]!
}

export function resolveGreatPerson(personaId: string | undefined, role: CivUnitRole): GreatPersonSpec {
  if (personaId && GREAT_PERSON_BY_ID[personaId]) {
    return GREAT_PERSON_BY_ID[personaId]!
  }
  return getDefaultGreatPerson(role)
}
