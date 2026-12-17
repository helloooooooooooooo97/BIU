/**
 * Standalone store plugins retired from `.plugin-dev` (either promoted into `core-editor`
 * builtins such as `page-html-blocks` / `page-sandbox`, or removed from the catalog).
 * Legacy `.local-data` / `plugin_user_installs` / `.plugin` directories may still retain
 * old bundles whose `host.js` would collide with core tools/routes (e.g. `html_block_compile`).
 */
export const RETIRED_STORE_PLUGIN_IDS: ReadonlySet<string> = new Set([
  'page-html-blocks',
  'page-sandbox',
  'page-tag',
  'page-toc',
  'page-code-runner',
  'page-terminal',
  'arena-rogue',
])

export function isRetiredStorePluginId(id: string): boolean {
  return RETIRED_STORE_PLUGIN_IDS.has(String(id ?? '').trim())
}
