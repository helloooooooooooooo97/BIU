const builtinPluginLookups = new Set<(pluginId: string) => boolean>()

/** 内置插件由插件商店登记。成员不需要再在设置里授权。 */
export function registerBuiltinPluginLookup(lookup: (pluginId: string) => boolean): () => void {
  builtinPluginLookups.add(lookup)
  return () => {
    builtinPluginLookups.delete(lookup)
  }
}

export function isRegisteredBuiltinPlugin(pluginId: string): boolean {
  for (const lookup of builtinPluginLookups) {
    if (lookup(pluginId)) return true
  }
  return false
}
