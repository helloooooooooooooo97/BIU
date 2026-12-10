import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, test } from 'vitest'
import { Context } from 'cordis'
import * as tools from '@biu/host-tools'
import { ObservabilityService } from '@biu/host-observability'
import { SkillsStore } from './store.ts'
import * as skills from './index.ts'

const tempDirs: string[] = []
const disposers: Array<() => Promise<unknown> | unknown> = []

afterEach(async () => {
  while (disposers.length) {
    const d = disposers.pop()!
    await Promise.resolve(d()).catch(() => undefined)
  }
  while (tempDirs.length) {
    const dir = tempDirs.pop()!
    await rm(dir, { recursive: true, force: true }).catch(() => undefined)
  }
})

describe('core-skills stress & observability', () => {
  test('walkFiles & walkFilesAsync bound deep directory trees and >500 files cleanly', async () => {
    const root = await mkdtemp(join(tmpdir(), 'biu-skills-stress-'))
    tempDirs.push(root)
    const store = new SkillsStore(root)
    store.create({ id: 'deep-skill', name: 'Deep', description: 'desc', notes: 'hi' })
    const dir = store.filesDir('deep-skill')

    // Build 25-level deep directory
    let nested = dir
    for (let i = 0; i < 25; i++) {
      nested = join(nested, `d${i}`)
    }
    await mkdir(nested, { recursive: true })
    await writeFile(join(nested, 'too-deep.txt'), 'hidden')
    await writeFile(join(dir, 'top.txt'), 'visible')

    // Also add 550 files at top level
    const bulkDir = join(dir, 'bulk')
    await mkdir(bulkDir, { recursive: true })
    await Promise.all(
      Array.from({ length: 550 }, (_, i) => writeFile(join(bulkDir, `f-${i}.txt`), 'x')),
    )

    const syncFiles = store.listFiles('deep-skill')
    const asyncFiles = await store.listFilesAsync('deep-skill')
    expect(syncFiles.length).toBeLessThanOrEqual(500)
    expect(asyncFiles.length).toBeLessThanOrEqual(500)
    expect(syncFiles.some((f) => f.includes('too-deep.txt'))).toBe(false)
    expect(asyncFiles.some((f) => f.includes('too-deep.txt'))).toBe(false)
  })

  test('SkillsService registers workspaceStores & userEnabledCache with ObservabilityService', async () => {
    const root = await mkdtemp(join(tmpdir(), 'biu-skills-obs-'))
    tempDirs.push(root)
    const prevRoot = process.env.BIU_SKILL_ROOT
    process.env.BIU_SKILL_ROOT = root
    try {
      const ctx = new Context()
      const obs = new ObservabilityService(ctx)
      await ctx.plugin(tools)
      ctx.provide('database', { register: () => () => {} })
      const fork = await ctx.plugin(skills)
      disposers.push(() => fork.dispose())

      const diag = obs.getDiagnostics('5m')
      const cacheNames = diag.caches.map((c) => c.name)
      expect(cacheNames).toContain('skills.workspaceStores')
      expect(cacheNames).toContain('skills.userEnabledCache')
    } finally {
      if (prevRoot === undefined) delete process.env.BIU_SKILL_ROOT
      else process.env.BIU_SKILL_ROOT = prevRoot
    }
  })
})
