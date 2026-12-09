import { readStorageString, writeStorageString } from '@biu/web-client/client-storage'
import { createExternalStore } from '@biu/web-client/external-store'

export type ThemeMode = 'light' | 'dark'
export type ThemeAccent = 'blue' | 'purple' | 'green' | 'orange' | 'pink' | 'red'
export type ShellLayoutMode = 'default' | 'inspector-left'
export type ThemeSurface = 'clean' | 'paper' | 'slate' | 'oled'
export type AmbientTint = 'off' | 'soft' | 'vivid'
export type UiDensity = 'compact' | 'comfortable' | 'spacious'
export type UiFont = 'sans' | 'serif' | 'mono'

export const THEME_STORAGE_KEY = 'biu.theme.mode'
export const ACCENT_STORAGE_KEY = 'biu.theme.accent'
export const LAYOUT_STORAGE_KEY = 'biu.theme.layout'
export const SURFACE_STORAGE_KEY = 'biu.theme.surface'
export const AMBIENT_TINT_STORAGE_KEY = 'biu.theme.ambientTint'
export const DENSITY_STORAGE_KEY = 'biu.theme.density'
export const FONT_STORAGE_KEY = 'biu.theme.font'

const LAYOUT_SET = new Set<ShellLayoutMode>(['inspector-left', 'default'])
const ACCENT_SET = new Set<ThemeAccent>(['blue', 'purple', 'green', 'orange', 'pink', 'red'])
const SURFACE_SET = new Set<ThemeSurface>(['clean', 'paper', 'slate', 'oled'])
const AMBIENT_TINT_SET = new Set<AmbientTint>(['off', 'soft', 'vivid'])
const DENSITY_SET = new Set<UiDensity>(['compact', 'comfortable', 'spacious'])
const FONT_SET = new Set<UiFont>(['sans', 'serif', 'mono'])

export type ThemeSnapshot = {
  mode: ThemeMode
  accent: ThemeAccent
  layout: ShellLayoutMode
  surface: ThemeSurface
  ambientTint: AmbientTint
  density: UiDensity
  font: UiFont
}

let current: ThemeMode | null = null
let currentAccent: ThemeAccent | null = null
let currentLayout: ShellLayoutMode | null = null
let currentSurface: ThemeSurface | null = null
let currentAmbientTint: AmbientTint | null = null
let currentDensity: UiDensity | null = null
let currentFont: UiFont | null = null

function buildThemeSnapshot(): ThemeSnapshot {
  return {
    mode: readTheme(),
    accent: readAccent(),
    layout: readLayout(),
    surface: readSurface(),
    ambientTint: readAmbientTint(),
    density: readDensity(),
    font: readFont(),
  }
}

const themeStore = createExternalStore<ThemeSnapshot>(() => buildThemeSnapshot(), {
  equals: (a, b) =>
    a.mode === b.mode &&
    a.accent === b.accent &&
    a.layout === b.layout &&
    a.surface === b.surface &&
    a.ambientTint === b.ambientTint &&
    a.density === b.density &&
    a.font === b.font,
})

function emitThemeChange() {
  themeStore.reset(buildThemeSnapshot())
}

function normalizeTheme(value: unknown): ThemeMode | null {
  return value === 'dark' || value === 'light' ? value : null
}

function normalizeAccent(value: unknown): ThemeAccent | null {
  return typeof value === 'string' && ACCENT_SET.has(value as ThemeAccent) ? (value as ThemeAccent) : null
}

function normalizeLayout(value: unknown): ShellLayoutMode | null {
  return typeof value === 'string' && LAYOUT_SET.has(value as ShellLayoutMode) ? (value as ShellLayoutMode) : null
}

function normalizeSurface(value: unknown): ThemeSurface | null {
  return typeof value === 'string' && SURFACE_SET.has(value as ThemeSurface) ? (value as ThemeSurface) : null
}

function normalizeAmbientTint(value: unknown): AmbientTint | null {
  return typeof value === 'string' && AMBIENT_TINT_SET.has(value as AmbientTint) ? (value as AmbientTint) : null
}

function normalizeDensity(value: unknown): UiDensity | null {
  return typeof value === 'string' && DENSITY_SET.has(value as UiDensity) ? (value as UiDensity) : null
}

function normalizeFont(value: unknown): UiFont | null {
  return typeof value === 'string' && FONT_SET.has(value as UiFont) ? (value as UiFont) : null
}

export function subscribeTheme(listener: () => void) {
  return themeStore.subscribe(listener)
}

export function getThemeVersion() {
  return themeStore.getVersion()
}

export function getThemeSnapshot(): ThemeSnapshot {
  return themeStore.getSnapshot()
}

export function useThemeSnapshot(): ThemeSnapshot {
  return themeStore.useSnapshot()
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

export function readSurface(): ThemeSurface {
  if (currentSurface) return currentSurface
  try {
    const saved = normalizeSurface(readStorageString(SURFACE_STORAGE_KEY, { area: 'local', scope: 'global' }))
    if (saved) return saved
  } catch {
    /* ignore */
  }
  if (typeof document !== 'undefined') {
    const attr = normalizeSurface(document.documentElement.getAttribute('data-surface'))
    if (attr) return attr
  }
  return 'clean'
}

export function readAmbientTint(): AmbientTint {
  if (currentAmbientTint) return currentAmbientTint
  try {
    const saved = normalizeAmbientTint(readStorageString(AMBIENT_TINT_STORAGE_KEY, { area: 'local', scope: 'global' }))
    if (saved) return saved
  } catch {
    /* ignore */
  }
  if (typeof document !== 'undefined') {
    const attr = normalizeAmbientTint(document.documentElement.getAttribute('data-ambient-tint'))
    if (attr) return attr
  }
  return 'off'
}

export function readDensity(): UiDensity {
  if (currentDensity) return currentDensity
  try {
    const saved = normalizeDensity(readStorageString(DENSITY_STORAGE_KEY, { area: 'local', scope: 'global' }))
    if (saved) return saved
  } catch {
    /* ignore */
  }
  if (typeof document !== 'undefined') {
    const attr = normalizeDensity(document.documentElement.getAttribute('data-density'))
    if (attr) return attr
  }
  return 'comfortable'
}

export function readFont(): UiFont {
  if (currentFont) return currentFont
  try {
    const saved = normalizeFont(readStorageString(FONT_STORAGE_KEY, { area: 'local', scope: 'global' }))
    if (saved) return saved
  } catch {
    /* ignore */
  }
  if (typeof document !== 'undefined') {
    const attr = normalizeFont(document.documentElement.getAttribute('data-font'))
    if (attr) return attr
  }
  return 'sans'
}

function setThemeDom(mode: ThemeMode) {
  current = mode
  if (typeof document !== 'undefined') {
    try {
      writeStorageString(THEME_STORAGE_KEY, mode, { area: 'local', scope: 'global' })
    } catch {
      /* ignore */
    }
    const root = document.documentElement
    root.classList.toggle('dark', mode === 'dark')
    root.classList.toggle('light', mode === 'light')
    const meta = document.querySelector('meta[name="color-scheme"]')
    if (meta) meta.setAttribute('content', mode)
  }
}

function setAccentDom(accent: ThemeAccent) {
  currentAccent = accent
  if (typeof document !== 'undefined') {
    try {
      writeStorageString(ACCENT_STORAGE_KEY, accent, { area: 'local', scope: 'global' })
    } catch {
      /* ignore */
    }
    document.documentElement.setAttribute('data-accent', accent)
  }
}

function setSurfaceDom(surface: ThemeSurface) {
  currentSurface = surface
  if (typeof document !== 'undefined') {
    try {
      writeStorageString(SURFACE_STORAGE_KEY, surface, { area: 'local', scope: 'global' })
    } catch {
      /* ignore */
    }
    if (surface === 'clean') document.documentElement.removeAttribute('data-surface')
    else document.documentElement.setAttribute('data-surface', surface)
  }
}

function setAmbientTintDom(tint: AmbientTint) {
  currentAmbientTint = tint
  if (typeof document !== 'undefined') {
    try {
      writeStorageString(AMBIENT_TINT_STORAGE_KEY, tint, { area: 'local', scope: 'global' })
    } catch {
      /* ignore */
    }
    if (tint === 'off') document.documentElement.removeAttribute('data-ambient-tint')
    else document.documentElement.setAttribute('data-ambient-tint', tint)
  }
}

function setDensityDom(density: UiDensity) {
  currentDensity = density
  if (typeof document !== 'undefined') {
    try {
      writeStorageString(DENSITY_STORAGE_KEY, density, { area: 'local', scope: 'global' })
    } catch {
      /* ignore */
    }
    if (density === 'comfortable') document.documentElement.removeAttribute('data-density')
    else document.documentElement.setAttribute('data-density', density)
  }
}

function setFontDom(font: UiFont) {
  currentFont = font
  if (typeof document !== 'undefined') {
    try {
      writeStorageString(FONT_STORAGE_KEY, font, { area: 'local', scope: 'global' })
    } catch {
      /* ignore */
    }
    if (font === 'sans') document.documentElement.removeAttribute('data-font')
    else document.documentElement.setAttribute('data-font', font)
  }
}

export function applyTheme(mode: ThemeMode) {
  setThemeDom(normalizeTheme(mode) ?? 'light')
  emitThemeChange()
}

export function applyAccent(accent: ThemeAccent) {
  setAccentDom(normalizeAccent(accent) ?? 'blue')
  emitThemeChange()
}

export function applySurface(surface: ThemeSurface) {
  setSurfaceDom(normalizeSurface(surface) ?? 'clean')
  emitThemeChange()
}

export function applyAmbientTint(tint: AmbientTint) {
  setAmbientTintDom(normalizeAmbientTint(tint) ?? 'off')
  emitThemeChange()
}

export function applyDensity(density: UiDensity) {
  setDensityDom(normalizeDensity(density) ?? 'comfortable')
  emitThemeChange()
}

export function applyFont(font: UiFont) {
  setFontDom(normalizeFont(font) ?? 'sans')
  emitThemeChange()
}

/** 使用浏览器原生 View Transitions API 从点击坐标做圆形水波扩散换肤；不支持或开启减弱动效时优雅降级为即时切换。 */
export function runAppearanceTransition(
  origin: { x: number; y: number } | null | undefined,
  mutate: () => void,
) {
  if (typeof document === 'undefined' || typeof window === 'undefined') {
    mutate()
    return
  }
  const reducedMotion = window.matchMedia?.('(prefers-reduced-motion: reduce)')?.matches
  const doc = document as Document & {
    startViewTransition?: (cb: () => void) => { ready: Promise<void> }
  }
  if (reducedMotion || typeof doc.startViewTransition !== 'function') {
    mutate()
    return
  }
  const x = typeof origin?.x === 'number' && Number.isFinite(origin.x) ? origin.x : window.innerWidth / 2
  const y = typeof origin?.y === 'number' && Number.isFinite(origin.y) ? origin.y : window.innerHeight / 2
  const endRadius = Math.hypot(
    Math.max(x, window.innerWidth - x),
    Math.max(y, window.innerHeight - y),
  )
  try {
    const transition = doc.startViewTransition(() => {
      mutate()
    })
    void transition.ready
      .then(() => {
        document.documentElement.animate?.(
          {
            clipPath: [`circle(0px at ${x}px ${y}px)`, `circle(${endRadius}px at ${x}px ${y}px)`],
          },
          {
            duration: 380,
            easing: 'cubic-bezier(0.22, 1, 0.36, 1)',
            pseudoElement: '::view-transition-new(root)',
          },
        )
      })
      .catch(() => {
        /* ignore aborted transitions */
      })
  } catch {
    mutate()
  }
}

export function applyAppearanceValues(
  values: {
    mode: ThemeMode
    surface: ThemeSurface
    accent: ThemeAccent
    ambientTint: AmbientTint
    font: UiFont
    density: UiDensity
  },
  origin?: { x: number; y: number } | null,
) {
  runAppearanceTransition(origin, () => {
    setThemeDom(values.mode)
    setSurfaceDom(values.surface)
    setAccentDom(values.accent)
    setAmbientTintDom(values.ambientTint)
    setFontDom(values.font)
    setDensityDom(values.density)
    emitThemeChange()
  })
}

export function isDefaultAppearance(snap?: ThemeSnapshot): boolean {
  return (
    (snap?.mode ?? readTheme()) === 'light' &&
    (snap?.surface ?? readSurface()) === 'clean' &&
    (snap?.accent ?? readAccent()) === 'blue' &&
    (snap?.ambientTint ?? readAmbientTint()) === 'off' &&
    (snap?.density ?? readDensity()) === 'comfortable' &&
    (snap?.font ?? readFont()) === 'sans' &&
    (snap?.layout ?? readLayout()) === 'inspector-left'
  )
}

export function resetAppearance(origin?: { x: number; y: number } | null) {
  runAppearanceTransition(origin, () => {
    setThemeDom('light')
    setSurfaceDom('clean')
    setAccentDom('blue')
    setAmbientTintDom('off')
    setDensityDom('comfortable')
    setFontDom('sans')
    setLayoutDom('inspector-left')
    emitThemeChange()
  })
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
  return 'inspector-left'
}

function setLayoutDom(next: ShellLayoutMode) {
  currentLayout = next
  if (typeof document !== 'undefined') {
    try {
      writeStorageString(LAYOUT_STORAGE_KEY, next, { area: 'local', scope: 'global' })
    } catch {
      /* ignore */
    }
    if (next === 'default') document.documentElement.removeAttribute('data-shell-layout')
    else document.documentElement.setAttribute('data-shell-layout', next)
  }
}

export function applyLayout(layout: ShellLayoutMode) {
  setLayoutDom(normalizeLayout(layout) ?? 'inspector-left')
  emitThemeChange()
}

export function applyStoredTheme() {
  setThemeDom(readTheme())
  setAccentDom(readAccent())
  setSurfaceDom(readSurface())
  setAmbientTintDom(readAmbientTint())
  setDensityDom(readDensity())
  setFontDom(readFont())
  setLayoutDom(readLayout())
  emitThemeChange()
}

/** 从全局 localStorage 恢复全部样式配置（日夜模式、表面材质、主题色、氛围着色、密度、字体、布局），不再请求后端 profile。 */
export async function hydrateTheme() {
  applyStoredTheme()
  return readTheme()
}
