import type { Context } from 'cordis'
import { pluginsCollection } from './collection.ts'
import { openStore } from './store.ts'

export const name = 'core-plugin-system'
export const inject = ['hub']

export {
  PluginStoreService,
  RETIRED_STORE_PLUGIN_IDS,
  defaultPluginDir,
  defaultStatePath,
  isRetiredStorePluginId,
} from './store.ts'
export { pluginsCollection } from './collection.ts'
export {
  DEFAULT_WORKER_BOOT_TIMEOUT_MS,
  DEFAULT_WORKER_MAX_OLD_GEN_MB,
  DEFAULT_WORKER_MAX_YOUNG_GEN_MB,
  DEFAULT_WORKER_RPC_TIMEOUT_MS,
  PLUGIN_WORKER_SERVICE_METHODS,
  PluginWorkerBootTimeoutError,
  PluginWorkerHost,
  PluginWorkerRpcTimeoutError,
  SAFE_WORKER_ENV_KEYS,
  buildScrubbedWorkerEnv,
  createWorkerBackedPlugin,
  parsePluginIsolationSetting,
  resolvePluginIsolationMode,
  resolveWorkerBootTimeoutMs,
  resolveWorkerResourceLimits,
  resolveWorkerRpcTimeoutMs,
  type CreateWorkerBackedPluginOptions,
  type PluginIsolationMode,
  type PluginWorkerHostOptions,
  type PluginWorkerStatus,
  type ResolvedPluginIsolationMode,
} from './plugin-worker-host.ts'

export async function apply(ctx: Context) {
  const store = await openStore(ctx)
  ctx.inject(['database'], (inner) => {
    inner.database.register(pluginsCollection(store))
  })
}
