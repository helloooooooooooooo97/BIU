import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { access, mkdir, readFile, writeFile } from 'node:fs/promises'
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

function readRawWorkspaceProfile(): Record<string, unknown> | null {
  try {
    return JSON.parse(readFileSync(workspaceProfilePath(), 'utf8')) as Record<string, unknown>
  } catch {
    return null
  }
}

export function readWorkspaceProfile(): WorkspaceProfile {
  const raw = readRawWorkspaceProfile()
  return raw ? parseWorkspaceProfileRaw(raw) : { ...EMPTY }
}

export async function readWorkspaceProfileAsync(): Promise<WorkspaceProfile> {
  try {
    const raw = JSON.parse(await readFile(workspaceProfilePath(), 'utf8')) as Record<string, unknown>
    return parseWorkspaceProfileRaw(raw)
  } catch {
    return { ...EMPTY }
  }
}

function buildNextWorkspaceProfile(
  current: WorkspaceProfile,
  next: Partial<Omit<WorkspaceProfile, 'pagePrefs'>> & { pagePrefs?: unknown },
): WorkspaceProfile {
  const saved: WorkspaceProfile = {
    name: String(next.name ?? current.name).trim().slice(0, 40),
    avatar: String(next.avatar ?? current.avatar).trim(),
    theme: parseTheme(next.theme ?? current.theme),
    accent: parseAccent(next.accent ?? current.accent),
    pagePrefs: next.pagePrefs ? parsePagePrefs(next.pagePrefs, current.pagePrefs) : current.pagePrefs,
  }
  if (saved.avatar && !saved.avatar.startsWith('data:image/')) saved.avatar = ''
  if (saved.avatar.length > 240_000) throw new Error('avatar too large')
  return saved
}

export function writeWorkspaceProfile(next: Partial<Omit<WorkspaceProfile, 'pagePrefs'>> & { pagePrefs?: unknown }): WorkspaceProfile {
  const saved = buildNextWorkspaceProfile(readWorkspaceProfile(), next)
  const file = workspaceProfilePath()
  mkdirSync(dirname(file), { recursive: true })
  writeFileSync(file, `${JSON.stringify(saved, null, 2)}\n`)
  return saved
}

export async function writeWorkspaceProfileAsync(
  next: Partial<Omit<WorkspaceProfile, 'pagePrefs'>> & { pagePrefs?: unknown },
): Promise<WorkspaceProfile> {
  const saved = buildNextWorkspaceProfile(await readWorkspaceProfileAsync(), next)
  const file = workspaceProfilePath()
  await mkdir(dirname(file), { recursive: true })
  await writeFile(file, `${JSON.stringify(saved, null, 2)}\n`)
  return saved
}

export function profileExists() {
  return existsSync(workspaceProfilePath())
}

export async function profileExistsAsync(): Promise<boolean> {
  try {
    await access(workspaceProfilePath())
    return true
  } catch {
    return false
  }
}

function toPublicProfilePayload(current: WorkspaceProfile, pagePrefs: unknown) {
  return {
    name: current.name,
    avatar: current.avatar,
    theme: current.theme,
    accent: current.accent,
    pagePrefs,
    displayName: current.name || '用户',
  }
}

export function asPublicProfile(profile?: WorkspaceProfile) {
  if (profile) return toPublicProfilePayload(profile, profile.pagePrefs)
  const raw = readRawWorkspaceProfile()
  if (!raw) {
    const current = { ...EMPTY }
    return toPublicProfilePayload(current, current.pagePrefs)
  }
  const current = parseWorkspaceProfileRaw(raw)
  const pagePrefs =
    raw.pagePrefs && typeof raw.pagePrefs === 'object' && !Array.isArray(raw.pagePrefs)
      ? raw.pagePrefs
      : current.pagePrefs
  return toPublicProfilePayload(current, pagePrefs)
}

export async function asPublicProfileAsync(profile?: WorkspaceProfile) {
  if (profile) return toPublicProfilePayload(profile, profile.pagePrefs)
  try {
    const raw = JSON.parse(await readFile(workspaceProfilePath(), 'utf8')) as Record<string, unknown>
    const current = parseWorkspaceProfileRaw(raw)
    const pagePrefs =
      raw.pagePrefs && typeof raw.pagePrefs === 'object' && !Array.isArray(raw.pagePrefs)
        ? raw.pagePrefs
        : current.pagePrefs
    return toPublicProfilePayload(current, pagePrefs)
  } catch {
    const current = { ...EMPTY }
    return toPublicProfilePayload(current, current.pagePrefs)
  }
}
