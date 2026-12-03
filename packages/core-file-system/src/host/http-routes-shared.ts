import type { Context } from 'cordis'
import type { FileSystemAssets } from './assets-store.ts'
import type { DatabaseService } from './index.ts'
import type { SavedViewsStore } from './saved-views.ts'
import type { SharesStore } from './shares-store.ts'
import type { TagStore } from './tags-store.ts'

export type DatabaseHttpRouteContext = {
  ctx: Context
  db: DatabaseService
  savedViews: SavedViewsStore
  shares: SharesStore
  tags: TagStore
  assets: FileSystemAssets
  activeDataLocation: () => 'device' | 'cloud'
  ensureSeedsForPath: (rawPath: string) => void
  requireSavedViewsPath: (normalized: string) => Promise<void>
}

export function databaseHttpFailure(error: unknown) {
  if (error instanceof Error && typeof (error as Error & { status?: unknown }).status === 'number') {
    const status = (error as Error & { status: number }).status
    const code = status === 403 ? 'FORBIDDEN' : status === 404 ? 'NOT_FOUND' : 'BAD_REQUEST'
    return { status, body: { error: error.message || String(error), code } } as const
  }
  const message = String(error)
  if (/\bunknown (?:record|collection)\b/.test(message)) {
    return { status: 404, body: { error: 'not found', code: 'NOT_FOUND' } } as const
  }
  if (/\bpermission denied\b/.test(message)) {
    return { status: 403, body: { error: 'permission denied', code: 'FORBIDDEN' } } as const
  }
  return { status: 400, body: { error: message, code: 'BAD_REQUEST' } } as const
}

export function splitPath(path: string): string[] {
  return String(path ?? '').split('/').filter(Boolean)
}

export function matchesHttpEtag(header: string | string[] | undefined, etag: string): boolean {
  const raw = (Array.isArray(header) ? header.join(',') : String(header ?? '')).trim()
  if (!raw || !etag) return false
  if (raw === '*') return true
  const stripWeak = (token: string) => token.trim().replace(/^W\//i, '').replace(/^"(.*)"$/, '$1')
  const target = stripWeak(etag)
  if (!target) return false
  return raw.split(',').some((part) => {
    const t = part.trim()
    return t === '*' || stripWeak(t) === target
  })
}

export async function sendDatabaseRoute(
  route: { query: URLSearchParams; send: (status: number, body: unknown) => void },
  op: () => unknown,
) {
  try {
    route.send(200, await op())
  } catch (error) {
    const failure = databaseHttpFailure(error)
    route.send(failure.status, failure.body)
  }
}
