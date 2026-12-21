import { basename, dirname, isAbsolute, join, resolve } from 'node:path'
import { lstat, readFile, realpath } from 'node:fs/promises'
import type { SessionProject } from '@biu/types/session'

export interface GitWorktreeInfo {
  /** Main repository root directory (or bare repo directory for bare worktree hosts). */
  repoRoot: string
  /** True when the bound path belongs to a linked git worktree (not the main worktree). */
  isWorktree: boolean
  /** Worktree identifier (typically the worktree folder basename or `.git/worktrees/<name>`). */
  worktreeName?: string
  /** Checked-out local branch name (omitted for detached HEAD). */
  branch?: string
}

const MAX_CACHE_ENTRIES = 512
const DEFAULT_CACHE_TTL_MS = 15_000
const MAX_WALK_DEPTH = 32

interface CacheEntry {
  value: GitWorktreeInfo | null
  expiresAt: number
}

const infoCache = new Map<string, CacheEntry>()
const inflight = new Map<string, Promise<GitWorktreeInfo | null>>()

export function clearGitWorktreeCache(): void {
  infoCache.clear()
  inflight.clear()
}

/** Parse `gitdir: <path>` from a `.git` gitfile. */
export function parseGitdirPointer(content: string): string | undefined {
  for (const line of content.split(/\r?\n/)) {
    const match = /^\s*gitdir:\s*(.+?)\s*$/i.exec(line)
    if (match?.[1]) return match[1].trim()
  }
  return undefined
}

/** Parse local branch name from a Git `HEAD` file; returns undefined on detached HEAD. */
export function parseGitHeadBranch(content: string): string | undefined {
  const firstLine = content.split(/\r?\n/, 1)[0]?.trim() ?? ''
  const match = /^ref:\s*refs\/heads\/(.+)$/.exec(firstLine)
  return match?.[1]?.trim() || undefined
}

async function safeRealpath(target: string): Promise<string> {
  try {
    return await realpath(target)
  } catch {
    return resolve(target)
  }
}

async function readHeadBranch(gitDir: string): Promise<string | undefined> {
  try {
    const content = await readFile(join(gitDir, 'HEAD'), 'utf8')
    return parseGitHeadBranch(content)
  } catch {
    return undefined
  }
}

async function readCommonGitDir(gitDir: string): Promise<string | undefined> {
  try {
    const raw = (await readFile(join(gitDir, 'commondir'), 'utf8')).trim()
    if (!raw) return undefined
    return resolve(gitDir, raw)
  } catch {
    return undefined
  }
}

function isWorktreesAdminDir(gitDir: string): boolean {
  const parent = dirname(gitDir)
  return basename(parent).toLowerCase() === 'worktrees'
}

function setCache(key: string, value: GitWorktreeInfo | null, ttlMs: number): void {
  if (infoCache.has(key)) {
    infoCache.delete(key)
  } else if (infoCache.size >= MAX_CACHE_ENTRIES) {
    const oldest = infoCache.keys().next().value
    if (oldest !== undefined) infoCache.delete(oldest)
  }
  infoCache.set(key, { value, expiresAt: Date.now() + ttlMs })
}

async function probeGitWorktreeInfo(
  projectPath: string,
): Promise<{ info: GitWorktreeInfo | null; resolvedPath: string }> {
  const startAbs = resolve(projectPath)
  const startReal = await safeRealpath(startAbs)
  let cur = startReal

  for (let depth = 0; depth < MAX_WALK_DEPTH; depth += 1) {
    const dotGit = join(cur, '.git')
    let stats: Awaited<ReturnType<typeof lstat>> | null = null
    try {
      stats = await lstat(dotGit)
    } catch {
      stats = null
    }

    if (stats) {
      if (stats.isDirectory()) {
        // Only treat direct repo root bindings as repoRoot; avoid swallowing unrelated subdirs
        // under an accidental ancestor `.git` (e.g. home dir or monorepo subfolder bindings).
        if (cur !== startReal) return { info: null, resolvedPath: startReal }
        const branch = await readHeadBranch(dotGit)
        return {
          info: {
            repoRoot: cur,
            isWorktree: false,
            ...(branch ? { branch } : {}),
          },
          resolvedPath: startReal,
        }
      }

      if (stats.isFile()) {
        let content = ''
        try {
          content = await readFile(dotGit, 'utf8')
        } catch {
          return { info: null, resolvedPath: startReal }
        }
        const gitdirRaw = parseGitdirPointer(content)
        if (!gitdirRaw) return { info: null, resolvedPath: startReal }

        const gitDir = resolve(cur, gitdirRaw)
        const inWorktreesDir = isWorktreesAdminDir(gitDir)
        const commonFromFile = await readCommonGitDir(gitDir)
        const commonGitDir = commonFromFile ?? (inWorktreesDir ? dirname(dirname(gitDir)) : undefined)

        if (!commonGitDir || commonGitDir === gitDir) {
          // Submodule or standalone gitfile: not a linked worktree of a parent repo.
          if (cur !== startReal) return { info: null, resolvedPath: startReal }
          const branch = await readHeadBranch(gitDir)
          return {
            info: {
              repoRoot: cur,
              isWorktree: false,
              ...(branch ? { branch } : {}),
            },
            resolvedPath: startReal,
          }
        }

        const commonReal = await safeRealpath(commonGitDir)
        const repoRootCandidate = basename(commonReal) === '.git' ? dirname(commonReal) : commonReal
        const repoRoot = await safeRealpath(repoRootCandidate)
        const worktreeName = basename(cur) || (inWorktreesDir ? basename(gitDir) : undefined)
        const branch = await readHeadBranch(gitDir)
        return {
          info: {
            repoRoot,
            isWorktree: true,
            ...(worktreeName ? { worktreeName } : {}),
            ...(branch ? { branch } : {}),
          },
          resolvedPath: startReal,
        }
      }
    }

    const parent = dirname(cur)
    if (parent === cur) break
    cur = parent
  }

  return { info: null, resolvedPath: startReal }
}

/**
 * Lightweight, cached Git repository / worktree detector.
 * Inspects `.git` files/directories directly via `fs/promises` without spawning `git`.
 */
export async function resolveGitWorktreeInfo(
  projectPath: string,
  opts?: { bypassCache?: boolean; ttlMs?: number },
): Promise<GitWorktreeInfo | null> {
  const raw = String(projectPath ?? '').trim()
  if (!raw || !isAbsolute(raw)) return null
  const key = resolve(raw)
  const ttlMs = opts?.ttlMs ?? DEFAULT_CACHE_TTL_MS

  if (!opts?.bypassCache) {
    const cached = infoCache.get(key)
    if (cached && cached.expiresAt > Date.now()) {
      return cached.value ? { ...cached.value } : null
    }
    const realKey = await safeRealpath(key)
    if (realKey !== key) {
      const realCached = infoCache.get(realKey)
      if (realCached && realCached.expiresAt > Date.now()) {
        setCache(key, realCached.value, Math.max(1, realCached.expiresAt - Date.now()))
        return realCached.value ? { ...realCached.value } : null
      }
    }
    const pending = inflight.get(key) ?? (realKey !== key ? inflight.get(realKey) : undefined)
    if (pending) {
      const hit = await pending
      return hit ? { ...hit } : null
    }
  }

  const job = probeGitWorktreeInfo(key)
    .then(({ info, resolvedPath }) => {
      setCache(key, info, ttlMs)
      if (resolvedPath !== key) setCache(resolvedPath, info, ttlMs)
      return info
    })
    .catch(() => {
      setCache(key, null, Math.min(ttlMs, 5_000))
      return null
    })
    .finally(() => {
      if (inflight.get(key) === job) inflight.delete(key)
    })

  inflight.set(key, job)
  const res = await job
  return res ? { ...res } : null
}

export function applyGitWorktreeInfo(
  project: SessionProject,
  info: GitWorktreeInfo | null,
): SessionProject {
  if (!info) return project
  return {
    name: project.name,
    path: project.path,
    boundAt: project.boundAt,
    repoRoot: info.repoRoot,
    isWorktree: info.isWorktree,
    ...(info.worktreeName ? { worktreeName: info.worktreeName } : {}),
    ...(info.branch ? { branch: info.branch } : {}),
  }
}

export async function enrichSessionProject(
  project: SessionProject | undefined,
): Promise<SessionProject | undefined> {
  if (!project?.path?.trim()) return project
  const info = await resolveGitWorktreeInfo(project.path)
  return applyGitWorktreeInfo(project, info)
}

export async function resolveGitWorktreeInfoBatch(
  paths: readonly string[],
): Promise<Map<string, GitWorktreeInfo | null>> {
  const unique = [...new Set(paths.map((p) => String(p ?? '').trim()).filter(Boolean))]
  const entries = await Promise.all(
    unique.map(async (p) => [p, await resolveGitWorktreeInfo(p)] as const),
  )
  return new Map(entries)
}
