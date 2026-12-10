import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, test } from 'vitest'
import { findWorkspacePackageDir } from './plugin-loader.ts'

const tempDirs: string[] = []

afterEach(async () => {
  while (tempDirs.length) {
    const dir = tempDirs.pop()!
    await rm(dir, { recursive: true, force: true }).catch(() => undefined)
  }
})

describe('host-plugin-loader stress & caching', () => {
  test('500 repeated findWorkspacePackageDir lookups stay fast and tolerate corrupt package.json', async () => {
    const root = await mkdtemp(join(tmpdir(), 'biu-loader-perf-'))
    tempDirs.push(root)
    await mkdir(join(root, 'packages', 'corrupt-pkg'), { recursive: true })
    await writeFile(join(root, 'packages', 'corrupt-pkg', 'package.json'), '{bad json')

    for (let i = 0; i < 30; i++) {
      const dir = join(root, 'packages', `pkg-${i}`)
      await mkdir(dir, { recursive: true })
      await writeFile(join(dir, 'package.json'), JSON.stringify({ name: `@biu/pkg-${i}` }))
    }

    // Warm once
    expect(findWorkspacePackageDir(root, '@biu/pkg-15')).toBe(join(root, 'packages', 'pkg-15'))

    const t0 = performance.now()
    for (let i = 0; i < 500; i++) {
      const target = `@biu/pkg-${i % 30}/subpath`
      expect(findWorkspacePackageDir(root, target)).toBe(join(root, 'packages', `pkg-${i % 30}`))
    }
    const elapsedMs = performance.now() - t0
    expect(elapsedMs).toBeLessThan(150)

    // Deleting a package is detected cleanly without stale path return
    await rm(join(root, 'packages', 'pkg-15'), { recursive: true, force: true })
    expect(findWorkspacePackageDir(root, '@biu/pkg-15')).toBeNull()
  })
})
