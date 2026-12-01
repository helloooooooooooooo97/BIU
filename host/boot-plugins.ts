import type { Context } from 'cordis'
import { importConfiguredPackage, type CordisPluginEntry } from '@biu/host-plugin-loader'

export type PackageImporter = (rootDir: string, packageName: string) => Promise<unknown>

/**
 * 并行加载所有已启用 Host 插件的 ESM 模块，再按 manifest 声明顺序注册到 Cordis Context。
 * 相比串行 `for (...) { await import(...); await ctx.plugin(...) }`，避免冷启动模块加载瀑布延迟，
 * 同时保持插件注册顺序与依赖图行为完全确定。
 */
export async function loadAndRegisterHostPlugins(
  ctx: Context,
  rootDir: string,
  entries: readonly CordisPluginEntry[],
  importer: PackageImporter = importConfiguredPackage,
) {
  const enabled = entries.filter((item) => Boolean(item.package) && item.enabled !== false)
  const loaded = await Promise.all(
    enabled.map(async (item) => {
      try {
        const mod = await importer(rootDir, item.package!)
        return { item, mod }
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error)
        throw new Error(`failed to import host plugin "${item.id}" (${item.package}): ${message}`, {
          cause: error,
        })
      }
    }),
  )
  for (const { item, mod } of loaded) {
    await ctx.plugin(mod as Parameters<Context['plugin']>[0], item.config)
  }
  return loaded.map(({ item }) => item.id)
}
