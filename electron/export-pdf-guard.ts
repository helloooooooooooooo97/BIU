/**
 * Security guard for Electron `biu:export:print-to-pdf` IPC.
 * Strictly allows only same-origin `/export-print` routes for `/pages` or `/agents`.
 */
export function resolveSafePrintUrl(rawUrlPath: unknown, allowedOrigin: string): string | null {
  if (typeof rawUrlPath !== 'string') return null
  const trimmed = rawUrlPath.trim()
  if (!trimmed || trimmed.length > 2048) return null
  if (/[\r\n\0\\]/.test(trimmed)) return null
  // Reject absolute URLs, protocol-relative URLs, or traversal segments
  if (!trimmed.startsWith('/export-print')) return null
  if (trimmed.startsWith('//') || trimmed.includes('..')) return null

  let baseOrigin: string
  try {
    const base = new URL(allowedOrigin)
    if (base.protocol !== 'http:' && base.protocol !== 'https:') return null
    baseOrigin = base.origin
  } catch {
    return null
  }

  let target: URL
  try {
    target = new URL(trimmed, baseOrigin)
  } catch {
    return null
  }

  if (target.origin !== baseOrigin) return null
  if (target.pathname !== '/export-print') return null

  const collection = target.searchParams.get('collection')
  const id = target.searchParams.get('id')?.trim() ?? ''
  if (collection !== '/pages' && collection !== '/agents') return null
  if (!id || id.includes('/') || id.includes('\\') || id.includes('..')) return null

  return target.toString()
}

export function sanitizePdfFilename(rawTitle: unknown, fallback = 'export'): string {
  const cleaned = String(rawTitle ?? '')
    .replace(/[\r\n\t]+/g, ' ')
    .replace(/[/\\?%*:|"<>]/g, '-')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, 80)
  const stem = cleaned || fallback
  return stem.toLowerCase().endsWith('.pdf') ? stem : `${stem}.pdf`
}
