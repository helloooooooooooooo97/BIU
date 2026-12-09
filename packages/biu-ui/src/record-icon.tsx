import { useEffect, useLayoutEffect, useState, type CSSProperties, type ReactNode } from 'react'
import { t as translate } from '@biu/public-i18n'
import { BIU_UI_I18N_NS, ensureBiuUiLocales } from './locales/index.ts'
import { ensureStyleTag } from './style-tag.ts'

ensureBiuUiLocales()

const useIsomorphicLayoutEffect = typeof document !== 'undefined' ? useLayoutEffect : useEffect

export type RecordIconColorId =
  | 'default'
  | 'gray'
  | 'brown'
  | 'orange'
  | 'amber'
  | 'green'
  | 'blue'
  | 'purple'
  | 'pink'
  | 'red'

export type RecordIconColor = {
  id: RecordIconColorId
  label: string
  value: string
  swatch: string
}

function makeIconColor(id: RecordIconColorId, value: string, swatch: string): RecordIconColor {
  return {
    id,
    get label() {
      return translate(`recordIcon.color.${id}`, undefined, { ns: BIU_UI_I18N_NS })
    },
    value,
    swatch,
  }
}

export const RECORD_ICON_COLORS: readonly RecordIconColor[] = [
  makeIconColor('default', 'currentColor', '#52525b'),
  makeIconColor('gray', '#787774', '#787774'),
  makeIconColor('brown', '#9f6b53', '#9f6b53'),
  makeIconColor('orange', '#d9730d', '#d9730d'),
  makeIconColor('amber', '#cb912f', '#cb912f'),
  makeIconColor('green', '#448361', '#448361'),
  makeIconColor('blue', '#337ea9', '#337ea9'),
  makeIconColor('purple', '#9065b0', '#9065b0'),
  makeIconColor('pink', '#c14c8a', '#c14c8a'),
  makeIconColor('red', '#d44c47', '#d44c47'),
] as const

const COLOR_MAP = new Map<string, RecordIconColor>(RECORD_ICON_COLORS.map((c) => [c.id, c]))

export type RecordIconDef = {
  id: string
  label: string
  keywords: string[]
  paths: readonly string[]
}

function makeIconDef(id: string, keywords: string[], paths: readonly string[]): RecordIconDef {
  return {
    id,
    get label() {
      return translate(`recordIcon.icon.${id}`, undefined, { ns: BIU_UI_I18N_NS })
    },
    keywords,
    paths,
  }
}

export const RECORD_ICON_DEFS: readonly RecordIconDef[] = [
  makeIconDef('file', ['doc', 'page', 'note', '文档', '页面', '笔记'], ['M14 2H7a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h10a2 2 0 0 0 2-2V7z', 'M14 2v5h5', 'M9 13h6', 'M9 17h4']),
  makeIconDef('book', ['book', 'wiki', 'knowledge', '书', '知识库', '阅读'], ['M4 5.5A2.5 2.5 0 0 1 6.5 3H20v17H6.5A2.5 2.5 0 0 0 4 22z', 'M4 19.5A2.5 2.5 0 0 1 6.5 17H20', 'M9 7h6']),
  makeIconDef('folder', ['folder', 'dir', 'project', '文件夹', '目录', '项目'], ['M3 6a2 2 0 0 1 2-2h4l2 2h8a2 2 0 0 1 2 2v10a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2z']),
  makeIconDef('inbox', ['inbox', 'tray', 'collect', '收件箱', '收集'], ['M4 4h16l2 10v5a2 2 0 0 1-2 2H4a2 2 0 0 1-2-2v-5z', 'M2 14h6l2 3h4l2-3h6']),
  makeIconDef('layers', ['layers', 'stack', 'design', '图层', '结构', '架构'], ['M12 3 3 8l9 5 9-5z', 'm3 12 9 5 9-5', 'm3 16 9 5 9-5']),
  makeIconDef('bookmark', ['bookmark', 'save', 'favorite', '书签', '收藏'], ['M6 3h12a1 1 0 0 1 1 1v17l-7-4-7 4V4a1 1 0 0 1 1-1z']),
  makeIconDef('clipboard', ['clipboard', 'task', 'plan', '清单', '任务', '计划'], ['M9 4h6a1 1 0 0 1 1 1v2H8V5a1 1 0 0 1 1-1z', 'M8 5H6a2 2 0 0 0-2 2v13a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V7a2 2 0 0 0-2-2h-2', 'M9 12h6', 'M9 16h4']),
  makeIconDef('notebook', ['notebook', 'journal', 'diary', '笔记本', '日记'], ['M6 3h12a2 2 0 0 1 2 2v14a2 2 0 0 1-2 2H6a1 1 0 0 1-1-1V4a1 1 0 0 1 1-1z', 'M9 3v18', 'M3 8h2', 'M3 12h2', 'M3 16h2']),
  makeIconDef('archive', ['archive', 'box', 'storage', '归档', '存档', '盒子'], ['M3 4h18v4H3z', 'M5 8v11a2 2 0 0 0 2 2h10a2 2 0 0 0 2-2V8', 'M10 12h4']),
  makeIconDef('tag', ['tag', 'label', 'category', '标签', '分类'], ['M20.59 13.41 13.42 20.58a2 2 0 0 1-2.83 0L3 13V4h9l8.59 8.59a2 2 0 0 1 0 .82z', 'M7.5 8.5a1 1 0 1 0 0 .01']),
  makeIconDef('check-circle', ['check', 'done', 'ok', 'todo', '完成', '勾选', '待办'], ['M12 22a10 10 0 1 0 0-20 10 10 0 0 0 0 20z', 'm8.5 12.5 2.5 2.5 4.8-5.5']),
  makeIconDef('list', ['list', 'menu', 'index', '列表', '目录', '索引'], ['M9 6h11', 'M9 12h11', 'M9 18h11', 'M4.5 6h.01', 'M4.5 12h.01', 'M4.5 18h.01']),
  makeIconDef('sparkles', ['sparkles', 'ai', 'magic', 'star', '灵感', '智能', '魔法'], ['m12 3 1.9 5.1L19 10l-5.1 1.9L12 17l-1.9-5.1L5 10l5.1-1.9z', 'm18 15 .9 2.1L21 18l-2.1.9L18 21l-.9-2.1L15 18l2.1-.9z']),
  makeIconDef('bulb', ['idea', 'bulb', 'light', '点子', '想法', '创意'], ['M9 18h6', 'M10 21h4', 'M8.5 14.5C7 13.3 6 11.7 6 9.5a6 6 0 1 1 12 0c0 2.2-1 3.8-2.5 5-.6.5-1 1.2-1 2H9.5c0-.8-.4-1.5-1-2z']),
  makeIconDef('bolt', ['bolt', 'fast', 'energy', 'action', '闪电', '效率', '快速'], ['M13 2 4 14h7l-1 8 10-12h-7z']),
  makeIconDef('rocket', ['rocket', 'launch', 'ship', 'product', '火箭', '发布', '启动'], ['M4.5 16.5c-1.5 1.26-2 5-2 5s3.74-.5 5-2c.71-.84.7-2.13-.09-2.91a2.18 2.18 0 0 0-2.91-.09z', 'm12 15-3-3a22 22 0 0 1 2-3.95A12.88 12.88 0 0 1 22 2c0 2.72-.78 7.5-6 11a22.35 22.35 0 0 1-4 2z', 'M9 12H4s.55-3.03 2-4c1.62-1.08 5 0 5 0', 'M12 15v5s3.03-.55 4-2c1.08-1.62 0-5 0-5']),
  makeIconDef('code', ['code', 'dev', 'engineering', '代码', '开发', '技术'], ['m8 7-5 5 5 5', 'm16 7 5 5-5 5', 'm14 4-4 16']),
  makeIconDef('terminal', ['terminal', 'cli', 'shell', 'ops', '终端', '命令行', '运维'], ['M4 5h16a2 2 0 0 1 2 2v10a2 2 0 0 1-2 2H4a2 2 0 0 1-2-2V7a2 2 0 0 1 2-2z', 'm7 9 3 3-3 3', 'M12 15h5']),
  makeIconDef('cpu', ['cpu', 'chip', 'system', 'hardware', '芯片', '系统', '算力'], ['M7 7h10v10H7z', 'M10 10h4v4h-4z', 'M9 3v4', 'M15 3v4', 'M9 17v4', 'M15 17v4', 'M3 9h4', 'M3 15h4', 'M17 9h4', 'M17 15h4']),
  makeIconDef('database', ['database', 'data', 'table', 'sql', '数据库', '数据', '表格'], ['M12 3C7.03 3 3 4.57 3 6.5S7.03 10 12 10s9-1.57 9-3.5S16.97 3 12 3z', 'M3 6.5v11C3 19.43 7.03 21 12 21s9-1.57 9-3.5v-11', 'M3 12c0 1.93 4.03 3.5 9 3.5s9-1.57 9-3.5']),
  makeIconDef('globe', ['globe', 'web', 'world', 'public', '全球', '网站', '世界'], ['M12 22a10 10 0 1 0 0-20 10 10 0 0 0 0 20z', 'M2 12h20', 'M12 2a15.3 15.3 0 0 1 4 10 15.3 15.3 0 0 1-4 10 15.3 15.3 0 0 1-4-10 15.3 15.3 0 0 1 4-10z']),
  makeIconDef('compass', ['compass', 'explore', 'roadmap', 'guide', '指南针', '路线图', '探索'], ['M12 22a10 10 0 1 0 0-20 10 10 0 0 0 0 20z', 'm16.24 7.76-2.12 6.36-6.36 2.12 2.12-6.36z']),
  makeIconDef('flame', ['flame', 'fire', 'hot', 'streak', '火焰', '热门', '活力'], ['M12 22c4.5 0 7.5-3 7.5-7.5 0-3.5-2-6.2-4.5-8.5-.2 2.2-1.2 3.5-2.5 4-1-3-1.5-5.5-1-8C7.5 4.5 4.5 9.2 4.5 14.5 4.5 19 7.5 22 12 22z']),
  makeIconDef('target', ['target', 'goal', 'okr', 'focus', '目标', '专注'], ['M12 22a10 10 0 1 0 0-20 10 10 0 0 0 0 20z', 'M12 18a6 6 0 1 0 0-12 6 6 0 0 0 0 12z', 'M12 14a2 2 0 1 0 0-4 2 2 0 0 0 0 4z']),
  makeIconDef('user', ['user', 'profile', 'avatar', 'me', '个人', '头像', '用户'], ['M12 12a4 4 0 1 0 0-8 4 4 0 0 0 0 8z', 'M4 20a8 8 0 0 1 16 0']),
  makeIconDef('users', ['users', 'team', 'group', 'people', '团队', '成员', '协作'], ['M9 11a3.5 3.5 0 1 0 0-7 3.5 3.5 0 0 0 0 7z', 'M2 20a7 7 0 0 1 14 0', 'M16.5 4.5a3 3 0 0 1 0 6', 'M18 14a5.5 5.5 0 0 1 4 5.5']),
  makeIconDef('heart', ['heart', 'love', 'health', 'life', '喜爱', '生活', '健康'], ['M12 20.5s-7.5-4.7-9.2-9.1C1.7 8.4 3.6 5 7 5c2 0 3.6 1.1 5 2.9C13.4 6.1 15 5 17 5c3.4 0 5.3 3.4 4.2 6.4-1.7 4.4-9.2 9.1-9.2 9.1z']),
  makeIconDef('star', ['star', 'featured', 'best', '星标', '精选', '重要'], ['m12 3 2.8 5.7 6.2.9-4.5 4.4 1.1 6.2L12 17.3 6.4 20.2l1.1-6.2L3 9.6l6.2-.9z']),
  makeIconDef('home', ['home', 'house', 'workspace', '主页', '首页', '工作区'], ['m3 10.5 9-7.5 9 7.5', 'M5 9.5V20a1 1 0 0 0 1 1h12a1 1 0 0 0 1-1V9.5', 'M9.5 21v-6h5v6']),
  makeIconDef('calendar', ['calendar', 'date', 'schedule', 'event', '日历', '日程', '计划'], ['M4 6h16a2 2 0 0 1 2 2v12a2 2 0 0 1-2 2H4a2 2 0 0 1-2-2V8a2 2 0 0 1 2-2z', 'M8 2v4', 'M16 2v4', 'M2 10h20']),
  makeIconDef('clock', ['clock', 'time', 'history', 'timer', '时间', '历史', '日程'], ['M12 22a10 10 0 1 0 0-20 10 10 0 0 0 0 20z', 'M12 6v6l4 2']),
  makeIconDef('mail', ['mail', 'email', 'newsletter', '邮件', '联系'], ['M3 6h18a2 2 0 0 1 2 2v10a2 2 0 0 1-2 2H3a2 2 0 0 1-2-2V8a2 2 0 0 1 2-2z', 'm3 7 9 6 9-6']),
  makeIconDef('message', ['message', 'chat', 'feedback', 'meeting', '对话', '沟通', '会议'], ['M4 5h16a2 2 0 0 1 2 2v9a2 2 0 0 1-2 2H9l-5 3v-3a2 2 0 0 1-2-2V7a2 2 0 0 1 2-2z']),
  makeIconDef('bell', ['bell', 'alert', 'reminder', '通知', '提醒'], ['M6 8a6 6 0 0 1 12 0c0 5 2 7 2 7H4s2-2 2-7', 'M10 19a2 2 0 0 0 4 0']),
  makeIconDef('music', ['music', 'audio', 'podcast', '音乐', '音频', '播客'], ['M9 18V6l11-2v12', 'M6.5 20.5a2.5 2.5 0 1 0 0-5 2.5 2.5 0 0 0 0 5z', 'M17.5 18.5a2.5 2.5 0 1 0 0-5 2.5 2.5 0 0 0 0 5z']),
  makeIconDef('camera', ['camera', 'photo', 'media', '摄影', '照片', '媒体'], ['M4 8h3l2-3h6l2 3h3a2 2 0 0 1 2 2v8a2 2 0 0 1-2 2H4a2 2 0 0 1-2-2v-8a2 2 0 0 1 2-2z', 'M12 16a3 3 0 1 0 0-6 3 3 0 0 0 0 6z']),
  makeIconDef('palette', ['palette', 'design', 'art', 'color', '设计', '艺术', '配色'], ['M12 3a9 9 0 1 0 0 18h1.5a2.5 2.5 0 0 0 0-5H12a2 2 0 0 1 0-4h4.5A4.5 4.5 0 0 0 12 3z', 'M7.5 10.5h.01', 'M10.5 7.5h.01', 'M14.5 7.5h.01']),
  makeIconDef('pen', ['pen', 'write', 'edit', 'blog', '写作', '编辑', '博客'], ['m15 5 4 4L8 20H4v-4z', 'm13 7 4 4']),
  makeIconDef('image', ['image', 'gallery', 'visual', '图库', '图片', '视觉'], ['M4 5h16a2 2 0 0 1 2 2v10a2 2 0 0 1-2 2H4a2 2 0 0 1-2-2V7a2 2 0 0 1 2-2z', 'M8.5 10.5a1.5 1.5 0 1 0 0-3 1.5 1.5 0 0 0 0 3z', 'm21 16-5-5-6 6-2-2-4 4']),
  makeIconDef('chart', ['chart', 'analytics', 'metrics', 'growth', '图表', '分析', '指标'], ['M4 19h16', 'M7 16v-5', 'M12 16V8', 'M17 16v-9']),
  makeIconDef('pie', ['pie', 'budget', 'finance', 'report', '占比', '财务', '报表'], ['M12 3v9h9A9 9 0 1 1 12 3z', 'M15 3.5A9 9 0 0 1 20.5 9H15z']),
  makeIconDef('briefcase', ['briefcase', 'work', 'business', 'company', '工作', '商务', '公司'], ['M4 8h16a2 2 0 0 1 2 2v8a2 2 0 0 1-2 2H4a2 2 0 0 1-2-2v-8a2 2 0 0 1 2-2z', 'M9 8V6a2 2 0 0 1 2-2h2a2 2 0 0 1 2 2v2', 'M2 13h20']),
  makeIconDef('cart', ['cart', 'shop', 'order', 'commerce', '购物', '订单', '电商'], ['M3 4h2l2.4 10.5a2 2 0 0 0 2 1.5h8.2a2 2 0 0 0 1.9-1.5L21 8H7', 'M9.5 20a1 1 0 1 0 0-2 1 1 0 0 0 0 2z', 'M17.5 20a1 1 0 1 0 0-2 1 1 0 0 0 0 2z']),
  makeIconDef('gift', ['gift', 'reward', 'event', '礼物', '奖励', '活动'], ['M4 9h16v11a1 1 0 0 1-1 1H5a1 1 0 0 1-1-1z', 'M3 9h18V7a1 1 0 0 0-1-1H4a1 1 0 0 0-1 1z', 'M12 6v15', 'M12 6H9a2 2 0 1 1 0-4c2.5 0 3 4 3 4z', 'M12 6h3a2 2 0 1 0 0-4c-2.5 0-3 4-3 4z']),
  makeIconDef('shield', ['shield', 'security', 'policy', '安全', '权限', '合规'], ['M12 3 5 6v6c0 4.5 3 7.8 7 9 4-1.2 7-4.5 7-9V6z']),
  makeIconDef('lock', ['lock', 'private', 'secret', '私密', '加密', '锁定'], ['M5 11h14a2 2 0 0 1 2 2v6a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2v-6a2 2 0 0 1 2-2z', 'M8 11V7a4 4 0 1 1 8 0v4']),
  makeIconDef('key', ['key', 'access', 'token', '密钥', '钥匙', '凭证'], ['M8 15a4 4 0 1 1 3.46-2H21v3h-3v2h-3v-2h-3.54A4 4 0 0 1 8 15z']),
  makeIconDef('sun', ['sun', 'morning', 'day', 'daily', '太阳', '日常', '晴朗'], ['M12 16a4 4 0 1 0 0-8 4 4 0 0 0 0 8z', 'M12 2v2', 'M12 20v2', 'M4.93 4.93l1.41 1.41', 'M17.66 17.66l1.41 1.41', 'M2 12h2', 'M20 12h2', 'M4.93 19.07l1.41-1.41', 'M17.66 6.34l1.41-1.41']),
] as const

const ICON_MAP = new Map<string, RecordIconDef>(RECORD_ICON_DEFS.map((item) => [item.id, item]))

export type ParsedRecordIcon =
  | { kind: 'empty' }
  | { kind: 'emoji'; emoji: string }
  | { kind: 'icon'; iconId: string; colorId: RecordIconColorId; color: string; def: RecordIconDef }
  | { kind: 'image'; url: string; shape: 'rounded' | 'circle' }

export function isSafeRecordIconUrl(raw: string): boolean {
  const url = raw.trim()
  if (!url) return false
  if (url.startsWith('/api/')) return true
  if (url.startsWith('data:image/')) return true
  try {
    const parsed = new URL(url)
    return parsed.protocol === 'https:' || parsed.protocol === 'http:'
  } catch {
    return false
  }
}

export function formatRecordSvgIcon(iconId: string, colorId: RecordIconColorId = 'default'): string {
  const safeIcon = ICON_MAP.has(iconId) ? iconId : 'file'
  const safeColor = COLOR_MAP.has(colorId) ? colorId : 'default'
  return `icon:${safeIcon}:${safeColor}`
}

export function formatRecordImageIcon(url: string, shape: 'rounded' | 'circle' = 'rounded'): string {
  const clean = url.trim()
  if (!isSafeRecordIconUrl(clean)) return ''
  return `${shape === 'circle' ? 'img-circle:' : 'img:'}${clean}`
}

function takeGraphemes(text: string, limit = 2): string {
  if (!text) return ''
  if (typeof Intl !== 'undefined' && typeof Intl.Segmenter === 'function') {
    const seg = new Intl.Segmenter(undefined, { granularity: 'grapheme' })
    const out: string[] = []
    for (const part of seg.segment(text)) {
      if (part.segment) out.push(part.segment)
      if (out.length >= limit) break
    }
    return out.join('')
  }
  return [...text].slice(0, limit).join('')
}

export function parseRecordIcon(raw: unknown): ParsedRecordIcon {
  const text = String(raw ?? '').trim()
  if (!text) return { kind: 'empty' }
  if (text.startsWith('icon:')) {
    const [, iconId = '', rawColor = 'default'] = text.split(':')
    const def = ICON_MAP.get(iconId)
    if (def) {
      const color = COLOR_MAP.get(rawColor) ?? RECORD_ICON_COLORS[0]!
      return { kind: 'icon', iconId: def.id, colorId: color.id, color: color.value, def }
    }
  }
  if (text.startsWith('img-circle:')) {
    const url = text.slice('img-circle:'.length).trim()
    if (isSafeRecordIconUrl(url)) return { kind: 'image', url, shape: 'circle' }
    return { kind: 'empty' }
  }
  if (text.startsWith('img:')) {
    const url = text.slice('img:'.length).trim()
    if (isSafeRecordIconUrl(url)) return { kind: 'image', url, shape: 'rounded' }
    return { kind: 'empty' }
  }
  return { kind: 'emoji', emoji: takeGraphemes(text, 2) }
}

/** 规范化任意图标值：保留 `icon:`、`img:`、`img-circle:` 与完整 Emoji grapheme（含 ZWJ / 肤色修饰符）。 */
export function normalizeRecordIconValue(raw: unknown): string {
  const parsed = parseRecordIcon(raw)
  if (parsed.kind === 'empty') return ''
  if (parsed.kind === 'emoji') return parsed.emoji
  if (parsed.kind === 'icon') return formatRecordSvgIcon(parsed.iconId, parsed.colorId)
  return formatRecordImageIcon(parsed.url, parsed.shape)
}

export function isRecordImageIcon(raw: unknown): boolean {
  return parseRecordIcon(raw).kind === 'image'
}

const STYLE_ID = 'biu-public-ui-record-icon'
const CSS = `
.biu-record-icon{display:inline-flex;align-items:center;justify-content:center;flex:none;line-height:1;user-select:none;vertical-align:middle}
.biu-record-icon-svg svg{width:86%;height:86%;display:block}
.biu-record-icon-img{overflow:hidden;border-radius:22%;background:color-mix(in srgb,var(--biu-color-surface,#ffffff) 88%,var(--biu-color-bg-hover,#f4f4f5));box-shadow:inset 0 0 0 1px color-mix(in srgb,var(--biu-color-border,rgba(0,0,0,.1)) 70%,transparent)}
.biu-record-icon-img.is-circle{border-radius:9999px}
.biu-record-icon-img img{width:100%;height:100%;object-fit:cover;display:block}
.biu-record-icon-broken{width:100%;height:100%;display:inline-flex;align-items:center;justify-content:center;color:var(--biu-color-text-subtle,#71717a);opacity:.72}
`

export function ensureRecordIconStyle() {
  ensureStyleTag(STYLE_ID, CSS)
}

export function RecordSvgGlyph({ def, color = 'currentColor', size = '1em' }: { def: RecordIconDef; color?: string; size?: number | string }) {
  return (
    <svg
      viewBox="0 0 24 24"
      width={size}
      height={size}
      fill="none"
      stroke={color}
      strokeWidth={1.85}
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
    >
      {def.paths.map((d, index) => (
        <path key={index} d={d} />
      ))}
    </svg>
  )
}

export function RecordIconView({
  value,
  className = '',
  size,
  alt = '',
  fallback = null,
}: {
  value?: string | null
  className?: string
  size?: number | string
  alt?: string
  fallback?: ReactNode
}) {
  useIsomorphicLayoutEffect(() => {
    ensureRecordIconStyle()
  }, [])
  const parsed = parseRecordIcon(value)
  const [broken, setBroken] = useState(false)

  useEffect(() => {
    setBroken(false)
  }, [value])

  if (parsed.kind === 'empty') return <>{fallback}</>

  const boxStyle: CSSProperties | undefined =
    size !== undefined
      ? {
          width: typeof size === 'number' ? `${size}px` : size,
          height: typeof size === 'number' ? `${size}px` : size,
          fontSize: typeof size === 'number' ? `${Math.round(size * 0.78)}px` : undefined,
        }
      : undefined

  if (parsed.kind === 'emoji') {
    return (
      <span className={`biu-record-icon biu-record-icon-emoji ${className}`.trim()} style={boxStyle} aria-hidden={!alt || undefined}>
        {parsed.emoji}
      </span>
    )
  }

  if (parsed.kind === 'icon') {
    return (
      <span
        className={`biu-record-icon biu-record-icon-svg ${className}`.trim()}
        style={{ ...boxStyle, color: parsed.color }}
        aria-hidden={!alt || undefined}
      >
        <RecordSvgGlyph def={parsed.def} color="currentColor" size="100%" />
      </span>
    )
  }

  return (
    <span
      className={`biu-record-icon biu-record-icon-img ${parsed.shape === 'circle' ? 'is-circle' : ''} ${className}`.trim()}
      style={boxStyle}
    >
      {broken ? (
        <span className="biu-record-icon-broken" aria-hidden="true">
          <RecordSvgGlyph def={RECORD_ICON_DEFS[0]!} color="currentColor" size="65%" />
        </span>
      ) : (
        <img
          src={parsed.url}
          alt={alt}
          loading="lazy"
          decoding="async"
          referrerPolicy="no-referrer"
          onError={() => setBroken(true)}
        />
      )}
    </span>
  )
}
