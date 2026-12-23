import { execFile } from 'node:child_process'
import { basename, delimiter, dirname, isAbsolute, join, resolve } from 'node:path'
import { lstat, mkdtemp, readFile, realpath, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import type { GitWorktreeStatus, SessionProject } from '@biu/types/session'

export type { GitWorktreeStatus }

export interface GitWorktreeInfo {
  /** Main repository root directory (or bare repo directory for bare worktree hosts). */
  repoRoot: string
  /** True when the bound path belongs to a linked git worktree (not the main worktree). */
  isWorktree: boolean
  /** Worktree identifier (typically the worktree folder basename or `.git/worktrees/<name>`). */
  worktreeName?: string
  /** Checked-out local branch name (omitted for detached HEAD). */
  branch?: string
  /** Linked worktree delivery / merge status relative to `targetBranch`. */
  worktreeStatus?: GitWorktreeStatus
  /** Target/base branch compared against (e.g. `origin/main` or `main`). */
  targetBranch?: string
  /** Commits on the worktree branch ahead of `targetBranch` (set when `unmerged`). */
  aheadCount?: number
}

export interface GitWorktreeStatusSnapshot {
  worktreePath: string
  branch?: string
  targetBranch?: string
  worktreeStatus?: GitWorktreeStatus
  aheadCount?: number
}

export interface GitWorktreeTargetCandidates {
  branches: string[]
  currentTarget?: string
  configuredBase?: string
}

export interface InvalidateGitWorktreeCacheFilter {
  path?: string
  repoRoot?: string
  branch?: string
}

export type GitWorktreeProbeMode = 'fast' | 'deep'

export interface ResolveGitWorktreeOptions {
  bypassCache?: boolean
  ttlMs?: number
  staleTtlMs?: number
  mode?: GitWorktreeProbeMode
  nonBlocking?: boolean
  /**
   * Invoked asynchronously when a background worktree delivery probe (cold non-blocking or SWR)
   * completes with updated delivery metadata after `resolveGitWorktreeInfo` already returned.
   */
  onBackgroundUpdated?: () => void
}

export interface GitWorktreeCacheStats {
  infoCacheSize: number
  repoRefCacheSize: number
  gitExecCount: number
  forEachRefCount: number
  cherryCount: number
  commitTreeCount: number
}

const MAX_CACHE_ENTRIES = 512
const DEFAULT_CACHE_TTL_MS = 60_000
const FRESH_TTL_JITTER_MS = 15_000
const DEFAULT_STALE_TTL_MS = 10 * 60_000
const REPO_REF_CACHE_TTL_MS = 30_000
const MAX_REPO_REF_CACHE_ENTRIES = 256
const TRANSIENT_RETRY_TTL_MS = 5_000
const MAX_CONCURRENT_PROBES = 4
const MAX_WALK_DEPTH = 32
const GIT_CMD_TIMEOUT_MS = 12_000
const GIT_CMD_MAX_BUFFER = 2 * 1024 * 1024
const MAX_CANDIDATE_BRANCHES = 60

interface CacheEntry {
  value: GitWorktreeInfo | null
  missing: boolean
  freshUntil: number
  staleUntil: number
  mode: GitWorktreeProbeMode
  commonGitDir?: string
}

interface RepoRefCacheEntry {
  commonGitDir: string
  repoRoot?: string
  mainBranch: string | undefined
  refsStdout: string
  defaultTarget: ResolvedTargetInfo | undefined
  targetRefPath?: string
  packedRefsMtimeMs?: number
  expiresAt: number
}

interface GitExecResult {
  code: number
  stdout: string
  stderr: string
}

interface FsWorktreeProbe {
  info: GitWorktreeInfo | null
  resolvedPath: string
  missing: boolean
  worktreeRoot?: string
  commonGitDir?: string
}

const infoCache = new Map<string, CacheEntry>()
const inflight = new Map<string, Promise<GitWorktreeInfo | null>>()
const pathAliases = new Map<string, Set<string>>()
const repoRefCache = new Map<string, RepoRefCacheEntry>()
const repoRefInflight = new Map<string, Promise<RepoRefCacheEntry>>()

let gitExecCount = 0
let forEachRefCount = 0
let cherryCount = 0
let commitTreeCount = 0

let activeProbes = 0
const probeWaiters: Array<() => void> = []

function isWorktreeSwrEnabled(): boolean {
  return process.env.BIU_GIT_WORKTREE_SWR !== '0'
}

function computeFreshTtlMs(requestedTtlMs?: number): number {
  if (requestedTtlMs !== undefined) return requestedTtlMs
  const jitter = Math.round((Math.random() * 2 - 1) * FRESH_TTL_JITTER_MS)
  return Math.max(1_000, DEFAULT_CACHE_TTL_MS + jitter)
}

function cacheSatisfiesMode(entry: CacheEntry, requestedMode: GitWorktreeProbeMode): boolean {
  if (requestedMode === 'fast') return true
  if (entry.mode === 'deep') return true
  if (!entry.value?.isWorktree) return true
  // Only `unmerged` worktrees could upgrade to `merged` under deep Wave 3/4 checks.
  return entry.value.worktreeStatus !== 'unmerged'
}

export function getGitWorktreeStats(): GitWorktreeCacheStats {
  return {
    infoCacheSize: infoCache.size,
    repoRefCacheSize: repoRefCache.size,
    gitExecCount,
    forEachRefCount,
    cherryCount,
    commitTreeCount,
  }
}

async function withProbeConcurrency<T>(task: () => Promise<T>): Promise<T> {
  if (activeProbes >= MAX_CONCURRENT_PROBES) {
    await new Promise<void>((resolveWaiter) => {
      probeWaiters.push(resolveWaiter)
    })
  }
  activeProbes += 1
  try {
    return await task()
  } finally {
    activeProbes -= 1
    const next = probeWaiters.shift()
    if (next) next()
  }
}

function linkPathAlias(a: string, b: string): void {
  if (a === b) return
  let setA = pathAliases.get(a)
  if (!setA) {
    setA = new Set([a])
    pathAliases.set(a, setA)
  }
  let setB = pathAliases.get(b)
  if (!setB) {
    setB = new Set([b])
    pathAliases.set(b, setB)
  }
  const merged = new Set([...setA, ...setB])
  for (const k of merged) pathAliases.set(k, merged)
}

export function clearGitWorktreeCache(): void {
  infoCache.clear()
  inflight.clear()
  pathAliases.clear()
  repoRefCache.clear()
  repoRefInflight.clear()
  gitExecCount = 0
  forEachRefCount = 0
  cherryCount = 0
  commitTreeCount = 0
}

/**
 * Selectively invalidate cached worktree info & delivery status by path, repoRoot, and/or branch.
 * Handles symlinked paths (e.g. macOS `/var` <-> `/private/var`) even after directory deletion.
 * When called with no filter, clears the entire cache.
 */
export function invalidateGitWorktreeCache(filter?: InvalidateGitWorktreeCacheFilter): void {
  if (!filter || (!filter.path && !filter.repoRoot && !filter.branch)) {
    clearGitWorktreeCache()
    return
  }
  const targetPath = filter.path?.trim() ? resolve(filter.path.trim()) : undefined
  const targetPaths = new Set<string>()
  if (targetPath) {
    targetPaths.add(targetPath)
    const known = pathAliases.get(targetPath)
    if (known) {
      for (const alias of known) targetPaths.add(alias)
    }
  }
  const targetRepo = filter.repoRoot?.trim() ? resolve(filter.repoRoot.trim()) : undefined
  const targetRepos = new Set<string>()
  if (targetRepo) {
    targetRepos.add(targetRepo)
    const knownRepo = pathAliases.get(targetRepo)
    if (knownRepo) {
      for (const alias of knownRepo) targetRepos.add(alias)
    }
  }
  const targetBranch = filter.branch?.trim() || undefined
  const affectedCommonDirs = new Set<string>()

  for (const tp of targetPaths) {
    const existing = infoCache.get(tp)
    if (existing?.commonGitDir) affectedCommonDirs.add(existing.commonGitDir)
    infoCache.delete(tp)
    inflight.delete(tp)
  }

  for (const [key, entry] of infoCache.entries()) {
    const val = entry.value
    let matchPath = false
    for (const tp of targetPaths) {
      if (key === tp || key.startsWith(`${tp}/`) || key.startsWith(`${tp}\\`)) {
        matchPath = true
        break
      }
    }
    const matchRepo = targetRepos.size > 0 && val?.repoRoot ? targetRepos.has(val.repoRoot) : false
    const matchBranch = targetBranch
      ? val?.branch === targetBranch && (targetRepos.size === 0 || matchRepo)
      : false
    if (matchPath || matchBranch || (matchRepo && targetPaths.size === 0 && !targetBranch)) {
      if (entry.commonGitDir) affectedCommonDirs.add(entry.commonGitDir)
      infoCache.delete(key)
      inflight.delete(key)
    }
  }

  for (const commonDir of affectedCommonDirs) {
    repoRefCache.delete(commonDir)
    repoRefInflight.delete(commonDir)
  }
  if (targetRepos.size > 0) {
    for (const [commonDir, refEntry] of repoRefCache.entries()) {
      if (
        (refEntry.repoRoot && targetRepos.has(refEntry.repoRoot)) ||
        [...targetRepos].some((r) => commonDir === r || commonDir.startsWith(`${r}/`) || commonDir.startsWith(`${r}\\`))
      ) {
        repoRefCache.delete(commonDir)
        repoRefInflight.delete(commonDir)
      }
    }
  }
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

function runGit(
  args: readonly string[],
  cwd: string,
  env?: NodeJS.ProcessEnv,
): Promise<GitExecResult> {
  gitExecCount += 1
  const subcmd = args[0]
  if (subcmd === 'for-each-ref') forEachRefCount += 1
  else if (subcmd === 'cherry') cherryCount += 1
  else if (subcmd === 'commit-tree') commitTreeCount += 1
  const effectiveEnv: NodeJS.ProcessEnv = env
    ? { GIT_OPTIONAL_LOCKS: '0', ...env }
    : { ...process.env, GIT_OPTIONAL_LOCKS: '0' }
  return new Promise((resolvePromise) => {
    execFile(
      'git',
      args as string[],
      {
        cwd,
        env: effectiveEnv,
        timeout: GIT_CMD_TIMEOUT_MS,
        maxBuffer: GIT_CMD_MAX_BUFFER,
      },
      (error, stdout, stderr) => {
        if (!error) {
          resolvePromise({ code: 0, stdout: String(stdout ?? ''), stderr: String(stderr ?? '') })
          return
        }
        const errCode = (error as NodeJS.ErrnoException & { code?: number | string }).code
        const exitCode = typeof errCode === 'number' ? errCode : 1
        resolvePromise({
          code: exitCode,
          stdout: String(stdout ?? ''),
          stderr: String(stderr ?? '') || error.message,
        })
      },
    )
  })
}

function isSafeRefToken(ref: string): boolean {
  if (!ref || ref.length > 256) return false
  if (ref.startsWith('-')) return false
  if (/[\s\0~^:?*[\\\x00-\x1f\x7f]/.test(ref)) return false
  if (ref.includes('..') || ref.includes('@{')) return false
  return true
}

async function resolveCommitSha(cwd: string, ref: string): Promise<string | undefined> {
  if (!isSafeRefToken(ref)) return undefined
  const res = await runGit(['rev-parse', '--verify', '--quiet', `${ref}^{commit}`], cwd)
  if (res.code !== 0) return undefined
  const sha = res.stdout.trim()
  return sha || undefined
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

function setCache(
  key: string,
  value: GitWorktreeInfo | null,
  missing: boolean,
  ttlMs: number,
  staleTtlMs: number = DEFAULT_STALE_TTL_MS,
  mode: GitWorktreeProbeMode = 'deep',
  commonGitDir?: string,
): void {
  if (infoCache.has(key)) {
    infoCache.delete(key)
  } else if (infoCache.size >= MAX_CACHE_ENTRIES) {
    const oldest = infoCache.keys().next().value
    if (oldest !== undefined) infoCache.delete(oldest)
  }
  const now = Date.now()
  infoCache.set(key, {
    value,
    missing,
    freshUntil: now + ttlMs,
    staleUntil: now + Math.max(ttlMs, staleTtlMs),
    mode,
    ...(commonGitDir ? { commonGitDir } : {}),
  })
}

function setRepoRefCache(entry: RepoRefCacheEntry): void {
  if (repoRefCache.has(entry.commonGitDir)) {
    repoRefCache.delete(entry.commonGitDir)
  } else if (repoRefCache.size >= MAX_REPO_REF_CACHE_ENTRIES) {
    const oldest = repoRefCache.keys().next().value
    if (oldest !== undefined) repoRefCache.delete(oldest)
  }
  repoRefCache.set(entry.commonGitDir, entry)
}

function parseDefaultTargetFromRefsStdout(
  refsStdout: string,
  mainBranch?: string,
): { target: ResolvedTargetInfo; refPath: string } | undefined {
  const byRef = new Map<string, { symref: string; symrefFull: string; sha: string }>()
  for (const rawLine of refsStdout.split(/\r?\n/)) {
    if (!rawLine) continue
    const [refname, symref = '', sha = '', symrefFull = ''] = rawLine.split('\t')
    if (refname && sha) {
      byRef.set(refname.trim(), { symref: symref.trim(), symrefFull: symrefFull.trim(), sha: sha.trim() })
    }
  }

  // Priority 2a: origin/HEAD
  const originHead = byRef.get('refs/remotes/origin/HEAD')
  if (originHead?.symref && originHead.sha) {
    return {
      target: { targetBranch: originHead.symref, targetSha: originHead.sha },
      refPath: originHead.symrefFull || `refs/remotes/${originHead.symref}`,
    }
  }

  // Priority 2b: local `main` -> local `master`
  const localMain = byRef.get('refs/heads/main')
  if (localMain?.sha) {
    return {
      target: { targetBranch: 'main', targetSha: localMain.sha },
      refPath: 'refs/heads/main',
    }
  }
  const localMaster = byRef.get('refs/heads/master')
  if (localMaster?.sha) {
    return {
      target: { targetBranch: 'master', targetSha: localMaster.sha },
      refPath: 'refs/heads/master',
    }
  }

  // Priority 2c: main repository currently checked-out branch
  if (mainBranch) {
    const refPath = `refs/heads/${mainBranch}`
    const checkedOut = byRef.get(refPath)
    if (checkedOut?.sha) {
      return {
        target: { targetBranch: mainBranch, targetSha: checkedOut.sha },
        refPath,
      }
    }
  }

  return undefined
}

async function readPackedRefsMtimeMs(commonGitDir: string): Promise<number> {
  try {
    const st = await lstat(join(commonGitDir, 'packed-refs'))
    return st.mtimeMs
  } catch {
    return 0
  }
}

async function isRepoRefCacheEntryFresh(entry: RepoRefCacheEntry, now: number): Promise<boolean> {
  if (entry.expiresAt <= now) return false
  if (!entry.defaultTarget || !entry.targetRefPath) return true
  try {
    const looseSha = (await readFile(join(entry.commonGitDir, entry.targetRefPath), 'utf8')).trim()
    return looseSha === entry.defaultTarget.targetSha
  } catch {
    // Ref lives in packed-refs (or was deleted); validate via packed-refs mtime.
    const currentMtime = await readPackedRefsMtimeMs(entry.commonGitDir)
    return currentMtime === (entry.packedRefsMtimeMs ?? 0)
  }
}

/**
 * Shared repo-level ref cache keyed by `commonGitDir` (TTL 30s, validated via pure-fs loose ref /
 * packed-refs check with 0 git forks) so `for-each-ref` (`origin/HEAD`, `main`, `master`, main HEAD)
 * runs once per repository across all worktrees while immediately seeing commits to the target branch.
 */
async function getRepoDefaultRefs(opts: {
  commonGitDir: string
  gitCwd: string
  repoRoot?: string
  bypassCache?: boolean
}): Promise<RepoRefCacheEntry> {
  const { commonGitDir, gitCwd, repoRoot, bypassCache } = opts
  const now = Date.now()
  if (!bypassCache) {
    const cached = repoRefCache.get(commonGitDir)
    if (cached && (await isRepoRefCacheEntryFresh(cached, now))) {
      return cached
    }
    const pending = repoRefInflight.get(commonGitDir)
    if (pending) {
      return pending
    }
  }

  const job = (async (): Promise<RepoRefCacheEntry> => {
    const mainBranch = await readHeadBranch(commonGitDir)
    const refPatterns = ['refs/remotes/origin/HEAD', 'refs/heads/main', 'refs/heads/master']
    if (mainBranch && mainBranch !== 'main' && mainBranch !== 'master' && isSafeRefToken(mainBranch)) {
      refPatterns.push(`refs/heads/${mainBranch}`)
    }
    const [refsRes, packedRefsMtimeMs] = await Promise.all([
      runGit(
        ['for-each-ref', '--format=%(refname)\t%(symref:short)\t%(objectname)\t%(symref)', ...refPatterns],
        gitCwd,
      ),
      readPackedRefsMtimeMs(commonGitDir),
    ])
    const refsStdout = refsRes.code === 0 ? refsRes.stdout : ''
    const parsed = parseDefaultTargetFromRefsStdout(refsStdout, mainBranch)
    let defaultTarget = parsed?.target
    let targetRefPath = parsed?.refPath
    if (!defaultTarget && mainBranch) {
      const fallbackSha = await resolveCommitSha(gitCwd, `refs/heads/${mainBranch}`)
      if (fallbackSha) {
        defaultTarget = { targetBranch: mainBranch, targetSha: fallbackSha }
        targetRefPath = `refs/heads/${mainBranch}`
      }
    }
    const entry: RepoRefCacheEntry = {
      commonGitDir,
      ...(repoRoot ? { repoRoot } : {}),
      mainBranch,
      refsStdout,
      defaultTarget,
      ...(targetRefPath ? { targetRefPath } : {}),
      packedRefsMtimeMs,
      expiresAt: Date.now() + REPO_REF_CACHE_TTL_MS,
    }
    setRepoRefCache(entry)
    return entry
  })().finally(() => {
    if (repoRefInflight.get(commonGitDir) === job) {
      repoRefInflight.delete(commonGitDir)
    }
  })

  repoRefInflight.set(commonGitDir, job)
  return job
}

function isCachedPathMissing(projectPath: string | undefined): boolean {
  const raw = String(projectPath ?? '').trim()
  if (!raw || !isAbsolute(raw)) return false
  const key = resolve(raw)
  const cached = infoCache.get(key)
  return Boolean(cached && cached.staleUntil > Date.now() && cached.missing)
}

async function readConfiguredBiuBase(cwd: string, branch?: string): Promise<string | undefined> {
  if (!branch || !isSafeRefToken(branch)) return undefined
  const res = await runGit(['config', '--get', `branch.${branch}.biuBase`], cwd)
  if (res.code !== 0) return undefined
  const val = res.stdout.trim()
  return val || undefined
}

interface ResolvedTargetInfo {
  targetBranch: string
  targetSha: string
}

/**
 * Resolve target branch & commit SHA using minimal git invocations:
 * 1. `git config branch.<branch>.biuBase`
 * 2. `origin/HEAD` -> local `main` -> local `master` -> main repo checked-out branch
 */
async function resolveTargetBranchAndSha(opts: {
  gitCwd: string
  commonGitDir?: string
  branch?: string
  preloadedConfiguredBase?: string
  preloadedRefsStdout?: string
}): Promise<ResolvedTargetInfo | undefined> {
  const mainBranch = opts.commonGitDir ? await readHeadBranch(opts.commonGitDir) : undefined

  const configured =
    opts.preloadedConfiguredBase !== undefined
      ? opts.preloadedConfiguredBase || undefined
      : await readConfiguredBiuBase(opts.gitCwd, opts.branch)

  if (configured && isSafeRefToken(configured)) {
    const cfgSha = await resolveCommitSha(opts.gitCwd, configured)
    if (cfgSha) {
      return { targetBranch: configured, targetSha: cfgSha }
    }
  }

  let refsStdout = opts.preloadedRefsStdout
  if (refsStdout === undefined) {
    const refPatterns = ['refs/remotes/origin/HEAD', 'refs/heads/main', 'refs/heads/master']
    if (mainBranch && mainBranch !== 'main' && mainBranch !== 'master' && isSafeRefToken(mainBranch)) {
      refPatterns.push(`refs/heads/${mainBranch}`)
    }
    const refsRes = await runGit(
      ['for-each-ref', '--format=%(refname)\t%(symref:short)\t%(objectname)', ...refPatterns],
      opts.gitCwd,
    )
    refsStdout = refsRes.code === 0 ? refsRes.stdout : ''
  }

  const byRef = new Map<string, { symref: string; sha: string }>()
  for (const rawLine of refsStdout.split(/\r?\n/)) {
    if (!rawLine) continue
    const [refname, symref = '', sha = ''] = rawLine.split('\t')
    if (refname && sha) {
      byRef.set(refname.trim(), { symref: symref.trim(), sha: sha.trim() })
    }
  }

  // Priority 2a: origin/HEAD
  const originHead = byRef.get('refs/remotes/origin/HEAD')
  if (originHead?.symref && originHead.sha) {
    return { targetBranch: originHead.symref, targetSha: originHead.sha }
  }

  // Priority 2b: local `main` -> local `master`
  const localMain = byRef.get('refs/heads/main')
  if (localMain?.sha) {
    return { targetBranch: 'main', targetSha: localMain.sha }
  }
  const localMaster = byRef.get('refs/heads/master')
  if (localMaster?.sha) {
    return { targetBranch: 'master', targetSha: localMaster.sha }
  }

  // Priority 2c: main repository currently checked-out branch
  if (mainBranch) {
    const checkedOut = byRef.get(`refs/heads/${mainBranch}`)
    if (checkedOut?.sha) {
      return { targetBranch: mainBranch, targetSha: checkedOut.sha }
    }
    const fallbackSha = await resolveCommitSha(opts.gitCwd, `refs/heads/${mainBranch}`)
    if (fallbackSha) {
      return { targetBranch: mainBranch, targetSha: fallbackSha }
    }
  }

  return undefined
}

/**
 * Detect whether a branch with `ahead > 0` has been squash-merged into `targetSha`.
 * Uses an ephemeral `GIT_OBJECT_DIRECTORY` + `GIT_ALTERNATE_OBJECT_DIRECTORIES` so the
 * repository's own `.git/objects` store is never mutated or polluted.
 */
async function isSquashMergedIntoTarget(opts: {
  worktreeRoot: string
  commonGitDir: string
  targetSha: string
  mergeBase: string
  headTree: string
  baseTree: string
}): Promise<boolean> {
  const { worktreeRoot, commonGitDir, targetSha, mergeBase, headTree, baseTree } = opts
  if (!headTree) return false
  if (headTree === baseTree) {
    // Net diff relative to merge-base is empty (e.g. reverted commits / empty commits).
    return true
  }

  const tmpObjDir = await mkdtemp(join(tmpdir(), 'biu-git-obj-'))
  try {
    const objectsDir = join(commonGitDir, 'objects')
    const prevAlt = process.env.GIT_ALTERNATE_OBJECT_DIRECTORIES
    const gitEnv: NodeJS.ProcessEnv = {
      ...process.env,
      GIT_OBJECT_DIRECTORY: tmpObjDir,
      GIT_ALTERNATE_OBJECT_DIRECTORIES: prevAlt ? `${objectsDir}${delimiter}${prevAlt}` : objectsDir,
      GIT_AUTHOR_NAME: 'biu',
      GIT_AUTHOR_EMAIL: 'biu@local',
      GIT_COMMITTER_NAME: 'biu',
      GIT_COMMITTER_EMAIL: 'biu@local',
    }
    const commitRes = await runGit(['commit-tree', headTree, '-p', mergeBase, '-m', '_'], worktreeRoot, gitEnv)
    if (commitRes.code !== 0) return false
    const virtualCommit = commitRes.stdout.trim()
    if (!virtualCommit) return false

    const cherryRes = await runGit(['cherry', targetSha, virtualCommit], worktreeRoot, gitEnv)
    if (cherryRes.code !== 0) return false
    const lines = cherryRes.stdout
      .split(/\r?\n/)
      .map((line) => line.trim())
      .filter(Boolean)
    return lines.length > 0 && lines.every((line) => line.startsWith('-'))
  } finally {
    await rm(tmpObjDir, { recursive: true, force: true }).catch(() => undefined)
  }
}

async function probeWorktreeDeliveryStatus(opts: {
  worktreeRoot: string
  commonGitDir: string
  repoRoot?: string
  branch?: string
  mode?: GitWorktreeProbeMode
  bypassRepoRefCache?: boolean
}): Promise<Pick<GitWorktreeInfo, 'worktreeStatus' | 'targetBranch' | 'aheadCount'>> {
  const { worktreeRoot, commonGitDir, repoRoot, branch, mode = 'deep', bypassRepoRefCache = false } = opts

  // Wave 1: run status + biuBase config + repo-cached default refs + HEAD commit/tree concurrently.
  const [statusRes, configuredBase, repoRefs, headRevRes] = await Promise.all([
    runGit(['status', '--porcelain'], worktreeRoot),
    readConfiguredBiuBase(worktreeRoot, branch),
    getRepoDefaultRefs({
      commonGitDir,
      gitCwd: worktreeRoot,
      repoRoot,
      bypassCache: bypassRepoRefCache,
    }),
    runGit(
      mode === 'fast'
        ? ['rev-parse', 'HEAD^{commit}']
        : ['rev-parse', 'HEAD^{commit}', 'HEAD^{tree}'],
      worktreeRoot,
    ),
  ])

  // Non-zero exit from `git status` indicates a mock/broken git directory; skip status cleanly.
  if (statusRes.code !== 0) {
    return {}
  }

  let resolvedTarget: ResolvedTargetInfo | undefined
  if (configuredBase && isSafeRefToken(configuredBase)) {
    const cfgSha = await resolveCommitSha(worktreeRoot, configuredBase)
    if (cfgSha) {
      resolvedTarget = { targetBranch: configuredBase, targetSha: cfgSha }
    }
  }
  if (!resolvedTarget) {
    resolvedTarget = repoRefs.defaultTarget
  }

  // Dirty working tree (staged, unstaged, or untracked changes).
  if (statusRes.stdout.trim().length > 0) {
    return {
      worktreeStatus: 'dirty',
      ...(resolvedTarget ? { targetBranch: resolvedTarget.targetBranch } : {}),
    }
  }

  if (!resolvedTarget) {
    return {}
  }

  const { targetBranch, targetSha } = resolvedTarget
  const headLines = headRevRes.code === 0
    ? headRevRes.stdout.split(/\r?\n/).map((l) => l.trim()).filter(Boolean)
    : []
  const headSha = headLines[0]
  const headTree = headLines[1] ?? ''
  if (!headSha) {
    return { targetBranch }
  }

  // Identical commit: clean with 0 commits ahead.
  if (headSha === targetSha) {
    return { worktreeStatus: 'clean', targetBranch }
  }

  // Wave 2: compute behind/ahead counts (+ merge-base for ancestor distinction).
  const [countsRes, mergeBaseRes] = await Promise.all([
    runGit(['rev-list', '--left-right', '--count', `${targetSha}...${headSha}`], worktreeRoot),
    runGit(['merge-base', targetSha, headSha], worktreeRoot),
  ])
  if (countsRes.code !== 0) {
    return { targetBranch }
  }
  const [behindRaw = '0', aheadRaw = '0'] = countsRes.stdout.trim().split(/\s+/)
  const behindCount = Number.parseInt(behindRaw, 10)
  const aheadCount = Number.parseInt(aheadRaw, 10)
  const mergeBase = mergeBaseRes.code === 0 ? mergeBaseRes.stdout.trim() : ''

  // `ahead === 0` -> HEAD is an ancestor of targetSha (either clean-behind or ordinary merge).
  if (!Number.isFinite(aheadCount) || aheadCount <= 0) {
    if (mergeBase === headSha) {
      // Distinguish first-parent clean-behind vs merged-in branch commit.
      const firstParentRes = await runGit(
        ['rev-list', '--first-parent', '--parents', `${headSha}..${targetSha}`],
        worktreeRoot,
      )
      if (firstParentRes.code === 0) {
        const lines = firstParentRes.stdout
          .split(/\r?\n/)
          .map((line) => line.trim())
          .filter(Boolean)
        const oldest = lines.at(-1)
        const firstParentSha = oldest ? oldest.split(/\s+/)[1] : undefined
        if (firstParentSha === headSha) {
          return { worktreeStatus: 'clean', targetBranch }
        }
        return { worktreeStatus: 'merged', targetBranch }
      }
    }
    return { worktreeStatus: 'clean', targetBranch }
  }

  // Fast mode (used by list batches): skip expensive Wave 3 (`git cherry`) and Wave 4
  // (`mkdtemp` + `git commit-tree` + `git cherry` squash-merge detection).
  if (mode === 'fast') {
    return { worktreeStatus: 'unmerged', targetBranch, aheadCount }
  }

  // Fast path: if target has 0 commits since mergeBase, no rebase/cherry-pick/squash can exist in target.
  // Only check whether branch has empty net tree diff (e.g. reverted commits) if needed.
  if (Number.isFinite(behindCount) && behindCount <= 0) {
    if (mergeBase && headTree) {
      const baseTreeRes = await runGit(['rev-parse', '--verify', '--quiet', `${mergeBase}^{tree}`], worktreeRoot)
      if (baseTreeRes.code === 0 && baseTreeRes.stdout.trim() === headTree) {
        return { worktreeStatus: 'merged', targetBranch }
      }
    }
    return { worktreeStatus: 'unmerged', targetBranch, aheadCount }
  }

  // Wave 3: rebase / cherry-pick check (`git cherry`) + mergeBase tree concurrently.
  const [cherryRes, baseTreeRes] = await Promise.all([
    runGit(['cherry', targetSha, headSha], worktreeRoot),
    mergeBase
      ? runGit(['rev-parse', '--verify', '--quiet', `${mergeBase}^{tree}`], worktreeRoot)
      : Promise.resolve<GitExecResult>({ code: 1, stdout: '', stderr: '' }),
  ])

  if (cherryRes.code === 0) {
    const lines = cherryRes.stdout
      .split(/\r?\n/)
      .map((line) => line.trim())
      .filter(Boolean)
    if (lines.length > 0 && lines.every((line) => line.startsWith('-'))) {
      return { worktreeStatus: 'merged', targetBranch }
    }
  }

  // Wave 4: squash merge check via ephemeral virtual commit (zero repo object-store pollution).
  if (mergeBase && headTree && baseTreeRes.code === 0) {
    const squashMerged = await isSquashMergedIntoTarget({
      worktreeRoot,
      commonGitDir,
      targetSha,
      mergeBase,
      headTree,
      baseTree: baseTreeRes.stdout.trim(),
    })
    if (squashMerged) {
      return { worktreeStatus: 'merged', targetBranch }
    }
  }

  return {
    worktreeStatus: 'unmerged',
    targetBranch,
    aheadCount,
  }
}

/**
 * Pure filesystem `.git` probe (never spawns `git`).
 */
async function probeGitWorktreeFs(projectPath: string): Promise<FsWorktreeProbe> {
  const startAbs = resolve(projectPath)
  try {
    await lstat(startAbs)
  } catch (error) {
    const code = (error as NodeJS.ErrnoException)?.code
    if (code === 'ENOENT' || code === 'ENOTDIR') {
      return { info: null, resolvedPath: startAbs, missing: true }
    }
  }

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
        if (cur !== startReal) return { info: null, resolvedPath: startReal, missing: false }
        const branch = await readHeadBranch(dotGit)
        return {
          info: {
            repoRoot: cur,
            isWorktree: false,
            ...(branch ? { branch } : {}),
          },
          resolvedPath: startReal,
          missing: false,
          commonGitDir: dotGit,
        }
      }

      if (stats.isFile()) {
        let content = ''
        try {
          content = await readFile(dotGit, 'utf8')
        } catch {
          return { info: null, resolvedPath: startReal, missing: false }
        }
        const gitdirRaw = parseGitdirPointer(content)
        if (!gitdirRaw) return { info: null, resolvedPath: startReal, missing: false }

        const gitDir = resolve(cur, gitdirRaw)
        const inWorktreesDir = isWorktreesAdminDir(gitDir)
        const commonFromFile = await readCommonGitDir(gitDir)
        const commonGitDir = commonFromFile ?? (inWorktreesDir ? dirname(dirname(gitDir)) : undefined)

        if (!commonGitDir || commonGitDir === gitDir) {
          if (cur !== startReal) return { info: null, resolvedPath: startReal, missing: false }
          const branch = await readHeadBranch(gitDir)
          return {
            info: {
              repoRoot: cur,
              isWorktree: false,
              ...(branch ? { branch } : {}),
            },
            resolvedPath: startReal,
            missing: false,
            commonGitDir: gitDir,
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
          missing: false,
          worktreeRoot: cur,
          commonGitDir: commonReal,
        }
      }
    }

    const parent = dirname(cur)
    if (parent === cur) break
    cur = parent
  }

  return { info: null, resolvedPath: startReal, missing: false }
}

async function hasGitObjectsDir(commonGitDir: string): Promise<boolean> {
  try {
    const stats = await lstat(join(commonGitDir, 'objects'))
    return stats.isDirectory()
  } catch {
    return false
  }
}

async function probeGitWorktreeInfo(
  projectPath: string,
  opts?: {
    mode?: GitWorktreeProbeMode
    bypassRepoRefCache?: boolean
    preloadedFsProbe?: FsWorktreeProbe
  },
): Promise<{
  info: GitWorktreeInfo | null
  resolvedPath: string
  missing: boolean
  commonGitDir?: string
}> {
  const fsProbe = opts?.preloadedFsProbe ?? (await probeGitWorktreeFs(projectPath))
  if (!fsProbe.info || !fsProbe.info.isWorktree || !fsProbe.worktreeRoot || !fsProbe.commonGitDir) {
    return {
      info: fsProbe.info,
      resolvedPath: fsProbe.resolvedPath,
      missing: fsProbe.missing,
      commonGitDir: fsProbe.commonGitDir,
    }
  }
  if (!(await hasGitObjectsDir(fsProbe.commonGitDir))) {
    return {
      info: fsProbe.info,
      resolvedPath: fsProbe.resolvedPath,
      missing: false,
      commonGitDir: fsProbe.commonGitDir,
    }
  }
  const delivery = await probeWorktreeDeliveryStatus({
    worktreeRoot: fsProbe.worktreeRoot,
    commonGitDir: fsProbe.commonGitDir,
    repoRoot: fsProbe.info.repoRoot,
    branch: fsProbe.info.branch,
    mode: opts?.mode ?? 'deep',
    bypassRepoRefCache: opts?.bypassRepoRefCache,
  }).catch(() => ({}))
  return {
    info: {
      ...fsProbe.info,
      ...delivery,
    },
    resolvedPath: fsProbe.resolvedPath,
    missing: false,
    commonGitDir: fsProbe.commonGitDir,
  }
}

function preserveTransientDeliveryStatus(
  previous: GitWorktreeInfo | null,
  next: GitWorktreeInfo | null,
  missing: boolean,
): { info: GitWorktreeInfo | null; preservedStaleDelivery: boolean } {
  if (
    !missing &&
    next?.isWorktree &&
    next.worktreeStatus === undefined &&
    previous?.isWorktree &&
    previous.worktreeStatus &&
    previous.worktreeStatus !== 'removed'
  ) {
    return {
      info: {
        ...next,
        worktreeStatus: previous.worktreeStatus,
        ...(next.targetBranch === undefined && previous.targetBranch !== undefined
          ? { targetBranch: previous.targetBranch }
          : {}),
        ...(next.aheadCount === undefined && previous.aheadCount !== undefined
          ? { aheadCount: previous.aheadCount }
          : {}),
      },
      preservedStaleDelivery: true,
    }
  }
  return { info: next, preservedStaleDelivery: false }
}

function startWorktreeProbe(
  key: string,
  ttlMs: number,
  staleTtlMs: number,
  previousValue: GitWorktreeInfo | null,
  mode: GitWorktreeProbeMode = 'deep',
  bypassRepoRefCache = false,
  preloadedFsProbe?: FsWorktreeProbe,
): Promise<GitWorktreeInfo | null> {
  const job = withProbeConcurrency(() =>
    probeGitWorktreeInfo(key, { mode, bypassRepoRefCache, preloadedFsProbe }),
  )
    .then(({ info: rawInfo, resolvedPath, missing, commonGitDir }) => {
      const { info, preservedStaleDelivery } = preserveTransientDeliveryStatus(previousValue, rawInfo, missing)
      const missingDelivery = !missing && Boolean(info?.isWorktree) && info?.worktreeStatus === undefined
      const effectiveTtl =
        preservedStaleDelivery || missingDelivery ? Math.min(ttlMs, TRANSIENT_RETRY_TTL_MS) : ttlMs
      setCache(key, info, missing, effectiveTtl, staleTtlMs, mode, commonGitDir)
      if (resolvedPath !== key) {
        linkPathAlias(key, resolvedPath)
        setCache(resolvedPath, info, missing, effectiveTtl, staleTtlMs, mode, commonGitDir)
      }
      return info
    })
    .catch(() => {
      const retryTtl = Math.min(ttlMs, TRANSIENT_RETRY_TTL_MS)
      if (previousValue !== null) {
        setCache(key, previousValue, false, retryTtl, staleTtlMs, mode)
        return previousValue
      }
      setCache(key, null, false, retryTtl, retryTtl, mode)
      return null
    })
    .finally(() => {
      if (inflight.get(key) === job) inflight.delete(key)
    })

  inflight.set(key, job)
  return job
}

/**
 * Cached Git repository / worktree detector with delivery/merge status for linked worktrees.
 * - Main repos and plain folders only inspect `.git` via `fs/promises` (never spawns `git`).
 * - Linked worktrees additionally probe local merge/delivery status with SWR caching, bounded
 *   probe concurrency, repo-level ref caching, fast/deep modes, optional non-blocking cold miss,
 *   inflight dedup, and transient failure preservation so delivery status never flickers.
 */
export async function resolveGitWorktreeInfo(
  projectPath: string,
  opts?: ResolveGitWorktreeOptions,
): Promise<GitWorktreeInfo | null> {
  const raw = String(projectPath ?? '').trim()
  if (!raw || !isAbsolute(raw)) return null
  const key = resolve(raw)
  const swrEnabled = isWorktreeSwrEnabled()
  const ttlMs = computeFreshTtlMs(opts?.ttlMs)
  const staleTtlMs = opts?.staleTtlMs ?? DEFAULT_STALE_TTL_MS
  const mode: GitWorktreeProbeMode = opts?.mode ?? 'deep'
  const nonBlocking = Boolean(opts?.nonBlocking) && swrEnabled && !opts?.bypassCache
  const now = Date.now()

  const onBg = opts?.onBackgroundUpdated
  const notifyOnCompletion = (job: Promise<GitWorktreeInfo | null>, baseline: GitWorktreeInfo | null) => {
    if (!onBg) return
    void job.then(
      (next) => {
        if (
          baseline?.worktreeStatus !== next?.worktreeStatus ||
          baseline?.targetBranch !== next?.targetBranch ||
          baseline?.aheadCount !== next?.aheadCount ||
          baseline?.branch !== next?.branch
        ) {
          onBg()
        }
      },
      () => undefined,
    )
  }

  let staleCandidate: GitWorktreeInfo | null = null

  if (!opts?.bypassCache) {
    const cached = infoCache.get(key)
    if (cached) {
      if (cached.freshUntil > now && cacheSatisfiesMode(cached, mode)) {
        return cached.value ? { ...cached.value } : null
      }
      if (swrEnabled && cached.staleUntil > now && !cached.missing && cached.value !== null && cacheSatisfiesMode(cached, mode)) {
        if (!inflight.has(key)) {
          const job = startWorktreeProbe(key, ttlMs, staleTtlMs, cached.value, mode)
          notifyOnCompletion(job, cached.value)
        }
        return { ...cached.value }
      }
      staleCandidate = cached.value
    }
    const realKey = await safeRealpath(key)
    if (realKey !== key) {
      const realCached = infoCache.get(realKey)
      if (realCached) {
        if (realCached.freshUntil > now && cacheSatisfiesMode(realCached, mode)) {
          setCache(
            key,
            realCached.value,
            realCached.missing,
            Math.max(1, realCached.freshUntil - now),
            Math.max(1, realCached.staleUntil - now),
            realCached.mode,
            realCached.commonGitDir,
          )
          return realCached.value ? { ...realCached.value } : null
        }
        if (swrEnabled && realCached.staleUntil > now && !realCached.missing && realCached.value !== null && cacheSatisfiesMode(realCached, mode)) {
          if (!inflight.has(key) && !inflight.has(realKey)) {
            const job = startWorktreeProbe(key, ttlMs, staleTtlMs, realCached.value, mode)
            notifyOnCompletion(job, realCached.value)
          }
          return { ...realCached.value }
        }
        staleCandidate = staleCandidate ?? realCached.value
      }
    }
    const pending = inflight.get(key) ?? (realKey !== key ? inflight.get(realKey) : undefined)
    if (pending) {
      if (nonBlocking) {
        if (staleCandidate) {
          notifyOnCompletion(pending, staleCandidate)
          return { ...staleCandidate }
        }
        const fsProbe = await probeGitWorktreeFs(key)
        notifyOnCompletion(pending, fsProbe.info)
        return fsProbe.info ? { ...fsProbe.info } : null
      }
      const hit = await pending
      return hit ? { ...hit } : null
    }
    if (nonBlocking) {
      // Cold miss in non-blocking mode: run pure-fs probe (<2ms, 0 git forks) immediately
      // and enqueue background delivery probe for linked worktrees.
      const fsProbe = await probeGitWorktreeFs(key)
      if (!fsProbe.info || !fsProbe.info.isWorktree || !fsProbe.worktreeRoot || !fsProbe.commonGitDir) {
        setCache(key, fsProbe.info, fsProbe.missing, ttlMs, staleTtlMs, mode, fsProbe.commonGitDir)
        if (fsProbe.resolvedPath !== key) {
          linkPathAlias(key, fsProbe.resolvedPath)
          setCache(fsProbe.resolvedPath, fsProbe.info, fsProbe.missing, ttlMs, staleTtlMs, mode, fsProbe.commonGitDir)
        }
        return fsProbe.info ? { ...fsProbe.info } : null
      }
      if (!inflight.has(key) && (fsProbe.resolvedPath === key || !inflight.has(fsProbe.resolvedPath))) {
        const job = startWorktreeProbe(key, ttlMs, staleTtlMs, staleCandidate, mode, false, fsProbe)
        notifyOnCompletion(job, staleCandidate ?? fsProbe.info)
      }
      return staleCandidate ? { ...staleCandidate } : { ...fsProbe.info }
    }
  } else {
    staleCandidate = infoCache.get(key)?.value ?? null
  }

  const res = await startWorktreeProbe(key, ttlMs, staleTtlMs, staleCandidate, mode, Boolean(opts?.bypassCache))
  return res ? { ...res } : null
}

export function applyGitWorktreeInfo(
  project: SessionProject,
  info: GitWorktreeInfo | null,
  opts?: { removed?: boolean },
): SessionProject {
  if (!info) {
    const isRemoved = Boolean(opts?.removed) || (Boolean(project.isWorktree) && isCachedPathMissing(project.path))
    if (isRemoved && project.isWorktree) {
      const { aheadCount: _dropAhead, ...rest } = project
      return {
        ...rest,
        worktreeStatus: 'removed',
      }
    }
    return project
  }
  const keepPersistedDelivery =
    info.isWorktree &&
    info.worktreeStatus === undefined &&
    Boolean(project.isWorktree) &&
    Boolean(project.worktreeStatus) &&
    project.worktreeStatus !== 'removed'
  const worktreeStatus = info.worktreeStatus ?? (keepPersistedDelivery ? project.worktreeStatus : undefined)
  const targetBranch = info.targetBranch ?? (keepPersistedDelivery ? project.targetBranch : undefined)
  const aheadCount =
    typeof info.aheadCount === 'number'
      ? info.aheadCount
      : keepPersistedDelivery && typeof project.aheadCount === 'number'
        ? project.aheadCount
        : undefined
  return {
    name: project.name,
    path: project.path,
    boundAt: project.boundAt,
    repoRoot: info.repoRoot,
    isWorktree: info.isWorktree,
    ...(info.worktreeName ? { worktreeName: info.worktreeName } : {}),
    ...(info.branch ? { branch: info.branch } : {}),
    ...(project.raceId ? { raceId: project.raceId } : {}),
    ...(worktreeStatus ? { worktreeStatus } : {}),
    ...(targetBranch ? { targetBranch } : {}),
    ...(typeof aheadCount === 'number' ? { aheadCount } : {}),
  }
}

export async function enrichSessionProject(
  project: SessionProject | undefined,
  opts?: ResolveGitWorktreeOptions,
): Promise<SessionProject | undefined> {
  if (!project?.path?.trim()) return project
  const info = await resolveGitWorktreeInfo(project.path, opts)
  return applyGitWorktreeInfo(project, info)
}

export async function resolveGitWorktreeInfoBatch(
  paths: readonly string[],
  opts?: ResolveGitWorktreeOptions,
): Promise<Map<string, GitWorktreeInfo | null>> {
  const unique = [...new Set(paths.map((p) => String(p ?? '').trim()).filter(Boolean))]
  const batchOpts: ResolveGitWorktreeOptions = {
    ...opts,
    // Non-blocking background probes never stall HTTP, so default them to `deep`
    // so squash-merged / cherry-picked PR branches accurately resolve to `merged`.
    mode: opts?.mode ?? (opts?.nonBlocking ? 'deep' : 'fast'),
  }
  const entries = await Promise.all(
    unique.map(async (p) => [p, await resolveGitWorktreeInfo(p, batchOpts)] as const),
  )
  return new Map(entries)
}

async function resolveGitCwdForWorktree(worktreePath?: string, repoRoot?: string): Promise<string> {
  const candidates = [worktreePath?.trim(), repoRoot?.trim()].filter((p): p is string => Boolean(p && isAbsolute(p)))
  for (const candidate of candidates) {
    try {
      await lstat(candidate)
      return await safeRealpath(candidate)
    } catch {
      /* try next */
    }
  }
  throw new Error('worktree or repository directory does not exist')
}

async function resolveCommonGitDirFromCwd(gitCwd: string): Promise<string | undefined> {
  const fsProbe = await probeGitWorktreeFs(gitCwd)
  if (fsProbe.commonGitDir) return fsProbe.commonGitDir
  const res = await runGit(['rev-parse', '--git-common-dir'], gitCwd)
  if (res.code !== 0 || !res.stdout.trim()) return undefined
  return safeRealpath(resolve(gitCwd, res.stdout.trim()))
}

/**
 * List candidate target branches for a worktree along with the active target and explicit `biuBase` config.
 */
export async function listGitWorktreeTargetCandidates(opts: {
  worktreePath?: string
  repoRoot?: string
  branch?: string
}): Promise<GitWorktreeTargetCandidates> {
  const gitCwd = await resolveGitCwdForWorktree(opts.worktreePath, opts.repoRoot)
  const fsProbe = opts.worktreePath ? await probeGitWorktreeFs(opts.worktreePath) : null
  const branch = opts.branch?.trim() || fsProbe?.info?.branch
  const commonGitDir = fsProbe?.commonGitDir ?? (await resolveCommonGitDirFromCwd(gitCwd))

  const [configuredBase, refsRes] = await Promise.all([
    readConfiguredBiuBase(gitCwd, branch),
    runGit(
      ['for-each-ref', '--format=%(refname)\t%(refname:short)\t%(symref:short)\t%(objectname)', 'refs/heads', 'refs/remotes/origin'],
      gitCwd,
    ),
  ])

  const allRefs = new Set<string>()
  const targetLines: string[] = []
  if (refsRes.code === 0) {
    for (const rawLine of refsRes.stdout.split(/\r?\n/)) {
      if (!rawLine) continue
      const [fullRef = '', shortRef = '', symref = '', sha = ''] = rawLine.split('\t')
      if (fullRef && sha) {
        targetLines.push(`${fullRef}\t${symref}\t${sha}`)
      }
      const ref = shortRef.trim()
      if (!ref || ref === 'origin' || ref === 'origin/HEAD') continue
      allRefs.add(ref)
    }
  }

  const resolved = await resolveTargetBranchAndSha({
    gitCwd,
    commonGitDir,
    branch,
    preloadedConfiguredBase: configuredBase ?? '',
    preloadedRefsStdout: targetLines.join('\n'),
  })
  const currentTarget = resolved?.targetBranch
  if (currentTarget) allRefs.add(currentTarget)
  if (configuredBase) allRefs.add(configuredBase)

  const priorityOrder = [configuredBase, currentTarget, 'origin/main', 'origin/master', 'main', 'master'].filter(
    (ref): ref is string => Boolean(ref && allRefs.has(ref)),
  )
  const ordered: string[] = []
  const seen = new Set<string>()
  for (const ref of priorityOrder) {
    if (!seen.has(ref)) {
      seen.add(ref)
      ordered.push(ref)
    }
  }
  const rest = [...allRefs].filter((ref) => !seen.has(ref)).sort((a, b) => a.localeCompare(b))
  for (const ref of rest) {
    if (ordered.length >= MAX_CANDIDATE_BRANCHES) break
    ordered.push(ref)
  }

  return {
    branches: ordered,
    ...(currentTarget ? { currentTarget } : {}),
    ...(configuredBase ? { configuredBase } : {}),
  }
}

/**
 * Persist or clear `git config branch.<branch>.biuBase` for a linked worktree, invalidate its
 * cache entry, and immediately re-probe fresh status.
 */
export async function setGitWorktreeTargetBranch(opts: {
  worktreePath: string
  repoRoot?: string
  branch?: string
  targetBranch: string | null
}): Promise<GitWorktreeStatusSnapshot> {
  const worktreePath = String(opts.worktreePath ?? '').trim()
  if (!worktreePath || !isAbsolute(worktreePath)) {
    throw new Error('worktreePath must be an absolute path')
  }
  const gitCwd = await resolveGitCwdForWorktree(worktreePath, opts.repoRoot)
  const fsProbe = await probeGitWorktreeFs(worktreePath)
  const branch = opts.branch?.trim() || fsProbe.info?.branch
  if (!branch || !isSafeRefToken(branch)) {
    throw new Error('cannot set target branch for detached HEAD or unknown branch')
  }

  const nextTarget = opts.targetBranch === null ? '' : String(opts.targetBranch).trim()
  const configKey = `branch.${branch}.biuBase`

  if (!nextTarget) {
    const unsetRes = await runGit(['config', '--unset', configKey], gitCwd)
    if (unsetRes.code !== 0 && unsetRes.code !== 5) {
      throw new Error(unsetRes.stderr.trim() || `failed to unset ${configKey}`)
    }
  } else {
    if (!isSafeRefToken(nextTarget)) {
      throw new Error(`invalid target branch name: ${nextTarget}`)
    }
    const sha = await resolveCommitSha(gitCwd, nextTarget)
    if (!sha) {
      throw new Error(`target branch not found: ${nextTarget}`)
    }
    const setRes = await runGit(['config', configKey, nextTarget], gitCwd)
    if (setRes.code !== 0) {
      throw new Error(setRes.stderr.trim() || `failed to set ${configKey}`)
    }
  }

  invalidateGitWorktreeCache({
    path: worktreePath,
    repoRoot: opts.repoRoot ?? fsProbe.info?.repoRoot,
    branch,
  })
  const refreshed = await resolveGitWorktreeInfo(worktreePath, { bypassCache: true, mode: 'deep' })
  const missing = !refreshed && isCachedPathMissing(worktreePath)
  return {
    worktreePath,
    ...(refreshed?.branch ?? branch ? { branch: refreshed?.branch ?? branch } : {}),
    ...(refreshed?.targetBranch ? { targetBranch: refreshed.targetBranch } : {}),
    ...(refreshed?.worktreeStatus
      ? { worktreeStatus: refreshed.worktreeStatus }
      : missing
        ? { worktreeStatus: 'removed' }
        : {}),
    ...(typeof refreshed?.aheadCount === 'number' ? { aheadCount: refreshed.aheadCount } : {}),
  }
}

/**
 * Invalidate cache and immediately re-probe a linked worktree's git delivery status.
 */
export async function refreshGitWorktreeStatus(opts: {
  worktreePath: string
  repoRoot?: string
  branch?: string
}): Promise<GitWorktreeStatusSnapshot> {
  const worktreePath = String(opts.worktreePath ?? '').trim()
  if (!worktreePath || !isAbsolute(worktreePath)) {
    throw new Error('worktreePath must be an absolute path')
  }
  invalidateGitWorktreeCache({
    path: worktreePath,
    repoRoot: opts.repoRoot,
    branch: opts.branch,
  })
  const refreshed = await resolveGitWorktreeInfo(worktreePath, { bypassCache: true, mode: 'deep' })
  const missing = !refreshed && isCachedPathMissing(worktreePath)
  return {
    worktreePath,
    ...(refreshed?.branch ?? opts.branch ? { branch: refreshed?.branch ?? opts.branch } : {}),
    ...(refreshed?.targetBranch ? { targetBranch: refreshed.targetBranch } : {}),
    ...(refreshed?.worktreeStatus
      ? { worktreeStatus: refreshed.worktreeStatus }
      : missing
        ? { worktreeStatus: 'removed' }
        : {}),
    ...(typeof refreshed?.aheadCount === 'number' ? { aheadCount: refreshed.aheadCount } : {}),
  }
}
