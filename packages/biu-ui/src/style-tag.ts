const installedStyles = new Map<string, HTMLStyleElement>()

/**
 * SSR-safe, idempotent `<style>` injector keyed by element `id`.
 * Reuses a cached connected `<style>` element on hot paths and updates
 * `textContent` when an existing tag's CSS differs (e.g. across HMR).
 */
export function ensureStyleTag(id: string, css: string): void {
  if (typeof document === 'undefined') return
  const cached = installedStyles.get(id)
  if (cached?.isConnected && cached.textContent === css) return
  let style = document.getElementById(id) as HTMLStyleElement | null
  if (!style) {
    style = document.createElement('style')
    style.id = id
    style.textContent = css
    document.head.appendChild(style)
  } else if (style.textContent !== css) {
    style.textContent = css
  }
  installedStyles.set(id, style)
}
