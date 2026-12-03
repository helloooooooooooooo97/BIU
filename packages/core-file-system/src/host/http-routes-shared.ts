import { AsyncLocalStorage } from 'node:async_hooks'
import type { Context } from 'cordis'
import {
  COMPRESS_MIN_BYTES,
  encodeHttpPayloadAsync,
  isCompressibleContentType,
  matchesIfNoneMatch,
  mergeVaryHeader,
  negotiateEncoding,
  type HttpEncoding,
} from '@biu/host-http/compress'
import type { FileSystemAssets } from './assets-store.ts'
import type { DatabaseService } from './index.ts'
import type { SavedViewsStore } from './saved-views.ts'
import type { SharesStore } from './shares-store.ts'
import type { TagStore } from './tags-store.ts'

const originClientIdStorage = new AsyncLocalStorage<string>()

export function currentOriginClientId(): string {
  return originClientIdStorage.getStore() ?? ''
}

export function extractOriginClientId(headers?: Record<string, string | string[] | undefined>): string {
  if (!headers) return ''
  const raw = headers['x-biu-client-id']
  const value = (Array.isArray(raw) ? raw[0] : String(raw ?? '')).trim()
  return value.length > 0 && value.length <= 128 ? value : ''
}

export function runWithOriginClientId<T>(clientId: string, fn: () => T): T {
  const trimmed = String(clientId ?? '').trim()
  if (!trimmed) return fn()
  return originClientIdStorage.run(trimmed, fn)
}

export type AssetHttpEncoding = HttpEncoding

export {
  COMPRESS_MIN_BYTES as ASSET_COMPRESS_MIN_BYTES,
  isCompressibleContentType as isCompressibleAssetType,
  matchesIfNoneMatch as matchesHttpEtag,
  mergeVaryHeader,
  negotiateEncoding as negotiateAssetEncoding,
}

export async function encodeAssetPayloadAsync(
  data: Buffer,
  contentType: string,
  acceptEncoding: string | string[] | undefined,
  opts: { cacheKey?: string; quality?: number } = {},
): Promise<{ body: Buffer; encoding: AssetHttpEncoding | null }> {
  return encodeHttpPayloadAsync(data, contentType, acceptEncoding, {
    cacheKey: opts.cacheKey ? `fs-asset\0${opts.cacheKey}` : undefined,
    staticQuality: opts.quality,
  })
}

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
