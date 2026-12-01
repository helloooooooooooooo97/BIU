import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { dirname } from 'node:path'
import { profilePath } from '@biu/host-plugin-loader/data-dir'

export type ThemeMode = 'light' | 'dark'
export type ThemeAccent = 'blue' | 'purple' | 'green' | 'orange' | 'pink' | 'red'
export type BodyScale = 'sm' | 'md' | 'lg'

export type PagePrefs = {
  wide: boolean
  outlineExpand: boolean
  outlinePin: boolean
  navPin: boolean
  bodySize: BodyScale
  bodyGap: BodyScale
}

export const DEFAULT_PAGE_PREFS: PagePrefs = {
  wide: false,
  outlineExpand: true,
  outlinePin: false,
  navPin: false,
  bodySize: 'md',
  bodyGap: 'md',
}

export type WorkspaceProfile = {
  name: string
  avatar: string
  theme: ThemeMode
  accent: ThemeAccent
  pagePrefs: PagePrefs
}

const EMPTY: WorkspaceProfile = { name: '', avatar: '', theme: 'light', accent: 'blue', pagePrefs: { ...DEFAULT_PAGE_PREFS } }
const SCALES = new Set<BodyScale>(['sm', 'md', 'lg'])
const ACCENTS = new Set<ThemeAccent>(['blue', 'purple', 'green', 'orange', 'pink', 'red'])

function parseTheme(value: unknown): ThemeMode {
  return value === 'dark' ? 'dark' : 'light'
}

function parseAccent(value: unknown): ThemeAccent {
  return typeof value === 'string' && ACCENTS.has(value as ThemeAccent) ? (value as ThemeAccent) : 'blue'
}

function asScale(value: unknown, fallback: BodyScale): BodyScale {
  return typeof value === 'string' && SCALES.has(value as BodyScale) ? (value as BodyScale) : fallback
}

function asBool(value: unknown, fallback: boolean): boolean {
  return typeof value === 'boolean' ? value : fallback
}

export function parsePagePrefs(value: unknown, fallback: PagePrefs = DEFAULT_PAGE_PREFS): PagePrefs {
  if (!value || typeof value !== 'object') return { ...fallback }
  const rec = value as Partial<PagePrefs>
  return {
    wide: asBool(rec.wide, fallback.wide),
    outlineExpand: asBool(rec.outlineExpand, fallback.outlineExpand),
    outlinePin: asBool(rec.outlinePin, fallback.outlinePin),
    navPin: asBool(rec.navPin, fallback.navPin),
    bodySize: asScale(rec.bodySize, fallback.bodySize),
    bodyGap: asScale(rec.bodyGap, fallback.bodyGap),
  }
}

export function workspaceProfilePath() {
  return profilePath()
}

function parseWorkspaceProfileRaw(raw: Record<string, unknown>): WorkspaceProfile {
  return {
    name: String(raw.name ?? '').trim().slice(0, 40),
    avatar: String(raw.avatar ?? '').trim(),
    theme: parseTheme(raw.theme),
    accent: parseAccent(raw.accent),
    pagePrefs: parsePagePrefs(raw.pagePrefs),
  }
}

export function readWorkspaceProfile(): WorkspaceProfile {
  try {
    const raw = JSON.parse(readFileSync(workspaceProfilePath(), 'utf8')) as Record<string, unknown>
    return parseWorkspaceProfileRaw(raw)
  } catch {
    return { ...EMPTY }
  }
}

export function writeWorkspaceProfile(next: Partial<Omit<WorkspaceProfile, 'pagePrefs'>> & { pagePrefs?: unknown }): WorkspaceProfile {
  const current = readWorkspaceProfile()
  const saved: WorkspaceProfile = {
    name: String(next.name ?? current.name).trim().slice(0, 40),
    avatar: String(next.avatar ?? current.avatar).trim(),
    theme: parseTheme(next.theme ?? current.theme),
    accent: parseAccent(next.accent ?? current.accent),
    pagePrefs: next.pagePrefs ? parsePagePrefs(next.pagePrefs, current.pagePrefs) : current.pagePrefs,
  }
  if (saved.avatar && !saved.avatar.startsWith('data:image/')) saved.avatar = ''
  if (saved.avatar.length > 240_000) throw new Error('avatar too large')
  const file = workspaceProfilePath()
  mkdirSync(dirname(file), { recursive: true })
  writeFileSync(file, `${JSON.stringify(saved, null, 2)}\n`)
  return saved
}

export function profileExists() {
  return existsSync(workspaceProfilePath())
}

export function asPublicProfile(profile?: WorkspaceProfile) {
  let current: WorkspaceProfile
  let pagePrefs: unknown
  if (profile) {
    current = profile
    pagePrefs = profile.pagePrefs
  } else {
    try {
      const raw = JSON.parse(readFileSync(workspaceProfilePath(), 'utf8')) as Record<string, unknown>
      current = parseWorkspaceProfileRaw(raw)
      pagePrefs =
        raw.pagePrefs && typeof raw.pagePrefs === 'object' && !Array.isArray(raw.pagePrefs)
          ? raw.pagePrefs
          : current.pagePrefs
    } catch {
      current = { ...EMPTY }
      pagePrefs = current.pagePrefs
    }
  }
  return {
    name: current.name,
    avatar: current.avatar,
    theme: current.theme,
    accent: current.accent,
    pagePrefs,
    displayName: current.name || '用户',
  }
}
