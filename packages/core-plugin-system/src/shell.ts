/** 判断插件列表行是否为无头插件（不挂载工作台标签页）。 */
export function listingIsHeadless(row: unknown): boolean {
  if (!row || typeof row !== 'object' || Array.isArray(row)) return false
  return (row as { headless?: unknown }).headless === true
}
