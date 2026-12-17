import { randomBytes } from 'node:crypto'
import { mkdir, readFile, rename, rm, writeFile } from 'node:fs/promises'
import { dirname } from 'node:path'
import { getRuntimeCapabilities } from '@biu/host-runtime/runtime'
import { profilePath } from '@biu/host-storage/data-dir'
import { DEFAULT_PAGE_PREFS, parsePagePrefs, type BodyScale, type PagePrefs } from '../shared/page-prefs.ts'

export { DEFAULT_PAGE_PREFS, parsePagePrefs, type BodyScale, type PagePrefs }

export type ThemeMode = 'light' | 'dark'
export type ThemeAccent = 'blue' | 'purple' | 'green' | 'orange' | 'pink' | 'red'

export type WorkspaceProfile = {
  name: string
  avatar: string
  theme: ThemeMode
  accent: ThemeAccent
  pagePrefs: PagePrefs
}

const EMPTY: WorkspaceProfile = { name: '', avatar: '', theme: 'light', accent: 'blue', pagePrefs: { ...DEFAULT_PAGE_PREFS } }
const ACCENTS = new Set<ThemeAccent>(['blue', 'purple', 'green', 'orange', 'pink', 'red'])

function emptyWorkspaceProfile(): WorkspaceProfile {
  return { ...EMPTY, pagePrefs: { ...DEFAULT_PAGE_PREFS } }
}

function isCloudHostMode(): boolean {
  return getRuntimeCapabilities().isCloudMode
}

const CLOUD_LOCAL_PROFILE_WRITE_ERROR =
  'Cloud mode does not persist pod-local profile.json; store workspace preferences in account.store instead.'

function parseTheme(value: unknown): ThemeMode {
  return value === 'dark' ? 'dark' : 'light'
}

function parseAccent(value: unknown): ThemeAccent {
  return typeof value === 'string' && ACCENTS.has(value as ThemeAccent) ? (value as ThemeAccent) : 'blue'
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

export async function readWorkspaceProfileAsync(): Promise<WorkspaceProfile> {
  if (isCloudHostMode()) return emptyWorkspaceProfile()
  try {
    const raw = JSON.parse(await readFile(workspaceProfilePath(), 'utf8')) as Record<string, unknown>
    return parseWorkspaceProfileRaw(raw)
  } catch {
    return emptyWorkspaceProfile()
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

export async function writeWorkspaceProfileAsync(
  next: Partial<Omit<WorkspaceProfile, 'pagePrefs'>> & { pagePrefs?: unknown },
): Promise<WorkspaceProfile> {
  if (isCloudHostMode()) {
    throw new Error(CLOUD_LOCAL_PROFILE_WRITE_ERROR)
  }
  const saved = buildNextWorkspaceProfile(await readWorkspaceProfileAsync(), next)
  const file = workspaceProfilePath()
  await mkdir(dirname(file), { recursive: true })
  const tmp = `${file}.${process.pid}.${randomBytes(4).toString('hex')}.tmp`
  try {
    await writeFile(tmp, `${JSON.stringify(saved, null, 2)}\n`, 'utf8')
    await rename(tmp, file)
  } catch (error) {
    try {
      await rm(tmp, { force: true })
    } catch {
      /* ignore cleanup errors */
    }
    throw error
  }
  return saved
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

export async function asPublicProfileAsync(profile?: WorkspaceProfile) {
  if (profile) return toPublicProfilePayload(profile, profile.pagePrefs)
  if (isCloudHostMode()) {
    const current = emptyWorkspaceProfile()
    return toPublicProfilePayload(current, current.pagePrefs)
  }
  try {
    const raw = JSON.parse(await readFile(workspaceProfilePath(), 'utf8')) as Record<string, unknown>
    const current = parseWorkspaceProfileRaw(raw)
    const pagePrefs =
      raw.pagePrefs && typeof raw.pagePrefs === 'object' && !Array.isArray(raw.pagePrefs)
        ? raw.pagePrefs
        : current.pagePrefs
    return toPublicProfilePayload(current, pagePrefs)
  } catch {
    const current = emptyWorkspaceProfile()
    return toPublicProfilePayload(current, current.pagePrefs)
  }
}
