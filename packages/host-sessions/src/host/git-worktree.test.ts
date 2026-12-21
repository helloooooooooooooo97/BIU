import { afterEach, test } from 'vitest'
import assert from 'node:assert/strict'
import { mkdir, mkdtemp, realpath, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import {
  clearGitWorktreeCache,
  enrichSessionProject,
  parseGitHeadBranch,
  parseGitdirPointer,
  resolveGitWorktreeInfo,
  resolveGitWorktreeInfoBatch,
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

  // If directory is removed later, enrichSessionProject preserves persisted worktree metadata
  await rm(wtDir, { recursive: true, force: true })
  clearGitWorktreeCache()
  const preserved = await enrichSessionProject(bound)
  assert.equal(preserved?.repoRoot, bound.repoRoot)
  assert.equal(preserved?.isWorktree, true)
  assert.equal(preserved?.worktreeName, 'feat-cache')
})
