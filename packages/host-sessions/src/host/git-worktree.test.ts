import { afterEach, test } from 'vitest'
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { mkdir, mkdtemp, readdir, realpath, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import {
  applyGitWorktreeInfo,
  clearGitWorktreeCache,
  enrichSessionProject,
  getGitWorktreeStats,
  invalidateGitWorktreeCache,
  listGitWorktreeTargetCandidates,
  parseGitHeadBranch,
  parseGitdirPointer,
  refreshGitWorktreeStatus,
  resolveGitWorktreeInfo,
  resolveGitWorktreeInfoBatch,
  setGitWorktreeTargetBranch,
} from './git-worktree.ts'
import { resolveHostProject } from './service/record-helpers.ts'

const createdDirs: string[] = []

async function makeTempDir(prefix: string): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), prefix))
  createdDirs.push(dir)
  return dir
}

afterEach(async () => {
  clearGitWorktreeCache()
  while (createdDirs.length > 0) {
    const dir = createdDirs.pop()!
    await rm(dir, { recursive: true, force: true }).catch(() => undefined)
  }
})

test('parseGitdirPointer parses POSIX, relative, Windows, and CRLF gitfiles', () => {
  assert.equal(parseGitdirPointer('gitdir: /repo/.git/worktrees/fix-a\n'), '/repo/.git/worktrees/fix-a')
  assert.equal(parseGitdirPointer('gitdir: ../../.git/worktrees/fix-b\r\n'), '../../.git/worktrees/fix-b')
  assert.equal(parseGitdirPointer('  GITDIR: C:\\repos\\biu\\.git\\worktrees\\feat-x  '), 'C:\\repos\\biu\\.git\\worktrees\\feat-x')
  assert.equal(parseGitdirPointer('not a gitfile'), undefined)
})

test('parseGitHeadBranch extracts branch names and ignores detached HEAD', () => {
  assert.equal(parseGitHeadBranch('ref: refs/heads/main\n'), 'main')
  assert.equal(
    parseGitHeadBranch('ref: refs/heads/feat/sidebar-worktree-grouping\r\n'),
    'feat/sidebar-worktree-grouping',
  )
  assert.equal(parseGitHeadBranch('e383a71e8abcdef01234567890abcdef01234567\n'), undefined)
  assert.equal(parseGitHeadBranch(''), undefined)
})

test('resolveGitWorktreeInfo resolves main repo, nested .worktrees, sibling worktrees, and detached HEAD', async () => {
  const root = await makeTempDir('biu-wt-test-')
  const mainRepo = join(root, 'biu')
  const mainGitDir = join(mainRepo, '.git')
  const nestedWt = join(mainRepo, '.worktrees', 'fix-agent-scroll')
  const nestedWtSubdir = join(nestedWt, 'packages', 'ui')
  const siblingWt = join(root, 'biu-sibling')
  const detachedWt = join(mainRepo, '.worktrees', 'detached-hotfix')

  await mkdir(join(mainGitDir, 'worktrees', 'fix-agent-scroll'), { recursive: true })
  await mkdir(join(mainGitDir, 'worktrees', 'sibling'), { recursive: true })
  await mkdir(join(mainGitDir, 'worktrees', 'detached-hotfix'), { recursive: true })
  await mkdir(nestedWtSubdir, { recursive: true })
  await mkdir(siblingWt, { recursive: true })
  await mkdir(detachedWt, { recursive: true })

  await writeFile(join(mainGitDir, 'HEAD'), 'ref: refs/heads/main\n', 'utf8')

  // Nested .worktrees/<name> with absolute gitdir + commondir
  const nestedAdminDir = join(mainGitDir, 'worktrees', 'fix-agent-scroll')
  await writeFile(join(nestedWt, '.git'), `gitdir: ${nestedAdminDir}\n`, 'utf8')
  await writeFile(join(nestedAdminDir, 'commondir'), '../..\n', 'utf8')
  await writeFile(join(nestedAdminDir, 'HEAD'), 'ref: refs/heads/fix/agent-scroll\n', 'utf8')

  // Sibling worktree with relative gitdir and no commondir (fallback to worktrees/<name> structure)
  const siblingAdminDir = join(mainGitDir, 'worktrees', 'sibling')
  await writeFile(join(siblingWt, '.git'), 'gitdir: ../biu/.git/worktrees/sibling\n', 'utf8')
  await writeFile(join(siblingAdminDir, 'HEAD'), 'ref: refs/heads/feat/sibling\n', 'utf8')

  // Detached HEAD worktree
  const detachedAdminDir = join(mainGitDir, 'worktrees', 'detached-hotfix')
  await writeFile(join(detachedWt, '.git'), `gitdir: ${detachedAdminDir}\n`, 'utf8')
  await writeFile(join(detachedAdminDir, 'commondir'), '../..\n', 'utf8')
  await writeFile(join(detachedAdminDir, 'HEAD'), 'e383a71e8abcdef01234567890abcdef01234567\n', 'utf8')

  const realMainRepo = await realpath(mainRepo)

  assert.deepEqual(await resolveGitWorktreeInfo(mainRepo), {
    repoRoot: realMainRepo,
    isWorktree: false,
    branch: 'main',
  })

  assert.deepEqual(await resolveGitWorktreeInfo(nestedWt), {
    repoRoot: realMainRepo,
    isWorktree: true,
    worktreeName: 'fix-agent-scroll',
    branch: 'fix/agent-scroll',
  })

  assert.deepEqual(await resolveGitWorktreeInfo(nestedWtSubdir), {
    repoRoot: realMainRepo,
    isWorktree: true,
    worktreeName: 'fix-agent-scroll',
    branch: 'fix/agent-scroll',
  })

  assert.deepEqual(await resolveGitWorktreeInfo(siblingWt), {
    repoRoot: realMainRepo,
    isWorktree: true,
    worktreeName: 'biu-sibling',
    branch: 'feat/sibling',
  })

  assert.deepEqual(await resolveGitWorktreeInfo(detachedWt), {
    repoRoot: realMainRepo,
    isWorktree: true,
    worktreeName: 'detached-hotfix',
  })
})

test('resolveGitWorktreeInfo handles non-git dirs, main repo subdirs, submodules, and bare repo worktrees', async () => {
  const root = await makeTempDir('biu-wt-edge-')

  // Plain non-git dir
  const plainDir = join(root, 'plain-notes')
  await mkdir(plainDir, { recursive: true })
  assert.equal(await resolveGitWorktreeInfo(plainDir), null)

  // Non-existent dir
  assert.equal(await resolveGitWorktreeInfo(join(root, 'does-not-exist')), null)

  // Relative path
  assert.equal(await resolveGitWorktreeInfo('relative/path'), null)

  // Subdir inside normal repo should not collapse into parent repo
  const normalRepo = join(root, 'monorepo')
  const subPkg = join(normalRepo, 'packages', 'app-a')
  await mkdir(join(normalRepo, '.git'), { recursive: true })
  await mkdir(subPkg, { recursive: true })
  assert.equal(await resolveGitWorktreeInfo(subPkg), null)

  // Git submodule (.git file pointing to .git/modules/sub without commondir/worktrees)
  const submodDir = join(normalRepo, 'vendor', 'lib')
  const submodGitDir = join(normalRepo, '.git', 'modules', 'vendor', 'lib')
  await mkdir(submodDir, { recursive: true })
  await mkdir(submodGitDir, { recursive: true })
  await writeFile(join(submodDir, '.git'), `gitdir: ${submodGitDir}\n`, 'utf8')
  await writeFile(join(submodGitDir, 'HEAD'), 'ref: refs/heads/release\n', 'utf8')
  assert.deepEqual(await resolveGitWorktreeInfo(submodDir), {
    repoRoot: await realpath(submodDir),
    isWorktree: false,
    branch: 'release',
  })

  // Bare repo worktree
  const bareRepo = join(root, 'biu.git')
  const bareWt = join(root, 'wt-bare')
  const bareAdminDir = join(bareRepo, 'worktrees', 'wt-bare')
  await mkdir(bareAdminDir, { recursive: true })
  await mkdir(bareWt, { recursive: true })
  await writeFile(join(bareWt, '.git'), `gitdir: ${bareAdminDir}\n`, 'utf8')
  await writeFile(join(bareAdminDir, 'commondir'), '../..\n', 'utf8')
  await writeFile(join(bareAdminDir, 'HEAD'), 'ref: refs/heads/feat/bare\n', 'utf8')
  assert.deepEqual(await resolveGitWorktreeInfo(bareWt), {
    repoRoot: await realpath(bareRepo),
    isWorktree: true,
    worktreeName: 'wt-bare',
    branch: 'feat/bare',
  })
})

test('resolveGitWorktreeInfo caches lookups and resolveHostProject preserves original path', async () => {
  const root = await makeTempDir('biu-wt-cache-')
  const mainRepo = join(root, 'repo')
  const wtDir = join(mainRepo, '.worktrees', 'feat-cache')
  const wtAdminDir = join(mainRepo, '.git', 'worktrees', 'feat-cache')
  await mkdir(wtAdminDir, { recursive: true })
  await mkdir(wtDir, { recursive: true })
  await writeFile(join(wtDir, '.git'), `gitdir: ${wtAdminDir}\n`, 'utf8')
  await writeFile(join(wtAdminDir, 'commondir'), '../..\n', 'utf8')
  await writeFile(join(wtAdminDir, 'HEAD'), 'ref: refs/heads/feat/v1\n', 'utf8')

  const bound = await resolveHostProject(wtDir)
  assert.equal(bound.path, await realpath(wtDir))
  assert.equal(bound.name, 'feat-cache')
  assert.equal(bound.repoRoot, await realpath(mainRepo))
  assert.equal(bound.isWorktree, true)
  assert.equal(bound.worktreeName, 'feat-cache')
  assert.equal(bound.branch, 'feat/v1')

  // Mutate HEAD on disk: cached call still returns v1 until bypassed/cleared
  await writeFile(join(wtAdminDir, 'HEAD'), 'ref: refs/heads/feat/v2\n', 'utf8')
  const cachedBatch = await resolveGitWorktreeInfoBatch([wtDir, wtDir])
  assert.equal(cachedBatch.get(wtDir)?.branch, 'feat/v1')

  const fresh = await resolveGitWorktreeInfo(wtDir, { bypassCache: true })
  assert.equal(fresh?.branch, 'feat/v2')

  // If directory is removed later, enrichSessionProject preserves persisted worktree metadata and marks removed
  await rm(wtDir, { recursive: true, force: true })
  clearGitWorktreeCache()
  const preserved = await enrichSessionProject(bound)
  assert.equal(preserved?.repoRoot, bound.repoRoot)
  assert.equal(preserved?.isWorktree, true)
  assert.equal(preserved?.worktreeName, 'feat-cache')
  assert.equal(preserved?.worktreeStatus, 'removed')
})

function git(cwd: string, args: string[]): string {
  return execFileSync('git', ['-c', 'commit.gpgsign=false', '-c', 'tag.gpgsign=false', ...args], {
    cwd,
    encoding: 'utf8',
    env: {
      ...process.env,
      GIT_AUTHOR_NAME: 'BIU Test',
      GIT_AUTHOR_EMAIL: 'biu@test.local',
      GIT_COMMITTER_NAME: 'BIU Test',
      GIT_COMMITTER_EMAIL: 'biu@test.local',
    },
  }).trim()
}

async function countLooseObjects(gitObjectsDir: string): Promise<number> {
  let total = 0
  const entries = await readdir(gitObjectsDir, { withFileTypes: true }).catch(() => [])
  for (const entry of entries) {
    if (!entry.isDirectory() || !/^[0-9a-f]{2}$/.test(entry.name)) continue
    const files = await readdir(join(gitObjectsDir, entry.name)).catch(() => [])
    total += files.length
  }
  return total
}

test('real git repo probes clean, dirty, unmerged, and removed worktrees (skipping main worktree)', async () => {
  const root = await makeTempDir('biu-real-wt-basic-')
  const bareOrigin = join(root, 'origin.git')
  const mainRepo = join(root, 'repo')

  await mkdir(bareOrigin, { recursive: true })
  git(bareOrigin, ['init', '--bare', '-b', 'main'])

  await mkdir(mainRepo, { recursive: true })
  git(mainRepo, ['init', '-b', 'main'])
  await writeFile(join(mainRepo, 'README.md'), 'init\n', 'utf8')
  git(mainRepo, ['add', '.'])
  git(mainRepo, ['commit', '-m', 'chore: initial commit'])
  git(mainRepo, ['remote', 'add', 'origin', bareOrigin])
  git(mainRepo, ['push', '-u', 'origin', 'main'])
  git(mainRepo, ['remote', 'set-head', 'origin', 'main'])

  // Main worktree must NOT probe delivery status (performance protection)
  const mainInfo = await resolveGitWorktreeInfo(mainRepo)
  assert.equal(mainInfo?.isWorktree, false)
  assert.equal(mainInfo?.worktreeStatus, undefined)

  // 1. Clean worktree at exact origin/main tip
  const wtClean = join(mainRepo, '.worktrees', 'wt-clean')
  git(mainRepo, ['worktree', 'add', '-b', 'feat/clean', wtClean, 'origin/main'])
  const cleanInfo = await resolveGitWorktreeInfo(wtClean)
  assert.equal(cleanInfo?.worktreeStatus, 'clean')
  assert.equal(cleanInfo?.targetBranch, 'origin/main')
  assert.equal(cleanInfo?.aheadCount, undefined)

  // 2. Dirty worktree (untracked file)
  const wtDirty = join(mainRepo, '.worktrees', 'wt-dirty')
  git(mainRepo, ['worktree', 'add', '-b', 'feat/dirty', wtDirty, 'origin/main'])
  await writeFile(join(wtDirty, 'untracked.txt'), 'wip\n', 'utf8')
  const dirtyInfo = await resolveGitWorktreeInfo(wtDirty)
  assert.equal(dirtyInfo?.worktreeStatus, 'dirty')
  assert.equal(dirtyInfo?.targetBranch, 'origin/main')

  // 3. Unmerged worktree with 2 commits ahead
  const wtUnmerged = join(mainRepo, '.worktrees', 'wt-unmerged')
  git(mainRepo, ['worktree', 'add', '-b', 'feat/unmerged', wtUnmerged, 'origin/main'])
  await writeFile(join(wtUnmerged, 'u1.txt'), 'one\n', 'utf8')
  git(wtUnmerged, ['add', '.'])
  git(wtUnmerged, ['commit', '-m', 'feat: u1'])
  await writeFile(join(wtUnmerged, 'u2.txt'), 'two\n', 'utf8')
  git(wtUnmerged, ['add', '.'])
  git(wtUnmerged, ['commit', '-m', 'feat: u2'])
  const unmergedInfo = await resolveGitWorktreeInfo(wtUnmerged)
  assert.equal(unmergedInfo?.worktreeStatus, 'unmerged')
  assert.equal(unmergedInfo?.targetBranch, 'origin/main')
  assert.equal(unmergedInfo?.aheadCount, 2)

  // 4. Removed worktree -> enrichSessionProject returns `removed`
  const boundUnmerged = await resolveHostProject(wtUnmerged)
  await rm(wtUnmerged, { recursive: true, force: true })
  invalidateGitWorktreeCache({ path: wtUnmerged })
  const removedProject = await enrichSessionProject(boundUnmerged)
  assert.equal(removedProject?.worktreeStatus, 'removed')
  assert.equal(removedProject?.branch, 'feat/unmerged')
}, 60_000)

test('real git repo detects ordinary merge, rebase/cherry-pick, squash merge (zero object pollution), and clean-behind', async () => {
  const root = await makeTempDir('biu-real-wt-merge-')
  const mainRepo = join(root, 'repo')

  await mkdir(mainRepo, { recursive: true })
  git(mainRepo, ['init', '-b', 'main'])
  await writeFile(join(mainRepo, 'README.md'), 'init\n', 'utf8')
  git(mainRepo, ['add', '.'])
  git(mainRepo, ['commit', '-m', 'chore: initial commit'])

  // Clean worktree parked at initial commit (will be behind main after merges, must stay `clean`)
  const wtCleanBehind = join(mainRepo, '.worktrees', 'wt-clean-behind')
  git(mainRepo, ['worktree', 'add', '-b', 'feat/clean-behind', wtCleanBehind, 'main'])

  // 1. Ordinary merge (--no-ff) -> merged
  const wtMerged = join(mainRepo, '.worktrees', 'wt-merged')
  git(mainRepo, ['worktree', 'add', '-b', 'feat/ordinary-merge', wtMerged, 'main'])
  await writeFile(join(wtMerged, 'm.txt'), 'merged\n', 'utf8')
  git(wtMerged, ['add', '.'])
  git(wtMerged, ['commit', '-m', 'feat: ordinary merge'])
  git(mainRepo, ['merge', '--no-ff', 'feat/ordinary-merge', '-m', 'Merge feat/ordinary-merge'])
  const mergedInfo = await resolveGitWorktreeInfo(wtMerged)
  assert.equal(mergedInfo?.worktreeStatus, 'merged')
  assert.equal(mergedInfo?.targetBranch, 'main')

  // Verify clean worktree behind main (on first-parent line) is STILL `clean`, not `merged`
  const cleanBehindInfo = await resolveGitWorktreeInfo(wtCleanBehind)
  assert.equal(cleanBehindInfo?.worktreeStatus, 'clean')
  assert.equal(cleanBehindInfo?.targetBranch, 'main')

  // 2. Rebase / cherry-pick -> merged
  const wtRebased = join(mainRepo, '.worktrees', 'wt-rebased')
  git(mainRepo, ['worktree', 'add', '-b', 'feat/rebased', wtRebased, 'main'])
  await writeFile(join(wtRebased, 'r.txt'), 'rebased-change\n', 'utf8')
  git(wtRebased, ['add', '.'])
  git(wtRebased, ['commit', '-m', 'feat: rebased'])
  const rebasedCommit = git(wtRebased, ['rev-parse', 'HEAD'])
  await writeFile(join(mainRepo, 'main-extra.txt'), 'extra\n', 'utf8')
  git(mainRepo, ['add', '.'])
  git(mainRepo, ['commit', '-m', 'chore: main advance'])
  git(mainRepo, ['cherry-pick', rebasedCommit])
  const rebasedInfo = await resolveGitWorktreeInfo(wtRebased)
  assert.equal(rebasedInfo?.worktreeStatus, 'merged')
  assert.equal(rebasedInfo?.targetBranch, 'main')

  // 3. Squash merge -> merged, and ZERO loose objects written into `.git/objects`
  const wtSquash = join(mainRepo, '.worktrees', 'wt-squash')
  git(mainRepo, ['worktree', 'add', '-b', 'feat/squash', wtSquash, 'main'])
  await writeFile(join(wtSquash, 'sq.txt'), 'line 1\n', 'utf8')
  git(wtSquash, ['add', '.'])
  git(wtSquash, ['commit', '-m', 'feat: squash part 1'])
  await writeFile(join(wtSquash, 'sq.txt'), 'line 1\nline 2\n', 'utf8')
  git(wtSquash, ['add', '.'])
  git(wtSquash, ['commit', '-m', 'feat: squash part 2'])
  await writeFile(join(mainRepo, 'unrelated.txt'), 'unrelated\n', 'utf8')
  git(mainRepo, ['add', '.'])
  git(mainRepo, ['commit', '-m', 'chore: unrelated'])
  git(mainRepo, ['merge', '--squash', 'feat/squash'])
  git(mainRepo, ['commit', '-m', 'feat: squash merged'])

  const objectsBefore = await countLooseObjects(join(mainRepo, '.git', 'objects'))
  const squashInfo = await resolveGitWorktreeInfo(wtSquash)
  const objectsAfter = await countLooseObjects(join(mainRepo, '.git', 'objects'))
  assert.equal(squashInfo?.worktreeStatus, 'merged')
  assert.equal(squashInfo?.targetBranch, 'main')
  assert.equal(objectsAfter, objectsBefore, 'squash detection must not pollute .git/objects')
}, 60_000)

test('target branch priority: branch.<branch>.biuBase > origin/HEAD > main/master > main repo HEAD, plus set/refresh/candidates', async () => {
  const root = await makeTempDir('biu-wt-target-priority-')
  const mainRepo = join(root, 'repo')
  await mkdir(mainRepo, { recursive: true })
  // Repo with custom default branch `develop` (no origin/HEAD, no main/master)
  git(mainRepo, ['init', '-b', 'develop'])
  await writeFile(join(mainRepo, 'base.txt'), 'v1\n', 'utf8')
  git(mainRepo, ['add', '.'])
  git(mainRepo, ['commit', '-m', 'init on develop'])

  // Create release branch off develop
  git(mainRepo, ['branch', 'release/v2', 'develop'])

  const wt = join(mainRepo, '.worktrees', 'feat-custom-base')
  git(mainRepo, ['worktree', 'add', '-b', 'feat/custom-base', wt, 'release/v2'])
  await writeFile(join(wt, 'feature.txt'), 'hello\n', 'utf8')
  git(wt, ['add', '.'])
  git(wt, ['commit', '-m', 'feat: work for release'])

  // Priority 2c: falls back to main repo's checked-out branch (`develop`)
  const autoDev = await resolveGitWorktreeInfo(wt)
  assert.equal(autoDev?.targetBranch, 'develop')
  assert.equal(autoDev?.worktreeStatus, 'unmerged')
  assert.equal(autoDev?.aheadCount, 1)

  // Priority 2b: creating local `main` takes precedence over checked-out `develop`
  git(mainRepo, ['branch', 'main', 'develop'])
  invalidateGitWorktreeCache({ branch: 'feat/custom-base' })
  const autoMain = await resolveGitWorktreeInfo(wt)
  assert.equal(autoMain?.targetBranch, 'main')
  assert.equal(autoMain?.worktreeStatus, 'unmerged')

  // Merge feat/custom-base into release/v2 (NOT into main!)
  const realWt = await realpath(wt)
  const mainCurrent = git(mainRepo, ['symbolic-ref', '--short', 'HEAD'])
  assert.equal(mainCurrent, 'develop')
  git(mainRepo, ['checkout', 'release/v2'])
  git(mainRepo, ['merge', '--no-ff', 'feat/custom-base', '-m', 'Merge into release/v2'])
  git(mainRepo, ['checkout', 'develop'])

  // Still unmerged relative to `main`
  const beforeOverride = await refreshGitWorktreeStatus({ worktreePath: realWt })
  assert.equal(beforeOverride.targetBranch, 'main')
  assert.equal(beforeOverride.worktreeStatus, 'unmerged')

  // Priority 1: set `branch.feat/custom-base.biuBase` to `release/v2` -> immediately `merged`!
  const updated = await setGitWorktreeTargetBranch({
    worktreePath: realWt,
    targetBranch: 'release/v2',
  })
  assert.equal(updated.targetBranch, 'release/v2')
  assert.equal(updated.worktreeStatus, 'merged')
  assert.equal(git(mainRepo, ['config', '--get', 'branch.feat/custom-base.biuBase']), 'release/v2')

  // Candidate listing surfaces configuredBase, currentTarget, and repo branches
  const candidates = await listGitWorktreeTargetCandidates({ worktreePath: realWt })
  assert.equal(candidates.configuredBase, 'release/v2')
  assert.equal(candidates.currentTarget, 'release/v2')
  assert.ok(candidates.branches.includes('release/v2'))
  assert.ok(candidates.branches.includes('main'))
  assert.ok(candidates.branches.includes('develop'))

  // Rejects non-existent target branch cleanly
  await assert.rejects(
    () => setGitWorktreeTargetBranch({ worktreePath: realWt, targetBranch: 'nonexistent/ref' }),
    /target branch not found/,
  )

  // Clearing `biuBase` (null) restores auto-detection (`main` -> `unmerged`)
  const cleared = await setGitWorktreeTargetBranch({
    worktreePath: realWt,
    targetBranch: null,
  })
  assert.equal(cleared.targetBranch, 'main')
  assert.equal(cleared.worktreeStatus, 'unmerged')
  assert.equal(cleared.aheadCount, 1)
}, 60_000)

test('resolveGitWorktreeInfo serves stale delivery status during SWR background revalidation and preserves status on transient gaps', async () => {
  const root = await makeTempDir('biu-wt-swr-')
  const mainRepo = join(root, 'repo')
  await mkdir(mainRepo, { recursive: true })
  git(mainRepo, ['init', '-b', 'main'])
  await writeFile(join(mainRepo, 'README.md'), 'init\n', 'utf8')
  git(mainRepo, ['add', '.'])
  git(mainRepo, ['commit', '-m', 'init'])

  const wt = join(mainRepo, '.worktrees', 'feat-swr')
  git(mainRepo, ['worktree', 'add', '-b', 'feat/swr', wt, 'main'])

  // Seed cache with a very short fresh TTL and long stale window
  const initial = await resolveGitWorktreeInfo(wt, { ttlMs: 25, staleTtlMs: 60_000 })
  assert.equal(initial?.worktreeStatus, 'clean')
  assert.equal(initial?.targetBranch, 'main')

  // Make working tree dirty and let fresh TTL expire (still inside stale window)
  await writeFile(join(wt, 'wip.txt'), 'dirty\n', 'utf8')
  await new Promise((r) => setTimeout(r, 45))

  // SWR call immediately returns stale `clean` (never `undefined`) while revalidating in background
  const staleHit = await resolveGitWorktreeInfo(wt, { ttlMs: 25, staleTtlMs: 60_000 })
  assert.equal(staleHit?.worktreeStatus, 'clean')
  assert.equal(staleHit?.targetBranch, 'main')

  // Once background revalidation finishes, subsequent read reflects `dirty`
  let updated = staleHit
  for (let i = 0; i < 40; i += 1) {
    await new Promise((r) => setTimeout(r, 50))
    const probe = await resolveGitWorktreeInfo(wt, { ttlMs: 20_000, staleTtlMs: 60_000 })
    if (probe?.worktreeStatus === 'dirty') {
      updated = probe
      break
    }
  }
  assert.equal(updated?.worktreeStatus, 'dirty')

  // applyGitWorktreeInfo preserves persisted delivery status when a transient probe omits worktreeStatus
  const persisted = {
    name: 'feat-swr',
    path: wt,
    boundAt: 100,
    repoRoot: mainRepo,
    isWorktree: true,
    worktreeName: 'feat-swr',
    branch: 'feat/swr',
    worktreeStatus: 'merged' as const,
    targetBranch: 'origin/main',
  }
  const merged = applyGitWorktreeInfo(persisted, {
    repoRoot: mainRepo,
    isWorktree: true,
    worktreeName: 'feat-swr',
    branch: 'feat/swr',
  })
  assert.equal(merged.worktreeStatus, 'merged')
  assert.equal(merged.targetBranch, 'origin/main')

  // Removed worktree still transitions explicitly to `removed`
  const removed = applyGitWorktreeInfo(persisted, null, { removed: true })
  assert.equal(removed.worktreeStatus, 'removed')
}, 60_000)

test('PERF-03: shared repo-level ref cache runs for-each-ref once across multiple worktrees of the same repo', async () => {
  const root = await makeTempDir('biu-wt-repo-ref-cache-')
  const mainRepo = join(root, 'repo')
  await mkdir(mainRepo, { recursive: true })
  git(mainRepo, ['init', '-b', 'main'])
  await writeFile(join(mainRepo, 'README.md'), 'init\n', 'utf8')
  git(mainRepo, ['add', '.'])
  git(mainRepo, ['commit', '-m', 'init'])

  const worktrees: string[] = []
  for (let i = 1; i <= 4; i += 1) {
    const wt = join(mainRepo, '.worktrees', `wt-${i}`)
    git(mainRepo, ['worktree', 'add', '-b', `feat/wt-${i}`, wt, 'main'])
    worktrees.push(wt)
  }

  clearGitWorktreeCache()
  const batch = await resolveGitWorktreeInfoBatch(worktrees)
  assert.equal(batch.size, 4)
  for (const wt of worktrees) {
    assert.equal(batch.get(wt)?.worktreeStatus, 'clean')
    assert.equal(batch.get(wt)?.targetBranch, 'main')
  }
  const stats = getGitWorktreeStats()
  assert.equal(stats.repoRefCacheSize, 1)
  assert.equal(stats.forEachRefCount, 1, 'for-each-ref must run once per repo across 4 worktrees')
}, 60_000)

test('PERF-03: batch fast mode skips Wave 3/4 (cherry + commit-tree) while single-worktree deep mode upgrades squash detection', async () => {
  const root = await makeTempDir('biu-wt-fast-deep-')
  const mainRepo = join(root, 'repo')
  await mkdir(mainRepo, { recursive: true })
  git(mainRepo, ['init', '-b', 'main'])
  await writeFile(join(mainRepo, 'README.md'), 'init\n', 'utf8')
  git(mainRepo, ['add', '.'])
  git(mainRepo, ['commit', '-m', 'init'])

  const wtSquash = join(mainRepo, '.worktrees', 'wt-squash-fast')
  git(mainRepo, ['worktree', 'add', '-b', 'feat/squash-fast', wtSquash, 'main'])
  await writeFile(join(wtSquash, 'sq.txt'), 'line 1\n', 'utf8')
  git(wtSquash, ['add', '.'])
  git(wtSquash, ['commit', '-m', 'feat: part 1'])
  await writeFile(join(wtSquash, 'sq.txt'), 'line 1\nline 2\n', 'utf8')
  git(wtSquash, ['add', '.'])
  git(wtSquash, ['commit', '-m', 'feat: part 2'])

  await writeFile(join(mainRepo, 'other.txt'), 'other\n', 'utf8')
  git(mainRepo, ['add', '.'])
  git(mainRepo, ['commit', '-m', 'chore: advance main'])
  git(mainRepo, ['merge', '--squash', 'feat/squash-fast'])
  git(mainRepo, ['commit', '-m', 'feat: squash merged'])

  clearGitWorktreeCache()
  // Default batch mode is 'fast': runs Wave 1 + Wave 2 only, skips Wave 3 (cherry) & Wave 4 (commit-tree)
  const fastMap = await resolveGitWorktreeInfoBatch([wtSquash])
  const fastInfo = fastMap.get(wtSquash)
  assert.equal(fastInfo?.worktreeStatus, 'unmerged')
  assert.equal(fastInfo?.aheadCount, 2)
  assert.equal(getGitWorktreeStats().cherryCount, 0, 'fast mode must skip git cherry')
  assert.equal(getGitWorktreeStats().commitTreeCount, 0, 'fast mode must skip git commit-tree')

  // Single-worktree deep check upgrades past the cached fast 'unmerged' entry and detects squash merge
  const deepInfo = await resolveGitWorktreeInfo(wtSquash)
  assert.equal(deepInfo?.worktreeStatus, 'merged')
  assert.equal(deepInfo?.targetBranch, 'main')
  assert.ok(getGitWorktreeStats().commitTreeCount >= 1, 'deep mode runs squash virtual commit check')

  // Non-blocking batch probe defaults to deep mode so squash-merged PRs resolve to `merged`
  // asynchronously without stalling the initial response
  clearGitWorktreeCache()
  let bgNotified = 0
  const nbCold = (
    await resolveGitWorktreeInfoBatch([wtSquash], {
      nonBlocking: true,
      onBackgroundUpdated: () => {
        bgNotified += 1
      },
    })
  ).get(wtSquash)
  assert.equal(nbCold?.worktreeStatus, undefined)
  assert.equal(getGitWorktreeStats().gitExecCount, 0)

  let nbResolved = nbCold
  for (let i = 0; i < 200; i += 1) {
    await new Promise((r) => setTimeout(r, 50))
    const hit = (await resolveGitWorktreeInfoBatch([wtSquash], { nonBlocking: true })).get(wtSquash)
    if (hit?.worktreeStatus !== undefined) {
      nbResolved = hit
      if (hit.worktreeStatus === 'merged' && bgNotified > 0) break
    }
  }
  assert.equal(nbResolved?.worktreeStatus, 'merged', 'nonBlocking batch probe must detect squash-merged PRs as merged')
  assert.equal(nbResolved?.targetBranch, 'main')
  assert.ok(bgNotified >= 1)
}, 60_000)

test('PERF-03: nonBlocking cold miss returns pure-fs info with 0 git forks and populates delivery status in background; BIU_GIT_WORKTREE_SWR=0 rolls back to blocking', async () => {
  const root = await makeTempDir('biu-wt-nonblocking-')
  const mainRepo = join(root, 'repo')
  await mkdir(mainRepo, { recursive: true })
  git(mainRepo, ['init', '-b', 'main'])
  await writeFile(join(mainRepo, 'README.md'), 'init\n', 'utf8')
  git(mainRepo, ['add', '.'])
  git(mainRepo, ['commit', '-m', 'init'])

  const wt = join(mainRepo, '.worktrees', 'wt-nb')
  git(mainRepo, ['worktree', 'add', '-b', 'feat/nb', wt, 'main'])

  clearGitWorktreeCache()
  let bgNotified = 0
  const coldMap = await resolveGitWorktreeInfoBatch([wt], {
    nonBlocking: true,
    onBackgroundUpdated: () => {
      bgNotified += 1
    },
  })
  const coldInfo = coldMap.get(wt)
  assert.equal(coldInfo?.isWorktree, true)
  assert.equal(coldInfo?.branch, 'feat/nb')
  assert.equal(coldInfo?.worktreeName, 'wt-nb')
  assert.equal(coldInfo?.worktreeStatus, undefined, 'cold nonBlocking miss returns pure-fs metadata immediately')
  assert.equal(getGitWorktreeStats().gitExecCount, 0, 'cold nonBlocking miss must not block on git forks')

  // Wait for background delivery probe to complete and warm the cache
  let warmed = coldInfo
  for (let i = 0; i < 40; i += 1) {
    await new Promise((r) => setTimeout(r, 50))
    const hit = (await resolveGitWorktreeInfoBatch([wt], { nonBlocking: true })).get(wt)
    if (hit?.worktreeStatus === 'clean' && bgNotified > 0) {
      warmed = hit
      break
    }
  }
  assert.equal(warmed?.worktreeStatus, 'clean')
  assert.equal(warmed?.targetBranch, 'main')
  assert.ok(bgNotified >= 1, 'expected background probe completion to invoke onBackgroundUpdated')

  // Rollback switch BIU_GIT_WORKTREE_SWR=0 forces blocking probe even when nonBlocking: true
  const prevSwr = process.env.BIU_GIT_WORKTREE_SWR
  process.env.BIU_GIT_WORKTREE_SWR = '0'
  try {
    clearGitWorktreeCache()
    const blockingMap = await resolveGitWorktreeInfoBatch([wt], { nonBlocking: true })
    assert.equal(blockingMap.get(wt)?.worktreeStatus, 'clean')
    assert.ok(getGitWorktreeStats().gitExecCount > 0)
  } finally {
    if (prevSwr === undefined) delete process.env.BIU_GIT_WORKTREE_SWR
    else process.env.BIU_GIT_WORKTREE_SWR = prevSwr
  }
}, 60_000)
