import { readStorageString, writeStorageString } from '@biu/biu-ui/client-storage'

export type ThemeMode = 'light' | 'dark'
export type ThemeAccent = 'blue' | 'purple' | 'green' | 'orange' | 'pink' | 'red'
export type ShellLayoutMode = 'default' | 'inspector-left' | 'mirrored'

export const THEME_STORAGE_KEY = 'biu.theme.mode'
export const ACCENT_STORAGE_KEY = 'biu.theme.accent'
export const LAYOUT_STORAGE_KEY = 'biu.theme.layout'

export const SHELL_LAYOUTS: ReadonlyArray<{
  id: ShellLayoutMode
  label: string
  hint: string
  columns: readonly ['sidebar' | 'chat' | 'inspector', 'sidebar' | 'chat' | 'inspector', 'sidebar' | 'chat' | 'inspector']
}> = [
  { id: 'default', label: '标准（左中右）', hint: '侧栏 · 会话 · 检查器', columns: ['sidebar', 'chat', 'inspector'] },
  { id: 'inspector-left', label: '检查器居左', hint: '侧栏 · 检查器 · 会话', columns: ['sidebar', 'inspector', 'chat'] },
  { id: 'mirrored', label: '镜像（右中左）', hint: '检查器 · 会话 · 侧栏', columns: ['inspector', 'chat', 'sidebar'] },
]

const LAYOUT_SET = new Set<ShellLayoutMode>(SHELL_LAYOUTS.map((item) => item.id))

export const THEME_ACCENTS: ReadonlyArray<{ id: ThemeAccent; label: string; colorVar: string }> = [
  { id: 'blue', label: '海蓝', colorVar: 'var(--biu-color-ink-blue)' },
  { id: 'purple', label: '紫罗兰', colorVar: 'var(--biu-color-ink-purple)' },
  { id: 'green', label: '翠绿', colorVar: 'var(--biu-color-ink-green)' },
  { id: 'orange', label: '琥珀橙', colorVar: 'var(--biu-color-ink-orange)' },
  { id: 'pink', label: '绯粉', colorVar: 'var(--biu-color-ink-pink)' },
  { id: 'red', label: '朱红', colorVar: 'var(--biu-color-ink-red)' },
]

const ACCENT_SET = new Set<ThemeAccent>(THEME_ACCENTS.map((item) => item.id))

let current: ThemeMode | null = null
let currentAccent: ThemeAccent | null = null
let currentLayout: ShellLayoutMode | null = null
let themeVersion = 0
const themeListeners = new Set<() => void>()

function normalizeTheme(value: unknown): ThemeMode | null {
  return value === 'dark' || value === 'light' ? value : null
}

function normalizeAccent(value: unknown): ThemeAccent | null {
  return typeof value === 'string' && ACCENT_SET.has(value as ThemeAccent) ? (value as ThemeAccent) : null
}

function normalizeLayout(value: unknown): ShellLayoutMode | null {
  return typeof value === 'string' && LAYOUT_SET.has(value as ShellLayoutMode) ? (value as ShellLayoutMode) : null
}

export function subscribeTheme(listener: () => void) {
  themeListeners.add(listener)
  return () => {
    themeListeners.delete(listener)
  }
}

export function getThemeVersion() {
  return themeVersion
}

export function readTheme(): ThemeMode {
  if (current === 'dark' || current === 'light') return current
  try {
    const saved = normalizeTheme(readStorageString(THEME_STORAGE_KEY, { area: 'local', scope: 'global' }))
    if (saved) return saved
  } catch {
    /* ignore */
  }
  if (typeof document !== 'undefined') {
    if (document.documentElement.classList.contains('dark')) return 'dark'
    if (document.documentElement.classList.contains('light')) return 'light'
  }
  return 'light'
}

export function readAccent(): ThemeAccent {
  if (currentAccent) return currentAccent
  try {
    const saved = normalizeAccent(readStorageString(ACCENT_STORAGE_KEY, { area: 'local', scope: 'global' }))
    if (saved) return saved
  } catch {
    /* ignore */
  }
  if (typeof document !== 'undefined') {
    const attr = normalizeAccent(document.documentElement.getAttribute('data-accent'))
    if (attr) return attr
  }
  return 'blue'
}

export function applyTheme(mode: ThemeMode) {
  const next = normalizeTheme(mode) ?? 'light'
  current = next
  themeVersion += 1
  if (typeof document !== 'undefined') {
    try {
      writeStorageString(THEME_STORAGE_KEY, next, { area: 'local', scope: 'global' })
    } catch {
      /* localStorage may be unavailable in embedded/webview contexts */
    }
    const root = document.documentElement
    root.classList.toggle('dark', next === 'dark')
    root.classList.toggle('light', next === 'light')
    const meta = document.querySelector('meta[name="color-scheme"]')
    if (meta) meta.setAttribute('content', next)
  }
  for (const listener of themeListeners) listener()
}

export function applyAccent(accent: ThemeAccent) {
  const next = normalizeAccent(accent) ?? 'blue'
  currentAccent = next
  themeVersion += 1
  if (typeof document !== 'undefined') {
    try {
      writeStorageString(ACCENT_STORAGE_KEY, next, { area: 'local', scope: 'global' })
    } catch {
      /* ignore */
    }
    document.documentElement.setAttribute('data-accent', next)
  }
  for (const listener of themeListeners) listener()
}

/** 样式配置仅存全局 localStorage（不区分工作区、不同步后端）。 */
export async function persistTheme(mode: ThemeMode) {
  applyTheme(mode)
}

/** 样式配置仅存全局 localStorage（不区分工作区、不同步后端）。 */
export async function persistAccent(accent: ThemeAccent) {
  applyAccent(accent)
}

export function readLayout(): ShellLayoutMode {
  if (currentLayout) return currentLayout
  try {
    const saved = normalizeLayout(readStorageString(LAYOUT_STORAGE_KEY, { area: 'local', scope: 'global' }))
    if (saved) return saved
  } catch {
    /* ignore */
  }
  if (typeof document !== 'undefined') {
    const attr = normalizeLayout(document.documentElement.getAttribute('data-shell-layout'))
    if (attr) return attr
  }
  return 'default'
}

export function applyLayout(layout: ShellLayoutMode) {
  const next = normalizeLayout(layout) ?? 'default'
  currentLayout = next
  themeVersion += 1
  if (typeof document !== 'undefined') {
    try {
      writeStorageString(LAYOUT_STORAGE_KEY, next, { area: 'local', scope: 'global' })
    } catch {
      /* ignore */
    }
    if (next === 'default') document.documentElement.removeAttribute('data-shell-layout')
    else document.documentElement.setAttribute('data-shell-layout', next)
  }
  for (const listener of themeListeners) listener()
}

export function applyStoredTheme() {
  applyTheme(readTheme())
  applyAccent(readAccent())
  applyLayout(readLayout())
}

/** 从全局 localStorage 恢复全部样式配置（日夜模式、主题色、布局），不再请求后端 profile。 */
export async function hydrateTheme() {
  applyStoredTheme()
  return readTheme()
}
