import type { PageBanner, PageBannerKind } from './page-banner.ts'

export const BANNER_STYLE_IDS = ['epic', 'history', 'photo', 'gradient', 'solid', 'minimal', 'ambient'] as const
export type BannerStyleId = (typeof BANNER_STYLE_IDS)[number]

export const BANNER_STYLE_LABEL: Record<BannerStyleId, string> = {
  epic: '星辰与探索',
  history: '跨越历史',
  photo: '精选摄影',
  gradient: '柔和渐变',
  solid: '极简纯色',
  minimal: '极简艺术',
  ambient: '细腻动态',
}

export type BannerPreset = {
  id: string
  kind: PageBannerKind
  style: BannerStyleId
  title: string
  note: string
  /** 静态/动态 HTML 预设内容 */
  html?: string
  /** 摄影/图片预设 URL */
  url?: string
  /** 缩略图 URL（优先加载轻量尺寸） */
  thumbUrl?: string
  /** 默认纵向焦点位置 */
  positionY?: number
  /** 来源/摄影师标注 */
  credit?: string
  /** 离线/加载中降级底色 */
  fallbackBg?: string
  /** 英文+中文搜索关键词 */
  keywords?: string[]
}

const box = (css: string, inner = '') =>
  `<div style="box-sizing:border-box;height:100%;max-height:100%;width:100%;overflow:hidden;position:relative;${css}">${inner}</div>`

function htmlPreset(
  id: string,
  style: Exclude<BannerStyleId, 'epic' | 'history' | 'photo' | 'ambient'>,
  title: string,
  note: string,
  css: string,
  inner = '',
): BannerPreset {
  return { id, kind: 'html', style, title, note, html: box(css, inner) }
}

function livePreset(id: string, title: string, note: string, source: string): BannerPreset {
  return { id, kind: 'htmlframe', style: 'ambient', title, note, html: source }
}

function photoPreset(
  id: string,
  title: string,
  note: string,
  photoId: string,
  opts: {
    style?: 'epic' | 'history' | 'photo'
    positionY?: number
    credit: string
    fallbackBg: string
    keywords: string[]
  },
): BannerPreset {
  return {
    id,
    kind: 'image',
    style: opts.style ?? 'photo',
    title,
    note,
    url: `https://images.unsplash.com/${photoId}?auto=format&fit=crop&w=1800&q=82`,
    thumbUrl: `https://images.unsplash.com/${photoId}?auto=format&fit=crop&w=480&q=70`,
    positionY: opts.positionY ?? 50,
    credit: opts.credit,
    fallbackBg: opts.fallbackBg,
    keywords: opts.keywords,
  }
}

function museumPreset(
  id: string,
  style: 'epic' | 'history',
  title: string,
  note: string,
  urls: { url: string; thumbUrl?: string },
  opts: { positionY?: number; credit: string; fallbackBg: string; keywords: string[] },
): BannerPreset {
  return {
    id,
    kind: 'image',
    style,
    title,
    note,
    url: urls.url,
    thumbUrl: urls.thumbUrl ?? urls.url,
    positionY: opts.positionY ?? 50,
    credit: opts.credit,
    fallbackBg: opts.fallbackBg,
    keywords: opts.keywords,
  }
}

/** 微弱细腻颗粒叠层，提升纯色与渐变的纸质/胶片高级感 */
const SOFT_GRAIN = `<div style="position:absolute;inset:0;opacity:.08;background-image:radial-gradient(rgba(0,0,0,.55) .6px,transparent .6px);background-size:10px 10px;pointer-events:none"></div>`

export const BANNER_PRESETS: BannerPreset[] = [
  // ── 0. 星辰与探索（SpaceX / NASA 宏大叙事：航天发射、地出时刻、深空星云与火星边疆） ──
  photoPreset(
    'epic-falcon-liftoff',
    '猎鹰升空',
    '烈焰与尾烟托举运载火箭刺破天幕，致敬人类驶向多行星文明的宏大探索。',
    'photo-1517976487492-5750f3195933',
    {
      style: 'epic',
      positionY: 42,
      credit: 'SpaceX · Unsplash',
      fallbackBg: 'linear-gradient(135deg,#090d16,#1e293b 52%,#7c2d12)',
      keywords: ['spacex', 'rocket', 'falcon', 'launch', 'space', 'epic', '火箭', '发射', '太空', '航天', '探索'],
    },
  ),
  photoPreset(
    'epic-dawn-launch',
    '破晓轨迹',
    '黎明海平线上升腾的火箭尾迹，工业浪漫与航天工程的壮阔瞬间。',
    'photo-1541185933-ef5d8ed016c2',
    {
      style: 'epic',
      positionY: 48,
      credit: 'SpaceX · Unsplash',
      fallbackBg: 'linear-gradient(135deg,#0f172a,#334155 50%,#c2410c)',
      keywords: ['spacex', 'launch', 'dawn', 'rocket', 'horizon', '破晓', '火箭', '航天', '发射', '地平线'],
    },
  ),
  museumPreset(
    'epic-earthrise-1968',
    'epic',
    '地出 · 1968',
    '1968 年阿波罗 8 号绕月轨道拍摄的「地出」，人类历史上首次回望悬于深空的蓝色家园。',
    {
      url: 'https://upload.wikimedia.org/wikipedia/commons/thumb/a/a8/NASA-Apollo8-Dec24-Earthrise.jpg/1280px-NASA-Apollo8-Dec24-Earthrise.jpg',
      thumbUrl: 'https://upload.wikimedia.org/wikipedia/commons/thumb/a/a8/NASA-Apollo8-Dec24-Earthrise.jpg/640px-NASA-Apollo8-Dec24-Earthrise.jpg',
    },
    {
      positionY: 46,
      credit: 'NASA · Apollo 8 (1968)',
      fallbackBg: 'linear-gradient(135deg,#020617,#0f172a 55%,#1d4ed8)',
      keywords: ['nasa', 'apollo', 'earthrise', 'moon', 'earth', 'history', '1968', '阿波罗', '地出', '月球', '地球', '历史'],
    },
  ),
  photoPreset(
    'epic-orbital-horizon',
    '近地弧光',
    '从近地轨道俯瞰蔚蓝大气层边缘，宏大视角下的地球曲线。',
    'photo-1446776811953-b23d57bd21aa',
    {
      style: 'epic',
      positionY: 44,
      credit: 'NASA · Unsplash',
      fallbackBg: 'linear-gradient(135deg,#020617,#0c4a6e 55%,#38bdf8)',
      keywords: ['nasa', 'orbit', 'earth', 'iss', 'space', 'horizon', '地球', '轨道', '太空', '大气层'],
    },
  ),
  photoPreset(
    'epic-earth-night-lights',
    '文明脉络',
    '深空俯瞰夜晚大洲上的金色灯火网络，跨越疆界的人类文明图谱。',
    'photo-1451187580459-43490279c0fa',
    {
      style: 'epic',
      positionY: 50,
      credit: 'NASA · Unsplash',
      fallbackBg: 'linear-gradient(135deg,#030712,#172554 55%,#b45309)',
      keywords: ['nasa', 'earth', 'night', 'civilization', 'network', 'global', '文明', '地球', '夜色', '全球', '网络'],
    },
  ),
  photoPreset(
    'epic-mars-horizon',
    '红色边疆',
    '寂静炽烈的红色星球与远方星际边疆，面向下一代探索者的封面。',
    'photo-1614728894747-a83421e2b9c9',
    {
      style: 'epic',
      positionY: 50,
      credit: 'NASA · Unsplash',
      fallbackBg: 'linear-gradient(135deg,#1c0a00,#7c2d12 52%,#ea580c)',
      keywords: ['mars', 'planet', 'spacex', 'nasa', 'frontier', 'red', '火星', '星球', '探索', '边疆'],
    },
  ),
  museumPreset(
    'epic-pillars-of-creation',
    'epic',
    '创世之柱',
    '詹姆斯·韦伯太空望远镜近红外相机定格的鹰状星云恒星诞生地。',
    {
      url: 'https://upload.wikimedia.org/wikipedia/commons/thumb/b/b4/Pillars_of_Creation_%28NIRCam_Image%29.png/1280px-Pillars_of_Creation_%28NIRCam_Image%29.png',
      thumbUrl: 'https://upload.wikimedia.org/wikipedia/commons/thumb/b/b4/Pillars_of_Creation_%28NIRCam_Image%29.png/640px-Pillars_of_Creation_%28NIRCam_Image%29.png',
    },
    {
      positionY: 38,
      credit: 'NASA · ESA · JWST',
      fallbackBg: 'linear-gradient(135deg,#090d1a,#1e3a5f 52%,#9a3412)',
      keywords: ['jwst', 'webb', 'nebula', 'pillars', 'cosmos', 'nasa', '韦伯', '创世之柱', '星云', '宇宙', '深空'],
    },
  ),
  photoPreset(
    'photo-deep-space',
    '深空星云',
    '静谧深空与星尘光晕，适合技术架构与前沿探索文档。',
    'photo-1462331940025-496dfbfc7564',
    {
      style: 'epic',
      positionY: 50,
      credit: 'NASA · Unsplash',
      fallbackBg: 'linear-gradient(135deg,#0b1026,#312e81 55%,#1e1b4b)',
      keywords: ['space', 'galaxy', 'nebula', 'nasa', 'cosmos', '宇宙', '星空', '星云', '太空'],
    },
  ),

  // ── 1. 跨越历史（人类文明、古典典籍、博物馆馆藏与跨越世纪的思想图景） ──
  museumPreset(
    'history-harmonia-1660',
    'history',
    '和谐大宇宙 · 1660',
    '1660 年黄金时代古典星图《Harmonia Macrocosmica》，以温暖手绘铜版画诠释宇宙秩序。',
    {
      url: 'https://upload.wikimedia.org/wikipedia/commons/thumb/9/9c/Cellarius_ptolemaic_system.jpg/1280px-Cellarius_ptolemaic_system.jpg',
      thumbUrl: 'https://upload.wikimedia.org/wikipedia/commons/thumb/9/9c/Cellarius_ptolemaic_system.jpg/640px-Cellarius_ptolemaic_system.jpg',
    },
    {
      positionY: 50,
      credit: 'Andreas Cellarius (1660) · Public Domain',
      fallbackBg: 'linear-gradient(135deg,#f5ead6,#c8a97e 55%,#5c4033)',
      keywords: ['history', 'astronomy', 'atlas', 'celestial', 'vintage', 'map', '1660', '星图', '历史', '古典', '天文', '羊皮纸'],
    },
  ),
  museumPreset(
    'history-great-wave-1831',
    'history',
    '神奈川冲浪里 · 1831',
    '葛饰北斋浮世绘传世名作，滔天巨浪与远方静谧富士山的永恒张力。',
    {
      url: 'https://upload.wikimedia.org/wikipedia/commons/thumb/a/a5/Tsunami_by_hokusai_19th_century.jpg/1280px-Tsunami_by_hokusai_19th_century.jpg',
      thumbUrl: 'https://upload.wikimedia.org/wikipedia/commons/thumb/a/a5/Tsunami_by_hokusai_19th_century.jpg/640px-Tsunami_by_hokusai_19th_century.jpg',
    },
    {
      positionY: 46,
      credit: '葛饰北斋 (1831) · Public Domain',
      fallbackBg: 'linear-gradient(135deg,#f3e9d2,#2b5984 55%,#162d47)',
      keywords: ['hokusai', 'wave', 'ukiyo-e', 'art', 'japan', 'history', 'museum', '神奈川', '浮世绘', '名画', '历史', '海浪'],
    },
  ),
  museumPreset(
    'history-temeraire-1839',
    'history',
    '战舰无畏号 · 1839',
    '透纳油画杰作：蒸汽拖船牵引古老风帆战舰驶向落日，象征人类文明跨入工业时代。',
    {
      url: 'https://upload.wikimedia.org/wikipedia/commons/thumb/3/30/The_Fighting_Temeraire%2C_JMW_Turner%2C_National_Gallery.jpg/1280px-The_Fighting_Temeraire%2C_JMW_Turner%2C_National_Gallery.jpg',
      thumbUrl: 'https://upload.wikimedia.org/wikipedia/commons/thumb/3/30/The_Fighting_Temeraire%2C_JMW_Turner%2C_National_Gallery.jpg/640px-The_Fighting_Temeraire%2C_JMW_Turner%2C_National_Gallery.jpg',
    },
    {
      positionY: 54,
      credit: 'J.M.W. Turner (1839) · National Gallery',
      fallbackBg: 'linear-gradient(135deg,#fde68a,#d97706 48%,#334155)',
      keywords: ['turner', 'painting', 'sunset', 'history', 'epoch', 'ship', 'museum', '透纳', '名画', '时代', '日落', '历史'],
    },
  ),
  museumPreset(
    'history-starry-night-1889',
    'history',
    '星月夜 · 1889',
    '文森特·梵高传世名作，旋转涌动的深蓝星河与炽热想象力。',
    {
      url: 'https://upload.wikimedia.org/wikipedia/commons/thumb/e/ea/Van_Gogh_-_Starry_Night_-_Google_Art_Project.jpg/1280px-Van_Gogh_-_Starry_Night_-_Google_Art_Project.jpg',
      thumbUrl: 'https://upload.wikimedia.org/wikipedia/commons/thumb/e/ea/Van_Gogh_-_Starry_Night_-_Google_Art_Project.jpg/640px-Van_Gogh_-_Starry_Night_-_Google_Art_Project.jpg',
    },
    {
      positionY: 42,
      credit: 'Vincent van Gogh (1889) · MoMA',
      fallbackBg: 'linear-gradient(135deg,#1e3a8a,#1d4ed8 52%,#facc15)',
      keywords: ['vangogh', 'starry', 'night', 'painting', 'art', 'history', 'museum', '梵高', '星月夜', '星空', '名画', '艺术'],
    },
  ),
  museumPreset(
    'history-trinity-library-1732',
    'history',
    '圣三一长厅 · 1732',
    '跨越三百年的橡木穹顶图书馆与二十万册古籍，致敬人类知识的代际传承。',
    {
      url: 'https://upload.wikimedia.org/wikipedia/commons/thumb/4/4b/Long_Room_Interior%2C_Trinity_College_Dublin%2C_Ireland_-_Diliff.jpg/1280px-Long_Room_Interior%2C_Trinity_College_Dublin%2C_Ireland_-_Diliff.jpg',
      thumbUrl: 'https://upload.wikimedia.org/wikipedia/commons/thumb/4/4b/Long_Room_Interior%2C_Trinity_College_Dublin%2C_Ireland_-_Diliff.jpg/640px-Long_Room_Interior%2C_Trinity_College_Dublin%2C_Ireland_-_Diliff.jpg',
    },
    {
      positionY: 50,
      credit: 'Trinity College Library (1732) · Wikimedia',
      fallbackBg: 'linear-gradient(135deg,#78350f,#451a03 55%,#1c1917)',
      keywords: ['library', 'books', 'knowledge', 'archive', 'history', 'trinity', '图书馆', '书房', '知识', '历史', '典籍'],
    },
  ),
  photoPreset(
    'history-giza-pyramids',
    '吉萨金字塔',
    '屹立四千五百年的沙漠巨石纪念碑，凝视时间尺度的雄浑建筑史诗。',
    'photo-1539650116574-8efeb43e2750',
    {
      style: 'history',
      positionY: 52,
      credit: 'Unsplash · Simon Berger',
      fallbackBg: 'linear-gradient(135deg,#fef3c7,#d97706 55%,#78350f)',
      keywords: ['pyramids', 'egypt', 'ancient', 'history', 'desert', 'civilization', '金字塔', '埃及', '古文明', '历史', '沙漠'],
    },
  ),
  photoPreset(
    'history-great-wall',
    '金山岭长城',
    '蜿蜒于群山脊梁之上的千年雄关，晨光中的东方文明壮阔画卷。',
    'photo-1508804185872-d7badad00f7d',
    {
      style: 'history',
      positionY: 48,
      credit: 'Unsplash · Hanson Lu',
      fallbackBg: 'linear-gradient(135deg,#e2e8f0,#64748b 52%,#1e293b)',
      keywords: ['great wall', 'china', 'history', 'mountain', 'civilization', 'dawn', '长城', '历史', '山脉', '文明', '中国'],
    },
  ),
  museumPreset(
    'history-acropolis-athens',
    'history',
    '雅典卫城',
    '公元前五世纪帕特农神庙遗址，古典理性、哲学与科学精神的源头。',
    {
      url: 'https://upload.wikimedia.org/wikipedia/commons/3/37/Acropolis_of_Athens_01361.JPG',
      thumbUrl: 'https://upload.wikimedia.org/wikipedia/commons/thumb/3/37/Acropolis_of_Athens_01361.JPG/640px-Acropolis_of_Athens_01361.JPG',
    },
    {
      positionY: 46,
      credit: 'Acropolis of Athens · Wikimedia Commons',
      fallbackBg: 'linear-gradient(135deg,#e0f2fe,#94a3b8 55%,#78716c)',
      keywords: ['athens', 'parthenon', 'greece', 'ancient', 'philosophy', 'history', '雅典', '帕特农', '古希腊', '历史', '文明'],
    },
  ),

  // ── 2. 精选公开摄影（Unsplash 公开高清图库，Notion 同源 CDN，附柔和降级背景） ──
  photoPreset(
    'photo-misty-peaks',
    '雪山晨雾',
    '冷冽清透的高山晨雾与远峰层次，适合知识库与研究文档。',
    'photo-1506905925346-21bda4d32df4',
    {
      positionY: 42,
      credit: 'Unsplash · Sam Ferrara',
      fallbackBg: 'linear-gradient(135deg,#cbd5e1,#94a3b8 55%,#475569)',
      keywords: ['mountain', 'snow', 'mist', 'nature', 'landscape', '雪山', '晨雾', '山脉', '自然'],
    },
  ),
  photoPreset(
    'photo-calm-ocean',
    '静谧海面',
    '低饱和蓝灰海平线与柔和日光，干净克制不抢视觉焦点。',
    'photo-1507525428034-b723cf961d3e',
    {
      positionY: 56,
      credit: 'Unsplash · Sean Oulashin',
      fallbackBg: 'linear-gradient(135deg,#dbeafe,#93c5fd 52%,#64748b)',
      keywords: ['ocean', 'sea', 'beach', 'calm', 'water', '海', '海面', '沙滩', '海洋'],
    },
  ),
  photoPreset(
    'photo-warm-dunes',
    '暖沙丘影',
    '极简沙丘光影曲线与暖米色调，温暖沉静。',
    'photo-1509316975850-ff9c5deb0cd9',
    {
      positionY: 48,
      credit: 'Unsplash · Keith Hardy',
      fallbackBg: 'linear-gradient(135deg,#f5e6d3,#d6b58c 55%,#8c6b48)',
      keywords: ['desert', 'sand', 'dunes', 'warm', 'minimal', '沙漠', '沙丘', '光影', '暖色'],
    },
  ),
  photoPreset(
    'photo-forest-mist',
    '林间薄雾',
    '深绿针叶林与柔和薄雾，沉稳专注的阅读氛围。',
    'photo-1448375240586-882707db888b',
    {
      positionY: 50,
      credit: 'Unsplash · Sebastian Unrau',
      fallbackBg: 'linear-gradient(135deg,#d1fae5,#6b9080 55%,#2f3e46)',
      keywords: ['forest', 'trees', 'green', 'mist', 'woods', '森林', '树林', '绿意', '自然'],
    },
  ),
  photoPreset(
    'photo-minimal-arch',
    '极简建筑',
    '柔和日光下的现代极简建筑立面与纯净几何线条。',
    'photo-1486406146926-c627a92ad1ab',
    {
      positionY: 45,
      credit: 'Unsplash · Sean Pollock',
      fallbackBg: 'linear-gradient(135deg,#e2e8f0,#94a3b8 58%,#334155)',
      keywords: ['architecture', 'building', 'minimal', 'glass', 'city', '建筑', '极简', '城市', '现代'],
    },
  ),
  photoPreset(
    'photo-white-curves',
    '纯白弧影',
    '雕塑感白色曲线墙面与柔和明暗过渡，现代美术馆质感。',
    'photo-1513694203232-719a280e022f',
    {
      positionY: 52,
      credit: 'Unsplash · Nathan Fertig',
      fallbackBg: 'linear-gradient(135deg,#f8fafc,#e2e8f0 60%,#cbd5e1)',
      keywords: ['interior', 'minimal', 'white', 'studio', 'light', '空间', '室内', '纯白', '极简'],
    },
  ),
  photoPreset(
    'photo-aurora-night',
    '极夜流光',
    '深邃夜空下的青绿色极光，神秘而宁静。',
    'photo-1531366936337-7c912a4589a7',
    {
      positionY: 45,
      credit: 'Unsplash · Noel Bauza',
      fallbackBg: 'linear-gradient(135deg,#0f172a,#134e4a 55%,#1e293b)',
      keywords: ['aurora', 'night', 'stars', 'sky', 'dark', '极光', '星空', '夜空', '暗色'],
    },
  ),
  photoPreset(
    'photo-pastel-clouds',
    '暮色云海',
    '粉紫与淡蓝交织的黄昏云层，温柔轻盈。',
    'photo-1517483000871-1dbf64a6e1c6',
    {
      positionY: 50,
      credit: 'Unsplash · Jason Blackeye',
      fallbackBg: 'linear-gradient(135deg,#fce7f3,#ddd6fe 52%,#bfdbfe)',
      keywords: ['clouds', 'sky', 'sunset', 'pastel', 'soft', '云海', '天空', '黄昏', '晚霞'],
    },
  ),
  photoPreset(
    'photo-botanical',
    '静物绿叶',
    '细腻光影下的极简植物叶片，清雅透气。',
    'photo-1518531933037-91b2f5f229cc',
    {
      positionY: 50,
      credit: 'Unsplash · Chris Lee',
      fallbackBg: 'linear-gradient(135deg,#ecfdf5,#6ee7b7 50%,#065f46)',
      keywords: ['plant', 'leaf', 'botanical', 'green', 'minimal', '植物', '绿叶', '自然'],
    },
  ),
  photoPreset(
    'photo-kyoto-calm',
    '京都静巷',
    '低饱和暖灰木质与暮色灯影，温润耐看。',
    'photo-1493976040374-85c8e12f0c0e',
    {
      positionY: 46,
      credit: 'Unsplash · Su San Lee',
      fallbackBg: 'linear-gradient(135deg,#e7e5e4,#a8a29e 55%,#44403c)',
      keywords: ['kyoto', 'japan', 'architecture', 'warm', 'street', '京都', '日本', '木质', '人文'],
    },
  ),
  photoPreset(
    'photo-abstract-fluid',
    '丝绸流彩',
    '柔和流体光影材质，现代数字产品封面质感。',
    'photo-1618005182384-a83a8bd57fbe',
    {
      positionY: 50,
      credit: 'Unsplash · Milad Fakurian',
      fallbackBg: 'linear-gradient(135deg,#e0e7ff,#818cf8 55%,#312e81)',
      keywords: ['abstract', 'fluid', '3d', 'gradient', 'art', '抽象', '流体', '艺术', '渐变'],
    },
  ),

  // ── 2. 柔和渐变（Notion / Apple 级多层次 Mesh 渐变，离线秒开、无文字干扰） ──
  htmlPreset(
    'grad-morning-mist',
    'gradient',
    '晨雾',
    '清透冰蓝与柔白光晕交叠，百搭浅色与暗色工作区。',
    'background:radial-gradient(circle at 18% 22%,#e0f2fe 0%,transparent 52%),radial-gradient(circle at 82% 76%,#e9d5ff 0%,transparent 54%),linear-gradient(125deg,#f8fafc 0%,#e2e8f0 52%,#f1f5f9 100%)',
    SOFT_GRAIN,
  ),
  htmlPreset(
    'grad-peach-dusk',
    'gradient',
    '暮光桃',
    '柔和暖桃、奶油杏与淡玫瑰渐变，温暖轻松。',
    'background:radial-gradient(circle at 20% 25%,#fed7aa 0%,transparent 55%),radial-gradient(circle at 78% 28%,#fbcfe8 0%,transparent 52%),radial-gradient(circle at 55% 88%,#fef3c7 0%,transparent 55%),linear-gradient(135deg,#fff7ed 0%,#fce7f3 100%)',
    SOFT_GRAIN,
  ),
  htmlPreset(
    'grad-sage-glass',
    'gradient',
    '薄荷琉璃',
    '鼠尾草绿与浅青光感过渡，舒缓护眼。',
    'background:radial-gradient(circle at 16% 78%,#a7f3d0 0%,transparent 54%),radial-gradient(circle at 84% 20%,#bae6fd 0%,transparent 52%),linear-gradient(135deg,#ecfdf5 0%,#e0f2fe 55%,#f0fdf4 100%)',
    SOFT_GRAIN,
  ),
  htmlPreset(
    'grad-nordic-indigo',
    'gradient',
    '北欧靛蓝',
    '克制深蓝与冷紫柔光，沉稳专业的技术感。',
    'background:radial-gradient(circle at 22% 18%,rgba(129,140,248,.48) 0%,transparent 54%),radial-gradient(circle at 80% 78%,rgba(56,189,248,.34) 0%,transparent 56%),linear-gradient(135deg,#0f172a 0%,#1e293b 52%,#1e1b4b 100%)',
    SOFT_GRAIN,
  ),
  htmlPreset(
    'grad-amber-horizon',
    'gradient',
    '琥珀地平线',
    '暖沙、焦糖与柔金色调，有温度但不刺眼。',
    'background:radial-gradient(circle at 76% 24%,rgba(251,191,36,.42) 0%,transparent 52%),radial-gradient(circle at 24% 82%,rgba(244,114,182,.26) 0%,transparent 55%),linear-gradient(135deg,#fef3c7 0%,#fde68a 42%,#fed7aa 100%)',
    SOFT_GRAIN,
  ),
  htmlPreset(
    'grad-lavender-cloud',
    'gradient',
    '薰衣草云',
    '淡紫、天蓝与珠光白，通透轻盈。',
    'background:radial-gradient(circle at 26% 20%,#ddd6fe 0%,transparent 56%),radial-gradient(circle at 78% 72%,#bfdbfe 0%,transparent 56%),linear-gradient(135deg,#f5f3ff 0%,#eff6ff 100%)',
    SOFT_GRAIN,
  ),
  htmlPreset(
    'grad-rose-quartz',
    'gradient',
    '玫瑰石英',
    '灰粉与柔紫的低饱和丝绒渐变，温柔优雅。',
    'background:radial-gradient(circle at 25% 75%,rgba(244,114,182,.32) 0%,transparent 54%),radial-gradient(circle at 80% 24%,rgba(192,132,252,.32) 0%,transparent 52%),linear-gradient(135deg,#fdf2f8 0%,#f3e8ff 55%,#fae8ff 100%)',
    SOFT_GRAIN,
  ),
  htmlPreset(
    'grad-obsidian-silk',
    'gradient',
    '曜石流光',
    '极简深炭黑配细微金属光泽，暗色模式绝配。',
    'background:radial-gradient(circle at 30% 22%,rgba(148,163,184,.24) 0%,transparent 50%),radial-gradient(circle at 78% 82%,rgba(99,102,241,.22) 0%,transparent 54%),linear-gradient(135deg,#09090b 0%,#18181b 55%,#111827 100%)',
    SOFT_GRAIN,
  ),
  htmlPreset(
    'grad-emerald-dusk',
    'gradient',
    '松石暮色',
    '深青绿与松林暗调，静谧而有质感。',
    'background:radial-gradient(circle at 24% 26%,rgba(45,212,191,.34) 0%,transparent 54%),radial-gradient(circle at 82% 76%,rgba(59,130,246,.24) 0%,transparent 56%),linear-gradient(135deg,#042f2e 0%,#115e59 48%,#0f172a 100%)',
    SOFT_GRAIN,
  ),

  // ── 3. 极简纯色（Notion 同款高级低饱和莫兰迪纯色 + 微纸感） ──
  htmlPreset('solid-cream', 'solid', '奶油纸', '温润柔和的米白纸感底色。', 'background:#f5f2eb', SOFT_GRAIN),
  htmlPreset('solid-warm-sand', 'solid', '暖沙', '低饱和大地暖米色调。', 'background:#e8dfd1', SOFT_GRAIN),
  htmlPreset('solid-mist-gray', 'solid', '雾灰', '冷静干净的中性浅灰。', 'background:#e6e8ec', SOFT_GRAIN),
  htmlPreset('solid-ice-blue', 'solid', '冰雾蓝', '柔和克制的浅灰蓝色。', 'background:#dce8f5', SOFT_GRAIN),
  htmlPreset('solid-sage', 'solid', '鼠尾草', '自然舒缓的灰绿色调。', 'background:#dceae2', SOFT_GRAIN),
  htmlPreset('solid-blush', 'solid', '柔粉陶', '低调优雅的干枯玫瑰粉。', 'background:#f2dfe2', SOFT_GRAIN),
  htmlPreset('solid-lilac', 'solid', '淡紫雾', '轻盈安静的浅灰紫色。', 'background:#e6e1f2', SOFT_GRAIN),
  htmlPreset('solid-terracotta', 'solid', '陶土红', '经典建筑暖陶土色调。', 'background:#c97b63', SOFT_GRAIN),
  htmlPreset('solid-slate', 'solid', '深岩蓝', '沉稳干练的深蓝灰色。', 'background:#334155', SOFT_GRAIN),
  htmlPreset('solid-charcoal', 'solid', '炭黑', '极简深邃的哑光炭黑。', 'background:#1c1d21', SOFT_GRAIN),

  // ── 4. 极简艺术（精致 SVG 抽象几何/建筑/等高线/山影，无任何杂乱文字） ──
  htmlPreset(
    'art-topo-lines',
    'minimal',
    '等高线',
    '柔和米灰纸面上的细腻地形等高线。',
    'background:#f4f2ec',
    `<svg viewBox="0 0 1200 260" preserveAspectRatio="xMidYMid slice" style="position:absolute;inset:0;width:100%;height:100%"><g fill="none" stroke="#9ca3af" stroke-opacity=".35" stroke-width="1.2"><path d="M-40 210 C180 120,380 250,620 150 C860 50,1040 170,1260 90"/><path d="M-40 175 C200 85,400 215,640 115 C880 15,1060 135,1260 55"/><path d="M-40 140 C220 50,420 180,660 80 C900 -20,1080 100,1260 20"/><path d="M-40 245 C160 155,360 285,600 185 C840 85,1020 205,1260 125"/><path d="M-40 105 C240 15,440 145,680 45 C920 -55,1100 65,1260 -15"/></g></svg>`,
  ),
  htmlPreset(
    'art-ink-ridge',
    'minimal',
    '远山留白',
    '水墨层次感远山剪影与清浅天色，克制东方意境。',
    'background:linear-gradient(180deg,#eef2f6 0%,#dde5ee 100%)',
    `<svg viewBox="0 0 1200 260" preserveAspectRatio="xMidYMid slice" style="position:absolute;inset:0;width:100%;height:100%"><circle cx="930" cy="74" r="34" fill="#fff" fill-opacity=".75"/><path d="M0 190 Q210 115 430 165 T880 145 T1200 175 L1200 260 L0 260 Z" fill="#94a3b8" fill-opacity=".28"/><path d="M0 215 Q260 150 540 195 T1040 170 T1200 205 L1200 260 L0 260 Z" fill="#64748b" fill-opacity=".34"/><path d="M0 238 Q320 185 680 220 T1200 215 L1200 260 L0 260 Z" fill="#334155" fill-opacity=".38"/></svg>`,
  ),
  htmlPreset(
    'art-soft-waves',
    'minimal',
    '晨曦层波',
    '柔和暖色半透明波浪叠层，温暖流动。',
    'background:linear-gradient(135deg,#fff7ed 0%,#ffedd5 100%)',
    `<svg viewBox="0 0 1200 260" preserveAspectRatio="xMidYMid slice" style="position:absolute;inset:0;width:100%;height:100%"><path d="M0 150 C260 70,540 220,860 130 C1020 85,1120 110,1200 95 L1200 260 L0 260 Z" fill="#fdba74" fill-opacity=".35"/><path d="M0 185 C300 120,560 245,900 165 C1060 125,1140 150,1200 140 L1200 260 L0 260 Z" fill="#fb923c" fill-opacity=".26"/><path d="M0 215 C320 170,640 255,960 195 C1090 170,1150 188,1200 182 L1200 260 L0 260 Z" fill="#f97316" fill-opacity=".18"/></svg>`,
  ),
  htmlPreset(
    'art-eclipse-rings',
    'minimal',
    '星轨日蚀',
    '深邃暗夜中的极细轨道圆环与微光，极具秩序美感。',
    'background:radial-gradient(circle at 68% 50%,#1e293b 0%,#0b1020 70%)',
    `<svg viewBox="0 0 1200 260" preserveAspectRatio="xMidYMid slice" style="position:absolute;inset:0;width:100%;height:100%"><defs><radialGradient id="g1" cx="50%" cy="50%" r="50%"><stop offset="0%" stop-color="#93c5fd" stop-opacity=".42"/><stop offset="100%" stop-color="#93c5fd" stop-opacity="0"/></radialGradient></defs><circle cx="810" cy="130" r="140" fill="url(#g1)"/><g fill="none" stroke="#e2e8f0" stroke-opacity=".18"><circle cx="810" cy="130" r="56" stroke-width="1.2"/><circle cx="810" cy="130" r="98" stroke-width="1"/><circle cx="810" cy="130" r="154" stroke-width=".9"/><circle cx="810" cy="130" r="228" stroke-width=".7"/></g><circle cx="810" cy="130" r="36" fill="#0f172a" stroke="#cbd5e1" stroke-opacity=".35" stroke-width="1"/></svg>`,
  ),
  htmlPreset(
    'art-bauhaus-calm',
    'minimal',
    '静谧几何',
    '低饱和奶油底上的柔和半圆与色块构图，致敬极简现代主义。',
    'background:#f3efe7',
    `<svg viewBox="0 0 1200 260" preserveAspectRatio="xMidYMid slice" style="position:absolute;inset:0;width:100%;height:100%"><rect x="740" y="0" width="210" height="260" fill="#d9e4dd"/><circle cx="740" cy="130" r="96" fill="#d88c73" fill-opacity=".86"/><circle cx="950" cy="210" r="78" fill="#52796f" fill-opacity=".75"/><rect x="140" y="56" width="110" height="148" rx="55" fill="#e6dccd"/></svg>`,
  ),
  htmlPreset(
    'art-studio-grid',
    'minimal',
    '建筑方格',
    '极细制图纸网格与柔和光斑，适合工程与设计方案。',
    'background:#f8fafc;background-image:linear-gradient(rgba(148,163,184,.18) 1px,transparent 1px),linear-gradient(90deg,rgba(148,163,184,.18) 1px,transparent 1px);background-size:28px 28px',
    `<div style="position:absolute;inset:0;background:radial-gradient(circle at 74% 38%,rgba(99,102,241,.14),transparent 46%),radial-gradient(circle at 26% 74%,rgba(14,165,233,.12),transparent 44%)"></div>`,
  ),

  // ── 5. 细腻动态（优雅低干扰动态氛围，平滑舒缓、不刺眼） ──
  livePreset(
    'live-aurora-drift',
    '极光慢流',
    '柔和青蓝与紫罗兰极光在深空缓慢飘移。',
    `<div style="height:100%;width:100%;position:relative;overflow:hidden;background:#0b1120"><div class="a"></div><div class="b"></div></div><style>html,body{margin:0;height:100%;overflow:hidden}.a,.b{position:absolute;inset:-40%;border-radius:46%;filter:blur(54px);opacity:.55}.a{background:radial-gradient(circle at 35% 40%,#38bdf8,transparent 56%),radial-gradient(circle at 70% 60%,#818cf8,transparent 58%);animation:d1 18s ease-in-out infinite alternate}.b{background:radial-gradient(circle at 60% 35%,#2dd4bf,transparent 52%),radial-gradient(circle at 28% 72%,#c084fc,transparent 55%);animation:d2 22s ease-in-out infinite alternate}@keyframes d1{from{transform:translate(-6%,-4%) rotate(0deg)}to{transform:translate(8%,6%) rotate(14deg)}}@keyframes d2{from{transform:translate(6%,4%) rotate(0deg)}to{transform:translate(-8%,-6%) rotate(-16deg)}}</style>`,
  ),
  livePreset(
    'live-silk-dawn',
    '晨光丝缎',
    '奶油杏、粉霞与淡蓝柔光如丝缎般缓缓呼吸。',
    `<div style="height:100%;width:100%;position:relative;overflow:hidden;background:#fdf8f6"><div class="g1"></div><div class="g2"></div></div><style>html,body{margin:0;height:100%;overflow:hidden}.g1,.g2{position:absolute;inset:-35%;filter:blur(56px);opacity:.72}.g1{background:radial-gradient(circle at 28% 36%,#fed7aa,transparent 52%),radial-gradient(circle at 74% 64%,#fbcfe8,transparent 54%);animation:s1 16s ease-in-out infinite alternate}.g2{background:radial-gradient(circle at 68% 28%,#bfdbfe,transparent 52%),radial-gradient(circle at 30% 78%,#fde68a,transparent 54%);animation:s2 20s ease-in-out infinite alternate}@keyframes s1{from{transform:translate(-4%,-3%) scale(1)}to{transform:translate(6%,5%) scale(1.08)}}@keyframes s2{from{transform:translate(5%,3%) scale(1.05)}to{transform:translate(-5%,-4%) scale(.96)}}</style>`,
  ),
  livePreset(
    'live-calm-waves',
    '静谧水波',
    '多层半透明蓝灰水波轻柔起伏。',
    `<div style="height:100%;width:100%;position:relative;overflow:hidden;background:linear-gradient(180deg,#e0f2fe 0%,#f0f9ff 100%)"><svg viewBox="0 0 1200 260" preserveAspectRatio="none" class="w w1"><path d="M0 140 Q150 90 300 140 T600 140 T900 140 T1200 140 L1200 260 L0 260 Z" fill="#7dd3fc" fill-opacity=".35"/></svg><svg viewBox="0 0 1200 260" preserveAspectRatio="none" class="w w2"><path d="M0 170 Q150 125 300 170 T600 170 T900 170 T1200 170 L1200 260 L0 260 Z" fill="#38bdf8" fill-opacity=".24"/></svg></div><style>html,body{margin:0;height:100%;overflow:hidden}.w{position:absolute;left:-10%;width:120%;height:100%;bottom:0}.w1{animation:wv 11s ease-in-out infinite alternate}.w2{animation:wv 15s ease-in-out infinite alternate-reverse}@keyframes wv{from{transform:translateX(-4%) translateY(0)}to{transform:translateX(4%) translateY(8px)}}</style>`,
  ),
  livePreset(
    'live-stardust',
    '微尘星河',
    '深邃午夜蓝中缓慢漂浮的细腻星点。',
    `<canvas id="c" style="display:block;width:100%;height:100%;background:radial-gradient(circle at 60% 40%,#172554,#090d1a 72%)"></canvas><script>(function(){var c=document.getElementById('c'),x=c.getContext('2d'),w,h,pts=[];function rs(){w=c.width=c.offsetWidth||800;h=c.height=c.offsetHeight||240;if(!pts.length){for(var i=0;i<54;i++)pts.push({x:Math.random()*w,y:Math.random()*h,r:.6+Math.random()*1.6,vx:(Math.random()-.5)*.18,vy:-.08-Math.random()*.16,a:.25+Math.random()*.6})}}rs();addEventListener('resize',rs);function loop(){x.clearRect(0,0,w,h);for(var i=0;i<pts.length;i++){var p=pts[i];p.x+=p.vx;p.y+=p.vy;if(p.y<-4)p.y=h+4;if(p.x<-4)p.x=w+4;if(p.x>w+4)p.x=-4;x.beginPath();x.arc(p.x,p.y,p.r,0,Math.PI*2);x.fillStyle='rgba(226,232,240,'+p.a+')';x.fill()}requestAnimationFrame(loop)}loop()})()</script>`,
  ),
  livePreset(
    'live-jade-breath',
    '青岚流韵',
    '柔和青绿与薄雾光斑随时间轻轻呼吸。',
    `<div style="height:100%;width:100%;position:relative;overflow:hidden;background:#ecfdf5"><div class="orb1"></div><div class="orb2"></div></div><style>html,body{margin:0;height:100%;overflow:hidden}.orb1,.orb2{position:absolute;border-radius:50%;filter:blur(48px)}.orb1{width:340px;height:340px;left:12%;top:-35%;background:rgba(52,211,153,.36);animation:br 14s ease-in-out infinite alternate}.orb2{width:380px;height:380px;right:8%;bottom:-45%;background:rgba(56,189,248,.30);animation:br 18s ease-in-out infinite alternate-reverse}@keyframes br{from{transform:translate(0,0) scale(.94)}to{transform:translate(28px,18px) scale(1.1)}}</style>`,
  ),
  livePreset(
    'live-obsidian-pulse',
    '曜石微光',
    '极简暗色背景上缓慢掠过的细腻银灰光带。',
    `<div style="height:100%;width:100%;position:relative;overflow:hidden;background:#111216"><div class="beam"></div></div><style>html,body{margin:0;height:100%;overflow:hidden}.beam{position:absolute;inset:-40% auto -40% -30%;width:45%;background:linear-gradient(90deg,transparent,rgba(226,232,240,.11),transparent);filter:blur(22px);transform:skewX(-22deg);animation:sw 14s ease-in-out infinite}@keyframes sw{0%{left:-45%}50%{left:105%}100%{left:-45%}}</style>`,
  ),
]

export function bannerGalleryId(kind: string, htmlOrUrl: string) {
  let hash = 2166136261
  const key = `${kind}\n${htmlOrUrl}`
  for (let i = 0; i < key.length; i += 1) {
    hash ^= key.charCodeAt(i)
    hash = Math.imul(hash, 16777619)
  }
  return `g-${(hash >>> 0).toString(16)}`
}

export function findBannerPreset(banner: PageBanner | null | undefined) {
  if (!banner) return null
  if (banner.kind === 'image') {
    const url = banner.url.trim()
    return BANNER_PRESETS.find((item) => item.kind === 'image' && item.url === url) ?? null
  }
  const html = banner.html.trim()
  return BANNER_PRESETS.find((item) => item.kind === banner.kind && item.html?.trim() === html) ?? null
}

export function isBannerPreset(banner: PageBanner) {
  return Boolean(findBannerPreset(banner))
}

export function presetsOf(kind: PageBannerKind) {
  return BANNER_PRESETS.filter((item) => item.kind === kind)
}

export function presetsByStyle(style: BannerStyleId) {
  return BANNER_PRESETS.filter((item) => item.style === style)
}

export function searchCuratedPhotoPresets(query: string): BannerPreset[] {
  const q = query.trim().toLowerCase()
  const photos = BANNER_PRESETS.filter((item) => item.kind === 'image')
  if (!q) return photos
  const tokens = q.split(/\s+/).filter(Boolean)
  return photos.filter((item) => {
    const hay = [item.title, item.note, item.credit ?? '', ...(item.keywords ?? [])].join(' ').toLowerCase()
    return tokens.every((t) => hay.includes(t))
  })
}
