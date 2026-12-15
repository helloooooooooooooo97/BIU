import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, test } from 'vitest'
import { Context, type Plugin } from 'cordis'
import * as tools from '@biu/host-tools'
import { ObservabilityService } from '@biu/host-observability'
import { PluginStoreService } from './store.ts'

function attachRealFiberHub(ctx: Context) {
  const mounted = new Map<string, { id: string; web?: string; dispose: () => Promise<void> | void }>()
  Object.defineProperty(ctx, 'hub', {
    configurable: true,
    value: {
      snapshot: () => ({
        plugins: [...mounted.values()].map((row) => ({ id: row.id, web: row.web, enabled: true, state: 'active' })),
      }),
      adopt: async (entry: { id: string; web?: string; plugin: Plugin }) => {
        const prev = mounted.get(entry.id)
        if (prev) {
          mounted.delete(entry.id)
          await Promise.resolve(prev.dispose())
        }
        const fork = await ctx.plugin(entry.plugin)
        mounted.set(entry.id, { id: entry.id, web: entry.web, dispose: () => fork.dispose() })
      },
      drop: async (id: string) => {
        const prev = mounted.get(id)
        if (prev) {
          mounted.delete(id)
          await Promise.resolve(prev.dispose())
        }
      },
    },
  })
  return { mounted }
}

const disposers: Array<() => Promise<unknown> | unknown> = []
const tempDirs: string[] = []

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

describe('core-plugin-system stress & resilience', () => {
  test('corrupt sibling manifest.json in .plugin/ does NOT break restore() for healthy plugins', async () => {
    const root = await mkdtemp(join(tmpdir(), 'biu-plugin-corrupt-'))
    tempDirs.push(root)
    const pluginDir = join(root, '.plugin')
    const sandboxDir = join(root, '.plugin-dev')
    const statePath = join(pluginDir, 'store.json')
    const versionsDir = join(root, '.plugin-versions')

    // 1. Corrupt plugin directory sorted alphabetically FIRST
    await mkdir(join(pluginDir, 'aaa-corrupt'), { recursive: true })
    await writeFile(join(pluginDir, 'aaa-corrupt', 'manifest.json'), '{not valid json!!!')

    // 2. Healthy plugin whose directory name differs from its manifest.id (forces findPluginDir full scan!)
    await mkdir(join(pluginDir, 'zzz-folder-alias'), { recursive: true })
    await writeFile(
      join(pluginDir, 'zzz-folder-alias', 'manifest.json'),
      JSON.stringify({ id: 'healthy-plug', name: 'Healthy Plug', blurb: 'works', createdAt: Date.now() }),
    )
    await writeFile(
      join(pluginDir, 'zzz-folder-alias', 'host.js'),
      `export const name = 'healthy-plug';
       export const inject = ['tools'];
       export function apply(ctx) {
         ctx.tools.register({
           name: 'healthy_ping',
           description: 'ping',
           parameters: { type: 'object', properties: {} },
           execute: () => 'pong',
         });
       }`,
    )

    // 3. Enable both the corrupt one and the healthy one in store.json
    await writeFile(
      statePath,
      JSON.stringify({ enabled: ['aaa-corrupt', 'healthy-plug'], lastRunAt: {}, pinnedVersions: {} }),
    )

    const ctx = new Context()
    const obs = new ObservabilityService(ctx)
    await ctx.plugin(tools)
    attachRealFiberHub(ctx)
    const store = new PluginStoreService(ctx, pluginDir, statePath, sandboxDir, versionsDir).open()
    disposers.push(() => ctx.root.fiber.dispose())

    await expect(store.restore()).resolves.toBeUndefined()

    // Healthy plugin MUST have been discovered and mounted despite aaa-corrupt!
    const res = await ctx.tools.invoke('healthy_ping', {})
    expect(res).toBe('pong')

    // Verify observability caches are registered
    const diag = obs.getDiagnostics('5m')
    const cacheNames = diag.caches.map((c) => c.name)
    expect(cacheNames).toContain('pluginStore.builtinCache')
    expect(cacheNames).toContain('pluginStore.workerHosts')
    expect(cacheNames).not.toContain('pluginStore.contentDbs')
  })

  test('20 repeated open/close cycles leak zero tools and leave hub clean', async () => {
    const root = await mkdtemp(join(tmpdir(), 'biu-plugin-cycle-'))
    tempDirs.push(root)
    const pluginDir = join(root, '.plugin')
    const sandboxDir = join(root, '.plugin-dev')
    const statePath = join(pluginDir, 'store.json')
    const versionsDir = join(root, '.plugin-versions')

    await mkdir(join(pluginDir, 'cycle-plug'), { recursive: true })
    await writeFile(
      join(pluginDir, 'cycle-plug', 'manifest.json'),
      JSON.stringify({ id: 'cycle-plug', name: 'Cycle Plug', blurb: 'cycle', createdAt: Date.now() }),
    )
    await writeFile(
      join(pluginDir, 'cycle-plug', 'host.js'),
      `export const name = 'cycle-plug';
       export const inject = ['tools'];
       export function apply(ctx) {
         ctx.tools.register({
           name: 'cycle_tool',
           description: 'cycle',
           parameters: { type: 'object', properties: {} },
           execute: () => 'ok',
         });
       }`,
    )

    const ctx = new Context()
    await ctx.plugin(tools)
    attachRealFiberHub(ctx)
    const store = new PluginStoreService(ctx, pluginDir, statePath, sandboxDir, versionsDir).open()
    disposers.push(() => ctx.root.fiber.dispose())

    const baseToolsCount = ctx.tools.names().length
    for (let i = 0; i < 20; i++) {
      await store.openPlugin('cycle-plug')
      expect(ctx.tools.names()).toContain('cycle_tool')
      await store.close('cycle-plug')
      expect(ctx.tools.names()).not.toContain('cycle_tool')
    }
    expect(ctx.tools.names().length).toBe(baseToolsCount)
  })
})
