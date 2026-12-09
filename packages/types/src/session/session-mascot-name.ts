/** 按人脸颜色 / 外形 / 眼睛取的会话小名。 */
export const MASCOT_COLOR_NAME: Record<string, string> = {
  black: '墨',
  brown: '栗',
  red: '赤',
  orange: '橙',
  yellow: '金',
  green: '翠',
  cyan: '青',
  blue: '蓝',
  violet: '紫',
  magenta: '玫',
  gray: '灰',
}

/** 外形字：团、石、云、叶等，对应 grok 形状。 */
export const MASCOT_SHAPE_NAME: Record<string, string> = {
  blob: '团',
  pebble: '石',
  bean: '豆',
  egg: '蛋',
  squircle: '方',
  tablet: '板',
  capsule: '囊',
  cylinder: '柱',
  hex: '晶',
  gem: '宝',
  crystal: '璃',
  wedge: '角',
  shield: '盾',
  dome: '圆',
  arch: '拱',
  cloud: '云',
  teardrop: '露',
  leaf: '叶',
}

/** 眼睛字：爱、美、新这类称呼，按 rest eye 帧取。 */
export const MASCOT_EYE_NAME = [
  '爱',
  '美',
  '新',
  '灵',
  '闪',
  '笑',
  '圆',
  '星',
  '月',
  '风',
  '暖',
  '安',
  '宁',
  '欢',
  '巧',
  '真',
  '亮',
  '软',
  '糯',
  '萌',
  '宝',
  '喜',
  '乐',
  '盼',
  '安',
] as const

/** 英文颜色词（短促易读，适配侧栏单行宽度）。 */
export const MASCOT_COLOR_NAME_EN: Record<string, string> = {
  black: 'Onyx',
  brown: 'Amber',
  red: 'Ruby',
  orange: 'Coral',
  yellow: 'Gold',
  green: 'Jade',
  cyan: 'Cyan',
  blue: 'Azure',
  violet: 'Violet',
  magenta: 'Rose',
  gray: 'Mist',
}

/** 英文外形词，对应 grok 形状。 */
export const MASCOT_SHAPE_NAME_EN: Record<string, string> = {
  blob: 'Blob',
  pebble: 'Pebble',
  bean: 'Bean',
  egg: 'Egg',
  squircle: 'Tile',
  tablet: 'Slate',
  capsule: 'Pod',
  cylinder: 'Pillar',
  hex: 'Hex',
  gem: 'Gem',
  crystal: 'Crystal',
  wedge: 'Wedge',
  shield: 'Shield',
  dome: 'Dome',
  arch: 'Arch',
  cloud: 'Cloud',
  teardrop: 'Drop',
  leaf: 'Leaf',
}

/** 英文眼神词，与 MASCOT_EYE_NAME 一一对应（25 项）。 */
export const MASCOT_EYE_NAME_EN = [
  'Neo',
  'Star',
  'Nova',
  'Wisp',
  'Spark',
  'Beam',
  'Pip',
  'Luna',
  'Sol',
  'Breeze',
  'Glow',
  'Calm',
  'Zen',
  'Joy',
  'Nimble',
  'True',
  'Bright',
  'Soft',
  'Plush',
  'Mint',
  'Echo',
  'Bliss',
  'Muse',
  'Hope',
  'Drift',
] as const

function isEnglishLocale(locale?: string | null): boolean {
  if (!locale) return false
  const first = locale.split(',')[0]?.split(';')[0]?.trim().toLowerCase() ?? ''
  return first === 'en' || first.startsWith('en-') || first.startsWith('en_')
}

export function nameFromSessionMascot(
  mascot: { shape: string; color: string; eye?: number },
  locale?: string | null,
): string {
  const eyeIndex =
    typeof mascot.eye === 'number' && Number.isFinite(mascot.eye)
      ? Math.abs(Math.trunc(mascot.eye)) % MASCOT_EYE_NAME.length
      : 0
  if (isEnglishLocale(locale)) {
    const color = MASCOT_COLOR_NAME_EN[mascot.color] ?? 'Mist'
    const shape = MASCOT_SHAPE_NAME_EN[mascot.shape] ?? 'Blob'
    const eye = MASCOT_EYE_NAME_EN[eyeIndex] ?? 'Neo'
    return `${color} ${shape} ${eye}`
  }
  const color = MASCOT_COLOR_NAME[mascot.color] ?? '灰'
  const shape = MASCOT_SHAPE_NAME[mascot.shape] ?? '团'
  const eye = MASCOT_EYE_NAME[eyeIndex] ?? '爱'
  return `${color}${shape}${eye}`
}

/** 判断标题是否仍为该形象自动生成的默认名（中文或英文），用于避免覆盖用户自定义命名。 */
export function isAutoSessionMascotName(
  title: string | undefined | null,
  mascot?: { shape: string; color: string; eye?: number } | null,
): boolean {
  if (!mascot) return false
  const trimmed = String(title ?? '').trim()
  if (!trimmed) return true
  return (
    trimmed === nameFromSessionMascot(mascot, 'zh-CN') ||
    trimmed === nameFromSessionMascot(mascot, 'en-US')
  )
}

/**
 * 若会话标题仍为自动生成的形象默认名（未手动重命名），则按当前界面语言展示对应版本；
 * 若用户已自定义名称，则保持原样不变。
 */
export function localizeSessionMascotTitle(
  title: string | undefined | null,
  mascot?: { shape: string; color: string; eye?: number } | null,
  locale?: string | null,
): string {
  const trimmed = String(title ?? '').trim()
  if (mascot && isAutoSessionMascotName(trimmed, mascot)) {
    return nameFromSessionMascot(mascot, locale)
  }
  return trimmed
}
