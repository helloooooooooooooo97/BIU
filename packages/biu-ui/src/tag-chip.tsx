import { useEffect, useLayoutEffect, type CSSProperties, type ReactNode } from 'react'

const useIsomorphicLayoutEffect = typeof document !== 'undefined' ? useLayoutEffect : useEffect

const STYLE_ID = 'biu-public-ui-tag-chip'
const CSS = `
.biu-tag-wrap{display:inline-flex;align-items:center;vertical-align:middle;border:0;background:transparent;padding:0;margin:0;line-height:0;cursor:pointer;font:inherit}
.biu-tags{display:inline-flex;flex-wrap:wrap;gap:var(--biu-space-1);align-items:center;vertical-align:middle;min-width:0;max-width:100%}
.biu-tag{display:inline-flex;align-items:center;box-sizing:border-box;vertical-align:middle;gap:var(--biu-space-1);height:var(--biu-space-5);padding:0 var(--biu-pad-chip-x);border-radius:var(--biu-radius-sm);font-size:var(--biu-chat-chip-font-size,var(--biu-font-size-3));font-weight:var(--biu-font-weight-medium);line-height:var(--biu-space-5);background:color-mix(in srgb,var(--biu-tag,var(--biu-color-emphasis)) 22%,transparent);color:var(--biu-tag,var(--biu-color-emphasis));max-width:160px}
.biu-tag.is-btn{cursor:pointer}
.biu-tag.is-on{background:color-mix(in srgb,var(--biu-tag,var(--biu-color-emphasis)) 34%,transparent)}
.biu-tag-icon{display:inline-flex;width:var(--biu-size-icon,14px);height:var(--biu-size-icon,14px);flex:none;align-items:center;justify-content:center;color:inherit}
.biu-tag-icon svg,.biu-tag-icon .fsdb-field-glyph,.biu-tag-icon .fsdb-field-hero{width:var(--biu-size-icon,14px);height:var(--biu-size-icon,14px);display:block;color:inherit}
.biu-tag-icon .fsdb-record-emoji{width:var(--biu-size-icon,14px);height:var(--biu-size-icon,14px);font-size:var(--biu-chat-chip-font-size,var(--biu-font-size-3))}
.biu-tag-label{display:block;min-width:0;height:100%;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;line-height:inherit}
.biu-tag-x{border:0;background:transparent;padding:0;margin:0;color:inherit;opacity:.55;cursor:pointer;display:inline-flex;line-height:0}
.biu-tag-x:hover{opacity:1}
`

export const TAG_TONES = [
  'var(--biu-color-ink-blue)',
  'var(--biu-color-ink-purple)',
  'var(--biu-color-ink-orange)',
  'var(--biu-color-ink-green)',
  'var(--biu-color-ink-red)',
  'var(--biu-color-ink-pink)',
  'var(--biu-color-ink-gold)',
  'var(--biu-color-ink-gray)',
] as const
/** 日间叠在近黑墨上，夜间叠在纯白上；少掺色相。 */
export const TAG_INK_BASE = 'var(--biu-color-text)'

export function tagTextColor(tone: string, strength = 8) {
  return `color-mix(in srgb, ${tone} ${strength}%, ${TAG_INK_BASE})`
}

/** 浅底仍叠在透明上，不改成白色色块。 */
export function tagWashColor(tone: string, strength = 22) {
  return `color-mix(in srgb, ${tone} ${strength}%, transparent)`
}

/** 分面色板里的玫红。 */
export const TAG_TONE_ROSE = 'var(--biu-color-ink-pink)' as const
export const TAG_TONE_BLUE = 'var(--biu-color-ink-blue)' as const
export const TAG_TONE_ORANGE = 'var(--biu-color-ink-orange)' as const
export const TAG_TONE_GREEN = 'var(--biu-color-ink-green)' as const
export const TAG_TONE_RED = 'var(--biu-color-ink-red)' as const
export const TAG_TONE_PURPLE = 'var(--biu-color-ink-purple)' as const
export const TAG_TONE_GRAY = 'var(--biu-color-ink-gray)' as const

export function tagTone(id: string) {
  let hash = 0
  const key = String(id ?? '')
  for (let i = 0; i < key.length; i += 1) hash = (hash * 33 + key.charCodeAt(i)) >>> 0
  return TAG_TONES[hash % TAG_TONES.length]!
}

/**
 * 动作按钮统一语义色系（复用标签 --biu-color-ink-* 调色板）：
 * - 红（危险 / 破坏）：delete / uninstall / remove / trash / purge / clear / tone='danger'
 * - 绿（启动 / 激活 / 恢复）：start / play / run / enable / pack / install / restore / resume
 * - 橙（停止 / 停用 / 暂停）：stop / disable / pause / close / archive
 * - 蓝（进入 / 创建 / 协作）：chat / open / open-split / open-page / add-child / add-subpage / add-subtask / create / new / fork / send / deliver / invite / report / progress
 * - 紫（编辑 / 配置 / 工具）：rename / edit / sandbox / compact / config / settings
 * - 灰（中性 / 默认）：未显式归类的动作统一落入中性灰，避免随机着色破坏语义
 */
export function actionTone(id: string, tone?: string): string {
  const key = String(id ?? '').trim().toLowerCase()
  if (
    tone === 'danger' ||
    key === 'uninstall' ||
    key === 'delete' ||
    key === 'remove' ||
    key === 'trash' ||
    key === 'purge' ||
    key === 'clear'
  ) {
    return TAG_TONE_RED
  }
  if (
    key === 'start' ||
    key === 'play' ||
    key === 'run' ||
    key === 'enable' ||
    key === 'pack' ||
    key === 'install' ||
    key === 'restore' ||
    key === 'resume'
  ) {
    return TAG_TONE_GREEN
  }
  if (key === 'stop' || key === 'disable' || key === 'pause' || key === 'close' || key === 'archive') {
    return TAG_TONE_ORANGE
  }
  if (
    key === 'chat' ||
    key === 'open' ||
    key === 'open-split' ||
    key === 'open-page' ||
    key === 'add-child' ||
    key === 'add-subpage' ||
    key === 'add-subtask' ||
    key === 'create' ||
    key === 'new' ||
    key === 'fork' ||
    key === 'send' ||
    key === 'deliver' ||
    key === 'invite' ||
    key === 'report' ||
    key === 'progress'
  ) {
    return TAG_TONE_BLUE
  }
  if (
    key === 'rename' ||
    key === 'edit' ||
    key === 'sandbox' ||
    key === 'compact' ||
    key === 'config' ||
    key === 'settings'
  ) {
    return TAG_TONE_PURPLE
  }
  return TAG_TONE_GRAY
}

let installedStyleEl: HTMLStyleElement | null = null

export function ensureTagChipStyle() {
  if (typeof document === 'undefined') return
  if (installedStyleEl?.isConnected) return
  let style = document.getElementById(STYLE_ID) as HTMLStyleElement | null
  if (!style) {
    style = document.createElement('style')
    style.id = STYLE_ID
    style.textContent = CSS
    document.head.appendChild(style)
  }
  installedStyleEl = style
}

export function TagChipCloseMark() {
  return (
    <svg aria-hidden viewBox="0 0 16 16" width="12" height="12" fill="currentColor">
      <path d="M3.72 3.72a.75.75 0 0 1 1.06 0L8 6.94l3.22-3.22a.75.75 0 1 1 1.06 1.06L9.06 8l3.22 3.22a.75.75 0 1 1-1.06 1.06L8 9.06l-3.22 3.22a.75.75 0 1 1-1.06-1.06L6.94 8 3.72 4.78a.75.75 0 0 1 0-1.06z" />
    </svg>
  )
}

export function TagChip({
  id,
  label,
  onRemove,
  onClick,
  active,
  icon,
  tone,
}: {
  id: string
  label: string
  onRemove?: () => void
  onClick?: () => void
  active?: boolean
  icon?: ReactNode
  tone?: string
}) {
  useIsomorphicLayoutEffect(() => {
    ensureTagChipStyle()
  }, [])
  const chip = (
    <span
      className={`biu-tag${active ? ' is-on' : ''}${onClick ? ' is-btn' : ''}`}
      data-tag-id={id}
      style={{ '--biu-tag': tone || tagTone(id) } as CSSProperties}
      title={label}
    >
      {icon ? <span className="biu-tag-icon">{icon}</span> : null}
      <span className="biu-tag-label">{label}</span>
      {onRemove ? (
        <button
          type="button"
          className="biu-tag-x"
          aria-label={`移除 ${label}`}
          onClick={(event) => {
            event.stopPropagation()
            onRemove()
          }}
        >
          <TagChipCloseMark />
        </button>
      ) : null}
    </span>
  )
  if (!onClick) return chip
  return (
    <button
      type="button"
      className="biu-tag-wrap"
      data-tag-id={id}
      onClick={(event) => {
        event.stopPropagation()
        onClick()
      }}
    >
      {chip}
    </button>
  )
}

export function TagChips({ children }: { children: ReactNode }) {
  useIsomorphicLayoutEffect(() => {
    ensureTagChipStyle()
  }, [])
  return <span className="biu-tags">{children}</span>
}
