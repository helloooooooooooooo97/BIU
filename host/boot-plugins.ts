import type { Context } from 'cordis'
import { importConfiguredPackage, type CordisPluginEntry } from '@biu/host-plugin-loader'
import { getObservabilityPort } from '@biu/host-runtime/ports'

export type PackageImporter = (rootDir: string, packageName: string) => Promise<unknown>

const CLOUD_REDIS_REALTIME_PKG = '@biu/host-drivers-cloud/redis'
const CLOUD_REDIS_AGENT_DISPATCH_PKG = '@biu/host-drivers-cloud/agent-dispatch'
const CLOUD_S3_BLOB_PKG = '@biu/host-drivers-cloud/s3'

/**
 * Pure, side-effect-free resolver that transparently swaps single-node local
 * infrastructure drivers (`@biu/host-drivers-local/*`) for their distributed
 * cloud counterparts (`@biu/host-drivers-cloud/*`) when `BIU_REDIS_URL` or
 * `BIU_S3_BUCKET` is configured. Keeps local drivers untouched by default.
 */
export function resolveConfiguredHostEntries(
  entries: readonly CordisPluginEntry[],
  env: Record<string, string | undefined> = process.env,
): CordisPluginEntry[] {
  const hasRedis = Boolean(String(env.BIU_REDIS_URL ?? '').trim() || String(env.REDIS_URL ?? '').trim())
  const hasS3 = Boolean(String(env.BIU_S3_BUCKET ?? '').trim())
  if (!hasRedis && !hasS3) {
    return entries.map((entry) => ({ ...entry }))
  }

  return entries.map((entry) => {
    if (hasRedis && entry.id === 'driver-realtime') {
      return { ...entry, package: CLOUD_REDIS_REALTIME_PKG }
    }
    if (hasRedis && entry.id === 'driver-agent-dispatch') {
      return { ...entry, package: CLOUD_REDIS_AGENT_DISPATCH_PKG }
    }
    if (hasS3 && entry.id === 'driver-blob') {
      return { ...entry, package: CLOUD_S3_BLOB_PKG }
    }
    return { ...entry }
  })
}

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
  env: Record<string, string | undefined> = process.env,
) {
  const resolved = resolveConfiguredHostEntries(entries, env)
  const enabled = resolved.filter((item) => Boolean(item.package) && item.enabled !== false)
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
    const obs = getObservabilityPort(ctx)
    const register = async () => {
      await ctx.plugin(mod as Parameters<Context['plugin']>[0], item.config)
    }
    await (obs?.runWithObsContext ? obs.runWithObsContext(`boot:${item.id}`, register) : register())
  }
  return loaded.map(({ item }) => item.id)
}
