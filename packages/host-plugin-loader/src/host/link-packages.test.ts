import { execFileSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, readFileSync, readlinkSync, realpathSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { test } from 'vitest'
import assert from 'node:assert/strict'
import {
  cordisPluginsVite,
  isPathOwnedByRoot,
  linkConfiguredPackages,
  resolveWorkspacePackageSpecifier,
} from './index.ts'

function fakeRepo(marker = '1') {
  const root = mkdtempSync(join(tmpdir(), 'biu-link-'))
  const pkgDir = join(root, 'packages', 'host-tools')
  mkdirSync(join(pkgDir, 'src', 'host'), { recursive: true })
  writeFileSync(
    join(pkgDir, 'package.json'),
    JSON.stringify({
      name: '@biu/host-tools',
      exports: {
        '.': './src/host/tool-name.ts',
        './extra': './src/host/extra.ts',
      },
    }),
  )
  writeFileSync(join(pkgDir, 'src', 'host', 'tool-name.ts'), `export const ok = ${marker}\n`)
  writeFileSync(join(pkgDir, 'src', 'host', 'extra.ts'), `export const extra = ${marker}\n`)
  writeFileSync(
    join(root, 'cordis.plugins.json'),
    JSON.stringify({ host: [{ id: 'tools', package: '@biu/host-tools', enabled: true }] }),
  )
  return { root, pkgDir }
}

test('linkConfiguredPackages keeps a correct symlink instead of deleting it', () => {
  const { root, pkgDir } = fakeRepo()
  const linkPath = join(root, 'node_modules', '@biu', 'host-tools')
  mkdirSync(join(root, 'node_modules', '@biu'), { recursive: true })
  symlinkSync(pkgDir, linkPath, 'dir')
  const before = readlinkSync(linkPath)
  linkConfiguredPackages(root)
  assert.equal(readlinkSync(linkPath), before)
  assert.equal(readFileSync(join(linkPath, 'src', 'host', 'tool-name.ts'), 'utf8'), 'export const ok = 1\n')
})

test('linkConfiguredPackages replaces a symlink that points at the wrong package', () => {
  const { root, pkgDir } = fakeRepo()
  const other = join(root, 'packages', 'other')
  mkdirSync(other)
  const linkPath = join(root, 'node_modules', '@biu', 'host-tools')
  mkdirSync(join(root, 'node_modules', '@biu'), { recursive: true })
  symlinkSync(other, linkPath, 'dir')
  linkConfiguredPackages(root)
  assert.equal(JSON.parse(readFileSync(join(linkPath, 'package.json'), 'utf8')).name, '@biu/host-tools')
  assert.ok(readlinkSync(linkPath).includes('host-tools') || readlinkSync(linkPath) === pkgDir)
})

test('linkConfiguredPackages skips symlinked node_modules owned by another repo (git worktree)', () => {
  const main = fakeRepo('1')
  const worktree = fakeRepo('2')
  linkConfiguredPackages(main.root)
  const mainLink = join(main.root, 'node_modules', '@biu', 'host-tools')
  const mainRealBefore = realpathSync(mainLink)

  symlinkSync(join(main.root, 'node_modules'), join(worktree.root, 'node_modules'), 'dir')
  assert.equal(isPathOwnedByRoot(worktree.root, join(worktree.root, 'node_modules')), false)

  linkConfiguredPackages(worktree.root)
  assert.equal(realpathSync(mainLink), mainRealBefore)
})

test('isPathOwnedByRoot returns false for a broken node_modules symlink', () => {
  const { root } = fakeRepo()
  symlinkSync(join(root, '..', 'does-not-exist-anywhere'), join(root, 'node_modules'), 'dir')
  assert.equal(isPathOwnedByRoot(root, join(root, 'node_modules')), false)
  linkConfiguredPackages(root)
})

test('resolveWorkspacePackageSpecifier and cordisPluginsVite resolve packages from worktree root without node_modules links', () => {
  const main = fakeRepo('1')
  const worktree = fakeRepo('2')
  linkConfiguredPackages(main.root)
  symlinkSync(join(main.root, 'node_modules'), join(worktree.root, 'node_modules'), 'dir')

  const expectedRoot = realpathSync(join(worktree.pkgDir, 'src', 'host', 'tool-name.ts')).replace(/\\/g, '/')
  const expectedExtra = realpathSync(join(worktree.pkgDir, 'src', 'host', 'extra.ts')).replace(/\\/g, '/')

  assert.equal(resolveWorkspacePackageSpecifier(worktree.root, '@biu/host-tools'), expectedRoot)
  assert.equal(resolveWorkspacePackageSpecifier(worktree.root, '@biu/host-tools/extra?raw'), `${expectedExtra}?raw`)
  assert.equal(resolveWorkspacePackageSpecifier(worktree.root, '@biu/host-tools/private'), null)
  assert.equal(resolveWorkspacePackageSpecifier(worktree.root, 'react'), null)

  const plugin = cordisPluginsVite(worktree.root)
  assert.equal(plugin.enforce, 'pre')
  const resolveId = typeof plugin.resolveId === 'function' ? plugin.resolveId : plugin.resolveId?.handler
  assert.ok(resolveId)
  assert.equal(resolveId.call({} as any, '@biu/host-tools/extra', undefined, {} as any), expectedExtra)
})

test('scripts/link-cordis-plugins.mjs does not mutate external symlinked node_modules', () => {
  const main = fakeRepo('1')
  const worktree = fakeRepo('2')
  linkConfiguredPackages(main.root)
  const mainLink = join(main.root, 'node_modules', '@biu', 'host-tools')
  const mainRealBefore = realpathSync(mainLink)

  symlinkSync(join(main.root, 'node_modules'), join(worktree.root, 'node_modules'), 'dir')
  const repoRoot = join(dirname(fileURLToPath(import.meta.url)), '..', '..', '..', '..')
  const scriptSrc = readFileSync(join(repoRoot, 'scripts', 'link-cordis-plugins.mjs'), 'utf8')
  mkdirSync(join(worktree.root, 'scripts'), { recursive: true })
  const wtScript = join(worktree.root, 'scripts', 'link-cordis-plugins.mjs')
  writeFileSync(wtScript, scriptSrc)

  execFileSync(process.execPath, [wtScript], { cwd: worktree.root, stdio: 'pipe' })
  assert.equal(realpathSync(mainLink), mainRealBefore)
})
