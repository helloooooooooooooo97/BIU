import type { Context } from 'cordis'
import { importConfiguredPackage, type CordisPluginEntry } from '@biu/host-plugin-loader'
import { isCloudDeploymentEnv, isExplicitDesktopEnv, isPostgresUrl, resolveDatabaseUrl } from '@biu/host-runtime/env'
import { getObservabilityPort } from '@biu/host-runtime/ports'

export type PackageImporter = (rootDir: string, packageName: string) => Promise<unknown>

const CLOUD_POSTGRES_SQL_PKG = '@biu/host-drivers-cloud/postgres'
const CLOUD_REDIS_REALTIME_PKG = '@biu/host-drivers-cloud/redis'
const CLOUD_REDIS_AGENT_DISPATCH_PKG = '@biu/host-drivers-cloud/agent-dispatch'
const CLOUD_S3_BLOB_PKG = '@biu/host-drivers-cloud/s3'

/**
 * Pure, side-effect-free resolver that transparently swaps local desktop
 * infrastructure drivers (`@biu/host-drivers-local/*`) for their cloud
 * counterparts (`@biu/host-drivers-cloud/*`):
 * - `driver-sql` -> `@biu/host-drivers-cloud/postgres` when running in cloud mode
 *   (`BIU_ONLINE=1`, `BIU_PROFILE=cloud-*`, `BIU_DEPLOYMENT_MODE=cloud-*`) or when
 *   `BIU_DATABASE_URL` / `DATABASE_URL` is a `postgres://` URL.
 * - `driver-realtime` & `driver-agent-dispatch` -> Redis cloud drivers when `BIU_REDIS_URL` / `REDIS_URL` is set.
 * - `driver-blob` -> S3 cloud driver when `BIU_S3_BUCKET` is set.
 */
export function resolveConfiguredHostEntries(
  entries: readonly CordisPluginEntry[],
  env: Record<string, string | undefined> = process.env,
): CordisPluginEntry[] {
  if (isExplicitDesktopEnv(env)) {
    return entries.map((entry) => ({ ...entry }))
  }
  const usePostgresSql = isCloudDeploymentEnv(env) || isPostgresUrl(resolveDatabaseUrl(env))
  const hasRedis = Boolean(String(env.BIU_REDIS_URL ?? '').trim() || String(env.REDIS_URL ?? '').trim())
  const hasS3 = Boolean(String(env.BIU_S3_BUCKET ?? '').trim())
  if (!usePostgresSql && !hasRedis && !hasS3) {
    return entries.map((entry) => ({ ...entry }))
  }

  return entries.map((entry) => {
    if (usePostgresSql && entry.id === 'driver-sql') {
      return { ...entry, package: CLOUD_POSTGRES_SQL_PKG }
    }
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
